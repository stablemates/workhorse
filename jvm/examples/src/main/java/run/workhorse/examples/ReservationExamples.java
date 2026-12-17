package run.workhorse.examples;

import java.time.Duration;
import run.workhorse.CheckpointOptions;
import run.workhorse.HandlerContext;
import run.workhorse.TaskCompensation;

public final class ReservationExamples {
  public interface Stock {
    String reserve(String orderId, String idempotencyKey);
  }

  private final Stock stock;

  public ReservationExamples(Stock stock) {
    this.stock = stock;
  }

  String reserveWithRetries(HandlerContext context, String orderId) {
    // docs:start java-checkpoint-retries-reserve
    String reservation =
        context.retryCheckpoint(
            "reserve",
            String.class,
            orderId,
            3,
            Duration.ofSeconds(5),
            () -> stock.reserve(orderId, "reserve:" + orderId));
    // docs:end
    return reservation;
  }

  String reserveWithCompensation(HandlerContext context, String orderId) {
    // docs:start java-compensation-reserve
    var cleanup = new TaskCompensation("cleanup", "release", orderId);
    context.registerCompensation("reserve", orderId, cleanup);
    String reservation =
        context.checkpoint(
            "reserve",
            String.class,
            CheckpointOptions.input(orderId),
            () -> stock.reserve(orderId, "reserve:" + orderId));
    // docs:end
    return reservation;
  }
}
