package dashboard

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	workhorse "github.com/stablemates/workhorse/go"
)

// healthExecutor answers the health read with a sentinel document and records every statement
// with its first argument, so a test can see what each procedure handed to PostgreSQL.
type healthExecutor struct {
	statements []string
	inputs     []string
}

func (executor *healthExecutor) Query(_ context.Context, statement string, arguments ...any) ([]workhorse.Row, error) {
	executor.statements = append(executor.statements, statement)
	if len(arguments) > 0 {
		executor.inputs = append(executor.inputs, arguments[0].(string))
	}
	if strings.Contains(statement, "queue_health_v1()") {
		return []workhorse.Row{{"result": `{"level":"healthy","pending_human_waits":42}`}}, nil
	}
	return []workhorse.Row{{"result": `{"ok":true}`}}, nil
}

func TestHumanWaitsAndTaskDetailShareOneHealthDocument(t *testing.T) {
	executor := &healthExecutor{}
	service := &backend{executor: executor}

	if _, err := service.humanWaits(context.Background(), nil, "operator"); err != nil {
		t.Fatal(err)
	}
	if _, err := service.taskDetail(context.Background(), map[string]any{"id": "task-1"}, "operator"); err != nil {
		t.Fatal(err)
	}

	healthReads := 0
	for _, statement := range executor.statements {
		if strings.Contains(statement, "queue_health_v1()") {
			healthReads++
		}
	}
	if healthReads != 1 {
		t.Fatalf("health document read %d times across two procedures, want 1", healthReads)
	}
	if len(executor.inputs) != 2 {
		t.Fatalf("procedure inputs = %d, want 2", len(executor.inputs))
	}
	for _, input := range executor.inputs {
		var decoded map[string]any
		if err := json.Unmarshal([]byte(input), &decoded); err != nil {
			t.Fatal(err)
		}
		health, ok := decoded["health"].(map[string]any)
		if !ok || health["pending_human_waits"] != float64(42) {
			t.Fatalf("procedure input carries no health document: %s", input)
		}
	}
}

// The queue, settings, and system reads pass the shared health document, as the TypeScript host
// does, and share one health read with each other read.
func TestQueuesSettingsAndSystemShareOneHealthDocument(t *testing.T) {
	executor := &healthExecutor{}
	service := &backend{executor: executor}
	if _, err := service.queues(context.Background(), nil, "operator"); err != nil {
		t.Fatal(err)
	}
	if _, err := service.settings(context.Background(), nil, "operator"); err != nil {
		t.Fatal(err)
	}
	if _, err := service.system(context.Background(), map[string]any{"window": "24h"}, "operator"); err != nil {
		t.Fatal(err)
	}
	healthReads := 0
	for _, statement := range executor.statements {
		if strings.Contains(statement, "queue_health_v1()") {
			healthReads++
		}
	}
	if healthReads != 1 || len(executor.inputs) != 3 {
		t.Fatalf("health reads = %d and inputs = %d, want 1 and 3", healthReads, len(executor.inputs))
	}
	for _, input := range executor.inputs {
		var decoded map[string]any
		if err := json.Unmarshal([]byte(input), &decoded); err != nil {
			t.Fatal(err)
		}
		health, ok := decoded["health"].(map[string]any)
		if !ok || health["pending_human_waits"] != float64(42) {
			t.Fatalf("procedure input carries no health document: %s", input)
		}
	}
	var system map[string]any
	_ = json.Unmarshal([]byte(executor.inputs[2]), &system)
	if system["window"] != "24h" {
		t.Fatalf("system input lost its window: %v", system)
	}
}

// rowsExecutor answers each statement with a fixed number of empty rows.
type rowsExecutor struct{ rows int }

func (executor rowsExecutor) Query(context.Context, string, ...any) ([]workhorse.Row, error) {
	return make([]workhorse.Row, executor.rows), nil
}

// A mutation that gets no row, or more than one, returns an error and does not panic.
func TestMutationsRefuseAnUnexpectedRowCount(t *testing.T) {
	for _, count := range []int{0, 2} {
		service := &backend{executor: rowsExecutor{rows: count}}
		input := func() map[string]any {
			return map[string]any{
				"id": "task", "name": "n", "payload": nil, "result": nil, "idempotencyKey": "k",
				"audit": map[string]any{"reason": "r", "requestId": "id"},
			}
		}
		for name, procedure := range map[string]Procedure{
			"runTaskNow": service.runTaskNow, "cancelTask": service.cancelTask,
			"signalTask": service.signalTask, "completeHumanWait": service.completeHumanWait,
		} {
			if _, err := procedure(context.Background(), input(), "operator"); err == nil ||
				!strings.Contains(err.Error(), "rows") {
				t.Fatalf("%s with %d rows returned %v", name, count, err)
			}
		}
	}
}
