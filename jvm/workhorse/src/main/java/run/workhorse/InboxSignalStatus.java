package run.workhorse;

/** The result of a signal send to a task inbox. */
public enum InboxSignalStatus {
  /** The inbox accepted the signal. */
  ACCEPTED,
  /** The inbox already accepted this request. */
  DUPLICATE,
  /** The task can no longer receive signals. */
  STALE,
  /** No such task exists. */
  NOT_FOUND,
  /** The task reached the inbox limit. */
  LIMIT_EXCEEDED
}
