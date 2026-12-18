import { expectTypeOf, it } from "vitest";
import { Pool, replayHandler } from "../src/index.js";
import type {
  Admin,
  BatchHandlerContext,
  CheckpointOptions,
  CheckpointPermit,
  ChildTaskOptions,
  ChildTaskRequest,
  ClaimedTask,
  DurableKind,
  DurableName,
  DurableState,
  Handler,
  HandlerContext,
  HandlerReplayReport,
  HandlerResult,
  Json,
  NamedChildTaskOptions,
  NamedChildTaskRequest,
  TaskSnapshot,
  Queryable,
  Queue,
  TaskGroup,
  VersionedHandler,
  VersionedHandlerContext,
  Worker,
} from "../src/index.js";

it("accepts 1.4.2 handler contexts and exhaustive replay reports", () => {
  type PreviousKind = "checkpoint" | "wait" | "signal" | "receive" | "humanWait" | "child";
  type NewMethods = Exclude<keyof VersionedHandlerContext, keyof HandlerContext>;
  expectTypeOf<DurableKind>().toEqualTypeOf<PreviousKind>();
  expectTypeOf<keyof DurableName>().toEqualTypeOf<"kind" | "name" | "joinName">();
  expectTypeOf<HandlerReplayReport["replayed"][number]["kind"]>().toEqualTypeOf<PreviousKind>();
  expectTypeOf<NewMethods>().toEqualTypeOf<
    | "registerCompensation"
    | "retryCheckpoint"
    | "publishState"
    | "getTaskState"
    | "receiveUpdate"
    | "acknowledgeUpdate"
  >();
  expectTypeOf<Extract<keyof BatchHandlerContext, NewMethods>>().toBeNever();
  expectTypeOf<Handler>().toMatchTypeOf<VersionedHandler>();
});

function assertNonJsonTypeArgumentsFail(queue: Queue, admin: Admin): void {
  // @ts-expect-error Date cannot be stored in a JSON payload column.
  expectTypeOf<ClaimedTask<Date>>().toBeObject();
  // @ts-expect-error Date cannot be stored in a JSON result column.
  expectTypeOf<TaskSnapshot<Date>>().toBeObject();
  // @ts-expect-error Date cannot be stored in a JSON payload column.
  void queue.claim<Date>("worker");
  // @ts-expect-error Date cannot be stored in a JSON result column.
  void admin.getTask<Date>("task");
}

it("constrains claimed payloads and snapshot results to JSON", () => {
  expectTypeOf<Awaited<ReturnType<Queue["claim"]>>>().toEqualTypeOf<ClaimedTask | null>();
  expectTypeOf<Awaited<ReturnType<Admin["getTask"]>>>().toEqualTypeOf<TaskSnapshot | null>();
  expectTypeOf(assertNonJsonTypeArgumentsFail).toBeFunction();
});

it("exports the options type that child task requests name", () => {
  expectTypeOf<NonNullable<ChildTaskRequest["options"]>>().toEqualTypeOf<ChildTaskOptions>();
  expectTypeOf<ChildTaskOptions>().not.toHaveProperty("handlerVersion");
  expectTypeOf<
    NonNullable<NamedChildTaskRequest["options"]>
  >().toEqualTypeOf<NamedChildTaskOptions>();
  expectTypeOf<NamedChildTaskOptions["handlerVersion"]>().toEqualTypeOf<string | undefined>();
  expectTypeOf<NamedChildTaskOptions["cancelWithParent"]>().toEqualTypeOf<boolean | undefined>();
  expectTypeOf<HandlerContext["runChild"]>()
    .parameter(3)
    .toEqualTypeOf<ChildTaskOptions | undefined>();
  expectTypeOf<HandlerContext["runChildIn"]>()
    .parameter(4)
    .toEqualTypeOf<NamedChildTaskOptions | undefined>();
});

it("exports the default node-postgres pool as a queryable", () => {
  expectTypeOf<InstanceType<typeof Pool>>().toMatchTypeOf<Queryable>();
});

it("separates application queue operations from administrative operations", () => {
  expectTypeOf<Queue>().not.toHaveProperty("getTask");
  expectTypeOf<Queue>().not.toHaveProperty("listTasks");
  expectTypeOf<Queue>().not.toHaveProperty("pauseQueue");
  expectTypeOf<Queue>().not.toHaveProperty("purgeQueue");
  expectTypeOf<Queue>().not.toHaveProperty("listCheckpoints");
  expectTypeOf<Queue>().not.toHaveProperty("getProgress");
  expectTypeOf<Queue>().not.toHaveProperty("listWaits");
  expectTypeOf<Queue>().not.toHaveProperty("readWorkerCheckpoints");
  expectTypeOf<Queue>().not.toHaveProperty("readWorkerProgress");
  expectTypeOf<Queue>().not.toHaveProperty("readWorkerWaits");

  expectTypeOf<Admin>().toHaveProperty("getTask");
  expectTypeOf<Admin>().toHaveProperty("listTasks");
  expectTypeOf<Admin>().toHaveProperty("pauseQueue");
  expectTypeOf<Admin>().toHaveProperty("purgeQueue");
  expectTypeOf<Admin>().toHaveProperty("listCheckpoints");
  expectTypeOf<Admin>().toHaveProperty("getProgress");
  expectTypeOf<Admin>().toHaveProperty("listWaits");
});

// SM-1969 and SM-2012 (ADR 0119): the run time stores null for a handler or a checkpoint operation
// that returns no value. A handler whose result type includes null can return no value, and a
// handler whose result type excludes null must return a value of that type.
const noValueHandler: Handler<{ id: string }> = async () => {};
const syncNoValueHandler: Handler<{ id: string }> = () => {};
const nullableResult: Handler<{ id: string }, { id: string } | null> = async () => {};
// @ts-expect-error A handler typed with a result that excludes null must return its value.
const requiredResult: Handler<{ id: string }, { id: string }> = async () => {};
// @ts-expect-error The same holds for a handler that returns at once.
const requiredSyncResult: Handler<{ id: string }, { id: string }> = () => {};
const nullResult: Handler<{ id: string }> = async () => null;
const valueResult: Handler<{ id: string }, { id: string }> = async (payload) => payload;

// A caller of a handler reads a HandlerResult, which can be undefined. The wrapper of SM-2012 that
// returned the value as Json compiled before this change, and now needs `?? null`.
const wrapped = async (handler: Handler<null>, context: HandlerContext<null>): Promise<Json> =>
  // @ts-expect-error The value of a handler call can be undefined.
  await handler(null, context);
const fixedWrapper = async (handler: Handler<null>, context: HandlerContext<null>): Promise<Json> =>
  (await handler(null, context)) ?? null;
const forwardingWrapper = async (
  handler: Handler<null>,
  context: HandlerContext<null>,
): Promise<HandlerResult> => await handler(null, context);

// A generic wrapper with the result type R returns HandlerResult<R>. `?? null` does not give R,
// because R can exclude null.
async function genericWrapper<P extends Json, R extends Json>(
  handler: Handler<P, R>,
  payload: P,
  context: HandlerContext<P>,
): Promise<HandlerResult<R>> {
  return await handler(payload, context);
}
async function genericNullWrapper<P extends Json, R extends Json>(
  handler: Handler<P, R>,
  payload: P,
  context: HandlerContext<P>,
): Promise<R> {
  // @ts-expect-error `R | null` is not R for a generic R.
  return (await handler(payload, context)) ?? null;
}

function assertHandlerRegistration(worker: Worker, state: DurableState): void {
  worker.handle("welcome", async () => {});
  worker.handle("welcome", () => {});
  worker.handle("welcome", async (payload: { id: string }) => payload);
  // @ts-expect-error An explicit result type that excludes null requires a value.
  worker.handle<{ id: string }, { id: string }>("welcome", async () => {});
  expectTypeOf(replayHandler(async () => {}, null, state)).toEqualTypeOf<
    Promise<HandlerReplayReport<Json>>
  >();
  expectTypeOf(replayHandler(async () => ({ id: "a1" }), null, state)).toEqualTypeOf<
    Promise<HandlerReplayReport<{ id: string }>>
  >();
}

function assertCheckpointTypes(context: HandlerContext): void {
  const permit: CheckpointPermit = { budget: "provider" };
  expectTypeOf(context.checkpoint("send", async () => {}, { permit })).toEqualTypeOf<
    Promise<null>
  >();
  expectTypeOf(context.checkpoint("size", () => 1, { input: null, permit })).toMatchTypeOf<
    Promise<number>
  >();
  expectTypeOf(context.checkpoint("welcome", async () => {})).toEqualTypeOf<Promise<null>>();
  expectTypeOf(context.checkpoint("count", () => 1)).toMatchTypeOf<Promise<number>>();
  expectTypeOf(context.checkpoint("account", async () => ({ id: "a1" }))).toEqualTypeOf<
    Promise<{ id: string }>
  >();
  expectTypeOf(context.checkpoint<{ id: string }>("account", () => ({ id: "a1" }))).toEqualTypeOf<
    Promise<{ id: string }>
  >();
  // @ts-expect-error A checkpoint whose value type excludes null must return a value.
  void context.checkpoint<{ id: string }>("account", async () => {});
}

function assertSharedCheckpointTypes(
  batch: BatchHandlerContext,
  context: HandlerContext | BatchHandlerContext,
  options: CheckpointOptions,
): void {
  const shared: Pick<HandlerContext, "checkpoint"> = batch;
  expectTypeOf(shared.checkpoint).toBeFunction();
  expectTypeOf(batch.checkpoint("count", () => 1, options)).toMatchTypeOf<Promise<number>>();
  expectTypeOf(batch.checkpoint("send", async () => {}, options)).toEqualTypeOf<Promise<null>>();
  expectTypeOf(context.checkpoint("count", () => 1)).toMatchTypeOf<Promise<number>>();
  expectTypeOf(context.checkpoint("count", () => 1, options)).toMatchTypeOf<Promise<number>>();
  expectTypeOf(context.checkpoint("send", async () => {})).toEqualTypeOf<Promise<null>>();
  expectTypeOf(context.checkpoint("send", async () => {}, options)).toEqualTypeOf<Promise<null>>();
}

it("keeps ordinary calls compatible but excludes permits from batch options and the queue", () => {
  expectTypeOf(assertSharedCheckpointTypes).toBeFunction();
  type BatchOptions = NonNullable<Parameters<BatchHandlerContext["checkpoint"]>[2]>;
  expectTypeOf<BatchOptions>().not.toHaveProperty("permit");
  expectTypeOf<{ permit: CheckpointPermit }>().not.toMatchTypeOf<BatchOptions>();
  expectTypeOf<{ input: null }>().toMatchTypeOf<BatchOptions>();
  expectTypeOf<HandlerContext>().not.toHaveProperty("checkpointPermit");
  expectTypeOf<Queue>().not.toHaveProperty("checkpointPermit");
});

it("lets a handler return no value and adds a void checkpoint signature", () => {
  expectTypeOf(assertCheckpointTypes).toBeFunction();
  expectTypeOf(assertHandlerRegistration).toBeFunction();
  expectTypeOf([genericWrapper, genericNullWrapper]).toBeArray();
  expectTypeOf([
    noValueHandler,
    syncNoValueHandler,
    nullableResult,
    requiredResult,
    requiredSyncResult,
    nullResult,
    valueResult,
  ]).toBeArray();
  expectTypeOf<HandlerResult<{ id: string }>>().toEqualTypeOf<{ id: string }>();
  expectTypeOf<HandlerResult<{ id: string } | null>>().toEqualTypeOf<{
    id: string;
  } | null | void>();
  expectTypeOf<ReturnType<Handler<null>>>().toEqualTypeOf<Promise<HandlerResult> | HandlerResult>();
  expectTypeOf(wrapped).returns.toEqualTypeOf<Promise<Json>>();
  expectTypeOf(fixedWrapper).returns.toEqualTypeOf<Promise<Json>>();
  expectTypeOf(forwardingWrapper).returns.toEqualTypeOf<Promise<HandlerResult>>();
  expectTypeOf<
    Awaited<ReturnType<typeof replayHandler<{ id: string }, { id: string }>>>
  >().toEqualTypeOf<HandlerReplayReport<{ id: string }>>();
});

it("keeps a task group object of 1.2.0, which has no name, assignable to TaskGroup", () => {
  // A 1.2.0 caller can build a TaskGroup, for example as a test double. The name that 1.3.0 adds
  // must not make that object a type error (docs/versioning.md).
  const earlier: TaskGroup = {
    id: "019a0000-0000-7000-8000-000000000001",
    state: "open",
    result: null,
    counts: { total: 0, succeeded: 0, failed: 0, canceled: 0, pending: 0 },
    createdAt: new Date(0),
    sealedAt: null,
    finishedAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    callbacks: [],
  };
  expectTypeOf(earlier.name).toEqualTypeOf<string | null | undefined>();
});
