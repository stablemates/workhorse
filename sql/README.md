# SQL sources

`schema/current.sql` is the tracked source for a clean installation. An installer applies one
clean-install artifact once; it never applies a `releases/` artifact after `current.sql`.

`releases/<NNNN>.sql` freezes the clean installation a published release shipped, copied from
`schema/current.sql` at that release's tag. `0006.sql` is 0.2.0, `0009.sql` is 0.2.1,
`0023.sql` is 0.3.0, `0024.sql` is 0.4.0, `0043.sql` is 0.5.0, `0052.sql` is 0.6.0, `0064.sql` is 0.7.0, `0071.sql` is 0.8.0, `0073.sql` is 0.9.0, `0086.sql` is 0.10.0, `0089.sql` is 0.11.0, `0091.sql` is 0.12.0, `0104.sql` is 0.14.0, `0105.sql` is 0.15.0, `0106.sql` is 0.16.0, 0.17.0, and 1.0.0, `0109.sql` is 1.1.0, `0111.sql` is 1.2.0, `0112.sql` is 1.3.0, `0137.sql` is 1.4.0, `0138.sql` is 1.4.1, `0139.sql` is 1.4.2, and `0144.sql` is 1.5.0. Released artifacts and released migrations are immutable: a schema change
adds an ordered migration step instead. See `docs/schema-lifecycle.md` for the additive migration
contract. `released-digests.json` records the SHA-256 digest of each released file, and
`scripts/sql-released-digests.test.ts` fails if a released file changes.

Package builds run `pnpm schema:generate` to write the ignored `schema.sql` artifact.
The TypeScript package copies that artifact and the migrations into `dist/sql`.
Do not edit or commit the generated file.

`schema-plan.json` is the schema plan: the install script, and the rendered queries of each
migration step from the baseline, with the rules and sentences of the TypeScript runner.
`pnpm sql-catalogues:generate` writes it and the copies that the Python, Go, and Rust packages
embed, and `pnpm sql-catalogues:check` fails when one is stale. Do not edit it.
[ADR 0128](../docs/decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)
records the decision, and [`protocol/README.md`](../protocol/README.md#schema-plan-and-schema-runner-fixture)
states its fields and how a runner uses them.
