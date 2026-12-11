//go:build windows

package workhorse

import (
	"os"
	"syscall"
)

// Windows has no SIGPIPE, so the writer uses os.Stdout and os.Stderr (ADR 0131 section 5.3). A
// write to a closed pipe gives a Windows error and not EPIPE. nativeStdoutClosedErrnos holds these
// errors, so that they turn off the route.
var nativeStdoutClosedErrnos = windowsStdoutClosedErrnos

// openStandardOutput returns os.Stdout. If the process has no standard output handle, os.Stdout is
// nil, and the route is off from the start.
func openStandardOutput() (stdoutLogOutput, error) {
	if os.Stdout == nil {
		return nil, syscall.Errno(windowsErrorInvalidHandle)
	}
	return os.Stdout, nil
}

// reportToStandardError writes one line to os.Stderr. It ignores a failure of the write.
func reportToStandardError(message string) {
	if os.Stderr == nil {
		return
	}
	_, _ = os.Stderr.Write(append([]byte(message), '\n'))
}
