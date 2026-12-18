import { Diagram, SANS, type Theme } from "./diagram-svg.js";

type Step = readonly [action: string, detail: string];
type Decision = {
  slug: string;
  title: string;
  description: string;
  paths: readonly [readonly [Step, Step], readonly [Step, Step]];
};

const decisions: Decision[] = [
  {
    slug: "handler-version",
    title: "Which worker can claim the task?",
    description:
      "A pin requires the exact version. Without a pin, the task accepts any handler for its type on the queue.",
    paths: [
      [
        ["Shipping task pinned to blue", "Full or fast tier"],
        ["Only blue can claim", "Green skips this task"],
      ],
      [
        ["Shipping task without a pin", "Same queue and task type"],
        ["Blue or green can claim", "An unversioned handler can also claim"],
      ],
    ],
  },
  {
    slug: "worker-identity",
    title: "Pause one of two mailers",
    description:
      "An operator reads the generated IDs of two workers named mailer and pauses the first instance only.",
    paths: [
      [
        ["First worker named mailer", "Operator pauses its generated ID"],
        ["This instance stops new claims", "Active handlers can finish"],
      ],
      [
        ["Second worker named mailer", "Different generated ID"],
        ["This worker can still claim", "The name is only a label"],
      ],
    ],
  },
  {
    slug: "termination",
    title: "Cancel or terminate an active task?",
    description:
      "Cancellation asks the handler to stop. Termination ends a full-tier task as canceled without waiting. " +
      "Workhorse rejects later writes from that claim. The process can still run and make external calls.",
    paths: [
      [
        ["Cancel", "Ask the handler to stop"],
        ["The task stays active", "The worker can confirm cancellation"],
      ],
      [
        ["Terminate", "End the task as canceled now"],
        ["The old claim cannot write", "The process can still run"],
      ],
    ],
  },
  {
    slug: "child-cancellation",
    title: "The parent ends as canceled",
    description:
      "A tick delivers a request to the selected label task. The receipt has no such request. Either child can finish first.",
    paths: [
      [
        ["Shipping label", "Cancel with parent enabled"],
        ["A tick delivers the request", "The label can finish before delivery"],
      ],
      [
        ["Receipt", "Option omitted"],
        ["No request from the parent", "The receipt can finish normally"],
      ],
    ],
  },
  {
    slug: "named-joins",
    title: "Run two joins in sequence",
    description:
      "The quotes join runs two children together. After both succeed, the booking join reserves the chosen carrier. Replay reads stored results.",
    paths: [
      [
        ["First join: quotes", "Road and rail run together"],
        ["Compare both results", "Select the cheaper carrier"],
      ],
      [
        ["Next join: booking", "Reserve the selected carrier"],
        ["Return the reservation", "Replay reuses the same child"],
      ],
    ],
  },
  {
    slug: "signal-inbox",
    title: "Replay keeps each delivery",
    description:
      "Two payment updates arrive early. A retry of the first send adds no signal. Each receive ID keeps its own delivery.",
    paths: [
      [
        ["First signal: authorized", "A repeated send key adds no copy"],
        ["1. Receive ID: first-update", "Returns authorized again on replay"],
      ],
      [
        ["Next signal: settled", "A different send key"],
        ["2. Receive ID: second-update", "Returns settled, not a duplicate"],
      ],
    ],
  },
  {
    slug: "continue-as-new",
    title: "Wait or continue as new?",
    description:
      "A wait resumes the same task. A continuation succeeds with null and creates a new task atomically. Only the supplied input carries application state.",
    paths: [
      [
        ["Wait for another page", "Release the lease"],
        ["Resume the same task", "Replay earlier checkpoints"],
      ],
      [
        ["Continue as new", "Complete and create in one commit"],
        ["Start a new task with the cursor", "Same route and deadline, no history"],
      ],
    ],
  },
  {
    slug: "checkpoint-fork",
    title: "Redrive or fork after failure?",
    description:
      "Redrive starts without checkpoints. A fork copies one verified result to a new task. Neither action changes the source or prevents repeated effects.",
    paths: [
      [
        ["Redrive the failed task", "No saved result transfers"],
        ["Run the handler from the top", "The operation can run again"],
      ],
      [
        ["Fork an eligible task", "Verify the input and confirm"],
        ["Run the handler from the top", "Reuse the matching checkpoint"],
      ],
    ],
  },
  {
    slug: "dashboard-task-details",
    title: "Why did the parent wait?",
    description:
      "Use the execution tree for the current child state and the attempt timeline for past durations. A configured limit alone proves no delay.",
    paths: [
      [
        ["Waiting now: Child tasks", "Open the execution tree"],
        ["Expand the child", "Reload to check the current state"],
      ],
      [
        ["Check an earlier wait", "Open Task history"],
        ["Expand the earlier attempt", "Compare the recorded durations"],
      ],
    ],
  },
  {
    slug: "statistics-export",
    title: "Export rolling statistics",
    description:
      "The dashboard builds an archive. The CLI writes JSON. Check coverage and keep the optional alias map separate before sharing data.",
    paths: [
      [
        ["Settings: Export statistics", "Choose an hourly window"],
        ["Download a zip file", "JSON, CSV tables and README"],
      ],
      [
        ["CLI: workhorse admin stats-export", "Choose hour or day buckets"],
        ["Write JSON to a file or stdout", "Check coverage before sharing"],
      ],
    ],
  },
];

export const taskDecisions = decisions.flatMap(({ slug, title, description, paths }) =>
  [false, true].map((narrow) => ({
    slug: narrow ? `${slug}-narrow` : slug,
    title,
    render(theme: Theme): string {
      const diagram = new Diagram(theme);
      const width = narrow ? 360 : 800;
      const inset = narrow ? 12 : 20;
      const boxWidth = narrow ? 336 : 348;
      diagram.rows(width / 2, 30, [[title, narrow ? 18 : 19, "ink", SANS, 600]]);
      for (const [index, [start, end]] of paths.entries()) {
        const top = 52 + index * (narrow ? 200 : 96);
        if (index && slug === "named-joins") {
          diagram.arrow(narrow ? `M 180,${top - 24} v 16` : `M 606,${top - 24} v 12 H 194 v 4`);
        } else if (index) diagram.divider(inset, width - inset, top - 12);
        const destination = narrow ? inset : width - inset - boxWidth;
        diagram.arrow(narrow ? `M 180,${top + 72} v 24` : `M 368,${top + 36} h 56`);
        diagram.box(inset, top, boxWidth, 72, "store");
        diagram.box(destination, top + (narrow ? 104 : 0), boxWidth, 72, "focal");
        for (const [position, [action, detail]] of [start, end].entries()) {
          const center = (position ? destination : inset) + boxWidth / 2;
          const baseline = top + (narrow ? position * 104 : 0) + 32;
          diagram.rows(center, baseline, [[action, 16, "ink", SANS, 600]]);
          diagram.rows(center, baseline + 21, [[detail, 14, "muted", SANS, 400]]);
        }
      }
      return diagram.render(this.slug, width, narrow ? 440 : 240, title, description);
    },
  })),
);
