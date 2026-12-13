import type { IconProps } from "@phosphor-icons/react";

export function HumanDecisionIcon({ size }: Pick<IconProps, "size">) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="9.2" cy="8.6" r="4.45" />
      <path d="M2 19.5c1.7-6.6 12.7-6.6 14.4 0m-.2-8.9 2.1 2.1 4-4" />
    </svg>
  );
}

export function ParallelPathsIcon({ size }: Pick<IconProps, "size">) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.25}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 7h17m-4-4 4 4-4 4M3 17h17m-4-4 4 4-4 4" />
    </svg>
  );
}
