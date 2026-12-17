package run.workhorse;

/** PostgreSQL refused a handler operation with the indicated status. */
public final class OperationRefusedException extends NamedOperationException {
  private static final long serialVersionUID = 1L;
  private final String status;

  /** A refusal for the operation and name. */
  public OperationRefusedException(String operation, String name, String status) {
    super(operation, name, "returned " + status);
    this.status = status;
  }

  /** The status PostgreSQL returned. */
  public String status() {
    return status;
  }
}
