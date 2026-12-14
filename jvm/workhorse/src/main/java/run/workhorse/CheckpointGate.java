package run.workhorse;

import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import org.jspecify.annotations.Nullable;
import run.workhorse.internal.coroutines.CheckpointOperation;

/** One activation's admission turn. The turn spans a decision and any drain, not the operation. */
final class CheckpointGate {
  private final ReentrantLock lock = new ReentrantLock();
  private final Condition changed = lock.newCondition();
  private final UUID taskId;
  private final Runnable checkLease;
  private boolean deciding;
  private int outstanding;
  private volatile boolean ended;
  private volatile @Nullable RuntimeException failure;
  private volatile @Nullable LeaseLostException staleFence;

  CheckpointGate(UUID taskId, Runnable checkLease) {
    this.taskId = taskId;
    this.checkLease = checkLease;
  }

  void checkDecision() {
    RuntimeException error = failure;
    if (error != null) {
      throw error;
    }
  }

  void checkFence() {
    LeaseLostException lost = staleFence;
    if (lost != null) {
      throw lost;
    }
  }

  void check(Callable<?> operation) throws InterruptedException {
    check(operation, true);
  }

  private void check(Callable<?> operation, boolean metered) throws InterruptedException {
    checkLease.run();
    if (metered) {
      checkFence();
      checkDecision();
    }
    if (ended) {
      throw new LeaseLostException(taskId, "checkpoint");
    }
    if (operation instanceof CheckpointOperation<?> caller) {
      caller.checkActive();
    }
    if (Thread.currentThread().isInterrupted()) {
      throw new InterruptedException();
    }
  }

  void enterContinuation() {
    lock.lock();
    try {
      checkLease.run();
      checkFence();
      checkDecision();
      if (ended || deciding || outstanding != 0) {
        throw new IllegalStateException(
            "Cannot continue during a checkpoint permit or another continuation");
      }
      deciding = true;
    } finally {
      lock.unlock();
    }
  }

  boolean enter(Callable<?> operation) throws InterruptedException {
    lock.lock();
    try {
      waitFor(operation, () -> !deciding, true);
      deciding = true;
      return outstanding == 0;
    } finally {
      lock.unlock();
    }
  }

  void drain(Callable<?> operation) throws InterruptedException {
    await(operation, () -> outstanding == 0);
  }

  void await(Callable<?> operation, BooleanSupplier ready) throws InterruptedException {
    await(operation, ready, true);
  }

  void await(Callable<?> operation, BooleanSupplier ready, boolean metered)
      throws InterruptedException {
    lock.lock();
    try {
      waitFor(operation, ready, metered);
    } finally {
      lock.unlock();
    }
  }

  private void waitFor(Callable<?> operation, BooleanSupplier ready, boolean metered)
      throws InterruptedException {
    while (true) {
      if (metered) {
        check(operation);
      }
      if (ready.getAsBoolean()) {
        return;
      }
      if (!metered) {
        check(operation, false);
      }
      if (operation instanceof CheckpointOperation<?> caller) {
        caller.await(changed);
      } else {
        changed.await();
      }
    }
  }

  void leave(boolean granted) {
    lock.lock();
    try {
      if (granted) {
        outstanding++;
      }
      deciding = false;
      changed.signalAll();
    } finally {
      lock.unlock();
    }
  }

  void savedOrFailed() {
    lock.lock();
    try {
      outstanding--;
      changed.signalAll();
    } finally {
      lock.unlock();
    }
  }

  LeaseLostException markStale() {
    LeaseLostException lost = new LeaseLostException(taskId, "checkpoint");
    staleFence = lost;
    stop(lost);
    return lost;
  }

  void stop(RuntimeException error) {
    failure = error;
    signal();
  }

  void signal() {
    lock.lock();
    try {
      changed.signalAll();
    } finally {
      lock.unlock();
    }
  }

  void finish() {
    lock.lock();
    try {
      ended = true;
      changed.signalAll();
      while (deciding) {
        changed.awaitUninterruptibly();
      }
    } finally {
      lock.unlock();
    }
  }
}
