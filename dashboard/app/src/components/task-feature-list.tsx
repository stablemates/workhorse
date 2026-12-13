import { Popover, Stack, Text, UnstyledButton } from "@mantine/core";
import { useTimeout, useWindowEvent } from "@mantine/hooks";
import type { DashboardTaskRow } from "@stablemates/workhorse-dashboard-server/wire";
import { useRef, useState, type FocusEvent } from "react";
import { useTaskFeatureActivity } from "../dropdown-activity.js";
import { taskFeatures, type TaskFeature } from "../task-features.js";

const groupLabels = {
  wait: "Waiting now",
  configured: "Configured",
  recorded: "Recorded",
};

function FeatureIcon({ feature, inStrip = false }: { feature: TaskFeature; inStrip?: boolean }) {
  const { icon: Icon, kind } = feature;
  return (
    <span
      className="task-feature-icon"
      data-kind={kind}
      data-indicator={feature.id}
      aria-hidden="true"
    >
      <Icon size={16} weight={kind === "wait" || feature.id === "priority" ? "fill" : "bold"} />
      {inStrip && feature.stripValue}
    </span>
  );
}

export function TaskFeatureList({ features }: { features: TaskFeature[] }) {
  return (
    <Stack className="task-feature-list" gap="sm">
      {(["wait", "configured", "recorded"] as const).map((kind) => {
        const group = features.filter((feature) => feature.kind === kind);
        if (group.length === 0) return null;
        return (
          <div key={kind}>
            <Text size="xs" fw={600} c="dimmed" mb={6}>
              {groupLabels[kind]}
            </Text>
            <ul>
              {group.map((feature) => (
                <li key={feature.id}>
                  <FeatureIcon feature={feature} />
                  <div>
                    <Text size="sm" fw={600} lh={1.4}>
                      {feature.label}
                    </Text>
                    <Text size="xs" lh={1.45}>
                      {feature.description}
                    </Text>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </Stack>
  );
}

function FeaturePopoverContent({
  features,
  onEscape,
}: {
  features: TaskFeature[];
  onEscape: () => void;
}) {
  useTaskFeatureActivity();
  useWindowEvent("keydown", (event) => {
    if (event.key === "Escape") onEscape();
  });
  return <TaskFeatureList features={features} />;
}

export function TaskFeatureStrip({ task }: { task: DashboardTaskRow }) {
  const features = taskFeatures(task);
  return features.length > 0 ? <FeaturePopover features={features} /> : null;
}

function visibleIndicators(features: TaskFeature[]) {
  if (features.length <= 4) return features;
  const visible = features.slice(0, 3);
  const priority = features.find((feature) => feature.id === "priority");
  if (priority && !visible.includes(priority)) visible[2] = priority;
  return visible;
}

function FeaturePopover({ features }: { features: TaskFeature[] }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"hover" | "focus" | "pinned" | null>(null);
  const hover = useTimeout(() => {
    if (!document.querySelector(".task-feature-popover")) setMode((current) => current ?? "hover");
  }, 180);
  const leave = useTimeout(() => setMode((current) => (current === "hover" ? null : current)), 150);
  const close = () => {
    hover.clear();
    leave.clear();
    setMode(null);
  };
  const blur = (event: FocusEvent) => {
    if (event.relatedTarget !== trigger.current && !panel.current?.contains(event.relatedTarget)) {
      close();
    }
  };
  const visible = visibleIndicators(features);
  const labels = features.map(({ kind, label }) => `${groupLabels[kind]}: ${label}`);
  return (
    <Popover
      opened={mode !== null}
      onDismiss={close}
      closeOnEscape={false}
      withinPortal
      preventPositionChangeWhenVisible={false}
      middlewares={{
        flip: { padding: 12 },
        shift: { padding: 12 },
        size: {
          padding: 12,
          apply({ availableHeight, elements }) {
            elements.floating.style.setProperty(
              "--feature-space",
              `${Math.max(0, availableHeight)}px`,
            );
          },
        },
      }}
      width="min(22rem, calc(100vw - 1.5rem))"
      shadow="md"
      transitionProps={{ duration: 0 }}
    >
      <Popover.Target>
        <UnstyledButton
          ref={trigger}
          className="task-feature-strip"
          aria-label={`Indicators: ${labels.join("; ")}`}
          onPointerEnter={(event) => {
            leave.clear();
            if (event.pointerType === "mouse") hover.start();
          }}
          onPointerLeave={() => {
            hover.clear();
            leave.start();
          }}
          onFocus={() => setMode((current) => (current === "pinned" ? current : "focus"))}
          onBlur={blur}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" || !panel.current) return;
            event.preventDefault();
            panel.current.focus();
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (mode === "pinned") return close();
            setMode("pinned");
            if (event.detail === 0) panel.current?.focus();
          }}
        >
          {visible.map((feature) => (
            <FeatureIcon key={feature.id} feature={feature} inStrip />
          ))}
          {features.length > visible.length ? (
            <span className="task-feature-strip__more" aria-hidden="true">
              +{features.length - visible.length}
            </span>
          ) : null}
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown
        ref={panel}
        className="task-feature-popover"
        onPointerEnter={leave.clear}
        onPointerLeave={() => leave.start()}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          trigger.current?.focus({ preventScroll: true });
          close();
        }}
        onBlur={blur}
      >
        <FeaturePopoverContent
          features={features}
          onEscape={() => {
            if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
            close();
          }}
        />
      </Popover.Dropdown>
    </Popover>
  );
}
