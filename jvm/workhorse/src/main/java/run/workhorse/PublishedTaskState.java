package run.workhorse;

import org.jspecify.annotations.Nullable;

/** The JSON state a live handler publishes, and the revision to use for the next update. */
public record PublishedTaskState(@Nullable Object state, int revision) {}
