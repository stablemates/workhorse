import { z } from "zod";
import {
  delaySources,
  eventTypes,
  historyLimit,
  maxLegacyDelayMs,
  maxPolicyDelayMs,
} from "../../devtools/src/lifecycle.js";

export const hostAccess = "https://127.0.0.1/*";

export function endpoint(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "127.0.0.1" ||
    url.port === "0" ||
    (value !== url.origin && value !== `${url.origin}/`)
  )
    throw new Error();
  return url.origin;
}

const origin = z
  .string()
  .max(512)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      url.origin === value &&
      ["http:", "https:"].includes(url.protocol) &&
      url.port !== "0" &&
      (["127.0.0.1", "[::1]"].includes(url.hostname) ||
        /^(?:[a-z0-9-]+\.)*localhost$/.test(url.hostname))
    );
  });
const name = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u);
const capabilities = z.strictObject({
  instance: z.uuid(),
  extensionOrigin: z.string(),
  origins: z.array(origin).min(1).max(32),
  application: name,
  workspace: name,
  queues: z.array(name).min(1).max(64),
  disclosure: z.literal("metadata"),
  streaming: z.literal(true),
  requestLinks: z.boolean().optional(),
});
const secret = z.string().regex(/^[\w-]{43}$/);
const challenge = z.strictObject({ nonce: secret, code: z.string().regex(/^\d{6}$/) });
const session = z.strictObject({
  grantId: z.uuid(),
  token: secret,
  instance: z.uuid(),
  expiresAt: z.int().positive(),
});
const date = z.iso.datetime({ precision: 6 });
const closedAttempt = z.strictObject({
  attempt: z.int().positive(),
  outcome: z.enum([
    "succeeded",
    "failed",
    "retry",
    "lease_expired",
    "canceled",
    "deadline_exceeded",
    "timeout",
  ]),
  startedAt: date,
  claimedAt: date,
  finishedAt: date,
});
const lifecycleEvent = z
  .strictObject({
    type: z.enum(eventTypes),
    attempt: z.int().positive().nullable(),
    occurredAt: date,
    retry: z
      .strictObject({
        delayMs: z.int().nonnegative().max(maxLegacyDelayMs),
        source: z.enum(delaySources),
      })
      .refine(({ delayMs, source }) => source === "legacy-handler" || delayMs <= maxPolicyDelayMs)
      .nullable(),
  })
  .refine(
    ({ type, retry }) =>
      !retry || ["retry_scheduled", "execution_timed_out", "lease_expired"].includes(type),
  );
const history = z.strictObject({
  taskId: z.uuid(),
  readAt: date,
  truncated: z.boolean(),
});
const histories = {
  attempts: history.extend({ attempts: z.array(closedAttempt).max(historyLimit) }),
  events: history.extend({ events: z.array(lifecycleEvent).max(historyLimit) }),
};
export type HistoryKind = keyof typeof histories;
export type AttemptHistory = z.infer<typeof histories.attempts>;
export type TaskHistory = z.infer<(typeof histories)[HistoryKind]>;
export const task = z.strictObject({
  id: z.uuid(),
  queue: name,
  type: z.string().max(1024),
  state: z.string().max(64),
  attempt: z.int().nonnegative(),
  createdAt: date,
  updatedAt: date,
  finishedAt: date.nullable(),
  queueTier: z.enum(["full", "fast"]),
  recordAttempts: z.boolean(),
  recordClaims: z.boolean(),
});
const page = z.strictObject({
  tasks: z.array(task).max(200),
  next: z.strictObject({ id: z.uuid(), createdAt: date }).nullable(),
});
const ticket = z.strictObject({ requestId: z.uuidv4() });
const match = z.strictObject({
  taskId: z.uuid(),
  outcome: z.enum(["accepted", "replayed", "coalesced", "replaced", "non_replaceable"]),
});
const reports = z.strictObject({
  requests: z
    .array(
      ticket.extend({
        state: z.enum(["pending", "reported", "limited", "unavailable"]),
        matches: z.array(match).max(16),
      }),
    )
    .min(1)
    .max(8),
});

export type Scope = z.infer<typeof capabilities>;
export type Snapshot = z.infer<typeof page>;

function encode(bytes: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function json(response: Response): Promise<unknown> {
  if (
    response.status !== 200 ||
    response.headers.get("content-type") !== "application/json" ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > 2_097_152) throw new Error();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export async function inspect(
  address: string,
  tabOrigin: string,
  extensionOrigin: string,
  signal: AbortSignal,
) {
  const base = endpoint(address);
  origin.parse(tabOrigin);
  function post(path: string, data: unknown, token?: string, requestSignal = signal) {
    requestSignal.throwIfAborted();
    return fetch(`${base}/devtools/v1/${path}`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(data),
      signal:
        path === "events"
          ? requestSignal
          : AbortSignal.any([
              requestSignal,
              AbortSignal.timeout(path === "session" ? 65_000 : 10_000),
            ]),
    });
  }
  const describe = async (requestSignal = signal) =>
    capabilities.parse(await json(await post("capabilities", {}, undefined, requestSignal)));
  const scope = await describe();
  if (scope.extensionOrigin !== extensionOrigin || !scope.origins.includes(tabOrigin))
    throw new Error();
  const { instance } = scope;
  let current: z.infer<typeof session> | undefined;
  let deadline = 0;
  let renewing: Promise<void> | undefined;

  function remaining() {
    return current ? Math.min(current.expiresAt - Date.now(), deadline - performance.now()) : 0;
  }

  async function verifyScope(requestSignal = signal) {
    if (JSON.stringify(await describe(requestSignal)) !== JSON.stringify(scope)) throw new Error();
  }

  async function issue(
    key: CryptoKeyPair,
    requestSignal: AbortSignal,
    grantId?: string,
    show?: (code: string) => void,
  ) {
    await verifyScope(requestSignal);
    const publicKey = encode(await crypto.subtle.exportKey("raw", key.publicKey));
    const { nonce, code } = challenge.parse(
      await json(
        await post(
          "challenge",
          { instance, tabOrigin, publicKey, grantId },
          undefined,
          requestSignal,
        ),
      ),
    );
    requestSignal.throwIfAborted();
    show?.(code);
    const message = JSON.stringify([
      "devtools/v1",
      instance,
      extensionOrigin,
      tabOrigin,
      publicKey,
      grantId ?? null,
      nonce,
    ]);
    const signature = encode(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        key.privateKey,
        new TextEncoder().encode(message),
      ),
    );
    const issued = session.parse(
      await json(await post("session", { nonce, signature }, undefined, requestSignal)),
    );
    requestSignal.throwIfAborted();
    if (
      issued.instance !== instance ||
      (grantId && issued.grantId !== grantId) ||
      issued.expiresAt <= Date.now()
    )
      throw new Error();
    return issued;
  }

  function install(issued: z.infer<typeof session>) {
    signal.throwIfAborted();
    current = issued;
    deadline = performance.now() + Math.min(300_000, issued.expiresAt - Date.now());
  }

  async function connect(key: CryptoKeyPair, show: (code: string) => void) {
    install(await issue(key, signal, undefined, show));
  }

  async function authorize(key: CryptoKeyPair) {
    if (!current) throw new Error();
    if (remaining() <= 30_000) {
      renewing ??= issue(key, signal, current.grantId)
        .then(install)
        .finally(() => {
          renewing = undefined;
        });
      await renewing;
    } else await verifyScope();
    signal.throwIfAborted();
    if (remaining() <= 0) throw new Error();
    return current.token;
  }

  async function snapshot(key: CryptoKeyPair, requestSignal = signal) {
    const token = await authorize(key);
    const result = page.parse(
      await json(await post("snapshot", { tabOrigin }, token, requestSignal)),
    );
    if (result.tasks.some((row) => !scope.queues.includes(row.queue))) throw new Error();
    return { result };
  }

  async function events(
    key: CryptoKeyPair,
    requestSignal: AbortSignal,
    resume?: { epoch: string; sequence: number },
  ) {
    const token = await authorize(key);
    return post("events", { tabOrigin, resume }, token, requestSignal);
  }

  async function disconnect(key: CryptoKeyPair | undefined) {
    const previous = current;
    if (!previous) return;
    const renew = remaining() <= 30_000 || !!renewing;
    current = undefined;
    const timeout = AbortSignal.timeout(3000);
    let token = previous.token;
    if (key && renew) token = (await issue(key, timeout, previous.grantId)).token;
    else await verifyScope(timeout);
    await post("disconnect", { tabOrigin }, token, timeout);
  }

  function sessionRequest() {
    if (!current || renewing || remaining() <= 0) throw new Error();
    const active = current;
    return async (path: string, data: object, requestSignal: AbortSignal) => {
      await verifyScope(requestSignal);
      if (active !== current || renewing || remaining() <= 0) throw new Error();
      const response = await post(path, { tabOrigin, ...data }, active.token, requestSignal);
      if (active !== current || remaining() <= 0) throw new Error();
      return response;
    };
  }

  async function readHistory(id: string, kind: HistoryKind, requestSignal: AbortSignal) {
    const active = current;
    const send = sessionRequest();
    const response = await send(`tasks/${z.uuid().parse(id)}/${kind}`, {}, requestSignal);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    const result = histories[kind].parse(await json(response));
    if (result.taskId !== id || active !== current || remaining() <= 0) throw new Error();
    return result;
  }

  function evidence() {
    if (!scope.requestLinks) throw new Error();
    const send = sessionRequest();
    return {
      async issue(requestSignal: AbortSignal) {
        const response = await send("requests", { requestOrigin: tabOrigin }, requestSignal);
        if (response.status === 429) {
          await response.body?.cancel();
          return null;
        }
        return ticket.parse(await json(response)).requestId;
      },
      async links(requestIds: string[], requestSignal: AbortSignal) {
        const data = await json(await send("links", { requestIds }, requestSignal));
        const { requests } = reports.parse(data);
        if (
          requests.length !== requestIds.length ||
          requests.some(
            ({ requestId, state, matches }, index) =>
              requestId !== requestIds[index] ||
              ((state === "pending" || state === "unavailable") && matches.length),
          )
        )
          throw new Error();
        return requests;
      },
      async forget() {
        const response = await send(
          "forget",
          {},
          AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        );
        if (response.status !== 204) throw new Error();
      },
    };
  }

  return {
    scope,
    tabOrigin,
    connect,
    snapshot,
    readHistory,
    events,
    remaining,
    disconnect,
    evidence,
  };
}
