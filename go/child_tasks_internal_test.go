package workhorse

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
)

type changingChildPayload struct{ calls int }

func (payload *changingChildPayload) MarshalJSON() ([]byte, error) {
	payload.calls++
	if payload.calls == 1 {
		return []byte(`{"amount":9007199254740993,"optional":null}`), nil
	}
	return []byte(`{"amount":2}`), nil
}

func TestNamedChildPayloadMatchesInFlightRequest(t *testing.T) {
	for _, mode := range []childJoinMode{"", childSettledModeValue, childAllSuccessModeValue} {
		t.Run(string(mode), func(t *testing.T) {
			handler := newDurableCallHandler(context.Background(), nil)
			var written, pending []byte
			handler.executor = permitQuery(func(_ context.Context, statement string, args ...any) ([]Row, error) {
				if !durableWriteStatements[statement] {
					return nil, nil
				}
				pending = handler.children[childCallKey{named: true}].request
				if statement == protocolStatementRegistry[createChildInStatementName] {
					written = args[4].([]byte)
				} else {
					written = args[3].([]byte)
				}
				return []Row{{"status": "created"}}, nil
			})
			payload := &changingChildPayload{}
			var calls atomic.Int32
			children := []ChildTaskRequest{
				{Name: "price", Type: "tool", Payload: payload},
				{Name: "check", Type: "tool", Payload: onceMarshaler{calls: &calls}},
				{Name: "empty", Type: "tool", Payload: nil},
			}
			var err error
			switch mode {
			case "":
				_, err = handler.RunChildIn("first", "price", "tool", payload)
			case childSettledModeValue:
				_, err = handler.RunChildrenIn("first", children)
			case childAllSuccessModeValue:
				_, err = handler.RunChildrenAllIn("first", children)
			}
			if !errors.Is(err, errChildSuspension) || payload.calls != 1 || !bytes.Equal(written, pending) {
				t.Fatalf("calls=%d err=%v pending=%s written=%s", payload.calls, err, pending, written)
			}
			if !bytes.Contains(written, []byte(`"payload":{"amount":9007199254740993,"optional":null}`)) {
				t.Fatalf("the original payload changed: %s", written)
			}
			if mode != "" && (calls.Load() != 1 || !bytes.Contains(written, []byte(`"payload":null`))) {
				t.Fatalf("second member calls=%d, written=%s", calls.Load(), written)
			}
			if children[0].Payload != payload || children[2].Payload != nil {
				t.Fatal("changed the caller's requests")
			}
		})
	}
}

func TestNamedChildOptionsCheckedBeforePayload(t *testing.T) {
	handler := newDurableCallHandler(context.Background(), nil)
	payload := &changingChildPayload{}
	invalid := EnqueueOptions{HandlerVersion: new("")}
	_, single := handler.RunChildIn("first", "price", "tool", payload, invalid)
	_, set := handler.RunChildrenIn("first", []ChildTaskRequest{
		{Name: "price", Type: "tool", Payload: payload},
		{Name: "check", Type: "tool", Options: invalid},
	})
	if !errors.Is(single, ErrInvalidEnqueueOptions) || !errors.Is(set, ErrInvalidEnqueueOptions) || payload.calls != 0 {
		t.Fatalf("single=%v set=%v calls=%d", single, set, payload.calls)
	}
}

func TestChildBudgetCostPreservesRequestOnReplay(t *testing.T) {
	handler := &HandlerContext{Task: ClaimedTask{Queue: "parent"}}
	contracts := childContracts{{taskType: "invoice.create"}: nil}
	for _, versions := range []childVersions{nil, {"invoice": {queue: "stored"}}} {
		request := func(cost *int, want string) string {
			t.Helper()
			options := EnqueueOptions{Budget: "vendor", BudgetCost: cost}
			input, err := handler.serializeChildRequest("invoice", "invoice.create", nil, options, versions, contracts)
			if err != nil {
				t.Fatal(err)
			}
			encoded, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			var document map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &document); err != nil {
				t.Fatal(err)
			}
			if got := string(document["budgetCost"]); got != want {
				t.Fatalf("budgetCost = %q, want %q", got, want)
			}
			if _, found := document["handlerVersion"]; found {
				t.Fatal("child request included an absent handler version")
			}
			return string(encoded)
		}
		if request(new(1), "") != request(nil, "") {
			t.Fatal("a cost of one changed the child request")
		}
		request(new(2), "2")
	}
	if err := validateChildOptions(EnqueueOptions{Budget: "vendor", BudgetCost: new(0)}); !errors.Is(err, ErrInvalidEnqueueOptions) {
		t.Fatalf("expected invalid budget cost, got %v", err)
	}
}

func TestNamedChildJoinValidationBeforeContractLookup(t *testing.T) {
	handler := newDurableCallHandler(context.Background(), nil)
	children := []ChildTaskRequest{{Name: "calculate", Type: "tool"}}
	for _, name := range []string{"", "a\x00b", "\xff", strings.Repeat("界", 201)} {
		_, single := handler.RunChildIn(name, "calculate", "tool", nil)
		_, settled := handler.RunChildrenIn(name, children)
		_, all := handler.RunChildrenAllIn(name, children)
		for _, err := range []error{single, settled, all} {
			if err == nil || !strings.Contains(err.Error(), "child join name") {
				t.Fatalf("join name %q: %v", name, err)
			}
		}
	}
	name := strings.Repeat("界", 200)
	_, settled := handler.RunChildrenIn(name, nil)
	_, all := handler.RunChildrenAllIn(name, nil)
	for _, err := range []error{settled, all} {
		if err == nil || err.Error() != emptyChildJoinMessage {
			t.Fatalf("empty named join: %v", err)
		}
	}
}

func TestNamedChildJoinHandlerVersion(t *testing.T) {
	handler := newDurableCallHandler(context.Background(), nil)
	version := strings.Repeat("é", 128)
	for _, invalid := range []string{"", "a\x00b", "\xff", version + "a"} {
		options := EnqueueOptions{HandlerVersion: &invalid}
		children := []ChildTaskRequest{{Name: "calculate", Type: "tool", Options: options}}
		_, single := handler.RunChildIn("first", "calculate", "tool", nil, options)
		_, settled := handler.RunChildrenIn("first", children)
		_, all := handler.RunChildrenAllIn("first", children)
		for _, err := range []error{single, settled, all} {
			if !errors.Is(err, ErrInvalidEnqueueOptions) {
				t.Fatalf("version %q: %v", invalid, err)
			}
		}
	}
	options := EnqueueOptions{HandlerVersion: &version}
	if err := validateNamedChildOptions(options); err != nil {
		t.Fatal(err)
	}
	children := []ChildTaskRequest{{Name: "calculate", Type: "tool", Options: options}}
	_, single := handler.RunChild("calculate", "tool", nil, options)
	_, settled := handler.RunChildren(children)
	_, all := handler.RunChildrenAll(children)
	for _, err := range []error{single, settled, all} {
		if !errors.Is(err, ErrInvalidEnqueueOptions) {
			t.Fatalf("legacy child with a handler version: %v", err)
		}
	}
}

func TestOrderedChildResultsDecodesRawAndPreDecodedChildren(t *testing.T) {
	raw := []byte(`[{"name":"a","result":{"ok":true},"outcome":{"status":"succeeded","result":{"ok":true}}},` +
		`{"name":"b","result":null,"outcome":{"status":"failed","error":{"message":"boom"}}},` +
		`{"name":"c","result":null,"outcome":{"status":"canceled","error":null}}]`)
	decoded := []any{
		map[string]any{"name": "a", "result": map[string]any{"ok": true}, "outcome": map[string]any{"status": "succeeded", "result": map[string]any{"ok": true}}},
		map[string]any{"name": "b", "result": nil, "outcome": map[string]any{"status": "failed", "error": map[string]any{"message": "boom"}}},
		map[string]any{"name": "c", "result": nil, "outcome": map[string]any{"status": "canceled", "error": nil}},
	}
	for label, value := range map[string]any{"bytes": raw, "string": string(raw), "decoded": decoded} {
		settled, err := orderedChildResults(value, childSettledModeValue)
		if err != nil {
			t.Fatalf("%s: %v", label, err)
		}
		results := settled.([]ChildResult)
		if len(results) != 3 || results[0].Name != "a" || results[1].Name != "b" || results[2].Name != "c" {
			t.Fatalf("%s: unexpected names: %#v", label, results)
		}
		if _, ok := results[0].Outcome.(ChildSucceeded); !ok {
			t.Fatalf("%s: first outcome is %T", label, results[0].Outcome)
		}
		if failed, ok := results[1].Outcome.(ChildFailed); !ok || failed.Error.(map[string]any)["message"] != "boom" {
			t.Fatalf("%s: second outcome is %#v", label, results[1].Outcome)
		}
		if _, ok := results[2].Outcome.(ChildCanceled); !ok {
			t.Fatalf("%s: third outcome is %T", label, results[2].Outcome)
		}
		successes, err := orderedChildResults(value, childAllSuccessModeValue)
		if err != nil {
			t.Fatalf("%s: %v", label, err)
		}
		all := successes.([]ChildSuccessResult)
		if len(all) != 3 || all[0].Result.(map[string]any)["ok"] != true {
			t.Fatalf("%s: unexpected success results: %#v", label, all)
		}
	}
	for _, invalid := range []any{[]byte(`{"not":"a list"}`), []any{"x"}, 42, []any{map[string]any{"name": "d", "outcome": map[string]any{"status": "weird"}}}} {
		if _, err := orderedChildResults(invalid, childSettledModeValue); err == nil {
			t.Fatalf("expected %#v to be rejected", invalid)
		}
	}
}
