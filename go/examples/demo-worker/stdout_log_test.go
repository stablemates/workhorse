package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// The demo gives the worker no logger, so each worker record goes to standard output as one JSON
// line (ADR 0131). The test runs the worker in a child process, because the SDK writes to the
// standard output of the process.
func TestWorkerWithoutALoggerWritesItsRecordsToStandardOutput(t *testing.T) {
	if os.Getenv("WORKHORSE_DEMO_STDOUT_CHILD") == "1" {
		pool, err := pgxpool.New(context.Background(), "postgres://unused@127.0.0.1:1/unused")
		if err != nil {
			t.Fatal(err)
		}
		defer pool.Close()
		if _, err := newWorker(pool, time.Second, "demo-go-stdout", nil); err != nil {
			t.Fatal(err)
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWorkerWithoutALoggerWritesItsRecordsToStandardOutput$")
	child.Env = append(os.Environ(),
		"WORKHORSE_DEMO_STDOUT_CHILD=1",
		"WORKHORSE_LOG_LEVEL=debug",
		"OTEL_SERVICE_NAME=workhorse-demo-worker-go",
	)
	output, err := child.Output()
	if err != nil {
		t.Fatalf("child failed: %v\n%s", err, output)
	}
	registered := 0
	scanner := bufio.NewScanner(bytes.NewReader(output))
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var record struct {
			EventName string            `json:"eventName"`
			Resource  map[string]string `json:"resource"`
			Scope     map[string]string `json:"scope"`
		}
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("line is not JSON: %q: %v", line, err)
		}
		if record.Scope["name"] != "workhorse" || record.Resource["service.name"] != "workhorse-demo-worker-go" {
			t.Fatalf("unexpected record: %q", line)
		}
		if record.EventName == "workhorse.handler.registered" {
			registered++
		}
	}
	if registered != 2 {
		t.Fatalf("expected two handler records on standard output, got %d:\n%s", registered, output)
	}
}
