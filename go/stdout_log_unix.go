//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package workhorse

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// The Go runtime raises SIGPIPE when a write through an *os.File on descriptor 1 or 2 gets EPIPE,
// and the default action of that signal stops the process. A write to another descriptor gets
// EPIPE back as an error. Thus the writer writes to a duplicate of descriptor 1 with a number of 3
// or more (ADR 0131 section 5.3). syscall.Dup is not safe: it gives the lowest free descriptor,
// which is 2 when descriptor 2 is closed. duplicateStandardDescriptor gives the lowest free
// descriptor from 3, with close-on-exec set.

const firstDuplicateDescriptor = 3

// nativeStdoutClosedErrnos is empty on Unix: EPIPE and EBADF are the errors of a closed output.
var nativeStdoutClosedErrnos []syscall.Errno

// openStandardOutput duplicates descriptor 1. If the duplicate fails, for example with EBADF
// because descriptor 1 is closed, the route is off from the start.
func openStandardOutput() (stdoutLogOutput, error) {
	descriptor, err := duplicateStandardDescriptor(unix.Stdout)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(descriptor), stdoutDuplicateName), nil
}

// reportToStandardError writes one line to a duplicate of descriptor 2 that it makes in the same
// way. If the duplicate fails, it makes no report. It ignores a failure of the write.
func reportToStandardError(message string) {
	descriptor, err := duplicateStandardDescriptor(unix.Stderr)
	if err != nil {
		return
	}
	file := os.NewFile(uintptr(descriptor), stderrDuplicateName)
	defer func() { _ = file.Close() }()
	_, _ = file.Write(append([]byte(message), '\n'))
}

// duplicateWithSeparateCloseOnExec is the duplicate for a platform without F_DUPFD_CLOEXEC in
// golang.org/x/sys/unix. F_DUPFD gives the lowest free descriptor from 3, and F_SETFD then sets
// close-on-exec. The function holds the read lock of syscall.ForkLock across the two calls. The Go
// runtime holds the write lock of syscall.ForkLock when it starts a child process, so no child
// process gets the duplicate between the two calls.
func duplicateWithSeparateCloseOnExec(descriptor int) (int, error) {
	syscall.ForkLock.RLock()
	defer syscall.ForkLock.RUnlock()
	duplicate, err := unix.FcntlInt(uintptr(descriptor), unix.F_DUPFD, firstDuplicateDescriptor)
	if err != nil {
		return -1, err
	}
	if _, err := unix.FcntlInt(uintptr(duplicate), unix.F_SETFD, unix.FD_CLOEXEC); err != nil {
		_ = unix.Close(duplicate)
		return -1, err
	}
	return duplicate, nil
}
