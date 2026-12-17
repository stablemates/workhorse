import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it } from "vitest";

import {
  type ComparisonProduct,
  type ComparisonRow,
  cellText,
  comparisons,
  groupChecks,
  hubCategories,
  hubMarkdown,
  hubRows,
  productMarkdown,
} from "../lib/comparisons.js";

/**
 * The schema of `site/comparisons.json` (ADR 0104). Every fact on a comparison
 * page comes from this file, so these checks are what stop a page from stating
 * a fact without a source, against no version, or against a Workhorse matrix
 * that says something else.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const docsDir = resolve(repositoryRoot, "site/content/docs");

const workhorseStatuses = new Set(["Supported", "Partial", "Planned", "Not supported", "Absent"]);
const competitorStatuses = new Set(["Supported", "Partial", "Not supported"]);
/** The order of the competitor statuses, so a paid edition can only state a higher one. */
const statusRank: Readonly<Record<string, number>> = {
  "Not supported": 0,
  Partial: 1,
  Supported: 2,
};

/** The rows whose note must state the scope of the limit: one process, one queue, or each key. */
const limitRows = new Set(["concurrency-limits", "rate-limits"]);
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A pinned reference: a full commit hash, or a release tag such as `v1.2.3`,
 * `1.2.3`, or `js/v0.2.0`. A branch name moves, so it never matches.
 */
const commitHash = /^[0-9a-f]{40}$/;
const versionTag = /^(?:[a-z][\w-]*\/)?v?\d+(?:\.\d+)+(?:-[\w.]+)?$/;

/** Words ADR 0051 rules out for Workhorse, and superlatives SM-1362 rules out on every page. */
const forbiddenPhrases = [
  /durable execution/i,
  /exactly[- ]once/i,
  /\bbest\b/i,
  /\bfastest\b/i,
  /\bmost (?:reliable|powerful|complete|advanced)\b/i,
  /\bsuperior\b/i,
  /\bunmatched\b/i,
  /\bworld[- ]class\b/i,
  /\bblazing/i,
  /\bleading\b/i,
];

type Cell = Record<string, unknown>;
type CompetitorCell = ComparisonProduct["cells"][string];

/** The values that occur more than once. */
const duplicates = (values: readonly string[]) =>
  values.filter((value, index) => values.indexOf(value) !== index);

/** The text of `text` as a literal part of a regular expression. */
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\#]/g, "\\$&");

/** The number words a page can use to count languages. */
const countWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight"].concat([
  "nine",
  "ten",
  "eleven",
  "twelve",
]);

/** Language names that a comparison page can list, for Workhorse or for another product. */
const knownLanguages = [
  "TypeScript",
  "JavaScript",
  "Node.js",
  "Python",
  "Go",
  "Rust",
  "Ruby",
].concat(["Java", "Kotlin", "C#", ".NET", "PHP", "Elixir", "Erlang", "Swift", "Scala", "Clojure"]);

/**
 * Each place where `text` states the Workhorse worker languages differently from `languages`.
 *
 * A list is three or more language names. It can use any order, but it must name each language of
 * the row and no other. A count is "eight languages", or "Go and seven other languages". A list or
 * count belongs to Workhorse unless another product is the nearest name before it in its sentence,
 * as in "<product> has workers in ...". "Workhorse" after that name makes the list Workhorse's
 * again. The sentence starts after the last ". ", ": ", or "- " before the list.
 */
function languageStatementErrors(
  text: string,
  languages: readonly string[],
  productNames: readonly string[],
): string[] {
  const prose = text.replace(/\s+/g, " ");
  const names = [...new Set([...knownLanguages, ...languages])]
    .toSorted((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join("|");
  const language = `(?<![\\w#.])(?:${names})(?![\\w#])`;
  const separator = "(?:,\\s+(?:and\\s+|or\\s+)?|\\s+(?:and|or)\\s+)";
  const list = new RegExp(`${language}(?:${separator}${language}){2,}`, "g");
  const count = new RegExp(`(?:(${language}) and )?\\b(\\w+) (other )?languages\\b`, "gi");
  const otherProduct = (index: number) => {
    const before = prose.slice(0, index);
    const start = Math.max(
      before.lastIndexOf(". "),
      before.lastIndexOf(": "),
      before.lastIndexOf("- "),
    );
    // The nearest subject wins: "<product> has ..., and Workhorse has workers in ..." is Workhorse.
    const sentence = before.slice(start + 1);
    const nearestProduct = Math.max(
      ...productNames.map((product) => sentence.lastIndexOf(product)),
    );
    return nearestProduct > sentence.lastIndexOf("Workhorse");
  };

  const errors: string[] = [];
  for (const match of prose.matchAll(list)) {
    if (otherProduct(match.index)) continue;
    const stated = match[0].split(new RegExp(separator)).filter((entry) => entry !== "");
    // The row states a set of languages. A page can name them in another order.
    if (!isDeepStrictEqual(stated.toSorted(), languages.toSorted())) {
      errors.push(`"${match[0]}" is not ${languages.join(", ")}`);
    }
  }
  for (const match of prose.matchAll(count)) {
    const word = (match[2] ?? "").toLowerCase();
    const number = /^\d+$/.test(word) ? Number(word) : countWords.indexOf(word);
    if (number < 0 || otherProduct(match.index)) continue;
    const total = number + (match[1] !== undefined && match[3] !== undefined ? 1 : 0);
    if (total !== languages.length) {
      errors.push(`"${match[0]}" does not count ${languages.length} languages`);
    }
  }
  return errors;
}

/** The Workhorse worker languages that the languages row of the data file states. */
function workerLanguages(): string[] {
  const row = comparisons.rows.find((candidate) => candidate.id === "worker-languages");
  if (row === undefined) throw new Error("site/comparisons.json has no worker-languages row");
  return cellText(row.workhorse).split(", ");
}

/** Every name and alias of a compared product. */
const productNames = comparisons.products.flatMap((product) => [
  product.name,
  ...(product.aliases ?? []),
]);

/** The own rows that every product of the workflow platform category states. */
const workflowCategory = "workflow-platform";
const workflowRows = ["deterministic-replay", "child-workflows", "code-versioning"];

/** The fields of an own row that every product with that row id must state the same way. */
const sharedRowFields = ["label", "group", "kind", "workhorse"] as const;

/** The part of a product that the own row checks read. */
interface OwnRowProduct {
  readonly slug: string;
  readonly category?: string;
  readonly rows?: readonly ComparisonRow[];
}

/**
 * The problems with own rows that two or more products share. Each product
 * page shows the label and the Workhorse cell of its own copy, so two copies
 * that differ make two pages disagree about Workhorse.
 */
function sharedRowErrors(products: readonly OwnRowProduct[]): string[] {
  const first = new Map<string, { readonly slug: string; readonly row: ComparisonRow }>();
  const errors: string[] = [];
  for (const product of products) {
    for (const row of product.rows ?? []) {
      const earlier = first.get(row.id);
      if (!earlier) {
        first.set(row.id, { slug: product.slug, row });
        continue;
      }
      for (const field of sharedRowFields) {
        if (!isDeepStrictEqual(row[field], earlier.row[field])) {
          errors.push(
            `${product.slug}.${row.id}: the ${field} differs from ${earlier.slug}.${row.id}`,
          );
        }
      }
    }
  }
  return errors;
}

/** The workflow rows that a product of the workflow platform category does not state. */
function workflowRowErrors(products: readonly OwnRowProduct[]): string[] {
  return products
    .filter((product) => product.category === workflowCategory)
    .flatMap((product) => {
      const ids = new Set((product.rows ?? []).map((row) => row.id));
      return workflowRows
        .filter((id) => !ids.has(id))
        .map((id) => `${product.slug}: the workflow row "${id}" is missing`);
    });
}

/**
 * The OpenTelemetry cells that break the status rule of ADR 0104. A product
 * with traces only is "Partial", and its note starts with "Traces only.".
 */
function telemetryNoteErrors(
  products: readonly Pick<ComparisonProduct, "slug" | "cells">[],
): string[] {
  return products.flatMap((product) => {
    const cell = product.cells.opentelemetry;
    if (!cell || !("status" in cell) || cell.status !== "Partial") return [];
    return cell.note?.startsWith("Traces only.")
      ? []
      : [`${product.slug}.opentelemetry: a Partial note does not start with "Traces only."`];
  });
}

/** The problems with one competitor cell, each prefixed with `where`. */
function competitorCellErrors(
  cell: Cell,
  kind: ComparisonRow["kind"],
  version: string,
  where: string,
  editionDocs?: string,
): string[] {
  const errors: string[] = [];
  if (kind === "status") {
    if (typeof cell.status !== "string" || !competitorStatuses.has(cell.status)) {
      errors.push(`${where}: status ${JSON.stringify(cell.status)} is not a competitor status`);
    }
    if (cell.status !== "Supported" && !cell.note) {
      errors.push(`${where}: a ${String(cell.status)} cell needs a note that says what is missing`);
    }
    errors.push(...paidEditionErrors(cell, where));
  } else if (cell.paid !== undefined) {
    errors.push(`${where}: a text cell cannot name a paid edition`);
  } else if (typeof cell.value !== "string" || cell.value.trim() === "") {
    errors.push(`${where}: a text cell needs a value`);
  } else if (
    kind === "mechanism" &&
    (!cell.note || /^(?:unknown|none|not supported)$/i.test(cell.value.trim()))
  ) {
    errors.push(`${where}: name the documented mechanism and explain its scope`);
  }
  errors.push(...sourceErrors(cell.source, where));
  if (cell.additionalSource !== undefined) {
    const extra = String(cell.additionalSource);
    const editionVersion = editionDocs?.match(
      /^https:\/\/[\w.-]+\/docs\/\w+\/(\d+\.\d+\.\d+)\/$/,
    )?.[1];
    if (editionDocs && editionVersion && extra.startsWith(editionDocs)) {
      if (!String(cell.note).includes(editionVersion)) {
        errors.push(`${where}: the note must name edition version ${editionVersion}`);
      }
    } else {
      errors.push(...sourceErrors(extra, `${where}.additionalSource`));
    }
  }
  if (typeof cell.version !== "string" || cell.version === "") {
    errors.push(`${where}: the cell names no competitor version`);
  } else if (cell.version !== version) {
    errors.push(`${where}: the cell describes ${cell.version}, but the product pins ${version}`);
  }
  if (typeof cell.evidence !== "string" || cell.evidence.trim() === "") {
    errors.push(`${where}: the cell has no evidence from its source`);
  }
  return errors;
}

/**
 * The problems with the paid edition of a status cell. The status of the cell
 * describes the free edition. A paid edition is named only when it reaches a
 * higher status, and the note names it so the reader sees what it adds.
 */
function paidEditionErrors(cell: Cell, where: string): string[] {
  if (cell.paid === undefined) return [];
  const paid = cell.paid as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof paid.edition !== "string" || paid.edition.trim() === "") {
    errors.push(`${where}: the paid edition has no name`);
  } else if (typeof cell.note !== "string" || !cell.note.includes(paid.edition)) {
    errors.push(`${where}: the note does not name the paid edition ${paid.edition}`);
  }
  if (typeof paid.status !== "string" || !competitorStatuses.has(paid.status)) {
    errors.push(`${where}: paid status ${JSON.stringify(paid.status)} is not a competitor status`);
  } else if ((statusRank[paid.status] ?? 0) <= (statusRank[String(cell.status)] ?? 2)) {
    errors.push(`${where}: the paid edition is not higher than ${String(cell.status)}`);
  }
  return errors;
}

/**
 * The problems with a source URL. A source is a GitHub file or folder at a
 * release tag or a commit, so the text behind it cannot change after the check.
 * An unversioned docs site does not qualify: cite the repository that builds it,
 * at a commit.
 */
function sourceErrors(source: unknown, where: string): string[] {
  if (typeof source !== "string" || source === "") return [`${where}: the cell has no source URL`];
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return [`${where}: the source ${source} is not a URL`];
  }
  if (url.protocol !== "https:") return [`${where}: the source ${source} is not HTTPS`];
  // The path after the repository: `blob/<ref>/<file>` on github.com, `<ref>/<file>` on
  // raw.githubusercontent.com. A tag can hold one slash, as in `js/v0.2.0`.
  const path =
    url.hostname === "github.com"
      ? /^\/[^/]+\/[^/]+\/(?:blob|tree|raw)\/(.+)$/.exec(url.pathname)?.[1]
      : url.hostname === "raw.githubusercontent.com"
        ? /^\/[^/]+\/[^/]+\/(.+)$/.exec(url.pathname)?.[1]
        : undefined;
  if (path === undefined) {
    return [`${where}: the source ${source} is not a GitHub file at a tag or a commit`];
  }
  const [first = "", second = ""] = path.split("/");
  if (
    !commitHash.test(first) &&
    !versionTag.test(first) &&
    !versionTag.test(`${first}/${second}`)
  ) {
    return [`${where}: the source ${source} names no release tag or commit hash`];
  }
  return [];
}

/** The status of the row named `row` in the Markdown tables of `document`. */
function matrixStatuses(document: string, row: string): string[] {
  const statuses: string[] = [];
  for (const line of document.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells[1] !== row) continue;
    statuses.push(...cells.slice(2, -1).filter((cell) => workhorseStatuses.has(cell)));
  }
  return statuses;
}

const pageExists = (path: string) =>
  readFile(
    resolve(
      docsDir,
      path === "/docs/compare"
        ? "compare/index.mdx"
        : `${path.replace(/^\/docs\//, "").replace(/#.*$/, "")}.mdx`,
    ),
    "utf8",
  ).then(
    () => true,
    () => false,
  );

describe("the comparison data", () => {
  it("rejects a competitor cell without a source URL or a version", () => {
    const complete = {
      status: "Supported",
      source: "https://github.com/owner/repo/blob/v1.2.3/README.md#L1",
      version: "1.2.3",
      evidence: "Jobs are inserted in your transaction.",
    };
    expect(competitorCellErrors(complete, "status", "1.2.3", "cell")).toEqual([]);

    const { source: _source, ...unsourced } = complete;
    expect(competitorCellErrors(unsourced, "status", "1.2.3", "cell")).toEqual([
      "cell: the cell has no source URL",
    ]);
    const { version: _version, ...unversioned } = complete;
    expect(competitorCellErrors(unversioned, "status", "1.2.3", "cell")).toEqual([
      "cell: the cell names no competitor version",
    ]);
    expect(
      competitorCellErrors(
        { ...complete, source: "https://github.com/owner/repo/blob/main/README.md" },
        "status",
        "1.2.3",
        "cell",
      ),
    ).toEqual([
      "cell: the source https://github.com/owner/repo/blob/main/README.md names no release tag or commit hash",
    ]);
    for (const pinned of [
      "https://github.com/owner/repo/blob/1.2.3/README.md",
      "https://github.com/owner/repo/blob/js/v0.2.0/js/README.md",
      `https://github.com/owner/repo/blob/${"a".repeat(40)}/docs/index.md#L5`,
      "https://raw.githubusercontent.com/owner/repo/v1.2.3/README.md",
    ]) {
      expect(
        competitorCellErrors({ ...complete, source: pinned }, "status", "1.2.3", pinned),
      ).toEqual([]);
    }
    for (const moving of ["stable", "feature/new-api", "release-1.x"]) {
      const source = `https://github.com/owner/repo/blob/${moving}/README.md`;
      expect(competitorCellErrors({ ...complete, source }, "status", "1.2.3", "cell")).toEqual([
        `cell: the source ${source} names no release tag or commit hash`,
      ]);
    }
    expect(
      competitorCellErrors(
        { ...complete, source: "https://docs.example.com/queues" },
        "status",
        "1.2.3",
        "cell",
      ),
    ).toEqual([
      "cell: the source https://docs.example.com/queues is not a GitHub file at a tag or a commit",
    ]);
    expect(
      competitorCellErrors({ ...complete, status: "Partial" }, "status", "1.2.3", "cell"),
    ).toEqual(["cell: a Partial cell needs a note that says what is missing"]);
  });

  it("rejects a paid edition that is not named, not higher, or on a text cell", () => {
    const free = {
      status: "Partial",
      note: "The limiter is in Example Enterprise, a paid edition.",
      source: "https://github.com/owner/repo/blob/v1.2.3/README.md#L1",
      version: "1.2.3",
      evidence: "Limiter.concurrent",
    };
    const paid = { edition: "Example Enterprise", status: "Supported" };
    expect(competitorCellErrors({ ...free, paid }, "status", "1.2.3", "cell")).toEqual([]);
    expect(
      competitorCellErrors(
        { ...free, paid: { ...paid, status: "Partial" } },
        "status",
        "1.2.3",
        "cell",
      ),
    ).toEqual(["cell: the paid edition is not higher than Partial"]);
    expect(
      competitorCellErrors(
        { ...free, paid: { ...paid, status: "Paid" } },
        "status",
        "1.2.3",
        "cell",
      ),
    ).toEqual(['cell: paid status "Paid" is not a competitor status']);
    expect(
      competitorCellErrors(
        { ...free, paid: { ...paid, edition: "Example Pro" } },
        "status",
        "1.2.3",
        "cell",
      ),
    ).toEqual(["cell: the note does not name the paid edition Example Pro"]);
    expect(
      competitorCellErrors({ ...free, paid: { ...paid, edition: "" } }, "status", "1.2.3", "cell"),
    ).toEqual(["cell: the paid edition has no name"]);
    const { status: _status, note: _note, ...text } = free;
    expect(competitorCellErrors({ ...text, value: "MIT", paid }, "text", "1.2.3", "cell")).toEqual([
      "cell: a text cell cannot name a paid edition",
    ]);
  });

  it("shows the free status and the paid status in the tables and the Markdown", () => {
    const withPaid = comparisons.products.flatMap((product) =>
      Object.entries(product.cells)
        .filter(([, cell]) => "paid" in cell && cell.paid)
        .map(([row, cell]) => ({ product, row, cell })),
    );
    expect(withPaid.length).toBeGreaterThan(0);
    const hub = hubMarkdown("https://example.com");
    const errors: string[] = [];
    for (const { product, row, cell } of withPaid) {
      if (!("status" in cell) || !cell.paid) continue;
      const text = `${cell.status}; ${cell.paid.status} with ${cell.paid.edition}`;
      const where = `${product.slug}.${row}`;
      if (cellText(cell) !== text) errors.push(`${where}: the cell shows "${cellText(cell)}"`);
      const markdown =
        product.page === "published" ? productMarkdown(product, "https://example.com") : "";
      if (product.page === "published" && !markdown.includes(`| ${text}. `)) {
        errors.push(`${where}: the product Markdown does not show "${text}"`);
      }
      const hubRow = comparisons.rows.find((entry) => entry.id === row)?.hub === true;
      if (hubRow && !hub.includes(`| ${text}. `)) {
        errors.push(`${where}: the hub Markdown does not show "${text}"`);
      }
    }
    expect(errors).toEqual([]);
  });

  it("gives the hub one table for each feature, Workhorse first, then each category", () => {
    const hub = hubMarkdown("https://example.com");
    const sections = hub.split(/^### /m).slice(1);
    const errors: string[] = [];
    const features = hubRows();
    const categories = hubCategories();
    if (sections.length !== features.length + categories.length) {
      errors.push(`the hub has ${sections.length} sections`);
    }
    features.forEach((row, index) => {
      const lines = (sections[index] ?? "").split("\n");
      if (lines[0] !== row.label) errors.push(`section ${index} is "${lines[0]}", not ${row.id}`);
      const body = lines.filter((line) => line.startsWith("| ")).slice(2);
      if (!body[0]?.startsWith("| Workhorse | ")) errors.push(`${row.id}: Workhorse is not first`);
      let at = 1;
      for (const { category, products } of categories) {
        if (body[at] !== `| **${category.title}** | |`) {
          errors.push(`${row.id}: no "${category.title}" line at row ${at}`);
        }
        at += 1;
        for (const product of products) {
          if (!body[at]?.includes(`${product.name}`) || !body[at]?.includes(product.version)) {
            errors.push(`${row.id}: row ${at} is not ${product.slug} ${product.version}`);
          }
          at += 1;
        }
      }
      if (body.length !== at) errors.push(`${row.id}: ${body.length} rows, expected ${at}`);
    });
    categories.forEach(({ category, products }, index) => {
      const section = sections[features.length + index] ?? "";
      if (!section.startsWith(`${category.title}\n`)) errors.push(`no table for ${category.id}`);
      for (const product of products) {
        if (!section.includes(` | ${product.version} | ${product.checked} |`)) {
          errors.push(`${category.id}: no version and check date for ${product.slug}`);
        }
      }
    });
    expect(errors).toEqual([]);
  });

  it("states a scope in every limit cell and names each paid edition in the license note", async () => {
    const errors: string[] = [];
    for (const product of comparisons.products) {
      for (const row of limitRows) {
        const cell = product.cells[row];
        if (cell && !cell.note) errors.push(`${product.slug}.${row}: the note states no scope`);
      }
      const license = product.cells.license;
      const note = license?.note ?? "";
      if (note === "") errors.push(`${product.slug}.license: no note names a paid edition`);
      const editions = new Set(
        [...Object.values(product.cells), ...(product.rows ?? []).map((row) => row.cell)].flatMap(
          (cell) => ("paid" in cell && cell.paid ? [cell.paid.edition] : []),
        ),
      );
      if (editions.size > 0 && note.includes("No paid edition")) {
        errors.push(`${product.slug}.license: says "No paid edition", but a cell names one`);
      }
      for (const edition of editions) {
        if (!note.includes(edition)) {
          errors.push(`${product.slug}.license: the note does not name ${edition}`);
        }
      }
    }
    const workhorse = comparisons.rows.find((row) => row.id === "license")?.workhorse;
    if (!workhorse || !("value" in workhorse) || workhorse.note !== "No paid edition.") {
      errors.push('workhorse.license: the note is not "No paid edition."');
    } else {
      const about = await readFile(resolve(repositoryRoot, workhorse.source), "utf8");
      if (!about.includes("There is no paid tier today.")) {
        errors.push(
          `workhorse.license: ${workhorse.source} does not say that there is no paid tier`,
        );
      }
    }
    expect(errors).toEqual([]);
  });

  it("gives every product a complete, sourced, and pinned set of cells", () => {
    const rowIds = new Set(comparisons.rows.map((row) => row.id));
    const errors: string[] = [];
    for (const product of comparisons.products) {
      const where = (row: string) => `${product.slug}.${row}`;
      if (!isoDate.test(product.checked))
        errors.push(`${product.slug}: checked is not an ISO date`);
      if (product.version.trim() === "") errors.push(`${product.slug}: no version`);
      // A planned page needs the hub rows, and a published page needs every
      // core row. Each cell that exists must be complete, required or not.
      for (const row of comparisons.rows) {
        const cell = product.cells[row.id];
        if (cell) {
          errors.push(
            ...competitorCellErrors(
              { ...cell },
              row.kind,
              product.version,
              where(row.id),
              product.editionDocs,
            ),
          );
        } else if (product.page === "published" || row.hub === true) {
          errors.push(`${where(row.id)}: missing`);
        }
      }
      for (const id of Object.keys(product.cells)) {
        if (!rowIds.has(id)) errors.push(`${where(id)}: no core row has this id`);
      }
      const ownRows = product.rows ?? [];
      if (ownRows.length > 3) errors.push(`${product.slug}: ${ownRows.length} own rows, at most 3`);
      for (const row of ownRows) {
        if (rowIds.has(row.id)) errors.push(`${where(row.id)}: an own row reuses a core row id`);
        errors.push(
          ...competitorCellErrors(
            { ...row.cell },
            row.kind,
            product.version,
            where(row.id),
            product.editionDocs,
          ),
        );
      }
    }
    expect(errors).toEqual([]);
  });

  it("checks the product and version of additional edition documentation", () => {
    const editionDocs = "https://example.org/docs/pro/3.2.1/";
    const cell = {
      value: "Job events",
      note: "Example Pro 3.2.1 adds callbacks.",
      version: "1.2.3",
      source: "https://github.com/owner/repo/blob/v1.2.3/events.md",
      additionalSource: `${editionDocs}callbacks`,
      evidence: "job events and callbacks",
    };
    const errors = (entry: Cell) =>
      competitorCellErrors(entry, "mechanism", cell.version, "cell", editionDocs);
    expect(errors(cell)).toEqual([]);
    expect(errors({ ...cell, note: "Example Pro adds callbacks." })).toHaveLength(1);
    expect(
      errors({ ...cell, additionalSource: "https://elsewhere.org/docs/pro/3.2.1/callbacks" }),
    ).toHaveLength(1);
  });

  it("shows a separate check date for the lifecycle mechanisms and preserves their sources", () => {
    const lifecycle = comparisons.groups.find((group) => group.id === "lifecycle");
    expect(lifecycle?.checked).toMatch(isoDate);
    const notice = groupChecks();
    expect(notice).toContain(`${lifecycle?.title}: checked on `);
    expect(hubMarkdown("https://example.com")).toContain(notice);
    const rows = comparisons.rows.filter((row) => row.group === lifecycle?.id);
    expect(rows.map((row) => row.id)).toEqual(
      expect.arrayContaining([
        "checkpoint-retry",
        "compensation",
        "published-state",
        "acknowledged-updates",
        "termination",
        "handler-versioning",
        "checkpoint-fork",
        "replay-testing",
        "child-cancellation",
        "groups",
        "continuation",
        "inbox",
      ]),
    );
    for (const product of comparisons.products.filter((entry) => entry.page === "published")) {
      const markdown = productMarkdown(product, "https://example.com");
      expect(markdown).toContain(notice);
      for (const row of rows) {
        const cell = product.cells[row.id];
        const [page, fragment] = row.workhorse.page!.split("#");
        expect(markdown).toContain(
          `](https://example.com${page}.md${fragment ? `#${fragment}` : ""})`,
        );
        expect(markdown).toContain(`([source](${cell?.source}))`);
      }
      for (const source of rows.flatMap((row) => product.cells[row.id]?.additionalSource ?? [])) {
        expect(markdown).toContain(`([additional source](${source}))`);
      }
    }
  });

  it("keeps ids, categories, and groups unique and known", () => {
    const groups = new Set(comparisons.groups.map((group) => group.id));
    const categories = new Set(comparisons.categories.map((category) => category.id));
    const allRows = [...comparisons.rows, ...comparisons.products.flatMap((p) => p.rows ?? [])];

    expect(duplicates(comparisons.rows.map((row) => row.id))).toEqual([]);
    expect(duplicates(comparisons.products.map((product) => product.slug))).toEqual([]);
    expect(duplicates(comparisons.products.map((product) => product.name))).toEqual([]);
    expect(allRows.filter((row) => !groups.has(row.group)).map((row) => row.id)).toEqual([]);
    expect(
      comparisons.products
        .filter((product) => !categories.has(product.category))
        .map((product) => product.slug),
    ).toEqual([]);
    expect(
      comparisons.products
        .map((product) => product.slug)
        .filter((slug) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)),
    ).toEqual([]);
    expect(
      comparisons.categories
        .filter((category) => !comparisons.products.some((p) => p.category === category.id))
        .map((category) => category.id),
    ).toEqual([]);
  });

  it("rejects a shared own row whose label, group, kind, or Workhorse cell differs", () => {
    const row: ComparisonRow = {
      id: "child-workflows",
      group: "model",
      label: "Child workflows",
      kind: "status",
      workhorse: {
        status: "Supported",
        feature: { doc: "docs/features.md", row: "Child workflows" },
      },
    };
    const pair = (copy: ComparisonRow) => [
      { slug: "first", rows: [row] },
      { slug: "second", rows: [copy] },
    ];
    expect(sharedRowErrors(pair({ ...row }))).toEqual([]);
    const changes: readonly [Partial<ComparisonRow>, string][] = [
      [{ label: "Sub-workflows" }, "label"],
      [{ group: "operations" }, "group"],
      [{ kind: "text" }, "kind"],
      [{ workhorse: { ...row.workhorse, status: "Partial" } }, "workhorse"],
      [{ workhorse: { ...row.workhorse, note: "Only one level." } }, "workhorse"],
    ];
    for (const [change, field] of changes) {
      expect(sharedRowErrors(pair({ ...row, ...change }))).toEqual([
        `second.child-workflows: the ${field} differs from first.child-workflows`,
      ]);
    }
    // Two products that each own a different row share nothing.
    expect(
      sharedRowErrors([
        { slug: "first", rows: [row] },
        { slug: "second", rows: [{ ...row, id: "task-groups", label: "Task groups" }] },
      ]),
    ).toEqual([]);
  });

  it("rejects a workflow platform without the three workflow rows", () => {
    // This test lists the IDs separately, so a shorter `workflowRows` fails this test.
    const ids = ["deterministic-replay", "child-workflows", "code-versioning"];
    const rows = ids.map((id): ComparisonRow => ({
      id,
      group: "model",
      label: id,
      kind: "status",
      workhorse: { status: "Supported", feature: { doc: "docs/features.md", row: id } },
    }));
    expect(workflowRowErrors([{ slug: "flow", category: workflowCategory, rows }])).toEqual([]);
    for (const missing of ids) {
      const rest = rows.filter((row) => row.id !== missing);
      expect(workflowRowErrors([{ slug: "flow", category: workflowCategory, rows: rest }])).toEqual(
        [`flow: the workflow row "${missing}" is missing`],
      );
    }
    expect(workflowRowErrors([{ slug: "flow", category: workflowCategory }])).toEqual(
      ids.map((id) => `flow: the workflow row "${id}" is missing`),
    );
    // A product of another category needs none of them.
    expect(workflowRowErrors([{ slug: "queue", category: "database-queue" }])).toEqual([]);
  });

  it("states each shared own row the same way, and the workflow rows on every workflow platform", () => {
    expect(sharedRowErrors(comparisons.products)).toEqual([]);
    expect(workflowRowErrors(comparisons.products)).toEqual([]);
    expect(comparisons.products.some((product) => product.category === workflowCategory)).toBe(
      true,
    );
  });

  it('starts the note of each Partial OpenTelemetry cell with "Traces only."', () => {
    const cell: CompetitorCell = {
      status: "Partial",
      note: "Traces only. A middleware exports spans.",
      source: "https://github.com/owner/repo/blob/v1.2.3/README.md",
      version: "1.2.3",
      evidence: "spans",
    };
    /** One product whose OpenTelemetry cell is `cell` with `change` applied. */
    const product = (change: { readonly status?: "Supported"; readonly note?: string }) => [
      { slug: "example", cells: { opentelemetry: { ...cell, ...change } } },
    ];
    expect(telemetryNoteErrors(product({}))).toEqual([]);
    const error = 'example.opentelemetry: a Partial note does not start with "Traces only."';
    for (const note of ["Spans only.", "It has traces only.", "", undefined]) {
      expect(telemetryNoteErrors(product({ note }))).toEqual([error]);
    }
    // The rule is for Partial cells only.
    expect(
      telemetryNoteErrors(product({ status: "Supported", note: "Traces and metrics." })),
    ).toEqual([]);

    expect(telemetryNoteErrors(comparisons.products)).toEqual([]);
    expect(
      comparisons.products.some(
        (entry) =>
          entry.cells.opentelemetry !== undefined &&
          "status" in entry.cells.opentelemetry &&
          entry.cells.opentelemetry.status === "Partial",
      ),
    ).toBe(true);
  });

  it("states each Workhorse status as docs/features.md or docs/parity.md states it", async () => {
    const documents = {
      "docs/features.md": await readFile(resolve(repositoryRoot, "docs/features.md"), "utf8"),
      "docs/parity.md": await readFile(resolve(repositoryRoot, "docs/parity.md"), "utf8"),
    };
    const rows = [...comparisons.rows, ...comparisons.products.flatMap((p) => p.rows ?? [])];
    const errors: string[] = [];
    for (const row of rows) {
      const cell = row.workhorse;
      if (row.kind !== "text") {
        if (!("status" in cell)) {
          errors.push(`${row.id}: a status row needs a Workhorse status`);
          continue;
        }
        const statuses = matrixStatuses(documents[cell.feature.doc], cell.feature.row);
        if (statuses.length === 0) {
          errors.push(`${row.id}: ${cell.feature.doc} has no row "${cell.feature.row}"`);
        } else if (!statuses.every((status) => status === cell.status)) {
          errors.push(
            `${row.id}: Workhorse says ${cell.status}, but ${cell.feature.doc} "${cell.feature.row}" says ${statuses.join(", ")}`,
          );
        }
        if (cell.status !== "Supported" && !cell.note) {
          errors.push(`${row.id}: a ${cell.status} Workhorse cell needs a note`);
        }
      } else if (!("value" in cell) || cell.value.trim() === "") {
        errors.push(`${row.id}: a text row needs a Workhorse value`);
      } else {
        const exists = await readFile(resolve(repositoryRoot, cell.source), "utf8").then(
          () => true,
          () => false,
        );
        if (!exists) errors.push(`${row.id}: the Workhorse source ${cell.source} does not exist`);
      }
      if (cell.page && !(await pageExists(cell.page))) {
        errors.push(`${row.id}: the Workhorse page ${cell.page} does not exist`);
      }
    }
    expect(errors).toEqual([]);
  });

  it("names an Issue for each planned page and none for a published page", async () => {
    const pages = new Set(
      (await readdir(resolve(docsDir, "compare")))
        .filter((name) => name.endsWith(".mdx") && name !== "index.mdx")
        .map((name) => name.slice(0, -4)),
    );
    const errors = comparisons.products.flatMap((product) => {
      const published = product.page === "published";
      return [
        ...(published && product.issue ? [`${product.slug}: a published page names an Issue`] : []),
        ...(!published && !/^SM-\d+$/.test(product.issue ?? "")
          ? [`${product.slug}: a planned page names no Issue`]
          : []),
        ...(published !== pages.has(product.slug)
          ? [`${product.slug}: page "${product.page}" disagrees with the files under compare/`]
          : []),
      ];
    });
    expect(errors).toEqual([]);
  });

  it("keeps ADR 0051 wording and has no superlatives in the data or the pages", async () => {
    const files = [
      resolve(repositoryRoot, "site/comparisons.json"),
      ...(await readdir(resolve(docsDir, "compare")))
        .filter((name) => name.endsWith(".mdx"))
        .map((name) => resolve(docsDir, "compare", name)),
    ];
    const errors: string[] = [];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      // Evidence quotes the competitor's own words, which may use these phrases.
      const checked = file.endsWith(".json")
        ? JSON.stringify(
            JSON.parse(text, (key: string, value: unknown) =>
              key === "evidence" ||
              key === "additionalSource" ||
              (key === "source" && typeof value === "string" && value.startsWith("https://"))
                ? undefined
                : value,
            ),
          )
        : text.replaceAll("/docs/durable-execution", "");
      for (const phrase of forbiddenPhrases) {
        if (phrase.test(checked)) errors.push(`${file}: ${String(phrase)}`);
      }
    }
    expect(errors).toEqual([]);
  });

  /**
   * ADR 0104 rule 4: a page does not state a cell fact in its own text that the data file does not
   * hold. Most pages repeat the Workhorse worker languages in a sentence, and 16 of them lost C#
   * when the .NET SDK shipped (SM-1973).
   */
  it("lists the Workhorse worker languages in the page text as the languages row states them", async () => {
    const languages = workerLanguages();
    const errors: string[] = [];
    let statements = 0;
    for (const file of (await readdir(resolve(docsDir, "compare"))).filter((entry) =>
      entry.endsWith(".mdx"),
    )) {
      const text = await readFile(resolve(docsDir, "compare", file), "utf8");
      statements += [...text.replace(/\s+/g, " ").matchAll(/workers (?:in|run in|are in) /gi)]
        .length;
      for (const error of languageStatementErrors(text, languages, productNames)) {
        errors.push(`${file}: ${error}`);
      }
    }
    expect(statements).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  it("refuses a Workhorse language list or count that differs from the languages row", () => {
    const languages = workerLanguages();
    const full = "TypeScript, Python, Go, Rust, Ruby, Java, Kotlin, and C#";
    const check = (text: string) => languageStatementErrors(text, languages, productNames);

    expect(languages.join(", ")).toBe("TypeScript, Python, Go, Rust, Ruby, Java, Kotlin, C#");
    expect(check(`Workhorse has workers in ${full}.`)).toEqual([]);
    expect(check("Workhorse has workers in eight languages.")).toEqual([]);
    expect(check("Workhorse runs workers in Go and seven other languages.")).toEqual([]);
    const other = productNames[0] ?? "";
    expect(other).not.toBe("");
    expect(check(`${other} has workers in TypeScript, Python, Elixir, Rust, and .NET.`)).toEqual(
      [],
    );
    expect(
      check(
        `${other} has workers in Go and Ruby, and Workhorse has workers in TypeScript, Python, Go.`,
      ),
    ).toHaveLength(1);
    expect(
      check(`Workhorse has a Go SDK, and ${other} has workers in Python, Go, and Ruby.`),
    ).toEqual([]);
    expect(
      check("Your workers are in TypeScript, Python, Go, Rust, Ruby, Java, or Kotlin."),
    ).toHaveLength(1);
    expect(
      check("Workhorse has workers in Python, TypeScript, Go, Rust, Ruby, Java, Kotlin, and C#."),
    ).toEqual([]);
    expect(
      check("Workhorse has workers in Python, TypeScript, Go, Rust, Ruby, Java, and Kotlin."),
    ).toHaveLength(1);
    expect(
      check("Its workers run in TypeScript, Python, Go, Rust, Ruby, Java, and Kotlin."),
    ).toHaveLength(1);
    expect(check("Workhorse runs workers in Go and six other languages.")).toHaveLength(1);
    expect(check("Workhorse has workers in seven languages.")).toHaveLength(1);
  });

  it("gives each published page the required sections, its table, and the hub link", async () => {
    const errors: string[] = [];
    for (const product of comparisons.products.filter((entry) => entry.page === "published")) {
      const source = await readFile(resolve(docsDir, "compare", `${product.slug}.mdx`), "utf8");
      const required = [
        `title: "Workhorse compared with ${product.name}"`,
        `${product.name} vs Workhorse`,
        `<ComparisonTable product="${product.slug}" />`,
        "](/docs/migrate)",
      ];
      for (const text of required) {
        if (!source.includes(text)) errors.push(`${product.slug}: missing ${text}`);
      }
      // The evaluation comes first, then these two sections in this order.
      const headings = [...source.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
      const better = headings.indexOf(`When ${product.name} is the better choice`);
      const move = headings.indexOf(`Move from ${product.name}`);
      if (!(better > 0 && move > better)) {
        errors.push(`${product.slug}: the sections are not evaluation, better choice, move`);
      }
    }
    expect(errors).toEqual([]);
  });
});
