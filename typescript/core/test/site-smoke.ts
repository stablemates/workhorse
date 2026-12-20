import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { resolve } from "node:path";
import { CLI_COMMANDS } from "../src/cli/surface.js";
import { WORKHORSE_VERSION } from "../src/version.js";
import {
  agentEntryPointHopBound,
  assertAgentEntryPointReachable,
  crawlableBody,
  type CrawlSurface,
} from "./agent-entrypoint-crawl.js";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const siteConfig = { url: "https://workhorse.run" } as const;
const port = 32_000 + Math.floor(Math.random() * 1_000);
const baseUrl = `http://127.0.0.1:${port}`;

function assertIncludesTokens(body: string, page: string, tokens: readonly string[]): void {
  for (const token of tokens) {
    if (!body.includes(token)) throw new Error(`${page} omitted required token ${token}`);
  }
}

const site = spawn("pnpm", ["--filter", "@stablemates/workhorse-site", "start"], {
  cwd: repositoryRoot,
  env: {
    ...process.env,
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
  },
  detached: process.platform !== "win32",
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
for (const stream of [site.stdout!, site.stderr!]) {
  stream.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    output += text;
    process.stdout.write(text);
  });
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (site.exitCode !== null) throw new Error(`Documentation site exited early\n${output}`);
    try {
      const response = await fetch(baseUrl);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // The static preview server can refuse connections briefly while it starts.
    }
    await sleep(50);
  }
  if (!ready) throw new Error(`Timed out waiting for documentation site\n${output}`);

  // `/` is the landing page; every documentation destination lives in the
  // docs sidebar.
  const expectations = [
    ["/", ["Workhorse", "Postgres", "quickstart", "derby", "G-9NC8FKZPVB"]],
    ["/docs", ["Workhorse", "PostgreSQL"]],
    ["/docs/api", ["API overview", `Workhorse version ${WORKHORSE_VERSION}`]],
    ["/docs/for-ai-agents", ["TypeScript", "Python", "Go"]],
    // The playbook's remedy for a non-restart-safe external effect is a
    // checkpoint. A rewrite that drops the word drops the one mistake a
    // recorded baseline session actually made. The page also states the
    // `Accept` route to the twin (ADR 0062); it once said the opposite, and
    // the entry point cannot contradict the origin.
    [
      "/docs/for-ai-agents.md",
      ["TypeScript", "Python", "Go", "checkpoint", "`Accept: text/markdown`"],
    ],
    ["/docs/integrations", ["Verified", "Documented", "Tested against drizzle-orm"]],
    ["/docs/integrations.md", ["Databases and ORMs", "Tested against drizzle-orm"]],
    ["/docs/quickstart", ["quickstart", "worker"]],
    ["/docs/releases", ["TypeScript", "Python", "Go", "current line"]],
    // The twin expands every language tab inline, so an agent that fetches it
    // sees the Python install the HTML hides behind a tab control.
    ["/docs/quickstart.md", ["**TypeScript**", "**Python**", "**Go**", "pip install"]],
    ["/docs/retries", ["retry", "backoff"]],
    ["/llms.txt", ["llms-full.txt", "/docs/quickstart.md"]],
    // The trust pages (ADR 0062) and their twins. An agent verifying the
    // publisher reads these by name, so each has to exist with real content.
    ["/about", ["Stablemates", "Apache", "Semantic Versioning"]],
    ["/about.md", ["# About Workhorse", "Stablemates", "Apache"]],
    [
      "/contact",
      [
        "support@workhorse.run",
        "github.com/stablemates/workhorse/issues",
        "security/advisories/new",
      ],
    ],
    ["/contact.md", ["# Contact", "support@workhorse.run", "security/advisories/new"]],
    [
      "/devtools",
      [
        'href="/devtools-privacy"',
        '<img alt="The panel links',
        '<img alt="The first attempt',
        "pnpm demo:devtools",
      ],
    ],
    [
      "/devtools.md",
      [
        "# Workhorse DevTools",
        "/devtools-privacy",
        "/screenshots/devtools-actions.png",
        "/screenshots/devtools-attempts.png",
        "pnpm demo:devtools",
      ],
    ],
    ["/devtools-privacy", ["Limited Use", "support@workhorse.run", 'href="/privacy"']],
    [
      "/devtools-privacy.md",
      ["# Workhorse DevTools privacy notice", "Limited Use", "support@workhorse.run"],
    ],
    ["/privacy", ["G-9NC8FKZPVB", "Cloudflare", "Anton Orel", "two months"]],
    [
      "/privacy.md",
      ["# Privacy notice", "G-9NC8FKZPVB", "support@workhorse.run", "12 September 2026"],
    ],
    // The 404 page and the two 404 bodies. The preview server serves them as
    // files at 200; nginx serves them with status 404 through error_page.
    ["/not-found", ["This page does not exist", 'name="robots" content="noindex"']],
    ["/404.md", ["# 404", "/llms.txt", "/docs/for-ai-agents.md", "/sitemap.xml"]],
    ["/404.json", ['"code": "not_found"', "/llms.txt"]],
    ["/openapi.json", ['"openapi": "3.1', "dashboard_tasks", '"components"']],
    ["/llms-full.txt", ["https://workhorse.run/docs/quickstart", "Queue.enqueue"]],
    ["/robots.txt", ["Sitemap"]],
    ["/sitemap.xml", ["<urlset"]],
  ] as const;

  const root = await fetch(`${baseUrl}/`, { redirect: "manual" });
  if (root.status !== 200 && !(root.status >= 300 && root.status < 400)) {
    throw new Error(`The site root returned ${root.status}`);
  }

  for (const [path, tokens] of expectations) {
    const response = await fetch(`${baseUrl}${path}`);
    const body = await response.text();
    if (!response.ok) throw new Error(`${path} returned ${response.status}\n${body}`);
    for (const token of tokens) {
      if (!body.toLowerCase().includes(token.toLowerCase())) {
        throw new Error(`${path} omitted required token ${token}`);
      }
    }
  }

  // Agents enter through the public site, repository and package READMEs, or
  // an arbitrary documentation page. Follow the links exactly as published,
  // but map every workhorse.run request onto this built preview. This keeps the
  // proof deterministic and prevents the crawl from touching the network.
  const publicSite = new URL(siteConfig.url);
  const builtSurface = async (name: string, path: string): Promise<CrawlSurface> => {
    const response = await fetch(`${baseUrl}${path}`);
    const body = await response.text();
    if (!response.ok) throw new Error(`${name} returned ${response.status}`);
    return { body, name, url: new URL(path, publicSite) };
  };
  const readmeSurface = async (name: string, path: string): Promise<CrawlSurface> => ({
    body: await readFile(resolve(repositoryRoot, path), "utf8"),
    name,
    url: new URL(`https://github.com/stablemates/workhorse/blob/main/${path}`),
  });
  const crawlSurfaces = await Promise.all([
    builtSurface("site landing page", "/"),
    builtSurface("robots.txt", "/robots.txt"),
    readmeSurface("root README", "README.md"),
    readmeSurface("TypeScript README", "typescript/core/README.md"),
    readmeSurface("Python README", "python/README.md"),
    readmeSurface("Go README", "go/README.md"),
    builtSurface("documentation page (/docs/quickstart)", "/docs/quickstart"),
  ]);
  await assertAgentEntryPointReachable(
    crawlSurfaces,
    async (url) => {
      if (url.origin !== publicSite.origin) {
        throw new Error(`The local agent entry point crawl tried to fetch ${url.href}`);
      }
      return crawlableBody(await fetch(`${baseUrl}${url.pathname}${url.search}`));
    },
    publicSite.origin,
    agentEntryPointHopBound,
  );

  // `expectations` proves a page contains something. A twin has to prove the
  // opposite: that no MDX tag survived the transform. Sweep every page the
  // generator wrote rather than a sample, because one unexpanded page is one
  // agent reading markup where it expected code.
  const docsIndex = JSON.parse(
    await readFile(resolve(repositoryRoot, "site/.source/docs-index.json"), "utf8"),
  ) as { pages: Record<string, { url: string }> };
  const twinPaths = Object.values(docsIndex.pages).map((page) =>
    // `index` is served at `/docs`, so its twin is `/docs.md`.
    page.url === "/docs" ? "/docs.md" : `${page.url}.md`,
  );
  if (twinPaths.length === 0) throw new Error("The docs index listed no pages to sweep");

  const forbidden = [
    ...twinPaths.map((path) => [path, ["<Tab"]] as const),
    ["/llms-full.txt", ["<Tab"]] as const,
  ] as const;

  for (const [path, tokens] of forbidden) {
    const response = await fetch(`${baseUrl}${path}`);
    const body = await response.text();
    if (!response.ok) throw new Error(`${path} returned ${response.status}`);
    for (const token of tokens) {
      if (body.includes(token)) throw new Error(`${path} still carries the MDX tag ${token}`);
    }
  }

  // Every documentation link in the playbook must reach a twin, because the page
  // is read by agents that cannot open a language tab. A link to the HTML page
  // costs the reader two of its three languages, so assert the suffix and then
  // prove each target actually resolves.
  const playbook = await (await fetch(`${baseUrl}/docs/for-ai-agents.md`)).text();
  assertIncludesTokens(playbook, "The agent playbook", ["/docs/compatibility.md", "callback"]);
  const playbookLinks = [...playbook.matchAll(/\]\((\/docs\/[^)\s]+)\)/g)].map(
    (match) => match[1]!,
  );
  if (playbookLinks.length === 0) {
    throw new Error("The agent playbook carried no documentation links to check");
  }
  for (const link of playbookLinks) {
    if (!link.endsWith(".md")) {
      throw new Error(`The agent playbook links ${link}, which is not a Markdown twin`);
    }
    const linked = await fetch(`${baseUrl}${link}`);
    if (!linked.ok)
      throw new Error(`The agent playbook links ${link}, which returned ${linked.status}`);
  }

  // The file is one copy of every documentation page, so it tracks the corpus:
  // SM-1151 deliberately recalibrated it after the mapped pages took on their guides' scenarios
  // and reference blocks: 69 Markdown twins, 1012065 twin bytes and 1011823 generated bytes,
  // each twin included once.
  // The SM-1151 bound of 1265000 bytes sat about a quarter above that, because a generator
  // that starts repeating content roughly doubles the file while a new page adds a few KB.
  // By SM-1411 the corpus had grown to 72 pages and 1260147 bytes. The generator then removed
  // table alignment padding from the file, which gave 1192543 bytes and kept every cell.
  // For SM-1480, the Java and Kotlin tabs of SM-1464 give 72 pages and 1269332 bytes, with no
  // repeated content. The bound is 1269332 bytes times 1.25.
  // Site smoke is skipped on main pushes, so raise this deliberately rather than
  // to clear whichever pull request happens to add the page that crosses it.
  // To raise the bound, do these steps in a separate commit:
  // 1. Measure the file.
  // 2. Record the page count and the measured size here.
  // 3. Set the bound to the measured size times 1.25.
  const llmsFullText = await (await fetch(`${baseUrl}/llms-full.txt`)).text();
  const llmsFullBytes = Buffer.byteLength(llmsFullText, "utf8");
  const baseline = { pages: 76, bytes: 1_616_163 };
  if (llmsFullBytes > Math.floor(baseline.bytes * 1.25)) {
    throw new Error(
      `llms-full.txt grew to ${llmsFullBytes} bytes, well past its ${baseline.pages}-page, ${baseline.bytes}-byte shape`,
    );
  }
  // ADR 0104 keeps the comparison pages out of the full file. Each comparison page adds tables
  // that an agent integrating Workhorse does not need.
  if (llmsFullText.includes("Canonical source: https://workhorse.run/docs/compare")) {
    throw new Error("llms-full.txt contains a comparison page, which ADR 0104 keeps out");
  }

  // The router's lead is the prose above its first `##`. It has to name the
  // entry point, the `.md` rule, and the Installation page, and the size it
  // states for `llms-full.txt` has to be the size the file actually has, so a
  // generator that types the number instead of measuring it fails here.
  const llmsLead = (await (await fetch(`${baseUrl}/llms.txt`)).text()).split("\n## ")[0]!;
  const grantsPage = `${siteConfig.url}/docs/compatibility.md`;
  assertIncludesTokens(llmsLead, "The llms.txt lead", [
    grantsPage,
    "https://workhorse.run/docs/for-ai-agents.md",
    "Append `.md` to any page URL",
    "https://workhorse.run/docs/installation.md",
    `about ${Math.round(llmsFullBytes / 1000)} KB`,
  ]);
  // The full file carries its own lead rather than a copy of the router's: it
  // points back at the index and states the version rule for the install
  // commands it contains.
  assertIncludesTokens(llmsFullText.split("\n## ")[0]!, "The llms-full.txt lead", [
    grantsPage,
    "every documentation page in one download",
    "https://workhorse.run/llms.txt",
    "name no version",
  ]);

  const forkProcedure = "reuse-a-verified-result-instead-of-redrive";
  const forkPage = await (await fetch(`${baseUrl}/docs/dead-letters`)).text();
  assertIncludesTokens(forkPage, "Dead letters", [
    `href="#${forkProcedure}"`,
    `id="${forkProcedure}"`,
  ]);
  for (const [page, tokens] of Object.entries({
    "dead-letters": [
      `](#${forkProcedure})`,
      "previewCheckpointFork",
      "forkFromCheckpoint",
      "getCheckpointForkLineage",
      "already_forked",
    ],
    signals: ["whether Workhorse accepted the first send"],
    "child-tasks": ["deliveryError", "workhorse.pending_child_cancellation"],
    dashboard: [
      "HTTPS sessions",
      "never in the inspected page",
      "Pairing does not start recording",
      "authenticated metadata stream",
      "On `gap`, mark the break and replace the view with the next `snapshot`",
      "unique keys after decoding JSON escapes",
      "1,000 characters after an optional leading minus sign",
      "rounds to infinity exceeds the double range",
      "BAD_REQUEST",
    ],
    compatibility: [
      "DurableKind",
      "EnqueueIdempotencyConflictField",
      "DashboardSignalTaskResult['status']",
      "checkpoint_permit_scheduled",
      "checkpoint_permit_elapsed",
      "WorkhorseLogEvent",
      "HandlerContext",
      "runChildrenAllIn",
      "cooldownUntil",
      "upgrading.md#function-grants-for-restricted-callers",
      "task_fork_barrier",
      "callback_failed",
      "42501",
    ],
  })) {
    const path = `/docs/${page}.md`;
    const twin = await (await fetch(`${baseUrl}${path}`)).text();
    assertIncludesTokens(twin, path, tokens);
    assertIncludesTokens(llmsFullText, "llms-full.txt", tokens);
  }

  // The router's three agent sections (ADR 0062): when to reach for Workhorse,
  // the command line, and the machine-readable files. The CLI list is checked
  // against the binary's own declaration, so a new command cannot ship unlisted.
  const llmsText = await (await fetch(`${baseUrl}/llms.txt`)).text();
  const illustratedPages = {
    "handler-changes": ["handler-version"],
    workers: ["worker-identity"],
    "child-tasks": ["named-joins", "child-cancellation"],
    signals: ["signal-inbox"],
    "durable-execution": ["continue-as-new", "rate-limits-checkpoint-permit"],
    "dead-letters": ["checkpoint-fork"],
    dashboard: ["dashboard-task-details"],
    operations: ["statistics-export"],
    "rate-limits": [
      "rate-limits-claim-spacing",
      "rate-limits-weighted-cost",
      "rate-limits-shared-cooldown",
      "rate-limits-checkpoint-permit",
    ],
  };
  for (const [page, names] of Object.entries(illustratedPages)) {
    const path = `/docs/${page}.md`;
    const twin = await (await fetch(`${baseUrl}${path}`)).text();
    const entry = llmsText
      .split(/\n- /)
      .find((line) => line.includes(`](${siteConfig.url}${path}):`));
    for (const name of names) {
      const url = `${siteConfig.url}/diagrams/${name}-light.png`;
      const image = twin
        .split("\n")
        .find((line) => line.startsWith("![") && line.endsWith(`](${url})`));
      if (!image || !entry?.includes(image.slice(1)) || !llmsFullText.includes(image)) {
        throw new Error(
          `Expected the same diagram and description for ${name} in ${path}, llms.txt and llms-full.txt`,
        );
      }
      const response = await fetch(`${baseUrl}/diagrams/${name}-light.png`);
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/png")) {
        throw new Error(`Missing diagram: ${url}`);
      }
      await response.body?.cancel();
    }
  }
  assertIncludesTokens(llmsText, "llms.txt", [
    "Java and Kotlin on the JVM, and C# on .NET",
    "## When to use Workhorse",
    "## Command line",
    "## Machine-readable",
    `${siteConfig.url}/openapi.json`,
    "npm exec --no -- workhorse",
    ...CLI_COMMANDS.map((command) => `- \`workhorse ${command.name}\`: `),
  ]);
  if (/npx workhorse\b/.test(llmsText)) {
    throw new Error("llms.txt recommends the bare `npx workhorse` form");
  }
  for (const page of ["/about", "/contact", "/privacy"]) {
    if (llmsText.includes(`${siteConfig.url}${page}`)) {
      throw new Error(`llms.txt lists the trust page ${page}, which is not documentation`);
    }
  }

  // Each trust page carries at least the audit's minimum of real text once the
  // markup is gone, and its twin negotiates like any other page's.
  for (const page of ["/about", "/contact", "/privacy"]) {
    const twin = await (await fetch(`${baseUrl}${page}.md`)).text();
    const text = twin.replace(/^---[\s\S]*?---\n/, "").replace(/[#>*`[\]()]/g, "");
    if (text.length < 500) {
      throw new Error(`${page}.md carries ${text.length} characters of text, under the 500 floor`);
    }
  }

  // The OpenAPI document is the tracked artifact, copied and not rewritten.
  const openapi = JSON.parse(await (await fetch(`${baseUrl}/openapi.json`)).text()) as {
    openapi: string;
    paths: Record<string, unknown>;
  };
  const manifest = JSON.parse(
    await readFile(resolve(repositoryRoot, "dashboard/v1/manifest.json"), "utf8"),
  ) as { procedures: Record<string, unknown> };
  if (!/^3\.1\.\d+$/.test(openapi.openapi)) {
    throw new Error(`/openapi.json declares OpenAPI ${openapi.openapi}, not 3.1`);
  }
  if (Object.keys(openapi.paths).length !== Object.keys(manifest.procedures).length) {
    throw new Error(
      `/openapi.json has ${Object.keys(openapi.paths).length} paths for ${Object.keys(manifest.procedures).length} procedures`,
    );
  }

  const notFoundJson = JSON.parse(await (await fetch(`${baseUrl}/404.json`)).text()) as {
    error: { code: string; status: number; links: Record<string, string> };
  };
  if (notFoundJson.error.code !== "not_found" || notFoundJson.error.status !== 404) {
    throw new Error("/404.json does not carry the not_found code and the 404 status");
  }

  const landingHtml = await (await fetch(`${baseUrl}/`)).text();
  assertIncludesTokens(landingHtml, "The landing page", [
    // The footer link is the only agent entry point on the landing page, so a
    // refactor of `site-footer.tsx` that drops it leaves an agent with nothing
    // to follow.
    'href="/llms.txt"',
    '<link rel="canonical" href="https://workhorse.run"',
    'property="og:image" content="https://workhorse.run/brand/workhorse-mark.png"',
    'type="application/ld+json"',
    '"@type":"SoftwareApplication"',
    // The publisher, on every page (ADR 0062), with the contact point an agent
    // reads to verify the site. Its `@id` is what the page records point at.
    '"@type":"Organization"',
    '"@type":"ContactPoint"',
    '"email":"support@workhorse.run"',
    `"@id":"${siteConfig.url}/#organization"`,
    'href="/about"',
    'href="/contact"',
    'href="/devtools"',
    'href="/privacy"',
    'aria-label="typescript"',
    'aria-label="python"',
    'aria-label="go"',
    'aria-label="rust"',
    'aria-label="ruby"',
  ]);

  // Shiki writes a token's colours as a class, and one generated stylesheet
  // carries the rules. Written inline instead, the same few dozen hex colours
  // repeat once per token: the landing page alone once shipped 361 KB of them,
  // more than every documentation page put together. The ceiling is set just
  // above the built size, so it catches the pipeline losing its transformer
  // rather than ordinary growth.
  // For SM-1480, the Java and Kotlin tabs of SM-1464 give a landing page of 618400 bytes.
  // For SM-1628, the C# tabs give a landing page of 698845 bytes. The ceiling is about 5% above
  // that size, rounded up to a multiple of 5000 bytes.
  if (landingHtml.includes("--shiki-light:")) {
    throw new Error(
      "The landing page ships per-token inline colours again; gen-code-theme.ts and the highlighting transformers have come apart",
    );
  }
  const landingBytes = Buffer.byteLength(landingHtml, "utf8");
  if (landingBytes > 735_000) {
    throw new Error(`The landing page grew to ${landingBytes} bytes, past its shape`);
  }

  // The landing page is the one an agent is most likely to reach first, and its
  // HTML is about seven times its own text. The twin is derived from the built
  // page rather than written beside it, so the two cannot drift; these
  // assertions catch the derivation failing rather than the copy going stale.
  assertIncludesTokens(landingHtml, "The landing page", [
    '<link rel="alternate" type="text/markdown" href="https://workhorse.run/index.md"',
  ]);
  const landingTwinResponse = await fetch(`${baseUrl}/index.md`);
  const landingTwin = await landingTwinResponse.text();
  if (!(landingTwinResponse.headers.get("content-type") ?? "").startsWith("text/markdown")) {
    throw new Error(
      `The landing twin is served as ${landingTwinResponse.headers.get("content-type")}, not text/markdown`,
    );
  }
  for (const heading of landingHtml.matchAll(/<h[12][^>]*>(.*?)<\/h[12]>/g)) {
    const text = heading[1]!
      .replace(/<[^>]+>/g, "")
      .replace(/&#x27;/g, "'")
      .trim();
    if (text !== "" && !landingTwin.includes(text)) {
      throw new Error(`The landing twin is missing the heading "${text}"`);
    }
  }
  const pageSnippets = [...landingHtml.matchAll(/<pre\b/g)].length;
  const twinSnippets = [...landingTwin.matchAll(/^```/gm)].length / 2;
  if (twinSnippets < pageSnippets) {
    throw new Error(
      `The landing page has ${pageSnippets} code blocks and its twin has ${twinSnippets}`,
    );
  }

  const quickstartHtml = await (await fetch(`${baseUrl}/docs/quickstart`)).text();
  assertIncludesTokens(quickstartHtml, "The quickstart page", [
    '<link rel="canonical" href="https://workhorse.run/docs/quickstart"',
    '<link rel="alternate" type="text/markdown" href="https://workhorse.run/docs/quickstart.md"',
    'name="twitter:title" content="Quickstart — Workhorse"',
    '"@type":"TechArticle"',
    '"@type":"Organization"',
    `"publisher":{"@id":"${siteConfig.url}/#organization"}`,
  ]);

  // The catalog reaches an agent only if the generator expanded the component
  // into Markdown. A twin that still carries the tag serves an empty page.
  if (quickstartHtml.includes("--shiki-light:")) {
    throw new Error("A documentation page ships per-token inline colours again");
  }

  const catalogTwin = await (await fetch(`${baseUrl}/docs/integrations.md`)).text();
  if (catalogTwin.includes("<IntegrationCatalog")) {
    throw new Error("The integrations twin shipped the catalog component instead of the catalog");
  }

  // The releases page states which versions receive fixes, so a stale table on
  // it publishes a false security policy. Read the newest heading of each
  // changelog here rather than through the site's own parser: a check that
  // shares the generator's reading of the file cannot catch the generator
  // misreading it.
  const releasesHtml = await (await fetch(`${baseUrl}/docs/releases`)).text();
  const releasesTwin = await (await fetch(`${baseUrl}/docs/releases.md`)).text();
  if (releasesTwin.includes("<ReleaseTable")) {
    throw new Error("The releases twin shipped the table component instead of the versions");
  }
  for (const changelog of ["CHANGELOG.md", "python/CHANGELOG.md", "go/CHANGELOG.md"]) {
    const source = await readFile(resolve(repositoryRoot, changelog), "utf8");
    const newest = /^## (\S+) — (\d{4}-\d{2}-\d{2})$/m.exec(source);
    const version = newest?.[1];
    const date = newest?.[2];
    if (!version || !date) {
      throw new Error(`${changelog} has no "## <version> — <date>" heading to check`);
    }
    for (const [surface, body] of [
      ["/docs/releases", releasesHtml],
      ["/docs/releases.md", releasesTwin],
      ["/llms-full.txt", llmsFullText],
    ] as const) {
      if (!body.includes(version) || !body.includes(date)) {
        throw new Error(
          `${surface} does not carry ${version} (${date}), the newest release in ${changelog}`,
        );
      }
    }
  }

  const sitemap = await (await fetch(`${baseUrl}/sitemap.xml`)).text();
  if (!sitemap.includes("<loc>https://workhorse.run/</loc>")) {
    throw new Error("The sitemap omitted the landing page");
  }
  if (sitemap.includes("<lastmod>")) {
    throw new Error("The sitemap claims a modification date that the source does not track");
  }
  for (const page of ["/about", "/contact", "/privacy", "/devtools", "/devtools-privacy"]) {
    if (!sitemap.includes(`<loc>${siteConfig.url}${page}</loc>`)) {
      throw new Error(`The sitemap omitted the site page ${page}`);
    }
  }
  if (sitemap.includes("/not-found")) {
    throw new Error("The sitemap lists /not-found, which exists only to be served as a 404 body");
  }

  // The blog (ADR 0052) ships with zero posts and grows one file at a time.
  // With a post, the index, the post, its twin, and the feed all resolve and
  // the section is linked; with none, nothing links `/blog` and the sitemap
  // does not list it, so an empty page never reaches a reader.
  const blogIndex = JSON.parse(
    await readFile(resolve(repositoryRoot, "site/.source/blog-index.json"), "utf8"),
  ) as { posts: { slug: string; url: string; title: string; date: string }[] };
  if (blogIndex.posts.length > 0) {
    const newest = blogIndex.posts[0]!;
    const index = await fetch(`${baseUrl}/blog`);
    const indexHtml = await index.text();
    if (!index.ok) throw new Error(`/blog returned ${index.status}`);
    assertIncludesTokens(indexHtml, "The blog index", [
      '<link rel="canonical" href="https://workhorse.run/blog"',
      '<link rel="alternate" type="application/rss+xml" href="https://workhorse.run/blog/feed.xml"',
      `href="${newest.url}"`,
      newest.title,
    ]);
    if (!landingHtml.includes('href="/blog"')) {
      throw new Error("The landing page does not link the blog although it has a post");
    }

    const postResponse = await fetch(`${baseUrl}${newest.url}`);
    const postHtml = await postResponse.text();
    if (!postResponse.ok) throw new Error(`${newest.url} returned ${postResponse.status}`);
    assertIncludesTokens(postHtml, `The post ${newest.url}`, [
      `<link rel="canonical" href="https://workhorse.run${newest.url}"`,
      `<link rel="alternate" type="text/markdown" href="https://workhorse.run${newest.url}.md"`,
      'property="og:type" content="article"',
      '"@type":"BlogPosting"',
      `dateTime="${newest.date}"`,
    ]);

    const twin = await fetch(`${baseUrl}${newest.url}.md`);
    const twinText = await twin.text();
    if (!twin.ok) throw new Error(`${newest.url}.md returned ${twin.status}`);
    if (!twinText.startsWith(`---\ntitle: ${JSON.stringify(newest.title)}\n`)) {
      throw new Error(`${newest.url}.md does not start with the twin frontmatter`);
    }
    assertIncludesTokens(twinText, `The twin ${newest.url}.md`, [
      `canonical: "https://workhorse.run${newest.url}"`,
      `# ${newest.title}`,
    ]);

    const feed = await fetch(`${baseUrl}/blog/feed.xml`);
    const feedText = await feed.text();
    if (!feed.ok) throw new Error(`/blog/feed.xml returned ${feed.status}`);
    const feedType = feed.headers.get("content-type") ?? "";
    if (!/xml/.test(feedType)) {
      throw new Error(`/blog/feed.xml was served as ${feedType || "no content type"}`);
    }
    if (!feedText.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"')) {
      throw new Error("/blog/feed.xml is not an RSS 2.0 document");
    }
    const feedLinks = [...feedText.matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>/g)].map(
      (match) => match[1]!,
    );
    if (feedLinks.length !== blogIndex.posts.length) {
      throw new Error(
        `/blog/feed.xml lists ${feedLinks.length} of ${blogIndex.posts.length} posts`,
      );
    }
    for (const [position, link] of feedLinks.entries()) {
      const expected = `https://workhorse.run${blogIndex.posts[position]!.url}`;
      if (link !== expected) {
        throw new Error(`/blog/feed.xml item ${position} links ${link}, expected ${expected}`);
      }
    }
    for (const url of blogIndex.posts.map((post) => post.url)) {
      if (!sitemap.includes(`<loc>https://workhorse.run${url}</loc>`)) {
        throw new Error(`The sitemap omitted the post ${url}`);
      }
    }
    if (!sitemap.includes("<loc>https://workhorse.run/blog</loc>")) {
      throw new Error("The sitemap omitted the blog index although it has a post");
    }
  } else {
    if (landingHtml.includes('href="/blog"')) {
      throw new Error("The landing page links the blog although it has no post");
    }
    if (quickstartHtml.includes('href="/blog"')) {
      throw new Error("The quickstart page links the blog although it has no post");
    }
    if (sitemap.includes("https://workhorse.run/blog")) {
      throw new Error("The sitemap lists the blog although it has no post");
    }
  }

  // Static search ships one prerendered index that the browser downloads and
  // queries locally, so the smoke test checks the index rather than a query.
  const search = await fetch(`${baseUrl}/api/search`);
  const searchBody = await search.text();
  if (!search.ok) {
    throw new Error(`Documentation search index was unavailable: ${search.status}`);
  }
  if (!searchBody.toLowerCase().includes("checkpoint")) {
    throw new Error("Documentation search index omitted the checkpoint content");
  }

  console.log(
    `JCODE_CHECKPOINT ${JSON.stringify({
      message: "Documentation site smoke passed",
      root: true,
      docs: true,
      search: true,
      discovery: true,
    })}`,
  );
} finally {
  if (site.pid && site.exitCode === null) {
    const exited = new Promise<void>((resolveExit) => {
      site.once("exit", () => resolveExit());
    });
    if (process.platform === "win32") site.kill("SIGTERM");
    else process.kill(-site.pid, "SIGTERM");
    await Promise.race([
      exited,
      sleep(2_000).then(() => {
        if (site.pid && site.exitCode === null) {
          if (process.platform === "win32") site.kill("SIGKILL");
          else process.kill(-site.pid, "SIGKILL");
        }
      }),
    ]);
  }
}
