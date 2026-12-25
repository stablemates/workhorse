import {
  dashboardFilterValuesMax,
  type DashboardTaskFacetName,
} from "@stablemates/workhorse-dashboard-server/wire";
import { Alert, Loader, type MultiSelectProps } from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { MultiSelect } from "../dropdown-activity.js";
import { useDashboardClient } from "../core.js";
import {
  createTaskFacetLoader,
  initialTaskFacetStates,
  type TaskFacetState,
  type TaskFacetStates,
} from "../task-facets.js";

/** The most values that one menu shows at a time. The server returns no more for one text. */
const shownValuesMax = 50;
/** A disabled row, not a value. A filter value cannot start with this character. */
const moreValue = "\u0000more";
const searchDelayMs = 250;

export interface TaskFacetMenus {
  states: TaskFacetStates;
  load: (facet: DashboardTaskFacetName, search: string) => void;
}

/** Load the matching values of the filter menus of one page. */
export function useTaskFacets(): TaskFacetMenus {
  const client = useDashboardClient();
  const [states, setStates] = useState<TaskFacetStates>(initialTaskFacetStates);
  const loader = useMemo(
    () => createTaskFacetLoader((facet, search) => client.taskFacets({ facet, search }), setStates),
    [client],
  );
  useEffect(() => () => loader.detach(), [loader]);
  return { states, load: loader.load };
}

/**
 * The options of a menu for the text in its input. The menu filters again here, because it shows
 * the previous list until the answer to the newest text arrives.
 */
export function shownFacetOptions(
  state: Pick<TaskFacetState, "values" | "hasMore">,
  selected: readonly string[],
  search: string,
) {
  const text = search.trim().toLowerCase();
  const matches = [...new Set([...selected, ...state.values])].filter((value) =>
    value.toLowerCase().includes(text),
  );
  const options = matches
    .slice(0, shownValuesMax)
    .map((value) => ({ value, label: value, disabled: false }));
  return state.hasMore || matches.length > shownValuesMax
    ? [
        ...options,
        {
          value: moreValue,
          label: "More values can match. Type to narrow the list.",
          disabled: true,
        },
      ]
    : options;
}

/** One filter that accepts several values and searches for them on the server. */
export function FacetSelect({
  menus,
  facet,
  value,
  emptyMessage,
  placeholder,
  ...props
}: {
  menus: TaskFacetMenus;
  facet: DashboardTaskFacetName;
  value: string[];
  onChange: (value: string[]) => void;
  /** The text of a menu with no matching value. */
  emptyMessage: string;
} & Omit<MultiSelectProps, "data" | "filter" | "value" | "onChange">) {
  const state = menus.states[facet];
  const { load } = menus;
  const [search, setSearch] = useState("");
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current) return;
    const timer = setTimeout(() => load(facet, search), searchDelayMs);
    return () => clearTimeout(timer);
  }, [facet, load, search]);
  return (
    <MultiSelect
      size="xs"
      searchable
      clearable
      maxValues={dashboardFilterValuesMax}
      maxDropdownHeight={240}
      // The default minimum width adds an empty line below one short value.
      styles={{ inputField: { minWidth: 32 } }}
      {...props}
      placeholder={value.length === 0 ? placeholder : undefined}
      value={value}
      data={[...new Set([...value, ...state.values])]}
      searchValue={search}
      onSearchChange={setSearch}
      filter={({ search: text }) => shownFacetOptions(state, value, text)}
      onDropdownOpen={() => {
        opened.current = true;
        load(facet, search);
      }}
      onDropdownClose={() => {
        opened.current = false;
      }}
      rightSection={state.loading ? <Loader size={14} /> : undefined}
      nothingFoundMessage={
        state.error ??
        // The menu waits a moment before it asks, so an older list says nothing about this text.
        (state.loading || state.search !== search.trim() ? "Loading values…" : emptyMessage)
      }
    />
  );
}

/** Says that the database is too old to apply several values of one filter. */
export function FilterValuesIgnoredNotice() {
  return (
    <Alert color="yellow" title="Workhorse did not apply every filter">
      This database does not support several values in one filter, so the list shows more than you
      selected. Select one value in each filter, or migrate the database to schema 148 or later.
    </Alert>
  );
}
