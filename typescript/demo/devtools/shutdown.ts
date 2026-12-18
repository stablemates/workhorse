export function shutdownSignal(): AbortSignal {
  const stop = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stop.signal.aborted) return;
      stop.abort();
      if (signal === "SIGINT")
        process.stderr.write("\nStopping the demo. Waiting for active tasks to finish.\n");
    });
  }
  return stop.signal;
}
