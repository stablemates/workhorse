/** @vitest-environment happy-dom */

import { MantineProvider } from "@mantine/core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";

async function renderDependency(
  identity: Partial<DashboardTaskDetail["identity"]>,
  dependencyLineage: DashboardTaskDetail["dependencyLineage"] = {
    records: [],
    truncated: false,
  },
  childLineage: DashboardTaskDetail["childLineage"] = { records: [], truncated: false },
): Promise<string> {
  const { DependencyLine } = await import("./dashboard.js");
  const task = {
    identity: {
      id: "selected-task",
      prerequisiteTaskId: null,
      prerequisiteTaskIds: [],
      dependencyPolicy: null,
      dependencyReleasedAt: null,
      blockedReason: null,
      ...identity,
    },
    dependencyLineage,
    childLineage,
  } as DashboardTaskDetail;
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(DependencyLine, { task, taskLinkHref: (id: string) => `/tasks?task=${id}` }),
    ),
  );
}

async function renderRedrive(
  redriveLineage: DashboardTaskDetail["redriveLineage"],
  id = "selected-task",
): Promise<string> {
  const { RedriveLine } = await import("./dashboard.js");
  const task = { identity: { id }, redriveLineage } as DashboardTaskDetail;
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(RedriveLine, {
        task,
        taskLinkHref: (taskId: string) => `/tasks?task=${taskId}`,
      }),
    ),
  );
}

async function renderChild(
  childLineage: DashboardTaskDetail["childLineage"],
  state: DashboardTaskDetail["identity"]["state"] = "running",
  id = "parent-task",
): Promise<string> {
  const { ExecutionTree } = await import("./components/execution-tree.js");
  const { DashboardClientContext } = await import("./core.js");
  const task = {
    identity: { id, state, type: "checkout" },
    childLineage,
  } as DashboardTaskDetail;
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(
        DashboardClientContext.Provider,
        { value: {} as DashboardClient },
        createElement(ExecutionTree, {
          task,
          taskLinkHref: (taskId: string) => `/tasks?task=${taskId}`,
        }),
      ),
    ),
  );
}

describe("task dependency detail", () => {
  it("shows the prerequisite identity and blocked reason", async () => {
    const html = await renderDependency(
      {
        state: "blocked",
        prerequisiteTaskId: "prerequisite-task",
        prerequisiteTaskIds: ["prerequisite-task"],
        blockedReason: "prerequisite_pending",
      },
      {
        records: [
          {
            dependentTaskId: "selected-task",
            prerequisiteTaskId: "prerequisite-task",
            createdAt: "2026-08-14T11:00:00.000Z",
            releasedAt: null,
            resolution: null,
            onSuccess: "release",
            onFailure: "fail",
            onCancellation: "cancel",
          },
        ],
        truncated: false,
      },
    );
    expect(html).toContain("prerequisite-task");
    expect(html).toContain("blocked");
    expect(html).toContain("Blocked until every prerequisite satisfies the dependency policy");
    expect(html).toContain('href="/tasks?task=prerequisite-task"');
  });

  it("shows when PostgreSQL released the dependency", async () => {
    const html = await renderDependency({
      prerequisiteTaskId: "prerequisite-task",
      prerequisiteTaskIds: ["prerequisite-task"],
      dependencyReleasedAt: "2026-08-14T12:00:00.000Z",
    });
    expect(html).toContain("released");
    expect(html).toContain("Released");
  });

  it("shows reverse dependents, terminal policies, and per-edge release evidence", async () => {
    const html = await renderDependency(
      {},
      {
        records: [
          {
            dependentTaskId: "dependent-task",
            prerequisiteTaskId: "selected-task",
            onSuccess: "release",
            onFailure: "fail",
            onCancellation: "cancel",
            createdAt: "2026-08-14T11:00:00.000Z",
            releasedAt: "2026-08-14T12:00:00.000Z",
            resolution: "release",
          },
          {
            dependentTaskId: "other-dependent-task",
            prerequisiteTaskId: "selected-task",
            onSuccess: "cancel",
            onFailure: "release",
            onCancellation: "fail",
            createdAt: "2026-08-14T11:30:00.000Z",
            releasedAt: null,
            resolution: null,
          },
        ],
        truncated: false,
      },
    );
    expect(html).toContain("Dependent");
    expect(html).toContain("dependent-task");
    expect(html).toContain(
      "If this task succeeds, it can run; if this task fails, it fails; " +
        "if this task is canceled, it is canceled.",
    );
    expect(html).toContain("This task released it");
    expect(html).toContain("other-dependent-task");
    expect(html).toContain(
      "If this task succeeds, it is canceled; if this task fails, it can run; " +
        "if this task is canceled, it fails.",
    );
    expect(html).toContain("Still waiting on this task");
    expect(html).not.toContain("success: release");
    expect(html).toContain('href="/tasks?task=dependent-task"');
    expect(html).toContain('href="/tasks?task=other-dependent-task"');
  });

  it("explains the prerequisite policy as a sentence without repeating the identity", async () => {
    const html = await renderDependency(
      {
        prerequisiteTaskId: "prerequisite-task",
        prerequisiteTaskIds: ["prerequisite-task"],
        blockedReason: "prerequisite_pending",
      },
      {
        records: [
          {
            dependentTaskId: "selected-task",
            prerequisiteTaskId: "prerequisite-task",
            onSuccess: "release",
            onFailure: "fail",
            onCancellation: "cancel",
            createdAt: "2026-08-14T11:00:00.000Z",
            releasedAt: null,
            resolution: null,
          },
        ],
        truncated: false,
      },
    );
    expect(html).toContain(
      "If it succeeds, this task can run; if it fails, this task fails; " +
        "if it is canceled, this task is canceled.",
    );
    expect(html).not.toContain("success: release");
    // The identity appears exactly once, as the link: its href plus its full-id hover title.
    // The visible text is the shortened eight-character form.
    expect(html.split("prerequisite-task").length - 1).toBe(2);
    expect(html).toContain(">prerequi<");
  });

  it("renders nothing for an independent task", async () => {
    await expect(renderDependency({})).resolves.not.toContain("Prerequisite");
  });

  it("hides dependency edges that mirror a parent-child edge", async () => {
    // Spawning a child inserts both a task_child edge and a task_dependency edge for the same
    // pair, so without filtering the child's drawer names its parent twice: once as
    // "Dependent" here and once as "Parent" in the execution tree.
    const html = await renderDependency(
      {},
      {
        records: [
          {
            dependentTaskId: "parent-task",
            prerequisiteTaskId: "selected-task",
            onSuccess: "release",
            onFailure: "fail",
            onCancellation: "cancel",
            createdAt: "2026-08-14T11:00:00.000Z",
            releasedAt: "2026-08-14T12:00:00.000Z",
            resolution: "release",
          },
        ],
        truncated: false,
      },
      {
        records: [
          {
            parentTaskId: "parent-task",
            childTaskId: "selected-task",
            name: "shard-1",
            type: "demo.child-step",
            createdAt: "2026-08-14T11:00:00.000Z",
            joinedAt: "2026-08-14T12:00:00.000Z",
            outcomeState: "succeeded",
            error: null,
          },
        ],
        truncated: false,
      },
    );
    expect(html).not.toContain("Dependent");
    expect(html).not.toContain("parent-task");
  });

  it("hides the parent's implicit child prerequisites but keeps explicit ones", async () => {
    const html = await renderDependency(
      { prerequisiteTaskIds: ["child-task", "explicit-prerequisite"] },
      {
        records: [
          {
            dependentTaskId: "selected-task",
            prerequisiteTaskId: "child-task",
            onSuccess: "release",
            onFailure: "fail",
            onCancellation: "cancel",
            createdAt: "2026-08-14T11:00:00.000Z",
            releasedAt: null,
            resolution: null,
          },
          {
            dependentTaskId: "selected-task",
            prerequisiteTaskId: "explicit-prerequisite",
            onSuccess: "release",
            onFailure: "fail",
            onCancellation: "cancel",
            createdAt: "2026-08-14T11:00:00.000Z",
            releasedAt: null,
            resolution: null,
          },
        ],
        truncated: false,
      },
      {
        records: [
          {
            parentTaskId: "selected-task",
            childTaskId: "child-task",
            name: "shard-1",
            type: "demo.child-step",
            createdAt: "2026-08-14T11:00:00.000Z",
            joinedAt: null,
            outcomeState: null,
            error: null,
          },
        ],
        truncated: false,
      },
    );
    expect(html).toContain("explicit-prerequisite");
    expect(html).not.toContain("child-task");
    expect(html).toContain("Prerequisite");
    expect(html).not.toContain("Prerequisites");
  });
});

describe("task redrive detail", () => {
  const lineage: DashboardTaskDetail["redriveLineage"] = {
    records: [
      {
        sourceTaskId: "selected-task",
        targetTaskId: "fresh-task",
        requestedBy: "operator",
        reason: "dependency repaired",
        requestIdPreview: "request",
        requestIdDigest: "0123456789ab",
        requestIdLength: 7,
        sourceState: "failed",
        targetInitialState: "ready",
        requestedAt: "2026-08-15T12:00:00.000Z",
      },
    ],
    truncated: false,
  };

  it("shows the fresh identity and operator attribution from the failed source", async () => {
    const html = await renderRedrive(lineage);
    expect(html).toContain("Redrive");
    expect(html).toContain("fresh-task");
    expect(html).toContain("operator");
    expect(html).toContain("dependency repaired");
    expect(html).toContain('href="/tasks?task=fresh-task"');
  });

  it("shows the immutable source from the fresh target", async () => {
    const html = await renderRedrive(lineage, "fresh-task");
    expect(html).toContain("Redriven from");
    expect(html).toContain("selected-task");
    expect(html).toContain('href="/tasks?task=selected-task"');
  });
});

async function taskPage(task: DashboardTaskDetail, client: DashboardClient) {
  const { TaskDetailPage } = await import("./pages/task-detail.js");
  const { DashboardClientContext } = await import("./core.js");
  return createElement(
    MantineProvider,
    null,
    createElement(
      DashboardClientContext.Provider,
      { value: client },
      createElement(TaskDetailPage, {
        auditActor: "",
        task,
        host: {
          taskLinkHref: (id: string) => `/task?id=${id}`,
        } as import("./pages/task-detail.js").TaskDetailHost,
        tasksHref: "/tasks",
        followLink: () => undefined,
      }),
    ),
  );
}

describe("task child detail", () => {
  const unjoined = {
    records: [
      {
        parentTaskId: "parent-task",
        childTaskId: "child-task",
        name: "receipt",
        type: "orders.receipt",
        createdAt: "2026-08-15T12:00:00.000Z",
        joinedAt: null,
        outcomeState: "succeeded",
        error: null,
      },
    ],
    truncated: false,
  } satisfies DashboardTaskDetail["childLineage"];

  function pageTask(id: string, children: string[]): DashboardTaskDetail {
    return {
      identity: {
        id,
        type: id,
        state: "ready",
        createdAt: unjoined.records[0]!.createdAt,
        prerequisiteTaskIds: [],
        retryPolicy: null,
        maxAttempts: 3,
        deadlineAt: null,
        executionTimeoutMs: null,
      },
      current: { runtime: null, outcome: null },
      claimBudget: { name: "catalog-pages", cost: 3 },
      childLineage: {
        records: children.map((name) => ({
          ...unjoined.records[0],
          parentTaskId: id,
          childTaskId: name,
          name,
          type: `orders.${name}`,
          outcomeState: null,
        })),
        truncated: false,
      },
      dependencyLineage: { records: [], truncated: false },
      redriveLineage: { records: [], truncated: false },
      concurrencyPolicy: null,
      progress: null,
      truncated: {},
      attempts: [],
      batchExecutions: [],
      checkpoints: [],
      waits: [],
      events: [],
    } as unknown as DashboardTaskDetail;
  }

  it("shows indicators, claim budget and execution tree in order on the task page", async () => {
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(
      await taskPage(pageTask("checkout", ["receipt"]), {} as DashboardClient),
    );
    const headings = Array.from(page.querySelectorAll("h3")).filter((heading) =>
      ["Indicators", "Claim budget", "Execution tree"].includes(heading.textContent ?? ""),
    );
    expect(headings.map((heading) => [heading.id, heading.textContent])).toEqual([
      ["task-features-heading", "Indicators"],
      ["claim-budget-heading", "Claim budget"],
      ["execution-tree-heading", "Execution tree"],
    ]);
    const indicators = page.querySelector('section[aria-labelledby="task-features-heading"]')!;
    const budget = page.querySelector('section[aria-labelledby="claim-budget-heading"]')!;
    const tree = page.querySelector('section[aria-labelledby="execution-tree-heading"]')!;
    const labels = Array.from(indicators.querySelectorAll("li p"));
    expect(labels.filter((label) => label.textContent === "Claim budget")).toHaveLength(1);
    expect(budget.textContent).toContain("catalog-pages");
    expect(tree.textContent).not.toContain("catalog-pages");
    expect(tree.querySelector('button[aria-label="Expand receipt"]')).not.toBeNull();
  });

  it("keeps task identity outside the settings and the queue policy beside them", async () => {
    const task = pageTask("checkout", []);
    task.identity.concurrencyKey = "customer-northwind";
    task.identity.priority = -4;
    const page = document.createElement("div");
    page.innerHTML = renderToStaticMarkup(await taskPage(task, {} as DashboardClient));
    const overview = page.querySelector(".task-overview")!;
    const settings = overview.querySelector(".task-overview__settings")!;
    expect(overview.querySelector('[aria-label="Copy task id"]')).not.toBeNull();
    expect(settings.querySelector('[aria-label="Copy task id"]')).toBeNull();
    expect(settings.firstElementChild!.textContent).toContain("Default backoff");
    expect(settings.firstElementChild!.textContent).toContain("-4");
    expect(settings.firstElementChild!.textContent).toContain("None set");
    for (const label of ["Priority", "Time limits"]) {
      const help = settings.querySelector(`button[aria-label^="${label}:"]`)!;
      expect(help.parentElement!.firstElementChild!.textContent).toBe(label);
      expect(help.classList.contains("task-drawer__help")).toBe(false);
    }
    expect(settings.lastElementChild!.textContent).toContain("customer-northwind");
    expect(settings.lastElementChild!.textContent).toContain("queue policy now");
  });

  it.each([5, 6, 20, 21])("chooses row detail and pagination for %i children", async (count) => {
    const task = pageTask(
      "parent-task",
      Array.from({ length: count }, (_, index) => `item-${index}`),
    );
    const page = document.createElement("div");
    page.innerHTML = await renderChild(task.childLineage);
    expect(page.querySelectorAll(".execution-tree__row")).toHaveLength(
      count > 20 ? 5 : Math.min(count, 10),
    );
    expect(page.textContent!.includes("orders.item-0")).toBe(count <= 5);
    expect(Boolean(page.querySelector('input[type="search"]'))).toBe(count > 20);
    expect(page.querySelector('[aria-label="Expand item-0"]')!.textContent).toBe("");
  });

  it("filters all available children without reading tasks or changing the join count", async ({
    onTestFinished,
  }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    onTestFinished(async () => {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    });
    const task = pageTask(
      "checkout",
      Array.from({ length: 21 }, (_, index) => `item-${index}`),
    );
    task.childLineage.truncated = true;
    Object.assign(task.childLineage.records[20]!, {
      type: "orders.authorize",
      childTaskId: "payment-id",
      joinedAt: unjoined.records[0]!.createdAt,
      outcomeState: "failed",
    });
    const taskDetail = vi.fn<DashboardClient["taskDetail"]>();
    const page = await taskPage(task, { taskDetail } as unknown as DashboardClient);
    await act(() => root.render(page));
    const tree = container.querySelector(".execution-tree")!;
    const click = (label: string) =>
      act(() =>
        Array.from(tree.querySelectorAll("button"))
          .find((button) => button.textContent === label)!
          .click(),
      );
    const input = tree.querySelector("input")!;
    const search = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await click("Next");
    expect(tree.textContent).toContain("item-5");
    await click("Failed 1");
    expect(tree.textContent).toContain("item-20");
    expect(tree.textContent).toContain("1 of 21 children joined in this list");
    expect(tree.textContent).not.toContain("item-5");
    await search("item-4");
    expect(tree.textContent).toContain("No children match");
    await click("No outcome 1");
    expect(tree.textContent).toContain("item-4");
    await click("All 1");
    for (const query of ["AUTHORIZE", "payment-id"]) {
      await search(query);
      expect(tree.querySelectorAll("li")).toHaveLength(1);
      expect(tree.textContent).toContain("item-20");
    }
    expect(taskDetail).not.toHaveBeenCalled();
  });

  it("reopens cached children, pages locally and isolates pending reads by root", async ({
    onTestFinished,
  }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    onTestFinished(async () => {
      await act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    });

    const shipping = Promise.withResolvers<DashboardTaskDetail>();
    const refund = Promise.withResolvers<DashboardTaskDetail>();
    const taskDetail = vi.fn<DashboardClient["taskDetail"]>(async ({ id }) => {
      if (id === "shipping") return shipping.promise;
      if (id === "refund") return refund.promise;
      return pageTask(id, ["receipt"]);
    });
    const client = { taskDetail } as unknown as DashboardClient;
    const show = async (id: string, children: string[]) => {
      const page = await taskPage(pageTask(id, children), client);
      await act(() => root.render(page));
    };
    const tree = () => container.querySelector(".execution-tree")!;
    const button = (label: string) => {
      const match = Array.from(tree().querySelectorAll("button")).find(
        (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
      );
      if (!match) throw new Error(`Missing tree button: ${label}`);
      return match;
    };
    const click = (label: string) => act(() => button(label).click());

    await show("checkout", [
      "payment",
      "shipping",
      ...Array.from({ length: 9 }, (_, index) => `item-${index}`),
    ]);
    expect(taskDetail).not.toHaveBeenCalled();
    await click("Expand payment");
    expect(tree().textContent).toContain("orders.payment");
    expect(tree().textContent).toContain("receipt");
    await click("Collapse payment");
    expect(tree().textContent).not.toContain("receipt");
    await click("Expand payment");
    expect(tree().textContent).toContain("receipt");
    expect(taskDetail).toHaveBeenCalledTimes(1);

    await click("Next");
    expect(tree().textContent).toContain("item-8");
    expect(tree().textContent).not.toContain("payment");
    await click("Previous");
    expect(tree().textContent).toContain("payment");
    expect(tree().textContent).not.toContain("item-8");
    expect(tree().textContent).not.toContain("receipt");
    await click("Expand payment");
    expect(tree().textContent).toContain("receipt");
    expect(taskDetail).toHaveBeenCalledTimes(1);

    await click("Expand shipping");
    expect(tree().textContent).toContain("Loading task");
    expect(taskDetail).toHaveBeenCalledTimes(2);
    await show("return", ["refund", "restock"]);
    expect(tree().textContent).not.toContain("Loading task");
    expect(button("Expand refund").disabled).toBe(false);
    expect(button("Expand refund").getAttribute("aria-expanded")).toBe("false");
    expect(taskDetail).toHaveBeenCalledTimes(2);
    await click("Expand refund");
    expect(tree().textContent).toContain("Loading task");
    expect(button("Expand restock").disabled).toBe(true);
    await act(async () => shipping.resolve(pageTask("shipping", ["late-parcel"])));
    expect(tree().textContent).not.toContain("late-parcel");
    expect(tree().textContent).toContain("Loading task");
    expect(button("Expand restock").disabled).toBe(true);
    await act(async () => refund.resolve(pageTask("refund", ["replacement"])));
    expect(tree().textContent).toContain("Loaded at");
    expect(tree().textContent).toContain("replacement");
    expect(button("Expand restock").disabled).toBe(false);
    expect(taskDetail.mock.calls).toEqual([
      [{ id: "payment" }],
      [{ id: "shipping" }],
      [{ id: "refund" }],
    ]);
  });

  it.each(["canceled", "failed"] as const)(
    "distinguishes a successful unjoined child from a %s parent",
    async (state) => {
      const html = await renderChild(unjoined, state);
      expect(html).toContain("succeeded");
      expect(html).toContain(`not joined · parent ${state}`);
      expect(html).not.toContain("result ready");
    },
  );

  it("links to the parent without inferring its status from an unjoined success", async () => {
    const html = await renderChild(unjoined, "succeeded", "child-task");
    expect(html).toContain('href="/tasks?task=parent-task"');
    expect(html).toContain("receipt · not joined · open parent for status");
    expect(html).not.toContain("result ready");
  });

  it("separates the parent link and pages only the returned direct children", async () => {
    const incoming = {
      parentTaskId: "ancestor",
      childTaskId: "parent-task",
      name: "checkout",
      type: "checkout",
      createdAt: "2026-08-15T12:00:00.000Z",
      joinedAt: null,
      outcomeState: null,
      error: null,
    };
    const html = await renderChild({
      records: [
        incoming,
        ...Array.from({ length: 11 }, (_, index) => ({
          ...incoming,
          parentTaskId: "parent-task",
          childTaskId: `leaf-${index}`,
          name: `step-${index}`,
        })),
      ],
      truncated: true,
    });
    expect(html).toContain('href="/tasks?task=ancestor"');
    expect(html).toContain('aria-label="Expand step-9"');
    expect(html).not.toContain("step-10");
    expect(html).toContain("Next");
    expect(html).toContain("not finished");
    expect(html).toContain("This list is incomplete.");
    expect(html).toContain("0 of 11 children joined in this list");
  });

  it("does not hide truncation when no child link remains", async () => {
    expect(await renderChild({ records: [], truncated: true })).toContain(
      "This list is incomplete.",
    );
    expect(await renderChild({ records: [], truncated: false })).not.toContain("Execution tree");
  });

  it("links to the failed child without exposing its error", async () => {
    const html = await renderChild({
      records: [
        {
          parentTaskId: "parent-task",
          childTaskId: "failed-child",
          name: "charge",
          type: "payments.charge",
          createdAt: "2026-08-15T12:00:00.000Z",
          joinedAt: null,
          outcomeState: "failed",
          error: { name: "PaymentDeclined", message: "card declined" },
        },
      ],
      truncated: false,
    });
    expect(html).toContain("failed-child");
    expect(html).toContain("failed");
    expect(html).not.toContain("PaymentDeclined");
    expect(html).not.toContain("card declined");
    expect(html).not.toContain("not finished");
    expect(html).toContain('href="/tasks?task=failed-child"');
  });

  it("summarizes join progress across a parent's child set", async () => {
    const html = await renderChild({
      records: [
        {
          parentTaskId: "parent-task",
          childTaskId: "joined-child",
          name: "research",
          type: "agent.tool",
          createdAt: "2026-08-15T12:00:00.000Z",
          joinedAt: "2026-08-15T12:01:00.000Z",
          outcomeState: "succeeded",
          error: null,
        },
        {
          parentTaskId: "parent-task",
          childTaskId: "waiting-child",
          name: "calculate",
          type: "agent.tool",
          createdAt: "2026-08-15T12:00:00.000Z",
          joinedAt: null,
          outcomeState: null,
          error: null,
        },
      ],
      truncated: false,
    });
    expect(html).toContain("1 of 2 children joined");
  });
});
