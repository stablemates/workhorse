import { PROTOCOL_VERSION, SQL_STATEMENTS } from "./sql-catalogue.generated.js";
import { expectOneRow } from "../errors.js";
import { writeLog, type WorkerLogSink } from "../stdout-log.js";
import { logInfo } from "../telemetry.js";
import { WORKHORSE_VERSION } from "../version.js";
import type { WorkerPauseResult, WorkerRegistration, WorkerRegistryEntry } from "../types.js";
import { QueueModule } from "./module-context.js";

/** What this client library is, reported to the registry on every registration refresh. */
const SDK_LANGUAGE = "typescript";

const WORKER_PAUSE_COLUMNS = `worker_id, paused, paused_by, paused_reason,
  floor(extract(epoch FROM paused_at) * 1000)::text AS paused_at_ms,
  floor(extract(epoch FROM last_heartbeat_at) * 1000)::text AS last_heartbeat_at_ms`;
const SET_WORKER_PAUSED = `SELECT ${WORKER_PAUSE_COLUMNS}
  FROM (${SQL_STATEMENTS["set_worker_paused_v1"]}) registry`;
const LIST_WORKERS = `SELECT ${WORKER_PAUSE_COLUMNS}, worker_name, instance_id, hostname, pid, queue_names,
  schedule_namespaces, queue_name, concurrency, active_slots, draining,
  floor(extract(epoch FROM started_at) * 1000)::text AS started_at_ms
  FROM (${SQL_STATEMENTS["worker_registry__worker_registry"]}) registry
  ORDER BY registry.last_heartbeat_at DESC, worker_id`;

interface WorkerPauseRow {
  worker_id: string;
  paused: boolean;
  paused_by: string | null;
  paused_reason: string | null;
  paused_at_ms: string | null;
  last_heartbeat_at_ms: string;
}

function registryTimestamp(value: string | null, field: string): Date {
  const milliseconds =
    typeof value === "string" && /^(?:0|-?[1-9]\d*)$/.test(value) ? Number(value) : NaN;
  const timestamp = new Date(milliseconds);
  if (!Number.isSafeInteger(milliseconds) || Number.isNaN(timestamp.getTime())) {
    throw new TypeError(`Worker registry returned an invalid ${field} timestamp`);
  }
  return timestamp;
}

function workerPauseResult(row: WorkerPauseRow): WorkerPauseResult {
  return {
    workerId: row.worker_id,
    paused: row.paused,
    pausedBy: row.paused_by,
    reason: row.paused_reason,
    pausedAt:
      row.paused_at_ms === null && !row.paused
        ? null
        : registryTimestamp(row.paused_at_ms, "paused_at"),
    lastHeartbeatAt: registryTimestamp(row.last_heartbeat_at_ms, "last_heartbeat_at"),
  };
}

/** Owns worker registration, operator pause, fleet reads, and pruning behind the Queue facade. */
export class WorkerRegistryModule extends QueueModule {
  /**
   * Announce this worker and read back the operator pause flag.
   *
   * The client protocol version and SDK identity are this library's own facts rather than
   * registration input, so they are stamped here and no caller can misreport them. An operator
   * reads them to decide whether any worker still speaks a protocol they are about to retire, and
   * a wrong answer there stops a fleet.
   */
  async registerWorker(registration: WorkerRegistration): Promise<{ paused: boolean }> {
    const result = await this.context.database.query<{ paused: boolean }>(
      SQL_STATEMENTS["register_worker_v2"],
      [
        registration.workerId,
        registration.instanceId,
        registration.hostname,
        registration.pid,
        registration.queues ?? [registration.queue ?? this.context.defaultQueue],
        registration.scheduleNamespaces ?? [],
        registration.concurrency,
        registration.leaseMs ?? 30_000,
        registration.heartbeatMs ?? 10_000,
        registration.pollMs ?? 250,
        registration.maintenanceIntervalMs ?? 1_000,
        registration.maintenanceRoutinePollMs ?? 60_000,
        registration.registryIntervalMs ?? 5_000,
        registration.activeSlots,
        registration.draining,
        PROTOCOL_VERSION,
        SDK_LANGUAGE,
        WORKHORSE_VERSION,
        registration.workerName ?? null,
      ],
    );
    const paused = expectOneRow(result, "workhorse.register_worker_v2").paused;
    return { paused };
  }

  /**
   * Remove one worker registration. With `instanceId`, deregister_worker_v2 removes the row only
   * while it still names that instance. Without it, deregister_worker_v1 removes it by worker ID.
   */
  async deregisterWorker(
    workerId: string,
    instanceId?: string,
    sink?: WorkerLogSink,
  ): Promise<boolean> {
    const result =
      instanceId === undefined
        ? await this.context.database.query<{ deregistered: boolean }>(
            SQL_STATEMENTS["deregister_worker_v1"],
            [workerId],
          )
        : await this.context.database.query<{ deregistered: boolean }>(
            SQL_STATEMENTS["deregister_worker_v2"],
            [workerId, instanceId],
          );
    const deregistered = expectOneRow(
      result,
      instanceId === undefined
        ? "workhorse.deregister_worker_v1"
        : "workhorse.deregister_worker_v2",
    ).deregistered;
    writeLog(sink, "debug", "workhorse.worker.deregistered", "Worker deregistered", {
      "workhorse.worker.id": workerId,
      "workhorse.worker.deregistered": deregistered,
    });
    return deregistered;
  }

  async setWorkerPaused(
    workerId: string,
    paused: boolean,
    options: { requestedBy: string; reason: string; requestId: string },
  ): Promise<WorkerPauseResult | null> {
    const result = await this.context.database.query<WorkerPauseRow>(SET_WORKER_PAUSED, [
      workerId,
      paused,
      options.requestedBy,
      options.reason,
      options.requestId,
    ]);
    const row = result.rows[0];
    if (!row) return null;
    logInfo(
      paused ? "workhorse.worker.paused" : "workhorse.worker.resumed",
      paused ? "Worker paused" : "Worker resumed",
      { "workhorse.worker.id": workerId },
    );
    try {
      return workerPauseResult(row);
    } catch (cause) {
      throw new TypeError("Could not read the worker pause result. The change may have applied.", {
        cause,
      });
    }
  }

  async listWorkers(): Promise<WorkerRegistryEntry[]> {
    const result = await this.context.database.query<
      WorkerPauseRow & {
        worker_name: string | null;
        instance_id: string;
        hostname: string;
        pid: number;
        queue_names: string[];
        schedule_namespaces: string[];
        queue_name: string;
        concurrency: number;
        active_slots: number;
        draining: boolean;
        started_at_ms: string;
      }
    >(LIST_WORKERS);
    return result.rows.map((row) =>
      Object.assign(workerPauseResult(row), {
        workerName: row.worker_name,
        instanceId: row.instance_id,
        hostname: row.hostname,
        pid: row.pid,
        queues: row.queue_names,
        scheduleNamespaces: row.schedule_namespaces,
        queue: row.queue_name,
        concurrency: row.concurrency,
        activeSlots: row.active_slots,
        draining: row.draining,
        startedAt: registryTimestamp(row.started_at_ms, "started_at"),
      }),
    );
  }

  async pruneWorkerRegistry(maxAgeMs: number, sink?: WorkerLogSink): Promise<number> {
    const result = await this.context.database.query<{ count: number }>(
      SQL_STATEMENTS["prune_worker_registry_v1"],
      [maxAgeMs / 1_000],
    );
    const count = expectOneRow(result, "workhorse.prune_worker_registry_v1").count;
    const attributes = { "workhorse.worker.count": count };
    if (count > 0) {
      writeLog(
        sink,
        "info",
        "workhorse.worker_registry.pruned",
        "Stale worker registrations pruned",
        attributes,
      );
    } else {
      writeLog(
        sink,
        "debug",
        "workhorse.worker_registry.pruned",
        "No stale worker registrations found",
        attributes,
      );
    }
    return count;
  }
}
