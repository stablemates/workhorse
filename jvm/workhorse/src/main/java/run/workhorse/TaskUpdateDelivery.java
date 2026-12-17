package run.workhorse;

import java.util.UUID;
import org.jspecify.annotations.Nullable;

/** An update with its request ID and actor from the inbox, not from the JSON input. */
public record TaskUpdateDelivery(
    Status status, UUID requestId, String requestedBy, @Nullable Object input) {
  /** Whether the handler still needs to decide this update. */
  public enum Status {
    /** The handler must decide the update. */
    DELIVERED,
    /** A previous call applied the update. */
    APPLIED,
    /** A previous call rejected the update. */
    REJECTED
  }
}
