# Standard output log record vectors

Each of the seven SDKs writes its worker log records to standard output as JSON lines, in one
format ([ADR 0131](../../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
The same input must give the same bytes in each SDK. The files in this directory hold the shared
inputs and the expected output. They do not depend on the SQL protocol, so they are not in `v1/`.

| File                 | Holds                                                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `records.json`       | Record vectors: one input record, one resolved resource, and the exact line that the writer gives.                                |
| `environment.json`   | The rules for `WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME`, and the language value of each SDK.                                  |
| `gate-expected.json` | The normalized records of the gate scenario. `scripts/log-format-gate.ts` compares the output of the probe of each SDK with them. |

## Read `records.json` in a unit test

Each SDK has one internal encoder: a function from one record and one resource to the bytes of one
line. The unit test of the encoder must do these steps for each vector:

1. Skip the vector if it has `utf16Only` and the string type of the SDK cannot hold a lone
   surrogate: Go, Rust, and Ruby. A Go `string` and a Ruby `String` hold UTF-8, which has no form for
   a lone surrogate. A Rust `String` and `char` refuse a surrogate. Skip the vector if it has
   `rawUtf8Only` and the strings of the SDK cannot hold bytes that are not valid UTF-8: TypeScript,
   Python, Rust, the JVM, and .NET.
2. Convert `record.timeUnixNano` to the time type of the writer. Parse the decimal text as an
   integer of 64 bits or more. Do not parse it as a double, because a double loses the nanoseconds.
3. Convert each attribute in `record.attributes` to the internal value type of the encoder, in the
   order of the list. Use the `type` of the attribute:

   | `type`     | TypeScript  | Python  | Go                    | Rust (internal value) | Ruby           | JVM            | .NET                    |
   | ---------- | ----------- | ------- | --------------------- | --------------------- | -------------- | -------------- | ----------------------- |
   | `string`   | `string`    | `str`   | `slog.String`         | `Value::Text`         | `String`       | `String`       | `string`                |
   | `int`      | `number`    | `int`   | `slog.Int64`          | `Value::Int(i64)`     | `Integer`      | `Long`         | `long`                  |
   | `double`   | `number`    | `float` | `slog.Float64`        | `Value::Float(f64)`   | `Float`        | `Double`       | `double`                |
   | `bool`     | `boolean`   | `bool`  | `slog.Bool`           | `Value::Bool`         | `true`/`false` | `Boolean`      | `bool`                  |
   | `null`     | `undefined` | `None`  | `slog.Any(key, nil)`  | `Value::Null`         | `nil`          | `null`         | `null`                  |
   | `string[]` | `string[]`  | `list`  | `slog.Any(key, list)` | `Value::List`         | `Array`        | `List<String>` | `IReadOnlyList<string>` |

   Use the same pattern for `int[]` and `bool[]`. In Go, give a list without a null item as
   `[]string`, `[]int64`, or `[]bool`. Give a list with a null item as `[]any`, with `nil` in that
   position, because a Go `[]string` cannot hold a null item. In Rust, a list item is a `Value`, and
   a null item is `Value::Null`. In the other SDKs, give the null value of the SDK in that position.
   Rust needs `Value::Null` also for a top-level null: the vector `duplicate-last-invalid` checks
   that a null last value removes an earlier valid value of the same key. Thus the Rust test must
   not skip a null attribute.

   An `int` can be outside -(2^53 - 1) to 2^53 - 1: give it as a 64-bit integer. The JSON parser of
   each SDK reads these values exactly. The Rust encoder test uses the internal value type directly.
   The Rust stdout route gives the typed attributes of `worker_log!` to the encoder, with no
   `tracing` event, so no test reads values back from a `tracing` record (ADR 0131 section 3.1).

   An attribute can have `keyHex` in place of `key`. `keyHex` is the bytes of the key as lowercase
   hexadecimal. Only a `rawUtf8Only` vector uses it. Decode it to bytes, and give the bytes as the
   string of the SDK without a check.

4. Give the record to the encoder with the `resource` of the vector, and with `record.severity`,
   `record.eventName` (absent when the vector has none), and the body. The record has one of three
   body fields:
   - `body`: a string. Give it as it is.
   - `bodyHex`: the bytes of the body as lowercase hexadecimal. Only a `rawUtf8Only` vector uses it.
     Decode the text to bytes, and give the bytes as the string of the SDK without a check: a Go
     `string`, or a Ruby `String` with the UTF-8 encoding.
   - `bodyUtf16`: the body as a list of UTF-16 code units. Each item is an integer from 0 to 65535.
     Only a `utf16Only` vector uses it. Make the string from the code units in this way:

     | SDK        | String from the code units                                                                                                                     |
     | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
     | TypeScript | `String.fromCharCode(...units)`                                                                                                                |
     | Python     | Give each unit as `chr(unit)`. Do not join a surrogate pair: the encoder must join it, as a JavaScript string holds the pair as one character. |
     | JVM        | `new String(chars)`, with each unit cast to `char`                                                                                             |
     | .NET       | `new string(chars)`, with each unit cast to `char`                                                                                             |

   The file holds a lone surrogate as numbers, not as a `\ud800` escape in a string. The JSON
   parser of Rust (`serde_json`) refuses such an escape and stops on the full file. The .NET
   `JsonElement.GetString()` throws `InvalidOperationException` for it.

5. Compare the bytes of the result with the UTF-8 bytes of `expected`. `expected` ends with `\n`.

A test must compare bytes, not parsed JSON. A parsed comparison accepts a wrong key order, a wrong
escape, and `1.0` for `1`.

These vectors check the rules that are easy to get wrong:

| Vector                          | Rule                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `duplicate-and-reserved-keys`   | The last value of a key wins. The writer drops `event.name` and a null value. |
| `duplicate-last-invalid`        | If the last value of a key cannot be written, the key is absent.              |
| `integer-out-of-range`          | An integer outside -(2^53 - 1) to 2^53 - 1 has no key.                        |
| `invalid-list-item`             | A list with a null item or an integer out of range has no key.                |
| `key-order`                     | Keys sort by code point, not by locale.                                       |
| `non-ascii-key-order`           | Keys sort by code point, not by UTF-16 code unit.                             |
| `line-and-paragraph-separators` | U+2028 and U+2029 have no escape.                                             |
| `lone-surrogate`                | A lone surrogate is a lowercase `\u` escape. Its body is in `bodyUtf16`.      |
| `invalid-utf8`                  | Each maximal subpart of an ill-formed UTF-8 sequence becomes one U+FFFD.      |
| `invalid-utf8-key`              | A key is made valid before the writer compares keys. The last value wins.     |

## Read `environment.json` in a unit test

1. For each case in `levels`, give `value` to the internal function that reads
   `WORKHORSE_LOG_LEVEL`. Give the text, or no value when `value` is null. Do not change the process
   environment, because a test that changes it can break a test that runs at the same time.
2. If the case has `threshold`, check the lowest severity number that the writer writes. A null
   `threshold` means off.
3. If the case has `error`, check that the worker constructor refuses the value with the error type
   that the SDK uses for an invalid option, and with the message `error`.
4. For each case in `serviceNames`, give `value` to the internal function that reads
   `OTEL_SERVICE_NAME`. Replace `<language>` in `expected` with the value of the SDK in
   `languages`, and compare.

## Add a vector

1. Write the input and the expected line.
2. Write the expected line from the rules of ADR 0131, section 4, not from the output of one SDK.
3. Check the line with two independent encoders before you commit it. For `bodyHex` and `keyHex`,
   each encoder must decode with a library that implements the maximal subpart rule, such as the
   WHATWG `TextDecoder` or the Python `replace` error handler.
4. Escape each character outside printable ASCII in the file, so each code point is visible.
5. Do not write a lone surrogate escape in the file. Use `bodyUtf16` for a body with a lone
   surrogate. Load the file with `serde_json` and with `System.Text.Json` `GetString()` before you
   commit it.
