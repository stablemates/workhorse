import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import {
  assertSchemaCompatible,
  PROTOCOL_VERSION,
  SchemaCompatibilityError,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";
import { parseSqlSchema } from "../../../scripts/sql-surface.js";

const { pool, queue } = createIntegrationTestContext(import.meta.url, {
  schemaProvisioning: "install",
});
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("schema installation", () => {
  it("uses UUIDv7 identities for partitioned history", async () => {
    const generated = await pool.query<{ id: string }>(
      "SELECT workhorse.uuid_v7_v1()::text AS id FROM generate_series(1, 100)",
    );
    expect(new Set(generated.rows.map((row) => row.id)).size).toBe(100);
    expect(
      generated.rows.every((row) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.id),
      ),
    ).toBe(true);

    const columns = await pool.query<{
      table_name: string;
      data_type: string;
      column_default: string;
    }>(`SELECT table_name, data_type, column_default
          FROM information_schema.columns
         WHERE table_schema = 'workhorse'
           AND (table_name, column_name) IN (
             ('task_event', 'event_id'), ('attempt_history', 'attempt_id')
           )
         ORDER BY table_name`);
    expect(columns.rows).toEqual([
      {
        table_name: "attempt_history",
        data_type: "uuid",
        column_default: "uuid_v7_v1()",
      },
      {
        table_name: "task_event",
        data_type: "uuid",
        column_default: "uuid_v7_v1()",
      },
    ]);

    const primaryKeys = await pool.query<{ table_name: string; columns: string[] }>(`
      SELECT relation.relname AS table_name,
             array_agg(attribute.attname::text ORDER BY key.ordinality) AS columns
        FROM pg_constraint constraint_row
        JOIN pg_class relation ON relation.oid = constraint_row.conrelid
        JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
        CROSS JOIN LATERAL unnest(constraint_row.conkey) WITH ORDINALITY key(attnum, ordinality)
        JOIN pg_attribute attribute
          ON attribute.attrelid = relation.oid AND attribute.attnum = key.attnum
       WHERE namespace.nspname = 'workhorse'
         AND relation.relname IN ('task_event', 'attempt_history')
         AND constraint_row.contype = 'p'
       GROUP BY relation.relname
       ORDER BY relation.relname`);
    expect(primaryKeys.rows).toEqual([
      { table_name: "attempt_history", columns: ["occurred_at", "attempt_id"] },
      { table_name: "task_event", columns: ["occurred_at", "event_id"] },
    ]);
  });

  it("uses the enqueue ownership index during terminal pruning", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = (
        await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF)
          SELECT candidate.id
            FROM (VALUES ('00000000-0000-0000-0000-000000000000'::uuid)) candidate(id)
           WHERE NOT EXISTS (
             SELECT 1 FROM workhorse.enqueue_idempotency idempotency
              WHERE idempotency.task_id = candidate.id
           )`)
      ).rows
        .map((row) => row["QUERY PLAN"])
        .join("\n");

      expect(plan).toContain("enqueue_idempotency_task_idx");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("uses the expiry index when the registry prune deletes expired kept pauses", async () => {
    // Plan the delete statement of the installed body, so the test follows the function. The
    // stable now() stands for the v_now variable of the body.
    const body = await pool.query<{ source: string }>(
      "SELECT prosrc AS source FROM pg_proc WHERE oid = 'workhorse.prune_worker_registry_v1(interval)'::regprocedure",
    );
    const statement = /DELETE FROM workhorse\.worker_pause_tombstone tombstone[^;]*/.exec(
      body.rows[0]!.source,
    )?.[0];
    expect(statement).toBeDefined();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      const plan = (
        await client.query<{ "QUERY PLAN": string }>(
          `EXPLAIN (COSTS OFF) ${statement!.replaceAll("v_now", "now()")}`,
        )
      ).rows
        .map((row) => row["QUERY PLAN"])
        .join("\n");

      expect(plan).toContain("worker_pause_tombstone_expires_idx");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("installs the versioned dashboard read surface", async () => {
    const views = await pool.query<{ table_name: string; columns: string[] }>(`
      SELECT table_name, json_agg(column_name ORDER BY ordinal_position) AS columns
        FROM information_schema.views
        JOIN information_schema.columns USING (table_catalog, table_schema, table_name)
       WHERE table_schema = 'workhorse'
         AND table_name LIKE 'dashboard\\_%\\_v1' ESCAPE '\\'
       GROUP BY table_name
       ORDER BY table_name
    `);

    expect(Object.fromEntries(views.rows.map((row) => [row.table_name, row.columns]))).toEqual({
      dashboard_attempt_history_v1: [
        "attempt_id",
        "task_id",
        "attempt",
        "fence_token",
        "worker_id",
        "outcome",
        "started_at",
        "claimed_at",
        "finished_at",
        "error",
        "occurred_at",
      ],
      dashboard_checkpoint_permit_v1: [
        "task_id",
        "checkpoint_name",
        "budget_name",
        "cost",
        "denial_count",
        "wake_at",
        "worker_id",
      ],
      dashboard_concurrency_policy_v1: [
        "namespace",
        "queue_name",
        "max_active",
        "max_active_per_key",
        "updated_at",
      ],
      dashboard_human_wait_v1: [
        "task_id",
        "queue_name",
        "task_type",
        "token_name",
        "context",
        "attempt",
        "created_at",
        "completed_at",
        "completed_by",
        "deadline_at",
      ],
      dashboard_signal_wait_v1: [
        "task_id",
        "queue_name",
        "task_type",
        "signal_name",
        "attempt",
        "created_at",
        "deadline_at",
      ],
      dashboard_task_checkpoint_v1: [
        "task_id",
        "checkpoint_name",
        "checkpoint_value",
        "attempt",
        "fence_token",
        "worker_id",
        "created_at",
      ],
      dashboard_task_child_v1: [
        "parent_task_id",
        "child_task_id",
        "child_name",
        "created_at",
        "joined_at",
      ],
      dashboard_task_dependency_v1: [
        "dependent_task_id",
        "prerequisite_task_id",
        "on_success",
        "on_failure",
        "on_cancellation",
        "created_at",
        "released_at",
        "resolution",
      ],
      dashboard_task_event_v1: [
        "event_id",
        "task_id",
        "attempt",
        "event_type",
        "details",
        "occurred_at",
      ],
      // `result` is deliberately absent: it is served by dashboard_task_result_v1 so that readers
      // which never want a result do not join workhorse.task for its redaction keys (ADR 0035).
      dashboard_task_outcome_v1: [
        "task_id",
        "state",
        "current_attempt",
        "run_at",
        "error",
        "finished_at",
        "updated_at",
      ],
      dashboard_task_redrive_v1: [
        "source_task_id",
        "target_task_id",
        "request_id_preview",
        "request_id_digest",
        "request_id_length",
        "requested_by",
        "reason",
        "source_state",
        "target_initial_state",
        "requested_at",
      ],
      dashboard_task_progress_v1: [
        "task_id",
        "progress_value",
        "revision",
        "attempt",
        "fence_token",
        "worker_id",
        "created_at",
        "updated_at",
      ],
      dashboard_task_query_v1: ["task_id", "queue_name", "task_type", "created_at"],
      dashboard_task_runtime_v1: [
        "task_id",
        "queue_name",
        "state",
        "current_attempt",
        "fence_token",
        "run_at",
        "ready_at",
        "worker_id",
        "acquired_at",
        "heartbeat_at",
        "expires_at",
        "attempt_timeout_at",
        "wait_name",
        "attempt_started_at",
        "cancel_requested_at",
        "cancel_requested_by",
        "cancel_reason",
        "error",
        "updated_at",
        "priority",
      ],
      dashboard_task_v1: [
        "id",
        "queue_name",
        "task_type",
        "concurrency_key",
        "payload",
        "payload_redact_keys",
        "result_redact_keys",
        "tags",
        "max_attempts",
        "retry_policy",
        "deadline_at",
        "execution_timeout_ms",
        "created_at",
        "priority",
        "budget_name",
        "budget_cost",
      ],
      dashboard_task_wait_v1: [
        "task_id",
        "wait_name",
        "mode",
        "duration_ms",
        "requested_wake_at",
        "wake_at",
        "attempt",
        "fence_token",
        "worker_id",
        "created_at",
      ],
      dashboard_maintenance_policy_v1: [
        "singleton",
        "timezone",
        "partition_preparation_interval_ms",
        "terminal_cleanup_interval_ms",
        "history_retention_local_time",
        "statistics_rollup_interval_ms",
        "statistics_group_limit",
        "statistics_recompute_buckets",
        "updated_at",
      ],
      dashboard_maintenance_run_v1: [
        "run_id",
        "routine_name",
        "started_at",
        "completed_at",
        "outcome",
        "rows_affected",
        "phases",
      ],
      dashboard_maintenance_state_v1: [
        "routine_name",
        "last_started_at",
        "last_completed_at",
        "last_completed_local_date",
        "terminal_cleanup_backlog_since",
      ],
      dashboard_queue_control_v1: [
        "queue_name",
        "paused",
        "tier",
        "record_attempts",
        "record_claims",
      ],
      dashboard_rate_limit_policy_v1: ["queue_name"],
      dashboard_retention_policy_v1: [
        "singleton",
        "task_event_retention_days",
        "attempt_history_retention_days",
      ],
      dashboard_schedule_definition_v1: [
        "namespace",
        "schedule_name",
        "cron_expression",
        "timezone",
        "queue_name",
        "task_type",
        "configured_enabled",
        "paused",
        "paused_by",
        "paused_reason",
        "paused_at",
        "revision",
        "updated_at",
        "priority",
        "catchup_policy",
        "last_skipped_at",
        "last_skipped_count",
        "last_skipped_through",
        "last_error_at",
        "last_error_code",
        "last_error_message",
      ],
      dashboard_schedule_occurrence_v1: ["namespace", "schedule_name", "occurrence_at", "fired_at"],
      dashboard_worker_registry_v1: [
        "worker_id",
        "hostname",
        "pid",
        "queue_name",
        "concurrency",
        "lease_ms",
        "heartbeat_ms",
        "poll_ms",
        "maintenance_interval_ms",
        "maintenance_routine_poll_ms",
        "registry_interval_ms",
        "active_slots",
        "draining",
        "paused",
        "started_at",
        "last_heartbeat_at",
        "queue_names",
        "schedule_namespaces",
        "client_protocol_version",
        "sdk_language",
        "sdk_version",
        "worker_name",
      ],
    });

    const estimate = await pool.query<{ estimate: string }>(
      "SELECT estimate::text FROM workhorse.dashboard_task_estimate_v1()",
    );
    expect(Number(estimate.rows[0]?.estimate)).toBeGreaterThanOrEqual(-1);

    const procedures = await pool.query<{ name: string }>(`
      SELECT proname AS name
        FROM pg_proc
        JOIN pg_namespace ON pg_namespace.oid = pg_proc.pronamespace
       WHERE nspname = 'workhorse'
         AND proname IN ('dashboard_human_waits_v1', 'dashboard_task_detail_v1')
       ORDER BY proname
    `);
    expect(procedures.rows).toEqual([
      { name: "dashboard_human_waits_v1" },
      { name: "dashboard_task_detail_v1" },
    ]);
  });

  it("ships a clean-install artifact without upgrade residue", async () => {
    const schema = await readFile(path.join(repository, "sql", "schema", "current.sql"), "utf8");

    expect(schema).not.toMatch(/^ALTER TABLE /m);
    expect(schema).not.toMatch(/^ALTER FUNCTION /m);
    expect(schema).not.toMatch(/^DROP (?:FUNCTION|TRIGGER) IF EXISTS /m);
    expect(schema).not.toMatch(/^CREATE EXTENSION /m);
    expect(schema).not.toMatch(/^DO \$migration\$/m);
  });

  it("defines each schema function name once", async () => {
    const schema = await readFile(path.join(repository, "sql", "schema", "current.sql"), "utf8");
    const names = [
      ...schema.matchAll(/^CREATE OR REPLACE FUNCTION workhorse\.([a-z0-9_]+)\(/gm),
    ].map(([, name]) => name);
    const duplicates = names.filter((name, index) => names.indexOf(name) !== index);

    expect(duplicates).toEqual([]);
  });

  it("installs one version of every function in the baseline", async () => {
    // The baseline contains no superseded functions.
    const versioned = await pool.query<{ name: string }>(
      `SELECT proname AS name
         FROM pg_proc
         JOIN pg_namespace ON pg_namespace.oid = pg_proc.pronamespace
        WHERE nspname = 'workhorse' AND proname ~ '_v[0-9]+$' AND proname !~ '_v1$'
        UNION ALL
       SELECT relname AS name
         FROM pg_class
         JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE nspname = 'workhorse' AND relkind = 'v'
          AND relname ~ '_v[0-9]+$' AND relname !~ '_v1$'
        ORDER BY name`,
    );
    expect(versioned.rows).toEqual([
      { name: "budget_status_v2" },
      { name: "cancel_task_group_v2" },
      { name: "claim_many_v2" },
      { name: "claim_many_v3" },
      { name: "claim_policy_batch_v2" },
      { name: "claim_policy_batch_v3" },
      { name: "complete_many_and_claim_v2" },
      { name: "complete_many_and_claim_v3" },
      { name: "create_child_v2" },
      { name: "create_child_v3" },
      { name: "create_children_v2" },
      { name: "create_children_v3" },
      { name: "create_single_child_v2" },
      { name: "create_task_group_v2" },
      { name: "deregister_worker_v2" },
      { name: "enqueue_batch_v2" },
      { name: "enqueue_many_v2" },
      { name: "fail_v2" },
      { name: "fast_claim_v2" },
      { name: "fast_claim_v3" },
      { name: "fast_fail_v2" },
      { name: "fire_due_schedules_v2" },
      { name: "get_task_group_v2" },
      { name: "heartbeat_many_v2" },
      { name: "heartbeat_v2" },
      { name: "override_maintenance_policy_v2" },
      { name: "override_retention_policy_v2" },
      { name: "register_worker_v2" },
      { name: "revert_maintenance_policy_v2" },
      { name: "revert_retention_policy_v2" },
      { name: "save_checkpoint_v2" },
      { name: "save_checkpoint_v3" },
      { name: "schedule_wait_v2" },
      { name: "seal_task_group_v2" },
      { name: "send_signal_v2" },
      { name: "sync_queue_health_policy_v2" },
      { name: "sync_schedule_definitions_v2" },
      { name: "task_group_for_task_v2" },
      { name: "terminal_retention_boundaries_internal_v2" },
    ]);

    const orphaned = await pool.query<{ name: string }>(
      `WITH successors AS (
         SELECT proname AS name,
                regexp_replace(proname, '_v[0-9]+$', '') AS stem,
                (regexp_match(proname, '_v([0-9]+)$'))[1]::integer AS version
           FROM pg_proc
           JOIN pg_namespace ON pg_namespace.oid = pg_proc.pronamespace
          WHERE nspname = 'workhorse' AND proname ~ '_v[0-9]+$'
       )
       SELECT successor.name
         FROM successors successor
        WHERE successor.version > 1
          AND NOT EXISTS (
            SELECT 1 FROM successors predecessor
             WHERE predecessor.stem = successor.stem
               AND predecessor.version = successor.version - 1
          )
        ORDER BY successor.name`,
    );
    // Protocol 5 retired the _v1 predecessors of these two, so they have no predecessor to find.
    expect(orphaned.rows).toEqual([
      { name: "fire_due_schedules_v2" },
      { name: "sync_schedule_definitions_v2" },
    ]);
  });

  it("gives every function and view a version suffix", async () => {
    // An unsuffixed name cannot be superseded without breaking its callers, because there is no
    // second name to move to. `docs/schema-lifecycle.md` requires the suffix on every one.
    const unsuffixed = await pool.query<{ name: string }>(
      `SELECT proname AS name
         FROM pg_proc
         JOIN pg_namespace ON pg_namespace.oid = pg_proc.pronamespace
        WHERE nspname = 'workhorse' AND proname !~ '_v[0-9]+$'
        UNION ALL
       SELECT relname AS name
         FROM pg_class
         JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        WHERE nspname = 'workhorse' AND relkind = 'v' AND relname !~ '_v[0-9]+$'
        ORDER BY name`,
    );
    expect(unsuffixed.rows).toEqual([]);
  });

  it("installs the current schema with database-owned settings, task contracts, and fenced progress", async () => {
    const version = await pool.query<{ version: number }>(
      "SELECT max(version)::integer AS version FROM workhorse.schema_version",
    );
    expect(version.rows[0]?.version).toBe(WORKHORSE_SCHEMA_VERSION);

    const migrations = await pool.query<{ version: number; description: string }>(
      "SELECT version, description FROM workhorse.schema_migration ORDER BY version",
    );
    // A clean install records the whole lineage from the baseline, so it agrees with a migrated
    // database about the baseline..current range rather than claiming to have started where the
    // runtime now is. It records no version below the baseline: this release ships no step that
    // reaches one, so claiming to have applied one would be a history it never had.
    expect(migrations.rows).toEqual([
      { version: 6, description: "baseline" },
      { version: 7, description: "health snapshot without JIT" },
      { version: 8, description: "index-pruned task lists" },
      { version: 9, description: "composed task-list scope" },
      { version: 10, description: "budget admission lock" },
      { version: 11, description: "debounce replaces only pending tasks" },
      { version: 12, description: "task counts guard the wait probe" },
      { version: 13, description: "stable time for promotion and recovery" },
      { version: 14, description: "bin dashboard activity once" },
      { version: 15, description: "cached health dashboard reads" },
      { version: 16, description: "bounded dashboard task reads" },
      { version: 17, description: "bounded dashboard task values" },
      { version: 18, description: "release a task without a handler" },
      { version: 19, description: "never skip a busy schedule occurrence" },
      { version: 20, description: "enqueue skips the dependency block" },
      { version: 21, description: "a claim locks only the row it takes" },
      { version: 22, description: "history staging through pg_temp" },
      { version: 23, description: "a canceled dependent releases its edges" },
      { version: 24, description: "row retention lag waits for history retention" },
      { version: 25, description: "add a fast task tier" },
      {
        version: 26,
        description: "a dependent enqueue holds its prerequisites against completion",
      },
      { version: 27, description: "write full-tier enqueue rows set-based" },
      { version: 28, description: "release dependents per statement" },
      { version: 29, description: "claim policy limited tasks as a set" },
      { version: 30, description: "release dependents through a pending-prerequisite counter" },
      { version: 31, description: "lock a worker's fast-tier rows in task ID order" },
      { version: 32, description: "a child terminal at creation settles its parent" },
      {
        version: 33,
        description: "lock an enqueue batch's prerequisites before its first request",
      },
      { version: 34, description: "reject an oversized fast-tier result per row" },
      {
        version: 35,
        description: "serialize the concurrency capacity notification with claims",
      },
      { version: 36, description: "plan dependency release once per session" },
      { version: 37, description: "report queue tier and history in the dashboard" },
      { version: 38, description: "detect and repair pending-prerequisite counter drift" },
      { version: 39, description: "release a fused claim lock before it can deadlock" },
      { version: 40, description: "govern the dependency counter drift check and repair" },
      { version: 41, description: "cut the plain full-tier per-task claim and trigger cost" },
      { version: 42, description: "keep JIT compilation out of the task detail read" },
      { version: 43, description: "shard the admission counters" },
      { version: 44, description: "make schedule-run retention health respect daily cleanup" },
      {
        version: 45,
        description: "date an unrun history pass from the oldest expired schedule run",
      },
      { version: 46, description: "reject a NULL limit or lease before any lock" },
      { version: 47, description: "refuse a claim below read committed isolation" },
      { version: 48, description: "prune past redrive sources pinned by younger targets" },
      { version: 49, description: "serialize budget synchronization with claims" },
      { version: 50, description: "sample the clock after the row lock" },
      { version: 51, description: "keep cold-export segments one UTC day" },
      { version: 52, description: "serialize schedule synchronization with the tick" },
      { version: 53, description: "distinguish a single-child rename from a second child" },
      { version: 54, description: "fail durable replay conflicts without retrying" },
      {
        version: 55,
        description: "count row retention lag from the history pass that released the row",
      },
      { version: 56, description: "close a released task without attributing its unrun attempt" },
      {
        version: 57,
        description: "let terminal cleanup keep pace and share its budget across tiers",
      },
      {
        version: 58,
        description: "close SQL integrity gaps in rate refill, dependency edges, and mixed batches",
      },
      {
        version: 59,
        description: "judge fast-tier completions and cancellation acknowledgements after waits",
      },
      {
        version: 60,
        description: "bound the scan cost of fast dead letters, statistics, and repeated ticks",
      },
      {
        version: 61,
        description: "bound dashboard worker and task listings",
      },
      {
        version: 62,
        description: "raise a health reason for a terminal cleanup backlog",
      },
      {
        version: 63,
        description: "keep JIT out of the statistics aggregate",
      },
      {
        version: 64,
        description: "give the terminal cleanup backlog reason its own health budget",
      },
      {
        version: 65,
        description: "add task groups with completion callbacks",
      },
      {
        version: 66,
        description: "count task group outcomes in counter shards",
      },
      {
        version: 67,
        description: "read the newest task group events",
      },
      {
        version: 68,
        description: "check the input of a checkpoint on replay",
      },
      {
        version: 69,
        description: "fence a task group member add and index the group list",
      },
      {
        version: 70,
        description: "lock purged runtime rows in identity order",
      },
      {
        version: 71,
        description: "purge a queue that holds a prerequisite of a live dependent",
      },
      {
        version: 72,
        description: "skip a locked row in a heartbeat",
      },
      {
        version: 73,
        description: "skip a locked row in a one-lease heartbeat",
      },
      {
        version: 74,
        description: "allow throttle on fast-tier queues",
      },
      {
        version: 75,
        description: "add the dashboard retention preview function",
      },
      {
        version: 76,
        description: "fence the worker deregistration by instance",
      },
      {
        version: 77,
        description: "copy the diagnostic details into hint",
      },
      {
        version: 78,
        description: "bound the history partition lock waits",
      },
      {
        version: 79,
        description: "compare the enqueue fingerprint instants as values",
      },
      {
        version: 80,
        description: "bound the dense cron evaluation",
      },
      {
        version: 81,
        description: "keep the operator pause after a registry prune",
      },
      {
        version: 82,
        description: "fire skip schedules within the supported delay",
      },
      {
        version: 83,
        description: "recheck terminal cleanup references and continue lease scans",
      },
      {
        version: 84,
        description: "make the day and schedule lock keys unambiguous",
      },
      {
        version: 85,
        description: "report the fast-tier retry of an expired timeout",
      },
      {
        version: 86,
        description: "show the last schedule skip on the dashboard",
      },
      {
        version: 87,
        description: "count only prunable rows as row retention lag",
      },
      {
        version: 88,
        description: "settle cancel-requested timeouts and bound the dashboard schedule reads",
      },
      {
        version: 89,
        description: "settle a fast-tier cancellation at its deadline after its timeout",
      },
      {
        version: 90,
        description: "show the task group in the task detail",
      },
      {
        version: 91,
        description: "scale the dashboard task estimate by the current size of the task table",
      },
      {
        version: 92,
        description: "decide debounce with one clock and keep the keys of pending debounced tasks",
      },
      {
        version: 93,
        description:
          "purge only locked tasks, lock a stale tier, limit queue names, and start leases after locks",
      },
      {
        version: 94,
        description:
          "isolate each schedule in a pass, refuse fast-tier keys, and match two wildcard day fields",
      },
      {
        version: 95,
        description:
          "wait for the cold export frontier, keep stat rows for the next tier, and keep held retention due",
      },
      {
        version: 96,
        description:
          "give cleanup and health one retention rule, use fixed-hour windows, and bound health walks",
      },
      {
        version: 97,
        description:
          "compare wait targets in milliseconds, end signals to terminal tasks, limit a second child set, and show failed callbacks",
      },
      {
        version: 98,
        description:
          "keep the settings audit, withhold error stacks, and find derived history records",
      },
      {
        version: 99,
        description:
          "bound failure envelopes and answer an oversized checkpoint value with a status",
      },
      {
        version: 100,
        description: "floor the expired-lease scan gate and count one admission shard",
      },
      {
        version: 101,
        description: "index the active leases of each admission shard",
      },
      {
        version: 102,
        description: "take the locks of an enqueue call in key, tier, and row order",
      },
      {
        version: 103,
        description:
          "keep each hold end, bound the hold code, start health walks after held rows, and report a stalled cleanup",
      },
      {
        version: 104,
        description: "let an event detail read seek the task of its record",
      },
      {
        version: 105,
        description:
          "delete the expired keys and released edges of a cleanup pass by their row address",
      },
      {
        version: 106,
        description: "read each task filter on its own and read the workers of the fast tier once",
      },
      {
        version: 107,
        description:
          "fix SQL protocol lock orders, shard borrowing, validation guards, and scan bounds",
      },
      {
        version: 108,
        description:
          "bound two retention reads and keep each hold end that a window makes irrelevant",
      },
      {
        version: 109,
        description: "filter a claim by the task types that the worker has handlers for",
      },
      {
        version: 110,
        description: "add a default retry policy for each queue",
      },
      {
        version: 111,
        description: "validate the check of the default retry policy of each queue",
      },
      {
        version: 112,
        description: "give a task group an optional name and search the dashboard group list",
      },
      {
        version: 113,
        description: "export the rolling statistics and the current settings as one document",
      },
      {
        version: 114,
        description: "limit a task type and each queue name of a worker to 256 UTF-8 bytes",
      },
      {
        version: 115,
        description: "return the greatest instant as the latest occurrence of a schedule",
      },
      {
        version: 116,
        description: "use the task list worker in the dashboard activity chart",
      },
      {
        version: 117,
        description: "let a handler stop refill of a named budget",
      },
      {
        version: 118,
        description:
          "report the source of a redrive task type refusal and check new copies in dry runs",
      },
      { version: 119, description: "charge the full cost of a named budget at claim" },
      { version: 120, description: "validate the budget cost of each task" },
      { version: 121, description: "add worker names to registration and dashboard reads" },
      { version: 122, description: "validate worker names" },
      { version: 123, description: "charge a named budget before a checkpoint operation" },
      { version: 124, description: "explain named budget waits" },
      {
        version: 125,
        description: "add handler routes to tasks",
      },
      {
        version: 126,
        description: "index ready handler routes",
      },
      {
        version: 127,
        description: "route tasks by handler version",
      },
      { version: 128, description: "add dashboard task feature hints" },
      { version: 129, description: "cancel children that opt in when the parent is canceled" },
      {
        version: 130,
        description: "join named children in sequence",
      },
      {
        version: 131,
        description: "validate named child joins",
      },
      { version: 132, description: "add a durable signal inbox to a task" },
      { version: 133, description: "continue a full-tier task with a new task identity" },
      { version: 134, description: "fork a failed task from one verified checkpoint" },
      { version: 135, description: "bound the first dashboard task cursor page" },
      { version: 136, description: "record the queue on full-tier task outcomes" },
      { version: 137, description: "index and count dashboard outcomes by state and queue" },
      { version: 138, description: "bound the dashboard activity lookup by task and attempt" },
      { version: 139, description: "retry failed task group callback enqueues" },
      { version: 140, description: "claim past exhausted named budgets" },
      { version: 141, description: "widen task priority checks" },
      { version: 142, description: "accept negative task priorities" },
      {
        version: 143,
        description:
          "add durable task compensation, checkpoint retries, task updates and termination",
      },
      {
        version: 144,
        description: "keep weighted budget waits separate from exhausted concurrency",
      },
      { version: 145, description: "read the filtered claim window once before task lookups" },
      { version: 146, description: "start a worker-filtered task page from the worker" },
      { version: 147, description: "match a dashboard task search to names and task IDs" },
      {
        version: 148,
        description: "select several values in a dashboard filter and search its menu",
      },
    ]);

    const protocols = await pool.query<{ version: number }>(
      "SELECT version FROM workhorse.protocol_version ORDER BY version",
    );
    expect(protocols.rows).toEqual([{ version: 5 }]);

    const maintenanceFunctions = await pool.query<{
      maintain: string | null;
      tick: string | null;
      housekeep: string | null;
      partitions: string | null;
      retention: string | null;
      releasedDependencies: string | null;
      recordRun: string | null;
      terminal: string | null;
    }>(`SELECT
        to_regprocedure('workhorse.maintain_v1(integer,integer,integer,integer)')::text AS maintain,
        to_regprocedure('workhorse.tick_v1(integer,integer)')::text AS tick,
        to_regprocedure('workhorse.housekeep_v1(integer,integer)')::text AS housekeep,
        to_regprocedure('workhorse.prepare_history_partitions_v1(boolean,timestamp with time zone)')::text AS partitions,
        to_regprocedure('workhorse.retain_history_v1(boolean,timestamp with time zone)')::text AS retention,
        to_regprocedure('workhorse.prune_released_dependencies_v1(integer)')::text AS "releasedDependencies",
        to_regprocedure('workhorse.record_maintenance_run_internal_v1(text,timestamp with time zone,timestamp with time zone,text,integer,jsonb)')::text AS "recordRun",
        to_regprocedure('workhorse.prune_terminal_storage_v1(boolean,timestamp with time zone)')::text AS terminal`);
    expect(maintenanceFunctions.rows[0]).toEqual({
      maintain: null,
      tick: "tick_v1(integer,integer)",
      housekeep: null,
      partitions: "prepare_history_partitions_v1(boolean,timestamp with time zone)",
      retention: "retain_history_v1(boolean,timestamp with time zone)",
      releasedDependencies: "prune_released_dependencies_v1(integer)",
      recordRun:
        "record_maintenance_run_internal_v1(text,timestamp with time zone,timestamp with time zone,text,integer,jsonb)",
      terminal: "prune_terminal_storage_v1(boolean,timestamp with time zone)",
    });

    const maintenancePolicy = await queue.getMaintenancePolicy();
    expect(maintenancePolicy).toMatchObject({
      timezone: "UTC",
      partitionPreparationIntervalMs: 21_600_000,
      terminalCleanupIntervalMs: 300_000,
      historyRetentionLocalTime: "03:00",
      updatedAt: expect.any(Date),
    });

    const healthPolicy = await pool.query<{
      promotion_lag_ms: number;
      rollup_stalled_lag_ms: number;
      row_retention_lag_ms: number;
      partition_retention_lag_ms: number;
      eligible_history_partitions: number;
      terminal_cleanup_backlog_ms: number;
      application_terminal_cleanup_backlog_ms: number;
      operator_overrides: string[];
    }>("SELECT * FROM workhorse.get_queue_health_policy_v1()");
    expect(healthPolicy.rows[0]).toMatchObject({
      promotion_lag_ms: 10_000,
      rollup_stalled_lag_ms: 1_800_000,
      row_retention_lag_ms: 21_600_000,
      partition_retention_lag_ms: 172_800_000,
      eligible_history_partitions: 2,
      terminal_cleanup_backlog_ms: 21_600_000,
      application_terminal_cleanup_backlog_ms: 21_600_000,
      operator_overrides: [],
    });
    await expect(queue.health()).resolves.toMatchObject({
      schemaVersion: WORKHORSE_SCHEMA_VERSION,
      budgets: {
        promotionLagMs: 10_000,
        rollupStalledLagMs: 1_800_000,
        rowRetentionLagMs: 21_600_000,
        partitionRetentionLagMs: 172_800_000,
        eligibleHistoryPartitions: 2,
        terminalCleanupBacklogMs: 21_600_000,
      },
    });

    const historyPartitions = await pool.query<{ parent: string; partitions: number }>(`
        SELECT parent.relname AS parent, count(*)::integer AS partitions
          FROM pg_inherits inheritance
          JOIN pg_class parent ON parent.oid = inheritance.inhparent
          JOIN pg_namespace namespace ON namespace.oid = parent.relnamespace
         WHERE namespace.nspname = 'workhorse'
           AND parent.relname IN ('task_event', 'attempt_history')
         GROUP BY parent.relname
         ORDER BY parent.relname`);
    // Installation prepares today plus the derived horizon, and each parent also keeps its default
    // partition. The horizon exceeds the four days the health snapshot demands so the verdict
    // survives a UTC midnight between preparation passes.
    const horizon = await pool.query<{ days: number }>(`
        SELECT workhorse.history_partition_horizon_days_v1(
                 policy.partition_preparation_interval_ms
               ) AS days
          FROM workhorse.maintenance_policy policy
         WHERE policy.singleton`);
    const expectedPartitions = (horizon.rows[0]?.days ?? 0) + 2;
    expect(expectedPartitions).toBeGreaterThan(5);
    expect(historyPartitions.rows).toEqual([
      { parent: "attempt_history", partitions: expectedPartitions },
      { parent: "task_event", partitions: expectedPartitions },
    ]);

    const historyIntegrity = await pool.query<{ foreign_keys: number; triggers: string[] }>(`
        SELECT
          (SELECT count(*)::integer FROM pg_constraint
            WHERE conrelid IN ('workhorse.task_event'::regclass, 'workhorse.attempt_history'::regclass)
              AND contype = 'f') AS foreign_keys,
          (SELECT json_agg(trigger_name ORDER BY trigger_name) FROM (
            SELECT tgname AS trigger_name FROM pg_trigger
             WHERE tgrelid IN ('workhorse.task_event'::regclass, 'workhorse.attempt_history'::regclass)
               AND NOT tgisinternal
          ) triggers) AS triggers`);
    expect(historyIntegrity.rows[0]).toEqual({
      foreign_keys: 2,
      triggers: null,
    });

    const relations = await pool.query<{ relname: string }>(
      `
        SELECT c.relname
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'workhorse'
           AND c.relname = ANY($1::text[])
           AND c.relkind IN ('r', 'p', 'v', 'm')`,
      [["task_current", "ready_task", "scheduled_task", "lease"]],
    );
    expect(relations.rows).toEqual([]);

    const indexes = await pool.query<{ indexname: string }>(
      `
        SELECT indexname FROM pg_indexes
         WHERE schemaname = 'workhorse'
           AND indexname = ANY($1::text[])
         ORDER BY indexname`,
      [
        [
          "task_runtime_expired_active_idx",
          "task_runtime_blocked_queue_idx",
          "task_runtime_ready_idx",
          "task_runtime_scheduled_idx",
          "task_dependency_dependent_pending_idx",
          "task_dependency_prerequisite_idx",
          "task_dependency_released_retention_idx",
          "task_tags_gin_idx",
          "enqueue_idempotency_expiry_idx",
          "enqueue_idempotency_task_idx",
        ],
      ],
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "enqueue_idempotency_expiry_idx",
      "enqueue_idempotency_task_idx",
      "task_dependency_dependent_pending_idx",
      "task_dependency_prerequisite_idx",
      "task_dependency_released_retention_idx",
      "task_runtime_blocked_queue_idx",
      "task_runtime_expired_active_idx",
      "task_runtime_ready_idx",
      "task_runtime_scheduled_idx",
      "task_tags_gin_idx",
    ]);

    const idempotencyConstraint = await pool.query<{
      deferrable: boolean;
      initially_deferred: boolean;
    }>(`
        SELECT condeferrable AS deferrable, condeferred AS initially_deferred
          FROM pg_constraint
         WHERE conrelid = 'workhorse.enqueue_idempotency'::regclass
           AND contype = 'f'`);
    expect(idempotencyConstraint.rows).toEqual([{ deferrable: true, initially_deferred: true }]);
    const idempotencyColumns = await pool.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'workhorse' AND table_name = 'enqueue_idempotency'
         ORDER BY column_name`);
    expect(idempotencyColumns.rows.map((row) => row.column_name)).toContain("idempotency_key_hash");
    expect(idempotencyColumns.rows.map((row) => row.column_name)).not.toContain("idempotency_key");
  });

  it("accepts the installed schema from the public startup check", async () => {
    await expect(assertSchemaCompatible(pool)).resolves.toBeUndefined();
  });

  // A caller that must branch on the refusal — retry the rollout, or stop the deployment — needs a
  // type and a code, not a sentence to match. Both directions are asserted because they ask the
  // operator for opposite actions: migrate the database, or upgrade the release.
  it("refuses a schema below the minimum with a typed too-old error", async () => {
    await withRolledBackSchema(
      "UPDATE workhorse.schema_version SET version = 0",
      async (client) => {
        const thrown = await assertSchemaCompatible(client).then(
          () => null,
          (error: unknown) => error,
        );
        expect(thrown).toBeInstanceOf(SchemaCompatibilityError);
        expect(thrown).toMatchObject({
          name: "SchemaCompatibilityError",
          code: "schema-too-old",
          installedVersion: 0,
          expectedVersion: WORKHORSE_SCHEMA_VERSION,
        });
      },
    );
  });

  it("refuses a schema that stopped serving this protocol with a typed too-new error", async () => {
    await withRolledBackSchema(
      `DELETE FROM workhorse.protocol_version;
       INSERT INTO workhorse.protocol_version(version) VALUES (${String(PROTOCOL_VERSION + 1)})`,
      async (client) => {
        const thrown = await assertSchemaCompatible(client).then(
          () => null,
          (error: unknown) => error,
        );
        expect(thrown).toBeInstanceOf(SchemaCompatibilityError);
        expect(thrown).toMatchObject({
          name: "SchemaCompatibilityError",
          code: "schema-too-new",
          installedVersion: WORKHORSE_SCHEMA_VERSION,
          expectedVersion: WORKHORSE_SCHEMA_VERSION,
        });
      },
    );
  });

  // `pnpm sql-catalogues:check` runs in a CI job with no database, so it reads the governed SQL
  // surface out of the schema text rather than introspecting it. This case is what keeps that
  // reading honest: a parser that silently missed a function or a column would under-govern the
  // surface and let a removal through.
  it("parses the same functions and columns PostgreSQL installed", async () => {
    const parsed = parseSqlSchema(
      await readFile(path.join(repository, "sql/schema/current.sql"), "utf8"),
    );
    const alias: Record<string, string> = {
      "timestamp with time zone": "timestamptz",
      "timestamp without time zone": "timestamp",
      "time(0) without time zone": "time(0)",
      "double precision": "double",
    };
    const normalize = (type: string): string => {
      const collapsed = type
        .trim()
        .toLowerCase()
        .replaceAll(/\s+/g, " ")
        .replaceAll(" []", "[]")
        .replace(/^(setof )?workhorse\./, "$1");
      return Object.entries(alias).reduce(
        (value, [from, to]) => value.replaceAll(from, to),
        collapsed,
      );
    };

    const installed = await pool.query<{ name: string; result: string }>(`
      SELECT proname AS name, pg_get_function_result(pg_proc.oid) AS result
        FROM pg_proc
        JOIN pg_namespace ON pg_namespace.oid = pg_proc.pronamespace
       WHERE pg_namespace.nspname = 'workhorse'
       ORDER BY proname
    `);
    const missingFunctions = installed.rows
      .filter((row) => parsed.functions.get(row.name)?.[0] === undefined)
      .map((row) => row.name);
    expect(missingFunctions).toEqual([]);
    const wrongResults = installed.rows
      .filter((row) => {
        const definition = parsed.functions.get(row.name)?.[0];
        return definition !== undefined && normalize(row.result) !== normalize(definition.returns);
      })
      .map((row) => row.name);
    expect(wrongResults).toEqual([]);

    // Partitions of `task_event` and `attempt_history` are created at runtime, so the schema text
    // declares them only inside a function body and the parser never sees one.
    const partition = /_(default|\d{8})$/;
    const columns = await pool.query<{ relation: string; column: string; type: string }>(`
      SELECT pg_class.relname AS relation,
             pg_attribute.attname AS column,
             format_type(pg_attribute.atttypid, pg_attribute.atttypmod) AS type
        FROM pg_class
        JOIN pg_namespace ON pg_namespace.oid = pg_class.relnamespace
        JOIN pg_attribute ON pg_attribute.attrelid = pg_class.oid
       WHERE pg_namespace.nspname = 'workhorse'
         AND pg_class.relkind IN ('r', 'p', 'v')
         AND pg_attribute.attnum > 0
         AND NOT pg_attribute.attisdropped
    `);
    const wrongColumns = columns.rows
      .filter((row) => !partition.test(row.relation))
      .filter((row) => {
        const declared = parsed.relations.get(row.relation)?.columns.get(row.column);
        return declared === undefined || normalize(declared) !== normalize(row.type);
      })
      .map((row) => `${row.relation}.${row.column}`);
    expect(wrongColumns).toEqual([]);
  });
});

/** Damage the installed version rows inside a transaction the case always rolls back. */
async function withRolledBackSchema(
  damage: string,
  assertions: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(damage);
    await assertions(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
