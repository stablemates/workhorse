import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installSchema } from "@stablemates/workhorse";
import { Pool } from "pg";
import type { InspectionProfile } from "../../devtools/src/profile.js";
import { DEMO_QUEUE } from "../src/constants.js";

export async function withDemoDatabase(
  run: (pool: Pool, profile: InspectionProfile) => Promise<void>,
) {
  const bin = execFileSync("pg_config", ["--bindir"], { encoding: "utf8", timeout: 5000 }).trim();
  const host = await mkdtemp("/tmp/workhorse-devtools-");
  const data = join(host, "data");
  const passwordFile = join(host, "password");
  const owner = randomUUID();
  const options = { host, port: 5432, ssl: false, connectionTimeoutMillis: 3000 };
  const execute = (program: string, args: string[]) =>
    execFileSync(join(bin, program), args, {
      stdio: "ignore",
      timeout: 30_000,
      env: { PATH: process.env.PATH, LC_ALL: "C" },
    });
  let started = false;
  try {
    await writeFile(passwordFile, owner, { mode: 0o600 });
    execute("initdb", [
      "-D",
      data,
      "-U",
      "postgres",
      "-A",
      "scram-sha-256",
      "--pwfile",
      passwordFile,
      "-E",
      "UTF8",
    ]);
    await rm(passwordFile);
    await writeFile(
      join(data, "postgresql.auto.conf"),
      `listen_addresses = ''\nunix_socket_directories = '${host}'\nport = 5432\n`,
    );
    execute("pg_ctl", ["-D", data, "-w", "-t", "20", "start"]);
    started = true;
    const admin = new Pool({ ...options, database: "postgres", user: "postgres", password: owner });
    const password = randomUUID();
    const applicationPassword = randomUUID();
    const developmentId = randomUUID();
    const scope = { application: "demo", workspace: "local", queues: [DEMO_QUEUE] };
    try {
      await admin.query(`CREATE ROLE demo LOGIN PASSWORD '${applicationPassword}'`);
      await admin.query(`CREATE ROLE inspector LOGIN PASSWORD '${password}'`);
      await admin.query("CREATE DATABASE demo OWNER demo");
      await admin.query(`ALTER DATABASE demo SET workhorse.devtools_id = '${developmentId}'`);
      await admin.query(
        `ALTER DATABASE demo SET workhorse.devtools_owners = '${JSON.stringify([scope])}'`,
      );
    } finally {
      await admin.end();
    }
    const pool = new Pool({
      ...options,
      database: "demo",
      user: "demo",
      password: applicationPassword,
    });
    pool.on("error", () => undefined);
    try {
      await installSchema(pool);
      await pool.query(`
        GRANT USAGE ON SCHEMA workhorse TO inspector;
        GRANT SELECT ON ALL TABLES IN SCHEMA workhorse TO inspector`);
      const { rows } = await pool.query<{ oid: number }>(
        "SELECT oid FROM pg_database WHERE datname = current_database()",
      );
      await run(pool, {
        ...scope,
        host,
        port: options.port,
        database: "demo",
        user: "inspector",
        password,
        developmentId,
        oid: rows[0]!.oid,
      });
    } finally {
      await pool.end();
    }
  } finally {
    if (started || existsSync(join(data, "postmaster.pid")))
      execute("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
    await rm(host, { recursive: true, force: true });
  }
}
