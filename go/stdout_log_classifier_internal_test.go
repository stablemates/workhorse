package workhorse

import (
	"errors"
	"io"
	"os"
	"syscall"
	"testing"
)

// TestStdoutClosedErrorClassifier checks each error that turns off the route, with the native
// errors of Unix (none) and of Windows. The Windows errors are syscall.Errno values, so the test
// runs on each platform.
func TestStdoutClosedErrorClassifier(t *testing.T) {
	wrap := func(err error) error { return &os.PathError{Op: "write", Path: stdoutDuplicateName, Err: err} }
	type check struct {
		name   string
		err    error
		closed bool
	}
	portable := []check{
		{"EPIPE", syscall.EPIPE, true},
		{"wrapped EPIPE", wrap(syscall.EPIPE), true},
		{"EBADF", syscall.EBADF, true},
		{"wrapped EBADF", wrap(syscall.EBADF), true},
		{"closed file", os.ErrClosed, true},
		{"wrapped closed file", wrap(os.ErrClosed), true},
		{"short write", io.ErrShortWrite, false},
		{"other error", errors.New("disk full"), false},
		{"nil", nil, false},
	}
	platforms := []struct {
		name   string
		native []syscall.Errno
		extra  []check
	}{
		{"unix", nil, []check{
			// A Windows error number is not a closed output on Unix.
			{"errno 109", syscall.Errno(windowsErrorBrokenPipe), false},
			{"errno 232", syscall.Errno(windowsErrorNoData), false},
		}},
		{"windows", windowsStdoutClosedErrnos, []check{
			{"ERROR_INVALID_HANDLE", syscall.Errno(windowsErrorInvalidHandle), true},
			{"wrapped ERROR_INVALID_HANDLE", wrap(syscall.Errno(windowsErrorInvalidHandle)), true},
			{"ERROR_BROKEN_PIPE", syscall.Errno(windowsErrorBrokenPipe), true},
			{"wrapped ERROR_BROKEN_PIPE", wrap(syscall.Errno(windowsErrorBrokenPipe)), true},
			{"ERROR_NO_DATA", syscall.Errno(windowsErrorNoData), true},
			{"wrapped ERROR_NO_DATA", wrap(syscall.Errno(windowsErrorNoData)), true},
			{"ERROR_PIPE_NOT_CONNECTED", syscall.Errno(windowsErrorPipeNotConnected), true},
			{"wrapped ERROR_PIPE_NOT_CONNECTED", wrap(syscall.Errno(windowsErrorPipeNotConnected)), true},
			{"ERROR_ACCESS_DENIED", syscall.Errno(5), false},
		}},
	}
	for _, platform := range platforms {
		for _, item := range append(append([]check(nil), portable...), platform.extra...) {
			t.Run(platform.name+"/"+item.name, func(t *testing.T) {
				if got := stdoutClosedErrorWith(item.err, platform.native); got != item.closed {
					t.Fatalf("stdoutClosedErrorWith(%v) = %t, want %t", item.err, got, item.closed)
				}
			})
		}
	}
}

// TestStdoutLogWriterTurnsOffTheRouteAfterWindowsPipeErrors checks that the writer applies the
// Windows errors through the classifier: each turns off the route with one report.
func TestStdoutLogWriterTurnsOffTheRouteAfterWindowsPipeErrors(t *testing.T) {
	for _, errno := range windowsStdoutClosedErrnos {
		t.Run(errno.Error(), func(t *testing.T) {
			var reports reportRecorder
			writer := newStdoutLogWriter(func() (stdoutLogOutput, error) {
				return failingOutput{&os.PathError{Op: "write", Path: "/dev/stdout", Err: errno}}, nil
			}, reports.report)
			writer.classify = func(err error) bool { return stdoutClosedErrorWith(err, windowsStdoutClosedErrnos) }
			writer.write([]byte("{}\n"))
			writer.write([]byte("{}\n"))
			if !writer.isClosed() {
				t.Fatal("the route is still on")
			}
			if got := reports.all(); len(got) != 1 || got[0] != stdoutLogClosedReport {
				t.Fatalf("reports = %q", got)
			}
		})
	}
}

type failingOutput struct{ err error }

func (output failingOutput) Write([]byte) (int, error) { return 0, output.err }
