/**
 * Reads the standard output of a release consumer that runs one task through a worker.
 *
 * The worker of the consumer has no logger, so it writes its records to standard output as JSON
 * lines (ADR 0131). The output is a fixed number of header lines, then only Workhorse records (JSON
 * objects with `scope.name` `workhorse`), then the task ID on the last line. Lines can end with LF or
 * CRLF. One record must be `workhorse.task.execution_finished` for that task,
 * so the packaged SDK must carry the standard output writer. Any other line fails the check.
 */

const taskIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The header lines and the task ID of `output`. It throws if the output has another shape. */
export function readConsumerTaskOutput(
  output: string,
  headerLines: number,
): { header: string[]; taskId: string } {
  // A consumer on Windows ends its lines with CRLF.
  const lines = output.trim().split(/\r?\n/);
  if (lines.length < headerLines + 1) {
    throw new Error(
      `The consumer printed ${String(lines.length)} lines: ${JSON.stringify(output)}`,
    );
  }
  const header = lines.slice(0, headerLines);
  const taskId = lines.at(-1)!;
  if (!taskIdPattern.test(taskId)) {
    throw new Error(`The last line of the consumer is not a task ID: ${JSON.stringify(taskId)}`);
  }
  let finished = false;
  for (const line of lines.slice(headerLines, -1)) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`The consumer printed a line that is not a JSON record: ${line}`);
    }
    if (typeof record !== "object" || record === null || Array.isArray(record)) {
      throw new Error(`The consumer printed a line that is not a JSON record: ${line}`);
    }
    const { eventName, attributes, scope } = record as {
      eventName?: unknown;
      attributes?: unknown;
      scope?: { name?: unknown } | null;
    };
    if (scope?.name !== "workhorse") {
      throw new Error(`The consumer printed a line that is not a Workhorse record: ${line}`);
    }
    if (
      eventName === "workhorse.task.execution_finished" &&
      typeof attributes === "object" &&
      attributes !== null &&
      (attributes as Record<string, unknown>)["workhorse.task.id"] === taskId
    ) {
      finished = true;
    }
  }
  if (!finished) {
    throw new Error(
      `The consumer printed no workhorse.task.execution_finished line for task ${taskId}`,
    );
  }
  return { header, taskId };
}
