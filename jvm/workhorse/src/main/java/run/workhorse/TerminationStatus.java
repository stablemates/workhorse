package run.workhorse;

/** The result of an audited request to terminate a task. */
public enum TerminationStatus {
  /** The request canceled the task. */
  TERMINATED,
  /** A previous call terminated the task with the same request. */
  REPLAYED,
  /** The request ID has different audit fields. */
  REQUEST_CONFLICT,
  /** The task had already finished. */
  ALREADY_TERMINAL,
  /** The task does not support termination. */
  UNSUPPORTED,
  /** No such task exists. */
  NOT_FOUND
}
