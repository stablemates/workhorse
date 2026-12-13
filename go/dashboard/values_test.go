package dashboard

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	workhorse "github.com/stablemates/workhorse/go"
)

// Each projection carries timestamp-shaped strings an application or Workhorse wrote. SQL already
// formats dashboard metadata, so the backend must return these exactly as stored.
const storedValues = `{
	"value": {"at": "2026-09-30T09:00:00.123456-04:00", "window": ["2026-09-30T09:00:00Z", "1999-12-31T23:59:59.999999999+14:00"]},
	"details": {"run_at": "2026-09-30T09:00:00.5-04:00"}
}`

type storedValueExecutor struct{}

func TestTaskFeatureHintsPreserveLegacyTypes(t *testing.T) {
	for _, legacy := range []any{
		DashboardTaskRow{}, DashboardTaskDetail{}, TaskDetailOutput{},
		DashboardTaskDetailWithPermit{}, DashboardTaskDetailWithClaimBudget{},
	} {
		if _, added := reflect.TypeOf(legacy).FieldByName("FeatureHints"); added {
			t.Fatalf("a new field breaks positional literals of %T", legacy)
		}
	}
}

func TestTaskListsWithFeatureHints(t *testing.T) {
	data := []byte(`{"tasks":[
		{"id":"one","featureHints":{"queuePaused":false,"enqueueWindowMs":250,"debounceSchedule":"preserve"}},
		{"id":"two"}
	]}`)
	var page DashboardTasksPageWithFeatureHints
	var cursor DashboardTasksCursorPageWithFeatureHints
	if err := json.Unmarshal(data, &page); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &cursor); err != nil {
		t.Fatal(err)
	}
	for _, rows := range [][]DashboardTaskRowWithFeatureHints{page.Tasks, cursor.Tasks} {
		if len(rows) != 2 || rows[0].ID != "one" || rows[1].ID != "two" || rows[1].FeatureHints != nil {
			t.Fatalf("unexpected task rows: %+v", rows)
		}
		hints := rows[0].FeatureHints
		if hints == nil || hints.QueuePaused == nil || *hints.QueuePaused ||
			hints.EnqueueWindowMs == nil || *hints.EnqueueWindowMs != 250 ||
			hints.DebounceSchedule == nil || *hints.DebounceSchedule != "preserve" || hints.HasConcurrencyKey != nil {
			t.Fatalf("unexpected task row hints: %+v", hints)
		}
	}
}

func TestTaskDetailWithFeatureHints(t *testing.T) {
	data := []byte(`{
		"identity":{"id":"one"},
		"claimBudget":{"name":"provider","cost":3},
		"featureHints":{"permitName":"translate"}
	}`)
	var detail DashboardTaskDetailWithFeatureHints
	if err := json.Unmarshal(data, &detail); err != nil {
		t.Fatal(err)
	}
	if detail.Identity.ID != "one" || detail.ClaimBudget == nil || detail.ClaimBudget.Name != "provider" {
		t.Fatal("task detail lost the task identity or claim budget")
	}
	if hints := detail.FeatureHints; hints == nil || hints.PermitName == nil || *hints.PermitName != "translate" {
		t.Fatalf("unexpected task detail hints: %+v", hints)
	}
}

func TestTaskDetailWithClaimBudget(t *testing.T) {
	for _, legacy := range []any{DashboardTaskDetail{}, TaskDetailOutput{}, DashboardTaskDetailWithPermit{}} {
		if _, added := reflect.TypeOf(legacy).FieldByName("ClaimBudget"); added {
			t.Fatalf("a new field breaks positional literals of %T", legacy)
		}
	}
	decode := func(data string) DashboardTaskDetailWithClaimBudget {
		t.Helper()
		var detail DashboardTaskDetailWithClaimBudget
		if err := json.Unmarshal([]byte(data), &detail); err != nil {
			t.Fatal(err)
		}
		return detail
	}
	if decode(`{}`).ClaimBudget != nil {
		t.Fatal("an earlier schema has no claim budget data")
	}
	budget := decode(`{"claimBudget":{"name":"provider","cost":3}}`).ClaimBudget
	if budget == nil || budget.Name != "provider" || budget.Cost != 3 || budget.Current != nil {
		t.Fatalf("unexpected budget for a task that is not ready: %+v", budget)
	}
	ready := decode(`{"claimBudget":{"name":"provider","cost":3,"current":{
		"defined":true,"rateLimit":1,"rateIntervalMs":1000,"burst":3,"availableTokens":0,
		"cooldownUntil":null,"tokensReadyAt":"2026-12-12T10:00:00Z","maxActive":4,"atCapacity":false
	}}}`).ClaimBudget
	if ready == nil || ready.Current == nil {
		t.Fatal("missing current budget for a ready task")
	}
	current := ready.Current
	if !current.Defined || current.AvailableTokens == nil || *current.AvailableTokens != 0 ||
		current.CooldownUntil != nil || current.AtCapacity == nil || *current.AtCapacity {
		t.Fatalf("unexpected current budget: %+v", current)
	}
}

func TestTaskDetailWithPermit(t *testing.T) {
	data := []byte(`{"current":{"runtime":{"state":"scheduled","waitName":"permit:9","checkpointPermit":{"name":"translate","budget":"provider","cost":3,"denialCount":2,"wakeAt":"2026-12-12T10:00:00Z"}}}}`)
	var legacy TaskDetailOutput
	if err := json.Unmarshal(data, &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.Current.Runtime == nil || legacy.Current.Runtime.WaitName == nil || *legacy.Current.Runtime.WaitName != "permit:9" {
		t.Fatal("the legacy decoder lost the suspension marker")
	}
	var detail DashboardTaskDetailWithPermit
	if err := json.Unmarshal(data, &detail); err != nil {
		t.Fatal(err)
	}
	permit := detail.Current.Runtime.CheckpointPermit
	if permit == nil || permit.Name != "translate" || permit.Budget != "provider" || permit.Cost != 3 || permit.DenialCount != 2 || permit.WakeAt != "2026-12-12T10:00:00Z" {
		t.Fatalf("unexpected permit: %+v", permit)
	}
	var old DashboardTaskDetailWithPermit
	if err := json.Unmarshal([]byte(`{"current":{"runtime":{"state":"scheduled"}}}`), &old); err != nil {
		t.Fatal(err)
	}
	if old.Current.Runtime.CheckpointPermit != nil {
		t.Fatal("an earlier schema has no permit evidence")
	}
}

func (storedValueExecutor) Query(context.Context, string, ...any) ([]workhorse.Row, error) {
	return []workhorse.Row{{"result": []byte(storedValues)}}, nil
}

func TestDashboardReturnsStoredValuesUnchanged(t *testing.T) {
	// encoding/json decodes the expectation so it cannot share a rewrite with the decoder under test.
	var want any
	if err := json.Unmarshal([]byte(storedValues), &want); err != nil {
		t.Fatal(err)
	}
	service := &backend{executor: storedValueExecutor{}}
	reads := map[string]func(context.Context, any, string) (any, error){
		"taskValue":       service.taskValue,
		"checkpointValue": service.checkpointValue,
		"taskDetail":      service.taskDetail,
		"eventDetail":     service.eventDetail,
	}
	for name, read := range reads {
		got, err := read(context.Background(), map[string]any{}, "operator")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%s rewrote a stored value: got %v, want %v", name, got, want)
		}
	}
}
