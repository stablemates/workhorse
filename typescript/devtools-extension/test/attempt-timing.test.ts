import { describe, expect, it } from "vitest";
import { attemptTiming } from "../src/attempt-timing.js";

describe("attempt timing", () => {
  it("keeps the order of overlapping records and scales them to the first start and last finish", () => {
    expect(
      attemptTiming([
        { startedAt: "2026-12-31T23:59:59.000000Z", finishedAt: "2027-01-01T00:00:03.000000Z" },
        { startedAt: "2027-01-01T00:00:00.000000Z", finishedAt: "2027-01-01T00:00:02.000000Z" },
        { startedAt: "2026-12-12T00:00:00.000001Z", finishedAt: "2026-12-12T00:00:00.000000Z" },
      ]),
    ).toEqual({
      total: "4 s",
      rows: [
        { offset: "0 s", elapsed: "4 s", left: "0%", right: "100%" },
        { offset: "1 s", elapsed: "2 s", left: "25%", right: "75%" },
        null,
      ],
    });
  });

  it.each(["0001", "9999"])("preserves a microsecond in year %s", (year) => {
    const startedAt = `${year}-01-01T00:00:00.000000Z`;
    const finishedAt = `${year}-01-01T00:00:00.000001Z`;
    expect(attemptTiming([{ startedAt, finishedAt }]).total).toBe("1 µs");
  });

  it("counts leap days and distinguishes tiny attempts from zero-length attempts", () => {
    const startedAt = "2024-02-28T23:00:00.000000Z";
    const finishedAt = "2024-03-01T00:02:03.000004Z";
    const timing = attemptTiming([
      { startedAt: finishedAt, finishedAt },
      { startedAt, finishedAt: "2024-02-28T23:00:00.000001Z" },
    ]);
    expect(timing.total).toBe("1 d 1 h 2 min 3.000004 s");
    expect(timing.rows[0]).toEqual({
      offset: timing.total,
      elapsed: "0 s",
      left: "100%",
      right: "100%",
    });
    expect(timing.rows[1]?.elapsed).toBe("1 µs");
  });
});
