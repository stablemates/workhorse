package workhorse_test

import (
	"context"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// unfilteredClaimFunctions are the two claim functions that take a task-type filter, with the
// header and the call that withoutTaskTypeFilter gives each replacement.
var unfilteredClaimFunctions = []struct {
	name      string
	signature string
	header    string
	call      string
}{
	{
		name:      "claim_many_v2",
		signature: "text,text,integer,integer,text[]",
		header: `workhorse.claim_many_v2(p_queue_name text, p_worker_id text, p_limit integer,
			p_lease_ms integer DEFAULT 30000, p_task_types text[] DEFAULT NULL)
			RETURNS TABLE (task_id uuid, task_type text, priority integer, payload jsonb,
			contract_version text, result_max_bytes integer, redact_error_details boolean,
			trace_context jsonb, attempt integer, max_attempts integer, retry_policy jsonb,
			deadline_at timestamptz, execution_timeout_ms bigint, attempt_timeout_at timestamptz,
			fence_token bigint, lease_expires_at timestamptz)`,
		call: "p_queue_name, p_worker_id, p_limit, p_lease_ms, NULL",
	},
	{
		name:      "complete_many_and_claim_v2",
		signature: "text,uuid[],bigint[],jsonb[],text,integer,integer,text[]",
		header: `workhorse.complete_many_and_claim_v2(p_worker_id text, p_task_ids uuid[],
			p_fence_tokens bigint[], p_results jsonb[], p_queue_name text, p_limit integer,
			p_lease_ms integer DEFAULT 30000, p_task_types text[] DEFAULT NULL)
			RETURNS TABLE (accepted uuid[], task_id uuid, task_type text, priority integer,
			payload jsonb, contract_version text, result_max_bytes integer,
			redact_error_details boolean, trace_context jsonb, attempt integer, max_attempts integer,
			retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
			attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz)`,
		call: "p_worker_id, p_task_ids, p_fence_tokens, p_results, p_queue_name, p_limit, p_lease_ms, NULL",
	},
}

// withoutTaskTypeFilter makes the claim functions of a scratch database ignore their task-type
// filter (SM-2085). A worker of this release names the types of its handlers in each claim, so it
// does not claim a task of another type. A test of the release of such a task uses this helper. It
// stands in for a worker of an earlier release, whose claims named no types. The scratch database
// belongs to the test, so the helper does not restore the functions.
func withoutTaskTypeFilter(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := context.Background()
	for _, function := range unfilteredClaimFunctions {
		original := "workhorse.protocol_original_" + function.name
		if _, err := pool.Exec(ctx, fmt.Sprintf(
			`DO $copy$ BEGIN EXECUTE replace(pg_get_functiondef('workhorse.%s(%s)'::regprocedure),
				'FUNCTION workhorse.%s(', 'FUNCTION %s('); END $copy$`,
			function.name, function.signature, function.name, original,
		)); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, fmt.Sprintf(
			`CREATE OR REPLACE FUNCTION %s LANGUAGE plpgsql AS $unfiltered$
				BEGIN RETURN QUERY SELECT * FROM %s(%s); END; $unfiltered$`,
			function.header, original, function.call,
		)); err != nil {
			t.Fatal(err)
		}
	}
}
