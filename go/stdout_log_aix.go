//go:build aix

package workhorse

// golang.org/x/sys/unix has no F_DUPFD_CLOEXEC for AIX. Thus AIX uses F_DUPFD and then F_SETFD,
// under the read lock of syscall.ForkLock (ADR 0131 section 5.3).
func duplicateStandardDescriptor(descriptor int) (int, error) {
	return duplicateWithSeparateCloseOnExec(descriptor)
}
