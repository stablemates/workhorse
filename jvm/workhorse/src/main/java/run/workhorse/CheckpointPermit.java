package run.workhorse;

import java.nio.charset.StandardCharsets;

/** A charge of {@code cost} tokens to {@code budget} for one checkpoint operation. */
public record CheckpointPermit(String budget, int cost) {
  /** A charge of one token. */
  public CheckpointPermit(String budget) {
    this(budget, 1);
  }

  /** A charge of 1 through 1,000,000 tokens. */
  public CheckpointPermit {
    checkBudget(budget);
    if (cost < 1 || cost > 1_000_000) {
      throw new IllegalArgumentException("cost must be 1 through 1000000");
    }
  }

  static void checkBudget(String budgetName) {
    if (budgetName == null
        || budgetName.isEmpty()
        || budgetName.indexOf('\0') >= 0
        || budgetName.getBytes(StandardCharsets.UTF_8).length > 256
        || !StandardCharsets.UTF_8.newEncoder().canEncode(budgetName)) {
      throw new IllegalArgumentException(
          "budgetName must be 1 through 256 UTF-8 bytes without NUL");
    }
  }
}
