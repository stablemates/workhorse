import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** The path and the rotation limits of one console log file. */
export interface ConsoleLogFile {
  path: string;
  maxBytes: number;
  archives: number;
}

const maxBytes = 10 * 1_024 * 1_024;
const archives = 5;

function safePathSegment(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "unknown";
}

/**
 * The console log file of one demo process: `logs/<environment>/<service>.console.log` in the
 * repository. The path comes from the directory of this file, so it does not change with the
 * working directory.
 */
export function consoleLogFile(serviceName: string, environment: string): ConsoleLogFile {
  return {
    path: resolve(
      import.meta.dirname,
      "..",
      "logs",
      safePathSegment(environment),
      `${safePathSegment(serviceName)}.console.log`,
    ),
    maxBytes,
    archives,
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/**
 * Appends lines to one file. It rotates the file before a line would take it past `maxBytes`, and
 * keeps `archives` numbered archives. Writes run in order, one at a time.
 */
export class RotatingFile {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly archives: number;
  private pending: Promise<void> = Promise.resolve();

  constructor(file: ConsoleLogFile) {
    this.path = file.path;
    this.maxBytes = file.maxBytes;
    this.archives = file.archives;
  }

  private async fileSize(): Promise<number> {
    try {
      return (await stat(this.path)).size;
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
  }

  private async rotate(): Promise<void> {
    await rm(`${this.path}.${this.archives}`, { force: true });
    for (let index = this.archives - 1; index >= 1; index -= 1) {
      try {
        await rename(`${this.path}.${index}`, `${this.path}.${index + 1}`);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    try {
      await rename(this.path, `${this.path}.1`);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  /** Appends complete lines, each with its line break. A line never spans two files. */
  private async writeLines(lines: string[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    let size = await this.fileSize();
    let payload = "";
    let payloadBytes = 0;
    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line);
      if (size + payloadBytes + lineBytes > this.maxBytes && (size > 0 || payloadBytes > 0)) {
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
  append(lines: string[]): Promise<void> {
    const write = this.pending.then(() => this.writeLines(lines));
    this.pending = write.catch(() => {});
    return write;
  }

  flush(): Promise<void> {
    return this.pending;
  }
}
