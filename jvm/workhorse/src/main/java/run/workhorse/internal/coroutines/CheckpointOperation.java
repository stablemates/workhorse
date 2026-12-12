package run.workhorse.internal.coroutines;

import java.util.concurrent.Callable;
import java.util.concurrent.locks.Condition;
import org.jspecify.annotations.Nullable;

/** Lets a Kotlin caller cancel a checkpoint wait without interrupting a JDBC statement. */
public interface CheckpointOperation<T extends @Nullable Object> extends Callable<T> {
  interface Registry {
    Reservation reserveCheckpoint(String name);
  }

  interface Reservation extends AutoCloseable {
    @Override
    void close();
  }

  @Nullable Reservation reservation();

  void checkActive();

  void await(Condition changed) throws InterruptedException;
}
