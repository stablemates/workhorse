import { createContext, lazy, useContext } from "react";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type {
  DashboardCronPage,
  DashboardEventsPage,
  DashboardQueuesPage,
  DashboardSystemPage,
  DashboardSystemWindow,
  DashboardTaskFilter,
  DashboardTasksPage,
  DashboardTasksCursorPage,
  DashboardWorkersPage,
  DashboardSettingsPage,
  DashboardTaskGroupDetail,
  DashboardTaskDetail,
  DashboardTaskGroupsPage,
} from "@stablemates/workhorse-dashboard-server/wire";
import { readStoredValue } from "./browser-storage.js";
import { formatCount } from "./count-format.js";
import {
  ArrowCounterClockwise,
  CheckCircle,
  Clock,
  ListDashes,
  ListChecks,
  PlayCircle,
  Prohibit,
  UserFocus,
  WarningCircle,
  XCircle,
} from "@phosphor-icons/react";
import { dashboardTaskFilters } from "@stablemates/workhorse-dashboard-server/wire";
import { parseEventsLocation, type EventsLocationState } from "./events-location.js";
import { parseTaskLocation, taskLocationHref, type TaskLocationState } from "./task-location.js";
import { parseTaskGroupsLocation, type TaskGroupsLocationState } from "./task-groups-location.js";

export const DashboardClientContext = createContext<DashboardClient | null>(null);
export function useDashboardClient(): DashboardClient {
  const client = useContext(DashboardClientContext);
  if (!client) throw new Error("Dashboard must receive a client");
  return client;
}
export type ActivityPeriod = "15m" | "1h" | "6h" | "24h" | "7d";
export const activityPeriods: ActivityPeriod[] = ["15m", "1h", "6h", "24h", "7d"];
export const systemWindows: DashboardSystemWindow[] = ["15m", "1h", "24h"];
export const systemWindowStorageKey = "workhorse-system-window";
export // Demo defaults, make configurable later.
const systemOldestReadyWarningMs = 60_000;
export const systemErrorRateWarning = 0.05;
export const systemErrorRateCaution = 0.01;
export interface SystemOutcomeChartPoint {
  bucket: string;
  enqueued: number;
  succeeded: number;
  failed: number;
  retry: number;
  leaseExpired: number;
  canceled: number;
}
export const SystemOutcomeChart = lazy(async () => {
  const {
    Bar,
    CartesianGrid,
    ComposedChart,
    Legend,
    Line,
    ResponsiveContainer,
    Tooltip: RechartsTooltip,
    XAxis,
    YAxis,
  } = await import("recharts");

  return {
    default: ({ data }: { data: SystemOutcomeChartPoint[] }) => (
      <ResponsiveContainer width="100%" height="100%">
        {/* Every refresh hands this chart a new series, and an animated redraw would replay the
            bars from zero each time. The operator is watching a number change, not a reveal. */}
        <ComposedChart data={data} margin={{ top: 12, right: 12, bottom: 0, left: -12 }}>
          <CartesianGrid stroke="var(--mantine-color-default-border)" strokeDasharray="3 3" />
          <XAxis
            dataKey="bucket"
            minTickGap={36}
            tick={{ fontSize: 11, fill: "var(--mantine-color-dimmed)" }}
            tickLine={false}
          />
          <YAxis
            allowDecimals={false}
            width={46}
            tickFormatter={formatCount}
            tick={{ fontSize: 11, fill: "var(--mantine-color-dimmed)" }}
            tickLine={false}
          />
          <RechartsTooltip
            formatter={(value) => (typeof value === "number" ? formatCount(value) : value)}
          />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          <Bar
            dataKey="succeeded"
            stackId="outcomes"
            fill="var(--mantine-color-teal-6)"
            isAnimationActive={false}
          />
          <Bar
            dataKey="failed"
            stackId="outcomes"
            fill="var(--mantine-color-red-6)"
            isAnimationActive={false}
          />
          <Bar
            dataKey="retry"
            stackId="outcomes"
            fill="var(--mantine-color-orange-6)"
            isAnimationActive={false}
          />
          <Bar
            dataKey="leaseExpired"
            stackId="outcomes"
            fill="var(--mantine-color-grape-6)"
            isAnimationActive={false}
          />
          {/* Cancellation is deliberate operator action, so it never joins the failure series. */}
          <Bar
            dataKey="canceled"
            stackId="outcomes"
            fill="var(--mantine-color-gray-6)"
            isAnimationActive={false}
          />
          <Line
            dataKey="enqueued"
            type="monotone"
            stroke="var(--mantine-color-blue-7)"
            strokeWidth={2}
            dot={false}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    ),
  };
});
export function readStoredSystemWindow(): DashboardSystemWindow {
  const stored = readStoredValue(systemWindowStorageKey) as DashboardSystemWindow | null;
  return stored && systemWindows.includes(stored) ? stored : "1h";
}
export type ActivityGroupBy = "queue" | "worker" | "task" | "status";
export const activityGroupings: Array<{ value: ActivityGroupBy; label: string }> = [
  { value: "queue", label: "Queue" },
  { value: "worker", label: "Worker" },
  { value: "task", label: "Task" },
  { value: "status", label: "Status" },
];
export const activitySeriesColors = [
  "#4fa9e8",
  "#ff9a5c",
  "#45d18e",
  "#b183f0",
  "#f5c242",
  "#2fd3c4",
  "#f57bae",
  "#8199f2",
  "#a6d147",
  "#f57676",
];
export type PageRoute =
  | "/tasks"
  | "/task"
  | "/events"
  | "/groups"
  | "/cron"
  | "/queues"
  | "/system"
  | "/workers"
  | "/settings";
export type DemoTaskKind =
  | "success"
  | "retry"
  | "durable"
  | "timer"
  | "failure"
  | "idempotent"
  | "long-running"
  | "redrive"
  | "feature";
export type DurableDemoScenario =
  | "order-fulfillment"
  | "customer-onboarding"
  | "report-publication";
export type PageData =
  | { route: "/tasks"; value: DashboardTasksPage | DashboardTasksCursorPage }
  | { route: "/task"; value: DashboardTaskDetail }
  | { route: "/events"; value: DashboardEventsPage }
  | { route: "/groups"; value: TaskGroupsPageData }
  | { route: "/cron"; value: DashboardCronPage }
  | { route: "/queues"; value: DashboardQueuesPage }
  | { route: "/system"; value: DashboardSystemPage }
  | { route: "/workers"; value: DashboardWorkersPage }
  | { route: "/settings"; value: DashboardSettingsPage };
/** The task groups page shows the group list or the detail of one group. */
export type TaskGroupsPageData =
  | { kind: "list"; list: DashboardTaskGroupsPage }
  | { kind: "detail"; detail: DashboardTaskGroupDetail };
/**
 * What the page area shows.
 *
 * `stale` keeps the page after a refresh failed for the data on screen. `refreshedAt` is the time
 * of the last load that succeeded for that data, so the page can say how old the data is.
 * `error.route` is the route whose load failed, which the error screen is about.
 */
export type LoadState =
  | { status: "loading"; data: PageData | null; error: null }
  | { status: "ready"; data: PageData; error: null }
  | { status: "stale"; data: PageData; error: string; refreshedAt: string }
  | { status: "error"; data: PageData | null; error: string; route: PageRoute };
const pageRoutes = new Set<PageRoute>([
  "/tasks",
  "/events",
  "/groups",
  "/cron",
  "/queues",
  "/system",
  "/workers",
  "/settings",
]);
const taskFilterPresentation: Record<
  DashboardTaskFilter,
  {
    label: string;
    icon: typeof ListChecks;
  }
> = {
  all: { label: "All tasks", icon: ListChecks },
  blocked: { label: "Blocked", icon: WarningCircle },
  waiting: { label: "Waiting", icon: UserFocus },
  scheduled: { label: "Scheduled", icon: Clock },
  retried: { label: "Retried", icon: ArrowCounterClockwise },
  queued: { label: "Queued", icon: ListDashes },
  running: { label: "Running", icon: PlayCircle },
  completed: { label: "Completed", icon: CheckCircle },
  discarded: { label: "Discarded", icon: XCircle },
  // Cancellation is a distinct terminal state, never folded into discarded work.
  canceled: { label: "Canceled", icon: Prohibit },
};
export const taskFilters = dashboardTaskFilters.map((value) => ({
  value,
  label: taskFilterPresentation[value].label,
  icon: taskFilterPresentation[value].icon,
}));
export const blockedTaskDescription =
  "Blocked tasks are held until their dependencies or child tasks reach the required outcomes. They are not waiting for an operator decision.";
/** Header badge color for the deployment environment label. */
export function environmentColor(environment: string): string {
  const normalized = environment.toLowerCase();
  if (normalized.startsWith("prod")) return "red";
  if (normalized.startsWith("stag")) return "orange";
  if (normalized.startsWith("test") || normalized === "ci") return "grape";
  return "blue";
}
export function normalizeBasePath(basePath: string): string {
  const normalized = `/${basePath}`.replaceAll(/\/+/g, "/").replace(/\/$/, "");
  return normalized === "/" ? "" : normalized;
}
export function mountedHref(basePath: string, href: string): string {
  return `${basePath}${href}` || "/";
}
const taskIdentity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The route and query string of the task page of one task.
 *
 * The task is a query parameter, not a path segment, because the document loads its assets from
 * paths relative to the route. A second path segment would move them.
 */
export function taskPageHref(taskId: string): string {
  return `/task?${new URLSearchParams({ id: taskId }).toString()}`;
}

/** The task that the task page shows, or null when the location names no valid task. */
export function parseTaskPageLocation(pathname: string, search: string): string | null {
  if (pathname !== "/task") return null;
  const id = new URLSearchParams(search).get("id")?.trim() ?? "";
  return taskIdentity.test(id) ? id.toLowerCase() : null;
}

export function readLocation(basePath = ""): {
  route: PageRoute;
  /** The task of the task page. It is null on every other route. */
  taskPageId: string | null;
  events: EventsLocationState;
  groups: TaskGroupsLocationState;
} & TaskLocationState {
  const rawPathname =
    basePath && window.location.pathname.startsWith(`${basePath}/`)
      ? window.location.pathname.slice(basePath.length)
      : window.location.pathname === basePath
        ? "/tasks"
        : window.location.pathname;
  const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, "") || "/" : rawPathname;
  const taskPageId = parseTaskPageLocation(pathname, window.location.search);
  // The task page keeps its route with an id that is not valid, so the page can say so. A
  // fallback to the task list would show the list under an address that names a task.
  const route: PageRoute =
    pathname === "/task"
      ? "/task"
      : pageRoutes.has(pathname as PageRoute)
        ? (pathname as PageRoute)
        : "/tasks";
  const storedPeriod = readStoredValue("workhorse-activity-period") as ActivityPeriod | null;
  const storedGroup = readStoredValue("workhorse-activity-group") as ActivityGroupBy | null;
  return {
    route,
    taskPageId,
    events: parseEventsLocation(window.location.search),
    groups: parseTaskGroupsLocation(route === "/groups" ? window.location.search : ""),
    ...parseTaskLocation(
      route === "/events" || route === "/groups" || route === "/task" ? "" : window.location.search,
      {
        period: storedPeriod && activityPeriods.includes(storedPeriod) ? storedPeriod : "1h",
        group:
          storedGroup && activityGroupings.some(({ value }) => value === storedGroup)
            ? storedGroup
            : "task",
      },
    ),
  };
}
export function taskHref(state: TaskLocationState): string {
  return taskLocationHref(state);
}
