package run.workhorse;

/** A budget cannot grant the permit. The task's retry policy applies. */
public final class CheckpointPermitConfigurationException extends WorkhorseException {
  private static final long serialVersionUID = 1L;
  private final String name;
  private final String budget;
  private final int cost;
  private final String reason;

  /** A refusal for a missing budget, a missing rate or a cost above the burst. */
  public CheckpointPermitConfigurationException(
      String name, String budget, int cost, String reason) {
    super("checkpoint " + name + " cannot charge budget " + budget + ": " + reason);
    this.name = name;
    this.budget = budget;
    this.cost = cost;
    this.reason = reason;
  }

  /** The operation that requested the permit. */
  public String operation() {
    return "checkpoint";
  }

  /** The checkpoint name. */
  public String name() {
    return name;
  }

  /** The requested budget. */
  public String budget() {
    return budget;
  }

  /** The requested number of tokens. */
  public int cost() {
    return cost;
  }

  /** The refusal code: {@code missing_budget}, {@code no_rate} or {@code over_burst}. */
  public String reason() {
    return reason;
  }
}
