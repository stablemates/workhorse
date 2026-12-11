# Security policy

This policy states how to report a vulnerability in Workhorse privately, what happens after a
report, and which versions receive fixes. It is limited to what the project can honour today.
[ADR 0058](docs/decisions/0058-fix-the-current-line-and-gate-floors-on-upstream-end-of-life.md)
records the decisions behind it.

## Report a vulnerability

Report a vulnerability through
[GitHub private vulnerability reporting](https://github.com/stablemates/workhorse/security/advisories/new).
The report opens a private advisory that only the maintainers can read. Do not open a public
Issue, a pull request, or a discussion for a suspected vulnerability.

Include the affected package and version, the steps that reproduce the problem, and its impact.
A proof of concept helps but is not required.

There is no bug bounty. The maintainers credit the reporter in the advisory unless the reporter
asks otherwise.

## What happens after a report

1. **Acknowledgement, within five business days.** The acknowledgement names the maintainer who
   owns the report and the next step.
2. **Triage, within ten business days.** The maintainers confirm or reject the report, assign a
   severity, and tell the reporter both. Severity is CVSS v4.0 as scored on the advisory.
3. **Fix.** The targets below are targets, not commitments. When one is missed, the maintainers
   tell the reporter and say why rather than letting the date pass in silence.

   | Severity         | Target                                             |
   | ---------------- | -------------------------------------------------- |
   | Critical or High | A release within 14 days of triage                 |
   | Medium           | The next scheduled release                         |
   | Low              | Recorded, and fixed when that code is next touched |

4. **Disclosure.** The maintainers agree a disclosure date with the reporter. The embargo runs
   until the fix is published, and the maintainers cap it at 90 days from acknowledgement: after
   that the advisory is published whether or not a fix has shipped, so an unfixed problem is not
   hidden indefinitely. A reporter who wants to disclose earlier should say so at triage.
5. **Advisory.** GitHub is the CVE Numbering Authority (CNA) for this repository. Publishing the
   advisory does not request a CVE. When the maintainers publish the advisory, they also request
   the CVE as a separate action. They click **Request CVE** on the advisory, or they call
   `POST /repos/stablemates/workhorse/security-advisories/{ghsa_id}/cve`. GitHub reviews the
   request. If the advisory is eligible, GitHub then assigns the CVE ID.

   One vulnerability gets one CVE and one advisory per affected ecosystem, because a GitHub
   advisory names a single ecosystem. Workhorse publishes to npm, PyPI, the Go module proxy,
   crates.io, RubyGems, and Maven Central. Each fix is also recorded in the affected changelog.

No third-party security audit of Workhorse has taken place. Every review referenced by this project
is a maintainer review. The dashboard server is the one component that serves HTTP to a browser, and
[`docs/dashboard-security-review.md`](docs/dashboard-security-review.md) is the checklist its review
walks. That file also states when a pull request has to re-walk a row.

The npm, PyPI, Go, Rust, Ruby, Maven, and NuGet dependency trees are scanned on each run of CI:
`pnpm npm:vuln` for npm, `pnpm python:vuln` for PyPI, `pnpm go:vuln` for the Go module,
`pnpm rust:vuln` for the Rust crate, `pnpm ruby:vuln` for the Ruby gem, `pnpm jvm:vuln` for the
runtime class paths of the three JVM artifacts, and `pnpm dotnet:vuln` for the graph that a caller
of the four .NET packages resolves at their floors. An advisory the scan reports fails the build
until it is fixed or accepted in writing with a review date. The .NET scan has no acceptance list,
so an advisory in the .NET graph fails the build until it is fixed. `pnpm tooling:vuln` scans the npm
development tree, the Python development and build tooling, and the libraries of the JVM Gradle
build in a separate lane. That lane runs in
CI and again before each release is built for publication, and its acceptances cannot answer an
advisory in a published tree. An advisory can be published after the main CI run, so each release
build runs `pnpm npm:vuln` again before that lane. The npm scan of that lane then reads the report
that `pnpm npm:vuln` judged.
[`docs/dependency-advisories.md`](docs/dependency-advisories.md) states that policy.

The JVM build checks each artifact that it downloads, because the release stage signs the JVM
artifacts in that build. [`jvm/gradle/verification-metadata.xml`](jvm/gradle/verification-metadata.xml)
holds the sha256 checksum of each Gradle plugin and library that the build resolves. If an artifact
has no entry or differs from its checksum, Gradle stops the build. To change a Gradle dependency or
plugin, do these steps:

1. Change the version in `jvm/gradle/libs.versions.toml`.
2. Run `pnpm jvm:verification-metadata`.
3. Read the changed entries, and commit them with the version change.

Each release consumer in `jvm/release-consumer/` has its own `gradle/verification-metadata.xml`,
and the same command writes it. That file trusts the `run.workhorse` group with no checksum,
because the consumer takes those artifacts from a staging directory or from Maven Central. It holds
the sha256 checksum of each other plugin and library.

CI runs `pnpm jvm:verification-metadata:check`. It fails if a file is not current.

## Supported versions

**A fix ships on the highest published minor of the current major of each affected line, and
nowhere else.** There are no maintenance branches, no backports, and no long-term-support
designation. An older minor does not receive a fix; upgrade to the current line to receive one.

The affected lines are the ones that contain the vulnerable code. Every release publishes all seven
lines at one version, as one release train. If the defect is in one SDK, the fix ships in a release
train like any other release. Each other line publishes the same version with no change, a
version-only release
([ADR 0106](docs/decisions/0106-keep-the-release-lines-in-lockstep-after-1-0-0.md)).

The seven lines are these:

- The ten `@stablemates/workhorse*` npm packages, released in lockstep.
- The `stablemates-workhorse` Python distribution.
- The `github.com/stablemates/workhorse/go` module.
- The `workhorse` Rust crate.
- The `stablemates-workhorse` Ruby gem.
- The three `run.workhorse` JVM artifacts for Java, Kotlin, and Spring Boot. Maven Central serves
  them with one version.
- The four .NET packages `Workhorse`, `Workhorse.Hosting`, `Workhorse.EntityFrameworkCore`, and
  `Workhorse.AspNetCore`. nuget.org serves them with one version.

[`docs/compatibility.md`](docs/compatibility.md) defines the supported runtimes.
[`docs/releasing.md`](docs/releasing.md) defines the release process.

**A fix reaches a database only at or above the supported schema floor, which is schema 6, the
`0.2.0` baseline.** The `0.1.x` line had no production install and is not carried forward, so the
migration chain begins at that baseline and `workhorse schema migrate` refuses a database below it
([ADR 0073](docs/decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)). An operator
on a `0.1.x` database reaches the baseline with `0.2.1`, which is the last release that migrates
one, and upgrades from there.

This single-line policy is affordable because every Workhorse upgrade is an ordinary rolling
deployment. A minor adds, a major adds, and the one destructive act is a contract step the operator
runs on their own schedule
([ADR 0057](docs/decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).
Upgrading to receive a fix therefore asks for a package bump and a `workhorse schema migrate` that
only adds.

Migration 0025 is the one exception. It is a contract step that 0.5.0 ships, so a database from
before 0.5.0 crosses it offline, with the
[0.5.0 upgrade steps](CHANGELOG.md#050--2026-09-28).

## How a fix ships

A fix ships as a new, higher version. A published version is never re-tagged or replaced. When a
release carries a security, secret, privacy, or legal exposure, the maintainers also deprecate the
npm release, yank the PyPI release, retract the Go version, yank the crates.io version, or yank the
RubyGems version, and rotate or revoke any affected credential. Removal does not reverse prior
access, so treat every published artifact as permanently observable.

Maven Central never deletes a published version, so the maintainers cannot remove a defective JVM
version. For a defective Maven Central version, the maintainers publish a higher fixed version and
publish an advisory that names the defective version. They also rotate or revoke any affected
credential.

## Safe harbour

The maintainers will not pursue a reporter who investigates in good faith against an installation
the reporter controls, stays within that installation, and reports privately through the form
above.

That does not extend to the public demo host or to `workhorse.run`. Those are single shared
installations, and traffic against them is indistinguishable from an attack on the project's own
service. Run your testing against your own database.

## Scope

The policy covers the published packages and this repository's source.

Out of scope, so that nobody spends effort on it:

- **A third party's deployment of Workhorse.** Reports about a running installation belong to the
  operator of that installation, not to this project.
- **A dependency advisory with no reachable path through Workhorse's own code.** Open an ordinary
  Issue; the maintainers move the range in a normal release.
- **Resource exhaustion an operator can produce against their own database** with credentials they
  already hold. Workhorse gives an operator the database; it does not defend the database from
  them.
