package run.workhorse;

import org.jspecify.annotations.Nullable;

/** The request status, JSON decision result, and reason for closure without a decision. */
public record TaskUpdateReceipt(Status status, @Nullable Object result, @Nullable Reason reason) {
  /** The state of a stored request. */
  public enum Status {
    /** The request awaits a decision. */
    PENDING,
    /** The handler applied the update. */
    APPLIED,
    /** The handler rejected the update. */
    REJECTED,
    /** The task finished without a decision. */
    CLOSED
  }

  /** Why the task closed the request. */
  public enum Reason {
    /** The task was canceled. */
    CANCELED,
    /** The task failed. */
    FAILED,
    /** The task finished. */
    FINISHED
  }
}
