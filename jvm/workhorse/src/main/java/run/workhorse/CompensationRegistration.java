package run.workhorse;

/** The registration and its position in the task's cleanup list. */
public record CompensationRegistration(Status status, int position) {
  /** Whether this call added the cleanup task. */
  public enum Status {
    /** This call registered the cleanup task. */
    REGISTERED,
    /** A previous call registered the same input and cleanup task. */
    EXISTING
  }
}
