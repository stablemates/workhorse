package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

final class WorkerPollingOnlyGraceTest {

  @Test
  void doesNotWarnWhenListenerConnectsWithinStartupGrace() throws Exception {
    AtomicBoolean listening = new AtomicBoolean(false);
    AtomicInteger warnings = new AtomicInteger();
    Worker.PollingOnlyMonitor monitor =
        new Worker.PollingOnlyMonitor(
            TimeUnit.MILLISECONDS.toNanos(150), listening::get, warnings::incrementAndGet);
    try {
      Thread.sleep(30);
      monitor.observe();
      assertEquals(0, warnings.get());

      listening.set(true);
      monitor.observe();
      Thread.sleep(160);
      assertEquals(0, warnings.get());
    } finally {
      monitor.stop();
      listening.set(false);
      monitor.observe();
    }
    assertEquals(0, warnings.get());
  }

  @Test
  void warnsOnceWhenListenerMissesStartupGrace() throws Exception {
    AtomicBoolean listening = new AtomicBoolean(false);
    AtomicInteger warnings = new AtomicInteger();
    Worker.PollingOnlyMonitor monitor =
        new Worker.PollingOnlyMonitor(
            TimeUnit.MILLISECONDS.toNanos(60), listening::get, warnings::incrementAndGet);
    try {
      long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
      while (warnings.get() == 0 && System.nanoTime() - deadline < 0) {
        Thread.sleep(10);
      }
      assertEquals(1, warnings.get());

      monitor.observe();
      Thread.sleep(50);
      assertEquals(1, warnings.get());
    } finally {
      monitor.stop();
    }
  }

  @Test
  void warnsImmediatelyWhenListenerDropsAfterConnecting() {
    AtomicBoolean listening = new AtomicBoolean(false);
    AtomicInteger warnings = new AtomicInteger();
    Worker.PollingOnlyMonitor monitor =
        new Worker.PollingOnlyMonitor(
            TimeUnit.SECONDS.toNanos(5), listening::get, warnings::incrementAndGet);
    try {
      listening.set(true);
      monitor.observe();
      assertEquals(0, warnings.get());

      listening.set(false);
      monitor.observe();
      assertEquals(1, warnings.get());

      monitor.observe();
      assertEquals(1, warnings.get());

      listening.set(true);
      monitor.observe();
      listening.set(false);
      monitor.observe();
      assertEquals(2, warnings.get());
    } finally {
      monitor.stop();
    }
  }
}
