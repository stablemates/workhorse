package workhorse

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"unicode/utf8"
)

// MaxChildTasks is PostgreSQL's linked-child limit for one parent.
const MaxChildTasks = 100

var errChildSuspension = errors.New(childSuspensionMessage)

// ChildTaskRequest describes one named child created by an active parent handler.
type ChildTaskRequest struct {
	Name    string
	Type    string
	Payload any
	Options EnqueueOptions
}

// ChildOutcome is one tagged terminal outcome returned by RunChildren.
type ChildOutcome interface {
	OutcomeStatus() string
	childOutcome()
}

type ChildSucceeded struct {
	Result any `json:"result"`
}

func (ChildSucceeded) OutcomeStatus() string { return taskSucceededValue }
func (ChildSucceeded) childOutcome()         {}
func (outcome ChildSucceeded) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Status string `json:"status"`
		Result any    `json:"result"`
	}{Status: outcome.OutcomeStatus(), Result: outcome.Result})
}

type ChildFailed struct {
	Error any `json:"error"`
}

func (ChildFailed) OutcomeStatus() string { return taskFailedValue }
func (ChildFailed) childOutcome()         {}
func (outcome ChildFailed) MarshalJSON() ([]byte, error) {
	return marshalChildErrorOutcome(outcome.OutcomeStatus(), outcome.Error)
}

type ChildCanceled struct {
	Error any `json:"error"`
}

func (ChildCanceled) OutcomeStatus() string { return taskCanceledValue }
func (ChildCanceled) childOutcome()         {}
func (outcome ChildCanceled) MarshalJSON() ([]byte, error) {
	return marshalChildErrorOutcome(outcome.OutcomeStatus(), outcome.Error)
}

func marshalChildErrorOutcome(status string, value any) ([]byte, error) {
	return json.Marshal(struct {
		Status string `json:"status"`
		Error  any    `json:"error"`
	}{Status: status, Error: value})
}

// ChildResult retains one settled outcome beside its stable child name.
type ChildResult struct {
	Name    string       `json:"name"`
	Outcome ChildOutcome `json:"outcome"`
}

// ChildSuccessResult is one successful result from RunChildrenAll.
type ChildSuccessResult struct {
	Name   string `json:"name"`
	Result any    `json:"result"`
}

type childSetInput struct {
	Name    string            `json:"name"`
	Request childEnqueueInput `json:"request"`
}

type childJoinMode string

type childEnqueueInput struct {
	Queue                string   `json:"queue"`
	Type                 string   `json:"type"`
	HandlerVersion       *string  `json:"handlerVersion,omitempty"`
	Payload              any      `json:"payload"`
	Priority             int      `json:"priority"`
	ContractVersion      any      `json:"contractVersion"`
	PayloadMaxBytes      any      `json:"payloadMaxBytes"`
	ResultMaxBytes       any      `json:"resultMaxBytes"`
	SensitivePayloadKeys any      `json:"sensitivePayloadKeys"`
	SensitiveResultKeys  any      `json:"sensitiveResultKeys"`
	TraceContext         any      `json:"traceContext,omitempty"`
	RunAt                *string  `json:"runAt,omitempty"`
	Deadline             *string  `json:"deadline"`
	ConcurrencyKey       any      `json:"concurrencyKey"`
	Budget               any      `json:"budget"`
	BudgetCost           int      `json:"budgetCost,omitempty"`
	ExecutionTimeoutMS   any      `json:"executionTimeoutMs"`
	MaxAttempts          int      `json:"maxAttempts"`
	RetryPolicy          any      `json:"retryPolicy"`
	PrerequisiteTaskID   any      `json:"prerequisiteTaskId"`
	Dependencies         any      `json:"dependencies"`
	Tags                 []string `json:"tags"`
	CancelWithParent     bool     `json:"cancelWithParent,omitempty"`
}

// ChildLeaseLostError identifies child creation rejected under a stale parent fence.
type ChildLeaseLostError struct{ ParentTaskID string }

func (err *ChildLeaseLostError) Error() string {
	return fmt.Sprintf(childLeaseLostErrorFormat, err.ParentTaskID)
}

func (err *ChildLeaseLostError) Unwrap() error { return ErrLeaseLost }

// ChildConflictError identifies a retained child name or set replayed with another request.
type ChildConflictError struct {
	ParentTaskID    string
	ChildName       string
	StoredChildName string
}

func (err *ChildConflictError) Error() string {
	if err.StoredChildName != emptyString && err.StoredChildName != err.ChildName {
		return fmt.Sprintf(childRenameConflictErrorFormat, err.ParentTaskID, err.StoredChildName, err.ChildName)
	}
	return fmt.Sprintf(childConflictErrorFormat, err.ChildName, err.ParentTaskID)
}

// ChildLimitExceededError identifies a parent that exceeds MaxChildTasks.
type ChildLimitExceededError struct {
	ParentTaskID string
}

func (err *ChildLimitExceededError) Error() string {
	return fmt.Sprintf(childLimitExceededErrorFormat, err.ParentTaskID)
}

// ChildResultLimitExceededError identifies joined results larger than the parent's contract.
type ChildResultLimitExceededError struct {
	ParentTaskID     string
	ResultBytes      int
	ResultLimitBytes int
}

func (err *ChildResultLimitExceededError) Error() string {
	return fmt.Sprintf(childResultLimitExceededErrorFormat, err.ParentTaskID)
}

type childCallKey struct {
	named           bool
	legacyChildName string
}

type childRequestBuilder func(childVersions, childContracts) ([]byte, error)

type childCall struct {
	done     chan struct{}
	joinName string
	name     string
	mode     childJoinMode
	request  []byte
	// joiners counts the duplicate calls that joined this entry, for the internal tests only. The
	// lock of the call guards it, and no production code reads it.
	joiners int
	value   any
	err     error
}

func validateChildJoin(joinName *string, count int) error {
	if joinName == nil {
		return nil
	}
	if !utf8.ValidString(*joinName) || strings.IndexByte(*joinName, 0) >= 0 {
		return errors.New(invalidChildJoinNameMessage)
	}
	if err := validateDurableName(*joinName, childJoinLabelValue); err != nil {
		return err
	}
	if count == 0 {
		return errors.New(emptyChildJoinMessage)
	}
	return nil
}

// RunChild creates one named child or joins its retained result after parent replay.
func (handler *HandlerContext) RunChild(
	name string,
	taskType string,
	payload any,
	options ...EnqueueOptions,
) (any, error) {
	return handler.runChild(nil, name, taskType, payload, options...)
}

// RunChildIn creates one child in a named join. Replay named joins in the same order.
func (handler *HandlerContext) RunChildIn(
	joinName string, name string, taskType string, payload any, options ...EnqueueOptions,
) (any, error) {
	return handler.runChild(&joinName, name, taskType, payload, options...)
}

func (handler *HandlerContext) runChild(
	joinName *string, name string, taskType string, payload any, options ...EnqueueOptions,
) (any, error) {
	if err := handler.rejectOnFastTier(fastTierChildTasksFeature); err != nil {
		return nil, err
	}
	if err := validateChildJoin(joinName, 1); err != nil {
		return nil, err
	}
	if len(options) > 1 {
		return nil, fmt.Errorf(tooManyChildOptionsMessage, ErrInvalidEnqueueOptions)
	}
	if err := validateDurableName(name, childLabelValue); err != nil {
		return nil, err
	}
	childOptions := EnqueueOptions{}
	if len(options) == 1 {
		childOptions = options[0]
	}
	if err := validateChildJoinOptions(joinName, childOptions); err != nil {
		return nil, err
	}
	if joinName != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		payload = json.RawMessage(encoded)
	}
	build := func(versions childVersions, contracts childContracts) ([]byte, error) {
		request, err := handler.serializeChildRequest(
			name, taskType, payload, childOptions, versions, contracts,
		)
		if err != nil {
			return nil, err
		}
		return json.Marshal(request)
	}
	return handler.sharedChildCall(joinName, name, emptyString, build, func(encoded []byte) (any, error) {
		return handler.createChild(joinName, name, encoded, build)
	})
}

func (handler *HandlerContext) sharedChildCall(
	joinName *string, name string, mode childJoinMode, build childRequestBuilder, create func([]byte) (any, error),
) (any, error) {
	key := childCallKey{legacyChildName: name}
	var join string
	var request []byte
	var err error
	if joinName != nil {
		key = childCallKey{named: true}
		join = *joinName
		request, err = build(nil, nil)
	} else {
		request, err = handler.initialChildRequest(nil, build)
	}
	if err != nil {
		return nil, err
	}
	handler.child.Lock()
	if handler.children == nil {
		handler.children = make(map[childCallKey]*childCall)
	}
	if pending := handler.children[key]; pending != nil {
		if pending.joinName != join || pending.name != name || pending.mode != mode || !bytes.Equal(pending.request, request) {
			handler.child.Unlock()
			if mode != emptyString {
				if joinName == nil {
					return nil, &ChildLimitExceededError{ParentTaskID: handler.Task.ID}
				}
				name = childSetNameValue
			}
			return nil, &ChildConflictError{ParentTaskID: handler.Task.ID, ChildName: name}
		}
		pending.joiners++
		handler.child.Unlock()
		select {
		case <-pending.done:
			return pending.value, pending.err
		case <-handler.context.Done():
			return nil, context.Cause(handler.context)
		}
	}
	pending := &childCall{done: make(chan struct{}), joinName: join, name: name, mode: mode, request: request}
	handler.children[key] = pending
	handler.child.Unlock()

	// A panic still releases every duplicate and removes the in-flight entry. The duplicates
	// receive an error, and the panic continues to the worker.
	completed := false
	defer func() {
		if !completed {
			label := childLabelValue
			if mode != emptyString {
				label, name = childSetLabelValue, string(mode)
			}
			pending.value, pending.err = nil, fmt.Errorf(durableCallPanickedFormat, label, name)
		}
		handler.child.Lock()
		delete(handler.children, key)
		close(pending.done)
		handler.child.Unlock()
	}()
	if joinName != nil {
		request, pending.err = handler.initialChildRequest(joinName, build)
	}
	if pending.err == nil {
		pending.value, pending.err = create(request)
	}
	completed = true
	return pending.value, pending.err
}

func (handler *HandlerContext) createChild(
	joinName *string,
	name string,
	request []byte,
	build childRequestBuilder,
) (any, error) {
	write := func(request []byte) (map[string]any, error) {
		if err := context.Cause(handler.context); err != nil {
			return nil, err
		}
		statement := createChildStatementName
		args := []any{handler.Task.ID, handler.workerID, handler.Task.FenceToken, name, request}
		if joinName != nil {
			statement = createChildInStatementName
			args = append(args, *joinName)
		}
		rows, err := queryFencedWrite(handler.context, handler.executor, protocolStatementRegistry[statement], args...)
		if err != nil {
			return nil, err
		}
		if len(rows) != 1 {
			return nil, errors.New(invalidChildResultMessage)
		}
		return rows[0], nil
	}
	row, err := write(request)
	if err != nil {
		return nil, err
	}
	if row, err = handler.replayedChildRequest(joinName, row, request, build, write); err != nil {
		return nil, err
	}
	status, _ := row[rowStatusField].(string)
	if status == childCreatedValue || status == childCompletedValue {
		handler.logChildEvent(childProcessedLogMessage, status, slog.String(childNameAttribute, name))
	}
	switch status {
	case childCreatedValue:
		handler.suspended.Store(true)
		handler.cancel(errChildSuspension)
		return nil, errChildSuspension
	case childCompletedValue:
		return decodedJSON(row[rowResultField])
	case durableStaleValue:
		return nil, &ChildLeaseLostError{ParentTaskID: handler.Task.ID}
	case durableConflictValue:
		storedName, _ := row[rowStoredChildNameField].(string)
		return nil, &ChildConflictError{ParentTaskID: handler.Task.ID, ChildName: name, StoredChildName: storedName}
	case durableLimitExceededValue:
		return nil, &ChildLimitExceededError{ParentTaskID: handler.Task.ID}
	case childResultTooLargeValue:
		return nil, handler.childResultLimitError(row)
	default:
		return nil, fmt.Errorf(unknownChildStatusFormat, status)
	}
}

// logChildEvent writes workhorse.task.child_processed for the parent task, as TypeScript does: the
// parent ID, the queue of the parent, the child status, the worker, and the child name or the child
// count.
func (handler *HandlerContext) logChildEvent(message, status string, attribute slog.Attr) {
	if handler.logger == nil {
		return
	}
	logWorkerEvent(handler.context, handler.logger, slog.LevelInfo, childProcessedEvent, message, func() []any {
		return []any{
			slog.String(taskIDAttribute, handler.Task.ID),
			slog.String(queueNameAttribute, handler.Task.Queue),
			attribute,
			slog.String(childStatusAttribute, status),
			slog.String(workerIDAttribute, handler.workerID),
		}
	})
}

// RunChildren creates one bounded child set or joins its results after parent replay.
// Results retain request order, while Name provides stable keyed lookup to callers.
func (handler *HandlerContext) RunChildren(children []ChildTaskRequest) ([]ChildResult, error) {
	return handler.runChildren(nil, children)
}

// RunChildrenIn returns the outcome of each child in a named join, in request order.
func (handler *HandlerContext) RunChildrenIn(joinName string, children []ChildTaskRequest) ([]ChildResult, error) {
	return handler.runChildren(&joinName, children)
}

func (handler *HandlerContext) runChildren(joinName *string, children []ChildTaskRequest) ([]ChildResult, error) {
	value, err := handler.createChildSet(joinName, children, childSettledModeValue)
	if err != nil {
		return nil, err
	}
	return value.([]ChildResult), nil
}

// RunChildrenAll preserves propagation semantics and returns only successful child results.
func (handler *HandlerContext) RunChildrenAll(children []ChildTaskRequest) ([]ChildSuccessResult, error) {
	return handler.runChildrenAll(nil, children)
}

// RunChildrenAllIn returns the results of a named join when all its children succeed.
func (handler *HandlerContext) RunChildrenAllIn(joinName string, children []ChildTaskRequest) ([]ChildSuccessResult, error) {
	return handler.runChildrenAll(&joinName, children)
}

func (handler *HandlerContext) runChildrenAll(joinName *string, children []ChildTaskRequest) ([]ChildSuccessResult, error) {
	value, err := handler.createChildSet(joinName, children, childAllSuccessModeValue)
	if err != nil {
		return nil, err
	}
	return value.([]ChildSuccessResult), nil
}

func (handler *HandlerContext) createChildSet(joinName *string, children []ChildTaskRequest, mode childJoinMode) (any, error) {
	if err := handler.rejectOnFastTier(fastTierChildTasksFeature); err != nil {
		return nil, err
	}
	if err := validateChildJoin(joinName, len(children)); err != nil {
		return nil, err
	}
	if len(children) > MaxChildTasks {
		return nil, &ChildLimitExceededError{ParentTaskID: handler.Task.ID}
	}
	names := make(map[string]struct{}, len(children))
	for _, child := range children {
		if err := validateDurableName(child.Name, childLabelValue); err != nil {
			return nil, err
		}
		if _, exists := names[child.Name]; exists {
			return nil, errors.New(uniqueChildNamesMessage)
		}
		names[child.Name] = struct{}{}
	}
	// Every child's options are checked before the first contract read of the set.
	for index, child := range children {
		if err := validateChildJoinOptions(joinName, child.Options); err != nil {
			return nil, fmt.Errorf(childRequestErrorFormat, index+1, err)
		}
	}
	if joinName != nil {
		children = slices.Clone(children)
		for index, child := range children {
			encoded, err := json.Marshal(child.Payload)
			if err != nil {
				return nil, err
			}
			children[index].Payload = json.RawMessage(encoded)
		}
	}
	build := func(versions childVersions, contracts childContracts) ([]byte, error) {
		requests := make([]childSetInput, len(children))
		for index, child := range children {
			request, err := handler.serializeChildRequest(
				child.Name, child.Type, child.Payload, child.Options, versions, contracts,
			)
			if err != nil {
				return nil, fmt.Errorf(childRequestErrorFormat, index+1, err)
			}
			requests[index] = childSetInput{Name: child.Name, Request: request}
		}
		return json.Marshal(requests)
	}
	return handler.sharedChildCall(joinName, emptyString, mode, build, func(encoded []byte) (any, error) {
		return handler.createChildren(joinName, encoded, mode, build)
	})
}

func (handler *HandlerContext) createChildren(
	joinName *string,
	requests []byte,
	mode childJoinMode,
	build childRequestBuilder,
) (any, error) {
	write := func(requests []byte) (map[string]any, error) {
		if err := context.Cause(handler.context); err != nil {
			return nil, err
		}
		statement := createChildrenStatementName
		args := []any{handler.Task.ID, handler.workerID, handler.Task.FenceToken, requests, mode}
		if joinName != nil {
			statement = createChildrenInStatementName
			args = append(args, *joinName)
		}
		rows, err := queryFencedWrite(handler.context, handler.executor, protocolStatementRegistry[statement], args...)
		if err != nil {
			return nil, err
		}
		if len(rows) != 1 {
			return nil, errors.New(invalidChildrenResultMessage)
		}
		return rows[0], nil
	}
	row, err := write(requests)
	if err != nil {
		return nil, err
	}
	if row, err = handler.replayedChildRequest(joinName, row, requests, build, write); err != nil {
		return nil, err
	}
	status, _ := row[rowStatusField].(string)
	if status == childCreatedValue || status == childCompletedValue {
		count := 0
		if children, err := decodeChildSetRows(row[rowChildrenField]); err == nil {
			count = len(children)
		}
		handler.logChildEvent(childSetProcessedLogMessage, status, slog.Int(childCountAttribute, count))
	}
	switch status {
	case childCreatedValue:
		handler.suspended.Store(true)
		handler.cancel(errChildSuspension)
		return nil, errChildSuspension
	case childCompletedValue:
		return orderedChildResults(row[rowChildrenField], mode)
	case durableStaleValue:
		return nil, &ChildLeaseLostError{ParentTaskID: handler.Task.ID}
	case durableConflictValue:
		return nil, &ChildConflictError{ParentTaskID: handler.Task.ID, ChildName: childSetNameValue}
	case durableLimitExceededValue:
		return nil, &ChildLimitExceededError{ParentTaskID: handler.Task.ID}
	case childResultTooLargeValue:
		return nil, handler.childResultLimitError(row)
	default:
		return nil, fmt.Errorf(unknownChildrenStatusFormat, status)
	}
}

func (handler *HandlerContext) childResultLimitError(row map[string]any) error {
	resultBytes, _ := integer(row[rowResultBytesField])
	resultLimitBytes, _ := integer(row[rowResultLimitBytesField])
	return &ChildResultLimitExceededError{
		ParentTaskID: handler.Task.ID, ResultBytes: resultBytes, ResultLimitBytes: resultLimitBytes,
	}
}

// childVersions maps a child name to the contract version and the queue its existing task carries.
// A nil version records a child created without a contract, and a name it omits takes the current
// contract.
type childVersions map[string]storedChild

// storedChild is the contract version and the queue of an existing child. A replayed request with no
// queue keeps that queue, so a child created before the queue of the parent became the default does
// not conflict.
type storedChild struct {
	version *string
	queue   string
}

type childContractKey struct {
	taskType string
	pinned   bool
	version  string
}

// childContracts caches the contracts one child request build loads.
type childContracts map[childContractKey]*payloadContract

// initialChildRequest builds the request under the current contracts. When those contracts reject
// a payload, a replayed parent builds again with each existing child at the version it was created
// under. PostgreSQL still rejects a request that differs from the accepted one.
func (handler *HandlerContext) initialChildRequest(joinName *string, build childRequestBuilder) ([]byte, error) {
	encoded, err := build(nil, make(childContracts))
	var validation *TaskContractValidationError
	if err == nil {
		return encoded, nil
	}
	if !errors.As(err, &validation) {
		return nil, handler.childLookupError(err)
	}
	versions, loadErr := handler.acceptedChildVersions(joinName)
	if loadErr != nil {
		return nil, handler.childLookupError(loadErr)
	}
	if len(versions) == 0 {
		return nil, err
	}
	accepted, acceptedErr := build(versions, make(childContracts))
	if acceptedErr != nil {
		if errors.As(acceptedErr, &validation) {
			return nil, err
		}
		return nil, handler.childLookupError(acceptedErr)
	}
	return accepted, nil
}

// childLookupError returns the handler's cancellation cause when a contract lookup failed after the
// handler context ended, so a lost lease surfaces as LeaseLostError rather than context.Canceled.
func (handler *HandlerContext) childLookupError(err error) error {
	if cause := context.Cause(handler.context); cause != nil {
		return cause
	}
	return err
}

// replayedChildRequest retries a conflict once with each existing child stamped with the contract
// version it was created under. PostgreSQL compares a replayed request with the accepted one,
// contract stamp included, so a contract change since the first activation would otherwise conflict.
func (handler *HandlerContext) replayedChildRequest(
	joinName *string,
	row map[string]any,
	request []byte,
	build childRequestBuilder,
	write func([]byte) (map[string]any, error),
) (map[string]any, error) {
	if status, _ := row[rowStatusField].(string); status != durableConflictValue {
		return row, nil
	}
	versions, err := handler.acceptedChildVersions(joinName)
	if err != nil {
		return nil, handler.childLookupError(err)
	}
	if len(versions) == 0 {
		return row, nil
	}
	accepted, err := build(versions, make(childContracts))
	if err != nil {
		var validation *TaskContractValidationError
		if errors.As(err, &validation) {
			return row, nil
		}
		return nil, handler.childLookupError(err)
	}
	if bytes.Equal(accepted, request) {
		return row, nil
	}
	return write(accepted)
}

// acceptedChildVersions returns the contract version and queue of each child in this join.
func (handler *HandlerContext) acceptedChildVersions(joinName *string) (childVersions, error) {
	statement := taskChildStatementName
	var selector any = MaxChildTasks + 1
	if joinName != nil {
		statement, selector = taskChildInStatementName, *joinName
	}
	edges, err := handler.executor.Query(handler.context, internalStatementRegistry[statement], handler.Task.ID, selector)
	if err != nil {
		return nil, err
	}
	versions := make(childVersions)
	for _, edge := range edges {
		if parent, _ := uuidString(edge[rowParentTaskIDField]); !strings.EqualFold(parent, handler.Task.ID) {
			continue
		}
		name, nameOK := edge[rowChildNameField].(string)
		childID, idOK := uuidString(edge[rowChildTaskIDField])
		if !nameOK || !idOK {
			return nil, errors.New(invalidChildResultMessage)
		}
		rows, err := handler.executor.Query(handler.context, adminStatementRegistry[getTaskStatementName], childID)
		if err != nil {
			return nil, err
		}
		var stored storedChild
		if len(rows) == 1 {
			if value, ok := rows[0][rowContractVersionField].(string); ok {
				stored.version = &value
			}
			stored.queue, _ = rows[0][rowQueueNameField].(string)
		}
		versions[name] = stored
	}
	return versions, nil
}

// serializeChildRequest renders the create-child request for one child. A contracted child carries
// the contract PostgreSQL holds now, because a child write has no stale-contract retry. A name in
// versions stamps that contract version instead, or none when the version is nil.
func (handler *HandlerContext) serializeChildRequest(
	name string,
	taskType string,
	payload any,
	options EnqueueOptions,
	versions childVersions,
	contracts childContracts,
) (childEnqueueInput, error) {
	queueName := options.Queue
	if stored, ok := versions[name]; ok && queueName == emptyString {
		queueName = stored.queue
	}
	if queueName == emptyString {
		// A request with no queue goes to the queue of the parent task.
		queueName = handler.Task.Queue
	}
	maxAttempts := options.MaxAttempts
	if maxAttempts == 0 {
		maxAttempts = defaultMaxAttempts
	}
	request := childEnqueueInput{
		Queue: queueName, Type: taskType, Payload: payload, Priority: options.Priority,
		HandlerVersion:  options.HandlerVersion,
		PayloadMaxBytes: defaultTaskValueMaxBytes, ResultMaxBytes: defaultTaskValueMaxBytes,
		SensitivePayloadKeys: []string{}, SensitiveResultKeys: []string{},
		TraceContext: handler.Task.TraceContext, ConcurrencyKey: nilIfEmpty(options.ConcurrencyKey),
		Budget:             nilIfEmpty(options.Budget),
		BudgetCost:         wireBudgetCost(options.BudgetCost),
		ExecutionTimeoutMS: nilIfZero(options.ExecutionTimeoutMS), MaxAttempts: maxAttempts,
		RetryPolicy: options.RetryPolicy, Tags: append([]string{}, options.Tags...),
		CancelWithParent: options.CancelWithParent,
	}
	if options.RunAt != nil {
		formatted := formatTimestamp(*options.RunAt)
		request.RunAt = &formatted
	}
	if options.Deadline != nil {
		formatted := formatTimestamp(*options.Deadline)
		request.Deadline = &formatted
	}
	if contracts == nil {
		return request, nil
	}
	contract, err := handler.childContract(name, taskType, versions, contracts)
	if err != nil {
		return childEnqueueInput{}, err
	}
	if contract == nil {
		return request, nil
	}
	if err := contract.validatePayload(taskType, payload); err != nil {
		return childEnqueueInput{}, err
	}
	request.ContractVersion = contract.version
	request.PayloadMaxBytes = contract.payloadMaxBytes
	request.ResultMaxBytes = contract.resultMaxBytes
	request.SensitivePayloadKeys = contract.sensitivePayloadKeys
	request.SensitiveResultKeys = contract.sensitiveResultKeys
	return request, nil
}

func validateChildJoinOptions(joinName *string, options EnqueueOptions) error {
	if joinName != nil {
		return validateNamedChildOptions(options)
	}
	return validateChildOptions(options)
}

func validateChildOptions(options EnqueueOptions) error {
	if options.HandlerVersion != nil {
		return fmt.Errorf(unsupportedHandlerVersionMessage, ErrInvalidEnqueueOptions)
	}
	return validateNamedChildOptions(options)
}

// validateNamedChildOptions checks the queue name and the enqueue options that a child request can use.
// It does not check the task type: the replay of a parent that an earlier release started must get
// its stored child, and PostgreSQL refuses a new child with a longer type (ADR 0133).
func validateNamedChildOptions(options EnqueueOptions) error {
	if err := checkQueueName(options.Queue); err != nil {
		return err
	}
	if options.HandlerVersion != nil && !validHandlerVersion(*options.HandlerVersion) {
		return fmt.Errorf(invalidHandlerVersionFormat, ErrInvalidEnqueueOptions)
	}
	if err := validateCommonEnqueueOptions(options); err != nil {
		return err
	}
	if options.Idempotency != nil || options.Debounce != nil || options.Throttle != nil || options.Dependencies != nil {
		return fmt.Errorf(childKeyedOptionsMessage, ErrInvalidEnqueueOptions)
	}
	return nil
}

// childContract loads the contract a child request carries, reusing loads within one build.
func (handler *HandlerContext) childContract(
	name string,
	taskType string,
	versions childVersions,
	contracts childContracts,
) (*payloadContract, error) {
	stored, pinned := versions[name]
	version := stored.version
	key := childContractKey{taskType: taskType, pinned: pinned}
	var requested any
	if pinned {
		if version == nil {
			return nil, nil
		}
		key.version = *version
		requested = *version
	}
	if contract, ok := contracts[key]; ok {
		return contract, nil
	}
	contract, err := loadPayloadContract(handler.context, handler.executor, handler.contracts, taskType, requested)
	if err != nil {
		return nil, err
	}
	contracts[key] = contract
	return contract, nil
}

type childSetRow struct {
	Name    string         `json:"name"`
	Result  any            `json:"result"`
	Outcome map[string]any `json:"outcome"`
}

// decodeChildSetRows reads the children column once. pgx delivers jsonb already decoded, so
// that shape is walked directly; raw JSON from database/sql is unmarshalled once.
func decodeChildSetRows(value any) ([]childSetRow, error) {
	var encoded []byte
	switch value := value.(type) {
	case []byte:
		encoded = value
	case string:
		encoded = []byte(value)
	case []any:
		children := make([]childSetRow, len(value))
		for index, item := range value {
			document, ok := item.(map[string]any)
			if !ok {
				return nil, errors.New(invalidChildrenResultMessage)
			}
			name, ok := document[rowNameField].(string)
			if !ok {
				return nil, errors.New(invalidChildrenResultMessage)
			}
			outcome, _ := document[rowOutcomeField].(map[string]any)
			children[index] = childSetRow{Name: name, Result: document[rowResultField], Outcome: outcome}
		}
		return children, nil
	default:
		return nil, errors.New(invalidChildrenResultMessage)
	}
	var children []childSetRow
	if err := json.Unmarshal(encoded, &children); err != nil {
		return nil, errors.New(invalidChildrenResultMessage)
	}
	return children, nil
}

func orderedChildResults(value any, mode childJoinMode) (any, error) {
	children, err := decodeChildSetRows(value)
	if err != nil {
		return nil, err
	}
	if mode == childAllSuccessModeValue {
		results := make([]ChildSuccessResult, len(children))
		for index, child := range children {
			results[index] = ChildSuccessResult{Name: child.Name, Result: child.Result}
		}
		return results, nil
	}
	results := make([]ChildResult, len(children))
	for index, child := range children {
		var outcome ChildOutcome
		switch child.Outcome[rowStatusField] {
		case taskSucceededValue:
			outcome = ChildSucceeded{Result: child.Outcome[rowResultField]}
		case taskFailedValue:
			outcome = ChildFailed{Error: child.Outcome[rowErrorField]}
		case taskCanceledValue:
			outcome = ChildCanceled{Error: child.Outcome[rowErrorField]}
		default:
			return nil, errors.New(invalidChildrenResultMessage)
		}
		results[index] = ChildResult{Name: child.Name, Outcome: outcome}
	}
	return results, nil
}
