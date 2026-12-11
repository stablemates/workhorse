package dashboard

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

// recordingHandler answers each named procedure with the input that it got.
func recordingHandler(t *testing.T, names ...string) (http.Handler, *[]any) {
	t.Helper()
	var inputs []any
	procedures := make(map[string]Procedure, len(names))
	for _, name := range names {
		procedures[name] = func(_ context.Context, input any, _ string) (any, error) {
			inputs = append(inputs, input)
			return map[string]any{"ok": true}, nil
		}
	}
	handler, err := newHandler(HandlerOptions{
		Executor: rejectingExecutor{},
		Authorize: func(*http.Request) Authorization {
			return Authorization{Principal: &Principal{Actor: "operator"}}
		},
		Procedures: procedures,
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	return handler, &inputs
}

type rpcAnswer struct {
	status int
	header http.Header
	json   map[string]any
}

func postRPC(t *testing.T, handler http.Handler, procedure string, body []byte) rpcAnswer {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, "https://example.test/workhorse/rpc/dashboard/"+procedure, bytes.NewReader(body))
	request.Header.Set("Origin", "https://example.test")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	var envelope struct {
		JSON map[string]any `json:"json"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("answer is not JSON: %d %s", recorder.Code, recorder.Body.String())
	}
	return rpcAnswer{status: recorder.Code, header: recorder.Header(), json: envelope.JSON}
}

func TestHandlerAnswersAMethodOtherThanPostWithAllow(t *testing.T) {
	handler, _ := recordingHandler(t, "meta")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "https://example.test/workhorse/rpc/dashboard/meta", nil))
	if recorder.Code != http.StatusMethodNotAllowed || recorder.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("answer = %d Allow %q", recorder.Code, recorder.Header().Get("Allow"))
	}
}

func TestHandlerReadsTheRequestBodyInBounds(t *testing.T) {
	handler, inputs := recordingHandler(t, "meta")

	if answer := postRPC(t, handler, "meta", nil); answer.status != http.StatusOK {
		t.Fatalf("empty body = %d %v", answer.status, answer.json)
	}
	if len(*inputs) != 1 || (*inputs)[0] != nil {
		t.Fatalf("empty body gave inputs %v, want one absent input", *inputs)
	}

	large := []byte(`{"json":"` + strings.Repeat("a", maxRequestBytes) + `"}`)
	answer := postRPC(t, handler, "meta", large)
	if answer.status != http.StatusRequestEntityTooLarge || answer.json["code"] != "PAYLOAD_TOO_LARGE" ||
		answer.json["message"] != "Payload Too Large" {
		t.Fatalf("large body = %d %v", answer.status, answer.json)
	}

	for _, body := range []string{`{"json":null} {"json":1}`, `{"json":null}x`, `{"json":null}]`} {
		answer := postRPC(t, handler, "meta", []byte(body))
		if answer.status != http.StatusBadRequest || answer.json["message"] != "invalid character after top-level value" {
			t.Fatalf("body %q = %d %v", body, answer.status, answer.json)
		}
	}
	if answer := postRPC(t, handler, "meta", []byte("{\"json\":null}\n")); answer.status != http.StatusOK {
		t.Fatalf("trailing white space = %d %v", answer.status, answer.json)
	}

	deep := []byte(`{"json":` + strings.Repeat("[", maxRequestDepth) + strings.Repeat("]", maxRequestDepth) + `}`)
	if answer := postRPC(t, handler, "meta", deep); answer.status != http.StatusBadRequest {
		t.Fatalf("deep body = %d %v", answer.status, answer.json)
	}
	// Brackets in a string do not count.
	quoted := []byte(`{"json":null,"note":"` + strings.Repeat("[", 2*maxRequestDepth) + `\"]"}`)
	if answer := postRPC(t, handler, "meta", quoted); answer.status != http.StatusOK {
		t.Fatalf("brackets in a string = %d %v", answer.status, answer.json)
	}
}

// A bundle that cannot be read answers 500 with a fixed message. Its error stays in the log.
func TestHandlerHidesABundleFailure(t *testing.T) {
	var logged bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	built, _ := recordingHandler(t, "meta")
	host := built.(*handler)
	const marker = "bundle-marker /srv/private/app.tar.gz"
	host.assetsOnce.Do(func() { host.assetsErr = errors.New(marker) })
	for _, target := range []string{"/workhorse/tasks", "/workhorse/assets/app.js"} {
		recorder := httptest.NewRecorder()
		host.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "https://example.test"+target, nil))
		if recorder.Code != http.StatusInternalServerError || strings.Contains(recorder.Body.String(), marker) {
			t.Fatalf("%s = %d %s", target, recorder.Code, recorder.Body.String())
		}
	}
	if !strings.Contains(logged.String(), marker) {
		t.Fatalf("log = %q", logged.String())
	}
}

func audit() map[string]any {
	return map[string]any{"actor": "a", "reason": "r", "requestId": "id"}
}

func TestHandlerAppliesTheRulesThatTheSchemaCannotState(t *testing.T) {
	handler, inputs := recordingHandler(t,
		"events", "overrideMaintenancePolicy", "overrideRetentionPolicy", "previewRetentionPolicy",
		"setQueuePaused", "tasks", "cancelTask")
	for _, testCase := range []struct {
		name      string
		procedure string
		input     map[string]any
		path      []any
		message   string
	}{
		{"a range start alone", "events", map[string]any{"rangeStart": "2026-01-01T00:00:00Z"},
			[]any{"rangeEnd"}, "rangeStart and rangeEnd must be supplied together"},
		{"a range end alone", "events", map[string]any{"rangeEnd": "2026-01-01T00:00:00Z"},
			[]any{"rangeStart"}, "rangeStart and rangeEnd must be supplied together"},
		{"a range end before its start", "events", map[string]any{
			"rangeStart": "2026-01-01T00:00:01Z", "rangeEnd": "2026-01-01T00:00:00Z",
		}, []any{"rangeEnd"}, "rangeEnd must be later than rangeStart"},
		{"a range end equal to its start in milliseconds", "events", map[string]any{
			"rangeStart": "2026-01-01T00:00:00.0001Z", "rangeEnd": "2026-01-01T00:00:00.0009Z",
		}, []any{"rangeEnd"}, "rangeEnd must be later than rangeStart"},
		{"a blank event filter", "events", map[string]any{"queue": "  "},
			[]any{"queue"}, "Too small: expected string to have >=1 characters"},
		{"an empty maintenance definition", "overrideMaintenancePolicy", map[string]any{
			"definition": map[string]any{}, "audit": audit(),
		}, []any{"definition"}, "At least one setting is required"},
		{"an undeclared key only", "overrideRetentionPolicy", map[string]any{
			"definition": map[string]any{"unknown": 1}, "audit": audit(),
		}, []any{"definition"}, "At least one setting is required"},
		{"an empty preview definition", "previewRetentionPolicy", map[string]any{
			"definition": map[string]any{},
		}, []any{"definition"}, "At least one setting is required"},
		{"a short rollup interval", "overrideMaintenancePolicy", map[string]any{
			"definition": map[string]any{"statisticsRollupIntervalMs": 999}, "audit": audit(),
		}, []any{"definition", "statisticsRollupIntervalMs"}, "Use 0 to opt out or at least 1000"},
		{"a blank queue", "setQueuePaused", map[string]any{"queue": "\t ", "paused": true, "audit": audit()},
			[]any{"queue"}, "Too small: expected string to have >=1 characters"},
		{"a blank audit reason", "setQueuePaused", map[string]any{
			"queue": "q", "paused": true, "audit": map[string]any{"actor": "a", "reason": " ", "requestId": "id"},
		}, []any{"audit", "reason"}, "Too small: expected string to have >=1 characters"},
		{"a blank tag", "tasks", map[string]any{"tags": []any{"ok", " "}},
			[]any{"tags", float64(1)}, "Too small: expected string to have >=1 characters"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			*inputs = nil
			body, _ := json.Marshal(map[string]any{"json": testCase.input})
			answer := postRPC(t, handler, testCase.procedure, body)
			if answer.status != http.StatusBadRequest {
				t.Fatalf("answer = %d %v", answer.status, answer.json)
			}
			issues, _ := answer.json["data"].(map[string]any)["issues"].([]any)
			if len(issues) != 1 {
				t.Fatalf("issues = %v", answer.json)
			}
			issue := issues[0].(map[string]any)
			if !reflect.DeepEqual(issue["path"], testCase.path) || issue["message"] != testCase.message {
				t.Fatalf("issue = %v, want %v %q", issue, testCase.path, testCase.message)
			}
			if len(*inputs) != 0 {
				t.Fatal("the procedure ran")
			}
		})
	}
	for _, testCase := range []struct {
		name      string
		procedure string
		input     map[string]any
	}{
		{"a complete range", "events", map[string]any{
			"rangeStart": "2026-01-01T00:00:00Z", "rangeEnd": "2026-01-01T00:00:00.001Z",
		}},
		{"a rollup opt-out", "overrideMaintenancePolicy", map[string]any{
			"definition": map[string]any{"statisticsRollupIntervalMs": 0}, "audit": audit(),
		}},
		{"a rollup interval of one second", "overrideMaintenancePolicy", map[string]any{
			"definition": map[string]any{"statisticsRollupIntervalMs": 1000}, "audit": audit(),
		}},
		{"a blank cancellation reason", "cancelTask", map[string]any{
			"id":    "018f0000-0000-7000-8000-000000000000",
			"audit": map[string]any{"actor": "a", "reason": " ", "requestId": "id"},
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"json": testCase.input})
			if answer := postRPC(t, handler, testCase.procedure, body); answer.status != http.StatusOK {
				t.Fatalf("answer = %d %v", answer.status, answer.json)
			}
		})
	}
}

// declaredOnly reads a deep free JSON value one time. Before the fix, each level of an anyOf
// validated its whole subtree again.
func TestDeclaredOnlyKeepsFreeJSONInLinearTime(t *testing.T) {
	// Each level holds many leaves, so a validation of each subtree again costs about depth
	// squared times the leaves of one level.
	leaves := make([]any, 1000)
	for index := range leaves {
		leaves[index] = float64(index)
	}
	var payload any = "leaf"
	for range maxRequestDepth - 8 {
		payload = map[string]any{"child": payload, "extra": leaves}
	}
	input := map[string]any{"id": "x", "name": "n", "payload": payload, "undeclared": true}
	started := time.Now()
	kept := dropUndeclaredKeys("signalTask", input).(map[string]any)
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("the key filter took %s", elapsed)
	}
	if _, exists := kept["undeclared"]; exists {
		t.Fatal("the filter kept an undeclared key")
	}
	if !reflect.DeepEqual(kept["payload"], payload) {
		t.Fatal("the filter changed the free JSON payload")
	}
	tasks := dropUndeclaredKeys("tasksCursor", map[string]any{
		"cursor": map[string]any{"id": "x", "updatedAt": "t", "priority": 1, "undeclared": true},
		"queue":  nil,
	}).(map[string]any)
	if _, exists := tasks["cursor"].(map[string]any)["undeclared"]; exists {
		t.Fatal("the filter kept an undeclared key inside an anyOf branch")
	}
}

// A signal payload and a human decision are free JSON, and PostgreSQL stores a large integer
// exactly. Only statsExport reads its two numbers as doubles, so these checks do not change. An
// integer inside the double range keeps its digits. As before, the Go host refuses an integer past
// the double range, as the TypeScript and Rust hosts do (docs/parity.md, Integer semantics).
func TestValidateInputKeepsALargeIntegerInFreeJSON(t *testing.T) {
	common := `"id":"00000000-0000-4000-8000-000000000001","name":"n","idempotencyKey":"k",` +
		`"audit":{"actor":"a","reason":"r","requestId":"q"},`
	validate := func(name, body string) (any, error) {
		envelope, err := decodeEnvelope([]byte(body))
		if err != nil {
			return nil, err
		}
		return envelope.JSON, ValidateInput(name, envelope.JSON)
	}
	for _, digits := range []int{300, 309} {
		large := "1" + strings.Repeat("0", digits)
		for name, body := range map[string]string{
			"signalTask":        `{"json":{` + common + `"payload":{"count":[` + large + `,-` + large + `]}}}`,
			"completeHumanWait": `{"json":{` + common + `"result":` + large + `}}`,
		} {
			input, err := validate(name, body)
			if digits == 309 {
				if err == nil {
					t.Fatalf("%s accepted an integer past the double range", name)
				}
				continue
			}
			if err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			if written := string(mustJSON(input)); !strings.Contains(written, large) {
				t.Fatalf("%s changed the large integer: %s", name, written)
			}
		}
	}
}

// statsExport reads windowDays and pairLimit as doubles, as JSON.parse does in the TypeScript host.
func TestStatsExportQueryReadsTheTwoNumbersAsDoubles(t *testing.T) {
	input := map[string]any{
		"windowDays": json.Number("1.9999999999999999"), "pairLimit": json.Number("-1e-20000"),
		"grain": "day", "includeErrorMessages": true,
	}
	query, err := statsExportQuery(input)
	if err != nil {
		t.Fatal(err)
	}
	if written := string(mustJSON(query)); written != `{"grain":"day","includeErrorMessages":true,"pairLimit":0,"windowDays":2}` {
		t.Fatalf("got %s", written)
	}
	if input["pairLimit"] != json.Number("-1e-20000") {
		t.Fatal("statsExportQuery changed its input")
	}
	_, err = statsExportQuery(map[string]any{"pairLimit": json.Number("1e400")})
	var refused *RPCError
	if !errors.As(err, &refused) || refused.Status != 400 || refused.Code != "BAD_REQUEST" {
		t.Fatalf("got %v", err)
	}
}

// nearestDouble rounds a long token exactly. strconv.ParseFloat reads the first token as 0.
func TestNearestDoubleReadsLongTokensExactly(t *testing.T) {
	cases := map[string]float64{
		"2" + strings.Repeat("0", 10000) + "e-10000":  2,
		"0." + strings.Repeat("0", 10000) + "3e10001": 3,
		"0e2147483648":            0,
		"0e99999999999999999999":  0,
		"1e-99999999999999999999": 0,
		"1.9999999999999999":      2,
		"2.5e-324":                5e-324,
		"2.4703282292062327e-324": 0,
		"2.4703282292062328e-324": 5e-324,
		"1.7976931348623158e308":  math.MaxFloat64,
		"-0":                      0,
		"25E+0":                   25,
	}
	for token, want := range cases {
		got, err := nearestDouble(token)
		if err != nil || got != want {
			t.Errorf("nearestDouble(%.40q) = %v, %v; want %v", token, got, err, want)
		}
	}
	for _, token := range []string{"1e400", "1.7976931348623159e308", "1e99999999999999999999"} {
		if got, _ := nearestDouble(token); !math.IsInf(got, 1) {
			t.Errorf("nearestDouble(%q) = %v; want +Inf", token, got)
		}
	}
}
