import { glob, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// Both images install dependencies from the manifests alone, before copying the checkout, so the
// install layer survives a commit that changes no dependency (SM-858). A workspace package missing
// from that list fails the frozen install with an error that does not name the Dockerfile.
const repositoryRoot = resolve(import.meta.dirname, "..");

async function workspaceManifests(): Promise<string[]> {
  const workspace = await readFile(resolve(repositoryRoot, "pnpm-workspace.yaml"), "utf8");
  const { packages } = parse(workspace) as { packages: string[] };
  const include = packages.filter((pattern) => !pattern.startsWith("!"));
  const exclude = packages
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  const manifests: string[] = [];
  for await (const manifest of glob(
    include.map((pattern) => `${pattern}/package.json`),
    {
      cwd: repositoryRoot,
      exclude,
    },
  )) {
    manifests.push(manifest);
  }
  return manifests.toSorted();
}

describe.each(["Dockerfile", "Dockerfile.site"])("%s", (dockerfile) => {
  it("installs from every workspace manifest before it copies the checkout", async () => {
    const [source, manifests] = await Promise.all([
      readFile(resolve(repositoryRoot, dockerfile), "utf8"),
      workspaceManifests(),
    ]);
    // The copy names what it leaves out, so a commit that changes only those files builds nothing.
    const checkout = source.search(/\nCOPY (?:--exclude=\S+ \\\n {5})+\. \.\n/);
    const install = source.indexOf("\nRUN pnpm install --frozen-lockfile\n");
    expect(checkout, "no `COPY --exclude=... . .` of the checkout").toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(checkout);

    expect(manifests.length).toBeGreaterThan(10);
    const missing = manifests.filter((manifest) => {
      const copy = source.indexOf(`\nCOPY ${manifest} ${manifest.replace(/package\.json$/, "")}\n`);
      return copy === -1 || copy > install;
    });
    expect(missing).toEqual([]);
    expect(
      source.indexOf("\nCOPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./\n"),
    ).toBeLessThan(install);
  });
});
