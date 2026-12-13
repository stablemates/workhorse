# Contributing

Workhorse is licensed under the Apache License, Version 2.0. See `LICENSE` and
`NOTICE`.

## Contributor agreement

The first pull request from a person or company must include the signature block
from `CLA.md`. Stablemates will not merge copyrightable Contributions without it.
The agreement assigns copyrightable Contributions to Stablemates and licenses them
back to you under Apache-2.0, so the core stays ownable.

## Development environment

The repository pins its development tools in `mise.toml`. In an interactive shell, activate
`mise` once so commands such as `pnpm` resolve from the pinned toolchain:

```bash
eval "$(mise activate bash)"
```

Use `mise exec --` for scripts, Git hooks, CI, and remote or non-interactive shells. Those shells
do not read the interactive startup configuration:

```bash
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm test:unit
```

When Git creates a linked worktree, the `post-checkout` hook installs dependencies and runs
`pnpm worktree:setup` through `mise`. That setup provisions databases owned by the worktree.

Repository commands refuse to run on a tool that does not answer as itself, because a check that
runs on a substituted tool reports a pass without doing the work. `pnpm check` and the `pre-push`
hook additionally refuse a version that disagrees with its `mise.toml` pin. Nothing turns either
refusal off; it names the `mise` command that repairs the toolchain instead. Run
`pnpm toolchain:verify` to see the state of your own PATH.

## Local checks

The repository has three levels of local check. Each one covers more suites than the one before it.

- `pnpm test:unit` runs the Vitest, Python and Go unit tests outside the separate framework suites.
- `pnpm test` runs all the Vitest tests and the Python, Go, Ruby, JVM, and .NET suites. It does not
  run the Rust suite. It needs the build outputs of `pnpm build:runtime`, and it stops before a test
  runs if one is missing.
- `pnpm check` is the full local gate. It builds the repository, then runs the format, lint, type,
  API, and security checks, `pnpm test`, the Rust gates, and the packed, site, and demo smoke tests.

If you change Rust code, run `pnpm rust:gates`, because `pnpm test` does not run the Rust suite. It
runs the Rust format check, clippy, `pnpm rust:test`, and the Rust conformance check.

`pnpm python:test` tests the Python SDK without LangGraph, PydanticAI, or SQLAlchemy.
`pnpm python:test:frameworks` checks the types and runs the tests of those examples.
Each example uses its own environment and lockfile under `python/frameworks/` and the SDK in this checkout.
The full `pnpm test` command runs both suites. CI runs them in separate jobs.

The following suites also run in `pnpm test` and as separate steps in their language's CI job:

- `pnpm go:test:frameworks` tests Bun, GORM and sqlx. Each example has a Go module under
  `go/examples/` that uses the SDK in this checkout. `pnpm go:test` tests the SDK module.
  After you change a Go dependency, run `pnpm go:tidy` to update all four modules.
- `pnpm ruby:test:sequel` installs the frozen bundle in `ruby/frameworks/sequel/` and runs its specs.
  `pnpm ruby:test` runs the SDK specs without Sequel.
- `pnpm typescript:test:frameworks` installs the separate pnpm workspace in `typescript/frameworks/`,
  checks the types and runs the MikroORM, Objection.js and Stripe tests. The main workspace still
  tests the published Knex and Kysely adapters. Run `pnpm typescript:install:frameworks` before
  you run an example directly.

## Tests

A pull request that adds or changes functionality must add or change the automated tests for it.
A bug fix must add a test that fails without the fix. CI selects test suites from the files that a
pull request changes. A maintainer does not merge a pull request whose checks fail.

The Go SDK has fuzz targets in `go/fuzz_internal_test.go`. `go test` runs their seed inputs. To
search for new inputs, run one target with `-fuzz`, as the file describes.

## Generative tooling

You may use an assistant to draft a patch. You still review every line before you
submit, and you still sign `CLA.md`. If the tool’s terms would block Apache-2.0
publication, do not submit the output.

When a model produced a substantial part of the patch, end the commit message
with one `Co-Authored-By:` trailer per model, naming the exact model ID, for
example `Co-Authored-By: claude-fable-5-1 <noreply@anthropic.com>`. That is the
same trailer `AGENTS.md` asks of an agent's own commits. It does not replace the
review or the agreement.

Do not include third-party code the tool copied unless you can license it here.
Disclose that material in the pull request if it remains.

## Outbound licence

Do not add a Contribution under a different outbound licence. Apache License
section 5 already treats an unmarked submission as Apache-2.0; `CLA.md` is the
separate agreement on top of that.
