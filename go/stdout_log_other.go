//go:build !(aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris || windows)

package workhorse

import (
	"os"
	"syscall"
)

// This file is for js/wasm and wasip1. On these platforms, the Go runtime raises no SIGPIPE for a
// write to descriptor 1 or 2, so the writer uses os.Stdout and os.Stderr (ADR 0131 section 5.3).
// The module does not build for plan9, because plan9 has no syscall.Errno.

// nativeStdoutClosedErrnos is empty: EPIPE, EBADF, and os.ErrClosed are the errors of a closed
// output.
var nativeStdoutClosedErrnos []syscall.Errno

// openStandardOutput returns os.Stdout. If the process has no standard output, os.Stdout is nil,
// and the route is off from the start.
func openStandardOutput() (stdoutLogOutput, error) {
	if os.Stdout == nil {
		return nil, syscall.EBADF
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
