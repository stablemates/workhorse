#!/usr/bin/env node
import { open } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import type { Pairing } from "./access.js";
import { startDevTools } from "./server.js";

async function confirm({
  code,
  signal,
  tabOrigin,
  application,
  workspace,
  queues,
  instance,
  extensionOrigin,
  origins,
  requestLinks = false,
}: Pairing) {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  terminal.once("SIGINT", () => process.emit("SIGINT"));
  try {
    const scope = JSON.stringify({
      application,
      workspace,
      queues,
      instance,
      extensionOrigin,
      origins,
      tabOrigin,
      requestLinks,
    });
    const answer = await terminal.question(
      `${scope}\nEnter the six digits from DevTools to allow access: `,
      { signal },
    );
    return answer === code;
  } finally {
    terminal.close();
  }
}

async function run() {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3 || !process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error();
  }
  const file = await open(path, "r");
  let config;
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 128 * 1024 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    )
      throw new Error();
    config = JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
  const server = await startDevTools({ ...config, confirm });
  process.stderr.write(`Workhorse DevTools: ${server.endpoint}\nInstance: ${server.instance}\n`);
  const stop = () => void server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

run().catch(() => {
  process.stderr.write(
    "Cannot start DevTools. Use a terminal and a private local profile: workhorse-devtools <profile.json>\n",
  );
  process.exitCode = 1;
});
