import type { ClaimOptions, Queue } from "../../src/index.js";

function unfiltered(options: ClaimOptions = {}): ClaimOptions {
  const { taskTypes: _taskTypes, ...rest } = options;
  return rest;
}

/**
 * Wraps `queue` so that each claim of a worker leaves out its task types (SM-2085). A worker of
 * this release names the types of its handlers in each claim, so it does not claim a task of
 * another type. A test of the release of such a task uses this wrapper. It stands in for a worker
 * of an earlier release, whose claims named no types.
 */
export function withoutTaskTypeFilter(queue: Queue): Queue {
  return new Proxy(queue, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === "claimMany" || property === "claimFast") {
        const claim = value as Queue["claimMany"];
        return (workerId: string, limit: number, options?: ClaimOptions) =>
          claim.call(target, workerId, limit, unfiltered(options));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
