package workhorse

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	jsonschema "github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/stablemates/workhorse/go/internal/cancellationmetric"
	"github.com/stablemates/workhorse/go/internal/enqueuemetric"
)

// MaxTaskDependencies is PostgreSQL's prerequisite fan-in limit for one task.
const MaxTaskDependencies = 100

const (
	defaultMaxAttempts      = 25
	maxAttemptsLimit        = 100
	budgetCostLimit         = 1_000_000
	defaultIdempotencyTTLMS = 86_400_000
)

// ErrEnqueueBatchTooLarge reports a batch that exceeds MaxEnqueueBatchSize.
var ErrEnqueueBatchTooLarge = errors.New(enqueueBatchTooLargeMessage)

// ErrInvalidEnqueueResult reports a result set that violates the SQL protocol contract.
var ErrInvalidEnqueueResult = errors.New(invalidEnqueueResultMessage)

// ErrContractPolicyChanged reports a batch whose contract policy changed again after the queue
// refreshed its cached contracts and retried once.
var ErrContractPolicyChanged = errors.New(contractPolicyChangedMessage)

// ErrInvalidEnqueueOptions reports an option combination rejected before PostgreSQL is queried.
var ErrInvalidEnqueueOptions = errors.New(invalidEnqueueOptionsMessage)

// ErrInvalidScheduleDefinition reports a recurring definition rejected before PostgreSQL is queried.
var ErrInvalidScheduleDefinition = errors.New(invalidScheduleDefinitionMessage)

// EnqueueOutcome is PostgreSQL's durable disposition for one request.
type EnqueueOutcome string

const (
	EnqueueAccepted       EnqueueOutcome = enqueueAcceptedValue
	EnqueueReplayed       EnqueueOutcome = enqueueReplayedValue
	EnqueueReplaced       EnqueueOutcome = enqueueReplacedValue
	EnqueueNonReplaceable EnqueueOutcome = enqueueNonReplaceableValue
	EnqueueCoalesced      EnqueueOutcome = enqueueCoalescedValue
)

// EnqueueNonReplaceableReason explains why PostgreSQL retained a debounced task.
type EnqueueNonReplaceableReason string

const (
	NonReplaceableIncompatibleKeyMode EnqueueNonReplaceableReason = reasonIncompatibleKeyModeValue
	NonReplaceableNotPending          EnqueueNonReplaceableReason = reasonNotPendingValue
	NonReplaceableWindowElapsed       EnqueueNonReplaceableReason = reasonWindowElapsedValue
)

// DebounceSchedule controls whether a replacement resets or preserves the original window.
type DebounceSchedule string

const (
	DebounceReset    DebounceSchedule = debounceResetValue
	DebouncePreserve DebounceSchedule = debouncePreserveValue
)

// DependencyTerminalPolicy controls what a dependent does after a prerequisite settles.
type DependencyTerminalPolicy string

const (
	DependencyRelease DependencyTerminalPolicy = dependencyReleaseValue
	DependencyCancel  DependencyTerminalPolicy = dependencyCancelValue
	DependencyFail    DependencyTerminalPolicy = dependencyFailValue
)

// Idempotency retains one canonical request under a scoped key.
type Idempotency struct {
	Key   string `json:"key"`
	Scope string `json:"scope"`
	TTLMS int    `json:"ttlMs"`
}

// Debounce replaces a pending keyed task during a PostgreSQL-owned window.
type Debounce struct {
	Key      string           `json:"key"`
	Scope    string           `json:"scope"`
	WindowMS int              `json:"windowMs"`
	Schedule DebounceSchedule `json:"schedule"`
}

// Throttle accepts at most one equivalent keyed task during a PostgreSQL-owned window.
type Throttle struct {
	Key      string `json:"key"`
	Scope    string `json:"scope"`
	WindowMS int    `json:"windowMs"`
}

// Dependencies declares prerequisite tasks and the terminal outcomes accepted from each.
type Dependencies struct {
	PrerequisiteTaskIDs []string                 `json:"prerequisiteTaskIds"`
	OnSuccess           DependencyTerminalPolicy `json:"onSuccess"`
	OnFailure           DependencyTerminalPolicy `json:"onFailure"`
	OnCancellation      DependencyTerminalPolicy `json:"onCancellation"`
}

// EnqueueOptions controls a task's initial dispatch and durable acceptance behavior.
// Zero values select PostgreSQL-compatible client defaults or omit optional values.
type EnqueueOptions struct {
	Queue          string
	Priority       int
	ConcurrencyKey string
	// Budget names a deployment-synchronized budget shared across queues. Empty means none.
	Budget string
	// BudgetCost sets the tokens per start for Budget. Use 1 through 1,000,000. Nil means 1.
	BudgetCost         *int
	RunAt              *time.Time
	Deadline           *time.Time
	ExecutionTimeoutMS int
	MaxAttempts        int
	RetryPolicy        map[string]any
	Tags               []string
	Idempotency        *Idempotency
	Debounce           *Debounce
	Throttle           *Throttle
	Dependencies       *Dependencies
	// HandlerVersion requires a matching handler. Nil accepts any version.
	HandlerVersion   *string
	CancelWithParent bool
}

// EnqueueRequest is one task submitted through an atomic enqueue batch.
type EnqueueRequest struct {
	Type    string
	Payload any
	Options EnqueueOptions
}

// ScheduledTask describes the task created for each recurring occurrence.
type ScheduledTask struct {
	Type           string
	Payload        any
	Queue          string
	Priority       int
	ConcurrencyKey string
	MaxAttempts    int
	RetryPolicy    map[string]any
}

// ScheduleCatchupPolicy controls occurrences missed between worker evaluations.
type ScheduleCatchupPolicy string

const (
	ScheduleCatchupSkip   ScheduleCatchupPolicy = scheduleCatchupSkipValue
	ScheduleCatchupLatest ScheduleCatchupPolicy = scheduleCatchupLatestValue
	ScheduleCatchupAll    ScheduleCatchupPolicy = scheduleCatchupAllValue
)

// ScheduleDefinition is one desired recurring schedule.
// A nil Enabled value enables the definition by default.
type ScheduleDefinition struct {
	Name          string
	Schedule      string
	Timezone      string
	CatchupPolicy ScheduleCatchupPolicy
	Task          ScheduledTask
	Enabled       *bool
}

// SyncSchedulesOptions controls desired-state reconciliation.
type SyncSchedulesOptions struct {
	Prune bool
}

// EnqueueResult contains a task's stable identity and durable enqueue disposition.
type EnqueueResult struct {
	TaskID  string
	Outcome EnqueueOutcome
	Reason  *EnqueueNonReplaceableReason
}

// Queue enqueues tasks through a caller-owned executor.
type Queue struct {
	executor      Executor
	defaultQueue  string
	compatibility *CachedCompatibilityCheck
	// contracts is shared with the worker when a handler adds tasks to its task group.
	contracts *contractCache
	// logger receives the log records of the queue. Nil writes no record.
	logger *slog.Logger
}

// QueueHealth is PostgreSQL's versioned health document. Stable fields and reason codes are
// defined by queue_health_v1, so every language receives the same evaluation.
type QueueHealth map[string]any

// CancellationRequest supplies optional audit attribution.
// PostgreSQL does not treat it as authorization.
type CancellationRequest struct {
	RequestedBy *string
	Reason      *string
}

// CancelStatus is PostgreSQL's disposition for a cancellation request.
type CancelStatus string

const (
	CancelCanceled        CancelStatus = canceledValue
	CancelRequested       CancelStatus = cancelRequestedValue
	CancelAlreadyTerminal CancelStatus = alreadyTerminalValue
	CancelNotFound        CancelStatus = notFoundValue
)

// TaskState is PostgreSQL's durable lifecycle state for a task.
type TaskState string

const (
	TaskBlocked   TaskState = taskBlockedValue
	TaskScheduled TaskState = taskScheduledValue
	TaskReady     TaskState = taskReadyValue
	TaskActive    TaskState = taskActiveValue
	TaskSucceeded TaskState = taskSucceededValue
	TaskFailed    TaskState = taskFailedValue
	TaskCanceled  TaskState = taskCanceledValue
)

// CancelResult contains safe lifecycle metadata and omits payload and worker ownership.
type CancelResult struct {
	Status         CancelStatus
	TaskID         string
	State          *TaskState
	CurrentAttempt *int
	RequestedAt    *time.Time
	RequestedBy    *string
	Reason         *string
	FinishedAt     *time.Time
}

// NewQueue constructs an enqueue client without taking ownership of the executor.
func NewQueue(executor Executor, defaultQueue string) *Queue {
	contracts := newContractCache()
	return &Queue{
		executor:      executor,
		defaultQueue:  defaultQueue,
		compatibility: NewCachedCompatibilityCheck(executor),
		contracts:     &contracts,
	}
}

// WithLogger returns a copy of the queue that writes its log records to logger. The copy shares the
// executor, the default queue, and the caches of the queue. A queue without WithLogger, or with a
// nil logger, writes no record. If the handler of logger panics, the queue drops that record. A log
// record never changes the result of an operation.
func (queue *Queue) WithLogger(logger *slog.Logger) *Queue {
	copied := *queue
	copied.logger = nil
	if logger != nil {
		copied.logger = newRecoveringLogger(logger)
	}
	return &copied
}

// Health reads PostgreSQL's database-authoritative queue health snapshot.
func (queue *Queue) Health(ctx context.Context) (QueueHealth, error) {
	if err := queue.compatibility.Assert(ctx); err != nil {
		return nil, err
	}
	rows, err := queue.executor.Query(
		ctx,
		protocolStatementRegistry[queueHealthStatementName],
		time.Now().UTC().Add(-24*time.Hour),
	)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, fmt.Errorf(invalidHealthRowCountMessage, len(rows))
	}
	return decodeQueueHealth(rows[0][rowSnapshotField])
}

// Cancel requests cooperative cancellation with optional audit attribution.
func (queue *Queue) Cancel(
	ctx context.Context,
	taskID string,
	request CancellationRequest,
) (CancelResult, error) {
	if err := queue.compatibility.Assert(ctx); err != nil {
		return CancelResult{}, err
	}
	rows, err := queue.executor.Query(
		ctx,
		protocolStatementRegistry[cancelStatementName],
		taskID,
		optionalStringArgument(request.RequestedBy),
		optionalStringArgument(request.Reason),
	)
	if err != nil {
		return CancelResult{}, err
	}
	if len(rows) != 1 {
		return CancelResult{}, fmt.Errorf(invalidCancelRowCountMessage, len(rows))
	}
	// As in TypeScript, the count takes the raw status before the result is checked, so a status
	// of a newer protocol is also counted.
	if status, ok := rows[0][rowStatusField].(string); ok {
		cancellationmetric.Record(ctx, status)
	}
	result, err := cancelResult(rows[0], taskID)
	if err != nil {
		return CancelResult{}, err
	}
	logWorkerEvent(ctx, sdkLogger(queue.logger), slog.LevelInfo, cancellationProcessedEvent,
		cancellationProcessedLogMessage, func() []any {
			state := notFoundValue
			if result.State != nil {
				state = string(*result.State)
			}
			return []any{
				slog.String(taskIDAttribute, taskID),
				slog.String(taskStateAttribute, state),
				slog.String(operationStatusAttribute, string(result.Status)),
			}
		})
	return result, nil
}

func cancelResult(row Row, taskID string) (CancelResult, error) {
	status, ok := row[rowStatusField].(string)
	if !ok {
		return CancelResult{}, errors.New(invalidCancelStatusMessage)
	}
	result := CancelResult{Status: CancelStatus(status), TaskID: taskID}
	switch result.Status {
	case CancelCanceled, CancelRequested, CancelAlreadyTerminal, CancelNotFound:
	default:
		return CancelResult{}, fmt.Errorf(unknownCancelStatusFormat, status)
	}
	var valid bool
	if result.State, valid = optionalTaskState(row[rowStateField]); !valid {
		return CancelResult{}, errors.New(invalidCancelStateMessage)
	}
	if result.CurrentAttempt, valid = optionalInteger(row[rowCurrentAttemptField]); !valid {
		return CancelResult{}, errors.New(invalidCancelAttemptMessage)
	}
	if result.RequestedAt, valid = optionalTime(row[rowRequestedAtField]); !valid {
		return CancelResult{}, errors.New(invalidCancelRequestedAtMessage)
	}
	if result.RequestedBy, valid = optionalString(row[rowRequestedByField]); !valid {
		return CancelResult{}, errors.New(invalidCancelAttributionMessage)
	}
	if result.Reason, valid = optionalString(row[rowReasonField]); !valid {
		return CancelResult{}, errors.New(invalidCancelReasonMessage)
	}
	if result.FinishedAt, valid = optionalTime(row[rowFinishedAtField]); !valid {
		return CancelResult{}, errors.New(invalidCancelFinishedAtMessage)
	}
	return result, nil
}

func optionalString(value any) (*string, bool) {
	if value == nil {
		return nil, true
	}
	result, ok := value.(string)
	return &result, ok
}

func optionalStringArgument(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func optionalTaskState(value any) (*TaskState, bool) {
	if value == nil {
		return nil, true
	}
	state, ok := value.(string)
	if !ok {
		return nil, false
	}
	result := TaskState(state)
	switch result {
	case TaskBlocked, TaskScheduled, TaskReady, TaskActive, TaskSucceeded, TaskFailed, TaskCanceled:
		return &result, true
	default:
		return nil, false
	}
}

func optionalInteger(value any) (*int, bool) {
	if value == nil {
		return nil, true
	}
	result, ok := integer(value)
	return &result, ok
}

func optionalTime(value any) (*time.Time, bool) {
	if value == nil {
		return nil, true
	}
	result, ok := value.(time.Time)
	return &result, ok
}

func decodeQueueHealth(value any) (QueueHealth, error) {
	if document, ok := value.(map[string]any); ok {
		return QueueHealth(document), nil
	}
	var encoded []byte
	switch value := value.(type) {
	case []byte:
		encoded = value
	case string:
		encoded = []byte(value)
	default:
		return nil, fmt.Errorf(invalidHealthJSONMessage, value)
	}
	var document QueueHealth
	if err := json.Unmarshal(encoded, &document); err != nil {
		return nil, fmt.Errorf(decodeHealthJSONMessage, err)
	}
	return document, nil
}

// Enqueue submits one task and returns its stable identifier.
func (queue *Queue) Enqueue(
	ctx context.Context,
	taskType string,
	payload any,
	options ...EnqueueOptions,
) (string, error) {
	result, err := queue.EnqueueWithResult(ctx, taskType, payload, options...)
	if err != nil {
		return emptyString, err
	}
	return result.TaskID, nil
}

// EnqueueWithResult submits one task and returns PostgreSQL's canonical result.
func (queue *Queue) EnqueueWithResult(
	ctx context.Context,
	taskType string,
	payload any,
	options ...EnqueueOptions,
) (EnqueueResult, error) {
	if len(options) > 1 {
		return EnqueueResult{}, fmt.Errorf(tooManyEnqueueOptionsMessage, ErrInvalidEnqueueOptions)
	}
	request := EnqueueRequest{Type: taskType, Payload: payload}
	if len(options) == 1 {
		request.Options = options[0]
	}
	results, err := queue.EnqueueManyWithResults(ctx, []EnqueueRequest{request})
	if err != nil {
		return EnqueueResult{}, err
	}
	return results[0], nil
}

// EnqueueMany submits one atomic batch and returns the stable task identifiers in request order.
func (queue *Queue) EnqueueMany(ctx context.Context, requests []EnqueueRequest) ([]string, error) {
	results, err := queue.EnqueueManyWithResults(ctx, requests)
	if err != nil {
		return nil, err
	}
	taskIDs := make([]string, len(results))
	for index, result := range results {
		taskIDs[index] = result.TaskID
	}
	return taskIDs, nil
}

// EnqueueManyWithResults submits one atomic batch and returns canonical results in request order.
func (queue *Queue) EnqueueManyWithResults(
	ctx context.Context,
	requests []EnqueueRequest,
) ([]EnqueueResult, error) {
	if len(requests) == 0 {
		return []EnqueueResult{}, nil
	}
	if len(requests) > MaxEnqueueBatchSize {
		return nil, ErrEnqueueBatchTooLarge
	}
	statement := enqueueManyStatementName
	for _, request := range requests {
		if request.Options.HandlerVersion != nil {
			statement = versionedEnqueueManyStatementName
			break
		}
	}
	return queue.submitEnqueueRequests(ctx, requests, func(ctx context.Context, input []byte) ([]Row, error) {
		return queue.executor.Query(ctx, protocolStatementRegistry[statement], input)
	})
}

// enqueueSubmission sends one serialized request batch through an enqueue statement and returns
// one row per request, or one contract_mismatch row.
type enqueueSubmission func(ctx context.Context, input []byte) ([]Row, error)

// submitEnqueueRequests serializes the batch, sends it through submit, and maps the rows to results
// in request order. On a contract mismatch, PostgreSQL enqueued nothing: the queue reloads the named
// contracts and sends the batch one more time.
func (queue *Queue) submitEnqueueRequests(
	ctx context.Context,
	requests []EnqueueRequest,
	submit enqueueSubmission,
) ([]EnqueueResult, error) {
	for attempt := 0; ; attempt++ {
		rows, err := queue.enqueueAttempt(ctx, requests, submit)
		if err != nil {
			return nil, err
		}
		taskTypes, mismatched, err := contractMismatch(rows)
		if err != nil {
			return nil, err
		}
		if !mismatched {
			results, err := enqueueResults(rows, len(requests))
			if err != nil {
				return nil, err
			}
			queue.logEnqueueResults(ctx, requests, results)
			queue.recordEnqueueResults(ctx, requests, results)
			return results, nil
		}
		if err := queue.refreshPayloadContracts(ctx, taskTypes); err != nil {
			return nil, err
		}
		if attempt > 0 {
			return nil, ErrContractPolicyChanged
		}
	}
}

// enqueueOutcomeLogs holds the log event and body of each enqueue outcome.
var enqueueOutcomeLogs = map[EnqueueOutcome][2]string{
	EnqueueAccepted:       {enqueuedEvent, enqueuedLogMessage},
	EnqueueReplayed:       {enqueueReplayedEvent, enqueueReplayedLogMessage},
	EnqueueReplaced:       {debouncedEvent, debouncedLogMessage},
	EnqueueNonReplaceable: {debounceRejectedEvent, debounceRejectedLogMessage},
	EnqueueCoalesced:      {throttledEvent, throttledLogMessage},
}

// logEnqueueResults writes one debug record for each result, in request order. The record names
// the task, its type, and its queue, and never the payload or the idempotency key.
func (queue *Queue) logEnqueueResults(ctx context.Context, requests []EnqueueRequest, results []EnqueueResult) {
	logger := sdkLogger(queue.logger)
	if !logger.Enabled(ctx, slog.LevelDebug) {
		return
	}
	for index, result := range results {
		details, ok := enqueueOutcomeLogs[result.Outcome]
		if !ok {
			continue
		}
		request := requests[index]
		queueName := request.Options.Queue
		if queueName == emptyString {
			queueName = queue.defaultQueue
		}
		logWorkerEvent(ctx, logger, slog.LevelDebug, details[0], details[1], func() []any {
			return []any{
				slog.String(taskIDAttribute, result.TaskID),
				slog.String(taskTypeAttribute, request.Type),
				slog.String(queueNameAttribute, queueName),
			}
		})
	}
}

// recordEnqueueResults counts each result in workhorse.tasks.enqueue.outcomes and each accepted
// result in workhorse.tasks.enqueued, as TypeScript does. An outer caller transaction can still
// roll back after the statement returns.
func (queue *Queue) recordEnqueueResults(ctx context.Context, requests []EnqueueRequest, results []EnqueueResult) {
	values := make([]enqueuemetric.Result, len(results))
	for index, result := range results {
		request := requests[index]
		queueName := request.Options.Queue
		if queueName == emptyString {
			queueName = queue.defaultQueue
		}
		values[index] = enqueuemetric.Result{Queue: queueName, TaskType: request.Type, Outcome: string(result.Outcome)}
	}
	enqueuemetric.Record(ctx, values)
}

// enqueueAttempt serializes the batch against the cached contracts and sends it through submit.
func (queue *Queue) enqueueAttempt(
	ctx context.Context,
	requests []EnqueueRequest,
	submit enqueueSubmission,
) ([]Row, error) {
	inputs, err := serializeEnqueueRequests(
		requests,
		queue.defaultQueue,
		time.Now().UTC(),
		injectTraceContext(ctx),
	)
	if err != nil {
		return nil, err
	}
	if err := queue.compatibility.Assert(ctx); err != nil {
		return nil, err
	}
	if err := queue.applyPayloadContracts(ctx, inputs); err != nil {
		return nil, err
	}
	payload, err := json.Marshal(inputs)
	if err != nil {
		return nil, err
	}
	rows, err := submit(ctx, payload)
	if err != nil {
		return nil, translateEnqueueError(err)
	}
	return rows, nil
}

// contractMismatch reports the task types PostgreSQL names when a batch carried a stale contract.
func contractMismatch(rows []Row) ([]string, bool, error) {
	for _, row := range rows {
		if row[rowOutcomeField] != contractMismatchOutcome {
			continue
		}
		reason, _ := row[rowReasonField].(string)
		var detail struct {
			TaskTypes []string `json:"taskTypes"`
		}
		if err := json.Unmarshal([]byte(reason), &detail); err != nil || detail.TaskTypes == nil {
			return nil, true, ErrInvalidEnqueueResult
		}
		return detail.TaskTypes, true, nil
	}
	return nil, false, nil
}

// enqueueResults places canonical results in request order.
func enqueueResults(rows []Row, requestCount int) ([]EnqueueResult, error) {
	if len(rows) != requestCount {
		return nil, ErrInvalidEnqueueResult
	}
	results := make([]EnqueueResult, requestCount)
	seen := make([]bool, requestCount)
	for _, row := range rows {
		ordinal, ok := integer(row[rowOrdinalField])
		if !ok || ordinal < 1 || ordinal > requestCount || seen[ordinal-1] {
			return nil, ErrInvalidEnqueueResult
		}
		result, err := enqueueResult(row)
		if err != nil {
			return nil, err
		}
		results[ordinal-1] = result
		seen[ordinal-1] = true
	}
	return results, nil
}

// applyPayloadContracts validates each contracted payload and stamps the batch with the
// contract fields PostgreSQL enforces. Each task type is looked up once for the queue's lifetime;
// refreshPayloadContracts replaces an entry PostgreSQL reports as stale, and revalidatePayload
// replaces one that rejects a payload. Before SyncContracts, only types PostgreSQL has reported are
// stamped.
func (queue *Queue) applyPayloadContracts(ctx context.Context, inputs []enqueueInput) error {
	// A task type is read from PostgreSQL at most once per enqueue. Later requests use the definition
	// this enqueue read, because a concurrent enqueue can replace the shared entry with an older one.
	loaded := make(map[string]*payloadContract)
	for index := range inputs {
		input := &inputs[index]
		contract, fresh := loaded[input.Type]
		if !fresh {
			queue.contracts.mu.RLock()
			cached, known := queue.contracts.definitions[input.Type]
			contractsEnabled := queue.contracts.enabled
			queue.contracts.mu.RUnlock()
			contract = cached
			if !known {
				if !contractsEnabled {
					continue
				}
				current, err := queue.loadPayloadContract(ctx, input.Type)
				if err != nil {
					return err
				}
				contract = current
				fresh = true
				loaded[input.Type] = contract
				queue.storePayloadContract(input.Type, contract)
			}
		}
		if contract == nil {
			continue
		}
		if err := contract.validatePayload(input.Type, input.Payload); err != nil {
			if fresh {
				return err
			}
			contract, err = queue.revalidatePayload(ctx, input, err, loaded)
			if err != nil {
				return err
			}
			if contract == nil {
				continue
			}
		}
		input.ContractVersion = contract.version
		input.PayloadMaxBytes = contract.payloadMaxBytes
		input.ResultMaxBytes = contract.resultMaxBytes
		input.SensitivePayloadKeys = contract.sensitivePayloadKeys
		input.SensitiveResultKeys = contract.sensitiveResultKeys
	}
	return nil
}

// refreshPayloadContracts reloads the current contract of each task type PostgreSQL reported.
func (queue *Queue) refreshPayloadContracts(ctx context.Context, taskTypes []string) error {
	for _, taskType := range taskTypes {
		contract, err := queue.loadPayloadContract(ctx, taskType)
		if err != nil {
			return err
		}
		queue.storePayloadContract(taskType, contract)
	}
	return nil
}

// revalidatePayload answers a payload that a cached contract rejected. An operator can select
// another version after SyncContracts, and PostgreSQL never sees a request the queue rejects, so no
// contract_mismatch row would refresh the entry. The queue reloads the current contract once through
// its executor, records the definition in loaded, and validates again. The second result stands,
// and a nil contract means the task type no longer has one.
func (queue *Queue) revalidatePayload(
	ctx context.Context,
	input *enqueueInput,
	rejection error,
	loaded map[string]*payloadContract,
) (*payloadContract, error) {
	var validation *TaskContractValidationError
	if !errors.As(rejection, &validation) {
		return nil, rejection
	}
	contract, err := queue.loadPayloadContract(ctx, input.Type)
	if err != nil {
		return nil, err
	}
	loaded[input.Type] = contract
	queue.storePayloadContract(input.Type, contract)
	if contract == nil {
		return nil, nil
	}
	return contract, contract.validatePayload(input.Type, input.Payload)
}

func (queue *Queue) storePayloadContract(taskType string, contract *payloadContract) {
	queue.contracts.mu.Lock()
	queue.contracts.definitions[taskType] = contract
	queue.contracts.mu.Unlock()
}

type payloadContract struct {
	version              string
	validator            *jsonschema.Schema
	payloadMaxBytes      any
	resultMaxBytes       any
	sensitivePayloadKeys []string
	sensitiveResultKeys  []string
}

// validatePayload returns TaskContractValidationError when payload does not match the contract.
func (contract *payloadContract) validatePayload(taskType string, payload any) error {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	var decoded any
	if err := decodeContractJSON(encoded, &decoded); err != nil {
		return err
	}
	if err := contract.validator.Validate(decoded); err != nil {
		return &TaskContractValidationError{
			TaskType: taskType,
			Version:  contract.version,
			Kind:     contractPayloadKind,
		}
	}
	return nil
}

// loadPayloadContract returns the current contract for a task type, or nil when the type has none.
func (queue *Queue) loadPayloadContract(ctx context.Context, taskType string) (*payloadContract, error) {
	return loadPayloadContract(ctx, queue.executor, queue.contracts, taskType, nil)
}

// loadPayloadContract reads one contract version of a task type, the current one when version is
// nil, and returns nil when PostgreSQL holds none. cache keeps the compiled payload validators.
func loadPayloadContract(
	ctx context.Context,
	executor Executor,
	cache *contractCache,
	taskType string,
	version any,
) (*payloadContract, error) {
	rows, err := executor.Query(
		ctx,
		protocolStatementRegistry[getContractDefinitionStatementName],
		taskType,
		version,
	)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	if len(rows) != 1 {
		return nil, errorsNewInvalidContract()
	}
	row := rows[0]
	loaded, ok := row[contractVersionField].(string)
	if !ok {
		return nil, errorsNewInvalidContract()
	}
	document, err := contractDocument(row[contractSchemaField])
	if err != nil {
		return nil, err
	}
	validator, err := cache.validator(
		taskType+contractCacheSeparator+loaded+contractCacheSeparator+contractPayloadKind,
		document[contractPayloadSchemaField],
	)
	if err != nil {
		return nil, err
	}
	// database/sql scans a text[] column as its text form, which would serialize as a JSON string.
	return &payloadContract{
		version:              loaded,
		validator:            validator,
		payloadMaxBytes:      row[rowPayloadMaxBytesField],
		resultMaxBytes:       row[rowResultMaxBytesField],
		sensitivePayloadKeys: stringValues(row[rowPayloadRedactKeysField]),
		sensitiveResultKeys:  stringValues(row[rowResultRedactKeysField]),
	}, nil
}

// SyncSchedules atomically reconciles one namespace of recurring definitions.
// Omitted definitions are disabled unless options explicitly set Prune to false.
func (queue *Queue) SyncSchedules(
	ctx context.Context,
	namespace string,
	definitions []ScheduleDefinition,
	options ...SyncSchedulesOptions,
) error {
	if len(options) > 1 {
		return fmt.Errorf(tooManySyncSchedulesOptionsMessage, ErrInvalidScheduleDefinition)
	}
	prune := true
	if len(options) == 1 {
		prune = options[0].Prune
	}
	inputs, err := scheduleInputs(definitions, queue.defaultQueue)
	if err != nil {
		return err
	}
	if err := queue.compatibility.Assert(ctx); err != nil {
		return err
	}
	if err := queue.applyScheduleContracts(ctx, inputs); err != nil {
		return err
	}
	payload, err := json.Marshal(inputs)
	if err != nil {
		return err
	}
	if _, err := queue.executor.Query(
		ctx,
		internalStatementRegistry[syncScheduleDefinitionsStatementName],
		namespace,
		payload,
		prune,
	); err != nil {
		return err
	}
	logWorkerEvent(ctx, sdkLogger(queue.logger), slog.LevelInfo, schedulesSynchronizedEvent,
		schedulesSynchronizedLogMessage, func() []any {
			return []any{
				slog.String(scheduleNamespaceAttribute, namespace),
				slog.Int(scheduleCountAttribute, len(definitions)),
			}
		})
	return nil
}

type scheduleInput struct {
	Name                 string `json:"name"`
	Schedule             string `json:"schedule"`
	Timezone             string `json:"timezone"`
	CatchupPolicy        string `json:"catchupPolicy"`
	Enabled              bool   `json:"enabled"`
	Queue                string `json:"queue"`
	Priority             int    `json:"priority"`
	ConcurrencyKey       any    `json:"concurrencyKey"`
	Type                 string `json:"type"`
	Payload              any    `json:"payload"`
	MaxAttempts          int    `json:"maxAttempts"`
	RetryPolicy          any    `json:"retryPolicy"`
	ContractVersion      any    `json:"contractVersion"`
	PayloadMaxBytes      any    `json:"payloadMaxBytes"`
	ResultMaxBytes       any    `json:"resultMaxBytes"`
	SensitivePayloadKeys any    `json:"sensitivePayloadKeys"`
	SensitiveResultKeys  any    `json:"sensitiveResultKeys"`
}

// applyScheduleContracts validates each definition's payload against the current contract of its
// task type and stamps the contract fields that fired occurrences carry. It reads each type from
// PostgreSQL instead of the queue's cache: firing an occurrence does not check the contract
// policy, so a stale version would persist on every occurrence.
func (queue *Queue) applyScheduleContracts(ctx context.Context, inputs []scheduleInput) error {
	contracts := make(map[string]*payloadContract)
	for index := range inputs {
		input := &inputs[index]
		contract, loaded := contracts[input.Type]
		if !loaded {
			current, err := queue.loadPayloadContract(ctx, input.Type)
			if err != nil {
				return err
			}
			contract = current
			contracts[input.Type] = contract
		}
		if contract == nil {
			continue
		}
		if err := contract.validatePayload(input.Type, input.Payload); err != nil {
			return err
		}
		input.ContractVersion = contract.version
		input.PayloadMaxBytes = contract.payloadMaxBytes
		input.ResultMaxBytes = contract.resultMaxBytes
		input.SensitivePayloadKeys = contract.sensitivePayloadKeys
		input.SensitiveResultKeys = contract.sensitiveResultKeys
	}
	return nil
}

func scheduleInputs(definitions []ScheduleDefinition, defaultQueue string) ([]scheduleInput, error) {
	input := make([]scheduleInput, len(definitions))
	for index, definition := range definitions {
		if definition.Task.Priority < -100 || definition.Task.Priority > 100 {
			return nil, fmt.Errorf(
				scheduleDefinitionErrorFormat,
				index+1,
				fmt.Errorf(priorityRangeMessage, ErrInvalidScheduleDefinition),
			)
		}
		if definition.Task.MaxAttempts < 0 || definition.Task.MaxAttempts > maxAttemptsLimit {
			return nil, fmt.Errorf(
				scheduleDefinitionErrorFormat,
				index+1,
				fmt.Errorf(maxAttemptsMessage, ErrInvalidScheduleDefinition),
			)
		}
		queueName := definition.Task.Queue
		if queueName == emptyString {
			queueName = defaultQueue
		}
		if err := checkEnqueueNames(definition.Task.Type, queueName); err != nil {
			return nil, fmt.Errorf(scheduleDefinitionErrorFormat, index+1, err)
		}
		maxAttempts := definition.Task.MaxAttempts
		if maxAttempts == 0 {
			maxAttempts = defaultMaxAttempts
		}
		enabled := true
		if definition.Enabled != nil {
			enabled = *definition.Enabled
		}
		timezone := definition.Timezone
		if timezone == emptyString {
			timezone = defaultScheduleTimezone
		}
		catchupPolicy := definition.CatchupPolicy
		if catchupPolicy == ScheduleCatchupPolicy(emptyString) {
			catchupPolicy = ScheduleCatchupSkip
		}
		if catchupPolicy != ScheduleCatchupSkip && catchupPolicy != ScheduleCatchupLatest && catchupPolicy != ScheduleCatchupAll {
			return nil, fmt.Errorf(scheduleDefinitionErrorFormat, index+1, ErrInvalidScheduleDefinition)
		}
		input[index] = scheduleInput{
			Name: definition.Name, Schedule: definition.Schedule, Timezone: timezone,
			CatchupPolicy: string(catchupPolicy), Enabled: enabled,
			Queue: queueName, Priority: definition.Task.Priority,
			ConcurrencyKey: nilIfEmpty(definition.Task.ConcurrencyKey), Type: definition.Task.Type,
			Payload: definition.Task.Payload, MaxAttempts: maxAttempts,
			RetryPolicy: definition.Task.RetryPolicy, PayloadMaxBytes: defaultTaskValueMaxBytes,
			ResultMaxBytes: defaultTaskValueMaxBytes, SensitivePayloadKeys: []string{},
			SensitiveResultKeys: []string{},
		}
	}
	return input, nil
}

type enqueueInput struct {
	HandlerVersion       *string           `json:"handlerVersion,omitempty"`
	Queue                string            `json:"queue"`
	Type                 string            `json:"type"`
	Payload              any               `json:"payload"`
	Priority             int               `json:"priority"`
	ContractVersion      any               `json:"contractVersion"`
	PayloadMaxBytes      any               `json:"payloadMaxBytes"`
	ResultMaxBytes       any               `json:"resultMaxBytes"`
	SensitivePayloadKeys any               `json:"sensitivePayloadKeys"`
	SensitiveResultKeys  any               `json:"sensitiveResultKeys"`
	RunAt                *string           `json:"runAt,omitempty"`
	Deadline             *string           `json:"deadline"`
	ConcurrencyKey       any               `json:"concurrencyKey"`
	Budget               any               `json:"budget"`
	BudgetCost           int               `json:"budgetCost,omitempty"`
	ExecutionTimeoutMS   any               `json:"executionTimeoutMs"`
	MaxAttempts          int               `json:"maxAttempts"`
	RetryPolicy          any               `json:"retryPolicy"`
	PrerequisiteTaskID   any               `json:"prerequisiteTaskId"`
	Dependencies         *Dependencies     `json:"dependencies"`
	Tags                 []string          `json:"tags"`
	Idempotency          *Idempotency      `json:"idempotency,omitempty"`
	Debounce             *Debounce         `json:"debounce,omitempty"`
	Throttle             *Throttle         `json:"throttle,omitempty"`
	TraceContext         map[string]string `json:"traceContext,omitempty"`
}

func serializeEnqueueRequests(
	requests []EnqueueRequest,
	defaultQueue string,
	now time.Time,
	traceContext map[string]string,
) ([]enqueueInput, error) {
	input := make([]enqueueInput, len(requests))
	for index, request := range requests {
		value, err := serializeEnqueueRequest(request, defaultQueue, now)
		if err != nil {
			return nil, fmt.Errorf(enqueueRequestErrorFormat, index+1, err)
		}
		input[index] = value
		input[index].TraceContext = traceContext
	}
	return input, nil
}

func serializeEnqueueRequest(request EnqueueRequest, defaultQueue string, now time.Time) (enqueueInput, error) {
	options := request.Options
	if err := validateEnqueueOptions(options); err != nil {
		return enqueueInput{}, err
	}
	queueName := options.Queue
	if queueName == emptyString {
		queueName = defaultQueue
	}
	if err := checkEnqueueNames(request.Type, queueName); err != nil {
		return enqueueInput{}, err
	}
	maxAttempts := options.MaxAttempts
	if maxAttempts == 0 {
		maxAttempts = defaultMaxAttempts
	}
	tags := append([]string{}, options.Tags...)
	value := enqueueInput{
		HandlerVersion:       options.HandlerVersion,
		Queue:                queueName,
		Type:                 request.Type,
		Payload:              request.Payload,
		Priority:             options.Priority,
		PayloadMaxBytes:      defaultTaskValueMaxBytes,
		ResultMaxBytes:       defaultTaskValueMaxBytes,
		SensitivePayloadKeys: []string{},
		SensitiveResultKeys:  []string{},
		ConcurrencyKey:       nilIfEmpty(options.ConcurrencyKey),
		Budget:               nilIfEmpty(options.Budget),
		BudgetCost:           wireBudgetCost(options.BudgetCost),
		ExecutionTimeoutMS:   nilIfZero(options.ExecutionTimeoutMS),
		MaxAttempts:          maxAttempts,
		RetryPolicy:          options.RetryPolicy,
		Tags:                 tags,
	}
	if options.Deadline != nil {
		formatted := formatTimestamp(*options.Deadline)
		value.Deadline = &formatted
	}
	if options.Dependencies != nil {
		taskIDs := append([]string{}, options.Dependencies.PrerequisiteTaskIDs...)
		slices.Sort(taskIDs)
		dependencies := *options.Dependencies
		dependencies.PrerequisiteTaskIDs = taskIDs
		value.Dependencies = &dependencies
	}
	keyed := options.Idempotency != nil || options.Debounce != nil || options.Throttle != nil
	if options.RunAt != nil || !keyed {
		runAt := now
		if options.RunAt != nil {
			runAt = *options.RunAt
		}
		formatted := formatTimestamp(runAt)
		value.RunAt = &formatted
	}
	if options.Idempotency != nil {
		ttlMS := options.Idempotency.TTLMS
		if ttlMS == 0 {
			ttlMS = defaultIdempotencyTTLMS
		}
		idempotency := *options.Idempotency
		idempotency.Scope = defaultScope(idempotency.Scope)
		idempotency.TTLMS = ttlMS
		value.Idempotency = &idempotency
	}
	if options.Debounce != nil {
		debounce := *options.Debounce
		debounce.Scope = defaultScope(debounce.Scope)
		value.Debounce = &debounce
	}
	if options.Throttle != nil {
		throttle := *options.Throttle
		throttle.Scope = defaultScope(throttle.Scope)
		value.Throttle = &throttle
	}
	return value, nil
}

func wireBudgetCost(cost *int) int {
	if cost != nil && *cost > 1 {
		return *cost
	}
	return 0
}

func validateEnqueueOptions(options EnqueueOptions) error {
	if options.HandlerVersion != nil && !validHandlerVersion(*options.HandlerVersion) {
		return fmt.Errorf(invalidHandlerVersionFormat, ErrInvalidEnqueueOptions)
	}
	if options.HandlerVersion != nil && (options.Debounce != nil || options.Throttle != nil) {
		return fmt.Errorf(coalescedHandlerVersionMessage, ErrInvalidEnqueueOptions)
	}
	if options.CancelWithParent {
		return fmt.Errorf(cancelWithParentOnlyMessage, ErrInvalidEnqueueOptions)
	}
	return validateCommonEnqueueOptions(options)
}

func validateCommonEnqueueOptions(options EnqueueOptions) error {
	modes := 0
	for _, present := range []bool{options.Idempotency != nil, options.Debounce != nil, options.Throttle != nil} {
		if present {
			modes++
		}
	}
	if modes > 1 {
		return fmt.Errorf(keyedModesCombinedMessage, ErrInvalidEnqueueOptions)
	}
	if options.Priority < -100 || options.Priority > 100 {
		return fmt.Errorf(priorityRangeMessage, ErrInvalidEnqueueOptions)
	}
	if options.MaxAttempts < 0 || options.MaxAttempts > maxAttemptsLimit {
		return fmt.Errorf(maxAttemptsMessage, ErrInvalidEnqueueOptions)
	}
	if cost := options.BudgetCost; cost != nil {
		if options.Budget == emptyString {
			return fmt.Errorf(budgetCostRequiresBudgetMessage, ErrInvalidEnqueueOptions)
		}
		if *cost < 1 || *cost > budgetCostLimit {
			return fmt.Errorf(budgetCostRangeMessage, ErrInvalidEnqueueOptions, budgetCostLimit)
		}
	}
	if options.Debounce != nil && options.RunAt != nil {
		return fmt.Errorf(debounceRunAtMessage, ErrInvalidEnqueueOptions)
	}
	if (options.Debounce != nil || options.Throttle != nil) && options.Dependencies != nil {
		return fmt.Errorf(keyedDependenciesMessage, ErrInvalidEnqueueOptions)
	}
	if options.Dependencies != nil {
		seen := make(map[string]struct{}, len(options.Dependencies.PrerequisiteTaskIDs))
		for _, taskID := range options.Dependencies.PrerequisiteTaskIDs {
			seen[taskID] = struct{}{}
		}
		if len(seen) == 0 || len(seen) != len(options.Dependencies.PrerequisiteTaskIDs) {
			return fmt.Errorf(uniqueDependenciesMessage, ErrInvalidEnqueueOptions)
		}
		if len(seen) > MaxTaskDependencies {
			return fmt.Errorf(dependencyCountMessage, ErrInvalidEnqueueOptions, MaxTaskDependencies)
		}
	}
	return nil
}

func defaultScope(scope string) string {
	if scope == emptyString {
		return defaultScopeValue
	}
	return scope
}

func nilIfEmpty(value string) any {
	if value == emptyString {
		return nil
	}
	return value
}

func nilIfZero(value int) any {
	if value == 0 {
		return nil
	}
	return value
}

func formatTimestamp(value time.Time) string {
	return value.UTC().Truncate(time.Millisecond).Format(timestampLayout)
}

func enqueueResult(row Row) (EnqueueResult, error) {
	taskID, ok := uuidString(row[rowTaskIDField])
	if !ok {
		return EnqueueResult{}, ErrInvalidEnqueueResult
	}
	outcome, ok := row[rowOutcomeField].(string)
	if !ok {
		return EnqueueResult{}, ErrInvalidEnqueueResult
	}
	result := EnqueueResult{TaskID: taskID, Outcome: EnqueueOutcome(outcome)}
	switch result.Outcome {
	case EnqueueAccepted, EnqueueReplayed, EnqueueReplaced, EnqueueCoalesced:
		if row[rowReasonField] != nil {
			return EnqueueResult{}, ErrInvalidEnqueueResult
		}
	case EnqueueNonReplaceable:
		reason, ok := row[rowReasonField].(string)
		if !ok {
			return EnqueueResult{}, ErrInvalidEnqueueResult
		}
		value := EnqueueNonReplaceableReason(reason)
		if value != NonReplaceableIncompatibleKeyMode &&
			value != NonReplaceableNotPending &&
			value != NonReplaceableWindowElapsed {
			return EnqueueResult{}, ErrInvalidEnqueueResult
		}
		result.Reason = &value
	default:
		return EnqueueResult{}, ErrInvalidEnqueueResult
	}
	return result, nil
}

func uuidString(value any) (string, bool) {
	switch value := value.(type) {
	case string:
		return value, value != emptyString
	case []byte:
		return string(value), len(value) > 0
	case [16]byte:
		encoded := make([]byte, 36)
		hex.Encode(encoded[0:8], value[0:4])
		encoded[8] = '-'
		hex.Encode(encoded[9:13], value[4:6])
		encoded[13] = '-'
		hex.Encode(encoded[14:18], value[6:8])
		encoded[18] = '-'
		hex.Encode(encoded[19:23], value[8:10])
		encoded[23] = '-'
		hex.Encode(encoded[24:36], value[10:16])
		return string(encoded), true
	case fmt.Stringer:
		result := value.String()
		return result, result != emptyString
	default:
		return emptyString, false
	}
}

// ErrEnqueueIdempotencyConflict matches materially different requests under one retained key.
var ErrEnqueueIdempotencyConflict = errors.New(idempotencyConflictMessage)

// ErrDependencyCycle matches a dependency graph rejected because it would become cyclic.
var ErrDependencyCycle = errors.New(dependencyCycleMessage)

// ErrDependencyLimitExceeded matches a dependency graph that exceeds a PostgreSQL limit.
var ErrDependencyLimitExceeded = errors.New(dependencyLimitExceededMessage)

type protocolError struct {
	message  string
	sentinel error
}

func (err protocolError) Error() string { return err.message }
func (err protocolError) Unwrap() error { return err.sentinel }

// EnqueueIdempotencyConflictDetails is PostgreSQL's retained-key conflict diagnosis.
type EnqueueIdempotencyConflictDetails struct {
	Scope                 string   `json:"scope"`
	KeyPreview            string   `json:"keyPreview"`
	KeyDigest             string   `json:"keyDigest"`
	KeyLength             int      `json:"keyLength"`
	ExistingTaskID        string   `json:"existingTaskId"`
	Ordinal               int      `json:"ordinal"`
	ConflictingFields     []string `json:"conflictingFields"`
	StoredRequestDigest   string   `json:"storedRequestDigest"`
	RejectedRequestDigest string   `json:"rejectedRequestDigest"`
}

// EnqueueIdempotencyConflictError contains PostgreSQL's structured conflict details.
type EnqueueIdempotencyConflictError struct {
	protocolError
	Details EnqueueIdempotencyConflictDetails
}

// DependencyCycleDetails is PostgreSQL's bounded description of a rejected cycle.
type DependencyCycleDetails struct {
	DependentTaskID    string   `json:"dependentTaskId"`
	PrerequisiteTaskID string   `json:"prerequisiteTaskId"`
	CycleTaskIDs       []string `json:"cycleTaskIds"`
	Truncated          bool     `json:"truncated"`
}

// DependencyCycleError contains PostgreSQL's structured cycle details.
type DependencyCycleError struct {
	protocolError
	Details DependencyCycleDetails
}

// DependencyLimit identifies the bounded graph dimension PostgreSQL rejected.
type DependencyLimit string

const (
	DependencyPrerequisites        DependencyLimit = dependencyLimitPrerequisites
	DependencyDependents           DependencyLimit = dependencyLimitDependents
	DependencyUnresolvedDependents DependencyLimit = dependencyLimitUnresolved
)

// DependencyLimitDetails is PostgreSQL's dependency limit diagnosis.
type DependencyLimitDetails struct {
	TaskID string          `json:"taskId"`
	Limit  DependencyLimit `json:"limit"`
	Max    int             `json:"max"`
}

// DependencyLimitExceededError contains PostgreSQL's structured limit details.
type DependencyLimitExceededError struct {
	protocolError
	Details DependencyLimitDetails
}

// ErrFastTierUnsupported matches a request that a queue's tier does not support.
var ErrFastTierUnsupported = errors.New(fastTierUnsupportedMessage)

// FastTierUnsupportedError reports a fast-tier queue refusing a feature only the full tier provides,
// or a fast-tier-only call that named a full-tier queue.
type FastTierUnsupportedError struct {
	Queue   string `json:"queue"`
	Feature string `json:"feature"`
	// Ordinal is the 1-based position of the rejected request in an enqueue batch, or zero.
	Ordinal int `json:"ordinal"`
}

func (err *FastTierUnsupportedError) Error() string {
	return fmt.Sprintf(fastTierUnsupportedFormat, err.Queue, err.Feature)
}

func (err *FastTierUnsupportedError) Unwrap() error { return ErrFastTierUnsupported }

// fastTierRejection returns PostgreSQL's P1007 diagnosis, or nil for any other error.
func fastTierRejection(err error) *FastTierUnsupportedError {
	var databaseError *pgconn.PgError
	if !errors.As(err, &databaseError) || databaseError.Code != fastTierUnsupportedSQLState {
		return nil
	}
	rejection := &FastTierUnsupportedError{}
	_ = json.Unmarshal([]byte(databaseError.Detail), rejection)
	return rejection
}

func translateEnqueueError(err error) error {
	var databaseError *pgconn.PgError
	if !errors.As(err, &databaseError) {
		return err
	}
	switch databaseError.Code {
	case idempotencyConflictSQLState:
		details := EnqueueIdempotencyConflictDetails{}
		_ = json.Unmarshal([]byte(databaseError.Detail), &details)
		return &EnqueueIdempotencyConflictError{
			protocolError: protocolError{idempotencyConflictMessage, ErrEnqueueIdempotencyConflict},
			Details:       details,
		}
	case dependencyCycleSQLState:
		details := DependencyCycleDetails{}
		_ = json.Unmarshal([]byte(databaseError.Detail), &details)
		return &DependencyCycleError{
			protocolError: protocolError{dependencyCycleMessage, ErrDependencyCycle},
			Details:       details,
		}
	case fastTierUnsupportedSQLState:
		return fastTierRejection(err)
	case taskGroupClosedSQLState, taskGroupLimitExceededSQLState, taskGroupMembershipConflictSQLState:
		return taskGroupRejection(databaseError)
	case dependencyLimitExceededSQLState:
		details := DependencyLimitDetails{}
		_ = json.Unmarshal([]byte(databaseError.Detail), &details)
		return &DependencyLimitExceededError{
			protocolError: protocolError{dependencyLimitExceededMessage, ErrDependencyLimitExceeded},
			Details:       details,
		}
	default:
		return err
	}
}
