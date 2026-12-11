package workhorse

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"
)

// The standard output route of the worker records (ADR 0131).
//
// A worker without WorkerOptions.Logger writes its records to standard output as JSON lines. Four
// parts do this: an encoder (one record to the bytes of one line), an environment reader
// (WORKHORSE_LOG_LEVEL and OTEL_SERVICE_NAME), one writer for each process, and the slog handler of
// each worker, which is the log sink of the worker. None of them is exported.

const (
	// stdoutLogOff is the threshold of WORKHORSE_LOG_LEVEL=off: no severity reaches it.
	stdoutLogOff = math.MaxInt
	// The largest integer that each SDK writes exactly: 2^53 - 1.
	maxLogInteger = 1<<53 - 1
)

// The severity numbers of the format (ADR 0131 section 4.3).
const (
	stdoutSeverityDebug = 5
	stdoutSeverityInfo  = 9
	stdoutSeverityWarn  = 13
	stdoutSeverityError = 17
)

var stdoutSeverityTexts = map[int]string{
	stdoutSeverityDebug: stdoutSeverityTextDebug,
	stdoutSeverityInfo:  stdoutSeverityTextInfo,
	stdoutSeverityWarn:  stdoutSeverityTextWarn,
	stdoutSeverityError: stdoutSeverityTextError,
}

// readLogThreshold returns the lowest severity number that the writer writes for a
// WORKHORSE_LOG_LEVEL value, or stdoutLogOff for off. An empty value is the same as no value and
// gives info. The comparison ignores the case of ASCII letters only, so a value with another letter
// that folds to an ASCII letter is invalid.
func readLogThreshold(value string) (int, error) {
	if value == emptyString {
		return stdoutSeverityInfo, nil
	}
	lower := []byte(value)
	for index, letter := range lower {
		if letter >= 'A' && letter <= 'Z' {
			lower[index] = letter + 'a' - 'A'
		}
	}
	switch string(lower) {
	case logLevelDebugValue:
		return stdoutSeverityDebug, nil
	case logLevelInfoValue:
		return stdoutSeverityInfo, nil
	case logLevelWarnValue:
		return stdoutSeverityWarn, nil
	case logLevelOffValue:
		return stdoutLogOff, nil
	}
	return 0, errors.New(logLevelErrorMessage)
}

// readServiceName returns the service.name of the resource: OTEL_SERVICE_NAME as it is, or the
// default name when the value is empty.
func readServiceName(value string) string {
	if value == emptyString {
		return defaultServiceNamePrefix + stdoutLogLanguage
	}
	return value
}

// stdoutLogResource is the resource object of each line.
type stdoutLogResource struct {
	serviceName string
	language    string
}

// stdoutLogRecord is one record as the encoder reads it.
type stdoutLogRecord struct {
	time time.Time
	// severity is one of the four severity numbers.
	severity int
	// eventName is the event name. A record without one has no eventName key.
	eventName    string
	hasEventName bool
	body         string
	// attributes holds the attributes in the order that the worker gives them. A later key replaces
	// an earlier one. A group attribute has no value that the encoder writes.
	attributes []slog.Attr
}

// appendLogLine appends the bytes of one line to dst: the JSON object of the record and one \n
// (ADR 0131 section 4).
func appendLogLine(dst []byte, record stdoutLogRecord, resource stdoutLogResource) []byte {
	values := make(map[string][]byte, len(record.attributes))
	for _, attribute := range record.attributes {
		// A key is made valid before the comparison, so two keys that become the same text are one
		// key (ADR 0131 section 4.5).
		key := validUTF8(attribute.Key)
		// The event name has its own key, so the attribute that carries it is dropped.
		if key == eventNameAttribute {
			continue
		}
		// The last occurrence of a key decides, also when its value cannot be written.
		delete(values, key)
		if encoded, ok := appendLogValue(nil, attribute.Value); ok {
			values[key] = encoded
		}
	}
	// Each key is valid UTF-8 now, and the byte order of UTF-8 is the order of the code points.
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	slices.Sort(keys)

	timestamp := record.time.UTC().AppendFormat(make([]byte, 0, 24), stdoutLogTimeLayout)
	timestamp = append(timestamp, 'Z')
	dst = append(dst, stdoutLogLineStart...)
	dst = append(dst, timestamp...)
	dst = append(dst, stdoutLogObservedTimestampKey...)
	dst = append(dst, timestamp...)
	dst = append(dst, stdoutLogSeverityTextKey...)
	dst = append(dst, stdoutSeverityTexts[record.severity]...)
	dst = append(dst, stdoutLogSeverityNumberKey...)
	dst = strconv.AppendInt(dst, int64(record.severity), 10)
	if record.hasEventName {
		dst = append(dst, stdoutLogEventNameKey...)
		dst = appendLogString(dst, record.eventName)
	}
	dst = append(dst, stdoutLogBodyKey...)
	dst = appendLogString(dst, record.body)
	dst = append(dst, stdoutLogAttributesKey...)
	for index, key := range keys {
		if index > 0 {
			dst = append(dst, ',')
		}
		dst = appendLogString(dst, key)
		dst = append(dst, ':')
		dst = append(dst, values[key]...)
	}
	dst = append(dst, stdoutLogResourceKey...)
	dst = appendLogString(dst, resource.serviceName)
	dst = append(dst, stdoutLogLanguageKey...)
	dst = appendLogString(dst, resource.language)
	dst = append(dst, stdoutLogLineEnd...)
	return append(dst, '\n')
}

// appendLogValue appends the JSON text of one attribute value. It reports false when the value
// cannot be written: a null, an integer outside -(2^53 - 1) to 2^53 - 1, a list with such an item,
// or a type that the format has no rule for.
func appendLogValue(dst []byte, value slog.Value) ([]byte, bool) {
	value = value.Resolve()
	switch value.Kind() {
	case slog.KindString:
		return appendLogString(dst, value.String()), true
	case slog.KindInt64:
		return appendLogInt(dst, value.Int64())
	case slog.KindUint64:
		if value.Uint64() > maxLogInteger {
			return dst, false
		}
		return strconv.AppendUint(dst, value.Uint64(), 10), true
	case slog.KindFloat64:
		return appendLogFloat(dst, value.Float64())
	case slog.KindBool:
		return strconv.AppendBool(dst, value.Bool()), true
	case slog.KindAny:
		return appendLogAny(dst, value.Any())
	default:
		// A duration, a time, and a group have no rule in the format.
		return dst, false
	}
}

func appendLogAny(dst []byte, value any) ([]byte, bool) {
	switch typed := value.(type) {
	case []string:
		return appendLogList(dst, typed)
	case []int:
		return appendLogList(dst, typed)
	case []int64:
		return appendLogList(dst, typed)
	case []bool:
		return appendLogList(dst, typed)
	case []any:
		return appendLogList(dst, typed)
	default:
		return dst, false
	}
}

func appendLogList[Item any](dst []byte, items []Item) ([]byte, bool) {
	start := len(dst)
	dst = append(dst, '[')
	for index, item := range items {
		if index > 0 {
			dst = append(dst, ',')
		}
		var ok bool
		if dst, ok = appendLogScalar(dst, item); !ok {
			return dst[:start], false
		}
	}
	return append(dst, ']'), true
}

// appendLogScalar appends one item of a list. A nil item cannot be written.
func appendLogScalar(dst []byte, item any) ([]byte, bool) {
	switch typed := item.(type) {
	case nil:
		return dst, false
	case string, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64,
		float32, float64:
		return appendLogValue(dst, slog.AnyValue(typed))
	default:
		return dst, false
	}
}

func appendLogInt(dst []byte, value int64) ([]byte, bool) {
	if value < -maxLogInteger || value > maxLogInteger {
		return dst, false
	}
	return strconv.AppendInt(dst, value, 10), true
}

// appendLogFloat writes the integer that truncation toward zero gives. Negative zero is 0.
func appendLogFloat(dst []byte, value float64) ([]byte, bool) {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return dst, false
	}
	truncated := math.Trunc(value)
	if truncated < -maxLogInteger || truncated > maxLogInteger {
		return dst, false
	}
	return strconv.AppendInt(dst, int64(truncated), 10), true
}

// appendLogString writes a string as JSON.stringify of ECMAScript writes it (ADR 0131 section 4.6).
// The JSON encoder of Go escapes <, >, &, U+2028, and U+2029, so the encoder has its own loop. Each
// maximal subpart of an ill-formed UTF-8 sequence becomes one U+FFFD.
func appendLogString(dst []byte, text string) []byte {
	dst = append(dst, '"')
	for index := 0; index < len(text); {
		character := text[index]
		if character < utf8.RuneSelf {
			switch {
			case character == '"':
				dst = append(dst, '\\', '"')
			case character == '\\':
				dst = append(dst, '\\', '\\')
			case character == '\b':
				dst = append(dst, '\\', 'b')
			case character == '\t':
				dst = append(dst, '\\', 't')
			case character == '\n':
				dst = append(dst, '\\', 'n')
			case character == '\f':
				dst = append(dst, '\\', 'f')
			case character == '\r':
				dst = append(dst, '\\', 'r')
			case character < 0x20:
				dst = append(dst, '\\', 'u', '0', '0', lowerHexDigits[character>>4], lowerHexDigits[character&0xf])
			default:
				dst = append(dst, character)
			}
			index++
			continue
		}
		valid, size := utf8Sequence(text[index:])
		if valid {
			dst = append(dst, text[index:index+size]...)
		} else {
			dst = utf8.AppendRune(dst, utf8.RuneError)
		}
		index += size
	}
	return append(dst, '"')
}

// validUTF8 returns text with each maximal subpart of an ill-formed sequence replaced by U+FFFD.
func validUTF8(text string) string {
	if utf8.ValidString(text) {
		return text
	}
	result := make([]byte, 0, len(text)+8)
	for index := 0; index < len(text); {
		valid, size := utf8Sequence(text[index:])
		if valid {
			result = append(result, text[index:index+size]...)
		} else {
			result = utf8.AppendRune(result, utf8.RuneError)
		}
		index += size
	}
	return string(result)
}

// utf8Sequence reads the sequence at the start of text, which is not empty. It reports whether the
// sequence is well formed, and its length. For an ill-formed sequence, the length is the length of
// its maximal subpart: the longest start of a well-formed sequence, or 1 byte (The Unicode
// Standard, chapter 3, "U+FFFD Substitution of Maximal Subparts"). utf8.DecodeRuneInString gives
// one byte for each ill-formed sequence, so it is not enough alone.
func utf8Sequence(text string) (bool, int) {
	lead := text[0]
	if lead < utf8.RuneSelf {
		return true, 1
	}
	var length int
	low, high := byte(0x80), byte(0xbf)
	switch {
	case lead >= 0xc2 && lead <= 0xdf:
		length = 2
	case lead == 0xe0:
		length, low = 3, 0xa0
	case lead >= 0xe1 && lead <= 0xec, lead == 0xee, lead == 0xef:
		length = 3
	case lead == 0xed:
		length, high = 3, 0x9f
	case lead == 0xf0:
		length, low = 4, 0x90
	case lead >= 0xf1 && lead <= 0xf3:
		length = 4
	case lead == 0xf4:
		length, high = 4, 0x8f
	default:
		// 0x80 to 0xc1 and 0xf5 to 0xff never start a sequence.
		return false, 1
	}
	for index := 1; index < length; index++ {
		if index >= len(text) || text[index] < low || text[index] > high {
			return false, index
		}
		// Only the second byte has a narrower range.
		low, high = 0x80, 0xbf
	}
	return true, length
}

// stdoutLogOutput is the part of an *os.File that the writer uses. A test gives a fake output.
type stdoutLogOutput interface {
	Write(contents []byte) (int, error)
}

// stdoutLogWriter is the standard output writer of one process (ADR 0131 section 5). It writes each
// line on the calling goroutine, under one lock of the process, and waits for the write, as a slog
// handler on os.Stdout does. It has no deadline, no queue, and no writer goroutine.
type stdoutLogWriter struct {
	mu sync.Mutex
	// open gives the output at the first line. An error turns off the route.
	open   func() (stdoutLogOutput, error)
	output stdoutLogOutput
	opened bool
	// closed is true after standard output closed. Later records cost no encode and no write.
	closed          atomic.Bool
	failureReported bool
	report          func(string)
	// classify reports whether an error of a write means that standard output is closed. A test
	// gives the classifier of another platform.
	classify func(error) bool
}

func newStdoutLogWriter(open func() (stdoutLogOutput, error), report func(string)) *stdoutLogWriter {
	return &stdoutLogWriter{open: open, report: report, classify: stdoutClosedError}
}

func (writer *stdoutLogWriter) isClosed() bool { return writer.closed.Load() }

// write writes one encoded line. It writes the rest of the line after a short write. It never
// panics, and no error reaches the caller.
func (writer *stdoutLogWriter) write(line []byte) {
	if writer.closed.Load() {
		return
	}
	writer.mu.Lock()
	defer writer.mu.Unlock()
	defer func() {
		if recovered := recover(); recovered != nil {
			writer.failed(fmt.Errorf(goTypeFormat, recovered))
		}
	}()
	if writer.closed.Load() {
		return
	}
	if !writer.opened {
		writer.opened = true
		output, err := writer.open()
		if err != nil {
			writer.closeRoute()
			return
		}
		writer.output = output
	}
	for len(line) > 0 {
		count, err := writer.output.Write(line)
		if count > 0 && count <= len(line) {
			line = line[count:]
		}
		if err != nil {
			writer.failed(err)
			return
		}
		if count <= 0 {
			writer.failed(io.ErrShortWrite)
			return
		}
	}
}

// failed applies the error rules of ADR 0131 section 5.2. The caller holds the lock.
func (writer *stdoutLogWriter) failed(err error) {
	if writer.classify(err) {
		writer.closeRoute()
		return
	}
	// The rest of the line is dropped, and the next record writes a new line.
	if writer.failureReported {
		return
	}
	writer.failureReported = true
	detail := fmt.Sprintf(goTypeFormat, err)
	var errno syscall.Errno
	if errors.As(err, &errno) {
		detail = errno.Error()
	}
	writer.safeReport(fmt.Sprintf(stdoutLogFailureReport, detail))
}

func (writer *stdoutLogWriter) closeRoute() {
	if writer.closed.Swap(true) {
		return
	}
	writer.safeReport(stdoutLogClosedReport)
}

// safeReport ignores a failure of the report.
func (writer *stdoutLogWriter) safeReport(message string) {
	defer func() { _ = recover() }()
	writer.report(message)
}

// The Windows errors of a write to a closed or missing pipe or console. The values are the numbers
// of golang.org/x/sys/windows. This file holds them for each platform, so that a test on each
// platform can check the classifier with them.
const (
	windowsErrorInvalidHandle    = 6   // ERROR_INVALID_HANDLE
	windowsErrorBrokenPipe       = 109 // ERROR_BROKEN_PIPE
	windowsErrorNoData           = 232 // ERROR_NO_DATA: the pipe is being closed.
	windowsErrorPipeNotConnected = 233 // ERROR_PIPE_NOT_CONNECTED
)

var windowsStdoutClosedErrnos = []syscall.Errno{
	windowsErrorInvalidHandle,
	windowsErrorBrokenPipe,
	windowsErrorNoData,
	windowsErrorPipeNotConnected,
}

// stdoutClosedError reports whether standard output accepts no more bytes: EPIPE, EBADF, a closed
// file, or a native error of the platform in nativeStdoutClosedErrnos.
func stdoutClosedError(err error) bool {
	return stdoutClosedErrorWith(err, nativeStdoutClosedErrnos)
}

// stdoutClosedErrorWith is stdoutClosedError with the native errors as a parameter.
func stdoutClosedErrorWith(err error, native []syscall.Errno) bool {
	if errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.EBADF) || errors.Is(err, os.ErrClosed) {
		return true
	}
	for _, errno := range native {
		if errors.Is(err, errno) {
			return true
		}
	}
	return false
}

// processWriter is the writer of this process. The first worker that writes a line creates it.
var processWriter atomic.Pointer[stdoutLogWriter]

func processStdoutLogWriter() *stdoutLogWriter {
	if writer := processWriter.Load(); writer != nil {
		return writer
	}
	writer := newStdoutLogWriter(openStandardOutput, reportToStandardError)
	if processWriter.CompareAndSwap(nil, writer) {
		return writer
	}
	return processWriter.Load()
}

// stdoutLogHandler is the slog handler that the worker uses when WorkerOptions.Logger is nil. It is
// the log sink of the worker: it maps the level, checks WORKHORSE_LOG_LEVEL, and gives each line to
// the writer of the process. It reads the event name from the event.name attribute, and uses the
// message as the body.
type stdoutLogHandler struct {
	// threshold is the lowest severity number that standard output gets, or stdoutLogOff.
	threshold int
	resource  stdoutLogResource
	writer    func() *stdoutLogWriter
	// attributes holds the attributes of WithAttrs, with the group prefix in each key.
	attributes []slog.Attr
	// prefix is the group names of WithGroup, each followed by a dot.
	prefix string
}

func newStdoutLogHandler(threshold int, serviceName string) *stdoutLogHandler {
	return &stdoutLogHandler{
		threshold: threshold,
		resource:  stdoutLogResource{serviceName: serviceName, language: stdoutLogLanguage},
		writer:    processStdoutLogWriter,
	}
}

// stdoutSinkSeverity maps a slog level to the severity of a worker record. The catalogue has no
// error record, so the sink writes slog.LevelError and above at WARN (ADR 0131 section 4.3).
func stdoutSinkSeverity(level slog.Level) int {
	switch {
	case level < slog.LevelInfo:
		return stdoutSeverityDebug
	case level < slog.LevelWarn:
		return stdoutSeverityInfo
	default:
		return stdoutSeverityWarn
	}
}

func (handler *stdoutLogHandler) Enabled(_ context.Context, level slog.Level) bool {
	if handler.threshold == stdoutLogOff || stdoutSinkSeverity(level) < handler.threshold {
		return false
	}
	return !handler.writer().isClosed()
}

func (handler *stdoutLogHandler) Handle(ctx context.Context, record slog.Record) (err error) {
	// A failed record never changes the result of an operation.
	defer func() { _ = recover() }()
	if !handler.Enabled(ctx, record.Level) {
		return nil
	}
	writer := handler.writer()
	attributes := make([]slog.Attr, len(handler.attributes), len(handler.attributes)+record.NumAttrs())
	copy(attributes, handler.attributes)
	record.Attrs(func(attribute slog.Attr) bool {
		attributes = appendFlatAttribute(attributes, handler.prefix, attribute)
		return true
	})
	line := stdoutLogRecord{
		time:       record.Time,
		severity:   stdoutSinkSeverity(record.Level),
		body:       record.Message,
		attributes: attributes,
	}
	if line.time.IsZero() {
		line.time = time.Now()
	}
	for _, attribute := range attributes {
		if attribute.Key == eventNameAttribute {
			line.eventName, line.hasEventName = attribute.Value.Resolve().String(), true
		}
	}
	writer.write(appendLogLine(nil, line, handler.resource))
	return nil
}

func (handler *stdoutLogHandler) WithAttrs(attributes []slog.Attr) slog.Handler {
	derived := *handler
	derived.attributes = slices.Clip(handler.attributes)
	for _, attribute := range attributes {
		derived.attributes = appendFlatAttribute(derived.attributes, handler.prefix, attribute)
	}
	return &derived
}

func (handler *stdoutLogHandler) WithGroup(name string) slog.Handler {
	if name == emptyString {
		return handler
	}
	derived := *handler
	derived.prefix = handler.prefix + name + logGroupSeparator
	return &derived
}

// appendFlatAttribute appends attribute with prefix in its key. A group joins its keys with a dot,
// and a group with an empty key adds its attributes without a name, as slog does.
func appendFlatAttribute(dst []slog.Attr, prefix string, attribute slog.Attr) []slog.Attr {
	attribute.Value = attribute.Value.Resolve()
	if attribute.Equal(slog.Attr{}) {
		return dst
	}
	if attribute.Value.Kind() != slog.KindGroup {
		attribute.Key = prefix + attribute.Key
		return append(dst, attribute)
	}
	groupPrefix := prefix
	if attribute.Key != emptyString {
		groupPrefix = prefix + attribute.Key + logGroupSeparator
	}
	for _, member := range attribute.Value.Group() {
		dst = appendFlatAttribute(dst, groupPrefix, member)
	}
	return dst
}
