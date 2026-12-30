import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The site build writes these outputs, and `.gitignore` keeps them out of commits. A checkout still
// holds whatever an earlier local build wrote, so every one must stay out of the image's build
// context too; production once served twins of pages deleted months earlier (SM-855).
const repositoryRoot = resolve(import.meta.dirname, "../..");

async function activeLines(file: string): Promise<string[]> {
  return (await readFile(resolve(repositoryRoot, file), "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

async function buildInstructions(): Promise<string[]> {
  const instructions = (await activeLines("Dockerfile.site"))
    .join("\n")
    .replaceAll(/\\\n/g, "")
    .split("\n");
  const start = instructions.findIndex((line) => /^FROM \S+ AS build$/i.test(line));
  expect(start, "missing build stage").toBeGreaterThan(-1);
  const end = instructions.findIndex((line, index) => index > start && /^FROM /i.test(line));
  expect(end, "missing runtime stage").toBeGreaterThan(start);
  return instructions.slice(start + 1, end);
}

const checkoutCopy = /^COPY\s+(?:\S+\s+)*\.\s+\.$/i;

describe("the site image build context", () => {
  it("limits the checkout exclusions to files the site can compile without", async () => {
    const instructions = await buildInstructions();
    const copies = instructions.filter((line) => checkoutCopy.test(line));
    expect(copies).toHaveLength(1);
    // Docker and Node interpret glob patterns differently. Review each new exclusion against
    // the docs inputs, including rust/examples and both the Java and Kotlin example trees.
    expect(copies[0]!.split(/\s+/).slice(1, -2).toSorted()).toEqual([
      "--exclude=.github/workflows",
      "--exclude=Dockerfile",
      "--exclude=typescript/adapter-conformance/**/*.ts",
      "--exclude=typescript/core/test",
      "--exclude=typescript/demo/**/*.ts",
      "--exclude=typescript/demo/DEPLOYMENT.md",
      "--exclude=typescript/devtools-extension/**/*.css",
      "--exclude=typescript/devtools-extension/**/*.html",
      "--exclude=typescript/devtools-extension/**/*.ts",
      "--exclude=typescript/devtools-extension/**/*.tsx",
      "--exclude=typescript/devtools/**/*.ts",
      "--exclude=typescript/frameworks/**/*.ts",
    ]);
  });

  it("copies the demo deployment guide after compilation and before it checks the images", async () => {
    const instructions = await buildInstructions();
    const checkout = instructions.findIndex((line) => checkoutCopy.test(line));
    const compile = instructions.findIndex((line) =>
      /^RUN (?:--mount=\S+ )*pnpm build:core && pnpm docs:build$/.test(line),
    );
    const guide = instructions.indexOf("COPY typescript/demo/DEPLOYMENT.md typescript/demo/");
    const prune = instructions.indexOf(
      "RUN pnpm exec tsx scripts/site-public-assets.ts --prune site/dist/client",
    );
    expect(checkout).toBeGreaterThan(-1);
    expect(compile).toBeGreaterThan(checkout);
    expect(guide).toBeGreaterThan(compile);
    expect(prune).toBeGreaterThan(guide);
  });

  it("excludes every generated site output that git ignores", async () => {
    const [gitignore, dockerignore] = await Promise.all([
      activeLines(".gitignore"),
      activeLines(".dockerignore"),
    ]);
    const generated = gitignore
      .filter((pattern) => pattern.startsWith("/site/"))
      .map((pattern) => pattern.replace(/^\//, "").replace(/\/$/, ""));

    expect(generated.length).toBeGreaterThan(0);
    expect(generated.filter((path) => !dockerignore.includes(path))).toEqual([]);
    // `.gitignore` names `.source/` unanchored; the context needs it at any depth.
    expect(gitignore).toContain(".source/");
    expect(dockerignore).toContain("**/.source");
  });
});
