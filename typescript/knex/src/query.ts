import type { Knex } from "knex";
import type { QueryResultRow } from "pg";
import type { KnexExecutor } from "./index.js";

export function assertKnexExecutor(executor: KnexExecutor): void {
  const config = executor.client.config as Knex.Config;
  if (config.client !== "pg" || config.postProcessResponse !== undefined) {
    throw new TypeError("Workhorse Knex requires client: pg without postProcessResponse");
  }
}

function isKnexQueryResult(result: unknown): result is { rows: QueryResultRow[] } {
  return (
    result !== null &&
    typeof result === "object" &&
    "rows" in result &&
    Array.isArray(result.rows) &&
    result.rows.every(
      (row: unknown) => row !== null && typeof row === "object" && !Array.isArray(row),
    )
  );
}

export async function executeKnex(
  executor: KnexExecutor,
  statement: string,
  values: readonly unknown[],
): Promise<readonly QueryResultRow[]> {
  assertKnexExecutor(executor);
  const result: unknown = await executor
    .raw(statement)
    .options({ text: statement, values: [...values] });
  // node-postgres returns one result per statement when a parameter-free script has several, as a
  // schema installation or migration does. The rows of the last statement are the script's rows.
  const results = Array.isArray(result) ? result : [result];
  if (results.length === 0 || !results.every(isKnexQueryResult)) {
    throw new TypeError("Workhorse Knex requires one node-postgres result with object rows");
  }
  return results.at(-1)!.rows;
}
