# Cron occurrence dialect

`cron_occurrences_v1` is the normative evaluator for every Workhorse SDK. Workers own the cadence
that offers schedule work, while PostgreSQL parses each definition and returns due occurrence
instants.

Expressions have five fields (`minute hour day-of-month month day-of-week`) or six fields with
seconds first. Fields accept `*`, comma lists, inclusive ranges, and `/step`. Month names are
`JAN` through `DEC`; weekday names are `SUN` through `SAT`; weekday `7` aliases Sunday. A lone `?`
is a wildcard in either day field. If both day fields are wildcards, `*` or `?`, every date matches.
Thus `0 12 * * ?`, `0 0 12 * * ?`, and `0 12 ? * ?` each match every day at 12:00. Before schema
version 94, an expression with `?` in day-of-week and a wildcard day-of-month matched no date.

The day fields follow ordinary cron OR semantics. If both are restricted, a date matches when
either field matches. `L` in day-of-month selects the last date. `<weekday>L` selects the last
named weekday. `<weekday>#<ordinal>` selects that weekday's ordinal occurrence in the month.

An `H` token selects a stable value. PostgreSQL hashes UTF-8
`${expression}:${fieldIndex}:${tokenIndex}` with SHA-256, reads the first four digest bytes as an
unsigned big-endian integer, and reduces it within the field or declared `H(lower-upper)` range.
`H/step` selects the stable start of a stepped range. Field and token indexes are zero-based.

The supported descriptors are `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`,
`@midnight`, and `@hourly`. Workhorse rejects runtime-specific descriptors such as `@every` and
`@weekends`.

Each definition stores an IANA timezone. PostgreSQL advances a nonexistent wall time across a
daylight-saving gap and selects the first instant when a wall time repeats. Thus an interval
expression, such as `* * * * *`, `*/5 * * * *`, or `0 * * * *`, fires in the first pass of a
repeated hour and fires nothing in the second pass. In `America/New_York` on 2027-11-07,
`0 * * * *` returns `05:00Z` (01:00 EDT) and then `07:00Z` (02:00 EST). The second pass of the
local hour 01:00, from `06:00Z` to `06:59Z`, gets no instant. Use `UTC` for an interval schedule
that must not have this gap. Occurrences have
one-second precision. If several wall-clock fields normalize to the same instant, PostgreSQL emits
that instant once. A new evaluator can return the latest occurrence at or before `now`: the
greatest instant, which across a gap is not always the last wall-clock time. In
`Australia/Lord_Howe` on 2026-10-04, 02:20 falls in the half-hour gap and resolves to `15:50Z`,
and 02:40 resolves to `15:40Z`. At `17:00Z` the latest occurrence is `15:50Z`. An evaluator
with a durable position returns occurrences strictly after that position and at or
before `now`. A schedule's catch-up policy selects the position and result: `skip` returns the
occurrences after the position that are not older than `now` minus the supported delay,
`GREATEST(60 seconds, 2 × evaluation_window_ms)`, capped by the supplied catch-up limit. It records
the older occurrences it skips on the definition row. `latest` returns only the most recent missed
occurrence, and `all` returns ordered occurrences capped by the supplied catch-up limit. The search horizon is 128 years.

[`cron-occurrences.json`](cron-occurrences.json) is the executable fixture for these rules.
