package run.workhorse;

/** The decision a handler records with the update result. */
public enum TaskUpdateDecision {
  /** Replace the state and increase the revision. */
  APPLIED,
  /** Keep the state and revision. */
  REJECTED
}
