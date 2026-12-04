package workhorse

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestPollingOnlyMonitorNoWarningWhenListenerConnectsWithinGrace(t *testing.T) {
	var warnings atomic.Int32
	monitor := startPollingOnlyMonitor(150*time.Millisecond, func() {
		warnings.Add(1)
	})
	defer monitor.stop()

	time.Sleep(30 * time.Millisecond)
	if got := warnings.Load(); got != 0 {
		t.Fatalf("expected 0 warnings before grace elapsed, got %d", got)
	}

	monitor.onListening(true)
	time.Sleep(160 * time.Millisecond)
	if got := warnings.Load(); got != 0 {
		t.Fatalf("expected 0 warnings after connecting within grace, got %d", got)
	}

	// Stopping before disconnecting must not emit a warning.
	monitor.stop()
	monitor.onListening(false)
	if got := warnings.Load(); got != 0 {
		t.Fatalf("expected 0 warnings on shutdown disconnect, got %d", got)
	}
}

func TestPollingOnlyMonitorWarnsOnceWhenListenerMissesGrace(t *testing.T) {
	var warnings atomic.Int32
	monitor := startPollingOnlyMonitor(60*time.Millisecond, func() {
		warnings.Add(1)
	})
	defer monitor.stop()

	deadline := time.Now().Add(2 * time.Second)
	for warnings.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := warnings.Load(); got != 1 {
		t.Fatalf("expected 1 warning after grace elapsed, got %d", got)
	}

	monitor.onListening(false)
	time.Sleep(50 * time.Millisecond)
	if got := warnings.Load(); got != 1 {
		t.Fatalf("expected warning not to repeat while disconnected, got %d", got)
	}
}

func TestPollingOnlyMonitorWarnsImmediatelyOnDropAndReconnectTransitions(t *testing.T) {
	var warnings atomic.Int32
	monitor := startPollingOnlyMonitor(5*time.Second, func() {
		warnings.Add(1)
	})
	defer monitor.stop()

	// Even a rapid connect+drop before any dispatch wake emits immediately.
	monitor.onListening(true)
	monitor.onListening(false)
	if got := warnings.Load(); got != 1 {
		t.Fatalf("expected 1 warning immediately on connect+drop, got %d", got)
	}

	// Repeated disconnect notifications while still disconnected do not repeat the warning.
	monitor.onListening(false)
	if got := warnings.Load(); got != 1 {
		t.Fatalf("expected warning not to repeat while disconnected, got %d", got)
	}

	// Reconnecting and dropping again warns once more, even without an intervening dispatch wake.
	monitor.onListening(true)
	monitor.onListening(false)
	monitor.onListening(true)
	if got := warnings.Load(); got != 2 {
		t.Fatalf("expected 2 warnings after drop+reconnect transition, got %d", got)
	}
}
