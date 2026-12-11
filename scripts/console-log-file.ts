import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// The console files of `scripts/dev.ts`. The development demo keeps the console output of each
// process in `logs/<environment>/<service>.console.log`. The file holds what a process writes, also
// the worker records that the SDK writes to standard output as JSON lines (ADR 0131).

/** The byte limit of one console file. The writer rotates the file before a line goes past it. */
const maxBytes = 10 * 1_024 * 1_024;
/** The number of numbered archives that the writer keeps for each console file. */
const archives = 5;

function safePathSegment(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "unknown";
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Appends lines to one file. It rotates the file before a line would take it past `maxBytes`, and
 * keeps `archives` numbered archives. Writes run in order, one at a time.
 */
export class RotatingFile {
  private pending: Promise<void> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly limit = maxBytes,
    private readonly archiveCount = archives,
  ) {}

  private async fileSize(): Promise<number> {
    try {
      return (await stat(this.path)).size;
    } catch (error) {
      if (missing(error)) return 0;
      throw error;
    }
  }

  private async rotate(): Promise<void> {
    await rm(`${this.path}.${this.archiveCount}`, { force: true });
    for (let index = this.archiveCount - 1; index >= 1; index -= 1) {
      try {
        await rename(`${this.path}.${index}`, `${this.path}.${index + 1}`);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    try {
      await rename(this.path, `${this.path}.1`);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  /** Appends complete lines, each with its line break. A line never spans two files. */
  private async writeLines(lines: readonly string[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    let size = await this.fileSize();
    let payload = "";
    let payloadBytes = 0;
    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line);
      if (size + payloadBytes + lineBytes > this.limit && (size > 0 || payloadBytes > 0)) {
        if (payloadBytes > 0) await appendFile(this.path, payload, "utf8");
        await this.rotate();
        size = 0;
        payload = "";
        payloadBytes = 0;
      }
      payload += line;
      payloadBytes += lineBytes;
    }
    if (payloadBytes > 0) await appendFile(this.path, payload, "utf8");
  }

  /** Queues the lines after every earlier write. The returned promise settles with this write. */
  append(lines: readonly string[]): Promise<void> {
    const write = this.pending.then(() => this.writeLines(lines));
    this.pending = write.catch(() => {});
    return write;
  }

  /** Settles when every queued write has settled. */
  flush(): Promise<void> {
    return this.pending;
  }
}

/** The console file `<directory>/<environment>/<service>.console.log` of one demo process. */
export function consoleLogFile(
  directory: string,
  environment: string,
  serviceName: string,
): RotatingFile {
  return new RotatingFile(
    resolve(directory, safePathSegment(environment), `${safePathSegment(serviceName)}.console.log`),
  );
}
