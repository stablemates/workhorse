import type { ChildTaskOptions, ChildTaskRequest, EnqueueOptions } from "../types.js";

const MAX_BUDGET_COST = 1_000_000;

export function budgetCostValue({
  budget,
  budgetCost,
}: Pick<EnqueueOptions, "budget" | "budgetCost">): number | undefined {
  if (budgetCost === undefined) return undefined;
  if (typeof budget !== "string" || budget.length === 0) {
    throw new TypeError("budgetCost requires a named budget");
  }
  if (!Number.isSafeInteger(budgetCost) || budgetCost < 1 || budgetCost > MAX_BUDGET_COST) {
    throw new RangeError(`budgetCost must be an integer between 1 and ${MAX_BUDGET_COST}`);
  }
  return budgetCost === 1 ? undefined : budgetCost;
}

export function childOptionsForComparison(options: ChildTaskOptions = {}): ChildTaskOptions {
  const budgetCost = budgetCostValue(options);
  if (options.cancelWithParent === false) {
    const { cancelWithParent: _policy, ...rest } = options;
    return { ...rest, budgetCost };
  }
  return budgetCost === options.budgetCost ? options : { ...options, budgetCost };
}

export function childSetForComparison(children: readonly ChildTaskRequest[]): ChildTaskRequest[] {
  return children.map((child) => ({
    ...child,
    options: childOptionsForComparison(child.options),
  }));
}
