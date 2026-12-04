import { setTimeout as sleep } from "node:timers/promises";
import type { DatabaseNotification, NotificationClient, Queryable } from "./types.js";
import { connectionPoolOf, type ConnectionPool } from "./connection-pool.js";
import { ownErrors } from "./heartbeat-connection.js";

const CHANNEL = "workhorse_tasks";
const RECONNECT_INITIAL_MS = 100;
const RECONNECT_MAX_MS = 5_000;
// UNLISTEN only tidies a connection about to return to the pool, so a peer that stops answering
// must not hold shutdown. Past this bound the connection is destroyed instead.
const UNLISTEN_TIMEOUT_MS = 1_000;

export function jitterDuration(durationMs: number): number {
  return Math.max(1, Math.round(durationMs * (0.9 + Math.random() * 0.2)));
}

interface NotificationSubscriber {
  queueName: string;
  wake: () => void;
  error: (error: unknown) => void;
}

export interface TaskNotificationSubscription {
  isListening?(): boolean;
  close(): Promise<void>;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const ABORTED = Symbol("workhorse.notificationAborted");

/** Settles with `pending`, or with ABORTED once `signal` aborts, and never leaves a listener. */
async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return ABORTED;
  let onAbort!: () => void;
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function abortableSleep(durationMs: number, signal: AbortSignal): Promise<void> {
  try {
    await sleep(durationMs, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** The maximum size that the listener's pool reports, or undefined when it reports none. */
export function listenerPoolMaxSize(database: Queryable): number | undefined {
  return connectionPoolOf(database)?.options?.max;
}

// The pool a listener can use, or undefined when the database has none or can spare no connection.
// The listener holds one connection while it listens, so the pool must report a maximum size of at
// least 2. A pool that hides its size could have only one connection (SM-1585).
function listeningPool(database: Queryable): ConnectionPool | undefined {
  const pool = connectionPoolOf(database);
  const capacity = pool?.options?.max;
  return pool !== undefined && capacity !== undefined && capacity > 1 ? pool : undefined;
}

interface OwnedNotificationClient {
  client: NotificationClient;
  release: (...error: [] | [Error | boolean | undefined]) => void;
}

async function connect(
  pool: ConnectionPool,
  onError: (error: Error) => void,
): Promise<OwnedNotificationClient> {
  const client = await pool.connect();
  if (
    typeof client !== "object" ||
    client === null ||
    !("query" in client) ||
    !("on" in client) ||
    !("removeListener" in client) ||
    !("release" in client)
  ) {
    throw new TypeError("Database connect() did not return a notification-capable client");
  }
  const notificationClient = client as NotificationClient;
  const release = ownErrors(notificationClient, onError);
  return { client: notificationClient, release };
}

async function connectUntilAbort(
  pool: ConnectionPool,
  signal: AbortSignal,
  onError: (error: Error) => void,
): Promise<OwnedNotificationClient | null> {
  const pending = connect(pool, onError);
  const owned = await raceAbort(pending, signal);
  if (owned !== ABORTED && !signal.aborted) return owned;
  if (owned !== ABORTED) owned.release();
  else void pending.then((lateClient) => lateClient.release()).catch(() => undefined);
  return null;
}

async function listenUntilAbort(client: NotificationClient, signal: AbortSignal): Promise<boolean> {
  const pending = client.query(`LISTEN ${CHANNEL}`);
  const listening = (await raceAbort(pending, signal)) !== ABORTED;
  if (!listening) void pending.catch(() => undefined);
  return listening;
}

async function unlistenWithin(client: NotificationClient, timeoutMs: number): Promise<void> {
  const pending = client.query(`UNLISTEN ${CHANNEL}`);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`PostgreSQL UNLISTEN did not finish within ${timeoutMs} ms`)),
      timeoutMs,
    );
    timer.unref();
  });
  try {
    await Promise.race([pending, timedOut]);
  } finally {
    clearTimeout(timer);
    void pending.catch(() => undefined);
  }
}

class TaskNotificationHub {
  private readonly subscribers = new Map<number, NotificationSubscriber>();
  private nextSubscriberId = 0;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private listening = false;

  constructor(private readonly pool: ConnectionPool) {}

  async subscribe(subscriber: NotificationSubscriber): Promise<TaskNotificationSubscription> {
    if (this.controller?.signal.aborted && this.running) await this.running;

    const subscriberId = this.nextSubscriberId;
    this.nextSubscriberId += 1;
    this.subscribers.set(subscriberId, subscriber);
    if (!this.running) this.start();

    let closed = false;
    return {
      isListening: () => this.listening,
      close: async () => {
        if (closed) return;
        closed = true;
        if (this.subscribers.size > 1) {
          this.subscribers.delete(subscriberId);
          return;
        }
        // The last subscriber stays registered through shutdown so it observes an UNLISTEN failure.
        this.controller?.abort();
        await this.running;
        this.subscribers.delete(subscriberId);
      },
    };
  }

  private start(): void {
    const controller = new AbortController();
    this.controller = controller;
    const running = this.run(controller.signal).finally(() => {
      if (this.running !== running) return;
      this.running = null;
      this.controller = null;
    });
    this.running = running;
  }

  private wakeMatching(notification: DatabaseNotification): void {
    if (notification.channel !== CHANNEL) return;
    for (const subscriber of this.subscribers.values()) {
      if (notification.payload === subscriber.queueName || notification.payload === "*") {
        subscriber.wake();
      }
    }
  }

  private wakeAll(): void {
    for (const subscriber of this.subscribers.values()) subscriber.wake();
  }

  private report(error: unknown): void {
    for (const subscriber of this.subscribers.values()) {
      // A throwing callback must not end the hub, which would stop every subscriber's wakeups.
      try {
        subscriber.error(error);
      } catch {
        // The subscriber owns its callback's failures.
      }
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    let reconnectMs = RECONNECT_INITIAL_MS;
    while (!signal.aborted) {
      let client: NotificationClient | null = null;
      let release: ((...error: [] | [Error | boolean | undefined]) => void) | undefined;
      let connectionError: Error | undefined;
      const disconnected = deferred<Error>();
      const onNotification = (notification: DatabaseNotification): void =>
        this.wakeMatching(notification);
      const onError = (error: Error): void => disconnected.resolve(error);
      const onEnd = (): void =>
        disconnected.resolve(new Error("PostgreSQL notification connection ended"));

      try {
        const owned = await connectUntilAbort(this.pool, signal, onError);
        if (!owned) return;
        client = owned.client;
        release = owned.release;
        client.on("notification", onNotification);
        client.on("end", onEnd);
        if (!(await listenUntilAbort(client, signal))) {
          connectionError = new Error("PostgreSQL notification setup was aborted");
          return;
        }
        this.listening = true;
        reconnectMs = RECONNECT_INITIAL_MS;
        this.wakeAll();
        const disconnection = await raceAbort(disconnected.promise, signal);
        if (disconnection !== ABORTED) {
          this.listening = false;
          connectionError = disconnection;
          this.report(connectionError);
          this.wakeAll();
        }
      } catch (error) {
        connectionError = error instanceof Error ? error : new Error(String(error));
        this.report(error);
      } finally {
        this.listening = false;
        if (client) {
          client.removeListener("notification", onNotification);
          client.removeListener("end", onEnd);
          // The error listener stays owned through release so a destroyed client drops pg-pool's
          // idle listener and keeps a safe handler until "end".
          if (!connectionError) {
            try {
              await unlistenWithin(client, UNLISTEN_TIMEOUT_MS);
            } catch (error) {
              connectionError = error instanceof Error ? error : new Error(String(error));
              this.report(error);
            }
          }
          release?.(connectionError);
        }
      }

      if (signal.aborted) return;
      const jitteredReconnectMs = jitterDuration(reconnectMs);
      await abortableSleep(jitteredReconnectMs, signal);
      reconnectMs = Math.min(RECONNECT_MAX_MS, reconnectMs * 2);
    }
  }
}

const hubs = new WeakMap<object, TaskNotificationHub>();

export function supportsTaskNotifications(database: Queryable): boolean {
  return listeningPool(database) !== undefined;
}

export function subscribeToTaskNotifications(
  database: Queryable,
  subscriber: NotificationSubscriber,
): Promise<TaskNotificationSubscription | null> {
  const pool = listeningPool(database);
  if (pool === undefined) return Promise.resolve(null);
  let hub = hubs.get(pool);
  if (!hub) {
    hub = new TaskNotificationHub(pool);
    hubs.set(pool, hub);
  }
  return hub.subscribe(subscriber);
}
