package workhorse_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

type queueExecutor struct {
	responses [][]workhorse.Row
	errors    []error
	calls     []queueCall
}

type queueCall struct {
	statement string
	arguments []any
}

func (executor *queueExecutor) Query(
	_ context.Context,
	statement string,
	arguments ...any,
) ([]workhorse.Row, error) {
	executor.calls = append(executor.calls, queueCall{statement: statement, arguments: arguments})
	if len(executor.errors) > 0 {
		err := executor.errors[0]
		executor.errors = executor.errors[1:]
		if err != nil {
			return nil, err
		}
	}
	response := executor.responses[0]
	executor.responses = executor.responses[1:]
	return response, nil
}

func TestQueueSerializesMinimalRequestsAndReturnsCanonicalResults(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{
			{"ordinal": int32(1), "task_id": "first", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(2), "task_id": "second", "outcome": "replayed", "reason": nil},
		},
	}}
	queue := workhorse.NewQueue(executor, "go-contract")

	results, err := queue.EnqueueManyWithResults(context.Background(), []workhorse.EnqueueRequest{
		{Type: "email.send", Payload: map[string]any{"message": "one"}},
		{Type: "email.send", Payload: map[string]any{"message": "two"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 2 || results[0].TaskID != "first" || results[0].Outcome != workhorse.EnqueueAccepted ||
		results[1].TaskID != "second" || results[1].Outcome != workhorse.EnqueueReplayed {
		t.Fatalf("unexpected results: %#v", results)
	}
	if len(executor.calls) != 2 {
		t.Fatalf("expected compatibility and enqueue calls, received %d", len(executor.calls))
	}
	if !strings.Contains(executor.calls[1].statement, "enqueue_many_v1") {
		t.Fatalf("expected enqueue_many_v1, got %s", executor.calls[1].statement)
	}
	var request []map[string]any
	encoded, ok := executor.calls[1].arguments[0].([]byte)
	if !ok {
		t.Fatalf("enqueue argument is %T, expected []byte", executor.calls[1].arguments[0])
	}
	if err := json.Unmarshal(encoded, &request); err != nil {
		t.Fatal(err)
	}
	if len(request) != 2 {
		t.Fatalf("unexpected decoded request: %#v", request)
	}
	if request[0]["queue"] != "go-contract" || request[0]["type"] != "email.send" ||
		request[0]["maxAttempts"] != float64(25) {
		t.Fatalf("unexpected request defaults: %#v", request[0])
	}
}

func TestQueueHealthReturnsTheVersionedPostgreSQLDocument(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{{"snapshot": []byte(`{"status":{"level":"healthy","reasons":[]},"ready":"3"}`)}},
	}}
	queue := workhorse.NewQueue(executor, "default")

	health, err := queue.Health(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	status, ok := health["status"].(map[string]any)
	if !ok || status["level"] != "healthy" || health["ready"] != "3" {
		t.Fatalf("unexpected health document: %#v", health)
	}
	if len(executor.calls) != 2 || len(executor.calls[1].arguments) != 1 {
		t.Fatalf("expected compatibility and one queue_health_v1 call: %#v", executor.calls)
	}
}

func TestQueueHealthReportsTheTerminalCleanupBacklogBudget(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "queue-health-budgets")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	health, err := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-health").Health(ctx)
	if err != nil {
		t.Fatal(err)
	}
	budgets, ok := health["budgets"].(map[string]any)
	if !ok || budgets["terminalCleanupBacklogMs"] != float64(21_600_000) {
		t.Fatalf("expected the default terminal cleanup backlog budget: %#v", health["budgets"])
	}
}

func TestQueueCancelReturnsPostgreSQLCancellationMetadata(t *testing.T) {
	requestedAt := time.Date(2026, time.August, 23, 2, 0, 0, 0, time.UTC)
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{{
			"status": "cancel_requested", "state": "active", "current_attempt": int32(2),
			"requested_at": requestedAt, "requested_by": "api", "reason": "request ended",
			"finished_at": nil,
		}},
	}}
	queue := workhorse.NewQueue(executor, "default")
	requestedBy := "api"
	reason := "request ended"

	result, err := queue.Cancel(context.Background(), "00000000-0000-4000-8000-000000000001", workhorse.CancellationRequest{
		RequestedBy: &requestedBy,
		Reason:      &reason,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != workhorse.CancelRequested || result.TaskID != "00000000-0000-4000-8000-000000000001" ||
		result.State == nil || *result.State != "active" || result.CurrentAttempt == nil || *result.CurrentAttempt != 2 ||
		result.RequestedAt == nil || !result.RequestedAt.Equal(requestedAt) || result.RequestedBy == nil ||
		*result.RequestedBy != "api" || result.Reason == nil || *result.Reason != "request ended" ||
		result.FinishedAt != nil {
		t.Fatalf("unexpected cancellation result: %#v", result)
	}
	if len(executor.calls) != 2 || executor.calls[1].arguments[1] != "api" ||
		executor.calls[1].arguments[2] != "request ended" {
		t.Fatalf("unexpected cancellation calls: %#v", executor.calls)
	}
}

func TestQueueCancelPreservesExplicitlyEmptyAttributionForPostgreSQLValidation(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{{
			"status": "not_found", "state": nil, "current_attempt": nil,
			"requested_at": nil, "requested_by": nil, "reason": nil, "finished_at": nil,
		}},
	}}
	queue := workhorse.NewQueue(executor, "default")
	empty := ""

	_, err := queue.Cancel(context.Background(), "00000000-0000-4000-8000-000000000001", workhorse.CancellationRequest{
		RequestedBy: &empty,
		Reason:      &empty,
	})
	if err != nil {
		t.Fatal(err)
	}
	if executor.calls[1].arguments[1] != "" || executor.calls[1].arguments[2] != "" {
		t.Fatalf("explicit empty attribution was not preserved: %#v", executor.calls[1].arguments)
	}
}

func TestQueueSatisfiesSharedRequestFixturesWithinCurrentScope(t *testing.T) {
	type requestFixture struct {
		ID          string `json:"id"`
		Application struct {
			Type    string         `json:"type"`
			Payload any            `json:"payload"`
			Options map[string]any `json:"options"`
		} `json:"application"`
		Postgres map[string]any `json:"postgres"`
	}

	fixtures := readFixture[[]requestFixture](t, "requests.json")
	executed := make(map[string]struct{}, len(fixtures))
	for _, fixture := range fixtures {
		t.Run(fixture.ID, func(t *testing.T) {
			executor := &queueExecutor{responses: [][]workhorse.Row{
				{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
				{{"ordinal": int32(1), "task_id": "fixture", "outcome": "accepted", "reason": nil}},
			}}
			queueName, ok := fixture.Postgres["queue"].(string)
			if !ok {
				t.Fatalf("fixture queue is %T", fixture.Postgres["queue"])
			}
			queue := workhorse.NewQueue(executor, queueName)
			options := goOptions(t, fixture.Application.Options)

			if _, err := queue.EnqueueWithResult(
				context.Background(),
				fixture.Application.Type,
				fixture.Application.Payload,
				options,
			); err != nil {
				t.Fatal(err)
			}
			expected := "enqueue_many_v1"
			if _, pinned := fixture.Postgres["handlerVersion"]; pinned {
				expected = "enqueue_many_v2"
			}
			if !strings.Contains(executor.calls[1].statement, expected) {
				t.Fatalf("expected %s, got %s", expected, executor.calls[1].statement)
			}
			var actual any
			if err := decodeJSON(executor.calls[1].arguments[0].([]byte), &actual); err != nil {
				t.Fatal(err)
			}
			actual, err := normalizeProtocolValue(actual)
			if err != nil {
				t.Fatal(err)
			}
			if err := matchFixtureValue(
				[]any{fixture.Postgres},
				actual,
				map[string]any{},
				fixture.ID,
			); err != nil {
				t.Fatal(err)
			}
			executed[fixture.ID] = struct{}{}
		})
	}
	defined := make([]string, len(fixtures))
	for index, fixture := range fixtures {
		defined[index] = fixture.ID
	}
	manifest := readFixture[protocolFixtureManifest](t, "manifest.json")
	if err := verifyNamedFixtureCoverage(manifest, "requests", defined, executed); err != nil {
		t.Fatal(err)
	}
}

func TestQueueSerializesEverySharedScheduleFixture(t *testing.T) {
	type scheduleFixture struct {
		ID           string `json:"id"`
		Namespace    string `json:"namespace"`
		DefaultQueue string `json:"defaultQueue"`
		Prune        bool   `json:"prune"`
		Contracts    map[string]struct {
			CurrentVersion string `json:"currentVersion"`
			Versions       map[string]struct {
				PayloadSchema        any      `json:"payloadSchema"`
				ResultSchema         any      `json:"resultSchema"`
				MaxPayloadBytes      int64    `json:"maxPayloadBytes"`
				MaxResultBytes       int64    `json:"maxResultBytes"`
				SensitivePayloadKeys []string `json:"sensitivePayloadKeys"`
				SensitiveResultKeys  []string `json:"sensitiveResultKeys"`
			} `json:"versions"`
		} `json:"contracts"`
		Application []struct {
			Name          string                          `json:"name"`
			Schedule      string                          `json:"schedule"`
			Timezone      string                          `json:"timezone"`
			CatchupPolicy workhorse.ScheduleCatchupPolicy `json:"catchupPolicy"`
			Enabled       bool                            `json:"enabled"`
			Task          struct {
				Type           string         `json:"type"`
				Payload        any            `json:"payload"`
				Queue          string         `json:"queue"`
				Priority       int            `json:"priority"`
				ConcurrencyKey string         `json:"concurrencyKey"`
				MaxAttempts    int            `json:"maxAttempts"`
				RetryPolicy    map[string]any `json:"retryPolicy"`
			} `json:"task"`
		} `json:"application"`
		Postgres any `json:"postgres"`
	}
	fixtures := readFixture[[]scheduleFixture](t, "schedules.json")
	executed := make(map[string]struct{}, len(fixtures))
	for _, fixture := range fixtures {
		t.Run(fixture.ID, func(t *testing.T) {
			responses := [][]workhorse.Row{{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}}}
			taskTypes := map[string]struct{}{}
			for _, definition := range fixture.Application {
				if _, seen := taskTypes[definition.Task.Type]; seen {
					continue
				}
				taskTypes[definition.Task.Type] = struct{}{}
				// The contract lookup returns the current definition PostgreSQL holds for the type.
				contracts, contracted := fixture.Contracts[definition.Task.Type]
				if !contracted {
					responses = append(responses, []workhorse.Row{})
					continue
				}
				current := contracts.Versions[contracts.CurrentVersion]
				responses = append(responses, []workhorse.Row{{
					"version":             contracts.CurrentVersion,
					"schema":              map[string]any{"payload": current.PayloadSchema, "result": current.ResultSchema},
					"payload_max_bytes":   current.MaxPayloadBytes,
					"result_max_bytes":    current.MaxResultBytes,
					"payload_redact_keys": current.SensitivePayloadKeys,
					"result_redact_keys":  current.SensitiveResultKeys,
				}})
			}
			executor := &queueExecutor{responses: append(responses, []workhorse.Row{})}
			queue := workhorse.NewQueue(executor, fixture.DefaultQueue)
			definitions := make([]workhorse.ScheduleDefinition, len(fixture.Application))
			for index, definition := range fixture.Application {
				enabled := definition.Enabled
				definitions[index] = workhorse.ScheduleDefinition{
					Name: definition.Name, Schedule: definition.Schedule, Timezone: definition.Timezone,
					CatchupPolicy: definition.CatchupPolicy, Enabled: &enabled,
					Task: workhorse.ScheduledTask{
						Type: definition.Task.Type, Payload: definition.Task.Payload, Queue: definition.Task.Queue,
						Priority: definition.Task.Priority, ConcurrencyKey: definition.Task.ConcurrencyKey,
						MaxAttempts: definition.Task.MaxAttempts, RetryPolicy: definition.Task.RetryPolicy,
					},
				}
			}

			err := queue.SyncSchedules(
				context.Background(),
				fixture.Namespace,
				definitions,
				workhorse.SyncSchedulesOptions{Prune: fixture.Prune},
			)
			if err != nil {
				t.Fatal(err)
			}
			if len(executor.calls) != 2+len(taskTypes) {
				t.Fatalf("expected compatibility, %d contract, and schedule calls, received %d", len(taskTypes), len(executor.calls))
			}
			write := executor.calls[len(executor.calls)-1]
			if write.arguments[0] != fixture.Namespace || write.arguments[2] != fixture.Prune {
				t.Fatalf("unexpected schedule arguments: %#v", write.arguments)
			}
			var actual any
			if err := decodeJSON(write.arguments[1].([]byte), &actual); err != nil {
				t.Fatal(err)
			}
			actual, err = normalizeProtocolValue(actual)
			if err != nil {
				t.Fatal(err)
			}
			if err := matchFixtureValue(fixture.Postgres, actual, map[string]any{}, fixture.ID); err != nil {
				t.Fatal(err)
			}
			executed[fixture.ID] = struct{}{}
		})
	}
	defined := make([]string, len(fixtures))
	for index, fixture := range fixtures {
		defined[index] = fixture.ID
	}
	manifest := readFixture[protocolFixtureManifest](t, "manifest.json")
	if err := verifyNamedFixtureCoverage(manifest, "schedules", defined, executed); err != nil {
		t.Fatal(err)
	}
}

func goOptions(t *testing.T, input map[string]any) workhorse.EnqueueOptions {
	t.Helper()
	options := workhorse.EnqueueOptions{}
	for name, value := range input {
		switch name {
		case "queue":
			options.Queue = value.(string)
		case "priority":
			options.Priority = fixtureInteger(t, value)
		case "concurrencyKey":
			options.ConcurrencyKey = value.(string)
		case "budget":
			options.Budget = value.(string)
		case "budgetCost":
			options.BudgetCost = new(fixtureInteger(t, value))
		case "handlerVersion":
			options.HandlerVersion = new(value.(string))
		case "runAt":
			parsed, err := time.Parse(time.RFC3339Nano, value.(string))
			if err != nil {
				t.Fatal(err)
			}
			options.RunAt = &parsed
		case "deadline":
			parsed, err := time.Parse(time.RFC3339Nano, value.(string))
			if err != nil {
				t.Fatal(err)
			}
			options.Deadline = &parsed
		case "executionTimeoutMs":
			options.ExecutionTimeoutMS = fixtureInteger(t, value)
		case "maxAttempts":
			options.MaxAttempts = fixtureInteger(t, value)
		case "retryPolicy":
			options.RetryPolicy = value.(map[string]any)
		case "tags":
			for _, tag := range value.([]any) {
				options.Tags = append(options.Tags, tag.(string))
			}
		case "idempotency":
			mode := value.(map[string]any)
			options.Idempotency = &workhorse.Idempotency{
				Key: mode["key"].(string), Scope: mode["scope"].(string), TTLMS: fixtureInteger(t, mode["ttlMs"]),
			}
		case "debounce":
			mode := value.(map[string]any)
			options.Debounce = &workhorse.Debounce{
				Key: mode["key"].(string), Scope: mode["scope"].(string),
				WindowMS: fixtureInteger(t, mode["windowMs"]), Schedule: workhorse.DebounceSchedule(mode["schedule"].(string)),
			}
		case "throttle":
			mode := value.(map[string]any)
			options.Throttle = &workhorse.Throttle{
				Key: mode["key"].(string), Scope: mode["scope"].(string), WindowMS: fixtureInteger(t, mode["windowMs"]),
			}
		case "dependencies":
			dependency := value.(map[string]any)
			options.Dependencies = &workhorse.Dependencies{}
			for _, taskID := range dependency["prerequisiteTaskIds"].([]any) {
				options.Dependencies.PrerequisiteTaskIDs = append(options.Dependencies.PrerequisiteTaskIDs, taskID.(string))
			}
			options.Dependencies.OnSuccess = workhorse.DependencyTerminalPolicy(dependency["onSuccess"].(string))
			options.Dependencies.OnFailure = workhorse.DependencyTerminalPolicy(dependency["onFailure"].(string))
			options.Dependencies.OnCancellation = workhorse.DependencyTerminalPolicy(dependency["onCancellation"].(string))
		default:
			t.Fatalf("request fixture option %q has no Go mapping", name)
		}
	}
	return options
}

func TestQueueSerializesDelayedAndDurableOptions(t *testing.T) {
	runAt := time.Date(2026, time.August, 22, 1, 2, 3, 456_789_000, time.FixedZone("EDT", -4*60*60))
	deadline := runAt.Add(2 * time.Hour)
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{
			{"ordinal": int32(1), "task_id": "delayed", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(2), "task_id": "debounced", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(3), "task_id": "throttled", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(4), "task_id": "dependent", "outcome": "accepted", "reason": nil},
		},
	}}
	queue := workhorse.NewQueue(executor, "default")

	_, err := queue.EnqueueManyWithResults(context.Background(), []workhorse.EnqueueRequest{
		{
			Type: "delayed", Payload: nil,
			Options: workhorse.EnqueueOptions{
				Queue: "scheduled", RunAt: &runAt, Deadline: &deadline, ExecutionTimeoutMS: 1500,
			},
		},
		{
			Type: "debounced", Payload: nil,
			Options: workhorse.EnqueueOptions{Debounce: &workhorse.Debounce{
				Key: "typing", WindowMS: 1000, Schedule: workhorse.DebounceReset,
			}},
		},
		{
			Type: "throttled", Payload: nil,
			Options: workhorse.EnqueueOptions{Throttle: &workhorse.Throttle{Key: "rate", WindowMS: 2000}},
		},
		{
			Type: "dependent", Payload: nil,
			Options: workhorse.EnqueueOptions{Dependencies: &workhorse.Dependencies{
				PrerequisiteTaskIDs: []string{"second", "first"},
				OnSuccess:           workhorse.DependencyRelease, OnFailure: workhorse.DependencyCancel,
				OnCancellation: workhorse.DependencyFail,
			}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var request []map[string]any
	if err := decodeJSON(executor.calls[1].arguments[0].([]byte), &request); err != nil {
		t.Fatal(err)
	}
	if request[0]["queue"] != "scheduled" || request[0]["runAt"] != "2026-08-22T05:02:03.456Z" ||
		request[0]["deadline"] != "2026-08-22T07:02:03.456Z" || request[0]["executionTimeoutMs"] != json.Number("1500") {
		t.Fatalf("delayed options were not serialized canonically: %#v", request[0])
	}
	if _, present := request[1]["runAt"]; present || request[1]["debounce"] == nil {
		t.Fatalf("debounce must omit runAt and carry its keyed window: %#v", request[1])
	}
	if _, present := request[2]["runAt"]; present || request[2]["throttle"] == nil {
		t.Fatalf("throttle must omit runAt and carry its keyed window: %#v", request[2])
	}
	dependencies := request[3]["dependencies"].(map[string]any)
	if fmt.Sprint(dependencies["prerequisiteTaskIds"]) != "[first second]" ||
		dependencies["onSuccess"] != "release" || dependencies["onFailure"] != "cancel" ||
		dependencies["onCancellation"] != "fail" {
		t.Fatalf("dependencies were not serialized canonically: %#v", dependencies)
	}
}

func fixtureInteger(t *testing.T, value any) int {
	t.Helper()
	parsed, err := strconv.Atoi(fmt.Sprint(value))
	if err != nil {
		t.Fatalf("fixture value %v is not an integer: %v", value, err)
	}
	return parsed
}

func TestQueueSendsOnlyBudgetCostsAboveOne(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{
			{"ordinal": int32(1), "task_id": "default", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(2), "task_id": "one", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(3), "task_id": "debounced", "outcome": "replaced", "reason": nil},
			{"ordinal": int32(4), "task_id": "throttled", "outcome": "accepted", "reason": nil},
		},
	}}
	queue := workhorse.NewQueue(executor, "default")
	requests := make([]workhorse.EnqueueRequest, 4)
	for index, cost := range []*int{nil, new(1), new(2), new(1_000_000)} {
		requests[index] = workhorse.EnqueueRequest{
			Type: "task", Options: workhorse.EnqueueOptions{Budget: "vendor", BudgetCost: cost},
		}
	}
	requests[2].Options.Debounce = &workhorse.Debounce{Key: "debounce", WindowMS: 1000, Schedule: workhorse.DebounceReset}
	requests[3].Options.Throttle = &workhorse.Throttle{Key: "throttle", WindowMS: 1000}
	if _, err := queue.EnqueueMany(context.Background(), requests); err != nil {
		t.Fatal(err)
	}
	var batch []map[string]json.RawMessage
	if err := json.Unmarshal(executor.calls[1].arguments[0].([]byte), &batch); err != nil {
		t.Fatal(err)
	}
	for index, want := range []string{"", "", "2", "1000000"} {
		if got := string(batch[index]["budgetCost"]); got != want {
			t.Fatalf("request %d: budgetCost = %q, want %q", index, got, want)
		}
	}
}

func TestQueueRejectsInvalidOptionCombinationsBeforeQuery(t *testing.T) {
	now := time.Now()
	tooManyDependencies := make([]string, workhorse.MaxTaskDependencies+1)
	for index := range tooManyDependencies {
		tooManyDependencies[index] = fmt.Sprintf("task-%d", index)
	}
	tests := []struct {
		name    string
		options workhorse.EnqueueOptions
	}{
		{
			name: "multiple keyed modes",
			options: workhorse.EnqueueOptions{
				Idempotency: &workhorse.Idempotency{Key: "same"},
				Throttle:    &workhorse.Throttle{Key: "same", WindowMS: 1},
			},
		},
		{name: "priority below range", options: workhorse.EnqueueOptions{Priority: -101}},
		{name: "priority above range", options: workhorse.EnqueueOptions{Priority: 101}},
		{name: "zero cost without budget", options: workhorse.EnqueueOptions{BudgetCost: new(0)}},
		{name: "unit cost without budget", options: workhorse.EnqueueOptions{BudgetCost: new(1)}},
		{name: "higher cost without budget", options: workhorse.EnqueueOptions{BudgetCost: new(2)}},
		{name: "negative cost", options: workhorse.EnqueueOptions{Budget: "vendor", BudgetCost: new(-1)}},
		{name: "zero cost", options: workhorse.EnqueueOptions{Budget: "vendor", BudgetCost: new(0)}},
		{name: "cost above range", options: workhorse.EnqueueOptions{Budget: "vendor", BudgetCost: new(1_000_001)}},
		{name: "cancel with parent", options: workhorse.EnqueueOptions{CancelWithParent: true}},
		{name: "negative max attempts", options: workhorse.EnqueueOptions{MaxAttempts: -1}},
		{name: "max attempts above range", options: workhorse.EnqueueOptions{MaxAttempts: 101}},
		{
			name:    "debounce with run at",
			options: workhorse.EnqueueOptions{RunAt: &now, Debounce: &workhorse.Debounce{Key: "same", WindowMS: 1}},
		},
		{
			name: "throttle with dependencies",
			options: workhorse.EnqueueOptions{
				Throttle: &workhorse.Throttle{Key: "same", WindowMS: 1},
				Dependencies: &workhorse.Dependencies{
					PrerequisiteTaskIDs: []string{"00000000-0000-4000-8000-000000000001"},
				},
			},
		},
		{name: "empty dependencies", options: workhorse.EnqueueOptions{Dependencies: &workhorse.Dependencies{}}},
		{
			name: "duplicate dependencies",
			options: workhorse.EnqueueOptions{Dependencies: &workhorse.Dependencies{
				PrerequisiteTaskIDs: []string{"same", "same"},
			}},
		},
		{
			name: "too many dependencies",
			options: workhorse.EnqueueOptions{Dependencies: &workhorse.Dependencies{
				PrerequisiteTaskIDs: tooManyDependencies,
			}},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			executor := &queueExecutor{}
			queue := workhorse.NewQueue(executor, "default")
			_, err := queue.Enqueue(context.Background(), "email.send", nil, test.options)
			if !errors.Is(err, workhorse.ErrInvalidEnqueueOptions) {
				t.Fatalf("expected invalid options error, received %v", err)
			}
			if test.options.BudgetCost != nil && test.options.Budget == "" && !strings.Contains(err.Error(), "requires a named budget") {
				t.Fatalf("expected missing budget error, received %v", err)
			}
			if len(executor.calls) != 0 {
				t.Fatalf("invalid options queried PostgreSQL: %s", fmt.Sprint(executor.calls))
			}
		})
	}
}

func TestQueueRejectsAScheduleMaxAttemptsOutsideRangeBeforeQuery(t *testing.T) {
	for _, maxAttempts := range []int{-1, 101} {
		executor := &queueExecutor{}
		queue := workhorse.NewQueue(executor, "default")
		err := queue.SyncSchedules(context.Background(), "attempts", []workhorse.ScheduleDefinition{{
			Name: "refused", Schedule: "0 0 * * *",
			Task: workhorse.ScheduledTask{Type: "attempts", MaxAttempts: maxAttempts},
		}})
		if !errors.Is(err, workhorse.ErrInvalidScheduleDefinition) {
			t.Fatalf("expected invalid schedule definition for %d, received %v", maxAttempts, err)
		}
		if len(executor.calls) != 0 {
			t.Fatalf("invalid schedule queried PostgreSQL: %s", fmt.Sprint(executor.calls))
		}
	}
}

func TestQueuePlacesResultsByValidatedOrdinal(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{
			{"ordinal": int32(2), "task_id": "second", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(1), "task_id": "first", "outcome": "accepted", "reason": nil},
		},
	}}
	queue := workhorse.NewQueue(executor, "default")

	results, err := queue.EnqueueManyWithResults(context.Background(), []workhorse.EnqueueRequest{
		{Type: "email.send", Payload: nil},
		{Type: "email.send", Payload: nil},
	})
	if err != nil {
		t.Fatal(err)
	}
	if results[0].TaskID != "first" || results[1].TaskID != "second" {
		t.Fatalf("results do not follow request ordinals: %#v", results)
	}
}

func TestQueueRejectsIncompleteOrdinalResults(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{
		{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}},
		{},
	}}
	queue := workhorse.NewQueue(executor, "default")

	_, err := queue.Enqueue(context.Background(), "email.send", nil)
	if !errors.Is(err, workhorse.ErrInvalidEnqueueResult) {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestQueueRefusesIncompatibleSchemaBeforeMutation(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{{{"kind": "schema", "version": int64(0)}}}}
	queue := workhorse.NewQueue(executor, "default")

	_, err := queue.Enqueue(context.Background(), "email.send", map[string]any{"message": "hello"})
	var compatibilityError *workhorse.CompatibilityError
	if !errors.As(err, &compatibilityError) || compatibilityError.Code != workhorse.SchemaTooOld {
		t.Fatalf("unexpected error: %v", err)
	}
	if !errors.Is(err, &workhorse.CompatibilityError{Code: workhorse.SchemaTooOld}) {
		t.Fatalf("compatibility error does not match by code: %v", err)
	}
	if len(executor.calls) != 1 {
		t.Fatalf("expected only compatibility query, received %d calls", len(executor.calls))
	}
}

func TestQueueTranslatesStructuredPostgreSQLErrors(t *testing.T) {
	tests := []struct {
		name     string
		code     string
		detail   string
		sentinel error
		assert   func(*testing.T, error)
	}{
		{
			name:     "idempotency conflict",
			code:     "P1001",
			detail:   `{"ordinal":2,"conflictingFields":["payload"]}`,
			sentinel: workhorse.ErrEnqueueIdempotencyConflict,
			assert: func(t *testing.T, err error) {
				var conflict *workhorse.EnqueueIdempotencyConflictError
				if !errors.As(err, &conflict) || conflict.Details.Ordinal != 2 {
					t.Fatalf("structured details were not preserved: %#v", conflict)
				}
			},
		},
		{
			name:     "dependency cycle",
			code:     "P1003",
			detail:   `{"dependentTaskId":"dependent","prerequisiteTaskId":"prerequisite","cycleTaskIds":["dependent","prerequisite"],"truncated":false}`,
			sentinel: workhorse.ErrDependencyCycle,
			assert: func(t *testing.T, err error) {
				var cycle *workhorse.DependencyCycleError
				if !errors.As(err, &cycle) || cycle.Details.PrerequisiteTaskID != "prerequisite" {
					t.Fatalf("structured details were not preserved: %#v", cycle)
				}
			},
		},
		{
			name:     "dependency limit",
			code:     "P1005",
			detail:   `{"taskId":"limited","limit":"dependents","max":100}`,
			sentinel: workhorse.ErrDependencyLimitExceeded,
			assert: func(t *testing.T, err error) {
				var limit *workhorse.DependencyLimitExceededError
				if !errors.As(err, &limit) || limit.Details.Limit != workhorse.DependencyDependents {
					t.Fatalf("structured details were not preserved: %#v", limit)
				}
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			executor := &queueExecutor{
				responses: [][]workhorse.Row{{{"kind": "schema", "version": int64(testSchemaVersion)}, {"kind": "protocol", "version": int64(workhorse.ProtocolVersion)}}},
				errors:    []error{nil, &pgconn.PgError{Code: test.code, Detail: test.detail}},
			}
			queue := workhorse.NewQueue(executor, "default")

			_, err := queue.Enqueue(
				context.Background(),
				"email.send",
				map[string]any{"message": "hello"},
			)
			if !errors.Is(err, test.sentinel) {
				t.Fatalf("unexpected error: %v", err)
			}
			test.assert(t, err)
		})
	}
}

func TestQueueEmptyBatchDoesNotQueryPostgreSQL(t *testing.T) {
	executor := &queueExecutor{}
	queue := workhorse.NewQueue(executor, "default")

	taskIDs, err := queue.EnqueueMany(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(taskIDs) != 0 || len(executor.calls) != 0 {
		t.Fatalf("unexpected empty batch result: ids=%#v calls=%#v", taskIDs, executor.calls)
	}
}

func TestQueueRejectsBatchAboveSharedLimitBeforeQuery(t *testing.T) {
	executor := &queueExecutor{}
	queue := workhorse.NewQueue(executor, "default")
	requests := make([]workhorse.EnqueueRequest, workhorse.MaxEnqueueBatchSize+1)

	_, err := queue.EnqueueMany(context.Background(), requests)
	if !errors.Is(err, workhorse.ErrEnqueueBatchTooLarge) {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(executor.calls) != 0 {
		t.Fatalf("oversized batch queried PostgreSQL: %#v", executor.calls)
	}
}

func TestQueueLeavesTransactionCommitAndRollbackWithCaller(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "queue-transaction")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	transaction, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(transaction), "transactions")
	taskID, err := queue.Enqueue(ctx, "email.send", map[string]any{"message": "commit"})
	if err != nil {
		t.Fatal(err)
	}
	assertTaskCount(t, pool, taskID, 0)
	if err := transaction.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	assertTaskCount(t, pool, taskID, 1)

	transaction, err = pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	queue = workhorse.NewQueue(workhorse.NewPGXExecutor(transaction), "transactions")
	rolledBackID, err := queue.Enqueue(ctx, "email.send", map[string]any{"message": "rollback"})
	if err != nil {
		t.Fatal(err)
	}
	if err := transaction.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	assertTaskCount(t, pool, rolledBackID, 0)
}

func TestQueueSynchronizesSchedulesInsideCallerTransaction(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "queue-schedules")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	transaction, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(transaction), "scheduled")
	enabled := true
	definitions := []workhorse.ScheduleDefinition{
		{Name: "daily", Schedule: "0 6 * * *", Task: workhorse.ScheduledTask{Type: "report", Payload: nil}},
		{Name: "cleanup", Schedule: "0 2 * * 0", Enabled: &enabled, Task: workhorse.ScheduledTask{Type: "cleanup", Payload: nil}},
	}
	if err := queue.SyncSchedules(ctx, "go-integration", definitions); err != nil {
		t.Fatal(err)
	}
	assertScheduleCount(t, pool, "go-integration", 0)
	if err := transaction.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	assertScheduleCount(t, pool, "go-integration", 2)

	queue = workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "scheduled")
	if err := queue.SyncSchedules(ctx, "go-integration", definitions); err != nil {
		t.Fatal(err)
	}
	if err := queue.SyncSchedules(ctx, "go-integration", definitions[:1]); err != nil {
		t.Fatal(err)
	}
	if err := queue.SyncSchedules(ctx, "go-integration", definitions[:1]); err != nil {
		t.Fatal(err)
	}
	rows, err := pool.Query(
		ctx,
		"SELECT schedule_name, configured_enabled, revision FROM workhorse.schedule_definition WHERE namespace = $1 ORDER BY schedule_name",
		"go-integration",
	)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	type scheduleState struct {
		name     string
		enabled  bool
		revision int64
	}
	var states []scheduleState
	for rows.Next() {
		var state scheduleState
		if err := rows.Scan(&state.name, &state.enabled, &state.revision); err != nil {
			t.Fatal(err)
		}
		states = append(states, state)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(states) != 2 || states[0] != (scheduleState{name: "cleanup", enabled: false, revision: 2}) ||
		states[1] != (scheduleState{name: "daily", enabled: true, revision: 1}) {
		t.Fatalf("unexpected synchronized schedule state: %#v", states)
	}
}

func TestDatabaseSQLQueueUsesCallerOwnedTransaction(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "queue-database-sql")
	database, err := sql.Open("pgx", databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	transaction, err := database.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	queue := workhorse.NewQueue(workhorse.NewSQLExecutor(transaction), "transactions")
	taskID, err := queue.Enqueue(ctx, "email.send", map[string]any{"message": "commit"})
	if err != nil {
		t.Fatal(err)
	}
	assertTaskCount(t, pool, taskID, 0)
	if err := transaction.Commit(); err != nil {
		t.Fatal(err)
	}
	assertTaskCount(t, pool, taskID, 1)
}

func TestQueueBatchFailureIsAtomic(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "queue-atomic-batch")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "atomic-batch")

	_, err = queue.EnqueueMany(ctx, []workhorse.EnqueueRequest{
		{Type: "email.send", Payload: map[string]any{"message": "valid"}},
		{Type: "", Payload: map[string]any{"message": "invalid"}},
	})
	if err == nil {
		t.Fatal("expected PostgreSQL to reject the invalid batch")
	}
	var count int
	if err := pool.QueryRow(
		ctx,
		"SELECT count(*)::integer FROM workhorse.task WHERE queue_name = $1",
		"atomic-batch",
	).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("failed batch inserted %d tasks", count)
	}
}

func TestQueueReturnsCanonicalKeyedAndDependencyOutcomes(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "queue-option-outcomes")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "option-outcomes")

	prerequisite, err := queue.Enqueue(ctx, "prerequisite", nil)
	if err != nil {
		t.Fatal(err)
	}
	idempotency := workhorse.EnqueueOptions{Idempotency: &workhorse.Idempotency{Key: "same"}}
	first, err := queue.EnqueueWithResult(ctx, "idempotent", nil, idempotency)
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := queue.EnqueueWithResult(ctx, "idempotent", nil, idempotency)
	if err != nil {
		t.Fatal(err)
	}
	debounce := workhorse.EnqueueOptions{Debounce: &workhorse.Debounce{
		Key: "typing", WindowMS: 1000, Schedule: workhorse.DebounceReset,
	}}
	debounced, err := queue.EnqueueWithResult(ctx, "debounce", nil, debounce)
	if err != nil {
		t.Fatal(err)
	}
	replaced, err := queue.EnqueueWithResult(ctx, "debounce", nil, debounce)
	if err != nil {
		t.Fatal(err)
	}
	throttle := workhorse.EnqueueOptions{Throttle: &workhorse.Throttle{Key: "rate", WindowMS: 1000}}
	throttled, err := queue.EnqueueWithResult(ctx, "throttle", nil, throttle)
	if err != nil {
		t.Fatal(err)
	}
	coalesced, err := queue.EnqueueWithResult(ctx, "throttle", nil, throttle)
	if err != nil {
		t.Fatal(err)
	}
	dependent, err := queue.EnqueueWithResult(ctx, "dependent", nil, workhorse.EnqueueOptions{
		Dependencies: &workhorse.Dependencies{
			PrerequisiteTaskIDs: []string{prerequisite},
			OnSuccess:           workhorse.DependencyRelease, OnFailure: workhorse.DependencyCancel,
			OnCancellation: workhorse.DependencyFail,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	if first.Outcome != workhorse.EnqueueAccepted || replayed.Outcome != workhorse.EnqueueReplayed ||
		debounced.Outcome != workhorse.EnqueueAccepted || replaced.Outcome != workhorse.EnqueueReplaced ||
		throttled.Outcome != workhorse.EnqueueAccepted || coalesced.Outcome != workhorse.EnqueueCoalesced ||
		dependent.Outcome != workhorse.EnqueueAccepted {
		t.Fatalf(
			"unexpected outcomes: %s %s %s %s %s %s %s",
			first.Outcome, replayed.Outcome, debounced.Outcome, replaced.Outcome,
			throttled.Outcome, coalesced.Outcome, dependent.Outcome,
		)
	}
}

func assertTaskCount(t *testing.T, pool *pgxpool.Pool, taskID string, want int) {
	t.Helper()
	var count int
	if err := pool.QueryRow(
		context.Background(),
		"SELECT count(*)::integer FROM workhorse.task WHERE id = $1::uuid",
		taskID,
	).Scan(&count); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal(err)
	}
	if count != want {
		t.Fatalf("task %s count: expected %d, received %d", taskID, want, count)
	}
}

func assertScheduleCount(t *testing.T, pool *pgxpool.Pool, namespace string, want int) {
	t.Helper()
	var count int
	if err := pool.QueryRow(
		context.Background(),
		"SELECT count(*)::integer FROM workhorse.schedule_definition WHERE namespace = $1",
		namespace,
	).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != want {
		t.Fatalf("schedule count: expected %d, received %d", want, count)
	}
}

func TestQueueLooksEachContractedTaskTypeUpOncePerBatch(t *testing.T) {
	compatibility := []workhorse.Row{
		{"kind": "schema", "version": int64(testSchemaVersion)},
		{"kind": "protocol", "version": int64(workhorse.ProtocolVersion)},
	}
	definition := workhorse.Row{
		"version": "v1",
		"schema": map[string]any{
			"payload": map[string]any{"type": "object", "required": []any{"name"}},
			"result":  true,
		},
		"payload_max_bytes":   int32(2048),
		"result_max_bytes":    int32(4096),
		"payload_redact_keys": []string{"secret"},
		"result_redact_keys":  []string{},
	}
	// The queue caches the compatibility answer, so SyncContracts reads it for both calls.
	executor := &queueExecutor{responses: [][]workhorse.Row{
		compatibility,
		{},
		{definition},
		{},
		{
			{"ordinal": int32(1), "task_id": "first", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(2), "task_id": "second", "outcome": "accepted", "reason": nil},
			{"ordinal": int32(3), "task_id": "third", "outcome": "accepted", "reason": nil},
		},
	}}
	queue := workhorse.NewQueue(executor, "go-contract")
	ctx := context.Background()
	err := queue.SyncContracts(ctx, map[string]workhorse.TaskTypeContracts{
		"email.send": {CurrentVersion: "v1", Versions: map[string]workhorse.TaskContractVersion{"v1": {}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	results, err := queue.EnqueueManyWithResults(ctx, []workhorse.EnqueueRequest{
		{Type: "email.send", Payload: map[string]any{"name": "one"}},
		{Type: "email.send", Payload: map[string]any{"name": "two"}},
		{Type: "audit.log", Payload: map[string]any{}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 3 {
		t.Fatalf("expected three results, received %d", len(results))
	}
	lookups := 0
	for _, call := range executor.calls {
		if strings.Contains(call.statement, "get_contract_definition_v1") {
			lookups++
		}
	}
	if lookups != 2 {
		t.Fatalf("expected one contract lookup per distinct task type, recorded %d", lookups)
	}
	if len(executor.calls) != 5 {
		t.Fatalf("expected five statements, recorded %d", len(executor.calls))
	}
	var request []map[string]any
	encoded, ok := executor.calls[4].arguments[0].([]byte)
	if !ok {
		t.Fatalf("enqueue argument is %T, expected []byte", executor.calls[4].arguments[0])
	}
	if err := json.Unmarshal(encoded, &request); err != nil {
		t.Fatal(err)
	}
	if request[0]["contractVersion"] != "v1" || request[1]["contractVersion"] != "v1" ||
		request[0]["payloadMaxBytes"] != float64(2048) || request[0]["resultMaxBytes"] != float64(4096) {
		t.Fatalf("contracted requests were not stamped: %#v", request[:2])
	}
	if keys, _ := request[0]["sensitivePayloadKeys"].([]any); len(keys) != 1 || keys[0] != "secret" {
		t.Fatalf("sensitive payload keys were not carried: %#v", request[0]["sensitivePayloadKeys"])
	}
	if request[2]["contractVersion"] != nil || request[2]["payloadMaxBytes"] != float64(1048576) {
		t.Fatalf("uncontracted request was altered: %#v", request[2])
	}

	before := len(executor.calls)
	executor.responses = append(executor.responses, []workhorse.Row{definition})
	_, err = queue.EnqueueManyWithResults(ctx, []workhorse.EnqueueRequest{
		{Type: "email.send", Payload: map[string]any{"missing": "name"}},
	})
	var validation *workhorse.TaskContractValidationError
	if !errors.As(err, &validation) || validation.Kind != "payload" || validation.Version != "v1" {
		t.Fatalf("expected payload validation error, received %v", err)
	}
	reload := executor.calls[before:]
	if len(reload) != 1 || !strings.Contains(reload[0].statement, "get_contract_definition_v1") {
		t.Fatalf("expected one contract reload before the rejection and no enqueue, recorded %#v", reload)
	}
}
