#!/usr/bin/env node
import { Pool } from "pg";
import { dropLocalDatabase } from "../drop-local-database.js";
import {
  assertLocalDatabasePurpose,
  assertLocalResetHost,
  databaseName,
  isLocalDatabasePurpose,
  localDatabaseUrl,
} from "../local-database.js";
import { installSchema } from "../schema.js";

// This command is intentionally harder to invoke than normal development commands because it
// terminates its own role's connections and drops a database. Keep every guard when extending it.
if (!process.argv.includes("--yes")) throw new Error("Pass --yes to confirm the destructive reset");
const purposeIndex = process.argv.indexOf("--database");
const purpose = purposeIndex === -1 ? undefined : process.argv[purposeIndex + 1];
if (!purpose || !isLocalDatabasePurpose(purpose)) {
  throw new Error(
    "Pass --database dev_primary, --database dev_secondary, --database test, --database bench, or --database test_packed",
  );
}

const databaseUrl = localDatabaseUrl(purpose);
const target = new URL(databaseUrl);
const targetDatabaseName = databaseName(databaseUrl);
assertLocalDatabasePurpose(databaseUrl, purpose);
const targetHost = assertLocalResetHost(databaseUrl);

function identifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

const adminUrl = new URL(databaseUrl);
adminUrl.pathname = "/postgres";
console.log(
  `Reset ${purpose} target: ${target.username}@${targetHost}:${target.port || "5432"}/${targetDatabaseName}`,
);
const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
try {
  // The drop terminates this role's sessions and waits out others, such as autovacuum. The purpose
  // suffix, confirmation, and host guard above are the safety boundary around this operation.
  await dropLocalDatabase(admin, targetDatabaseName);
  await admin.query(`CREATE DATABASE ${identifier(targetDatabaseName)}`);
} finally {
  await admin.end();
}

const database = new Pool({ connectionString: databaseUrl, max: 1 });
try {
  await installSchema(database);
  console.log(`Reset ${targetDatabaseName} and installed sql/schema.sql`);
} finally {
  await database.end();
}
