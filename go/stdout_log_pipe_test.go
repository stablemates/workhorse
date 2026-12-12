//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package workhorse_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

// These tests start the test binary again as a child, with a real pipe on its standard output. The
// environment variable stdoutLogHelperVariable selects the helper that the child runs. The child
// ends with os.Exit, so the testing package writes nothing to its standard output.

const (
	stdoutLogHelperVariable   = "WORKHORSE_TEST_STDOUT_LOG_HELPER"
	stdoutLogDatabaseVariable = "WORKHORSE_TEST_STDOUT_LOG_DATABASE_URL"
	stdoutLogTaskVariable     = "WORKHORSE_TEST_STDOUT_LOG_TASK_ID"
	stdoutLogCopyVariable     = "WORKHORSE_TEST_STDOUT_LOG_COPY"
	stdoutLogQueue            = "go-stdout-log-pipe"
	stdoutLogClosedReport     = "Workhorse stopped writing log records because standard output is closed"
	realPipeLines             = 2_000
)

// stdoutLogChild is one child process of the test binary.
type stdoutLogChild struct {
	command *exec.Cmd
	stdin   io.WriteCloser
	stdout  io.ReadCloser
	stderr  *lockedBuffer
}

func startStdoutLogChild(t *testing.T, helper string, environment ...string) *stdoutLogChild {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestStdoutLogHelper$", "-test.count=1")
	command.Env = append(os.Environ(), stdoutLogHelperVariable+"="+helper)
	command.Env = append(command.Env, environment...)
	stdin, err := command.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := &lockedBuffer{}
	command.Stderr = stderr
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	return &stdoutLogChild{command: command, stdin: stdin, stdout: stdout, stderr: stderr}
}

// wait checks that the child exited with status 0, and not by a signal such as SIGPIPE.
func (child *stdoutLogChild) wait(t *testing.T) {
	t.Helper()
	err := child.command.Wait()
	if status, ok := child.command.ProcessState.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		t.Fatalf("the child ended by signal %v; standard error:\n%s", status.Signal(), child.stderr.String())
	}
	if err != nil {
		t.Fatalf("the child failed: %v; standard error:\n%s", err, child.stderr.String())
	}
}

// TestStdoutLogHelper runs in the child only.
func TestStdoutLogHelper(t *testing.T) {
	helper := os.Getenv(stdoutLogHelperVariable)
	if helper == "" {
		t.Skip("runs only as the child of a TestStdoutLog test")
	}
	if err := runStdoutLogHelper(helper); err != nil {
		fmt.Fprintln(os.Stderr, "helper failed:", err)
		os.Exit(3)
	}
	os.Exit(0)
}

func runStdoutLogHelper(helper string) error {
	switch helper {
	case "closed-stderr":
		worker, done, err := handlerRecordWorker()
		if err != nil {
			return err
		}
		defer done()
		// The parent closes stdin after it closed the read end of standard output.
		_, _ = io.Copy(io.Discard, os.Stdin)
		// The Go runtime gives /dev/null to a descriptor from 0 to 2 that is closed at the start, so
		// the child closes descriptor 2 itself, just before the first record. Thus no other file
		// takes descriptor 2, and syscall.Dup(1) would give it.
		if err := syscall.Close(2); err != nil {
			return err
		}
		writeHandlerRecords(worker, 0, 10)
		return nil
	case "real-pipe":
		worker, done, err := handlerRecordWorker()
		if err != nil {
			return err
		}
		defer done()
		writeHandlerRecords(worker, 0, realPipeLines)
		_, _ = io.Copy(io.Discard, os.Stdin)
		writeHandlerRecords(worker, realPipeLines, 10)
		return nil
	case "closed-pipe-worker":
		return runClosedPipeWorker()
	case "one-shot", "long-run":
		return runOneShotWorker(helper == "long-run")
	}
	return fmt.Errorf("unknown helper %q", helper)
}

// handlerRecordWorker makes a worker without a logger. pgxpool connects lazily, so the worker needs
// no database.
func handlerRecordWorker() (*workhorse.Worker, func(), error) {
	pool, err := pgxpool.New(context.Background(), "postgres://unused@127.0.0.1:1/unused")
	if err != nil {
		return nil, nil, err
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: stdoutLogQueue})
	if err != nil {
		pool.Close()
		return nil, nil, err
	}
	return worker, pool.Close, nil
}

// writeHandlerRecords writes count debug records: each Handle call writes
// workhorse.handler.registered with the task type type-<index>.
func writeHandlerRecords(worker *workhorse.Worker, first, count int) {
	for index := first; index < first+count; index++ {
		worker.Handle(fmt.Sprintf("type-%05d", index), func(context.Context, any, *workhorse.HandlerContext) (any, error) {
			return nil, nil
		})
	}
}

func helperPool() (*pgxpool.Pool, error) {
	config, err := pgxpool.ParseConfig(os.Getenv(stdoutLogDatabaseVariable))
	if err != nil {
		return nil, err
	}
	config.MaxConns = 4
	return pgxpool.NewWithConfig(context.Background(), config)
}

// runClosedPipeWorker claims one task whose handler runs for 6 s, with a lease of 2 s. The parent
// closes the read end of standard output while the worker runs.
func runClosedPipeWorker() error {
	pool, err := helperPool()
	if err != nil {
		return err
	}
	defer pool.Close()
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue:         stdoutLogQueue,
		WorkerName:    new("closed-pipe-worker"),
		LeaseDuration: 2 * time.Second,
		PollingOnly:   true,
	})
	if err != nil {
		return err
	}
	worker.Handle("slow", func(ctx context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		select {
		case <-time.After(6 * time.Second):
			return map[string]any{}, nil
		case <-ctx.Done():
			return nil, context.Cause(ctx)
		}
	})
	processed, err := worker.RunOnce(context.Background())
	if err != nil {
		return err
	}
	if !processed {
		return errors.New("the worker processed no task")
	}
	return nil
}

// runOneShotWorker runs one public run path on one successful task, and the process ends as the
// path ends. The writer gives a copy of each line to the copy file before standard output.
func runOneShotWorker(longRun bool) error {
	copyFile, err := os.Create(os.Getenv(stdoutLogCopyVariable))
	if err != nil {
		return err
	}
	workhorse.RecordStdoutLogForTest(copyFile)
	pool, err := helperPool()
	if err != nil {
		return err
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue:        stdoutLogQueue,
		WorkerName:   new("one-shot-worker"),
		PollingOnly:  true,
		PollInterval: 10 * time.Millisecond,
	})
	if err != nil {
		return err
	}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	worker.Handle("succeed", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		if longRun {
			stop()
		}
		return map[string]any{}, nil
	})
	if longRun {
		return worker.Run(ctx)
	}
	processed, err := worker.RunOnce(ctx)
	if err == nil && !processed {
		err = errors.New("the worker processed no task")
	}
	return err
}

// readStdoutRecord reads one line of the child and parses it.
func readStdoutRecord(t *testing.T, reader *bufio.Reader) (map[string]any, []byte) {
	t.Helper()
	line, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read a line: %v: %q", err, line)
	}
	var record map[string]any
	if err := json.Unmarshal(line, &record); err != nil {
		t.Fatalf("a line is not one JSON object: %v: %q", err, line)
	}
	return record, line
}

// TestStdoutLogClosedStderr: with descriptor 2 closed and the reader of standard output gone, the
// writer gets EPIPE back and the child exits 0. With syscall.Dup(1), the duplicate is descriptor 2,
// and the Go runtime stops the child with SIGPIPE.
func TestStdoutLogClosedStderr(t *testing.T) {
	child := startStdoutLogChild(t, "closed-stderr", "WORKHORSE_LOG_LEVEL=debug")
	if err := child.stdout.Close(); err != nil {
		t.Fatal(err)
	}
	if err := child.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	child.wait(t)
}

// [real pipe]: with a slow reader, each line arrives complete and in order. When the parent closes
// the read end, the child exits 0 and reports the closed output once.
func TestStdoutLogRealPipe(t *testing.T) {
	child := startStdoutLogChild(t, "real-pipe", "WORKHORSE_LOG_LEVEL=debug")
	reader := bufio.NewReader(child.stdout)
	for index := range realPipeLines {
		// The reader is slower than the writer, so the pipe fills and the writer waits.
		if index%100 == 0 {
			time.Sleep(5 * time.Millisecond)
		}
		record, line := readStdoutRecord(t, reader)
		attributes, _ := record["attributes"].(map[string]any)
		if want := fmt.Sprintf("type-%05d", index); attributes["workhorse.task.type"] != want {
			t.Fatalf("line %d is %q, want the record of %s", index, line, want)
		}
	}
	if err := child.stdout.Close(); err != nil {
		t.Fatal(err)
	}
	if err := child.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	child.wait(t)
	if count := strings.Count(child.stderr.String(), stdoutLogClosedReport); count != 1 {
		t.Fatalf("the child reported the closed output %d times:\n%s", count, child.stderr.String())
	}
}

// TestStdoutLogClosedPipeKeepsWorkerAlive: the parent closes the read end of standard output after
// the first line. The worker still renews its lease, settles the task, and exits 0, not by SIGPIPE.
func TestStdoutLogClosedPipeKeepsWorkerAlive(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "stdout-log-closed-pipe")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), stdoutLogQueue)
	taskID, err := queue.Enqueue(ctx, "slow", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	observer := observeDatabase(t, ctx, databaseURL)
	admin := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool))

	child := startStdoutLogChild(t, "closed-pipe-worker",
		"WORKHORSE_LOG_LEVEL=debug", stdoutLogDatabaseVariable+"="+databaseURL)
	readStdoutRecord(t, bufio.NewReader(child.stdout))
	if err := child.stdout.Close(); err != nil {
		t.Fatal(err)
	}
	// The lease that the worker holds after the close must be renewed.
	deadline := time.Now().Add(30 * time.Second)
	for {
		task, err := admin.GetTask(ctx, taskID)
		if err != nil {
			t.Fatal(err)
		}
		if task != nil && task.State == workhorse.TaskActive {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the worker did not claim the task; standard error:\n%s", child.stderr.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
	afterClose := leaseExpiry(t, ctx, observer, taskID)
	waitForLeaseRenewal(t, ctx, observer, taskID, afterClose, 5*time.Second)
	_ = child.stdin.Close()
	child.wait(t)
	task, err := admin.GetTask(ctx, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if task == nil || task.State != workhorse.TaskSucceeded {
		t.Fatalf("task = %+v, want succeeded", task)
	}
	if count := strings.Count(child.stderr.String(), stdoutLogClosedReport); count != 1 {
		t.Fatalf("the child reported the closed output %d times:\n%s", count, child.stderr.String())
	}
}

// [one-shot exit]: the last eligible record of a run path is complete on standard output when the
// path returns, so a process that ends with the path loses no line (ADR 0131 section 5.7).
func TestStdoutLogOneShotExit(t *testing.T) {
	for _, test := range []struct {
		name   string
		helper string
		level  string
		// want holds the events that must appear in this order. Other records can come between.
		want []string
	}{
		{"RunOnce default", "one-shot", "", []string{"workhorse.task.execution_finished"}},
		{"RunOnce debug", "one-shot", "debug", []string{
			"workhorse.task.execution_finished", "workhorse.handler.finished",
		}},
		{"Run default", "long-run", "", []string{"workhorse.task.execution_finished", "workhorse.worker.stopped"}},
		{"Run debug", "long-run", "debug", []string{
			"workhorse.task.execution_finished", "workhorse.handler.finished", "workhorse.worker.stopped",
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "stdout-log-"+test.helper+test.level)
			ctx := context.Background()
			pool, err := pgxpool.New(ctx, databaseURL)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(pool.Close)
			queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), stdoutLogQueue)
			if _, err := queue.Enqueue(ctx, "succeed", map[string]any{}); err != nil {
				t.Fatal(err)
			}
			copyPath := filepath.Join(t.TempDir(), "copy.ndjson")
			child := startStdoutLogChild(t, test.helper,
				"WORKHORSE_LOG_LEVEL="+test.level,
				stdoutLogDatabaseVariable+"="+databaseURL,
				stdoutLogCopyVariable+"="+copyPath)
			_ = child.stdin.Close()
			output, err := io.ReadAll(child.stdout)
			if err != nil {
				t.Fatal(err)
			}
			child.wait(t)
			copied, err := os.ReadFile(copyPath)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.HasSuffix(output, []byte("\n")) || !bytes.Equal(output, copied) {
				t.Fatalf("standard output is not the lines that the writer got:\n%s\ncopy:\n%s", output, copied)
			}
			next := 0
			for _, line := range bytes.Split(bytes.TrimSuffix(copied, []byte("\n")), []byte("\n")) {
				var record map[string]any
				if err := json.Unmarshal(line, &record); err != nil {
					t.Fatalf("a line is not JSON: %v: %s", err, line)
				}
				if test.level == "" && record["severityText"] == "DEBUG" {
					t.Fatalf("the default threshold wrote a DEBUG record: %s", line)
				}
				if next < len(test.want) && record["eventName"] == test.want[next] {
					if next == 0 {
						attributes, _ := record["attributes"].(map[string]any)
						if attributes["workhorse.handler.outcome"] != "succeeded" {
							t.Fatalf("execution record = %s", line)
						}
					}
					next++
				}
			}
			if next != len(test.want) {
				t.Fatalf("the copy has %d of the events %v in order:\n%s", next, test.want, copied)
			}
		})
	}
}
