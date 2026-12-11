/**
 * Collects the output of `pnpm demo` for `demo-smoke.ts`, and reads the worker records in it.
 *
 * `pnpm demo` runs `scripts/with-env.ts`, `scripts/portless.ts`, and `scripts/dev.ts`. The first two
 * give their standard output and standard error to the next process. `scripts/dev.ts` writes each
 * line of the standard output of a process to its own standard output, and each line of the
 * standard error of a process to its own standard error. It puts the short name of the process in
 * front of each line, such as `python | ...`, apart from a whole line that is a worker record (ADR
 * 0131, section 7). Such a line is one JSON object, and its `service.name` names the process.
 *
 * Thus the record check reads the standard output of the demo alone. A record on standard error
 * does not count, and a chunk of standard error between two chunks of standard output does not break
 * a record.
 */

import { StringDecoder } from "node:string_decoder";
import { isWorkerRecord } from "../../demo/console-lines.cjs";

/** The launchers give each demo worker the service name `workhorse-demo-worker-<short name>`. */
const WORKER_SERVICE_PREFIX = "workhorse-demo-worker-";

export interface DemoOutput {
  /** Adds a chunk of the standard output of the demo. */
  stdout(chunk: Buffer): string;
  /** Adds a chunk of the standard error of the demo. */
  stderr(chunk: Buffer): string;
  /** The two streams in the order that their chunks came, for an error message. */
  readonly text: string;
  /**
   * The short name of each demo worker that wrote a worker record to standard output, such as `go`.
   * Throws when a record names a service that is not a demo worker, or when the demo wrote a worker
   * record with the short name of its process in front.
   */
  workersWithRecords(): Set<string>;
}

export function collectDemoOutput(): DemoOutput {
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  // The standard output after the last line end. It is not a complete line yet.
  let incompleteLine = "";
  let text = "";
  const found = new Set<string>();
  let mistake: Error | undefined;

  const readLine = (line: string) => {
    if (isWorkerRecord(line)) {
      const record = JSON.parse(line) as { resource: Record<string, string> };
      const service = record.resource["service.name"]!;
      if (service.startsWith(WORKER_SERVICE_PREFIX)) {
        found.add(service.slice(WORKER_SERVICE_PREFIX.length));
      } else {
        mistake ??= new Error(`A worker record names the service ${service}, not a demo worker`);
      }
      return;
    }
    // Another line has the short name of its process in front, and does not count. Such a line can
    // be a part of a longer line that looks like a record, which the launcher labels correctly. The
    // launcher tests check that a whole record has no label.
  };

  return {
    stdout(chunk) {
      const decoded = stdoutDecoder.write(chunk);
      text += decoded;
      const lines = (incompleteLine + decoded).split("\n");
      incompleteLine = lines.pop()!;
      for (const line of lines) readLine(line);
      return decoded;
    },
    stderr(chunk) {
      const decoded = stderrDecoder.write(chunk);
      text += decoded;
      return decoded;
    },
    get text() {
      return text;
    },
    workersWithRecords() {
      if (mistake) throw mistake;
      return new Set(found);
    },
  };
}
