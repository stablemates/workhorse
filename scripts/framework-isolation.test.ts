import { glob, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { goFrameworkModules } from "./go-frameworks.js";
import { repositoryRoot } from "./packages.js";

const read = (file: string) => readFile(path.join(repositoryRoot, file), "utf8");

it("keeps the Go ORM dependencies in the modules that CI tests and scans", async () => {
  const sdk = await read("go/go.mod");
  const modules = [];
  for await (const file of glob("go/examples/*/go.mod", { cwd: repositoryRoot })) {
    modules.push(path.dirname(file));
  }
  expect(modules.toSorted()).toEqual(goFrameworkModules);
  for (const [name, dependency] of Object.entries({
    bun: "github.com/uptrace/bun",
    gorm: "gorm.io/gorm",
    sqlx: "github.com/jmoiron/sqlx",
  })) {
    expect(sdk).not.toContain(dependency);
    expect(await read(`go/examples/${name}/go.mod`)).toContain(dependency);
  }
});

it("keeps Sequel out of the SDK and Active Job bundles", async () => {
  for (const lock of ["ruby/Gemfile.lock", "ruby/gemfiles/rails_8_1.gemfile.lock"]) {
    expect(await read(lock)).not.toContain("sequel (");
  }
  expect(await read("ruby/frameworks/sequel/Gemfile.lock")).toContain("sequel (");
});

it("locks the TypeScript recipe dependencies only in the example workspace", async () => {
  const main = await read("pnpm-lock.yaml");
  const examples = await read("typescript/frameworks/pnpm-lock.yaml");
  expect(JSON.parse(await read("typescript/frameworks/package.json"))).toMatchObject({
    private: true,
  });
  expect(main).not.toContain("typescript/frameworks:");
  for (const name of ["@mikro-orm/core", "@mikro-orm/postgresql", "objection", "stripe"]) {
    expect(main).not.toContain(`${name}@`);
    expect(examples).toContain(`${name}@`);
  }
});
