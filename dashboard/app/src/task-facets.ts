import {
  dashboardTaskFacetNames,
  type DashboardTaskFacetName,
  type DashboardTaskFacets,
} from "@stablemates/workhorse-dashboard-server/wire";

/** The load state of the value list of one task filter. */
export interface TaskFacetState {
  /** The text that `values` answers, or null before the first successful read. */
  search: string | null;
  values: readonly string[];
  /** True when more values contain the text than the server returned. */
  hasMore: boolean;
  loading: boolean;
  error: string | null;
}

export type TaskFacetStates = Readonly<Record<DashboardTaskFacetName, TaskFacetState>>;

export const taskFacetLoadError =
  "Workhorse could not load this list. Reopen this menu to try again.";

export const initialTaskFacetStates: TaskFacetStates = Object.freeze(
  Object.fromEntries(
    dashboardTaskFacetNames.map((name) => [
      name,
      { search: null, values: [], hasMore: false, loading: false, error: null },
    ]),
  ) as unknown as Record<DashboardTaskFacetName, TaskFacetState>,
);

/**
 * Loads the matching values of each task filter on its own.
 *
 * A menu reads the values that contain its text when it opens and when the text changes. Only the
 * answer to the newest text of a menu counts, so a slow answer cannot replace a newer one. A failed
 * list does not empty the others, and it is read again when its menu opens again.
 *
 * A schema before version 148 ignores the text and returns up to 1,000 values, and a schema before
 * version 106 also returns all four lists. The loader uses only the list that it asked for, and the
 * menu filters what it shows, so both give a correct menu.
 */
export function createTaskFacetLoader(
  read: (facet: DashboardTaskFacetName, search: string) => Promise<DashboardTaskFacets>,
  publish: (states: TaskFacetStates) => void,
) {
  let states = initialTaskFacetStates;
  const active = new Map<DashboardTaskFacetName, { search: string }>();
  const update = (facet: DashboardTaskFacetName, next: Partial<TaskFacetState>) => {
    states = { ...states, [facet]: { ...states[facet], ...next } };
    publish(states);
  };
  return {
    load(facet: DashboardTaskFacetName, text: string) {
      const search = text.trim();
      const pending = active.get(facet);
      if (pending ? pending.search === search : states[facet].search === search) return;
      const request = { search };
      active.set(facet, request);
      update(facet, { loading: true, error: null });
      read(facet, search).then(
        (facets) => {
          if (active.get(facet) !== request) return;
          active.delete(facet);
          update(facet, {
            search,
            values: facets[facet],
            hasMore: facets.hasMore ?? false,
            loading: false,
          });
        },
        () => {
          if (active.get(facet) !== request) return;
          active.delete(facet);
          update(facet, { search: null, loading: false, error: taskFacetLoadError });
        },
      );
    },
    /**
     * Ignore each answer still in flight. The component that owns the loader calls this when it
     * unmounts. A later `load` reads again, so a remount in development Strict Mode still loads.
     */
    detach() {
      active.clear();
      for (const facet of dashboardTaskFacetNames) {
        if (states[facet].loading) update(facet, { loading: false });
      }
    },
  };
}
