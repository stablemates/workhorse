# ADR 0132: Read each request number as JSON.parse reads it in each dashboard host

- **Status:** Accepted
- **Date:** 2026-12-11
- **Issue:** [SM-2122](https://linear.app/stablemates/issue/SM-2122),
  [SM-2123](https://linear.app/stablemates/issue/SM-2123), and
  [SM-2124](https://linear.app/stablemates/issue/SM-2124)
- **Related:** [ADR 0107](0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)
  (no `BigInteger` in the .NET SDK)

## Context

Each of the seven SDKs has a dashboard host. A dashboard host reads the JSON body of an RPC request,
validates the input against the `dashboard/v1` schema, and sends the input to SQL. The browser app
writes each request with `JSON.stringify`, and the TypeScript host reads it with `JSON.parse`. So a
JSON number in a request is an IEEE-754 double for the browser and for the TypeScript host.

The other hosts read a JSON number with the parser of their language. Before this change, one
request could get a different answer from each host:

| Request                                                          | TypeScript host    | Other hosts                                                                                                    |
| ---------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `"page": 1.0000000000000001` or `"statisticsRetentionDays": 7.0` | 200                | 400 from Python, Ruby and the JVM: a float is not an integer. 500 from Go and Rust: SQL refused the text.      |
| `"priority": 1e-20000`                                           | 200, priority 0    | 500 from Go: PostgreSQL refuses the `jsonb` number `1e-20000`. 400 or 500 from Python, Ruby, the JVM and Rust. |
| `"priority": 0e2147483648`                                       | 200, priority 0    | 400 from Ruby: the json gem reads the token as infinity. 400 or 500 from Python, Go, the JVM and Rust.         |
| `1e-20000` in a signal payload                                   | Stores 0           | 500 from Go.                                                                                                   |
| An integer past the double range in a signal payload             | 400                | Python, Ruby, the JVM and .NET store the integer.                                                              |
| An integer past the double range in an undeclared field          | 200, field dropped | 400 from Rust: `serde_json` refuses the body.                                                                  |

[#1415](https://github.com/stablemates/workhorse/pull/1415) fixed the two number fields of
`statsExport`, `windowDays` and `pairLimit`. Each host reads them as the nearest double. The other
fields did not follow that rule. Also, the Ruby host parsed a body with an integer token of
2,000,000 digits in about 0.6 s, and a float token `1.` with 1,999,999 zeros and `1` in about 90 s.
Both bodies are under the 2 MiB body limit.

The maintainer decided the rule for a number past the double range on SM-2123. The browser cannot
send such a number, because `JSON.parse` reads it as infinity. The TypeScript, Go and Rust hosts
already refused it where they read the field.

## Decision

Each dashboard host reads each number of a request body as `JSON.parse` reads it in the TypeScript
host. The rule has four parts.

1. A float token is a number token with a fraction or an exponent. It reads as the nearest double,
   with ties to even, in each field of the input. This includes free JSON, such as a signal
   payload or a human decision. A value of at most half the smallest subnormal double reads as 0.
   PostgreSQL stores a negative zero as 0. Each double that goes to SQL has a decimal form that
   reads back as the same double, with the shortest digits, as `JSON.stringify` writes it. So
   PostgreSQL stores the same decimal from each host. The JVM host corrects `Double.toString`, which
   writes `4.9E-324` for `5e-324`. The Ruby host writes each float with `Float#to_s`, because the
   json gem writes `9.999999999999999e+22` for `1e23`.
2. A number past the double range is `BAD_REQUEST` in each field of the request body. This includes
   free JSON, a field that the procedure does not declare, and a member of the envelope other than
   `json`, such as `meta`. An integer token reads as infinity when its
   magnitude is at least 2^1024 - 2^970, the midpoint between the largest double and 2^1024.
3. A number in a declared field, a field whose schema type is `integer` or `number`, reads as its
   double. The validator checks that double: `2.0` and `1e0` are integers. The host sends an
   integral double of at most 2^53 in magnitude to SQL as an integer, as `JSON.stringify` writes it.
   A SQL function can read such a field as an integer. The two fields of `statsExport` are the
   exception: each host sends them as doubles, such as `2.0`, because the SQL function reads each
   number as a double.
4. An integer token in free JSON keeps its exact value in a host whose parser keeps it.
   `docs/parity.md` (Integer semantics) records the hosts that keep a large integer.

Each host refuses the number before it validates the input, and before SQL runs. A read-only host
refuses a mutation with 403 before it reads the numbers. The TypeScript, Go, Python, Ruby and .NET
hosts, and the JVM host for an integer token, give the error message
`request body has a number past the double range`. The JVM parser gives its own error message for a
float token, and `serde_json` in the Rust host gives its own error message for each number token. The conformance exchanges check the status and the
error code, not the error message.

The TypeScript host checks the parsed envelope in an oRPC interceptor, and the Go host decodes each
member of the envelope. The other hosts check each number of the body when they parse it.

The Ruby host gives each float token to its own reader as text, through the `decimal_class` option
of the json gem. A token of at most 20 bytes goes to `Float` when its value is from 10^-323 to
below 10^308. There, `Float` reads it exactly and writes no warning. Near the ends of that range,
the reader compares the digits with the midpoints of the double range. A longer token gets its
exact value from its first 800 significant digits, rounded one time. Before the parse, the host refuses an integer token of more than 309 digits, which is past
the double range. Thus the json gem does not convert such a token to an `Integer`.

The `number-reading` scenario of `dashboard/v1/conformance.json` pins the rule. Each exchange sends
an exact request text (`requestText`), because a runner that parses the fixture file cannot keep
the digits.

## Consequences

- A script that sends an integer past the double range in a signal payload or a human decision now
  gets 400 from the Python, Ruby, JVM and .NET hosts. Before, these hosts stored the integer. The
  browser app cannot send such a request, so the dashboard does not change for it.
- A field that the procedure does not declare and that holds a number past the double range now
  gets 400 from the TypeScript, Go, Python, Ruby, JVM and .NET hosts. Before, they dropped the field.
- The Go and .NET hosts store a float token of free JSON as its nearest double. Before, they sent
  its decimal text, such as `0.30000000000000000001`, and PostgreSQL stored that text. The other
  hosts already stored the double.
- The Go host no longer answers 500 for a float token that PostgreSQL refuses, such as `1e-20000`.
  The Go and Rust hosts no longer answer 500 for an integral float in an integer field.
- The Ruby host parses a body of 2 MiB with long number tokens in less than 0.1 s. A body with many
  short float tokens takes longer than before, because the json gem calls the reader for each float
  token. A body of 400,000 short float tokens takes 0.09 s in place of 0.007 s. The slowest body
  found has about 300,000 tokens such as `1e300` or `1e-320`, and takes about 0.55 s.
- These differences stay:
  - An integer token of free JSON beyond 2^53 keeps its value in the Python, Ruby, JVM, .NET and Go
    hosts, and in the Rust host inside the 64-bit range. The TypeScript host rounds it.
  - An integral float of free JSON, such as `1.0`, keeps the form of the writer of each host. Python
    writes `1.0` (see `docs/parity.md`, Integral float text).
  - The JVM and .NET hosts refuse a number token of more than 1,000 characters, as before.
  - A key that occurs two times in one object: the TypeScript and Go hosts check only the last
    value, and the .NET host refuses the body. The other hosts can refuse a first value past the
    double range: the Ruby and Rust hosts for each token, the JVM host for a float token, and the
    Python host for an integer token of more than 309 digits.

## Amendment of 2026-12-12

[SM-2131](https://linear.app/stablemates/issue/SM-2131) replaces the two differences about token
length and repeated keys. Each dashboard host now applies these rules before input validation:

1. A number token can have at most 1,000 characters after an optional minus sign. The count includes
   the decimal point, the exponent marker and the exponent sign. The JVM and .NET already use this
   limit to bound the work of the parser.
2. Each key must occur only once in an object. Compare keys after decoding JSON escapes. A parser
   must not discard the first value when it reads the second key.

Both rules apply to the whole envelope, including free JSON. A violation gives 400 `BAD_REQUEST`.
The `number-reading` exchanges now check the error messages, including the message for a number
past the double range. The [dashboard reference](../architecture/dashboard.md#request-numbers)
gives the current rules.

## Alternatives considered

- **Keep a large integer in free JSON in the Python, Ruby, JVM and .NET hosts.** The maintainer
  rejected this alternative. The browser cannot send such a value, and three hosts already refused
  it. With one rule, the conformance exchanges can pin each host.
- **Read each integer token of free JSON as a double.** This alternative would round an exact
  identifier in a payload, also inside the 64-bit range. That change is not necessary for one answer
  from each host for a number that the browser can send, so this decision does not make it.
- **Refuse only in a field that the procedure reads.** The TypeScript and Go hosts dropped an
  undeclared field before this change. A refusal in each field is simpler to state and to test, and
  it gives one answer for each body.
