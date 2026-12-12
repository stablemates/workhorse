# ADR 0058: Fix the current line only, and gate every floor on upstream end-of-life

- **Status:** Accepted
- **Date:** 2026-09-02
- **Assembled by:** [ADR 0059](0059-assemble-the-1-0-0-specification.md)
- **Amended by:** [ADR 0106](0106-keep-the-release-lines-in-lockstep-after-1-0-0.md) (a fix in one SDK
  releases every line, and each other line publishes a version-only release); the 2026-11-09
  amendment below (Active Job 8.0 left without a changelog notice); the 2026-11-17 amendment below
  (Go 1.25 left without a changelog notice); the 2026-12-10 amendment below (the JVM build tooling
  joins the tooling lane)
- **Related:** [ADR 0054](0054-define-what-1-0-0-promises.md),
  [ADR 0056](0056-set-the-1-0-0-exit-criteria.md),
  [ADR 0057](0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md),
  [ADR 0043](0043-public-ci-and-release-policy.md),
  WH-583,
  WH-576,
  WH-584

## Context

ADR 0054 named seven governed surfaces and said what breaking means on each. ADR 0056 set the six
gates that hold the tag. ADR 0057 settled how long a superseded function is retained and who removes
it. Between them, three questions a reader asks about a stable release are still unanswered, and all
three are about what the project owes a version that is already installed.

The first is which released versions receive fixes. `SECURITY.md` answers it for the beta — the
latest `0.x` minor of each line, nothing older — but that sentence is written against a line with no
compatibility promise. At 1.0.0 the reader is invited to pin, and "upgrade to get the fix" stops
being obviously free.

The second is what happens when a floor rises. Node.js 22, Python 3.12, Go 1.25, and PostgreSQL 15
are today's minimums, and `pg`, Psycopg, asyncpg, and pgx carry declared ranges. None of these is one
of ADR 0054's seven surfaces. Raising a floor makes no caller's code stop compiling, so the
TypeScript, Python, and Go surface tests all say "not breaking"; and yet it makes the release
uninstallable for somebody. A rule that answers "not breaking" to a question the reader is actually
asking is not an answer.

The third is the disclosure process itself. `SECURITY.md` states where to report and that the
maintainers acknowledge within five business days. After the acknowledgement it says nothing: no
severity scale, no fix target, no embargo limit, no statement about CVEs, no statement about what
the reporter may safely test, and no statement about what is out of scope. A reporter reading it
cannot tell whether their report will be answered in a week or a year.

WH-576's peer survey is the evidence base. Six of seven peers patch the latest line only, and the one
maintenance line in the set — pg-boss `v10` — exists because the upgrade path out of it had been
removed. Only Temporal states a support window at all. So a multi-line policy is not the expected bar
for a 1.0; the bar is stating the single-line policy plainly and making the upgrade that carries the
fix cheap enough that a single line is honest.

## Decision

### A fix ships on the current line, and only there

A fix ships as a new patch or minor on the **highest published minor of the current major** of every
affected language line. No other version receives it. There are no maintenance branches, no
backports, and no long-term-support designation, before or after 1.0.0.

This is affordable here for a reason peers do not have. ADR 0057 made every upgrade in the product's
life an ordinary rolling deployment: a minor adds, a major adds, and the one destructive act is a
contract step the operator runs on their own schedule. "Upgrade to the current line to receive the
fix" therefore asks for a package bump and a `workhorse schema migrate` that only adds — the same
procedure every other release uses — and never for the fleet-stopping event that forced pg-boss to
keep `v10` alive.

That reasoning is also the tripwire. A maintenance line is created only if this project ever ships a
release that an operator cannot take by rolling deployment. ADR 0054 and ADR 0057 forbid such a
release, so the condition is a check on those promises rather than a plan.

Scope across the three lines follows where the defect lives. A defect in the SQL schema, the
protocol, or anything else all three SDKs share is fixed on all three lines and published as one
release train. A defect in one SDK ships on that line alone, and the other two do not move.

### Raising a floor is a minor, and only upstream end-of-life may raise it

The runtime support matrix is **not** an ADR 0054 governed surface, and this ADR does not make it
one: the seven surfaces stay seven, and ADR 0056's first gate still asks for seven checks. The matrix
is governed by the rule below instead.

Raising the Node.js, Python, Go, or PostgreSQL floor is a **minor** release. It is never a major, and
never a patch. A floor rises only when the runtime being dropped has reached its **upstream end of
life**, as published by that project:

- **Node.js** and **Python** — the version is past its published end-of-life date.
- **PostgreSQL** — the major is past its community end-of-life date.
- **Go** — the release is older than the two the Go project supports, which is Go's own definition
  of unsupported.

The upstream schedule is the authority and this repository does not keep a competing one. Convenience
is not a reason: a runtime that is still supported upstream keeps its place in the matrix even when
dropping it would simplify the code.

Notice is what makes the minor honest. Before the minor that drops a version, the compatibility table
names it as scheduled for removal with the upstream date, and at least one published minor's
changelog says so. PostgreSQL takes two published minors of notice rather than one, because a
PostgreSQL major upgrade is a database migration the operator schedules rather than a package bump.

A floor raise is a minor because it cannot reach code that already runs. The operator on the dropped
runtime keeps the version they installed, which keeps working against the database it was built for;
what they lose is future releases, and every package manager in the three ecosystems already reports
that as a resolution result rather than a crash. Calling it a major would spend the whole 1.0-to-2.0
apparatus — a contract step, a twelve-month retention window — on a release that removes no API.

### Every dependency range moves in a minor, under the same rule

`pg`, Psycopg, asyncpg, and pgx move by the rule above, whichever direction they move in. Raising a
floor inside the declared major range is a minor. Widening the range to admit a new upstream major is
a minor, once CI exercises it. Narrowing the range to drop an upstream major is also a minor, and is
allowed only when that major is end-of-life upstream or is unusable — an unfixed advisory in that
major, for instance — with the same one-minor notice a runtime floor takes.

Narrowing a **peer** range is the same event as a floor raise and is treated the same way. The
consumer who cannot move keeps the version they installed; only the next release stops resolving for
them. Treating a peer narrowing as a major and a Node.js drop as a minor would be incoherent, because
the operator experiences one thing in both cases.

One dependency move is a major, and it is a major for an ordinary ADR 0054 reason rather than a new
one. `NewWorker(pool *pgxpool.Pool, options WorkerOptions)` puts a pgx type in the Go module's
exported signature, so moving to pgx v6 changes an exported identifier and requires
`github.com/stablemates/workhorse/go/v2`. The rule is general: a dependency whose types appear in a
governed surface moves that surface when it changes incompatibly, and the surface's own definition of
breaking decides the release. No equivalent exists on the TypeScript or Python lines, where `pg` and
Psycopg are bundled dependencies that a caller never names.

### The disclosure process is written down to the end

`SECURITY.md` states the whole path from report to advisory, not just the first step. It gains: a
severity scale and a fix target for each severity; a triage decision within ten business days; an
embargo that the reporter and the maintainers agree and that the maintainers cap at 90 days from
acknowledgement; a statement that GitHub is the CNA and that publishing the advisory requests a CVE;
a statement that one CVE gets one advisory per affected ecosystem, because a GitHub advisory names a
single ecosystem and Workhorse publishes to three; a plain statement that there is no bug bounty; a
safe-harbour paragraph naming what a reporter may test; and an out-of-scope list.

The fix targets are the honest ones for a project this size, stated as targets and not as
commitments: Critical and High within 14 days of triage, Medium in the next scheduled release, Low
recorded and fixed when the affected code is next touched. A missed target is reported to the
reporter with a reason rather than passed over.

Safe harbour covers testing against an installation the reporter controls. It does not cover the
demo host or `workhorse.run`, because those are single shared installations and load against them is
indistinguishable from an attack on the project's own service.

Out of scope, and stated so a reporter does not spend effort on it: any report about a third party's
deployment of Workhorse, which belongs to that operator; a dependency advisory with no reachable path
through Workhorse's own code, which is an ordinary Issue; and a resource-exhaustion result an
operator can produce against their own database with credentials they already hold.

### The dashboard-server review stays a gate, and gains a re-walk trigger

ADR 0056's fifth gate already requires a written review of
`@stablemates/workhorse-dashboard-server` against a committed checklist, with every High finding
resolved, every Medium resolved or accepted in writing, and `SECURITY.md` stating that no
third-party audit has taken place. That is confirmed here rather than reopened, and WH-625 executes
it.

What this ADR adds is what happens after the review, because a review that is true once and never
again is a date rather than a property. A pull request that changes authentication, session or
credential handling, the transport surface, or `dashboard/v1` procedure dispatch re-walks the
checklist rows that cover what it touched, and says so in the pull request. The checklist is
committed for exactly this reason, so the re-walk costs reading rather than rediscovery.

### The site gets one releases page, and no second security page

The site gets one new page that shows the three lines together: the current version of each line,
its release date, and which versions receive fixes. It exists because the support policy is
unreadable without it — "the highest published minor of the current major" is a rule, and a reader
cannot apply it without knowing what those three versions are, which today means visiting npm, PyPI,
and the Go module proxy.

The page is generated at build time from `CHANGELOG.md`, `python/CHANGELOG.md`, and
`go/CHANGELOG.md`. It is not hand-maintained, because a stale version table turns the published
security policy into a false statement, and the changelogs are already updated in the same commit
that cuts a tag.

The site gets no security page. Reporting happens through GitHub's private advisory form, which is on
GitHub, and `SECURITY.md` is rendered there beside it. A second copy on the site would be a second
place to drift. The releases page links to it.

## Amendment: build and publication tooling is inside the advisory gate, in its own lane (2026-09-30)

The out-of-scope list above sends a dependency advisory with no reachable path through Workhorse's
own code to an ordinary Issue. That held for consumers but left a gap. Development dependencies and
the Python build backend never reach a consumer. They do execute in CI and in the release jobs, next
to the credentials that publish every package. Before this amendment no gate read them:
`pnpm npm:vuln` audits only the production tree, and `pnpm python:vuln` exports the lockfile without
the development group.

That tooling is now inside the advisory gate. `pnpm tooling:vuln` audits it in a lane separate from
the production gates:

- **npm:** `pnpm audit` over the whole workspace, development dependencies included.
- **Python:** `pip-audit` over the uv export with every dependency group, and a separate run over
  `python/build-constraints.txt`, which pins the build backend. CI and the PyPI release build name
  that file in `UV_BUILD_CONSTRAINT`, so the backend they execute is the one the lane audits.

The CI `static` task runs the lane. Each release build runs it before anything is built for
publication. The PyPI build runs both halves. The build that publishes to npm, crates.io and RubyGems
installs no Python toolchain, so it runs the npm half, `pnpm tooling:vuln:npm`.

The lane keeps its own acceptance list, `scripts/tooling-advisory-acceptances.json`. Each entry needs
a reason and a review date, under the same rules as the production lists. The two lanes stay
separate so that a tooling decision can never answer a production finding. The lane leaves an
advisory the production scan reports to the production gate. A tooling entry that names such an
advisory fails the lane, and the production gate still fails until its own list answers.

A tooling advisory follows the same severity targets as any other. The exposure differs, so the
reason in an entry can differ: tooling that never runs in CI or in a release job is a fair reason
that would never pass for a published dependency.

## Amendment: Active Job 8.0 leaves the matrix without a changelog notice (2026-11-09)

Rails ended security support for 8.0 on 2026-11-07. No published minor's changelog had announced
that Workhorse would drop Active Job 8.0, so the notice rule above was not met. The table carried
the date, and the end-of-life check failed on the day after it, as designed. Nothing checked for the
changelog notice before that day. SM-1921 records the failure.

The minor after 0.12.0 drops Active Job 8.0 anyway, as a one-time exception. Rails no longer fixes
8.0, so another release of support would promise fixes on a base that receives none. An application
that uses the adapter on Rails 8.0 keeps 0.12, which works against the database it was built for.
An application that uses only the native API takes new releases, because the gem skips the adapter
below its floor. The changelog of that minor states the exception.

The notice rule itself stands. A future floor raise still needs its changelog notice in a published
minor before the minor that drops the version. Since SM-1922, the support-matrix test also fails
before the date when no published minor carries that notice. "Raising a floor" in
`docs/compatibility.md` describes the check.

## Amendment: Go 1.25 leaves the matrix without a changelog notice (2026-11-17)

Go 1.27.0 was released on 2026-08-19. From that day, Go 1.25 was older than the two releases that
the Go project supports, so it was at its upstream end of life. Go has no published end-of-life
date, so `support.json` records none, and the support-matrix test did not fail. No published
minor's changelog announced the drop.

GitHub published GHSA-q7gw-24fr-5p69 on 2026-11-13. It reports that OpenTelemetry Go before 1.47.0
does not apply `AttributeValueLengthLimit` to attribute values made of U+FFFD runes. OpenTelemetry Go 1.47.0
requires Go 1.26.

The next minor drops Go 1.25 anyway, as a second one-time exception. The Go project no longer
fixes Go 1.25, and the fixed OpenTelemetry release does not build on it. An application on Go 1.25
keeps 0.14, which works against the database it was built for. The changelog of that minor
states the exception.

The notice rule itself stands. Go has no date for the support-matrix test to check, so the next Go
floor raise needs its changelog notice when a new Go release makes the floor older than the two
releases that the Go project supports.

## Amendment: the JVM build tooling joins the tooling lane (2026-12-10)

The tooling lane read only the npm and Python tooling. `pnpm jvm:vuln` reads only the runtime
classpaths of the three published JVM artifacts. Thus no gate read the libraries that the Gradle
plugins load into the JVM build, and that build signs the release. In SM-2096, OpenSSF Scorecard
found 10 advisories in these libraries, and no repository check had found them. SM-2101 adds a JVM
scan to the lane, so the lane has three scans.

- **JVM:** OSV over each component of `jvm/gradle/verification-metadata.xml` and of the
  verification metadata of the three release consumers. These files hold each artifact that the
  Gradle builds resolve, so the scan reads the plugin classpath too.

The JVM scan judges each finding by its advisory and module. The list of `pnpm jvm:vuln`,
`scripts/jvm-advisory-acceptances.json`, judges an advisory and module when the caller report has
them. It also judges them when it has an entry for them, also an entry after its review date. The
tooling list judges each other finding, in a `jvm` section of
`scripts/tooling-advisory-acceptances.json`, under the rules above. A tooling entry for an advisory
and module that the list of `pnpm jvm:vuln` judges fails the scan.

The JVM scan gets the caller report from a second OSV answer. That answer can differ from the answer
that `pnpm jvm:vuln` judged. Thus the JVM scan judges each build finding that the list of
`pnpm jvm:vuln` judges, against that list. When OSV publishes an advisory between the two answers,
an unaccepted overlap of the build and the caller classpaths fails the JVM scan. When OSV removes an
advisory between the two answers, an entry of that list still accepts its build findings. A finding
that neither list accepts fails the JVM scan, whatever the order of the two gates.

`pnpm tooling:vuln` runs all three scans. `--scan` selects scans, and one run reports each failure,
also when an earlier scan fails. Each workflow runs its scans in one step. The JVM scan needs Gradle
and Java. Thus the CI `static` task runs all three scans in the `jvm` CI lane. In a run without
that lane, it runs the npm and Python scans.

The build job of `release.yml` runs `pnpm jvm:vuln` again, because an advisory can be published
after the main CI run. Then it runs the npm and JVM scans. The PyPI build runs no Gradle, so it runs
the npm and Python scans. This amendment replaces `pnpm tooling:vuln:npm` with
`pnpm tooling:vuln --scan npm`. The release builds do not run `pnpm npm:vuln`, and SM-2114 records
that gap.

## Amendment: the release builds run pnpm npm:vuln again (2026-12-11)

The npm scan of the tooling lane leaves each advisory of the production tree to `pnpm npm:vuln`.
The release builds did not run `pnpm npm:vuln`. They used the result of the main CI run. The packed
npm scan of the release refuses only a high or critical advisory. Thus a moderate advisory that the
service published after the main CI run could pass a release, while `pnpm npm:vuln` refuses it.

SM-2114 closes that gap in three parts:

- The build jobs of `release.yml` and `release-python.yml` run `pnpm npm:vuln` before the tooling
  scans, and before they build anything for publication.
- In those jobs, `pnpm npm:vuln --report-file` writes the report that it judged, and the npm scan
  reads that report with `--npm-production-report`. Thus the report that removes an advisory from
  the tooling list is the report that the production list judged. One answer cannot let an
  advisory pass both gates.
- Without that option, as in CI and `pnpm check`, the npm scan asks the service for a second
  production report. That report can have an advisory that `pnpm npm:vuln` did not see. Thus the
  npm scan judges each finding of that report against `scripts/npm-advisory-acceptances.json`, with
  the rules of `pnpm npm:vuln`. It calls no entry of that list stale, because the second report can
  have fewer paths.

The JVM scan has a similar rule with a different match. It classifies by advisory and module, from
the caller report and the production list, and it judges the build findings of those pairs. The npm
scan classifies by advisory, from the production report, and it judges the paths of that report.

## Amendment: the npm tooling scan checks each dependency path (2026-12-12)

One advisory can reach a workspace package through a production dependency and a development
dependency. An acceptance for the production path must not hide the development path (SM-2127).

The npm scan now compares the advisory ID and the full dependency path. The production list judges
each pair in the production report. The tooling list judges each other pair in the full report.
Each list still accepts an advisory by workspace package. A tooling entry can name a package in the
production report only if that package also has a development path for the same advisory.

## Consequences

An operator who pins a version and stops upgrading receives no fixes, and the policy now says so in
one sentence instead of implying it. That is the same position every peer but Temporal takes, and it
is the position this project can actually staff.

The support matrix now shrinks on a schedule the project does not control. Node.js and PostgreSQL
end-of-life dates decide when Workhorse may drop a version, so the matrix's future shape is knowable
in advance and is not a maintainer's choice. Recording those dates as data is the follow-up work
below; until it lands, the matrix is correct but its removals are undated.

A 2.x line becomes cheaper to reach and less frightening to take. Between ADR 0057 and this ADR,
neither a major release nor a floor raise stops a fleet, so the only event that removes anything is a
contract step the operator runs. The version number stops being the thing an operator fears.

Naming pgx v6 a Go `/v2` is a real constraint on the Go line and is worth stating before it is
urgent. `NewWorker` is the only exported signature carrying a pgx type today, so the cost of the
constraint is one function; a future export that takes or returns a pgx type widens it, and should be
weighed against that.

## Follow-up work

Filed `ready-for-agent` and tagged `release-1.0`. None of it is a 1.0 gate; ADR 0056's six gates are
unchanged and this ADR adds no seventh.

- The site releases page generated from the three changelogs.
- Node.js, Python, and PostgreSQL end-of-life dates recorded in `support.json` with a check that
  fails once a listed version is past its date and still in the matrix.
- Dependency vulnerability scanning for the npm packages, which today have none while
  `pnpm python:vuln` and `pnpm go:vuln` cover the other two lines.

One item needs a maintainer rather than an Agent and is filed in Backlog: Dependabot alerts, secret
scanning, and push protection are disabled on a public repository, and only a maintainer can enable
them.

## Rejected alternatives

### Give the previous major security fixes for twelve months

This mirrors ADR 0057's retention window and would give an operator one number to remember. It is
rejected because the two windows pay for different things. Retaining `claim_v1` beside `claim_v2`
costs schema size and nothing else, which is why ADR 0057 could promise it. Backporting a fix costs a
branch, a second build and test matrix across three languages, and a judgement call on every fix
about whether it applies — the support organisation ADR 0054 explicitly declined to imply. A promise
the project would quietly break is worse than the absence of one.

### Make a floor raise a major

This is the strict reading of "a major release may break the public API", and it is what a reader who
equates "uninstallable" with "breaking" would expect. It is rejected because it would make the major
number report the Node.js release cadence rather than this project's API. Under it, Node.js 22's
end of life in 2027 alone would force a major, complete with a contract step and a twelve-month
retention clock, for a release that removes nothing. The major number would then say less about
compatibility than it does today, not more.

### Let the compatibility table drop a version whenever CI cost justifies it

This is today's implicit position, and it is what makes the matrix a maintainer's convenience rather
than a promise. It is rejected because the operator cannot plan against it: they would learn that
their runtime is gone by reading a changelog after the fact. The upstream end-of-life date is public,
years ahead, and decided by someone with no interest in this project's CI bill, which is exactly what
makes it usable as a bound.

### Publish a security page on the site that duplicates `SECURITY.md`

Rejected on the repository's own one-owner rule. The reporting button lives on GitHub, the policy
renders next to it, and a marketing-site copy would be the version that goes stale. The releases page
links to the canonical file.
