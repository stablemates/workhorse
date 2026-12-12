package run.workhorse;

/** A checkpoint operation cannot charge the budget that admitted its task. */
public final class CheckpointPermitConflictException extends ConflictException {
  private static final long serialVersionUID = 1L;
  private final String budget;
  private final int cost;

  /** A terminal refusal for the task's own budget. */
  public CheckpointPermitConflictException(String name, String budget, int cost) {
    super("checkpoint", name);
    this.budget = budget;
    this.cost = cost;
  }

  @Override
  public String getMessage() {
    return "checkpoint " + name() + " cannot charge its task's budget " + budget;
  }

  /** The requested budget. */
  public String budget() {
    return budget;
  }

  /** The requested number of tokens. */
  public int cost() {
    return cost;
  }

  /** The refusal code. */
  public String reason() {
    return "own_budget";
  }
}
