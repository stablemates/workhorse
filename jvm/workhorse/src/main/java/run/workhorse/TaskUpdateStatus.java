package run.workhorse;

/** The result of a request to update a task, including a replay of an earlier request. */
public enum TaskUpdateStatus {
  /** The request awaits a decision. */
  PENDING,
  /** The handler applied the update. */
  APPLIED,
  /** The handler rejected the update. */
  REJECTED,
  /** The task finished without a decision. */
  CLOSED,
  /** The request ID has a different actor or input. */
  CONFLICT,
  /** The task is not accepting updates. */
  UNAVAILABLE,
  /** The request is invalid. */
  INVALID,
  /** The task has 64 receipts. */
  FULL,
  /** The task or handler version does not match. */
  STALE,
  /** The inbox reached a limit. */
  LIMIT_EXCEEDED,
  /** The inbox could not find the task. */
  NOT_FOUND
}
