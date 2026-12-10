import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { STATS_EXPORT_EXAMPLE_PROMPT } from "../src/stats-export/index.js";

// docs/guides/325-statistics-export.md gives an example prompt and a function that matches error
// hours with the hourly load inside coverage.observed.errorHours only (spec section 6.9).
const guide = await readFile(
  new URL("../../../docs/guides/325-statistics-export.md", import.meta.url),
  "utf8",
);

function block(language: string, marker: string): string {
  const blocks = [...guide.matchAll(new RegExp("```" + language + "\\n([\\s\\S]*?)```", "g"))];
  const found = blocks.map((match) => match[1]!).find((text) => text.includes(marker));
  if (found === undefined) throw new Error(`The guide has no ${language} block with ${marker}`);
  return found;
}

type Row = Record<string, unknown>;
// The guide's function, as a reader would paste it.
const errorLoadByHour = new Function(
  `${block("js", "function errorLoadByHour")}\nreturn errorLoadByHour;`,
)() as (file: unknown) => Row[];

const columns = (names: string[]) =>
  names.map((name) => ({ name, type: "integer", unit: "none", grain: "none", nullable: true }));

describe("statistics export guide", () => {
  it("repeats the README prompt", () => {
    expect(block("text", "You help me tune a Workhorse deployment").trimEnd()).toBe(
      STATS_EXPORT_EXAMPLE_PROMPT,
    );
  });

  it("matches error hours with stats hours only inside the error-hour and stats intervals", () => {
    const file = {
      coverage: {
        stats: { from: "2026-12-08T00:00:00.000Z", to: "2026-12-10T00:00:00.000Z" },
        observed: {
          errorHours: { from: "2026-12-09T10:00:00.000Z", to: "2026-12-10T05:00:00.000Z" },
        },
      },
      tables: {
        stats: {
          columns: columns(["bucketStart", "pairId", "attempts", "waitP95Ms"]),
          rows: [
            ["2026-12-09T09:00:00.000Z", 1, 90, 10],
            ["2026-12-09T15:00:00.000Z", 1, 400, 5200],
            ["2026-12-09T16:00:00.000Z", 1, 380, 4100],
          ],
        },
        errorsHourly: {
          columns: columns(["hourStart", "pairId", "errorId", "attempts"]),
          rows: [
            // Before errorHours: the attempt limit cut these hours, so zero is not known.
            ["2026-12-09T09:00:00.000Z", 1, 1, 7],
            ["2026-12-09T15:00:00.000Z", 1, 1, 60],
            ["2026-12-09T16:00:00.000Z", 1, 2, 45],
            // Inside errorHours but after the rollup watermark: no stats row exists yet.
            ["2026-12-10T02:00:00.000Z", 1, 1, 3],
          ],
        },
      },
    };
    expect(errorLoadByHour(file)).toEqual([
      {
        pairId: 1,
        hourStart: "2026-12-09T15:00:00.000Z",
        failingAttempts: 60,
        attempts: 400,
        waitP95Ms: 5200,
      },
      {
        pairId: 1,
        hourStart: "2026-12-09T16:00:00.000Z",
        failingAttempts: 45,
        attempts: 380,
        waitP95Ms: 4100,
      },
    ]);
  });
});
