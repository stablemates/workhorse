# Dependency advisories

A dependency advisory is a published report of a defect, often a vulnerability, in a package
version. This page states how each Workhorse package line finds an advisory in its dependencies,
and when an advisory blocks a build or a release.

[Compatibility and support boundary](compatibility.md) states the dependency ranges that each line
declares, and [`SECURITY.md`](../SECURITY.md) states how to report a vulnerability in Workhorse.

## Which examples does Scorecard exclude?

The OpenSSF Scorecard Vulnerabilities check uses OSV-Scanner. Each framework example with a
separate dependency tree has an `osv-scanner.toml` next to its manifest or lockfile. The file
excludes vulnerability reports for that directory only. It also applies to local OSV-Scanner runs.
It does not exclude dependencies from the SDK scans, even when an SDK uses the same package.

CI checks the Go example modules with `pnpm go:vuln`, the Ruby example bundle with
`pnpm ruby:vuln`, and the Python projects and TypeScript example workspace with `pnpm tooling:vuln`.
These checks do not use the OSV-Scanner exclusions.

## Scan each package line

Each language line fails its build on an advisory in its own dependency tree. `pnpm npm:vuln`
covers npm, `pnpm python:vuln` covers PyPI, `pnpm go:vuln` covers the Go module, and
`pnpm rust:vuln` covers the Rust crate, `pnpm ruby:vuln` covers the Ruby gem, `pnpm jvm:vuln`
covers the three JVM artifacts, and `pnpm dotnet:vuln` covers the four .NET packages. `pnpm check`
runs all seven, and so does the `static` task in
`.github/workflows/ci.yml`. The release workflow runs `pnpm ruby:vuln` again inside
`pnpm ruby:release-check`. The build jobs of both release workflows also run `pnpm npm:vuln` again,
as the paragraphs about `pnpm tooling:vuln` below tell.

`pnpm npm:vuln` runs `pnpm audit --prod` and fails on every advisory it reports, whatever the
severity. Severity describes the advisory rather than this repository's exposure to it, so a
severity threshold would both hide advisories that matter here and fail on ones that cannot. An
advisory passes only with an entry in `scripts/npm-advisory-acceptances.json` stating why it does
not block a release and the date the decision expires. The check fails once that date passes, when
an entry stops matching anything, and when an accepted advisory starts reaching a workspace package
the entry does not name — which is how an advisory outside the published closure gets caught the
day it enters it.

The packed-release gate in `typescript/core/test/packed-packages.ts` scans a second tree. It
installs the packed tarballs into a throwaway consumer and audits that, so it reads the resolution
someone installing the release receives rather than the one this repository's lockfile pins. Both
scans call `readAuditReport` in `scripts/audit-npm-dependencies.ts`, so an advisory service that
never answered is refused in one place and never read as a clean tree. The packed scan fails on a
high or critical advisory that no acceptance names a published package for; `pnpm npm:vuln` remains
the scan with no severity threshold. A release therefore needs an answer from the advisory service
twice, which is deliberate: the two trees can hold different versions of the same dependency.

`pnpm rust:vuln` runs `cargo deny check advisories` against the root `Cargo.lock`. `mise.toml` pins
the cargo-deny version, and `deny.toml` holds its configuration. The graph includes every feature
of the published crate, because a consumer can enable any of them. The scan fails on every RustSec
entry that reaches the lockfile, whatever its kind: a vulnerability, an unmaintained crate, or an
unsound API. A reported entry passes only when `scripts/rust-advisory-acceptances.json` states a
reason and a review date for it. The check fails once that date passes, and when an entry stops
matching anything. cargo-deny's own `ignore` list stays empty, because it carries no review date.

cargo-deny exits non-zero both on an advisory and on an advisory database it could not fetch.
`scripts/audit-rust-dependencies.ts` tells them apart by the summary record a completed check
writes. Without that record, the scan reports the unreachable database and names no acceptance
entry as stale.

`pnpm go:vuln` checks the SDK module and each of the Bun, GORM and sqlx example modules.

`pnpm ruby:vuln` runs bundler-audit, locked in the gem's own bundle, against `ruby/Gemfile.lock`,
`ruby/frameworks/sequel/Gemfile.lock` and every locked Rails gemfile under `ruby/gemfiles/`.
Dependabot does not update the Rails lockfiles. The scan fails on every advisory that reaches a
lockfile, whatever its criticality, and on a gem source fetched without TLS. A reported advisory
passes only when `scripts/ruby-advisory-acceptances.json` states a reason and a review date for it.
The check fails once that date passes, and when an entry stops matching anything in any lockfile.
An entry without a reason, or whose review date is not a real calendar date, fails the check before
any advisory is judged. bundler-audit's own `ruby/.bundler-audit.yml` ignore list is refused, because it carries no review
date.

bundler-audit reads a local copy of the ruby-advisory-db and reports a clean lockfile when that
copy is empty. `scripts/audit-ruby-dependencies.ts` therefore refreshes the database with
`bundle-audit update` first. It refuses the run when the refresh fails, when the database holds no
advisories, or when it is not a git checkout that a refresh can move. bundler-audit silently skips
a directory it cannot list, so the script also reads every advisory directory and file itself. An
unreadable one refuses the run. Each refusal names the database and no acceptance entry as stale.

`pnpm jvm:vuln` runs `scripts/audit-jvm-dependencies.ts`. The JVM build has no lockfile.
`jvm/gradle/verification-metadata.xml` holds the sha256 checksum of each artifact that the `jvm/`
build resolves, and Gradle refuses an artifact that differs from it.
`pnpm jvm:verification-metadata:check` fails if that file is not current. `pnpm check` runs it, and
the CI `jvm-verification-metadata` job runs it on the Java floor. That file does not decide what a
caller resolves, because the caller's own conflict resolution selects the versions from the POM and
the Gradle module metadata of each artifact.

Thus the scan reads the runtime classpaths that a caller resolves, and its consumer build has no
verification metadata. The script publishes `workhorse`, `workhorse-kotlin`, and
`workhorse-spring-boot-starter` to a scratch Maven repository. Then the consumer build in
`scripts/jvm-dependency-scan/` resolves each artifact for Java 21, with no optional feature, with
each optional feature, and with all features together. The scan reads the union of these
classpaths and asks the OSV database about each module on them. It does not read the modules of
`run.workhorse`.

The JVM scan fails on every advisory that reaches a classpath, whatever its severity. It skips an
advisory that OSV marks as withdrawn. A reported advisory passes only when
`scripts/jvm-advisory-acceptances.json` has an entry for that advisory and module, with a reason and
a review date. The check fails when that date has passed, and when an entry matches nothing on any
classpath. An entry without an advisory, a module, or a reason, or whose review date is not a real
calendar date, fails the check before any advisory is judged.

OSV answers an unknown module with no advisory, so an empty answer cannot show a clean classpath.
Each query batch therefore also asks about a canary module with a known advisory. If OSV does not
report that advisory, or if OSV does not answer, the script refuses the run. The refusal names the
database and no acceptance entry as stale.

Every restore of a .NET project runs NuGet Audit. `dotnet/Directory.Build.props` sets `NuGetAudit`,
`NuGetAuditMode` to `all`, and `NuGetAuditLevel` to `low`, and makes NU1901 to NU1904 errors. So
each advisory against a direct or a transitive package fails the restore, whatever its severity.
That includes the test packages, such as `Microsoft.Extensions.Hosting` and
`Npgsql.EntityFrameworkCore.PostgreSQL`. NU1900 says that the advisory data did not load. It stays a
warning in a build, so that a build from the package cache works without the network.

`pnpm dotnet:vuln` runs `scripts/audit-dotnet-dependencies.ts`. The floor consumer in
`dotnet/floor-consumer/` references the four packages and nothing else. So its restore resolves each
shipped dependency at the floor that `dotnet/Directory.Packages.props` states, as a caller gets it.
The consumer makes NU1900 and NU1905 errors, so its restore fails when the advisory data does not
load. The script refuses a shipped dependency that the consumer does not resolve at its floor. Then
it runs `dotnet list package --vulnerable --include-transitive`, and fails on every advisory that
the listing reports. It also refuses a listing that did not read the advisories of nuget.org. The
.NET scan has no acceptance list. An advisory fails the scan until a raised floor fixes it.

`pnpm tooling:vuln` audits the build and publication tooling, in a lane separate from the seven
production gates. [ADR 0058](decisions/0058-fix-the-current-line-and-gate-floors-on-upstream-end-of-life.md)
records why. `pnpm tooling:vuln` runs three scans:

- The npm scan runs `pnpm audit` in the main workspace and in `typescript/frameworks/`,
  with development dependencies included.
- The Python scan runs `pip-audit` on the SDK lockfile and each lockfile under `python/frameworks/`.
  Each uv export includes every dependency group. The scan also checks `python/build-constraints.txt`,
  which pins the Python build backend.
- The JVM scan asks the OSV database about each component of
  `jvm/gradle/verification-metadata.xml`. It also asks about each component of the verification
  metadata of the three release consumers, in `jvm/release-consumer/`. These files hold each
  artifact that the Gradle builds resolve: the plugin classpath, each configuration, and the
  detached configurations. Thus the JVM scan reads the libraries that the Gradle plugins load into
  the build that signs the release.

`pnpm tooling:vuln` runs all three scans. `--scan npm`, `--scan python`, and `--scan jvm` select
scans, for example `pnpm tooling:vuln --scan npm --scan python`. The command runs each selected scan,
also when one of them fails. Then it reports each failure together and exits non-zero. Thus each
workflow runs its selected scans in one step, and a finding of one scan does not stop another scan.

`pnpm check` runs `pnpm tooling:vuln`. In the `jvm` CI lane, the `static` task in
`.github/workflows/ci.yml` runs `pnpm tooling:vuln`. In a CI run without the `jvm` CI lane, it runs
the npm and Python scans only, because the JVM scan needs Gradle and Java.

Each release build runs the scans for the tooling that it runs, before anything is built for
publication. The advisory service can publish an advisory after the main CI run. Thus the release
builds run these steps in this order:

1. The build job of `release.yml` runs `pnpm npm:vuln` and `pnpm jvm:vuln`. Then it runs the npm
   and JVM scans. Then it runs the release checks.
2. The build job of `release-python.yml` runs `pnpm npm:vuln`. Then it runs the npm and Python
   scans. Then it runs `pnpm python:release-check`, which runs `pnpm python:vuln`.

A step that fails stops the job, so the job builds nothing for publication. The packed scan of
`pnpm npm:release-check` refuses only a high or critical advisory. Thus it does not replace
`pnpm npm:vuln`, which refuses a moderate advisory that its list does not accept (SM-2114).

In each release build, `pnpm npm:vuln --report-file <file>` writes the report that it judged, only
when it passes. The npm scan reads that file with `--npm-production-report <file>`, and it does not
ask the service for a second production report. Thus the report that removes a finding from the
tooling list is the report that the production list judged. One answer of the service cannot let an
advisory pass both gates. The npm scan refuses a missing file, a file that is not JSON, and a report
that did not reach the service or has no advisory object.

The npm scan in `scripts/audit-tooling-dependencies.ts` compares each advisory ID and full dependency
path with the production report. The production list judges each pair in that report. The tooling
list judges each other pair in the full report. If the same advisory has both paths in one workspace
package, each list must name that package. A tooling entry cannot name a package that has only a
production path for that advisory.

The Python scan leaves each advisory in the production report to the production gate. The JVM scan
uses the rule below. Each tooling finding needs a reason and a review date in
`scripts/tooling-advisory-acceptances.json`. That file has an `npm`, a `python`, and a `jvm` section.
A `jvm` entry names the OSV advisory and the `group:name` module, as an entry for `pnpm jvm:vuln` does.

An entry fails the check on the day after its review date, and when it stops matching anything.
A tooling acceptance never lets a production finding pass. Before the scan checks any advisory, it
refuses an entry without a reason or a valid review date. A `jvm` entry also fails the check
when its module is not `group:name`. A scan that does not finish judges no entry of its section, so
its entries do not read as stale.

pip-audit exits non-zero both on an advisory and on a scan it could not finish. The script refuses a
run whose report lists no dependencies, and names no acceptance entry as stale. It also refuses a
report in which pip-audit skipped a dependency. A skipped dependency has no advisories, and would
otherwise read as clean. The SDK, each framework example, and the build backend use separate
environments. Each has its own pip-audit run because they can pin different versions.

Without `--npm-production-report`, the npm scan asks the advisory service for a second production
report. CI and `pnpm check` use this form. The second report can differ from the report that
`pnpm npm:vuln` judged. Thus the npm scan also judges each finding of the production report that it
uses against `scripts/npm-advisory-acceptances.json`, with the rules of `pnpm npm:vuln`.
If the service publishes an advisory after `pnpm npm:vuln` passed, the npm scan fails until the
production list accepts the advisory or a fix removes it. The npm scan does not check the
production list for stale entries, because a second report can have fewer paths. `pnpm npm:vuln`
does that, on its own report.

For the JVM scan, the production scan is `pnpm jvm:vuln`, and the production list is
`scripts/jvm-advisory-acceptances.json`. The JVM scan judges each finding by its advisory and module.
The production list judges an advisory and module when the caller report of `pnpm jvm:vuln` has
them. It also judges an advisory and module when it has an entry for them. The tooling list judges
each other advisory and module. A tooling entry for an advisory and module that the production list
judges fails the JVM scan.

The production list accepts a finding when an entry names the same advisory and module. The version
of the module is not part of the match. The entry stops accepting the finding on the day after its
review date. The finding then stays with the production list, and it fails. A module that only the
build loads needs a tooling entry. `pnpm jvm:vuln` refuses a production entry that matches nothing
on its caller report.

To get the caller report, the JVM scan resolves the caller classpaths as `pnpm jvm:vuln` does. That
resolution builds the three artifacts with Gradle. Thus the JVM scan does it only when it has a
finding or an entry to judge.

That resolution asks OSV again, so its answer can differ from the answer that `pnpm jvm:vuln`
judged. If OSV publishes an advisory between the two scans, the caller report of the JVM scan has
it. The production list then judges the build findings of that advisory and module. If the
production list does not accept them, the JVM scan fails.

In that case, one run can fail with each placement of the acceptance. `pnpm jvm:vuln` did not see
the advisory, so it refuses a new production entry as stale. The JVM scan saw it, so it refuses a
tooling entry as a duplicate. The run fails closed, so no advisory passes without a decision. To
recover:

1. Add the entry to `scripts/jvm-advisory-acceptances.json`.
2. Run `pnpm jvm:vuln` and the JVM scan again.

Then both reports have the advisory, and both gates pass.

If OSV removes an advisory between the two scans, the caller report of the JVM scan does not have
it. An entry of the production list still keeps the advisory and module with that list. Thus no
tooling entry is necessary. A finding that neither list accepts fails the JVM scan, so the order of
the two gates in a workflow is not important.

The JVM scan checks the tooling list for stale entries against the findings that the tooling list
judges. It does not check the production list for stale entries. `pnpm jvm:vuln` does that, on its
own caller report.

The JVM scan asks OSV about the canary module in each query batch, as `pnpm jvm:vuln` does. Both
scans refuse an OSV answer with a page token that is not a string. The JVM scan reads each metadata
file with an XML parser. It refuses a file that is not well-formed XML, and a file that has no
component.

uv.lock does not pin the build backend, and `python/pyproject.toml` accepts a range of hatchling
versions. `ci.yml` and `release-python.yml` set `UV_BUILD_CONSTRAINT` to
`python/build-constraints.txt`, so every editable build in CI uses the backend the lane audits.

Fixing beats accepting. Prefer a lockfile bump, then a declared-range bump; write an entry only when
no released version carries the fix, or when the path is provably outside what this repository
publishes. [`SECURITY.md`](../SECURITY.md) states the triage window and fix target per severity.
