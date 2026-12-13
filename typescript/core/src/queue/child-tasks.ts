import { SQL_STATEMENTS } from "./sql-catalogue.generated.js";
import { budgetCostValue } from "./budget-cost.js";
import { queryFencedWrite } from "./fenced-write.js";
import { WorkhorseError } from "../errors.js";
import { writeLog, type WorkerLogSink } from "../stdout-log.js";
import type {
  ChildTask,
  NamedChildTaskOptions,
  NamedChildTaskRequest,
  ChildOutcomes,
  ClaimedTask,
  CreateChildResult,
  CreateChildrenResult,
  EnqueueOptions,
  Json,
} from "../types.js";
import { expectOneRow } from "../errors.js";
import { QueueModule, type QueueModuleContext } from "./module-context.js";
import type { EnqueueContractsModule, SerializedTaskAcceptance } from "./enqueue-contracts.js";
import {
  encodePayload,
  enqueueQueueName,
  executionTimeoutValue,
  maxAttemptsValue,
  serializedRequest,
  TaskContractValidationError,
  TaskValueSizeLimitError,
  validateEnqueueOptions,
  validateHandlerVersion,
  validateTaskPriority,
  checkedOptions,
} from "./enqueue-contracts.js";
import type { EncodedJson } from "./stored-json.js";

/** A request of a child set with its payload encoded before the first statement of the call. */
export interface EncodedChildRequest {
  readonly request: NamedChildTaskRequest;
  readonly payload: EncodedJson;
}

// Missing or changed children use the current contract; null preserves an uncontracted child.
// The queue lets a replay of a request with no queue keep the queue of its stored child.
type ChildVersions = ReadonlyMap<string, { type: string; version: string | null; queue: string }>;
type BuildChildRequest = (versions?: ChildVersions) => Promise<string>;

function childVersion(versions: ChildVersions | undefined, name: string, type: string) {
  const stored = versions?.get(name);
  return stored?.type === type ? stored.version : undefined;
}

function childQueue(versions: ChildVersions | undefined, name: string, type: string) {
  const stored = versions?.get(name);
  return stored?.type === type ? stored.queue : undefined;
}

function contractRejected(error: unknown): boolean {
  return error instanceof TaskContractValidationError || error instanceof TaskValueSizeLimitError;
}

interface CreateChildRow {
  stored_child_name: string | null;
  result_bytes?: number | null;
  result_limit_bytes?: number | null;
  status: string;
  child_task_id: string | null;
  child_type: string | null;
  created_at: Date | string | null;
  joined_at: Date | string | null;
  result: Json | null;
}

interface CreateChildrenRow {
  status: string;
  children: Array<{
    childTaskId: string;
    name: string;
    type: string;
    createdAt: string;
    joinedAt: string | null;
    result?: Json;
    outcome?: Json;
  }> | null;
  results: Record<string, Json> | null;
  result_bytes: number | null;
  result_limit_bytes: number | null;
}

export class ChildLeaseLostError extends WorkhorseError {
  constructor(readonly parentTaskId: string) {
    super(`Cannot create a child for task ${parentTaskId} because the lease is stale or expired`);
    this.name = "ChildLeaseLostError";
  }
}

export class ChildConflictError extends WorkhorseError {
  constructor(
    readonly parentTaskId: string,
    readonly childName: string,
    storedChildName?: string,
  ) {
    super(
      storedChildName !== undefined && storedChildName !== childName
        ? `Child replay for task ${parentTaskId} conflicts: stored child ${JSON.stringify(storedChildName)}, requested child ${JSON.stringify(childName)}`
        : `Child ${childName} for task ${parentTaskId} already exists with a different request`,
    );
    this.name = "ChildConflictError";
  }
}

export class ChildLimitExceededError extends WorkhorseError {
  constructor(readonly parentTaskId: string) {
    super(`Task ${parentTaskId} exceeds the supported child limit`);
    this.name = "ChildLimitExceededError";
  }
}

export class ChildResultLimitExceededError extends WorkhorseError {
  constructor(
    readonly parentTaskId: string,
    readonly resultBytes: number,
    readonly resultLimitBytes: number,
  ) {
    super(`Joined child results for task ${parentTaskId} exceed its configured size limit`);
    this.name = "ChildResultLimitExceededError";
  }
}

function childRecord<TResult extends Json>(
  parentTaskId: string,
  name: string,
  row: CreateChildRow,
): ChildTask<TResult> {
  if (!row.child_task_id || !row.child_type || !row.created_at) {
    throw new Error("Child operation returned an incomplete row");
  }
  return {
    parentTaskId,
    childTaskId: row.child_task_id,
    name,
    type: row.child_type,
    createdAt: new Date(row.created_at),
    joinedAt: row.joined_at === null ? null : new Date(row.joined_at),
    result: row.result as TResult | null,
  };
}

export function validateChildName(name: string): void {
  if (typeof name !== "string" || name.length < 1 || [...name].length > 200) {
    throw new TypeError("Child name must contain 1 to 200 characters");
  }
}

export function validateChildJoin(
  joinName: string,
  children?: readonly NamedChildTaskRequest[],
): void {
  if (
    typeof joinName !== "string" ||
    joinName.length < 1 ||
    [...joinName].length > 200 ||
    joinName.includes("\0") ||
    /[\uD800-\uDFFF]/u.test(joinName)
  ) {
    throw new TypeError("Child join name must contain 1 to 200 Unicode characters without NUL");
  }
  if (children?.length === 0) throw new TypeError("A named child set must not be empty");
}

/**
 * Check the options of every child of a set. A handler context runs this before its tier read, so
 * an invalid option of a later child sends no statement. A malformed set is left to the module.
 */
export function validateChildSetOptions(
  children: readonly NamedChildTaskRequest[],
  joinName?: string,
): readonly NamedChildTaskRequest[] {
  if (!Array.isArray(children)) return children;
  const options = children.map((child) => {
    const input = child?.options;
    if (input === undefined) return undefined;
    return snapshotChildOptions(input, joinName);
  });
  return children.map(({ name, type, payload }, index) => ({
    name,
    type,
    payload,
    options: options[index],
  }));
}

export function snapshotChildOptions(
  options: NamedChildTaskOptions,
  joinName?: string,
): NamedChildTaskOptions {
  const {
    handlerVersion,
    cancelWithParent,
    retryPolicy,
    idempotency,
    debounce,
    throttle,
    prerequisiteTaskId,
    dependencies,
    ...rest
  } = options as NamedChildTaskOptions & EnqueueOptions;
  const snapshot: NamedChildTaskOptions = rest;
  if (handlerVersion !== undefined) {
    if (joinName === undefined) throw new TypeError("Child tasks cannot use handlerVersion");
    validateHandlerVersion(handlerVersion);
    snapshot.handlerVersion = handlerVersion;
  }
  if (cancelWithParent !== undefined && typeof cancelWithParent !== "boolean") {
    throw new TypeError("cancelWithParent must be a boolean");
  }
  if (
    idempotency !== undefined ||
    debounce !== undefined ||
    throttle !== undefined ||
    prerequisiteTaskId !== undefined ||
    dependencies !== undefined
  ) {
    throw new TypeError("Child tasks cannot use coalescing or dependency enqueue options");
  }
  validateEnqueueOptions(snapshot);
  // A child request reads runAt when it is not undefined, so a JavaScript null throws here, as it
  // does when the request is built, but before the first statement.
  if (snapshot.runAt !== undefined) (snapshot.runAt as Date).toISOString();
  if (cancelWithParent !== undefined) snapshot.cancelWithParent = cancelWithParent;
  if (retryPolicy !== undefined) snapshot.retryPolicy = retryPolicy;
  return snapshot;
}

function validateWorkerId(workerId: string): void {
  if (typeof workerId !== "string" || workerId.length === 0) {
    throw new TypeError("Worker ID must be a non-empty string");
  }
}

/** Owns fenced child creation and result joining behind the Queue facade. */
export class ChildTasksModule extends QueueModule {
  constructor(
    context: QueueModuleContext,
    private readonly enqueueContracts: EnqueueContractsModule,
  ) {
    super(context);
  }

  private async childRequests(
    parent: ClaimedTask,
    children: readonly {
      name: string;
      type: string;
      payload: EncodedJson;
      options?: NamedChildTaskOptions;
    }[],
    joinName: string | undefined,
    versions: ChildVersions | undefined,
  ): Promise<string[]> {
    const unpinned =
      joinName === undefined
        ? []
        : children.filter(({ name, type }) => childVersion(versions, name, type) === undefined);
    const current =
      unpinned.length === 0 ? [] : await this.enqueueContracts.currentTaskAcceptances(unpinned);
    const byName = new Map(unpinned.map(({ name }, index) => [name, current[index]!]));
    return Promise.all(
      children.map(async ({ name, type, payload, options = {} }) => {
        const accepted =
          byName.get(name) ??
          (await this.enqueueContracts.taskAcceptance(
            type,
            payload,
            childVersion(versions, name, type),
          ));
        return this.childRequest(parent, type, accepted, options, childQueue(versions, name, type));
      }),
    );
  }

  private childRequest(
    parent: ClaimedTask,
    type: string,
    { acceptance, serializedPayload }: SerializedTaskAcceptance,
    options: NamedChildTaskOptions,
    storedQueue?: string,
  ): string {
    // The statement carries the payload text that passed the checks, not a second encoding.
    return serializedRequest(
      {
        // A request with no queue goes to the queue of the parent task. A replay keeps the queue of
        // the stored child, so a child created before that rule does not conflict.
        queue: enqueueQueueName(options.queue, storedQueue ?? parent.queue),
        ...(options.cancelWithParent ? { cancelWithParent: true } : {}),
        type,
        handlerVersion: options.handlerVersion,
        priority: validateTaskPriority(options.priority),
        ...acceptance,
        ...(parent.traceContext === null ? {} : { traceContext: parent.traceContext }),
        ...(options.runAt === undefined ? {} : { runAt: options.runAt.toISOString() }),
        deadline: options.deadline?.toISOString() ?? null,
        concurrencyKey: options.concurrencyKey ?? null,
        budget: options.budget ?? null,
        budgetCost: budgetCostValue(options),
        executionTimeoutMs: executionTimeoutValue(options.executionTimeoutMs),
        maxAttempts: maxAttemptsValue(options.maxAttempts),
        retryPolicy: options.retryPolicy ?? null,
        prerequisiteTaskId: null,
        dependencies: null,
        tags: options.tags ?? [],
      },
      serializedPayload,
    );
  }

  private async acceptedChildVersions(
    parentTaskId: string,
    joinName?: string,
  ): Promise<ChildVersions> {
    const edges = await this.context.database.query<{
      parent_task_id: string;
      child_task_id: string;
      child_name: string;
      child_type: string;
    }>(joinName === undefined ? SQL_STATEMENTS["task_child"] : SQL_STATEMENTS["task_child_in"], [
      parentTaskId,
      joinName ?? 101,
    ]);
    const versions = new Map<string, { type: string; version: string | null; queue: string }>();
    for (const edge of edges.rows) {
      if (edge.parent_task_id.toLowerCase() !== parentTaskId.toLowerCase()) continue;
      const child = await this.context.database.query<{
        contract_version: string | null;
        queue_name: string;
      }>(SQL_STATEMENTS["get_task"], [edge.child_task_id]);
      const row = expectOneRow(child, "get_task");
      versions.set(edge.child_name, {
        type: edge.child_type,
        version: row.contract_version,
        queue: row.queue_name,
      });
    }
    return versions;
  }

  private async initialChildRequest(
    parentTaskId: string,
    build: BuildChildRequest,
    joinName?: string,
  ): Promise<string> {
    try {
      return await build();
    } catch (error) {
      if (!contractRejected(error)) throw error;
      const versions = await this.acceptedChildVersions(parentTaskId, joinName);
      if (versions.size === 0) throw error;
      try {
        return await build(versions);
      } catch (acceptedError) {
        if (contractRejected(acceptedError)) throw error;
        throw acceptedError;
      }
    }
  }

  private async replayedChildRow<TRow extends { status: string }>(
    parentTaskId: string,
    row: TRow,
    request: string,
    build: BuildChildRequest,
    write: (request: string) => Promise<TRow>,
    joinName?: string,
  ): Promise<TRow> {
    if (row.status !== "conflict") return row;
    const versions = await this.acceptedChildVersions(parentTaskId, joinName);
    if (versions.size === 0) return row;
    let accepted: string;
    try {
      accepted = await build(versions);
    } catch (error) {
      if (contractRejected(error)) return row;
      throw error;
    }
    // PostgreSQL still compares the entire request. Re-stamping never accepts a changed payload,
    // type, option, or set, and a second conflict is returned without another retry.
    return accepted === request ? row : write(accepted);
  }

  /** Check a child request before the first statement of its creation. */
  validateChild(
    workerId: string,
    name: string,
    options: NamedChildTaskOptions = {},
    joinName?: string,
  ): NamedChildTaskOptions {
    validateChildName(name);
    validateWorkerId(workerId);
    return snapshotChildOptions(options, joinName);
  }

  /**
   * Check every request of a child set before the first statement, so an invalid option of a later
   * child is refused before a contract read for an earlier child.
   */
  validateChildren(
    parent: ClaimedTask,
    workerId: string,
    children: readonly NamedChildTaskRequest[],
    joinName?: string,
  ): readonly NamedChildTaskRequest[] {
    if (!Array.isArray(children)) throw new TypeError("Children must be an array");
    validateWorkerId(workerId);
    if (children.length > 100) throw new ChildLimitExceededError(parent.id);
    const names = new Set<string>();
    for (const { name } of children) {
      validateChildName(name);
      if (names.has(name)) throw new TypeError("Child names must be unique");
      names.add(name);
    }
    return validateChildSetOptions(children, joinName);
  }

  /**
   * Check every request of a child set with {@link validateChildren}, then encode each payload.
   * Both steps send no statement.
   */
  encodeChildren(
    parent: ClaimedTask,
    workerId: string,
    children: readonly NamedChildTaskRequest[],
    joinName?: string,
  ): EncodedChildRequest[] {
    const snapshots = this.validateChildren(parent, workerId, children, joinName);
    return snapshots.map((request) => ({
      request: {
        ...request,
        options:
          request.options === undefined
            ? undefined
            : checkedOptions(request.options, `Child options of task type ${request.type}`),
      },
      payload: encodePayload(request.type, request.payload),
    }));
  }

  /**
   * Create a child whose request {@link validateChild} checked and whose payload the caller
   * encoded. Each build of the request reuses that payload text.
   */
  async createChild<TResult extends Json = Json>(
    parent: ClaimedTask,
    workerId: string,
    name: string,
    type: string,
    payload: EncodedJson,
    options: NamedChildTaskOptions = {},
    sink?: WorkerLogSink,
    joinName?: string,
  ): Promise<CreateChildResult<TResult>> {
    const build: BuildChildRequest = async (versions) => {
      const requests = await this.childRequests(
        parent,
        [{ name, type, payload, options }],
        joinName,
        versions,
      );
      return requests[0]!;
    };
    const request = await this.initialChildRequest(parent.id, build, joinName);
    const write = async (encoded: string): Promise<CreateChildRow> => {
      const statement = joinName === undefined ? "create_child_v2" : "create_child_v3";
      const values = [parent.id, workerId, parent.fenceToken.toString(), name, encoded];
      if (joinName !== undefined) values.push(joinName);
      const result = await queryFencedWrite<CreateChildRow>(
        this.context.database,
        SQL_STATEMENTS[statement],
        values,
      );
      return expectOneRow(result, `workhorse.${statement}`);
    };
    const row = await this.replayedChildRow(
      parent.id,
      await write(request),
      request,
      build,
      write,
      joinName,
    );
    if (row.status === "stale") throw new ChildLeaseLostError(parent.id);
    if (row.status === "conflict")
      throw new ChildConflictError(parent.id, name, row.stored_child_name ?? undefined);
    if (row.status === "limit_exceeded") throw new ChildLimitExceededError(parent.id);
    if (row.status === "result_too_large") {
      throw new ChildResultLimitExceededError(
        parent.id,
        row.result_bytes ?? 0,
        row.result_limit_bytes ?? 0,
      );
    }
    if (row.status !== "created" && row.status !== "completed") {
      throw new Error(`Unexpected child status: ${row.status}`);
    }
    writeLog(sink, "info", "workhorse.task.child_processed", "Child task processed", {
      "workhorse.task.id": parent.id,
      "workhorse.queue.name": parent.queue,
      "workhorse.child.name": name,
      "workhorse.child.status": row.status,
      "workhorse.worker.id": workerId,
    });
    return { status: row.status, child: childRecord<TResult>(parent.id, name, row) };
  }

  async createChildren<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly EncodedChildRequest[],
    sink?: WorkerLogSink,
    joinName?: string,
  ): Promise<CreateChildrenResult<ChildOutcomes<TResult>>> {
    return this.createChildrenWithMode<ChildOutcomes<TResult>>(
      parent,
      workerId,
      children,
      "settled",
      sink,
      joinName,
    );
  }

  async createChildrenAll<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly EncodedChildRequest[],
    sink?: WorkerLogSink,
    joinName?: string,
  ): Promise<CreateChildrenResult<TResult>> {
    return this.createChildrenWithMode<TResult>(
      parent,
      workerId,
      children,
      "all_success",
      sink,
      joinName,
    );
  }

  private async createChildrenWithMode<TResult extends Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly EncodedChildRequest[],
    mode: "settled" | "all_success",
    sink: WorkerLogSink | undefined,
    joinName: string | undefined,
  ): Promise<CreateChildrenResult<TResult>> {
    const inputs = children.map(({ request, payload }) => ({ ...request, payload }));
    const build: BuildChildRequest = async (versions) => {
      const requests = await this.childRequests(parent, inputs, joinName, versions);
      const members = inputs.map(
        ({ name }, index) => `{"name":${JSON.stringify(name)},"request":${requests[index]}}`,
      );
      return `[${members.join(",")}]`;
    };
    const request = await this.initialChildRequest(parent.id, build, joinName);
    const write = async (encoded: string): Promise<CreateChildrenRow> => {
      const statement = joinName === undefined ? "create_children_v2" : "create_children_v3";
      const values = [parent.id, workerId, parent.fenceToken.toString(), encoded, mode];
      if (joinName !== undefined) values.push(joinName);
      const result = await queryFencedWrite<CreateChildrenRow>(
        this.context.database,
        SQL_STATEMENTS[statement],
        values,
      );
      return expectOneRow(result, `workhorse.${statement}`);
    };
    const row = await this.replayedChildRow(
      parent.id,
      await write(request),
      request,
      build,
      write,
      joinName,
    );
    if (row.status === "stale") throw new ChildLeaseLostError(parent.id);
    if (row.status === "conflict") throw new ChildConflictError(parent.id, "child set");
    if (row.status === "limit_exceeded") throw new ChildLimitExceededError(parent.id);
    if (row.status === "result_too_large") {
      throw new ChildResultLimitExceededError(
        parent.id,
        row.result_bytes ?? 0,
        row.result_limit_bytes ?? 0,
      );
    }
    if ((row.status !== "created" && row.status !== "completed") || row.children === null) {
      throw new Error(`Unexpected child-set status: ${row.status}`);
    }
    const mapped = row.children.map((child) => ({
      parentTaskId: parent.id,
      childTaskId: child.childTaskId,
      name: child.name,
      type: child.type,
      createdAt: new Date(child.createdAt),
      joinedAt: child.joinedAt === null ? null : new Date(child.joinedAt),
      result: child.result ?? null,
    }));
    writeLog(sink, "info", "workhorse.task.child_processed", "Child set processed", {
      "workhorse.task.id": parent.id,
      "workhorse.queue.name": parent.queue,
      "workhorse.child.count": mapped.length,
      "workhorse.child.status": row.status,
      "workhorse.worker.id": workerId,
    });
    const joinedResults = Object.fromEntries(
      row.children.map((child) => [child.name, mode === "settled" ? child.outcome : child.result]),
    ) as TResult;
    return row.status === "created"
      ? { status: "created", children: mapped }
      : { status: "completed", children: mapped, results: joinedResults };
  }
}
