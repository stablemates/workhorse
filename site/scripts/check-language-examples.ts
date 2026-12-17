import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  landingFeatureSnippets,
  landingSnippetLanguages,
  landingSnippets,
  landingSupplementalSnippets,
} from "../lib/landing-snippets.js";
import type { LandingSnippetId } from "../lib/landing-snippets.js";

const siteRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(siteRoot, "..");
const execFileAsync = promisify(execFile);

// Every Go example compiles the whole Workhorse Go module, so checking them all at once costs
// gigabytes rather than seconds. An image build sets BUILD_CONCURRENCY because the container sees
// every core of its host, not the share the build is meant to use.
const requestedConcurrency = Number(process.env.BUILD_CONCURRENCY);
const checkConcurrency = Math.min(
  availableParallelism(),
  requestedConcurrency > 0 ? requestedConcurrency : Number.POSITIVE_INFINITY,
);

async function inParallel(checks: readonly (() => Promise<unknown>)[]): Promise<void> {
  const pending = [...checks];
  const workers = Array.from({ length: Math.min(checkConcurrency, pending.length) }, async () => {
    for (let check = pending.shift(); check; check = pending.shift()) await check();
  });
  await Promise.all(workers);
}

const supportManifest = JSON.parse(
  readFileSync(resolve(repositoryRoot, "support.json"), "utf8"),
) as {
  support: { go: { minimum: string } };
};
const quickstartSource = readFileSync(resolve(siteRoot, "content/docs/quickstart.mdx"), "utf8");
const examplesSource = readFileSync(resolve(siteRoot, "content/docs/examples.mdx"), "utf8");
const agentIntegrationSource = readFileSync(
  resolve(siteRoot, "content/docs/for-ai-agents.mdx"),
  "utf8",
);
const documentationSources = [quickstartSource, examplesSource, agentIntegrationSource];
const pythonPublicSource = ["client.py", "admin.py", "worker.py", "types.py"]
  .map((path) => readFileSync(resolve(repositoryRoot, "python/src/workhorse", path), "utf8"))
  .join("\n");
const goPublicSource = [
  "admin_protocol.go",
  "batch.go",
  "checkpoint_retry.go",
  "child_tasks.go",
  "contracts.go",
  "durability.go",
  "external_waits.go",
  "policies.go",
  "queue.go",
  "task_compensation.go",
  "task_groups.go",
  "task_termination.go",
  "task_updates.go",
  "worker.go",
]
  .map((path) => readFileSync(resolve(repositoryRoot, "go", path), "utf8"))
  .join("\n");
// Readers copy Go out of the documentation and into an editor, where gofmt rewrites anything it did
// not already agree with. Every `go` fence therefore has to be gofmt output already. Most fences are
// fragments rather than whole files, so each one is offered to gofmt inside the smallest wrapper that
// makes it a program, and the wrapper is stripped back off before the comparison.
const goPackageClause = "package guide";

function runGofmt(source: string): string | undefined {
  const result = spawnSync("gofmt", { input: source, encoding: "utf8" });
  return result.status === 0 ? result.stdout : undefined;
}

function withoutPackageClause(formatted: string): string {
  return formatted.replace(/\n+$/, "").split("\n").slice(1).join("\n").replace(/^\n+/, "");
}

function withoutFunctionWrapper(formatted: string): string {
  // Drops the package clause, the blank line after it, `func example() {`, and the closing brace,
  // then removes the one tab of indentation the wrapper added to every line it held.
  return formatted
    .replace(/\n+$/, "")
    .split("\n")
    .slice(3, -1)
    .map((line) => (line.startsWith("\t") ? line.slice(1) : line))
    .join("\n");
}

function formattedGoSnippet(label: string, snippet: string): string {
  const body = `${snippet.replace(/\n+$/, "")}\n`;
  if (/^package\s+\w/.test(body)) {
    const wholeFile = runGofmt(body);
    if (wholeFile !== undefined) return wholeFile.replace(/\n+$/, "");
  }
  const statements = runGofmt(`${goPackageClause}\n\nfunc example() {\n${body}}\n`);
  if (statements !== undefined) return withoutFunctionWrapper(statements);
  const declarations = runGofmt(`${goPackageClause}\n\n${body}`);
  if (declarations !== undefined) return withoutPackageClause(declarations);
  // An import block ahead of statements is neither a declaration list nor a function body, so the
  // two halves are formatted separately and rejoined across the blank line that already parts them.
  const halves = body.match(/^(import\s+(?:\([\s\S]*?\n\)|"[^"]*"))\n+([\s\S]*)$/);
  if (halves) {
    const imports = runGofmt(`${goPackageClause}\n\n${halves[1]!}\n`);
    const rest = runGofmt(
      `${goPackageClause}\n\nfunc example() {\n${halves[2]!.replace(/\n+$/, "")}\n}\n`,
    );
    if (imports !== undefined && rest !== undefined) {
      return `${withoutPackageClause(imports)}\n\n${withoutFunctionWrapper(rest)}`;
    }
  }
  throw new Error(`${label} does not parse as Go, so gofmt cannot format it`);
}

function firstDifferingLine(expected: string, actual: string): string {
  const expectedLines = expected.split("\n");
  const actualLines = actual.split("\n");
  for (let index = 0; index < Math.max(expectedLines.length, actualLines.length); index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return `line ${index + 1}\n  documentation: ${JSON.stringify(actualLines[index] ?? null)}\n  gofmt:         ${JSON.stringify(expectedLines[index] ?? null)}`;
    }
  }
  return "no differing line";
}

const goFencePaths = [
  ...readdirSync(resolve(siteRoot, "content/docs"))
    .filter((name) => name.endsWith(".mdx"))
    .map((name) => `site/content/docs/${name}`),
  ...readdirSync(resolve(repositoryRoot, "docs/guides"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/guides/${name}`),
].toSorted();

let inspectedGoFences = 0;
for (const fencePath of goFencePaths) {
  const source = readFileSync(resolve(repositoryRoot, fencePath), "utf8");
  const backticks = "`".repeat(3);
  const declared = [...source.matchAll(new RegExp(`^[ \\t]*${backticks}go\\b`, "gm"))].length;
  const fences = [
    ...source.matchAll(
      new RegExp(
        `^([ \\t]*)${backticks}go\\b[^\\n]*\\n([\\s\\S]*?)\\n[ \\t]*${backticks}[ \\t]*$`,
        "gm",
      ),
    ),
  ];
  if (fences.length !== declared) {
    throw new Error(`${fencePath} has a Go fence this check could not read`);
  }
  for (const [index, fence] of fences.entries()) {
    const fenceIndent = fence[1]!;
    const code = fence[2]!;
    const label = `${fencePath} Go example ${index + 1}`;
    // A fence may be indented inside an MDX tab while its body still starts at column 0. Whichever
    // base indent the block already uses is the one the reformatted block keeps.
    const populated = code.split("\n").filter((line) => line.trim() !== "");
    // Markdown strips as many leading whitespace columns from a fenced body as the opening fence is
    // indented, and it measures a tab as reaching the next four-column stop. A fence indented inside
    // an MDX tab therefore eats a whole leading tab from a body that starts at column 0, and every
    // nested line of gofmt output renders one level short. Carrying the fence indent through the body
    // gives the strip something to take that is not gofmt's indentation.
    if (fenceIndent !== "" && !populated.every((line) => line.startsWith(fenceIndent))) {
      throw new Error(
        `${label} is indented ${fenceIndent.length} columns but its body is not, so Markdown will strip a level of Go indentation`,
      );
    }
    const baseIndent = fenceIndent;
    const snippet = code
      .split("\n")
      .map((line) =>
        line.startsWith(baseIndent) ? line.slice(baseIndent.length) : line.trimStart(),
      )
      .join("\n");
    const expected = formattedGoSnippet(label, snippet)
      .split("\n")
      .map((line) => (line.trim() === "" ? "" : baseIndent + line))
      .join("\n");
    if (expected !== code) {
      throw new Error(`${label} is not gofmt-formatted: ${firstDifferingLine(expected, code)}`);
    }
    inspectedGoFences += 1;
  }
}
if (inspectedGoFences === 0)
  throw new Error("the documentation has no Go examples to format-check");

const crossSdkGuidePaths = [
  "agentic-flow.mdx",
  "batch-handlers.mdx",
  "cancellation.mdx",
  "checkpoint-retries.mdx",
  "child-tasks.mdx",
  "compensation.mdx",
  "concurrency-policies.mdx",
  "contracts.mdx",
  "dead-letters.mdx",
  "deadlines.mdx",
  "debounce.mdx",
  "durable-execution.mdx",
  "enqueue.mdx",
  "human-waits.mdx",
  "idempotency.mdx",
  "task-dependencies.mdx",
  "task-groups.mdx",
  "task-updates.mdx",
  "operations.mdx",
  "priority.mdx",
  "progress.mdx",
  "queue-health.mdx",
  "rate-limits.mdx",
  "retries.mdx",
  "schedules.mdx",
  "signals.mdx",
  "throttle.mdx",
  "workers.mdx",
] as const;
const allowedTypeScriptOnlyExamples: Partial<Record<(typeof crossSdkGuidePaths)[number], number>> =
  {
    // The typed rate-limit status projection is currently a TypeScript-only client API.
    "rate-limits.mdx": 1,
    // The checkpoint input example is TypeScript only. Its reference table names each SDK call.
    "durable-execution.mdx": 1,
    // The queue default retry policy example is TypeScript only. Its reference table names each
    // SDK call.
    "retries.mdx": 1,
  };

for (const guidePath of crossSdkGuidePaths) {
  const source = readFileSync(resolve(siteRoot, "content/docs", guidePath), "utf8");
  const languageTabs = [
    ...source.matchAll(
      /<Tabs items=\{\["TypeScript", "Python", "Go"(?:, "Rust")?(?:, "Ruby")?(?:, "Java", "Kotlin")?(?:, "C#")?\]\}>([\s\S]*?)<\/Tabs>/g,
    ),
  ];
  if (languageTabs.length === 0) throw new Error(`${guidePath} has no cross-SDK feature examples`);
  const typeScriptFenceCount = [...source.matchAll(/^\s*```ts(?:\s|$)/gm)].length;
  const allowedTypeScriptOnly = allowedTypeScriptOnlyExamples[guidePath] ?? 0;
  if (typeScriptFenceCount !== languageTabs.length + allowedTypeScriptOnly) {
    throw new Error(`${guidePath} has an unexpected TypeScript-only feature example`);
  }
  for (const [groupIndex, tabsMatch] of languageTabs.entries()) {
    const tabs = tabsMatch[1] ?? "";
    for (const [tab, language] of [
      ["TypeScript", "ts"],
      ["Python", "python"],
      ["Go", "go"],
    ] as const) {
      const marker = `<Tab value="${tab}">`;
      const tabStart = tabs.indexOf(marker);
      const tabEnd = tabs.indexOf("</Tab>", tabStart);
      const tabSource = tabStart === -1 || tabEnd === -1 ? "" : tabs.slice(tabStart, tabEnd);
      const code = tabSource.match(
        new RegExp(`${"`".repeat(3)}${language}(?: verify)?\\n([\\s\\S]+?)\\n\\s*${"`".repeat(3)}`),
      )?.[1];
      if (!code?.trim()) {
        throw new Error(`${guidePath} language group ${groupIndex + 1} has no ${tab} example`);
      }
      const unindented = code.replace(/^ {4}/gm, "");
      if (language === "python") {
        execFileSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
          input: unindented,
          stdio: ["pipe", "inherit", "inherit"],
        });
        for (const match of unindented.matchAll(/\b(?:queue|admin|worker|context)\.([a-z_]\w*)/g)) {
          const name = match[1]!;
          if (name === "cancellation") continue;
          if (!new RegExp(`\\bdef ${name}\\(`).test(pythonPublicSource)) {
            throw new Error(`${guidePath} uses unknown Python Workhorse method ${name}`);
          }
        }
        for (const match of unindented.matchAll(/\b([A-Z]\w+)\(/g)) {
          const name = match[1]!;
          if (name === "RuntimeError") continue;
          if (!new RegExp(`\\bclass ${name}\\b`).test(pythonPublicSource)) {
            throw new Error(`${guidePath} uses unknown Python Workhorse type ${name}`);
          }
        }
      } else if (language === "go") {
        // The fence sweep above already proved this snippet parses and is gofmt output.
        for (const match of unindented.matchAll(/\b(?:queue|admin|worker|handler)\.([A-Z]\w*)/g)) {
          const name = match[1]!;
          if (name === "Task") continue;
          if (!new RegExp(`\\bfunc \\([^)]*\\) ${name}\\(`).test(goPublicSource)) {
            throw new Error(`${guidePath} uses unknown Go Workhorse method ${name}`);
          }
        }
        for (const match of unindented.matchAll(/\bworkhorse\.([A-Z]\w*)/g)) {
          const name = match[1]!;
          if (!new RegExp(`\\b${name}\\b`).test(goPublicSource)) {
            throw new Error(`${guidePath} uses unknown Go Workhorse symbol ${name}`);
          }
        }
      }
    }
  }
}

function assertVerifiedLanguageSnippets(
  name: string,
  snippets: {
    typescript: LandingSnippetId;
    python?: LandingSnippetId;
    go?: LandingSnippetId;
    rust?: LandingSnippetId;
    ruby?: LandingSnippetId;
    java?: LandingSnippetId;
    kotlin?: LandingSnippetId;
    csharp?: LandingSnippetId;
  },
) {
  if (
    snippets.python === undefined ||
    snippets.go === undefined ||
    snippets.rust === undefined ||
    snippets.ruby === undefined ||
    snippets.java === undefined ||
    snippets.kotlin === undefined ||
    snippets.csharp === undefined ||
    landingSnippetLanguages[snippets.python] !== "python" ||
    landingSnippetLanguages[snippets.go] !== "go" ||
    landingSnippetLanguages[snippets.rust] !== "rust" ||
    landingSnippetLanguages[snippets.ruby] !== "ruby" ||
    landingSnippetLanguages[snippets.java] !== "java" ||
    landingSnippetLanguages[snippets.kotlin] !== "kotlin" ||
    landingSnippetLanguages[snippets.csharp] !== "csharp"
  ) {
    throw new Error(`landing example ${name} has unverified language snippets`);
  }
}

for (const [name, snippets] of Object.entries(landingFeatureSnippets)) {
  assertVerifiedLanguageSnippets(name, snippets);
}
for (const [name, snippets] of Object.entries(landingSupplementalSnippets)) {
  assertVerifiedLanguageSnippets(name, snippets);
}

const examplePatterns = examplesSource
  .split(/\n(?=## )/)
  .filter((section) => section.startsWith("## ") && !section.startsWith("## Next"));

for (const pattern of examplePatterns) {
  const title = pattern.match(/^## (.+)$/m)?.[1] ?? "unknown example";
  for (const [tab, language, verification] of [
    ["TypeScript", "ts", ""],
    ["Python", "python", " verify"],
    ["Go", "go", " verify"],
  ] as const) {
    const marker = `<Tab value="${tab}">`;
    const tabStart = pattern.indexOf(marker);
    const tabEnd = pattern.indexOf("</Tab>", tabStart + marker.length);
    const tabSource = tabStart === -1 || tabEnd === -1 ? "" : pattern.slice(tabStart, tabEnd);
    const fence = "`".repeat(3);
    const code = tabSource.match(
      new RegExp(`${fence}${language}${verification}\\n([\\s\\S]+?)\\n\\s*${fence}`),
    )?.[1];
    if (!code?.trim()) {
      throw new Error(`${title} has no ${tab} example`);
    }
  }
}

// Rust, Ruby, Java, Kotlin, and C# examples live as `docs:start <name>` regions in `rust/examples/`,
// `ruby/examples/`, `jvm/examples/src/main/`, and `dotnet/examples/Workhorse.Examples/`.
// `cargo clippy --all-targets` compiles the Rust regions in CI, `rust/tests/landing_postgres.rs`
// runs each Rust `landing-*` region, and a documentation spec runs the Ruby regions against
// PostgreSQL. `pnpm jvm:build` compiles the Java and Kotlin regions, and `pnpm jvm:test` runs them
// against PostgreSQL. `pnpm dotnet:build` compiles the C# regions, and `pnpm dotnet:test` runs
// them against PostgreSQL. Every fence in one of these languages and every landing snippet in
// Rust, Ruby, Java, Kotlin, or C# must equal one region after both lose their common indentation,
// and every region must appear somewhere, so a page cannot carry code that no compiler or test
// saw. A formatter can leave blank lines before `docs:end`, and the region does not include them.
function dedent(code: string): string {
  const lines = code.split("\n");
  const indent = Math.min(
    ...lines.filter((line) => line.trim() !== "").map((line) => line.match(/^ */)![0].length),
  );
  return lines.map((line) => (line.trim() === "" ? "" : line.slice(indent))).join("\n");
}

function sourceFiles(directory: string, extension: string): string[] {
  return (
    readdirSync(resolve(repositoryRoot, directory), { recursive: true })
      .filter((entry): entry is string => typeof entry === "string" && entry.endsWith(extension))
      // The .NET build writes generated sources into obj/ and bin/ beside each project.
      .filter((entry) => !entry.split("/").some((part) => part === "obj" || part === "bin"))
      .map((entry) => resolve(repositoryRoot, directory, entry))
      .toSorted()
  );
}

// The Java, Kotlin, and C# fences also appear in the architecture pages and the READMEs. The scan skips
// `docs/decisions/`, because a decision record keeps the design at the time of its decision.
const jvmFencePaths = [
  ...new Set([
    ...goFencePaths,
    ...readdirSync(resolve(repositoryRoot, "docs"), { recursive: true })
      .filter((entry): entry is string => typeof entry === "string" && entry.endsWith(".md"))
      .map((entry) => `docs/${entry}`)
      .filter((path) => !path.startsWith("docs/decisions/")),
    "README.md",
    ...readdirSync(repositoryRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => `${entry.name}/README.md`)
      .filter((path) => existsSync(resolve(repositoryRoot, path))),
  ]),
].toSorted();

const languageAliases = {
  rust: ["rs"],
  ruby: ["rb"],
  java: [],
  kotlin: ["kt", "kts"],
  csharp: ["cs"],
} as const satisfies Record<string, readonly string[]>;

function assertDocumentationRegions(
  language: "rust" | "ruby" | "java" | "kotlin" | "csharp",
  label: string,
  examplesDirectory: string,
  extension: string,
  comment: string,
  fencePaths: readonly string[],
) {
  const regions = new Map<string, string>();
  for (const path of sourceFiles(examplesDirectory, extension)) {
    const source = readFileSync(path, "utf8");
    for (const region of source.matchAll(
      new RegExp(
        `^[ \\t]*${comment} docs:start (\\S+)[ \\t]*\\n([\\s\\S]*?)\\n+[ \\t]*${comment} docs:end[ \\t]*$`,
        "gm",
      ),
    )) {
      if (regions.has(region[1]!))
        throw new Error(`${label} docs region ${region[1]} is duplicated`);
      regions.set(region[1]!, dedent(region[2]!));
    }
  }
  if (regions.size === 0) throw new Error(`${examplesDirectory} has no documentation regions`);

  const used = new Set<string>();
  const regionBySource = new Map([...regions].map(([name, code]) => [code, name]));
  // A fence of four or more backticks, a tilde fence, an info string after the language, or a
  // short language name also opens a code block. The check reads only a bare three-backtick fence,
  // so it refuses every other opening rather than skip that block.
  const names = [language, ...languageAliases[language]].join("|");
  for (const fencePath of fencePaths) {
    const source = readFileSync(resolve(repositoryRoot, fencePath), "utf8");
    const backticks = "`".repeat(3);
    const declared = [
      ...source.matchAll(new RegExp(`^[ \\t]*(?:\`{3,}|~{3,})[ \\t]*(?:${names})\\b`, "gm")),
    ].length;
    const fences = [
      ...source.matchAll(
        new RegExp(
          `^([ \\t]*)${backticks}${language}\\n([\\s\\S]*?)\\n[ \\t]*${backticks}[ \\t]*$`,
          "gm",
        ),
      ),
    ];
    if (fences.length !== declared) {
      throw new Error(`${fencePath} has a ${label} fence this check could not read`);
    }
    for (const [index, fence] of fences.entries()) {
      const region = regionBySource.get(dedent(fence[2]!));
      if (region === undefined) {
        throw new Error(
          `${fencePath} ${label} example ${index + 1} matches no docs region in ${examplesDirectory}`,
        );
      }
      used.add(region);
    }
  }
  // The landing page's snippets are strings in lib/landing-snippets.ts, not fences, so each one has
  // to equal a region verbatim.
  for (const [snippet, snippetLanguage] of Object.entries(landingSnippetLanguages)) {
    if (snippetLanguage !== language) continue;
    const region = regionBySource.get(landingSnippets[snippet as LandingSnippetId]);
    if (region === undefined) {
      throw new Error(`landing snippet ${snippet} matches no docs region in ${examplesDirectory}`);
    }
    used.add(region);
  }
  for (const name of regions.keys()) {
    if (!used.has(name)) throw new Error(`${label} docs region ${name} appears on no page`);
  }
}

assertDocumentationRegions("rust", "Rust", "rust/examples", ".rs", "//", goFencePaths);
assertDocumentationRegions("ruby", "Ruby", "ruby/examples", ".rb", "#", goFencePaths);
assertDocumentationRegions("java", "Java", "jvm/examples/src/main", ".java", "//", jvmFencePaths);
assertDocumentationRegions("kotlin", "Kotlin", "jvm/examples/src/main", ".kt", "//", jvmFencePaths);
assertDocumentationRegions(
  "csharp",
  "C#",
  "dotnet/examples/Workhorse.Examples",
  ".cs",
  "//",
  jvmFencePaths,
);

// Each Python and Go landing snippet is a whole module, so it is a file of its own in
// `python/tests/landing_snippets/` or `go/internal/landing/`, named after its snippet. These are
// test fixtures, not examples: an example opens with a header comment, and a snippet must not. The
// tests of each language run those files against PostgreSQL. A file must equal its snippet, and
// every file other than a test must be a snippet, so the page cannot carry code that no test ran.
for (const [language, directory, extension, suffix] of [
  ["python", "python/tests/landing_snippets", ".py", "Python"],
  ["go", "go/internal/landing", ".go", "Go"],
] as const) {
  const expected = new Map<string, string>();
  for (const [snippet, snippetLanguage] of Object.entries(landingSnippetLanguages)) {
    if (snippetLanguage !== language) continue;
    if (!snippet.endsWith(suffix))
      throw new Error(`landing snippet ${snippet} is not named *${suffix}`);
    const file = snippet
      .slice(0, -suffix.length)
      .replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    expected.set(`${file}${extension}`, `${landingSnippets[snippet as LandingSnippetId]}\n`);
  }
  const files = readdirSync(resolve(repositoryRoot, directory)).filter(
    (file) =>
      file.endsWith(extension) && !file.endsWith(`_test${extension}`) && !file.startsWith("test_"),
  );
  for (const file of files) {
    if (!expected.has(file)) throw new Error(`${directory}/${file} is no landing snippet`);
  }
  for (const [file, source] of expected) {
    const path = resolve(repositoryRoot, directory, file);
    if (!existsSync(path) || readFileSync(path, "utf8") !== source) {
      throw new Error(`${directory}/${file} does not equal its landing snippet`);
    }
  }
}

// Go fences stay gofmt-checked fragments, so a Go fence need not match a region. A Go example whose
// error handling is the point lives instead as a `docs:start <name>` region in a tested example
// under `go/examples/`, and each page named here must carry that region verbatim.
const goRegionPages: Record<string, string[]> = {
  "transactional-enqueue": [
    "docs/guides/200-transactional-enqueue.md",
    "site/content/docs/enqueue.mdx",
  ],
};
const goRegions = new Map<string, string>();
for (const example of readdirSync(resolve(repositoryRoot, "go/examples"), { recursive: true })) {
  if (typeof example !== "string" || !example.endsWith(".go")) continue;
  const source = readFileSync(resolve(repositoryRoot, "go/examples", example), "utf8");
  for (const region of source.matchAll(
    /^\/\/ docs:start (\S+)[ \t]*\n([\s\S]*?)\n+\/\/ docs:end[ \t]*$/gm,
  )) {
    if (goRegions.has(region[1]!)) throw new Error(`Go docs region ${region[1]} is duplicated`);
    goRegions.set(region[1]!, region[2]!);
  }
}
for (const [name, pages] of Object.entries(goRegionPages)) {
  const code = goRegions.get(name);
  if (code === undefined) throw new Error(`go/examples has no docs region ${name}`);
  for (const page of pages) {
    const source = readFileSync(resolve(repositoryRoot, page), "utf8");
    const backticks = "`".repeat(3);
    const fences = source.matchAll(
      new RegExp(`^[ \\t]*${backticks}go\\n([\\s\\S]*?)\\n[ \\t]*${backticks}[ \\t]*$`, "gm"),
    );
    if (![...fences].some((fence) => dedent(fence[1]!) === code)) {
      throw new Error(`${page} does not carry Go docs region ${name} from go/examples`);
    }
  }
}
for (const name of goRegions.keys()) {
  if (!(name in goRegionPages)) throw new Error(`Go docs region ${name} names no page`);
}

// Every tab group that carries Go carries Rust, Ruby, Java, Kotlin, and C# in that order, except where
// that SDK has no example on the page yet. Every tab group that carries Java also carries C#, also
// when it has no Go tab. Each exclusion names the Issue that removes it, and an exclusion a page no
// longer needs fails the check.
const rustPendingPages: Record<string, string> = {};
const rustPendingExamples: Record<string, string> = {};
const rubyPendingPages: Record<string, string> = {};
const rubyPendingExamples: Record<string, string> = {};
const jvmPendingPages: Record<string, string> = {};
const jvmPendingExamples: Record<string, string> = {};
const csharpPendingPages: Record<string, string> = {};
const csharpPendingExamples: Record<string, string> = {};
for (const name of readdirSync(resolve(siteRoot, "content/docs")).filter((entry) =>
  entry.endsWith(".mdx"),
)) {
  const source = readFileSync(resolve(siteRoot, "content/docs", name), "utf8");
  const sections = name === "examples.mdx" ? examplePatterns : [source];
  for (const section of sections) {
    const title = name === "examples.mdx" ? section.match(/^## (.+)$/m)![1]! : undefined;
    // Each group is its item list and its body, so a tab that sits in the wrong group fails.
    const groups = [...section.matchAll(/<Tabs items=\{\[([^\]]*)\]\}>([\s\S]*?)<\/Tabs>/g)].map(
      (match) => ({ items: match[1]!, body: match[2]! }),
    );
    if (groups.length !== section.split("<Tabs ").length - 1) {
      throw new Error(`${name} has a tab group this check could not read`);
    }
    const goGroups = groups.filter((group) => group.items.includes('"Go"'));
    const javaGroups = groups.filter((group) => group.items.includes('"Java"'));
    const label = title === undefined ? name : `${name} ${title}`;
    for (const [tab, suffix, pendingPages, pendingExamples] of [
      [
        "Rust",
        /"Go", "Rust"(?:, "Ruby")?(?:, "Java", "Kotlin")?(?:, "C#")?$/,
        rustPendingPages,
        rustPendingExamples,
      ],
      [
        "Ruby",
        /"Rust", "Ruby"(?:, "Java", "Kotlin")?(?:, "C#")?$/,
        rubyPendingPages,
        rubyPendingExamples,
      ],
      ["Java", /"Ruby", "Java", "Kotlin"(?:, "C#")?$/, jvmPendingPages, jvmPendingExamples],
      ["Kotlin", /"Ruby", "Java", "Kotlin"(?:, "C#")?$/, jvmPendingPages, jvmPendingExamples],
      ["C#", /"Java", "Kotlin", "C#"$/, csharpPendingPages, csharpPendingExamples],
    ] as const) {
      const pending = title === undefined ? pendingPages[name] : pendingExamples[title];
      // C# follows the Java tab, so a Java group without Go also needs C#.
      const [baseTab, baseGroups] = tab === "C#" ? ["Java", javaGroups] : ["Go", goGroups];
      const tabGroups = baseGroups.filter((group) => suffix.test(group.items));
      if (pending !== undefined) {
        if (baseGroups.length === 0 || tabGroups.length === baseGroups.length) {
          throw new Error(`${label} no longer needs its pending-${tab} exclusion (${pending})`);
        }
      } else if (tabGroups.length !== baseGroups.length) {
        throw new Error(`${label} has a tab group with ${baseTab} but no ${tab}`);
      }
      for (const [index, group] of groups.entries()) {
        const listed = group.items.includes(`"${tab}"`) ? 1 : 0;
        if (group.body.split(`<Tab value="${tab}">`).length - 1 !== listed) {
          throw new Error(
            `${label} tab group ${index + 1} ${listed ? "needs exactly one" : "lists no"} ${tab} tab`,
          );
        }
      }
    }
  }
}

// The agent playbook page names SDK identifiers in prose that no compiler sees. Tier 1 is the
// compilation of its `verify` fences below. Tier 2 requires every backticked identifier the prose
// attributes to a language to appear in that language's `verify` fence on the same page, or in the
// page's one Rust or Ruby fence, which the docs-region check above ties to an executed example. Tier 3
// admits the identifiers no fence exercises through a fixed allowlist, and each entry names the
// source file that must still define it.
type PlaybookLanguage = "ts" | "python" | "go" | "rust" | "ruby";
const playbookLanguageNames: Record<string, PlaybookLanguage> = {
  TypeScript: "ts",
  Python: "python",
  Go: "go",
  Rust: "rust",
  Ruby: "ruby",
};
const playbookLanguagePattern = /TypeScript|Python|Go|Rust|Ruby/g;
// Identifiers named in the playbook's prose that its fences do not exercise, paired with the source
// file that defines each one. An entry the prose no longer needs fails the check, so the list cannot
// outlive the sentence it serves.
const playbookProseAllowlist: Record<string, string> = {
  // The example never asserts schema compatibility, because the schema is installed by deployment.
  assertSchemaCompatible: "typescript/core/src/schema.ts",
  assert_schema_compatible: "python/src/workhorse/compatibility.py",
  AssertSchemaCompatible: "go/compatibility.go",
  assert_compatible: "rust/src/admin.rs",
  // Enqueue bounds the example does not set. Prose with no language attribution is read as the
  // TypeScript spelling, which is the spelling the cross-SDK pages lead with.
  deadline: "typescript/core/src/types.ts",
  executionTimeoutMs: "typescript/core/src/types.ts",
};
const playbookFences = Object.fromEntries(
  (["ts", "python", "go", "rust", "ruby"] as const).map((language) => {
    const fence = "`".repeat(3);
    const info = language === "rust" || language === "ruby" ? language : `${language} verify`;
    const matches = [
      ...agentIntegrationSource.matchAll(
        new RegExp(`${fence}${info}\\n([\\s\\S]*?)\\n {0,4}${fence}`, "g"),
      ),
    ];
    if (matches.length !== 1) {
      throw new Error(`for-ai-agents.mdx must hold exactly one ${info} fence`);
    }
    return [language, matches[0]![1]!];
  }),
) as Record<PlaybookLanguage, string>;
const playbookProse = agentIntegrationSource
  .replace(/^---\n[\s\S]*?\n---\n/, "")
  .replace(/^ {0,4}`{3}[^\n]*\n[\s\S]*?\n {0,4}`{3}$/gm, "");
const playbookSentences = playbookProse
  .split(/\n\s*\n/)
  .flatMap((paragraph) => paragraph.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/));
const consultedAllowlist = new Set<string>();

function playbookProseLanguages(sentence: string, start: number, end: number): PlaybookLanguage[] {
  // "`name` in TypeScript and Python" attributes the span to the languages that follow it. Failing
  // that, the nearest language named earlier in the sentence owns it, as in "Go wraps ... `name`".
  const following = sentence
    .slice(end)
    .match(
      /^ in ((?:(?:TypeScript|Python|Go|Rust|Ruby)(?:,? (?:and|or) |, ))*(?:TypeScript|Python|Go|Rust|Ruby))/,
    );
  const attributed = following
    ? [...following[1]!.matchAll(playbookLanguagePattern)].map((match) => match[0])
    : [...sentence.slice(0, start).matchAll(playbookLanguagePattern)].slice(-1).map((m) => m[0]);
  return attributed.length > 0 ? attributed.map((name) => playbookLanguageNames[name]!) : ["ts"];
}

function playbookFenceUses(fence: string, identifier: string): boolean {
  // `Admin.getTask` is satisfied by `new Admin(pool).getTask(taskId)`: the member must appear as a
  // whole word, and each qualifier may end a longer name such as `NewAdmin`. Rust paths qualify
  // with `::`.
  const segments = identifier.replace(/\(.*\)$/, "").split(/\.|::/);
  const member = segments.pop()!;
  return (
    new RegExp(`\\b${member}\\b`).test(fence) &&
    segments.every((qualifier) => new RegExp(`${qualifier}\\b`).test(fence))
  );
}

for (const sentence of playbookSentences) {
  for (const match of sentence.matchAll(/`([^`]+)`/g)) {
    const span = match[1]!;
    if (!/^[A-Za-z_](?:[\w.]|::)*(?:\([^()]*\))?$/.test(span)) continue;
    for (const language of playbookProseLanguages(
      sentence,
      match.index,
      match.index + match[0].length,
    )) {
      if (playbookFenceUses(playbookFences[language], span)) continue;
      const sourcePath = playbookProseAllowlist[span];
      if (sourcePath === undefined) {
        throw new Error(
          `for-ai-agents.mdx names ${span} for ${language} but no ${language} fence on the page uses it`,
        );
      }
      consultedAllowlist.add(span);
      const source = readFileSync(resolve(repositoryRoot, sourcePath), "utf8");
      if (!new RegExp(`\\b${span}\\b`).test(source)) {
        throw new Error(`for-ai-agents.mdx names ${span}, which ${sourcePath} no longer defines`);
      }
    }
  }
}
for (const name of Object.keys(playbookProseAllowlist)) {
  if (!consultedAllowlist.has(name)) {
    throw new Error(`for-ai-agents.mdx no longer needs the allowlist entry for ${name}`);
  }
}

function verifiedDocumentationExamples(language: "ts" | "python" | "go"): string[] {
  const fence = "`".repeat(3);
  const pattern = new RegExp(`${fence}${language} verify\\n([\\s\\S]*?)\\n {0,4}${fence}`, "g");
  const examples = documentationSources.flatMap((source) =>
    [...source.matchAll(pattern)].map((match) => match[1]!.replace(/^ {4}/gm, "")),
  );
  if (examples.length === 0) throw new Error(`documentation has no verified ${language} example`);
  return examples;
}

const temporaryRoot = mkdtempSync(resolve(tmpdir(), "workhorse-doc-examples-"));
try {
  const typeScriptExamples = verifiedDocumentationExamples("ts");
  const typeScriptPaths: string[] = [];
  for (const [index, example] of typeScriptExamples.entries()) {
    const typeScriptPath = resolve(temporaryRoot, `example-${index}.ts`);
    writeFileSync(typeScriptPath, `${example}\n`);
    typeScriptPaths.push(typeScriptPath);
  }
  writeFileSync(resolve(temporaryRoot, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    resolve(temporaryRoot, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          noUncheckedIndexedAccess: true,
          baseUrl: repositoryRoot,
          paths: {
            "@stablemates/workhorse": ["typescript/core/src/index.ts"],
          },
        },
        files: typeScriptPaths,
      },
      null,
      2,
    )}\n`,
  );

  const pythonExamples = [
    ...verifiedDocumentationExamples("python"),
    ...Object.entries(landingSnippetLanguages)
      .filter(([, language]) => language === "python")
      .map(([snippet]) => landingSnippets[snippet as LandingSnippetId]),
  ];
  const pythonPaths: string[] = [];
  for (const [index, example] of pythonExamples.entries()) {
    const pythonPath = resolve(temporaryRoot, `example-${index}.py`);
    writeFileSync(pythonPath, `${example}\n`);
    pythonPaths.push(pythonPath);
  }

  writeFileSync(
    resolve(temporaryRoot, "go.mod"),
    `module workhorse-doc-example\n\ngo ${supportManifest.support.go.minimum}\n\nrequire github.com/stablemates/workhorse/go v0.0.0\n\nreplace github.com/stablemates/workhorse/go => ${resolve(repositoryRoot, "go")}\n`,
  );
  const goExamples = [
    ...verifiedDocumentationExamples("go"),
    ...Object.entries(landingSnippetLanguages)
      .filter(([, language]) => language === "go")
      .map(([snippet]) => landingSnippets[snippet as LandingSnippetId]),
  ];
  const goPaths: string[] = [];
  for (const [index, example] of goExamples.entries()) {
    const goPath = resolve(temporaryRoot, `example-${index}.go`);
    writeFileSync(goPath, `${example}\n`);
    const formattingDiff = execFileSync("gofmt", ["-d", goPath], { encoding: "utf8" });
    if (formattingDiff) {
      throw new Error(`Go example ${index} is not gofmt-formatted:\n${formattingDiff}`);
    }
    goPaths.push(goPath);
  }

  await execFileAsync("go", ["mod", "tidy"], { cwd: temporaryRoot });
  await inParallel([
    () => execFileAsync("tsc", ["--project", resolve(temporaryRoot, "tsconfig.json")]),
    () =>
      execFileAsync("uv", [
        "run",
        "--project",
        resolve(repositoryRoot, "python"),
        "ruff",
        "format",
        "--check",
        ...pythonPaths,
      ]),
    () =>
      execFileAsync("uv", [
        "run",
        "--project",
        resolve(repositoryRoot, "python"),
        "mypy",
        ...pythonPaths,
      ]),
    ...goPaths.map(
      (goPath) => () =>
        execFileAsync("go", ["test", "-mod=readonly", goPath], { cwd: temporaryRoot }),
    ),
  ]);
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true });
}
