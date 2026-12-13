import { readdir } from "node:fs/promises";
import path from "node:path";

export async function rubyFrameworkLockfiles(rubyRoot: string): Promise<string[]> {
  const entries = await readdir(path.join(rubyRoot, "frameworks"), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `frameworks/${entry.name}/Gemfile.lock`)
    .toSorted();
}
