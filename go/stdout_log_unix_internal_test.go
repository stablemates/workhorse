//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package workhorse

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestDuplicateWithSeparateCloseOnExec checks the AIX duplicate on each Unix platform: the
// duplicate has a number of 3 or more and close-on-exec, and a write to it reaches descriptor 1's
// file.
func TestDuplicateWithSeparateCloseOnExec(t *testing.T) {
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reader.Close() }()
	defer func() { _ = writer.Close() }()
	duplicate, err := duplicateWithSeparateCloseOnExec(int(writer.Fd()))
	if err != nil {
		t.Fatal(err)
	}
	file := os.NewFile(uintptr(duplicate), stdoutDuplicateName)
	defer func() { _ = file.Close() }()
	if duplicate < firstDuplicateDescriptor {
		t.Fatalf("duplicate = %d, want 3 or more", duplicate)
	}
	flags, err := unix.FcntlInt(uintptr(duplicate), unix.F_GETFD, 0)
	if err != nil {
		t.Fatal(err)
	}
	if flags&unix.FD_CLOEXEC == 0 {
		t.Fatalf("flags = %#x, want FD_CLOEXEC", flags)
	}
	if _, err := file.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	buffer := make([]byte, 1)
	if _, err := reader.Read(buffer); err != nil || buffer[0] != 'x' {
		t.Fatalf("read %q, %v", buffer, err)
	}
	if _, err := duplicateWithSeparateCloseOnExec(-1); err == nil {
		t.Fatal("a duplicate of descriptor -1 did not fail")
	}
}

// TestDuplicateWithSeparateCloseOnExecSkipsFreeLowDescriptors runs the duplicate in a child that
// closed descriptor 0. With a minimum below 3, the duplicate would get number 0, and a closed pipe
// could then raise SIGPIPE through Go's standard stream check.
func TestDuplicateWithSeparateCloseOnExecSkipsFreeLowDescriptors(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(
		ctx, os.Args[0], "-test.run=^TestDuplicateLowDescriptorHelper$", "-test.count=1", "-test.v",
	)
	command.Env = append(os.Environ(), "WORKHORSE_TEST_DUPLICATE_HELPER=1")
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("helper failed: %v\n%s", err, output)
	}
	if !strings.Contains(string(output), "duplicate-ok") {
		t.Fatalf("helper did not report a result:\n%s", output)
	}
}

// TestDuplicateLowDescriptorHelper runs in the child only.
func TestDuplicateLowDescriptorHelper(t *testing.T) {
	if os.Getenv("WORKHORSE_TEST_DUPLICATE_HELPER") != "1" {
		t.Skip("runs only as the child of TestDuplicateWithSeparateCloseOnExecSkipsFreeLowDescriptors")
	}
	if err := unix.Close(0); err != nil {
		t.Fatal(err)
	}
	duplicate, err := duplicateWithSeparateCloseOnExec(1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = unix.Close(duplicate) }()
	if duplicate < firstDuplicateDescriptor {
		t.Fatalf("duplicate = %d with descriptor 0 free, want 3 or more", duplicate)
	}
	t.Log("duplicate-ok " + strconv.Itoa(duplicate))
}
