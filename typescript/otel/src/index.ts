import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  metrics,
  propagation,
  trace,
  type AttributeValue,
  type Attributes,
  type BatchObservableCallback,
  type Context,
  type Counter,
  type Gauge,
  type Histogram,
  type MeterProvider,
  type MetricOptions,
  type Observable,
  type Span,
  type TextMapGetter,
  type TextMapSetter,
} from "@opentelemetry/api";
import { SeverityNumber, logs, type LogAttributes, type Logger } from "@opentelemetry/api-logs";
import {
  registerTelemetryProvider,
  type TelemetryAttributes,
  type TelemetryCounter,
  type TelemetryMetricOptions,
  type TelemetryObservation,
  type TelemetryObservationDefinition,
  type TelemetryRecorder,
  type WorkhorseTelemetryProvider,
  type WorkhorseTelemetrySpan,
} from "@stablemates/workhorse";

const INSTRUMENTATION_NAME = "@stablemates/workhorse";
const OBSERVATION_PROVIDER_CHECK_MS = 1_000;

function attributes(value: TelemetryAttributes | undefined): Attributes | undefined {
  return value as Attributes | undefined;
}

function lazyLogger(): Pick<Logger, "emit"> {
  let logger: Logger | undefined;
  let provider = logs.getLoggerProvider();
  return {
    emit(record) {
      const activeProvider = logs.getLoggerProvider();
      if (logger === undefined || activeProvider !== provider) {
        provider = activeProvider;
        logger = provider.getLogger(INSTRUMENTATION_NAME);
      }
      logger.emit(record);
    },
  };
}

function lazyMetric<TInstrument>(
  create: () => TInstrument,
  invoke: (instrument: TInstrument, value: number, attributes?: Attributes) => void,
  onProviderCheck?: () => void,
): (value: number, attributes?: TelemetryAttributes) => void {
  let instrument: TInstrument | undefined;
  let provider = metrics.getMeterProvider();
  return (value, metricAttributes) => {
    const activeProvider = metrics.getMeterProvider();
    if (instrument === undefined || activeProvider !== provider) {
      provider = activeProvider;
      instrument = create();
    }
    onProviderCheck?.();
    invoke(instrument, value, attributes(metricAttributes));
  };
}

function counter(
  name: string,
  options: TelemetryMetricOptions,
  onProviderCheck?: () => void,
): TelemetryCounter {
  return {
    add: lazyMetric(
      () => metrics.getMeter(INSTRUMENTATION_NAME).createCounter(name, options as MetricOptions),
      (instrument: Counter, value, metricAttributes) => instrument.add(value, metricAttributes),
      onProviderCheck,
    ),
  };
}

function recorder(
  kind: "histogram" | "gauge",
  name: string,
  options: TelemetryMetricOptions,
  onProviderCheck?: () => void,
): TelemetryRecorder {
  return {
    record: lazyMetric(
      () => {
        const meter = metrics.getMeter(INSTRUMENTATION_NAME);
        return kind === "histogram"
          ? meter.createHistogram(name, options as MetricOptions)
          : meter.createGauge(name, options as MetricOptions);
      },
      (instrument: Histogram | Gauge, value, metricAttributes) =>
        instrument.record(value, metricAttributes),
      onProviderCheck,
    ),
  };
}

const carrierSetter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key.toLowerCase()] = value;
  },
};
const carrierGetter: TextMapGetter<Record<string, string | undefined>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => carrier[key.toLowerCase()],
};

/**
 * The `exception.type` of an error: a string or number `code`, else a string `name`. This is the
 * choice of OpenTelemetry's `recordException` for these values. Another `code`, such as an object,
 * is not read as text, because its conversion can give any text, also a value of a task. A value
 * that is not an object gives its `typeof`.
 */
function exceptionType(error: unknown): string {
  if (typeof error !== "object" || error === null) return typeof error;
  const code = ownOrInheritedValue(error, "code");
  if (typeof code === "string" && code.length > 0) return code;
  if (typeof code === "number" && code !== 0 && !Number.isNaN(code)) return String(code);
  const name = ownOrInheritedValue(error, "name");
  return typeof name === "string" && name.length > 0 ? name : "Error";
}

function ownOrInheritedValue(value: object, key: "code" | "name"): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    // A revoked Proxy or a hostile getter throws on the read.
    return undefined;
  }
}

function spanAdapter(span: Span): WorkhorseTelemetrySpan {
  return {
    setAttribute(name, value) {
      span.setAttribute(name, value as AttributeValue);
      return this;
    },
    setAttributes(spanAttributes) {
      span.setAttributes(attributes(spanAttributes) ?? {});
      return this;
    },
    setStatus(status) {
      span.setStatus({ code: status === "error" ? SpanStatusCode.ERROR : SpanStatusCode.UNSET });
      return this;
    },
    recordException(error) {
      // An error can hold any text, also a value of a task, so the event carries no message and no
      // stack trace. The Python, Ruby, JVM, and .NET SDKs write the same two fields (SM-2116). A
      // span that does not record keeps no event, so the adapter does not read the error.
      if (!span.isRecording()) return;
      span.addEvent("exception", {
        "exception.type": exceptionType(error),
        "exception.escaped": false,
      });
    },
  };
}

function registerObservations(
  definitions: readonly TelemetryObservationDefinition[],
  collect: () => Promise<readonly TelemetryObservation[]>,
  activeObservations: Set<() => void>,
  updateObservationWatch: () => void,
): () => void {
  let active = true;
  let boundProvider: MeterProvider | undefined;
  let detach: (() => void) | undefined;

  const bind = (): void => {
    if (!active) return;
    const provider = metrics.getMeterProvider();
    if (provider === boundProvider) return;
    detach?.();
    boundProvider = provider;
    const meter = provider.getMeter(INSTRUMENTATION_NAME);
    const instruments = new Map<string, Observable>();
    for (const definition of definitions) {
      instruments.set(
        definition.name,
        meter.createObservableGauge(definition.name, {
          description: definition.description,
          unit: definition.unit,
        }),
      );
    }
    const observableInstruments = [...instruments.values()];
    const callback: BatchObservableCallback = async (result) => {
      let observations: readonly TelemetryObservation[];
      try {
        observations = await collect();
      } catch {
        return;
      }
      for (const observation of observations) {
        const instrument = instruments.get(observation.name);
        if (instrument) {
          result.observe(instrument, observation.value, attributes(observation.attributes));
        }
      }
    };
    meter.addBatchObservableCallback(callback, observableInstruments);
    detach = () => meter.removeBatchObservableCallback(callback, observableInstruments);
  };

  bind();
  activeObservations.add(bind);
  updateObservationWatch();
  return () => {
    active = false;
    activeObservations.delete(bind);
    updateObservationWatch();
    detach?.();
    detach = undefined;
    boundProvider = undefined;
  };
}

function createOpenTelemetryProvider(): WorkhorseTelemetryProvider {
  const logger = lazyLogger();
  const activeObservations = new Set<() => void>();
  let observationWatch: ReturnType<typeof setInterval> | undefined;
  const syncObservations = (): void => {
    for (const sync of activeObservations) sync();
  };
  const updateObservationWatch = (): void => {
    if (activeObservations.size > 0) {
      if (observationWatch === undefined) {
        observationWatch = setInterval(syncObservations, OBSERVATION_PROVIDER_CHECK_MS);
        observationWatch.unref?.();
      }
    } else if (observationWatch !== undefined) {
      clearInterval(observationWatch);
      observationWatch = undefined;
    }
  };
  return {
    emitLog(record) {
      syncObservations();
      const severityNumber = {
        debug: SeverityNumber.DEBUG,
        info: SeverityNumber.INFO,
        warn: SeverityNumber.WARN,
      }[record.severity];
      logger.emit({
        severityNumber,
        severityText: record.severity.toUpperCase(),
        eventName: record.eventName,
        body: record.body,
        attributes: attributes(record.attributes) as LogAttributes,
      });
    },
    createCounter: (name, options) => counter(name, options, syncObservations),
    createHistogram: (name, options) => recorder("histogram", name, options, syncObservations),
    createGauge: (name, options) => recorder("gauge", name, options, syncObservations),
    registerObservations: (definitions, collect) => {
      syncObservations();
      return registerObservations(definitions, collect, activeObservations, updateObservationWatch);
    },
    activeContext: () => context.active(),
    injectTraceContext() {
      const carrier: Record<string, string> = {};
      propagation.inject(context.active(), carrier, carrierSetter);
      return typeof carrier.traceparent === "string"
        ? {
            traceparent: carrier.traceparent,
            ...(typeof carrier.tracestate === "string" ? { tracestate: carrier.tracestate } : {}),
          }
        : null;
    },
    // A task's spans descend only from the trace its enqueue persisted. Whatever span is active
    // where the worker runs, such as a caller's span or a fused completion, is unrelated to it.
    extractTraceContext(traceContext) {
      return traceContext === null
        ? ROOT_CONTEXT
        : propagation.extract(
            ROOT_CONTEXT,
            traceContext as Record<string, string | undefined>,
            carrierGetter,
          );
    },
    withSpan(name, spanAttributes, operation, parent, kind) {
      syncObservations();
      return trace.getTracer(INSTRUMENTATION_NAME).startActiveSpan(
        name,
        {
          kind: kind === "consumer" ? SpanKind.CONSUMER : SpanKind.INTERNAL,
          attributes: attributes(spanAttributes),
        },
        parent as Context,
        async (span) => {
          try {
            return await operation(spanAdapter(span));
          } finally {
            span.end();
          }
        },
      );
    },
  };
}

/** Register OpenTelemetry as the process-wide Workhorse telemetry provider. */
export function registerOpenTelemetry(): () => void {
  return registerTelemetryProvider(createOpenTelemetryProvider());
}
