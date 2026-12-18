import { createInterface } from "node:readline/promises";
import type { Pairing } from "./access.js";

export async function confirm({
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
