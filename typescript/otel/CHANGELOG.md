# Changelog

## 1.5.0 — 2026-12-18

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit. This release changes only the version of the OpenTelemetry package.
The peer range on `@stablemates/workhorse` stays `>=1.0.0 <2.0.0`.

## 1.4.2 — 2026-12-15

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit. This release changes only the version of the OpenTelemetry package.
The peer range on `@stablemates/workhorse` stays `>=1.0.0 <2.0.0`.

## 1.4.1 — 2026-12-15

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit. This release changes only the version of the OpenTelemetry package.
The peer range on `@stablemates/workhorse` stays `>=1.0.0 <2.0.0`.

## 1.4.0 — 2026-12-14

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit. The peer range on `@stablemates/workhorse` stays `>=1.0.0 <2.0.0`.

- The `exception` event of a span holds only `exception.type` and `exception.escaped`, with no
  message and no stack trace (SM-2116). A span that does not record gets no event. The
  [1.4.0 entry of `CHANGELOG.md`](../../CHANGELOG.md#an-exception-event-of-a-span-holds-only-the-error-type) gives each change.

### Upgrade from 1.3.x to 1.4.0

The adapter alone needs no migration. If you also upgrade the core, it requires **schema v134** and SQL protocol 5.
Before migration, [check grants for restricted callers](../../docs/upgrading.md#function-grants-for-restricted-callers).
Pause affected callers if grants are missing. Even a 1.3.x process can finish a group without its callback.
A later grant does not retry a `callback_failed` event with code `42501`.
Run `workhorse schema migrate` through migration 0138 (schema 137) before you start the 1.4.0 core.
If you restrict `EXECUTE`, check the three new dashboard grants for outcome counts.
Grant and verify access before you resume callers.

## 1.3.0 — 2026-12-10

- No changes. This is a version-only release of the adapter. The npm packages, Python distribution,
  Go module, Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit.
  The core requires **schema v112**. The peer range on `@stablemates/workhorse` stays
  `>=1.0.0 <2.0.0`.

### Upgrade from 1.2.x to 1.3.0

The adapter has no code changes, so an upgrade of the adapter alone needs no migration. If the
deployment also upgrades `@stablemates/workhorse` to 1.3.0, run `workhorse schema migrate` from the
deployment pipeline before any process with the 1.3.0 core starts. Migration 0113 moves the schema
from version 111 to version **112**, and the SDK compatibility floor rises from **110** to **112**.
A process with the 1.2.x core keeps working on schema 112, because the schema still serves SQL
protocol 5. Thus the upgrade is a rolling deployment.

[The 1.3.0 entry of `CHANGELOG.md`](../../CHANGELOG.md) and
[the upgrade notes](../../docs/upgrading.md#upgrade-from-12x-to-130) give each change.

## 1.2.0 — 2026-12-08

- No changes. This is a version-only release of the adapter. The npm packages, Python distribution,
  Go module, Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit.
  The core requires **schema v110**. The peer range on `@stablemates/workhorse` stays
  `>=1.0.0 <2.0.0`.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 packages. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**. The
adapter has no code changes.

[The 1.2.0 entry of `CHANGELOG.md`](../../CHANGELOG.md) and
[the upgrade notes](../../docs/upgrading.md#upgrade-from-11x-to-120) give each change.

## 1.1.0 — 2026-12-05

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit. The core requires **schema v109**. The peer range on
`@stablemates/workhorse` stays `>=1.0.0 <2.0.0`.

- Re-bind OpenTelemetry metric observations when the global `MeterProvider` changes (#1336).
- Catch rejections from metric `collect()` callbacks so a failing collector does not leave an
  unhandled rejection (#1336).
- Guard error inspection against revoked proxies, null-prototype objects, and throwing getters
  (#1336).

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 packages. Migrations 0108, 0109, and 0110 move the
schema from version 106 to version **109**, and the SDK compatibility floor rises from **99** to
**109**.

[The 1.1.0 entry of `CHANGELOG.md`](../../CHANGELOG.md) and
[the upgrade notes](../../docs/upgrading.md#upgrade-from-10x-to-110) give each change.

## 1.0.0 — 2026-11-25

- No code changes. The peer range on `@stablemates/workhorse` is now `>=1.0.0 <2.0.0`, the major
  line, so the adapter installs beside each 1.x core. Before, it covered one minor line. The npm
  packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET packages
  release from one source commit. The core requires **schema v99**. 1.0.0 adds no migration, so the
  schema stays at version **106**. 1.0.0 is the first stable release: from 1.0.0, Semantic
  Versioning governs the OpenTelemetry instrument, span, and attribute names, and a 1.x minor or
  patch release does not rename or remove one. The package description no longer names the public
  beta.

### Upgrade from 0.17.x to 1.0.0

**Run the usual two steps.** Run `workhorse schema migrate` from the deployment pipeline, then roll
out the 1.0.0 packages. 1.0.0 adds no migration, so the command finds a current schema and changes
nothing. The schema stays at version **106**, and the SDK compatibility floor stays at **99**. The
adapter has no code changes.

[The 1.0.0 entry of `CHANGELOG.md`](../../CHANGELOG.md) and
[the upgrade notes](../../docs/upgrading.md#upgrade-from-017x-to-100) give each change.

## 0.17.0 — 2026-11-24

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.17.0 <0.18.0`, so the
  adapter installs beside the 0.17.0 core. The npm packages, Python distribution, Go module,
  Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit. The core
  requires **schema v99**. 0.17.0 adds no migration, so the schema stays at version **106**. Its
  0.17.0 entry in [`CHANGELOG.md`](../../CHANGELOG.md) gives the upgrade steps of the core and the
  telemetry changes.

### Upgrade from 0.16.x to 0.17.0

**Roll out the new processes. The schema does not change.** 0.17.0 adds no migration. The schema
stays at version **106**, and the SDK compatibility floor stays at **99**. The adapter has no code
changes.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the error status of the
`workhorse.handler` span, `workhorse.tasks.retried`, the redrive and cancellation counts, the
execution count, and the log events with the TypeScript records. Thus an alert or a dashboard that
you built on 0.16.0 numbers can move after the upgrade.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
They now carry the `workhorse.*` and `error.type` keys of the TypeScript records. A query that reads
only TypeScript records does not change for this reason.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more** (ADR 0076, SM-1833). The
number of plain claims and of fused claims for each completion changes, and a claim rate on a
dashboard can move.

[The 0.17.0 entry of `CHANGELOG.md`](../../CHANGELOG.md) and
[the upgrade notes](../../docs/upgrading.md#upgrade-from-016x-to-0170) give each change.

## 0.16.0 — 2026-11-22

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.16.0 <0.17.0`, so the
  adapter installs beside the 0.16.0 core. The npm packages, Python distribution, Go module,
  Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit. The core
  requires **schema v99**. Migration 0107 moves the schema from version 105 to version **106**. Its
  0.16.0 entry in [`CHANGELOG.md`](../../CHANGELOG.md) gives the upgrade steps of the core.

## 0.15.0 — 2026-11-21

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.15.0 <0.16.0`, so the
  adapter installs beside the 0.15.0 core. The npm packages, Python distribution, Go module,
  Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit. The core
  requires **schema v99**. Migration 0106 moves the schema from version 104 to version **105**. Its
  0.15.0 entry in [`CHANGELOG.md`](../../CHANGELOG.md) gives the upgrade steps of the core.

## 0.14.0 — 2026-11-13

There is no 0.13.0. A task queue does not tempt fate.

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.14.0 <0.15.0`, so the
  adapter installs beside the 0.14.0 core. The npm packages, Python distribution, Go module,
  Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit. The core
  requires **schema v99**. Migrations 0093 through 0105 move the schema from version 91 to version
  **104**. Its 0.14.0 entry in [`CHANGELOG.md`](../../CHANGELOG.md) gives the upgrade steps and the
  breaking changes of the core.

## 0.12.0 — 2026-11-07

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.12.0 <0.13.0`, so the
  adapter installs beside the 0.12.0 core. The npm packages, Python distribution, Go module,
  Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit. The core
  requires **schema v76**. Migrations 0091 and 0092 move the schema from version 89 to version
  **91**. Its 0.12.0 entry in [`CHANGELOG.md`](../../CHANGELOG.md) gives the upgrade step and the
  behavior changes of the core.

## 0.11.0 — 2026-10-28

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.11.0 <0.12.0`, so the
  adapter installs beside the 0.11.0 core. The npm packages, Python distribution, Go module,
  Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit. The core
  requires **schema v76**. Migrations 0088, 0089, and 0090 move the schema from version 86 to
  version **89**. Its 0.11.0 entry in [`CHANGELOG.md`](../../CHANGELOG.md) gives the upgrade
  step and the behavior changes of the core (SM-1857, SM-1864, SM-1884, SM-1899).

## 0.10.0 — 2026-10-26

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.10.0 <0.11.0`, so the
  adapter installs beside the 0.10.0 core.

## 0.9.0 — 2026-10-20

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.9.0 <0.10.0`, so the adapter
  installs beside the 0.9.0 core.

## 0.8.0 — 2026-10-13

- No code changes. The peer range on `@stablemates/workhorse` is `>=0.8.0 <0.9.0`, so the adapter
  installs beside the 0.8.0 core.

## 0.7.1 — 2026-10-09

- No changes. 0.7.0 never published to npm, so 0.7.1 is the first release with the 0.7.0 change
  below. The package releases at 0.7.1 to keep one version across the registries
  ([ADR 0050](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).

## 0.7.0 — 2026-10-09

- Extract a task's stored trace context onto `ROOT_CONTEXT`. A task without one starts a new trace
  instead of joining a span active in the worker (SM-1170).

## 0.1.0-beta.2

- Add explicit OpenTelemetry registration for Workhorse traces, metrics, logs, and queue observations.
