import type { actionGroups } from "../../src/recording.js";

export function ActionFilter({
  selected,
  groups,
  disabled,
  onChange,
}: {
  selected?: string;
  groups: ReturnType<typeof actionGroups>;
  disabled: boolean;
  onChange: (label: string) => void;
}) {
  const options = [...groups].toSorted(
    ([left, first], [right, second]) => first.order - second.order || left.localeCompare(right),
  );
  return (
    <label className="action-filter">
      <span className="sr-only">App action</span>
      <select
        value={selected ?? ""}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">All actions</option>
        {selected && !groups.has(selected) && (
          <option value={selected}>{selected} · 0 tasks</option>
        )}
        {options.map(([label, { ids }]) => (
          <option key={label} value={label}>
            {label} · {ids.size} {ids.size === 1 ? "task" : "tasks"}
          </option>
        ))}
      </select>
    </label>
  );
}
