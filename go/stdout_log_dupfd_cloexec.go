//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package workhorse

import "golang.org/x/sys/unix"

// duplicateStandardDescriptor calls F_DUPFD_CLOEXEC. The call gives the lowest free descriptor from
// 3, with close-on-exec set in the same call.
func duplicateStandardDescriptor(descriptor int) (int, error) {
	return unix.FcntlInt(uintptr(descriptor), unix.F_DUPFD_CLOEXEC, firstDuplicateDescriptor)
}
