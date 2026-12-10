import type { StatsExportCell, StatsExportTableName } from "../../src/stats-export/index.js";

/**
 * The rows of the tables that the size budget never cuts, each table at its row limit, with the
 * widest value in each cell (spec section 7). A text cell is a label whose JSON form has the 256-byte
 * limit and needs an escape for each character; a number has the most digits that its column type
 * allows. Several cells cannot be at their widest at the same time (an exportOverflow pair has no
 * task type), so the result is an upper bound, not a reachable document.
 */

/** A text whose JSON form is exactly 256 bytes, with an escape for each character. */
export const WIDEST_LABEL = '"'.repeat(127);
const TIMESTAMP = "2026-12-10T00:05:00.000Z";
/**
 * The widest retry policy that normalize_retry_policy_v1 stores: an exponential policy with the
 * largest delays (31,536,000,000 ms) and the largest multiplier.
 */
const WIDEST_RETRY_POLICY = {
  type: "exponential",
  initialDelayMs: 31_536_000_000,
  multiplier: 100,
  maxDelayMs: 31_536_000_000,
};
/** The widest bigint value. */
const BIGINT = -9_007_199_254_740_991;
/** The widest integer value. */
const INTEGER = -2_147_483_648;
/** A number with three fraction digits, as wide as the widest bigint. */
const NUMBER = -123_456_789_012.345;

/** The row limits of the tables that the size budget never cuts. */
export const NEVER_CUT_ROWS = {
  // 200 named pairs, an exportOverflow and a rollupOverflow pair for each of 2,000 queues, and
  // the one queueOverflow pair.
  pairs: 200 + 2 * 2000 + 1,
  queues: 2000,
  backlog: 200 + 2 * 2000 + 1,
  budgets: 2000,
  policies: 24,
  workers: 1000,
  errorNames: 2000,
} as const satisfies Partial<Record<StatsExportTableName, number>>;

/** `count` rows from `row`. */
function times<T>(count: number, row: (index: number) => T): T[] {
  return Array.from({ length: count }, (_, index) => row(index));
}

/** The never-cut tables, each at its row limit with its widest cells. */
export function worstCaseNeverCutRows(): Partial<
  Record<StatsExportTableName, StatsExportCell[][]>
> {
  return {
    pairs: times(NEVER_CUT_ROWS.pairs, (index) => [
      index + 1,
      WIDEST_LABEL,
      WIDEST_LABEL,
      "rollupOverflow",
      2000,
      4201,
    ]),
    queues: times(NEVER_CUT_ROWS.queues, (index) => [
      index + 1,
      WIDEST_LABEL,
      "full",
      "unknown",
      "mayUndercount",
      "missesLongDelays",
      false,
      "operator",
      TIMESTAMP,
      false,
      false,
      BIGINT,
      BIGINT,
      BIGINT,
      BIGINT,
      BIGINT,
      BIGINT,
      WIDEST_LABEL,
      TIMESTAMP,
      NUMBER,
      BIGINT,
      BIGINT,
      WIDEST_LABEL,
      TIMESTAMP,
      1000,
      100_000,
      // rateLimitNamespaceId and concurrencyNamespaceId: at most 6,000 namespaces.
      6000,
      6000,
      WIDEST_RETRY_POLICY,
      "operator",
      TIMESTAMP,
    ]),
    backlog: times(NEVER_CUT_ROWS.backlog, (index) => [
      index + 1,
      400_000,
      400_000,
      400_000,
      400_000,
      400_000,
      BIGINT,
    ]),
    budgets: times(NEVER_CUT_ROWS.budgets, () => [
      WIDEST_LABEL,
      BIGINT,
      BIGINT,
      BIGINT,
      BIGINT,
      WIDEST_LABEL,
      TIMESTAMP,
      NUMBER,
      1001,
      false,
      false,
      // budgetId: at most 23,005 budgets (2,000 budgets and 21,005 taskSettings top rows).
      23_005,
      // namespaceId: at most 6,000 namespaces.
      6000,
    ]),
    policies: times(NEVER_CUT_ROWS.policies, () => [
      "maintenance",
      "partitionPreparationIntervalMs",
      WIDEST_LABEL,
      "application",
      WIDEST_LABEL,
      TIMESTAMP,
      TIMESTAMP,
    ]),
    workers: times(NEVER_CUT_ROWS.workers, (index) => [
      `w${index + 1}`,
      times(32, () => 2000),
      false,
      INTEGER,
      INTEGER,
      false,
      INTEGER,
      INTEGER,
      INTEGER,
      TIMESTAMP,
      "worker-report",
      false,
      "operator",
    ]),
    errorNames: times(NEVER_CUT_ROWS.errorNames, (index) => [
      index + 1,
      "application",
      WIDEST_LABEL,
    ]),
  };
}
