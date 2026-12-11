package run.workhorse.internal.telemetry;

import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import org.jspecify.annotations.Nullable;

/**
 * The standard output writer of the process (ADR 0131, section 5). It acts as the standard console
 * logger of the JDK: it writes each line on the calling thread, under one lock of the process, and
 * waits for the write. It has no deadline, no queue, and no writer thread.
 *
 * <p>The process writer writes to one {@link FileOutputStream} of {@link FileDescriptor#out} that
 * it never closes. That write is not interruptible: a thread that is interrupted while it waits in
 * the write continues to wait, and descriptor 1 stays open. The writer does not use {@code
 * System.out}, because a {@code PrintStream} hides each {@link IOException}, and an application can
 * replace it. It does not use a {@code FileChannel}, because an interrupt closes that channel and
 * the JDK then points descriptor 1 to {@code /dev/null}.
 *
 * <p>A write error never reaches the caller. The messages {@code Broken pipe} and {@code Bad file
 * descriptor} turn off the route for the life of the process, with one report to standard error.
 * After each other error, the writer also checks {@link FileDescriptor#valid} of descriptor 1. An
 * application that calls {@code System.out.close()} closes descriptor 1, and the next write fails
 * with {@code Stream Closed}. The descriptor is then not valid, so that error also turns off the
 * route with one report. Each other error drops the line, and the first one is reported once.
 */
public final class StdoutLogWriter {
  /** The report when standard output is closed. Each SDK uses the same text. */
  static final String CLOSED_REPORT =
      "Workhorse stopped writing log records because standard output is closed";

  /** The part of standard output that the writer uses. A test gives a fake output. */
  @FunctionalInterface
  public interface Output {
    /** Writes the full line, or throws. */
    void write(byte[] line) throws IOException;
  }

  private static final class ProcessStreams {
    // Never closed: the stream holds descriptor 1 of the process.
    private static final FileOutputStream STDOUT = new FileOutputStream(FileDescriptor.out);
    private static final FileOutputStream STDERR = new FileOutputStream(FileDescriptor.err);

    private ProcessStreams() {}

    /** Writes one report line to standard error, and ignores a failure of the report. */
    static void report(String message) {
      try {
        STDERR.write((message + "\n").getBytes(StandardCharsets.UTF_8));
      } catch (IOException | RuntimeException ignored) {
        // The report is lost.
      }
    }
  }

  // The writer of this process, created at its first use. A test can replace it.
  private static volatile @Nullable StdoutLogWriter processWriter;

  private final Output output;
  private final Consumer<String> report;
  private final BooleanSupplier outputValid;
  private final ReentrantLock lock = new ReentrantLock();
  private volatile boolean closed;
  // Guarded by lock.
  private boolean failureReported;

  /**
   * A writer on {@code output}. {@code report} writes one line to standard error. It runs on the
   * calling thread after the writer releases its lock.
   */
  public StdoutLogWriter(Output output, Consumer<String> report) {
    this(output, report, () -> true);
  }

  /**
   * A writer on {@code output}. After a failed write, {@code outputValid} tells whether the
   * descriptor of the output is still open. If it is not, the writer turns off the route.
   */
  public StdoutLogWriter(Output output, Consumer<String> report, BooleanSupplier outputValid) {
    this.output = output;
    this.report = report;
    this.outputValid = outputValid;
  }

  /** The writer of this process, on descriptor 1, created at its first use. */
  public static StdoutLogWriter process() {
    StdoutLogWriter writer = processWriter;
    if (writer != null) {
      return writer;
    }
    synchronized (StdoutLogWriter.class) {
      writer = processWriter;
      if (writer == null) {
        writer =
            new StdoutLogWriter(
                standardOutput(), ProcessStreams::report, StdoutLogWriter::standardOutputValid);
        processWriter = writer;
      }
      return writer;
    }
  }

  /**
   * Replaces the writer of this process, for tests only. Returns the earlier writer, which the test
   * gives back to restore it. A {@code null} writer makes the next use create a new one.
   */
  public static @Nullable StdoutLogWriter replaceProcess(@Nullable StdoutLogWriter writer) {
    synchronized (StdoutLogWriter.class) {
      StdoutLogWriter previous = processWriter;
      processWriter = writer;
      return previous;
    }
  }

  /** The output on descriptor 1 that the process writer uses. A test can wrap it. */
  public static Output standardOutput() {
    return ProcessStreams.STDOUT::write;
  }

  /**
   * Whether descriptor 1 of the process is open. {@code System.out.close()} closes it, and the
   * shared {@link FileDescriptor#out} object then reports that it is not valid.
   */
  public static boolean standardOutputValid() {
    return FileDescriptor.out.valid();
  }

  /** Writes one report line to standard error, as the process writer does. */
  public static void reportToStandardError(String message) {
    ProcessStreams.report(message);
  }

  /** True after standard output closed. Later records cost no encode and no write. */
  public boolean closed() {
    return closed;
  }

  /**
   * Writes one encoded line, and returns when the output took the full line. It never throws.
   *
   * <p>A thread that already holds the lock of this writer drops the line. Such a write comes from
   * code that the output calls while it writes, such as a logging bridge. The lock is reentrant, so
   * the write would not wait, but its line would split the line of the outer write.
   */
  public void write(byte[] line) {
    if (closed || lock.isHeldByCurrentThread()) {
      return;
    }
    String message = null;
    lock.lock();
    try {
      if (closed) {
        return;
      }
      try {
        output.write(line);
      } catch (IOException error) {
        message = failed(error);
      } catch (RuntimeException error) {
        message = failed(error);
      }
    } finally {
      lock.unlock();
    }
    if (message != null) {
      try {
        report.accept(message);
      } catch (RuntimeException ignored) {
        // A failure of the report is ignored.
      }
    }
  }

  /** Applies the error rule under the lock, and returns the report to write, if one. */
  private @Nullable String failed(Exception error) {
    if ((error instanceof IOException && closedOutput(error.getMessage())) || !valid()) {
      closed = true;
      return CLOSED_REPORT;
    }
    if (failureReported) {
      return null;
    }
    failureReported = true;
    String detail = error.getMessage();
    return "Workhorse could not write a log record to standard output ("
        + (error instanceof IOException && detail != null ? detail : error.getClass().getName())
        + ")";
  }

  /** Whether the descriptor of the output is open. A check that fails counts as open. */
  private boolean valid() {
    try {
      return outputValid.getAsBoolean();
    } catch (RuntimeException ignored) {
      return true;
    }
  }

  /**
   * Whether the message of an {@link IOException} names a closed output. A JDK {@code IOException}
   * has no error number, so the writer reads the text of {@code EPIPE} and {@code EBADF}. A message
   * in another language does not match, and each later record then costs one encode and one failed
   * write.
   */
  static boolean closedOutput(@Nullable String message) {
    return message != null
        && (message.startsWith("Broken pipe") || message.startsWith("Bad file descriptor"));
  }
}
