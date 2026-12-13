import type { Queue, ScheduleDefinition } from "@stablemates/workhorse";
import { createDrizzleAdapter } from "@stablemates/workhorse-drizzle";
import { sql } from "drizzle-orm";
import { DEMO_QUEUE } from "./constants.js";
import { DEMO_QUEUE_OPTIONS } from "./contracts.js";
import type { DemoDatabase } from "./database.js";
import { workflowScenarios } from "./workflow-scenarios.js";

export const WORKFLOW_SEED_NAME = "durable-workflows-v1";

function workflowTask(
  example: (typeof workflowScenarios)[number],
  source: "workflow-seed" | "workflow-recurring" | "workflow-operator",
) {
  return {
    type: example.type,
    queue: DEMO_QUEUE,
    maxAttempts: 1,
    payload: { source, scenario: example.key, label: example.label },
  };
}

export function workflowSchedules(enabled: boolean): ScheduleDefinition[] {
  if (!enabled) return [];
  return workflowScenarios.map((example, index) => ({
    name: `workflow.${example.key}`,
    schedule: `${3 + index * 8} * * * *`,
    catchupPolicy: "skip",
    task: workflowTask(example, "workflow-recurring"),
  }));
}

export async function seedWorkflows(database: DemoDatabase): Promise<string[]> {
  return database.transaction(async (transaction) => {
    const marker = await transaction.execute(sql`
      INSERT INTO public.workhorse_demo_seed (name) VALUES (${WORKFLOW_SEED_NAME})
      ON CONFLICT (name) DO NOTHING RETURNING name
    `);
    if (marker.rows.length === 0) return [];
    const { queue } = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    return queue.enqueueMany(
      workflowScenarios.map((example) => {
        const { type, payload, ...options } = workflowTask(example, "workflow-seed");
        return { type, payload, options: { ...options, tags: ["workflow", example.key] } };
      }),
    );
  });
}

export async function enqueueWorkflowExample(
  queue: Queue,
  scenario: string,
  requestId: string,
  priority = 0,
) {
  const example = workflowScenarios.find((candidate) => candidate.key === scenario);
  if (!example) throw new Error("Unknown workflow example");
  const task = workflowTask(example, "workflow-operator");
  const result = await queue.enqueueWithResult(task.type, task.payload, {
    queue: task.queue,
    maxAttempts: task.maxAttempts,
    priority,
    tags: ["workflow", example.key],
    idempotency: { scope: "demo.workflow", key: requestId },
  });
  const outcome = result.outcome === "replayed" ? ("replayed" as const) : ("accepted" as const);
  return {
    taskId: result.taskId,
    outcome,
    record: { taskId: result.taskId, scenario, priority, outcome },
  };
}
