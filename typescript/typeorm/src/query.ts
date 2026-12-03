import type { QueryResultRow } from "pg";
import type { TypeOrmExecutor } from "./index.js";

/** Run one statement on TypeORM, normalizing undefined multi-statement pg results to empty rows. */
export async function executeTypeOrm(
  executor: TypeOrmExecutor,
  statement: string,
  values: readonly unknown[],
): Promise<readonly QueryResultRow[]> {
  return (await executor.query<QueryResultRow[] | undefined>(statement, [...values])) ?? [];
}
