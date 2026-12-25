# Workhorse architecture: data model

This page is part of the [Workhorse architecture reference](../architecture.md). It owns every
table, its columns, constraints, and indexes, and declarative schedules.

## Data model

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/data-model-relations-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/data-model-relations-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/data-model-relations-dark.png">
  <img src="../../site/public/diagrams/data-model-relations-light.png" width="960" alt="The task table and the tables that hang from it">
</picture>

The section of each table ends with its column types.

For every accepted task, exactly one of `task_runtime` and `task_outcome` must exist after a
committed transition. SQL functions preserve this lifecycle exclusivity atomically. A task on a
fast-tier queue uses `fast_task_runtime` and `fast_task_outcome` in their place, as
[Fast tier](fast-tier.md#fast-tier) describes.

The task group tables `task_group`, `task_group_member`, `task_group_shard`,
`task_group_callback`, and `task_group_event` are on the [Task groups](task-groups.md#tables) page.

### `task`

This table stores the stable identity and the current accepted definition of a task. `id` and
`created_at` do not change.

#### Handler version

`task.handler_version` is nullable `text` with the `C` collation. A value fixes both the version
and `task_type`. It is part of the enqueue fingerprint only when present. The two runtime tables
store `handler_route` as a `text[]` pair of type and version with the same collation, or null.
The route cannot change. `claimed_handler_version` is a temporary `text` value. A trigger checks
and clears it before activation. A check constraint requires it to be null in a stored row.
Each runtime table has separate partial ready indexes for unversioned and versioned rows. The
latter adds `handler_route` after `queue_name` in the ready index order. A partial index on
`(queue_name, task_id)` covers live tasks with versions for the [backlog read](../decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

#### Definition replacement under debounce

An ordinary enqueue inserts the row once. Keyed debounce is the exception. While it owns a
`scheduled` or `ready` runtime inside its replacement window, `enqueue_debounce_v1` can update these
fields on the same identity:

- `queue_name`, `task_type`, `concurrency_key`, and `payload`
- contract version and limits
- redaction keys
- trace context
- tags
- priority
- attempt budget
- retry policy
- deadline and execution timeout

It updates matching routing and runtime fields in the same transaction. Dispatch, terminal state,
or an elapsed replacement window makes the accepted definition non-replaceable.

#### Priority, payload reads, and retry policy

- `priority` is an integer from -100 through 100 and defaults to 0. Higher values dispatch first.
- Dispatch reads the raw payload only after it claims a runtime row.
- The retry policy takes one of three shapes:
  - fixed: `{delayMs}`
  - exponential: `{initialDelayMs,multiplier,maxDelayMs}`
  - decorrelated jitter: `{baseDelayMs,maxDelayMs}`

#### Value size limits

`contract_version` is null for an uncontracted task. Otherwise it contains the
`TaskTypeContracts.currentVersion` selected at acceptance.

`payload_max_bytes` and `result_max_bytes` default to 1,048,576 and accept configured values
through 16,777,216.

PostgreSQL measures `octet_length(value::text)` after JSONB canonicalization. That text puts a space
after each `:` and `,`. It writes every number without an exponent. It is therefore never shorter
than compact JSON.

The SDKs measure the same text:

| SDK        | Measurement                                                                                                                                                                                                                                             | Shortcut that skips the exact measure                            | Oversized result                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `Queue` and worker use `jsonbTextBytes` in `typescript/core/src/queue/enqueue-contracts.ts`                                                                                                                                                             | Twice the compact UTF-8 length fits and the JSON has no exponent | `validateResult` in `typescript/core/src/queue/enqueue-contracts.ts` throws `TaskValueSizeLimitError`. `encodeStoredJson` in `typescript/core/src/queue/stored-json.ts` throws `TypeError` for a `NaN` or infinite number, a `Map`, or a `Set` at any depth, and the error names the task type and the path. Both fail the attempt through `fail_v1` before any completion statement. A result of `undefined` is stored as `null` (ADR 0119). |
| Go         | `jsonbTextBytes` in `go/value_size.go`, for a handler result                                                                                                                                                                                            | Same way as TypeScript                                           | Fails the attempt with `TaskValueSizeLimitError` before any completion statement. The retry policy applies and `Worker.Run` keeps running.                                                                                                                                                                                                                                                                                                    |
| Python     | `jsonb_text_bytes` in `python/src/workhorse/_contracts.py`, for handler results                                                                                                                                                                         | Twice the compact ASCII length fits and the JSON has no exponent | `_encode_result` in `python/src/workhorse/worker.py` raises `TaskValueSizeLimitError`. It raises `ValueError` for a `NaN` or infinite number. Both fail the attempt through `fail_v1` before any completion statement.                                                                                                                                                                                                                        |
| Ruby       | Encodes the result once and passes the text to `Worker#check_result_size` in `ruby/lib/stablemates/workhorse/worker.rb` before any completion statement; otherwise measures with `Values.jsonb_text_bytes` in `ruby/lib/stablemates/workhorse/types.rb` | Twice the compact UTF-8 length fits and the JSON has no exponent | Raises `ValueSizeLimitError` with `task_type`, `part` set to `"result"`, `actual_bytes`, and `max_bytes`. The worker settles it through the ordinary fenced failure and retry path and keeps running.                                                                                                                                                                                                                                         |
| Rust       | `jsonb_text_bytes` in `rust/src/worker/value_size.rs`, for every handler result                                                                                                                                                                         | None                                                             | `Worker` fails the attempt with `TaskValueSizeLimitError` through `fail_with_state` before any completion statement. The retry policy and `retry_delay` apply, on both tiers.                                                                                                                                                                                                                                                                 |
| .NET       | `JsonbSize.Of` in `dotnet/src/Workhorse/Internal/Json/JsonbSize.cs`, called by `Worker.EncodeResultAsync` for every handler result                                                                                                                      | None                                                             | Throws `ValueSizeLimitException` with `TaskType`, `Part` set to `"result"`, `ActualBytes`, and `MaxBytes` before any completion statement. The worker settles it through the ordinary failure and retry path and keeps running.                                                                                                                                                                                                               |

The Ruby behavior holds on both tiers and for each task in a completion batch.

PostgreSQL enforces the limits itself:

- `enqueue_batch_v1` rejects an oversized payload before inserting `task`, `task_runtime`, history,
  idempotency, or notification effects.
- `complete_v1` checks the persisted result limit before deleting active runtime.

#### Results jsonb cannot store

A handler result must also be a value jsonb can represent. `complete_v1` and
`complete_many_and_claim_v2` cast the result with `::jsonb`. jsonb refuses two escapes:

- `\u0000`, with SQLSTATE 22P05
- an unpaired UTF-16 surrogate escape, with SQLSTATE 22P02

Each worker scans the encoded result before any completion statement:

| SDK        | Full scan                                                                 | Cheap first check          | Error name          |
| ---------- | ------------------------------------------------------------------------- | -------------------------- | ------------------- |
| Go         | `hasUnstorableEscape` in `go/value_size.go`                               | `mayHoldUnstorableEscape`  | `Error`             |
| Python     | `_has_unstorable_escape` in `python/src/workhorse/worker.py`              | `_UNSTORABLE_ESCAPE_START` | `ValueError`        |
| TypeScript | `hasUnstorableEscape` in `typescript/core/src/queue/enqueue-contracts.ts` | `mayHoldUnstorableEscape`  | `TypeError`         |
| Ruby       | `unstorable_escape?` in `ruby/lib/stablemates/workhorse/worker.rb`        | `UNSTORABLE_ESCAPE_START`  | `ArgumentError`     |
| Rust       | `holds_nul` in `rust/src/worker/execute.rs`                               | None                       | `Error`             |
| .NET       | `HoldsNul` in `dotnet/src/Workhorse/Worker.Execution.cs`                  | None                       | `ArgumentException` |

The cheap first check looks for `\u0000` or an escape that starts `\ud` or `\uD`. Only a result
holding one gets the full scan, so other escaped text costs one pass. A high surrogate escape counts
as paired only when a low surrogate escape follows immediately.

A Rust `String` cannot hold an unpaired surrogate. The Rust worker therefore checks the result
`Value` only for NUL in any string or key.

The .NET `JsonCodec` refuses a lone surrogate when it encodes a result, with an `ArgumentException`.
The .NET worker therefore checks the encoded result only for NUL in any string or key. Its message
is `<task type> result contains a NUL character, which PostgreSQL jsonb cannot store`.

A refused result fails the attempt through `fail_v1` before any completion statement, with this
message:

| Refused result message                                                                                      |
| ----------------------------------------------------------------------------------------------------------- |
| `<task type> result contains a NUL character or an unpaired surrogate, which PostgreSQL jsonb cannot store` |

The message carries no part of the value, so `fail_v1` can store it.

- The retry policy applies.
- The worker keeps running.
- On the fast tier, the refused member never joins the completion batch.

Any other error from a completion statement still stops the Go, Python, TypeScript, Ruby, and .NET
workers.

#### Redaction keys

`payload_redact_keys` and `result_redact_keys` each contain at most 50 unique top-level object keys
of 1 through 200 characters.

When a worker claims a task, `claim_v1` returns the raw payload to its handler. A Go worker that
cannot decode a claimed payload skips the handler. It fails that attempt through the ordinary fenced
failure and retry path, so `Worker.Run` keeps running. The failure envelope records the name
`PayloadDecodeError`. A `Typed` handler whose payload does not decode into its payload type fails
the same way.

`workhorse.redact_top_level_keys_v1` removes persisted keys for these reads:

- `Admin.getTask`
- `Admin.listTasks`
- dead-letter listing
- dashboard task detail

Caller-supplied `TaskPayloadProjection.redactKeys` are added to the persisted payload keys. Scalar
and array values pass through, because top-level key redaction applies only to objects.

If either persisted key array is non-empty, `workhorse.redact_error_details_v1` substitutes
`RedactedTaskError` and a fixed message. It does so before `fail_v1` writes runtime, outcome,
attempt, or event errors. `Worker` applies the same rule before recording a handler exception in
OpenTelemetry.

#### Failure envelope limits

Each field of a failure envelope that a worker stores in an `error` column has a limit in UTF-8
bytes (SM-1983):

| Field     | Limit        |
| --------- | ------------ |
| `name`    | 1,024 bytes  |
| `message` | 16,384 bytes |
| `stack`   | 65,536 bytes |

Each SDK cuts a longer string field before it calls `fail_v2`, and `fail_v2` and `fast_fail_v2`
cut it again with `bound_error_envelope_v1`. The cut keeps the longest prefix that has at most the
limit in bytes and ends at a code point boundary. An envelope with a cut field has the key
`truncated` with the value `true`. `fail_v1` and `fast_fail_v1` store the envelope as it comes, so
an envelope that a worker of an earlier release sends has no limit. The rules of the cut are in
[Schema and SQL protocol: Envelope limits](schema-and-protocol.md#envelope-limits).

#### Contract definitions and policy

`QueueOptions.contracts` maps a task type to `currentVersion` and a `versions` record of
`TaskContractVersion`. Each version contains optional `payloadSchema` and `resultSchema` JSON Schema
Draft 2020-12 documents.

- `sync_contract_definitions_v1(p_definitions jsonb)` inserts immutable `(task_type, version)` rows
  into `contract_definition`. Different schema, limit, or redaction values for an existing key
  raise `contract documents are immutable; publish a new version`.
- `contract_policy` stores `current_version`, `application_current_version`, and `operator_override`
  separately.
- Application sync updates `application_current_version`. It changes `current_version` only when
  `operator_override` is false.
- The internal `override_contract_version_v1` selects an inserted version and sets the override for
  policy tests.
- `get_contract_definition_v1(task_type, version)` returns the named version. When `version` is
  null, it resolves the policy version.

#### Contract schema profile

`protocol/v1/manifest.json` and `protocol/v1/contracts.json` pin the executable profile. It accepts
Draft 2020-12 core, applicator, validation, and metadata keywords. `format` produces annotations and
never rejects an instance.

References and definitions follow a restricted grammar:

- `$ref` must be `#`, which names the root schema, or `#/$defs/<name>`, where `<name>` is an own key
  of the root `$defs`.
- The profile rejects any other reference with
  `<path>.$ref must point at a subschema of the contract`, for example `$.properties.a.$ref`. That
  includes a JSON pointer into `properties` or `items`, into a definition, or into `default` or
  `examples`. It also includes a percent-encoded or `~1`-escaped name, an anchor fragment, and a
  reference that does not resolve.
- `$defs` can appear only on the root schema. The profile rejects it elsewhere with
  `<path>.$defs must appear only on the root schema`, for example `$.items.$defs`.
- Each `$defs` key must match `^[A-Za-z_][-A-Za-z0-9._]*$`. Otherwise the profile rejects the schema
  with `<path>.<name> must be a definition name matching ^[A-Za-z_][-A-Za-z0-9._]*$`, for example
  `$.$defs.a b`.
- The profile rejects `$anchor` at any depth with
  `<path> is outside the Workhorse contract profile`, for example `$.items.$anchor`. A property
  named `$anchor` stays valid.

Because the grammar excludes `/`, `~` and `%`, no SDK decodes a reference before resolving it
(ADR 0039).

The profile rejects other keywords before compilation:

- Remote references, custom keywords and vocabularies, `$dynamicRef`, `$dynamicAnchor`,
  `unevaluatedProperties`, and `unevaluatedItems`.
- `pattern` and `patternProperties`, at any depth, with
  `<path> is outside the Workhorse contract profile`. Here `<path>` ends at the keyword, for example
  `$.items.patternProperties`. A property named `pattern` inside `properties` or `required` stays
  valid.

The regular expression engines of the SDKs differ in syntax and matching. Therefore, put
string-shape checks in handler code (ADR 0039).

TypeScript compiles with Ajv, Python with `Draft202012Validator`, and Go with
`santhosh-tekuri/jsonschema`. `compileContractSchema` constructs Ajv with two options:

- With `strict: false`, Ajv-only lint rules such as `strictTypes`, `strictTuples`, and
  `strictRequired` cannot reject a profile schema. Ajv still validates each schema against the
  Draft 2020-12 meta-schema.
- `strictNumbers: true` is an instance rule. It rejects NaN and the infinities, which JSON would
  store as `null`.

The TypeScript `Queue` validates the value that `parseExactJson` reads from the JSON text that the
statement sends, not the object of the caller (SM-2011). `encodeStoredJson` makes that text before
any statement, so it refuses NaN, the infinities, a `Map`, and a `Set` with a `TypeError` before
the contract runs. A `toJSON` method applies first, so a `Date` reaches the contract as its ISO
string. `parseContractJson` reads each number token as a number with the same decimal value, so
`1.0` reads as `1`. If a double cannot hold the decimal value of a token exactly, such as a
`JSON.rawJSON` token `9007199254740993`, the contract refuses the value with
`TaskContractValidationError`. A check of the rounded number would not check the stored number.

Every language runs the same fixture table.

#### Contract number comparison

A contract compares the decimal of each number, not its binary double. The decimal is the text
that the SDK writes to PostgreSQL. For a double, it is the shortest decimal that reads back as the
same double, which `JSON.stringify`, Python `repr`, Ruby `Float#to_s`, Java `Double.toString`, and
C# `System.Text.Json` give. `type` with `integer`, `minimum`, `maximum`, `exclusiveMinimum`,
`exclusiveMaximum`, `multipleOf`, `const`, `enum`, and `uniqueItems` compare these decimals exactly
(ADR 0039).

| SDK        | Exact integer      | Exact fraction | Decimal comparison                                                                               |
| ---------- | ------------------ | -------------- | ------------------------------------------------------------------------------------------------ |
| TypeScript | up to 2^53         | no             | `compileContractSchema` replaces Ajv's bounds, `multipleOf`, `const`, and `enum`.                |
| Python     | yes                | no             | `compile_contract_schema` replaces the bounds, `multipleOf`, `const`, `enum`, and `uniqueItems`. |
| Go         | yes, `json.Number` | yes            | `decodeContractJSON` decodes with `UseNumber`; the library compares exact rationals.             |
| Rust       | `i64` and `u64`    | no             | `compile_contract_schema` replaces the bounds, `multipleOf`, `const`, `enum`, and `uniqueItems`. |
| Ruby       | yes                | no             | `ContractSchema` compares a Float through `Rational(Float#to_s)`.                                |
| JVM        | yes                | `BigDecimal`   | `ContractSchema` compares a `BigDecimal` of each number.                                         |
| .NET       | yes                | yes            | `ContractSchema` compares an `ExactNumber` that keeps every digit of each number token.          |

A value that an SDK cannot hold never reaches its validator. A schema number is different: each
SDK reads a stored schema from its jsonb text and keeps every schema number exact, also a number
that its own values cannot hold. The `serde_json` `arbitrary_precision` feature stays off.

| SDK        | Stored schema read                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `loadContract` selects `schema::text`. `parseStoredContractSchema` keeps the text of a number a double cannot hold. |
| Python     | The SDK selects `schema::text`. `parse_stored_schema` reads a fraction a float cannot hold as a `Decimal`.          |
| Go         | `decodeContractJSON` decodes the column with `UseNumber`.                                                           |
| Rust       | The SDK selects `schema::text`. `compile_stored_contract_schema` keeps each number token.                           |
| Ruby       | `Contracts.parse_schema` reads a fraction a Float cannot hold as a Rational.                                        |
| JVM        | `Contracts.storedSchema` reads the column with `Json.parseSchema`.                                                  |
| .NET       | `ContractStore` reads the column as text. `JsonTree` reads each number token as an `ExactNumber`.                   |

The TypeScript, Python, and Rust drivers parse `jsonb` into doubles, so these SDKs wrap
`get_contract_definition_v1` in a statement that selects `schema::text`. In Rust, a schema object
whose constant a `Value` cannot hold gets a `$workhorse.exact` index for the keyword factories. The
profile check runs on the schema without that key and refuses the key in an application schema.

The meta-schema check in TypeScript and Rust sees a double, not the exact text. Thus a stored
number outside the double range becomes the largest finite double, and a non-zero number that
rounds to zero becomes the smallest positive double. Each keeps the sign of the token. A stored
`"multipleOf": 1e-400` therefore stays valid. Python reads an integer with a fraction part, such as
`9007199254740993.0`, as an `int`, so a count keyword such as `maxLength` accepts it.
`Json.parseSchema` is `Json.parseExact` without one refusal: it keeps a fraction outside the double
range as a `BigDecimal` (SM-1593). `Json.parseExact` refuses such a fraction, because `Json.parse`
cannot read the stored value back. Thus each JVM value path keeps that refusal.
`Queue.syncContracts` also converts the application's schema with `Json.parseSchema`, so PostgreSQL
stores every digit of such a fraction (SM-1598).

python-jsonschema validates a subschema that names `$schema` with the library validator of that
dialect, which does not have the exact keywords. Thus `compile_contract_schema` compiles a copy
without the `$schema` keywords. The profile allows only Draft 2020-12, so the copy gives the same
result.

`protocol/v1/contracts.json` gives such instances as JSON text in `json`. An instance marks the
kind of number it needs in `needs`, and each runner skips the kinds its SDK cannot hold (ADR 0039):

| Kind              | Numbers                                                              | Runners that skip it           |
| ----------------- | -------------------------------------------------------------------- | ------------------------------ |
| `exactFraction`   | A fraction that a double cannot hold.                                | TypeScript, Python, Ruby, Rust |
| `exactInteger`    | An integer that a double cannot hold, from -2^63 to 2^64 - 1.        | TypeScript                     |
| `exactBigInteger` | An integer that a double cannot hold, below -2^63 or above 2^64 - 1. | TypeScript, Rust               |

A `serde_json::Value` holds an `i64` or a `u64` exactly. It reads a larger integer as an `f64` and
refuses an integer outside the `f64` range, so the Rust runner skips `exactBigInteger` (SM-1597). A
case can also give its schema as JSON text in `schemaJson`, and each
runner reads it the way the SDK reads a stored schema. `contracts/schema-constants-keep-exact-decimals`
pins schema constants that a double or a `u64` cannot hold.

#### Contract validation at enqueue and completion

Enqueue validates with the policy's current version after explicit contract sync.
`EnqueueContractsModule` caches each current definition by `task_type`. `taskAcceptance` reads that
cache instead of calling `get_contract_definition_v1` per request.

Workhorse handles a stale cache in two ways:

1. If a cached `contractVersion` differs from `contract_policy.current_version`, `enqueue_many_v1`
   returns one internal row. The row has ordinal `0`, null `task_id`, outcome `contract_mismatch`,
   and a reason object containing the affected `taskTypes`. TypeScript reloads those definitions
   through the caller's `Queryable`, revalidates the batch, and retries once.
2. A cached definition can also reject a payload that the current selection accepts. Then
   `enqueue_many_v1` never sees the request. When a cached definition raises
   `TaskContractValidationError` or `TaskValueSizeLimitError`, `serializedTaskAcceptance` reloads
   that task type's definition once through the same `Queryable` and validates again. The second
   result stands. A payload the current version also rejects still raises, after one extra
   `get_contract_definition_v1` read.

Child-task creation shares that path through `taskAcceptance`, which reads through the queue's
database. `syncSchedules` does not use the cache or the local definitions. It calls
`currentTaskAcceptances`, which reads `get_contract_definition_v1` once for each distinct task type.
If PostgreSQL has no definition for a type, the schedule stores no contract version
([Operations: Contract stamping](operations.md#contract-stamping)).

At completion:

- `claim_v1` returns the persisted `contractVersion`, `resultMaxBytes`, and `redactErrorDetails`.
- Completion caches the immutable document by `(task_type, contract_version)` instead of consulting
  `current_version`.
- A validation mismatch becomes `TaskContractValidationError` without retaining the value or library
  diagnostic.
- A missing retained version becomes `TaskContractUnavailableError`.
- `Worker` handles either error through the ordinary fenced failure and retry path.

Reads never invoke schemas, so historical payloads remain inspectable after application validation
changes.

#### Column types

The columns of `task`, with their PostgreSQL types and keys:

| Column                | Type          | Key         |
| --------------------- | ------------- | ----------- |
| `id`                  | `uuid`        | Primary key |
| `queue_name`          | `text`        |             |
| `concurrency_key`     | `text`        |             |
| `task_type`           | `text`        |             |
| `payload`             | `jsonb`       |             |
| `contract_version`    | `text`        |             |
| `payload_max_bytes`   | `int`         |             |
| `result_max_bytes`    | `int`         |             |
| `payload_redact_keys` | `text[]`      |             |
| `result_redact_keys`  | `text[]`      |             |
| `trace_context`       | `jsonb`       |             |
| `max_attempts`        | `int`         |             |
| `retry_policy`        | `jsonb`       |             |
| `created_at`          | `timestamptz` |             |

### `enqueue_idempotency`

This table stores scoped enqueue ownership. PostgreSQL owns it. This ownership is separate from
stable task identity and dispatch.

#### Key and limits

The primary key `(idempotency_scope, idempotency_key_hash)` serializes competing callers through one
scoped unique owner. The hash is the full SHA-256 of the scope/key ownership input. Workhorse
never persists raw keys.

| Setting | Default                  | Range                                               |
| ------- | ------------------------ | --------------------------------------------------- |
| Scope   | `default`                | 1 through 256 UTF-8 bytes                           |
| Key     | None                     | 1 through 512 UTF-8 bytes                           |
| TTL     | 86,400,000 ms (24 hours) | Integer from 1 through 31,536,000,000 ms (365 days) |

Each SDK sends the default TTL for an omitted TTL or an explicit 0. Ruby, the JVM, and .NET take
the TTL as a duration and round it to the nearest millisecond, half up. They refuse a nonzero
duration that rounds to 0 ms, also a negative one. Thus 0.4 ms is refused, and 0.5 ms becomes 1 ms,
as [ADR 0115](../decisions/0115-read-a-zero-max-attempts-and-a-zero-idempotency-ttl-as-the-default.md) records. A direct `enqueue_many_v1` call with a TTL of 0 is refused.

#### Indexes

- `enqueue_idempotency_expiry_idx` orders expired-key pruning.
- `enqueue_idempotency_task_idx` lets terminal pruning reject identities with retained enqueue
  ownership without scanning unrelated keys.

#### Fingerprint and replay

The stored canonical fingerprint covers:

- queue, concurrency key, priority, type, and payload
- contract version and both size limits
- both redaction-key sets
- sorted tags
- `maxAttempts` and normalized `retryPolicy`
- `prerequisiteTaskId` and normalized `dependencies`
- TTL
- explicitly supplied `runAt`
- `deadline` and `executionTimeoutMs`
- `budget`, only when the request names one
- `budgetCost`, only for a cost greater than 1

An explicit cost of 1 and an omitted cost keep the same fingerprint as before schema version 119.
A different cost puts `budget` in `conflictingFields`, not a new field name. For a child replay,
`child_budget_identity_internal_v1` treats an absent cost, a null cost and a cost of 1 as equal.

An omitted `runAt` stays omitted for keyed immediate ingress instead of capturing the classification
timestamp.

`runAt` and `deadline` compare as instants, not as text. `idempotency_instant_v1` writes each one
as UTC text with microsecond precision, for example `"2026-10-22T10:00:00.000000Z"`. Thus the
stored text does not depend on the session `TimeZone`. `enqueue_debounce_v1` writes its replacement
fingerprint in the same form.

Before schema version 79, the fingerprint stored the `to_jsonb` text, which carries the offset of the
session that wrote it. If the stored fingerprint differs from the new one,
`canonical_enqueue_fingerprint_v1` reads the two stored members as `timestamptz`. It writes them
again in the new form, and `enqueue_batch_v1` compares again. Thus an exact replay matches a
fingerprint of either form from any session `TimeZone`. A different instant still conflicts.

- Exact replay returns the bound task ID before task, dependency, event, runtime, FIFO-sequence, or
  notification side effects.
- A mismatch raises a structured conflict and aborts the whole statement or caller transaction.
  The conflict raises SQLSTATE `P1001`. Its details carry `scope`, `keyPreview`, the 12-hex
  `keyDigest`, `keyLength`, `existingTaskId`, the request's 1-based batch `ordinal`, the sorted
  `conflictingFields`, and both request digests.
- Requests without `options.idempotency` bypass this relation and retain the prior always-create
  behavior.

#### Key exposure and expiry

The ownership relation stores scope and full key hash, never the raw key.

- The initial `enqueued` event, UI projections, and errors expose only a bounded key preview plus
  12-hex key digest.
- The preview of a key of 1 to 4 characters is one `•` per character. A key of 5 to 8 characters
  shows its first 2 characters, `…`, and its last 2. A key of 9 or more shows its first 8, `…`, and
  its last 4.
- Exact replay appends no event.
- Structured conflicts additionally carry full SHA-256 stored and rejected request digests.

A new request can replace expired ownership. Housekeeping prunes expired bindings before
terminal task identity. `prune_enqueue_idempotency_v1` deletes each binding whose `expires_at` is at
or before its cutoff, with one exception. It keeps a binding with `coalescing_mode = 'debounce'`
while the task has a `task_runtime` row in `ready` or `scheduled`. For debounce, `expires_at` is the
end of the window. Thus a paused or late queue keeps the key of its pending task, and a late
same-key request gets `window_elapsed_pending` instead of a second task. When the task is active or
terminal, the next pass deletes the expired binding. `purge_queue_internal_v1` deletes the bindings of the `blocked`, `ready`,
and `scheduled` tasks it deletes, and of purged ready fast-tier tasks. A task that the purge cancels
keeps its binding, as after a cancel ([Queue purge](#queue-purge)).

#### Column types

The columns of `enqueue_idempotency`, with their PostgreSQL types and keys:

| Column                 | Type          | Key         |
| ---------------------- | ------------- | ----------- |
| `idempotency_scope`    | `text`        | Primary key |
| `idempotency_key_hash` | `bytea`       | Primary key |
| `request_fingerprint`  | `jsonb`       |             |
| `task_id`              | `uuid`        | Foreign key |
| `expires_at`           | `timestamptz` |             |
| `created_at`           | `timestamptz` |             |

### `task_dependency`

This table stores the edges between a dependent task and its prerequisite tasks.

#### Columns and bounds

- The primary key is `(dependent_task_id, prerequisite_task_id)`.
- `dependent_task_id` cascades when that task identity is removed.
- `prerequisite_task_id` restricts deletion, so retention cannot strand blocked work.
- `on_success`, `on_failure`, and `on_cancellation` each contain `release`, `cancel`, or `fail`.
- `created_at` records acceptance.
- Nullable `released_at` records when the edge stopped controlling dispatch.
- `resolution` records the selected action.

Edge bounds:

- At most 100 prerequisite edges can enter one dependent task.
- At most 100 dependent edges can leave one prerequisite task.
- Each prerequisite can reach at most 100 distinct dependents through unresolved edges. The bound
  includes direct and transitive descendants. PostgreSQL checks every affected ancestor while the
  touched-component advisory locks keep the pending graph stable.

#### Pruning released edges

`workhorse.prune_released_dependencies_v1(p_limit integer)` deletes at most 100,000 released edges
whose dependent has a terminal outcome. It orders candidates by `released_at`, `dependent_task_id`,
and `prerequisite_task_id`. It then locks them with `FOR UPDATE SKIP LOCKED`.
`task_dependency_released_retention_idx` supports that bounded selection.

Removing the edge lets the prerequisite and dependent follow their own identity windows. Retained
dependency lineage is not a separate retention category. In the statement that deletes the edges,
the function writes the latest finish of their dependents to `task_outcome.held_until` of each
prerequisite, when `terminal_hold_end_internal_v1` gives that finish for one lag of the
prerequisite. It takes the outcome with `FOR NO KEY UPDATE SKIP LOCKED`, so it never waits. Since
migration 0109, a finish that only a shorter row window makes relevant goes to a row of
`terminal_hold_end`, with no outcome lock. If
another transaction holds the outcome, the edges of that prerequisite stay for a later pass. Queue
health then counts the prerequisite from that instant after the edge is gone
([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)).

#### Declaring dependencies at enqueue

`EnqueueOptions.dependencies` accepts 1 through 100 unique stable identities plus success, failure,
and cancellation policies. `EnqueueOptions.prerequisiteTaskId` remains a deprecated success-oriented
shorthand. The TypeScript union rejects both fields on one request. `enqueue_batch_v1` keeps runtime
validation for direct SQL and untyped JavaScript callers.

#### Prerequisite locking at enqueue

`enqueue_batch_v1` locks every prerequisite inside the caller's transaction with `FOR KEY SHARE`:

1. `lock_enqueue_prerequisites_internal_v1(requests)` locks the prerequisites of every request in
   the batch before the first request runs. One statement per table locks the `task_runtime` rows
   in identity order first, then the `task` rows. The collection skips a value that does not match
   the UUID pattern. That request's validation then raises its usual error.
2. Each request locks its own prerequisites again. That waits for nothing and counts the rows that
   exist.

Why this ordering is safe:

- Every terminal transition deletes the runtime row before it inserts the outcome whose trigger
  resolves dependents. The runtime lock therefore makes a concurrent completion, failure, or
  cancellation wait until the enqueue commits, so its resolver sees the new edge.
- A transition that committed first has already deleted the row. The outcome reads of the enqueue
  then see its outcome.
- Key-share locks do not conflict with the non-key updates that claims and heartbeats make. An open
  dependent enqueue therefore does not delay dispatch of its prerequisite.
- The runtime-then-task order matches `complete_v1` and `purge_queue_internal_v1`. A purge also
  locks each table in identity order, as [Queue purge](#queue-purge) states. Neither side holds one
  row while it waits for the other.

A request that declares no prerequisite runs none of that. `enqueue_batch_v1` guards these steps on
a prerequisite count above zero:

- the prerequisite lock
- both outcome scans
- the `task_dependency` insert
- dependent resolution

No statement then reaches `task_dependency`, and its statement trigger never fires.

A live prerequisite creates a `blocked` runtime plus `dependency_blocked`. Each terminal
prerequisite resolves its edge according to policy. After every edge resolves, `fail` precedes
`cancel`, which precedes `release`.

#### Outcome trigger

`task_outcome_resolve_dependencies_insert` is an `AFTER INSERT ... FOR EACH STATEMENT` trigger with
the transition table `new_outcomes`. Its function, `resolve_task_outcome_dependencies_v1`, runs once
per statement over every outcome that statement inserted.

1. It sets `released_at` and a `release` resolution on every still-pending edge that enters one of
   those terminal tasks.
2. It probes `task_dependency_dependent_pending_idx` and `task_dependency_prerequisite_pending_idx`
   for the inserted outcomes. When neither finds an edge, it returns before any write or resolver
   call (SM-948). Most outcomes have no pending edge in either direction.
3. Otherwise it passes the new terminal identities and states, in identity order, to the resolver
   below.

| Resolver                                                                                             |
| ---------------------------------------------------------------------------------------------------- |
| `workhorse.resolve_dependents_many_v1(p_prerequisite_task_ids uuid[], p_prerequisite_states text[])` |

Step 1 exists because a task settled while still blocked would otherwise leave those edges pending
forever. A pending edge is neither a prune candidate nor a removable `prerequisite_task_id`. It
therefore held its prerequisite identity against retention until the dependent identity was purged.

- Cancellation and deadline materialization are the paths that reach step 1. A dependent released
  into dispatch has no pending edge left, so the statement matches nothing on the ordinary path.
- The resolution is `release` because no prerequisite outcome selected an action. The dependent was
  already terminal, so the edge changes nothing about it.
- `workhorse.release_own_dependencies_v1(task_id)` remains as the one-task form of that statement.

Other entry points to the resolver:

- `resolve_dependents_v1(p_prerequisite_task_id, p_prerequisite_state)` keeps its signature and
  delegates to `resolve_dependents_many_v1` with one element.
- `enqueue_batch_v1` calls `resolve_dependents_many_v1` once with every terminal prerequisite of a
  batch.

#### Resolver lock order

`resolve_dependents_many_v1` works in a fixed lock order:

1. It locks the `task_runtime` row of every `blocked` dependent reached by a pending edge from the
   given prerequisites, `FOR NO KEY UPDATE` in `task_id` order.
2. Only then does it touch `task_dependency`.

A dependent's own terminal transition also holds its runtime row before its outcome trigger releases
the dependent's own edges. A resolver and that transition therefore cannot wait for each other.

The step 1 lock does not conflict with the `FOR KEY SHARE` lock an enqueue takes on a prerequisite's
runtime row. Only the `DELETE` of a dependent that fails or is canceled waits for such an enqueue.

Before that `DELETE`, the resolver locks the runtime rows of every rejected dependent `FOR UPDATE`
in `task_id` order. An enqueue batch locks its prerequisites in the same order, so neither holds a
row the other waits for. The `DELETE` plan alone could lock the rows in any order.

That order does not cover the task whose outcome started the resolver. A cancel locks the runtime
row of its task before its outcome trigger locks a rejected dependent. An enqueue that names the
task and the dependent as prerequisites locks both in identity order. Task identities are random,
so the dependent sorts first in about half of such pairs. The two can then wait for each other:

1. The task `B` depends on `A` with `on_cancellation = cancel`, and `B` sorts below `A`.
2. A cancel of `A` locks the runtime row of `A` and deletes it.
3. An enqueue names `A` and `B`. It locks `B` `FOR KEY SHARE` and waits for `A`.
4. The resolver locks `B` `FOR UPDATE` before the `DELETE` and waits for the enqueue.
5. PostgreSQL aborts one of them with `40P01`.

If `B` sorts above `A`, the enqueue waits for `A` before it locks `B`. The cancel then finishes,
and the enqueue continues after the cancel commits.

Workhorse keeps this limit, and neither call retries the `40P01` (SM-1286,
[ADR 0101](../decisions/0101-cancel-a-purged-prerequisite-whose-dependent-stays.md), case 8 of
[ADR 0124](../decisions/0124-keep-the-lock-order-cases-that-end-one-transaction-with-a-deadlock.md)). An SDK cannot
send an enqueue again that runs in a transaction of the caller. A cancel learns its dependents only
after it locks its task, so no single lock order covers both calls. A caller that gets `40P01` from
either call can run its transaction again. `integration-cancel-enqueue-deadlock.test.ts`
reproduces the cycle and the safe order.

Before schema version 33, a batch locked request by request. One request could then hold a row the
resolver was about to delete while the next request waited on a row the resolver already held.

A batch with a debounce or throttle member runs `enqueue_many_v1` member by member, and each plain
member calls `enqueue_batch_v1` alone. Since schema version 58, `enqueue_many_v1` first calls
`lock_enqueue_prerequisites_internal_v1` with the whole batch. Before that version, such a batch
still locked request by request.

#### Resolver counters

1. One `UPDATE` records `released_at` plus `resolution` on every locked dependent's pending edges
   from the given prerequisites.
2. A second statement subtracts each dependent's resolved edges from
   `task_runtime.pending_prerequisites`. It records any `fail` or `cancel` resolution in
   `dependency_rejected`.

A dependent's next step depends on its counter:

| Counter and rejection   | Resolver action                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Above zero              | Stays blocked. Costs one runtime update and no edge scan.                                                                                              |
| Zero, no rejection      | Releases after one probe of `task_dependency_dependent_pending_idx` confirms that no edge is still pending. The counter write joins the release write. |
| Zero, after a rejection | Reads only its `fail` and `cancel` edges. Chooses `fail` before `cancel`, then the lowest prerequisite identity.                                       |

#### Counter repair

The resolver recounts a dependent's pending and rejecting edges instead of subtracting in two cases:

- its counter is smaller than the number of edges the call resolved
- its counter equals that number while the probe finds a pending edge

It stores the recounted values and appends one `dependency_counter_repaired` event. Its `details`
carry:

- `source` `resolver`
- the prerequisite
- the recorded counter
- the resolved edges
- the pending edges
- the recounted flag

Before schema version 38, such a counter violated `task_runtime_pending_prerequisites_check` and
rolled back the prerequisite's completion.

A counter that is too low by exactly the edges still pending therefore holds the dependent instead
of releasing it early. The probe runs only for a dependent about to settle.

`pnpm benchmark:dependency-release-guard` measured the probe against a copy of the resolver without
it, on PostgreSQL 18 and 15
([analysis](../benchmarks/2026-09-27-dependency-release-guard-analysis.md)):

| Call                     | Added cost  |
| ------------------------ | ----------- |
| Releasing one dependent  | 8 to 11 µs  |
| Releasing 100 dependents | 60 to 75 µs |
| The last edge of 100     | about 57 µs |

`settle_dependents_v1` locks each rejected dependent and checks that it has a `fail` or `cancel`
edge. A rejected dependent with none gets its pending edges recounted and its flag cleared. It
appends one `dependency_counter_repaired` event whose `details` carry `source` `settlement`, the
pending edges, and the cleared flag.

- When edges remain, it stays blocked.
- Otherwise it releases with `dependency_released.details.reason` `dependency_counter_repaired`.

Before this recount, such a dependent raised an exception and rolled back the transition that
resolved its edge.

#### Settlement

The resolver gives the rejected and released dependents to `settle_dependents_v1`. That function
does the settlement below and returns the number of dependents that left `blocked`.

1. One statement handles every dependent that fails or is canceled. It deletes their runtime rows
   and appends their `dependency_failed` or `dependency_canceled` events. It inserts their synthetic
   terminal outcomes in identity order with `DependencyFailed` or `DependencyCanceled`.
2. A second statement moves every released dependent to ready or scheduled. It allocates ready
   sequences in identity order and appends one `dependency_released` each. The released event names
   the smallest prerequisite in the call that resolved one of the dependent's edges.
3. The resolver materializes an already-passed deadline for each released task.
4. It sends one `NOTIFY workhorse_tasks` per queue that gained ready work.

`dependency_released.details.reason` takes these values:

| Reason                           | When                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------- |
| `prerequisite_succeeded`         | After success                                                                       |
| `prerequisite_failed_policy`     | `on_failure` selects `release`                                                      |
| `prerequisite_canceled_policy`   | `on_cancellation` selects `release`                                                 |
| `prerequisite_already_succeeded` | Enqueue-time terminal short circuit, after success                                  |
| `prerequisite_terminal_policy`   | Enqueue-time terminal short circuit, after a failure or cancellation policy release |
| `dependency_counter_repaired`    | `settle_dependents_v1` recount, as above                                            |

#### Generic plans

`resolve_dependents_many_v1` is declared with `SET plan_cache_mode = force_generic_plan`.

Its lock, edge-release, counter, and release statements take the prerequisite and dependent arrays.
A custom plan sees a one-element array and costs less than the generic plan, which assumes a default
array size. Under the default mode, PL/pgSQL therefore planned all four statements again on every
call.

In the SM-950 profile, planning took about 1.2 ms per singly released task against about 0.3 ms of
execution. Fan-in siblings waited on the dependent's row lock for that time.

Every generic plan reaches `task_runtime` through `task_runtime_pkey`. It reaches `task_dependency`
through `task_dependency_prerequisite_pending_idx` or `task_dependency_dependent_pending_idx`,
driven by the arrays. It therefore stays a key probe at any table size.

`settle_dependents_v1` runs the release and rejection statements for the resolver and carries the
same setting.

#### Propagation and cascades

Propagation advances one dependency level per statement. The synthetic outcomes of one level are
the last write of their statement. The statement trigger therefore fires for them after that level's
events exist, and resolves the next level as one set.

- Every event of a level has an `occurred_at` no later than any event of the level below it.
- Within a level, the resolver writes the events in dependent identity order. No column records
  that order. `occurred_at` can repeat within a level. Before PostgreSQL 18, `event_id` is random
  below the millisecond, so it does not break those ties in write order.
- One outcome transaction can recurse through at most 100 unresolved descendants. A cascade is
  therefore at most 100 levels deep and invokes at most 101 resolver calls.
- Runtime locks serialize concurrent prerequisite outcomes at the one state transition. Evidence,
  FIFO allocation, and notification therefore happen once.

The resolver locks a level only when it reaches it, so no single order covers a whole cascade. Two
cascades that reach overlapping dependents at different levels can therefore lock them in different
orders. PostgreSQL then aborts one statement with SQLSTATE `40P01`. The integration test
`deadlocks two fenced failures whose cascades meet at different levels` in
`typescript/core/test/integration-dependencies.test.ts` reproduces that cycle.

#### Deadlock retry for fenced writes

Every SDK sends a fenced write again when PostgreSQL rolls it back with `40P01`, up to 3
attempts in total. A fenced write is a statement that names a task, its worker, and its fence token.
Nothing in the rolled-back statement committed. The fence decides again whether the resend can still
act.

Each SDK sends these fenced writes through its helper:

- `complete_v1`, `fail_v2`, `release_owned_v1`, `acknowledge_cancel_v1`
- `expire_owned_telemetry_v1`
- `complete_many_and_claim_v2`, `record_batch_dispatch_v1`, `record_batch_failure_v1`
- `create_child_v2`, `create_children_v2`
- `save_checkpoint_v3`, `update_progress_v1`
- `schedule_wait_v2`, `wait_for_signal_v1`, `receive_signal_v1`, `wait_for_human_v1`

The TypeScript heartbeat methods of `Queue` also send `heartbeat_v1`, `heartbeat_v2`, and
`heartbeat_many_v2` through the helper. The heartbeat round of a worker has its own rule for
`40P01`, as [Heartbeat round deadline](lifecycle.md#heartbeat-round-deadline) states.

| SDK        | Helper                                                                            | Attempt constant                 |
| ---------- | --------------------------------------------------------------------------------- | -------------------------------- |
| TypeScript | `queryFencedWrite`                                                                | `FENCED_WRITE_DEADLOCK_ATTEMPTS` |
| Go         | `queryFencedWrite`                                                                | `fencedWriteDeadlockAttempts`    |
| Python     | `fenced_write_rows` and `async_fenced_write_rows` in `workhorse/_fenced_write.py` | `FENCED_WRITE_DEADLOCK_ATTEMPTS` |
| Rust       | `fenced_rows`                                                                     | `FENCED_WRITE_DEADLOCK_ATTEMPTS` |
| Ruby       | `Executor#fenced_rows`                                                            | `FENCED_WRITE_DEADLOCK_ATTEMPTS` |
| JVM        | `Sql.fencedRows`                                                                  | `FENCED_WRITE_DEADLOCK_ATTEMPTS` |
| .NET       | `Sql.FencedRowsAsync`                                                             | `FencedWriteDeadlockAttempts`    |

- A deadlock aborts a caller-owned transaction, so a resend inside one fails with SQLSTATE `25P02`.
  The helper then raises the original `40P01` instead.
- The helper raises any other error after one send.

Every SDK sends a statement without a fence once. `enqueue_batch_v1`, `cancel_v1`, `send_signal_v1`, `send_inbox_signal_v1`,
`complete_human_wait_v1`, `claim_many_v2`, `recover_expired_v1`, and every administrative statement
raise `40P01` to their caller.

The one administrative exception is `sync_concurrency_policies_v1`. Every SDK sends it through the
same helper, so it also gets up to 3 attempts, and only `40P01` repeats it. A resend writes the same
complete desired set, so a repeated sync is safe.

#### Edge validation

`reject_self_task_dependency_v1` rejects a direct self-edge before the table check and returns
SQLSTATE `P1003`.

After each insert statement, `validate_task_dependencies_v1` uses the statement transition table to
validate all inserted edges together:

1. It locks the `task` row of both endpoints of every inserted edge `FOR NO KEY UPDATE` in identity
   order. That lock does not conflict with the `FOR KEY SHARE` locks that enqueue and foreign key
   checks take.
2. It checks whether any inserted dependent is already a prerequisite. When one is, validation takes
   the full path. When every inserted dependent is a sink, validation takes the fast path.

##### Full path

Validation finds every pre-existing weakly connected component touched by either endpoint. It locks
each task identity in those components in UUID order with a transaction advisory lock.

- Inserts into disconnected components do not share a lock.
- Inserts that join or mutate the same component serialize before validation.
- Per-task component locks remain stable when a concurrent transaction merges two components.

The recursive cycle check starts from the inserted prerequisite identities and follows the primary
key's `dependent_task_id` prefix. It does not seed from the whole graph. It rejects transitive
cycles with SQLSTATE `P1003`. The JSON detail contains:

- `dependentTaskId`
- `prerequisiteTaskId`
- at most 101 `cycleTaskIds`
- `truncated`

`Queue` maps that detail to `DependencyCycleError`.

##### Fast path

`enqueue_batch_v1` always takes the fast path, because every dependent it inserts is new. A cycle
through a new edge needs an existing edge that names the new dependent as a prerequisite. The fast
path therefore skips the component locks and the cycle check.

A new sink changes only the transitive counts of its prerequisites' unresolved upstream cone.

1. Validation locks that cone with the same per-task advisory keys, in UUID order.
2. It walks the cone again and locks any member a concurrent writer added, until a walk finds no new
   member.
3. Every task's transitive dependents are a subset of those of some cone source, so it checks only
   the sources. One walk counts the union of the sources' unresolved dependents and stops after 101.
4. Only a union above 100 counts each source separately.
5. Only a source above 100 runs the exact check, which names the offending ancestor.

##### Bound enforcement

The same statement trigger enforces both direct edge bounds and the bound of 100 unresolved
descendants in a cascade. It raises SQLSTATE `P1005` with `taskId`, `limit`, and `max`. `Queue`
maps that to `DependencyLimitExceededError`.

The cascade check walks backward from inserted unresolved edges to affected ancestors. It then walks
forward through their unresolved descendants. `task_dependency_prerequisite_idx`,
`task_dependency_prerequisite_pending_idx`, and `task_dependency_dependent_pending_idx` keep both
traversals scoped to touched components.

`enqueue_batch_v1` inserts the prerequisite edges of every accepted task in a batch with one
statement. The trigger therefore validates the batch's fan-in and fan-out once.

##### Edge updates

Validation runs only on insert. The dependent's cached `pending_prerequisites` counter also counts
each edge as inserted. An update can therefore only release an edge, by setting `released_at` and
`resolution`.

Since schema version 58, the row trigger `task_dependency_reject_change` calls
`reject_task_dependency_change_v1`. It fires before an update that changes `dependent_task_id`,
`prerequisite_task_id`, `on_success`, `on_failure`, or `on_cancellation`. It raises SQLSTATE `55000`
with `dependentTaskId` and `prerequisiteTaskId` in the JSON detail. Before that version, an update
could turn C→A into B→A without a cycle check.

#### Admin reads

`Admin.getTask` and `Admin.listTasks` expose:

- sorted `prerequisiteTaskIds`
- `dependencyPolicy`
- the compatible singular `prerequisiteTaskId` when exactly one edge exists
- `blockedReason`

`Admin.getDependencyLineage(taskId, limit)` returns at most 1,000 edges where the identity is either
the prerequisite or dependent. `limit` defaults to `MAX_TASK_QUERY_PAGE_SIZE`, 1,000. `truncated` is
true when more edges exist. A task gains prerequisite edges only from its own enqueue request, at
most 100, and from at most 100 children across all joins. A prerequisite retains at most 100
dependent edges. One identity therefore holds at
most 300 edges. The default read returns its complete one-hop lineage without a continuation cursor.
A caller-selected lower limit can still set `truncated`.

Each `DependencyLineageRecord` contains both identities, all three terminal policies, `createdAt`,
nullable `releasedAt`, and nullable `resolution`.

`dashboard_task_dependency_v1` exposes the same retained edge evidence to the bounded dashboard
task-detail read.

#### Dashboard task list

`DashboardTaskFilter` contains `all`, `blocked`, `waiting`, `scheduled`, `retried`, `queued`,
`running`, `completed`, `discarded`, and `canceled`.

The internal `readDashboardTasks` in `typescript/dashboard-server/src/server/read-model.ts`, which
the `tasks` procedure calls, maps two filters specially:

- `blocked` maps to runtime state `blocked`.
- `waiting` maps to tasks present in `dashboard_signal_wait_v1` or `dashboard_human_wait_v1`.

Each `DashboardTaskRow` exposes `blockedReason` as `prerequisite_pending` for a blocked state. Its
`prerequisiteTaskIds` contains the sorted unresolved prerequisite identities.

Counts:

- `readDashboardTaskCounts` reports both live populations exactly below its planner threshold.
  Above that threshold, it reads their exact counts from the live runtime and external-wait
  projections.
- `readDashboardTasks` returns filtered page totals. It does not call `readDashboardTaskCounts` or
  embed `DashboardTaskCounts`.
- The SPA reads those navigation counts through the separate `taskCounts` procedure.

Payload and worker columns:

- `DashboardTaskRow` omits `payload`. `readDashboardTaskDetail` is the only task procedure that
  returns it.
- The task page adds the latest-attempt lateral join only when the internal
  `DashboardTasksQuery.worker` is non-null. Without that filter, a terminal row reports a null
  `lastWorkerId`.

Durability projection:

- If the host configures `DashboardDurabilityProjector`, the TypeScript backend reads payload and
  checkpoint names only for that server-side projection. It still omits payload from
  `DashboardTaskRow`.
- Without a projector, task-page durability is null and those columns are absent from the database
  result. Task detail still projects the complete durability plan.
- A projector that declares `payloadKeys` receives only those top-level payload keys instead of the
  whole redacted payload. The demo's `durableDemoPlanForTask` declares `scenario` and `failureMode`.

Priority filter and sort:

- The dashboard `tasksInput.priority` filter is a nullable integer from -100 through 100.
- Its `sort` is `updated` or `priority` and defaults to `updated`.
- `readDashboardTasks` accepts these fields through `DashboardTasksQuery`. It applies the priority
  filter before counting and pagination.
- `readDashboardTasks` also accepts `count`, which the `events` procedure accepts with the same
  meaning.
- The `priority` sort orders by priority descending, then `updated_at` descending, then task
  identity descending.
- `DashboardTasksPage` returns the effective `priority` and `sort`.
- `parseTaskLocation` reads the sort and the cursor from the task URL. The cursor can contain a negative priority.
  The browser ignores the retired `priority` filter in old URLs.

#### Dashboard test enqueue

`enqueueTestInput.priority` is an integer from -100 through 100 and defaults to 0. The router passes it
to `DashboardOperator.enqueueTest`, and the demo operator supplies it to `Queue.enqueue`. The
`redrive` test action ignores this input because `redrive_v1` copies the source priority.

`DashboardEnqueueTestResult.outcome` is an optional `accepted` or `replayed`. The demo operator
fills it from `Queue.enqueueWithResult`. The dashboard can then say when a retained key returned an
existing task instead of a new one.

#### Dependency health

`Queue.health().dependencies` reports:

- blocked tasks
- pending edges
- retained `DependencyFailed` outcomes
- `retentionPruneStarved`

`retentionPruneStarved` records that the latest terminal prune deleted no identities while a
dependency edge kept a prerequisite among the identities past each cutoff that its batch examined.
An identity inside a window does not count. A later
successful prune or a zero-deletion pass without dependency pins clears it.

The three counts scan at most 10,001 matching rows and return at most 10,000. They set `capped` when
any value is a lower bound.

Diagnostic indexes keep the health query from scanning unrelated runtime or history rows:

| Index                                   | Supports                              |
| --------------------------------------- | ------------------------------------- |
| `task_runtime_blocked_queue_idx`        | Global and per-queue blocked counts   |
| `task_dependency_dependent_pending_idx` | Pending-edge joins from live runtimes |
| `task_outcome_dependency_failed_idx`    | Failure counts                        |

The partial indexes exclude ready, scheduled, and active rows from their predicates, so claim does
not use them.

`Queue.queueMetricSnapshot()` splits the dispatch-pressure facts by queue and exposes
`dependencyCountsCapped`. `registerQueueMetrics()` exports them as:

- `workhorse.queue.dependencies.blocked`
- `workhorse.queue.dependencies.pending_edges`
- `workhorse.queue.dependencies.failed_resolutions`
- `workhorse.queue.dependencies.capped`

The only attribute is `workhorse.queue.name`.

### `task_child`

One immutable row links a parent identity to each named child.

#### Columns and constraints

- The primary key is `(parent_task_id, child_name)`, and `child_task_id` is unique.
- One parent can own at most 100 children.
- Names contain 1 through 200 characters.
- `request_fingerprint` stores the complete normalized child request for replay comparison.
- `cancel_with_parent` records whether to request cancellation when the parent is canceled.
  The default is false. The SDKs send `cancelWithParent` in the request only when it is true.
- `created_as_set` distinguishes `runChildren` edges from the compatible single-child contract.
- `created_at` records creation.
- Nullable `joined_at` records the first accepted result read.
- `last_seen_fence_token` records the parent fence that created or successfully joined a child.
- `join_name`, `join_position` and `member_name` are null for earlier calls. A named join stores
  both full names and its position. Its `child_name` is the child UUID as text, not the member name.

The shared cases `durable-run-child-joins-the-child-result` and
`durable-run-children-joins-every-outcome` check in every SDK that the parent is `blocked` while
its children are ready, and that the edge of each child has the policies of its join mode. They also
check that the replay sets `joined_at` and returns the result of each child in one attempt
(SM-1950). The child-set case puts its second child on a queue of its own. Thus it ends the first
child alone, and it checks that the parent stays `blocked` until the second child ends (SM-2017).

#### Named child joins

`create_child_v3` and `create_children_v3` take the join name as the last argument. A join name
and a member name each have 1 through 200 characters. Whitespace is significant. Child names must
be unique within a join. A parent can use 1 through 100 non-empty joins with at most 100 children
in total. The earlier methods still allow one child or one set. The two families cannot mix.

PostgreSQL checks the worker, fence, lease, deadline, attempt timeout and cancellation under the
parent runtime lock. It then checks the immutable handler version and route of the full-tier parent.
Without a version, the join returns `conflict` before it writes anything. Only a named child can
set its own `handlerVersion`. Adding, changing or removing it changes the request fingerprint.
The parent version is never a default. See [ADR 0142](../decisions/0142-replay-named-child-joins-in-order.md).

Each member can set `cancelWithParent`. The request omits false. A change to or from true is a
conflict. The [cancellation policy](#cancellation-and-errors) applies only to the selected edges
that the parent has not joined. Reusing a name in a later join does not copy the policy.

The first position is 1. The next position is the first join that has not
returned its result under this fence. If none remains, the parent can append a new join. An exact
repeat of the most recent join can return the same result. A skipped, renamed or reordered join,
a change from one child to a set, or a change of mode, member names or normalized requests gives
`conflict`. A different overlapping call conflicts in the SDK. Use a set to start children together.

A new join writes a `task_child` row and a `task_dependency` row for each new task. It returns
`created` and blocks the parent. Replay reads only this join, including when the SDK rebuilds the
request with the contract version that each child accepted. It returns `completed` with the result
of a single child or the results by name for a set. PostgreSQL measures the JSON text in bytes
against the parent `result_max_bytes` for each join. `result_too_large` leaves the join unread.
`limit_exceeded` creates no child. A lost lease or a cancellation request gives `stale`.

The task events for creation, parent links and first reads include `join_name`. The worker log
record `workhorse.task.child_processed` keeps its fields. `get_task` reports the minimum failure
policy across the dependency edges. For example, a settled join and an all-success join give
`fail`. Read the individual edges for the policy of each join.

#### Renamed replay of a single child

`create_child_v2` and `create_single_child_v2` return `stored_child_name` alongside their status.
When the requested name differs from the stored one:

- The functions return `conflict`, unless `task_child.last_seen_fence_token` equals the active
  parent's fence.
- When the fences match, the handler already used its individual child in this run. Another name
  then returns `limit_exceeded`.

A resumed handler receives a new fence even when suspension preserves its logical attempt. A null
marker on an older edge makes its first renamed replay a conflict. Each SDK's conflict message
includes the stored and requested names.

The retained `create_child_v1` and `create_single_child_v1` functions keep their original limit
diagnosis for older clients.

#### Creating one child

`create_child_v2(parent_task_id, worker_id, fence_token, child_name, request)` runs these steps:

1. It locks and validates the exact active, unexpired parent generation.
2. It calls `enqueue_many_v1` and inserts `task_child`.
3. It adds a `task_dependency` edge from parent to child with success `release`, failure `fail`, and
   cancellation `cancel`.
4. It moves the parent from active to blocked, sets its `pending_prerequisites` to its pending
   edges, and clears ownership in the same transaction.

A rollback removes the child, lineage, dependency, events, and suspension.

A child whose `deadline` has already passed reaches its `task_outcome` inside `enqueue_many_v1`,
before its edge exists. After the `parent_linked` event, the function therefore passes that outcome
to `resolve_dependents_many_v1`. That call settles the blocked parent in the same transaction.

Workhorse rejects coalescing and additional dependency options for child requests.

`create_single_child_v2` retains that implementation. The public `create_child_v2` wrapper rejects
any `created_as_set` edge before it delegates. That keeps the single-child replay contract
compatible without letting it consume a child-set replay.

#### `runChild` lifecycle

`HandlerContext.runChild(name, type, payload, options)` calls the fenced transition. It suspends the
handler without consuming its logical attempt. `create_child_v2` rejects a child name outside 1 to
200 characters, and `task_child.child_name` enforces the same bound.

1. Child success releases the parent through the dependency resolver.
2. The next claim has a new fence and restarts the handler from entry.
3. `runChild` replays and returns the retained result.

`child_created`, `parent_linked`, and the first `child_joined` record the lifecycle. A later parent
retry reads the same result without creating another child or appending another join event. A
handler that creates no child completes through the ordinary completion path.

#### Contract versions on replay

TypeScript `runChild`, `runChildren`, and `runChildrenAll` validate and stamp each child's current
contract through `EnqueueContractsModule.taskAcceptance`.

For a named join, the module reads the current contracts together. On `conflict`, it uses
`task_child_in` to find children of that join only. For an unnamed call it uses `task_child`.
It reads each child's `contract_version` through `get_task` and rebuilds the request under those
versions. It retries once if the rebuilt request differs. The handler version stays as requested.

- A stored null version keeps the child uncontracted.
- The rebuild restores both size limits and both sensitive-key lists without changing the
  current-contract cache.
- If the current contract rejects the replayed payload's schema or size, the module rebuilds under
  the stored versions before writing.
- If that rebuild also rejects the payload, the original validation error remains.

PostgreSQL still compares the complete request. A changed payload, type, option, set membership, or
join mode therefore remains a `ChildConflictError`.

#### Queue of a child request with no queue

A child request that names a queue keeps that queue. If a child request names no queue, the SDK puts
the child in the queue of the parent task, in every SDK. The queue list of the worker and the
`defaultQueue` of a TypeScript `Queue` do not change it. A handler on a fast-tier queue cannot run
children, so the queue of the parent task is a full-tier queue. [ADR
0097](../decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md) records the
rule.

| SDK        | Where the SDK sets the queue of a child request with no queue                                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------- |
| TypeScript | `ChildTasksModule.childRequest` in `typescript/core/src/queue/child-tasks.ts`                                  |
| Python     | `serialize_child_request` in `python/src/workhorse/_protocol.py`                                               |
| Go         | `HandlerContext.serializeChildRequest` in `go/child_tasks.go`, from `Task.Queue`                               |
| Rust       | `child_request` in `rust/src/children.rs`, from `parent.queue`                                                 |
| Ruby       | `Queue#serialize_child_request` in `ruby/lib/stablemates/workhorse/queue.rb`                                   |
| JVM        | `Queue.serializeChildRequest` in `jvm/workhorse/src/main/java/run/workhorse/Queue.java`, from `parent.queue()` |
| .NET       | `Queue.ChildInput` in `dotnet/src/Workhorse/Queue.Durable.cs`, from `parent.Queue`                             |

TypeScript `Queue.createChild`, `Queue.createChildren`, and `Queue.createChildrenAll` take a claimed
parent task, so they follow the same rule.

Before ADR 0097, a child request with no queue went to the queue `default` in Python, Go, and Rust.
TypeScript used the `defaultQueue` of the worker's `Queue`, and Ruby used the first queue of the
worker. PostgreSQL compares the queue of a replayed request with the stored request. Thus a parent
task that created a child before an upgrade can send a different queue after the upgrade.

On `conflict`, the rebuild that [Contract versions on replay](#contract-versions-on-replay)
describes also reads the `queue_name` of each stored child through `get_task`. A rebuilt request
with no queue takes the queue of the stored child with the same name. TypeScript also requires the
same type, as it does for the contract version. The parent task then joins its child. A request
that names a queue keeps that queue, so a changed queue remains a `ChildConflictError`. All seven
SDKs do this rebuild. The JVM reads the stored queues in `TaskContext.acceptedContractVersions`.
.NET reads them in `DurableContext.AcceptedContractVersionsAsync` in `Worker.Durable.cs`.

#### Creating a child set

`create_children_v1(parent_task_id, worker_id, fence_token, children, mode)` accepts 0 through 100
unique named requests and mode `settled` or `all_success`.

1. A non-empty first call creates every child and dependency edge.
2. It then moves the parent to blocked and sets its `pending_prerequisites` to its pending edges.
3. After the `children_created` event, it passes every child that already holds a `task_outcome` to
   `resolve_dependents_many_v1` in one call. One example is a child created past its deadline.

Replay requires the exact names, normalized requests, and mode. It returns only after every child
reaches a terminal state.

- The joined object must not exceed the `result_max_bytes` of the parent task, which defaults to
  1,048,576 bytes. An oversized join returns `result_too_large` without copying the object to the
  client.
- `children_created` and `children_joined` each append once per set.

#### Join modes

| Mode          | Edge policies (success, failure, cancellation) | Result                                       |
| ------------- | ---------------------------------------------- | -------------------------------------------- |
| `settled`     | `release`, `release`, `release`                | Keyed by child name; one outcome per child   |
| `all_success` | `release`, `fail`, `cancel`                    | Raw successful results under the child names |

In mode `settled`, each value is exactly one of:

- `{ status: "succeeded", result }`
- `{ status: "failed", error }`
- `{ status: "canceled", error }`

The ordered `children` array uses the same value under `outcome`. TypeScript and Python rebuild
insertion-ordered maps, and Go returns `[]ChildResult` in request order. The error value is the
bounded terminal evidence from `task_outcome.error`.

In mode `all_success`, failure takes precedence over cancellation if more than one rejected outcome
exists. Prerequisite identity then breaks ties. Terminal evidence names the prerequisite whose
resolution selected the parent outcome, regardless of settlement order.

#### Handler API for child sets

- `HandlerContext.runChildren(children)` uses `settled` and returns `ChildOutcomes<TResult>`.
- `HandlerContext.runChildrenAll(children)` uses `all_success` and returns `TResult`.
- Zero children return `{}` without suspension in either mode.
- Retry and duplicate dependency wakeups reuse the same edges and results without appending another
  join event.
- `ChildResultLimitExceededError` reports the measured and configured aggregate result sizes.

#### Cancellation and errors

By default, a child keeps running when its parent is canceled. For each live, unjoined child
with `cancel_with_parent` set, a `CancellationRequested` outcome queues a request in the same
transaction. A group cancellation uses the same rule. If a purge deletes the parent, the edge
delete trigger queues a request for each such child that stays. A deadline, failure, or
dependency outcome does not queue a request. A child outcome cannot restart a terminal parent.

`pending_child_cancellation` holds the child ID, requester, reason and queue time. To check the
backlog, run `SELECT count(*) FROM workhorse.pending_child_cancellation`. After recovery,
`tick_v1` takes the recovery limit, with a minimum of 1 and a maximum of 32 requests per tick.
It orders them by `queued_at` and `child_task_id`. It puts busy or failed requests and requests
for tasks due for deadline recovery at the end. It removes requests for tasks that have ended
or no longer exist. Neither `recover_expired_v1` nor TypeScript `Queue.recoverExpired` delivers
requests. Use `tick_v1` or let a worker run its ticks.

Before delivery, a child can start, resume, retry, create children or finish. Delivery calls
`cancel_v1`. An active owner must acknowledge the request or lose its lease. The first request
keeps its requester and reason. A busy child or dependent does not fail the tick. For other
delivery errors, check `maintenance_run.phases` for `deliveryError` in the `recover` entry.
The request stays pending. Correct the reported error so a later tick can deliver it.
Each failed attempt marks the maintenance run as failed and leaves `last_completed_at` unchanged.
Delivery does not change the recovery error or counts that the tick returns.
See [ADR 0140](../decisions/0140-request-cancellation-on-selected-child-edges.md).

| Error                     | Meaning                                                                |
| ------------------------- | ---------------------------------------------------------------------- |
| `ChildLeaseLostError`     | Stale ownership                                                        |
| `ChildConflictError`      | A changed replay                                                       |
| `ChildLimitExceededError` | A second child, a second child set, or a set of more than 100 children |

The unnamed single-child function returns `limit_exceeded` for an unnamed set. Callers
therefore cannot mix the two replay contracts.

The worker fails the parent with no retry at `ChildConflictError`, `ChildLimitExceededError`, and
`ChildResultLimitExceededError`, and keeps the current attempt. A replay makes the same child calls,
so a retry gets the same refusal
([Schema and protocol: Durable replay conflicts](schema-and-protocol.md#durable-replay-conflicts)).

#### Lineage reads

- `Admin.getTask` and `Admin.listTasks` expose `parentTaskId` and sorted `childTaskIds`.
- `Admin.getChildLineage(taskId, limit)` returns at most 1,000 edges in either direction and
  reports truncation. Each record includes the child's terminal state and bounded error when
  available.
- `readDashboardTaskDetail` reads at most 102 child rows and returns at most 101. A task can own 100
  children and be one parent's child, so that response contains its complete direct child lineage.
- `dashboard_task_child_v1` gives the dashboard the same lineage.
- For a named join, the dashboard and `Admin.getChildLineage` return the name as a JSON array
  encoded as text, for example `["estimate", "calculate"]`. Older readers that select the column
  directly see the child UUID. An unnamed edge keeps its original name, which can look like a
  pair. Check `join_name` on the edge or in the creation event to distinguish these cases.

#### Retention

The parent owns edge lifetime. `prune_terminal_tasks_v1` refuses to prune it while any linked child
is live or has not crossed the identity, outcome, and history cutoffs. Parent deletion then removes
dependency and child edges atomically. The next pass can then reclaim children without a foreign-key
cycle.

#### Child health

`Queue.health().children` reports:

- waiting parents
- live children
- unjoined successful results
- retained parents that child policy failed or canceled

Each count scans at most 10,001 matching rows and returns at most 10,000. It sets `capped` when any
value is a lower bound.

### `task_runtime`

This table is the only mutable lifecycle relation.

#### State-specific fields

Its check constraint makes state-specific fields mutually exclusive:

- `scheduled`
  - `run_at` is populated.
  - Ready and ownership fields are null.
  - `wait_name` and `attempt_started_at` are either both null for enqueue/retry delay or both
    populated for a suspension. Only a [permit suspension](#task_permit_suspension) sets
    `permit_wait_fence`.
- `blocked`
  - `run_at` preserves the requested dispatch time.
  - Ready, ownership, wait, and attempt-start fields are null.
  - No dispatch partial index contains the row.
- `ready`
  - `ready_at` and FIFO `sequence` are populated.
  - Ownership fields and `wait_name` are null.
  - A resumed timer can preserve `attempt_started_at`.
- `active`
  - Worker, acquisition, heartbeat, expiry, positive fence, and logical `attempt_started_at` are
    populated.
  - Ready placement and `wait_name` are null.
  - The optional cancellation-request timestamp carries optional attribution and reason. Each can
    stay null. Neither can appear without the timestamp.

#### Dependency counter and flag

`task_runtime.pending_prerequisites` and `task_runtime.dependency_rejected` summarize a blocked
row's dependency edges.

- The counter equals the number of its edges whose `released_at` is null.
- The flag is true when a resolved edge chose `fail` or `cancel`.
- Every other state holds `0` and `false`, which `task_runtime_dependency_counter_check` enforces.
- `task_runtime_pending_prerequisites_check` keeps the counter non-negative.

Writers of the counter:

- `enqueue_batch_v1` sets the counter when it blocks a dependent.
- `create_single_child_v1` and `create_children_v1` set it from the parent's pending edges when they
  block the parent.
- `resolve_dependents_many_v1` decrements it and releases or terminates the row at zero.

Schema history:

- Schema version 30 added both columns and backfilled them for blocked rows from their edges.
- Schema version 32 resolved every unreleased parent-to-child edge whose child already held an
  outcome. That releases or settles parents that an earlier version left blocked on a child created
  past its deadline.

#### Drift functions (schema version 38)

Schema version 38 added `dependency_counter_drift_v1(p_limit)` and
`repair_dependency_counters_v1(p_limit)`. `p_limit` defaults to 1,000 and must be from 1 through
100,000.

The drift function reads blocked rows in `task_id` order without locking them. It returns two kinds
of row:

- a row whose counter or flag disagrees with its edges, marked by its `counter_drifted` column
- a row with no pending edge, marked by its `edges_resolved` column

The repair function takes the same candidates. It locks them `FOR NO KEY UPDATE` in `task_id` order
and recounts their edges under the lock.

| Row after recount                    | Repair                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| Has pending edges                    | Gets the recounted counter and flag                                              |
| No pending edge and a rejecting edge | Fails or is canceled                                                             |
| Any other row with no pending edge   | Releases with `dependency_released.details.reason` `dependency_counter_repaired` |

- Each repaired row appends one `dependency_counter_repaired` event with `source` `repair`.
- Both settlements go through `settle_dependents_v1`.
- The repair returns `(task_id, recorded_pending_prerequisites,
  pending_edges, action)` with `action` `recounted`, `released`, or `rejected`.
- No routine calls either function.

#### Governed drift repair (schema version 40)

Schema version 40 put the drift check and repair behind a governed operator surface. The operator
contract is not the two raw functions. It is:

- `Admin.listDependencyDrift(limit)`
- `Admin.repairDependencyDrift(audit, limit)`
- `workhorse admin repair-dependencies`

`limit` defaults to 1,000 and must be an integer from 1 through `MAX_DEPENDENCY_DRIFT_LIMIT`
(100,000). The client rejects any other value before it queries.

`listDependencyDrift` calls `list_dependency_drift_v1(p_limit)`. It returns each drifted row's
`task_id`, `queue_name`, `pending_prerequisites`, `pending_edges`, `dependency_rejected`,
`rejected_edges`, and planned `action`. The plan is:

- `recounted` while a pending edge remains
- `rejected` after a rejecting resolution
- `released` otherwise

The read writes nothing, and the repair recounts under lock. The repair's action can therefore
differ from the plan.

`repairDependencyDrift` calls `repair_dependency_drift_v1(p_limit, p_requested_by, p_reason,
p_request_id)`. It rejects a `requested_by` outside 1 through 200 characters, a `reason` outside 1
through 2,000 characters, and a `request_id` outside 1 through 512 UTF-8 bytes.

Each `dependency_counter_repaired` event it appends adds these to the version 38 details:
`requested_by`, `request_reason`, `request_id_preview`, `request_id_digest`, and
`request_id_length`. The digest is the first 12 hexadecimal characters of the SHA-256 of the request
id. Workhorse does not store the raw id.

The request id correlates the repair and is not an idempotency key. A rerun finds only rows that
drifted again.

- `repair_dependency_counters_internal_v1(p_limit, p_audit)` holds the repair body.
- `repair_dependency_counters_v1` keeps its version 38 signature and result and records no audit.

- `workhorse admin repair-dependencies --dry-run` calls the read and needs neither a reason nor
  confirmation.
- Without `--dry-run`, the command requires `--reason`, `--env`, and confirmation of the target
  `dependencies`. It generates a request id unless `--request-id` supplies one.

`queue_health_v1` does not report drift.

#### Priority and attempts

`task_runtime.priority` duplicates the accepted `task.priority` so claim can remain on the ready
index. Pending debounce replaces both values in one transaction. Retry, recovery, durable waits, and
promotion preserve the value while moving the same row between live states.

- `max_attempts` is an integer from 1 through 100. `enqueue_batch_v1` defaults it to 25.
- Each SDK reads an omitted attempt limit or an explicit 0 as 25. This applies to an enqueue, a
  child task, and the task of a schedule. Each SDK refuses any other value outside 1 through 100
  before the statement that writes the task, as [ADR 0115](../decisions/0115-read-a-zero-max-attempts-and-a-zero-idempotency-ttl-as-the-default.md) records.
- A child set, a task group create, and a task group add check the options of every request before
  their first statement. That statement can be the compatibility query, a payload contract read, a
  membership read, or a tier read. This applies to the attempt limit, the priority, and each other option that the SDK
  checks. PostgreSQL still checks the options that the SDK does not check.
- A failure or recovery retries only while the failed attempt number is below `max_attempts`.
  Otherwise the task fails.
- Retry and recovery increment `current_attempt` while moving the same row back to ready or
  scheduled.
- Named durable timer suspension preserves `current_attempt`, because waiting is successful control
  flow rather than failure. Promotion and the next claim continue the same logical attempt with a
  new fence.
- `previous_retry_delay_ms` stores only the previous decorrelated-jitter selection needed for the
  next deterministic step. Workhorse clears it for other policy types.

#### Retry delay selection

PostgreSQL validates policy shape and numeric bounds, selects the delay, performs the state
transition, and writes provenance. Explicit persisted policies apply consistently to handler failure
and expired-lease recovery.

`retry_delay_v1` selects the delay in this order:

1. An override, including 0: a numeric `Queue.fail` delay, a numeric or callback-derived
   `WorkerOptions.retryDelayMs`, or an explicit `Queue.recoverExpired` delay.
2. The persisted retry policy. It is the policy of the enqueue request, or the
   [queue default](#queue-default-retry-policy) that the enqueue copied into the task.
3. Without a policy, compatibility remains path-specific:
   - Handler failure uses the legacy random delay
     `(count ** 4) + 15 + floor(random() * 10) * (count + 1)` seconds.
   - Lease recovery and execution timeout use a delay of 0.

The defaults of step 3 do not change in a 1.x release. A retry at once after an execution timeout
can start while the handler of the timed-out attempt still runs. To delay it, set a policy on the
task or a default on its queue.
[ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md)
records why the default stays.

A worker callback can return `undefined` to omit the override, so step 2 or 3 applies. The worker
validates any other result before `fail_v1`, because `fail_v1` reads `-1` as terminal failure.
Retry-budget enforcement remains in SQL regardless of delay source.

For an ordinary handler error, the worker can supply the override in step 1. For an uncaught
[checkpoint permit](#checkpoint-permits) configuration error, it skips the worker delay and its
callback. It sends SQL `NULL` to `fail_v2`, so step 2 or 3 applies. The worker also checks wrapped
causes. A terminal conflict takes precedence: the worker sends `-1` and the task does not retry.

Policy bounds:

- All delay fields are integers from 0 through 31,536,000,000 milliseconds (365 days).
- Exponential `multiplier` is an integer from 1 through 100.
- `maxDelayMs` must be at least `initialDelayMs` or `baseDelayMs`.

Decorrelated jitter hashes stable task identity, current attempt, and persisted previous delay.
Replay and `Queue` recreation therefore select the same value.

#### Queue default retry policy

An operator can set a default retry policy for a queue. An enqueue copies it into each new task of
the queue whose request has no `retryPolicy`.

- `queue_control.default_retry_policy` holds the normalized default or NULL. A check constraint
  holds it to the output of `normalize_retry_policy_v1`. Migration 0111 adds the constraint
  `NOT VALID`, and migration 0112 validates it under `SHARE UPDATE EXCLUSIVE`.
- `set_queue_retry_policy_v1(p_queue_name, p_retry_policy, p_requested_by, p_reason)` validates
  the actor and the reason with the limits of queue pause. It normalizes the policy and takes the
  shared tier lock of the queue. Then it upserts the `queue_control` row with
  `default_retry_policy_updated_by`, `default_retry_policy_reason`, and
  `default_retry_policy_updated_at`. It does not change `updated_by`, `reason`, `updated_at`, or the
  request ID columns of the pause. A NULL policy clears the default. The function returns the
  stored policy or NULL.
- The setter takes the tier lock before the row, as `set_queue_tier_v1` and an enqueue do. Without
  it, a tier change can hold the exclusive tier lock and wait for the row, while the transaction of
  the setter holds the row and waits for the tier lock in a later enqueue. PostgreSQL then ends one
  of them with SQLSTATE `40P01`.
- Each queue administration call, the setter included, must run in its own transaction, as
  [Operations: Queue administration transactions](operations.md#queue-administration-transactions)
  states. The tier-lock order of the setter does not prevent a deadlock in a transaction that also
  pauses the queue, changes its history settings, purges it, or enqueues into it.
- `queue_retry_policy_v1(p_queue_name)` returns the default, or NULL when the queue has none.
- `lock_queue_controls_internal_v1` takes the shared tier lock and reads the tier and the default
  of each queue in one statement. `lock_queue_tiers_v1` reads its fast-tier queues from it. Thus
  `enqueue_batch_v1` and `enqueue_debounce_v1` read `queue_control` as often as before.
- `enqueue_batch_v1` copies the default after the idempotency fingerprint. The fingerprint therefore holds
  the policy of the request, and a change of the default does not make a replay conflict.
- The replacement path of `enqueue_debounce_v1` copies the default in the same way.
- A schedule fire enqueues through `enqueue_batch_v1`. A definition without a policy therefore gets
  the default that is in force when the schedule fires.
- `redrive_v1` copies the stored policy of the source task. It does not read the default again.

The precedence is: the policy of the request, then the default of the queue, then the defaults of
step 3. A change of the default does not change a task that already exists. An enqueue copies the
default of its read in `lock_queue_controls_internal_v1`. If a change commits after that read and
before the enqueue commits, the task gets the earlier default. A task accepted before a default
exists keeps no policy, so step 3 applies to it.

Each SDK has a call that sets the default and a call that reads it. The set call takes the audit
of queue pause and does not record its request ID. Each call rejects an empty queue name before
its statement.

| SDK        | Set                                                       | Read                                   |
| ---------- | --------------------------------------------------------- | -------------------------------------- |
| TypeScript | `Admin.setQueueRetryPolicy(queueName, policy, audit)`     | `Admin.getQueueRetryPolicy(queueName)` |
| Python     | `Admin.set_queue_retry_policy(queue_name, policy, audit)` | `Admin.get_queue_retry_policy`         |
| Go         | `Admin.SetQueueRetryPolicy(ctx, queue, policy, audit)`    | `Admin.GetQueueRetryPolicy`            |
| Rust       | `Admin::set_queue_retry_policy(queue, policy, audit)`     | `Admin::get_queue_retry_policy`        |
| Ruby       | `Admin#set_queue_retry_policy(queue, policy, audit:)`     | `Admin#get_queue_retry_policy`         |
| Java       | `Admin.setQueueRetryPolicy(queue, policy, audit)`         | `Admin.getQueueRetryPolicy`            |
| Kotlin     | `Admin.setQueueRetryPolicySuspend(queue, policy, audit)`  | `Admin.getQueueRetryPolicySuspend`     |
| C#         | `Admin.SetQueueRetryPolicyAsync(queue, policy, audit)`    | `Admin.GetQueueRetryPolicyAsync`       |

Python `AsyncAdmin` has the same two calls. A null policy clears the default in each SDK. Java
returns an empty `Optional` and C# returns `null` for no default. C# takes a typed `RetryPolicy`.
The other SDKs take a JSON object, and PostgreSQL checks it. Ruby and the JVM check the shape of an
enqueue policy before the statement, but not the policy of the set call.
[ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md)
records these differences.

A policy has the three types and the keys of earlier releases. Exponential jitter and a new policy
type wait for 2.0.0, because each changes the `RetryPolicy` type that a 1.x caller holds
([ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md)).

#### Dispatch indexes

Selective indexes keep unrelated states out of each access path:

| Index                                 | Predicate                   | Purpose                                                                         |
| ------------------------------------- | --------------------------- | ------------------------------------------------------------------------------- |
| `task_runtime_ready_idx`              | `state = 'ready'`           | All ready rows by `(queue_name, priority DESC, sequence, task_id)`              |
| `task_runtime_unversioned_ready_idx`  | Ready without a route       | Claims without a version in the same order                                      |
| `task_runtime_versioned_ready_idx`    | Ready with a route          | Claims in the same order for each matching route                                |
| `task_runtime_handler_backlog_idx`    | `handler_route IS NOT NULL` | Handler version backlog by `(queue_name, task_id)`                              |
| `task_runtime_scheduled_idx`          | `state = 'scheduled'`       | Bounded due promotion by `(run_at, task_id)`                                    |
| `task_runtime_expired_active_idx`     | `state = 'active'`          | Active recovery candidates by `task_id`; expiry stays heap-only for HOT updates |
| `task_runtime_active_queue_shard_idx` | `state = 'active'`          | The active leases of one admission shard by `(queue_name, admission_shard)`     |

The table uses fillfactor 70 because heartbeat and lifecycle updates are intentional churn. State
changes can still require index maintenance when rows enter or leave a partial index.

Migration 0102 (schema version 101) builds `task_runtime_active_queue_shard_idx` with
`CREATE INDEX CONCURRENTLY`, so the build does not block writes. The capacity release trigger counts
the leases of one shard through it, as
[Capacity release notifications](lifecycle.md#the-shard-count) describes. A heartbeat changes no
column of the index and does not change `state`, so it stays a HOT update. A claim moves a row into
the active state, so it writes one entry into this index, as it does into the other active
indexes. A release moves a row out of the active state and writes no entry into it.

#### Ready index growth

The key of both `state = 'ready'` indexes is a value that only increases:

- `sequence` for `task_runtime_ready_idx`
- `ready_at` for `task_runtime_ready_age_idx`

Every insertion lands at the right edge. The pages that a completion emptied fill again slowly. The
two indexes therefore grow well past what their live rows need and then settle.

Measured on PostgreSQL 18 with a backlog held at 2,000 tasks, 200,000 claims produced this growth:

| Index                        | Start    | Steady size |
| ---------------------------- | -------- | ----------- |
| `task_runtime_ready_idx`     | 17 pages | 559 pages   |
| `task_runtime_ready_age_idx` | —        | 385 pages   |

Both were flat for the last 120,000 claims. A full manual `VACUUM` afterwards returned no pages.
Vacuum returns index space for reuse and never to the operating system.

A paired run at the same churn lowered `autovacuum_vacuum_scale_factor` to 0.01 and
`autovacuum_vacuum_cost_delay` to 0 on the table. That did not change the outcome. At that rate both
arms crossed their trigger within seconds, and `autovacuum_naptime` set the pace instead. Therefore,
`task_runtime` carries only `fillfactor`.

`REINDEX CONCURRENTLY` reclaims that space. It returns the index to 17 pages while claims
continue:

```sql
REINDEX INDEX CONCURRENTLY workhorse.task_runtime_ready_idx;
```

Workhorse schedules no reindex. The measured growth is a bounded plateau rather than a leak, so an
installation needs none by default.

The open question is whether the plateau scales with the backlog. `pnpm soak:observe` records these
in each observation:

- every `task_runtime` index size
- the heap size
- the autovacuum counters
- the table's storage parameters

`pnpm soak:report` derives the per-index growth across the series. If an operator sees that series
climb rather than settle, the operator can use the statement above.

#### Queue name

`queue_name` is a UTF-8 string of 1 through 256 bytes, the limit that the policy functions use.
Since migration 0094 (schema version 93), `enqueue_batch_v1` raises `queue name must contain at most
256 UTF-8 bytes` before any lock or write. Every enqueue entry point calls it, so the limit applies
to plain, keyed, debounced, and throttled requests. `enqueue_debounce_v1` raises the same error
before its first lock, because a debounce request can return before it calls `enqueue_batch_v1`.
Outside read committed, `lock_queue_tiers_v1` raises the same error for any call with a longer name,
for example a redrive of a task that an earlier release accepted. `sync_schedule_definitions_internal_v1` raises
`schedule queue name must contain at most 256 UTF-8 bytes`, because each fire enqueues its task.
No table constraint holds the limit, so a task or `queue_control` row that an earlier release
accepted with a longer name stays. A stored schedule with a longer name also stays, but each fire
of it fails in the enqueue. Before migration 0095 (SM-1927), that failure also fails the pass of
`fire_due_schedules_v2` for the other schedules. Before migration 0094, a name of 257 to 7,999 bytes was accepted, and a longer name failed
in `pg_notify` with `payload string too long` (SM-1939).

#### Task type

Since migration 0115 (schema version 114), each write limits `task_type` to a UTF-8 string of 1
through 256 bytes. An older row can have a longer type. Since that migration,
`enqueue_batch_v1`, `enqueue_debounce_v1`, and `enqueue_throttle_v1` raise `task type must contain
at most 256 UTF-8 bytes` before any lock or write.
`sync_schedule_definitions_internal_v1` raises `schedule task type must contain at most 256 UTF-8
bytes`, and `sync_contract_definitions_v1` raises `contract task type must contain at most 256
UTF-8 bytes`. `redrive_v1` raises `task type must contain at most 256 UTF-8 bytes` for a source
with a longer task type, before it writes the copy, and so does each task of `redrive_many_v1`.
Each SDK refuses a longer task type or queue name first, before any statement, with its typed name
size error. The task type of a child task is the exception: the SDK leaves it to PostgreSQL, so the
replay of a parent that an earlier release started still gets its stored child
([ADR 0133](../decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)).
No table constraint holds the limit, so a row that an earlier release accepted with a longer task
type stays. A stored schedule with a longer task type fails each fire, and a stored task group
callback with one records a `callback_failed` event.

#### Concurrency key

`concurrency_key` is null or a UTF-8 string of 1 through 256 bytes. `task` retains the accepted
value. `task_runtime` duplicates it for admission without joining lifetime identity. The key is
queue-scoped. Keyless tasks consume only queue capacity.

`task_runtime_active_queue_key_expiry_idx` contains only active rows. It orders them by queue,
concurrency key, and task identity. `claim_v1` reads heap-only `expires_at` while counting admission
pressure. The concurrency policy bounds those candidates. No active partial index stores
`expires_at`, so an accepted heartbeat can use a HOT update.

#### Budget name

`budget_name` is null or a non-empty UTF-8 string through 256 bytes, mirrored from `task` the same
way. `budget_cost` also mirrors `task`. A null cost means one token for a task that names a
[budget](#naming-a-budget-on-a-task). Three partial indexes cover only rows that name a budget:

| Index                                   | Key                         | Rows   |
| --------------------------------------- | --------------------------- | ------ |
| `task_runtime_active_budget_expiry_idx` | `(budget_name, task_id)`    | Active |
| `task_runtime_ready_budget_queue_idx`   | `(queue_name, budget_name)` | Ready  |
| `task_runtime_ready_budget_idx`         | `(budget_name, queue_name)` | Ready  |

Rows without a budget never enter them.

#### Column types

The columns of `task_runtime`, with their PostgreSQL types and keys:

| Column                    | Type          | Key         |
| ------------------------- | ------------- | ----------- |
| `task_id`                 | `uuid`        | Primary key |
| `queue_name`              | `text`        |             |
| `concurrency_key`         | `text`        |             |
| `state`                   | `text`        |             |
| `current_attempt`         | `int`         |             |
| `fence_token`             | `bigint`      |             |
| `run_at`                  | `timestamptz` |             |
| `sequence`                | `bigint`      |             |
| `worker_id`               | `text`        |             |
| `expires_at`              | `timestamptz` |             |
| `wait_name`               | `text`        |             |
| `permit_wait_fence`       | `bigint`      |             |
| `attempt_started_at`      | `timestamptz` |             |
| `child_wait_attempt`      | `int`         |             |
| `cancel_requested_at`     | `timestamptz` |             |
| `cancel_requested_by`     | `text`        |             |
| `cancel_reason`           | `text`        |             |
| `previous_retry_delay_ms` | `bigint`      |             |

### `task_outcome`

This table stores the semantically immutable terminal state. Completion, terminal failure, or
cancellation deletes runtime and inserts the outcome in one transaction.

`queue_name` records the queue at completion. `complete_v1` copies it from the runtime row.
For an insert that omits it, `task_outcome_fill_queue` reads the task. The trigger updates no
shared counters. The dashboard uses `task_outcome_state_queue_idx` on `(state, queue_name)` and
`task_outcome_retried_idx` on `current_attempt` for attempts above 1.

#### Columns

| Outcome   | Semantic column                   |
| --------- | --------------------------------- |
| Succeeded | `result`                          |
| Failed    | `error`                           |
| Canceled  | The bounded cancellation envelope |

- Those semantic columns never change.
- Each terminal function sets the retention-only `history_through_at` watermark when it inserts the
  outcome.
- Never-started cancellation uses fence zero and has no attempt row. Started cancellation retains
  ownership provenance.
- The retention-only `held_until` column is null until a statement removes a reference that held
  the task after the row window of one lag: an enqueue key, a schedule occurrence, a dependency edge,
  a child edge, a redrive edge, or a task group membership. That statement writes the end of the
  hold through `save_terminal_hold_ends_internal_v1`, and queue health counts that lag as due from
  it. `terminal_hold_end_internal_v1` states the rule for both. ADR 0122 lists each such statement. A reference that went before migration 0097 left no value. `fast_task_outcome` has no such
  column ([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)). Since
  migration 0104, an end that this column cannot take, because the task is fast-tier or another
  transaction locks the outcome, goes to `terminal_hold_end`, and it stays there until the cleanup
  batch that deletes the task. Since migration 0109, an end that the current windows make
  irrelevant, but that a window of 24 hours makes relevant, also goes to `terminal_hold_end`. If an
  operator later makes a window shorter, health counts the task from that end.

#### Dispatch and retention

Terminal tasks no longer occupy dispatch indexes. Automated retention never deletes an outcome
alone. A statement trigger, `task_outcome_settle_task_groups_insert`, records the outcome of a task
group member in the transaction that inserts it, and that transaction counts it in a counter shard
at commit ([Task groups](task-groups.md#count-a-member-outcome)). It removes the stable terminal task only after every retention boundary has elapsed and no
history rows remain.

#### Dead-letter index

Failed outcomes additionally have one cold partial index ordered by immutable completion time and
identity. `list_dead_letters_v1` uses it for bounded cursor pages. A page holds 1 through 1,000
rows (`MAX_REDRIVE_BATCH_SIZE`) and defaults to 100. It joins the frozen accepted `task` definition
only after selecting terminal candidates. This index is not a dispatch path, and claim never reads
it.

`fast_task_outcome_failed_finished_idx` gives failed fast-tier outcomes the same order, and the
listing reads both indexes. Since migration 0061 (schema version 60), a dead-letter page
therefore reads only failed outcomes in both tiers.

#### Column types

The columns of `task_outcome`, with their PostgreSQL types and keys:

| Column            | Type          | Key         |
| ----------------- | ------------- | ----------- |
| `task_id`         | `uuid`        | Primary key |
| `state`           | `text`        |             |
| `current_attempt` | `int`         |             |
| `fence_token`     | `bigint`      |             |
| `result`          | `jsonb`       |             |
| `error`           | `jsonb`       |             |
| `finished_at`     | `timestamptz` |             |
| `queue_name`      | `text`        |             |

### `task_query`

This table is a bounded projection for operator routing. Workhorse creates it with each task.

#### Columns and maintenance

- It stores `task_id`, `queue_name`, `task_type`, and immutable `created_at`.
- A pending debounce replacement can update the two routing fields.
- Claims, retries, promotion, cancellation, completion, and heartbeats never write this table.

`project_task_query_v1` maintains the projection through `task_query_projection_insert` and
`task_query_projection_update`. The triggers run after `task` insert or a routing-field update.

#### Listing

`list_tasks_v1` runs these steps:

1. It scans the dedicated global, queue, or type creation-time indexes.
2. It joins each candidate to its authoritative `task_runtime` or `task_outcome` row before applying
   a state filter.
3. It joins `task` for priority and optional payload projection.

Workhorse adds no broad query index to `task_runtime`. Pages use immutable `(created_at, task_id)`
keys and a filter/projection-bound signature. Cross-page state membership is weakly consistent until
Workhorse implements snapshot pagination.

#### Payload projection

By default, the listing omits the payload. If a caller requests it, PostgreSQL applies bounded
top-level redaction before checking the response byte ceiling. It returns explicit omission status.
These controls bound disclosure and returned size for selected rows. They do not bound accepted
payload size or requested detoasting work.

#### Column types

The columns of `task_query`, with their PostgreSQL types and keys:

| Column       | Type          | Key         |
| ------------ | ------------- | ----------- |
| `task_id`    | `uuid`        | Primary key |
| `queue_name` | `text`        |             |
| `task_type`  | `text`        |             |
| `created_at` | `timestamptz` |             |

### `task_redrive`

This table stores insert-only lineage from source to target, and the operator audit.

#### Keys and columns

- The source/request hash primary key serializes exact replay.
- Unique target identity gives every new execution one parent.
- Workhorse never stores raw request IDs.
- The row retains safe request preview/digest/length, actor, reason, canonical request fingerprint,
  source and initial target states, and request time.

| Input                    | Range                      |
| ------------------------ | -------------------------- |
| Actor (`p_requested_by`) | 1 through 200 characters   |
| Reason                   | 1 through 2,000 characters |
| Request ID               | 1 through 512 UTF-8 bytes  |

`redrive_v1` and `redrive_many_v1` both enforce these ranges.

#### `redrive_v1`

`redrive_v1` accepts only a retained failed source. It creates a fresh ready task with `run_at`
now and `current_attempt` 1.

- It copies queue, type, priority, concurrency key, budget name and cost, payload, accepted contract
  version, size limits, redaction keys, tags, attempt budget, retry policy, and execution timeout.
- It clears the old absolute deadline.
- It never copies dependency edges, child lineage, checkpoints, waits, signal deliveries, attempts,
  results, or cancellation state.

Source and target events plus the lineage row commit atomically. Workhorse never updates the
semantic terminal columns of the original outcome. Its retention watermark follows the normal
history-attribution rule.

- Exact replay returns the existing target.
- A changed actor or reason under the same source/request identity conflicts.

`redrive_many_v1` applies the same transition to an oldest-first bounded candidate page. It accepts
a keyset cursor for deterministic backlog progression. In dry-run mode, it does no writes.

From migration 0119, a dry run checks the task type of each new copy on the page. It does not
check the extra row that indicates another page. An unchanged retained request needs no new copy.
The dry run returns `eligible` for that source, and execution returns `replayed` with the original target.
Both calls check for a conflict (`P1002`) on each source before they check its task type.

From migration 0120, both calls then check the cost of each new copy against the current burst.
If the cost exceeds the burst, PostgreSQL refuses the page with `P0001` and the error text
`budgetCost exceeds the configured budget burst`. This is a database error, not a task type error.
Neither call reserves tokens. Only a claim charges the budget.

If a new copy needs a task type of more than 256 UTF-8 bytes, both functions raise `P0001`.
`DETAIL` and `HINT` contain the same JSON object: `redriveSourceTaskId` and `actualBytes`.
PostgreSQL rolls back the entire page, including each target, lineage row and event for earlier
sources on that page. Pages that already committed do not change.

#### Lineage retention

The source foreign key protects lineage. Terminal identity pruning skips any source with a retained
descendant edge. It skips the source before it bounds the candidate window. Retained sources
therefore never prevent a pass from reaching younger eligible tasks.

Target deletion cascades its inbound edge. When a batch deletes the last target of a source and has
room left, it locks the source, checks it again, and deletes it in the same batch. It continues
down a redrive chain in the same way until the room ends or no source is left. Otherwise the next
batch or pass deletes it under the normal retention windows.

Terminal identity pruning skips each other kept identity in the same way: a member of an unfinished
task group, an identity that a `schedule_occurrence`, an `enqueue_idempotency` row, or a
`task_dependency` edge as prerequisite references, and a parent of a child that is not yet
eligible.
A kept identity therefore never stops the deletion of other identities. Queue health skips the
identities that a hold keeps on purpose, and it counts the others as late cleanup
([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)).

`Admin.getRedriveLineage` traverses the retained connected graph with an explicit bound and
truncation flag. The bound is 1 through 1,000 records and defaults to 1,000.

#### Column types

The columns of `task_redrive`, with their PostgreSQL types and keys:

| Column                | Type          | Key         |
| --------------------- | ------------- | ----------- |
| `source_task_id`      | `uuid`        | Primary key |
| `request_id_hash`     | `bytea`       | Primary key |
| `target_task_id`      | `uuid`        | Unique      |
| `requested_by`        | `text`        |             |
| `reason`              | `text`        |             |
| `request_fingerprint` | `jsonb`       |             |
| `requested_at`        | `timestamptz` |             |

### Checkpoint fork

A checkpoint fork creates a new task from a retained failed task. Unlike redrive, it copies
one checkpoint. [ADR 0145](../decisions/0145-fork-from-one-verified-checkpoint.md) gives the safety rules.

`Admin.previewCheckpointFork(sourceTaskId, checkpointName)` calls the read-only
`preview_checkpoint_fork_v1(uuid, text)`. It neither reserves a task nor returns a payload or result.
The name must have 1 through 200 characters. The result has one of these statuses:

| Status                  | Meaning                                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `not_found`             | The source no longer exists.                                                                                                            |
| `not_full_failed`       | No failed full-tier outcome exists.                                                                                                     |
| `already_forked`        | The task is either end of a previous checkpoint fork.                                                                                   |
| `fast_queue`            | The current queue tier is fast.                                                                                                         |
| `unsupported_schema`    | The schema version does not match the version that the preview requires.                                                                |
| `unsupported_history`   | The task predates tracking, has a barrier, a wait, a live runtime, a later attempt, multiple checkpoints or an unsupported name length. |
| `unverified_checkpoint` | The named result, its fingerprint or its ownership evidence is missing or inconsistent.                                                 |
| `eligible`              | The preview gives `inputFingerprint` and `confirmation`.                                                                                |

The preview in migration 0135 accepts only schema 134. Migration 0136 replaces it with a
preview that accepts only schema 135. Migration 0137 installs the preview for schemas 136 and 137.
Migration 0139 installs the preview for schema 138 only.
Migration 0140 installs the preview for schema 139 only.
Migration 0141 installs the preview for schema 140 only.
Migration 0142 leaves new forks disabled on schema 141. Migration 0143 enables them on schema 142 only.
Migration 0144 accepts only schema 143. Migrations 0145 through 0149 change only the version check in the preview.
Migration 0145 accepts only schema 144. Migration 0146 accepts only schema 145.
Migration 0147 accepts only schema 146. Migration 0148 accepts only schema 147.
Migration 0149 accepts only schema 148.
The first compensation registration and the first
checkpoint retry start each record a fork barrier. Update deliveries count as inbox history.
The fork copies the priority without changing its sign.
This check prevents a new fork until a review confirms
that the fork preserves the routing rules, admission rules and durable records of a new schema.

Migration 0135 leaves `task.fork_history_tracked` null on existing tasks. New enqueues
get true. A successor inherits the marker from its predecessor. `exclude_checkpoint_fork_internal_v1` inserts a `task_fork_barrier` keyed by `task_id`
when the first attempt gives up its fence without closing. Insert triggers also record both ends
of a child edge, a dependent, a group member and a callback. The barrier stays until task deletion.
Both named and unnamed joins exclude the parent and each member. The preview also checks for
retained edges and a pending child cancellation. A queue purge can remove the edge before a tick
processes the request. Neither the purge nor delivery makes the surviving task eligible.
Timer waits, signal boundaries and human decisions each preclude a fork, even after completion.
Any row in `task_signal_inbox` or `task_continuation` also excludes the task. This includes
reservations, unread signals and consumed deliveries. Each generation keeps its own record,
even if retention removes its predecessor or successor. The checks do not use task events.

If a batch replaces a debounced task and adds a task that depends on it, the dependency
trigger records a barrier for the dependent, not the prerequisite. `ON CONFLICT DO NOTHING`
checks the barrier's primary key before the insert. The foreign key check reads the dependent
row in `task` once more and locks it `FOR KEY SHARE`. A debounce replacement without a new
dependency adds neither check.

Each checkpoint permit grant records a barrier in the same transaction as the charge. Even a
completed operation cannot prove that there was no other grant. A permit suspension also rules
out a fork. Workhorse never copies or refunds a permit. If the handler asks for a permit for the
copied checkpoint, a matching replay returns the result without a charge or a callback.

Both queue name and task type must fit in 256 UTF-8 bytes. For new copies, the preview and
execution check the burst after these limits. A cost above the burst raises `P0001` with
`budgetCost exceeds the configured budget burst`. A replay skips this check. Only a claim
charges the target's budget.

The only checkpoint must match attempt 1 and the fence of the outcome. The only retained
`attempt_history` row must also match the worker and show `failed`. The input fingerprint must
have 64 lowercase hexadecimal characters. The confirmation is a SHA-256 digest of the source ID,
name, fingerprint, attempt, fence, worker ID, budget name, cost, queue, type and nullable handler
version. The caller must verify the expected input independently.

`Admin.forkFromCheckpoint(sourceTaskId, checkpointName, confirmation, audit)` calls
`fork_checkpoint_v1(uuid, text, text, text, text, text)` at read committed isolation.
Use 1 through 200 characters for the actor, 1 through 2,000 for the reason and 1 through 512 UTF-8
bytes for the request ID. Workhorse serializes requests by source, protects the identity and
outcome, locks the queue tier and repeats the preview. A different confirmation gives
`confirmation_mismatch`. A successful call gives `forked` and `targetTaskId`.
Invalid SQL arguments raise `P0001`, as does a cost above the burst. Check the error text
before you change the budget. An isolation level above read committed raises
`0A000`. TypeScript also checks the audit fields before it calls PostgreSQL. An extra argument
or a `handlerVersion` field in the audit raises `TypeError`. SQL has no override parameter.

Redrive and fork have separate request records. Both copies can run, even if the operator uses
the same request ID. Do not start a redrive as a retry of a fork, or a fork as a retry of a redrive.

The target starts ready on attempt 1. Its route uses the exact source handler version. A task
without a pin stays unpinned, even if a versioned worker saved the checkpoint.
It keeps the queue, type, payload, contract version,
limits, redaction keys, tags, priority, concurrency key, budget name and cost, retry policy, maximum attempts
and execution timeout. It does not inherit the absolute deadline, trace, enqueue key, progress,
waits, edges, history, result, error or a lease. It copies the checkpoint value, input fingerprint,
attempt, fence, worker and creation time exactly. Only the target gets `checkpoint_fork_created`.
The event names the source, checkpoint, original attempt, fence and worker ID, actor, reason and
request digest. The worker ID identifies the writer, not the worker's display name.
The handler restarts from entry. A missing input bypasses the usual fingerprint comparison.
Workhorse cannot see concurrent operations that did not save a result. External effects remain at least once.

`Admin.getCheckpointForkLineage(taskId)` reads `task_checkpoint_fork` by `owner_task_id`.
Each end owns a copy with `source_task_id`, `target_task_id`, `checkpoint_name`, `input_fingerprint`,
`source_fence_token`, `source_worker_id`, `confirmation`, `request_id_hash`, `requested_by`, `reason` and `requested_at`.
The read shows only 12 hexadecimal characters of the request hash. Workhorse stores no raw request ID.
Deleting one identity removes only its copy. A retry with the same request ID and fields gives
`replayed` and the original target ID, even after target deletion. Changed fields give `request_conflict`.
A different request ID gives `already_forked`. After source deletion a request gives `not_found`.

### Checkpoint retries and compensation

These tables keep operation history separate from saved results. Each registration and retry
record belongs to one task. Deleting the task deletes those records, not pending dispatches.

- `task_runtime.checkpoint_mode` starts at `unused` for new rows. A retry start sets `retry`.
  A permit grant or suspension sets `permit`. Migration 0144 leaves existing rows at SQL NULL.
  With a null mode, `checkpoint_retry_v1` returns `unsupported` if a fork barrier exists or
  `task.fork_history_tracked` is not true. Workhorse cannot exclude an earlier permit.
- `task_checkpoint_retry` uses `(task_id, checkpoint_name)` as its key. It stores `input_fingerprint`, `max_starts`,
  `delay_ms`, `starts`, and the most recent `worker_id` and `fence_token`. A new result in
  `save_checkpoint_v2` or `save_checkpoint_v3` must match the retry fingerprint and fence.
- `task.compensation_role` identifies a `source` or `cleanup` task. `task_compensation` uses
  the same key as the retry record. Each `position` is unique within the task. The row stores
  `input_fingerprint`, `request`, `attempt`, `worker_id`, `fence_token`, `registered_at` and,
  after dispatch, `cleanup_task_id`. A new checkpoint result must match the registered input.
- `pending_task_compensation` keeps its own `request` under `(task_id, position)` without a
  foreign key to the source. `pending_task_compensation_head_idx` permits only one non-null
  `queued_at` per source. `pending_task_compensation_due_idx` orders those rows by `queued_at`,
  then `task_id`. A deferred row keeps `failures` and `last_error_code`.

See [checkpoint retries](lifecycle.md#checkpoint-retries) and [compensation](lifecycle.md#compensation)
for the limits and dispatch order.

### `task_checkpoint`

This table stores insert-only named JSON results at explicit restart boundaries of the handler.

#### Key and write rules

- The primary key `(task_id, checkpoint_name)` makes each name immutable for the stable task
  identity, so retries can reuse completed checkpoints.
- `checkpoint_name` holds 1 to 200 characters.
- `save_checkpoint_v2` locks and verifies the exact active, unexpired worker/fence generation before
  inserting. That serializes the write against completion, failure, and lease recovery.
- Attempt, fence, worker, and creation time preserve ownership provenance.
- Equal repeated saves return the existing row. A different value conflicts.
- `input_fingerprint` is NULL, or 64 lowercase hexadecimal characters. It is the SHA-256 digest of
  the input that the handler gave
  ([ADR 0098](../decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)). The column has no
  `CHECK`, because migration 0069 adds it without a table scan. Checkpoint saves and checkpoint
  forks refuse another format.
- `save_checkpoint_v1` calls `save_checkpoint_v2` with a NULL fingerprint. Its results do not
  change.
- `checkpoint_value` holds at most 1,048,576 bytes of PostgreSQL's canonical jsonb text. That text
  has a space after each `,` and `:`, so a compact JSON value below 1 MiB can be above the limit.
  Only PostgreSQL measures it.

`save_checkpoint_v3(task_id, worker_id, fence_token, name, value, input_fingerprint)` returns one
row with a `status`, the stored checkpoint columns, `value_bytes`, and `max_bytes`. Every SDK calls
it. It checks in this order:

| Status            | Condition                                                                     |
| ----------------- | ----------------------------------------------------------------------------- |
| `stale`           | The caller does not own the active, unexpired lease. Nothing changes.         |
| `input_conflict`  | The name exists, both fingerprints are present, and they differ.              |
| `conflict`        | The name exists, the fingerprints do not conflict, and the value differs.     |
| `existing`        | The name exists, the fingerprints do not conflict, and the value is the same. |
| `value_too_large` | The name is new, and the value is above the limit. Nothing changes.           |
| `saved`           | The name is new. The row and a `checkpoint_saved` event are inserted.         |

`value_bytes` and `max_bytes` give the measured jsonb text bytes and the limit for
`value_too_large`, and are NULL for each other status. `save_checkpoint_v2` returns the same
statuses without `value_too_large` and without those two columns. For a value above the limit, it
raises the exception `checkpoint_value must be at most 1048576 bytes` before the lease check.

A NULL fingerprint on either side never conflicts. Thus a handler can add an input to code whose
tasks already stored the name, or remove the input, and still read the stored value.

#### Handler behavior

`HandlerContext.checkpoint(name, operation)` reads an existing value before running user code. It
coalesces overlapping calls for the same name inside one handler. A duplicate call receives the
first call's result or error. The shared case
`durable-overlapping-checkpoint-calls-with-one-name-run-the-operation-once` checks in every SDK that
the operation runs one time and that both calls return its value (SM-1950).

An operation that returns the "no value" of its language stores JSON `null`: `undefined` in
TypeScript, `None` in Python, `nil` in Go and Ruby, `null` in the JVM and .NET, and `()` in Rust
([ADR 0119](../decisions/0119-store-null-when-a-typescript-handler-or-checkpoint-returns-no-value.md)).
The call returns `null`, and a later attempt reads the stored `null` and does not run the operation
again. In TypeScript, `encodeStoredJson` refuses a value with a `NaN` or infinite number, a `Map`,
or a `Set` at any depth, with a `TypeError` before `save_checkpoint_v2`. The operation already ran,
and nothing is stored, so the next attempt runs the operation again. The fixture
`checkpoint-operation-with-no-value-stores-null-and-runs-once` in `protocol/v1/runtime.json` holds
each SDK to the "no value" rule.

An oversized checkpoint value fails the task without a retry (SM-1982,
[ADR 0098](../decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)). The operation ran
before `save_checkpoint_v3` answered `value_too_large`, and nothing is stored. Thus a retry would
run the operation again with its effects, and it still could not store the value. The SDK raises
`CheckpointValueSizeLimitError`, or the name of its language in
[Schema and SQL protocol: Oversized checkpoint values](schema-and-protocol.md#oversized-checkpoint-values).
The worker settles it as a durable replay conflict: `fail_v2` with `p_retry_delay_ms = -1`, so the
task fails and keeps its current attempt. An operator corrects the handler, so that the value is
smaller, and then redrives the task. The fixture
`oversized-checkpoint-value-fails-the-task-without-a-retry` holds each SDK to this rule.

Each SDK refuses the same inputs, so no SDK gives a digest for an input that another SDK refuses
(ADR 0098, SM-1274). An input has no fingerprint if it holds one of these:

- a value that is not JSON, or a non-finite number;
- a string or a key that is not valid Unicode text: invalid UTF-8, or a lone surrogate;
- a number larger than 2^53 - 1 (9,007,199,254,740,991) in magnitude, of any numeric type.

The number limit applies to the value, not to the type, because a TypeScript `Number` and a Go
value after `encoding/json` cannot show if a number was an integer. Every double of 2^53 or more in
magnitude is an integer, so the limit refuses no fraction. 2^53 - 1 gives the digest
`f40b423c2dd95ff2b2f027e22208f438cf7242862e5e746860e697308c9add26` in every SDK. 2^53, `1e21`, and
the largest `u64` are refused. A refused input raises the error that the SDK uses for an invalid
argument, and the operation does not run.

In TypeScript, `HandlerContext.checkpoint(name, operation, { input })` also compares inputs:

1. The worker computes `checkpointInputFingerprint(input)`: the SHA-256 digest of the RFC 8785
   canonical JSON of the input. Object keys sort by UTF-16 code units, and numbers and strings use
   the `JSON.stringify` form. A `toJSON` method applies first, as for a stored value. A value
   that is not JSON with finite numbers, a `Number` larger than `Number.MAX_SAFE_INTEGER` in
   magnitude, or a string or key with a lone surrogate, raises a `TypeError`. A boxed `Number`
   gets the same checks as its value. A `BigInt` raises the `TypeError` of `JSON.stringify`.
2. If the name is stored with a different non-NULL fingerprint, the call raises
   `CheckpointInputConflictError` and the operation does not run.
3. A duplicate call that overlaps a call in flight with a different fingerprint raises the same
   error.
4. A new name runs the operation and saves the fingerprint with the value. If a concurrent writer
   stored the name with a different fingerprint, `save_checkpoint_v2` returns `input_conflict`, and
   the call raises the same error.

`CheckpointInputConflictError` carries `taskId`, `checkpointName`, `storedFingerprint`, and
`requestedFingerprint`. It is a terminal replay conflict; see
[Schema and protocol: Durable replay conflicts](schema-and-protocol.md#durable-replay-conflicts).
`TaskCheckpoint.inputFingerprint` returns the stored fingerprint, or null. `Queue.saveCheckpoint`
accepts `{ inputFingerprint }` and refuses another format with a `TypeError`.

In Rust, `HandlerContext::checkpoint_with_input(name, &input, op)` compares inputs in the same
four cases as TypeScript:

1. The worker computes `checkpoint_input_fingerprint(&input)`, which gives the same digest as
   `checkpointInputFingerprint`. Each number is an IEEE 754 double in the ECMAScript form. A value
   with a non-finite number, or with an `i64`, `u64`, or `f64` larger than 2^53 - 1 in magnitude,
   raises `Error::InvalidArgument`, and the operation does not run. A Rust `String` holds only
   valid UTF-8, so invalid text cannot reach the function.
2. A conflict raises `Error::CheckpointInputConflict` with `task_id`, `name`,
   `stored_fingerprint`, and `requested_fingerprint`. The worker settles it as
   `CheckpointInputConflictError`. `BatchHandlerContext::checkpoint_with_input` behaves the same,
   and `TaskCheckpoint::input_fingerprint` returns the stored fingerprint, or `None`.

In Ruby, `HandlerContext#checkpoint(name, input:)` and `BatchHandlerContext#checkpoint` compare
inputs as TypeScript does, with these Ruby details:

1. `Workhorse.checkpoint_input_fingerprint(input)` computes the same digest. Object keys sort by
   UTF-16 code units, and each number uses the ECMAScript form of its IEEE 754 double. A value that
   is not JSON with finite numbers, an Integer or a Float larger than 2**53 - 1 in magnitude, or a
   string that is not valid UTF-8 raises an `ArgumentError`. A call without `input:` gives no fingerprint, and
   `input: nil` gives the fingerprint of the JSON null.
2. A different stored fingerprint, an overlapping call with a different fingerprint, or the
   `input_conflict` status raises `CheckpointInputConflictError`, and the block does not run.

The Ruby `CheckpointInputConflictError` is a subclass of `ConflictError`. It carries `name`,
`stored_fingerprint`, and `requested_fingerprint`. `TaskCheckpoint#input_fingerprint` returns the
stored fingerprint, or nil.

In Python, `HandlerContext.checkpoint(name, operation, input=…)` compares inputs as TypeScript does.
`AsyncHandlerContext`, `BatchHandlerContext`, and `AsyncBatchHandlerContext` take the same keyword
argument. These are the Python details:

1. `checkpoint_input_fingerprint(input)` computes the same digest. Object keys sort by UTF-16 code
   units, and each number uses the ECMAScript form of its IEEE 754 double. A value of a type that is
   not JSON, or a key that is not a `str`, raises a `TypeError`. A non-finite number, an `int` or a
   `float` larger than 2**53 - 1 in magnitude, or a string with a lone surrogate raises a
   `ValueError`.
2. The context computes the fingerprint before it reads the checkpoint, so the operation does not
   run for an input that is not JSON. A call without `input` gives no fingerprint, and `input=None`
   gives the fingerprint of the JSON null.
3. A different stored fingerprint, an overlapping call with a different fingerprint, or the
   `input_conflict` status raises `CheckpointInputConflictError`, and the operation does not run.

The Python `CheckpointInputConflictError` is a subclass of `CheckpointConflictError`. It carries
`task_id`, `checkpoint_name`, `stored_fingerprint`, and `requested_fingerprint`.
`TaskCheckpoint.input_fingerprint` returns the stored fingerprint, or `None`.

In Go, `HandlerContext.Checkpoint(name, operation, CheckpointOptions{Input: input})` and
`BatchHandlerContext.Checkpoint` compare inputs as TypeScript does, with these Go details:

1. `CheckpointInputFingerprint(input)` computes the same digest. `encoding/json` encodes the input
   first, so `MarshalJSON` methods and struct tags apply. Object keys sort by UTF-16 code units, and
   each number uses the ECMAScript form of its IEEE 754 double.
2. An input without a fingerprint returns an error that wraps `ErrInvalidCheckpointInput`, and the
   operation does not run. `Error()` returns the text of the cause:

   | Input                                            | Error text starts with                                           |
   | ------------------------------------------------ | ---------------------------------------------------------------- |
   | A non-finite number                              | `checkpoint input must contain only finite numbers`              |
   | A number larger than 2^53 - 1 in magnitude       | `checkpoint input numbers must be at most 2^53 - 1 in magnitude` |
   | A string or a key that is not valid Unicode text | `checkpoint input strings must be valid UTF-8`                   |
   | A value that `encoding/json` refuses to encode   | The `encoding/json` error                                        |

   `encoding/json` writes each invalid byte of a string or a key as the escape `\ufffd`, and it
   writes U+FFFD itself without an escape. Thus `hasInvalidUTF8` refuses each escape of U+FFFD in
   the encoded input, with its hexadecimal digits in either case. It also refuses any invalid byte
   that a `json.RawMessage` keeps, and an escape of a lone surrogate, which `encoding/json` decodes
   as U+FFFD. A `MarshalJSON` method or a `json.RawMessage` that writes U+FFFD as an escape is
   refused too, so it must write U+FFFD itself. More than one `CheckpointOptions`
   value returns an error.

3. A nil `Input` gives no fingerprint. `json.RawMessage("null")` gives the fingerprint of the JSON
   null.
4. A different stored fingerprint, an overlapping call with a different fingerprint, or the
   `input_conflict` status returns `*CheckpointInputConflictError`, and the operation does not run.

The Go `CheckpointInputConflictError` carries `TaskID`, `CheckpointName`, `StoredFingerprint`, and
`RequestedFingerprint`. `TaskCheckpoint.InputFingerprint` returns the stored fingerprint, or nil.

In Go:

- A panic in the operation reaches each duplicate as a `checkpoint <name> operation panicked` error.
  It saves nothing and continues to the worker as the task failure.
- A duplicate also returns the handler context's cause once that context ends, because the operation
  can ignore cancellation.

In C#, `HandlerContext.CheckpointAsync(name, options, operation)` and
`BatchHandlerContext.CheckpointAsync` compare inputs as TypeScript does. `CheckpointOptions.Input`
holds the input. These are the .NET details:

1. `Checkpoints.InputFingerprint(input)` computes the same digest. Object keys sort by UTF-16 code
   units, and each number uses the ECMAScript form of its IEEE 754 double.
2. The worker encodes the input with its own `JsonSerializerOptions` first. An overload of
   `Checkpoints.InputFingerprint` takes the options. An option that changes the JSON text, such as a
   naming policy, changes the fingerprint.
3. A value that is not JSON, a non-finite number, a lone surrogate, or a number larger than 2^53 - 1
   in magnitude throws an `ArgumentException`. The operation does not run.
4. A call without `CheckpointOptions` gives no fingerprint. A `null` `Input` gives the fingerprint
   of the JSON null.
5. A different stored fingerprint, an overlapping call with a different fingerprint, or the
   `input_conflict` status throws `CheckpointInputConflictException`, and the operation does not
   run.

The .NET `CheckpointInputConflictException` is a subclass of `ConflictException`. It carries
`Name`, `StoredFingerprint`, and `RequestedFingerprint`. `TaskCheckpoint.InputFingerprint` returns
the stored fingerprint, or `null`.

A checkpoint does not make external effects exactly once. A process can disappear after an external
system commits but before the checkpoint transaction commits.

#### Size and lifetime

A checkpoint value can hold at most 1 MiB (1,048,576 bytes) of the canonical JSONB text
representation of PostgreSQL. That gives every language client one authoritative definition.

The TypeScript, Rust, and .NET clients reject a value that holds `NaN` or an infinity at any depth
before they write. TypeScript throws a `TypeError`, Rust returns a `HandlerError`, and .NET throws
an `ArgumentException`. `JSON.stringify` and `serde_json` would store such a number as `null`.

Checkpoints intentionally have no independent retirement path. If Workhorse deleted a completed
name while it retained a retryable task, the code of that checkpoint could run again. Checkpoints
cascade only when Workhorse deletes the stable parent task identity. Therefore, a future
task-retention policy must account for checkpoint storage.

#### Column types

The columns of `task_checkpoint`, with their PostgreSQL types and keys:

| Column              | Type          | Key         |
| ------------------- | ------------- | ----------- |
| `task_id`           | `uuid`        | Primary key |
| `checkpoint_name`   | `text`        | Primary key |
| `checkpoint_value`  | `jsonb`       |             |
| `attempt`           | `int`         |             |
| `fence_token`       | `bigint`      |             |
| `worker_id`         | `text`        |             |
| `created_at`        | `timestamptz` |             |
| `input_fingerprint` | `text`        |             |

### `task_progress`

This table is one mutable projection of the latest value for operational progress. Workhorse keeps
it separate from immutable payload, checkpoint, and outcome fields.

#### Writes

- `update_progress_v1` serializes on the active runtime row. It accepts only the exact unexpired
  worker/fence generation.
- Accepted changes increment a monotonic revision and replace attempt, fence, worker, and
  update-time provenance.
- An identical value changes nothing.
- The TypeScript, Rust, and .NET clients reject a value that holds `NaN` or an infinity at any depth
  before they write, as they do for checkpoints. TypeScript throws a `TypeError`, Rust returns
  `Error::InvalidArgument`, and .NET throws an `ArgumentException`.

#### Handler API

| SDK        | Read               | Write              |
| ---------- | ------------------ | ------------------ |
| TypeScript | `getProgress`      | `setProgress`      |
| Python     | `get_progress`     | `set_progress`     |
| Go         | `GetProgress`      | `SetProgress`      |
| .NET       | `GetProgressAsync` | `SetProgressAsync` |

- Stale writes raise each SDK's `ProgressLeaseLostError`.
- Changed writes inside the cadence limit raise `ProgressRateLimitError` with the remaining delay.
- In .NET, a stale write throws `LeaseLostException`, and a write inside the cadence limit throws
  `ProgressRateLimitedException` with `RetryAfter`.

#### Limits and lifetime

- A value can hold at most 64 KiB of canonical JSONB text.
- One fence can commit a changed value at most every 100 milliseconds. A new ownership generation
  can report immediately.
- Each accepted change emits a bounded `progress_updated` event with revision and byte size but not
  the value.
- The latest projection survives retry and terminal materialization. It cascades only with the
  stable parent identity.

#### Column types

The columns of `task_progress`, with their PostgreSQL types and keys:

| Column           | Type          | Key         |
| ---------------- | ------------- | ----------- |
| `task_id`        | `uuid`        | Primary key |
| `progress_value` | `jsonb`       |             |
| `revision`       | `bigint`      |             |
| `attempt`        | `int`         |             |
| `fence_token`    | `bigint`      |             |
| `worker_id`      | `text`        |             |
| `created_at`     | `timestamptz` |             |
| `updated_at`     | `timestamptz` |             |

### `task_permit_suspension`

This table records the latest [permit suspension](lifecycle.md#permit-suspension) of a task.
It does not authorize an operation. All columns are non-null.

| Columns                          | Type                  | Meaning                                                   |
| -------------------------------- | --------------------- | --------------------------------------------------------- |
| `task_id`                        | `uuid`                | Primary key. Deletion of the parent task deletes the row. |
| `checkpoint_name`, `budget_name` | `text`                | Names from the request. The budget has no foreign key.    |
| `cost`, `denial_count`           | `integer`             | Requested tokens and count of scheduled suspensions.      |
| `wait_name`                      | `text`                | Internal marker, not a timer name.                        |
| `wake_at`, `created_at`          | `timestamptz`         | Target for promotion and time of the decision.            |
| `attempt`, `fence_token`         | `integer`, `bigint`   | Attempt and fence that suspended.                         |
| `worker_id`, `claimed_at`        | `text`, `timestamptz` | Worker and its `acquired_at` time.                        |

Only `scheduled` increments `denial_count`. It starts at 1 for each change of attempt, checkpoint,
budget or cost. It stops at 2,147,483,647. A read, `denied` or promotion does not change it.
The row survives promotion and terminal settlement. Redrive does not copy it.

A current suspension requires `scheduled` state and matching task, attempt, `wait_name` and
`task_runtime.permit_wait_fence` against the recorded fence. Neither a prefix nor retained evidence
alone identifies one. Under the runtime lock, PostgreSQL checks `permit:<fence>` against
`task_wait.wait_name`, `task_signal_wait.signal_name` and `task_human_wait.token_name` for this
task, including completed rows. On collision it appends `:` and a random UUID and checks again.
A second collision aborts the transaction (`P0001`). Promotion clears both runtime markers.
A later timer, signal or human decision can reuse the name.

### `task_wait`

This table stores insert-once named timer boundaries for a stable task identity.

#### Replay rules

- A relative sleep stores the first wake timestamp that PostgreSQL computes. For each name, the
  first write wins.
- Absolute waits conflict if replay supplies a different target or changes mode.

`schedule_wait_v1` locks and revalidates the active generation. It then either returns an elapsed
row or atomically moves runtime to scheduled without consuming an attempt. Rows retain attempt,
fence, worker, and creation provenance. They leave dispatch eligibility in `task_runtime`.

Code after a wait resumes by replaying the handler from its entry point. Work before the wait must
itself be idempotent or checkpointed.

#### Limits

- A name can hold at most 200 characters.
- A duration can be at most 365 days.
- One task can hold at most 1,000 timer names.
- Waits cascade only with the stable parent task identity.

#### Column types

The columns of `task_wait`, with their PostgreSQL types and keys:

| Column              | Type          | Key         |
| ------------------- | ------------- | ----------- |
| `task_id`           | `uuid`        | Primary key |
| `wait_name`         | `text`        | Primary key |
| `mode`              | `text`        |             |
| `duration_ms`       | `bigint`      |             |
| `requested_wake_at` | `timestamptz` |             |
| `wake_at`           | `timestamptz` |             |
| `attempt`           | `int`         |             |
| `fence_token`       | `bigint`      |             |
| `worker_id`         | `text`        |             |
| `created_at`        | `timestamptz` |             |

### Published state and receipts

Workhorse keeps state and receipts until it deletes the task. A read of
[published state](lifecycle.md#published-state-and-task-updates) also requires a live claim.

- `task_state_publication` has one row per `task_id`. It stores `published_fence`,
  `initial_state`, `state` and `revision`. The initial value does not change.
- `task_update_receipt` uses `(task_id, request_id)` as its key. Its unique `(task_id, position)`
  references the inbox row with the actor and input. `delivered_fence` identifies the claim that
  can decide the request. A decision sets `decision`, `base_revision` and `result`. Only an
  applied change sets `new_state`. `get_task_update_v1` derives closure from the runtime and
  outcome. It does not overwrite a decision.
- `task_termination` stores one [termination](lifecycle.md#termination) per `task_id`. It keeps
  the SHA-256 digest of the UTF-8 request ID in `request_id_hash`, plus `requested_by`, `reason`
  and `terminated_at`. This record does not replace the first cancellation request.

### Signal inbox

A mailbox holds signals for one full-tier task. The sender and the handler opt in with
`send_inbox_signal_v1` and `receive_signal_v1`. Neither call changes a human decision.
Set a dedicated `handlerVersion` on a direct enqueue or a named child request. A child does
not inherit its parent's version. Register that version only on workers
that can replay the inbox. PostgreSQL checks the immutable `task.handler_version` and the
full-tier runtime route. A worker without the matching version cannot claim the task, even
after a wake or a retry. A worker with a version can also claim tasks without a version.
It must not call `receiveSignal` on those tasks. See [ADR 0139](../decisions/0139-route-tasks-by-handler-version.md)
and [ADR 0143](../decisions/0143-replay-signal-inbox-deliveries-by-receive-id.md).

The sender passes the expected handler version as the last argument, with 1 to 256 UTF-8
bytes and no NUL. PostgreSQL compares it exactly, without case conversion or Unicode
normalization, before it looks up the key. Check the sender's authority before the call.
Set `requested_by` from the authenticated caller, not from the payload. It records an actor.
It does not give permission.

`task_signal_inbox` has one row per signal or pending receive. The key is `(task_id, position)`.
The `task_id` foreign key removes every row when Workhorse removes the task. A redrive copies none.
Workhorse keeps at most 1,000 rows per task across all mailboxes, including assigned signals.
Each payload uses at most 65,536 bytes in PostgreSQL JSON text. JSON `null` is a valid payload.
SQL `NULL` in `sent_at` marks the one reserved slot of a pending receive.

`is_task_update` defaults to false. `send_inbox_signal_internal_v1` and `receive_signal_internal_v1`
separate updates from ordinary signals even when the mailbox text matches. The two use different
key scopes. Receive IDs remain unique across the task. Use a different ID for each receive.

Both functions require read committed isolation. They lock the `task_runtime` row for the task
with `FOR UPDATE`. They then lock the `task` row with `FOR KEY SHARE` before they read the mailbox.
An application can call the send function in the same transaction as its own write. Rollback
removes both writes, including a wake and the key reservation. Keep the transaction short:
the runtime lock can block a heartbeat or completion until commit. Take locks in the same order.
Under that runtime lock, use a separate statement. The predicate
`task_id = p_task_id AND sent_at IS NOT NULL AND receive_id IS NULL`
selects unread signals. It excludes pending receives and assigned signals.
The first accepted inbox send, inbox receive or legacy wait reserves the name for that mode.
A rejected legacy send does not reserve it. A legacy wait on a mailbox returns `already_waiting`.
In TypeScript this raises `SignalWaitConflictError` with the text `already waiting for delivery`.
If the handler does not catch the error, the worker uses the normal retry policy up to `maxAttempts`.
In contrast, an uncaught receive conflict fails the task without a retry.
`send_signal_v2` still reports `not_waiting` if there is no legacy wait on a live task.

1. A send supplies `mailbox`, `payload`, an idempotency key of 1 to 512 UTF-8 bytes and
   `requested_by` of 1 to 200 characters. The key hash has a separate scope per task and mailbox,
   distinct from a legacy signal. Workhorse stores `idempotency_key_hash`, not the key.
2. A missing task gives `not_found`. A terminal task, an expired deadline,
   a fast task, a missing or different task version or a legacy wait of that name gives `stale`.
   A version mismatch does not reserve a name, reveal a duplicate or wake a receive.
   A repeat of the same key on a live task with the correct version
   gives `duplicate` if the JSON payload and actor match. Otherwise `conflict` raises a
   signal idempotency error. Neither result changes the queue. A cancellation request on a live
   task makes a new key stale. It does not remove a stored key. A request on a selected child
   edge takes effect on the child only when a tick delivers it. Delivery skips a locked runtime.
3. A new key fills a matching reservation or appends a signal and returns `accepted`.
   If no slot is available, an append gives `limit_exceeded`. Filling a reservation needs no new slot.
   A send to another mailbox cannot wake the task. A successful wake restores the task deadline.
4. A receive supplies the active worker and fence, the mailbox and a task-wide `receive_id`.
   Each name has 1 to 200 characters without leading or trailing whitespace. A stale lease or
   cancellation gives `stale`. With a valid lease, a task without a handler version, a different
   mailbox for a stored ID or a legacy name gives `conflict`.
   A receive conflict ends the task without a retry if the handler does not catch the error.
   Workhorse returns the assigned payload on replay, also on a later attempt.
5. For a new ID, Workhorse assigns the unassigned signal with the smallest `position` in that
   mailbox and sets `consumed_at`. The runtime lock orders concurrent sends. Each distinct key
   gives a distinct signal, even if the payloads are equal. A receive returns `delivered` and the payload.
6. If no signal is available, Workhorse reserves a slot or returns `limit_exceeded`. A reservation
   records `waiting_at`, `attempt`, `worker_id`, `fence_token` and `claimed_at`. It returns `waiting`
   and suspends the task. A second declaration by the same owner gives `already_waiting`.
   The timeout is 1 to 604,800,000 ms. The default is 604,800,000 ms. An earlier task deadline
   takes precedence. A timeout fails the task. Cancellation and timeout retain the worker in attempt history.

The SDKs expose `sendInboxSignal` and `receiveSignal` in TypeScript and Java, and `sendInboxSignalSuspend`
and `receiveSignal` in Kotlin. Python, Rust and Ruby use `send_inbox_signal` and `receive_signal`.
Go uses `SendInboxSignal` and `ReceiveSignal`. C# uses `SendInboxSignalAsync` and `ReceiveSignalAsync`.
TypeScript and Python take the timeout in milliseconds. Ruby takes it in seconds. Go uses
`ExternalWaitOptions.Timeout` of type `time.Duration`. Rust, Java and Kotlin use `Duration`.
C# uses `TimeSpan`.
The TypeScript replay helper reads `receives` by receive ID. Each entry holds `mailbox` and
either `payload` or `pending: true`. Use a stable ID for each position in the handler, not the attempt number.

`signal_waiting`, `signal_received` and `signal_replayed` events identify `mode: inbox`.
All three give the mailbox as `name` and the receive ID as `receive_id`. On a buffered send
the ID is null. Before the first claim or between a retry decision and the next claim, the
attempt is null. The event stays outside the timeline's attempt groups. Suspension and wake
keep the current attempt. A child join clears `attempt_started_at`. When a parent with a handler
version goes from `active` to `blocked` in the same attempt, `task_runtime_record_child_wait_attempt`
calls `record_child_wait_attempt_internal_v1`. It copies `current_attempt` to `child_wait_attempt`.
The send uses that number only if it still matches `current_attempt`. A retry advances the number.
An enqueue prerequisite sets no marker. The marker does not depend on retained events or elapsed time.

Migration 0133 leaves this column null on existing rows. If the parent already entered a child wait
on schema 131, sends have no attempt until the next claim, even after the child releases the parent.

The send event records the actor and a short key digest, not the payload or its size. The wait
event omits the fence. A refusal adds no event.
When a receive takes a stored signal, Workhorse records the assignment in the inbox row.
It does not write a second delivery event.
The SDKs log `workhorse.task.signal_processed` with task ID, name and status for each known
result except a conflict. They reject an unknown inbox status before they log a result.
The record does not identify the mode or handler version. A `stale` record alone does not
tell you whether the sender used the wrong version.
The dashboard and `listSignalWaits` expose only actionable legacy waits. They cannot send inbox signals.
An inbox wait appears as scheduled, not in the waiting filter. The signal event remains in history.
The dashboard can show the reserved run time in year 9999 and offer **Run now**. The database
returns `waiting`. Neither that action nor promotion releases the task before delivery.
`non_inbox_wait_name_internal_v1` returns SQL `NULL` for a pending receive ID and keeps all other
wait names. `queue_health_v1` and `dashboard_task_runtime_v1` use it so a receive ID that matches
an earlier timer does not show the task as asleep or give it the timer's wake time.

### `task_signal_wait`

This table stores one named external-delivery boundary per stable task identity.

#### Declaring a signal wait

`wait_for_signal_v1` accepts the exact active task, worker, and fence generation. A first
declaration retains its attempt, fence, worker, and claim time. It then moves runtime to a
non-runnable scheduled row without closing the logical attempt.

- `MAX_EXTERNAL_WAITS_PER_TASK` is 1,000.
- `MAX_EXTERNAL_WAIT_NAME_CHARACTERS` is 200.
- Names cannot have leading or trailing whitespace.

Declaration errors:

- If callers declare the same pending boundary concurrently, PostgreSQL returns `already_waiting`.
  The client raises `SignalWaitConflictError`.
- `SignalWaitLeaseLostError` is reserved for a stale or expired ownership generation.
- Both errors expose the boundary through `waitName`.

#### Delivering a signal

`send_signal_v1` accepts the task identity, signal name, JSON payload, idempotency key, and trusted
actor.

| Bound                                     | Limit                                          |
| ----------------------------------------- | ---------------------------------------------- |
| `MAX_EXTERNAL_WAIT_VALUE_BYTES`           | Payloads: 65,536 bytes of canonical JSONB text |
| `MAX_EXTERNAL_WAIT_IDEMPOTENCY_KEY_BYTES` | Keys: 1 through 512 UTF-8 bytes                |
| `MAX_EXTERNAL_WAIT_ACTOR_CHARACTERS`      | Actors: 1 through 200 characters               |

The TypeScript client counts name and actor characters in Unicode code points, as PostgreSQL
`char_length` does.

The function serializes delivery with declaration. It stores only a SHA-256 key hash and request
fingerprint. `signal_received` and `signal_rejected` events record the first 12 hexadecimal
characters of that hash as `idempotency_key_digest`. The same transaction makes the waiting runtime
ready. The function retains the first accepted payload.

| Request                        | Result                                   |
| ------------------------------ | ---------------------------------------- |
| Equal same-key retry           | Returns `duplicate`                      |
| Changed same-key request       | Raises `SignalIdempotencyConflictError`  |
| Another key                    | Returns `already_delivered`              |
| Early, stale, or late delivery | Bounded status; dispatch state unchanged |

#### TypeScript handler and delivery surfaces

`HandlerContext.waitForSignal(name, { timeoutMs })` suspends. After handler replay, it returns the
retained payload.

`Queue.sendSignal` is the application-owned delivery surface. The dashboard procedure
`dashboard.signalTask` derives `requestedBy` from its authenticated server principal before it calls
the same queue operation.

`signal_waiting`, `signal_received`, `signal_replayed`, and `signal_rejected` events retain bounded
lifecycle evidence. Events include the actor and a short key digest, but never the raw key or
payload.

#### Timeout and deadline

`MAX_EXTERNAL_WAIT_TIMEOUT_MS` is 604,800,000 (7 days). `timeoutMs` accepts an integer from 1
through that bound.

- A declaration that omits `timeoutMs` uses that same bound as its default. PostgreSQL then gives
  the undelivered signal a seven-day `timeout_at`, so an unanswered boundary closes 604,800,000
  milliseconds after its declaration.
- The stored `task_signal_wait.timeout_at` is the earlier of that instant and the accepted task
  deadline. A shorter caller timeout or earlier `task.deadline_at` wins.
- `wait_for_signal_v1` writes that effective bound to `task_runtime.deadline_at`, where the waiting
  runtime temporarily stores it.
- Accepted delivery restores the accepted task deadline before making the runtime ready.

Expiry is therefore the deadline path. It terminally fails the task with `DeadlineExceeded` and
starts no further attempt. It never resumes handler code without a payload.

`terminalize_deadline_v1` materializes `DeadlineExceeded` and retains the original attempt
attribution. Every later delivery then returns `stale`.

#### Go API

Go `HandlerContext.WaitForSignal(name, options ...ExternalWaitOptions)` uses the same transition.
`ExternalWaitOptions.Timeout` accepts zero or a whole-millisecond duration through seven days.

| Status            | Go result                                                                               |
| ----------------- | --------------------------------------------------------------------------------------- |
| `waiting`         | Records the worker suspension and cancels the handler context with the private sentinel |
| `delivered`       | Decodes and returns the retained JSON payload                                           |
| `stale`           | `SignalWaitLeaseLostError`                                                              |
| `already_waiting` | `SignalWaitConflictError`                                                               |
| `limit_exceeded`  | `SignalWaitLimitExceededError`                                                          |

Concurrent calls with one name share one result.

`Queue.SendSignal` accepts an `ExternalWaitDelivery`. It returns `SignalDeliveryResult` with the
bounded status, retained payload, delivery time, and actor. A changed retained key returns
`SignalIdempotencyConflictError`.

#### Listing signal waits

`Admin.listSignalWaits({ limit, cursor })` returns a `SignalWaitPage` in ascending `createdAt`,
`taskId`, and `name` order.

- `limit` is an integer from 1 through `MAX_EXTERNAL_WAIT_LIST_SIZE`, 1,000. The default is 100.
- Each `SignalWait` contains `taskId`, `queue`, `taskType`, `name`, `attempt`, `createdAt`, and
  `deadlineAt`.
- `nextCursor` contains the exact PostgreSQL `created_at` text, task identity, and name when another
  page exists.

`dashboard_signal_wait_v1` owns the matching SQL projection. It excludes delivered or stale rows.

#### Dashboard waits

`dashboard.humanWaits` reads the first default page from both `Admin.listSignalWaits()` and
`Admin.listHumanWaits()`. Its `DashboardHumanWaitPage` returns `signalWaits`, `waits`, `canSignal`,
`canComplete`, and the bounded `QueueHealth.externalWaits` diagnostics.

Dashboard task rows join the current runtime name to `dashboard_signal_wait_v1` and
`dashboard_human_wait_v1`. They expose:

- `signalWait` as `{ name, deadlineAt }`
- `humanWait` as `{ name, deadlineAt, quickAction }`, where `quickAction` is `{ label }` or `null`

A task row carries no decision context. Task detail returns `humanWait` as
`{ name, context, deadlineAt }`.

`DashboardTasksPage.canCompleteHumanWait` reports the server-owned operator capability. Task detail
also returns `canSignal`.

The React application marks both wait kinds in `/tasks?filter=waiting`. It calls
`dashboard.signalTask` from the task drawer. It offers an application-defined human quick action in
each task-row menu.

#### Retention

Signal rows have no independent retention window. They cascade only when terminal identity pruning
can safely remove the parent `task`, after its outcome and required history are also eligible.

### `task_human_wait`

This table stores one named human decision per stable task identity.

#### Declaring a human wait

`wait_for_human_v1` accepts the exact active task, worker, fence generation, name, and operator
context. The shared bounds are `MAX_EXTERNAL_WAIT_NAME_CHARACTERS`, `MAX_EXTERNAL_WAIT_VALUE_BYTES`,
and `MAX_EXTERNAL_WAITS_PER_TASK`:

- A name can hold at most 200 characters.
- The context and the completion result can each hold at most 65,536 bytes of canonical JSONB text.
- One task retains at most 1,000 human decisions.
- Names cannot have leading or trailing whitespace.

Declaration errors expose the name as `waitName`:

- A same-context concurrent declaration raises `HumanWaitAlreadyWaitingError`.
- A changed context raises `HumanWaitConflictError`.

#### Completing a human wait

`complete_human_wait_v1` accepts the task identity, token name, result, idempotency key, and trusted
actor. A result can hold at most 65,536 bytes of canonical JSONB text
(`MAX_EXTERNAL_WAIT_VALUE_BYTES`). Keys hold 1 through 512 UTF-8 bytes, and actors hold 1 through
200 characters. The function retains only the SHA-256 key hash, request fingerprint, first result,
actor, and completion time.

| Request                  | Result                                     |
| ------------------------ | ------------------------------------------ |
| Equal retry              | Returns `duplicate`                        |
| Changed same-key request | Raises `HumanWaitIdempotencyConflictError` |
| Another key              | Returns `already_completed`                |
| Early or stale request   | Bounded status; dispatch state unchanged   |

#### TypeScript API

`HandlerContext.waitForHuman(name, context, { timeoutMs })` suspends and returns the retained result
after replay. `timeoutMs` has the same behavior as a signal wait:

- the same optional range
- the 604,800,000-millisecond default
- the same task deadline interaction
- the same terminal failure outcome

`Queue.completeHumanWait` is the application completion surface.

- `CompleteHumanWaitRequest` uses `requestedBy` for caller attribution.
- `HumanWaitCompletionResult.payload` contains the accepted decision, matching signal delivery
  vocabulary.
- Its `completedBy` reports the actor whose completion PostgreSQL retained.

#### Go API

Go `HandlerContext.WaitForHuman(name, context, options ...ExternalWaitOptions)` uses the same
timeout and suspension path. It JSON-encodes the context before the call. Concurrent calls with one
name share a result only when their encoded contexts match.

| Status            | Go result                      |
| ----------------- | ------------------------------ |
| `completed`       | Returns the retained result    |
| `stale`           | `HumanWaitLeaseLostError`      |
| `already_waiting` | `HumanWaitAlreadyWaitingError` |
| `limit_exceeded`  | `HumanWaitLimitExceededError`  |
| `conflict`        | `HumanWaitConflictError`       |

`Queue.CompleteHumanWait` accepts `ExternalWaitDelivery`. It returns the retained result, completion
time, and actor in `HumanWaitCompletionResult`. A changed retained key returns
`HumanWaitIdempotencyConflictError`.

#### Listing and events

`Admin.listHumanWaits<TContext>({ limit, cursor })` returns a `HumanWaitPage<TContext>` with the
same page bounds, cursor fields, and order as signal waits. Each `HumanWait<TContext>` adds the
stored `context` to the signal-wait projection. Custom operator tools can use this method.

The dashboard task query reads the matching `dashboard_human_wait_v1` row. It derives `requestedBy`
from the authenticated principal when it completes a decision.

`human_wait_created`, `human_wait_completed`, `human_wait_replayed`, and `human_wait_rejected`
retain value-free lifecycle evidence.

#### Dashboard quick action

The dashboard recognizes an optional `context.dashboard.quickAction` object with `label` and
`result` fields. It renders `label` in the task-row menu. It submits the stored JSON `result` only
after confirmation.

A task row carries only the label, which `dashboard_human_wait_quick_action_v1` derives in
PostgreSQL. When an operator picks the action from a row, the dashboard reads the task detail and
confirms the `result` from the full context.

A missing or malformed object leaves the menu action disabled. The dashboard does not invent a
result for a generic decision.

#### Timeout, cancellation, and retention

Human decisions use the same default PostgreSQL timeout and parent-identity retention contract as
signal waits.

Immediate cancellation and deadline terminalization read `task_human_wait` before deleting
`task_runtime`. They preserve the original attempt, fence, worker, and claim time.

A completion after either transition returns `stale` and appends `human_wait_rejected`. It cannot
overwrite the retained decision row or terminal outcome.

`dashboard_human_wait_v1.deadline_at` exposes the effective PostgreSQL timeout. That includes an
earlier accepted task deadline when one exists.

### `retention_policy`

One singleton row stores the authoritative retention policy of the target database.

#### Columns

Its effective typed columns contain explicit nullable minimum windows for these categories:

- task identity
- terminal outcome
- task events
- attempt history
- schedule occurrences
- statistics

Each window is null or an integer from 1 through 36,500 days. A window of N days is N times 24
hours. No cutoff uses `make_interval(days => N)`, which steps calendar days in the session
TimeZone, so a cutoff does not depend on the session
([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)).

The row also holds five bounded work limits:

| Column                            | Accepted values     | Clean install |
| --------------------------------- | ------------------- | ------------- |
| `terminal_task_prune_limit`       | 1 through 100,000   | 1,000         |
| `history_partitions_per_pass`     | 1 through 52        | 4             |
| `default_partition_rows_per_pass` | 1 through 1,000,000 | 10,000        |
| `occurrence_rows_per_pass`        | 1 through 1,000,000 | 10,000        |
| `statistics_rows_per_pass`        | 1 through 1,000,000 | 10,000        |

- Matching `application_*` columns retain the latest deployment defaults.
- `operator_overrides` contains only the names whose effective values an operator owns.
- Every category defaults to 14 days. Null disables automatic deletion for that category.

#### Updating the policy

| Function                       | Queue method                    | Effect                                                                                |
| ------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------- |
| `sync_retention_policy_v1`     | `Queue.syncRetentionPolicy`     | Updates application columns and copies them into effective columns not operator-owned |
| `override_retention_policy_v1` | `Queue.overrideRetentionPolicy` | Atomically updates selected effective values and adds their names                     |
| `revert_retention_policy_v1`   | `Queue.revertRetentionPolicy`   | Copies selected application values back and removes their names                       |

Passing `{ force: true }` to synchronization copies every supplied value and clears all overrides.

`Queue.previewRetentionPolicy` and the dashboard procedure `previewRetentionPolicy` call
`dashboard_retention_preview_v1(p_input jsonb)`, which does no writes. A setting that the input
`definition` does not name keeps its effective value, and an explicit null disables its category.
The function counts at most 10,001 eligible rows per category and reports 10,000 plus a capped
flag. Its terminal-task count includes `fast_task_outcome` rows alongside `task_outcome` rows.

#### Validity rules

Identity is the attribution anchor. Finite terminal-task retention requires:

- both identity and outcome windows
- finite event, attempt, and occurrence windows
- an identity minimum at least as long as every dependent minimum

PostgreSQL rejects configurations that could remove an identity before its retained provenance.

Windows are minimums rather than deletion deadlines. Bounded cleanup or retained dependent rows can
safely extend actual retention.

### `concurrency_policy`

One row per queue stores a deployment-owned dispatch budget.

#### Columns

| Column               | Meaning and bounds                                                     |
| -------------------- | ---------------------------------------------------------------------- |
| `queue_name`         | Primary key; 1 through 256 UTF-8 bytes                                 |
| `namespace`          | Owns the row; same bounds                                              |
| `max_active`         | Limits all active tasks in the queue; integer from 1 through 1,000,000 |
| `max_active_per_key` | Nullable queue-scoped key limit; integer from 1 through `max_active`   |
| `updated_at`         | Changes only when either effective limit changes                       |

A null key limit disables keyed admission while preserving the queue limit.

#### Synchronization

`sync_concurrency_policies_v1(namespace, definitions, prune)` reconciles one namespace atomically.
The SDK surfaces are:

- TypeScript `Queue.syncConcurrencyPolicies(namespace, definitions, { prune })`
- Python `Queue.sync_concurrency_policies(namespace, definitions, prune=True)` and
  `AsyncQueue.sync_concurrency_policies(namespace, definitions, prune=True)`, through caller-owned
  Psycopg or asyncpg connections
- Go `Queue.SyncConcurrencyPolicies(ctx, namespace, definitions, options...)`, through a
  caller-owned `Executor`

One call accepts at most 10,000 unique queue definitions. Each definition permits only `queue`,
`maxActive`, and optional `maxActivePerKey`.

Locking:

- The function takes an exclusive global transaction advisory lock to serialize reconcilers.
- It takes an exclusive queue advisory lock before changing each row.
- `claim_v1` takes the matching shared queue lock before reading policy. First creation and pruning
  therefore cannot race an ungoverned claim.

The reconciler rejects queues owned by another namespace. It upserts desired rows and prunes omitted
rows by default.

- TypeScript `{ prune: false }`, Python `prune=False`, and Go `SyncPolicyOptions{Prune: false}`
  retain omitted rows.
- If pruning is enabled, an empty desired set removes every policy owned by that namespace.

#### Listing

These reads return persisted rows ordered by `queue_name`:

- TypeScript `Queue.listConcurrencyPolicies(queueNames)`
- Python `Queue.list_concurrency_policies(queue_names)` and
  `AsyncQueue.list_concurrency_policies(queue_names)`
- Go `Queue.ListConcurrencyPolicies(ctx, queueNames)`

An omitted, nil, or empty array returns every policy. A non-empty array filters by exact queue name.
This read has no implicit result cap.

`Queue.concurrencyPolicies(queueNames)` remains as a deprecated TypeScript alias through the `1.x`
line. It can go at the first contract step of the `2.x` line.

#### Capacity semantics

Policy capacity counts only active rows whose lease has not expired. The policy is therefore a
dispatch budget, not mutual exclusion.

A handler can still overlap a replacement after its stale lease expires. Fence validation prevents
the stale generation from committing a lifecycle result.

#### Column types

The columns of `concurrency_policy`, with their PostgreSQL types and keys:

| Column               | Type          | Key         |
| -------------------- | ------------- | ----------- |
| `queue_name`         | `text`        | Primary key |
| `namespace`          | `text`        |             |
| `max_active`         | `int`         |             |
| `max_active_per_key` | `int`         |             |
| `updated_at`         | `timestamptz` |             |

### `rate_limit_policy` and `rate_limit_bucket`

One `rate_limit_policy` row per queue defines a PostgreSQL-owned token bucket. Each rate column
accepts bounded positive integers.

#### Policy columns

| Column                                                  | Bounds                                      |
| ------------------------------------------------------- | ------------------------------------------- |
| `rate_limit`, `rate_burst`                              | Required; 1 through 1,000,000               |
| `rate_interval_ms`                                      | Required; 1 through 86,400,000 milliseconds |
| `queue_name`, `namespace`                               | 1 through 256 UTF-8 bytes each              |
| `per_key_limit`, `per_key_interval_ms`, `per_key_burst` | Nullable; appear together or remain null    |

`rate_limit_policy_per_key_check` bounds the per-key columns. A CHECK that evaluates to null
passes, so that check alone accepts one or two null per-key columns. Since schema version 58,
`rate_limit_policy_per_key_complete_check` requires all three or none through `num_nulls`.
Migration 0059 clears an incomplete per-key rule before it adds the constraint.

A keyed policy gives every non-null `task.concurrency_key` an independent bucket within its queue.
Keyless tasks consume only the queue bucket.

The SDKs can set a minimum interval between claims for a queue, a key, or a named budget. Each
factory makes a `RateLimit` with `limit = 1` and `burst = 1`. The existing `intervalMs` field
holds the interval. For example, `RateLimit.every(1_000)` in TypeScript sets `intervalMs` to
1,000 ms. A queue with this rate has only one admission shard because its burst is 1.

| SDK             | Factory                                              | Input                |
| --------------- | ---------------------------------------------------- | -------------------- |
| TypeScript      | `RateLimit.every(intervalMs)`                        | Integer milliseconds |
| Python          | `RateLimit.every(interval_ms)`                       | Integer milliseconds |
| Go              | `workhorse.RateLimitEvery(intervalMS)`               | Integer milliseconds |
| Rust            | `workhorse::policies::RateLimit::every(interval_ms)` | Integer milliseconds |
| Ruby            | `Stablemates::Workhorse::RateLimit.every(interval)`  | Numeric seconds      |
| Java and Kotlin | `RateLimit.every(interval)`                          | `java.time.Duration` |
| .NET            | `RateLimit.Every(interval)`                          | `TimeSpan`           |

The factories keep the supplied interval. Kotlin uses the Java factory. For TypeScript, Python,
Go, and Rust, PostgreSQL checks the whole milliseconds and range when it receives the rate.
An SDK can reject a value that it cannot encode before it sends the statement.

Ruby, the JVM, and .NET check the interval before they send the synchronization statement.
They reject negative durations, round to the nearest millisecond, half up, and check the result
against 1 through 86,400,000 ms. Ruby also rejects a nonfinite number of seconds.

Ruby uses the same conversion for `RateLimit.every`, `RateLimit.new` and `cooldown`. As for the
retry delay in [ADR 0111](../decisions/0111-define-one-retry-delay-override-range.md), an `Integer`, a
`Rational`, or a `BigDecimal` keeps its exact value until rounding. A `Float` uses floating-point
multiplication by 1,000 before rounding. For example, `Rational(1001, 2000)` and `BigDecimal("0.5005")`
give 501 ms. The `Float` value `0.5005` gives a product just below 500.5 and thus gives 500 ms.

#### Synchronization

`sync_rate_limit_policies_v1(namespace, definitions, prune)` reconciles deployment-owned desired
state. The SDK surfaces are:

- TypeScript `Queue.syncRateLimitPolicies(namespace, definitions, { prune })`
- Python `Queue.sync_rate_limit_policies(namespace, definitions, prune=True)` and
  `AsyncQueue.sync_rate_limit_policies(namespace, definitions, prune=True)`
- Go `Queue.SyncRateLimitPolicies(ctx, namespace, definitions, options...)`
- Rust `Queue::sync_rate_limit_policies(namespace, definitions, prune)`
- Ruby `Queue#sync_rate_limit_policies(namespace, definitions, prune: true)`
- Java `Queue.syncRateLimitPolicies(namespace, definitions, prune)`
- Kotlin `Queue.syncRateLimitPoliciesSuspend(namespace, definitions, prune, connection)`
- .NET `Queue.SyncRateLimitPoliciesAsync(namespace, definitions, prune, cancellationToken)`

Each definition contains only `queue`, `rate`, and optional `perKey`. Each bucket contains `limit`,
`intervalMs`, and `burst`.

Synchronization accepts at most 10,000 unique queues. It rejects cross-namespace ownership.
Rust requires an explicit `prune` argument. The other SDKs prune omitted rows by default.

Since schema version 58, a rate change applies only from the moment synchronization makes it. For
each affected queue, in queue-name order, synchronization reads `clock_timestamp()` once and then:

1. When the queue's `rate_limit`, `rate_interval_ms`, or `rate_burst` changed, it calls
   `refill_admission_shards_internal_v1`. That refills each stored shard to the clock reading at
   the old rate and old shares. A shard with null `tokens` stays full.
2. When the per-key columns changed and the new policy has a per-key rule, it refills each key
   bucket to the clock reading at the old per-key rate. A queue that had no per-key rule deletes its
   key buckets instead, so each key starts full.
3. It calls `rebalance_admission_shards_v1(queue, reading)`, which refills nothing more because no
   time has passed since the reading.

Every refill keeps the later of the reading and the stored `refilled_at`. Before schema version 58,
a raised rate refilled the time since the last charge at the new rate. A spent burst could then
return in full at once.

#### Listing

These reads return persisted definitions without an implicit result cap:

- TypeScript `Queue.listRateLimitPolicies(queueNames)`
- Python `Queue.list_rate_limit_policies(queue_names)` and
  `AsyncQueue.list_rate_limit_policies(queue_names)`
- Go `Queue.ListRateLimitPolicies(ctx, queueNames)`
- Rust `Queue::list_rate_limit_policies(queues)`
- Ruby `Queue#list_rate_limit_policies(queues: nil)`
- Java `Queue.listRateLimitPolicies(queues)`
- Kotlin `Queue.listRateLimitPoliciesSuspend(queues, connection)`
- .NET `Queue.ListRateLimitPoliciesAsync(queues, cancellationToken)`

An omitted or empty Python sequence and a nil or empty Go slice read every policy.

`Queue.rateLimitPolicies(queueNames)` remains as a deprecated TypeScript alias through the `1.x`
line. It can go at the first contract step of the `2.x` line.

#### Bucket state

`rate_limit_bucket` stores mutable key token balances separately from policy provenance.

Since schema version 43, the queue bucket lives on the queue's [admission shards](#admission_shard).
A `bucket_scope` `queue` row written earlier is inert. Each shard refills with the same arithmetic
at its share of the rate.

`rate_limit_bucket_v1` refills a bucket:

1. It computes elapsed time from `clock_timestamp()`.
2. It clamps negative elapsed time to zero.
3. It adds `elapsed_ms * limit / interval_ms`.
4. It caps the result at `burst`.

Process clock skew cannot create capacity, because application time never enters refill arithmetic.

#### Consumption and cleanup

- One admitted start consumes one token in the claim transaction.
- With a limit and burst of 1, even a full bucket admits only one claim. The next claim against
  that bucket needs a full interval of PostgreSQL time. A retry needs a new claim and token.
  This rule does not set the times of handler calls or HTTP requests. A worker can delay a handler
  after a claim, and a handler can send several requests.
- Completion, failure, cancellation, durable suspension, and lease expiry never refund a token.
- Admission probes do not create rows for keys that never start. The function inserts bucket state
  only when it consumes a token.
- Each claim inspects the oldest 100 key buckets for its queue. It removes those whose tokens have
  fully refilled. That bounds cleanup work. It also prevents inactive high-cardinality keys from
  accumulating forever.
- Deleting a policy cascades its remaining bucket state. Recreating the policy therefore begins with
  a full burst.

#### Status and telemetry

`Queue.rateLimitStatuses(queueNames)` observes at most 100 policies and the oldest 100 ready rows
per policy. It reads a 101st sentinel to set `policySetCapped` or `sampleCapped`, but never returns
that sentinel.

Each returned row reports:

- refilled queue tokens
- throttled-ready depth
- distinct sampled keys waiting for tokens
- the earliest sampled `nextEligibleAt`

An omitted or empty `queueNames` array observes every policy, subject to the cap. A non-empty array
filters exact queue names before the cap.

`QueueHealth.rateLimitPolicies` includes the same observations. It sets `capped` when either limit
applies.

OpenTelemetry exports configured starts per second, available queue tokens, throttled ready depth,
and next-eligibility delay. Queue name is the only policy dimension. Since schema version 43, the
available queue tokens are the refilled tokens of the queue's admission shards, summed.

#### `rate_limit_policy` column types

The columns of `rate_limit_policy`, with their PostgreSQL types and keys:

| Column                | Type          | Key         |
| --------------------- | ------------- | ----------- |
| `queue_name`          | `text`        | Primary key |
| `namespace`           | `text`        |             |
| `rate_limit`          | `int`         |             |
| `rate_interval_ms`    | `int`         |             |
| `rate_burst`          | `int`         |             |
| `per_key_limit`       | `int`         |             |
| `per_key_interval_ms` | `int`         |             |
| `per_key_burst`       | `int`         |             |
| `updated_at`          | `timestamptz` |             |

#### `rate_limit_bucket` column types

The columns of `rate_limit_bucket`, with their PostgreSQL types and keys:

| Column         | Type          | Key                      |
| -------------- | ------------- | ------------------------ |
| `queue_name`   | `text`        | Primary key, foreign key |
| `bucket_scope` | `text`        | Primary key              |
| `bucket_key`   | `text`        | Primary key              |
| `tokens`       | `numeric`     |                          |
| `refilled_at`  | `timestamptz` |                          |

### `admission_shard`

Admission shards let claims of one governed queue admit concurrently.

A queue's `max_active` and its rate bucket are each one number that every claim must respect. When
every claim locked that number, claims of one governed queue ran one at a time (SM-932). Schema
version 43 splits both numbers into shares, one per admission shard. Claims that hold different
shards then admit at the same time. [ADR 0082](../decisions/0082-shard-the-admission-counters.md)
records the decision.

#### Columns

`admission_shard` has one row per queue and shard, with primary key `(queue_name, shard)`:

- `queue_name`
- `shard`, a non-negative `smallint`
- `tokens`, null when the queue has no rate policy, and never negative
- `refilled_at`

It has no foreign key, so a queue with only a concurrency policy still has rows.

`task_runtime.admission_shard` records the shard an active lease counts against. A lease written
before version 43 has a null shard and counts against shard 0.

A shard's active count is the queue's unexpired active leases whose
`COALESCE(admission_shard, 0) % shards` equals the shard. The capacity release trigger uses the
same rule through `task_runtime_active_queue_shard_idx`, but it also counts expired leases, as
[Capacity release notifications](lifecycle.md#the-shard-count) describes.

#### Shard count

`admission_shard_count_v1(max_active, max_active_per_key, rate_burst, per_key_limit)` gives a
queue's shard count:

- 0 when the queue has neither `max_active` nor a rate policy;
- 1 when the queue has `max_active_per_key` or `per_key_limit`, because keyed admission must see
  the whole queue;
- otherwise `LEAST(8, max_active, rate_burst)`, ignoring whichever is null, so every share is at
  least 1.

#### Shares

`admission_share_v1(total, shards, shard)` returns `total / shards`, plus 1 for each shard below
`total % shards`. The shares of shards 0 through `shards - 1` sum to the total.

- The concurrency share of a shard is its share of `max_active`.
- Its rate share is its share of `rate_burst`.
- A shard refills at `rate_limit * share / (rate_interval_ms * rate_burst)` tokens per millisecond
  and holds at most its share.

#### Rebalancing

`rebalance_admission_shards_v1(queue, now)` rebuilds a queue's rows:

1. Takes the exclusive advisory lock `workhorse:admission-shards:<queue>`, then each shard lock
   `workhorse:admission-shard:<queue>:<n>` for `n` from 0 through 7, in order, waiting for each.
2. Reads both policies and computes the new shard count.
3. Computes the total tokens. With no rate policy the total is null. With no stored row, or with a
   stored null `tokens`, the total is `rate_burst`. Otherwise it refills each stored row to `now` at
   its old share and caps the sum at `rate_burst`, so a rebalance never creates tokens.
4. Deletes the stored rows and inserts one row per new shard, with `total * share / rate_burst`
   tokens and the later of `now` and the latest stored `refilled_at`.

Callers:

- `sync_concurrency_policies_v1` and `sync_rate_limit_policies_v1` rebalance every queue they upsert
  or prune, after their row changes. `sync_rate_limit_policies_v1` first refills a queue whose rate
  changed at the old rate, as the `rate_limit_policy` synchronization rules above describe.
- A claim rebalances a queue whose stored rows do not match its policies. That happens only after a
  policy row changed outside synchronization.

Deleting a policy row directly leaves its shard rows in place. They are inert while the queue has no
queue-wide rule, and the next rebalance replaces them.

#### Lock order

A claim holds its shard locks until it commits. A claim that holds a shard waits for no other shard,
so claims cannot deadlock on shards. The one exception is a claim that rebalances. It holds every
shard, and it took them in order.

#### Column types

The columns of `admission_shard`, with their PostgreSQL types and keys:

| Column        | Type          | Key         |
| ------------- | ------------- | ----------- |
| `queue_name`  | `text`        | Primary key |
| `shard`       | `smallint`    | Primary key |
| `tokens`      | `numeric`     |             |
| `refilled_at` | `timestamptz` |             |

### `budget` and `budget_bucket`

One `budget` row per name defines a deployment-owned limit that tasks in any queue can name
([ADR 0067](../decisions/0067-add-named-budgets-that-span-queues.md)). The task sets the cost of
each start, not the definition
([ADR 0136](../decisions/0136-charge-the-full-cost-of-a-named-budget-at-claim.md)).

#### Columns

| Column                                         | Meaning and bounds                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `budget_name`                                  | Primary key; 1 through 256 UTF-8 bytes                                                                       |
| `namespace`                                    | Owns the row; same bounds                                                                                    |
| `max_active`                                   | Nullable; integer from 1 through 1,000,000; caps unexpired active tasks naming the budget across every queue |
| `rate_limit`, `rate_interval_ms`, `rate_burst` | Nullable; appear together or remain null; same bounds as `rate_limit_policy`                                 |
| `updated_at`                                   | Changes only when a limit changes                                                                            |

`budget_limit_check` requires at least one limit. A budget has no per-key sub-limit. Keys stay
queue-scoped.

`budget_rate_check` bounds the rate columns. A CHECK that evaluates to null passes. Since schema
version 58, `budget_rate_complete_check` requires all three rate columns or none through
`num_nulls`. Migration 0059 first clears an incomplete rate. It deletes a budget that the clearing
would leave without a limit, because a missing budget row imposes no limit.

#### Synchronization

`sync_budgets_v1(namespace, definitions, prune)` reconciles deployment-owned desired state. The SDK
surfaces are:

- TypeScript `Queue.syncBudgets(namespace, definitions, { prune })`
- Python `Queue.sync_budgets(namespace, definitions, prune=True)` and
  `AsyncQueue.sync_budgets(namespace, definitions, prune=True)`
- Go `Queue.SyncBudgets(ctx, namespace, definitions, options...)`

Each definition contains only `name`, optional `maxActive`, and optional `rate`, and at least one
limit. Synchronization accepts at most 10,000 unique names. It runs these steps:

1. It takes the exclusive `workhorse:budgets` transaction advisory lock.
2. Since migration 0050, it then takes `workhorse:budget:<budget_name>` for every name it defines or
   can prune, in name order, before it reads a definition.
3. It rejects cross-namespace ownership and prunes omitted rows by default.
4. Since schema version 58, it handles a changed rate before it writes the new one. When the new
   definition has a rate, it reads `clock_timestamp()` and refills the `budget_bucket` row to that
   reading at the old rate. A budget that had no rate deletes its bucket instead, so it starts full.
   A removed rate leaves the bucket unread.
5. It sends a `workhorse_tasks` wake hint to at most 100 queues holding ready work that names an
   affected budget.

A claim holds the per-budget lock from admission to the bucket charge, so a definition cannot change
between the two. The shared name order prevents a deadlock between a sync and a claim.

#### Listing

These reads return persisted rows ordered by `budget_name` without an implicit result cap:

- TypeScript `Queue.listBudgets(budgetNames)` and `Admin.listBudgets(budgetNames)`
- Python `Queue.list_budgets(budget_names)` and `AsyncQueue.list_budgets(budget_names)`
- Go `Queue.ListBudgets(ctx, budgetNames)`

#### Naming a budget on a task

On the full tier, `enqueue_batch_v1` accepts an optional `budget` of 1 through 256 UTF-8 bytes.
Only a request that names a budget can set `budgetCost`. The value must be an integer from 1
through 1,000,000. The default is 1. Only TypeScript exposes `budget` and `budgetCost` on the
`TaskSnapshot` from `Admin.getTask`. Both fields are absent without a budget. With a budget,
the cost includes the default of 1. `workhorse admin task <task-id> --json` includes both fields
in that case. The text output omits them.

`task` and `task_runtime` store the name in `budget_name` and the cost in `budget_cost`.
`budget_cost_internal_v1` checks the request and returns null for an omitted cost or a cost of 1.
`task_budget_cost_check` and `task_runtime_budget_cost_check` require a name for a non-null cost
and enforce the same range.

- The [fingerprint](#fingerprint-and-replay) includes the name only when present and omits a
  cost of 1. A change to the cost conflicts on `budget`.
- Workhorse checks for replay before `check_budget_burst_internal_v1` checks `rate_burst`. An exact replay still
  returns the original task after a reduction in the burst.
- If the cost exceeds the configured burst, Workhorse rejects new work. This includes a
  replacement in `enqueue_debounce_v1` and a new task from `redrive_v1`. Replacement sets the
  new name and cost. Redrive copies both from the original task. PostgreSQL raises SQLSTATE
  `P0001` with `budgetCost exceeds the configured budget burst`. Other errors also use `P0001`.
- If the definition does not exist, the budget adds no limit. If the definition has no rate,
  only its concurrency limit applies. Neither case checks the cost against a burst.

#### Claim admission

`claim_v1` is `claim_many_v1` with a limit of 1, and `claim_many_v1` is `claim_many_v2` with a null
task-type filter. `claim_many_v2` admits every full-tier batch in
rounds ([Claim](lifecycle.md#claim)).

On the full tier, `claim_one_v1(queue, worker, lease_ms, wait_for_budgets)` calls
`claim_policy_batch_v1` with a limit of 1. That function and `claim_many_v2` both use
`claim_policy_batch_v2`. It checks each budget in the batch instead of calling
`budget_admission_v1`, which tests for only one token.

For a task that names a budget, the `claimed` event records the name, cost and wait in
`details.claim_budget`. See [Claim budget](dashboard.md#claim-budget) for the limits on this record
and the estimate for the full cost in task detail.

Before it reads the clock, each round samples up to 100 ready rows in priority order. The
[retry](lifecycle.md#key-limits-and-the-policy-window) omits exhausted budgets. For each
distinct budget name in the sample, it takes the exclusive transaction advisory lock
`workhorse:budget:<budget_name>` in name order. It cannot admit a task whose budget it did not lock.

Only the first round can wait for a budget lock. Each later round uses `pg_try_advisory_xact_lock`
and skips any budget it cannot lock at once. Otherwise, two batches that already hold locks in
different orders could deadlock.

#### Counting and charging

The named rate is a strict quota. A start must have its full cost in tokens. `budget_bucket`
holds one row per budget with the refill arithmetic of `rate_limit_bucket_v1`. Deleting a budget
deletes its bucket.

Under the lock for each budget, `claim_policy_batch_v2` applies two tests to the otherwise eligible
rows in its window of 100. It uses descending priority, then ascending sequence and task ID.

1. If a cost exceeds `rate_burst`, the claim skips that row. It contributes to neither test.
2. For `max_active`, the claim counts active rows with `expires_at` later than now through
   `task_runtime_active_budget_expiry_idx`. The number of candidates through this row must fit
   the remaining capacity. Each task counts once.
3. For a rate, the sum of costs through this row must fit the available tokens. If the next cost
   can fit the burst but not the balance and its key has room, later tasks for this budget wait
   in this round. A task whose key has no room does not delay its budget.
4. The claim charges only the tasks that its runtime update activates. Each start, including a
   retry, consumes its full cost. It never borrows tokens or refunds them. Each applicable queue
   and key bucket still charges one token per start.

If a later policy reduces the burst below a task's cost, the task stays ready when due.
If all 100 rows exceed their bursts, the claim cannot reach later work. Raise the burst or
cancel those tasks. Workhorse does not guarantee fairness across keys or queues.
A waiting task reserves no tokens across queues. Other queues can consume
each refill and prevent an expensive task from ever starting. Use separate budgets for queues
that must make progress independently.

#### Checkpoint permits

A full-tier handler outside a batch can charge the same `budget_bucket` that claims and
[cooldown](#shared-cooldown) use. A permit charges one operation, not the task. It ignores
`max_active`. It neither reserves a slot nor controls when an HTTP request reaches a provider.

`checkpoint_permit_v1(task_id, worker_id, fence_token, checkpoint_name, input_fingerprint,
budget_name, cost, suspend)` runs at read committed. PostgreSQL rejects stronger isolation
(`0A000`). The checkpoint name has 1 to 200 Unicode characters. The budget name has 1 to 256
UTF-8 bytes. The SDK rejects invalid text and NUL without normalization. It supplies 1 for an
omitted cost. The cost must be an integer from 1 through 1,000,000. Invalid names, cost, digest
or a null `suspend` give `22023`.
Only the [input](#task_checkpoint) determines the fingerprint, not the permit.

PostgreSQL takes the advisory lock for the budget, locks the active runtime row for the worker
and fence, and locks the bucket if present. It checks the clock after the locks. It checks
ownership and the checkpoint before it refuses a budget. The function returns one row.
Only `existing` and `input_conflict` include the stored value, attempt, fence, worker, creation
time and fingerprint. For all other statuses those fields are SQL NULL.

| Status, in check order                    | Result                                                                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `stale`                                   | Wrong owner, cancellation or expiry of the lease, execution timeout or deadline. No change.                                   |
| `input_conflict`                          | Both fingerprints exist and differ. The task fails without a retry.                                                           |
| `existing`                                | Return the stored value, including JSON null, without a charge. Even the task's own budget or a changed budget is valid here. |
| `own_budget`                              | The task names this budget at enqueue. An uncaught conflict ends the task without a retry.                                    |
| `missing_budget`, `no_rate`, `over_burst` | The definition is absent, has no rate or cannot cover the cost. An uncaught error uses the task retry policy.                 |
| `granted`                                 | Debit the full cost. Only a confirmed commit allows the operation.                                                            |
| `denied`                                  | Too few tokens and `suspend` is false. Change nothing.                                                                        |
| `scheduled`                               | Too few tokens and `suspend` is true. Record the suspension, not a charge.                                                    |

Both modes use the [claim refill rule](#counting-and-charging). A missing bucket starts full.
A shortage never changes the bucket. After a cooldown, refill starts from zero. The worker uses
[`save_checkpoint_v3`](#task_checkpoint) after the operation. It stores the result, not the permit.
A shutdown abort stops new operations. It does not change the fence check for a value that an operation already returned.
No failure or crash refunds a charge, even if the worker stops before it calls the operation.
A replay without a saved result needs another grant. Use the task ID and checkpoint name as the
provider idempotency key, not the attempt or fence. A redrive changes the task ID.

For `scheduled`, the next check uses the balance after refill and the later of `now` and
`refilled_at` as `base`. The delay includes random jitter and has a limit of 1 hour, even during
a longer cooldown. Here `rate` is `rate_limit` and `interval` is `rate_interval_ms`.

```text
deficit_ms = ceil((cost - balance) * interval / rate)
unit_ms = clamp(ceil(cost * interval / rate), 50, 30000)
window_ms = min(30000, unit_ms * 2^min(denial_count - 1, 10))
jitter_ms = floor(random() * (window_ms + 1))
wake_at = min(base + (deficit_ms + jitter_ms) ms, now + 1 hour)
```

The worker can check again before enough tokens exist. See [permit suspension](lifecycle.md#permit-suspension)
and [SDK differences](../parity.md#checkpoint-permits).

#### Shared cooldown

A cooldown stops refill of one named budget across all queues. A full-tier handler or batch
member can report a provider limit for any account, even if the task names a different budget.
The application chooses the account. Workhorse does not read HTTP responses or retry the request.

| SDK        | Handler call                                                             | No rate or no budget |
| ---------- | ------------------------------------------------------------------------ | -------------------- |
| TypeScript | `await context.cooldown(budgetName, delayMs)`                            | `null`               |
| Python     | `context.cooldown(budget_name, delay_ms)` (await it in an async handler) | `None`               |
| Go         | `handler.Cooldown(budgetName, delay)`                                    | `nil, nil`           |
| Rust       | `context.cooldown(budget_name, delay).await`                             | `Ok(None)`           |
| Ruby       | `context.cooldown(budget_name, delay)` (seconds)                         | `nil`                |
| Java       | `context.cooldown(budgetName, delay)`                                    | `Optional.empty()`   |
| Kotlin     | `context.cooldown(budgetName, delay)` in a suspend handler               | `null`               |
| C#         | `await context.CooldownAsync(budgetName, delay)`                         | `null`               |

The name must have 1 through 256 UTF-8 bytes without NUL. The delay is 1 through 86,400,000 ms.
TypeScript and Python require integer milliseconds. Other SDKs round durations to the nearest
millisecond, half up, then check the range. For `cooldown`, Ruby keeps `Integer`, `Rational` and
`BigDecimal` seconds exact until rounding. For a `Float`, multiplication by 1,000 can lose
precision before rounding. No SDK clamps the delay.

For HTTP 429, use the `Retry-After` field only if it gives a valid delay or HTTP date. Multiply
whole seconds by 1,000. For a date, subtract the current UTC time and round a positive difference
up to whole milliseconds. Skip missing, invalid, past, zero and out-of-range values.

`cooldown_v1(task_id, worker_id, fence_token, budget_name, delay_ms)` requires read committed.
It takes the budget advisory lock, locks the active runtime row and locks the bucket if present.
It then reads `clock_timestamp()` and returns one row:

- `stale`, with a null `cooldown_until`, if the worker or fence does not match, or the lease has
  expired. A cancellation request, due deadline or due execution timeout gives the same result.
  The SDK reports lease loss. A fast-tier context refuses the call before the write.
- `not_configured`, with a null `cooldown_until`, if the budget or rate does not exist.
- `applied`, with the effective `cooldown_until`. PostgreSQL sets `tokens` to zero and sets
  `refilled_at` to the later of the old baseline and the database time plus the delay.

Only `applied` writes a bucket. The write creates a missing bucket. Active tasks continue.
The first token needs one token interval after the deadline. A task still needs its full cost.
Workers find new capacity when they poll. A rate change keeps a future baseline.
Removal and restoration of a rate starts a full
bucket, as does deletion and recreation of a budget.

#### Capacity notification

`notify_budget_capacity_v1` fires when an active row naming a budget leaves the active state.

- The `WHEN` clauses of `task_runtime_budget_capacity_update` and
  `task_runtime_budget_capacity_delete` repeat that test, so a row without a budget queues no
  trigger event.
- The function notifies `workhorse_tasks` for each distinct waiting queue found through
  `task_runtime_ready_budget_idx`, at most 100 per release.

#### Status and telemetry

`budget_status_v1(budget_names)` keeps its result shape and its test for one token. It returns
zero for `blocked_ready` unless `saturated` is true.
`budget_status_v2(budget_names)` reports at most 100 budgets and samples at most 101 ready rows per
budget. The sample does not identify the first task in claim order. Each row reports:

- `active`
- `available_tokens`, null without a rate
- `saturated`, true when concurrency is full or the balance is less than one token
- `waiting_for_tokens`, a text count of sampled tasks whose cost fits the burst but exceeds the balance
- `above_burst`, a text count of sampled tasks whose cost exceeds the burst
- `blocked_ready`, the count of sampled tasks that the budget blocks, including both groups and
  tasks that wait for concurrency capacity. Each task counts at most once. Unlike the count in
  `budget_status_v1`, this count can be positive when `saturated` is false.
- `next_eligible_at`, the time for one token, not a prediction for a task with a higher cost
- `sample_capped`
- `budget_set_capped`

Consumers:

- `queue_health_v1` includes both new counts in `budget_policies`. In TypeScript,
  `Queue.budgetStatuses(budgetNames)` and `Queue.health()` report `waitingForTokens` and
  `aboveBurst`. `QueueHealth.budgetPolicies` sets `capped` when either limit applies.
- Both TypeScript reads also report `cooldownUntil`.
  When the available balance is zero, `nextEligibleAt` is the refill baseline plus one token interval,
  rounded up to whole milliseconds. TypeScript subtracts that interval to get `cooldownUntil`.
  Otherwise `cooldownUntil` is null. A clock that moves back can also delay refill of an empty
  bucket. The field reports the effective delay, not its cause. PostgreSQL keeps microsecond
  precision. TypeScript returns `Date` values with millisecond precision for both `cooldown` and
  the status fields.
- `evaluate_queue_health_v1` emits `budget-blocked` with `budgetName` when `blocked_ready` is
  positive. The two new counts need no new reason code.
- The dashboard `queues` and `system` procedures carry `budgets` and `budgetsCapped` through
  `dashboard_budgets_v1(health)`.

OpenTelemetry exports these metrics, with `workhorse.budget.name` as the only dimension:

- `workhorse.budget.concurrency.limit`
- `workhorse.budget.concurrency.active`
- `workhorse.budget.rate_limit.configured`
- `workhorse.budget.rate_limit.available_tokens`
- `workhorse.budget.blocked_ready`
- `workhorse.budget.next_eligible_delay`

### History

Two history relations retain lifecycle evidence: `task_event` and `attempt_history`.

#### Relations

`task_event` is the append-only lifecycle audit.

`attempt_history` contains one immutable row for every closed logical attempt. That includes retry,
lease expiry, success, terminal failure, and cancellation after an attempt actually started.

- Its `started_at` preserves the logical attempt start across timer suspensions.
- Its `claimed_at` identifies the final activation that closed it.
- Timer suspension itself emits events but does not close attempt history.

A fast-tier task writes to either relation only when its queue opts in
([Fast tier](fast-tier.md#fast-tier)).

#### Daily partitions

Both history relations use UTC-daily range partitions with default fallbacks.

`history_partition_horizon_days_v1(interval_ms)` returns how many days beyond the current day must
exist. The sum has three terms:

- 3 for the days the health snapshot demands
- `ceil(interval_ms / 86,400,000)` for the days the UTC date can advance before the next preparation
  pass
- 1 for a pass that starts late

At the default six-hour cadence that is 5, so preparation maintains six days. Clean installation
creates that horizon. `prepare_history_partitions_v1` continuously replenishes and repairs it.

The horizon must stay wider than the four days `missing-history-partitions` checks. Otherwise every
UTC midnight leaves the furthest checked day absent until the next pass.

Default partitions preserve insert availability when partition maintenance is late. Health reports
exact counts through 10,000 rows and explicit capped lower bounds beyond that. Fallback spill
therefore cannot remain invisible or make health unbounded.

#### Record identity

`task_event.event_id` and `attempt_history.attempt_id` are UUIDv7 values that `uuid_v7_v1()`
generates. PostgreSQL 15 through 18 does not need an extension.

1. The function starts with the core `gen_random_uuid()` value.
2. It writes the low 48 bits of Unix epoch milliseconds into bytes 0 through 5.
3. It sets version 7 in byte 6 and the RFC 9562 variant in byte 8.

The bits below the millisecond stay random, so two values from one millisecond sort in random
order. On PostgreSQL 18, installation replaces the body with the native `uuidv7()`. Its values
increase monotonically within a session.

Each partitioned relation has a composite primary key over its partition key and record identity:
`(occurred_at, event_id)` or `(occurred_at, attempt_id)`. The UUID remains the portable identity in
an export store. The composite key satisfies PostgreSQL's partitioned uniqueness rule.

`task_event_identity_idx` and `attempt_history_identity_idx` support direct dashboard and
cold-export lookups by UUID when the caller does not know the history day.

#### Timeline reads

`list_task_timeline_v1` merges retained rows from both history relations into one latest-first
cursor stream. The stream orders entries by event/attempt time, kind rank, and immutable UUID record
identity. Its cursor accepts the UUID as `p_cursor_record_id`.

- Every entry exposes the task's accepted priority, which is frozen before any attempt begins.
- Event details and attempt errors are operator evidence rather than task payload. Payload
  redaction does not change them.
- Retention is independent, so an existing identity can legitimately return partial or empty
  history.

#### Retention

Event and attempt retention are independent phases inside `retain_history_v1`. Each phase:

- drops only fully expired completed daily partitions
- retires at most the configured number per pass
- skips busy day locks
- caps DDL lock waits at 250 ms
- bounded-deletes expired rows from its own default partition

Explicit day creation and paired retirement functions remain available for controlled operator work.

#### Partition DDL locks

Partition creation and partition retirement change the partition set of a history parent. Thus each
takes `ACCESS EXCLUSIVE` on that parent. Every lifecycle transition writes history. While one of
these lock requests waits, every claim, completion, and enqueue that writes history waits behind it.
The maintenance routines therefore bound each wait and release the locks early.

| Routine                                          | Lock wait limit                                                  | Outcome when a lock stays busy                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `prepare_history_partitions_v1`                  | `lock_timeout` of 250 ms for each lock request                   | Defers the day and stops the pass. The routine stays due.                                  |
| `retire_history_partitions_v1`                   | `lock_timeout` of 250 ms for each lock request of a `DROP TABLE` | Skips the partition. Retention reports itself incomplete when the partition stays expired. |
| `create_history_day_v1`, `retire_history_day_v1` | None from Workhorse. The caller's `lock_timeout`.                | The caller controls the wait.                                                              |

Partition preparation calls `create_history_day_v1` once for each missing day, from the current UTC
day to the end of the horizon. Before each call, it sets `lock_timeout` to 250 ms with
`set_config(..., true)` and restores the previous value after the call. The limit applies to each
lock request: the day advisory lock, the two parents, and the two default partitions. If a request
fails with `lock_not_available` (SQLSTATE `55P03`), these steps occur:

1. The subtransaction of that day rolls back. PostgreSQL releases every lock the day took.
2. Preparation stops and does not try the later days, because they need the same parent locks.
3. The returned `history_partitions` row has `skipped_lock = true`, `error = NULL`, and the number of
   days created before the deferred day in `rows_affected`.
4. The recorded `maintenance_run` row has the outcome `incomplete`. Its phase object adds
   `skippedLock: true` and `deferredDay`, the UTC date that was deferred.
5. `maintenance_state.last_completed_at` does not change, so the next pass creates the day.

If a day stays deferred, the default partitions receive its rows, and `missing-history-partitions`
reports the day once it is within four days. Creation moves those rows into the partition when it
succeeds.

Transaction boundaries:

- `run_maintenance_v1` runs `retain_history_v1` and then `prepare_history_partitions_v1` after every
  other routine. Every SDK sends the call as one statement in its own transaction. Thus the
  transaction commits directly after the partition creation DDL. Statistics, terminal cleanup, and
  registry cleanup run before any history parent lock.
- A partition that retention retires keeps both parent locks until the commit. In that time, the
  rest of retention runs: the bounded deletion of default-partition rows, the `attempt_retention`
  phase after `event_retention`, and the `schedule_occurrences` phase. Partition preparation then
  runs with the locks that it already holds. Retention runs once per local date.
- Terminal cleanup runs before retention in the same call. Thus it reads the `history_retained_before`
  watermark of the previous retention pass. Retention runs once per local date, so terminal cleanup
  uses the new watermark one pass later on that day.
- A direct call, such as `Queue.prepareHistoryPartitions`, `Queue.retainHistory`, or
  `Queue.runMaintenance`, holds the locks until the caller's transaction commits. Do not call these
  functions inside a longer transaction.

#### Partition DDL lock order

`create_history_day_v1`, `retire_history_day_v1`, and `retire_history_partitions_v1` acquire
`ACCESS EXCLUSIVE` on the `attempt_history` parent before the `task_event` parent.
`retire_history_partitions_v1` takes both parent locks before each `DROP TABLE`, also when it drops a
partition of one parent only. Thus a `run_maintenance_v1` call that retires partitions and then
creates partitions takes the parents in this order once and holds them to the commit.

This shared order keeps two partition DDL calls from deadlocking each other. Some lifecycle writers
do not use it:

- In one transaction, `tick_v1` writes `task_event` through `promote_v1`. Later it writes
  `attempt_history` through `recover_expired_telemetry_v1`.
- `timeout_owned_v1` also writes `task_event` before `attempt_history`.

Thus partition creation can hold the `attempt_history` parent and wait for `task_event`, while such
a writer holds `task_event` and waits for `attempt_history`. PostgreSQL then stops one transaction
with `40P01`. Two callers of creation bound that wait:

- `prepare_history_partitions_v1` sets `lock_timeout` to 250 ms for each day. It defers a day whose
  locks stay busy.
- The demo history seed in `typescript/demo/src/app.ts` sets `lock_timeout` to 250 ms. It runs its
  transaction again after `55P03` or `40P01` (SM-1879).

A direct call with the default `lock_timeout` of 0 waits until PostgreSQL detects the deadlock.

Before migration 0089, the comment in `create_history_day_v1` said that lifecycle transitions write
`attempt_history` first. Migration 0089 corrects the comment and changes no statement.

Before the parent locks, each of the three functions takes a transaction advisory lock for its UTC
day. Since migration 0085, the key of that lock does not depend on the session `DateStyle` or
`TimeZone`. Thus sessions with different settings exclude each other for one day. A transaction that
was already inside an earlier body when migration 0085 committed can hold a different key for the
same day. During that one transaction, the parent locks above still serialize the DDL of the day.

A partition name such as `task_event_20140303` names the UTC day of the partition. Since migration
0085, `create_history_day_v1`, `retire_history_day_v1`, and `prepare_history_partitions_v1` give one
day the same name under every session `TimeZone`.

Creation then runs these steps:

1. It locks `attempt_history_default` before `task_event_default`.
2. It stages matching fallback rows.
3. It attaches each missing partition.
4. It restores the staged rows.

Every reference to a staging table names `pg_temp`. A caller whose `search_path` searches a writable
schema first therefore cannot substitute a table of its own for the staged rows.

#### Attribution and identity deletion

`task_event.task_id` and `attempt_history.task_id` reference `task.id` with `ON DELETE CASCADE`.
PostgreSQL validates history attribution, so history inserts need no row trigger.

- `prune_terminal_tasks_v1` excludes identities with retained history.
- Direct identity deletion cascades history.
- Dropping a history partition removes its rows independently.

A global retained-through watermark advances only after both history categories are completely
cleared before their cutoffs. `prune_terminal_storage_v1` can delete a terminal identity only behind
that watermark.

#### Queue purge

The internal `purge_queue_internal_v1` explicitly deletes associated history before deleting queued
identities. The public four-argument `purge_queue_v1` adds the `Admin` contract.

Deletion does not settle a task or activate its registered [compensations](lifecycle.md#compensation).
Only an actual canceled outcome in the cases below activates them. Purge does not remove pending
dispatches. After dispatch, the cleanup task follows the purge rules of its own queue.

`purge_queue_internal_v1` first takes the transaction advisory lock
`hashtextextended('workhorse:purge-queue', 0)`, before any row lock. Thus two purges run one after
the other, also for different queues, and a purge waits until any other purge commits. Without the
lock, two purges whose queues depend on each other could lock the same rows in opposite orders: a
purge of `q1` holds its task `C` and waits for the dependent `B` in `q2`, while a purge of `q2`
holds `B` and waits for its dependent `C`. PostgreSQL would then abort one of them with `40P01`.
`purge_queue_v1` is the only caller. Before the call, it holds only the advisory lock of its
request identity, and no row lock.

The lock has one limit. A transaction that already holds task row locks, for example after a cancel
or an enqueue, must not call a purge. If it does, it can deadlock with another purge:

1. The transaction T1 holds a lock on the task `X`.
2. A purge in T2 takes the purge lock and waits for `X`.
3. T1 then calls a purge and waits for the purge lock.
4. Each waits for the other, and PostgreSQL aborts one of them with `40P01`.

The admin CLI and the dashboard run a purge in its own transaction, so the limit does not apply to
them. It applies to an `Admin` that runs in a transaction of the caller. Workhorse keeps the limit
and does not refuse such a purge, because PostgreSQL cannot reliably tell whether the own
transaction holds row locks ([ADR 0101](../decisions/0101-cancel-a-purged-prerequisite-whose-dependent-stays.md),
SM-1289). `integration-purge-transaction-deadlock.test.ts` reproduces the cycle.

Before its first delete, `purge_queue_internal_v1` locks its full-tier rows in this order:

1. The `task_runtime` rows of the `blocked`, `ready`, and `scheduled` tasks of the queue, in
   identity order, `FOR UPDATE`.
2. The `task` rows of the same tasks, in identity order, `FOR UPDATE`.
3. The `task_runtime` rows of the `blocked` tasks in other queues that a pending edge from a purged
   task reaches, in identity order, `FOR NO KEY UPDATE`.

After the full-tier deletes and cancels, it locks the `ready` rows of the queue in
`fast_task_runtime`, in identity order, then their `task` rows, in identity order. It then deletes
those tasks.

Producers and workers can continue to use the queue during a purge. Since migration 0094 (schema
version 93), the purge removes only the tasks that step 1 locks, and the fast-tier lock of the
`ready` rows does the same for that tier:

1. Step 1 returns the identity array of the rows that it locks. Step 2, step 3, every delete, and
   every cancel use only that array. The fast-tier part keeps a second array in the same way.
2. A task that commits while the purge waits for a lock is not in the array. It stays, and a worker
   can claim, renew, and complete it, as after the purge.
3. Step 2 locks only the tasks of the array. A task that commits between step 1 and step 2 holds
   no lock of the purge, so the purge does not deadlock with a claim of that task.
4. A task that a worker claims before step 1 locks its row is `active`, so step 1 does not lock it.

Before migration 0094, step 2 and the deletes read the queue again with later snapshots. A task that
committed during the purge could be deleted after a worker claimed it, and its heartbeat returned
`stale` and its completion returned `false`. It could also make the purge deadlock with a claim
(`40P01`). A keyed fast-tier task that committed between two deletes made the purge fail with a
foreign key error on `enqueue_idempotency` (SM-1926).

`lock_enqueue_prerequisites_internal_v1` locks the prerequisites of an enqueue in the same order:
every `task_runtime` row, then every `task` row, each in identity order, `FOR KEY SHARE`. Thus a
purge and an enqueue that names two tasks of the purged queue as prerequisites do not deadlock. The
second of the two waits for the first. Before schema version 70, the purge locked the rows in scan
order, and PostgreSQL could abort one of the two with `40P01`. The member count of a purge then
locks shard rows and group rows, as [Task groups: Purge](task-groups.md#purge) describes.

Steps 1 and 3 follow the lock protocol of a cancel ([Resolver lock order](#resolver-lock-order)): the
prerequisites first, then their dependents `FOR NO KEY UPDATE` in identity order. A cancel below
locks a rejected dependent `FOR UPDATE` before settlement deletes its runtime row, and it locks the
next dependency levels one at a time ([Propagation and cascades](#propagation-and-cascades)). Thus:

- A terminal transition of a purged task, such as a concurrent cancel or a cascade, locks the task
  before its dependents too. If each dependent that it locks is outside the purged queue, or sorts
  above the task, it cannot deadlock with the purge. Step 3 locks a dependent outside the queue after
  step 1. Step 1 locks a dependent that sorts above the task after the task.
- A dependent can be a `blocked` task of the purged queue that sorts below its prerequisite. Then
  step 1 can lock the dependent before the prerequisite. A concurrent cancel of the prerequisite
  locks the prerequisite and then waits for the dependent in its resolver. The purge then waits for
  the prerequisite, and PostgreSQL aborts one of them with `40P01`. A `cancel_task_group_v1` that
  holds both tasks has the same cycle. Workhorse keeps this limit (case 9 of
  [ADR 0124](../decisions/0124-keep-the-lock-order-cases-that-end-one-transaction-with-a-deadlock.md)).
  `integration-enqueue-lock-order.test.ts` reproduces it.
- The step 3 lock does not conflict with the key-share lock of an enqueue. An enqueue that names a
  purged task and a dependent that its policy releases cannot deadlock with the purge.
- An enqueue that names a purged task and a dependent that its policy cancels or fails can deadlock
  with the purge, if the dependent sorts below the purged task. PostgreSQL then aborts one of them
  with `40P01`. A cancel of the same task has the same limit, and Workhorse keeps it for both
  (SM-1286, [Resolver lock order](#resolver-lock-order)).

`task_dependency.prerequisite_task_id` restricts deletion, so the purge sorts its tasks into two
sets (ADR 0101):

| Purged task                                                                                               | Action                                                   |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| An edge leads to a dependent outside the purge, unless the edge is released and the dependent is terminal | Stays. The purge cancels it.                             |
| A pending or released edge leads to a purged task that stays                                              | Stays. The purge cancels it.                             |
| Any other                                                                                                 | The purge deletes it, with its history and its bindings. |

1. The purge deletes every edge whose dependent or prerequisite it deletes, then the tasks.
   Before schema version 71, the delete of a prerequisite failed with `23001`, also when the same
   delete removed its dependent.
2. After the deletes, the purge calls `cancel_v1(task_id, NULL, 'queue purge')` for each task that
   stays. It cancels them in the order of their longest path to a dependent outside the purge,
   shortest first, and then in identity order. Thus each task is canceled after its dependents
   that stay.
3. The trigger on each canceled outcome resolves the dependents with the `canceled` state, as
   [Outcome trigger](#outcome-trigger) describes. Each dependent's `on_cancellation` policy thus
   decides its outcome, as for a cancel.
4. A canceled task keeps its history and its idempotency, debounce, and throttle bindings, as
   after a cancel. Retention removes it later.

The result `deleted_count` counts the deleted and the canceled tasks. The name predates ADR 0101,
and SM-1285 keeps it, because a rename needs a `purge_queue_v2`. No result field counts the canceled
tasks alone.

`queue_purge_request` stores:

- the request hash
- a safe preview
- a 12-character digest
- the character length
- actor, reason, and fingerprint
- the original `deleted_count`
- request time

An exact replay returns that count without deleting newer tasks. A material replay raises SQLSTATE
`P1006`, which `Admin` maps to `PurgeIdempotencyConflictError`.

Direct application SQL that deletes package-owned `task` rows is unsupported, because it can bypass
these guards.

#### `task_event` column types

The columns of `task_event`, with their PostgreSQL types and keys:

| Column        | Type          | Key         |
| ------------- | ------------- | ----------- |
| `occurred_at` | `timestamptz` | Primary key |
| `event_id`    | `uuid`        | Primary key |
| `task_id`     | `uuid`        | Foreign key |
| `attempt`     | `int`         |             |
| `event_type`  | `text`        |             |
| `details`     | `jsonb`       |             |

#### `attempt_history` column types

The columns of `attempt_history`, with their PostgreSQL types and keys:

| Column        | Type          | Key         |
| ------------- | ------------- | ----------- |
| `occurred_at` | `timestamptz` | Primary key |
| `attempt_id`  | `uuid`        | Primary key |
| `task_id`     | `uuid`        | Foreign key |
| `attempt`     | `int`         |             |
| `fence_token` | `bigint`      |             |
| `worker_id`   | `text`        |             |
| `outcome`     | `text`        |             |
| `started_at`  | `timestamptz` |             |
| `claimed_at`  | `timestamptz` |             |
| `finished_at` | `timestamptz` |             |
| `error`       | `jsonb`       |             |

### `task_stat_bucket`, `task_stat_bucket_hour`, `task_stat_bucket_day`, and `task_stat_state`

Rolling statistics serve operator reads expressed as time windows without scanning every retained
event and attempt. Their stored tiers bound dashboard query cost as retained history grows.

#### Tiers and measures

| Table                   | Grain                                                   |
| ----------------------- | ------------------------------------------------------- |
| `task_stat_bucket`      | One row per closed minute per `(queue_name, task_type)` |
| `task_stat_bucket_hour` | Complete hours derived from minute rows                 |
| `task_stat_bucket_day`  | Complete days derived from hour rows                    |

Measures are split by grain:

- `enqueued` and the `task_*` columns count tasks.
- The `attempt_*` columns count closed attempts.
- Each row carries the latest attempt error and a `wait_sketch` for first-claim queue latency.

#### Wait sketch

`wait_sketch` is a JSON object from logarithmic bin index to count.

| Function                               | Behavior                                                |
| -------------------------------------- | ------------------------------------------------------- |
| `stat_sketch_index_v1(value_ms)`       | `floor(ln(1 + value_ms) / ln(1.02))`                    |
| `stat_sketch_merge_v1(sketches)`       | Adds matching counts                                    |
| `stat_sketch_percentile_v1(sketch, q)` | Returns `1.02^(bin + 0.5) - 1` for the nearest-rank bin |

The midpoint estimate has approximately one percent relative error. It keeps zero and
sub-millisecond waits representable and merges without retaining samples.

#### Aggregation and rollup

`aggregate_stats_v1(from, to)` is the single definition of a minute bucket. For full-tier tasks, it
attributes a first-attempt wait to the first `claimed` event's minute. It joins that event to the
task's `enqueued` event.

`rollup_stats_v1` runs these steps:

1. It materializes complete minutes.
2. It derives complete hours, then complete days.
3. It advances `rolled_up_through`, `hourly_rolled_up_through`, and `daily_rolled_up_through` in
   `task_stat_state`.

#### Fast-tier inputs

The aggregation includes both queue tiers. Fast-tier inputs come from `fast_task_runtime` and
`fast_task_outcome`, including `enqueued_at`, retained `errors`, and the final attempt.

- When `record_attempts` is enabled, recorded `attempt_history` rows replace compact error entries.
  The final attempt is not counted twice.
- First-claim waits use the fast row's `claimed_at`, a retained first-attempt error entry, or a
  recorded first attempt.
- If the compact error list overflows, older unrecorded attempts and first claims can be absent from
  raw recomputation.

Every fast-tier fact happens at or after the row's `enqueued_at`. A live row's earlier attempts
closed at or before its `run_at`, because `fast_retry_v1` sets `run_at` to the close time plus the
delay and every other write sets it to the current time. Since migration 0061 (schema version 60),
the aggregation therefore materializes only these fast rows:

- a live row with `enqueued_at < p_to` whose `enqueued_at` or `claimed_at` is at or after `p_from`;
- a live row with `enqueued_at < p_to`, `attempt > 1`, and `run_at` at or after `p_from`;
- an outcome row with `finished_at >= p_from` and `enqueued_at < p_to`.

The aggregation does not materialize a fast-tier backlog that was enqueued before the window.

#### JIT

Since migration 0064 (schema version 63), `aggregate_stats_v1` disables JIT for itself with
`SET jit = off`. The setting holds whoever calls the function, including `rollup_stats_v1` and the
live tail of `stat_buckets_v1`.

The planner cannot estimate how few fast rows a window materializes. For a window that starts in
the past, it expects about a thousand times the rows the function reads. The plan's cost then
crosses `jit_above_cost`, and often `jit_optimize_above_cost` and `jit_inline_above_cost`. On
100,000 ready rows and 400,000 fast outcomes, a three-bucket catch-up pass took about 1 s with JIT
and 34 ms without.

PostgreSQL never inlines a function with a setting, so the statement of a caller plans the function
as a function scan. PostgreSQL plans the body on its own and caches that plan per session, as it
does for any SQL function that is not inlined.

#### UTC bin origin

Every bin anchors on `timestamp '2000-01-01' AT TIME ZONE 'UTC'`, a fixed instant. Bucket boundaries
are therefore UTC boundaries on every database, whatever its `TimeZone`.

`date_bin` takes an origin, and a bare `timestamptz '2000-01-01'` literal is not a fixed instant.
PostgreSQL resolves it in the session's `TimeZone`, at the offset in force on 2000-01-01 rather than
today. That would make boundaries follow the database's timezone and shift by an hour across a
daylight-saving transition.

The day tier therefore agrees with the history day partitions. Those pin UTC through
`date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`.

Minute bins are unaffected by any timezone in any case. Every offset PostgreSQL resolves for
2000-01-01 is a whole number of minutes.

#### Window reads

`stat_window_tier_v1(from, to)` requires a lower bound aligned to the tier:

- a minute-aligned lower bound for a window under 2 days
- an hour-aligned lower bound for a window of at least 2 days
- a day-aligned lower bound for a window of at least 90 days

`stat_buckets_v1(from, to)` selects that tier for complete periods. It then uses finer rows and
`aggregate_stats_v1` for the recent right edge. Every boundary bins on a fixed UTC origin and steps
fixed hours, so the session `TimeZone` cannot move it.

A window is correct immediately. A lagging rollup costs a longer raw tail rather than missing data.

#### Rewrites and cardinality

Each pass rewrites the last few closed minutes. A bucket is a pure function of the raw history in
its minute.

- If a transaction commits its history row after its own minute closed, the rewrite absorbs that
  row. The row is not lost.
- Running the pass twice converges rather than double counting.

The rewrite has a limit. A pass rewrites the `statistics_recompute_buckets` minutes (default 2)
before `rolled_up_through`. If a transaction commits its history row after the window of every
later pass has passed the row's minute, no pass reads that minute again. The statistics then never
count that row. The raw row stays: a task read includes it, and cold export includes a `task_event`
or `attempt_history` row. [Rolling statistics: Late commits](../rolling-statistics.md#late-commits)
states the limit for operators.

Cardinality is bounded per bucket. Workhorse folds pairs beyond the group limit into the `__other__`
task type within their own queue. Generated task types therefore cannot make statistics grow without
limit.

#### Retention interlock

The watermark is a retention interlock. Raw history is the only input from which Workhorse can
rebuild a bucket, so `retain_history_v1` clamps its event and attempt cutoffs to
`rolled_up_through`.

A stalled rollup holds history. It surfaces as growing retention lag and a rising
`QueueHealth.statistics.lagMs`. It never silently deletes the input to a window nobody has computed
yet.

Since migration 0096 (schema version 95), `retain_history_v1` judges completion with
`history_retention_complete_v1` against the policy cutoffs before the clamps. A pass that a clamp
holds back therefore records `incomplete` in `maintenance_run`. It does not set
`last_completed_local_date`, so the routine stays due and runs again on the next offer until the
hold ends. Health reads the due time of the pass from `last_started_at`, so a held pass that runs
again adds no due lag. The retention lag of the held rows stays visible.
`history_retained_before` still advances only after a complete pass, to the earlier clamped cutoff.

While cold export is enabled, `retain_history_v1` applies a second clamp per dataset to
`cold_export_dataset.exported_through`. The section
[`cold_export_policy`](#cold_export_policy-cold_export_dataset-and-cold_export_segment) describes
that clamp.

#### Bucket retention

Buckets are a sixth retained category with a retention ladder:

| Tier   | Retention                           |
| ------ | ----------------------------------- |
| Minute | At most two days                    |
| Hour   | At most ninety days                 |
| Day    | Follows `statistics_retention_days` |

- A shorter configured window shortens every tier.
- Each table deletes at most `statistics_rows_per_pass` rows per pass.
- Since migration 0096 (schema version 95), retention keeps the rows that the next pass can rebuild a
  coarser tier from. A minute row is deleted only before the earlier of `hourly_rolled_up_through`
  and the hour that holds `rolled_up_through` minus `statistics_recompute_buckets` minutes. An hour
  row is deleted only before the earlier of `daily_rolled_up_through` and the day that holds that
  hour. These are the `v_hour_from` and `v_day_from` bounds of the next pass. After a stop of more than two days, a catch-up pass writes minute rows older than their retention.
  The hour tier uses them only up to the last complete hour of the pass. The next pass uses the rest. In a normal
  pass these bounds are newer than the retention cutoffs, so the same rows are deleted.
- Statistics stay outside the `task_identity >= dependents` constraint, because a bucket summarizes
  tasks rather than attributing one.

#### Excluded dimensions

Worker and tag dimensions remain live-query dimensions. Worker identifiers and tag arrays have
data-controlled cardinality. Adding either to the rollup would remove the row bound that queue and
task type provide.

The tier benchmark uses sixty-four workers and three tags per task. It measures the decision without
multiplying aggregate rows.

#### Rollup cadence

Workers offer to run `run_maintenance_v1(p_now)` on their slow maintenance cadence. It calls
`rollup_stats_v1` before retention, so the same pass can reclaim the history it just summarized.

The real rollup cadence is `maintenance_policy.statistics_rollup_interval_ms`. It is one minute by
default, matching the bucket width.

- `rollup_stats_v1` reads it, along with `statistics_group_limit` and
  `statistics_recompute_buckets`. It returns without work until the interval elapses.
- Passes serialize on a transaction-scoped advisory lock, so every worker can run it.
- Setting the interval to 0 opts the whole fleet out. Windows stay fully derived, and history
  retention holds at the current watermark.
- `Queue.rollupStatistics({ force: true })` bypasses the cadence gate for an explicit operator pass,
  including while opted out.

[`rolling-statistics.md`](../rolling-statistics.md) gives the full reference.
[ADR 0019](../decisions/0019-derived-rolling-statistics.md) records the design tradeoffs.

### `cold_export_policy`, `cold_export_dataset`, and `cold_export_segment`

Cold export copies finalized history days out of PostgreSQL into an operator-owned store. It records
each copy so retention can wait for it
([ADR 0068](../decisions/0068-export-cold-history-behind-the-rollup-watermark.md)).

#### Tables

`cold_export_policy` is a singleton with one `enabled` flag, false on a clean install.

`cold_export_dataset` holds one row per exported dataset: `task_event`, `attempt_history`, or
`fast_task_outcome`. Each row has an exclusive UTC-day-aligned `exported_through` watermark. Since
migration 0096 (schema version 95), it also has two nullable columns for the
[snapshot frontier](#snapshot-frontier) of the next day: `frontier_day_end` (`timestamptz`) and
`frontier_xid` (`xid8`).

`cold_export_segment` is the ledger, with one row per `(dataset, segment_start)`:

| Column                       | Meaning                                |
| ---------------------------- | -------------------------------------- |
| `segment_end`                | Exactly 86,400 seconds after the start |
| `status`                     | `exporting` or `complete`              |
| `attempts`                   | Attempt fence                          |
| `exporter_id`                | 1 through 256 bytes                    |
| `lease_expires_at`           | Lease expiry                           |
| `object_key`, `manifest_key` | At most 1,024 bytes each               |
| `checksum_sha256`            | 64 hex characters                      |
| `byte_length`, `row_count`   | Object size and rows                   |
| `last_error`                 | Latest failure                         |
| `started_at`, `completed_at` | Segment timing                         |

- A complete row always carries `row_count`, `byte_length`, and `completed_at`.
- A row with rows always carries an object key and checksum.

#### UTC alignment constraints (migration 0052)

Since migration 0052, two constraints hold alignment:

- `cold_export_dataset_utc_midnight_check` holds `exported_through` at a UTC midnight.
- `cold_export_segment_utc_day_check` holds `segment_start` at a UTC midnight and a segment to
  exactly 86,400 seconds.

#### Migration 0052 locking

Migration 0052 takes its locks in this order:

1. It takes the `workhorse:maintenance:history-retention` and
   `workhorse:maintenance:terminal-storage` advisory transaction locks. `retain_history_v1` and
   `prune_terminal_storage_v1` try those locks and skip while they are held. They therefore cannot
   delete history on the old watermark while the migration repairs the ledger.
2. It locks the `cold_export_policy` row `FOR UPDATE`, as `set_cold_export_policy_v1` does first.
3. It takes `ACCESS EXCLUSIVE` on `cold_export_dataset` and `cold_export_segment` before it reads
   either.

No exporter can complete a damaged segment or claim the next one between the damage search and the
repair. An exporter waiting on a dataset row cannot deadlock with the later `ALTER TABLE`.

The repair fences the ledger only. It cannot cancel an object or manifest upload already in flight,
which would write the key of the corrected day with the old range. Therefore, before the upgrade,
stop every exporter and let its uploads drain. Leave `enabled` true so retention keeps waiting
for the export.

#### Migration 0052 repair

A dataset is damaged when it has a `complete` row off a UTC midnight or not 86,400 seconds long. For
each damaged dataset, the migration runs these steps:

1. It rewinds `exported_through` to the UTC midnight of the earliest such `segment_start`. A later
   misaligned segment could share that UTC date and its object key. The rewind never goes below
   `cold_export_oldest_history_day_internal_v1` for the dataset, nor above the watermark's own UTC
   midnight.
2. It moves the rewind past every `complete` row that starts at or after the earliest damaged day
   and whose `row_count` exceeds the rows its range now holds in the source relation. Retention
   removed part of that day, and exporting it again would overwrite a complete object with fewer
   rows. The target becomes the UTC midnight after the latest such `segment_end`, capped at the UTC
   midnight at or after the old watermark.
3. It warns, naming the days it cannot re-export, in any of these cases:
   - the oldest retained day is later than the earliest damaged day
   - the target moved past an under-count row
   - nothing is retained
4. A damaged `complete` row at a UTC midnight on or after the rewound watermark returns to
   `exporting`. It gets `segment_end` 86,400 seconds later and `attempts` incremented. The migration
   clears its exporter, lease, keys, checksum, counts, error and `completed_at`. A completion fenced
   by the old `attempts` therefore fails. A warning reports these per dataset.
5. The migration deletes every other row off a UTC midnight, or `complete` and not 86,400 seconds
   long. A warning per dataset gives the counts and the range. No claim recreates a deleted day
   below the rewound watermark.
6. The rewound watermark then steps over any `complete` row at it, as completion would.
7. Finally, the migration extends an `exporting` row at a UTC midnight to 86,400 seconds. It
   increments `attempts` and clears the lease.

History retention reads `exported_through`, so it holds the rewound days until the export copies
them again.

The migration rounds any other watermark down to its UTC midnight.

#### Policy functions

`set_cold_export_policy_v1(p_enabled, p_from)` turns export on or off and returns the status rows.

Enabling seeds each dataset without a watermark at one of these days:

- `cold_export_oldest_history_day_internal_v1`, the UTC day of the oldest retained partition lower
  bound or default-partition row
- the UTC day of `p_from`, when given
- the current UTC day, when the dataset is empty

Errors and re-enabling:

- A `p_from` that differs from an existing watermark raises `already started`.
- `p_from` with `p_enabled = false` raises.
- Re-enabling advances a watermark that fell below the oldest retained day. Retention deleted those
  days while export was off.

`get_cold_export_status_v1()` returns one row per dataset:

- `enabled`, `dataset`, `exported_through`, and `exportable_through`
- `complete_segments`
- the `exporting_segment_start` and `exporting_attempts` of a held or abandoned segment
- the newest `last_error`
- `updated_at`

#### Export gate

`cold_export_exportable_through_internal_v1(p_now)` is the gate. A day exports only after it closed
and the minute rollup passed it:

| Gate expression                                                                         |
| --------------------------------------------------------------------------------------- |
| `LEAST(date_bin('1 day', task_stat_state.rolled_up_through), date_trunc('day', p_now))` |

`exportable_through` in the status rows reports this gate only. A new day also waits for its
snapshot frontier.

#### Snapshot frontier

A history row gets its time when it is written, but other sessions see it only after its
transaction commits. A transaction that writes into a day and commits after the day ends adds a row
to a closed day. Since migration 0096 (schema version 95), `claim_cold_export_segment_v1` waits before it gives
out a new day. It waits until each transaction that can still write into the day has ended
([ADR 0121](../decisions/0121-export-a-cold-day-after-its-snapshot-frontier.md)):

1. The claim reads `clock_timestamp()` and then takes its transaction ID with
   `pg_current_xact_id()`. Each ID that PostgreSQL assigned before that reading is lower.
2. If no frontier exists for the next day, the claim records one. The reading must be at or after the
   end of the day plus `cold_export_frontier_margin_ms_v1()`, which is 60,000 ms. The transaction
   must also have had no ID before the claim. The claim writes the end of the day to
   `frontier_day_end` and its ID to `frontier_xid`.
3. The claim gives out the day only when `pg_snapshot_xmin(pg_current_snapshot())` is at or after
   `frontier_xid`. Each transaction with a lower ID, also a prepared transaction, has then ended.

The server clock decides when a frontier is recorded. `p_now` does not. A frontier stays valid for
its day, so a later claim, a re-enable, or a ledger repair keeps it. An ID that the transaction had
before the claim stops only the recording of a new frontier. The claim can still give out a day
whose frontier exists and has passed.
A stored frontier above the new ID of the claim cannot come from this server, for example after a
restore from a dump onto another server. The claim then records a new frontier.

A re-lease of an `exporting` segment whose lease lapsed passes the same frontier. Migration 0096
fences each segment that is `exporting` when it runs: it increments `attempts` and clears the lease.
A completion or failure from before the migration then raises `not held by attempt`, and the next
claim gives out the day again after its frontier. The fence cannot stop an object or manifest upload
already in flight, which can write an earlier read of the day over the newer object. Therefore,
before the upgrade, stop every exporter and let its uploads drain, as for migration 0052.

The margin covers the time between a history row's clock reading and its transaction ID. A history
column default reads the clock before PostgreSQL gives the inserting transaction its ID. In each Workhorse function, the transaction has an ID before it writes a history row. An
earlier write or row lock gives it one, or the function calls `pg_current_xact_id()` first. `send_signal_v1` and
`complete_human_wait_v1` do that when no wait row exists, and `record_batch_event_v1` does it before
its events.

The frontier has these limits:

- The export of a day starts at the earliest 60 s after the end of the day.
- A transaction in any database of the server that has a transaction ID delays the export of each
  day until it ends. A long write transaction, or a prepared transaction that nobody commits, holds
  the export.
- A history row written outside the Workhorse functions, in a transaction with no earlier write,
  can still be missed. That needs more than 60 s between the clock reading and the transaction ID. Only an external lock
  on a history partition or a stalled backend causes that.
- The frontier needs no privilege. `pg_stat_activity` would show the transaction start of another
  role only to a member of `pg_read_all_stats`.

#### Segment functions

`claim_cold_export_segment_v1(p_dataset, p_exporter_id, p_lease_ms, p_now)` returns nothing in these
cases:

- export is off
- another exporter holds an unexpired lease
- the next day ends after the gate
- the day to give out has no [snapshot frontier](#snapshot-frontier) yet, or a transaction older
  than its frontier is still open. This applies to a new day and to a re-lease.

Otherwise it first re-leases an `exporting` row whose lease lapsed, and increments `attempts`. If no
such row exists, it opens the day at `exported_through`. The day ends a fixed `interval '24 hours'`
later, so a session `TimeZone` with daylight saving cannot make a segment 23 or 25 hours long. The
lease is 1,000 through 86,400,000 ms.

The read function returns `(occurred_at, row_id, record)` pages:

| Read function signature                                                                       |
| --------------------------------------------------------------------------------------------- |
| `read_cold_export_rows_v1(p_dataset, p_from, p_to, p_after_occurred_at, p_after_id, p_limit)` |

- Pages hold 1 through 100,000 rows in `(occurred_at, id)` order.
- `record` is the `to_jsonb` of the row.
- For `fast_task_outcome`, the pair is `(finished_at, task_id)`. The oldest retained day is the UTC
  day of `min(finished_at)`.

The completion function marks a segment complete:

| Completion function signature                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `complete_cold_export_segment_v1(p_dataset, p_segment_start, p_attempts, p_object_key, p_manifest_key, p_checksum_sha256, p_byte_length, p_row_count)` |

- It raises `not held by attempt` unless the row is `exporting` at exactly `p_attempts`.
- It marks the row complete and advances `exported_through` across every contiguous complete day.
- It returns the new watermark.

`fail_cold_export_segment_v1(p_dataset, p_segment_start, p_attempts, p_error)` clears the lease and
stores the error under the same fence.

#### Retention clamp

While `cold_export_policy.enabled` is true, `retain_history_v1` clamps `v_event_before` and
`v_attempt_before` to the matching `exported_through` after the rollup clamp.
`prune_terminal_tasks_v1` clamps its fast-tier cutoff to the `fast_task_outcome` watermark the same
way ([Fast retention and cold export](fast-tier.md#fast-retention-and-cold-export)).

- If a dataset row is unexpectedly missing, the clamp goes to the statistics epoch,
  `2000-01-01 UTC`. Then retention deletes nothing.
- If export is off, retention skips the clamp entirely. Every other retention rule stays the same.

#### Exporter contract

No exporter ships in this release. The four segment functions are the contract any exporter follows
([ADR 0068](../decisions/0068-export-cold-history-behind-the-rollup-watermark.md)). An exporter runs
these steps:

1. It claims one day of one dataset. It calls the claim in a transaction of its own. If the claim
   returns nothing, it calls it again later.
2. It reads the day in `read_cold_export_rows_v1` pages of 1 through 100,000 rows. It reads all pages
   of the day in one `REPEATABLE READ` transaction that starts after the claim, so each page reads
   the same snapshot.
3. It writes one JSON-lines object per day, named as shown below.
4. It writes a `.manifest.json` beside the object. The manifest carries the row count, byte length,
   and hex SHA-256 of the object as stored.
5. It completes the segment with those values.

| Object key pattern                                                         |
| -------------------------------------------------------------------------- |
| `<prefix>/<dataset>/<YYYY>/<MM>/<DD>/<dataset>-<YYYY>-<MM>-<DD>.ndjson.gz` |

An empty day completes with a null object key and a manifest only.

`Queue.setColdExportPolicy()` and `Queue.getColdExportStatus()` wrap the two policy functions. They
emit the `workhorse.cold_export_policy.synchronized` log event.

Enabling export with no exporter running holds event and attempt retention at the seeded watermark
indefinitely.

### `queue_control` and `queue_purge_request`

#### `queue_control`

`queue_control` stores one row per managed queue.

The audited `set_queue_paused_v1` writes `paused`, `updated_by`, `reason`, `request_id_preview`,
`request_id_digest`, `request_id_length`, and `updated_at`.

| Field      | Accepted range             |
| ---------- | -------------------------- |
| Actor      | 1 through 200 characters   |
| Reason     | 1 through 2,000 characters |
| Request ID | 1 through 512 UTF-8 bytes  |

PostgreSQL never stores the raw request ID. It stores a safe preview, the first 12 hexadecimal hash
characters, and the character length.

`set_queue_tier_v1` and `set_queue_history_v1` write the `tier`, `record_attempts`, and
`record_claims` columns described in [Fast tier](fast-tier.md#fast-tier).

`set_queue_retry_policy_v1` writes `default_retry_policy`, `default_retry_policy_updated_by`,
`default_retry_policy_reason`, and `default_retry_policy_updated_at`, as
[Queue default retry policy](#queue-default-retry-policy) describes. It does not change `paused`,
`updated_by`, `reason`, `updated_at`, or the request ID columns. Thus the setter keeps the shared
attribution that the last pause, resume, or tier change wrote. The other writers do not keep it:
`set_queue_tier_v1` writes its own actor, reason, and time to `updated_by`, `reason`, and
`updated_at`, and `set_queue_history_v1` writes `updated_at`.

#### `queue_purge_request`

`queue_purge_request` is the idempotency and audit record for the four-argument `purge_queue_v1`.

- One request hash owns one queue, actor, and reason fingerprint.
- An exact replay returns `deleted_count` from the first execution.
- Actor, reason, and request ID use the same limits as queue pause.
- A material replay raises `P1006` before it deletes anything.
- Since migration 0066, the purge counts each deleted member task of a task group as `canceled` in
  the same transaction ([Purge](task-groups.md#purge)).
- Since migration 0072, `deleted_count` also counts the tasks that the purge cancels, because a
  dependent outside the purge still waits for them ([Queue purge](#queue-purge)).

### `worker_registry`

This table stores one row per registered worker. Its key is the generated `worker_id` that leases
and attempt history use. Migration 0122 adds `worker_name`, an optional display label of 1 through
256 UTF-8 bytes. It adds no index. `register_worker_v2` checks the label before it locks the ID.
`register_worker_v1` calls it with a null name, also on update. The name never enters a pause
tombstone. The SDKs do not support overlapping use of one worker ID.

#### Purpose

Process-local memory cannot answer "which workers exist" after an operator deploys workers
independently of the web tier. The relation lets an operator surface report and control a fleet it
does not host.

The claim path never reads it, and it holds one row per worker. It therefore cannot affect dispatch
cost. Producers never register, so it is worker evidence and not a process inventory.

#### Columns

- `queue_names` stores the ordered, non-empty set of queues the worker claims. Since migration 0115
  (schema version 114), `register_worker_v1` raises `queue name must contain at most 256 UTF-8
  bytes` for each longer name, the first name or another one (ADR 0133). Each SDK worker refuses
  such a name when the application creates the worker.
- `queue_name` mirrors the first member for readers that show one queue.
- `schedule_namespaces` stores the ordered set that the worker offers to `fire_due_schedules_v2`.

#### Registration

`register_worker_v2` is a single round trip. It publishes these values, then returns the
PostgreSQL-owned `paused` flag:

- `queue_names`, `schedule_namespaces`, `concurrency`, and `lease_ms`
- `heartbeat_ms`, `poll_ms`, `maintenance_interval_ms`, and `maintenance_routine_poll_ms`
- `registry_interval_ms`, `active_slots`, and `draining`
- `client_protocol_version`, `sdk_language`, and `sdk_version`

| SDK        | Refresh interval option            | Opt-out                           |
| ---------- | ---------------------------------- | --------------------------------- |
| TypeScript | `WorkerOptions.registryIntervalMs` | `0`                               |
| Python     | `registry_interval_ms`             | `0`                               |
| Go         | `WorkerOptions.RegistryInterval`   | `WorkerOptions.DisableRegistry`   |
| Rust       | `WorkerOptions::registry_interval` | `WorkerOptions::disable_registry` |
| Ruby       | `registry_interval:`               | `disable_registry: true`          |
| .NET       | `WorkerOptions.RegistryInterval`   | `WorkerOptions.DisableRegistry`   |

Each interval defaults to 5 seconds. The dashboard shows the reported process values read-only,
because changing them requires a deployment.

#### Client identity

`client_protocol_version`, `sdk_language`, and `sdk_version` record what the registering process is.

- All three are nullable. A caller can call the SQL protocol directly. A client that reports nothing
  is a fact to record rather than a caller to reject.
- Each SDK stamps its own values, and no caller supplies them. TypeScript reports `typescript`,
  Python reports `python`, Go reports `go`, Rust reports `rust`, Ruby reports `ruby`, and .NET
  reports `csharp`, each with its published package version.
- `sdk_language` holds 1 through 40 characters, and `sdk_version` holds 1 through 64.
- `client_protocol_version` is 1 or greater.
- A refresh overwrites all three rather than merging. A downgraded worker therefore stops claiming a
  build it no longer runs.

`worker_client_protocols_v1()` returns one row per distinct `client_protocol_version`, with the NULL
group last. It counts only workers whose `last_heartbeat_at` falls within their own `lease_ms`.
`workhorse schema status --json` reports it as `fleet`.

`workhorse schema contract` names the workers themselves through the `live_workers_on_protocols`
catalogue statement ([ADR
0057](../decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).
That statement selects registry rows that meet both conditions:

- `client_protocol_version` is null or falls in the step's retiring set
- `last_heartbeat_at` is inside `lease_ms`

#### Pause ownership

Ownership is deliberately split. A worker must not write `paused`. An operator must not write the
runtime columns.

The five-argument `set_worker_paused_v1` validates its audit fields:

| Field           | Accepted range             |
| --------------- | -------------------------- |
| `paused_by`     | 1 through 200 characters   |
| `paused_reason` | 1 through 2,000 characters |
| Request ID      | 1 through 512 UTF-8 bytes  |

It delegates the registry update to `set_worker_paused_internal_v1`. It then stores
`paused_request_id_preview`, `paused_request_id_digest`, and `paused_request_id_length`. It returns
no rows for an unregistered worker.

#### Pause scope

The flag is scoped to a process incarnation. Each worker lifecycle start announces a fresh
`instance_id`. `register_worker_v2` keeps the pause and request evidence only while that instance
keeps refreshing. A refresh after maintenance pruned the row of the instance also keeps them
([Pause after a prune](#pause-after-a-prune)). A new instance of the same worker id clears them. A TypeScript `Worker` announces a
new instance at each `run()`, and `runOnce()` keeps the instance of the last run. The other SDKs
announce a new instance at each run and each one-shot run.

Without that column, PostgreSQL could not tell a routine heartbeat from a restart. The flag would
then be either indefinitely sticky or cleared by the next heartbeat of the worker itself. For a
durable "stop this work", use queue pause.

#### Pause behavior

Pause is cooperative in exactly the same way as cancellation. The worker stops claiming at its next
refresh, and a handler already executing runs to completion.

- TypeScript and Python keep local pause separate. A local `Worker.resume()` therefore cannot clear
  a still-effective operator pause.
- Attribution is not authorization. Callers enforce their own permission checks.
- Registration failures are non-fatal. Each worker keeps its last remote-pause value until another
  refresh succeeds.

#### Deregistration and pruning

- Graceful shutdown calls `deregister_worker_v2` with the worker ID and the `instance_id` of the run
  that stops. It deletes the row only while the row still names that instance, and it returns
  whether it deleted a row. A late deregistration of an ended run thus cannot delete the row, or the
  pause state, of a later run of the same worker ID.
- `deregister_worker_v1` deletes the row by worker ID only. It stays unchanged for released SDKs. A
  late `deregister_worker_v1` call can still delete the row of a later run.
- A killed worker stops refreshing. Its status shows as offline after its registration becomes
  stale.
- `run_maintenance_v1` calls the bounded `prune_worker_registry_v1` with a one-minute maximum age.
- `Queue.pruneWorkerRegistry` accepts an explicit window for operator calls.
- `prune_worker_registry_v1` removes a row only after the longest of three ages: the requested
  window, one minute, and three of the row's own `registry_interval_ms`. Thus a worker with a long
  registration interval is not pruned between two healthy refreshes. Since migration 0082, which
  produces schema version 81, the function applies the third age.
- The function returns the number of registry rows that it removed.

#### Pause after a prune

A live instance can stop refreshing for a short time, for example during a network partition or a
PostgreSQL failover. Maintenance can then prune its row. Before migration 0082, the next
registration of that instance inserted a new row with `paused = false`, so the operator pause ended
without an operator action.

Since migration 0082, `prune_worker_registry_v1` copies the pause of each pruned paused row into
`workhorse.worker_pause_tombstone`, in the same statement as the delete. That table holds at most
one kept pause for each `worker_id`:

| Column                       | Meaning                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `worker_id`                  | Primary key                                                                   |
| `instance_id`                | The instance whose pause is kept                                              |
| `paused_by`, `paused_reason` | The attribution of the pause                                                  |
| `paused_request_id_*`        | The request ID evidence of the pause                                          |
| `paused_at`                  | When the operator paused the instance                                         |
| `pruned_at`                  | When maintenance pruned the row                                               |
| `expires_at`                 | `pruned_at` plus one day or three `registry_interval_ms`, whichever is longer |

These events end a kept pause:

1. `register_worker_v2` removes the kept pause of its `worker_id` after its upsert. If the kept
   pause names the same `instance_id` and has not expired, the function restores `paused = true`
   and the attribution, and returns `true`. A different instance starts running.
2. `set_worker_paused_internal_v1` with `p_paused = false` removes the kept pause. It still returns
   no rows when no registry row exists.
3. `deregister_worker_v2` removes the kept pause of its `instance_id`. `deregister_worker_v1`
   removes the kept pause of its `worker_id`.
4. `prune_worker_registry_v1` removes each kept pause whose `expires_at` has passed. It finds them
   through `worker_pause_tombstone_expires_idx`. Before migration 0089, a `CASE` condition hid the
   expiry comparison from the planner, so each prune read the whole table (SM-1866).

`register_worker_v2`, `set_worker_paused_internal_v1`, and both deregistration functions take the
transaction advisory lock `hashtextextended('workhorse:worker-registry:' || worker_id, 0)` before
they write. Thus a resume waits for a registration that restores a kept pause, and then ends it.
`prune_worker_registry_v1` only tries that lock for each stale row and each expired kept pause. It
skips a locked worker ID, so it cannot deadlock, and a later prune removes the row. [ADR 0108](../decisions/0108-keep-an-operator-pause-after-a-registry-prune.md)
records this decision.

Reported slot use is therefore eventually consistent with the worker's real event loop. Read it as
an operational indicator rather than a synchronous cross-process read.

### `maintenance_policy` and `maintenance_state`

#### Policy columns

The singleton maintenance policy stores these values:

| Column                              | Accepted values                | Clean install          |
| ----------------------------------- | ------------------------------ | ---------------------- |
| `timezone`                          | One validated IANA time zone   | UTC                    |
| `partition_preparation_interval_ms` | 60,000 through 604,800,000     | six hours              |
| `terminal_cleanup_interval_ms`      | 1,000 through 86,400,000       | five minutes           |
| `history_retention_local_time`      | Second precision               | 03:00                  |
| `statistics_rollup_interval_ms`     | 0, or 1,000 through 86,400,000 | 60,000 ms (one minute) |
| `statistics_group_limit`            | 1 through 10,000               | 200 groups             |
| `statistics_recompute_buckets`      | 0 through 1,440                | 2 recompute buckets    |

Matching `application_*` columns and `operator_overrides` use the same ownership model as retention
policy.

#### Updating the policy

- `sync_maintenance_policy_v1` seeds unoverridden effective values. It accepts `p_force` to clear
  all overrides.
- `override_maintenance_policy_v1` changes selected effective values.
- `revert_maintenance_policy_v1` restores selected application defaults.

A timezone or local-time change clears `maintenance_state.last_completed_local_date`. The new
boundary can therefore run on the current local date.

#### State

Maintenance state stores `last_started_at` and `last_completed_at` for `tick`, `history_partitions`,
`history_retention`, and `terminal_storage`. It also stores the history-retention watermark.

`maintenance_state.terminal_prune_dependency_starved` records whether the last
`prune_terminal_tasks_v1` call deleted nothing while a dependency edge kept a prerequisite among the
identities past each cutoff that its full-tier batch examined. The probe skips identities that
another transaction locks. A call that gave the full tier no share leaves the flag unchanged.

`terminal_prune_position` holds one row for each terminal cleanup tier, `full` or `fast`. Its
`finished_at` and `task_id` are the main position: the next batch of the main walk continues after
it. `quiet_finished_at` and `quiet_task_id` mark where the current run of batches that deleted
nothing began. When such a batch comes round to that point again, it removes the main position. A
null main position means the oldest row past the cutoffs. `sweep_finished_at` and `sweep_task_id`
are the position of the sweep walk, and `sweep_next` makes the next batch of the tier use it.

A batch reads one slice of `task_outcome_retention_idx` or `fast_task_outcome_retention_idx`:
`terminal_prune_slice_rows_internal_v1(p_limit)` rows, four times the limit, at least 1,000 and at
most 100,000. The main walk reads after the main position. If fewer rows follow, the slice continues
from the oldest row up to the position. A batch of the main walk that locks its limit stores its
last locked row, and one that examines a whole slice stores the end of the slice. One whose slice
held every row past the cutoffs removes both positions. While a main position exists, every second
batch of the tier uses the sweep walk instead. The sweep walk reads after the sweep position and
stops at the main position. When it reaches the main position, it starts again from the oldest
row. `prune_terminal_tasks_v1` holds the `terminal_storage` row of `maintenance_state` for
update, so one batch at a time writes the table. A test reset truncates it, which restores the
start ([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)).

Migration 0104 (schema version 103) adds two retention tables:

| Table                           | Columns                                                                                                                                                          | Writers                                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `terminal_hold_end`             | `entry_id` (identity primary key), `task_id`, `tier` (`full` or `fast`), `held_until`                                                                            | `record_terminal_hold_ends_internal_v1` inserts; the full and fast cleanup batches delete          |
| `terminal_retention_walk_start` | `walk` (`identity` or `outcome`, primary key), `anchor_at`, `task_id`, `valid_until`, `identity_window`, `outcome_window`, `occurrence_window`, `history_before` | `queue_health_v1`, at read committed in a writable transaction that gets its advisory lock at once |

`terminal_hold_end` keeps the end of a hold that `task_outcome.held_until` cannot take: the end of a
fast-tier task, and the end of a full-tier task whose outcome another transaction locked. It has no
unique key on `task_id` and no foreign key, so an insert takes no row lock. The index
`terminal_hold_end_task_idx` on `(task_id, held_until)` serves health, the insert test, and the
deletes of a batch. A row stays until the batch that deletes its task deletes it too.
How `terminal_hold_end` grows, and what reports it:

- A row exists only for a task that has a `task_outcome` or `fast_task_outcome` row, because
  `record_terminal_hold_ends_internal_v1` writes nothing for a task with no outcome. A full-tier row
  comes only from an enqueue or a purge that removed a reference while another transaction locked
  the outcome. A maintenance statement that meets a locked outcome keeps its reference and writes no
  row, so a blocked retry adds none. A fast-tier row comes from a statement that removed a
  reference. Each such statement removes its reference, so it writes at most one row for each
  reference of the task, and it inserts no row when a row of the same task already keeps that end
  or a later one.
- Thus the table grows with the finished tasks that cleanup has not deleted yet, as `task_outcome`
  and `fast_task_outcome` do. It has no bound of its own while terminal cleanup does not run.
- While cleanup does not run, `terminal-cleanup-stalled` reports it, and `retention-lag` reports the
  rows past their windows. `queue_health_v1` lists the size and the row count of
  `terminal_hold_end` in `observations.relations`, as for each table of the schema.

Which statements remove its rows:

| Statement that deletes a task or an outcome         | Its `terminal_hold_end` rows                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| `prune_full_terminal_tasks_internal_v1`             | Deletes the rows of each task that it deletes, in the same statement      |
| `prune_fast_terminal_tasks_internal_v1`             | Deletes the rows of each task that it deletes, in the same statement      |
| `purge_queue_internal_v1`, both of its task deletes | No rows: it deletes pending tasks only, and a pending task has no outcome |

No other statement deletes a `task` row. An outcome goes only with its task, through the foreign key.
A row can stay behind its task in one case only: a statement inserts it for a task that another
transaction deletes at the same time. Both batches keep a task while the reference that the
statement removes still exists, so the batch that deletes the task sees the row. No statement sweeps
a row whose task is gone.

`terminal_retention_walk_start` stores where each health walk can start. A missing row means the
oldest row. A test reset truncates both tables
([Lifecycle](lifecycle.md#retention-health)).

Two more columns belong to `terminal_storage` alone:

- `terminal_prune_fast_first` names the tier that goes first in the next `prune_terminal_tasks_v1`
  call. Each call flips it.
- Workhorse sets `terminal_cleanup_backlog_since` while terminal storage passes end with a full
  batch. It holds the start of the first such pass. A successful pass without a backlog clears it.

`lease_recovery_started_at` belongs to `tick` alone. It records the start of the last tick whose
expired-lease scan completed, as [Tick](lifecycle.md#maintenance-cadence) describes. A scan is
complete when it returns fewer rows than its share of the recovery limit. Since migration 0084, a
scan that fills its share does not change the column, so the next tick scans again.

Workers poll all four database-scheduled routines, including the statistics rollup, on the
maintenance interval of their SDK. PostgreSQL does the global due check and advisory-lock
coordination.

#### Maintenance time

`run_maintenance_v1`, `prepare_history_partitions_v1`, `rollup_stats_v1`, `retain_history_v1`, and
`prune_terminal_storage_v1` take a `p_now` argument. It sets the due checks, `last_started_at`,
`last_completed_at`, `last_completed_local_date`, and the retention cutoffs. These values are shared
by all workers, so the database clock chooses them. A host clock that is fast or slow cannot move a
due time forward or delete history before its retention age.

- Each SDK worker binds the text `now` to `p_now`. PostgreSQL resolves it to the start time of the
  statement's transaction. The worker sends the call as one autocommit statement, so that time is
  the database time of the call.
- The Python asyncpg driver binds only a `datetime` to a `timestamptz` parameter. Thus that driver
  first runs the internal `database_time` statement, `SELECT clock_timestamp() AS now`, and binds
  the result. This adds one round trip to each routine pass.
- The TypeScript `Queue` maintenance methods also bind `now` when the caller gives no `now`.
- An explicit `now` is a seam for tests and for operator repairs at a fixed time. Workers never send
  one.
- Do not call maintenance inside a longer transaction. There, `now` is the start time of that
  transaction, which can be old. This also applies to a TypeScript worker on a `Queue` that a caller
  binds to one connection inside an open transaction.
- A NULL or infinite `p_now` raises `maintenance time is required`.

#### Run history

`maintenance_run` retains the newest 50 recorded executions for each of those four routines. Each
row stores:

- its UUIDv7 `run_id`
- start and completion instants
- a `succeeded`, `failed`, or `incomplete` outcome
- total affected rows
- the ordered JSON phase results

The `record_maintenance_run_internal_v1` insert prunes older rows for the same routine in the
caller's transaction.

- Slow routines record every eligible execution.
- `tick_v1` records failed runs immediately, even if only the [delivery of a child cancellation request](#cancellation-and-errors) failed.
  It samples successful ticks that report affected rows at most once per minute.

Neither an idle nor a continuously busy one-second cadence therefore creates unbounded write churn.

### Declarative schedules

Scheduling metadata and occurrence evaluation live in the target database.

#### `schedule_definition`

`schedule_definition` is the desired-state record of the target database for one deployment
namespace.
It stores validated cron text, a typed Workhorse task definition, and a monotonically increasing
revision, never arbitrary SQL.

- `configured_enabled` stores deployment intent.
- `paused`, `paused_by`, `paused_reason`, and `paused_at` store the durable operator override and
  attribution.
- Synchronization updates `configured_enabled` without changing those pause columns.
- A removed definition gets `configured_enabled = false`. Workhorse does not delete its row.
  Occurrence history and a pause then remain attributable when a deployment later re-adds the
  definition.

##### Column types

The columns of `schedule_definition`, with their PostgreSQL types and keys:

| Column                 | Type          | Key         |
| ---------------------- | ------------- | ----------- |
| `namespace`            | `text`        | Primary key |
| `schedule_name`        | `text`        | Primary key |
| `cron_expression`      | `text`        |             |
| `queue_name`           | `text`        |             |
| `concurrency_key`      | `text`        |             |
| `task_type`            | `text`        |             |
| `payload`              | `jsonb`       |             |
| `contract_version`     | `text`        |             |
| `payload_max_bytes`    | `int`         |             |
| `result_max_bytes`     | `int`         |             |
| `payload_redact_keys`  | `text[]`      |             |
| `result_redact_keys`   | `text[]`      |             |
| `retry_policy`         | `jsonb`       |             |
| `configured_enabled`   | `boolean`     |             |
| `paused`               | `boolean`     |             |
| `paused_by`            | `text`        |             |
| `paused_reason`        | `text`        |             |
| `paused_at`            | `timestamptz` |             |
| `last_skipped_at`      | `timestamptz` |             |
| `last_skipped_count`   | `int`         |             |
| `last_skipped_through` | `timestamptz` |             |
| `last_error_at`        | `timestamptz` |             |
| `last_error_code`      | `text`        |             |
| `last_error_message`   | `text`        |             |

#### Catch-up position

`catchup_policy` is `skip`, `latest`, or `all` and defaults to `skip`.

`last_evaluated_at` is the durable schedule position. It remains independent of occurrence
retention. It advances without a revision change during evaluation.

`set_schedule_paused_v1` moves that position to the resume time for `skip`. `latest` and `all`
retain their prior position.

#### Skip record

A `skip` pass skips the occurrences older than the supported delay
([Firing due schedules](#firing-due-schedules)). If it skips one or more, it records the skip on the
definition row in the same update that advances `last_evaluated_at`:

- `last_skipped_at` is the `now` of the pass.
- `last_skipped_count` is the number of skipped occurrences, from 1 through 10,000. The pass stops
  the count at 10,000, so 10,000 means 10,000 or more.
- `last_skipped_through` is the newest skipped occurrence.

The three columns are null until the first skip. `fire_due_schedules_v2` is the only writer, and it
writes the three columns together. A later skip replaces them. A pass that skips nothing leaves them unchanged. Synchronization and
`set_schedule_paused_v1` do not change them. A pass that defers before its first occurrence writes
no row ([Busy occurrences](#busy-occurrences)), so the next pass records the same skip.

#### Error record

Since schema version 94, a pass records the last error of a definition on its row
([Failed definitions](#failed-definitions)):

- `last_error_at` is the `now` of the pass that failed.
- `last_error_code` is the SQLSTATE of the error.
- `last_error_message` is the error message, cut to its first 1,000 characters.

The three columns are null until the first failure. `fire_due_schedules_v2` is the only writer, and
it writes the three columns together. Each later failure replaces them. A later pass that moves
`last_evaluated_at` sets them to null in the same update. A pass that defers before its first
occurrence leaves them unchanged. The error write runs outside the subtransaction and skips a row
that another transaction locks, for example a manual `fire_schedule_v1` call. A lock timeout of the
fire on that row thus does not fail the pass, and a later pass records the error.
Synchronization and `set_schedule_paused_v1` do not change them,
so a disabled or paused definition keeps its last error.

#### Synchronization

`sync_schedule_definitions_v2` delegates definition reconciliation to the internal helper
`sync_schedule_definitions_internal_v1`.

- It validates and stores `catchup_policy`.
- It validates each task definition. `priority` is an integer from -100 through 100 and defaults to 0.
  `maxAttempts` is 1 through 100 and defaults to 25. `concurrencyKey` is 1 through 256 UTF-8 bytes.
  Each SDK sends 25 for an explicit `maxAttempts` of 0.
- Since schema version 94, it refuses an enabled definition with a `concurrencyKey` when the
  `queue_control` row of its queue has the fast tier. The refusal is the SQLSTATE `P1007` error
  that the enqueue gives, `fast-tier queue <queue> does not support concurrency keys`. A
  concurrency key is the only fast-tier feature that a definition can carry. A disabled definition
  never fires, so the synchronization accepts it. A tier change after the synchronization makes
  each fire fail, and the pass records the error ([Failed definitions](#failed-definitions)).
- It updates `last_evaluated_at` when an evaluation boundary changes.
- Any definition change increments the schedule revision once.

`fire_schedule_v1` copies task metadata into the occurrence task. A later deployment therefore
cannot reinterpret an already-synchronized definition with a different current contract.

#### `schedule_occurrence`

`schedule_occurrence` provides one durable key per `(namespace, schedule_name, occurrence_at)`
second. `fire_schedule_v1` inserts that key and enqueues through `enqueue_v1` in one transaction.

A repeated fire for the same second returns null. Only the call that creates the task reports a
fire.

##### Column types

The columns of `schedule_occurrence`, with their PostgreSQL types and keys:

| Column          | Type          | Key         |
| --------------- | ------------- | ----------- |
| `namespace`     | `text`        | Primary key |
| `schedule_name` | `text`        | Primary key |
| `occurrence_at` | `timestamptz` | Primary key |
| `task_id`       | `uuid`        | Unique      |

#### Cron evaluation

`cron_occurrences_v1(expression, last_occurrence_at, now, limit, timezone)` is `IMMUTABLE` and
`PARALLEL SAFE`. It implements the five- or six-field dialect in `protocol/v1/cron.md`, including:

- lists, ranges, steps, and names
- `?`, `L`, `<DOW>L`, and `<DOW>#<ordinal>`
- the fixed macro set
- `H` expansion

Time behavior and bounds:

- If both day fields are wildcards, `*` or a lone `?`, each day matches. A lone `?` adds no day
  value. Thus, before schema version 94, `0 12 * * ?` matched no day, and the synchronization
  refused it at the 128-year horizon.
- It advances a nonexistent wall time across a daylight-saving gap.
- It selects the first instant in a fold. Thus an interval expression, such as `*/5 * * * *` or
  `0 * * * *`, fires in the first pass of a repeated local hour and fires nothing in the second
  pass. In `America/New_York` on 2027-11-07, `0 * * * *` fires at `05:00Z` (01:00 EDT) and next at
  `07:00Z` (02:00 EST). The local hour from 01:00 EST to 01:59 EST gets no occurrence. A
  definition in `UTC` has no repeated hour.
- If several wall-clock fields normalize to one instant, it returns that instant once.
- Without `last_occurrence_at`, it returns the greatest instant at or before `now`. A wall-clock
  time in a gap resolves with the offset before the gap, so it can get a later instant than a later
  wall-clock time. In `Australia/Lord_Howe` on 2026-10-04, 02:20 resolves to `15:50Z` and 02:40
  resolves to `15:40Z`, so at `17:00Z` the result is `15:50Z`. Before schema version 115, the
  result was the first match in reverse wall-clock order, `15:40Z`.
- With `last_occurrence_at`, it returns the instants in wall-clock order.
- It searches at most 128 years and accepts limits from 1 through 10,000.

Evaluation cost:

- It reads the UTC offsets of the zone at 8-hour steps. The lower probes cover the 32 hours on
  each side of `last_occurrence_at` and stop at `now`. The upper probes cover the 64 hours before
  `now`.
- The smallest and largest of these offsets bound the wall-clock times whose instants can fall in
  the window. It resolves only the matching wall-clock times inside these bounds.
- A window of a few seconds thus resolves a few wall-clock times, not the 86,400 seconds of a day.
  A window across a daylight-saving gap also resolves the wall-clock times of the gap.
- Without a position, it walks back in wall-clock order from the upper bound. After a match, it
  continues down to the lower bound that a position at that match gives, and each later match
  raises that bound. Far from a transition, the bound is the wall-clock time of the match, so the
  walk stops after the match. Within 32 hours of an offset change, the walk can also resolve the
  wall-clock times of the change below the match: up to 3,600 more for an every-second schedule
  and a change of one hour.
- With a durable position, it stops when the candidates outside a gap reach the limit. It then
  keeps the first wall-clock position of each instant with one `GROUP BY`. Thus duplicate removal
  is not quadratic, and the result keeps the wall-clock order.
- It reports the number of resolved wall-clock times with `RAISE DEBUG`, as
  `cron_occurrences_v1 resolved <count> wall-clock times`.
- The bounds assume three limits of the time zone data. Each UTC offset stays in effect for at
  least 8 hours. Each offset is less than 16 hours from UTC. Each gap is shorter than 32 hours.

`protocol/v1/cron-occurrences.json` fixes the inputs and expected UTC instants.

#### Firing due schedules

`fire_due_schedules_v2(namespaces, now, catchup_limit, evaluation_window_ms)` runs in one database
round trip:

1. It tries the lock of each offered namespace that has an enabled, unpaused definition
   ([Namespace locking](#namespace-locking)).
2. In the namespaces it holds, it lists definitions whose `configured_enabled` is true and `paused`
   is false.
3. It reads the newest occurrence of each definition: one row through
   `schedule_occurrence_time_idx`. The evaluation starts after the later of that occurrence and
   `last_evaluated_at`.
4. It calls `cron_occurrences_v1`.
5. It delegates selected results to revision-fenced `fire_schedule_v1`.

| Policy   | Selected occurrences                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skip`   | Occurrences after the durable position that are not older than `now - supported delay`, up to the limit; advances only through the bounded result at the limit |
| `latest` | The newest occurrence after the durable position                                                                                                               |
| `all`    | Ordered occurrences after the durable position; advances only through the bounded result at the limit                                                          |

The worker supplies its `maintenanceIntervalMs`, `maintenance_interval_ms`, or
`MaintenanceInterval` as the evaluation window.

The supported delay is `GREATEST(60 seconds, 2 × evaluation_window_ms)`. It is the longest gap
between two passes after which `skip` still fires every occurrence. A worker waits one maintenance
interval after its pass ends, so the gap between two passes is always longer than one interval. A
gap inside the supported delay is a normal delay, and the pass fires every occurrence in it, up to
the catch-up limit. A
longer gap is an outage. The pass fires only the occurrences inside the supported delay and records
the older ones as a skip ([Skip record](#skip-record)). The count of skipped occurrences stops at
10,000, so the work of a pass after a long outage stays bounded.

Schema version 82 introduced the supported delay. Before it, `skip` fired only occurrences newer
than `now - evaluation_window_ms`, so a pass that started late could lose an occurrence without a
record.

A null `now` means `clock_timestamp()`, and every SDK passes null. Schedule evaluation therefore
reads the same clock that budgets and rate limits read.

`fire_schedule_v1` repeats both state checks under the definition row lock.

#### Failed definitions

Since schema version 94, `fire_due_schedules_v2` evaluates and fires each definition in a
subtransaction, as `tick_v1` runs each of its phases.

- If the evaluation or a fire of one definition raises an error, its fires and its occurrence locks
  roll back. The function then writes the error record ([Error record](#error-record)), keeps
  `last_evaluated_at` and the skip record, and continues with the next definition. It reports no
  row for the failed definition.
- An error in the SQLSTATE classes `40` (a serialization failure or a deadlock) and `57` (a cancel,
  a statement timeout, or a shutdown) ends the function, and the whole pass rolls back.
- The next pass evaluates the same occurrences again. When a fire works again, the pass fires them
  and sets the error record to null. A `skip` definition then skips each occurrence that is older
  than the supported delay.
- The function adds the rows of a definition to its result only after the subtransaction ends
  without an error, because PostgreSQL keeps a returned row after a rollback.
- The update of `last_evaluated_at` runs outside the subtransaction. A definition with no due
  occurrence then writes in the main transaction, and its subtransaction gets no transaction ID.
  The update and the error write skip a row that another transaction locks, so neither waits. A fire
  in the pass already holds the row lock of its definition. Thus only a definition that fired
  nothing can keep its position this way, and the next pass evaluates the same occurrences.

Before schema version 94, one error rolled back the fires and the positions of every definition in
the pass. A definition with a `concurrencyKey` on a fast-tier queue, or a stored queue name above
256 UTF-8 bytes, then stopped every schedule of the offered namespaces (SM-1927). A pass still
fails for an error of the whole statement. Then each long-running worker of the seven SDKs ends its
run, as [ADR 0078](../decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md)
rule 4 says. The Rust worker follows the rule since SM-2008.

#### Occurrence locks

`fire_due_schedules_v2` takes one transaction advisory lock for each occurrence that it fires, and
`fire_schedule_v1` takes the same lock again. Each enqueue adds one shared tier lock for each queue.
The pass holds these locks until it commits. Advisory locks use the shared lock table of the server,
never the fast path of a backend.

| Value                               | Count                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| Occurrence locks of one definition  | `skip` and `all`: at most the catch-up limit, 1 through 10,000, default 100. `latest`: at most 1. |
| Occurrence locks of one pass        | The sum over the definitions that have due occurrences.                                           |
| Shared lock table of the server     | `max_locks_per_transaction` × the backend slots.                                                  |
| Default `max_locks_per_transaction` | 64                                                                                                |
| Safe occurrence locks for one pass  | 1,000 with the default lock settings                                                              |

The backend slots are `max_connections` plus `max_prepared_transactions` and the background
process slots. A test pass with a catch-up limit of 10 held 10 occurrence locks, and one with 20
held 20. If the table is full, a lock request fails with `out of shared memory` in any session of
the server, not only in the pass. In the pass, that error is SQLSTATE `53200`, so the definition
fails alone and records the error ([Failed definitions](#failed-definitions)). The next pass takes
the same locks again.

Each policy uses these locks. An `all` definition with a long backlog takes the catch-up limit in
each pass. A `skip` definition takes each occurrence inside the supported delay, up to the catch-up
limit. For example, after a gap of one minute, 20 `skip` definitions that fire each second can fire
1,200 occurrences in one pass. Keep the occurrences that one pass can fire at or below 1,000. For a higher
value, raise `max_locks_per_transaction`, which needs a server restart.

#### Busy occurrences

`fire_schedule_v1` returns a null task id for an occurrence another transaction holds and for one
already fired. `fire_due_schedules_v2` therefore takes that occurrence's advisory lock itself before
it fires.

A busy lock ends the pass for that definition:

- The function reports no row for the occurrence.
- It evaluates nothing after it.
- It leaves `last_evaluated_at` at the last occurrence it did evaluate.

A pass that defers before its first occurrence writes no row at all. It therefore never waits on the
definition row lock the holding transaction owns. The holder either commits the occurrence or rolls
back and leaves it for the next pass.

Since migration 0085, the occurrence lock keeps the namespace, the schedule name, and the occurrence
second as separate values. A colon in a namespace or a name therefore cannot make the occurrences of
two schedules share one lock.

A transaction that was already inside an earlier body when migration 0085 committed can hold a
different lock for the same occurrence. During that one transaction, the definition row lock and the
`schedule_occurrence` primary key make the other caller wait. If the holder commits, the other
caller returns a null task id. If the holder rolls back, the other caller fires the occurrence. Thus
the occurrence fires once.

#### SDK options

| SDK        | Catch-up policy                     | Catch-up limit                       |
| ---------- | ----------------------------------- | ------------------------------------ |
| TypeScript | `ScheduleDefinition.catchupPolicy`  | `scheduleCatchupLimit`               |
| Python     | `ScheduleDefinition.catchup_policy` | `schedule_catchup_limit`             |
| Go         | `ScheduleDefinition.CatchupPolicy`  | `WorkerOptions.ScheduleCatchupLimit` |

The policy defaults to `skip`. The limit accepts 1 through 10,000 and defaults to 100. Each fired
occurrence holds one advisory lock until the pass commits ([Occurrence locks](#occurrence-locks)).

#### Namespace locking

Every runtime calls `fire_due_schedules_v2` on the maintenance cadence, independently of the
`tick_v1` lock. The function takes one transaction advisory lock per namespace.

- It tries every namespace lock, in namespace order, before it reads `schedule_occurrence`.
- Concurrent callers for one namespace return without evaluation. A caller that does not get the
  lock reads no occurrence row of that namespace.
- Workers offering different namespaces can progress in parallel.
- Persisted occurrence keys remain the final duplicate barrier.

`sync_schedule_definitions_v2` takes the same namespace lock,
`workhorse:schedule-namespace:<namespace>`. It uses the blocking `pg_advisory_xact_lock` before it
reads or writes any definition row.

- A tick only tries that lock. It skips a namespace whose synchronization is open and never waits on
  one.
- A synchronization waits for a running tick to commit.
- Two synchronizations of one namespace therefore also run one after the other, whatever the list
  order of their definitions.

Before schema version 52, the synchronization wrote rows in its argument order without that lock. A
tick that had moved one row's evaluation position could then wait on a second row the
synchronization held. PostgreSQL then aborted one of them with `40P01`.

A caller that locks definition rows in its own transaction before it synchronizes can still deadlock
with a tick.

#### Running a task now

The four-argument `run_task_now_v1(task_id, requested_by, reason, request_id)` releases an ordinary
future-scheduled task. It does not change its recurring definition or bypass a durable wait.

A `blocked` task waits for its prerequisites, not for its run time. Since schema version 58, the
function reports `not_scheduled` with state `blocked` for it and changes nothing. Before that
version, it raised an internal-state error.

| Field      | Accepted range             |
| ---------- | -------------------------- |
| Actor      | 1 through 200 characters   |
| Reason     | 1 through 2,000 characters |
| Request ID | 1 through 512 UTF-8 bytes  |

A successful release has two effects:

- It deletes the task's `enqueue_idempotency` row when its `coalescing_mode` is `debounce`, which
  ends the debounce window.
- It appends one `promoted` event. Its details contain `reason = 'manual'`, `requested_by`,
  `request_reason`, `request_id_preview`, the 12-character `request_id_digest`, and
  `request_id_length`.

Calls that do not change the task append no event.

Every dashboard backend calls this function directly. It supplies the audit arguments from its
authenticated actor and the request's audit envelope.
