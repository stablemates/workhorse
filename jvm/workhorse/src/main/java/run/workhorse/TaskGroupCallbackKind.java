package run.workhorse;

/** The callback kinds in the order a group first tries them. */
public enum TaskGroupCallbackKind {
  /** Selected when the group finishes. */
  ON_FINISH,
  /** Selected when the group succeeds. */
  ON_SUCCESS,
  /** Selected when the group fails. */
  ON_FAILURE
}
