package workhorse

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// lateRenewalLogs keeps the attributes of each heartbeatLateEvent record.
type lateRenewalLogs struct {
	mu      *sync.Mutex
	records *[]map[string]slog.Value
}

func newLateRenewalLogs() lateRenewalLogs {
	return lateRenewalLogs{mu: &sync.Mutex{}, records: &[]map[string]slog.Value{}}
}

func (logs lateRenewalLogs) Enabled(context.Context, slog.Level) bool { return true }
func (logs lateRenewalLogs) Handle(_ context.Context, record slog.Record) error {
	attributes := map[string]slog.Value{"level": slog.StringValue(record.Level.String())}
	record.Attrs(func(attribute slog.Attr) bool {
		attributes[attribute.Key] = attribute.Value
		return true
	})
	if attributes[eventNameAttribute].String() != heartbeatLateEvent {
		return nil
	}
	logs.mu.Lock()
	defer logs.mu.Unlock()
	*logs.records = append(*logs.records, attributes)
	return nil
}
func (logs lateRenewalLogs) WithAttrs([]slog.Attr) slog.Handler { return logs }
func (logs lateRenewalLogs) WithGroup(string) slog.Handler      { return logs }

func (logs lateRenewalLogs) snapshot() []map[string]slog.Value {
	logs.mu.Lock()
	defer logs.mu.Unlock()
	return append([]map[string]slog.Value(nil), *logs.records...)
}

// lateRenewalCount is the value of heartbeatLateRenewalsInstrument, or -1 when the worker recorded
// none.
func lateRenewalCount(t *testing.T, reader *sdkmetric.ManualReader) int64 {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	for _, scope := range collected.ScopeMetrics {
		for _, instrument := range scope.Metrics {
			if instrument.Name != heartbeatLateRenewalsInstrument {
				continue
			}
			if instrument.Unit != telemetryRenewalUnit {
				t.Errorf("%s unit = %q; want %s", instrument.Name, instrument.Unit, telemetryRenewalUnit)
			}
			sum, ok := instrument.Data.(metricdata.Sum[int64])
			if !ok || len(sum.DataPoints) != 1 || sum.DataPoints[0].Attributes.Len() != 0 {
				t.Fatalf("%s data = %+v; want one point without attributes", instrument.Name, instrument.Data)
			}
			return sum.DataPoints[0].Value
		}
	}
	return -1
}

func lateRenewalMeter(t *testing.T) *sdkmetric.ManualReader {
	t.Helper()
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	previousProvider := otel.GetMeterProvider()
	otel.SetMeterProvider(provider)
	t.Cleanup(func() {
		otel.SetMeterProvider(previousProvider)
		_ = provider.Shutdown(context.Background())
	})
	return reader
}

// SM-2103: the answer of the first round arrives late, as on a starved host. The round leaves at
// about 300 ms and the answer arrives at about 750 ms. The window of the claim ends at 1,000 ms, so
// about 250 ms remain: less than the 300 ms interval. The worker writes one warning and counts one
// late renewal.
func TestALateAcceptedRenewalWarnsOnceForItsRound(t *testing.T) {
	reader := lateRenewalMeter(t)
	fake := &fakeHeartbeat{answer: func(call int, tasks []string) (map[string]ownershipStatus, error) {
		if call == 0 {
			time.Sleep(450 * time.Millisecond)
		}
		return statusesFor(tasks, workerOwnershipAccepted, nil), nil
	}}
	worker := newBusyHeartbeatWorker(t, time.Second, 300*time.Millisecond, fake)
	logs := newLateRenewalLogs()
	worker.logger = slog.New(logs)
	attempt := superviseAttempt(t, worker, "late-renewal", 1)
	fake.waitForRounds(t, 2, 5*time.Second)
	if cause := attempt.cause(); cause != nil {
		t.Fatalf("the late renewal ended the attempt: %v", cause)
	}

	records := logs.snapshot()
	if len(records) != 1 {
		t.Fatalf("got %d %s records; want 1", len(records), heartbeatLateEvent)
	}
	record := records[0]
	if record["level"].String() != slog.LevelWarn.String() {
		t.Errorf("level = %s; want WARN", record["level"])
	}
	if record[workerIDAttribute].String() != "busy-heartbeat-worker" {
		t.Errorf("%s = %s", workerIDAttribute, record[workerIDAttribute])
	}
	if record[taskCountAttribute].Int64() != 1 {
		t.Errorf("%s = %s; want 1", taskCountAttribute, record[taskCountAttribute])
	}
	if margin := record[heartbeatMarginAttribute].Int64(); margin < 0 || margin >= 300 {
		t.Errorf("%s = %d; want 0 through 299", heartbeatMarginAttribute, margin)
	}
	if record[heartbeatIntervalAttribute].Int64() != 300 {
		t.Errorf("%s = %s; want 300", heartbeatIntervalAttribute, record[heartbeatIntervalAttribute])
	}
	if count := lateRenewalCount(t, reader); count != 1 {
		t.Fatalf("%s = %d; want 1", heartbeatLateRenewalsInstrument, count)
	}
}

// SM-2103: a renewal with more than one interval left in its window writes nothing.
func TestATimelyRenewalWritesNoLateWarning(t *testing.T) {
	reader := lateRenewalMeter(t)
	fake := &fakeHeartbeat{answer: func(_ int, tasks []string) (map[string]ownershipStatus, error) {
		return statusesFor(tasks, workerOwnershipAccepted, nil), nil
	}}
	worker := newBusyHeartbeatWorker(t, 3*time.Second, 50*time.Millisecond, fake)
	logs := newLateRenewalLogs()
	worker.logger = slog.New(logs)
	attempt := superviseAttempt(t, worker, "timely-renewal", 1)
	fake.waitForRounds(t, 4, 5*time.Second)
	if cause := attempt.cause(); cause != nil {
		t.Fatalf("a timely renewal ended the attempt: %v", cause)
	}
	// The fourth round has started. Wait until the third round's answer is applied.
	time.Sleep(20 * time.Millisecond)
	if records := logs.snapshot(); len(records) != 0 {
		t.Fatalf("got %d %s records; want none: %v", len(records), heartbeatLateEvent, records)
	}
	if count := lateRenewalCount(t, reader); count != -1 {
		t.Fatalf("%s = %d; want no value", heartbeatLateRenewalsInstrument, count)
	}
}

// SM-2103: a renewal that the full one-slot channel drops does not reach the watchdog, so the
// heartbeat loop must not treat its window as granted.
func TestARenewalDroppedByAFullChannelReportsFalse(t *testing.T) {
	member := &heartbeatMember{renewed: make(chan acceptedRenewal, 1)}
	first := time.Now()
	if !member.renew(acceptedRenewal{sentAt: first, answeredAt: first}) {
		t.Fatal("the first renewal was dropped")
	}
	second := first.Add(time.Second)
	if member.renew(acceptedRenewal{sentAt: second, answeredAt: second}) {
		t.Fatal("a renewal into a full channel reported delivery")
	}
	if got := <-member.renewed; !got.sentAt.Equal(first) {
		t.Fatalf("the channel holds %v; want the first renewal %v", got.sentAt, first)
	}
}

// stallingLogs holds the supervising goroutine in its expiration_request_failed record until the
// test closes resume, as a slow log handler would.
type stallingLogs struct {
	stalled chan struct{}
	resume  chan struct{}
}

func (stallingLogs) Enabled(context.Context, slog.Level) bool { return true }
func (logs stallingLogs) Handle(_ context.Context, record slog.Record) error {
	record.Attrs(func(attribute slog.Attr) bool {
		if attribute.Key == eventNameAttribute && attribute.Value.String() == expirationRequestFailedEvent {
			close(logs.stalled)
			<-logs.resume
		}
		return true
	})
	return nil
}
func (logs stallingLogs) WithAttrs([]slog.Attr) slog.Handler { return logs }
func (logs stallingLogs) WithGroup(string) slog.Handler      { return logs }

// stalledSupervisor starts one attempt and holds its supervising goroutine in a log record. The
// first expire_owned request fails at once, so the supervisor writes the record. The first
// heartbeat round calls firstRound when it is set. Every other round never answers, so only the
// test and firstRound renew the lease. The returned function lets the supervisor continue. A
// cleanup calls it too, before the cleanup of the attempt waits for the supervisor, so a test
// that stops early does not hang.
func stalledSupervisor(
	t *testing.T, lease time.Duration, firstRound func(*Worker, []*heartbeatMember) []ownershipStatus,
) (*expiringAttempt, *heartbeatMember, func()) {
	t.Helper()
	hold := make(chan struct{})
	var worker *Worker
	var rounds atomic.Int32
	fake := &fakeHeartbeat{answerMembers: func(members []*heartbeatMember) []ownershipStatus {
		if rounds.Add(1) == 1 && firstRound != nil {
			return firstRound(worker, members)
		}
		<-hold
		return make([]ownershipStatus, len(members))
	}}
	worker = newBusyHeartbeatWorker(t, lease, lease/2, fake)
	logs := stallingLogs{stalled: make(chan struct{}), resume: make(chan struct{})}
	worker.logger = slog.New(logs)
	var asked bool
	worker.expireOwned = func(ctx context.Context, _ ClaimedTask) (ownershipStatus, error) {
		if !asked {
			asked = true
			return emptyString, errors.New("expiry request failed")
		}
		<-ctx.Done()
		return emptyString, ctx.Err()
	}
	attempt := superviseExpiringAttempt(t, worker, "stalled")
	t.Cleanup(func() { close(hold) })
	var resumeOnce sync.Once
	resume := func() { resumeOnce.Do(func() { close(logs.resume) }) }
	// Cleanups run last first, so this one runs before the cleanup of the attempt.
	t.Cleanup(resume)
	waitFor(t, logs.stalled, "the supervisor never wrote the expiration_request_failed record")
	worker.heartbeatMu.Lock()
	var member *heartbeatMember
	for registered := range worker.heartbeatMembers {
		member = registered
	}
	worker.heartbeatMu.Unlock()
	if member == nil {
		t.Fatal("the attempt did not register for heartbeats")
	}
	return attempt, member, resume
}

// SM-2103: PostgreSQL accepts a renewal 40 ms before the window ends, but a slow log handler holds
// the supervising goroutine until after the end. The renewal still moves the window, because its
// answer arrived inside it. When the supervisor runs again, both the renewal and the watchdog are
// ready, and select picks one at random. The test repeats the case so that it reaches both.
func TestARenewalAnsweredInsideTheWindowSurvivesALateSupervisor(t *testing.T) {
	const lease = 150 * time.Millisecond
	for iteration := range 12 {
		t.Run(fmt.Sprint(iteration), func(t *testing.T) {
			attempt, member, resume := stalledSupervisor(t, lease, nil)
			end := *member.leaseEnd.Load()
			time.Sleep(time.Until(end) - 40*time.Millisecond)
			answeredAt := time.Now()
			if !answeredAt.Before(end) {
				t.Skip("the host was too slow to answer inside the window")
			}
			if !member.renew(acceptedRenewal{sentAt: answeredAt, answeredAt: answeredAt}) {
				t.Fatal("the renewal was dropped")
			}
			time.Sleep(time.Until(end) + 20*time.Millisecond)
			resume()
			want := answeredAt.Add(lease)
			deadline := time.Now().Add(5 * time.Second)
			for !member.leaseEnd.Load().Equal(want) && attempt.cause() == nil && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if cause := attempt.cause(); cause != nil {
				t.Fatalf("a renewal answered inside the window ended the attempt: %v", cause)
			}
			if got := *member.leaseEnd.Load(); !got.Equal(want) {
				t.Fatalf("the window ends at %v; want %v", got, want)
			}
		})
	}
}

// SM-2103: a renewal whose answer arrived after the window ended does not open it again, also when
// the supervisor reads it together with the watchdog.
func TestARenewalAnsweredAfterTheWindowDoesNotReopenIt(t *testing.T) {
	const lease = 100 * time.Millisecond
	for iteration := range 4 {
		t.Run(fmt.Sprint(iteration), func(t *testing.T) {
			attempt, member, resume := stalledSupervisor(t, lease, nil)
			time.Sleep(time.Until(*member.leaseEnd.Load()) + 10*time.Millisecond)
			answeredAt := time.Now()
			member.renew(acceptedRenewal{sentAt: answeredAt, answeredAt: answeredAt})
			resume()
			deadline := time.Now().Add(5 * time.Second)
			for attempt.cause() == nil && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if cause := attempt.cause(); !errors.Is(cause, ErrLeaseLost) {
				t.Fatalf("the handler was cancelled with %v; want a lost lease", cause)
			}
		})
	}
}

// SM-2103: PostgreSQL answers a renewal 40 ms before the window ends. Another goroutine holds the
// heartbeat membership lock until after the end, and a slow log handler holds the supervisor. The
// renewal still moves the window, because its answer arrived inside it. The heartbeat loop must
// read the arrival time before it waits for the lock.
func TestARenewalAnsweredInsideTheWindowSurvivesAWaitForTheMembershipLock(t *testing.T) {
	const lease = 150 * time.Millisecond
	for iteration := range 4 {
		t.Run(fmt.Sprint(iteration), func(t *testing.T) {
			var tooSlow atomic.Bool
			unlocked := make(chan struct{})
			attempt, member, resume := stalledSupervisor(t, lease,
				func(worker *Worker, members []*heartbeatMember) []ownershipStatus {
					end := *members[0].leaseEnd.Load()
					time.Sleep(time.Until(end) - 40*time.Millisecond)
					tooSlow.Store(!time.Now().Before(end))
					worker.heartbeatMu.Lock()
					go func() {
						defer close(unlocked)
						time.Sleep(time.Until(end) + 20*time.Millisecond)
						worker.heartbeatMu.Unlock()
					}()
					return []ownershipStatus{workerOwnershipAccepted}
				})
			end := *member.leaseEnd.Load()
			waitFor(t, unlocked, "the heartbeat round never released the membership lock")
			if tooSlow.Load() {
				t.Skip("the host was too slow to answer inside the window")
			}
			deadline := time.Now().Add(5 * time.Second)
			for len(member.renewed) == 0 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			resume()
			for member.leaseEnd.Load().Equal(end) && attempt.cause() == nil && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if cause := attempt.cause(); cause != nil {
				t.Fatalf("a renewal answered inside the window ended the attempt: %v", cause)
			}
			if got := *member.leaseEnd.Load(); !got.After(end) {
				t.Fatalf("the window ends at %v; want after %v", got, end)
			}
		})
	}
}
