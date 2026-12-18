import { describe, expect, it, vi } from "vitest";
import {
  ChildLimitExceededError,
  checkpointInputFingerprint,
  HandlerReplayError,
  replayHandler,
  type DurableState,
  type VersionedDurableState,
  VersionedHandlerReplayError,
  replayVersionedHandler,
} from "../src/index.js";
import type { Json } from "../src/types.js";
import type { Handler } from "../src/worker.js";

type Order = { orderId: string };

describe("replay of compensation, checkpoint retries and updates", () => {
  const cleanup = { queue: "cleanup", type: "refund", payload: null };
  const inputFingerprint = checkpointInputFingerprint(42);
  const policy = { inputFingerprint, maxStarts: 3, delayMs: 100 };
  const state = {
    compensations: { charge: { inputFingerprint, cleanup, position: 1 } },
    checkpointRetries: { charge: policy },
    checkpoints: { charge: { inputFingerprint, value: null } },
  };

  it("refuses versioned fixtures before a legacy replay can skip their records", async () => {
    const handler = vi.fn<Handler<null, null>>(() => null);
    await expect(replayHandler(handler, null, state)).rejects.toThrow(/replayVersionedHandler/);
    expect(handler).not.toHaveBeenCalled();
    await replayHandler(
      (_, ctx) => {
        expect(ctx).not.toHaveProperty("retryCheckpoint");
      },
      null,
      {},
    );
    const versioned = await replayVersionedHandler(() => null, null, state);
    expect(versioned.unused).toEqual([
      { kind: "checkpoint", name: "charge" },
      { kind: "checkpointRetry", name: "charge" },
      { kind: "compensation", name: "charge" },
    ]);
  });

  it("refuses overlapping retry starts before returning the stored result", async () => {
    await expect(
      replayVersionedHandler(
        async (_, ctx) => {
          const retry = () => ctx.retryCheckpoint("charge", 42, 3, 100, () => 1);
          await Promise.all([retry(), retry()]);
        },
        null,
        state,
      ),
    ).rejects.toMatchObject({ name: "DurableOperationError", status: "in_flight" });
  });

  it("checks the registration and policy before returning the stored value", async () => {
    const operation = vi.fn<() => number>(() => 1);
    const run = (fixture: VersionedDurableState) =>
      replayVersionedHandler(
        async (_, ctx) => {
          const position = await ctx.registerCompensation("charge", 42, cleanup);
          return [position, await ctx.retryCheckpoint("charge", 42, 3, 100, operation)];
        },
        null,
        fixture,
      );
    await expect(run(state)).resolves.toMatchObject({
      unused: [],
      outcome: { status: "completed", result: [1, null] },
    });
    await expect(
      run({ ...state, checkpointRetries: { charge: { ...policy, maxStarts: 2 } } }),
    ).rejects.toBeInstanceOf(VersionedHandlerReplayError);
    await expect(
      run({
        ...state,
        compensations: {
          charge: { inputFingerprint, position: 1, cleanup: { ...cleanup, type: "other" } },
        },
      }),
    ).rejects.toBeInstanceOf(VersionedHandlerReplayError);
    await expect(
      run({
        compensations: state.compensations,
        checkpointRetries: { charge: { ...policy, pending: true } },
      }),
    ).resolves.toMatchObject({
      outcome: { status: "suspended", at: { kind: "checkpointRetry", name: "charge" } },
    });
    await expect(run({})).rejects.toBeInstanceOf(VersionedHandlerReplayError);
    expect(operation).not.toHaveBeenCalled();
  });

  it("keeps applied deliveries and state across publication without applying twice", async () => {
    const fixture: VersionedDurableState = {
      taskState: { initial: 0, state: 3, revision: 1 },
      updates: {
        first: { status: "applied", requestId: "one", actor: "buyer", input: 3 },
        second: { status: "delivered", requestId: "two", actor: "seller", input: null },
      },
    };
    const report = await replayVersionedHandler(
      async (_, ctx) => {
        await ctx.publishState(0);
        const first = await ctx.receiveUpdate("first");
        const second = await ctx.receiveUpdate("second");
        const revision = (await ctx.getTaskState())!.revision;
        await ctx.acknowledgeUpdate("second", second.requestId, revision, {
          decision: "applied",
          state: null,
          result: true,
        });
        await ctx.publishState(0);
        const current = await ctx.getTaskState();
        return [
          first.status,
          (await ctx.receiveUpdate("second")).status,
          current!.state,
          current!.revision,
        ];
      },
      null,
      fixture,
    );
    expect(report.outcome).toEqual({
      status: "completed",
      result: ["applied", "applied", null, 2],
    });
    expect(fixture.taskState).toEqual({ initial: 0, state: 3, revision: 1 });
    expect(fixture.updates?.second).toMatchObject({ status: "delivered" });
  });

  it("does not let allowNew skip a stored delivery that still needs a decision", async () => {
    const fixture: VersionedDurableState = {
      taskState: { initial: 0, state: 3, revision: 1 },
      updates: {
        first: { status: "applied", requestId: "one", actor: "buyer", input: 3 },
        second: { status: "delivered", requestId: "two", actor: "seller", input: null },
      },
    };
    const run = (decide: boolean) =>
      replayVersionedHandler(
        async (_, ctx) => {
          await ctx.publishState(0);
          await ctx.receiveUpdate("first");
          if (decide) {
            const delivery = await ctx.receiveUpdate("second");
            await ctx.acknowledgeUpdate("second", delivery.requestId, 1, {
              decision: "rejected",
              result: null,
            });
          }
          await ctx.receiveUpdate("third");
        },
        null,
        fixture,
        { allowNew: ["third"] },
      );
    await expect(run(false)).rejects.toMatchObject({
      problem: { reason: "conflict", at: { kind: "update", name: "third" } },
    });
    await expect(run(true)).resolves.toMatchObject({
      outcome: { status: "suspended", at: { name: "third" } },
    });
  });

  it("stops at an update reservation and refuses a changed initial state", async () => {
    const fixture: VersionedDurableState = {
      taskState: { initial: 0, state: null, revision: 1 },
      updates: { one: { pending: true } },
    };
    const run = (initial: number) =>
      replayVersionedHandler(
        async (_, ctx) => {
          await ctx.publishState(initial);
          await ctx.receiveUpdate("one");
        },
        null,
        fixture,
      );
    await expect(run(0)).resolves.toMatchObject({
      outcome: { status: "suspended", at: { kind: "update", name: "one" } },
    });
    await expect(run(1)).rejects.toMatchObject({
      problem: { at: { kind: "publication", name: "initial" } },
    });
  });
});

it("keeps a receive ID separate from the order and names of child joins", async () => {
  const childJoins = ["first", "second"].map((joinName) => ({
    joinName,
    children: {
      calculate: {
        name: "calculate",
        type: "price",
        payload: null,
        outcome: { status: "succeeded" as const, result: joinName },
      },
    },
  }));
  const report = await replayHandler(
    async (_, context) => [
      await context.runChildIn("first", "calculate", "price", null),
      await context.receiveSignal("calculate", "second"),
      await context.runChildIn("second", "calculate", "price", null),
    ],
    null,
    { childJoins, receives: { second: { mailbox: "calculate", payload: "approved" } } },
  );
  expect(report.outcome).toEqual({ status: "completed", result: ["first", "approved", "second"] });
});

it("replays a signal by receive ID and rejects a change of mailbox or mode", async () => {
  const state = { receives: { first: { mailbox: "progress", payload: null } } };
  const run = (name: string) =>
    replayHandler(async (_, context) => context.receiveSignal(name, "first"), {}, state);
  await expect(run("progress")).resolves.toMatchObject({
    outcome: { status: "completed", result: null },
  });
  await expect(run("other")).rejects.toBeInstanceOf(HandlerReplayError);
  await expect(
    replayHandler(async (_, context) => context.waitForSignal("progress"), {}, state),
  ).rejects.toBeInstanceOf(HandlerReplayError);
  await expect(
    replayHandler(
      async (_, context) => context.receiveSignal("progress", "first"),
      {},
      { receives: { first: { mailbox: "progress", pending: true } } },
    ),
  ).resolves.toMatchObject({
    outcome: { status: "suspended", at: { kind: "receive", name: "first" } },
  });
});

describe("overlapping signal receives", () => {
  const at = { kind: "receive", name: "r" };
  const run = (state: DurableState, mailbox: string) =>
    replayHandler(
      async (_, context) =>
        Promise.all([context.receiveSignal("a", at.name), context.receiveSignal(mailbox, at.name)]),
      {},
      state,
    );

  it.each([
    { source: "pending", state: { receives: { r: { mailbox: "a", pending: true as const } } } },
    { source: "new", state: {} },
  ])("checks the mailbox even when the first receive is $source", async ({ state }) => {
    await expect(run(state, "a")).resolves.toMatchObject({ outcome: { status: "suspended", at } });
    await expect(run(state, "b")).rejects.toMatchObject({ problem: { reason: "conflict", at } });
  });

  it("replays one delivery twice only for the same mailbox", async () => {
    const state = { receives: { r: { mailbox: "a", payload: 12 } } };
    await expect(run(state, "a")).resolves.toMatchObject({
      replayed: [at],
      outcome: { status: "completed", result: [12, 12] },
    });
    await expect(run(state, "b")).rejects.toMatchObject({ problem: { reason: "conflict", at } });
  });

  it("reports a mailbox conflict even if the handler catches it", async () => {
    const replay = replayHandler(
      async (_, context) => {
        await Promise.allSettled([
          context.receiveSignal("a", at.name),
          context.receiveSignal("b", at.name),
        ]);
      },
      {},
      {},
    );
    await expect(replay).rejects.toMatchObject({ problem: { reason: "conflict", at } });
  });

  it("keeps the first problem when the receive ID is missing before a stored name", async () => {
    await expect(run({ signals: { other: { pending: true } } }, "b")).rejects.toMatchObject({
      problem: { reason: "new_before_stored", at },
    });
  });
});

// The state that the old `order.ship` code stored: it reserved stock and waits for the payment.
const waitingForPayment: DurableState = {
  checkpoints: { reserve: { value: { reservationId: "r-1" } } },
  signals: { "payment-cleared": { pending: true } },
};

function warehouse() {
  return {
    reserve: vi.fn<() => Promise<Json>>(async () => ({ reservationId: "r-2" })),
    ship: vi.fn<() => Promise<Json>>(async () => ({ shipmentId: "s-1" })),
  };
}

async function replayError(run: Promise<unknown>): Promise<HandlerReplayError> {
  const error: unknown = await run.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(HandlerReplayError);
  return error as HandlerReplayError;
}

const catchesTheReplayError: Handler<Order> = async (payload, ctx) => {
  await ctx.checkpoint("audit", () => "logged").catch(() => null);
  await ctx.checkpoint("reserve", () => "r-3");
  return null;
};

const sleepsUntilTen: Handler<Order> = async (payload, ctx) => {
  await ctx.sleepUntil("ship-window", new Date("2026-10-12T10:00:00.000Z"));
  return null;
};

const sleepsRelative: Handler<Order> = async (payload, ctx) => {
  await ctx.sleep("cooldown", 120_000);
  return "done";
};

const sleepsAbsolute: Handler<Order> = async (payload, ctx) => {
  await ctx.sleepUntil("cooldown", new Date("2026-10-12T09:01:00.000Z"));
  return "done";
};

const changesTheChild: Handler<Order> = async (payload, ctx) =>
  ctx.runChild("label", "label.print", { orderId: "o-1", copies: 2 });

const changesTheContext: Handler<Order> = async (payload, ctx) => {
  await ctx.runChild("label", "label.print", { orderId: "o-1" });
  return ctx.waitForHuman("approve", { amount: 20 });
};

const dropsTheReservation: Handler<Order> = async (payload, ctx) => {
  await ctx.waitForSignal("payment-cleared");
  return null;
};

const startsTwoChildren: Handler<Order> = async (payload, ctx) => {
  await ctx.checkpoint("reserve", () => "r-3");
  await ctx.runChildren([
    { name: "label", type: "label.print", payload: null },
    { name: "invoice", type: "invoice.send", payload: null },
  ]);
  return null;
};

const joinsTwoChildren: Handler<Order> = async (payload, ctx) =>
  ctx.runChildren([
    { name: "label", type: "label.print", payload: null, options: { priority: 5 } },
    { name: "invoice", type: "invoice.send", payload: null },
  ]);

const joinsAllChildren: Handler<Order> = async (payload, ctx) =>
  ctx.runChildrenAll([{ name: "label", type: "label.print", payload: null }]);

const joinsSettledChildren: Handler<Order> = async (payload, ctx) =>
  ctx.runChildren([{ name: "label", type: "label.print", payload: null }]);

const runsTheLabelChild: Handler<Order> = async (payload, ctx) =>
  ctx.runChild("label", "label.print", null);

const overlapsTwoLabelRequests: Handler<Order> = async (payload, ctx) =>
  Promise.all([
    ctx.runChild("label", "label.print", { copies: 1 }),
    ctx.runChild("label", "label.print", { copies: 2 }),
  ]);

const repeatsAChildName: Handler<Order> = async (payload, ctx) =>
  ctx.runChildren([
    { name: "label", type: "label.print", payload: null },
    { name: "label", type: "label.print", payload: null },
  ]);

const joinsOneOfTwoChildren: Handler<Order> = async (payload, ctx) =>
  ctx.runChildren([{ name: "label", type: "label.print", payload: null }]);

const renamesTheLabelChild: Handler<Order> = async (payload, ctx) =>
  ctx.runChild("print-label", "label.print", null);

const overlapsTwoApprovalContexts: Handler<Order> = async (payload, ctx) =>
  Promise.all([
    ctx.waitForHuman("approve", { amount: 10 }),
    ctx.waitForHuman("approve", { amount: 20 }),
  ]);

const overlapsTwoLabelSets: Handler<Order> = async (payload, ctx) =>
  Promise.all([
    ctx.runChildren([{ name: "label", type: "label.print", payload: null }]),
    ctx.runChildren([
      { name: "label", type: "label.print", payload: null, options: { priority: 5 } },
    ]),
  ]);

const readsTheLookupFingerprint: Handler<Order> = async (payload, ctx) =>
  (await ctx.getCheckpoint("lookup"))?.inputFingerprint ?? null;

const rawJSON = (JSON as unknown as { rawJSON(text: string): Json }).rawJSON;

// A human context whose number is a JSON.rawJSON token, and a stored context with the same key.
const approvesCopies =
  (token: string): Handler<Order> =>
  async (payload, ctx) =>
    ctx.waitForHuman("approve", { copies: rawJSON(token) });
const storedCopies = (copies: Json): DurableState => ({
  humanWaits: { approve: { context: { copies }, result: "approved" } },
});

// A child request and a human context with one escaped key, and the stored values of the same
// request. The stored values put the key first, so they do not have the shape of the request.
const asksFor =
  (key: string): Handler<Order> =>
  async (payload, ctx) => {
    await ctx.runChild("label", "label.print", { printerId: "p-1", [key]: 1 });
    return ctx.waitForHuman("approve", { approverId: "a-1", [key]: 1 });
  };
const storedFor = (key: string): DurableState => ({
  children: {
    label: {
      type: "label.print",
      payload: { [key]: 1, printerId: "p-1" },
      outcome: { status: "succeeded", result: "label-1" },
    },
  },
  humanWaits: { approve: { context: { [key]: 1, approverId: "a-1" }, result: "approved" } },
});

function storedLabel(set: "settled" | "all_success" | undefined): DurableState {
  return {
    children: {
      label: {
        type: "label.print",
        payload: null,
        ...(set === undefined ? {} : { set }),
        outcome: { status: "succeeded", result: "label-1" },
      },
    },
  };
}

describe("replayHandler", () => {
  it("replays unchanged code to the point where the task suspended", async () => {
    const stock = warehouse();
    const handler: Handler<Order> = async (payload, ctx) => {
      await ctx.checkpoint("reserve", () => stock.reserve());
      await ctx.waitForSignal("payment-cleared");
      return ctx.checkpoint("ship", () => stock.ship());
    };

    const report = await replayHandler(handler, { orderId: "o-1" }, waitingForPayment);

    expect(report).toEqual({
      replayed: [
        { kind: "checkpoint", name: "reserve" },
        { kind: "signal", name: "payment-cleared" },
      ],
      new: [],
      unused: [],
      outcome: { status: "suspended", at: { kind: "signal", name: "payment-cleared" } },
    });
    expect(stock.reserve).not.toHaveBeenCalled();
    expect(stock.ship).not.toHaveBeenCalled();
  });

  it("runs a new checkpoint after every stored name and returns the result", async () => {
    const stock = warehouse();
    const handler: Handler<Order> = async (payload, ctx) => {
      const reservation = await ctx.checkpoint("reserve", () => stock.reserve());
      const payment = await ctx.waitForSignal<{ amount: number }>("payment-cleared");
      const shipment = await ctx.checkpoint("ship", () => stock.ship());
      return { reservation, payment, shipment };
    };
    const delivered: DurableState = {
      ...waitingForPayment,
      signals: { "payment-cleared": { payload: { amount: 10 } } },
    };

    const report = await replayHandler(handler, { orderId: "o-1" }, delivered);

    expect(report.new).toEqual([{ kind: "checkpoint", name: "ship" }]);
    expect(report.outcome).toEqual({
      status: "completed",
      result: {
        reservation: { reservationId: "r-1" },
        payment: { amount: 10 },
        shipment: { shipmentId: "s-1" },
      },
    });
    expect(stock.reserve).not.toHaveBeenCalled();
    expect(stock.ship).toHaveBeenCalledOnce();
  });

  it("fails on a renamed checkpoint before its operation runs", async () => {
    const stock = warehouse();
    const handler: Handler<Order> = async (payload, ctx) => {
      await ctx.checkpoint("reserve-stock", () => stock.reserve());
      await ctx.waitForSignal("payment-cleared");
      return null;
    };

    const error = await replayError(replayHandler(handler, { orderId: "o-1" }, waitingForPayment));

    expect(error.problem).toEqual({
      reason: "new_before_stored",
      at: { kind: "checkpoint", name: "reserve-stock" },
    });
    expect(error.names).toEqual({
      replayed: [],
      new: [{ kind: "checkpoint", name: "reserve-stock" }],
      unused: [
        { kind: "checkpoint", name: "reserve" },
        { kind: "signal", name: "payment-cleared" },
      ],
    });
    expect(error.message).toContain('checkpoint "reserve"');
    expect(stock.reserve).not.toHaveBeenCalled();
  });

  it("fails on a checkpoint added before a stored wait", async () => {
    const stock = warehouse();
    const audit = vi.fn<() => string>(() => "logged");
    const handler: Handler<Order> = async (payload, ctx) => {
      await ctx.checkpoint("reserve", () => stock.reserve());
      await ctx.checkpoint("audit", audit);
      await ctx.waitForSignal("payment-cleared");
      return null;
    };

    const error = await replayError(replayHandler(handler, { orderId: "o-1" }, waitingForPayment));

    expect(error.problem).toEqual({
      reason: "new_before_stored",
      at: { kind: "checkpoint", name: "audit" },
    });
    expect(error.names.replayed).toEqual([{ kind: "checkpoint", name: "reserve" }]);
    expect(audit).not.toHaveBeenCalled();
  });

  it("fails when the handler catches the replay error and continues", async () => {
    const error = await replayError(
      replayHandler(catchesTheReplayError, { orderId: "o-1" }, waitingForPayment),
    );

    expect(error.problem.at).toEqual({ kind: "checkpoint", name: "audit" });
  });

  it("fails when a stored absolute wait target conflicts", async () => {
    const state: DurableState = {
      waits: { "ship-window": { mode: "absolute", wakeAt: "2026-10-12T09:00:00.000Z" } },
    };

    const error = await replayError(replayHandler(sleepsUntilTen, { orderId: "o-1" }, state));

    expect(error.problem).toEqual({
      reason: "conflict",
      at: { kind: "wait", name: "ship-window" },
    });
    expect(error.message).toContain("2026-10-12T09:00:00.000Z");
  });

  it("fails when a wait changes its mode, and keeps a changed relative duration", async () => {
    const state: DurableState = {
      waits: {
        cooldown: { mode: "relative", durationMs: 60_000, wakeAt: "2026-10-12T09:01:00.000Z" },
      },
    };

    const report = await replayHandler(sleepsRelative, { orderId: "o-1" }, state);
    const error = await replayError(replayHandler(sleepsAbsolute, { orderId: "o-1" }, state));

    expect(report.outcome).toEqual({ status: "completed", result: "done" });
    expect(error.problem.reason).toBe("conflict");
  });

  it("fails when a child request or a human decision context conflicts", async () => {
    const state: DurableState = {
      children: {
        label: {
          type: "label.print",
          payload: { orderId: "o-1" },
          outcome: { status: "succeeded", result: "label-1" },
        },
      },
      humanWaits: { approve: { context: { amount: 10 }, pending: true } },
    };

    const child = await replayError(replayHandler(changesTheChild, { orderId: "o-1" }, state));
    const human = await replayError(replayHandler(changesTheContext, { orderId: "o-1" }, state));

    expect(child.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "label" } });
    expect(human.problem).toEqual({
      reason: "conflict",
      at: { kind: "humanWait", name: "approve" },
    });
  });

  it("compares a stored child request and a human context with escaped keys", async () => {
    // Before Node 24.22.1 and 26.12.1, JSON.parse can read the key '"' as the key "\\" that an
    // earlier parse made after the same key. The key names occur in no other test of this file.
    const completed = { outcome: { status: "completed", result: "approved" } };

    await expect(
      replayHandler(asksFor("\\"), { orderId: "o-1" }, storedFor("\\")),
    ).resolves.toMatchObject(completed);
    await expect(
      replayHandler(asksFor('"'), { orderId: "o-1" }, storedFor('"')),
    ).resolves.toMatchObject(completed);
    await expect(
      replayHandler(asksFor('"'), { orderId: "o-1" }, storedFor("\\")),
    ).rejects.toMatchObject({
      problem: { reason: "conflict", at: { kind: "child", name: "label" } },
    });
  });

  it("compares a human context as JSON.stringify writes it", async () => {
    // A raw JSON number and a getter that reads an earlier getter keep their JSON.stringify value.
    let copies = 1;
    const context = {
      get printed() {
        copies = 2;
        return rawJSON("1.0");
      },
      get copies() {
        return copies;
      },
    };
    const approves: Handler<Order> = async (payload, ctx) => ctx.waitForHuman("approve", context);
    const state: DurableState = {
      humanWaits: { approve: { context: { copies: 2, printed: 1 }, result: "approved" } },
    };

    await expect(replayHandler(approves, { orderId: "o-1" }, state)).resolves.toMatchObject({
      outcome: { status: "completed", result: "approved" },
    });
  });

  it("keeps -0 and a number beyond the double range apart from 0 and null", async () => {
    for (const [token, copies] of [
      ["-0", 0],
      ["1e400", null],
      ["-1e400", null],
    ] as const) {
      await expect(
        replayHandler(approvesCopies(token), { orderId: "o-1" }, storedCopies(copies)),
      ).rejects.toMatchObject({
        problem: { reason: "conflict", at: { kind: "humanWait", name: "approve" } },
      });
    }
    await expect(
      replayHandler(approvesCopies("1e400"), { orderId: "o-1" }, storedCopies(rawJSON("1e999"))),
    ).resolves.toMatchObject({ outcome: { status: "completed", result: "approved" } });
  });

  it("accepts an added version checkpoint that allowNew names", async () => {
    const stock = warehouse();
    const handler: Handler<Order> = async (payload, ctx) => {
      const startedOnVersion1 = (await ctx.getCheckpoint("reserve")) !== null;
      const version = await ctx.checkpoint("code-version", () => (startedOnVersion1 ? 1 : 2));
      if (version === 1) await ctx.checkpoint("reserve", () => stock.reserve());
      await ctx.waitForSignal("payment-cleared");
      return null;
    };

    const rejected = await replayError(
      replayHandler(handler, { orderId: "o-1" }, waitingForPayment),
    );
    const report = await replayHandler(handler, { orderId: "o-1" }, waitingForPayment, {
      allowNew: ["code-version"],
    });

    expect(rejected.problem.at).toEqual({ kind: "checkpoint", name: "code-version" });
    expect(report.new).toEqual([{ kind: "checkpoint", name: "code-version" }]);
    expect(report.outcome).toEqual({
      status: "suspended",
      at: { kind: "signal", name: "payment-cleared" },
    });
    expect(stock.reserve).not.toHaveBeenCalled();
  });

  it("reports a stored checkpoint that the new code no longer asks for", async () => {
    const report = await replayHandler(dropsTheReservation, { orderId: "o-1" }, waitingForPayment);

    expect(report.unused).toEqual([{ kind: "checkpoint", name: "reserve" }]);
    expect(report.outcome.status).toBe("suspended");
  });

  it("stops at a new wait or child after every stored name", async () => {
    const state: DurableState = { checkpoints: { reserve: { value: "r-1" } } };

    const report = await replayHandler(startsTwoChildren, { orderId: "o-1" }, state);

    expect(report.new).toEqual([
      { kind: "child", name: "label" },
      { kind: "child", name: "invoice" },
    ]);
    expect(report.outcome).toEqual({ status: "suspended", at: { kind: "child", name: "label" } });
  });

  const storedUnitCosts: Record<string, Json>[] = [
    { budget: "vendor" },
    { budget: "vendor", budgetCost: null },
    { budget: "vendor", budgetCost: 1 },
  ];
  it.each(storedUnitCosts)(
    "replays a child with a stored unit cost of %j but refuses a changed cost",
    async (options) => {
      const state: DurableState = {
        children: {
          label: {
            type: "label.print",
            payload: null,
            options,
            outcome: { status: "succeeded", result: "ok" },
          },
        },
      };
      const replay = (budgetCost: number) =>
        replayHandler(
          async (_, context) =>
            context.runChild("label", "label.print", null, { budget: "vendor", budgetCost }),
          null,
          state,
        );
      expect((await replay(1)).outcome).toEqual({ status: "completed", result: "ok" });
      expect((await replayError(replay(2))).problem.reason).toBe("conflict");
    },
  );

  describe.each(["runChildren", "runChildrenAll"] as const)("empty %s calls", (method) => {
    it("suspends at the fallback child when no join is stored", async () => {
      const report = await replayHandler(
        async (_, context) => {
          expect(await context[method]([])).toEqual({});
          return context.runChild("fallback", "work", null);
        },
        null,
        {},
      );
      const at = { kind: "child", name: "fallback" };
      expect(report).toEqual({
        new: [at],
        replayed: [],
        unused: [],
        outcome: { status: "suspended", at },
      });
    });

    it("keeps the conflict with a stored child even if the handler catches it", async () => {
      const error = await replayError(
        replayHandler(
          async (_, context) => {
            await context[method]([]).catch(() => null);
            return context.runChild("fallback", "work", null);
          },
          null,
          {
            children: {
              fallback: {
                type: "work",
                payload: null,
                outcome: { status: "succeeded", result: 1 },
              },
            },
          },
        ),
      );
      expect(error.problem).toEqual({
        reason: "conflict",
        at: { kind: "child", name: "fallback" },
      });
    });

    it("cannot replace a named join with an empty unnamed set", async () => {
      const error = await replayError(
        replayHandler(async (_, context) => context[method]([]), null, {
          childJoins: [{ joinName: "print", children: storedLabel(undefined).children! }],
        }),
      );
      expect(error.problem.reason).toBe("conflict");
    });
  });

  it("allows the first named join after both empty sets finish", async () => {
    const report = await replayHandler(
      async (_, context) => {
        await context.runChildren([]);
        await context.runChildrenAll([]);
        return context.runChildIn("print", "label", "label.print", null);
      },
      null,
      {},
    );
    const at = { kind: "child", joinName: "print", name: "label" };
    expect(report.new).toEqual([at]);
    expect(report.outcome).toEqual({ status: "suspended", at });
  });

  it("rejects two empty sets with different modes while they overlap", async () => {
    const error = await replayError(
      replayHandler(
        async (_, context) => Promise.all([context.runChildren([]), context.runChildrenAll([])]),
        null,
        {},
      ),
    );
    expect(error.problem.reason).toBe("conflict");
  });

  it.each(["runChildrenIn", "runChildrenAllIn"] as const)("rejects an empty %s", async (method) => {
    await expect(
      replayHandler(async (_, context) => context[method]("print", []), null, {}),
    ).rejects.toThrow("A named child set must not be empty");
  });

  describe.each(["runChildren", "runChildrenAll"] as const)("overlapping %s calls", (method) => {
    const child = { name: "label", type: "label.print", payload: null };
    it("accepts identical empty sets", async () => {
      const report = await replayHandler(
        async (_, context) => Promise.all([context[method]([]), context[method]([])]),
        null,
        {},
      );
      expect(report.outcome).toEqual({ status: "completed", result: [{}, {}] });
    });

    it("rejects a non-empty set while an empty set is in flight", async () => {
      const error = await replayError(
        replayHandler(
          async (_, context) => Promise.all([context[method]([]), context[method]([child])]),
          null,
          {},
        ),
      );
      expect(error.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "label" } });
    });

    it.each([false, true])("joins default child options (false first: %s)", async (falseFirst) => {
      const explicit = { ...child, options: { cancelWithParent: false } };
      const report = await replayHandler(
        async (_, context) =>
          Promise.all([
            context[method]([falseFirst ? explicit : child]),
            context[method]([falseFirst ? child : explicit]),
            context[method]([{ ...child, options: {} }]),
          ]),
        null,
        storedLabel(method === "runChildren" ? "settled" : "all_success"),
      );
      const label =
        method === "runChildren" ? { status: "succeeded", result: "label-1" } : "label-1";
      expect(report.outcome).toEqual({
        status: "completed",
        result: [{ label }, { label }, { label }],
      });
    });

    it("rejects a change from omitted options to cancellation with the parent", async () => {
      const error = await replayError(
        replayHandler(
          async (_, context) =>
            Promise.all([
              context[method]([child]),
              context[method]([{ ...child, options: { cancelWithParent: true } }]),
            ]),
          null,
          {},
        ),
      );
      expect(error.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "label" } });
    });
  });

  it("joins overlapping child sets when one request omits the unit cost and false policy", async () => {
    const child = { name: "label", type: "label.print", payload: null };
    const options = { budget: "vendor" };
    const report = await replayHandler(
      async (_, context) =>
        Promise.all([
          context.runChildrenAll([{ ...child, options }]),
          context.runChildrenAll([
            { ...child, options: { ...options, budgetCost: 1, cancelWithParent: false } },
          ]),
        ]),
      null,
      {
        children: {
          label: {
            ...child,
            options,
            set: "all_success",
            outcome: { status: "succeeded", result: "ok" },
          },
        },
      },
    );
    expect(report.outcome).toEqual({
      status: "completed",
      result: [{ label: "ok" }, { label: "ok" }],
    });
  });

  it.each(["settled", "all_success"] as const)(
    "compares default cancellation policies for a named %s set without a budget",
    async (set) => {
      const child = { name: "label", type: "label.print", payload: null };
      const stored = { ...child, set, outcome: { status: "succeeded", result: "ok" } } as const;
      const replay = (state: DurableState, cancelWithParent: boolean) =>
        replayHandler(
          async (_, context) => {
            const join = set === "settled" ? context.runChildrenIn : context.runChildrenAllIn;
            return Promise.all([
              join("print", [child]),
              join("print", [{ ...child, options: {} }]),
              join("print", [{ ...child, options: { cancelWithParent } }]),
            ]);
          },
          null,
          state,
        );
      for (const label of [stored, { ...stored, options: { cancelWithParent: false } }]) {
        const state = { childJoins: [{ joinName: "print", children: { label } }] };
        const result = { label: set === "settled" ? stored.outcome : "ok" };
        expect((await replay(state, false)).outcome).toEqual({
          status: "completed",
          result: [result, result, result],
        });
        expect((await replayError(replay(state, true))).problem).toEqual({
          reason: "conflict",
          at: { kind: "child", joinName: "print", name: "label" },
        });
      }
    },
  );

  it("returns stored child set outcomes and accepts a fixture from JSON", async () => {
    const fixture = JSON.stringify({
      children: {
        label: {
          type: "label.print",
          payload: null,
          options: { priority: 5 },
          set: "settled",
          outcome: { status: "succeeded", result: "label-1" },
        },
        invoice: {
          type: "invoice.send",
          payload: null,
          set: "settled",
          outcome: { status: "failed", error: { message: "smtp" } },
        },
      },
    });

    const report = await replayHandler(joinsTwoChildren, { orderId: "o-1" }, JSON.parse(fixture));

    expect(report.outcome).toEqual({
      status: "completed",
      result: {
        label: { status: "succeeded", result: "label-1" },
        invoice: { status: "failed", error: { message: "smtp" } },
      },
    });
  });

  it("passes an error that the handler throws to the caller", async () => {
    const failure = new Error("carrier down");
    const handler: Handler<Order> = async (payload, ctx) => {
      await ctx.checkpoint("reserve", () => "r-3");
      throw failure;
    };

    await expect(replayHandler(handler, { orderId: "o-1" }, waitingForPayment)).rejects.toBe(
      failure,
    );
  });

  it("joins overlapping calls with one name and runs the operation once", async () => {
    const operation = vi.fn<() => Promise<string>>(async () => "value");
    const handler: Handler<Order> = async (payload, ctx) => {
      const [first, second] = await Promise.all([
        ctx.checkpoint("lookup", operation),
        ctx.checkpoint("lookup", operation),
      ]);
      return [first, second];
    };

    const report = await replayHandler(handler, { orderId: "o-1" }, {});

    expect(operation).toHaveBeenCalledOnce();
    expect(report.new).toEqual([{ kind: "checkpoint", name: "lookup" }]);
    expect(report.outcome).toEqual({ status: "completed", result: ["value", "value"] });
  });

  it("compares a checkpoint input with the stored input fingerprint", async () => {
    const charge = { amountCents: 1000 };
    const state: DurableState = {
      checkpoints: {
        "charge-card": {
          value: { chargeId: "c-1" },
          inputFingerprint: checkpointInputFingerprint(charge),
        },
      },
    };
    const chargeCard = vi.fn<() => Json>(() => ({ chargeId: "c-2" }));
    const charges =
      (input: Json | undefined): Handler<Order> =>
      async (payload, ctx) =>
        ctx.checkpoint("charge-card", chargeCard, input === undefined ? {} : { input });

    const same = await replayHandler(charges({ amountCents: 1000 }), { orderId: "o-1" }, state);
    expect(same.outcome).toEqual({ status: "completed", result: { chargeId: "c-1" } });
    const noInput = await replayHandler(charges(undefined), { orderId: "o-1" }, state);
    expect(noInput.outcome).toEqual({ status: "completed", result: { chargeId: "c-1" } });
    const unrecorded = await replayHandler(
      charges({ amountCents: 900 }),
      { orderId: "o-1" },
      { checkpoints: { "charge-card": { value: { chargeId: "c-1" } } } },
    );
    expect(unrecorded.outcome).toEqual({ status: "completed", result: { chargeId: "c-1" } });

    const error = await replayError(
      replayHandler(charges({ amountCents: 900 }), { orderId: "o-1" }, state),
    );
    expect(error.problem).toEqual({
      reason: "conflict",
      at: { kind: "checkpoint", name: "charge-card" },
    });
    expect(error.message).toContain("the input of the stored result");
    expect(chargeCard).not.toHaveBeenCalled();
  });

  it("compares the inputs of repeated and overlapping calls with one new name", async () => {
    const operation = vi.fn<() => Promise<string>>(async () => "value");
    const repeats: Handler<Order> = async (payload, ctx) => {
      await ctx.checkpoint("lookup", operation, { input: 1 });
      return ctx.checkpoint("lookup", operation, { input: 2 });
    };
    const overlaps: Handler<Order> = async (payload, ctx) =>
      Promise.all([
        ctx.checkpoint("lookup", operation, { input: 1 }),
        ctx.checkpoint("lookup", operation, { input: 2 }),
      ]);

    for (const handler of [repeats, overlaps]) {
      const error = await replayError(replayHandler(handler, { orderId: "o-1" }, {}));
      expect(error.problem).toEqual({
        reason: "conflict",
        at: { kind: "checkpoint", name: "lookup" },
      });
      expect(error.message).toContain("an earlier call in this replay");
    }
  });

  it("reads the stored input fingerprint through getCheckpoint", async () => {
    const fingerprint = checkpointInputFingerprint("v1");

    const report = await replayHandler(
      readsTheLookupFingerprint,
      { orderId: "o-1" },
      { checkpoints: { lookup: { value: 1, inputFingerprint: fingerprint } } },
    );

    expect(report.outcome).toEqual({ status: "completed", result: fingerprint });
  });

  it("accepts an explicit false for an old child but detects a new cancellation policy", async () => {
    for (const set of [undefined, "all_success"] as const) {
      const handler =
        (cancelWithParent: boolean): Handler<Order> =>
        async (payload, ctx) => {
          const options = { cancelWithParent };
          return set === undefined
            ? ctx.runChild("label", "label.print", null, options)
            : ctx.runChildrenAll([{ name: "label", type: "label.print", payload: null, options }]);
        };
      const replay = (policy: boolean) =>
        replayHandler(handler(policy), { orderId: "o-1" }, storedLabel(set));
      expect((await replay(false)).outcome.status).toBe("completed");
      expect((await replayError(replay(true))).problem).toEqual({
        reason: "conflict",
        at: { kind: "child", name: "label" },
      });
    }
  });

  describe("repeating a new child join after catching its suspension", () => {
    const member = { name: "calculate", type: "price", payload: null };
    const prefix: DurableState = {
      childJoins: [{ joinName: "print", children: storedLabel(undefined).children! }],
    };
    const at = { kind: "child", joinName: "first", name: "calculate" };

    it.each(["runChildIn", "runChildrenIn", "runChildrenAllIn"] as const)(
      "keeps the first suspension and reports each member once for %s",
      async (method) => {
        const report = await replayHandler(
          async (_, context) => {
            const request = () =>
              method === "runChildIn"
                ? context.runChildIn("first", member.name, member.type, member.payload)
                : context[method]("first", [member, { ...member, name: "check" }]);
            await request().catch(() => null);
            return request();
          },
          null,
          {},
        );
        const added = method === "runChildIn" ? [at] : [at, { ...at, name: "check" }];
        expect(report).toEqual({
          new: added,
          replayed: [],
          unused: [],
          outcome: { status: "suspended", at },
        });
      },
    );

    it("keeps the new suspension after a stored join", async () => {
      const report = await replayHandler(
        async (_, context) => {
          await context.runChildIn("print", "label", "label.print", null);
          await context.runChildrenIn("first", [member]).catch(() => null);
          return context.runChildrenIn("first", [member]);
        },
        null,
        prefix,
      );
      expect(report).toEqual({
        new: [at],
        replayed: [{ kind: "child", joinName: "print", name: "label" }],
        unused: [],
        outcome: { status: "suspended", at },
      });
    });

    it("keeps a changed request as a conflict even if caught", async () => {
      const error = await replayError(
        replayHandler(
          async (_, context) => {
            await context.runChildIn("first", "calculate", "price", null).catch(() => null);
            await context.runChildIn("first", "calculate", "price", 2).catch(() => null);
          },
          null,
          {},
        ),
      );
      expect(error.problem).toEqual({ reason: "conflict", at });
      expect(error.message).toContain("differs from an earlier request");
    });

    it("cannot repeat a stored join after the new one", async () => {
      const error = await replayError(
        replayHandler(
          async (_, context) => {
            await context.runChildIn("print", "label", "label.print", null);
            await context.runChildrenIn("first", [member]).catch(() => null);
            return context.runChildIn("print", "label", "label.print", null);
          },
          null,
          prefix,
        ),
      );
      expect(error.problem.reason).toBe("conflict");
      expect(error.message).toContain("an earlier child join cannot follow a later join");
    });
  });

  it("replays child names in the scope of each ordered join", async () => {
    const request = { name: "calculate", type: "price", payload: null };
    const state: DurableState = {
      childJoins: [
        {
          joinName: "first",
          children: { calculate: { ...request, outcome: { status: "succeeded", result: 10 } } },
        },
        {
          joinName: "second",
          children: {
            calculate: {
              ...request,
              set: "settled",
              outcome: { status: "failed", error: "missing" },
            },
          },
        },
        {
          joinName: "third",
          children: {
            calculate: {
              ...request,
              set: "all_success",
              outcome: { status: "succeeded", result: 30 },
            },
          },
        },
      ],
    };
    const report = await replayHandler(
      async (_payload, context) => [
        await context.runChildIn("first", "calculate", "price", null),
        await context.runChildrenIn("second", [request]),
        await context.runChildrenAllIn("third", [request]),
      ],
      null,
      state,
    );
    expect(report.replayed).toEqual(
      ["first", "second", "third"].map((joinName) => ({
        kind: "child",
        name: "calculate",
        joinName,
      })),
    );
    expect(report.unused).toEqual([]);
    expect(report.outcome).toEqual({
      status: "completed",
      result: [10, { calculate: { status: "failed", error: "missing" } }, { calculate: 30 }],
    });
    for (const handler of [
      (_payload, context) => context.runChild("calculate", "price", null),
      (_payload, context) => context.runChildrenIn("second", [request]),
      (_payload, context) => context.runChildIn("first", "calculate", "price", 1),
      (_payload, context) => context.runChildrenAllIn("first", [request]),
      (_payload, context) =>
        Promise.all([
          context.runChildIn("first", "calculate", "price", null),
          context.runChildrenIn("second", [request]),
        ]),
      async (_payload, context) => {
        await context.runChildIn("first", "calculate", "price", null);
        await context.runChildrenIn("second", [request]);
        return context.runChildIn("first", "calculate", "price", null);
      },
    ] satisfies Handler[]) {
      const error = await replayError(replayHandler(handler, null, state));
      expect(error.problem.reason).toBe("conflict");
    }
    const repeat: Handler = (_payload, context) =>
      Promise.all([
        context.runChildIn("first", request.name, request.type, request.payload),
        context.runChildIn("first", request.name, request.type, request.payload),
      ]);
    expect((await replayHandler(repeat, null, state)).outcome).toEqual({
      status: "completed",
      result: [10, 10],
    });
    expect((await replayHandler(repeat, null, {})).outcome.status).toBe("suspended");
  });

  it.each(storedUnitCosts)(
    "compares the cost of each named join with a stored unit cost of %j",
    async (options) => {
      const child = { type: "price", payload: null };
      const outcome = { status: "succeeded", result: 10 } as const;
      const state: DurableState = {
        childJoins: [
          { joinName: "estimate", children: { calculate: { ...child, options, outcome } } },
          {
            joinName: "confirm",
            children: {
              calculate: {
                ...child,
                options: { budget: "vendor", budgetCost: 3 },
                set: "all_success",
                outcome,
              },
              verify: {
                ...child,
                options: { ...options, cancelWithParent: false },
                set: "all_success",
                outcome,
              },
            },
          },
        ],
      };
      const replay = (cost: number, repeatCost: number) =>
        replayHandler(
          async (_, context) => {
            const estimate = (budgetCost?: number) =>
              context.runChildIn("estimate", "calculate", "price", null, {
                budget: "vendor",
                budgetCost,
              });
            const confirm = (budgetCost: number, unit?: number) =>
              context.runChildrenAllIn("confirm", [
                { ...child, name: "calculate", options: { budget: "vendor", budgetCost } },
                { ...child, name: "verify", options: { budget: "vendor", budgetCost: unit } },
              ]);
            await Promise.all([estimate(), estimate(1)]);
            await Promise.all([confirm(cost), confirm(repeatCost, 1)]);
            return confirm(cost, 1);
          },
          null,
          state,
        );
      expect((await replay(3, 3)).outcome).toEqual({
        status: "completed",
        result: { calculate: 10, verify: 10 },
      });
      for (const cost of [4, 3]) {
        expect((await replayError(replay(cost, 4))).problem).toEqual({
          reason: "conflict",
          at: { kind: "child", joinName: "confirm", name: "calculate" },
        });
      }
    },
  );

  it("compares the handler version and cancellation policy of each named child independently", async () => {
    const stored = {
      type: "price",
      payload: null,
      outcome: { status: "succeeded", result: 10 } as const,
    };
    const version = "calculate-green";
    const state: DurableState = {
      childJoins: [
        {
          joinName: "estimate",
          children: {
            calculate: { ...stored, options: { handlerVersion: version, cancelWithParent: true } },
          },
        },
        {
          joinName: "confirm",
          children: {
            calculate: { ...stored, set: "all_success", options: { cancelWithParent: false } },
          },
        },
      ],
    };
    const replay = (first?: string, second?: string, estimate = true, confirm = false) =>
      replayHandler(
        async (_, context) => {
          await context.runChildIn("estimate", "calculate", "price", null, {
            handlerVersion: first,
            cancelWithParent: estimate,
          });
          return context.runChildrenAllIn("confirm", [
            {
              name: "calculate",
              type: "price",
              payload: null,
              options: { handlerVersion: second, cancelWithParent: confirm },
            },
          ]);
        },
        null,
        state,
      );
    expect((await replay(version)).outcome).toEqual({
      status: "completed",
      result: { calculate: 10 },
    });
    for (const first of [undefined, "calculate-GREEN"]) {
      expect((await replayError(replay(first))).problem).toMatchObject({
        reason: "conflict",
        at: { joinName: "estimate", name: "calculate" },
      });
    }
    expect((await replayError(replay(version, version))).problem).toMatchObject({
      reason: "conflict",
      at: { joinName: "confirm", name: "calculate" },
    });
    expect((await replayError(replay(version, undefined, false))).problem).toMatchObject({
      reason: "conflict",
      at: { joinName: "estimate", name: "calculate" },
    });
    expect((await replayError(replay(version, undefined, true, true))).problem).toMatchObject({
      reason: "conflict",
      at: { joinName: "confirm", name: "calculate" },
    });
    await expect(replay("")).rejects.toThrow(/handlerVersion/);
    await expect(replay(version, "\0")).rejects.toThrow(/handlerVersion/);
  });

  it("suspends at the next named join and counts children across joins", async () => {
    const children = Array.from({ length: 100 }, (_, index) => ({
      name: String(index),
      type: "price",
      payload: null,
    }));
    const stored = Object.fromEntries(
      children.map((request) => [
        request.name,
        {
          ...request,
          set: "settled" as const,
          outcome: { status: "succeeded" as const, result: null },
        },
      ]),
    );
    const run = (count: number) =>
      replayHandler(
        async (_payload, context) => {
          await context.runChildrenIn("first", children.slice(0, count));
          return context.runChildIn("second", "0", "price", null);
        },
        null,
        {
          childJoins: [
            {
              joinName: "first",
              children: Object.fromEntries(Object.entries(stored).slice(0, count)),
            },
          ],
        },
      );
    const at = { kind: "child", joinName: "second", name: "0" };
    expect(await run(99)).toMatchObject({ new: [at], outcome: { status: "suspended", at } });
    await expect(run(100)).rejects.toThrow(ChildLimitExceededError);
  });

  it("fails when a child set changes its join mode or its call", async () => {
    const allToSettled = await replayError(
      replayHandler(joinsSettledChildren, { orderId: "o-1" }, storedLabel("all_success")),
    );
    const settledToAll = await replayError(
      replayHandler(joinsAllChildren, { orderId: "o-1" }, storedLabel("settled")),
    );
    const singleToSet = await replayError(
      replayHandler(joinsSettledChildren, { orderId: "o-1" }, storedLabel(undefined)),
    );
    const setToSingle = await replayError(
      replayHandler(runsTheLabelChild, { orderId: "o-1" }, storedLabel("settled")),
    );
    const unchanged = await replayHandler(
      joinsAllChildren,
      { orderId: "o-1" },
      storedLabel("all_success"),
    );

    for (const error of [allToSettled, settledToAll, singleToSet, setToSingle]) {
      expect(error.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "label" } });
    }
    expect(allToSettled.message).toContain("runChildrenAll");
    expect(unchanged.outcome).toEqual({ status: "completed", result: { label: "label-1" } });
  });

  it("fails when a child set omits a stored child", async () => {
    const state: DurableState = {
      children: {
        label: { type: "label.print", payload: null, set: "settled" },
        invoice: { type: "invoice.send", payload: null, set: "settled" },
      },
    };

    const error = await replayError(
      replayHandler(joinsOneOfTwoChildren, { orderId: "o-1" }, state),
    );

    expect(error.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "invoice" } });
  });

  it("fails on overlapping child calls with different requests and on repeated set names", async () => {
    const overlap = await replayError(
      replayHandler(overlapsTwoLabelRequests, { orderId: "o-1" }, {}),
    );

    expect(overlap.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "label" } });
    await expect(replayHandler(repeatsAChildName, { orderId: "o-1" }, {})).rejects.toThrow(
      new TypeError("Child names must be unique"),
    );
  });

  it("fails when runChild asks for a second child name", async () => {
    const error = await replayError(
      replayHandler(renamesTheLabelChild, { orderId: "o-1" }, storedLabel(undefined)),
    );

    expect(error.problem).toEqual({
      reason: "conflict",
      at: { kind: "child", name: "print-label" },
    });
    expect(error.message).toContain('child "label"');
  });

  it("compares overlapping human waits and child sets as a live handler does", async () => {
    const human = await replayError(
      replayHandler(overlapsTwoApprovalContexts, { orderId: "o-1" }, {}),
    );
    const set = await replayError(replayHandler(overlapsTwoLabelSets, { orderId: "o-1" }, {}));

    expect(human.problem).toEqual({
      reason: "conflict",
      at: { kind: "humanWait", name: "approve" },
    });
    expect(set.problem).toEqual({ reason: "conflict", at: { kind: "child", name: "label" } });
  });
});

// SM-1969 and SM-2012 (ADR 0119): the replay follows the worker for a handler or a checkpoint
// operation that returns no value.
const returnsNoValue: Handler<Order> = async () => {};

describe("a replay of a handler that returns no value", () => {
  it("reports the result null for a handler that returns undefined", async () => {
    const report = await replayHandler(returnsNoValue, { orderId: "o-1" }, {});
    expect(report.outcome).toEqual({ status: "completed", result: null });
  });

  it("returns a stored null checkpoint and does not run its operation again", async () => {
    const operation = vi.fn<() => Promise<void>>(async () => {});
    const seen: unknown[] = [];
    const handler: Handler<Order> = async (_payload, ctx) => {
      seen.push(await ctx.checkpoint("welcome", operation));
      return { sent: true };
    };
    const report = await replayHandler(
      handler,
      { orderId: "o-1" },
      {
        checkpoints: { welcome: { value: null } },
      },
    );
    expect(operation).not.toHaveBeenCalled();
    expect(seen).toEqual([null]);
    expect(report.outcome).toEqual({ status: "completed", result: { sent: true } });
  });

  it("records null for a new checkpoint whose operation returns undefined", async () => {
    const operation = vi.fn<() => Promise<void>>(async () => {});
    const seen: unknown[] = [];
    const handler: Handler<Order> = async (_payload, ctx) => {
      seen.push(await ctx.checkpoint("welcome", operation));
      seen.push(await ctx.checkpoint("welcome", operation));
      return { sent: true };
    };
    const report = await replayHandler(handler, { orderId: "o-1" }, {}, { allowNew: ["welcome"] });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([null, null]);
    expect(report.outcome).toEqual({ status: "completed", result: { sent: true } });
  });
});
