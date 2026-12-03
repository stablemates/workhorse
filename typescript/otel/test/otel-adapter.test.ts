import { metrics, type BatchObservableCallback, type MeterProvider } from "@opentelemetry/api";
import { registerQueueMetrics } from "@stablemates/workhorse";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOpenTelemetry } from "../src/index.js";

describe("registerOpenTelemetry observations", () => {
  afterEach(() => {
    vi.useRealTimers();
    metrics.disable();
  });

  it("re-binds observations in a quiet metrics-only process when the global MeterProvider changes and catches collect rejections", async () => {
    vi.useFakeTimers();
    interface FakeMeterRecord {
      callbacks: Set<BatchObservableCallback>;
      removed: number;
    }
    const makeProvider = (): { provider: MeterProvider; record: FakeMeterRecord } => {
      const record: FakeMeterRecord = { callbacks: new Set(), removed: 0 };
      const meter = {
        createCounter: () => ({ add() {} }),
        createHistogram: () => ({ record() {} }),
        createGauge: () => ({ record() {} }),
        createObservableGauge: (name: string) => ({ name }),
        addBatchObservableCallback: (callback: BatchObservableCallback) => {
          record.callbacks.add(callback);
        },
        removeBatchObservableCallback: (callback: BatchObservableCallback) => {
          if (record.callbacks.delete(callback)) record.removed += 1;
        },
      };
      return {
        provider: { getMeter: () => meter } as unknown as MeterProvider,
        record,
      };
    };

    const first = makeProvider();
    const second = makeProvider();
    metrics.setGlobalMeterProvider(first.provider);

    const unregisterOtel = registerOpenTelemetry();
    try {
      let shouldFail = true;
      const stopMetrics = registerQueueMetrics({
        queueMetricSnapshot: async () => {
          if (shouldFail) throw new Error("transient db outage");
          return [];
        },
      });
      try {
        expect(first.record.callbacks.size).toBe(1);
        const firstCallback = [...first.record.callbacks][0]!;
        await expect(
          firstCallback({ observe() {} } as Parameters<BatchObservableCallback>[0]),
        ).resolves.toBeUndefined();

        // Replace global MeterProvider in a quiet metrics-only process (no spans, logs, or new registrations).
        metrics.disable();
        metrics.setGlobalMeterProvider(second.provider);
        vi.advanceTimersByTime(1_000);

        expect(first.record.removed).toBe(1);
        expect(first.record.callbacks.size).toBe(0);
        expect(second.record.callbacks.size).toBe(1);

        shouldFail = false;
        const secondCallback = [...second.record.callbacks][0]!;
        await expect(
          secondCallback({ observe() {} } as Parameters<BatchObservableCallback>[0]),
        ).resolves.toBeUndefined();
      } finally {
        stopMetrics();
        expect(second.record.callbacks.size).toBe(0);
      }
    } finally {
      unregisterOtel();
    }
  });
});
