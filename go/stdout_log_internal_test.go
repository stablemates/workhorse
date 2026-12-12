package workhorse

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// The shared vectors of ADR 0131, as protocol/log-format/README.md states.

type logFormatVectors struct {
	Vectors []struct {
		ID          string `json:"id"`
		Utf16Only   bool   `json:"utf16Only"`
		RawUtf8Only bool   `json:"rawUtf8Only"`
		Record      struct {
			TimeUnixNano string            `json:"timeUnixNano"`
			Severity     string            `json:"severity"`
			EventName    *string           `json:"eventName"`
			Body         *string           `json:"body"`
			BodyHex      *string           `json:"bodyHex"`
			Attributes   []vectorAttribute `json:"attributes"`
		} `json:"record"`
		Resource map[string]string `json:"resource"`
		Expected string            `json:"expected"`
	} `json:"vectors"`
}

type vectorAttribute struct {
	Key    string          `json:"key"`
	KeyHex *string         `json:"keyHex"`
	Type   string          `json:"type"`
	Value  json.RawMessage `json:"value"`
}

type environmentLevel struct {
	ID        string       `json:"id"`
	Value     *string      `json:"value"`
	Threshold *json.Number `json:"threshold"`
	Error     *string      `json:"error"`
	// hasThreshold tells a null threshold, which means off, from a missing one.
	hasThreshold bool
}

type logFormatEnvironment struct {
	Levels       []environmentLevel `json:"levels"`
	ServiceNames []struct {
		ID       string  `json:"id"`
		Value    *string `json:"value"`
		Expected string  `json:"expected"`
	} `json:"serviceNames"`
	Languages map[string]string `json:"languages"`
}

func readProtocolJSON(t *testing.T, name string, target any) {
	t.Helper()
	contents, err := os.ReadFile(filepath.Join("..", "protocol", "log-format", name))
	if err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(bytes.NewReader(contents))
	decoder.UseNumber()
	if err := decoder.Decode(target); err != nil {
		t.Fatal(err)
	}
}

func decodeVectorJSON(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

// vectorScalar converts one JSON value of a vector to the Go value of its type.
func vectorScalar(t *testing.T, kind string, value any) any {
	t.Helper()
	if value == nil {
		return nil
	}
	switch kind {
	case "string":
		return value.(string)
	case "int":
		number, err := value.(json.Number).Int64()
		if err != nil {
			t.Fatal(err)
		}
		return number
	case "double":
		number, err := value.(json.Number).Float64()
		if err != nil {
			t.Fatal(err)
		}
		return number
	case "bool":
		return value.(bool)
	}
	t.Fatalf("unknown vector type %q", kind)
	return nil
}

// vectorAttr converts one vector attribute as the README table states: a list without a null item
// is []string, []int64, or []bool, and a list with a null item is []any.
func vectorAttr(t *testing.T, attribute vectorAttribute) slog.Attr {
	t.Helper()
	key := attribute.Key
	if attribute.KeyHex != nil {
		raw, err := hex.DecodeString(*attribute.KeyHex)
		if err != nil {
			t.Fatal(err)
		}
		key = string(raw)
	}
	value := decodeVectorJSON(t, attribute.Value)
	if attribute.Type == "null" {
		return slog.Any(key, nil)
	}
	item, isList := strings.CutSuffix(attribute.Type, "[]")
	if !isList {
		return slog.Any(key, vectorScalar(t, attribute.Type, value))
	}
	items := value.([]any)
	converted := make([]any, len(items))
	hasNull := false
	for index, raw := range items {
		converted[index] = vectorScalar(t, item, raw)
		hasNull = hasNull || converted[index] == nil
	}
	if hasNull {
		return slog.Any(key, converted)
	}
	switch item {
	case "string":
		return slog.Any(key, typedList[string](converted))
	case "int":
		return slog.Any(key, typedList[int64](converted))
	case "bool":
		return slog.Any(key, typedList[bool](converted))
	}
	t.Fatalf("unknown vector list type %q", attribute.Type)
	return slog.Attr{}
}

func typedList[Item any](items []any) []Item {
	list := make([]Item, len(items))
	for index, item := range items {
		list[index] = item.(Item)
	}
	return list
}

var vectorSeverities = map[string]int{
	"debug": stdoutSeverityDebug,
	"info":  stdoutSeverityInfo,
	"warn":  stdoutSeverityWarn,
	"error": stdoutSeverityError,
}

func TestStdoutLogEncoderGivesTheBytesOfEachVector(t *testing.T) {
	var file logFormatVectors
	readProtocolJSON(t, "records.json", &file)
	if len(file.Vectors) == 0 {
		t.Fatal("records.json has no vector")
	}
	for _, vector := range file.Vectors {
		t.Run(vector.ID, func(t *testing.T) {
			if vector.Utf16Only {
				t.Skip("a Go string holds UTF-8, which has no form for a lone surrogate")
			}
			nanoseconds, err := strconv.ParseInt(vector.Record.TimeUnixNano, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			severity, ok := vectorSeverities[vector.Record.Severity]
			if !ok {
				t.Fatalf("unknown severity %q", vector.Record.Severity)
			}
			record := stdoutLogRecord{time: time.Unix(0, nanoseconds), severity: severity}
			if vector.Record.EventName != nil {
				record.eventName, record.hasEventName = *vector.Record.EventName, true
			}
			switch {
			case vector.Record.Body != nil:
				record.body = *vector.Record.Body
			case vector.Record.BodyHex != nil:
				raw, err := hex.DecodeString(*vector.Record.BodyHex)
				if err != nil {
					t.Fatal(err)
				}
				record.body = string(raw)
			default:
				t.Fatal("the vector has no body")
			}
			for _, attribute := range vector.Record.Attributes {
				record.attributes = append(record.attributes, vectorAttr(t, attribute))
			}
			resource := stdoutLogResource{
				serviceName: vector.Resource["service.name"],
				language:    vector.Resource["telemetry.sdk.language"],
			}
			if actual := appendLogLine(nil, record, resource); !bytes.Equal(actual, []byte(vector.Expected)) {
				t.Fatalf("line\n got %q\nwant %q", actual, vector.Expected)
			}
		})
	}
}

func readLogFormatEnvironment(t *testing.T) logFormatEnvironment {
	t.Helper()
	var file logFormatEnvironment
	readProtocolJSON(t, "environment.json", &file)
	var raw struct {
		Levels []map[string]json.RawMessage `json:"levels"`
	}
	readProtocolJSON(t, "environment.json", &raw)
	for index := range file.Levels {
		_, file.Levels[index].hasThreshold = raw.Levels[index]["threshold"]
	}
	return file
}

func TestStdoutLogReadsTheEnvironmentCases(t *testing.T) {
	file := readLogFormatEnvironment(t)
	if file.Languages["go"] != stdoutLogLanguage {
		t.Fatalf("language = %q, want %q", stdoutLogLanguage, file.Languages["go"])
	}
	for _, level := range file.Levels {
		t.Run("level "+level.ID, func(t *testing.T) {
			value := emptyString
			if level.Value != nil {
				value = *level.Value
			}
			threshold, err := readLogThreshold(value)
			switch {
			case level.Error != nil:
				if err == nil || err.Error() != *level.Error {
					t.Fatalf("error = %v, want %q", err, *level.Error)
				}
			case !level.hasThreshold:
				t.Fatal("the case has neither threshold nor error")
			case err != nil:
				t.Fatal(err)
			case level.Threshold == nil:
				if threshold != stdoutLogOff {
					t.Fatalf("threshold = %d, want off", threshold)
				}
			default:
				want, _ := level.Threshold.Int64()
				if int64(threshold) != want {
					t.Fatalf("threshold = %d, want %d", threshold, want)
				}
			}
		})
	}
	for _, name := range file.ServiceNames {
		t.Run("service name "+name.ID, func(t *testing.T) {
			value := emptyString
			if name.Value != nil {
				value = *name.Value
			}
			want := strings.ReplaceAll(name.Expected, "<language>", stdoutLogLanguage)
			if actual := readServiceName(value); actual != want {
				t.Fatalf("service name = %q, want %q", actual, want)
			}
		})
	}
}

// [invalid level]: each invalid case stops the constructor, also when the application gives a
// logger, so a wrong value is never silent.
func TestStdoutLogInvalidLevelStopsNewWorker(t *testing.T) {
	file := readLogFormatEnvironment(t)
	for _, level := range file.Levels {
		if level.Error == nil {
			continue
		}
		for _, logger := range []*slog.Logger{nil, slog.New(slog.DiscardHandler)} {
			t.Run(fmt.Sprintf("%s logger=%t", level.ID, logger != nil), func(t *testing.T) {
				t.Setenv(logLevelVariable, *level.Value)
				worker, err := NewWorker(unconnectedPool(t), WorkerOptions{Logger: logger})
				if err == nil || err.Error() != *level.Error || worker != nil {
					t.Fatalf("NewWorker = %v, %v; want the error %q", worker, err, *level.Error)
				}
			})
		}
	}
	t.Run("valid", func(t *testing.T) {
		t.Setenv(logLevelVariable, "Debug")
		if _, err := NewWorker(unconnectedPool(t), WorkerOptions{}); err != nil {
			t.Fatal(err)
		}
	})
}

// fakeStdoutOutput records the bytes that it accepts. accept limits the bytes of each call, and
// fail gives the error of each call by its number, from 1.
type fakeStdoutOutput struct {
	mu       sync.Mutex
	accepted bytes.Buffer
	calls    int
	accept   int
	fail     func(call int) error
}

func (output *fakeStdoutOutput) Write(contents []byte) (int, error) {
	output.mu.Lock()
	defer output.mu.Unlock()
	output.calls++
	if output.fail != nil {
		if err := output.fail(output.calls); err != nil {
			return 0, err
		}
	}
	count := len(contents)
	if output.accept > 0 && count > output.accept {
		count = output.accept
	}
	output.accepted.Write(contents[:count])
	return count, nil
}

func (output *fakeStdoutOutput) snapshot() (string, int) {
	output.mu.Lock()
	defer output.mu.Unlock()
	return output.accepted.String(), output.calls
}

type reportRecorder struct {
	mu      sync.Mutex
	reports []string
}

func (recorder *reportRecorder) report(message string) {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	recorder.reports = append(recorder.reports, message)
}

func (recorder *reportRecorder) all() []string {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return append([]string(nil), recorder.reports...)
}

func fakeWriter(output stdoutLogOutput, reports *reportRecorder) *stdoutLogWriter {
	return newStdoutLogWriter(func() (stdoutLogOutput, error) { return output, nil }, reports.report)
}

// stdoutTestLogger is a worker logger on the stdout handler, with writer in place of the writer of
// the process.
func stdoutTestLogger(threshold int, writer *stdoutLogWriter) *slog.Logger {
	handler := newStdoutLogHandler(threshold, "unknown_service:go")
	handler.writer = func() *stdoutLogWriter { return writer }
	return newRecoveringLogger(slog.New(handler))
}

// stdoutLines parses each line of text as one JSON object.
func stdoutLines(t *testing.T, text string) []map[string]any {
	t.Helper()
	if text != emptyString && !strings.HasSuffix(text, "\n") {
		t.Fatalf("the output does not end with a line end: %q", text)
	}
	var records []map[string]any
	scanner := bufio.NewScanner(strings.NewReader(text))
	scanner.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for scanner.Scan() {
		var record map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &record); err != nil {
			t.Fatalf("a line is not JSON: %v: %q", err, scanner.Text())
		}
		records = append(records, record)
	}
	return records
}

func stdoutAttributes(record map[string]any) map[string]any {
	attributes, _ := record["attributes"].(map[string]any)
	return attributes
}

// [short write]: an output that accepts at most 3 bytes for each call still gets each line
// complete and in order, and the call returns only after the last byte.
func TestStdoutLogWriterWritesTheRestAfterAShortWrite(t *testing.T) {
	output := &fakeStdoutOutput{accept: 3}
	var reports reportRecorder
	writer := fakeWriter(output, &reports)
	lines := []string{"{\"a\":1}\n", "{\"b\":\"café\"}\n", "{}\n"}
	for _, line := range lines {
		writer.write([]byte(line))
		if text, _ := output.snapshot(); !strings.HasSuffix(text, line) {
			t.Fatalf("the call returned before the last byte of %q: %q", line, text)
		}
	}
	if text, _ := output.snapshot(); text != strings.Join(lines, "") {
		t.Fatalf("output = %q", text)
	}
	if len(reports.all()) != 0 {
		t.Fatalf("reports = %v", reports.all())
	}
}

// countingValuer counts each record that resolves it.
type countingValuer struct{ count *int }

func (valuer countingValuer) LogValue() slog.Value {
	*valuer.count++
	return slog.BoolValue(true)
}

// [closed output]: EPIPE at the second line turns off the route. The writer calls the output no
// more, later records cost no encode, and one report goes to standard error.
func TestStdoutLogWriterTurnsOffTheRouteAfterEPIPE(t *testing.T) {
	for _, closedErr := range []error{
		&os.PathError{Op: "write", Path: stdoutDuplicateName, Err: syscall.EPIPE},
		syscall.EBADF,
		os.ErrClosed,
	} {
		t.Run(closedErr.Error(), func(t *testing.T) {
			output := &fakeStdoutOutput{fail: func(call int) error {
				if call >= 2 {
					return closedErr
				}
				return nil
			}}
			var reports reportRecorder
			writer := fakeWriter(output, &reports)
			logger := stdoutTestLogger(stdoutSeverityDebug, writer)
			encoded := 0
			for index := range 5 {
				logger.Info("record", slog.Int("workhorse.example.index", index),
					slog.Any("workhorse.example.counted", countingValuer{&encoded}))
			}
			text, calls := output.snapshot()
			if calls != 2 {
				t.Fatalf("the writer called the output %d times, want 2", calls)
			}
			if records := stdoutLines(t, text); len(records) != 1 {
				t.Fatalf("records = %v", records)
			}
			if !writer.isClosed() {
				t.Fatal("the route is still on")
			}
			// A disabled record resolves no value, so a record after the close costs no encode.
			if encoded != 2 {
				t.Fatalf("the sink encoded %d records, want 2", encoded)
			}
			if got := reports.all(); len(got) != 1 || got[0] != stdoutLogClosedReport {
				t.Fatalf("reports = %q", got)
			}
		})
	}
}

// [other error]: an EIO drops that line. The next line is written, and the failure is reported once.
func TestStdoutLogWriterDropsTheLineAfterAnotherError(t *testing.T) {
	output := &fakeStdoutOutput{fail: func(call int) error {
		if call == 2 || call == 4 {
			return &os.PathError{Op: "write", Path: stdoutDuplicateName, Err: syscall.EIO}
		}
		return nil
	}}
	var reports reportRecorder
	writer := fakeWriter(output, &reports)
	for _, line := range []string{"1\n", "2\n", "3\n", "4\n", "5\n"} {
		writer.write([]byte(line))
	}
	if text, _ := output.snapshot(); text != "1\n3\n5\n" {
		t.Fatalf("output = %q", text)
	}
	if writer.isClosed() {
		t.Fatal("EIO turned off the route")
	}
	want := fmt.Sprintf(stdoutLogFailureReport, syscall.EIO.Error())
	if got := reports.all(); len(got) != 1 || got[0] != want {
		t.Fatalf("reports = %q, want one %q", got, want)
	}
}

// [no mixed lines]: two goroutines with 10,000 lines each give 20,000 complete lines, also when the
// output accepts a few bytes for each call.
func TestStdoutLogWriterNeverMixesTwoLines(t *testing.T) {
	output := &fakeStdoutOutput{accept: 7}
	var reports reportRecorder
	writer := fakeWriter(output, &reports)
	const perWriter = 10_000
	var group sync.WaitGroup
	for _, name := range []string{"left", "right"} {
		group.Go(func() {
			for index := range perWriter {
				writer.write(fmt.Appendf(nil, "{\"%s\":%d}\n", name, index))
			}
		})
	}
	group.Wait()
	text, _ := output.snapshot()
	next := map[string]int{}
	for _, record := range stdoutLines(t, text) {
		if len(record) != 1 {
			t.Fatalf("a mixed line: %v", record)
		}
		for name, index := range record {
			if index.(float64) != float64(next[name]) {
				t.Fatalf("%s line %v came before line %d", name, index, next[name])
			}
			next[name]++
		}
	}
	if next["left"] != perWriter || next["right"] != perWriter {
		t.Fatalf("lines = %v", next)
	}
}

type panickingStdoutOutput struct{}

func (panickingStdoutOutput) Write([]byte) (int, error) { panic("the output failed") }

// [no throw]: an output that panics does not reach the caller, and the operation result does not
// change.
func TestStdoutLogWriterNeverPanics(t *testing.T) {
	var reports reportRecorder
	writer := fakeWriter(panickingStdoutOutput{}, &reports)
	logger := stdoutTestLogger(stdoutSeverityDebug, writer)
	result := func() string {
		logger.Info("first")
		logger.Warn("second")
		return "settled"
	}()
	if result != "settled" {
		t.Fatalf("result = %q", result)
	}
	if got := reports.all(); len(got) != 1 || !strings.HasPrefix(got[0], "Workhorse could not write a log record") {
		t.Fatalf("reports = %q", got)
	}
	// A report that panics is ignored too.
	panicking := newStdoutLogWriter(
		func() (stdoutLogOutput, error) { return panickingStdoutOutput{}, nil },
		func(string) { panic("the report failed") },
	)
	panicking.write([]byte("line\n"))
}

// A failed duplicate of descriptor 1 turns off the route from the start, with one report.
func TestStdoutLogWriterRouteIsOffWhenTheOutputCannotOpen(t *testing.T) {
	var reports reportRecorder
	opens := 0
	writer := newStdoutLogWriter(func() (stdoutLogOutput, error) {
		opens++
		return nil, syscall.EBADF
	}, reports.report)
	writer.write([]byte("one\n"))
	writer.write([]byte("two\n"))
	if opens != 1 || !writer.isClosed() {
		t.Fatalf("opens = %d, closed = %t", opens, writer.isClosed())
	}
	if got := reports.all(); len(got) != 1 || got[0] != stdoutLogClosedReport {
		t.Fatalf("reports = %q", got)
	}
}

func TestStdoutLogHandlerBuildsTheRecord(t *testing.T) {
	output := &fakeStdoutOutput{}
	var reports reportRecorder
	logger := stdoutTestLogger(stdoutSeverityDebug, fakeWriter(output, &reports))
	task := ClaimedTask{ID: "task-1", Type: "mail", Attempt: 2, Queue: "jobs"}
	logWorkerEvent(context.Background(), logger, slog.LevelDebug, taskClaimedEvent, taskClaimedLogMessage,
		func() []any {
			return append(taskLogAttributes(task, "w"), slog.Float64(handlerDurationAttribute, 12.9))
		})
	logger.With(slog.String(workerIDAttribute, "with")).WithGroup("outer").
		With(slog.Int("inner", 1)).Warn("grouped", slog.Group("group", slog.Bool("flag", true)))
	// The catalogue has no error record, so the sink writes slog.LevelError at WARN.
	logger.Error("an error level")
	text, _ := output.snapshot()
	records := stdoutLines(t, text)
	if len(records) != 3 {
		t.Fatalf("records = %v", records)
	}
	first := records[0]
	if first["eventName"] != taskClaimedEvent || first["body"] != taskClaimedLogMessage ||
		first["severityText"] != "DEBUG" || first["severityNumber"] != float64(5) {
		t.Fatalf("first record = %v", first)
	}
	attributes := stdoutAttributes(first)
	if _, ok := attributes[eventNameAttribute]; ok {
		t.Fatalf("the attributes hold the event name: %v", attributes)
	}
	if attributes[queueNameAttribute] != "jobs" || attributes[handlerDurationAttribute] != float64(12) {
		t.Fatalf("attributes = %v", attributes)
	}
	resource := first["resource"].(map[string]any)
	if resource["service.name"] != "unknown_service:go" || resource["telemetry.sdk.language"] != "go" {
		t.Fatalf("resource = %v", resource)
	}
	second := records[1]
	if _, ok := second["eventName"]; ok {
		t.Fatalf("a record without an event name has eventName: %v", second)
	}
	want := map[string]any{workerIDAttribute: "with", "outer.inner": float64(1), "outer.group.flag": true}
	if fmt.Sprint(stdoutAttributes(second)) != fmt.Sprint(want) {
		t.Fatalf("grouped attributes = %v, want %v", stdoutAttributes(second), want)
	}
	if records[2]["severityText"] != "WARN" || records[2]["severityNumber"] != float64(13) {
		t.Fatalf("error level record = %v", records[2])
	}
}

// The sink compares the severity after the mapping with the threshold, and off writes nothing.
func TestStdoutLogHandlerAppliesTheThreshold(t *testing.T) {
	for _, test := range []struct {
		threshold int
		want      []string
	}{
		{stdoutSeverityDebug, []string{"DEBUG", "INFO", "WARN", "WARN"}},
		{stdoutSeverityInfo, []string{"INFO", "WARN", "WARN"}},
		{stdoutSeverityWarn, []string{"WARN", "WARN"}},
		{stdoutLogOff, nil},
	} {
		output := &fakeStdoutOutput{}
		var reports reportRecorder
		logger := stdoutTestLogger(test.threshold, fakeWriter(output, &reports))
		logger.Debug("debug")
		logger.Info("info")
		logger.Warn("warn")
		logger.Error("error")
		text, calls := output.snapshot()
		var got []string
		for _, record := range stdoutLines(t, text) {
			got = append(got, record["severityText"].(string))
		}
		if fmt.Sprint(got) != fmt.Sprint(test.want) || (test.want == nil && calls != 0) {
			t.Fatalf("threshold %d gave %v, want %v", test.threshold, got, test.want)
		}
	}
}

// stdoutCaptureWorker makes a worker without a logger whose records go to a fake output.
func stdoutCaptureWorker(t *testing.T, level string, options WorkerOptions) (*Worker, *fakeStdoutOutput) {
	t.Helper()
	t.Setenv(logLevelVariable, level)
	output := &fakeStdoutOutput{}
	t.Cleanup(UseStdoutLogOutputForTest(output))
	worker, err := NewWorker(unconnectedPool(t), options)
	if err != nil {
		t.Fatal(err)
	}
	return worker, output
}

func stdoutRecordsOf(t *testing.T, output *fakeStdoutOutput, event string) []map[string]any {
	t.Helper()
	text, _ := output.snapshot()
	var records []map[string]any
	for _, record := range stdoutLines(t, text) {
		if record["eventName"] == event {
			records = append(records, record)
		}
	}
	return records
}

// [reporter severity]: with WORKHORSE_LOG_LEVEL=warn, workhorse.worker.reporter_failed goes to
// standard output at WARN, though the worker writes it at slog.LevelError (ADR 0131 section 4.3).
func TestStdoutLogWritesAFailedReporterAtWarn(t *testing.T) {
	worker, output := stdoutCaptureWorker(t, "warn", WorkerOptions{
		WorkerName:          new("reporter-worker"),
		OnRegistrationError: func(error) { panic("alert client is offline") },
	})
	worker.refreshRegistration(context.Background(), failingRegistryExecutor{}, false)
	records := stdoutRecordsOf(t, output, reporterFailedEvent)
	if len(records) != 1 {
		t.Fatalf("records = %v", records)
	}
	record := records[0]
	if record["severityText"] != "WARN" || record["severityNumber"] != float64(13) ||
		record["body"] != "Workhorse worker registration_error reporter failed" {
		t.Fatalf("record = %v", record)
	}
	attributes := stdoutAttributes(record)
	if attributes[workerReporterAttribute] != "registration_error" || attributes[errorTypeAttribute] != "string" ||
		attributes[workerIDAttribute] != worker.WorkerID() {
		t.Fatalf("attributes = %v", attributes)
	}
}

// [body variants]: each event of ADR 0131 section 6.3 that the Go worker writes gives the body of
// its call site. The Go worker has no local pause, no batch evidence method to miss, and one expiry
// request body. TestWorkerTaskLogEvents checks the two child task bodies on a database.
func TestStdoutLogGivesTheBodyOfEachCallSite(t *testing.T) {
	worker, output := stdoutCaptureWorker(t, "debug", WorkerOptions{
		WorkerName:          new("body-worker"),
		Concurrency:         2,
		OnRegistrationError: func(error) { panic("alert client is offline") },
	})
	worker.Handle("single", func(context.Context, any, *HandlerContext) (any, error) { return nil, nil })
	worker.HandleBatch("batched", BatchHandlerOptions{MaxSize: 2},
		func([]BatchHandlerItem) []BatchHandlerOutcome { return nil })
	refresh := func(executor Executor) { worker.refreshRegistration(context.Background(), executor, false) }
	refresh(&answeringExecutor{answers: []executorAnswer{registrationRows(false)}})
	refresh(&answeringExecutor{answers: []executorAnswer{registrationRows(true)}})
	refresh(&answeringExecutor{answers: []executorAnswer{registrationRows(false)}})
	refresh(failingRegistryExecutor{})
	refresh(failingRegistryExecutor{})
	worker.registrationReporter.reportedAt = time.Now().Add(-reporterFailureInterval)
	refresh(failingRegistryExecutor{})

	bodies := func(event string) []string {
		var result []string
		for _, record := range stdoutRecordsOf(t, output, event) {
			result = append(result, record["body"].(string))
		}
		return result
	}
	for event, want := range map[string][]string{
		handlerRegisteredEvent: {"Task handler registered", "Batch task handler registered"},
		workerPausedEvent:      {"Worker paused remotely"},
		workerResumedEvent:     {"Worker resumed remotely"},
		reporterFailedEvent: {
			"Workhorse worker registration_error reporter failed",
			"Workhorse worker registration_error reporter failed after 1 unreported failures",
		},
	} {
		if got := bodies(event); fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s bodies = %q, want %q", event, got, want)
		}
	}
}

// [logger wins]: a worker with a logger writes nothing to standard output (ADR 0131 section 3).
func TestStdoutLogLoggerOfTheApplicationWins(t *testing.T) {
	t.Setenv(logLevelVariable, "debug")
	output := &fakeStdoutOutput{}
	t.Cleanup(UseStdoutLogOutputForTest(output))
	var logs internalLogBuffer
	worker := loggingWorker(t, &logs, WorkerOptions{WorkerName: new("logger-wins")})
	worker.Handle("single", func(context.Context, any, *HandlerContext) (any, error) { return nil, nil })
	if len(logs.records(t, handlerRegisteredEvent)) != 1 {
		t.Fatal("the logger of the application got no record")
	}
	if text, calls := output.snapshot(); calls != 0 || text != emptyString {
		t.Fatalf("standard output got %q", text)
	}
}
