package workhorse

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

type cooldownExecutor struct {
	rows  []Row
	calls [][]any
}

func (executor *cooldownExecutor) Query(_ context.Context, statement string, arguments ...any) ([]Row, error) {
	executor.calls = append(executor.calls, arguments)
	if statement != protocolStatementRegistry["cooldown_v1"] {
		return nil, errors.New("unexpected cooldown statement")
	}
	return executor.rows, nil
}

func TestCooldownRoundsHalfUpAndUsesTheMemberFence(t *testing.T) {
	until := time.Now()
	executor := &cooldownExecutor{rows: []Row{{"status": "applied", "cooldown_until": until}}}
	handler := &HandlerContext{
		Task: ClaimedTask{ID: "task", FenceToken: 7}, workerID: "worker", context: t.Context(), executor: executor,
	}
	member := &BatchHandlerContext{handler: handler}
	name := strings.Repeat("é", 128)
	for _, test := range []struct {
		delay time.Duration
		want  int64
	}{
		{500 * time.Microsecond, 1},
		{1500 * time.Microsecond, 2},
		{24*time.Hour + 499999*time.Nanosecond, 86_400_000},
	} {
		got, err := member.Cooldown(name, test.delay)
		if err != nil || got == nil || !got.Equal(until) {
			t.Fatalf("Cooldown(%s) = %v, %v", test.delay, got, err)
		}
		want := []any{"task", "worker", int64(7), name, test.want}
		if args := executor.calls[len(executor.calls)-1]; !slices.Equal(args, want) {
			t.Fatalf("Cooldown(%s) arguments = %v, want %v", test.delay, args, want)
		}
	}
	executor.rows = []Row{{"status": "stale", "cooldown_until": nil}}
	if _, err := member.Cooldown(name, time.Second); !errors.Is(err, ErrLeaseLost) {
		t.Fatalf("stale cooldown: %v", err)
	}
	for _, rows := range [][]Row{nil, {{}, {}}, {{"status": "applied", "cooldown_until": nil}}, {{"status": "unknown"}}} {
		executor.rows = rows
		if _, err := handler.Cooldown(name, time.Second); err == nil {
			t.Fatalf("accepted invalid cooldown response: %v", rows)
		}
	}
}

func TestCooldownRefusesInvalidArgumentsAndInactiveAttemptsBeforeSQL(t *testing.T) {
	executor := &cooldownExecutor{}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	handler := &HandlerContext{context: ctx, executor: executor}
	for _, name := range []string{"", "a\x00b", "\xff", strings.Repeat("é", 128) + "a"} {
		if _, err := handler.Cooldown(name, time.Second); err == nil {
			t.Fatalf("accepted budget name %q", name)
		}
	}
	for _, delay := range []time.Duration{-1, 0, 499999 * time.Nanosecond, 24*time.Hour + 500*time.Microsecond, 1<<63 - 1} {
		if _, err := handler.Cooldown("account", delay); err == nil {
			t.Fatalf("accepted delay %s", delay)
		}
	}
	handler.Task.fastTier = true
	var unsupported *FastTierUnsupportedError
	if _, err := handler.Cooldown("account", time.Second); !errors.As(err, &unsupported) || unsupported.Feature != "cooldown" {
		t.Fatalf("fast-tier cooldown: %v", err)
	}
	handler.Task.fastTier = false
	cancel()
	if _, err := handler.Cooldown("account", time.Second); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled cooldown: %v", err)
	}
	if len(executor.calls) != 0 {
		t.Fatalf("unexpected statements: %v", executor.calls)
	}
}
