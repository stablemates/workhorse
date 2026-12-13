import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const dashboardSource = readFileSync(
  new URL("./components/help-button.tsx", import.meta.url),
  "utf8",
);
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

describe("task drawer control alignment", () => {
  it("lowers help controls from the metadata baseline", () => {
    expect(dashboardSource).toMatch(
      /<ActionIcon[^>]*className="task-drawer__help"[^>]*aria-label=\{`\$\{label\}: \$\{help\}`\}/s,
    );
    expect(styles).toMatch(
      /\.task-drawer__content \.task-drawer__help\s*\{[^}]*position:\s*relative;[^}]*top:\s*2px;/s,
    );
  });

  it("removes inline baseline space from durable step loaders", () => {
    expect(styles).toMatch(
      /\.task-drawer__content \.mantine-Stepper-stepLoader\s*\{[^}]*display:\s*block;/s,
    );
  });
});

describe("task history rows", () => {
  it("keeps the event disclosure at the end of the first line in both states", () => {
    expect(styles).toMatch(/\.boundary-timeline__stamp \{[^}]*position: relative;/);
    expect(styles).toMatch(/\.boundary-timeline__label \{[^}]*padding-inline-end:/);
    expect(styles).toMatch(
      /\.boundary-timeline__label \+ \.boundary-timeline__details > summary \{[^}]*position: absolute;[^}]*inset-block-start: 0;[^}]*inset-inline-end: 0;/,
    );
  });

  it("aligns each field with its value and wraps long identifiers", () => {
    expect(styles).toMatch(/\.boundary-timeline \{[^}]*overflow-wrap: anywhere;/);
    expect(styles).toMatch(
      /\.boundary-timeline__details dl > div \{[^}]*grid-template-columns: [^;]+ minmax\(0, 1fr\);/,
    );
    expect(styles).toMatch(/\.boundary-timeline__details dt \{[^}]*text-align: right;/);
  });
});
