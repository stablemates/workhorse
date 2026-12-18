package workhorse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"iter"
	"log/slog"
	pseudorand "math/rand/v2"
	"os"
	"reflect"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"
)

// minimumDefaultHeartbeat is the smallest default heartbeat interval. It is the smallest supported
// interval in every SDK.
const minimumDefaultHeartbeat = 100 * time.Millisecond

const (
	defaultWorkerLease         = 30 * time.Second
	defaultWorkerPollInterval  = 250 * time.Millisecond
	defaultMaintenanceInterval = time.Second
	defaultRegistryInterval    = 5 * time.Second
	// ADR 0011 sets the routine offer at once a minute. PostgreSQL owns the global due decision,
	// so the offer rate does not have to follow the tick rate.
	defaultMaintenanceRoutineInterval = time.Minute
	// The deadline sits under the 30 second termination grace a container platform gives a process
	// by default, so the worker finishes its own shutdown before the platform sends SIGKILL.
	defaultShutdownGracePeriod = 25 * time.Second
	// Ruby, the JVM, and .NET refuse a longer grace too.
	maximumShutdownGracePeriod = 24 * time.Hour
	minimumWorkerLease         = 100 * time.Millisecond
	maximumWorkerLease         = 24 * time.Hour
	maximumWorkerConcurrency   = 100
	maximumVersionedTaskTypes  = 100
	workerPromotionLimit       = 100
	workerRecoveryLimit        = 100
	expirationRetryInterval    = 5 * time.Millisecond
	expirationRetryBudget      = time.Second
	expirationRetryMaximum     = time.Second
	maximumEmptyPollInterval   = 5 * time.Second
	notificationClaimDelay     = 50 * time.Millisecond
	// Claims in a row that only release their tasks before Run starts a release wait. A release
	// gives the task a new place behind the other ready tasks of its priority, so each claim of the
	// run reaches the next task (ADR 0126).
	releaseRunLimit = 10
	// How long a cancelled handler has to unwind before Run stops waiting for it. A handler that
	// honours its context returns well inside this window, so abandonment reports a handler that
	// ignored cancellation rather than one that was about to finish.
	handlerUnwindPeriod = 250 * time.Millisecond
	// minimumStartupBudget is the least time a worker with a dedicated heartbeat connection gives its
	// startup: the reservation and the compatibility check together. Startup owns no lease, so the
	// heartbeat interval alone is too short. The floor is a design choice (ADR 0071).
	minimumStartupBudget = 5 * time.Second
	// deregistrationTimeout bounds the last statement a stopping worker issues.
	deregistrationTimeout = time.Second
	// A worker whose task notification subscription is live polls only as a fallback, so it waits
	// the ceiling between empty claims. A worker without a live subscription starts at the shorter
	// interval and backs off toward the same ceiling.
	defaultNotificationPollInterval = maximumEmptyPollInterval
	// The worker claims a full-tier queue through claim_many for this long before it reads the
	// tier again, so a tier change reaches running workers.
	fastTierProbeInterval = 30 * time.Second
	// completionBatchLimit bounds both the completions one complete_many_and_claim call settles
	// and the tasks it claims, which is the statement's own per-call limit.
	completionBatchLimit = 100
)

func workerPollDelay(base time.Duration, consecutiveEmpty int, backoff bool) time.Duration {
	delay := base
	if backoff {
		delay = min(delay, maximumEmptyPollInterval)
		for range min(max(consecutiveEmpty-1, 0), 30) {
			if delay >= maximumEmptyPollInterval/2 {
				delay = maximumEmptyPollInterval
				break
			}
			delay *= 2
		}
	}
	return jitterDelay(delay)
}

// jitterDelay scales delay by a random factor from 0.9 through 1.1, with a floor of 1 millisecond.
// The jitter keeps workers that wait at the same time from waking at the same time.
func jitterDelay(delay time.Duration) time.Duration {
	jitter := 0.9 + pseudorand.Float64()*0.2
	return max(time.Millisecond, time.Duration(float64(delay)*jitter))
}

// claimPollBase is the wait base after an empty claim: the caller's PollInterval, or the default
// for the state of the subscription. A configured listener that is not live yet, or that
// reconnects, wakes nobody. So the worker polls at the polling-only base until a LISTEN succeeds.
func (worker *Worker) claimPollBase(listening bool) time.Duration {
	if worker.explicitPollInterval || listening {
		return worker.pollInterval
	}
	return defaultWorkerPollInterval
}

func resetTimer(timer *time.Timer, delay time.Duration) {
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	timer.Reset(delay)
}

type ownershipStatus string

// errExpirationNotDue reports that PostgreSQL kept refusing an expiration the local timer fired for.
var errExpirationNotDue = errors.New(expirationNotDueMessage)

// ErrStaleLease matches a lifecycle settlement rejected under an expired or superseded fence.
var ErrStaleLease = errors.New(staleLeaseMessage)

// ErrLeaseLost matches a handler cancellation caused by PostgreSQL rejecting its fence.
var ErrLeaseLost = errors.New(leaseLostMessage)

// ErrCancellationRequested matches cooperative cancellation requested by an operator.
var ErrCancellationRequested = errors.New(cancellationRequestedMessage)

// ErrDeadlineExceeded matches cancellation at a task's immutable deadline.
var ErrDeadlineExceeded = errors.New(deadlineExceededMessage)

// ErrExecutionTimeout matches cancellation after an attempt consumes its execution budget.
var ErrExecutionTimeout = errors.New(executionTimeoutMessage)

// ErrShutdownIncomplete matches a Run that returned with handlers still executing. Run cancels
// them at the shutdown grace period and stops renewing their leases, so PostgreSQL recovers their
// tasks, but it does not wait for goroutines it no longer controls. Those goroutines may still use
// the pool, so a caller that receives this error should end the process rather than close the pool
// and continue.
var ErrShutdownIncomplete = errors.New(shutdownIncompleteMessage)

// StaleLeaseError identifies the task whose fenced settlement PostgreSQL rejected.
type StaleLeaseError struct {
	TaskID string
}

func (err *StaleLeaseError) Error() string {
	return fmt.Sprintf(staleLeaseErrorFormat, ErrStaleLease, err.TaskID)
}

func (err *StaleLeaseError) Unwrap() error { return ErrStaleLease }

// LeaseLostError identifies the attempt whose fence PostgreSQL no longer accepts.
type LeaseLostError struct{ TaskID string }

func (err *LeaseLostError) Error() string {
	return leaseLostErrorMessage
}
func (err *LeaseLostError) Unwrap() error { return ErrLeaseLost }

// CancellationRequestedError identifies an operator cancellation delivered to a handler.
type CancellationRequestedError struct{ TaskID string }

func (err *CancellationRequestedError) Error() string {
	return fmt.Sprintf(taskLifecycleErrorFormat, ErrCancellationRequested, err.TaskID)
}
func (err *CancellationRequestedError) Unwrap() error { return ErrCancellationRequested }

// DeadlineExceededError identifies a task whose immutable deadline cancelled its handler.
type DeadlineExceededError struct{ TaskID string }

func (err *DeadlineExceededError) Error() string {
	return fmt.Sprintf(taskLifecycleErrorFormat, ErrDeadlineExceeded, err.TaskID)
}
func (err *DeadlineExceededError) Unwrap() error { return ErrDeadlineExceeded }

// ExecutionTimeoutError identifies an attempt whose active execution budget was consumed.
type ExecutionTimeoutError struct {
	TaskID  string
	Attempt int
}

func (err *ExecutionTimeoutError) Error() string {
	return fmt.Sprintf(attemptLifecycleErrorFormat, ErrExecutionTimeout, err.TaskID, err.Attempt)
}
func (err *ExecutionTimeoutError) Unwrap() error { return ErrExecutionTimeout }

// ClaimedTask is PostgreSQL's immutable snapshot of one fenced attempt.
type ClaimedTask struct {
	ID                 string
	Queue              string
	Type               string
	Priority           int
	Payload            any
	ContractVersion    *string
	ResultMaxBytes     int
	RedactErrorDetails bool
	TraceContext       any
	Attempt            int
	MaxAttempts        int
	RetryPolicy        map[string]any
	Deadline           *time.Time
	ExecutionTimeout   time.Duration
	AttemptTimeout     *time.Time
	FenceToken         int64
	LeaseExpiresAt     time.Time
	// claimSentAt is when this worker sent the claim request. The lease watchdog measures from it,
	// so a claim that took a long time to answer shortens the watchdog instead of overrunning it.
	claimSentAt time.Time
	// payloadError records a payload the worker could not decode. The attempt fails through the
	// ordinary failure path, so one unreadable row never ends Run.
	payloadError error
	// fastTier marks a task claimed from a fast-tier queue. Its handler context rejects durable
	// features, and its completion goes through the batched statement.
	fastTier bool
	// slot is the dispatch slot the task runs in. It is nil outside Run's dispatch loop.
	slot *dispatchSlot
}

// Handler processes one claimed payload with fenced durable operations outside a transaction.
type Handler func(context.Context, any, *HandlerContext) (any, error)

// Typed adapts a handler that takes its payload as P, so the handler reads fields instead of
// asserting types on decoded JSON. Register the result with Worker.Handle.
//
// The adapter encodes the decoded payload as JSON and decodes it into P with encoding/json. It
// ignores unknown fields, and a field the payload omits keeps its zero value, so a payload contract
// is what makes a field required. The worker reads a JSON number as a float64, so an integer
// beyond the portable bound that docs/parity.md states reaches an integer field rounded. If the
// payload does not decode into P, the handler does not run and the attempt fails with a
// PayloadDecodeError under the task's retry policy.
func Typed[P any](handler func(context.Context, P, *HandlerContext) (any, error)) Handler {
	if handler == nil {
		panic(nilWorkerHandlerMessage)
	}
	return func(ctx context.Context, payload any, durability *HandlerContext) (any, error) {
		decoded, err := decodeValue[P](payload)
		if err != nil {
			return nil, &PayloadDecodeError{Err: err}
		}
		return handler(ctx, decoded, durability)
	}
}

// DecodeValue decodes a value that a durable operation returned, such as a checkpoint result, a
// signal payload, or a human wait response, into T. It applies the JSON rules of Typed.
//
// A durable operation returns decoded JSON, so a checkpoint whose operation returned a struct gives
// back a map. DecodeValue encodes the value as JSON again and decodes it into T, so it also accepts
// a value of any other type that encodes as the JSON of T.
func DecodeValue[T any](value any) (T, error) {
	decoded, err := decodeValue[T](value)
	if err != nil {
		return decoded, fmt.Errorf(undecodableValueFormat, err)
	}
	return decoded, nil
}

func decodeValue[T any](value any) (T, error) {
	var decoded T
	encoded, err := json.Marshal(value)
	if err != nil {
		return decoded, err
	}
	err = json.Unmarshal(encoded, &decoded)
	return decoded, err
}

// PayloadDecodeError reports a task payload that the worker could not decode. The payload is not
// valid JSON, or it does not decode into the payload type of a Typed handler. The attempt fails
// under the task's retry policy, and the failure envelope records the name PayloadDecodeError.
type PayloadDecodeError struct {
	// Err is the decoding error.
	Err error
}

func (err *PayloadDecodeError) Error() string { return fmt.Sprintf(undecodablePayloadFormat, err.Err) }

// Unwrap returns the decoding error.
func (err *PayloadDecodeError) Unwrap() error { return err.Err }

// WorkerOptions configures a bounded worker with notification-assisted polling.
type WorkerOptions struct {
	Queue         string
	Queues        []string
	WorkerName    *string
	Concurrency   int
	LeaseDuration time.Duration
	// HeartbeatInterval defaults to the larger of 100 ms and a third of LeaseDuration, and it must
	// be shorter than LeaseDuration. The smallest supported value is 100 ms. The worker accepts a
	// shorter value, but on a loaded host it can renew no lease.
	HeartbeatInterval time.Duration
	// PollInterval is the wait after an empty claim. It accepts a whole number of milliseconds from
	// 1 ms through 2147483647 ms, and zero selects the default (ADR 0112).
	PollInterval time.Duration
	// MaintenanceInterval sets the tick cadence. It defaults to one second. MaintenanceInterval,
	// MaintenanceRoutineInterval, and RegistryInterval each accept a whole number of milliseconds
	// from 100 ms through 2147483647 ms, and zero selects the default (ADR 0112).
	MaintenanceInterval time.Duration
	// MaintenanceRoutineInterval bounds how often this worker offers the slow retention routines
	// to PostgreSQL. It defaults to one minute and never runs faster than MaintenanceInterval.
	MaintenanceRoutineInterval time.Duration
	// RegistryInterval sets the registry refresh cadence. It defaults to five seconds. A zero
	// value selects the default; DisableRegistry turns registration off.
	RegistryInterval time.Duration
	// DisableRegistry skips registration, so operator surfaces neither see nor pause this worker.
	// An unregistered worker does not shorten the expired-lease scan spacing, which follows the
	// shortest maintenance interval among live registered workers. While any are live, an expired
	// lease can wait up to that interval for recovery.
	DisableRegistry      bool
	ScheduleNamespaces   []string
	ScheduleCatchupLimit int
	ShutdownGracePeriod  time.Duration
	PollingOnly          bool
	// Cohorts splits the slots into fixed shares for fast-tier dispatch (ADR 0076). It takes 1
	// through Concurrency. Zero selects the default: one cohort below concurrency 8, otherwise one
	// per 8 slots between 2 and 8, and never more than the pool connections the worker leaves spare.
	Cohorts int
	// Logger receives the log records of the worker. Nil writes each record to standard output as
	// one JSON line, at the threshold of WORKHORSE_LOG_LEVEL (ADR 0131). The worker does not read
	// slog.Default(): an application that wants its slog default passes slog.Default(). If the
	// handler of Logger panics, the worker drops that record and continues. A logger panic never
	// changes the settlement of an attempt.
	Logger *slog.Logger
	// OnRegistrationError receives a failed registry write. The worker keeps running. If the
	// callback panics, the worker recovers, logs the failure through Logger, and continues. It logs
	// at most one such failure in each minute.
	OnRegistrationError func(error)
	// RetryDelay overrides the delay the persisted retry policy would choose, for one failed
	// attempt. It returns nil to leave the choice to the policy, which is what a worker without
	// this option always does. Otherwise it returns a duration from 0 through 2147483647 ms. The
	// worker rounds the duration to the nearest millisecond, half up. A negative duration, or one
	// that rounds above the limit, makes the failure settlement return an error before fail_v1. If
	// the callback panics, the attempt fails with a HandlerPanicError, and the persisted retry policy
	// chooses the delay.
	RetryDelay func(attempt int, task ClaimedTask) *time.Duration
}

// Worker claims and settles tasks through a caller-owned pool.
type Worker struct {
	pool           *pgxpool.Pool
	queues         []string
	queueCursorMu  sync.Mutex
	nextQueueIndex int
	// queueAskedAt holds, per queue, when a claim last asked that queue for tasks, plain or fused.
	// A worker with more than one queue reads it, so a fused refill cannot keep the other queues
	// from a claim (ADR 0076, rule 17). queueCursorMu guards it because claims overlap.
	queueAskedAt map[string]time.Time
	// fullTierUntil holds, per queue, when the worker next probes a queue that read or answered as
	// full tier. fullTierMu guards it because claims overlap.
	fullTierMu    sync.Mutex
	fullTierUntil map[string]time.Time
	// fastTierQueues holds the queues whose last claim PostgreSQL answered on the fast tier.
	fastTierQueues    map[string]struct{}
	workerID          string
	workerName        *string
	concurrency       int
	cohorts           int
	leaseDuration     time.Duration
	heartbeatInterval time.Duration
	// heartbeatRoundBound is the deadline of one heartbeat round (heartbeatRoundBoundFor). Rounds
	// start on a fixed schedule, so after one timed-out round the next round still ends before the
	// lease when 2 × heartbeatInterval + heartbeatRoundBound < leaseDuration, as with the defaults.
	heartbeatRoundBound time.Duration
	// startupBudget is max(heartbeatInterval, minimumStartupBudget). Run and RunOnce reserve the
	// heartbeat connection and run the compatibility check inside it.
	startupBudget time.Duration
	pollInterval  time.Duration
	// explicitPollInterval records that the caller set PollInterval. Otherwise the claim wait
	// follows the state of the subscription (claimPollBase).
	explicitPollInterval bool
	maintenanceInterval  time.Duration
	// maintenanceRoutineInterval and lastRoutineOffer gate the slow routines. RunOnce and the
	// maintenance loop both offer them, so the last offer is shared state. lastRoutineOffer holds
	// the start of the last pass that offered the routines, in nanoseconds, and 0 before it.
	maintenanceRoutineInterval time.Duration
	lastRoutineOffer           atomic.Int64
	// lastTickStart holds the start of the last pass whose tick and due routines succeeded.
	lastTickStart atomic.Int64
	// routineClock measures the routine cadence. It is sinceMonotonicEpoch, so a step of the wall
	// clock does not change the cadence. Tests replace it.
	routineClock         func() time.Duration
	registryInterval     time.Duration
	registryEnabled      bool
	hostname             string
	instanceID           string
	scheduleNamespaces   []string
	scheduleCatchupLimit int
	shutdownGracePeriod  time.Duration
	pollingOnly          bool
	logger               *slog.Logger
	metrics              *workerMetrics
	runPermit            chan struct{}
	// handlersMu guards handlers. Handle and HandleBatch can run while Run or RunOnce reads the map.
	handlersMu           sync.RWMutex
	handlers             map[string]registeredHandler
	versionedTaskTypes   int
	compatibility        *CachedCompatibilityCheck
	onRegistrationError  func(error)
	registrationReporter reporterFailures
	retryDelay           func(attempt int, task ClaimedTask) *time.Duration
	contracts            contractCache
	activeSlots          atomic.Int64
	draining             atomic.Bool
	remotelyPaused       atomic.Bool
	registered           atomic.Bool
	// registrationLogMu guards loggedRegistration, the state that the last
	// workhorse.worker.registered record named. Nil means that no registration was logged.
	registrationLogMu  sync.Mutex
	loggedRegistration *workerRegistrationState
	heartbeatMu        sync.Mutex
	heartbeatMembers   map[*heartbeatMember]struct{}
	heartbeatWake      chan struct{}
	heartbeatRunning   bool
	heartbeatLease     *heartbeatConnectionLease
	// heartbeatRound sends the heartbeat statements of one round and returns the status of each
	// member, in the order of members. It is queryHeartbeatRound outside tests.
	heartbeatRound func(members []*heartbeatMember, deadline time.Time) ([]ownershipStatus, error)
	// expireOwned asks PostgreSQL once to expire an attempt while its handler runs
	// (expireOwnedOnce). Internal tests replace it to order its answer against heartbeat answers.
	expireOwned func(ctx context.Context, task ClaimedTask) (ownershipStatus, error)
	// observeEmptyWait receives the empty-claim wait before the dispatch loop waits: its deadline,
	// and whether a wake can end it. A zero deadline means no wait. It is nil outside tests.
	observeEmptyWait func(deadline time.Time, wakeable bool)
	completions      completionBatcher
	// claimConnection is holdClaimConnection outside tests. A claim and a fused completion take
	// their connection through it before they read the claim gate.
	claimConnection func(ctx context.Context, executor Executor) (Executor, func(), error)
	// slotsMu guards the count of each runSlots and the move of that count to endedRunSlots.
	slotsMu sync.Mutex
	// endedRunSlots counts the handler slots that executions of an ended run still hold. A later
	// run subtracts them from its free slots, so the handlers of all runs stay within the
	// concurrency. endedRunSlotFreed wakes the dispatch loop when one of these slots is free.
	endedRunSlots     atomic.Int64
	endedRunSlotFreed chan struct{}
}

type heartbeatMember struct {
	ctx           context.Context
	task          ClaimedTask
	cancelHandler context.CancelCauseFunc
	result        chan ownershipResult
	renewed       chan acceptedRenewal
	// leaseEnd is the end of the attempt's local lease window, which the supervising goroutine
	// moves on each accepted renewal. A busy retry never runs past it. Write it only through
	// publishLeaseEnd.
	leaseEnd atomic.Pointer[time.Time]
	// acceptedUntil is the end of the window that the latest accepted round granted. Only the
	// heartbeat loop reads and writes it, one round at a time. The supervising goroutine applies the
	// same renewal later, so leaseEnd can still show the window before it when the next round ends.
	acceptedUntil time.Time
	// expiring is set while an expire_owned request of the supervising goroutine is in flight. A
	// stale heartbeat answer can then come from that expiry itself, so it does not cancel the
	// handler: the expiry answer selects the cause.
	expiring atomic.Bool
}

// publishLeaseEnd stores a new copy of end for the heartbeat loop to read. A published value never
// changes, so the loop can read it while the supervising goroutine applies a later renewal.
func (member *heartbeatMember) publishLeaseEnd(end time.Time) {
	member.leaseEnd.Store(&end)
}

// acceptedRenewal is one renewal that PostgreSQL accepted. sentAt is when the round's request was
// sent, which is when the granted lease started. answeredAt is when the answer arrived. Both carry
// the monotonic clock.
type acceptedRenewal struct {
	sentAt     time.Time
	answeredAt time.Time
}

// renew reports an accepted renewal to the supervising goroutine without blocking. It reports false
// when an earlier renewal still waits in the channel and this one is dropped: the watchdog then
// applies only the earlier one.
func (member *heartbeatMember) renew(renewal acceptedRenewal) bool {
	select {
	case member.renewed <- renewal:
		return true
	default:
		return false
	}
}

// deliver hands the first ownership result to the supervising goroutine without blocking. The
// heartbeat loop is shared by every member, so a later result for the same member is dropped.
func (member *heartbeatMember) deliver(result ownershipResult) {
	select {
	case member.result <- result:
	default:
	}
}

type fencedLease struct {
	taskID     string
	workerID   string
	fenceToken int64
}

func (lease fencedLease) parameters() []any {
	return []any{lease.taskID, lease.workerID, lease.fenceToken}
}

// NewWorker constructs a bounded worker over a caller-owned pool. It refuses a pool whose maximum
// size is below 3, because the worker holds a dedicated heartbeat connection (ADR 0071). It reads
// WORKHORSE_LOG_LEVEL and OTEL_SERVICE_NAME, and refuses an invalid WORKHORSE_LOG_LEVEL also when
// options.Logger is set (ADR 0131).
func NewWorker(pool *pgxpool.Pool, options WorkerOptions) (*Worker, error) {
	if pool == nil {
		return nil, errors.New(nilWorkerPoolMessage)
	}
	logThreshold, err := readLogThreshold(os.Getenv(logLevelVariable))
	if err != nil {
		return nil, err
	}
	// The worker holds a dedicated heartbeat connection, borrows one connection for the
	// compatibility check, and listens on one more unless it polls only (ADR 0071).
	if pool.Config().MaxConns < 3 {
		return nil, fmt.Errorf(workerHeartbeatCapacityErrorFormat, pool.Config().MaxConns)
	}
	if options.Queue != emptyString && len(options.Queues) > 0 {
		return nil, errors.New(workerQueueOptionsMessage)
	}
	queues := options.Queues
	if len(queues) == 0 {
		queue := options.Queue
		if queue == emptyString {
			queue = defaultWorkerQueueValue
		}
		queues = []string{queue}
	}
	uniqueQueues := make([]string, 0, len(queues))
	seenQueues := make(map[string]struct{}, len(queues))
	for _, queue := range queues {
		if queue == emptyString {
			return nil, errors.New(workerQueuesMessage)
		}
		// Registration refuses a queue name of more than 256 UTF-8 bytes (ADR 0133), so the worker
		// refuses it here, before it starts.
		if err := checkQueueName(queue); err != nil {
			return nil, err
		}
		if _, exists := seenQueues[queue]; exists {
			continue
		}
		seenQueues[queue] = struct{}{}
		uniqueQueues = append(uniqueQueues, queue)
	}
	if len(uniqueQueues) == 0 {
		return nil, errors.New(workerQueuesMessage)
	}
	var workerName *string
	if options.WorkerName != nil {
		name := *options.WorkerName
		if name == emptyString || !utf8.ValidString(name) || strings.ContainsRune(name, 0) {
			return nil, errors.New(workerNameMessage)
		}
		if err := checkNameSize(workerNameKind, name); err != nil {
			return nil, err
		}
		workerName = &name
	}
	hostname := workerHostname()
	workerID, err := generateWorkerID(hostname)
	if err != nil {
		return nil, err
	}
	leaseDuration := options.LeaseDuration
	if leaseDuration == 0 {
		leaseDuration = defaultWorkerLease
	}
	if leaseDuration < minimumWorkerLease || leaseDuration > maximumWorkerLease || leaseDuration%time.Millisecond != 0 {
		return nil, fmt.Errorf(workerLeaseRangeMessage, minimumWorkerLease, maximumWorkerLease)
	}
	heartbeatInterval := options.HeartbeatInterval
	if heartbeatInterval == 0 {
		// The default never goes below the smallest supported interval, as in every SDK.
		heartbeatInterval = max(minimumDefaultHeartbeat, leaseDuration/3/time.Millisecond*time.Millisecond)
	}
	if heartbeatInterval <= 0 || heartbeatInterval >= leaseDuration || heartbeatInterval%time.Millisecond != 0 {
		return nil, errors.New(workerHeartbeatRangeMessage)
	}
	pollInterval := options.PollInterval
	if pollInterval == 0 {
		pollInterval = defaultNotificationPollInterval
		if options.PollingOnly {
			pollInterval = defaultWorkerPollInterval
		}
	}
	// Every SDK accepts an explicit poll interval from 1 through 2147483647 whole milliseconds. Zero
	// selects the default, because Go cannot tell it from an unset option (ADR 0112).
	if pollInterval < time.Millisecond || pollInterval > 2147483647*time.Millisecond ||
		pollInterval%time.Millisecond != 0 {
		return nil, errors.New(workerPollRangeMessage)
	}
	maintenanceInterval := options.MaintenanceInterval
	if maintenanceInterval == 0 {
		maintenanceInterval = defaultMaintenanceInterval
	}
	if !validWorkerInterval(maintenanceInterval) {
		return nil, errors.New(workerMaintenanceRangeMessage)
	}
	maintenanceRoutineInterval := options.MaintenanceRoutineInterval
	if maintenanceRoutineInterval == 0 {
		maintenanceRoutineInterval = defaultMaintenanceRoutineInterval
	}
	if !validWorkerInterval(maintenanceRoutineInterval) {
		return nil, errors.New(workerRoutineIntervalRangeMessage)
	}
	registryInterval := options.RegistryInterval
	if registryInterval == 0 {
		registryInterval = defaultRegistryInterval
	}
	if !validWorkerInterval(registryInterval) {
		return nil, errors.New(workerRegistryRangeMessage)
	}
	scheduleNamespaces := make([]string, 0, len(options.ScheduleNamespaces))
	seenScheduleNamespaces := make(map[string]struct{}, len(options.ScheduleNamespaces))
	for _, namespace := range options.ScheduleNamespaces {
		if namespace == emptyString {
			return nil, errors.New(workerScheduleNamespacesMessage)
		}
		if _, exists := seenScheduleNamespaces[namespace]; exists {
			continue
		}
		seenScheduleNamespaces[namespace] = struct{}{}
		scheduleNamespaces = append(scheduleNamespaces, namespace)
	}
	scheduleCatchupLimit := options.ScheduleCatchupLimit
	if scheduleCatchupLimit == 0 {
		scheduleCatchupLimit = 100
	}
	if scheduleCatchupLimit < 1 || scheduleCatchupLimit > 10_000 {
		return nil, errors.New(workerScheduleCatchupRangeMessage)
	}
	concurrency := options.Concurrency
	if concurrency == 0 {
		concurrency = 1
	}
	if concurrency < 1 || concurrency > maximumWorkerConcurrency {
		return nil, fmt.Errorf(workerConcurrencyRangeMessage, maximumWorkerConcurrency)
	}
	cohorts := options.Cohorts
	if cohorts == 0 {
		// The listener and the dedicated heartbeat connection each hold one pooled connection.
		spare := int(pool.Config().MaxConns)
		if !options.PollingOnly {
			spare--
		}
		spare--
		cohorts = defaultDispatchCohorts(concurrency, spare)
	}
	if cohorts < 1 || cohorts > concurrency {
		return nil, errors.New(workerCohortsRangeMessage)
	}
	shutdownGracePeriod := options.ShutdownGracePeriod
	if shutdownGracePeriod == 0 {
		shutdownGracePeriod = defaultShutdownGracePeriod
	}
	if shutdownGracePeriod < time.Millisecond || shutdownGracePeriod > maximumShutdownGracePeriod ||
		shutdownGracePeriod%time.Millisecond != 0 {
		return nil, errors.New(workerShutdownGraceRangeMessage)
	}
	// The logger of the application wins. Without one, the records go to standard output.
	logger := options.Logger
	if logger == nil {
		logger = slog.New(newStdoutLogHandler(logThreshold, readServiceName(os.Getenv(serviceNameVariable))))
	}
	logger = newRecoveringLogger(logger)
	runPermit := make(chan struct{}, 1)
	runPermit <- struct{}{}
	metrics := newWorkerMetrics()
	worker := &Worker{
		pool:                       pool,
		queues:                     uniqueQueues,
		queueAskedAt:               make(map[string]time.Time, len(uniqueQueues)),
		workerID:                   workerID,
		workerName:                 workerName,
		concurrency:                concurrency,
		cohorts:                    cohorts,
		leaseDuration:              leaseDuration,
		heartbeatInterval:          heartbeatInterval,
		heartbeatRoundBound:        heartbeatRoundBoundFor(heartbeatInterval),
		startupBudget:              max(heartbeatInterval, minimumStartupBudget),
		pollInterval:               pollInterval,
		explicitPollInterval:       options.PollInterval != 0,
		maintenanceInterval:        maintenanceInterval,
		maintenanceRoutineInterval: maintenanceRoutineInterval,
		routineClock:               sinceMonotonicEpoch,
		registryInterval:           registryInterval,
		registryEnabled:            !options.DisableRegistry,
		hostname:                   hostname,
		scheduleNamespaces:         scheduleNamespaces,
		scheduleCatchupLimit:       scheduleCatchupLimit,
		shutdownGracePeriod:        shutdownGracePeriod,
		pollingOnly:                options.PollingOnly,
		logger:                     logger,
		metrics:                    metrics,
		runPermit:                  runPermit,
		endedRunSlotFreed:          make(chan struct{}, 1),
		handlers:                   make(map[string]registeredHandler),
		compatibility:              NewCachedCompatibilityCheck(NewPGXExecutor(pool)),
		onRegistrationError:        options.OnRegistrationError,
		retryDelay:                 options.RetryDelay,
		contracts:                  newContractCache(),
		heartbeatMembers:           make(map[*heartbeatMember]struct{}),
		heartbeatWake:              make(chan struct{}, 1),
	}
	worker.heartbeatRound = worker.queryHeartbeatRound
	worker.expireOwned = worker.expireOwnedOnce
	worker.claimConnection = holdClaimConnection
	return worker, nil
}

// Handle registers the handler for a task type and returns the worker for chaining. A later
// registration for the same task type replaces the earlier one. It cannot change the version.
//
// Handle is safe to call from any goroutine, also while Run or RunOnce runs. A registration
// applies to each claim that the worker starts after Handle returns: each claim names only the
// task types that have a handler, so the worker does not claim a task of another type. If a claim
// still returns a task without a handler, the worker releases the task to its queue and charges no
// attempt. HandleBatch follows the same rule.
func (worker *Worker) Handle(taskType string, handler Handler) *Worker {
	return worker.handle(taskType, emptyString, handler)
}

// HandleVersioned accepts tasks without a version and tasks that require this version.
// It panics if the version is invalid, changes a previous registration, or would put the
// worker above 100 task types with a version.
func (worker *Worker) HandleVersioned(taskType, version string, handler Handler) *Worker {
	if !validHandlerVersion(version) {
		panic(invalidHandlerVersionMessage)
	}
	return worker.handle(taskType, version, handler)
}

func (worker *Worker) handle(taskType, version string, handler Handler) *Worker {
	if taskType == emptyString {
		panic(emptyWorkerTaskTypeMessage)
	}
	if handler == nil {
		panic(nilWorkerHandlerMessage)
	}
	worker.registerHandler(taskType, version, handler)
	logWorkerEvent(context.Background(), worker.logger, slog.LevelDebug, handlerRegisteredEvent,
		handlerRegisteredLogMessage, func() []any {
			return []any{slog.String(taskTypeAttribute, taskType), slog.String(workerIDAttribute, worker.workerID)}
		})
	return worker
}

type registeredHandler struct {
	handler Handler
	version string
}

func (worker *Worker) registerHandler(taskType, version string, handler Handler) {
	worker.handlersMu.Lock()
	defer worker.handlersMu.Unlock()
	previous, found := worker.handlers[taskType]
	if found && previous.version != version {
		panic(handlerVersionChangeMessage)
	}
	if !found && version != emptyString {
		if worker.versionedTaskTypes >= maximumVersionedTaskTypes {
			panic(handlerVersionLimitMessage)
		}
		worker.versionedTaskTypes++
	}
	worker.handlers[taskType] = registeredHandler{handler: handler, version: version}
}

type claimFilter struct {
	taskTypes []string
	versions  map[string]string
}

func (filter claimFilter) statement(legacy, versioned string) string {
	if len(filter.versions) != 0 {
		return protocolStatementRegistry[versioned]
	}
	return protocolStatementRegistry[legacy]
}

func (filter claimFilter) arguments(arguments ...any) []any {
	arguments = append(arguments, filter.taskTypes)
	if len(filter.versions) != 0 {
		arguments = append(arguments, filter.versions)
	}
	return arguments
}

// claimFilter returns the task types that each claim of this worker names: the types that it
// has a single or batch handler for, in sorted order (SM-2085). A claim thus does not take a task
// of another type, so a higher-priority task without a handler does not hide the tasks that this
// worker can run. The worker reads the list at each claim, so a handler registered later takes
// part in the next claim. The list is never nil: pgx binds a nil slice as NULL, and a NULL filter
// claims every type. A worker without a handler thus sends an empty list and claims no task. The
// release of ADR 0126 stays for a task that a claim returns without a handler.
func (worker *Worker) claimFilter() claimFilter {
	worker.handlersMu.RLock()
	filter := claimFilter{taskTypes: make([]string, 0, len(worker.handlers))}
	if worker.versionedTaskTypes != 0 {
		filter.versions = make(map[string]string, worker.versionedTaskTypes)
	}
	for taskType, registration := range worker.handlers {
		filter.taskTypes = append(filter.taskTypes, taskType)
		if registration.version != emptyString {
			filter.versions[taskType] = registration.version
		}
	}
	worker.handlersMu.RUnlock()
	slices.Sort(filter.taskTypes)
	return filter
}

// handlerFor returns the handler registered for taskType, or nil.
func (worker *Worker) handlerFor(taskType string) Handler {
	worker.handlersMu.RLock()
	defer worker.handlersMu.RUnlock()
	return worker.handlers[taskType].handler
}

// Run listens and polls until the context is cancelled or an operational lifecycle error occurs, then drains.
// Run first reserves the heartbeat connection and runs the compatibility check inside the startup
// budget, and it returns an error if either step fails.
func (worker *Worker) Run(ctx context.Context) error {
	releaseRun, err := worker.acquireRun(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	defer releaseRun()
	// As in TypeScript, the start record comes first, before the readiness check and the first
	// registration. A run that the check refuses thus has a start record and no stop record.
	logWorkerEvent(ctx, worker.logger, slog.LevelInfo, workerStartedEvent, workerStartedLogMessage, func() []any {
		return append(worker.workerQueueAttributes(), slog.Int(workerConcurrencyAttribute, worker.concurrency))
	})
	worker.holdHeartbeats()
	defer worker.releaseHeartbeatConnection()
	if err := worker.prepareStart(ctx); err != nil {
		return err
	}
	heartbeatWake := make(chan struct{}, 1)
	worker.watchHeartbeats(func() { wakeWorker(heartbeatWake) })
	instanceID, ok := newUUID()
	if !ok {
		return errors.New(workerInstanceIDMessage)
	}
	worker.instanceID = instanceID
	worker.startRegistration()
	executor := NewPGXExecutor(worker.pool)
	// The registration of Run and the registry and claim goroutines run their queries through this
	// executor. A panic of caller code inside one of them, such as in a pgx tracer, becomes the error
	// of that query (SM-2010). The execution goroutines keep executor, because their own recover
	// fails the attempt.
	guarded := guardQueries(executor)
	worker.draining.Store(false)
	worker.refreshRegistration(ctx, guarded, false)
	registryContext, stopRegistry := context.WithCancel(context.WithoutCancel(ctx))
	registryWake := make(chan struct{}, 1)
	registryDone := make(chan struct{})
	go func() {
		defer close(registryDone)
		worker.registrationLoop(registryContext, guarded, registryWake)
	}()
	notificationWake := make(chan struct{}, 1)
	logPollingOnly := func() {
		logWorkerEvent(ctx, worker.logger, slog.LevelWarn, workerPollingOnlyEvent, workerPollingOnlyLogMessage,
			func() []any {
				return append(worker.workerQueueAttributes(),
					slog.Int(workerPoolMaxSizeAttribute, int(worker.pool.Config().MaxConns)))
			})
	}
	var pollingMonitor *pollingOnlyMonitor
	var onListening func(bool)
	if worker.pollingOnly {
		// Polling stays correct without a listener, so the worker runs on, but it says so once.
		logPollingOnly()
	} else {
		pollingMonitor = startPollingOnlyMonitor(listenerStartupGrace, logPollingOnly)
		onListening = pollingMonitor.onListening
	}
	// Every worker on the pool shares one listener connection. The subscription ends when the run's
	// context does, so a stopped worker no longer holds a share while it drains.
	notifications := subscribeToTaskNotifications(
		ctx, worker.pool, worker.queues, worker.pollingOnly, worker.logger, notificationWake, onListening,
	)
	stopNotificationsAtCancel := context.AfterFunc(ctx, func() {
		pollingMonitor.stop()
		notifications.close()
	})
	// stopDeadline is the grace period plus the handler unwind window, from the start of the grace.
	// No step of the stop path waits past it. startGrace sets it before Run returns.
	var stopDeadline time.Time
	defer func() {
		pollingMonitor.stop()
		stopNotificationsAtCancel()
		// The last subscriber stops the listener, which can wait for its UNLISTEN. That wait ends
		// at the stop deadline; the listener then returns its connection on its own.
		closed := make(chan struct{})
		go func() {
			notifications.close()
			close(closed)
		}()
		deadline := time.NewTimer(max(0, time.Until(stopDeadline)))
		defer deadline.Stop()
		select {
		case <-closed:
		case <-deadline.C:
		}
	}()
	maintenanceContext, stopMaintenance := context.WithCancel(ctx)
	maintenanceErrors := make(chan error, 1)
	maintenanceDone := make(chan struct{})
	go func() {
		defer close(maintenanceDone)
		maintenanceErrors <- worker.maintenanceLoop(maintenanceContext)
	}()
	defer func() {
		stopMaintenance()
		<-maintenanceDone
	}()
	executionContext, cancelExecutions := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelExecutions()
	// The grace period starts when the run stops, not when the claims in flight settle. Every
	// shutdown step that needs a pooled connection waits on drainContext, so handlers that hold the
	// whole pool cannot hold Run past its deadline.
	drainContext, expireDrain := context.WithCancel(context.WithoutCancel(ctx))
	defer expireDrain()
	var graceStart sync.Once
	var graceTimer *time.Timer
	startGrace := func() {
		graceStart.Do(func() {
			stopDeadline = time.Now().Add(worker.shutdownGracePeriod + handlerUnwindPeriod)
			graceTimer = time.AfterFunc(worker.shutdownGracePeriod, expireDrain)
		})
	}
	defer func() {
		graceStart.Do(func() {})
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()
	runDone := make(chan struct{})
	defer close(runDone)
	go func() {
		select {
		case <-ctx.Done():
			startGrace()
		case <-runDone:
		}
	}()
	// A fused completion claims through its execution's context, so the deadline cancels the
	// executions as well. Otherwise dispatch could wait on a completion claim that waits on the pool.
	stopExecutionsAtDeadline := context.AfterFunc(drainContext, cancelExecutions)
	defer stopExecutionsAtDeadline()
	// A fused completion hands its slot to a replacement before its execution ends, so up to twice
	// the concurrency of executions can finish at once.
	executionResults := make(chan executionResult, 2*worker.concurrency)
	active, firstError := worker.dispatch(ctx, dispatchEnvironment{
		// A claim may commit tasks before a later queue fails. The claim must finish even when the
		// run context is cancelled, and every task it returned still needs to be executed before the
		// error is surfaced. The drain deadline still ends it: a lease it committed but never
		// returned expires on its own (ADR 0076).
		claim: func(limit int, fastLimit int) ([]ClaimedTask, error) {
			return worker.claimNextMany(drainContext, guarded, limit, fastLimit)
		},
		execute: func(claimed ClaimedTask) error {
			handler := worker.handlerFor(claimed.Type)
			if handler == nil {
				return worker.release(executionContext, executor, claimed)
			}
			return worker.execute(executionContext, executor, claimed, handler)
		},
		executionResults:  executionResults,
		notificationWake:  notificationWake,
		registryWake:      registryWake,
		maintenanceErrors: maintenanceErrors,
		listening:         notifications.isListening,
		claimable:         worker.heartbeatReady,
		heartbeatWake:     heartbeatWake,
		// A maintenance, claim, or execution error stops the run while the caller's context is
		// still live. The grace period starts then, so a stalled claim cannot hold the settlement.
		stopped:    startGrace,
		graceEnded: drainContext.Done(),
	})

	startGrace()
	if ctx.Err() != nil {
		// The caller stopped the run. A run that a maintenance, claim, or execution error stops
		// writes no stop record.
		logWorkerEvent(context.WithoutCancel(ctx), worker.logger, slog.LevelInfo, workerStopRequestedEvent,
			workerStopRequestedLogMessage, worker.activeSlotAttributes)
	}
	worker.draining.Store(true)
	worker.refreshRegistration(drainContext, guarded, true)
	stopMaintenance()
	abandoned, firstError := worker.drainExecutions(
		drainContext, executionResults, active, firstError, cancelExecutions,
	)
	stopRegistry()
	<-registryDone
	deregisterContext, cancelDeregister := context.WithDeadline(context.WithoutCancel(ctx), stopDeadline)
	worker.deregister(deregisterContext, guarded)
	cancelDeregister()
	if abandoned > 0 {
		incomplete := fmt.Errorf(workerShutdownIncompleteFormat, ErrShutdownIncomplete, abandoned)
		if firstError == nil {
			return incomplete
		}
		return errors.Join(firstError, incomplete)
	}
	if firstError == nil {
		logWorkerEvent(context.WithoutCancel(ctx), worker.logger, slog.LevelInfo, workerStoppedEvent,
			workerStoppedLogMessage, worker.activeSlotAttributes)
	}
	return firstError
}

// activeSlotAttributes returns the life-cycle attributes of a stop record.
func (worker *Worker) activeSlotAttributes() []any {
	return append(worker.workerQueueAttributes(), slog.Int64(workerActiveSlotsAttribute, worker.activeSlots.Load()))
}

// drainExecutions waits for the active executions to settle. The grace period is the time a handler
// gets to finish on its own. After it, drainExecutions cancels the executions, gives the cancelled
// handlers one short window to unwind, then abandons whatever still runs so Run always returns.
// It returns how many executions it abandoned and the first error a settled execution reported.
func (worker *Worker) drainExecutions(
	drainContext context.Context,
	executionResults <-chan executionResult,
	active int,
	firstError error,
	cancelExecutions context.CancelFunc,
) (int, error) {
	for active > 0 {
		select {
		case result := <-executionResults:
			active--
			// The deadline cancels the executions as soon as the grace period ends, possibly
			// before this loop observes it. A cancellation the deadline caused is part of the
			// unwind, not an error of the run.
			if firstError == nil && drainKeeps(result.err, drainContext.Err() != nil) {
				firstError = result.err
			}
			continue
		case <-drainContext.Done():
		}
		break
	}
	if active == 0 {
		return 0, firstError
	}
	cancelExecutions()
	unwindTimer := time.NewTimer(handlerUnwindPeriod)
	defer unwindTimer.Stop()
	for active > 0 {
		select {
		case result := <-executionResults:
			active--
			// A handler that stops in the window ends with the cancellation. A settlement write of
			// the stop that failed is an error of the run (SM-2073).
			if firstError == nil && drainKeeps(result.err, true) {
				firstError = result.err
			}
		case <-unwindTimer.C:
			// An abandoned handler keeps running inside the caller's process and settles its own
			// task. Its lease renewal stops here, so a handler that never returns leaves a lease
			// PostgreSQL recovers, which is what a worker process that exits at its deadline
			// leaves behind too.
			worker.abandonHeartbeats()
			return active, firstError
		}
	}
	return 0, firstError
}

// dispatchRefillBatch is how many free slots let a second claim start while one is in flight: a
// quarter of the concurrency, rounded up.
func dispatchRefillBatch(concurrency int) int {
	return (concurrency + 3) / 4
}

// defaultDispatchCohorts is the cohort count a worker without a Cohorts option uses (ADR 0076). It
// keeps one pooled connection per cohort after the listener and the heartbeat take theirs.
func defaultDispatchCohorts(concurrency int, spareConnections int) int {
	cohorts := 1
	if concurrency >= 8 {
		cohorts = min(8, max(2, (concurrency+7)/8))
	}
	return max(1, min(cohorts, spareConnections))
}

// dispatchEnvironment carries what the dispatch loop needs from Run. A test replaces the claim and
// the execution with fakes and drives the loop without PostgreSQL.
type dispatchEnvironment struct {
	claim             func(limit int, fastLimit int) ([]ClaimedTask, error)
	execute           func(task ClaimedTask) error
	executionResults  chan executionResult
	notificationWake  <-chan struct{}
	registryWake      <-chan struct{}
	maintenanceErrors <-chan error
	listening         func() bool
	// claimable reports whether the worker may claim now: a worker with a dedicated heartbeat
	// connection claims only while it holds that connection (ADR 0071). Nil always allows claims.
	claimable func() bool
	// heartbeatWake fires when the heartbeat connection arrives again, so a closed gate opens at once.
	heartbeatWake <-chan struct{}
	// claimSettled runs in the loop for each claim it settles, with whether the claim was skipped.
	// A test waits on it to order its events. Nil runs nothing.
	claimSettled func(skipped bool)
	// notificationDelay draws the delay before a claim that a notification woke from idle. Nil
	// draws a random delay up to notificationClaimDelay.
	notificationDelay func() time.Duration
	// stopped runs once, when the loop stops and before it waits for the claims in flight. A claim
	// that waits on a lifecycle error's shutdown must see that the shutdown has started.
	stopped func()
	// graceEnded closes when the shutdown grace ends. Nil never closes.
	graceEnded <-chan struct{}
}

// executionResult is one finished execution and the slot it held.
type executionResult struct {
	slot *dispatchSlot
	err  error
}

// dispatchSlot is the slot one execution holds. The loop owns cohort and handedOver. released
// makes sure the handler slot returns exactly once: either the execution returns it when it ends,
// or the loop returns it early when the execution's fused completion claimed replacements.
//
// claimer belongs to the dispatch loop of the run that launched the execution. A fused completion
// asks only that loop for a reservation. After the run ends, that loop grants none, so an execution
// that outlived its run never reserves the slots of a later run of the same Worker.
type dispatchSlot struct {
	cohort     int
	claimer    *completionClaimer
	run        *runSlots
	handedOver bool
	released   atomic.Bool
}

// runSlots counts the handler slots that the executions of one dispatch loop hold. When the loop
// returns, endRun moves the count to Worker.endedRunSlots. An execution that outlives its run thus
// keeps its slot, and the next run of the same Worker starts no task in that slot.
type runSlots struct {
	held  int
	ended bool
}

func (worker *Worker) takeSlot(run *runSlots) {
	worker.slotsMu.Lock()
	run.held++
	worker.slotsMu.Unlock()
	worker.activeSlots.Add(1)
}

func (slot *dispatchSlot) release(worker *Worker) {
	if !slot.released.CompareAndSwap(false, true) {
		return
	}
	worker.activeSlots.Add(-1)
	worker.slotsMu.Lock()
	defer worker.slotsMu.Unlock()
	if !slot.run.ended {
		slot.run.held--
		return
	}
	worker.endedRunSlots.Add(-1)
	wakeWorker(worker.endedRunSlotFreed)
}

// endRun moves the slots that the executions of run still hold to endedRunSlots.
func (worker *Worker) endRun(run *runSlots) {
	worker.slotsMu.Lock()
	defer worker.slotsMu.Unlock()
	run.ended = true
	worker.endedRunSlots.Add(int64(run.held))
	run.held = 0
}

// claimSettlement is one finished claim. skipped reports a claim that was never sent because the
// worker stopped or paused during the notification delay. cohort is -1 for a claim for the whole
// worker; a cohort claim reserves cohortLimit slots in that cohort.
type claimSettlement struct {
	limit       int
	cohort      int
	cohortLimit int
	wakeVersion int
	skipped     bool
	tasks       []ClaimedTask
	err         error
}

// completionClaimer connects a fast-tier completion to the dispatch loop that owns the slots. An
// execution asks for a reservation before it writes its completion, and it settles the reservation
// with the tasks the fused claim returned.
type completionClaimer struct {
	requests    chan completionRequest
	settlements chan completionSettlement
	// done closes when the loop stops granting reservations.
	done chan struct{}
}

type completionRequest struct {
	slot *dispatchSlot
	// queue is the completing task's queue, the only queue its fused claim asks.
	queue string
	reply chan *completionReservation
}

// completionReservation is the slots the loop set aside for one fused completion claim: the
// completing task's own slot and the free slots of its cohort.
type completionReservation struct {
	claimer     *completionClaimer
	slot        *dispatchSlot
	limit       int
	cohort      int
	wakeVersion int
}

type completionSettlement struct {
	reservation *completionReservation
	tasks       []ClaimedTask
	// answered is false when the completion failed or fell back to complete_v1, so it says
	// nothing about the queue's backlog.
	answered bool
}

// reserve asks the loop for a fused claim. It returns nil when the task holds no slot of this loop,
// the loop has stopped, or the loop declines.
func (claimer *completionClaimer) reserve(task ClaimedTask) *completionReservation {
	if claimer == nil || task.slot == nil || task.slot.claimer != claimer {
		return nil
	}
	reply := make(chan *completionReservation, 1)
	select {
	case claimer.requests <- completionRequest{slot: task.slot, queue: task.Queue, reply: reply}:
		return <-reply
	case <-claimer.done:
		return nil
	}
}

// settle hands the claimed tasks to the loop. The loop waits for every reservation it granted, so
// the send always finds a receiver.
func (reservation *completionReservation) settle(tasks []ClaimedTask, answered bool) {
	if reservation == nil {
		return
	}
	reservation.claimer.settlements <- completionSettlement{
		reservation: reservation,
		tasks:       tasks,
		answered:    answered,
	}
}

// dispatch keeps the slots full without one serial claim round trip per task (ADR 0076). A claim
// reserves the slots it asks for, so claimed tasks never exceed the concurrency. With no claim in
// flight, any free slot starts one. While one is in flight, another starts only once the unreserved
// free slots reach the refill batch, so a busy worker claims in batches and its claims overlap.
//
// Every task belongs to one cohort, a fixed share of the slots. A fast-tier completion batches only
// with its own cohort and claims replacements for only that cohort's slots. With more than one
// cohort and no full-tier queue, plain claims leave one at a time, each for one cohort. The cohorts'
// completion round trips then alternate, and one cohort's handlers run while another waits.
//
// dispatch returns when the context ends, an execution fails, a claim fails, or maintenance fails.
// It first waits for every claim and fused completion claim still in flight and launches the tasks
// they returned. It returns the executions still running and the first error; the caller drains
// the executions.
//
// The executions of an ended run of the same Worker keep their slots until they return. The free
// slots exclude them, so a claim never asks for a slot that a launch cannot take at once.
func (worker *Worker) dispatch(ctx context.Context, environment dispatchEnvironment) (int, error) {
	run := &runSlots{}
	// The caller drains the executions after the loop returns. Each later run counts their slots.
	defer worker.endRun(run)
	refillBatch := dispatchRefillBatch(worker.concurrency)
	cohorts := worker.cohorts
	// The first cohorts take the remainder of an uneven split.
	cohortCapacity := make([]int, cohorts)
	for cohort := range cohortCapacity {
		cohortCapacity[cohort] = worker.concurrency / cohorts
		if cohort < worker.concurrency%cohorts {
			cohortCapacity[cohort]++
		}
	}
	// Per-cohort counterparts of active, handedOver and reserved, and the plain claims in flight
	// for each cohort. A claim for the whole worker counts toward no cohort.
	cohortActive := make([]int, cohorts)
	cohortHandedOver := make([]int, cohorts)
	cohortReserved := make([]int, cohorts)
	cohortClaims := make([]int, cohorts)
	wholeClaims := 0
	claimResults := make(chan claimSettlement, worker.concurrency)
	claimer := &completionClaimer{
		requests:    make(chan completionRequest),
		settlements: make(chan completionSettlement),
		done:        make(chan struct{}),
	}
	active := 0
	// handedOver counts executions whose fused completion is in flight or claimed replacements:
	// their slots already belong to the reservation or to the replacements.
	handedOver := 0
	reserved := 0
	claimsInFlight := 0
	completionClaimsInFlight := 0
	consecutiveEmptyClaims := 0
	wakeVersion := 0
	notificationDelayPending := false
	delayContext, stopDelays := context.WithCancel(ctx)
	// A short random delay spreads one notification's claims across workers.
	notificationDelay := environment.notificationDelay
	if notificationDelay == nil {
		notificationDelay = func() time.Duration {
			return time.Duration(pseudorand.Int64N(int64(notificationClaimDelay) + 1))
		}
	}
	stopping := false
	var firstError error
	// Set when a completion skipped its fused refill so that a plain claim can ask the other
	// queues. The next plain claim clears it, so only one completion at a time gives up its refill.
	fairnessSkipPending := false
	// A queue counts as asked when the run starts, so the first completions keep their refills.
	worker.markQueuesAsked(worker.queues...)
	// The fairness interval is the explicit poll interval, but at least the default poll interval.
	// A short poll would make the plain claims of rule 17 as frequent as the round trips themselves.
	fairnessInterval := defaultWorkerPollInterval
	if worker.explicitPollInterval && worker.pollInterval > fairnessInterval {
		fairnessInterval = worker.pollInterval
	}
	// Set by a claim that found nothing to run. No claim starts until its deadline or a wake that
	// arrived after that claim started. A release wait follows a claim that released every task it
	// claimed. Each release notifies the queue, so a wake does not end that wait: only its
	// deadline, a stop, or a pause does. The return of the heartbeat connection also does not end
	// it.
	var emptyWait *struct {
		deadline    time.Time
		wakeVersion int
		release     bool
	}
	// The release run: the claims in a row that released every task they claimed, and the ids of
	// those tasks. A claim that ran a handler, an empty claim, or a release wait ends it (ADR 0126).
	releaseRunClaims := 0
	releaseRunTasks := map[string]struct{}{}
	endReleaseRun := func() {
		releaseRunClaims = 0
		clear(releaseRunTasks)
	}
	maintenanceErrors := environment.maintenanceErrors
	claimable := environment.claimable
	if claimable == nil {
		claimable = func() bool { return true }
	}
	waitTimer := time.NewTimer(time.Hour)
	stopTimer := func() {
		if !waitTimer.Stop() {
			select {
			case <-waitTimer.C:
			default:
			}
		}
	}
	stopTimer()
	defer stopTimer()

	// Whether the subscription was live when the loop chose its last wait.
	listenedAtLastWait := false
	pollDelay := func() time.Duration {
		listening := environment.listening()
		// When the subscription is lost, the backoff restarts: the empty claims of the live period
		// do not count.
		if !listening && listenedAtLastWait {
			consecutiveEmptyClaims = min(consecutiveEmptyClaims, 1)
		}
		listenedAtLastWait = listening
		return workerPollDelay(worker.claimPollBase(listening), consecutiveEmptyClaims, !listening)
	}
	freeSlots := func() int {
		// endedRunSlots only decreases while this loop runs, so an older value is safe.
		return worker.concurrency - int(worker.endedRunSlots.Load()) - active + handedOver - reserved
	}
	cohortFree := func(cohort int) int {
		return cohortCapacity[cohort] - cohortActive[cohort] + cohortHandedOver[cohort] - cohortReserved[cohort]
	}
	// The cohort with the most free slots, the first one on a tie.
	roomiestCohort := func() int {
		best := 0
		for cohort := 1; cohort < cohorts; cohort++ {
			if cohortFree(cohort) > cohortFree(best) {
				best = cohort
			}
		}
		return best
	}
	setEmptyWait := func(startedVersion int, release bool) {
		consecutiveEmptyClaims++
		if emptyWait == nil || (release && !emptyWait.release) {
			emptyWait = &struct {
				deadline    time.Time
				wakeVersion int
				release     bool
			}{time.Now().Add(pollDelay()), startedVersion, release}
		}
	}
	runnable := func(tasks []ClaimedTask) bool {
		for _, task := range tasks {
			if worker.handlerFor(task.Type) != nil {
				return true
			}
		}
		return false
	}
	// A task joins the cohort whose claim leased it. A claim for the whole worker, or one that
	// returned more tasks than its cohort has room for, spreads the rest over the roomiest cohorts.
	launch := func(task ClaimedTask, preferred int) {
		cohort := preferred
		if cohort < 0 || cohortFree(cohort) <= 0 {
			cohort = roomiestCohort()
		}
		slot := &dispatchSlot{cohort: cohort, claimer: claimer, run: run}
		task.slot = slot
		worker.takeSlot(run)
		active++
		cohortActive[cohort]++
		go func() {
			// The slot returns and the result reaches the loop on each path. A panic that execute
			// does not settle becomes the error of this execution, so Run stops and the process
			// continues.
			var err error
			defer func() {
				if recovered := recover(); recovered != nil {
					err = newHandlerPanicError(executionPanicFormat, task.Type, recovered)
				}
				slot.release(worker)
				environment.executionResults <- executionResult{slot: slot, err: err}
			}()
			err = environment.execute(task)
		}()
	}
	observe := func(result executionResult) {
		active--
		cohortActive[result.slot.cohort]--
		if result.slot.handedOver {
			handedOver--
			cohortHandedOver[result.slot.cohort]--
		}
		if result.err != nil {
			if firstError == nil {
				firstError = result.err
			}
			stopping = true
		}
	}
	startClaim := func(limit int, cohort int, cohortLimit int) {
		fairnessSkipPending = false
		reserved += limit
		if cohort < 0 {
			wholeClaims++
		} else {
			cohortClaims[cohort]++
			cohortReserved[cohort] += cohortLimit
		}
		claimsInFlight++
		// The notification delay spreads idle workers that one notification woke together. A worker
		// whose last claim found work would claim now anyway, so it claims without the delay.
		delayed := notificationDelayPending && consecutiveEmptyClaims > 0
		notificationDelayPending = false
		startedVersion := wakeVersion
		// A cohort claim takes only its cohort's share from a fast-tier queue.
		fastLimit := limit
		if cohort >= 0 {
			fastLimit = cohortLimit
		}
		go func() {
			settlement := claimSettlement{
				limit:       limit,
				cohort:      cohort,
				cohortLimit: cohortLimit,
				wakeVersion: startedVersion,
			}
			if delayed {
				delay := time.NewTimer(notificationDelay())
				select {
				case <-delayContext.Done():
					delay.Stop()
				case <-delay.C:
				}
				settlement.skipped = delayContext.Err() != nil || worker.remotelyPaused.Load()
				if settlement.skipped {
					claimResults <- settlement
					return
				}
			}
			// The gate can close between the start of the claim and its statement. A claim that
			// finds it closed is skipped, so it does not count as an empty claim.
			if !claimable() {
				settlement.skipped = true
				claimResults <- settlement
				return
			}
			settlement.tasks, settlement.err = environment.claim(limit, fastLimit)
			// The gate closed while the claim waited for its connection. Every task it already
			// claimed still runs, and the claim does not count as empty or failed.
			if errors.Is(settlement.err, errHeartbeatClaimGateClosed) {
				settlement.err = nil
				settlement.skipped = len(settlement.tasks) == 0
			}
			claimResults <- settlement
		}()
	}
	settleClaim := func(settlement claimSettlement) {
		claimsInFlight--
		reserved -= settlement.limit
		if settlement.cohort < 0 {
			wholeClaims--
		} else {
			cohortClaims[settlement.cohort]--
			cohortReserved[settlement.cohort] -= settlement.cohortLimit
		}
		if environment.claimSettled != nil {
			environment.claimSettled(settlement.skipped)
		}
		if settlement.skipped {
			return
		}
		// A claim that claimed only task types this worker cannot run made no progress: every one
		// of them goes straight back to its queue. Counting it as empty backs off instead of
		// spinning on a task no worker in this release can run. The check runs before the launch,
		// so reading the handlers happens before any execution the claim starts.
		progressed := runnable(settlement.tasks)
		// A claimed task holds a lease, so it runs even when the loop is stopping or has failed.
		for _, task := range settlement.tasks {
			launch(task, settlement.cohort)
		}
		if settlement.err != nil {
			if firstError == nil && ctx.Err() == nil {
				firstError = settlement.err
			}
			// A claim that returned no task ends the run too. Otherwise a queue that fails every
			// claim would poll on forever without surfacing its error.
			stopping = true
			return
		}
		if progressed {
			consecutiveEmptyClaims = 0
			emptyWait = nil
			endReleaseRun()
			return
		}
		// An empty claim inside a run can find only the tasks whose release is still in flight. It
		// starts the release wait too, so the notification of that release does not end the wait.
		releasing := len(settlement.tasks) > 0 || releaseRunClaims > 0
		if len(settlement.tasks) > 0 {
			// Each release moved its task behind the other ready tasks of its priority. The next
			// claim reaches the next task, so the run claims again at once. A task that comes back,
			// or a long run, starts the release wait: claiming again then would spin on a task no
			// handler here can run.
			repeated := false
			for _, task := range settlement.tasks {
				if _, released := releaseRunTasks[task.ID]; released {
					repeated = true
				}
				releaseRunTasks[task.ID] = struct{}{}
			}
			releaseRunClaims++
			if !repeated && releaseRunClaims < releaseRunLimit {
				return
			}
		}
		endReleaseRun()
		setEmptyWait(settlement.wakeVersion, releasing)
	}
	// The refill-batch rule applies to a fused claim as well: while a plain claim that can fill the
	// completing task's cohort is in flight, a completion claims its other free slots only when that
	// would fill at least a refill batch of slots. It always refills the slot of its own task,
	// because a limit of zero would make that slot wait for a plain claim (SM-1833). A claim for
	// another cohort does not hold a completion back. A completion claims nothing when another queue
	// of the worker has waited a fairness interval for a claim (ADR 0076, rule 17).
	reserveCompletionClaim := func(slot *dispatchSlot, queue string) *completionReservation {
		// A slot of another run never changes this loop's counters.
		if slot.claimer != claimer {
			return nil
		}
		if stopping || firstError != nil || emptyWait != nil || worker.remotelyPaused.Load() || !claimable() {
			return nil
		}
		// The completion gives its slot back, so the loop's next plain claim continues the rotation.
		if !fairnessSkipPending && worker.otherQueueWaiting(queue, fairnessInterval) {
			fairnessSkipPending = true
			return nil
		}
		cohort := slot.cohort
		limit := min(freeSlots(), cohortFree(cohort)) + 1
		held := (wholeClaims > 0 || cohortClaims[cohort] > 0) && limit < refillBatch
		// Until the plain claim after a skip starts, a fused claim refills only its own slot, so it
		// cannot take the slot that the skipped completion gave back.
		if held || fairnessSkipPending {
			limit = 1
		}
		worker.markQueuesAsked(queue)
		reserved += limit
		cohortReserved[cohort] += limit
		slot.handedOver = true
		handedOver++
		cohortHandedOver[cohort]++
		completionClaimsInFlight++
		return &completionReservation{
			claimer:     claimer,
			slot:        slot,
			limit:       limit,
			cohort:      cohort,
			wakeVersion: wakeVersion,
		}
	}
	settleCompletionClaim := func(settlement completionSettlement) {
		reservation := settlement.reservation
		completionClaimsInFlight--
		reserved -= reservation.limit
		cohortReserved[reservation.cohort] -= reservation.limit
		if len(settlement.tasks) > 0 {
			// The completing execution's slot now belongs to the first replacement.
			reservation.slot.release(worker)
		} else {
			reservation.slot.handedOver = false
			handedOver--
			cohortHandedOver[reservation.cohort]--
		}
		progressed := runnable(settlement.tasks)
		for _, task := range settlement.tasks {
			launch(task, reservation.cohort)
		}
		if progressed {
			consecutiveEmptyClaims = 0
		} else if settlement.answered && len(settlement.tasks) == 0 && len(worker.queues) == 1 {
			// Another queue may still have work, so only a single-queue worker backs off here.
			setEmptyWait(reservation.wakeVersion, false)
		}
	}

	for !stopping {
		select {
		case <-ctx.Done():
			stopping = true
			continue
		default:
		}
		// A nil channel never fires, so the loop waits only on executions and claims.
		var wakeAfter <-chan time.Time
		if worker.remotelyPaused.Load() {
			// A paused worker starts no claim but keeps observing its executions and claims. A pause
			// ends the empty wait, so a resume claims at once. A release wait ignores the wake of the
			// resume, so it must end here.
			emptyWait = nil
			resetTimer(waitTimer, pollDelay())
			wakeAfter = waitTimer.C
		} else if claimable() {
			// Without the heartbeat connection, the loop starts no claim and waits for
			// heartbeatWake, an execution, or a claim in flight.
			if emptyWait != nil {
				remaining := time.Until(emptyWait.deadline)
				if remaining <= 0 || (!emptyWait.release && wakeVersion != emptyWait.wakeVersion) {
					emptyWait = nil
				} else {
					resetTimer(waitTimer, remaining)
					wakeAfter = waitTimer.C
				}
			}
			if emptyWait == nil {
				// Cohort claims need every queue to be fast tier, because only a fast-tier completion
				// refills its cohort. A worker with a full-tier queue keeps whole-worker claims.
				noFullTier, allFastTier := worker.tierState()
				if cohorts == 1 || !noFullTier {
					for {
						free := freeSlots()
						if free <= 0 || (claimsInFlight > 0 && free < refillBatch) {
							break
						}
						startClaim(free, -1, 0)
					}
				} else if free := freeSlots(); claimsInFlight == 0 && free > 0 {
					// One plain claim at a time: the next cohort's claim leaves when this one
					// returns, which starts the cohorts out of phase. A claim that still has to learn
					// a queue's tier reserves every free slot, so a full-tier answer claims them all.
					cohort := roomiestCohort()
					cohortLimit := min(free, cohortFree(cohort))
					limit := free
					if allFastTier {
						limit = cohortLimit
					}
					startClaim(limit, cohort, cohortLimit)
				}
			}
		}
		if worker.observeEmptyWait != nil {
			if emptyWait == nil {
				worker.observeEmptyWait(time.Time{}, false)
			} else {
				worker.observeEmptyWait(emptyWait.deadline, !emptyWait.release)
			}
		}

		select {
		case <-ctx.Done():
			stopping = true
		case err := <-maintenanceErrors:
			if err != nil {
				if firstError == nil && ctx.Err() == nil {
					firstError = err
				}
				stopping = true
			} else {
				maintenanceErrors = nil
			}
		case result := <-environment.executionResults:
			observe(result)
		case settlement := <-claimResults:
			settleClaim(settlement)
		case request := <-claimer.requests:
			request.reply <- reserveCompletionClaim(request.slot, request.queue)
		case settlement := <-claimer.settlements:
			settleCompletionClaim(settlement)
		case <-wakeAfter:
		case <-environment.notificationWake:
			wakeVersion++
			notificationDelayPending = true
		case <-environment.heartbeatWake:
			// The heartbeat connection is back. Claims start now, not at the next poll. A release
			// wait keeps its deadline, because a claim now would lease again a task that no
			// handler here can run.
			if emptyWait != nil && !emptyWait.release {
				emptyWait = nil
			}
		case <-worker.endedRunSlotFreed:
			// An execution of an ended run freed its slot. A claim for it starts now, not at the
			// next poll.
		case <-environment.registryWake:
		}
	}

	stopDelays()
	if environment.stopped != nil {
		environment.stopped()
	}
	// No reservation is granted from here on. Every claim and fused claim still in flight settles
	// first, so the executions the caller drains include every task they leased.
	close(claimer.done)
	graceEnded := environment.graceEnded
	for claimsInFlight > 0 || completionClaimsInFlight > 0 {
		select {
		case settlement := <-claimResults:
			settleClaim(settlement)
		case settlement := <-claimer.settlements:
			settleCompletionClaim(settlement)
		case request := <-claimer.requests:
			request.reply <- nil
		case <-graceEnded:
			// The grace ends their statements. The loop still waits until each one returns, so Run
			// keeps its hold on the heartbeat connection while a claim can still lease tasks.
			graceEnded = nil
			worker.logger.Warn(
				claimsOutlivedGraceLogMessage,
				claimsInFlightLogField, claimsInFlight,
				completionClaimsInFlightLogField, completionClaimsInFlight,
			)
		}
	}
	return active, firstError
}

// RunOnce claims and processes at most one task. It starts as Run does, and it claims nothing while
// the pool holds no heartbeat connection.
func (worker *Worker) RunOnce(ctx context.Context) (bool, error) {
	// The reservation is shared by the worker's invocations, so only the permit holder may take or
	// release it.
	releaseRun, err := worker.acquireRun(ctx)
	if err != nil {
		return false, err
	}
	defer releaseRun()
	worker.holdHeartbeats()
	defer worker.releaseHeartbeatConnection()
	if err := worker.prepareStart(ctx); err != nil {
		return false, err
	}
	instanceID, ok := newUUID()
	if !ok {
		return false, errors.New(workerInstanceIDMessage)
	}
	worker.instanceID = instanceID
	worker.startRegistration()
	executor := NewPGXExecutor(worker.pool)
	worker.refreshRegistration(ctx, executor, false)
	defer worker.deregister(context.WithoutCancel(ctx), executor)
	if worker.remotelyPaused.Load() {
		return false, nil
	}
	if err := worker.runMaintenance(ctx); err != nil {
		return false, err
	}
	return worker.runOnce(ctx, executor)
}

func (worker *Worker) registrationLoop(ctx context.Context, executor Executor, wake chan<- struct{}) {
	if !worker.registryEnabled {
		return
	}
	ticker := time.NewTicker(worker.registryInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			before := worker.remotelyPaused.Load()
			worker.refreshRegistration(ctx, executor, worker.draining.Load())
			if before != worker.remotelyPaused.Load() {
				select {
				case wake <- struct{}{}:
				default:
				}
			}
		}
	}
}

func (worker *Worker) refreshRegistration(ctx context.Context, executor Executor, draining bool) {
	if !worker.registryEnabled {
		return
	}
	activeSlots := int(worker.activeSlots.Load())
	rows, err := executor.Query(
		ctx,
		internalStatementRegistry[registerWorkerStatementName],
		worker.workerID,
		worker.instanceID,
		worker.hostname,
		os.Getpid(),
		worker.queues,
		worker.scheduleNamespaces,
		worker.concurrency,
		int(worker.leaseDuration/time.Millisecond),
		int(worker.heartbeatInterval/time.Millisecond),
		int(worker.pollInterval/time.Millisecond),
		int(worker.maintenanceInterval/time.Millisecond),
		int(worker.maintenanceRoutineInterval/time.Millisecond),
		int(worker.registryInterval/time.Millisecond),
		activeSlots,
		draining,
		ProtocolVersion,
		sdkLanguage,
		Version,
		worker.workerName,
	)
	if err == nil && len(rows) != 1 {
		err = errors.New(invalidWorkerRegistrationResultMessage)
	}
	if err != nil {
		worker.logRegistrationFailure(ctx, err)
		worker.reportRegistrationError(err)
		return
	}
	paused, ok := rows[0][rowPausedField].(bool)
	if !ok {
		err = errors.New(invalidWorkerRegistrationResultMessage)
		worker.logRegistrationFailure(ctx, err)
		worker.reportRegistrationError(err)
		return
	}
	worker.logRegistration(ctx, workerRegistrationState{activeSlots: activeSlots, draining: draining, paused: paused})
	wasPaused := worker.remotelyPaused.Swap(paused)
	worker.registered.Store(true)
	if wasPaused != paused {
		event, message := workerResumedEvent, workerResumedRemotelyLogMessage
		if paused {
			event, message = workerPausedEvent, workerPausedRemotelyLogMessage
		}
		logWorkerEvent(ctx, worker.registrationLogger(), slog.LevelInfo, event, message, worker.workerQueueAttributes)
	}
}

// registrationLogger is the logger of the registration records. A worker that NewWorker made
// already has a recovering logger, so this returns it unchanged. The registration path also runs
// the reporter callback, and a logger panic there must not end the refresh.
func (worker *Worker) registrationLogger() *slog.Logger { return newRecoveringLogger(worker.logger) }

// startRegistration prepares the registration of a new run: the run is not registered yet, and
// its first registration writes workhorse.worker.registered, as in TypeScript.
func (worker *Worker) startRegistration() {
	worker.registered.Store(false)
	worker.forgetLoggedRegistration()
}

// forgetLoggedRegistration clears the state of the last workhorse.worker.registered record, so the
// next registration writes a record.
func (worker *Worker) forgetLoggedRegistration() {
	worker.registrationLogMu.Lock()
	defer worker.registrationLogMu.Unlock()
	worker.loggedRegistration = nil
}

// workerRegistrationState is the part of a registration that workhorse.worker.registered names.
type workerRegistrationState struct {
	activeSlots int
	draining    bool
	paused      bool
}

// logRegistration writes workhorse.worker.registered after the first successful registration and
// after a change of the active slots, the draining state, or the pause result of PostgreSQL. An
// unchanged refresh writes no record (Worker.refreshRegistration in TypeScript).
func (worker *Worker) logRegistration(ctx context.Context, state workerRegistrationState) {
	worker.registrationLogMu.Lock()
	defer worker.registrationLogMu.Unlock()
	if worker.loggedRegistration != nil && *worker.loggedRegistration == state {
		return
	}
	worker.loggedRegistration = &state
	logWorkerEvent(ctx, worker.registrationLogger(), slog.LevelDebug, workerRegisteredEvent, workerRegisteredLogMessage,
		func() []any {
			return append(worker.workerQueueAttributes(),
				slog.Int(workerConcurrencyAttribute, worker.concurrency),
				slog.Int(workerActiveSlotsAttribute, state.activeSlots),
				slog.Bool(workerDrainingAttribute, state.draining),
				slog.Bool(workerPausedAttribute, state.paused),
			)
		})
}

// logRegistrationFailure writes workhorse.worker.registration_failed with the Go type of the error.
// The record never holds the error message, which goes to OnRegistrationError.
func (worker *Worker) logRegistrationFailure(ctx context.Context, err error) {
	logWorkerEvent(ctx, worker.registrationLogger(), slog.LevelInfo, workerRegistrationFailedEvent,
		workerRegistrationFailedLogMessage, func() []any {
			return append(worker.workerQueueAttributes(), slog.String(errorTypeAttribute, fmt.Sprintf(goTypeFormat, err)))
		})
}

func (worker *Worker) reportRegistrationError(err error) {
	if worker.onRegistrationError == nil {
		return
	}
	callReporter(worker.logger, worker.workerID, registrationReporterCallback, &worker.registrationReporter, func() {
		worker.onRegistrationError(err)
	})
}

func (worker *Worker) deregister(ctx context.Context, executor Executor) {
	// The registration that follows a deregistration is a first registration again.
	worker.forgetLoggedRegistration()
	if !worker.registryEnabled || !worker.registered.Swap(false) {
		return
	}
	// A worker that cannot deregister in time ages out of the fleet view on its heartbeat window.
	// deregister_worker_v2 deletes the row only while it names the instance of this run, so a late
	// call cannot delete the row of a later run.
	deregisterContext, cancel := context.WithTimeout(ctx, deregistrationTimeout)
	defer cancel()
	rows, err := executor.Query(
		deregisterContext,
		internalStatementRegistry[deregisterWorkerStatementName],
		worker.workerID,
		worker.instanceID,
	)
	if err != nil || len(rows) != 1 {
		return
	}
	deregistered, ok := rows[0][rowDeregisteredField].(bool)
	if !ok {
		return
	}
	logWorkerEvent(ctx, worker.logger, slog.LevelDebug, workerDeregisteredEvent, workerDeregisteredLogMessage,
		func() []any {
			return []any{
				slog.String(workerIDAttribute, worker.workerID),
				slog.Bool(workerDeregisteredAttribute, deregistered),
			}
		})
}

func (worker *Worker) acquireRun(ctx context.Context) (func(), error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-worker.runPermit:
		return func() { worker.runPermit <- struct{}{} }, nil
	}
}

func (worker *Worker) maintenanceLoop(ctx context.Context) error {
	// A panic of caller code in a maintenance query becomes the error of that pass (SM-2010).
	runMaintenance := func() error { return recoverQueryPanic(func() error { return worker.runMaintenance(ctx) }) }
	if err := runMaintenance(); err != nil {
		return err
	}
	ticker := time.NewTicker(worker.maintenanceInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			if err := runMaintenance(); err != nil {
				return err
			}
		}
	}
}

// warnWhenSlow starts the slow-statement timer of one maintenance pass or one claim statement. If
// the statement still runs after ShutdownGracePeriod, the timer logs statementSlowEvent once with
// the measured wait. The caller must call the returned function when the statement returns, on
// every path. The timer does not change the statement, and a zero grace starts no timer.
func (worker *Worker) warnWhenSlow(ctx context.Context, statement string) func() bool {
	budget := worker.shutdownGracePeriod
	if budget <= 0 {
		return func() bool { return false }
	}
	startedAt := time.Now()
	timer := time.AfterFunc(budget, func() {
		// A logger that panics must not stop the process from a timer goroutine.
		defer func() { _ = recover() }()
		elapsed := time.Since(startedAt).Milliseconds()
		logWorkerEvent(
			ctx,
			worker.logger,
			slog.LevelWarn,
			statementSlowEvent,
			statementSlowLogMessage,
			func() []any {
				return []any{
					slog.String(workerIDAttribute, worker.workerID),
					slog.String(workerStatementAttribute, statement),
					slog.Int64(workerElapsedAttribute, elapsed),
				}
			},
		)
	})
	return timer.Stop
}

func (worker *Worker) runMaintenance(ctx context.Context) error {
	return worker.runMaintenanceOn(ctx, NewPGXExecutor(worker.pool))
}

// runMaintenanceOn runs one maintenance pass on executor. A test gives it the rows of tick_v1.
func (worker *Worker) runMaintenanceOn(ctx context.Context, executor Executor) error {
	defer worker.warnWhenSlow(ctx, maintenanceStatementKind)()
	passStart := worker.routineClock()
	due, lastOffer := worker.dueForMaintenanceRoutines(passStart)
	worker.metrics.recordMaintenanceDrift(
		ctx,
		maintenanceTickOperation,
		passStart,
		time.Duration(worker.lastTickStart.Load()),
		worker.maintenanceInterval,
	)
	if due {
		worker.metrics.recordMaintenanceDrift(
			ctx,
			maintenanceRoutinesOperation,
			passStart,
			lastOffer,
			worker.maintenanceRoutineInterval,
		)
	}
	rows, err := executor.Query(
		ctx,
		internalStatementRegistry[tickStatementName],
		workerPromotionLimit,
		workerRecoveryLimit,
	)
	if err != nil {
		return err
	}
	if len(rows) == 0 {
		return errors.New(invalidMaintenanceResultMessage)
	}
	for _, row := range rows {
		phase, phaseOK := row[rowPhaseField].(string)
		skipped, skippedOK := row[rowSkippedLockField].(bool)
		if !phaseOK || !skippedOK {
			return errors.New(invalidMaintenanceResultMessage)
		}
		worker.metrics.recordMaintenance(ctx, maintenanceTickOperation, phase, skipped, row)
		worker.logMaintenancePhase(ctx, maintenanceTickOperation, phase, skipped, row)
		if skipped {
			continue
		}
		if row[rowErrorField] != nil {
			// tick_v1 reports a phase failure as data, and the next tick retries the phase. Returning
			// it would stop every worker in the fleet on one lock timeout.
			// The error holds SQLERRM, which can hold data of a row, so the record has a fixed body
			// and only the SQLSTATE of the error (ADR 0131 section 6.2).
			attributes := []any{
				slog.String(maintenancePhaseAttribute, phase),
				slog.String(workerIDAttribute, worker.workerID),
			}
			if code, ok := maintenanceErrorCode(row[rowErrorField]); ok {
				attributes = append(attributes, slog.String(dbResponseStatusCodeAttribute, code))
			}
			worker.logger.WarnContext(ctx, maintenancePhaseFailedLogMessage, attributes...)
			continue
		}
		if phase == recoverMaintenancePhase {
			worker.recordRecovery(ctx, row)
		}
	}
	if due {
		worker.lastRoutineOffer.Store(int64(passStart))
		if err := worker.runMaintenanceRoutines(ctx, executor); err != nil {
			return err
		}
	}
	worker.lastTickStart.Store(int64(passStart))
	if len(worker.scheduleNamespaces) > 0 {
		return worker.fireDueSchedules(ctx, executor)
	}
	return nil
}

func (worker *Worker) runMaintenanceRoutines(ctx context.Context, executor Executor) error {
	// Maintenance writes shared due times and retention cutoffs, so the database clock chooses its
	// time. pgx sends a string in text format, and PostgreSQL resolves "now" at the start of this
	// autocommit statement.
	maintenance, err := executor.Query(
		ctx,
		internalStatementRegistry[runMaintenanceStatementName],
		databaseNow,
	)
	if err != nil {
		return err
	}
	for _, row := range maintenance {
		phase, ok := row[rowPhaseField].(string)
		if !ok {
			return errors.New(invalidMaintenanceResultMessage)
		}
		skipped, ok := row[rowSkippedLockField].(bool)
		if !ok {
			return errors.New(invalidMaintenanceResultMessage)
		}
		worker.metrics.recordMaintenance(ctx, maintenanceRoutinesOperation, phase, skipped, row)
		worker.logMaintenancePhase(ctx, maintenanceRoutinesOperation, phase, skipped, row)
	}
	return nil
}

// maintenanceErrorCode returns the SQLSTATE in the error object of a tick_v1 phase. It accepts only
// five characters of 0-9 and A-Z, so the record never holds other text of the error.
func maintenanceErrorCode(value any) (string, bool) {
	object, ok := value.(map[string]any)
	if !ok {
		return emptyString, false
	}
	code, ok := object[maintenanceErrorCodeField].(string)
	if !ok || len(code) != 5 {
		return emptyString, false
	}
	for index := range len(code) {
		if character := code[index]; (character < '0' || character > '9') && (character < 'A' || character > 'Z') {
			return emptyString, false
		}
	}
	return code, true
}

// logMaintenancePhase writes workhorse.maintenance.completed for a phase that changed rows or
// returned an error. A successful no-op and a skipped advisory lock write no record.
func (worker *Worker) logMaintenancePhase(ctx context.Context, operation, phase string, skipped bool, row Row) {
	rowsAffected, _ := integer(row[rowRowsAffectedField])
	if rowsAffected == 0 && row[rowErrorField] == nil {
		return
	}
	logWorkerEvent(ctx, worker.logger, slog.LevelInfo, maintenanceCompletedEvent, maintenanceCompletedLogMessage,
		func() []any {
			return []any{
				slog.String(maintenanceOperationAttribute, operation),
				slog.String(maintenancePhaseAttribute, phase),
				slog.Int(maintenanceRowsAttribute, rowsAffected),
				slog.Bool(maintenanceSkippedLockAttr, skipped),
			}
		})
}

// dueForMaintenanceRoutines reports whether the pass that started at now offers the slow routines.
// It also returns the routineClock reading of the last offer, 0 before the first one.
// Run and RunOnce hold the run permit, so two passes never run at the same time.
func (worker *Worker) dueForMaintenanceRoutines(now time.Duration) (bool, time.Duration) {
	last := worker.lastRoutineOffer.Load()
	return last == 0 || int64(now)-last >= int64(worker.maintenanceRoutineInterval), time.Duration(last)
}

// monotonicEpoch is a fixed time.Time with a monotonic reading. UnixNano drops that reading, so a
// stored elapsed time is a duration since this epoch.
var monotonicEpoch = time.Now()

// sinceMonotonicEpoch is the time since monotonicEpoch on the monotonic clock.
func sinceMonotonicEpoch() time.Duration {
	return time.Since(monotonicEpoch)
}

func (worker *Worker) recordRecovery(ctx context.Context, row Row) {
	expired, expiredOK := integer(row[rowExpiredLeasesField])
	retried, retriedOK := integer(row[rowRetriedField])
	rowsAffected, rowsOK := integer(row[rowRowsAffectedField])
	if worker.metrics.enabled && expiredOK && expired > 0 {
		worker.metrics.expiredLeases.Add(ctx, int64(expired))
	}
	if worker.metrics.enabled && retriedOK && retried > 0 {
		for _, retry := range recoveryRetries(retried, row[rowRetryDimensionsField]) {
			worker.metrics.retried.Add(
				ctx,
				retry.count,
				metric.WithAttributes(
					attribute.String(queueNameAttribute, retry.queue),
					attribute.String(taskTypeAttribute, retry.taskType),
				),
			)
		}
	}
	if rowsOK && rowsAffected > 0 {
		logWorkerEvent(
			ctx,
			worker.logger,
			slog.LevelInfo,
			leasesRecoveredEvent,
			leasesRecoveredLogMessage,
			func() []any {
				return []any{
					slog.Int(recoveryRowsAffectedAttribute, rowsAffected),
					slog.Int(recoveryExpiredLeasesAttribute, expired),
					slog.Int(recoveryRetriedAttribute, retried),
				}
			},
		)
	}
}

// recoveryRetry is one workhorse.tasks.retried addition of a recovery result.
type recoveryRetry struct {
	queue    string
	taskType string
	count    int64
}

// recoveryRetries gives the workhorse.tasks.retried additions for one recovery result: one for each
// queue and task type of retry_dimensions, and unknown for both when retried is larger than the
// list. A missing queue or task type is unknown. Every SDK counts recovery retries this way.
func recoveryRetries(retried int, value any) []recoveryRetry {
	switch encoded := value.(type) {
	case string:
		value = []byte(encoded)
	}
	decoded, err := decodedJSON(value)
	if err != nil {
		decoded = nil
	}
	dimensions, _ := decoded.([]any)
	text := func(dimension map[string]any, key string) string {
		if value, ok := dimension[key].(string); ok {
			return value
		}
		return telemetryUnknownValue
	}
	var retries []recoveryRetry
	index := make(map[[2]string]int)
	for _, raw := range dimensions {
		dimension, _ := raw.(map[string]any)
		key := [2]string{text(dimension, retryDimensionQueueKey), text(dimension, retryDimensionTypeKey)}
		if position, seen := index[key]; seen {
			retries[position].count++
			continue
		}
		index[key] = len(retries)
		retries = append(retries, recoveryRetry{queue: key[0], taskType: key[1], count: 1})
	}
	if unlisted := int64(retried) - int64(len(dimensions)); unlisted > 0 {
		retries = append(retries, recoveryRetry{queue: telemetryUnknownValue, taskType: telemetryUnknownValue, count: unlisted})
	}
	return retries
}

// A nil evaluation instant asks the database for its own clock, so schedules, budgets, and rate
// limits all advance on one clock rather than on this process's.
func (worker *Worker) fireDueSchedules(ctx context.Context, executor Executor) error {
	rows, err := executor.Query(
		ctx,
		internalStatementRegistry[fireDueSchedulesStatementName],
		worker.scheduleNamespaces,
		nil,
		worker.scheduleCatchupLimit,
		worker.maintenanceInterval.Milliseconds(),
	)
	if err != nil {
		return err
	}
	// The lag reads the clock once, after the statement returns, as in Python, Ruby, and .NET.
	now := time.Now()
	// Each row is one occurrence. A task ID is a new task, and no task ID is an occurrence that an
	// earlier evaluation already fired.
	for _, row := range rows {
		namespace, _ := row[rowNamespaceField].(string)
		name, _ := row[rowScheduleNameField].(string)
		if taskID, ok := uuidString(row[rowTaskIDField]); ok {
			if occurrence, ok := row[rowOccurrenceAtField].(time.Time); ok {
				worker.metrics.recordScheduleFired(ctx, namespace, name, occurrence, now)
			}
			logWorkerEvent(ctx, worker.logger, slog.LevelInfo, scheduleFiredEvent, scheduleFiredLogMessage,
				func() []any {
					return []any{
						slog.String(scheduleNamespaceAttribute, namespace),
						slog.String(scheduleNameAttribute, name),
						slog.String(taskIDAttribute, taskID),
					}
				})
			continue
		}
		logWorkerEvent(ctx, worker.logger, slog.LevelDebug, scheduleFireReplayedEvent, scheduleFireReplayedLogMessage,
			func() []any {
				return []any{
					slog.String(scheduleNamespaceAttribute, namespace),
					slog.String(scheduleNameAttribute, name),
				}
			})
	}
	return nil
}

func (worker *Worker) runOnce(ctx context.Context, executor Executor) (bool, error) {
	if !worker.heartbeatReady() {
		return false, nil
	}
	// The executions of an ended run can hold every slot. Their handlers count toward the
	// concurrency, so RunOnce starts no other handler.
	if int(worker.endedRunSlots.Load()) >= worker.concurrency {
		return false, nil
	}
	task, claimErr := worker.claimNext(context.WithoutCancel(ctx), executor)
	if errors.Is(claimErr, errHeartbeatClaimGateClosed) {
		claimErr = nil
	}
	if task == nil {
		return false, claimErr
	}
	handler := worker.handlerFor(task.Type)
	var err error
	if handler == nil {
		err = worker.release(ctx, executor, *task)
	} else {
		err = worker.execute(ctx, executor, *task, handler)
	}
	// A pass that only handed its claim back made no progress: the task returns to its queue
	// untouched. Reporting it as processed would spin a caller's loop, and Run's own fill loop
	// already counts such a pass as empty for the poll backoff.
	processed := handler != nil
	if err != nil {
		return processed, err
	}
	return processed, claimErr
}

func (worker *Worker) claimNext(ctx context.Context, executor Executor) (*ClaimedTask, error) {
	tasks, err := worker.claimNextMany(ctx, executor, 1, 1)
	if len(tasks) == 0 {
		return nil, err
	}
	return &tasks[0], err
}

// nextClaimQueue advances the round-robin cursor and records that a claim asks the queue now.
// Claims overlap, so the cursor is shared state.
func (worker *Worker) nextClaimQueue() string {
	worker.queueCursorMu.Lock()
	defer worker.queueCursorMu.Unlock()
	queue := worker.queues[worker.nextQueueIndex]
	worker.nextQueueIndex = (worker.nextQueueIndex + 1) % len(worker.queues)
	worker.queueAskedAt[queue] = time.Now()
	return queue
}

// markQueuesAsked records that a claim asks each of queues now.
func (worker *Worker) markQueuesAsked(queues ...string) {
	now := time.Now()
	worker.queueCursorMu.Lock()
	defer worker.queueCursorMu.Unlock()
	for _, queue := range queues {
		worker.queueAskedAt[queue] = now
	}
}

// otherQueueWaiting reports whether a queue other than queue has had no claim for interval. A fused
// claim asks only its own queue, so while that queue has a backlog its completions would keep every
// slot, and no plain claim would ask the other queues (ADR 0076, rule 17). A single-queue worker
// never waits.
func (worker *Worker) otherQueueWaiting(queue string, interval time.Duration) bool {
	if len(worker.queues) < 2 {
		return false
	}
	worker.queueCursorMu.Lock()
	defer worker.queueCursorMu.Unlock()
	for _, other := range worker.queues {
		if askedAt, asked := worker.queueAskedAt[other]; other != queue && asked && time.Since(askedAt) >= interval {
			return true
		}
	}
	return false
}

// claimNextMany fills up to limit slots from the configured queues in round-robin order. A
// fast-tier queue takes at most fastLimit of them, which is how a cohort claim stays within its
// cohort while a full-tier answer still fills every slot the claim reserved.
// Promotion of due scheduled rows belongs to the maintenance tick, which every worker runs on
// its maintenance interval, so the claim path issues only the claim statements.
func (worker *Worker) claimNextMany(
	ctx context.Context,
	executor Executor,
	limit int,
	fastLimit int,
) ([]ClaimedTask, error) {
	executor, release, err := worker.claimConnection(ctx, executor)
	if err != nil {
		return nil, err
	}
	defer release()
	tasks := make([]ClaimedTask, 0, limit)
	for range worker.queues {
		// The gate is read on the held connection, right before each claim statement, so a claim
		// that waited for the pool does not claim after the heartbeat connection went away.
		if !worker.heartbeatReady() {
			return tasks, errHeartbeatClaimGateClosed
		}
		queue := worker.nextClaimQueue()
		startedAt := time.Now()
		rows, fast, sentAt, err := worker.claimQueue(ctx, executor, queue, limit-len(tasks), fastLimit-len(tasks))
		if err != nil {
			return tasks, err
		}
		claimResult := telemetryEmptyValue
		if len(rows) > 0 {
			claimResult = telemetryClaimedValue
		}
		if worker.metrics.enabled {
			worker.metrics.claimDuration.Record(
				ctx,
				float64(time.Since(startedAt))/float64(time.Millisecond),
				metric.WithAttributes(
					attribute.String(queueNameAttribute, queue),
					attribute.String(claimResultAttribute, claimResult),
				),
			)
		}
		tasks, err = worker.appendClaimedTasks(ctx, tasks, rows, queue, sentAt, fast)
		if err != nil {
			return tasks, err
		}
		if len(tasks) == limit {
			break
		}
	}
	return tasks, nil
}

// appendClaimedTasks decodes claimed rows into tasks that carry when their claim was sent.
// decodeClaimedRows decodes claimed rows as appendClaimedTasks does, without telemetry. It stops at
// the first row that does not decode.
func decodeClaimedRows(rows []Row, queue string, sentAt time.Time, fast bool) []ClaimedTask {
	tasks := make([]ClaimedTask, 0, len(rows))
	for _, row := range rows {
		task, err := claimedTask(row, queue)
		if err != nil {
			break
		}
		task.claimSentAt = sentAt
		task.fastTier = fast
		tasks = append(tasks, task)
	}
	return tasks
}

func (worker *Worker) appendClaimedTasks(
	ctx context.Context,
	tasks []ClaimedTask,
	rows []Row,
	queue string,
	sentAt time.Time,
	fast bool,
) ([]ClaimedTask, error) {
	for _, row := range rows {
		task, err := claimedTask(row, queue)
		if err != nil {
			return tasks, err
		}
		task.claimSentAt = sentAt
		task.fastTier = fast
		logWorkerEvent(
			ctx,
			worker.logger,
			slog.LevelDebug,
			taskClaimedEvent,
			taskClaimedLogMessage,
			func() []any { return taskLogAttributes(task, worker.workerID) },
		)
		if worker.metrics.enabled {
			worker.metrics.claimed.Add(ctx, 1, taskMetricOptions(task))
		}
		tasks = append(tasks, task)
	}
	return tasks, nil
}

// writeCompletion records a success and reports whether the fence still held. A fast task completes
// through complete_many_and_claim. Inside Run it joins the batch of its cohort, and the same
// statement claims replacements for the slots the dispatch loop reserved. If its queue left the fast
// tier after the claim, PostgreSQL refuses that statement and complete_v1 settles the task instead.
func (worker *Worker) writeCompletion(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	encoded []byte,
) (bool, error) {
	if task.fastTier {
		accepted, err := worker.writeFastCompletion(ctx, executor, task, encoded)
		if fastTierRejection(err) == nil {
			return accepted, err
		}
		worker.markFullTier(task.Queue)
	}
	arguments := append(worker.fencedLease(task).parameters(), encoded)
	rows, err := queryFencedWrite(ctx, executor, protocolStatementRegistry[completeStatementName], arguments...)
	if err != nil {
		return false, err
	}
	if len(rows) != 1 {
		return false, errors.New(invalidCompletionResultMessage)
	}
	accepted, ok := rows[0][rowAcceptedField].(bool)
	if !ok {
		return false, errors.New(invalidCompletionResultMessage)
	}
	return accepted, nil
}

func (worker *Worker) writeFastCompletion(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	encoded []byte,
) (bool, error) {
	entry := &completionEntry{
		ctx:      ctx,
		executor: executor,
		task:     task,
		encoded:  encoded,
		filter:   worker.claimFilter(),
		answer:   make(chan completionAnswer, 1),
	}
	if task.slot == nil {
		// Outside Run the executor may be a caller's transaction, so the completion goes alone.
		worker.completeChunk(task.Queue, []*completionEntry{entry}, false)
		answer := <-entry.answer
		return answer.accepted, answer.err
	}
	// Only the loop of the run that launched the task can reserve slots for its fused claim.
	reservation := task.slot.claimer.reserve(task)
	if reservation != nil {
		entry.limit = reservation.limit
	}
	key := completionBatchKey{
		queue:     task.Queue,
		cohort:    task.slot.cohort,
		claimer:   task.slot.claimer,
		taskTypes: taskTypesKey(entry.filter.taskTypes),
	}
	answer := worker.completions.submit(worker, key, entry)
	if answer.err != nil {
		reservation.settle(nil, false)
		return false, answer.err
	}
	// The completion and its claim committed. If code after this point panics, the loop still
	// gets each claimed task that decodes, so the tasks run and Run can return at a stop. The
	// panic then continues to the recover of execute.
	settled := false
	defer func() {
		if settled {
			return
		}
		if recovered := recover(); recovered != nil {
			claimed := decodeClaimedRows(answer.rows, task.Queue, answer.sentAt, true)
			reservation.settle(claimed, entry.limit > 0)
			panic(recovered)
		}
	}()
	tasks, err := worker.appendClaimedTasks(ctx, nil, answer.rows, task.Queue, answer.sentAt, true)
	// Every decoded task holds a lease, so it runs even when a later row failed to decode. A
	// statement that the closed gate held to a claim limit of 0 says nothing about the backlog.
	settled = true
	reservation.settle(tasks, entry.limit > 0)
	if err != nil {
		return false, err
	}
	return answer.accepted, nil
}

// completionBatcher groups the fast-tier completions that finish while an earlier batch of the same
// queue and cohort is in flight. One batch per key is in flight at a time, and the next one leaves
// when it returns. A completion that finds its key idle leaves at once, so batching adds no delay.
type completionBatcher struct {
	mu       sync.Mutex
	pending  map[completionBatchKey][]*completionEntry
	flushing map[completionBatchKey]bool
}

// completionBatchKey names one batch. claimer keeps the completions of each run in their own
// statements, so a completion that outlived its run cannot join, or fail, a later run's batch.
// taskTypes keeps the completions whose claims name different task types in their own statements,
// so a statement claims only the types that each of its entries names.
type completionBatchKey struct {
	queue     string
	cohort    int
	claimer   *completionClaimer
	taskTypes string
}

// taskTypesKey encodes a sorted task-type list as one comparable value.
func taskTypesKey(taskTypes []string) string {
	return strings.Join(taskTypes, taskTypesKeySeparator)
}

type completionEntry struct {
	ctx      context.Context
	executor Executor
	task     ClaimedTask
	encoded  json.RawMessage
	filter   claimFilter
	// limit is how many tasks this entry's reservation lets the statement claim.
	limit  int
	answer chan completionAnswer
}

type completionAnswer struct {
	accepted bool
	rows     []Row
	sentAt   time.Time
	err      error
}

func (batcher *completionBatcher) submit(
	worker *Worker,
	key completionBatchKey,
	entry *completionEntry,
) completionAnswer {
	batcher.mu.Lock()
	if batcher.pending == nil {
		batcher.pending = make(map[completionBatchKey][]*completionEntry)
		batcher.flushing = make(map[completionBatchKey]bool)
	}
	batcher.pending[key] = append(batcher.pending[key], entry)
	start := !batcher.flushing[key]
	batcher.flushing[key] = true
	batcher.mu.Unlock()
	if start {
		go batcher.flush(worker, key)
	}
	return <-entry.answer
}

func (batcher *completionBatcher) flush(worker *Worker, key completionBatchKey) {
	for {
		batcher.mu.Lock()
		entries := batcher.pending[key]
		delete(batcher.pending, key)
		if len(entries) == 0 {
			delete(batcher.flushing, key)
			batcher.mu.Unlock()
			return
		}
		batcher.mu.Unlock()
		chunks := completionChunks(entries)
		var wait sync.WaitGroup
		for _, chunk := range chunks {
			wait.Add(1)
			go func() {
				defer wait.Done()
				worker.completeChunk(key.queue, chunk, true)
			}()
		}
		wait.Wait()
	}
}

// completionChunks splits a batch so no statement settles more than completionBatchLimit tasks or
// claims more than completionBatchLimit. An entry whose own limit exceeds the bound goes alone.
func completionChunks(entries []*completionEntry) [][]*completionEntry {
	var chunks [][]*completionEntry
	var chunk []*completionEntry
	limit := 0
	for _, entry := range entries {
		if len(chunk) > 0 && (len(chunk) == completionBatchLimit || limit+entry.limit > completionBatchLimit) {
			chunks = append(chunks, chunk)
			chunk, limit = nil, 0
		}
		chunk = append(chunk, entry)
		limit += entry.limit
	}
	return append(chunks, chunk)
}

// completeChunk runs one complete_many_and_claim statement and answers every entry in it. The
// claimed tasks go to the entries in order, each up to its own limit. A failed statement fails only
// its own entries.
//
// The chunk names its tasks in task ID order, as the heartbeat names its leases, so the two
// statements lock shared runtime rows in the same order. A plan that locks in another order can
// still deadlock. PostgreSQL then rolls back the whole statement, so queryFencedWrite sends the
// chunk again.
//
// A flush goroutine sets guarded. Then a panic of caller code in the statement, such as in a pgx
// tracer, becomes the error of the statement, and each entry gets that error as its answer
// (SM-2010). The execution goroutine of RunOnce does not set it, so its own recover fails the
// attempt (SM-1938).
func (worker *Worker) completeChunk(queue string, chunk []*completionEntry, guarded bool) {
	slices.SortFunc(chunk, func(left, right *completionEntry) int {
		return strings.Compare(left.task.ID, right.task.ID)
	})
	ids := make([]string, len(chunk))
	fences := make([]int64, len(chunk))
	results := make([]json.RawMessage, len(chunk))
	limit := 0
	for _, entry := range chunk {
		limit += entry.limit
	}
	executor := chunk[0].executor
	if guarded {
		executor = guardQueries(executor)
	}
	if limit > 0 {
		// A chunk that claims holds its connection first, so the gate is read after the wait for
		// the pool and right before each attempt of the statement.
		held, release, err := worker.claimConnection(chunk[0].ctx, executor)
		if err != nil {
			for _, entry := range chunk {
				entry.answer <- completionAnswer{err: err}
			}
			return
		}
		defer release()
		executor = held
	}
	for index, entry := range chunk {
		ids[index] = entry.task.ID
		fences[index] = entry.task.FenceToken
		results[index] = entry.encoded
	}
	if limit > 0 {
		defer worker.warnWhenSlow(chunk[0].ctx, claimStatementKind)()
	}
	// The batch key holds the task types. Each type keeps its version for the life of the worker.
	filter := chunk[0].filter
	var sentAt time.Time
	rows, err := queryFencedWriteEach(
		chunk[0].ctx,
		executor,
		filter.statement(completeManyAndClaimStatementName, versionedFusedClaimStatementName),
		func() ([]any, error) {
			// Without the heartbeat connection, this attempt and every later one settle the
			// chunk and claim nothing. The entries keep a limit of 0, so the dispatch loop
			// returns their reservations.
			if limit > 0 && !worker.heartbeatReady() {
				for _, entry := range chunk {
					entry.limit = 0
				}
				limit = 0
			}
			sentAt = time.Now()
			return filter.arguments(
				worker.workerID, ids, fences, results, queue, limit, int(worker.leaseDuration/time.Millisecond),
			), nil
		},
	)
	var accepted []any
	if err == nil {
		ok := len(rows) > 0
		if ok {
			accepted, ok = rows[0][rowAcceptedField].([]any)
		}
		if !ok {
			err = errors.New(invalidCompletionResultMessage)
		}
	}
	if err != nil {
		for _, entry := range chunk {
			entry.answer <- completionAnswer{err: err}
		}
		return
	}
	acceptedIDs := make(map[string]struct{}, len(accepted))
	for _, id := range accepted {
		if id, ok := uuidString(id); ok {
			acceptedIDs[id] = struct{}{}
		}
	}
	claimed := claimedFastRows(rows)
	for _, entry := range chunk {
		take := min(entry.limit, len(claimed))
		_, isAccepted := acceptedIDs[entry.task.ID]
		entry.answer <- completionAnswer{
			accepted: isAccepted,
			rows:     claimed[:take:take],
			sentAt:   sentAt,
		}
		claimed = claimed[take:]
	}
}

// claimQueue claims from one queue. It tries the fast claim first, because only PostgreSQL knows a
// queue's tier. Before it probes a queue of unknown tier, the worker reads the tier. A full-tier
// answer marks the queue as full tier until the next probe, and the worker then claims through
// claim_many. Thus a full-tier queue never receives the fast claim, which PostgreSQL refuses
// with an error that it writes to its log. A queue that moved to the full tier after the read
// still refuses the fast claim, and the refusal also marks it full tier. A fast-tier queue takes
// at most fastLimit tasks. sentAt is when the worker sent the claim statement that returned rows.
//
// The lease of a claimed task starts at its claim, not at the tier read, so a slow read cannot
// make a just-leased task look expired. Thus sentAt is taken right before each claim statement,
// and the probe interval keeps its own clock.
//
// Each claim statement names the task types that the worker has handlers for (SM-2085).
func (worker *Worker) claimQueue(
	ctx context.Context,
	executor Executor,
	queue string,
	limit int,
	fastLimit int,
) ([]Row, bool, time.Time, error) {
	leaseMS := int(worker.leaseDuration / time.Millisecond)
	filter := worker.claimFilter()
	if worker.probesFastTier(queue) {
		// The tier read comes first. A full-tier queue does not use the fast limit, so a fast limit
		// of zero must not stop its claim.
		fast, err := worker.readsFastTier(ctx, executor, queue)
		if err != nil {
			return nil, false, time.Time{}, err
		}
		if !fast {
			worker.markFullTier(queue)
			return worker.claimFullTier(ctx, executor, queue, limit, filter)
		}
		if fastLimit <= 0 {
			return nil, false, time.Time{}, nil
		}
		var sentAt time.Time
		rows, err := func() ([]Row, error) {
			defer worker.warnWhenSlow(ctx, claimStatementKind)()
			return queryFencedWriteEach(
				ctx,
				executor,
				filter.statement(completeManyAndClaimStatementName, versionedFusedClaimStatementName),
				func() ([]any, error) {
					if !worker.heartbeatReady() {
						return nil, errHeartbeatClaimGateClosed
					}
					sentAt = time.Now()
					return filter.arguments(
						worker.workerID, []string{}, []int64{}, []json.RawMessage{}, queue, min(limit, fastLimit), leaseMS,
					), nil
				},
			)
		}()
		if err == nil {
			worker.markFastTier(queue)
			return claimedFastRows(rows), true, sentAt, nil
		}
		if fastTierRejection(err) == nil {
			return nil, false, time.Time{}, err
		}
		worker.markFullTier(queue)
	}
	return worker.claimFullTier(ctx, executor, queue, limit, filter)
}

// claimFullTier claims matching tasks from a full-tier queue. sentAt is when the worker sent
// the claim, which is when the lease of each claimed task starts.
func (worker *Worker) claimFullTier(
	ctx context.Context,
	executor Executor,
	queue string,
	limit int,
	filter claimFilter,
) ([]Row, bool, time.Time, error) {
	// The claim after a tier read or a refused fast claim is a new statement, so it reads the gate
	// again.
	if !worker.heartbeatReady() {
		return nil, false, time.Time{}, errHeartbeatClaimGateClosed
	}
	defer worker.warnWhenSlow(ctx, claimStatementKind)()
	sentAt := time.Now()
	rows, err := executor.Query(
		ctx,
		filter.statement(claimManyStatementName, versionedClaimManyStatementName),
		filter.arguments(queue, worker.workerID, limit, int(worker.leaseDuration/time.Millisecond))...,
	)
	return rows, false, sentAt, err
}

// readsFastTier reports whether a probe can send the fast claim to queue. A queue whose last claim
// PostgreSQL answered on the fast tier needs no read. A queue without a queue_control row is full
// tier.
func (worker *Worker) readsFastTier(ctx context.Context, executor Executor, queue string) (bool, error) {
	worker.fullTierMu.Lock()
	_, known := worker.fastTierQueues[queue]
	worker.fullTierMu.Unlock()
	if known {
		return true, nil
	}
	if !worker.heartbeatReady() {
		return false, errHeartbeatClaimGateClosed
	}
	defer worker.warnWhenSlow(ctx, claimStatementKind)()
	rows, err := executor.Query(ctx, internalStatementRegistry[queueTierStatementName], queue)
	if err != nil {
		return false, err
	}
	return len(rows) > 0 && QueueTier(stringValue(rows[0][rowTierField])) == QueueTierFast, nil
}

func (worker *Worker) probesFastTier(queue string) bool {
	worker.fullTierMu.Lock()
	defer worker.fullTierMu.Unlock()
	until, known := worker.fullTierUntil[queue]
	return !known || !time.Now().Before(until)
}

func (worker *Worker) markFullTier(queue string) {
	worker.fullTierMu.Lock()
	defer worker.fullTierMu.Unlock()
	if worker.fullTierUntil == nil {
		worker.fullTierUntil = make(map[string]time.Time)
	}
	worker.fullTierUntil[queue] = time.Now().Add(fastTierProbeInterval)
	delete(worker.fastTierQueues, queue)
}

func (worker *Worker) markFastTier(queue string) {
	worker.fullTierMu.Lock()
	defer worker.fullTierMu.Unlock()
	delete(worker.fullTierUntil, queue)
	if worker.fastTierQueues == nil {
		worker.fastTierQueues = make(map[string]struct{})
	}
	worker.fastTierQueues[queue] = struct{}{}
}

// tierState reports whether no queue is known to be full tier and whether every queue is known to
// be fast tier. Cohort claims need the first; a claim sized to one cohort needs the second.
func (worker *Worker) tierState() (noFullTier bool, allFastTier bool) {
	worker.fullTierMu.Lock()
	defer worker.fullTierMu.Unlock()
	return len(worker.fullTierUntil) == 0, len(worker.fastTierQueues) == len(worker.queues)
}

// claimedFastRows drops the placeholder row the batched statement returns when it claims nothing.
func claimedFastRows(rows []Row) []Row {
	claimed := rows[:0]
	for _, row := range rows {
		if row[rowTaskIDField] != nil {
			claimed = append(claimed, row)
		}
	}
	return claimed
}

type ownershipResult struct {
	status            ownershipStatus
	expirationSettled bool
	err               error
}

func (worker *Worker) execute(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	handler Handler,
) (resultError error) {
	// The handler, its result encoding, RetryDelay, and the logger each recover their own panic.
	// This defer runs last. It recovers a panic of other code on the execution goroutine that comes
	// before the ownership supervision starts or in a later defer, such as a telemetry provider, so
	// that panic fails the attempt.
	defer func() {
		if recovered := recover(); recovered != nil {
			_, resultError = worker.failPanickedExecution(ctx, executor, task, recovered, nil)
		}
	}()
	handlerParent, span := startHandlerSpan(ctx, task)
	// Every settlement of this attempt runs under the handler span, so its workhorse.retry span is
	// a child of it. handlerParent keeps the cancellation and the values of ctx.
	ctx = handlerParent
	outcome := handlerOutcomeUnknown
	startedAt := time.Now()
	worker.logHandlerStarted(handlerParent, task)
	settledAfterShutdown := false
	defer func() {
		// The stop still ends execute with its error, but a settled task is not a failed span.
		spanError := resultError
		if settledAfterShutdown {
			spanError = nil
		}
		finishHandlerSpan(handlerParent, span, outcome, spanError)
		duration := time.Since(startedAt)
		worker.metrics.recordHandler(handlerParent, task, outcome, duration)
		worker.logHandlerFinished(handlerParent, task, outcome, spanError == nil, duration)
	}()
	// A lost lease ends this attempt only. Lease recovery already owns the task, so the worker
	// records lease_lost and keeps claiming instead of stopping Run.
	defer func() {
		if errors.Is(resultError, ErrStaleLease) || errors.Is(resultError, errExpirationNotDue) {
			if errors.Is(resultError, errExpirationNotDue) {
				worker.logger.WarnContext(
					handlerParent,
					expirationNotDueMessage,
					taskLogAttributes(task, worker.workerID)...,
				)
			}
			outcome = handlerOutcomeLeaseLost
			resultError = nil
		}
	}()
	// The handler context has no deadline of its own. Only the ownership supervisor cancels it for
	// an expiry, after PostgreSQL confirms it, so a worker clock that runs ahead cannot end it early.
	handlerContext, cancelHandler := context.WithCancelCause(handlerParent)
	durability := &HandlerContext{
		Task: task, context: handlerContext, cancel: cancelHandler, executor: executor,
		contracts: &worker.contracts, compatibility: worker.compatibility, workerID: worker.workerID,
		logger:  worker.logger,
		permits: permitGate{executor: guardQueries(permitPool{pool: worker.pool})},
	}
	handlerReturned, releaseOwnership := worker.superviseOwnership(ctx, task, cancelHandler, &durability.permits)
	// Renewal outlives the handler: result validation and the fenced final write can wait on the
	// pool past a whole lease, and a lapsed lease would hand the finished task to recovery.
	defer releaseOwnership()
	// This defer runs before releaseOwnership. A panic in the body, such as in the Error method of
	// a handler error, fails the attempt while the lease still renews, as a usual settlement does.
	defer func() {
		if recovered := recover(); recovered != nil {
			// The telemetry defer runs after this one, so it records the outcome of the write. A
			// write after the stop that settled the attempt ends execute with the stop, but the
			// attempt keeps its outcome, as in settleStopped.
			outcome, resultError = worker.failPanickedExecution(ctx, executor, task, recovered, span)
			settledAfterShutdown = outcome != handlerOutcomeUnknown
		}
	}()
	if task.payloadError != nil {
		handler = func(context.Context, any, *HandlerContext) (any, error) {
			return nil, &PayloadDecodeError{Err: task.payloadError}
		}
	}
	result, handlerError := callHandler(task.Type, handler, handlerContext, task.Payload, durability)
	// Read before the supervisor settles, so a stop that lands after the handler returned cannot
	// turn the handler's own failure into a shutdown.
	cancelledAtReturn := durability.causeAtReturn()
	ownership := handlerReturned()
	cause := context.Cause(handlerContext)
	cancelHandler(nil)
	if failure := durability.finishAdmissions(); failure != nil && handlerError == nil {
		handlerError = failure
	}

	// The stop is the end of Run, or of the context a caller passed to RunOnce. The supervisor
	// usually reports it first, as its ownership error. A handler that fails after the stop
	// cancelled it returns its task to the queue without an attempt (ADR 0117). A panic in that
	// window still fails the attempt, on the same unwind window. A handler that returns a value
	// once the stop has come completes its task, whether it returned before or after its
	// cancellation. A handler that failed before its cancellation keeps its usual settlement, also
	// when the worker reads it after the stop, as for a batch member.
	var panicked *HandlerPanicError
	stopped := !durability.suspended.Load() && ctx.Err() != nil
	cancelledForShutdown := stopped &&
		cancelledAtReturn != nil && errors.Is(cancelledAtReturn, context.Cause(ctx))
	panickedAfterShutdown := cancelledForShutdown && errors.As(handlerError, &panicked)
	failedBeforeShutdown := stopped && handlerError != nil && cancelledAtReturn == nil
	failAfterStop := panickedAfterShutdown || failedBeforeShutdown
	stoppedForShutdown := stopped &&
		((handlerError == nil && cancelledAtReturn == nil) ||
			(cancelledForShutdown && !panickedAfterShutdown))
	var encodedResult []byte
	var lookupErr error
	var checked bool
	settleStopped := func() error {
		window, cancel := context.WithTimeout(context.WithoutCancel(ctx), handlerUnwindPeriod)
		defer cancel()
		if handlerError == nil && encodedResult == nil {
			encodedResult, handlerError = marshalResult(task.Type, result)
		}
		interrupted := errors.Is(lookupErr, context.Canceled) || errors.Is(lookupErr, context.DeadlineExceeded)
		if handlerError == nil && (!checked || interrupted) {
			handlerError, lookupErr = worker.checkResult(window, executor, task, encodedResult)
		}
		if lookupErr != nil {
			outcome = handlerOutcomeUnknown
			worker.logShutdownSettlementFailure(window, task, lookupErr)
			return shutdownSettlementError(lookupErr)
		}
		var err error
		if failAfterStop || (handlerError != nil && cancelledAtReturn == nil) {
			recordSpanError(span, handlerSpanErrorType(handlerError, task.RedactErrorDetails))
			outcome, err = worker.failAfterShutdown(window, executor, task, handlerError)
		} else {
			outcome, err = worker.settleAfterShutdown(window, executor, task, encodedResult, handlerError)
		}
		settledAfterShutdown = outcome != handlerOutcomeUnknown
		return shutdownSettlementError(err)
	}
	if ownership.err != nil && !durability.permits.scheduled && !durability.continued.Load() {
		if (stoppedForShutdown || failAfterStop) && errors.Is(ownership.err, ctx.Err()) {
			if err := settleStopped(); err != nil {
				return err
			}
		}
		return ownership.err
	}
	if durability.suspended.Load() {
		outcome = handlerOutcomeSuspended
		if durability.continued.Load() {
			outcome = handlerOutcomeSucceeded
			settledAfterShutdown = ownership.err != nil && errors.Is(ownership.err, ctx.Err())
		}
		// A handler that ends with anything other than the suspension caught it. The task still
		// suspends, and the warning is the only record that the handler swallowed it (SM-2016).
		if !errors.Is(handlerError, errDurableWaitSuspension) && !errors.Is(handlerError, errChildSuspension) {
			logWorkerEvent(
				ctx,
				worker.logger,
				slog.LevelWarn,
				signalSwallowedEvent,
				signalSwallowedMessage,
				func() []any {
					return append(
						taskLogAttributes(task, worker.workerID),
						slog.String(handlerOutcomeAttribute, string(outcome)),
					)
				},
			)
		}
		return ownership.err
	}
	// A settlement write that fails leaves the attempt without an outcome, as in TypeScript. A
	// stale answer becomes lease_lost in the defer above.
	var err error
	if ownership.status == workerOwnershipCancelRequested {
		outcome, err = worker.acknowledgeDeliveredCancellation(ctx, executor, task)
		return err
	}
	if ownership.status == workerOwnershipDeadline || ownership.status == workerOwnershipTimeout {
		if ownership.expirationSettled {
			outcome = handlerOutcomeDeadlineExceeded
			if ownership.status == workerOwnershipTimeout {
				outcome = handlerOutcomeTimeout
			}
			return nil
		}
		outcome, err = worker.settleExpiration(ctx, executor, task)
		return err
	}
	if ownership.status == workerOwnershipStale {
		outcome = handlerOutcomeLeaseLost
		return &StaleLeaseError{TaskID: task.ID}
	}
	if ownership.status == workerOwnershipNotDue {
		return errExpirationNotDue
	}
	if errors.Is(cause, ErrCancellationRequested) {
		outcome, err = worker.acknowledgeDeliveredCancellation(ctx, executor, task)
		return err
	}
	if errors.Is(cause, ErrDeadlineExceeded) || errors.Is(cause, ErrExecutionTimeout) {
		outcome, err = worker.settleExpiration(ctx, executor, task)
		return err
	}
	if errors.Is(cause, ErrLeaseLost) {
		if _, checkpoint := cause.(*CheckpointLeaseLostError); checkpoint {
			outcome, err = worker.reconcileRejectedSettlement(ctx, executor, task, &StaleLeaseError{TaskID: task.ID})
			return err
		}
		outcome = handlerOutcomeLeaseLost
		return &StaleLeaseError{TaskID: task.ID}
	}
	if ctx.Err() != nil {
		outcome = handlerOutcomeCanceled
		if stoppedForShutdown || failAfterStop {
			if err := settleStopped(); err != nil {
				return err
			}
		}
		return ctx.Err()
	}
	// A result the task cannot store fails the attempt like a handler error, so it settles under the
	// retry policy instead of reaching complete_v1, whose refusal would end Run.
	if handlerError == nil {
		encodedResult, handlerError = marshalResult(task.Type, result)
		if handlerError == nil && ctx.Err() == nil {
			handlerError, lookupErr = worker.checkResult(ctx, executor, task, encodedResult)
			checked = true
		}
		if ctx.Err() != nil {
			if err := settleStopped(); err != nil {
				return err
			}
			return ctx.Err()
		}
		if lookupErr != nil {
			handlerError = lookupErr
		}
	}
	if handlerError != nil {
		recordSpanError(span, handlerSpanErrorType(handlerError, task.RedactErrorDetails))
		failed, err := worker.failAttempt(ctx, executor, task, handlerError)
		if err != nil {
			return err
		}
		outcome = failed
		return nil
	}
	if err = worker.complete(ctx, executor, task, encodedResult); errors.Is(err, ErrStaleLease) {
		outcome, err = worker.reconcileRejectedSettlement(ctx, executor, task, err)
		return err
	} else if err != nil {
		// The completion did not settle the attempt, so it has no outcome, as in TypeScript.
		return err
	}
	outcome = handlerOutcomeSucceeded
	return nil
}

// failPanickedExecution settles an attempt whose execution panicked outside the handler. The
// panic fails the attempt as a handler panic does, with a HandlerPanicError, and span, if not nil,
// records it as the failure. Each settlement write is fenced, so if the attempt settled before the
// panic, PostgreSQL refuses this write and the attempt keeps its settlement. After the stop, the
// write uses the unwind window of failAfterShutdown, and a settled write returns its outcome with
// the error of the stop. If the settlement panics again, the error ends Run.
func (worker *Worker) failPanickedExecution(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	recovered any,
	span trace.Span,
) (outcome handlerOutcome, resultError error) {
	defer func() {
		if again := recover(); again != nil {
			outcome = handlerOutcomeUnknown
			resultError = newHandlerPanicError(executionPanicFormat, task.Type, again)
		}
	}()
	panicked := newHandlerPanicError(executionPanicFormat, task.Type, recovered)
	if span != nil {
		recordSpanError(span, handlerSpanErrorType(panicked, task.RedactErrorDetails))
	}
	if ctx.Err() != nil {
		// A failed write of the panic after the stop is an error of the run, as in settleStopped.
		window, cancel := context.WithTimeout(context.WithoutCancel(ctx), handlerUnwindPeriod)
		defer cancel()
		failed, err := worker.failAfterShutdown(window, executor, task, panicked)
		if err != nil {
			if settlement := shutdownSettlementError(err); settlement != nil {
				return handlerOutcomeUnknown, settlement
			}
		}
		return failed, ctx.Err()
	}
	failed, err := worker.failAttempt(ctx, executor, task, panicked)
	if errors.Is(err, ErrStaleLease) || errors.Is(err, errExpirationNotDue) {
		return handlerOutcomeLeaseLost, nil
	}
	if err != nil {
		return handlerOutcomeUnknown, err
	}
	return failed, nil
}

func callHandler(
	taskType string,
	handler Handler,
	ctx context.Context,
	payload any,
	durability *HandlerContext,
) (result any, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = newHandlerPanicError(workerHandlerPanicFormat, taskType, recovered)
		}
	}()
	return handler(ctx, payload, durability)
}

// superviseOwnership watches one attempt's lease. handlerReturned reports how ownership stood
// when the handler returned. An accepted lease keeps renewing after that, so the settlement that
// follows writes under a live lease. release ends the renewal and returns once the attempt has left the heartbeat batch.
//
// Once the handler has returned, a rejected renewal, a lapsed watchdog, or an expiry only stops
// renewing. The fenced settlement write then meets the same verdict in PostgreSQL and reconciles
// it, so the attempt still ends with one authoritative transition.
func (worker *Worker) superviseOwnership(
	ctx context.Context,
	task ClaimedTask,
	cancelHandler context.CancelCauseFunc,
	permits *permitGate,
) (handlerReturned func() ownershipResult, release func()) {
	if task.Deadline != nil || task.AttemptTimeout != nil {
		permits.decision = make(chan struct{}, 1)
	}
	returned := make(chan struct{})
	settled := make(chan struct{})
	done := make(chan ownershipResult, 1)
	exited := make(chan struct{})
	member := &heartbeatMember{
		ctx: ctx, task: task, cancelHandler: cancelHandler, result: make(chan ownershipResult, 1),
		renewed: make(chan acceptedRenewal, 1),
	}
	leaseEnd := worker.leaseEndFrom(task.claimSentAt)
	member.publishLeaseEnd(leaseEnd)
	worker.registerHeartbeat(member)
	go func() {
		defer close(exited)
		defer worker.unregisterHeartbeat(member)
		// An expire_owned request in flight ends with this goroutine, so a request that a lock or a
		// stalled connection holds cannot keep its pool connection after the attempt ended.
		expiryContext, cancelExpiry := context.WithCancel(ctx)
		defer cancelExpiry()
		expirationTimer := ownershipExpirationTimer(task)
		if expirationTimer != nil {
			defer expirationTimer.Stop()
		}
		// One expire_owned request at a time runs in its own goroutine, so renewals, the watchdog,
		// and heartbeat verdicts keep their effect while PostgreSQL answers.
		var expiryAnswers chan expiryAnswer
		var pendingResult *ownershipResult
		expirationRetry := expirationRetryInterval
		// The lease watchdog ends this attempt once its last accepted renewal is a full lease old.
		// A heartbeat that never answers cannot report the loss, and by then a peer may own the
		// task, so the worker stops the handler on its own clock rather than on an answer.
		watchdog := time.NewTimer(untilLeaseEnd(leaseEnd))
		defer watchdog.Stop()
		handlerRunning := true
		// applyRenewal moves the window for a renewal whose answer arrived before the window ended.
		// The supervisor can read the renewal later than that, for example after a slow log
		// record, so the instant it reads the renewal does not decide. A renewal whose answer
		// arrived after the window ended does not open it again, and applyRenewal reports false.
		applyRenewal := func(renewal acceptedRenewal) bool {
			if !renewal.answeredAt.Before(leaseEnd) {
				return false
			}
			leaseEnd = worker.leaseEndFrom(renewal.sentAt)
			member.publishLeaseEnd(leaseEnd)
			resetTimer(watchdog, untilLeaseEnd(leaseEnd))
			return true
		}
		// The handler learns of the loss before the log record, because a log handler can block
		// on its writer, and the lease must not outlive the expiry PostgreSQL holds meanwhile.
		loseLease := func() {
			if handlerRunning {
				cancelHandler(&LeaseLostError{TaskID: task.ID})
			}
			worker.recordLeaseWatchdog(ctx, task)
			if handlerRunning {
				done <- ownershipResult{status: workerOwnershipStale}
			}
		}
		for {
			var expiration <-chan time.Time
			if expirationTimer != nil {
				expiration = expirationTimer.C
			}
			// A handler that returns while a request is in flight waits for its answer, so a
			// confirmed expiry is not reported as an accepted lease.
			awaitReturn := returned
			if !handlerRunning || expiryAnswers != nil {
				awaitReturn = nil
			}
			select {
			case <-awaitReturn:
				handlerRunning = false
				done <- ownershipResult{status: workerOwnershipAccepted}
			case <-settled:
				return
			case <-ctx.Done():
				if handlerRunning {
					done <- ownershipResult{err: ctx.Err()}
				}
				return
			case result := <-member.result:
				if expiryAnswers != nil {
					// The expiry request can have caused this verdict, or settled the attempt
					// already, so its answer decides first. No later heartbeat result arrives.
					pendingResult = &result
					worker.unregisterHeartbeat(member)
					continue
				}
				if handlerRunning {
					// A stale verdict can arrive here after the request that suppressed its
					// cancellation has ended, so the supervisor always cancels. The first cause
					// stays.
					cancelHandler(ownershipCause(task, result.status))
					done <- result
				}
				return
			case renewal := <-member.renewed:
				if !applyRenewal(renewal) {
					loseLease()
					return
				}
			case <-watchdog.C:
				// select picks one ready case at random, so a renewal that arrived in time can
				// still wait in the channel. Apply it before the lease is declared lost.
				select {
				case renewal := <-member.renewed:
					if applyRenewal(renewal) {
						continue
					}
				default:
				}
				loseLease()
				return
			case <-expiration:
				if !handlerRunning {
					return
				}
				member.expiring.Store(true)
				expiryAnswers = make(chan expiryAnswer, 1)
				go func(answers chan<- expiryAnswer) {
					if err := permits.lockDecision(expiryContext); err != nil {
						answers <- expiryAnswer{err: err}
						return
					}
					defer permits.unlockDecision()
					if permits.scheduled {
						answers <- expiryAnswer{status: workerOwnershipStale}
						return
					}
					// A panic of caller code in the request becomes its error, so the handler keeps
					// running and the worker asks again (SM-2010).
					var status ownershipStatus
					err := recoverQueryPanic(func() error {
						var err error
						status, err = worker.expireOwned(expiryContext, task)
						return err
					})
					answers <- expiryAnswer{status: status, err: err}
				}(expiryAnswers)
			case answer := <-expiryAnswers:
				expiryAnswers = nil
				if answer.err == nil && answer.status != workerOwnershipNotDue &&
					answer.status != workerOwnershipAccepted {
					// PostgreSQL decided the attempt. A deadline or timeout answer is the settled
					// expiry, so execute does not write it again. The handler is cancelled while
					// expiring is still set, so a stale heartbeat that this expiry caused cannot
					// set its cause first.
					cancelHandler(ownershipCause(task, answer.status))
					done <- ownershipResult{
						status: answer.status,
						expirationSettled: answer.status == workerOwnershipDeadline ||
							answer.status == workerOwnershipTimeout,
					}
					return
				}
				member.expiring.Store(false)
				// The handler still runs, so the failed request gets its record also when a
				// heartbeat verdict that arrived during the request ends the attempt next.
				if answer.err != nil && ctx.Err() == nil {
					logWorkerEvent(
						ctx,
						worker.logger,
						slog.LevelWarn,
						expirationRequestFailedEvent,
						expirationRequestFailedMessage,
						func() []any {
							return append(
								taskLogAttributes(task, worker.workerID),
								slog.String(errorTypeAttribute, fmt.Sprintf(goTypeFormat, answer.err)),
							)
						},
					)
				}
				if pendingResult != nil {
					// A heartbeat verdict arrived during the request, and the expiry did not
					// replace it. A stale verdict did not cancel the handler, so cancel it now.
					cancelHandler(ownershipCause(task, pendingResult.status))
					done <- *pendingResult
					return
				}
				if answer.err != nil && ctx.Err() != nil {
					continue
				}
				// not_due is the database refusing an expiry its clock has not reached, and a failed
				// request proves nothing. The handler keeps running and renewing, and the worker asks
				// again after a backoff. The lease watchdog still ends an attempt nobody renews.
				resetTimer(expirationTimer, expirationRetry)
				expirationRetry = min(2*expirationRetry, expirationRetryMaximum)
			}
		}
	}()
	var returnOnce, releaseOnce sync.Once
	handlerReturned = func() ownershipResult {
		returnOnce.Do(func() { close(returned) })
		return <-done
	}
	release = func() {
		releaseOnce.Do(func() { close(settled) })
		<-exited
	}
	return handlerReturned, release
}

// leaseEndFrom reports when one lease granted at sentAt ends. A task claimed before this worker
// started measuring, such as one a caller built itself, gets a whole lease from now.
func (worker *Worker) leaseEndFrom(sentAt time.Time) time.Time {
	if sentAt.IsZero() {
		return time.Now().Add(worker.leaseDuration)
	}
	return sentAt.Add(worker.leaseDuration)
}

// untilLeaseEnd is the watchdog delay for a lease that ends at end. It is at least 1 ms.
func untilLeaseEnd(end time.Time) time.Duration {
	return max(time.Millisecond, time.Until(end))
}

func (worker *Worker) recordLeaseWatchdog(ctx context.Context, task ClaimedTask) {
	logWorkerEvent(
		ctx, worker.logger, slog.LevelWarn, leaseWatchdogEvent, leaseWatchdogLogMessage,
		func() []any { return taskLogAttributes(task, worker.workerID) },
	)
}

// holdHeartbeats takes this worker's share of the heartbeat connection its pool lends.
func (worker *Worker) holdHeartbeats() {
	worker.heartbeatMu.Lock()
	defer worker.heartbeatMu.Unlock()
	if worker.heartbeatLease == nil {
		worker.heartbeatLease = holdHeartbeatConnection(worker.pool, worker.heartbeatInterval)
	}
}

// prepareStart is the readiness check of Run and RunOnce (ADR 0071). Inside startupBudget, in order,
// it reserves the heartbeat connection ahead of any handler that could exhaust the pool, then
// borrows one ordinary connection, runs the compatibility check on it, and returns it at once. If
// either step fails, the worker does not start. The borrow proves that the pool has a connection
// to spare now. It does not prove that the pool keeps one free.
func (worker *Worker) prepareStart(ctx context.Context) error {
	worker.heartbeatMu.Lock()
	lease := worker.heartbeatLease
	worker.heartbeatMu.Unlock()
	startupContext, cancel := context.WithTimeout(ctx, worker.startupBudget)
	defer cancel()
	if err := lease.reserve(startupContext); err != nil {
		return worker.startupError(ctx, startupHeartbeatConnectionStep, err)
	}
	borrowed, err := worker.pool.Acquire(startupContext)
	if err != nil {
		return worker.startupError(ctx, startupCompatibilityConnectionStep, err)
	}
	// A panic of caller code in the check, such as in a pgx tracer, is a startup failure (SM-2010).
	err = recoverQueryPanic(func() error {
		return worker.compatibility.assertOn(startupContext, NewPGXExecutor(borrowed))
	})
	borrowed.Release()
	// A schema refusal keeps its own error. Any other failure of the check is a startup failure.
	var refusal *CompatibilityError
	if err != nil && !errors.As(err, &refusal) {
		return worker.startupError(ctx, startupCompatibilityCheckStep, err)
	}
	return err
}

// startupError names the pool, its maximum size, the step, and the budget. A run that its caller stopped returns
// the error unchanged, because the budget did not end it.
func (worker *Worker) startupError(ctx context.Context, step string, err error) error {
	if ctx.Err() != nil {
		return err
	}
	config := worker.pool.Config()
	pool := fmt.Sprintf(workerStartupPoolFormat, config.ConnConfig.Host, config.ConnConfig.Port, config.ConnConfig.Database)
	return fmt.Errorf(workerStartupConnectionErrorFormat, pool, config.MaxConns, step, worker.startupBudget, err)
}

// heartbeatReady reports whether the worker may claim. A worker claims no task, ordinary or fused,
// while its pool holds no dedicated heartbeat connection (ADR 0071). A round that fails and keeps its
// connection, or a round that holds the connection, does not close this gate.
func (worker *Worker) heartbeatReady() bool {
	worker.heartbeatMu.Lock()
	lease := worker.heartbeatLease
	worker.heartbeatMu.Unlock()
	return lease != nil && lease.ready()
}

// errHeartbeatClaimGateClosed ends a claim that found the claim gate closed on its held connection.
var errHeartbeatClaimGateClosed = errors.New(heartbeatClaimGateClosedMessage)

// holdClaimConnection returns an executor on one connection of the pool behind executor, and its
// release. A claim reads the claim gate after this wait, so the wait for the pool cannot carry a
// claim past a lost heartbeat connection. Any other executor is returned unchanged.
func holdClaimConnection(ctx context.Context, executor Executor) (Executor, func(), error) {
	if guarded, ok := executor.(panicSafeExecutor); ok {
		// The wait for the pool can run caller code too, such as a pgx connect or acquire hook.
		var held Executor
		var release func()
		err := recoverQueryPanic(func() error {
			var err error
			held, release, err = holdClaimConnection(ctx, guarded.executor)
			return err
		})
		if err != nil {
			return nil, nil, err
		}
		return guardQueries(held), release, nil
	}
	if pgx, ok := executor.(*pgxExecutor); ok {
		if pool, ok := pgx.queryer.(*pgxpool.Pool); ok {
			held, err := pool.Acquire(ctx)
			if err != nil {
				return nil, nil, err
			}
			return NewPGXExecutor(held), held.Release, nil
		}
	}
	return executor, func() {}, nil
}

// watchHeartbeats calls onReady each time the shared heartbeat connection arrives again, until the
// run releases its hold.
func (worker *Worker) watchHeartbeats(onReady func()) {
	worker.heartbeatMu.Lock()
	lease := worker.heartbeatLease
	worker.heartbeatMu.Unlock()
	if lease != nil {
		lease.watch(onReady)
	}
}

func (worker *Worker) releaseHeartbeatConnection() {
	worker.heartbeatMu.Lock()
	lease := worker.heartbeatLease
	worker.heartbeatLease = nil
	worker.heartbeatMu.Unlock()
	if lease != nil {
		lease.release()
	}
}

func (worker *Worker) registerHeartbeat(member *heartbeatMember) {
	worker.heartbeatMu.Lock()
	defer worker.heartbeatMu.Unlock()
	worker.heartbeatMembers[member] = struct{}{}
	if worker.heartbeatRunning {
		return
	}
	worker.heartbeatRunning = true
	go worker.runHeartbeats()
}

// abandonHeartbeats drops every registered renewal at once. The tasks the abandoned handlers hold
// then expire on their own schedule, so PostgreSQL recovers them instead of watching a lease that
// no one intends to settle.
func (worker *Worker) abandonHeartbeats() {
	worker.heartbeatMu.Lock()
	worker.heartbeatMembers = make(map[*heartbeatMember]struct{})
	worker.heartbeatMu.Unlock()
	select {
	case worker.heartbeatWake <- struct{}{}:
	default:
	}
}

func (worker *Worker) unregisterHeartbeat(member *heartbeatMember) {
	worker.heartbeatMu.Lock()
	delete(worker.heartbeatMembers, member)
	empty := len(worker.heartbeatMembers) == 0
	worker.heartbeatMu.Unlock()
	if empty {
		select {
		case worker.heartbeatWake <- struct{}{}:
		default:
		}
	}
}

// registeredHeartbeats reports which of members are still registered, under one lock
// acquisition for the whole fan-out.
func (worker *Worker) registeredHeartbeats(members []*heartbeatMember) map[*heartbeatMember]bool {
	registered := make(map[*heartbeatMember]bool, len(members))
	worker.heartbeatMu.Lock()
	defer worker.heartbeatMu.Unlock()
	for _, member := range members {
		if _, ok := worker.heartbeatMembers[member]; ok {
			registered[member] = true
		}
	}
	return registered
}

// heartbeatRoundBoundFor is the deadline of one heartbeat round for interval. It is three quarters
// of the interval, so that one timed-out round leaves a renewal margin when 2 × interval + bound <
// lease. Below an interval of 200 ms the bound is at least min(50 ms, interval). Up to 50 ms the
// bound thus equals the interval, as before SM-1444, and a timed-out round leaves about no margin.
// It is at least 1 ms, in whole milliseconds rounded down. Every SDK uses the same formula.
func heartbeatRoundBoundFor(interval time.Duration) time.Duration {
	threeQuarters := interval / time.Millisecond * 3 / 4 * time.Millisecond
	return max(time.Millisecond, threeQuarters, min(50*time.Millisecond, interval))
}

// busyRetryBase is the longest base delay before a busy retry. The retry waits base × (1 + random),
// with base = min(busyRetryBase, heartbeatInterval / 8).
const busyRetryBase = 100 * time.Millisecond

// busyRetryMargin is the part of busyRetryMinimum above minimumRoundRemaining.
const busyRetryMargin = 12 * time.Millisecond

// busyRetryMinimum is the least time a busy retry must have before its deadline, or it does not run.
// It is the time a round needs at the settings statement, plus a margin for the payload, the wait
// for the connection, and BEGIN.
const busyRetryMinimum = minimumRoundRemaining + busyRetryMargin

// busyRetryDelay is the wait before a busy retry. The jitter keeps two workers from meeting the
// same lock holder in step. Every SDK uses the same formula.
func busyRetryDelay(interval time.Duration) time.Duration {
	base := min(busyRetryBase, interval/8)
	return base + time.Duration(pseudorand.Float64()*float64(base))
}

// runHeartbeats sends one round at a time. A regular round falls due one heartbeatInterval after
// the previous regular round started, not after it ended. A round that ends after its next slot
// starts one overdue round at once, and the interval after it counts from that start, so missed
// slots are never replayed. A wake that finds members starts no early round. time.Now carries a
// monotonic reading, so a wall clock step does not move the schedule.
//
// Between two slots, a busy retry renews only the leases that the latest round reported busy
// (busyRetrySelection). It is a round for the one-round-in-flight rule, and it never moves the
// regular slot. Each round replaces the pending retry, and a round that fails schedules none.
func (worker *Worker) runHeartbeats() {
	next := time.Now().Add(worker.heartbeatInterval)
	var retry []*heartbeatMember
	var retryAt time.Time
	timer := time.NewTimer(worker.heartbeatInterval)
	defer timer.Stop()
	for {
		select {
		case <-worker.heartbeatWake:
		case <-timer.C:
		}
		members := worker.heartbeatSnapshot()
		if members == nil {
			return
		}
		now := time.Now()
		var round []*heartbeatMember
		var deadline time.Time
		switch {
		case !now.Before(next):
			// The regular round takes every lease, the busy ones too, and drops the pending retry.
			next = now.Add(worker.heartbeatInterval)
			round, deadline = members, now.Add(worker.heartbeatRoundBound)
		case retry != nil && !now.Before(retryAt):
			round, deadline = worker.busyRetrySelection(retry, now, next)
			retry = nil
		}
		if round != nil {
			retry = worker.refreshOwnershipMany(round, deadline)
			if retry != nil {
				retryAt = time.Now().Add(busyRetryDelay(worker.heartbeatInterval))
			}
		}
		dueAt := next
		if retry != nil && retryAt.Before(next) {
			dueAt = retryAt
		}
		timer.Reset(max(0, time.Until(dueAt)))
	}
}

// heartbeatSnapshot returns the registered members. With no member left it returns nil and ends
// the heartbeat loop under the same lock, so the next registration starts a new schedule.
func (worker *Worker) heartbeatSnapshot() []*heartbeatMember {
	worker.heartbeatMu.Lock()
	defer worker.heartbeatMu.Unlock()
	if len(worker.heartbeatMembers) == 0 {
		worker.heartbeatRunning = false
		return nil
	}
	members := make([]*heartbeatMember, 0, len(worker.heartbeatMembers))
	for member := range worker.heartbeatMembers {
		members = append(members, member)
	}
	return members
}

// busyRetrySelection returns the busy members that a retry can still renew, and the retry's
// deadline. Each member is still registered, so a completed, replaced, or abandoned attempt is
// gone, and its local lease window has not ended. With no such member it returns nil, and the
// loop waits for the regular slot. The deadline is the earliest of the round bound, the next
// regular slot, and the end of each selected lease window, so a retry never renews a lease that
// the worker has already given up. Every round is bounded, so a deadline less than busyRetryMinimum
// after now also returns nil: such a retry could fail before its heartbeat statement and renew
// nothing. The regular round renews the busy leases instead.
func (worker *Worker) busyRetrySelection(
	busy []*heartbeatMember, now time.Time, next time.Time,
) ([]*heartbeatMember, time.Time) {
	registered := worker.registeredHeartbeats(busy)
	deadline := now.Add(worker.heartbeatRoundBound)
	if next.Before(deadline) {
		deadline = next
	}
	var selection []*heartbeatMember
	for _, member := range busy {
		end := member.leaseEnd.Load()
		if !registered[member] || end == nil || !end.After(now) {
			continue
		}
		selection = append(selection, member)
		if end.Before(deadline) {
			deadline = *end
		}
	}
	if deadline.Sub(now) < busyRetryMinimum {
		return nil, deadline
	}
	return selection, deadline
}

// refreshOwnershipMany sends one round for members, which must end by deadline, and applies each
// status to the member that the round sent. It returns the members that the round reported busy.
// A failed round returns nil: it proves nothing about ownership, so every attempt keeps running
// and the next regular round tries again. Each attempt's watchdog decides when a renewal is too
// old to trust.
func (worker *Worker) refreshOwnershipMany(members []*heartbeatMember, deadline time.Time) []*heartbeatMember {
	// A lease renewed by this round runs from before the request left, which can only be earlier
	// than the database's renewal, so a local lease window never outlasts the real one.
	sentAt := time.Now()
	statuses, err := worker.heartbeatRound(members, deadline)
	// An accepted renewal is late when the window before it had less than one interval left when
	// the answer arrived. The clock is read before the membership lock, so a wait for that lock
	// cannot move a timely answer past the end of the window. Both readings carry the monotonic
	// clock. The supervising goroutine judges each renewal by this same arrival instant.
	answeredAt := time.Now()
	if err != nil {
		// The deadline check comes before the log record, so a slow logger cannot change the reason.
		deadlineReached := !time.Now().Before(deadline)
		worker.logHeartbeatRoundFailed(err, deadlineReached)
		worker.recordHeartbeatRoundFailure(context.Background(), err, deadlineReached)
		return nil
	}
	// A result counts only for the member that the round sent. A member that left or was
	// replaced while the round ran gets nothing from it.
	// Two members can name the same task while an old attempt has not unregistered yet, so each
	// status belongs to the member at its position, not to its task ID.
	registered := worker.registeredHeartbeats(members)
	late := 0
	var margin time.Duration
	var busy []*heartbeatMember
	for index, member := range members {
		if !registered[member] {
			continue
		}
		status := statuses[index]
		switch status {
		case workerOwnershipAccepted:
			previous := member.acceptedUntil
			if end := member.leaseEnd.Load(); end != nil && end.After(previous) {
				previous = *end
			}
			if remaining := previous.Sub(answeredAt); !previous.IsZero() && remaining < worker.heartbeatInterval {
				if late == 0 || remaining < margin {
					margin = remaining
				}
				late++
			}
			// A dropped renewal leaves the watchdog on the earlier window, so acceptedUntil keeps
			// it too, and the next round still sees how little of that window is left.
			if member.renew(acceptedRenewal{sentAt: sentAt, answeredAt: answeredAt}) {
				member.acceptedUntil = worker.leaseEndFrom(sentAt)
			}
			logWorkerEvent(member.ctx, worker.logger, slog.LevelDebug, heartbeatAcceptedEvent,
				heartbeatAcceptedLogMessage, func() []any { return taskLogAttributes(member.task, worker.workerID) })
		case workerOwnershipBusy:
			// Another transaction holds the row. The lease got no renewal and no ownership
			// verdict, so the watchdog keeps its window and the attempt keeps running.
			worker.recordHeartbeatStatus(member.ctx, status)
			busy = append(busy, member)
		default:
			if status != workerOwnershipStale || !member.expiring.Load() {
				member.cancelHandler(ownershipCause(member.task, status))
			}
			worker.recordRejectedHeartbeat(member.ctx, member.task, status)
			member.deliver(ownershipResult{status: status})
		}
	}
	worker.recordHeartbeatLateRenewals(context.Background(), late, margin)
	return busy
}

// heartbeatStatementLeaseLimit is the most leases that one heartbeat_many_v2 call accepts: one
// batch of a shared heartbeat_pool_v1 statement. heartbeat_many_v2
// raises an error above it. A round can hold more members than the concurrency limit, because a fused
// completion claim registers its tasks before the completing attempts unregister.
const heartbeatStatementLeaseLimit = 100

// queryHeartbeatRound sends the heartbeats of one round for members and returns the status of each
// member, in the order of members. It sends the leases in task ID order, in batches of at most
// heartbeatStatementLeaseLimit. Every batch goes into one heartbeat_pool_v1 statement on the
// dedicated heartbeat connection, which can also carry the rounds of other workers on the pool. The
// round ends by deadline, on the client and on the server, so a statement that stalls cannot hold
// the batch past the next round. A round that finds the worker's hold released fails, as a round on
// a released connection does, so it never borrows an ordinary pool connection.
func (worker *Worker) queryHeartbeatRound(
	members []*heartbeatMember, deadline time.Time,
) ([]ownershipStatus, error) {
	type lease struct {
		TaskID     string `json:"taskId"`
		FenceToken string `json:"fenceToken"`
		LeaseMS    int    `json:"leaseMs"`
	}
	type batch struct {
		WorkerID string          `json:"workerId"`
		Leases   json.RawMessage `json:"leases"`
	}
	leaseMS := int(worker.leaseDuration / time.Millisecond)
	// Task ID order matches the order a batched completion locks its rows in. Each batch returns
	// its rows in input order, so position maps a row back to its member.
	order := make([]int, len(members))
	for index := range order {
		order[index] = index
	}
	slices.SortStableFunc(order, func(left, right int) int {
		return strings.Compare(members[left].task.ID, members[right].task.ID)
	})
	var batches []heartbeatBatch
	for chunk := range slices.Chunk(order, heartbeatStatementLeaseLimit) {
		requests := make([]lease, 0, len(chunk))
		for _, index := range chunk {
			member := members[index]
			requests = append(requests, lease{
				TaskID: member.task.ID, FenceToken: strconv.FormatInt(member.task.FenceToken, 10),
				LeaseMS: leaseMS,
			})
		}
		payload, err := json.Marshal(requests)
		if err != nil {
			return nil, err
		}
		object, err := json.Marshal(batch{WorkerID: worker.workerID, Leases: payload})
		if err != nil {
			return nil, err
		}
		batches = append(batches, heartbeatBatch{object: object, size: len(chunk)})
	}
	roundContext := context.WithoutCancel(members[0].ctx)
	worker.heartbeatMu.Lock()
	reserved := worker.heartbeatLease
	worker.heartbeatMu.Unlock()
	statuses := make([]ownershipStatus, len(members))
	// route applies the rows of one batch to the members that the batch sent.
	route := func(chunkIndex int, rows []Row) error {
		chunk := order[chunkIndex*heartbeatStatementLeaseLimit:]
		chunk = chunk[:min(len(chunk), heartbeatStatementLeaseLimit)]
		if len(rows) != len(chunk) {
			return errors.New(invalidOwnershipResultMessage)
		}
		for position, row := range rows {
			member := members[chunk[position]]
			if stringValue(row[rowTaskIDField]) != member.task.ID {
				return errors.New(invalidOwnershipResultMessage)
			}
			status, err := parseHeartbeatStatusRow(row)
			if err != nil {
				return err
			}
			statuses[chunk[position]] = status
		}
		return nil
	}
	if reserved == nil {
		return nil, errors.New(heartbeatConnectionClosedMessage)
	}
	// Serialization counts against the deadline. The round is all or nothing: its rows arrive only
	// after COMMIT succeeded by the deadline.
	rowsByBatch, err := reserved.renew(roundContext, time.Until(deadline), batches)
	if err != nil {
		return nil, err
	}
	for chunkIndex, rows := range rowsByBatch {
		if err := route(chunkIndex, rows); err != nil {
			return nil, err
		}
	}
	return statuses, nil
}

// parseHeartbeatStatusRow reads one heartbeat result. Only a heartbeat round reports busy, so the
// single-lease statements keep the stricter parseOwnershipStatusRow.
func parseHeartbeatStatusRow(row Row) (ownershipStatus, error) {
	if value, ok := row[rowStatusField].(string); ok && ownershipStatus(value) == workerOwnershipBusy {
		return workerOwnershipBusy, nil
	}
	return parseOwnershipStatusRow(row)
}

// recordHeartbeatStatus counts one heartbeat status other than accepted.
func (worker *Worker) recordHeartbeatStatus(ctx context.Context, status ownershipStatus) {
	if worker.metrics.enabled {
		worker.metrics.heartbeatFailures.Add(
			ctx, 1,
			metric.WithAttributes(attribute.String(heartbeatStatusAttribute, string(status))),
		)
	}
}

func (worker *Worker) recordRejectedHeartbeat(
	ctx context.Context, task ClaimedTask, status ownershipStatus,
) {
	worker.recordHeartbeatStatus(ctx, status)
	logWorkerEvent(
		ctx, worker.logger, slog.LevelInfo, heartbeatRejectedEvent, heartbeatRejectedLogMessage,
		func() []any {
			return append(taskLogAttributes(task, worker.workerID), slog.String(heartbeatStatusAttribute, string(status)))
		},
	)
}

type expiryAnswer struct {
	status ownershipStatus
	err    error
}

// ownershipExpirationTimer fires at the earlier of the task deadline and the attempt timeout, on
// the worker clock. It only starts a question to PostgreSQL, which decides whether the expiry is due.
func ownershipExpirationTimer(task ClaimedTask) *time.Timer {
	expiration := task.Deadline
	if task.AttemptTimeout != nil && (expiration == nil || task.AttemptTimeout.Before(*expiration)) {
		expiration = task.AttemptTimeout
	}
	if expiration == nil {
		return nil
	}
	return time.NewTimer(max(time.Millisecond, time.Until(expiration.Add(time.Millisecond))))
}

func ownershipCause(task ClaimedTask, status ownershipStatus) error {
	switch status {
	case workerOwnershipCancelRequested:
		return &CancellationRequestedError{TaskID: task.ID}
	case workerOwnershipDeadline:
		return &DeadlineExceededError{TaskID: task.ID}
	case workerOwnershipTimeout:
		return &ExecutionTimeoutError{TaskID: task.ID, Attempt: task.Attempt}
	default:
		return &LeaseLostError{TaskID: task.ID}
	}
}

// expireOwnedOnce asks PostgreSQL once to expire the attempt's ownership under its fence. If the
// expiry starts another attempt, retry_state names its state, and the worker records the
// workhorse.retry span and one workhorse.tasks.retried count, as the TypeScript worker does.
func (worker *Worker) expireOwnedOnce(ctx context.Context, task ClaimedTask) (ownershipStatus, error) {
	rows, err := queryFencedWrite(
		ctx,
		NewPGXExecutor(worker.pool),
		protocolStatementRegistry[expireOwnedStatementName],
		worker.fencedLease(task).parameters()...,
	)
	if err != nil {
		return emptyString, err
	}
	status, err := parseOwnershipStatus(rows)
	if err != nil {
		return emptyString, err
	}
	if retryState, ok := rows[0][rowRetryStateField].(string); ok {
		retryContext, span := startRetrySpan(ctx, task)
		span.SetAttributes(attribute.String(retryOutcomeAttribute, retryState))
		if worker.metrics.enabled {
			worker.metrics.retried.Add(retryContext, 1, taskMetricOptions(task))
		}
		span.End()
	}
	logWorkerEvent(ctx, worker.logger, slog.LevelInfo, ownershipExpiredEvent, ownershipExpiredLogMessage,
		func() []any {
			return append(taskLogAttributes(task, worker.workerID), slog.String(expirationStatusAttribute, string(status)))
		})
	return status, nil
}

// expireOwnership settles an expiry after the handler returned. It asks again while PostgreSQL
// answers not_due, within expirationRetryBudget.
func (worker *Worker) expireOwnership(ctx context.Context, task ClaimedTask) (ownershipStatus, error) {
	deadline := time.Now().Add(expirationRetryBudget)
	for {
		status, err := worker.expireOwnedOnce(ctx, task)
		if err != nil || status != workerOwnershipNotDue || !time.Now().Before(deadline) {
			return status, err
		}
		timer := time.NewTimer(expirationRetryInterval)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				<-timer.C
			}
			return emptyString, ctx.Err()
		case <-timer.C:
		}
	}
}

func parseOwnershipStatus(rows []Row) (ownershipStatus, error) {
	if len(rows) != 1 {
		return emptyString, errors.New(invalidOwnershipResultMessage)
	}
	return parseOwnershipStatusRow(rows[0])
}

func parseOwnershipStatusRow(row Row) (ownershipStatus, error) {
	value, ok := row[rowStatusField].(string)
	if !ok {
		return emptyString, errors.New(invalidOwnershipResultMessage)
	}
	status := ownershipStatus(value)
	switch status {
	case workerOwnershipAccepted, workerOwnershipCancelRequested, workerOwnershipDeadline,
		workerOwnershipTimeout, workerOwnershipStale, workerOwnershipNotDue:
		return status, nil
	default:
		return emptyString, fmt.Errorf(unknownOwnershipStatusFormat, status)
	}
}

// acknowledgeDeliveredCancellation settles a cancellation that a heartbeat or an expiry request
// delivered while the handler ran. The handler span outcome is canceled only after PostgreSQL
// accepts the acknowledgement. If PostgreSQL refuses it, the attempt settled nothing and lost its
// lease: it has no outcome, the span outcome is stale, and the worker continues, as TypeScript,
// Python, Ruby, the JVM, and .NET do. If the request fails, the span outcome is unknown.
func (worker *Worker) acknowledgeDeliveredCancellation(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
) (handlerOutcome, error) {
	accepted, err := worker.cancellationAccepted(ctx, executor, task)
	if err != nil {
		setHandlerSpanOutcome(ctx, telemetryUnknownValue)
		return handlerOutcomeUnknown, err
	}
	if !accepted {
		setHandlerSpanOutcome(ctx, workerFailureStale)
		return handlerOutcomeUnknown, nil
	}
	setHandlerSpanOutcome(ctx, telemetryCanceledValue)
	return handlerOutcomeCanceled, nil
}

// acknowledgeRequestedCancellation settles the cancellation that fail_v1 or release_owned_v1
// answered with, or that expire_owned_v1 answered with during the reconciliation of a refused
// settlement. If PostgreSQL refuses it, the attempt reports a lost lease with a StaleLeaseError,
// and the handler span outcome is stale, as in TypeScript. An expiry request outside a
// reconciliation uses acknowledgeDeliveredCancellation.
func (worker *Worker) acknowledgeRequestedCancellation(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
) (handlerOutcome, error) {
	accepted, err := worker.cancellationAccepted(ctx, executor, task)
	if err != nil {
		return handlerOutcomeUnknown, err
	}
	if !accepted {
		setHandlerSpanOutcome(ctx, workerFailureStale)
		return handlerOutcomeLeaseLost, &StaleLeaseError{TaskID: task.ID}
	}
	return handlerOutcomeCanceled, nil
}

// reconcileRejectedSettlement explains a settlement that PostgreSQL refused. It settles the
// cancellation or expiry that won the fence, returns that cause as the handler outcome, and sets
// it as the handler span outcome. Only a lost lease returns handlerOutcomeLeaseLost with
// settlementError. As in TypeScript reconcileStale, the worker asks PostgreSQL to expire the
// ownership once: a not_due answer means that no boundary is due, so the lease is lost. A request
// that fails settled nothing, so the attempt has no outcome, and the error ends the run.
func (worker *Worker) reconcileRejectedSettlement(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	settlementError error,
) (handlerOutcome, error) {
	setHandlerSpanOutcome(ctx, telemetryUnknownValue)
	accepted, err := worker.cancellationAccepted(ctx, executor, task)
	if err != nil {
		return reconciliationFailure(ctx, err)
	}
	if accepted {
		setHandlerSpanOutcome(ctx, telemetryCanceledValue)
		return handlerOutcomeCanceled, nil
	}
	status, err := worker.expireOwnedOnce(ctx, task)
	if err != nil {
		return handlerOutcomeUnknown, err
	}
	switch status {
	case workerOwnershipCancelRequested:
		outcome, err := worker.acknowledgeRequestedCancellation(ctx, executor, task)
		if err != nil {
			return reconciliationFailure(ctx, err)
		}
		setHandlerSpanOutcome(ctx, telemetryCanceledValue)
		return outcome, nil
	case workerOwnershipDeadline:
		setHandlerSpanOutcome(ctx, workerFailureDeadline)
		return handlerOutcomeDeadlineExceeded, nil
	case workerOwnershipTimeout:
		setHandlerSpanOutcome(ctx, workerFailureTimeout)
		return handlerOutcomeTimeout, nil
	default:
		setHandlerSpanOutcome(ctx, workerFailureStale)
		return handlerOutcomeLeaseLost, settlementError
	}
}

// reconciliationFailure is the outcome of a cancellation acknowledgement of a reconciliation that
// failed. A stale answer, or an expiry that is not due, is a lost lease, as in the lease-lost defer
// of execute. Another error settled nothing, so the attempt has no outcome.
func reconciliationFailure(ctx context.Context, err error) (handlerOutcome, error) {
	if errors.Is(err, ErrStaleLease) || errors.Is(err, errExpirationNotDue) {
		setHandlerSpanOutcome(ctx, workerFailureStale)
		return handlerOutcomeLeaseLost, err
	}
	return handlerOutcomeUnknown, err
}

// settleExpiration settles a deadline or an attempt timeout that a heartbeat or the handler
// cancellation reported, and returns the cause that PostgreSQL settled. A cancellation that won the
// fence before the expiry request is that cause, as in TypeScript.
func (worker *Worker) settleExpiration(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
) (handlerOutcome, error) {
	status, err := worker.expireOwnership(ctx, task)
	if err != nil {
		return handlerOutcomeUnknown, err
	}
	switch status {
	case workerOwnershipCancelRequested:
		return worker.acknowledgeDeliveredCancellation(ctx, executor, task)
	case workerOwnershipDeadline:
		return handlerOutcomeDeadlineExceeded, nil
	case workerOwnershipTimeout:
		return handlerOutcomeTimeout, nil
	case workerOwnershipStale:
		return handlerOutcomeUnknown, &StaleLeaseError{TaskID: task.ID}
	default:
		return handlerOutcomeUnknown, errExpirationNotDue
	}
}

func (worker *Worker) cancellationAccepted(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
) (bool, error) {
	rows, err := queryFencedWrite(
		ctx,
		executor,
		protocolStatementRegistry[acknowledgeCancelStatementName],
		worker.fencedLease(task).parameters()...,
	)
	if err != nil {
		return false, err
	}
	if len(rows) != 1 {
		return false, errors.New(invalidCancelAcknowledgeMessage)
	}
	accepted, ok := rows[0][rowAcceptedField].(bool)
	if !ok {
		return false, errors.New(invalidCancelAcknowledgeMessage)
	}
	logWorkerEvent(ctx, worker.logger, slog.LevelInfo, cancellationAcknowledgedEvent,
		cancellationAcknowledgedLogMessage, func() []any {
			return append(taskLogAttributes(task, worker.workerID), slog.Bool(cancelAcceptedAttribute, accepted))
		})
	return accepted, nil
}

func (worker *Worker) checkResult(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	encoded []byte,
) (refusal, lookupErr error) {
	if err := checkStorable(task.Type, contractResultKind, encoded); err != nil {
		return err, nil
	}
	var normalizedResult any
	if err := decodeContractJSON(encoded, &normalizedResult); err != nil {
		return err, nil
	}
	refusal, lookupErr = worker.validateResultContract(ctx, executor, task, normalizedResult)
	if refusal != nil || lookupErr != nil {
		return refusal, lookupErr
	}
	return checkValueSize(task.Type, contractResultKind, encoded, normalizedResult, task.ResultMaxBytes), nil
}

// marshalResult runs json.Marshal on a handler result. A MarshalJSON or MarshalText method of the
// result is code of the caller. If it panics, the panic becomes a HandlerPanicError, so the result
// is one that the task cannot store and the usual result rules settle the attempt.
func marshalResult(taskType string, result any) (encoded []byte, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			encoded, err = nil, newHandlerPanicError(resultEncodingPanicFormat, taskType, recovered)
		}
	}()
	return json.Marshal(result)
}

func (worker *Worker) complete(ctx context.Context, executor Executor, task ClaimedTask, encoded []byte) error {
	accepted, err := worker.writeCompletion(ctx, executor, task, encoded)
	if err != nil {
		return err
	}
	// A successful task gives one info record, workhorse.task.execution_finished, so the completion
	// record is debug. A rejected completion stays info (ADR 0131 section 6).
	event, message, level := completionRejectedEvent, completionRejectedLogMessage, slog.LevelInfo
	if accepted {
		event, message, level = taskCompletedEvent, taskCompletedLogMessage, slog.LevelDebug
		if worker.metrics.enabled {
			worker.metrics.completed.Add(ctx, 1, taskMetricOptions(task))
		}
	}
	logWorkerEvent(ctx, worker.logger, level, event, message, func() []any {
		return append(taskLogAttributes(task, worker.workerID), slog.Bool(completeAcceptedAttribute, accepted))
	})
	if !accepted {
		return &StaleLeaseError{TaskID: task.ID}
	}
	return nil
}

func (worker *Worker) validateResultContract(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	result any,
) (refusal, lookupErr error) {
	if task.ContractVersion == nil {
		return nil, nil
	}
	version := *task.ContractVersion
	key := task.Type + contractCacheSeparator + version + contractCacheSeparator + contractResultKind
	worker.contracts.mu.RLock()
	validator := worker.contracts.validators[key]
	worker.contracts.mu.RUnlock()
	if validator == nil {
		rows, err := executor.Query(
			ctx,
			protocolStatementRegistry[getContractDefinitionStatementName],
			task.Type,
			version,
		)
		if err != nil {
			return nil, err
		}
		if len(rows) != 1 {
			return &TaskContractUnavailableError{TaskType: task.Type, Version: version}, nil
		}
		document, err := contractDocument(rows[0][contractSchemaField])
		if err != nil {
			return err, nil
		}
		validator, err = worker.contracts.validator(key, document[contractResultSchemaField])
		if err != nil {
			return err, nil
		}
	}
	if err := validator.Validate(result); err != nil {
		return &TaskContractValidationError{TaskType: task.Type, Version: version, Kind: contractResultKind}, nil
	}
	return nil, nil
}

// release gives back a claim whose task type this worker has no handler for.
//
// A claim carries no task-type filter, so a worker can hold a task it cannot run. The attempt
// belongs to whichever worker reaches the handler, so PostgreSQL returns the task to its queue with
// current_attempt untouched instead of charging this worker's refusal to it. During a rolling
// deployment that is what keeps the old release from retrying away the new release's task types.
//
// The release runs under a handler span and writes the records of an execution around it, as the
// TypeScript worker does: workhorse.handler.started, workhorse.handler.missing, the execution record
// of the release outcome, and workhorse.handler.finished.
//
// A lost lease ends this activation only, as on the execution path and in TypeScript. Lease
// recovery owns the task, so release records lease_lost and returns no error, and the worker
// continues to claim. Another error of the release settled nothing, so it stays an error of the run.
func (worker *Worker) release(ctx context.Context, executor Executor, task ClaimedTask) (resultError error) {
	startedAt := time.Now()
	ctx, span := startHandlerSpan(ctx, task)
	worker.logHandlerStarted(ctx, task)
	outcome := handlerOutcomeUnknown
	defer func() {
		finishHandlerSpan(ctx, span, outcome, resultError)
		duration := time.Since(startedAt)
		settled := resultError == nil
		// A release that fails, also its cancellation acknowledgement, has no outcome. Its
		// duration records unknown, and the executions counter does not count it.
		metricOutcome := outcome
		if !settled {
			metricOutcome = handlerOutcomeUnknown
		}
		worker.metrics.recordHandler(ctx, task, metricOutcome, duration)
		worker.logHandlerFinished(ctx, task, outcome, settled, duration)
	}()
	// This defer runs before the telemetry defer. A refused acknowledgement of a cancel_requested
	// release also lost the lease, so its outcome is lease_lost, not canceled.
	defer func() {
		if errors.Is(resultError, ErrStaleLease) {
			outcome = handlerOutcomeLeaseLost
			resultError = nil
		}
	}()
	logWorkerEvent(
		ctx,
		worker.logger,
		slog.LevelWarn,
		handlerMissingEvent,
		handlerMissingLogMessage,
		func() []any { return taskLogAttributes(task, worker.workerID) },
	)
	return worker.releaseOwned(ctx, executor, task, func(released handlerOutcome) {
		outcome = released
	})
}

// logHandlerStarted writes workhorse.handler.started for one claimed task.
func (worker *Worker) logHandlerStarted(ctx context.Context, task ClaimedTask) {
	logWorkerEvent(
		ctx,
		worker.logger,
		slog.LevelDebug,
		handlerStartedEvent,
		handlerStartedLogMessage,
		func() []any { return taskLogAttributes(task, worker.workerID) },
	)
}

// logHandlerFinished writes workhorse.task.execution_finished and then workhorse.handler.finished.
// As in TypeScript, the outcome is on the execution record, and the duration is on the handler
// record. An attempt whose settlement failed has no outcome, so the worker writes no execution
// record for it, as the TypeScript worker does.
func (worker *Worker) logHandlerFinished(
	ctx context.Context,
	task ClaimedTask,
	outcome handlerOutcome,
	settled bool,
	duration time.Duration,
) {
	if settled && outcome != handlerOutcomeUnknown {
		logWorkerEvent(
			ctx,
			worker.logger,
			slog.LevelInfo,
			executionFinishedEvent,
			executionFinishedLogMessage,
			func() []any {
				return append(
					taskLogAttributes(task, worker.workerID),
					slog.String(handlerOutcomeAttribute, string(outcome)),
				)
			},
		)
	}
	logWorkerEvent(
		ctx,
		worker.logger,
		slog.LevelDebug,
		handlerFinishedEvent,
		handlerFinishedLogMessage,
		func() []any {
			return append(
				taskLogAttributes(task, worker.workerID),
				slog.Float64(handlerDurationAttribute, float64(duration)/float64(time.Millisecond)),
			)
		},
	)
}

// settleAfterShutdown settles the task of a handler that returned once the stop had come, so the
// stop leaves no finished task to lease recovery. A returned value completes the task, as it would
// without the stop. A handler error, or a value the task cannot store, returns the task to its
// queue and charges no attempt. Both writes are fenced and share one unwind window: when the write
// fails, the worker logs the failure and returns its error, and lease recovery settles the task. Run
// then returns that error, as Ruby, Rust, the JVM, and .NET do (SM-2073). A rejected completion is
// reconciled first, within the same window.
func (worker *Worker) settleAfterShutdown(
	settleContext context.Context,
	executor Executor,
	task ClaimedTask,
	encoded []byte,
	handlerError error,
) (handlerOutcome, error) {
	outcome := handlerOutcomeUnknown
	var err error
	if handlerError == nil {
		// Without its slot, a fast-tier completion goes alone: a batch runs on its first entry's
		// context, which the stop may already have cancelled, and the stopped loop claims nothing.
		alone := task
		alone.slot = nil
		err = worker.complete(settleContext, executor, alone, encoded)
		if err == nil {
			outcome = handlerOutcomeSucceeded
		} else if errors.Is(err, ErrStaleLease) {
			// As after a normal completion, a cancellation request or an expiry may have won the
			// fence. Reconciling acknowledges or settles it and reports it as the outcome, so only a
			// lost lease reaches recovery.
			outcome, err = worker.reconcileRejectedSettlement(settleContext, executor, task, err)
		}
	} else {
		err = worker.releaseOwned(settleContext, executor, task, func(released handlerOutcome) {
			outcome = released
		})
	}
	if err != nil {
		// A write that failed settled nothing, so the attempt has no outcome, as in TypeScript. A
		// stale answer already showed a lost lease, which needs no write, so that outcome stays. A
		// lost lease is not a failed write, so the worker does not log it (SM-2074).
		if shutdownSettlementError(err) != nil {
			worker.logShutdownSettlementFailure(settleContext, task, err)
			outcome = handlerOutcomeUnknown
		} else {
			outcome = handlerOutcomeLeaseLost
		}
	}
	return outcome, err
}

// shutdownSettlementLoggedKey marks a context whose caller logs a failed settlement write itself.
type shutdownSettlementLoggedKey struct{}

// logShutdownSettlementFailure records a settlement write after the stop that failed. Lease
// recovery settles the task.
func (worker *Worker) logShutdownSettlementFailure(ctx context.Context, task ClaimedTask, err error) {
	logWorkerEvent(
		ctx,
		worker.logger,
		slog.LevelWarn,
		shutdownSettlementFailedEvent,
		shutdownSettlementFailedMessage,
		func() []any {
			return append(
				taskLogAttributes(task, worker.workerID),
				slog.String(errorTypeAttribute, fmt.Sprintf(goTypeFormat, err)),
			)
		},
	)
}

// shutdownSettlementError is the error a settlement after the stop gives to Run. A lost lease is
// not an error of the run, so lease recovery settles that task without one. Only an error that
// wraps context.Canceled gets the marker, so every other error keeps its own type in the span.
func shutdownSettlementError(err error) error {
	if err == nil || errors.Is(err, ErrStaleLease) || errors.Is(err, errExpirationNotDue) {
		return nil
	}
	if errors.Is(err, context.Canceled) {
		return &shutdownSettlementFailure{err: err}
	}
	return err
}

// shutdownSettlementFailure marks a settlement write after the stop that failed with a
// cancellation. The drain keeps it, although it otherwise reads context.Canceled as the end of a
// handler. It does not unwrap, so a caller of Run that ignores context.Canceled as a clean stop
// does not ignore this failed write.
type shutdownSettlementFailure struct{ err error }

func (failure *shutdownSettlementFailure) Error() string { return failure.err.Error() }

// drainKeeps reports whether a result of the drain is an error of the run. A handler that stops at
// the cancellation ends with context.Canceled, which is part of the unwind.
func drainKeeps(err error, cancelled bool) bool {
	var settlement *shutdownSettlementFailure
	if errors.As(err, &settlement) {
		return true
	}
	return err != nil && !(cancelled && errors.Is(err, context.Canceled))
}

// failAfterShutdown fails an attempt through fail_v1 after the stop. It settles a handler that
// panicked after its shutdown cancellation (SM-1943): a panic is a defect of the handler, not an
// answer to the cancellation, so the attempt record keeps its message and stack. It also settles a
// failure that the handler returned before its cancellation, which keeps its usual settlement
// (ADR 0117). The write shares the unwind window of settleAfterShutdown: when it fails, the worker
// logs the failure and returns its error, and lease recovery settles the task.
func (worker *Worker) failAfterShutdown(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	handlerError error,
) (handlerOutcome, error) {
	settleContext := context.WithValue(ctx, shutdownSettlementLoggedKey{}, true)
	outcome, err := worker.failAttempt(settleContext, executor, task, handlerError)
	if err != nil {
		// A write that failed settled nothing, so the attempt has no outcome, as in TypeScript. A
		// stale answer lost the lease, as in settleAfterShutdown, and the worker does not log it.
		if shutdownSettlementError(err) != nil {
			worker.logShutdownSettlementFailure(ctx, task, err)
			return handlerOutcomeUnknown, err
		}
		return handlerOutcomeLeaseLost, err
	}
	return outcome, nil
}

// releaseOwned hands an owned task back through release_owned_v1 without charging its attempt.
// It reports the handler outcome of the release status after it settles that status, and sets the
// status as the handler span outcome, as in TypeScript. It logs a stale status before it checks
// the cause that settled the attempt. A refused acknowledgement of a cancel_requested status is
// a lost lease.
func (worker *Worker) releaseOwned(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	settled func(handlerOutcome),
) error {
	lease := worker.fencedLease(task)
	rows, err := queryFencedWrite(
		ctx,
		executor,
		protocolStatementRegistry[releaseOwnedStatementName],
		lease.parameters()...,
	)
	if err != nil {
		return err
	}
	if len(rows) != 1 {
		return errors.New(invalidReleaseResultMessage)
	}
	status, ok := rows[0][rowStatusField].(string)
	if !ok {
		return errors.New(invalidReleaseResultMessage)
	}
	setHandlerSpanOutcome(ctx, status)
	outcome := handlerOutcomeLeaseLost
	var settleError error
	switch status {
	case workerReleaseReleased:
		outcome = handlerOutcomeReleased
	case workerFailureDeadline:
		outcome = handlerOutcomeDeadlineExceeded
	case workerFailureTimeout:
		outcome = handlerOutcomeTimeout
	case workerFailureStale, workerFailureCancelRequested, workerReleaseNotDue:
	default:
		return fmt.Errorf(rejectedReleaseStatusFormat, status)
	}
	logWorkerEvent(
		ctx,
		worker.logger,
		slog.LevelInfo,
		taskReleaseProcessedEvent,
		taskReleaseProcessedLogMessage,
		func() []any {
			return append(taskLogAttributes(task, worker.workerID), slog.String(releaseStatusAttribute, status))
		},
	)
	switch status {
	case workerFailureCancelRequested:
		outcome, settleError = worker.acknowledgeRequestedCancellation(ctx, executor, task)
	case workerFailureStale:
		outcome, settleError = worker.reconcileRejectedSettlement(
			ctx,
			executor,
			task,
			&StaleLeaseError{TaskID: task.ID},
		)
	}
	settled(outcome)
	return settleError
}

// validWorkerInterval reports whether a maintenance, routine, or registry interval is a whole number
// of milliseconds from 100 through 2147483647. register_worker_v2 takes each one as a PostgreSQL
// integer, and its check refuses a value below 100, so every SDK accepts this range (ADR 0112).
func validWorkerInterval(interval time.Duration) bool {
	return interval >= 100*time.Millisecond && interval <= 2147483647*time.Millisecond &&
		interval%time.Millisecond == 0
}

// maxRetryDelay is the largest retry delay that fail_v1 accepts: the PostgreSQL integer maximum,
// in milliseconds.
const maxRetryDelay = 2147483647 * time.Millisecond

// retryDelayOverride reports the delay this attempt sends to fail_v1, in milliseconds. A worker
// without the option, or a callback that declines, sends nil and PostgreSQL applies the persisted
// retry policy. The delay rounds to the nearest millisecond, half up. A negative delay, or one that
// rounds above maxRetryDelay, is an error before fail_v1 (ADR 0111). If the callback panics, the
// error is a *retryDelayPanic, and writeFailure fails the attempt with that panic.
func (worker *Worker) retryDelayOverride(task ClaimedTask) (any, error) {
	if worker.retryDelay == nil {
		return nil, nil
	}
	delay, err := worker.callRetryDelay(task)
	if err != nil {
		return nil, err
	}
	if delay == nil {
		return nil, nil
	}
	if *delay < 0 || *delay >= maxRetryDelay+time.Millisecond/2 {
		return nil, fmt.Errorf(retryDelayRangeMessage, *delay, maxRetryDelay)
	}
	return int64((*delay + time.Millisecond/2) / time.Millisecond), nil
}

// retryDelayPanic reports a RetryDelay callback that panicked.
type retryDelayPanic struct {
	value any
	stack string
}

func (err *retryDelayPanic) Error() string { return fmt.Sprint(err.value) }

// attemptError is the failure that the attempt records in place of handlerError. It has the name
// of a handler panic and the stack of the callback, and its message also keeps handlerError.
func (err *retryDelayPanic) attemptError(taskType string, handlerError error) *HandlerPanicError {
	return &HandlerPanicError{
		TaskType: taskType,
		Value:    err.value,
		Stack:    err.stack,
		message:  fmt.Sprintf(retryDelayPanicFormat, taskType, err.value, handlerError),
	}
}

func (worker *Worker) callRetryDelay(task ClaimedTask) (delay *time.Duration, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			delay, err = nil, &retryDelayPanic{value: recovered, stack: string(debug.Stack())}
		}
	}()
	return worker.retryDelay(task.Attempt, task), nil
}

func handlerErrorsAs[Target any](err error) iter.Seq[Target] {
	return func(yield func(Target) bool) {
		const maxDepth = 256
		remaining := 65536
		var walk func(error, int) bool
		walk = func(current error, depth int) bool {
			if remaining == 0 {
				return false
			}
			remaining--
			if current == nil {
				return true
			}
			if match, ok := current.(Target); ok {
				if !yield(match) {
					return false
				}
			} else if custom, ok := current.(interface{ As(any) bool }); ok {
				var match Target
				if custom.As(&match) && !yield(match) {
					return false
				}
			}
			if depth == maxDepth {
				return true
			}
			switch wrapped := current.(type) {
			case interface{ Unwrap() error }:
				return walk(wrapped.Unwrap(), depth+1)
			case interface{ Unwrap() []error }:
				for _, child := range wrapped.Unwrap() {
					if !walk(child, depth+1) {
						return false
					}
				}
			}
			return true
		}
		walk(err, 0)
	}
}

func handlerErrorAs[Target any](err error, target *Target) bool {
	for match := range handlerErrorsAs[Target](err) {
		*target = match
		return true
	}
	return false
}

// durableReplayConflictName recognizes typed conflicts and the other terminal durable errors through
// ordinary Go error wrapping.
// Each one ends the task with no retry. An oversized checkpoint value is terminal for the same
// reason as a conflict: a retry runs the operation of the checkpoint again and still cannot store
// its value (SM-1982). A child limit or child result limit error is terminal because a retry
// replays the same child calls and gets the same refusal (SM-2025).
func durableReplayConflictName(err error) string {
	var checkpointValue *CheckpointValueSizeLimitError
	var checkpointInput *CheckpointInputConflictError
	var checkpointPermit *CheckpointPermitConflictError
	var checkpoint *CheckpointConflictError
	var wait *WaitConflictError
	var child *ChildConflictError
	var childLimit *ChildLimitExceededError
	var childResultLimit *ChildResultLimitExceededError
	var human *HumanWaitConflictError
	var receive *SignalReceiveConflictError
	switch {
	case handlerErrorAs(err, &checkpointValue):
		return checkpointValueSizeLimitErrorName
	case handlerErrorAs(err, &checkpointInput):
		return checkpointInputConflictErrorName
	case handlerErrorAs(err, &checkpointPermit):
		return checkpointPermitConflictErrorName
	case handlerErrorAs(err, &checkpoint):
		return checkpointConflictErrorName
	case handlerErrorAs(err, &wait):
		return waitConflictErrorName
	case handlerErrorAs(err, &child):
		return childConflictErrorName
	case handlerErrorAs(err, &childLimit):
		return childLimitExceededErrorName
	case handlerErrorAs(err, &childResultLimit):
		return childResultLimitExceededErrorName
	case handlerErrorAs(err, &human):
		return humanWaitConflictErrorName
	case handlerErrorAs(err, &receive):
		return signalReceiveConflictErrorName
	}
	for compensation := range handlerErrorsAs[*CompensationError](err) {
		if compensation != nil && compensation.Status == durableConflictValue {
			return compensationConflictErrorName
		}
	}
	for update := range handlerErrorsAs[*TaskUpdateError](err) {
		if update != nil && update.Status == TaskUpdateConflict {
			return taskUpdateConflictErrorName
		}
	}
	for retry := range handlerErrorsAs[*CheckpointRetryError](err) {
		if retry == nil {
			continue
		}
		switch retry.Status {
		case durableInputConflictValue:
			return checkpointInputConflictErrorName
		case retryPolicyConflictValue:
			return checkpointRetryPolicyConflictErrorName
		case retryExhaustedValue:
			return checkpointRetryExhaustedErrorName
		}
	}
	return emptyString
}

// failAttempt settles a failed attempt through fail_v1 and returns the handler outcome of the
// state that PostgreSQL settled. A stale answer is reconciled, so a cancellation or expiry that won
// the fence reports its cause.
func (worker *Worker) failAttempt(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	handlerError error,
) (_ handlerOutcome, resultError error) {
	delay, handlerError, err := worker.failureDelay(task, handlerError)
	if err != nil {
		return handlerOutcomeUnknown, err
	}
	// The stop can cancel ctx after the handler returned, while RetryDelay or the result check ran.
	// The write and the statements that follow it then use the unwind window, as failAfterShutdown
	// does (ADR 0117). Thus the attempt record keeps the failure, a cancellation request that won
	// the fence is acknowledged, and lease recovery does not charge the attempt later. A write that
	// fails there is a settlement failure after the stop, so the drain keeps it (SM-2073).
	if ctx.Err() != nil && ctx.Value(shutdownSettlementLoggedKey{}) == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), handlerUnwindPeriod)
		defer cancel()
		// A lost lease keeps its error, so execute records lease_lost and does not end the run.
		defer func() {
			if resultError == nil || errors.Is(resultError, ErrStaleLease) ||
				errors.Is(resultError, errExpirationNotDue) {
				return
			}
			worker.logShutdownSettlementFailure(ctx, task, resultError)
			resultError = shutdownSettlementError(resultError)
		}()
	}
	state, err := worker.writeFailure(ctx, executor, task, handlerError, delay)
	if err != nil {
		return handlerOutcomeUnknown, err
	}
	// As in TypeScript, the handler span outcome is the state that fail_v1 returns, such as ready or
	// scheduled for a retry, unless a refused acknowledgement or a reconciliation replaces it.
	setHandlerSpanOutcome(ctx, state)
	switch state {
	case workerFailureReady, workerFailureScheduled:
		return handlerOutcomeRetry, nil
	case workerFailureFailed:
		return handlerOutcomeFailed, nil
	case workerFailureCancelRequested:
		return worker.acknowledgeRequestedCancellation(ctx, executor, task)
	case workerFailureDeadline:
		return handlerOutcomeDeadlineExceeded, nil
	case workerFailureTimeout:
		return handlerOutcomeTimeout, nil
	case workerFailureStale:
		return worker.reconcileRejectedSettlement(
			ctx,
			executor,
			task,
			&StaleLeaseError{TaskID: task.ID},
		)
	default:
		return handlerOutcomeUnknown, fmt.Errorf(rejectedFailureStateFormat, state)
	}
}

// failureDelay returns the delay that fail_v1 receives for handlerError, and the error that the
// attempt records. A delay out of range is an error before the retry span starts, as in the
// TypeScript worker. A RetryDelay that panics fails the attempt with that panic, and the persisted
// retry policy chooses the delay, so the worker continues to claim.
func (worker *Worker) failureDelay(task ClaimedTask, handlerError error) (any, error, error) {
	if durableReplayConflictName(handlerError) != emptyString {
		return int64(-1), handlerError, nil
	}
	var configuration *CheckpointPermitConfigurationError
	if handlerErrorAs(handlerError, &configuration) {
		return nil, handlerError, nil
	}
	delay, err := worker.retryDelayOverride(task)
	var panicked *retryDelayPanic
	if errors.As(err, &panicked) {
		return nil, panicked.attemptError(task.Type, handlerError), nil
	}
	if err != nil {
		return nil, handlerError, err
	}
	return delay, handlerError, nil
}

// writeFailure sends one failure to fail_v1 with delay and returns the state that PostgreSQL
// settled. The workhorse.retry span covers the write, its metrics, and its log record, as in the
// TypeScript worker. A cancellation acknowledgement or a reconciliation that follows is outside
// the span.
func (worker *Worker) writeFailure(
	ctx context.Context,
	executor Executor,
	task ClaimedTask,
	handlerError error,
	delay any,
) (state string, resultError error) {
	// The write, its metrics, and its log record run with the retry span active.
	ctx, span := startRetrySpan(ctx, task)
	defer func() {
		if resultError != nil {
			recordSpanError(span, spanErrorType(resultError))
		}
		span.End()
	}()
	envelope := handlerErrorEnvelope(handlerError, task.RedactErrorDetails)
	encoded, err := json.Marshal(envelope)
	if err != nil {
		return emptyString, err
	}
	lease := worker.fencedLease(task)
	arguments := append(lease.parameters(), encoded, delay)
	rows, err := queryFencedWrite(ctx, executor, protocolStatementRegistry[failStatementName], arguments...)
	if err != nil {
		return emptyString, err
	}
	if len(rows) != 1 {
		return emptyString, errors.New(invalidFailureResultMessage)
	}
	state, ok := rows[0][rowStateField].(string)
	if !ok {
		return emptyString, errors.New(invalidFailureResultMessage)
	}
	span.SetAttributes(attribute.String(retryOutcomeAttribute, state))
	if worker.metrics.enabled {
		worker.metrics.failed.Add(
			ctx,
			1,
			metric.WithAttributes(
				attribute.String(queueNameAttribute, task.Queue),
				attribute.String(taskTypeAttribute, task.Type),
				attribute.String(attemptOutcomeAttribute, state),
			),
		)
		if state == workerFailureReady || state == workerFailureScheduled {
			worker.metrics.retried.Add(ctx, 1, taskMetricOptions(task))
		}
	}
	logWorkerEvent(
		ctx,
		worker.logger,
		slog.LevelInfo,
		taskFailureProcessedEvent,
		taskFailureProcessedLogMessage,
		func() []any {
			return append(taskLogAttributes(task, worker.workerID), slog.String(attemptOutcomeAttribute, state))
		},
	)
	return state, nil
}

func (worker *Worker) fencedLease(task ClaimedTask) fencedLease {
	return fencedLease{taskID: task.ID, workerID: worker.workerID, fenceToken: task.FenceToken}
}

func claimedTask(row Row, queue string) (ClaimedTask, error) {
	taskID, ok := uuidString(row[rowTaskIDField])
	if !ok {
		return ClaimedTask{}, errors.New(invalidClaimResultMessage)
	}
	taskType, ok := row[rowTaskTypeField].(string)
	if !ok || taskType == emptyString {
		return ClaimedTask{}, errors.New(invalidClaimResultMessage)
	}
	priority, priorityOK := integer(row[rowPriorityField])
	attempt, attemptOK := integer(row[rowAttemptField])
	maxAttempts, maxAttemptsOK := integer(row[rowMaxAttemptsField])
	resultMaxBytes, resultMaxBytesOK := integer(row[rowResultMaxBytesField])
	fenceToken, fenceOK := int64Value(row[rowFenceTokenField])
	leaseExpiresAt, leaseOK := row[rowLeaseExpiresAtField].(time.Time)
	if !priorityOK || !attemptOK || !maxAttemptsOK || !resultMaxBytesOK || !fenceOK || !leaseOK {
		return ClaimedTask{}, errors.New(invalidClaimResultMessage)
	}
	payload, payloadError := decodedJSON(row[rowPayloadField])
	task := ClaimedTask{
		ID: taskID, Queue: queue, Type: taskType, Priority: priority, Payload: payload,
		ResultMaxBytes: resultMaxBytes, RedactErrorDetails: row[rowRedactErrorDetailsField] == true,
		TraceContext: row[rowTraceContextField], Attempt: attempt, MaxAttempts: maxAttempts,
		FenceToken: fenceToken, LeaseExpiresAt: leaseExpiresAt, payloadError: payloadError,
	}
	if value, ok := row[rowContractVersionField].(string); ok {
		task.ContractVersion = &value
	}
	if value, ok := row[rowRetryPolicyField].(map[string]any); ok {
		task.RetryPolicy = value
	}
	if value, ok := row[rowDeadlineAtField].(time.Time); ok {
		task.Deadline = &value
	}
	if value, ok := int64Value(row[rowExecutionTimeoutMSField]); ok {
		task.ExecutionTimeout = time.Duration(value) * time.Millisecond
	}
	if value, ok := row[rowAttemptTimeoutAtField].(time.Time); ok {
		task.AttemptTimeout = &value
	}
	return task, nil
}

// decodedJSON reads a json or jsonb column. database/sql hands over the raw document as bytes,
// while pgx has already decoded it, so a string is a JSON string value and is returned as is.
func decodedJSON(value any) (any, error) {
	encoded, ok := value.([]byte)
	if !ok {
		return value, nil
	}
	var decoded any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		return nil, err
	}
	return decoded, nil
}

func int64Value(value any) (int64, bool) {
	switch value := value.(type) {
	case int:
		return int64(value), true
	case int16:
		return int64(value), true
	case int32:
		return int64(value), true
	case int64:
		return value, true
	default:
		return 0, false
	}
}

// ErrorNamer lets a handler error choose the name its failure envelope records.
//
// An operator groups failures by that name, so the name has to describe the failure rather than
// the value that carries it. Go attaches no name to an error, so a worker that published the
// concrete type would file every errors.New value under *errors.errorString and split one failure
// mode across buckets that mean nothing. Implement this interface to name a failure explicitly.
type ErrorNamer interface {
	error

	// ErrorName returns the name the envelope records. An empty name is ignored.
	ErrorName() string
}

// ErrorStacker lets a handler error attach a stack to its failure envelope.
//
// Go captures no stack when it creates an error, so an envelope carries one only when the error
// supplies it. A worker records a null stack otherwise.
type ErrorStacker interface {
	error

	// ErrorStack returns the stack the envelope records. An empty stack is ignored.
	ErrorStack() string
}

// HandlerPanicError reports a handler or batch handler that panicked. It also reports a panic in
// other code of the caller on the execution goroutine: the result encoding, the RetryDelay
// callback, or, for example, the Error method of a handler error. Its message names the source.
//
// It carries the stack captured where the panic was recovered, so the envelope of a Go panic holds
// the same three fields as the envelope of a TypeScript or Python exception.
type HandlerPanicError struct {
	// TaskType is the task type whose handler panicked.
	TaskType string
	// Value is the value passed to panic.
	Value any
	// Stack is the stack captured at recovery.
	Stack string

	message string
}

func (err *HandlerPanicError) Error() string { return err.message }

// ErrorStack returns the stack captured where the panic was recovered.
func (err *HandlerPanicError) ErrorStack() string { return err.Stack }

func newHandlerPanicError(format string, taskType string, recovered any) *HandlerPanicError {
	return &HandlerPanicError{
		TaskType: taskType,
		Value:    recovered,
		Stack:    string(debug.Stack()),
		message:  fmt.Sprintf(format, taskType, recovered),
	}
}

// handlerErrorName resolves the name a failure envelope records for a handler error.
//
// A durable replay conflict keeps its class even through a wrapper. For other errors, an error
// that names itself through ErrorNamer wins, because only the error knows which failure
// it reports. An exported concrete type names itself next, which keeps a declared error type
// legible without asking every declaration to implement an interface. Everything else, including
// every errors.New and fmt.Errorf value, is the generic error TypeScript and Python also call
// "Error".
func handlerErrorName(err error) string {
	if name := durableReplayConflictName(err); name != emptyString {
		return name
	}
	var namer ErrorNamer
	if handlerErrorAs(err, &namer) && namer.ErrorName() != emptyString {
		return namer.ErrorName()
	}
	if name := exportedErrorTypeName(err); name != emptyString {
		return name
	}
	return genericHandlerErrorName
}

// exportedErrorTypeName returns the declared name of an exported error type, or the empty string.
func exportedErrorTypeName(err error) string {
	value := reflect.TypeOf(err)
	for value != nil && value.Kind() == reflect.Pointer {
		value = value.Elem()
	}
	if value == nil {
		return emptyString
	}
	name := value.Name()
	if name == emptyString || !unicode.IsUpper([]rune(name)[0]) {
		return emptyString
	}
	return name
}

// handlerErrorStack returns the stack an error supplies, or nil when it supplies none.
func handlerErrorStack(err error) any {
	var stacker ErrorStacker
	if errors.As(err, &stacker) && stacker.ErrorStack() != emptyString {
		return storableText(stacker.ErrorStack())
	}
	return nil
}

// storableText returns text with each NUL and each byte that is not UTF-8 replaced by U+FFFD.
//
// PostgreSQL jsonb stores no NUL, and a refused envelope would end Run instead of recording the
// handler's failure. A Go string holds bytes, so a byte that is not UTF-8 is the nearest form of the
// unpaired surrogate that the JVM and .NET workers replace. encoding/json replaces such a byte in the
// same way, so the envelope that the worker builds is the one that PostgreSQL stores.
func storableText(text string) string {
	if utf8.ValidString(text) && !strings.ContainsRune(text, 0) {
		return text
	}
	var output strings.Builder
	output.Grow(len(text))
	for index := 0; index < len(text); {
		character, size := utf8.DecodeRuneInString(text[index:])
		if character == 0 || (character == utf8.RuneError && size == 1) {
			character = utf8.RuneError
		}
		output.WriteRune(character)
		index += size
	}
	return output.String()
}

// handlerErrorEnvelope renders the failure envelope PostgreSQL stores for a handler error.
//
// A redacted envelope carries the two fields redact_error_details_v1 writes, so a worker that
// redacts locally produces exactly what PostgreSQL would have produced. Every other envelope
// carries the name, the message, and a stack that is null when the error supplies none.
func handlerErrorEnvelope(err error, redact bool) map[string]any {
	if redact {
		return map[string]any{errorNameField: redactedHandlerErrorNameValue, errorMessageField: redactedHandlerErrorTextValue}
	}
	envelope := map[string]any{}
	truncated := false
	for _, field := range []struct {
		key      string
		value    any
		maxBytes int
	}{
		{errorNameField, storableText(handlerErrorName(err)), errorNameMaxBytes},
		{errorMessageField, storableText(err.Error()), errorMessageMaxBytes},
		{errorStackField, handlerErrorStack(err), errorStackMaxBytes},
	} {
		text, ok := field.value.(string)
		if !ok {
			envelope[field.key] = field.value
			continue
		}
		prefix := utf8Prefix(text, field.maxBytes)
		truncated = truncated || len(prefix) != len(text)
		envelope[field.key] = prefix
	}
	if truncated {
		envelope[errorTruncatedField] = true
	}
	return envelope
}

// The UTF-8 byte limit of each envelope field, as protocol/v1/failures.json states it (SM-1983).
// bound_error_envelope_v1 applies the same cut, so fail_v2 does not change an envelope that the
// worker cut.
const (
	errorNameMaxBytes    = 1024
	errorMessageMaxBytes = 16384
	errorStackMaxBytes   = 65536
)

// utf8Prefix returns the longest prefix of text whose UTF-8 form has at most maxBytes bytes. The
// cut is at a code point boundary. storableText already made text valid UTF-8.
func utf8Prefix(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

// workerHostname resolves the process hostname once per worker; registration reports it on
// every registry interval.
func workerHostname() string {
	hostname, err := os.Hostname()
	if err != nil || hostname == emptyString {
		return fallbackWorkerHostname
	}
	return hostname
}

func generateWorkerID(hostname string) (string, error) {
	random, ok := newUUID()
	if !ok {
		return emptyString, errors.New(workerIDMessage)
	}
	suffix := fmt.Sprintf(workerIDSuffixFormat, os.Getpid(), random)
	host := strings.Map(func(char rune) rune {
		if char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || strings.ContainsRune(workerHostPunctuation, char) {
			return char
		}
		return '-'
	}, hostname)
	return host[:min(len(host), 200-len(suffix))] + suffix, nil
}

func (worker *Worker) WorkerID() string {
	return worker.workerID
}
