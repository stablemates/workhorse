import { setTimeout as sleep } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { ownErrors } from "../../src/heartbeat-connection.js";
import type { Json } from "../../src/index.js";
import { MAX_TIMER_DELAY_MS, monotonicNow, setUnrefTimeoutAt } from "../../src/timers.js";

type Receipt = {
  status: "pending" | "applied" | "rejected" | "closed";
  result: Json;
  reason: "canceled" | "failed" | "finished" | null;
};

export async function readReceipt(database: Pool | PoolClient, taskId: string, requestId: string) {
  const { rows } = await database.query<Receipt>(
    `SELECT status, result, reason FROM workhorse.get_task_update_v1($1, $2)`,
    [taskId, requestId],
  );
  return rows[0] ?? null;
}

export async function waitForReceipt(
  pool: Pool,
  taskId: string,
  requestId: string,
  timeoutMs: number,
): Promise<Receipt | null | "timeout"> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError("Invalid update timeout");
  }
  const deadline = monotonicNow() + timeoutMs;
  while (monotonicNow() < deadline) {
    let expired = false;
    let release: ReturnType<typeof ownErrors> | undefined;
    let cancelTimer: () => void;
    const timeout = new Promise<"timeout">((resolve) => {
      cancelTimer = setUnrefTimeoutAt(deadline, () => {
        expired = true;
        release?.(true);
        resolve("timeout");
      });
    });
    const read = pool.connect().then(async (client) => {
      release = ownErrors(client, () => undefined);
      const remaining = Math.ceil(deadline - monotonicNow());
      if (expired || remaining <= 0) {
        release();
        return "timeout" as const;
      }
      try {
        await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${remaining};
          SET LOCAL idle_in_transaction_session_timeout = ${remaining}`);
        const receipt = await readReceipt(client, taskId, requestId);
        await client.query("COMMIT");
        if (!expired) release();
        return receipt;
      } catch (error) {
        if (!expired) release(true);
        if (monotonicNow() >= deadline) return "timeout" as const;
        throw error;
      }
    });
    const receipt = await Promise.race([read, timeout]).finally(() => cancelTimer());
    if (receipt === "timeout" || receipt?.status !== "pending") return receipt;
    const remaining = Math.ceil(deadline - monotonicNow());
    if (remaining <= 0) return "timeout";
    await sleep(Math.min(25, remaining));
  }
  return "timeout";
}
