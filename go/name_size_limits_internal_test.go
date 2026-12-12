package workhorse

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ADR 0133: a task type and a queue name have at most 256 UTF-8 bytes. PostgreSQL refuses a
// longer name, and the SDK refuses it first, with a typed error and before any statement. The
// names are the edge cases of protocol/v1/scenarios.json (name-byte-limits).
var (
	// 256 bytes: 253 ASCII bytes and one three-byte character.
	nameAtTheLimit = strings.Repeat("a", 253) + "€"
	// 257 bytes in 255 characters, so a check that counts characters accepts it.
	namePastTheLimit = strings.Repeat("a", 254) + "€"
)

func requireNameSizeLimit(t *testing.T, err error, kind string) {
	t.Helper()
	var limit *NameSizeLimitError
	if !errors.As(err, &limit) {
		t.Fatalf("expected *NameSizeLimitError, got %v", err)
	}
	if limit.Kind != kind || limit.ActualBytes != 257 || limit.MaxBytes != 256 {
		t.Fatalf("unexpected limit error: %+v", limit)
	}
	want := kind + " must contain at most 256 UTF-8 bytes, but it contains 257"
	if limit.Error() != want {
		t.Fatalf("unexpected message %q", limit.Error())
	}
}

func TestRedriveNameSizeLimitKeepsTheSourceAndWrapsTheLimit(t *testing.T) {
	const source = "5cb86344-f58f-4f83-9b20-257000000001"
	refusal := &pgconn.PgError{Code: "P0001", Detail: `{"redriveSourceTaskId":"` + source + `","actualBytes":257}`}
	translated := redriveError(refusal)
	var redrive *RedriveNameSizeLimitError
	if !errors.As(translated, &redrive) || redrive.SourceTaskID != source {
		t.Fatalf("missing redrive source: %v", translated)
	}
	requireNameSizeLimit(t, translated, taskTypeNameKind)
	for _, detail := range []string{"", `{"actualBytes":257}`, `{"redriveSourceTaskId":"` + source + `","actualBytes":256}`} {
		other := &pgconn.PgError{Code: "P0001", Detail: detail}
		if redriveError(other) != other {
			t.Fatalf("translated an unrelated refusal: %s", detail)
		}
	}
}

func TestEdgeNamesMeasure256And257Bytes(t *testing.T) {
	if len(nameAtTheLimit) != 256 || len(namePastTheLimit) != 257 {
		t.Fatalf("unexpected sizes %d and %d", len(nameAtTheLimit), len(namePastTheLimit))
	}
	if count := len([]rune(namePastTheLimit)); count != 255 {
		t.Fatalf("unexpected character count %d", count)
	}
}

func TestEveryWriteRefusesANameOf257BytesBeforeAnyStatement(t *testing.T) {
	ctx := context.Background()
	long := EnqueueRequest{Type: namePastTheLimit, Payload: map[string]any{}}
	valid := EnqueueRequest{Type: "valid", Payload: map[string]any{}}
	longQueue := EnqueueRequest{Type: "valid", Payload: map[string]any{}, Options: EnqueueOptions{Queue: namePastTheLimit}}
	cases := map[string]struct {
		kind string
		run  func(*countingExecutor) error
	}{
		"enqueue": {taskTypeNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, "default").Enqueue(ctx, long.Type, long.Payload)
			return err
		}},
		"enqueue many": {taskTypeNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, "default").EnqueueMany(ctx, []EnqueueRequest{valid, long})
			return err
		}},
		"enqueue queue": {queueNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, "default").EnqueueMany(ctx, []EnqueueRequest{longQueue})
			return err
		}},
		"default queue": {queueNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, namePastTheLimit).EnqueueMany(ctx, []EnqueueRequest{valid})
			return err
		}},
		"schedule task type": {taskTypeNameKind, func(executor *countingExecutor) error {
			return NewQueue(executor, "default").SyncSchedules(ctx, "app", []ScheduleDefinition{
				{Name: "nightly", Schedule: "0 0 * * *", Task: ScheduledTask{Type: namePastTheLimit}},
			})
		}},
		"schedule queue": {queueNameKind, func(executor *countingExecutor) error {
			return NewQueue(executor, "default").SyncSchedules(ctx, "app", []ScheduleDefinition{
				{Name: "nightly", Schedule: "0 0 * * *", Task: ScheduledTask{Type: "valid", Queue: namePastTheLimit}},
			})
		}},
		"contract": {taskTypeNameKind, func(executor *countingExecutor) error {
			return NewQueue(executor, "default").SyncContracts(ctx, map[string]TaskTypeContracts{
				namePastTheLimit: {CurrentVersion: "v1", Versions: map[string]TaskContractVersion{"v1": {}}},
			})
		}},
		"task group callback": {taskTypeNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, "default").CreateTaskGroup(ctx, TaskGroupCallbacks{OnFinish: &long})
			return err
		}},
		"task group add": {taskTypeNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, "default").AddToTaskGroup(ctx, "group", []EnqueueRequest{valid, long})
			return err
		}},
		"handler task group add": {queueNameKind, func(executor *countingExecutor) error {
			_, err := newBatchOrderHandler(executor).AddToTaskGroup([]EnqueueRequest{valid, longQueue})
			return err
		}},
		"child set queue": {queueNameKind, func(executor *countingExecutor) error {
			_, err := newBatchOrderHandler(executor).RunChildren([]ChildTaskRequest{
				{Name: "valid", Type: "valid", Payload: valid.Payload},
				{Name: "long", Type: "valid", Payload: valid.Payload, Options: EnqueueOptions{Queue: namePastTheLimit}},
			})
			return err
		}},
		"child queue": {queueNameKind, func(executor *countingExecutor) error {
			_, err := newBatchOrderHandler(executor).RunChild(
				"long", "valid", valid.Payload, EnqueueOptions{Queue: namePastTheLimit},
			)
			return err
		}},
		"task group callback default queue": {queueNameKind, func(executor *countingExecutor) error {
			_, err := NewQueue(executor, namePastTheLimit).CreateTaskGroup(ctx, TaskGroupCallbacks{OnFinish: &valid})
			return err
		}},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			executor := &countingExecutor{}
			requireNameSizeLimit(t, test.run(executor), test.kind)
			if executor.statements != 0 {
				t.Fatalf("expected no statement, got %d", executor.statements)
			}
		})
	}
}

// A parent that an earlier release started can have a stored child with a longer type. The replay
// sends the same request, and PostgreSQL returns that child, so the SDK leaves the child type to
// PostgreSQL (ADR 0133).
func TestAChildLeavesItsTaskTypeToPostgreSQL(t *testing.T) {
	if err := validateChildOptions(EnqueueOptions{}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	executor := &countingExecutor{}
	_, err := newBatchOrderHandler(executor).RunChild("long", namePastTheLimit, map[string]any{})
	var limit *NameSizeLimitError
	if errors.As(err, &limit) {
		t.Fatalf("the child type was refused before PostgreSQL: %v", err)
	}
	if executor.statements == 0 {
		t.Fatal("expected the child request to reach PostgreSQL")
	}
}

// encoding/json replaces each invalid byte with U+FFFD, three bytes, so 86 invalid bytes are 258.
func TestAnInvalidByteCountsAsTheReplacementThatJSONSends(t *testing.T) {
	invalid := strings.Repeat("\xff", 86)
	if len(invalid) != 86 || jsonUTF8Size(invalid) != 258 {
		t.Fatalf("unexpected sizes %d and %d", len(invalid), jsonUTF8Size(invalid))
	}
	var limit *NameSizeLimitError
	if !errors.As(checkTaskType(invalid), &limit) || limit.ActualBytes != 258 {
		t.Fatalf("expected a refusal of 258 bytes, got %v", checkTaskType(invalid))
	}
	if err := checkTaskType(nameAtTheLimit); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestEnqueueSendsATaskTypeOf256Bytes(t *testing.T) {
	executor := &countingExecutor{}
	_, err := NewQueue(executor, "default").Enqueue(context.Background(), nameAtTheLimit, map[string]any{})
	var limit *NameSizeLimitError
	if errors.As(err, &limit) {
		t.Fatalf("a name of 256 bytes was refused: %v", err)
	}
	if executor.statements == 0 {
		t.Fatal("expected the enqueue to reach PostgreSQL")
	}
}

func TestNewWorkerRefusesASecondaryQueueNameOf257Bytes(t *testing.T) {
	// The pool is lazy: NewWorker refuses the options before it opens a connection.
	config, err := pgxpool.ParseConfig("postgres://unused@127.0.0.1:1/unused?pool_max_conns=4")
	if err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	first, err := NewWorker(pool, WorkerOptions{WorkerName: &nameAtTheLimit})
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewWorker(pool, WorkerOptions{WorkerName: &nameAtTheLimit})
	if err != nil || first.WorkerID() == second.WorkerID() || len(first.WorkerID()) > 200 || len(first.WorkerID()) < 38 {
		t.Fatalf("expected separate worker IDs: %v", err)
	}
	for _, invalid := range []string{"", "\x00", "\xff", namePastTheLimit + "\x00"} {
		_, err = NewWorker(pool, WorkerOptions{WorkerName: &invalid})
		var limit *NameSizeLimitError
		if err == nil || errors.As(err, &limit) {
			t.Fatalf("expected invalid name, got %v", err)
		}
	}
	_, err = NewWorker(pool, WorkerOptions{WorkerName: &namePastTheLimit})
	requireNameSizeLimit(t, err, "worker name")
	_, err = NewWorker(pool, WorkerOptions{WorkerName: new("names"), Queues: []string{"mail", namePastTheLimit}})
	requireNameSizeLimit(t, err, queueNameKind)
}
