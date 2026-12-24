import { describe, expect, it } from "vitest";
import { shownFacetOptions } from "./components/facet-select.js";
import {
  filterRequest,
  filterValuesIgnored,
  listingMatchesSelection,
  parseFilterValues,
} from "./filter-values.js";

const none = { queues: [], workers: [], taskTypes: [] };

describe("filters with several values", () => {
  it("keeps the first 20 distinct values of an address and drops invalid ones", () => {
    const parameters = new URLSearchParams([
      ["queue", " a "],
      ["queue", "a"],
      ["queue", " "],
      ["queue", "x".repeat(201)],
      ...Array.from({ length: 25 }, (_unused, index) => ["queue", `q${index}`]),
    ]);
    const { queues } = parseFilterValues(parameters);
    expect(queues).toHaveLength(20);
    expect(queues.slice(0, 2)).toEqual(["a", "q0"]);
  });

  it("uses the single field for one value, so an older schema applies it", () => {
    expect(filterRequest({ ...none, queues: ["a"], workers: ["w1", "w2"] })).toEqual({
      queue: "a",
      worker: null,
      taskType: null,
      workers: ["w1", "w2"],
    });
  });

  it("detects a schema that ignored several values", () => {
    expect(filterValuesIgnored({ ...none, queues: ["a", "b"] }, {})).toBe(true);
    expect(filterValuesIgnored({ ...none, queues: ["a", "b"] }, { queues: ["a", "b"] })).toBe(
      false,
    );
    expect(filterValuesIgnored({ ...none, queues: ["a"] }, {})).toBe(false);
  });
});

describe("a listing that a bulk redrive can use", () => {
  const requested = { ...none, filter: "discarded", tags: [], search: null };
  const answer = { ...requested, queue: null, worker: null, taskType: null };

  it("accepts the answer to the current address, in any order and from an older schema", () => {
    expect(listingMatchesSelection(requested, answer)).toBe(true);
    expect(
      listingMatchesSelection(
        { ...requested, queues: ["b", "a"], tags: ["x"] },
        { ...answer, queues: ["a", "b"], tags: ["x"] },
      ),
    ).toBe(true);
    const older = { ...answer, queues: undefined, workers: undefined, taskTypes: undefined };
    expect(listingMatchesSelection({ ...requested, queues: ["a"] }, { ...older, queue: "a" })).toBe(
      true,
    );
  });

  it.each([
    ["one queue, before its answer", { queues: ["a"] }],
    ["one worker, before its answer", { workers: ["w1"] }],
    ["several queues that an older schema ignored", { queues: ["a", "b"] }],
    ["a tag", { tags: ["x"] }],
    ["a search", { search: "x" }],
    ["a different list", { filter: "completed" }],
  ])("refuses an unfiltered listing for %s", (_case, selected) => {
    expect(listingMatchesSelection({ ...requested, ...selected }, answer)).toBe(false);
  });
});

describe("options of a filter menu", () => {
  it("shows matches of the text, with selected values, before the answer arrives", () => {
    const state = { values: ["billing", "mail"], hasMore: false };
    expect(shownFacetOptions(state, ["old-billing"], " BILL").map((one) => one.value)).toEqual([
      "old-billing",
      "billing",
    ]);
  });

  it("shows at most 50 values and says when more match", () => {
    const values = Array.from({ length: 60 }, (_unused, index) => `queue-${index}`);
    const options = shownFacetOptions({ values, hasMore: false }, [], "queue");
    expect(options).toHaveLength(51);
    expect(options.at(-1)).toMatchObject({ disabled: true });
    expect(shownFacetOptions({ values: ["a"], hasMore: true }, [], "")).toHaveLength(2);
  });
});
