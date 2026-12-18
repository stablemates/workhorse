import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { workflowScenarios } from "./workflow-scenarios.js";

it("links the workflow instructions directly to stable task type filters", async () => {
  const linkedTypes = new Set<string>(workflowScenarios.map(({ type }) => type));
  linkedTypes.add("demo.workflow.customs");
  linkedTypes.add("demo.workflow.label");
  linkedTypes.add("demo.workflow.release-reservation");
  linkedTypes.add("demo.workflow.obsolete-export");
  for (const example of workflowScenarios) {
    if ("scheduleType" in example) linkedTypes.add(example.scheduleType);
  }
  const documents = {
    "../WORKFLOWS.md": [...linkedTypes],
    "../README.md": [
      "demo.workflow.customs",
      "demo.workflow.delivery",
      "demo.workflow.canceled-delivery",
      "demo.workflow.payment-inbox",
      "demo.workflow.checkpoint-retry",
      "demo.workflow.compensation",
      "demo.workflow.task-update",
      "demo.workflow.termination",
    ],
    "../../../docs/demo-feature-coverage.md": [...linkedTypes],
  };
  for (const [file, types] of Object.entries(documents)) {
    const text = await readFile(new URL(file, import.meta.url), "utf8");
    for (const type of types) {
      expect(text).toContain(`](https://demo.workhorse.run/production/tasks?type=${type})`);
    }
  }
});
