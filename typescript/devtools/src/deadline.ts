export interface Deadline {
  wall: number;
  monotonic: number;
}

export function deadlineAfter(milliseconds: number, limit?: Deadline): Deadline {
  const monotonic = performance.now();
  const wall = Date.now();
  const duration = limit
    ? Math.min(milliseconds, limit.wall - wall, Math.floor(limit.monotonic - monotonic))
    : milliseconds;
  return { wall: wall + duration, monotonic: monotonic + duration };
}

export function remaining(deadline: Deadline) {
  return Math.max(
    0,
    Math.min(deadline.wall - Date.now(), Math.ceil(deadline.monotonic - performance.now())),
  );
}
