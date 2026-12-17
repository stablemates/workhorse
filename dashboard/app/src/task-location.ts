import {
  dashboardPageMax,
  dashboardTaskPriorityMax,
  dashboardTaskPriorityMin,
  dashboardTaskFilters,
  dashboardTaskSorts,
  type DashboardTaskFilter,
  type DashboardTaskSort,
  type DashboardTaskCursor,
} from "@stablemates/workhorse-dashboard-server/wire";

export const taskPageSizes = [25, 50, 100] as const;
export type TaskPageSize = (typeof taskPageSizes)[number];
export type TaskActivityPeriod = "15m" | "1h" | "6h" | "24h" | "7d";
export type TaskActivityGroup = "queue" | "worker" | "task" | "status";

export interface TaskLocationState {
  filter: DashboardTaskFilter;
  queue: string | null;
  worker: string | null;
  taskType: string | null;
  sort: DashboardTaskSort;
  tags: string[];
  search: string | null;
  page: number;
  cursor?: DashboardTaskCursor | null;
  direction?: "next" | "previous";
  pageSize: TaskPageSize;
  period: TaskActivityPeriod;
  group: TaskActivityGroup;
  /**
   * The task whose detail drawer is open, so an opened drawer is part of the shareable URL.
   *
   * It is deliberately separate from the listing parameters: the drawer is a view onto one task,
   * not a narrowing of the list, so copying the URL restores both the same list and the same
   * open task, and closing the drawer leaves every filter and the page number untouched.
   */
  taskId: string | null;
}

const filters = new Set<DashboardTaskFilter>(dashboardTaskFilters);
const sorts = new Set<DashboardTaskSort>(dashboardTaskSorts);

function optionalValue(parameters: URLSearchParams, key: string): string | null {
  return parameters.get(key)?.trim() || null;
}

const taskCursorVersion = "v1";

function validTaskCursor(candidate: unknown): candidate is DashboardTaskCursor {
  if (!candidate || typeof candidate !== "object") return false;
  const cursor = candidate as Partial<DashboardTaskCursor>;
  return (
    typeof cursor.id === "string" &&
    /^[0-9a-f-]{36}$/i.test(cursor.id) &&
    typeof cursor.updatedAt === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.updatedAt) &&
    Number.isFinite(Date.parse(cursor.updatedAt)) &&
    typeof cursor.priority === "number" &&
    Number.isInteger(cursor.priority) &&
    cursor.priority >= dashboardTaskPriorityMin &&
    cursor.priority <= dashboardTaskPriorityMax
  );
}

/** The location owns the cursor representation; callers only carry the returned token. */
function encodeTaskCursor(cursor: DashboardTaskCursor): string {
  const payload = btoa(JSON.stringify([cursor.id, cursor.updatedAt, cursor.priority]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return `${taskCursorVersion}.${payload}`;
}

function decodeTaskCursor(encoded: string): DashboardTaskCursor | null {
  try {
    if (encoded.startsWith(`${taskCursorVersion}.`)) {
      const payload = encoded.slice(taskCursorVersion.length + 1);
      if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null;
      const base64 = payload.replaceAll("-", "+").replaceAll("_", "/");
      const decoded = JSON.parse(
        atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
      ) as unknown;
      if (!Array.isArray(decoded) || decoded.length !== 3) return null;
      const candidate = { id: decoded[0], updatedAt: decoded[1], priority: decoded[2] };
      return validTaskCursor(candidate) ? candidate : null;
    }

    // URLs generated before SM-728 exposed the cursor as JSON. Keep them usable as bookmarks.
    const candidate = JSON.parse(encoded) as unknown;
    return validTaskCursor(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * How a change of the open task should enter browser history.
 *
 * Opening the drawer from a closed list is the one step an operator expects Back to undo, so it
 * pushes. Clicking from one task to the next is a swap inside the panel that is already open, and
 * closing is a dismissal, so both replace: otherwise Back would walk the operator through every
 * task they glanced at, and Forward would re-open a panel they deliberately dismissed.
 */
export type TaskDetailNavigation = "push" | "replace";

export function taskDetailNavigation(
  previousTaskId: string | null,
  nextTaskId: string | null,
): TaskDetailNavigation {
  return previousTaskId === null && nextTaskId !== null ? "push" : "replace";
}

export function parseTaskLocation(
  search: string | URLSearchParams,
  defaults: { period?: TaskActivityPeriod; group?: TaskActivityGroup } = {},
): TaskLocationState {
  const parameters =
    typeof search === "string"
      ? new URLSearchParams(search.startsWith("?") ? search.slice(1) : search)
      : search;
  const requestedFilter = optionalValue(parameters, "filter") as DashboardTaskFilter | null;
  const requestedPage = Number(parameters.get("page") ?? "1");
  const requestedPageSize = Number(parameters.get("per") ?? "50");
  const requestedPeriod = optionalValue(parameters, "period") as TaskActivityPeriod | null;
  const requestedGroup = optionalValue(parameters, "group") as TaskActivityGroup | null;
  const requestedSort = optionalValue(parameters, "sort") as DashboardTaskSort | null;
  const tags = (parameters.get("tags") ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(
      (tag, index, values) => tag.length > 0 && tag.length <= 100 && values.indexOf(tag) === index,
    )
    .slice(0, 20);
  const requestedTaskId = optionalValue(parameters, "task");

  const encoded = optionalValue(parameters, "cursor");
  const cursor = encoded && encoded.length <= 500 ? decodeTaskCursor(encoded) : null;
  return {
    ...(cursor
      ? {
          cursor,
          direction:
            parameters.get("direction") === "previous" ? ("previous" as const) : ("next" as const),
        }
      : {}),
    filter: requestedFilter && filters.has(requestedFilter) ? requestedFilter : "all",
    queue: optionalValue(parameters, "queue"),
    worker: optionalValue(parameters, "worker"),
    taskType: optionalValue(parameters, "type"),
    sort: requestedSort && sorts.has(requestedSort) ? requestedSort : "updated",
    tags,
    search: optionalValue(parameters, "q"),
    // A hand-edited or truncated id is answered by the drawer's own load error, but an
    // unbounded value would be carried into every link this dashboard builds.
    taskId: requestedTaskId && requestedTaskId.length <= 200 ? requestedTaskId : null,
    page:
      Number.isInteger(requestedPage) && requestedPage > 0
        ? Math.min(requestedPage, dashboardPageMax)
        : 1,
    pageSize: taskPageSizes.includes(requestedPageSize as TaskPageSize)
      ? (requestedPageSize as TaskPageSize)
      : 50,
    period: ["15m", "1h", "6h", "24h", "7d"].includes(requestedPeriod ?? "")
      ? requestedPeriod!
      : (defaults.period ?? "1h"),
    group: ["queue", "worker", "task", "status"].includes(requestedGroup ?? "")
      ? requestedGroup!
      : (defaults.group ?? "task"),
  };
}

export function taskLocationHref(state: TaskLocationState): string {
  const parameters = new URLSearchParams();
  if (state.filter !== "all") parameters.set("filter", state.filter);
  if (state.tags.length > 0) parameters.set("tags", state.tags.join(","));
  if (state.search) parameters.set("q", state.search);
  if (state.queue) parameters.set("queue", state.queue);
  if (state.worker) parameters.set("worker", state.worker);
  if (state.taskType) parameters.set("type", state.taskType);
  if (state.sort !== "updated") parameters.set("sort", state.sort);
  if (state.cursor) {
    parameters.set("cursor", encodeTaskCursor(state.cursor));
    if (state.direction === "previous") parameters.set("direction", "previous");
  }
  const page = Math.min(state.page, dashboardPageMax);
  if (page > 1) parameters.set("page", String(page));
  if (state.pageSize !== 50) parameters.set("per", String(state.pageSize));
  if (state.period !== "1h") parameters.set("period", state.period);
  if (state.group !== "task") parameters.set("group", state.group);
  if (state.taskId) parameters.set("task", state.taskId);
  const query = parameters.toString();
  return query ? `/tasks?${query}` : "/tasks";
}

/**
 * Everything the task listing request depends on, as one comparable string.
 *
 * Opening, switching, and closing the drawer all rewrite the URL, and the list behind the panel
 * must not refetch or flash a loader for any of them. Deriving the fetch from this key rather
 * than from the location object states exactly which parameters are a different list, and leaves
 * the drawer id, the chart period, and the chart grouping out of it.
 */
export function taskListingKey(state: TaskLocationState): string {
  return JSON.stringify([
    state.filter,
    state.queue,
    state.worker,
    state.taskType,
    state.tags,
    state.search,
    state.sort,
    state.page,
    state.pageSize,
    state.cursor ?? null,
    state.direction ?? "next",
  ]);
}

/** Sidebar selection starts a fresh list; history restoration still uses the original URL. */
export function taskFilterHref(state: TaskLocationState, filter: DashboardTaskFilter): string {
  return taskLocationHref({
    ...state,
    filter,
    page: 1,
    cursor: null,
    direction: "next",
    taskId: null,
  });
}

/**
 * Whether the listing is held at a page other than the newest one.
 *
 * A cursor anchors the list to one row and a page number anchors it to an offset. Either way the
 * operator asked for a page that stops following new work, which is what enables the control that
 * returns to the newest page and what tells auto refresh to stand still.
 */
export function taskListingPinned(state: TaskLocationState): boolean {
  return Boolean(state.cursor) || state.page > 1;
}

/**
 * The same listing, released from whatever page it was pinned to.
 *
 * Every filter, the sort, the page size, the chart settings, and the open drawer survive, because
 * returning to the newest tasks is a move within the list the operator is already reading.
 */
export function taskListingHeadHref(state: TaskLocationState): string {
  return taskLocationHref({ ...state, page: 1, cursor: null, direction: "next" });
}

/**
 * Whether the answer to a listing request proves the cursor it was sent with is spent.
 *
 * A cursor page that reports no previous cursor is the first page, so its anchor selects nothing
 * the list is not already showing. The judgement pairs one request with its own answer: the page
 * on screen while a pager click is in flight is the page the operator just left, and it would
 * report exactly this while the new cursor sits in the URL, undoing the click.
 */
export function taskCursorSpent(
  requested: TaskLocationState,
  page: { previousCursor?: DashboardTaskCursor | null },
): boolean {
  return Boolean(requested.cursor) && page.previousCursor === null;
}
