import { taskFilterHref, taskListingHeadHref, taskListingPinned } from "../task-location.js";
import type { DashboardDemoTools } from "@stablemates/workhorse-dashboard-server";
import type { DashboardWorkspaceLink } from "@stablemates/workhorse-dashboard-server/server";
import type {
  DashboardTaskCounts,
  DashboardTaskFilter,
} from "@stablemates/workhorse-dashboard-server/wire";
import { Menu, useDropdownActivity } from "../dropdown-activity.js";
import {
  Alert,
  Anchor,
  AppShell,
  Badge,
  Box,
  Burger,
  Button,
  Center,
  Divider,
  Drawer,
  Group,
  Loader,
  NavLink,
  ScrollArea,
  Stack,
  Text,
  type MenuProps,
} from "@mantine/core";
import {
  ArrowClockwise,
  BookOpenText,
  Buildings,
  CalendarDots,
  CaretUpDown,
  CheckCircle,
  GearSix,
  Lightning,
  ListDashes,
  Pulse,
  Stack as StackIcon,
  Robot,
  UserFocus,
  WarningCircle,
} from "@phosphor-icons/react";
import {
  useRefreshBlockingInputCapture,
  useDashboardWindowActivityRefreshBlocker,
} from "../refresh-blockers.js";
import { useMediaQuery } from "@mantine/hooks";
import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { dashboardRefreshIntervalMs, dashboardRefreshIntervals } from "../refresh-policy.js";
import {
  taskDrawerCloseOnEscape,
  taskDrawerFocusChange,
  taskDrawerModelessProps,
  taskDrawerViewportProps,
} from "../task-drawer.js";
import { taskOpenButtonId } from "../task-table-ui.js";
import { WorkhorseBrand, WorkhorseVersion } from "../brand.js";
import { ThemeSchemeSwitch } from "../theme.js";
import type { DashboardProps } from "../dashboard-root.js";
import { useDashboardController } from "./controller.js";
import {
  blockedTaskDescription,
  environmentColor,
  mountedHref,
  taskFilters,
  taskHref,
  taskPageHref,
} from "../core.js";
import { EventDetails } from "../components/event-details.js";
import { describeCount } from "../count-format.js";
import { formatClock, formatExact } from "../preferences.js";
import { firstConnected, focusPageHeading, usePageHeadingFocus } from "../page-focus.js";

/** The page area: the skip link and the page heading focus move here. */
const mainContentId = "dashboard-main";

export function TaskCountBadge({
  counts,
  filter,
}: {
  counts: DashboardTaskCounts;
  filter: DashboardTaskFilter;
}) {
  const count = describeCount(counts[filter], counts.countAccuracy?.[filter]);
  return (
    <Badge variant="light" color="gray" miw={32} title={count.title}>
      {count.label}
    </Badge>
  );
}

/**
 * The first focusable element on the page. It lets a keyboard user go past the header and the
 * navigation to the page content. It shows only while it has focus.
 */
export function SkipToContentLink({ targetId }: { targetId: string }) {
  return (
    <a
      className="dashboard-skip-link"
      href={`#${targetId}`}
      // Focus moves from a script, because a fragment in the address bar would reach the router.
      onClick={(event) => {
        event.preventDefault();
        document.getElementById(targetId)?.focus();
      }}
    >
      Skip to main content
    </a>
  );
}

/**
 * Says that the page shows retained data after a refresh failed.
 *
 * The page stays so the operator keeps what they were reading, and this states how old it is, so
 * old data does not read as current. The shell keeps the live region mounted and fills it, so a
 * screen reader announces the warning when it appears, not on each failed poll.
 */
export function PageRefreshWarning({ error, refreshedAt }: { error: string; refreshedAt: string }) {
  return (
    <Alert
      // The live region around it announces the change; an alert role would interrupt.
      role="none"
      color="orange"
      variant="light"
      icon={<WarningCircle size={18} />}
      title="Refresh failed"
      mb="md"
    >
      <Text size="sm">
        This page shows data from the last successful refresh at{" "}
        <time dateTime={refreshedAt} title={formatExact(refreshedAt)}>
          {formatClock(refreshedAt)}
        </time>
        . It can be out of date.
      </Text>
      <Text size="sm" c="dimmed" mt={4} style={{ overflowWrap: "anywhere" }}>
        {error}
      </Text>
    </Alert>
  );
}

/**
 * The task drawer, fetched the first time an operator opens one.
 *
 * It is the largest view in the dashboard and nothing shows it until a task is picked, so the
 * first paint of the listing should not wait for it. Once fetched it stays mounted, because a
 * drawer that unmounted on close would cut its own closing animation.
 */
const TaskDetailDrawer = lazy(() =>
  import("../pages/task-detail.js").then((module) => ({ default: module.TaskDetailDrawer })),
);

/**
 * Reports the moment the drawer's chunk has arrived and its panel is in the document.
 *
 * The shell moves focus into the drawer when a task opens, and on the first open the panel is
 * still being fetched when that would run. This commits with the drawer, so the shell can place
 * focus once there is something to place it in.
 */
function TaskDrawerPresence({ onPresent }: { onPresent: () => void }) {
  useLayoutEffect(onPresent, [onPresent]);
  return null;
}

/**
 * Header control that switches between the host's workspaces. Renders nothing with one.
 * Extra props reach the menu so tests can render the dropdown statically.
 */
export function DashboardWorkspaceSwitcher({
  workspaces,
  workspace,
  ...menuProps
}: {
  workspaces: readonly DashboardWorkspaceLink[];
  workspace: string | null;
} & MenuProps) {
  if (workspaces.length < 2 || !workspace) return null;
  return (
    <Menu position="bottom-start" withinPortal {...menuProps}>
      <Menu.Target>
        <Button
          variant="default"
          size="xs"
          w={220}
          leftSection={<Buildings size={14} />}
          rightSection={<CaretUpDown size={12} />}
          aria-label={`Workspace ${workspace}`}
          title={workspace}
          styles={{
            // A fixed width keeps the header stable across workspaces; longer names truncate.
            label: { flex: 1, display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
          }}
        >
          <Text component="span" size="xs" c="dimmed">
            Workspace
          </Text>
          <Text component="span" size="xs" fw={500} truncate style={{ flex: 1, textAlign: "left" }}>
            {workspace}
          </Text>
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Workspaces</Menu.Label>
        {workspaces.map((entry) => (
          // A plain link on purpose: each workspace is its own document with its own runtime
          // configuration, so switching is a navigation, not a state change.
          <Menu.Item
            key={entry.name}
            component="a"
            href={`${entry.url}/tasks`}
            disabled={entry.name === workspace}
            rightSection={entry.name === workspace ? <CheckCircle size={14} /> : null}
          >
            <Text component="span" size="sm" display="block">
              {entry.name}
            </Text>
            {entry.databaseHost || entry.databaseName ? (
              <Text component="span" size="xs" c="dimmed" display="block">
                {[entry.databaseHost, entry.databaseName].filter(Boolean).join(" · ")}
              </Text>
            ) : null}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
export function DashboardContent({
  auditActor,
  logoutUrl,
  demoTools,
  basePath,
  workspaces,
  workspace,
  workhorseVersion,
  workhorseRevision,
}: Required<Pick<DashboardProps, "auditActor">> & {
  logoutUrl: string | null;
  demoTools: DashboardDemoTools | null;
  basePath: string;
  workspaces: readonly DashboardWorkspaceLink[];
  workspace: string | null;
  workhorseVersion: string | undefined;
  workhorseRevision: string | undefined;
}) {
  useDashboardWindowActivityRefreshBlocker();
  const controller = useDashboardController(auditActor, demoTools, basePath);
  const dropdownOpened = useDropdownActivity();
  const narrowDetailDrawer = useMediaQuery("(max-width: 47.99em)");
  const refreshBlockingInputCapture = useRefreshBlockingInputCapture();
  const previousTaskDrawerId = useRef<string | null>(null);
  const mainContent = useRef<HTMLElement | null>(null);
  const taskDrawerReturnTarget = useRef<HTMLElement | null>(null);
  const {
    navbarOpened,
    toggleNavbar,
    environment,
    loadState,
    connected,
    loading,
    shownRoute,
    loadPage,
    refreshInterval,
    autoRefreshPaused,
    resumeCountdown,
    refreshPauseDescription,
    refreshScheduleResetKey,
    resetRefreshSchedule,
    changeRefreshInterval,
    location,
    taskCounts,
    handleLink,
    content,
    selectedTaskId,
    selectedEventId,
    selectedEvent,
    eventDetailError,
    closeEventDetail,
  } = controller;
  /**
   * Whether this session has ever asked for a task drawer.
   *
   * It latches rather than following the selection, so the drawer's chunk is fetched once and the
   * panel stays mounted to animate itself closed. A deep link that names a task arrives with the
   * selection already set, so it mounts in the same render rather than one paint later.
   */
  const [taskDrawerRequested, setTaskDrawerRequested] = useState(false);
  if (selectedTaskId !== null && !taskDrawerRequested) setTaskDrawerRequested(true);
  const [taskDrawerPresent, setTaskDrawerPresent] = useState(false);
  const markTaskDrawerPresent = useCallback(() => setTaskDrawerPresent(true), []);
  const refreshProgressDuration = dashboardRefreshIntervalMs(refreshInterval);
  const taskDetailDrawerProps = {
    ...taskDrawerViewportProps(narrowDetailDrawer),
    closeOnEscape: taskDrawerCloseOnEscape(dropdownOpened),
  };
  const eventDetailDrawerProps = {
    ...taskDrawerModelessProps,
    closeOnEscape: taskDrawerCloseOnEscape(dropdownOpened),
  };
  useLayoutEffect(() => {
    // On the first open the panel is still being fetched. Leave the transition unconsumed so
    // this runs again with something to focus rather than skipping the move entirely.
    if (selectedTaskId !== null && !taskDrawerPresent) return;
    const previousTaskId = previousTaskDrawerId.current;
    const focusChange = taskDrawerFocusChange(previousTaskId, selectedTaskId);
    previousTaskDrawerId.current = selectedTaskId;
    if (focusChange === "none") return;
    if (focusChange === "trigger") {
      // A refresh can replace or remove the row that opened the drawer, for example after Retry
      // in a list that filters out the new state. Then focus goes to the row's new element, or to
      // the page heading.
      const opener = firstConnected([
        taskDrawerReturnTarget.current,
        previousTaskId === null ? null : document.getElementById(taskOpenButtonId(previousTaskId)),
      ]);
      if (opener) opener.focus();
      else focusPageHeading(mainContent.current);
      return;
    }
    if (selectedTaskId === null) return;

    const trigger = document.getElementById(taskOpenButtonId(selectedTaskId));
    const drawer = document.getElementById("task-detail-drawer");
    const activeElement = document.activeElement;
    if (trigger instanceof HTMLElement) {
      taskDrawerReturnTarget.current = trigger;
    } else if (
      activeElement instanceof HTMLElement &&
      activeElement !== document.body &&
      !drawer?.contains(activeElement)
    ) {
      taskDrawerReturnTarget.current = activeElement;
    }
    document.getElementById("task-detail-drawer-close")?.focus();
  }, [selectedTaskId, taskDrawerPresent]);
  usePageHeadingFocus(location.route, shownRoute, mainContent);
  const lineageTaskHref = useCallback(
    (id: string) => mountedHref(basePath, taskHref({ ...location, taskId: id })),
    [basePath, location],
  );
  const standaloneTaskHref = useCallback(
    (id: string) => mountedHref(basePath, taskPageHref(id)),
    [basePath],
  );

  return (
    <AppShell
      {...refreshBlockingInputCapture}
      header={{ height: { base: 104, md: 56 } }}
      navbar={{
        width: { sm: 232, xl: 256 },
        breakpoint: "sm",
        collapsed: { mobile: !navbarOpened },
      }}
      padding={{ base: "sm", sm: "md", xl: "xl" }}
    >
      <SkipToContentLink targetId={mainContentId} />
      <AppShell.Header>
        {/* The right padding tracks the main-area padding so the last header item lines up with
            the content's right edge; the left stays at the sidebar's inset. */}
        <Group
          className="dashboard-header"
          h="100%"
          pl={{ base: "sm", sm: "md" }}
          pr={{ base: "sm", sm: "md", xl: "xl" }}
          justify="space-between"
          wrap="nowrap"
        >
          <Group className="dashboard-header__left" gap={0} wrap="nowrap">
            <Group
              className="dashboard-header__brand"
              gap="sm"
              wrap="nowrap"
              w={{ sm: 216, xl: 240 }}
            >
              <Burger
                opened={navbarOpened}
                onClick={toggleNavbar}
                hiddenFrom="sm"
                size="sm"
                aria-label="Open or close navigation"
              />
              {/* The brand is the conventional way home: it links to the host's root page. */}
              <Box
                component="a"
                href={mountedHref(basePath, "/")}
                aria-label="Workhorse home"
                style={{ textDecoration: "none", color: "inherit", display: "flex" }}
                onClick={(event) => handleLink(event, "/")}
              >
                <WorkhorseBrand />
              </Box>
            </Group>
            {workspaces.length >= 2 && workspace ? (
              <Box
                className="dashboard-header__workspace"
                ml={{ sm: "md" }}
                style={{ flexShrink: 0 }}
              >
                <DashboardWorkspaceSwitcher workspaces={workspaces} workspace={workspace} />
              </Box>
            ) : null}
            <Group gap={0} wrap="nowrap" ml={{ sm: "md" }} className="dashboard-refresh-control">
              <Button
                variant="default"
                size="xs"
                w={120}
                leftSection={<ArrowClockwise size={14} />}
                loading={loading}
                onClick={() => {
                  resetRefreshSchedule();
                  void loadPage();
                }}
                style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}
              >
                {resumeCountdown === null ? "Refresh" : `Refresh (${resumeCountdown})`}
              </Button>
              <Menu position="bottom-start" withinPortal>
                <Menu.Target>
                  <Button
                    variant="default"
                    size="xs"
                    w={56}
                    px={6}
                    style={{
                      borderTopLeftRadius: 0,
                      borderBottomLeftRadius: 0,
                      borderLeft: "none",
                    }}
                    aria-label={refreshPauseDescription}
                    // The reason auto refresh stopped was reaching assistive technology only.
                    title={refreshPauseDescription}
                  >
                    {autoRefreshPaused
                      ? "paused"
                      : refreshInterval === "off"
                        ? "manual"
                        : refreshInterval}
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Label>Auto refresh</Menu.Label>
                  {dashboardRefreshIntervals.map((option) => (
                    <Menu.Item
                      key={option.value}
                      onClick={() => changeRefreshInterval(option.value)}
                      rightSection={
                        refreshInterval === option.value ? <CheckCircle size={14} /> : null
                      }
                    >
                      {option.label}
                    </Menu.Item>
                  ))}
                </Menu.Dropdown>
              </Menu>
              {refreshProgressDuration !== null ? (
                <Box
                  key={`${location.route}-${refreshInterval}-${refreshScheduleResetKey}`}
                  className="dashboard-refresh-control__progress"
                  style={{
                    animationDuration: `${refreshProgressDuration}ms`,
                    animationPlayState: autoRefreshPaused ? "paused" : "running",
                  }}
                  aria-hidden
                />
              ) : null}
            </Group>
            {/* The refresh control says auto refresh is paused; this says what holds it and
                offers the way out, beside the control the operator is already looking at. It is a
                link because it is an action, not a status. The pager repeats the fact where the
                header has no room. */}
            {location.route === "/tasks" && taskListingPinned(location) ? (
              <Anchor
                href={mountedHref(basePath, taskListingHeadHref(location))}
                onClick={(event: MouseEvent<HTMLElement>) =>
                  handleLink(event, taskListingHeadHref(location))
                }
                className="dashboard-header__pinned"
                size="xs"
                c="blue"
                td="underline"
                visibleFrom="sm"
                ml={{ sm: "xs" }}
                style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                title="This page is anchored, so it neither follows new tasks nor auto refreshes. Return to the first page to follow the list again."
              >
                Back to first page
              </Anchor>
            ) : null}
          </Group>
          <Group className="dashboard-header__status" gap="sm" wrap="nowrap">
            {logoutUrl ? (
              <Menu position="bottom-end" withinPortal>
                <Menu.Target>
                  <Button
                    variant="default"
                    size="xs"
                    leftSection={<UserFocus size={14} />}
                    className="dashboard-header__account"
                    aria-label={`Signed in as ${auditActor}`}
                    title={auditActor}
                  >
                    {auditActor}
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Label>Signed in as {auditActor}</Menu.Label>
                  <form action={logoutUrl} method="post">
                    <Menu.Item component="button" type="submit">
                      Sign out
                    </Menu.Item>
                  </form>
                </Menu.Dropdown>
              </Menu>
            ) : null}
            {environment ? (
              <Badge
                color={environmentColor(environment)}
                variant="light"
                visibleFrom="xs"
                title="Deployment environment"
              >
                {environment}
              </Badge>
            ) : null}
            <Badge
              color={
                loadState.status === "error"
                  ? "red"
                  : loadState.status === "stale"
                    ? "orange"
                    : connected
                      ? "teal"
                      : "gray"
              }
              variant="light"
              leftSection={
                loadState.status === "error" || loadState.status === "stale" ? (
                  <WarningCircle size={12} />
                ) : (
                  <CheckCircle size={12} />
                )
              }
              visibleFrom="xl"
              role="status"
              aria-label={
                loadState.status === "error"
                  ? "Dashboard disconnected"
                  : loadState.status === "stale"
                    ? "Dashboard refresh failed"
                    : connected
                      ? "Dashboard connected"
                      : "Dashboard connecting"
              }
            >
              {loadState.status === "error"
                ? "Disconnected"
                : loadState.status === "stale"
                  ? "Refresh failed"
                  : connected
                    ? "Connected"
                    : "Connecting"}
            </Badge>
            <ThemeSchemeSwitch />
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar className="dashboard-navbar" p="sm">
        <AppShell.Section grow component={ScrollArea} type="auto" scrollbars="y">
          <Stack gap={2}>
            <Text c="dimmed" fw={600} size="xs" px="sm" mb={4}>
              Tasks
            </Text>
            {taskFilters.map((filter) => {
              const href = taskFilterHref(location, filter.value);
              const Icon = filter.icon;
              return (
                <NavLink
                  key={filter.value}
                  component="a"
                  href={mountedHref(basePath, href)}
                  active={location.route === "/tasks" && location.filter === filter.value}
                  label={filter.label}
                  title={filter.value === "blocked" ? blockedTaskDescription : undefined}
                  leftSection={<Icon size={18} />}
                  variant="light"
                  rightSection={
                    taskCounts === null ? null : (
                      <TaskCountBadge counts={taskCounts} filter={filter.value} />
                    )
                  }
                  onClick={(event) => handleLink(event, href)}
                />
              );
            })}
          </Stack>
          <Divider my="sm" />
          <Stack gap={2}>
            <Text c="dimmed" fw={600} size="xs" px="sm" mb={4}>
              Operations
            </Text>
            <NavLink
              component="a"
              href={mountedHref(basePath, "/events")}
              active={location.route === "/events"}
              label="Events"
              leftSection={<Lightning size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/events")}
            />
            <NavLink
              component="a"
              href={mountedHref(basePath, "/groups")}
              active={location.route === "/groups"}
              label="Task groups"
              leftSection={<StackIcon size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/groups")}
            />
            <NavLink
              component="a"
              href={mountedHref(basePath, "/cron")}
              active={location.route === "/cron"}
              label="Schedules"
              leftSection={<CalendarDots size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/cron")}
            />
            <NavLink
              component="a"
              href={mountedHref(basePath, "/queues")}
              active={location.route === "/queues"}
              label="Queues"
              leftSection={<ListDashes size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/queues")}
            />
            <NavLink
              component="a"
              href={mountedHref(basePath, "/system")}
              active={location.route === "/system"}
              label="System health"
              leftSection={<Pulse size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/system")}
            />
            <NavLink
              component="a"
              href={mountedHref(basePath, "/workers")}
              active={location.route === "/workers"}
              label="Workers"
              leftSection={<Robot size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/workers")}
            />
            <NavLink
              component="a"
              href={mountedHref(basePath, "/settings")}
              active={location.route === "/settings"}
              label="Settings"
              leftSection={<GearSix size={18} />}
              variant="light"
              onClick={(event) => handleLink(event, "/settings")}
            />
          </Stack>
        </AppShell.Section>
        <AppShell.Section>
          <NavLink
            component="a"
            href="https://workhorse.run/docs"
            label="Documentation"
            leftSection={<BookOpenText size={18} />}
            variant="light"
          />
          {/* Breathing room keeps the version line from reading as part of the link above. */}
          <Box className="dashboard-navbar__version" mt="xs" px="sm">
            <WorkhorseVersion version={workhorseVersion} revision={workhorseRevision} />
          </Box>
        </AppShell.Section>
      </AppShell.Navbar>

      <AppShell.Main
        className="dashboard-main"
        id={mainContentId}
        ref={mainContent}
        // The skip link moves focus here from a script; it does not join the tab order.
        tabIndex={-1}
      >
        <Box w="100%">
          <div role="status" aria-atomic="true">
            {loadState.status === "stale" ? (
              <PageRefreshWarning error={loadState.error} refreshedAt={loadState.refreshedAt} />
            ) : null}
          </div>
          {content}
        </Box>
      </AppShell.Main>
      {taskDrawerRequested ? (
        <Suspense fallback={null}>
          <TaskDrawerPresence onPresent={markTaskDrawerPresent} />
          <TaskDetailDrawer
            auditActor={auditActor}
            controller={controller}
            drawerProps={taskDetailDrawerProps}
            taskLinkHref={lineageTaskHref}
            taskPageHref={standaloneTaskHref}
          />
        </Suspense>
      ) : null}
      <Drawer
        id="event-detail-drawer"
        opened={selectedEventId !== null}
        onClose={closeEventDetail}
        title="Event details"
        position="right"
        closeButtonProps={{ "aria-label": "Close event details" }}
        {...eventDetailDrawerProps}
        classNames={{ content: "task-drawer__content", title: "task-drawer__title" }}
      >
        {eventDetailError ? (
          <Text c="red" size="sm">
            {eventDetailError}
          </Text>
        ) : selectedEvent ? (
          <EventDetails event={selectedEvent} taskLinkHref={standaloneTaskHref} />
        ) : (
          <Center mih={200}>
            <Loader size="sm" />
          </Center>
        )}
      </Drawer>
    </AppShell>
  );
}
