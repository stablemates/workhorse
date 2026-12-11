// Registers the Workhorse OpenTelemetry provider when the demo exports telemetry. It loads after
// `telemetry.cjs`, with `--import`.
//
// Without `WORKHORSE_DEMO_TELEMETRY=true`, it registers nothing. Then no provider wins, and each
// worker writes its records to standard output as JSON lines (ADR 0131). With telemetry, the
// provider gets the worker records, the spans, and the metrics, and sends them to SigNoz. The worker
// then writes no record to standard output, because a record has one destination.
//
// The provider is process-wide state of `@stablemates/workhorse`, so it must go to the module
// instance that the application imports. A `require` from the CommonJS preload does not give that
// instance under the `tsx` loader of the development demo: it loads the TypeScript sources a second
// time as CommonJS, so no SDK record of the server or the worker reached the provider. An ESM
// preload resolves the same module as the application in both modes.
if (process.env.WORKHORSE_DEMO_TELEMETRY === "true") {
  const { registerOpenTelemetry } = await import("@stablemates/workhorse-otel");
  const unregister = registerOpenTelemetry();
  // `telemetry.cjs` calls this before it shuts the OpenTelemetry SDK down.
  globalThis[Symbol.for("workhorse.demo.unregisterOpenTelemetry")] = unregister;
}
