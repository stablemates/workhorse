//go:build windows

package workhorse

import (
	"slices"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

// TestStdoutClosedErrnosMatchWindows checks the numbers of the Windows errors against
// golang.org/x/sys/windows, and that the classifier of this platform uses them.
func TestStdoutClosedErrnosMatchWindows(t *testing.T) {
	want := []syscall.Errno{
		windows.ERROR_INVALID_HANDLE,
		windows.ERROR_BROKEN_PIPE,
		windows.ERROR_NO_DATA,
		windows.ERROR_PIPE_NOT_CONNECTED,
	}
	if !slices.Equal(windowsStdoutClosedErrnos, want) {
		t.Fatalf("windowsStdoutClosedErrnos = %v, want %v", windowsStdoutClosedErrnos, want)
	}
	for _, errno := range want {
		if !stdoutClosedError(errno) {
			t.Fatalf("stdoutClosedError(%v) = false", errno)
		}
	}
}
