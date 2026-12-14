import { Diagram, MONO, SANS, type Theme } from "./diagram-svg.js";

function example(
  name: string,
  title: string,
  description: string,
  draw: (diagram: Diagram, width: number) => number,
) {
  return [960, 400].map((width) => {
    const slug = `rate-limits-${name}${width === 400 ? "-narrow" : ""}`;
    return {
      slug,
      title,
      render(theme: Theme) {
        const diagram = new Diagram(theme);
        const height = draw(diagram, width);
        return diagram.render(slug, width, height, title, description);
      },
    };
  });
}

function heading(diagram: Diagram, width: number, title: string, subtitle: string) {
  diagram.rows(width / 2, 34, [[title, width === 400 ? 18 : 22, "ink", SANS, 600]]);
  diagram.rows(width / 2, 58, [[subtitle, width === 400 ? 14 : 16, "muted", SANS, 400]]);
}

function spacing(diagram: Diagram, width: number) {
  const narrow = width === 400;
  const start = narrow ? 130 : 240;
  const step = narrow ? 108 : 300;
  const size = narrow ? 14 : 17;
  heading(
    diagram,
    width,
    "Three catalog tasks, one token at a time",
    "Demo: the first claim uses the only token at 0 s.",
  );
  for (const index of [0, 1, 2]) {
    const center = start + step * index;
    const baseline = 134 + index * 60;
    const half = narrow ? 38 : 60;
    diagram.rows(center, 94, [[`${index * 15} s`, size, "muted", MONO, 400]]);
    diagram.divider(20, width - 20, baseline - 28);
    diagram.rows(20, baseline + 5, [[`Task ${index + 1}`, size, "ink", SANS, 600]], "start");
    if (index > 0) {
      diagram.arrow(`M ${start},${baseline} H ${center - half}`, { dashed: true });
      diagram.rows((start + center - half) / 2, baseline - 8, [
        [`Wait ${index * 15} s`, size - 1, "muted", SANS, 400],
      ]);
    }
    diagram.box(center - half, baseline - 18, half * 2, 36, "focal", "Claim", undefined, size);
  }
  diagram.rows(width / 2, 302, [
    ["Earliest claim times, not handler start times", size, "muted", SANS, 400],
  ]);
  return 324;
}

function weighted(diagram: Diagram, width: number) {
  const narrow = width === 400;
  const size = narrow ? 14 : 17;
  const time = narrow ? 38 : 90;
  const balance = narrow ? 118 : 332;
  const action = narrow ? 186 : 516;
  const pitch = narrow ? 24 : 42;
  heading(
    diagram,
    width,
    "The larger import needs all four tokens",
    "Demo: the bucket gains one token every 15 seconds.",
  );
  diagram.rows(time, 98, [["Time", size, "muted", SANS, 600]]);
  diagram.rows(balance, 98, [["Available", size, "muted", SANS, 600]]);
  diagram.rows(action, 98, [["Claim decision", size, "muted", SANS, 600]], "start");
  const decisions = [
    ["0 s", 4, "200 contacts: claim", "Spend 2 tokens. Leave 2."],
    ["15 s", 3, "400 contacts: wait", "Spend nothing. Keep all 3."],
    ["30 s", 4, "400 contacts: claim", "Spend 4 tokens. Leave 0."],
  ] as const;
  decisions.forEach(([elapsed, tokens, decision, result], index) => {
    const center = 142 + index * 72;
    diagram.divider(16, width - 16, center - 34);
    diagram.rows(time, center + 5, [[elapsed, size, "ink", MONO, 400]]);
    for (const slot of [0, 1, 2, 3]) {
      diagram.box(
        balance + (slot - 2) * pitch + 3,
        center - 14,
        pitch - 6,
        28,
        slot < tokens ? "focal" : "external",
      );
    }
    diagram.rows(action, center - 3, [[decision, size + 1, "ink", SANS, 600]], "start");
    diagram.rows(action, center + 18, [[result, size, "muted", SANS, 400]], "start");
  });
  diagram.rows(width / 2, 350, [
    ["The second claim can occur later, but not earlier.", size, "muted", SANS, 400],
  ]);
  return 372;
}

function cooldown(diagram: Diagram, width: number) {
  const narrow = width === 400;
  const size = narrow ? 14 : 17;
  const left = narrow ? 24 : 60;
  const unit = (width - 2 * left) / 5;
  heading(
    diagram,
    width,
    "Two queues share one cooldown",
    "Demo: a simulated HTTP 429 starts the cooldown at 0 s.",
  );
  for (const tick of [0, 3, 4, 5]) {
    diagram.rows(left + tick * unit, 98, [[`${tick * 15} s`, size, "ink", MONO, 400]]);
  }
  diagram.box(left, 112, unit * 3 - 2, 48, "focal", "No refill", undefined, size);
  for (const tick of [3, 4]) {
    diagram.box(left + tick * unit + 2, 112, unit - 4, 48, "store", "Refill", undefined, size);
  }
  const steps = [
    ["45 s", "cooldownUntil: refill starts from zero."],
    ["60 s", "One queue spends the first token."],
    ["75 s", "The other queue spends the next token."],
  ] as const;
  steps.forEach(([time, detail], index) => {
    const baseline = 198 + index * 40;
    diagram.rows(narrow ? 44 : 260, baseline, [[time, size, "ink", MONO, 400]]);
    diagram.rows(narrow ? 82 : 320, baseline, [[detail, size, "ink", SANS, 400]], "start");
  });
  diagram.divider(left, width - left, 300);
  diagram.rows(width / 2, 330, [
    ["Earliest claims. Either queue can go first.", size, "muted", SANS, 400],
  ]);
  return 352;
}

function permits(diagram: Diagram, width: number) {
  const narrow = width === 400;
  const cardWidth = narrow ? 344 : 240;
  const size = narrow ? 15 : 16;
  heading(
    diagram,
    width,
    "Inventory demo: one task, one attempt",
    "Each new page costs one token. Saved pages cost none.",
  );
  const pages = [
    ["Start with no cursor", "Page 1 · 2 items", "SKU-1042"],
    ["Reuse page 1", "Page 2 · 2 items", "SKU-1044"],
    ["Reuse pages 1 and 2", "Page 3 · 1 item", "null"],
  ] as const;
  pages.forEach(([replay, page, cursor], index) => {
    const left = narrow ? 28 : 20 + index * 340;
    const top = 84 + (narrow ? index * 208 : 0);
    const center = left + cardWidth / 2;
    if (index > 0) {
      if (narrow) {
        diagram.arrow(`M ${center},${top - 60} V ${top}`, { dashed: true });
        diagram.rows(
          center + 14,
          top - 26,
          [["Wait for permit", size, "muted", SANS, 400]],
          "start",
        );
      } else {
        diagram.arrow(`M ${left - 100},${top + 74} H ${left}`, { dashed: true });
        diagram.rows(left - 50, top + 47, [
          ["Wait for", size, "muted", SANS, 400],
          ["permit", size, "muted", SANS, 400],
        ]);
      }
    }
    diagram.box(left, top, cardWidth, 148, "backend");
    diagram.rows(center, top + 27, [[`Claim ${index + 1}`, 18, "ink", SANS, 600]]);
    diagram.rows(center, top + 51, [[replay, size, "muted", SANS, 400]]);
    diagram.box(left + 14, top + 66, cardWidth - 28, 38, "focal", page, undefined, size);
    diagram.rows(center, top + 130, [[`nextCursor: ${cursor}`, 15, "ink", MONO, 400]]);
  });
  const bottom = narrow ? 648 : 232;
  diagram.rows(width / 2, bottom + 34, [
    ["Each wait frees the worker slot.", size, "ink", SANS, 600],
  ]);
  diagram.rows(width / 2, bottom + 58, [
    ["Here, both checks pass. The task saves five items.", size, "muted", SANS, 400],
  ]);
  return bottom + 80;
}

export const budgetExamples = [
  ...example(
    "claim-spacing",
    "Minimum time between claims",
    "With a full bucket and three ready tasks, the earliest claims are at 0, 15 and 30 seconds.",
    spacing,
  ),
  ...example(
    "weighted-cost",
    "A claim must pay the full cost",
    "The smaller import spends two tokens. The larger import waits until all four tokens are available.",
    weighted,
  ),
  ...example(
    "shared-cooldown",
    "Two queues share a cooldown",
    "After a simulated HTTP 429, refill starts at 45 seconds. One queue can claim at 60 seconds and the other at 75 seconds.",
    cooldown,
  ),
  ...example(
    "checkpoint-permit",
    "One task reads three inventory pages",
    "The handler saves each page and its cursor. After each permit wait, it reuses the saved pages without another charge.",
    permits,
  ),
];
