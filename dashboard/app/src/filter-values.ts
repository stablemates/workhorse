import {
  dashboardFilterValuesMax,
  type DashboardAppliedFilterValues,
} from "@stablemates/workhorse-dashboard-server/wire";

/** The queue, worker, and task type filters of a listing. An empty array does not filter. */
export interface FilterValues {
  queues: string[];
  workers: string[];
  taskTypes: string[];
}

export const noFilterValues: FilterValues = { queues: [], workers: [], taskTypes: [] };

const parameterNames = { queues: "queue", workers: "worker", taskTypes: "type" } as const;
const filterNames = ["queues", "workers", "taskTypes"] as const;

/**
 * Read the filters from an address. Each value is one parameter, because a queue name can contain a
 * comma. An address of an earlier release has one value for each filter and stays valid.
 */
export function parseFilterValues(parameters: URLSearchParams): FilterValues {
  const read = (name: (typeof filterNames)[number]) => {
    const values = parameters
      .getAll(parameterNames[name])
      .map((value) => value.trim())
      .filter((value) => value.length > 0 && [...value].length <= 200);
    return [...new Set(values)].slice(0, dashboardFilterValuesMax);
  };
  return { queues: read("queues"), workers: read("workers"), taskTypes: read("taskTypes") };
}

export function appendFilterValues(parameters: URLSearchParams, values: FilterValues): void {
  for (const name of filterNames) {
    for (const value of values[name]) parameters.append(parameterNames[name], value);
  }
}

function onlyValue(values: string[]): string | null {
  return values.length === 1 ? values[0]! : null;
}

/**
 * The filters as request fields. One value uses the single field, which each supported schema
 * applies. Only several values need the plural field of schema 148.
 */
export function filterRequest({ queues, workers, taskTypes }: FilterValues) {
  return {
    queue: onlyValue(queues),
    worker: onlyValue(workers),
    taskType: onlyValue(taskTypes),
    ...(queues.length > 1 ? { queues } : {}),
    ...(workers.length > 1 ? { workers } : {}),
    ...(taskTypes.length > 1 ? { taskTypes } : {}),
  };
}

/** True when the request named several values and the answer does not say that it applied them. */
export function filterValuesIgnored(
  requested: FilterValues,
  applied: DashboardAppliedFilterValues,
): boolean {
  return filterNames.some((name) => requested[name].length > 1 && applied[name] === undefined);
}

interface ListingAnswer extends DashboardAppliedFilterValues {
  filter: string;
  queue: string | null;
  worker: string | null;
  taskType: string | null;
  tags: readonly string[];
  search: string | null;
}

function appliedValues(several: string[] | undefined, one: string | null): string[] {
  return several ?? (one === null ? [] : [one]);
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

/** The filter values that a task listing applied, from an answer of any supported schema. */
export function appliedFilterValues(answer: ListingAnswer): FilterValues {
  return {
    queues: appliedValues(answer.queues, answer.queue),
    workers: appliedValues(answer.workers, answer.worker),
    taskTypes: appliedValues(answer.taskTypes, answer.taskType),
  };
}

/**
 * True when the listing on the screen answers the current address. The page keeps the previous
 * listing while a new one loads or after it fails, and an older schema ignores several values. A
 * bulk redrive of such a listing would act on tasks that the operator did not select.
 */
export function listingMatchesSelection(
  requested: FilterValues & Pick<ListingAnswer, "filter" | "tags" | "search">,
  answer: ListingAnswer,
): boolean {
  const applied = appliedFilterValues(answer);
  return (
    requested.filter === answer.filter &&
    requested.search === answer.search &&
    sameValues(requested.tags, answer.tags) &&
    filterNames.every((name) => sameValues(requested[name], applied[name]))
  );
}
