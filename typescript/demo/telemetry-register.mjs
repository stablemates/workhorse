// Registers the Workhorse OpenTelemetry provider when `WORKHORSE_DEMO_TELEMETRY=true`. It loads after
// `telemetry.cjs`, with `--import`.
//
// A registered provider is the logger of the application, so the worker writes its records to the
// provider and not to standard output (ADR 0131, section 3). Without telemetry, the provider has no
// exporter, so the demo registers none, and each worker record goes to standard output.
//
// The provider is process-wide state of `@stablemates/workhorse`, so it must go to the module
// instance that the application imports. A `require` from the CommonJS preload does not give that
// instance under the `tsx` loader of the development demo: it loads the TypeScript sources a second
// time as CommonJS, so no SDK record of the server or the worker reached the exporter. An ESM
// preload resolves the same module as the application in both modes.
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";

if (process.env.WORKHORSE_DEMO_TELEMETRY === "true") {
  const unregister = registerOpenTelemetry();
  // `telemetry.cjs` calls this before it shuts the OpenTelemetry SDK down.
  globalThis[Symbol.for("workhorse.demo.unregisterOpenTelemetry")] = unregister;
}
