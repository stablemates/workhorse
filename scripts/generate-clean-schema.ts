import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderCleanSchema } from "./clean-schema.js";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(repository, "sql", "schema", "current.sql");
const artifactPath = path.join(repository, "sql", "schema.sql");

await writeFile(artifactPath, renderCleanSchema(await readFile(sourcePath, "utf8")));
