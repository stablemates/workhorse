# ADR 0146: Allow negative task priorities

- **Status:** Accepted
- **Date:** 2026-12-16
- **Amends:** [ADR 0075](0075-shape-the-ruby-sdk-as-one-gem-with-an-active-job-adapter.md)

## Context

An application sends reminders at the default priority of 0. It also runs a scan in the same queue.
If 0 is the lowest priority, every producer of reminders must change to let the scan run last.

## Decision

Accept integers from -100 through 100 on both tiers, in schedules and in the Active Job adapter.
Keep the default at 0. Keep the descending sort and the existing order for equal priorities.
A negative priority does not change a budget or reserve worker slots. A continuous supply of higher
priority tasks can prevent a scan from starting.

## Migration

Replace each priority check in one statement under its original name. Every value from 0 through 100
still passes. Use `NOT VALID` to avoid a table scan under the exclusive lock. Validate each check in
the next transaction before the SQL functions accept negative priorities. The new clients require schema 142.

Upgrade all workers, producers and dashboard hosts before you use a negative priority.
Reload open dashboards. Older hosts reject a page cursor that contains a negative priority.
Keep priorities at 0 or higher during a rolling upgrade. Existing tasks keep their priority.
