/**
 * The prompt that the README and the guide give as an example. The user's own AI reads the files
 * and suggests changes; Workhorse applies none.
 */
export const STATS_EXPORT_EXAMPLE_PROMPT = `You help me tune a Workhorse deployment. Workhorse is a durable task queue on PostgreSQL.
The attached files are a statistics export of one database. Read README.md first: it defines
each table and column, the coverage rules, and the settings that the export cannot see.

1. For each queue, compare the load in stats (enqueued, attempts, waitP95Ms) with the capacity:
   queues.liveWorkerSlots, queues.maxActive, queues.rateLimit, queues.availableTokens, and
   backlog.ready.
2. Find rate-limit pressure: hours where waits grow while enqueued stays high. Use errorsHourly
   with stats for the same pairId and hourStart = bucketStart, and only inside
   coverage.observed.errorHours.
3. Check retries: retryRatio, attemptRetry, attemptLeaseExpired, attemptDeadlineOrTimeout,
   maxAttempts, retryPolicy and executionTimeoutMs in taskSettings, and the default retry policy
   of each queue in queues.defaultRetryPolicy.
4. For each change, name the setting, its current value and source, the new value, the evidence
   (table, pairId, hours), and the risk.

Do not change a setting that README.md lists as not visible; ask me for its value. Say which
conclusions the coverage section limits.`;
