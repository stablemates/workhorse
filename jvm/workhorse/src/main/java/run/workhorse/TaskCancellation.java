package run.workhorse;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.jspecify.annotations.Nullable;

/** The worker's {@link CancellationToken}. Only the worker cancels it. */
final class TaskCancellation implements CancellationToken {
  private final AtomicReference<@Nullable CancellationReason> reason = new AtomicReference<>();
  private final CountDownLatch cancelled = new CountDownLatch(1);
  private final List<Callback> callbacks = new CopyOnWriteArrayList<>();
  // Gets the error type of a callback that threw. The worker writes it as a worker record.
  private final Consumer<String> callbackFailed;

  /** A token whose callback failures go nowhere, for tests. */
  TaskCancellation() {
    this(errorType -> {});
  }

  /** A token that gives the error type of each callback that throws to {@code callbackFailed}. */
  TaskCancellation(Consumer<String> callbackFailed) {
    this.callbackFailed = callbackFailed;
  }

  @Override
  public boolean isCancelled() {
    return reason.get() != null;
  }

  @Override
  public @Nullable CancellationReason reason() {
    return reason.get();
  }

  @Override
  public void throwIfCancelled() {
    CancellationReason current = reason.get();
    if (current != null) {
      throw new CancelledException(current);
    }
  }

  @Override
  public void await() throws InterruptedException {
    cancelled.await();
  }

  @Override
  public boolean await(Duration timeout) throws InterruptedException {
    long nanos;
    try {
      nanos = timeout.toNanos();
    } catch (ArithmeticException overflow) {
      nanos = Long.MAX_VALUE;
    }
    return cancelled.await(nanos, TimeUnit.NANOSECONDS);
  }

  @Override
  public AutoCloseable onCancel(Runnable callback) {
    Callback entry = new Callback(callback, callbackFailed);
    callbacks.add(entry);
    if (reason.get() != null) {
      entry.run();
    }
    return () -> callbacks.remove(entry);
  }

  /** Cancels the token with {@code why}. Returns whether this call set the reason. */
  boolean cancel(CancellationReason why) {
    if (!reason.compareAndSet(null, why)) {
      return false;
    }
    // The snapshot comes before the wake, so a waiter that wakes and closes its callback handle
    // cannot remove the callback before it runs.
    List<Callback> registered = List.copyOf(callbacks);
    cancelled.countDown();
    // The heartbeat thread and the drain cancel tokens, so a callback that blocks must not run on
    // them: it could hold up every lease renewal, or keep the drain from its interrupt.
    if (!registered.isEmpty()) {
      Thread.ofVirtual()
          .name("workhorse-cancellation-callbacks")
          .start(
              () -> {
                for (Callback callback : registered) {
                  callback.run();
                }
              });
    }
    return true;
  }

  /** A callback that runs at most once, whichever of a cancel and a registration runs it. */
  private static final class Callback {
    private final Runnable body;
    private final Consumer<String> failed;
    private final AtomicBoolean ran = new AtomicBoolean();

    Callback(Runnable body, Consumer<String> failed) {
      this.body = body;
      this.failed = failed;
    }

    void run() {
      if (!ran.compareAndSet(false, true)) {
        return;
      }
      try {
        body.run();
      } catch (RuntimeException error) {
        // The record names the error type only, because the message can hold application data.
        // A logger that throws must not reach the cancellation.
        try {
          failed.accept(error.getClass().getName());
        } catch (RuntimeException ignored) {
          // The logger failed.
        }
      }
    }
  }
}
