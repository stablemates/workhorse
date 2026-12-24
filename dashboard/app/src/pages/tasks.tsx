import { useTaskActions } from "../task-actions.js";
import { readTaskChartVisibility, saveTaskChartVisibility } from "../task-view-preferences.js";
import {
  dashboardRedriveBatchDefault,
  type DashboardDemoFeature,
  type DashboardRedriveCursor,
  type DashboardTasksPage,
  type DashboardTasksCursorPage,
} from "@stablemates/workhorse-dashboard-server/wire";
import {
  taskListingHeadHref,
  taskListingPinned,
  taskPageSizes,
  type TaskLocationState,
  type TaskPageSize,
} from "../task-location.js";
import { type RunNowFeedback } from "../run-now.js";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useConfirmationActivity } from "../dropdown-activity.js";
import {
  dashboardDemoFeatureExamples,
  describeRedriveSelection,
  redriveAtLeastOnceWarning,
} from "../presentation.js";
import { notifyFailure, notifyRedriveBatch } from "../notifications.js";
import {
  Box,
  Button,
  Center,
  Code,
  Divider,
  Group,
  Loader,
  Modal,
  Pagination,
  Paper,
  ScrollArea,
  Stack,
  Table,
  Text,
  VisuallyHidden,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { Menu, Select } from "../dropdown-activity.js";
import {
  ArrowCounterClockwise,
  ChartBar,
  CheckCircle,
  Clock,
  Lightning,
  ListChecks,
  PlayCircle,
  XCircle,
} from "@phosphor-icons/react";
import { DemoTaskKind, DurableDemoScenario, taskHref, useDashboardClient } from "../core.js";
import { TaskListingFilters, TaskSortSelect } from "../components/task-list.js";
import { FilterValuesIgnoredNotice, useTaskFacets } from "../components/facet-select.js";
import {
  appliedFilterValues,
  filterValuesIgnored,
  listingMatchesSelection,
} from "../filter-values.js";
import { TaskListRow } from "../components/task-row.js";
import { currentTimeZoneValue, subscribeTimeZone } from "../preferences.js";
import { formatCount } from "../count-format.js";
import { randomUuid } from "../random-uuid.js";

const TasksActivityChart = lazy(() => import("../charts/activity.js"));

export interface DemoTaskOptions {
  scenario?: DurableDemoScenario;
  feature?: DashboardDemoFeature;
  enqueueFetch?: (request: Request) => Promise<Response>;
}
// Opening a menu updates the shell's refresh state, but does not change this listing.
export const TasksPage = memo(function TasksPage({
  data,
  navigate,
  runDemoTask,
  runningDemoTask,
  inspectTask,
  taskEventsHref,
  replace,
  taskLocation,
  runTaskNow,
  auditActor,
  reload,
  activityPollTick,
}: {
  data: DashboardTasksPage | DashboardTasksCursorPage;
  navigate: (href: string) => void;
  replace: (href: string) => void;
  taskLocation: TaskLocationState;
  runDemoTask: ((kind: DemoTaskKind, options?: DemoTaskOptions) => Promise<void>) | null;
  runningDemoTask: DemoTaskKind | null;
  inspectTask: (id: string) => void;
  taskEventsHref: (id: string) => string;
  /**
   * Release one scheduled task, or null when the host cannot. Null is passed through to the menu
   * as a stated reason rather than removing the item.
   */
  runTaskNow: ((id: string) => Promise<RunNowFeedback>) | null;
  auditActor: string;
  reload: () => Promise<void>;
  activityPollTick: number;
}) {
  const client = useDashboardClient();
  const compact = useMediaQuery("(max-width: 48em)");
  const [chartVisible, setChartVisible] = useState(readTaskChartVisibility);
  const timeZone = useSyncExternalStore(
    subscribeTimeZone,
    currentTimeZoneValue,
    currentTimeZoneValue,
  );
  // Rows read one instant rather than the clock, so the whole page agrees on how old its work is.
  const shownAt = Date.now();
  const [searchDraft, setSearchDraft] = useState<string | null>(null);
  // A filtered redrive walks a backlog one page at a time. The cursor is what the previous page
  // reported, so confirming again continues rather than redriving the same page a second time.
  const [redrivingSelection, setRedrivingSelection] = useState<{
    selection: ReturnType<typeof describeRedriveSelection>;
    cursor: DashboardRedriveCursor | null;
    redriven: number;
    running: boolean;
  } | null>(null);
  const redriveSelectionInFlight = useRef(false);
  useConfirmationActivity(redrivingSelection !== null);
  const searchInput = searchDraft ?? taskLocation.search ?? "";
  const taskFacets = useTaskFacets();
  const locationState: TaskLocationState = taskLocation;
  const updateLocation = useCallback(
    (updates: Partial<TaskLocationState>, useReplace = false) => {
      const href = taskHref({
        ...locationState,
        page: 1,
        cursor: null,
        direction: "next",
        ...updates,
      });
      if (useReplace) replace(href);
      else navigate(href);
    },
    [locationState, navigate, replace],
  );
  useEffect(() => {
    setSearchDraft((current) => {
      if (current === null) return null;
      return (current.trim() || null) === taskLocation.search ? current : null;
    });
  }, [taskLocation.search]);
  useEffect(() => {
    if (searchDraft === null) return;
    const timer = setTimeout(() => {
      const search = searchDraft.trim() || null;
      if (search !== taskLocation.search) updateLocation({ search }, true);
      if (searchDraft === (search ?? "")) setSearchDraft(null);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchDraft, taskLocation.search, updateLocation]);
  const taskActions = useTaskActions({
    canCompleteHumanWait: data.canCompleteHumanWait,
    inspectTask,
    runTaskNow,
    auditActor,
    reload,
    updateLocation,
  });
  const {
    runRowAction,
    completingHumanWaitTaskId,
    redrivingTaskId,
    runningNowTaskId,
    cancelingTaskId,
  } = taskActions;
  const redriveSelection = describeRedriveSelection({
    ...data,
    ...appliedFilterValues(data),
    current: listingMatchesSelection(locationState, data),
  });
  /**
   * Redrive one bounded page of the dead letters this listing selects.
   *
   * The page the server reports carries where the next one starts, so confirming again continues
   * through the backlog. A request that failed keeps the cursor it started from, because whatever
   * it did or did not redrive, the page it was asked for is still the page to ask for next.
   */
  const redriveSelected = async () => {
    if (
      !client.redriveDeadLetters ||
      redrivingSelection === null ||
      redriveSelectionInFlight.current
    )
      return;
    const { selection, cursor, redriven } = redrivingSelection;
    redriveSelectionInFlight.current = true;
    setRedrivingSelection({ selection, cursor, redriven, running: true });
    try {
      const batch = await client.redriveDeadLetters({
        queue: selection.queue,
        taskType: selection.taskType,
        tags: selection.tags,
        limit: dashboardRedriveBatchDefault,
        cursor,
        audit: {
          actor: auditActor,
          reason: `Redrive ${selection.selected} from the task list`,
          requestId: randomUuid(),
        },
      });
      notifyRedriveBatch({ results: batch.results, moreRemain: batch.nextCursor !== null });
      const total = redriven + batch.results.filter((one) => one.status === "redriven").length;
      if (batch.nextCursor === null) setRedrivingSelection(null);
      else
        setRedrivingSelection({
          selection,
          cursor: batch.nextCursor,
          redriven: total,
          running: false,
        });
      await reload();
    } catch (cause) {
      notifyFailure(
        "Dead letters not redriven",
        cause,
        "Workhorse could not redrive the selection",
      );
      setRedrivingSelection({ selection, cursor, redriven, running: false });
    } finally {
      redriveSelectionInFlight.current = false;
    }
  };
  // Offset pages report the total they proved rather than a count over every matching task, so the
  // pager gains one page while more remain and settles on the real last page once it is reached.
  const totalPages = Math.max(1, Math.ceil((data.total ?? 0) / data.pageSize));
  const pinned = taskListingPinned(locationState);
  /**
   * What a page other than the first costs the operator, for the screens the header cannot say it on.
   *
   * The header carries this notice beside the refresh control it explains. That row has no room on
   * a narrow screen, so the same fact appears at the pager instead, and never in both places.
   */
  const pinnedNotice = pinned ? (
    <Text
      size="xs"
      c="dimmed"
      hiddenFrom="sm"
      title="This page is anchored, so it neither follows new tasks nor auto refreshes. Return to the first page to follow the list again."
    >
      Not following new tasks
    </Text>
  ) : null;
  const pagination =
    "nextCursor" in data ? (
      <Group gap="xs" aria-label="Tasks pagination">
        {pinnedNotice}
        <Button
          size="xs"
          variant={pinned ? "default" : "subtle"}
          disabled={!pinned}
          title="Return to the first page, so the list follows new work again"
          onClick={() => navigate(taskListingHeadHref(locationState))}
        >
          First
        </Button>
        <Button
          size="xs"
          variant="subtle"
          disabled={!data.previousCursor}
          onClick={() =>
            navigate(
              taskHref({
                ...locationState,
                page: 1,
                cursor: data.previousCursor,
                direction: "previous",
              }),
            )
          }
        >
          Previous
        </Button>
        <Button
          size="xs"
          variant="subtle"
          disabled={!data.nextCursor}
          onClick={() =>
            navigate(
              taskHref({ ...locationState, page: 1, cursor: data.nextCursor, direction: "next" }),
            )
          }
        >
          Next
        </Button>
      </Group>
    ) : (
      <Group gap="xs">
        {pinnedNotice}
        <Pagination
          value={Math.min(data.page, totalPages)}
          onChange={(page) => navigate(taskHref({ ...locationState, page }))}
          total={totalPages}
          size="xs"
          aria-label="Tasks pagination"
        />
      </Group>
    );
  const requestLinks = globalThis.window?.workhorseDashboard?.requestLinks;
  const enqueueTestTask =
    (kind: DemoTaskKind, options?: DemoTaskOptions) =>
    ({ nativeEvent }: { nativeEvent: Event }) => {
      const link =
        requestLinks && kind !== "redrive" && kind !== "feature"
          ? requestLinks.fromEvent(nativeEvent)
          : undefined;
      void runDemoTask?.(kind, link ? { ...options, enqueueFetch: link.fetch } : options);
    };

  return (
    <Stack gap="xl">
      {taskActions.confirmations}
      <Modal
        opened={redrivingSelection !== null}
        onClose={() => {
          if (!redriveSelectionInFlight.current) setRedrivingSelection(null);
        }}
        title="Redrive these dead letters"
        centered
        closeOnClickOutside={redrivingSelection?.running !== true}
        closeOnEscape={redrivingSelection?.running !== true}
        withCloseButton={redrivingSelection?.running !== true}
      >
        <Text size="sm" mb="sm">
          Workhorse redrives at most {formatCount(dashboardRedriveBatchDefault)} dead letters at a
          time, oldest failure first, and reports where the next batch starts.{" "}
          {redriveAtLeastOnceWarning}
        </Text>
        <Code block>{redrivingSelection?.selection.selected ?? redriveSelection.selected}</Code>
        {redrivingSelection && redrivingSelection.redriven > 0 ? (
          <Text size="sm" mt="sm">
            {formatCount(redrivingSelection.redriven)} redriven so far, and more still match this
            filter.
          </Text>
        ) : null}
        <Group justify="flex-end" mt="lg">
          <Button
            variant="default"
            disabled={redrivingSelection?.running === true}
            onClick={() => setRedrivingSelection(null)}
          >
            {redrivingSelection && redrivingSelection.redriven > 0 ? "Stop here" : "Cancel"}
          </Button>
          <Button
            loading={redrivingSelection?.running === true}
            onClick={() => void redriveSelected()}
          >
            {redrivingSelection && redrivingSelection.redriven > 0
              ? "Redrive the next batch"
              : `Redrive up to ${formatCount(dashboardRedriveBatchDefault)}`}
          </Button>
        </Group>
      </Modal>
      {chartVisible ? (
        <Box id="task-activity-chart">
          <Suspense
            fallback={
              <Paper withBorder p="md">
                <Center h={320}>
                  <Loader size="sm" />
                </Center>
              </Paper>
            }
          >
            <TasksActivityChart
              filter={locationState.filter}
              period={locationState.period}
              groupBy={locationState.group}
              tags={locationState.tags}
              queues={locationState.queues}
              workers={locationState.workers}
              refreshKey={activityPollTick}
              updateLocation={updateLocation}
            />
          </Suspense>
        </Box>
      ) : null}
      <Paper withBorder>
        <Stack gap="xs" p="md">
          <TaskListingFilters
            selected={locationState}
            searchInput={searchInput}
            setSearchInput={setSearchDraft}
            taskFacets={taskFacets}
            updateLocation={updateLocation}
          />
          {filterValuesIgnored(locationState, data) ? <FilterValuesIgnoredNotice /> : null}
          {/* Paging leads the row; page size joins the view controls that close it. */}
          <Group justify="space-between" wrap="wrap">
            {pagination}
            <Group gap="xs" wrap="wrap">
              {data.filter === "discarded" ? (
                <Button
                  variant="default"
                  size="xs"
                  radius="xl"
                  leftSection={<ArrowCounterClockwise size={16} />}
                  disabled={redriveSelection.unavailable !== null || data.tasks.length === 0}
                  title={
                    redriveSelection.unavailable ??
                    (data.tasks.length === 0
                      ? "This listing shows no dead letter, so there is nothing to redrive."
                      : `Redrive ${redriveSelection.selected}`)
                  }
                  onClick={() =>
                    setRedrivingSelection({
                      selection: redriveSelection,
                      cursor: null,
                      redriven: 0,
                      running: false,
                    })
                  }
                >
                  Redrive these dead letters
                </Button>
              ) : null}
              {runDemoTask ? (
                <Menu position="bottom-start" withinPortal>
                  <Menu.Target>
                    <Button
                      variant="default"
                      size="xs"
                      radius="xl"
                      leftSection={<PlayCircle size={16} />}
                      loading={runningDemoTask !== null}
                    >
                      Enqueue test task
                    </Button>
                  </Menu.Target>
                  {/* The feature list makes this menu taller than small screens; it scrolls. */}
                  <Menu.Dropdown
                    style={{
                      maxHeight: "min(560px, 80vh)",
                      maxWidth: "calc(100vw - 16px)",
                      overflowY: "auto",
                    }}
                  >
                    <Menu.Label>Test outcome</Menu.Label>
                    <Menu.Item
                      leftSection={<CheckCircle size={16} />}
                      onClick={enqueueTestTask("success")}
                    >
                      Succeed
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<ArrowCounterClockwise size={16} />}
                      onClick={enqueueTestTask("retry")}
                    >
                      Fail once, then retry
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<ListChecks size={16} />}
                      onClick={enqueueTestTask("durable", { scenario: "order-fulfillment" })}
                    >
                      Durable · order fulfillment · 4 steps
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<ListChecks size={16} />}
                      onClick={enqueueTestTask("durable", { scenario: "customer-onboarding" })}
                    >
                      Durable · customer onboarding · 3 steps
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<ListChecks size={16} />}
                      onClick={enqueueTestTask("durable", { scenario: "report-publication" })}
                    >
                      Durable · report publication · 3 steps
                    </Menu.Item>
                    <Menu.Item leftSection={<Clock size={16} />} onClick={enqueueTestTask("timer")}>
                      Durable wait · named timer boundary
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<XCircle size={16} />}
                      color="red"
                      onClick={enqueueTestTask("failure")}
                    >
                      Terminal failure
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<ArrowCounterClockwise size={16} />}
                      onClick={enqueueTestTask("redrive")}
                    >
                      Redrive newest dead letter
                    </Menu.Item>
                    <Menu.Item
                      leftSection={<Clock size={16} />}
                      onClick={enqueueTestTask("long-running")}
                    >
                      Long-running · 20s
                    </Menu.Item>
                    <Menu.Divider />
                    <Menu.Label>Enqueue behavior</Menu.Label>
                    <Menu.Item
                      leftSection={<Lightning size={16} />}
                      onClick={enqueueTestTask("idempotent")}
                    >
                      Idempotency · reuse one task for repeat requests
                    </Menu.Item>
                    {!requestLinks && (
                      <>
                        {dashboardDemoFeatureExamples
                          .filter(
                            ({ feature }) =>
                              feature === "keyed-debounce" || feature === "keyed-throttle",
                          )
                          .map(({ feature, label }) => (
                            <Menu.Item
                              key={feature}
                              leftSection={<Lightning size={16} />}
                              onClick={enqueueTestTask("feature", { feature })}
                            >
                              {label}
                            </Menu.Item>
                          ))}
                        <Menu.Divider />
                        <Menu.Label>Feature examples</Menu.Label>
                        {dashboardDemoFeatureExamples
                          .filter(
                            ({ feature }) =>
                              feature !== "keyed-debounce" && feature !== "keyed-throttle",
                          )
                          .map(({ feature, label }) => (
                            <Menu.Item
                              key={feature}
                              leftSection={<Lightning size={16} />}
                              onClick={enqueueTestTask("feature", { feature })}
                            >
                              {label}
                            </Menu.Item>
                          ))}
                      </>
                    )}
                  </Menu.Dropdown>
                </Menu>
              ) : null}
              <TaskSortSelect sort={data.sort} updateLocation={updateLocation} />
              <Select
                size="xs"
                w={76}
                value={String(data.pageSize)}
                data={taskPageSizes.map((size) => ({
                  value: String(size),
                  label: String(size),
                }))}
                onChange={(value) =>
                  updateLocation({
                    pageSize: Number(value ?? 50) as TaskPageSize,
                  })
                }
                allowDeselect={false}
                aria-label="Tasks per page"
              />
              <Button
                variant="default"
                size="xs"
                leftSection={<ChartBar size={16} />}
                aria-expanded={chartVisible}
                aria-controls="task-activity-chart"
                onClick={() => {
                  const visible = !chartVisible;
                  setChartVisible(visible);
                  saveTaskChartVisibility(visible);
                }}
              >
                {chartVisible ? "Hide chart" : "Show chart"}
              </Button>
            </Group>
          </Group>
        </Stack>
        <Divider />
        <ScrollArea
          className="task-table-viewport"
          type="auto"
          offsetScrollbars="x"
          viewportProps={{ tabIndex: 0, role: "region", "aria-label": "Tasks table" }}
        >
          <Table
            striped
            highlightOnHover
            verticalSpacing={6}
            horizontalSpacing="sm"
            aria-label="Tasks matching the current filters"
            className="dashboard-table task-table"
          >
            <Table.Thead>
              <Table.Tr>
                <Table.Th className="task-table__col--actions" w={44}>
                  <VisuallyHidden>Actions</VisuallyHidden>
                </Table.Th>
                <Table.Th className="task-table__col--id">Task ID</Table.Th>
                <Table.Th className="task-table__col--status">Status</Table.Th>
                <Table.Th className="task-table__col--queue">Queue</Table.Th>
                <Table.Th className="task-table__col--task">Task</Table.Th>
                {compact ? null : (
                  <Table.Th className="task-table__col--features">
                    <VisuallyHidden>Indicators</VisuallyHidden>
                  </Table.Th>
                )}
                <Table.Th className="task-table__col--tags">Tags</Table.Th>
                <Table.Th className="task-table__col--steps" ta="right">
                  Steps
                </Table.Th>
                <Table.Th className="task-table__col--attempt" ta="right">
                  Attempt
                </Table.Th>
                <Table.Th className="task-table__col--duration" ta="left">
                  Duration
                </Table.Th>
                <Table.Th className="task-table__col--updated" ta="left">
                  Updated
                </Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {data.tasks.length === 0 ? (
                <Table.Tr>
                  <Table.Td colSpan={compact ? 10 : 11}>
                    <Center mih={120}>
                      <Text c="dimmed" size="sm">
                        No tasks match this filter.
                      </Text>
                    </Center>
                  </Table.Td>
                </Table.Tr>
              ) : (
                data.tasks.map((task) => (
                  <TaskListRow
                    key={task.id}
                    task={task}
                    compact={compact}
                    eventsHref={taskEventsHref(task.id)}
                    onOpen={inspectTask}
                    onAction={runRowAction}
                    canRunNow={runTaskNow !== null}
                    canCompleteHumanWait={data.canCompleteHumanWait}
                    pendingAction={
                      cancelingTaskId === task.id
                        ? "cancel"
                        : completingHumanWaitTaskId === task.id
                          ? "complete-human-wait"
                          : redrivingTaskId === task.id
                            ? "redrive"
                            : runningNowTaskId === task.id
                              ? "run-now"
                              : null
                    }
                    shownAt={shownAt}
                    timeZone={timeZone}
                  />
                ))
              )}
            </Table.Tbody>
          </Table>
        </ScrollArea>
        <Divider />
        <Group justify="flex-start" p="md">
          {pagination}
        </Group>
      </Paper>
    </Stack>
  );
});
