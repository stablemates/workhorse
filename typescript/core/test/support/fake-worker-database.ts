import type { QueryResult, QueryResultRow } from "pg";
import { RUN_MAINTENANCE_SQL } from "../../src/queue/maintenance-contract.js";
import { SQL_STATEMENTS } from "../../src/queue/sql-catalogue.generated.js";
import type { Queryable } from "../../src/types.js";
import { answerSchemaCheck } from "./schema-check.js";

/** One task that the fake database gives to a claim. */
interface FakeTask {
  id: string;
  type: string;
  queue: string;
}

function result<R extends QueryResultRow>(rows: readonly object[]): QueryResult<R> {
  return {
    rows: rows as R[],
    rowCount: rows.length,
    command: "SELECT",
    oid: 0,
    fields: [],
  } as QueryResult<R>;
}

function claimRow(task: FakeTask): object {
  return {
    task_id: task.id,
    task_type: task.type,
    priority: 0,
    payload: null,
    contract_version: null,
    result_max_bytes: 1_048_576,
    redact_error_details: false,
    trace_context: null,
    attempt: 1,
    max_attempts: 1,
    retry_policy: null,
    deadline_at: null,
    execution_timeout_ms: null,
    attempt_timeout_at: null,
    fence_token: "1",
    lease_expires_at: new Date(Date.now() + 30_000),
  };
}

/** The options of {@link fakeWorkerDatabase}. */
interface FakeWorkerDatabaseOptions {
  /** The tier of each queue. The default is `full`. */
  tier?: "full" | "fast";
  /**
   * When true, `complete_many_and_claim_v2` refuses each call that completes a task with the
   * `batched completion` rejection of a queue that left the fast tier. An error replaces that
   * rejection. A call that only claims still succeeds.
   */
  rejectFusedCompletion?: boolean | Error;
}

// The rejection of PostgreSQL when a fused statement names a queue that is not on the fast tier.
function fastTierRejection(queue: unknown, feature: string): Error {
  return Object.assign(new Error("queue is not on the fast tier"), {
    code: "P1007",
    detail: JSON.stringify({ queue, feature }),
  });
}

/**
 * A fake database for a worker on a Workhorse `Queue`. Claims give the tasks of `tasks` in order,
 * one time each. Each settlement, heartbeat, registration, and maintenance statement succeeds.
 * `statements` lists the name of each statement that the fake answered.
 */
export function fakeWorkerDatabase(
  tasks: readonly FakeTask[],
  options: FakeWorkerDatabaseOptions = {},
): {
  database: Queryable;
  statements: string[];
  /** Each statement with its parameters, in order. */
  calls: Array<{ name: string; values: readonly unknown[] | undefined }>;
} {
  const tier = options.tier ?? "full";
  const pending = [...tasks];
  const take = (queue: unknown, limit: number): FakeTask[] => {
    const claimed: FakeTask[] = [];
    for (let index = 0; index < pending.length && claimed.length < limit;) {
      if (pending[index]!.queue === queue) claimed.push(...pending.splice(index, 1));
      else index += 1;
    }
    return claimed;
  };
  const statements: string[] = [];
  const calls: Array<{ name: string; values: readonly unknown[] | undefined }> = [];
  let prunes = 0;
  const names = new Map<string, string>(
    Object.entries(SQL_STATEMENTS).map(([name, text]) => [text, name]),
  );
  const database: Queryable = {
    async query<R extends QueryResultRow>(text: string, values?: readonly unknown[]) {
      const name = text === RUN_MAINTENANCE_SQL ? "run_maintenance" : (names.get(text) ?? text);
      statements.push(name);
      calls.push({ name, values });
      if (text.includes(SQL_STATEMENTS.get_contract_definition_v1)) return result<R>([]);
      switch (name) {
        case "queue_tier":
          return result<R>([{ tier }]);
        case "claim_v1":
        case "claim_many_v2": {
          const limit = name === "claim_v1" ? 1 : Number(values?.[2] ?? 1);
          return result<R>(take(values?.[0], limit).map(claimRow));
        }
        case "complete_many_and_claim_v2": {
          const queue = values?.[4];
          const completed = (values?.[1] ?? []) as readonly string[];
          if (tier !== "fast") throw fastTierRejection(queue, "batched completion");
          if (options.rejectFusedCompletion && completed.length > 0) {
            if (options.rejectFusedCompletion instanceof Error) throw options.rejectFusedCompletion;
            throw fastTierRejection(queue, "batched completion");
          }
          const claimed = take(queue, Number(values?.[5] ?? 0));
          // The first row carries the accepted completions. A row without a claim has no task.
          const rows: object[] = claimed.map((task) =>
            Object.assign(claimRow(task), { accepted: null }),
          );
          if (rows.length === 0) rows.push({ accepted: null, task_id: null });
          rows[0] = { ...rows[0], accepted: [...completed] };
          return result<R>(rows);
        }
        case "complete_v1":
          return result<R>([{ accepted: true }]);
        case "fail_v2":
          return result<R>([{ state: "failed" }]);
        case "release_owned_v1":
          return result<R>([{ status: "ready" }]);
        case "expire_owned_telemetry_v1":
          return result<R>([{ status: "deadline_exceeded", retry_state: null }]);
        case "save_checkpoint_v3":
          return result<R>([
            {
              status: "saved",
              checkpoint_value: null,
              attempt: 1,
              fence_token: "1",
              worker_id: values?.[1],
              created_at: new Date(),
              input_fingerprint: null,
            },
          ]);
        case "update_progress_v1":
          return result<R>([
            {
              status: "updated",
              progress_value: null,
              revision: "1",
              attempt: 1,
              fence_token: "1",
              worker_id: values?.[1],
              created_at: new Date(),
              updated_at: new Date(),
            },
          ]);
        case "schedule_wait_v2":
          return result<R>([
            {
              status: "scheduled",
              wait_name: values?.[3],
              mode: "duration",
              duration_ms: "1000",
              requested_wake_at: null,
              wake_at: new Date(),
              attempt: 1,
              fence_token: "1",
              worker_id: values?.[1],
              created_at: new Date(),
            },
          ]);
        case "create_child_v2":
        case "create_child_v3":
          return result<R>([
            {
              status: "created",
              child_task_id: "00000000-0000-4000-8000-00000000c001",
              child_type: "child",
              created_at: new Date().toISOString(),
              joined_at: null,
              result: null,
              stored_child_name: null,
            },
          ]);
        case "create_children_v2":
        case "create_children_v3":
          return result<R>([
            {
              status: "created",
              children: [
                {
                  childTaskId: "00000000-0000-4000-8000-00000000c002",
                  name: "first",
                  type: "child",
                  createdAt: new Date().toISOString(),
                  joinedAt: null,
                  result: null,
                  outcome: null,
                },
              ],
            },
          ]);
        case "acknowledge_cancel_v1":
          return result<R>([{ accepted: true }]);
        case "heartbeat_v1":
        case "heartbeat_v2":
          return result<R>([{ status: "accepted" }]);
        case "heartbeat_many_v2": {
          const leases = JSON.parse(String(values?.[1] ?? "[]")) as Array<{ taskId: string }>;
          return result<R>(leases.map((lease) => ({ task_id: lease.taskId, status: "accepted" })));
        }
        case "cancel_v1":
          return result<R>([
            {
              status: "requested",
              state: "active",
              current_attempt: 1,
              requested_at: new Date(),
              requested_by: null,
              reason: null,
              finished_at: null,
            },
          ]);
        case "register_worker_v1":
        case "register_worker_v2":
          return result<R>([{ paused: false }]);
        case "deregister_worker_v1":
        case "deregister_worker_v2":
          return result<R>([{ deregistered: true }]);
        case "prune_worker_registry_v1":
          // The first prune removes one row, and each later prune finds none.
          prunes += 1;
          return result<R>([{ count: prunes === 1 ? 1 : 0 }]);
        case "tick_v1":
        case "run_maintenance":
          return result<R>([]);
        case "record_batch_dispatch_v1":
        case "record_batch_failure_v1": {
          const ids = values?.[1] as readonly string[] | undefined;
          return result<R>([{ recorded: ids?.length ?? 0 }]);
        }
        default:
          throw new Error(`Unexpected statement: ${name}`);
      }
    },
  };
  return { database: answerSchemaCheck(database), statements, calls };
}
