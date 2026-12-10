import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type {
  DashboardTaskGroup,
  DashboardTaskGroupDetail,
  DashboardTaskGroupsPage,
} from "@stablemates/workhorse-dashboard-server/wire";
import {
  defaultTaskGroupsLocation,
  parseTaskGroupsLocation,
  searchDraftAfterNavigation,
  taskGroupsLocationHref,
} from "./task-groups-location.js";

// The page module reaches the dashboard shell, which reads localStorage at import time.
Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => undefined },
});
const { DashboardClientContext } = await import("./core.js");
const { formatExact } = await import("./preferences.js");
const {
  TaskGroupDetailView,
  TaskGroupsList,
  callbackFailureSummary,
  createTaskGroupCancelProbe,
  callbackPendingReason,
  taskGroupCancelUnavailable,
  taskGroupStateBadge,
  taskGroupProgressLabel,
  taskGroupProgressSections,
} = await import("./pages/task-groups.js");

const groupId = "019a0000-0000-7000-8000-000000000001";
const memberId = "019a0000-0000-7000-8000-000000000002";
const callbackId = "019a0000-0000-7000-8000-000000000003";

function group(overrides: Partial<DashboardTaskGroup> = {}): DashboardTaskGroup {
  return {
    id: groupId,
    name: null,
    state: "sealed",
    result: null,
    counts: { total: 4, succeeded: 2, failed: 1, canceled: 0, pending: 1 },
    createdAt: "2026-10-11T10:00:00.000Z",
    sealedAt: "2026-10-11T10:00:00.000Z",
    finishedAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    callbacks: [
      { kind: "onFinish", taskId: null },
      { kind: "onSuccess", taskId: null },
      { kind: "onFailure", taskId: null },
    ],
    ...overrides,
  };
}

function detail(overrides: Partial<DashboardTaskGroupDetail> = {}): DashboardTaskGroupDetail {
  return {
    group: group(),
    members: [
      {
        position: 1,
        taskId: memberId,
        queue: "imports",
        taskType: "import.row",
        state: "failed",
        outcome: "failed",
        addedAt: "2026-10-11T10:00:00.000Z",
        countedAt: "2026-10-11T10:01:00.000Z",
      },
    ],
    nextAfter: 1,
    events: [
      {
        id: "019a0000-0000-7000-8000-000000000009",
        type: "sealed",
        details: { total: 4 },
        occurredAt: "2026-10-11T10:00:00.000Z",
      },
    ],
    eventsTruncated: false,
    canCancel: true,
    ...overrides,
  };
}

const navigation = {
  href: (path: string) => `/workhorse${path}`,
  followLink: () => undefined,
  taskPath: (taskId: string) => `/tasks?task=${taskId}`,
  taskPagePath: (taskId: string) => `/task?id=${taskId}`,
};

function render(element: ReactNode): string {
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(DashboardClientContext.Provider, { value: {} as DashboardClient }, element),
    ),
  );
}

describe("task group wire types", () => {
  it("keeps a group and a page of 1.2.0, which have no name and no search, assignable", () => {
    // A 1.2.0 caller of the dashboard client can build these objects, for example as test doubles.
    // The fields that 1.3.0 adds must not make them a type error (docs/versioning.md).
    const earlier: DashboardTaskGroup = {
      id: groupId,
      state: "open",
      result: null,
      counts: { total: 0, succeeded: 0, failed: 0, canceled: 0, pending: 0 },
      createdAt: "2026-10-11T10:00:00.000Z",
      sealedAt: null,
      finishedAt: null,
      canceledAt: null,
      canceledBy: null,
      cancelReason: null,
      callbacks: [],
    };
    const page: DashboardTaskGroupsPage = {
      state: "all",
      page: 1,
      pageSize: 25,
      hasMore: false,
      groups: [earlier],
    };
    expect(page.groups[0]?.name).toBeUndefined();
    expect(page.search).toBeUndefined();
  });
});

describe("task group location", () => {
  it("round-trips a list page and a member page through the address bar", () => {
    const list = { ...defaultTaskGroupsLocation, state: "sealed" as const, page: 3 };
    expect(taskGroupsLocationHref(list)).toBe("/groups?state=sealed&page=3");
    expect(parseTaskGroupsLocation("?state=sealed&page=3")).toEqual(list);

    const member = { ...defaultTaskGroupsLocation, groupId, after: 50 };
    expect(taskGroupsLocationHref(member)).toBe(`/groups?group=${groupId}&after=50`);
    expect(parseTaskGroupsLocation(`?group=${groupId}&after=50`)).toEqual(member);
    expect(taskGroupsLocationHref(defaultTaskGroupsLocation)).toBe("/groups");
  });

  it("keeps the group list search in the q parameter of the list only", () => {
    const searched = { ...defaultTaskGroupsLocation, search: "nightly*" };
    expect(taskGroupsLocationHref(searched)).toBe("/groups?q=nightly*");
    expect(parseTaskGroupsLocation("?q=%20nightly*%20")).toEqual(searched);
    expect(parseTaskGroupsLocation("?q=%20%20").search).toBeNull();
    expect(parseTaskGroupsLocation(`?q=${"x".repeat(201)}`).search).toBeNull();
    expect(parseTaskGroupsLocation(`?q=${"x".repeat(200)}`).search).toBe("x".repeat(200));
    // The limit counts code points before the trim, and the trim removes only the characters
    // that PostgreSQL removes.
    const emoji = "\u{1F600}".repeat(101);
    expect(parseTaskGroupsLocation(`?q=${encodeURIComponent(emoji)}`).search).toBe(emoji);
    expect(
      parseTaskGroupsLocation(`?q=${encodeURIComponent(" ".repeat(200) + "x")}`).search,
    ).toBeNull();
    expect(parseTaskGroupsLocation("?q=%0Bimport%0C").search).toBe("import");
    expect(parseTaskGroupsLocation("?q=%C2%A0import").search).toBe("\u00a0import");
    expect(taskGroupsLocationHref({ ...searched, groupId, after: null })).toBe(
      `/groups?group=${groupId}`,
    );
  });

  it("drops a pending search when the address changes by Back, even to an entry with the same q", () => {
    // Two history entries share q=nightly: the list of all groups and the list of open groups.
    const all = parseTaskGroupsLocation("?q=nightly");
    const open = parseTaskGroupsLocation("?state=open&q=nightly");
    // The user is on the open list, types "pending", and goes Back before the search navigates.
    expect(searchDraftAfterNavigation("pending", null, all)).toBeNull();
    // Back from a search that the box made, to an entry with the same address, is not the box.
    const searched = parseTaskGroupsLocation("?state=open&q=pending");
    expect(searchDraftAfterNavigation("pending", null, searched)).toBeNull();
    // After its own navigation, the box keeps a draft that the user changed since.
    expect(
      searchDraftAfterNavigation("pending x", taskGroupsLocationHref(searched), searched),
    ).toBe("pending x");
    // It keeps the text as the user typed it, also a space at the end that the search does not use.
    expect(searchDraftAfterNavigation("pending ", taskGroupsLocationHref(searched), searched)).toBe(
      "pending ",
    );
    // A navigation to an address other than its own is not the box, so it drops the draft.
    expect(
      searchDraftAfterNavigation("pending x", taskGroupsLocationHref(searched), open),
    ).toBeNull();
  });

  it("shows 25 groups per page unless the address bar names another page size", () => {
    expect(defaultTaskGroupsLocation.pageSize).toBe(25);
    const larger = { ...defaultTaskGroupsLocation, pageSize: 50 as const };
    expect(taskGroupsLocationHref(larger)).toBe("/groups?pageSize=50");
    expect(parseTaskGroupsLocation("?pageSize=50")).toEqual(larger);
  });

  it("drops values that the procedures would refuse", () => {
    expect(parseTaskGroupsLocation("?state=stuck&page=0&pageSize=7&group=nope&after=-1")).toEqual(
      defaultTaskGroupsLocation,
    );
  });
});

describe("task group progress", () => {
  it("draws one section per counted outcome and leaves pending members unfilled", () => {
    const sections = taskGroupProgressSections(group().counts);
    expect(sections.map(({ outcome, percent }) => [outcome, percent])).toEqual([
      ["succeeded", 50],
      ["failed", 25],
    ]);
    expect(taskGroupProgressLabel(group().counts)).toBe("3 of 4 finished");
  });

  it("draws no section for a group with no member tasks", () => {
    const counts = { total: 0, succeeded: 0, failed: 0, canceled: 0, pending: 0 };
    expect(taskGroupProgressSections(counts)).toEqual([]);
    expect(taskGroupProgressLabel(counts)).toBe("No member tasks");
  });

  it("explains why a callback has no task", () => {
    const failed = group({ state: "finished", result: "failed" });
    expect(callbackPendingReason(group(), "onFinish")).toBe(
      "Runs when every member task is finished",
    );
    expect(callbackPendingReason(failed, "onSuccess")).toContain("did not succeed");
  });
});

/** The inner markup of each cell of one rendered table row. */
function cells(row: string): string[] {
  return [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((match) => match[1]!);
}

describe("task group pages", () => {
  it("lists each group with its progress and links to its detail", () => {
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "all",
          search: null,
          page: 1,
          pageSize: 50,
          hasMore: false,
          groups: [group()],
        },
        location: defaultTaskGroupsLocation,
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain(`/workhorse/groups?group=${groupId}`);
    expect(markup).toContain("3 of 4 finished");
    expect(markup).toContain("1 pending");
  });

  it("shows the name in a Name column, and a dash for a group without a name", () => {
    const named = "019a0000-0000-7000-8000-0000000000aa";
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "all",
          search: null,
          page: 1,
          pageSize: 50,
          hasMore: false,
          groups: [group({ id: named, name: "Nightly <import>" }), group()],
        },
        location: defaultTaskGroupsLocation,
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    const headers = [...markup.matchAll(/<th[^>]*>(.*?)<\/th>/gs)].map((match) =>
      match[1]!.replace(/<[^>]+>/g, ""),
    );
    expect(headers.slice(1, 4)).toEqual(["Group", "Name", "State"]);
    const rows = markup.split("<tr").slice(2);
    const [namedRow, unnamedRow] = rows.map(cells);
    expect(namedRow![1]).toContain(`title="${named}"`);
    // A group ID is a UUIDv7, so the two IDs share their first characters. The short ID is the
    // random end.
    expect(namedRow![1]).toContain(`>${named.slice(-8)}<`);
    expect(namedRow![2]).toContain('title="Nightly &lt;import&gt;"');
    expect(namedRow![2]).toContain(`/workhorse/groups?group=${named}`);
    expect(namedRow![2]).toContain(">Nightly &lt;import&gt;<");
    expect(unnamedRow![1]).toContain(`>${groupId.slice(-8)}<`);
    expect(unnamedRow![2]).toContain("—");
    expect(unnamedRow![2]).not.toContain("<a");
    expect(markup).toContain('aria-label="Search task groups"');
  });

  it("shows the search in its box and says when no group matches it", () => {
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "open",
          search: "nightly",
          page: 1,
          pageSize: 50,
          hasMore: false,
          groups: [],
        },
        location: { ...defaultTaskGroupsLocation, state: "open", search: "nightly" },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain('value="nightly"');
    expect(markup).not.toMatch(/maxlength=/i);
    expect(markup).toContain("No open task groups match the search.");
  });

  it("puts a pager and a page size selector above the list", () => {
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "all",
          search: null,
          page: 1,
          pageSize: 25,
          hasMore: true,
          groups: [group()],
        },
        location: defaultTaskGroupsLocation,
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain('aria-label="Task group pagination above table"');
    expect(markup).toContain('aria-label="Task group pagination below table"');
    expect(markup).toContain('aria-label="Task groups per page"');
    expect(markup.indexOf("above table")).toBeLessThan(markup.indexOf("<table"));
  });

  it("shows the result of a finished group without a separate finished badge", () => {
    const finished = group({
      state: "finished",
      result: "succeeded",
      finishedAt: "2026-10-11T10:02:00.000Z",
      counts: { total: 4, succeeded: 4, failed: 0, canceled: 0, pending: 0 },
    });
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "all",
          search: null,
          page: 1,
          pageSize: 25,
          hasMore: false,
          groups: [finished],
        },
        location: defaultTaskGroupsLocation,
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toMatch(/>succeeded<\/span>/);
    expect(markup).not.toMatch(/>finished<\/span>/);
  });

  it("shows one badge for a canceled group instead of failed and canceled", () => {
    const canceledAt = "2026-10-11T10:02:00.000Z";
    expect(
      taskGroupStateBadge(group({ state: "finished", result: "failed", canceledAt })).label,
    ).toBe("canceled");
    expect(taskGroupStateBadge(group({ state: "sealed", canceledAt })).label).toBe("canceling");
    expect(taskGroupStateBadge(group({ state: "finished", result: "failed" })).label).toBe(
      "failed",
    );
    expect(taskGroupStateBadge(group({ state: "open" })).label).toBe("open");
  });

  it("gives each group a row menu that offers the cancel only where it can succeed", () => {
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "all",
          search: null,
          page: 1,
          pageSize: 25,
          hasMore: false,
          groups: [group()],
        },
        location: defaultTaskGroupsLocation,
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain(`aria-label="Actions for task group ${groupId}"`);
    const finished = group({ state: "finished", result: "succeeded" });
    expect(taskGroupCancelUnavailable(finished, true)).toBe("This group is finished.");
    expect(taskGroupCancelUnavailable(group(), false)).toBe(
      "This dashboard cannot cancel task groups.",
    );
    expect(taskGroupCancelUnavailable(group(), null)).toContain("Checking");
    expect(taskGroupCancelUnavailable(group(), true)).toBeNull();
  });

  it("stops the pager at the last page the list reads", () => {
    const markup = render(
      createElement(TaskGroupsList, {
        data: {
          state: "all",
          search: null,
          page: 100,
          pageSize: 50,
          hasMore: true,
          groups: [group()],
        },
        location: { ...defaultTaskGroupsLocation, page: 100 },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain("Page 100 is the last page the list reads.");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Next page/s);
  });

  it("shows members, callbacks, events, and a cancel action on an unfinished group", () => {
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail(),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain(`/workhorse/tasks?task=${memberId}`);
    expect(markup).toContain("import.row");
    expect(markup).toContain("onFailure");
    expect(markup).toContain("sealed");
    expect(markup).toContain("Cancel group");
  });

  it("labels a named group as a task group and shows its name and full ID", () => {
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail({ group: group({ name: "Nightly <import>" }) }),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toMatch(/<p[^>]*>Task group<\/p>/);
    expect(markup).toMatch(
      /<h1[^>]*title="Nightly &lt;import&gt;"[^>]*>Nightly &lt;import&gt;<\/h1>/,
    );
    expect(markup).toContain(groupId);
  });

  it("titles a group without a name as a task group", () => {
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail(),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toMatch(/<h1[^>]*>Task group<\/h1>/);
    expect(markup).not.toMatch(/<p[^>]*>Task group<\/p>/);
  });

  it("offers no cancel where the dashboard cannot cancel", () => {
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail({ canCancel: false }),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).not.toContain("Cancel group");
    expect(markup).toContain("This dashboard cannot cancel task groups.");
  });

  it("links an enqueued callback task and offers no cancel on a finished group", () => {
    const finished = group({
      state: "finished",
      result: "failed",
      finishedAt: "2026-10-11T10:02:00.000Z",
      counts: { total: 4, succeeded: 3, failed: 1, canceled: 0, pending: 0 },
      callbacks: [
        { kind: "onFinish", taskId: callbackId },
        { kind: "onSuccess", taskId: null },
      ],
    });
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail({ group: finished, nextAfter: null }),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain(`/workhorse/task?id=${callbackId}`);
    expect(markup).toContain("Not enqueued, because a member task did not succeed");
    expect(markup).not.toContain("Cancel group");
  });
  it("shows a callback that failed to enqueue, and no failure for a callback the result skips", () => {
    const failedAt = "2026-10-11T10:02:00.000Z";
    const finished = group({
      state: "finished",
      result: "succeeded",
      finishedAt: failedAt,
      counts: { total: 4, succeeded: 4, failed: 0, canceled: 0, pending: 0 },
      callbacks: [
        {
          kind: "onFinish",
          taskId: null,
          failure: {
            code: "0A000",
            message: 'queue "<imports>" is in the fast tier',
            failedAt,
          },
        },
        { kind: "onSuccess", taskId: callbackId },
        { kind: "onFailure", taskId: null },
      ],
    });
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail({ group: finished, nextAfter: null }),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    const summary = callbackFailureSummary({ code: "0A000", message: "", failedAt });
    expect(summary).toBe(
      `Not enqueued. The enqueue failed at ${formatExact(failedAt)}, and Workhorse does not try it again.`,
    );
    expect(markup).toContain(summary);
    expect(markup).toContain("0A000</code>");
    // The page writes the stored message as escaped text.
    expect(markup).toContain("queue &quot;&lt;imports&gt;&quot; is in the fast tier");
    expect(markup).not.toContain("<imports>");
    expect(markup).toContain(`/workhorse/task?id=${callbackId}`);
    // The result selects no onFailure callback, so it has no failure.
    expect(markup).toContain("Not enqueued, because every member task succeeded");
    expect(markup.match(/Not enqueued\. The enqueue failed/g)).toHaveLength(1);
  });

  it("shows no failure for a callback read from a schema below version 97", () => {
    // A schema below version 97 returns no failure key, so the page gives the general reason.
    const finished = group({
      state: "finished",
      result: "succeeded",
      finishedAt: "2026-10-11T10:02:00.000Z",
      counts: { total: 4, succeeded: 4, failed: 0, canceled: 0, pending: 0 },
      callbacks: [{ kind: "onFinish", taskId: null }],
    });
    const markup = render(
      createElement(TaskGroupDetailView, {
        data: detail({ group: finished, nextAfter: null }),
        location: { ...defaultTaskGroupsLocation, groupId },
        navigation,
        navigate: () => undefined,
        auditActor: "operator",
        reload: async () => undefined,
      }),
    );
    expect(markup).toContain("Not enqueued. The group events tell why.");
    expect(markup).not.toContain("The enqueue failed");
  });

  it("does not restart an in-flight cancel capability probe when the list refreshes with the same group", async () => {
    let finish!: (value: DashboardTaskGroupDetail) => void;
    const taskGroupDetail = vi.fn<DashboardClient["taskGroupDetail"]>(
      () =>
        new Promise<DashboardTaskGroupDetail>((resolve) => {
          finish = resolve;
        }),
    );
    const client = { taskGroupDetail };
    const probe = createTaskGroupCancelProbe();
    const updates: Array<boolean | null> = [];
    const onChange = (value: boolean | null) => updates.push(value);

    expect(probe.sync(client, groupId, { refresh: 1 }, onChange)).toBeNull();
    expect(probe.sync(client, groupId, { refresh: 2 }, onChange)).toBeNull();
    expect(taskGroupDetail).toHaveBeenCalledOnce();

    finish(detail({ canCancel: true }));
    await Promise.resolve();
    expect(updates).toEqual([true]);
    expect(probe.sync(client, groupId, { refresh: 3 }, onChange)).toBe(true);
    expect(taskGroupDetail).toHaveBeenCalledOnce();
  });

  it("retries a failed cancel capability probe on the next list refresh and resets on client swap", async () => {
    const taskGroupDetail = vi
      .fn<DashboardClient["taskGroupDetail"]>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(detail({ canCancel: true }));
    const clientA = { taskGroupDetail };
    const probe = createTaskGroupCancelProbe();
    const updates: Array<boolean | null> = [];
    const onChange = (value: boolean | null) => updates.push(value);

    const firstAttempt = { refresh: 1 };
    expect(probe.sync(clientA, groupId, firstAttempt, onChange)).toBeNull();
    await Promise.resolve();
    await Promise.resolve();
    expect(updates).toEqual([false]);
    expect(probe.sync(clientA, groupId, firstAttempt, onChange)).toBe(false);
    expect(taskGroupDetail).toHaveBeenCalledOnce();

    // A later list refresh retries the failed probe and caches the confirmed result.
    expect(probe.sync(clientA, groupId, { refresh: 2 }, onChange)).toBeNull();
    await Promise.resolve();
    expect(updates).toEqual([false, true]);
    expect(taskGroupDetail).toHaveBeenCalledTimes(2);

    // Swapping clients clears the cached capability.
    const clientBDetail = vi
      .fn<DashboardClient["taskGroupDetail"]>()
      .mockResolvedValueOnce(detail({ canCancel: false }));
    expect(probe.sync({ taskGroupDetail: clientBDetail }, groupId, { refresh: 3 }, onChange)).toBe(
      null,
    );
    await Promise.resolve();
    expect(updates).toEqual([false, true, false]);
  });
});
