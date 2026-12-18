import { Diagram, SANS, type Theme } from "./diagram-svg.js";

type Stage = readonly [
  kind: "backend" | "store" | "focal" | "external",
  action: string,
  detail: string,
];

const operations: {
  slug: string;
  title: string;
  description: string;
  stages: readonly Stage[];
}[] = [
  {
    slug: "checkpoint-retry",
    title: "One checkpoint, two starts",
    description:
      "Workhorse counts each start before the operation. The first call fails. A timer releases the lease. " +
      "After the timer expires, a new claim replays the handler in attempt 1. The second call succeeds.",
    stages: [
      ["backend", "Start 1 · attempt 1", "The stock request fails"],
      ["focal", "Wait for the retry timer", "No worker holds the lease"],
      ["backend", "Start 2 · attempt 1", "The stock request succeeds"],
    ],
  },
  {
    slug: "compensation",
    title: "Register cleanup before the call",
    description:
      "The handler registers cleanup before it reserves stock. If the task fails or ends canceled, " +
      "Workhorse records pending cleanup with the outcome. A later tick tries to enqueue cleanup independently.",
    stages: [
      ["store", "Register cleanup", "If needed: release stock"],
      ["external", "Reserve stock", "Call the provider"],
      ["focal", "Task: failed or canceled", "Cleanup becomes pending"],
      ["backend", "Independent cleanup", "A later tick tries to enqueue it"],
    ],
  },
  {
    slug: "task-update",
    title: "Apply a task update",
    description:
      "A caller requests three units. The handler receives the request from a private mailbox. " +
      "Workhorse commits the new published state and the receipt with the decision and result in one transaction.",
    stages: [
      ["backend", "Caller requests 3 units", "A stable request ID"],
      ["store", "Handler receives request", "From a private mailbox"],
      ["focal", "One transaction", "State: 3 units · receipt: applied"],
    ],
  },
];

export const durableOperations = operations.flatMap(({ slug, title, description, stages }) =>
  [false, true].map((narrow) => ({
    slug: narrow ? `${slug}-narrow` : slug,
    title,
    render(theme: Theme): string {
      const diagram = new Diagram(theme);
      const inset = narrow ? 12 : 20;
      const boxWidth = narrow ? 336 : stages.length === 4 ? 206 : 232;
      const gap = narrow ? 24 : 32;
      const width = narrow ? 360 : 2 * inset + stages.length * (boxWidth + gap) - gap;
      diagram.rows(width / 2, 30, [[title, narrow ? 18 : 19, "ink", SANS, 600]]);
      for (const [index, [kind, action, detail]] of stages.entries()) {
        const left = inset + (narrow ? 0 : index * (boxWidth + gap));
        const top = 52 + (narrow ? index * (72 + gap) : 0);
        const center = left + boxWidth / 2;
        if (index > 0) {
          diagram.arrow(
            narrow
              ? `M ${center},${top - gap} V ${top - 3}`
              : `M ${left - gap},${top + 36} H ${left - 3}`,
          );
        }
        diagram.box(left, top, boxWidth, 72, kind);
        diagram.rows(center, top + 32, [[action, 16, "ink", SANS, 600]]);
        diagram.rows(center, top + 53, [[detail, 14, "muted", SANS, 400]]);
      }
      const height = narrow ? 52 + stages.length * (72 + gap) - gap + inset : 144;
      return diagram.render(this.slug, width, height, title, description);
    },
  })),
);
