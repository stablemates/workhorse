package run.workhorse;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import run.workhorse.internal.Values;

/**
 * The options of one enqueue request. Each field is a keyword of Ruby's {@code Queue#enqueue}, and
 * {@code null} takes that keyword's default.
 *
 * <p>Set at most one of {@code idempotency}, {@code debounce}, and {@code throttle}. A debounce
 * uses its PostgreSQL-owned window instead of {@code runAt}. Debounce and throttle cannot combine
 * with {@code dependencies} or {@code handlerVersion}. Only a direct enqueue or a child in a named
 * join can use {@code handlerVersion}. A child does not inherit the version of its parent.
 *
 * @param queue the queue, or {@code null} for the queue's default queue
 * @param priority the priority, -100 to 100, or {@code null} for 0
 * @param concurrencyKey the concurrency key, or {@code null}
 * @param budget the named budget, or {@code null}
 * @param runAt the earliest run time, or {@code null} for now
 * @param deadline the absolute deadline, or {@code null}
 * @param executionTimeout the timeout of each attempt, or {@code null} or zero for none. A nonzero
 *     duration must round to 1 ms or more.
 * @param maxAttempts the attempt limit, 1 to 100, or {@code null} or 0 for 25
 * @param retryPolicy the persisted retry policy, such as {@code {"type": "fixed", "delayMs":
 *     1000}}, or {@code null}
 * @param tags at most 20 tags of 1 to 100 characters
 * @param idempotency the enqueue idempotency, or {@code null}
 * @param debounce the keyed debounce, or {@code null}
 * @param throttle the keyed throttle, or {@code null}
 * @param dependencies the prerequisite tasks, or {@code null}
 * @param budgetCost the cost against the named budget, 1 to 1,000,000, or {@code null} for 1
 * @param handlerVersion the required handler version, or {@code null} for any version
 * @param cancelWithParent whether to request cancellation when the parent is cancelled. Only child
 *     requests accept {@code true}.
 */
public record EnqueueOptions(
    @Nullable String queue,
    @Nullable Integer priority,
    @Nullable String concurrencyKey,
    @Nullable String budget,
    @Nullable Instant runAt,
    @Nullable Instant deadline,
    @Nullable Duration executionTimeout,
    @Nullable Integer maxAttempts,
    @Nullable Map<String, ?> retryPolicy,
    List<String> tags,
    @Nullable Idempotency idempotency,
    @Nullable Debounce debounce,
    @Nullable Throttle throttle,
    @Nullable Dependencies dependencies,
    @Nullable Integer budgetCost,
    @Nullable String handlerVersion,
    boolean cancelWithParent) {
  private static final EnqueueOptions DEFAULTS = builder().build();

  /** Copies the tags, and copies the retry policy into an unmodifiable map. */
  public EnqueueOptions {
    retryPolicy = Values.deepCopy(retryPolicy);
    tags = List.copyOf(tags);
    if (handlerVersion != null) {
      requireHandlerVersion(handlerVersion);
    }
  }

  /** The options without a child cancellation policy. */
  public EnqueueOptions(
      @Nullable String queue,
      @Nullable Integer priority,
      @Nullable String concurrencyKey,
      @Nullable String budget,
      @Nullable Instant runAt,
      @Nullable Instant deadline,
      @Nullable Duration executionTimeout,
      @Nullable Integer maxAttempts,
      @Nullable Map<String, ?> retryPolicy,
      List<String> tags,
      @Nullable Idempotency idempotency,
      @Nullable Debounce debounce,
      @Nullable Throttle throttle,
      @Nullable Dependencies dependencies,
      @Nullable Integer budgetCost,
      @Nullable String handlerVersion) {
    this(
        queue,
        priority,
        concurrencyKey,
        budget,
        runAt,
        deadline,
        executionTimeout,
        maxAttempts,
        retryPolicy,
        tags,
        idempotency,
        debounce,
        throttle,
        dependencies,
        budgetCost,
        handlerVersion,
        false);
  }

  static String requireHandlerVersion(@Nullable String version) {
    if (version == null
        || version.isEmpty()
        || version.indexOf('\0') >= 0
        || version.length() > 256
        || !StandardCharsets.UTF_8.newEncoder().canEncode(version)
        || version.getBytes(StandardCharsets.UTF_8).length > 256) {
      throw new IllegalArgumentException(
          "handlerVersion must contain 1 to 256 UTF-8 bytes and no NUL");
    }
    return version;
  }

  public EnqueueOptions(
      @Nullable String queue,
      @Nullable Integer priority,
      @Nullable String concurrencyKey,
      @Nullable String budget,
      @Nullable Instant runAt,
      @Nullable Instant deadline,
      @Nullable Duration executionTimeout,
      @Nullable Integer maxAttempts,
      @Nullable Map<String, ?> retryPolicy,
      List<String> tags,
      @Nullable Idempotency idempotency,
      @Nullable Debounce debounce,
      @Nullable Throttle throttle,
      @Nullable Dependencies dependencies,
      @Nullable Integer budgetCost) {
    this(
        queue,
        priority,
        concurrencyKey,
        budget,
        runAt,
        deadline,
        executionTimeout,
        maxAttempts,
        retryPolicy,
        tags,
        idempotency,
        debounce,
        throttle,
        dependencies,
        budgetCost,
        null);
  }

  /** The earlier constructor uses the default cost of 1. */
  public EnqueueOptions(
      @Nullable String queue,
      @Nullable Integer priority,
      @Nullable String concurrencyKey,
      @Nullable String budget,
      @Nullable Instant runAt,
      @Nullable Instant deadline,
      @Nullable Duration executionTimeout,
      @Nullable Integer maxAttempts,
      @Nullable Map<String, ?> retryPolicy,
      List<String> tags,
      @Nullable Idempotency idempotency,
      @Nullable Debounce debounce,
      @Nullable Throttle throttle,
      @Nullable Dependencies dependencies) {
    this(
        queue,
        priority,
        concurrencyKey,
        budget,
        runAt,
        deadline,
        executionTimeout,
        maxAttempts,
        retryPolicy,
        tags,
        idempotency,
        debounce,
        throttle,
        dependencies,
        null);
  }

  /** The options with every default. */
  public static EnqueueOptions defaults() {
    return DEFAULTS;
  }

  /** A builder with every default. */
  public static Builder builder() {
    return new Builder();
  }

  /** A builder that starts from these options. */
  public Builder toBuilder() {
    return new Builder()
        .queue(queue)
        .priority(priority)
        .concurrencyKey(concurrencyKey)
        .budget(budget)
        .budgetCost(budgetCost)
        .runAt(runAt)
        .deadline(deadline)
        .executionTimeout(executionTimeout)
        .maxAttempts(maxAttempts)
        .retryPolicy(retryPolicy)
        .tags(tags)
        .idempotency(idempotency)
        .debounce(debounce)
        .throttle(throttle)
        .dependencies(dependencies)
        .handlerVersion(handlerVersion)
        .cancelWithParent(cancelWithParent);
  }

  /** Builds {@link EnqueueOptions}. Each method replaces one field. */
  public static final class Builder {
    private @Nullable String queue;
    private @Nullable Integer priority;
    private @Nullable String concurrencyKey;
    private @Nullable String budget;
    private @Nullable Integer budgetCost;
    private @Nullable Instant runAt;
    private @Nullable Instant deadline;
    private @Nullable Duration executionTimeout;
    private @Nullable Integer maxAttempts;
    private @Nullable Map<String, ?> retryPolicy;
    private List<String> tags = List.of();
    private @Nullable Idempotency idempotency;
    private @Nullable Debounce debounce;
    private @Nullable Throttle throttle;
    private @Nullable Dependencies dependencies;
    private @Nullable String handlerVersion;
    private boolean cancelWithParent;

    private Builder() {}

    /** Sets the queue. */
    public Builder queue(@Nullable String queue) {
      this.queue = queue;
      return this;
    }

    /** Sets the priority. */
    public Builder priority(@Nullable Integer priority) {
      this.priority = priority;
      return this;
    }

    /** Sets the concurrency key. */
    public Builder concurrencyKey(@Nullable String concurrencyKey) {
      this.concurrencyKey = concurrencyKey;
      return this;
    }

    /** Sets the named budget. */
    public Builder budget(@Nullable String budget) {
      this.budget = budget;
      return this;
    }

    /** Sets the cost against the named budget. */
    public Builder budgetCost(@Nullable Integer budgetCost) {
      this.budgetCost = budgetCost;
      return this;
    }

    /** Sets the earliest run time. */
    public Builder runAt(@Nullable Instant runAt) {
      this.runAt = runAt;
      return this;
    }

    /** Sets the absolute deadline. */
    public Builder deadline(@Nullable Instant deadline) {
      this.deadline = deadline;
      return this;
    }

    /** Sets the timeout of each attempt. */
    public Builder executionTimeout(@Nullable Duration executionTimeout) {
      this.executionTimeout = executionTimeout;
      return this;
    }

    /** Sets the attempt limit. */
    public Builder maxAttempts(@Nullable Integer maxAttempts) {
      this.maxAttempts = maxAttempts;
      return this;
    }

    /** Sets the persisted retry policy. */
    public Builder retryPolicy(@Nullable Map<String, ?> retryPolicy) {
      this.retryPolicy = retryPolicy;
      return this;
    }

    /** Sets the tags. */
    public Builder tags(List<String> tags) {
      this.tags = tags;
      return this;
    }

    /** Sets the tags. */
    public Builder tags(String... tags) {
      this.tags = List.of(tags);
      return this;
    }

    /** Sets the enqueue idempotency. */
    public Builder idempotency(@Nullable Idempotency idempotency) {
      this.idempotency = idempotency;
      return this;
    }

    /** Sets the keyed debounce. */
    public Builder debounce(@Nullable Debounce debounce) {
      this.debounce = debounce;
      return this;
    }

    /** Sets the keyed throttle. */
    public Builder throttle(@Nullable Throttle throttle) {
      this.throttle = throttle;
      return this;
    }

    /** Sets the prerequisite tasks. */
    public Builder dependencies(@Nullable Dependencies dependencies) {
      this.dependencies = dependencies;
      return this;
    }

    /** Requires this handler version (1 to 256 UTF-8 bytes, no NUL) for a direct enqueue. */
    public Builder handlerVersion(@Nullable String handlerVersion) {
      this.handlerVersion = handlerVersion;
      return this;
    }

    /** Sets whether to request cancellation when the parent is explicitly cancelled. */
    public Builder cancelWithParent(boolean cancelWithParent) {
      this.cancelWithParent = cancelWithParent;
      return this;
    }

    /** The options. */
    public EnqueueOptions build() {
      return new EnqueueOptions(
          queue,
          priority,
          concurrencyKey,
          budget,
          runAt,
          deadline,
          executionTimeout,
          maxAttempts,
          retryPolicy,
          tags,
          idempotency,
          debounce,
          throttle,
          dependencies,
          budgetCost,
          handlerVersion,
          cancelWithParent);
    }
  }
}
