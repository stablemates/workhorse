const countFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/**
 * Exact counts read with grouped digits. The locale is fixed so a count reads
 * the same in every browser and in tests; estimated row counts use `formatRows`.
 */
export function formatCount(count: number): string {
  return countFormatter.format(count);
}

export function describeCount(count: number, accuracy?: "estimate" | "lowerBound") {
  const digits = formatCount(count);
  if (accuracy === "estimate") return { label: `~${digits}`, title: "PostgreSQL estimate" };
  if (accuracy === "lowerBound") return { label: `≥${digits}`, title: `At least ${digits} tasks` };
  return { label: digits, title: undefined };
}
