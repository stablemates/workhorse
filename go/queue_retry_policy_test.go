package workhorse_test

import (
	"context"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

func storedRetryPolicy(t *testing.T, pool *pgxpool.Pool, taskID string) map[string]any {
	t.Helper()
	var policy map[string]any
	if err := pool.QueryRow(context.Background(), "SELECT retry_policy FROM workhorse.task WHERE id = $1::uuid", taskID).Scan(&policy); err != nil {
		t.Fatal(err)
	}
	return policy
}

func TestQueueDefaultRetryPolicyIsCopiedIntoATaskWithoutAPolicy(t *testing.T) {
	pool := fastTierPool(t, "queue-retry-default")
	ctx := context.Background()
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	queue := workhorse.NewQueue(executor, "go-billing")

	if policy, err := admin.GetQueueRetryPolicy(ctx, "go-billing"); err != nil || policy != nil {
		t.Fatalf("a queue without a default returned %v, %v", policy, err)
	}
	exponential := map[string]any{"type": "exponential", "initialDelayMs": float64(20000), "multiplier": float64(2), "maxDelayMs": float64(600000)}
	stored, err := admin.SetQueueRetryPolicy(ctx, "go-billing", exponential, fastTierAudit())
	if err != nil || !reflect.DeepEqual(stored, exponential) {
		t.Fatalf("SetQueueRetryPolicy returned %v, %v", stored, err)
	}
	if policy, err := admin.GetQueueRetryPolicy(ctx, "go-billing"); err != nil || !reflect.DeepEqual(policy, exponential) {
		t.Fatalf("GetQueueRetryPolicy returned %v, %v", policy, err)
	}

	defaulted, err := queue.Enqueue(ctx, "invoice", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	fixed := map[string]any{"type": "fixed", "delayMs": float64(2000)}
	explicit, err := queue.Enqueue(ctx, "invoice", map[string]any{}, workhorse.EnqueueOptions{RetryPolicy: fixed})
	if err != nil {
		t.Fatal(err)
	}
	if policy := storedRetryPolicy(t, pool, defaulted); !reflect.DeepEqual(policy, exponential) {
		t.Fatalf("the defaulted task stores %v", policy)
	}
	if policy := storedRetryPolicy(t, pool, explicit); !reflect.DeepEqual(policy, fixed) {
		t.Fatalf("the explicit task stores %v", policy)
	}

	if stored, err := admin.SetQueueRetryPolicy(ctx, "go-billing", nil, fastTierAudit()); err != nil || stored != nil {
		t.Fatalf("clearing the default returned %v, %v", stored, err)
	}
	if policy := storedRetryPolicy(t, pool, defaulted); !reflect.DeepEqual(policy, exponential) {
		t.Fatalf("clearing the default changed an accepted task to %v", policy)
	}
	later, err := queue.Enqueue(ctx, "invoice", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if policy := storedRetryPolicy(t, pool, later); policy != nil {
		t.Fatalf("a task after the clear stores %v", policy)
	}
	if _, err := admin.GetQueueRetryPolicy(ctx, ""); err == nil || err.Error() != "queue must be a non-empty string" {
		t.Fatalf("an empty queue name returned %v", err)
	}
	if _, err := admin.SetQueueRetryPolicy(ctx, "", nil, fastTierAudit()); err == nil || err.Error() != "queue must be a non-empty string" {
		t.Fatalf("an empty queue name in the setter returned %v", err)
	}

	_, err = admin.SetQueueRetryPolicy(ctx, "go-billing", map[string]any{"type": "fixed", "delayMs": 1, "multiplier": 2}, fastTierAudit())
	if err == nil || !strings.Contains(err.Error(), "fixed retryPolicy requires exactly type and delayMs") {
		t.Fatalf("an invalid policy returned %v", err)
	}
	// Exponential jitter waits for 2.0.0 (ADR 0130), so PostgreSQL rejects the key.
	withJitter := map[string]any{"type": "exponential", "initialDelayMs": 1, "multiplier": 2, "maxDelayMs": 2, "jitter": true}
	_, err = admin.SetQueueRetryPolicy(ctx, "go-billing", withJitter, fastTierAudit())
	if err == nil || !strings.Contains(err.Error(), "exponential retryPolicy requires exactly type, initialDelayMs, multiplier, and maxDelayMs") {
		t.Fatalf("a policy with jitter returned %v", err)
	}
	if _, err := queue.Enqueue(ctx, "invoice", map[string]any{}, workhorse.EnqueueOptions{RetryPolicy: withJitter}); err == nil || !strings.Contains(err.Error(), "exponential retryPolicy requires exactly type, initialDelayMs, multiplier, and maxDelayMs") {
		t.Fatalf("an enqueue with jitter returned %v", err)
	}
}
