import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  context,
  metrics,
  propagation,
  trace,
  type Context,
  SpanStatusCode,
  TraceFlags,
  type TextMapGetter,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Queue } from "../src/queue.js";
import type { ClaimedTask, Queryable } from "../src/types.js";
import { Worker } from "../src/worker.js";
import { registerQueueMetrics, type QueueMetricSource } from "../src/telemetry.js";
import { fakeWorkerDatabase } from "./support/fake-worker-database.js";
import { fullTierRead } from "./support/full-tier.js";
import { answerSchemaCheck } from "./support/schema-check.js";
import { unreservedQueue } from "../src/worker-internal.js";
import { HeartbeatGateClosedError, withClaimGate } from "../src/heartbeat-connection.js";
import { FastTierUnsupportedError } from "../src/errors.js";

registerOpenTelemetry();

const spanExporter = new InMemorySpanExporter();
const contextManager = new AsyncLocalStorageContextManager();
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const metricReader = new PeriodicExportingMetricReader({
  exporter: metricExporter,
  exportIntervalMillis: 60_000,
});
const meterProvider = new MeterProvider({ readers: [metricReader] });

const carrierGetter: TextMapGetter<Record<string, string>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => carrier[key],
};

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  metrics.setGlobalMeterProvider(meterProvider);
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }),
  );
});

afterAll(() => {
  spanExporter.shutdown();
  meterProvider.shutdown();
  context.disable();
  propagation.disable();
  trace.disable();
  metrics.disable();
});

function exceptionEvents(spans: readonly ReadableSpan[]): unknown[] {
  return spans.flatMap((span) =>
    span.events.filter((event) => event.name === "exception").map((event) => event.attributes),
  );
}

// A claim gate that the heartbeat connection closed.
function gateClosed(): boolean {
  return false;
}

function queryable(
  query: (text: string, values?: readonly unknown[]) => Promise<{ rows: never[] }>,
): Queryable {
  return answerSchemaCheck({ query } as unknown as Queryable);
}

describe("OpenTelemetry", () => {
  it("persists the enqueue span context outside the payload and restores it on claim", async () => {
    spanExporter.reset();
    metricExporter.reset();
    let acceptedRequest: Record<string, unknown> | undefined;
    const database = queryable(
      vi.fn(async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("enqueue_many_v1")) {
          acceptedRequest = JSON.parse(values?.[0] as string)[0] as Record<string, unknown>;
          return {
            rows: [
              {
                ordinal: 1,
                task_id: "00000000-0000-4000-8000-000000000001",
                outcome: "accepted",
              },
            ] as never[],
          };
        }
        if (sql.includes("claim_v1")) {
          return {
            rows: [
              {
                task_id: "00000000-0000-4000-8000-000000000001",
                task_type: "mail.send",
                payload: { recipient: "reader@example.com", accessToken: "trace-secret" },
                contract_version: "mail-current",
                result_max_bytes: 1_048_576,
                trace_context: acceptedRequest?.traceContext,
                attempt: 1,
                max_attempts: 25,
                retry_policy: null,
                deadline_at: null,
                execution_timeout_ms: null,
                attempt_timeout_at: null,
                fence_token: "1",
                lease_expires_at: new Date(Date.now() + 30_000),
              },
            ] as never[],
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const queue = new Queue(database, "mail", {
      contracts: {
        "mail.send": {
          currentVersion: "mail-current",
          versions: {
            "mail-current": {
              payloadSchema: true,
              sensitivePayloadKeys: ["accessToken"],
            },
          },
        },
      },
    });
    const caller = trace.getTracer("test").startSpan("caller");
    const callerContext: Context = trace.setSpan(context.active(), caller);

    const taskId = await context.with(callerContext, () =>
      queue.enqueue(
        "mail.send",
        { recipient: "reader@example.com", accessToken: "trace-secret" },
        { queue: "" },
      ),
    );
    caller.end();
    const claimed = await queue.claim("worker-a");

    expect(taskId).toBe("00000000-0000-4000-8000-000000000001");
    expect(acceptedRequest?.payload).toEqual({
      recipient: "reader@example.com",
      accessToken: "trace-secret",
    });
    expect((acceptedRequest!.payload as Record<string, unknown>).traceContext).toBeUndefined();
    expect(acceptedRequest?.traceContext).toMatchObject({ traceparent: expect.any(String) });
    expect(claimed?.traceContext).toEqual(acceptedRequest?.traceContext);

    const enqueueSpan = spanExporter
      .getFinishedSpans()
      .find((span) => span.name === "workhorse.enqueue");
    expect(enqueueSpan?.parentSpanContext?.spanId).toBe(caller.spanContext().spanId);
    expect(enqueueSpan?.attributes).toMatchObject({
      "workhorse.queue.name": "mail",
      "workhorse.task.type": "mail.send",
      "workhorse.enqueue.count": 1,
      "workhorse.enqueue.outcome": "accepted",
    });
    expect(JSON.stringify(enqueueSpan?.attributes)).not.toContain("trace-secret");

    const extracted = propagation.extract(context.active(), claimed!.traceContext, carrierGetter);
    expect(trace.getSpanContext(extracted)?.spanId).toBe(enqueueSpan?.spanContext().spanId);

    await meterProvider.forceFlush();
    const enqueuedMetric = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === "workhorse.tasks.enqueued");
    expect(enqueuedMetric?.dataPoints).toContainEqual(
      expect.objectContaining({
        attributes: {
          "workhorse.task.type": "mail.send",
          "workhorse.queue.name": "mail",
        },
      }),
    );
  });

  it("runs the handler and completion spans under the persisted remote parent", async () => {
    spanExporter.reset();
    metricExporter.reset();
    const traceContext = {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    };
    let claimed = false;
    const database = queryable(
      vi.fn(async (sql: string) => {
        if (sql.includes("tick_v1") || sql.includes("run_maintenance_v1")) {
          return { rows: [] };
        }
        const tier = fullTierRead(sql);
        if (tier) return tier as never;
        if (sql.includes("claim_many_v2")) {
          if (claimed) return { rows: [] };
          claimed = true;
          return {
            rows: [
              {
                task_id: "00000000-0000-4000-8000-000000000002",
                task_type: "mail.send",
                payload: { recipient: "reader@example.com" },
                contract_version: null,
                result_max_bytes: 1_048_576,
                trace_context: traceContext,
                attempt: 2,
                max_attempts: 25,
                retry_policy: null,
                deadline_at: null,
                execution_timeout_ms: null,
                attempt_timeout_at: null,
                fence_token: "2",
                lease_expires_at: new Date(Date.now() + 30_000),
              },
            ] as never[],
          };
        }
        if (sql.includes("complete_v1")) return { rows: [{ accepted: true }] as never[] };
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const worker = new Worker(unreservedQueue(new Queue(database, "mail")), {
      workerName: "worker-a",
      registryIntervalMs: 0,
    });
    worker.handle("mail.send", async () => ({ sent: true }));

    expect(await worker.runOnce()).toBe(true);

    const spans = spanExporter.getFinishedSpans();
    const handlerSpan = spans.find((span) => span.name === "workhorse.handler");
    const completionSpan = spans.find((span) => span.name === "workhorse.complete");
    expect(handlerSpan?.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
    expect(handlerSpan?.attributes).toMatchObject({
      "workhorse.queue.name": "mail",
      "workhorse.task.type": "mail.send",
      "workhorse.task.attempt": 2,
    });
    expect(completionSpan?.parentSpanContext?.spanId).toBe(handlerSpan?.spanContext().spanId);

    await meterProvider.forceFlush();
    const metricsData = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics);
    for (const metricName of [
      "workhorse.tasks.claimed",
      "workhorse.tasks.completed",
      "workhorse.handler.runtime",
    ]) {
      const metric = metricsData.find((candidate) => candidate.descriptor.name === metricName);
      expect(metric?.dataPoints).toContainEqual(
        expect.objectContaining({
          attributes: {
            "workhorse.task.type": "mail.send",
            "workhorse.queue.name": "mail",
          },
        }),
      );
    }
    // Handler duration is the one instrument that carries the activation outcome, so it replaces
    // the retired outcome-dimensioned duration histogram without double-counting an activation.
    expect(
      metricsData.find((candidate) => candidate.descriptor.name === "workhorse.handler.duration")
        ?.dataPoints,
    ).toContainEqual(
      expect.objectContaining({
        attributes: {
          "workhorse.task.type": "mail.send",
          "workhorse.queue.name": "mail",
          "workhorse.handler.outcome": "succeeded",
        },
      }),
    );
  });

  it("does not count an idempotent replay as a newly enqueued task", async () => {
    spanExporter.reset();
    metricExporter.reset();
    const database = queryable(
      vi.fn(async (sql: string) => {
        expect(sql).toContain("enqueue_many_v1");
        return {
          rows: [
            {
              ordinal: 1,
              task_id: "00000000-0000-4000-8000-000000000004",
              outcome: "replayed",
            },
          ] as never[],
        };
      }),
    );

    await new Queue(database, "mail").enqueue(
      "mail.replayed",
      {},
      {
        idempotency: { key: "same-request" },
      },
    );
    expect(
      spanExporter.getFinishedSpans().find((span) => span.name === "workhorse.enqueue")?.attributes,
    ).toMatchObject({ "workhorse.enqueue.outcome": "replayed" });
    await meterProvider.forceFlush();

    const enqueuedMetric = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === "workhorse.tasks.enqueued");
    expect(enqueuedMetric?.dataPoints).not.toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({ "workhorse.task.type": "mail.replayed" }),
      }),
    );
  });

  it("redacts sensitive handler errors before traces and failure persistence", async () => {
    spanExporter.reset();
    const secret = "handler-trace-secret";
    let claimed = false;
    let persistedError: string | undefined;
    const database = queryable(
      vi.fn(async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("tick_v1") || sql.includes("run_maintenance_v1")) {
          return { rows: [] };
        }
        const tier = fullTierRead(sql);
        if (tier) return tier as never;
        if (sql.includes("claim_many_v2")) {
          if (claimed) return { rows: [] };
          claimed = true;
          return {
            rows: [
              {
                task_id: "00000000-0000-4000-8000-000000000004",
                task_type: "mail.send",
                payload: { accessToken: secret },
                contract_version: "1",
                result_max_bytes: 1_048_576,
                redact_error_details: true,
                trace_context: null,
                attempt: 1,
                max_attempts: 1,
                retry_policy: null,
                deadline_at: null,
                execution_timeout_ms: null,
                attempt_timeout_at: null,
                fence_token: "4",
                lease_expires_at: new Date(Date.now() + 30_000),
              },
            ] as never[],
          };
        }
        if (sql.includes("fail_v2")) {
          persistedError = values?.[3] as string;
          return { rows: [{ state: "failed" }] as never[] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const worker = new Worker(unreservedQueue(new Queue(database, "mail")), {
      workerName: "worker-redaction",
      registryIntervalMs: 0,
    }).handle("mail.send", async () => {
      throw new Error(`provider rejected ${secret}`);
    });

    expect(await worker.runOnce()).toBe(true);

    expect(persistedError).not.toContain(secret);
    const spans = spanExporter.getFinishedSpans();
    expect(JSON.stringify(spans.map((span) => span.events))).not.toContain(secret);
    // The exception event carries only the type, so the redacted message is not in it either.
    expect(exceptionEvents(spans)).toEqual([
      { "exception.type": "RedactedTaskError", "exception.escaped": false },
    ]);
  });

  it("writes only exception.type and exception.escaped on each exception event", async () => {
    spanExporter.reset();
    const secret = "exception-event-secret";
    let claims = 0;
    const database = queryable(
      vi.fn(async (sql: string) => {
        if (sql.includes("tick_v1") || sql.includes("run_maintenance_v1")) {
          return { rows: [] };
        }
        if (sql.includes("enqueue_many_v1")) {
          throw Object.assign(new Error(`duplicate key value (${secret})`), {
            name: "DatabaseError",
            code: "23505",
          });
        }
        const tier = fullTierRead(sql);
        if (tier) return tier as never;
        if (sql.includes("claim_many_v2")) {
          if (claims === 2) return { rows: [] };
          claims += 1;
          return {
            rows: [
              {
                task_id: `00000000-0000-4000-8000-00000000000${claims + 4}`,
                task_type: claims === 1 ? "mail.send" : "mail.throw_text",
                payload: {},
                contract_version: "1",
                result_max_bytes: 1_048_576,
                redact_error_details: false,
                trace_context: null,
                attempt: 1,
                max_attempts: 1,
                retry_policy: null,
                deadline_at: null,
                execution_timeout_ms: null,
                attempt_timeout_at: null,
                fence_token: "5",
                lease_expires_at: new Date(Date.now() + 30_000),
              },
            ] as never[],
          };
        }
        if (sql.includes("fail_v2")) {
          return { rows: [{ state: "failed" }] as never[] };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const queue = new Queue(database, "mail");
    await expect(queue.enqueue("mail.send", { value: 1 })).rejects.toThrow(secret);
    const worker = new Worker(unreservedQueue(queue), {
      workerName: "worker-exception-fields",
      registryIntervalMs: 0,
    })
      .handle("mail.send", async () => {
        throw new TypeError(`provider rejected ${secret}`);
      })
      .handle("mail.throw_text", async () => {
        throw `provider rejected ${secret}`;
      });
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);

    const spans = spanExporter.getFinishedSpans();
    const enqueueSpan = spans.find((span) => span.name === "workhorse.enqueue");
    const [handlerSpan, textHandlerSpan] = spans.filter(
      (span) => span.name === "workhorse.handler",
    );
    // The type keeps the value that OpenTelemetry wrote before: the code of the error, or its name.
    expect(exceptionEvents([enqueueSpan!])).toEqual([
      { "exception.type": "23505", "exception.escaped": false },
    ]);
    expect(exceptionEvents([handlerSpan!])).toEqual([
      { "exception.type": "TypeError", "exception.escaped": false },
    ]);
    // A thrown value that is not an Error reaches the adapter as its text.
    expect(exceptionEvents([textHandlerSpan!])).toEqual([
      { "exception.type": "string", "exception.escaped": false },
    ]);
    expect(enqueueSpan?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(handlerSpan?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(JSON.stringify(spans.map((span) => [span.events, span.status]))).not.toContain(secret);
  });

  it("takes exception.type only from a scalar code or a name", async () => {
    spanExporter.reset();
    const secret = "exception-type-secret";
    const reads: string[] = [];
    const objectCode = Object.assign(new Error(secret), {
      name: "DomainError",
      code: { toString: () => "DOMAIN_CODE", [Symbol.toPrimitive]: () => secret },
    });
    const hostileName = Object.defineProperty(
      Object.assign(new Error(secret), { code: "23505" }),
      "name",
      {
        get() {
          throw new Error("hostile name getter");
        },
      },
    );
    // Workhorse reads the code of an enqueue error too, so the test compares the reads of a recording
    // span with the reads of a span that does not record.
    const counted = () =>
      Object.defineProperties(new Error(secret), {
        code: {
          get() {
            reads.push("code");
            return "40001";
          },
        },
        name: {
          get() {
            reads.push("name");
            return "CountedError";
          },
        },
      });
    const numericCode = Object.assign(new Error(secret), { name: "NumericError", code: 7 });
    const failures: Error[] = [objectCode, hostileName, numericCode, counted(), counted()];
    const database = queryable(
      vi.fn(async (sql: string) => {
        if (sql.includes("enqueue_many_v1")) throw failures.shift()!;
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const queue = new Queue(database, "mail");

    await expect(queue.enqueue("mail.send", {})).rejects.toBe(objectCode);
    await expect(queue.enqueue("mail.send", {})).rejects.toBe(hostileName);
    await expect(queue.enqueue("mail.send", {})).rejects.toBe(numericCode);
    // A parent that is not sampled gives a span that does not record.
    const unsampled = trace.setSpanContext(context.active(), {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      traceFlags: TraceFlags.NONE,
      isRemote: true,
    });
    await expect(queue.enqueue("mail.send", {})).rejects.toThrow(secret);
    const recordingReads = reads.length;
    reads.length = 0;
    await expect(context.with(unsampled, () => queue.enqueue("mail.send", {}))).rejects.toThrow(
      secret,
    );

    const spans = spanExporter
      .getFinishedSpans()
      .filter((span) => span.name === "workhorse.enqueue");
    expect(spans.map((span) => exceptionEvents([span]))).toEqual([
      [{ "exception.type": "DomainError", "exception.escaped": false }],
      [{ "exception.type": "23505", "exception.escaped": false }],
      [{ "exception.type": "7", "exception.escaped": false }],
      [{ "exception.type": "40001", "exception.escaped": false }],
    ]);
    expect(JSON.stringify(spans.map((span) => span.events))).not.toContain(secret);
    // The adapter reads the code once for a recording span, and not at all for the other span.
    expect(reads.length).toBe(recordingReads - 1);
  });

  it("marks the claim, complete, recovery, and maintenance spans that an error leaves", async () => {
    spanExporter.reset();
    const secret = "worker-span-error-secret";
    const statementError = () =>
      Object.assign(new Error(`statement failed (${secret})`), { name: "StatementError" });
    let claims = 0;
    const database = queryable(
      vi.fn(async (sql: string) => {
        if (sql.includes("claim_many_v2")) {
          claims += 1;
          if (claims > 1) throw statementError();
          return {
            rows: [
              {
                task_id: "00000000-0000-4000-8000-000000000021",
                task_type: "mail.send",
                payload: {},
                contract_version: null,
                result_max_bytes: 1_048_576,
                redact_error_details: false,
                trace_context: null,
                attempt: 1,
                max_attempts: 1,
                retry_policy: null,
                deadline_at: null,
                execution_timeout_ms: null,
                attempt_timeout_at: null,
                fence_token: "5",
                lease_expires_at: new Date(Date.now() + 30_000),
              },
            ] as never[],
          };
        }
        if (
          sql.includes("complete_v1") ||
          sql.includes("tick_v1") ||
          sql.includes("run_maintenance_v1")
        ) {
          throw statementError();
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const queue = new Queue(database, "mail");
    const [task] = await queue.claimMany("worker-span-errors", 1);
    await expect(queue.claimMany("worker-span-errors", 1)).rejects.toThrow(secret);
    await expect(queue.complete(task!, "worker-span-errors", null)).rejects.toThrow(secret);
    await expect(queue.tick()).rejects.toThrow(secret);
    await expect(queue.runMaintenance()).rejects.toThrow(secret);

    const spans = spanExporter.getFinishedSpans();
    const marked = { "exception.type": "StatementError", "exception.escaped": false };
    const [claimed, failedClaim] = spans.filter((span) => span.name === "workhorse.claim");
    expect(claimed?.status).toEqual({ code: SpanStatusCode.UNSET });
    expect(exceptionEvents([claimed!])).toEqual([]);
    const failed = [
      failedClaim!,
      ...spans.filter((span) =>
        ["workhorse.complete", "workhorse.recovery", "workhorse.maintenance"].includes(span.name),
      ),
    ];
    expect(failed.map((span) => span.name)).toEqual([
      "workhorse.claim",
      "workhorse.complete",
      "workhorse.recovery",
      "workhorse.maintenance",
      "workhorse.maintenance",
    ]);
    for (const span of failed) {
      expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
      expect(exceptionEvents([span])).toEqual([marked]);
    }
    expect(JSON.stringify(spans.map((span) => [span.events, span.status]))).not.toContain(secret);
  });

  it("uses complete_v1 after a fused completion gets P1007 without detail", async () => {
    spanExporter.reset();
    const task = { id: "00000000-0000-4000-8000-000000000032", queue: "mail", type: "mail.send" };
    const { database, calls } = fakeWorkerDatabase([task], {
      tier: "fast",
      rejectFusedCompletion: Object.assign(new Error("not a fast-tier queue"), { code: "P1007" }),
    });
    const worker = new Worker(unreservedQueue(new Queue(database, task.queue)), {
      workerName: "worker-fallback",
      registryIntervalMs: 0,
    }).handle(task.type, () => null);
    expect(await worker.runOnce()).toBe(true);
    expect(
      calls.filter((call) => call.name === "complete_v1").map((call) => call.values?.[0]),
    ).toEqual([task.id]);
    const spans = spanExporter
      .getFinishedSpans()
      .filter((span) => span.name === "workhorse.complete");
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.status).toEqual({ code: SpanStatusCode.UNSET });
      expect(exceptionEvents([span])).toEqual([]);
    }
  });

  it("keeps the unset status of a withdrawn claim and of a full-tier completion that falls back", async () => {
    spanExporter.reset();
    let fused = 0;
    const database = queryable(
      vi.fn(async (sql: string) => {
        if (sql.includes("complete_many_and_claim_v2")) {
          fused += 1;
          throw Object.assign(
            new Error("the queue is on the full tier"),
            fused === 1
              ? {
                  code: "P1007",
                  detail: JSON.stringify({ queue: "mail", feature: "batched completion" }),
                }
              : { code: "P1007", detail: JSON.stringify({ queue: "mail", feature: "other" }) },
          );
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    );
    const queue = new Queue(database, "mail");
    // A closed claim gate withdraws the claim before it sends a statement, as the worker reads it.
    await expect(
      withClaimGate(gateClosed, () => queue.claimMany("worker-withdrawn", 1)),
    ).rejects.toBeInstanceOf(HeartbeatGateClosedError);
    await expect(
      withClaimGate(gateClosed, () => queue.claim("worker-withdrawn")),
    ).rejects.toBeInstanceOf(HeartbeatGateClosedError);
    // The worker completes a full-tier answer through complete_v1, so the fused span is no error.
    const task = {
      id: "00000000-0000-4000-8000-000000000031",
      queue: "mail",
      type: "mail.send",
      priority: 0,
      payload: null,
      contractVersion: null,
      resultMaxBytes: 1_048_576,
      redactErrorDetails: false,
      traceContext: null,
      attempt: 1,
      maxAttempts: 1,
      retryPolicy: null,
      deadlineAt: null,
      executionTimeoutMs: null,
      attemptTimeoutAt: null,
      fenceToken: 5n,
      leaseExpiresAt: new Date(Date.now() + 30_000),
    } satisfies ClaimedTask;
    await expect(
      queue.completeAndClaim(task, "worker-withdrawn", null, { queue: "mail", limit: 1 }),
    ).rejects.toBeInstanceOf(FastTierUnsupportedError);
    await expect(
      queue.completeAndClaim(task, "worker-withdrawn", null, { queue: "mail", limit: 1 }),
    ).rejects.toMatchObject({ feature: "other" });

    const spans = spanExporter
      .getFinishedSpans()
      .filter((span) => ["workhorse.claim", "workhorse.complete"].includes(span.name));
    expect(spans.map((span) => span.name)).toEqual([
      "workhorse.claim",
      "workhorse.claim",
      "workhorse.complete",
      "workhorse.complete",
    ]);
    for (const span of spans) {
      expect(span.status).toEqual({ code: SpanStatusCode.UNSET });
      expect(exceptionEvents([span])).toEqual([]);
    }
  });

  it("emits recovery telemetry from the production tick path", async () => {
    spanExporter.reset();
    metricExporter.reset();
    const database = queryable(
      vi.fn(async (sql: string) => {
        expect(sql).toContain("tick_v1");
        return {
          rows: [
            {
              phase: "promote",
              rows_affected: 0,
              duration_ms: 1,
              skipped_lock: false,
              error: null,
              expired_leases: 0,
              retried: 0,
            },
            {
              phase: "recover",
              rows_affected: 4,
              duration_ms: 2,
              skipped_lock: false,
              error: null,
              expired_leases: 3,
              retried: 2,
              retry_dimensions: [
                { queue: "mail", type: "mail.recover" },
                { queue: "mail", type: "mail.recover" },
              ],
            },
          ] as never[],
        };
      }),
    );

    await new Queue(database).tick();
    await meterProvider.forceFlush();

    const recoverySpan = spanExporter
      .getFinishedSpans()
      .find((span) => span.name === "workhorse.recovery");
    expect(recoverySpan?.attributes).toMatchObject({
      "workhorse.recovery.rows_affected": 4,
      "workhorse.recovery.expired_leases": 3,
      "workhorse.recovery.retried": 2,
    });
    const metricsData = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics);
    expect(
      metricsData.find((metric) => metric.descriptor.name === "workhorse.leases.expired")
        ?.dataPoints[0]?.value,
    ).toBe(3);
    expect(
      metricsData.find((metric) => metric.descriptor.name === "workhorse.tasks.retried")
        ?.dataPoints,
    ).toContainEqual(
      expect.objectContaining({
        value: 2,
        attributes: {
          "workhorse.task.type": "mail.recover",
          "workhorse.queue.name": "mail",
        },
      }),
    );
  });

  it("emits retry telemetry when a worker-owned execution timeout starts another attempt", async () => {
    spanExporter.reset();
    metricExporter.reset();
    const database = queryable(
      vi.fn(async (sql: string) => {
        expect(sql).toContain("expire_owned_telemetry_v1");
        return {
          rows: [{ status: "timeout_exceeded", retry_state: "scheduled" }] as never[],
        };
      }),
    );
    const task: ClaimedTask = {
      id: "00000000-0000-4000-8000-000000000003",
      queue: "mail",
      type: "mail.send",
      priority: 0,
      payload: { recipient: "reader@example.com" },
      contractVersion: null,
      resultMaxBytes: 1_048_576,
      redactErrorDetails: false,
      traceContext: null,
      attempt: 1,
      maxAttempts: 2,
      retryPolicy: null,
      deadlineAt: null,
      executionTimeoutMs: 1_000,
      attemptTimeoutAt: new Date(),
      fenceToken: 3n,
      leaseExpiresAt: new Date(),
    };

    expect(await new Queue(database, "mail").expireOwned(task, "worker-a")).toBe(
      "timeout_exceeded",
    );
    await meterProvider.forceFlush();

    const retrySpan = spanExporter
      .getFinishedSpans()
      .find((span) => span.name === "workhorse.retry");
    expect(retrySpan?.attributes).toMatchObject({
      "workhorse.task.id": task.id,
      "workhorse.task.type": task.type,
      "workhorse.task.attempt": task.attempt,
      "workhorse.retry.outcome": "scheduled",
    });
    const retriedMetric = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === "workhorse.tasks.retried");
    expect(retriedMetric?.dataPoints).toContainEqual(
      expect.objectContaining({
        attributes: {
          "workhorse.task.type": "mail.send",
          "workhorse.queue.name": "mail",
        },
      }),
    );
  });

  it("exports named-budget gauges with the budget name as the only dimension", async () => {
    metricExporter.reset();
    const unregister = registerQueueMetrics({
      queueMetricSnapshot: vi.fn<QueueMetricSource["queueMetricSnapshot"]>(async () => []),
      budgetMetricSnapshot: vi.fn<NonNullable<QueueMetricSource["budgetMetricSnapshot"]>>(
        async () => [
          {
            budget: "vendor-api",
            concurrencyLimit: 3,
            concurrencyActive: 3,
            rateLimitPerSecond: 5,
            rateLimitAvailableTokens: 0.25,
            blockedReadyDepth: 4,
            nextEligibleDelayMs: 150,
          },
          {
            budget: "capacity-only",
            concurrencyLimit: 2,
            concurrencyActive: 0,
            rateLimitPerSecond: null,
            rateLimitAvailableTokens: 0,
            blockedReadyDepth: 0,
            nextEligibleDelayMs: null,
          },
        ],
      ),
    });
    await meterProvider.forceFlush();
    unregister();

    const metricsData = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics);
    const byName = (name: string) =>
      metricsData.find((metric) => metric.descriptor.name === name)?.dataPoints ?? [];
    const vendor = { "workhorse.budget.name": "vendor-api" };
    expect(byName("workhorse.budget.concurrency.limit")).toContainEqual(
      expect.objectContaining({ value: 3, attributes: vendor }),
    );
    expect(byName("workhorse.budget.concurrency.active")).toContainEqual(
      expect.objectContaining({ value: 3, attributes: vendor }),
    );
    expect(byName("workhorse.budget.rate_limit.configured")).toContainEqual(
      expect.objectContaining({ value: 5, attributes: vendor }),
    );
    expect(byName("workhorse.budget.rate_limit.available_tokens")).toContainEqual(
      expect.objectContaining({ value: 0.25, attributes: vendor }),
    );
    expect(byName("workhorse.budget.blocked_ready")).toContainEqual(
      expect.objectContaining({ value: 4, attributes: vendor }),
    );
    expect(byName("workhorse.budget.next_eligible_delay")).toContainEqual(
      expect.objectContaining({ value: 150, attributes: vendor }),
    );
    // A budget without a rate limit exports no rate instruments and no eligibility delay.
    const capacityOnly = { "workhorse.budget.name": "capacity-only" };
    expect(byName("workhorse.budget.concurrency.limit")).toContainEqual(
      expect.objectContaining({ value: 2, attributes: capacityOnly }),
    );
    expect(byName("workhorse.budget.rate_limit.configured")).not.toContainEqual(
      expect.objectContaining({ attributes: capacityOnly }),
    );
    expect(byName("workhorse.budget.next_eligible_delay")).not.toContainEqual(
      expect.objectContaining({ attributes: capacityOnly }),
    );
  });

  it("exports queue depth and age without per-task metric attributes", async () => {
    metricExporter.reset();
    const unregister = registerQueueMetrics({
      queueMetricSnapshot: vi.fn<QueueMetricSource["queueMetricSnapshot"]>(async () => [
        {
          queue: "mail",
          readyDepth: 7,
          scheduledDepth: 3,
          activeLeases: 2,
          dependencyBlockedDepth: 8,
          dependencyPendingEdges: 9,
          dependencyFailedResolutions: 3,
          dependencyCountsCapped: false,
          childWaitingParents: 5,
          childPendingChildren: 6,
          childUnjoinedResults: 2,
          childFailedParents: 3,
          childCanceledParents: 1,
          childCountsCapped: false,
          oldestReadyAgeMs: 1_250,
          concurrencyLimit: 5,
          concurrencyActive: 2,
          blockedReadyDepth: 4,
          rateLimitPerSecond: 5,
          rateLimitAvailableTokens: 0.5,
          rateLimitThrottledReadyDepth: 6,
          rateLimitNextEligibleDelayMs: 100,
        },
        {
          queue: "billing",
          readyDepth: 1,
          scheduledDepth: 0,
          activeLeases: 4,
          dependencyBlockedDepth: 0,
          dependencyPendingEdges: 0,
          dependencyFailedResolutions: 0,
          dependencyCountsCapped: true,
          childWaitingParents: 0,
          childPendingChildren: 0,
          childUnjoinedResults: 0,
          childFailedParents: 0,
          childCanceledParents: 0,
          childCountsCapped: true,
          oldestReadyAgeMs: 250,
          concurrencyLimit: null,
          concurrencyActive: 0,
          blockedReadyDepth: 0,
          rateLimitPerSecond: null,
          rateLimitAvailableTokens: 0,
          rateLimitThrottledReadyDepth: 0,
          rateLimitNextEligibleDelayMs: null,
        },
      ]),
    });

    await meterProvider.forceFlush();
    unregister();

    const metricsData = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics);
    const depth = metricsData.find((metric) => metric.descriptor.name === "workhorse.queue.depth");
    const age = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.oldest_ready_age",
    );
    const concurrencyLimit = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.concurrency.limit",
    );
    const dependencyBlocked = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.dependencies.blocked",
    );
    const dependencyPending = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.dependencies.pending_edges",
    );
    const dependencyFailed = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.dependencies.failed_resolutions",
    );
    const dependencyCapped = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.dependencies.capped",
    );
    const childWaiting = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.children.waiting_parents",
    );
    const childFailed = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.children.failed_parents",
    );
    const childCapped = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.children.capped",
    );
    const concurrencyActive = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.concurrency.active",
    );
    const concurrencyBlocked = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.concurrency.blocked_ready",
    );
    const rateConfigured = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.rate_limit.configured",
    );
    const rateAvailable = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.rate_limit.available_tokens",
    );
    const rateThrottled = metricsData.find(
      (metric) => metric.descriptor.name === "workhorse.queue.rate_limit.throttled_ready",
    );
    expect(metricsData.map((metric) => metric.descriptor.name)).toContain("workhorse.queue.depth");
    expect(depth?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: 7,
          attributes: { "workhorse.task.state": "ready", "workhorse.queue.name": "mail" },
        }),
        expect.objectContaining({
          value: 3,
          attributes: { "workhorse.task.state": "scheduled", "workhorse.queue.name": "mail" },
        }),
        expect.objectContaining({
          value: 4,
          attributes: { "workhorse.task.state": "active", "workhorse.queue.name": "billing" },
        }),
      ]),
    );
    expect(age?.dataPoints).toContainEqual(
      expect.objectContaining({
        value: 1_250,
        attributes: { "workhorse.queue.name": "mail" },
      }),
    );
    expect(dependencyBlocked?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 8, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(dependencyPending?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 9, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(dependencyFailed?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 3, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(dependencyCapped?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 0, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(childWaiting?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 5, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(childFailed?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 3, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(childCapped?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 1, attributes: { "workhorse.queue.name": "billing" } }),
    );
    expect(dependencyCapped?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 1, attributes: { "workhorse.queue.name": "billing" } }),
    );
    expect(concurrencyLimit?.dataPoints).toContainEqual(
      expect.objectContaining({
        value: 5,
        attributes: { "workhorse.queue.name": "mail" },
      }),
    );
    expect(concurrencyActive?.dataPoints).toContainEqual(
      expect.objectContaining({
        value: 2,
        attributes: { "workhorse.queue.name": "mail" },
      }),
    );
    expect(concurrencyBlocked?.dataPoints).toContainEqual(
      expect.objectContaining({
        value: 4,
        attributes: { "workhorse.queue.name": "mail" },
      }),
    );
    expect(rateConfigured?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 5, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(rateAvailable?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 0.5, attributes: { "workhorse.queue.name": "mail" } }),
    );
    expect(rateThrottled?.dataPoints).toContainEqual(
      expect.objectContaining({ value: 6, attributes: { "workhorse.queue.name": "mail" } }),
    );
    for (const metric of metricsData) {
      for (const point of metric.dataPoints) {
        expect(Object.keys(point.attributes)).not.toContain("workhorse.task.id");
      }
    }
  });
});
