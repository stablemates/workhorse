function microseconds(utc: string) {
  const milliseconds = Date.parse(`${utc.slice(0, 23)}Z`);
  return BigInt(milliseconds) * 1_000n + BigInt(utc.slice(23, 26));
}

function duration(value: bigint) {
  if (value === 0n) return "0 s";
  if (value < 1_000n) return `${value} µs`;
  if (value < 1_000_000n) return `${Number(value) / 1_000} ms`;
  const minutes = value / 60_000_000n;
  const seconds = Number(value % 60_000_000n) / 1_000_000;
  return [
    minutes >= 1440n && `${minutes / 1440n} d`,
    minutes % 1440n >= 60n && `${(minutes / 60n) % 24n} h`,
    minutes % 60n !== 0n && `${minutes % 60n} min`,
    seconds !== 0 && `${seconds} s`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function attemptTiming(attempts: { startedAt: string; finishedAt: string }[]) {
  let range: { first: bigint; last: bigint } | undefined;
  const spans = attempts.map(({ startedAt, finishedAt }) => {
    const start = microseconds(startedAt);
    const finish = microseconds(finishedAt);
    if (finish < start) return null;
    range ??= { first: start, last: finish };
    if (start < range.first) range.first = start;
    if (finish > range.last) range.last = finish;
    return { start, finish };
  });
  const first = range?.first ?? 0n;
  const width = (range?.last ?? 0n) - first;
  const position = (time: bigint) =>
    width === 0n ? "0%" : `${(Number(time - first) / Number(width)) * 100}%`;
  return {
    total: range ? duration(width) : null,
    rows: spans.map(
      (span) =>
        span && {
          offset: duration(span.start - first),
          elapsed: duration(span.finish - span.start),
          left: position(span.start),
          right: position(span.finish),
        },
    ),
  };
}
