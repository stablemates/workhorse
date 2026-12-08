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
  it("wraps the summary of a history row on a narrow screen", () => {
    const durability = readFileSync(
      new URL("./components/task-detail-durability.tsx", import.meta.url),
      "utf8",
    );
    expect(durability).toMatch(/className="boundary-timeline__summary"[^>]*lineClamp=\{1\}/s);
    expect(styles).toMatch(
      /@media \(max-width: 48em\) \{\s*\.mantine-Text-root\.boundary-timeline__summary\[data-line-clamp\] \{[^}]*-webkit-line-clamp:\s*unset;[^}]*overflow:\s*visible;/s,
    );
  });
});
