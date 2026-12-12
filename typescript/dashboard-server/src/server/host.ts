import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { SeverityNumber, logs } from "@opentelemetry/api-logs";
import { ORPCError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { DashboardSingleAdminOptions } from "@stablemates/workhorse-dashboard-contract";
import {
  Admin,
  assertSchemaCompatible,
  Queue,
  SchemaCompatibilityError,
  type Queryable,
} from "@stablemates/workhorse";
import { WORKHORSE_VERSION } from "@stablemates/workhorse/version";
import type { DashboardMaintenanceLoopCadences } from "../wire.js";
import { dashboardAssetsDirectory } from "./assets.js";
import { createSingleAdminAuthentication } from "./authentication.js";
import { addInlineScriptNonce, renderDashboardHtml } from "./html.js";
import { rejectCrossOriginMutation, rejectCrossOriginRead } from "./same-origin.js";
import {
  dashboardRouter,
  isDashboardMutation,
  isDashboardProcedure,
  NUMBER_PAST_DOUBLE_RANGE,
  refuseNumbersPastDoubleRange,
} from "./router.js";
import { createDashboardQueueHealthReader, type DashboardQueueHealthReader } from "./read-model.js";
import { boundedQueryable, DASHBOARD_STATEMENT_TIMEOUT_MS, dashboardDatabase } from "./sql.js";
import { createStaticAssetCache, negotiateAssetEncoding } from "./static-assets.js";
import type {
  DashboardDurabilityProjector,
  DashboardOperator,
  DashboardQueueController,
  DashboardScheduleController,
  DashboardTaskController,
  DashboardWorkerController,
  DashboardSettingsController,
} from "./types.js";
import type { DashboardWorkspaceLink } from "../runtime-config.js";

export interface DashboardHostOptions {
  /**
   * Any Workhorse-compatible connection. The host never installs or migrates schema.
   *
   * The dashboard is a guest in the caller's process and deliberately does not accept a connection
   * string: it must not own pool sizing, shutdown ordering, reconnection, or TLS for an application
   * that already has a connection. Accepting a `Queryable` also keeps the package driver-agnostic
   * and free of a `pg` dependency, and works for deployments that have no URL at all, such as IAM
   * token auth, unix sockets, or dynamically issued credentials.
   *
   * Configure exactly one of `database` and `workspaces`. `database` is single-workspace mode: the
   * dashboard serves one unnamed database directly under `path`, exactly as it did before
   * workspaces existed.
   */
  database?: Queryable;
  /**
   * Named workspaces, each backed by its own database, switchable in the served application.
   *
   * Every workspace mounts under its own path segment: `${path}/${name}` serves the application
   * and `${path}/${name}/rpc` its endpoint, while `path` itself redirects to `defaultWorkspace`.
   * Workspace values carry the same `Queryable` contract as `database`; the host still never owns
   * pool sizing, shutdown ordering, reconnection, or TLS. Host-level controller, environment, and
   * cadence options act as defaults that each workspace may override.
   */
  workspaces?: Readonly<Record<string, DashboardWorkspaceOptions>>;
  /** Workspace served at `path`. Defaults to the first configured workspace. */
  defaultWorkspace?: string;
  /** URL mount path. Defaults to `/workhorse`; use `/` to own the host root. */
  path?: string;
  environment?: string;
  configuredWorkers?: readonly string[];
  maintenanceLoops?: DashboardMaintenanceLoopCadences;
  operator?: DashboardOperator;
  scheduleController?: DashboardScheduleController;
  queueController?: DashboardQueueController;
  taskController?: DashboardTaskController;
  workerController?: DashboardWorkerController;
  settingsController?: DashboardSettingsController;
  projectDurability?: DashboardDurabilityProjector;
  /** Omit persisted worker stack traces from task-detail RPC responses. */
  redactErrorStacks?: boolean;
  /**
   * How long one dashboard read may run before PostgreSQL cancels it and the RPC answers TIMEOUT.
   *
   * Defaults to `DASHBOARD_STATEMENT_TIMEOUT_MS`. Raise it for a database whose honest answers
   * genuinely take longer; the bound exists so that a read nobody is waiting for stops occupying a
   * connection of the embedding application's pool.
   *
   * The bound needs a pool to lend a connection: a queryable with `connect()`, such as a node-postgres
   * `Pool`, or an adapter database whose attached pool resolves when the read runs. The Drizzle and
   * TypeORM adapters attach their ORM's pool; the Prisma and Kysely adapters attach one only when
   * given their `pool` option. A database with no pool is read without this bound.
   */
  statementTimeoutMs?: number;
  auditActor?: string;
  /** Only these verified actors can use controls on a writable host. Requires `authorize`. */
  adminActors?: readonly string[];
  /** Trusted host-owned ES modules loaded before the dashboard browser entry. */
  browserModules?: readonly string[];
  /**
   * Serve the browser entry from source instead of the packaged bundle.
   *
   * Supply `createDashboardDevServer()` from `@stablemates/workhorse-dashboard/dev` in development. The HTML
   * still goes through this host and the same `renderDashboardHtml` contract; only the module
   * source changes, which is what makes one origin able to hot-reload without a second server.
   */
  dev?: {
    readTemplate(): Promise<string>;
    transformHtml(url: string, html: string): Promise<string>;
  };
  /**
   * Must explicitly authorize every dashboard, RPC, and asset request.
   *
   * `workspace` is the workspace the request resolved to, so an embedding application can grant
   * access per workspace. It is null in single-workspace mode and for requests outside any
   * workspace, such as the redirect from `path` to the default workspace.
   */
  authorize?: (
    request: Request,
    workspace: string | null,
  ) => boolean | DashboardPrincipal | Response | Promise<boolean | DashboardPrincipal | Response>;
  /** Standalone single-administrator credentials. Mutually exclusive with `authorize`. */
  singleAdmin?: DashboardSingleAdminOptions;
  /**
   * The `host[:port]` values this dashboard answers to.
   *
   * When set, a request under `path` whose URL host is not listed receives `421 Misdirected
   * Request` before authorization runs. Letter case and a default port do not matter. Leave it
   * unset when the embedding application already validates `Host`, or when a configured public
   * origin replaces the inbound host.
   *
   * Without this list and without a public origin, the request URL takes its host from the `Host`
   * header. A foreign host name that resolves to this listener (DNS rebinding) then passes the
   * same-origin check, because its `Origin` and `Host` agree. This matters only when `authorize`
   * accepts such a request, for example by its network address. A session cookie for the
   * dashboard host name does not reach the foreign name, so cookie authorization refuses it.
   */
  allowedHosts?: readonly string[];
  /**
   * Build the Content-Security-Policy of each dashboard page.
   *
   * The host makes a new nonce for each page it writes and puts it on each inline script element.
   * It then calls this function with that nonce and sends the result as the page's
   * `Content-Security-Policy` header. Other responses get no header from the host. Without this
   * option, the host sends no policy, and the embedding application owns the header.
   */
  contentSecurityPolicy?: (page: { nonce: string }) => string;
  /**
   * Git commit of the Workhorse source this host was built from, shown beside the version.
   *
   * Set it only when the build is not a published release, such as a deployment of `main`. It must
   * be a hexadecimal commit hash of 7 to 64 characters; letter case does not matter.
   */
  workhorseRevision?: string;
}

/** One named workspace served by a dashboard host. See `DashboardHostOptions.workspaces`. */
export interface DashboardWorkspaceOptions {
  /** This workspace's connection, under the same ownership contract as `DashboardHostOptions.database`. */
  database: Queryable;
  /**
   * Display-only label of the backing database host, shown in the workspace switcher.
   *
   * The host never derives it: a `Queryable` carries no address, and deployments without one —
   * unix sockets, IAM tokens — still deserve a truthful label the embedder controls.
   */
  databaseHost?: string;
  /** Display-only name of the backing database, under the same contract as `databaseHost`. */
  databaseName?: string;
  environment?: string;
  configuredWorkers?: readonly string[];
  maintenanceLoops?: DashboardMaintenanceLoopCadences;
  operator?: DashboardOperator;
  scheduleController?: DashboardScheduleController;
  queueController?: DashboardQueueController;
  taskController?: DashboardTaskController;
  workerController?: DashboardWorkerController;
  settingsController?: DashboardSettingsController;
  projectDurability?: DashboardDurabilityProjector;
  /** Override task-detail stack redaction for this workspace. */
  redactErrorStacks?: boolean;
  /** Override the read bound for this workspace. See `DashboardHostOptions.statementTimeoutMs`. */
  statementTimeoutMs?: number;
}

/** Identity established by the embedded application's server-side authorization boundary. */
export interface DashboardPrincipal {
  actor: string;
}

/** Facts about one request that its transport establishes and the `Request` itself cannot carry. */
export interface DashboardRequestContext {
  /**
   * The peer address the transport accepted the connection from, such as a socket's remote address.
   *
   * `singleAdmin` counts failed logins per address, grouping IPv6 by its /64 prefix. Pass only an
   * address the transport established or a proxy chain the application already trusts, never one
   * read from a header the client controls. Requests without one share a single failure window.
   * `dashboardNodeMiddleware` passes the socket's remote address, or the forwarded client of a
   * peer its `trustedProxies` option names.
   */
  clientAddress?: string;
}

export interface DashboardHost {
  /** Normalized mount path. Empty string when the dashboard owns the host root. */
  readonly basePath: string;
  /** True when this request belongs to the dashboard's mount path. */
  owns(request: Request): boolean;
  /** Handle one request, or return null when the path is not owned by the dashboard. */
  handle(request: Request, context?: DashboardRequestContext): Promise<Response | null>;
}

/** Normalize a caller-supplied mount path. `/` and `""` both mean "own the host root". */
function normalizeWorkhorseRevision(input: string | undefined): string | undefined {
  if (input === undefined) return undefined;
  const revision = input.toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(revision)) {
    throw new TypeError(
      "workhorseRevision must be a hexadecimal commit hash of 7 to 64 characters",
    );
  }
  return revision;
}

export function normalizeDashboardPath(input: string): string {
  const path = `/${input}`.replaceAll(/\/+/g, "/").replace(/\/$/, "");
  return path === "/" ? "" : path;
}

/** Path segments the host routes itself, which a workspace name must therefore never shadow. */
const RESERVED_WORKSPACE_NAMES = new Set(["rpc", "assets", "login", "logout"]);

const WORKSPACE_NAME = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/i;

/** A resolved workspace with its own connection, queue, and request context. */
interface HostWorkspace {
  admin: Admin;
  name: string | null;
  basePath: string;
  databaseHost: string | undefined;
  databaseName: string | undefined;
  queryable: Queryable;
  database: ReturnType<typeof dashboardDatabase>;
  queue: Queue;
  environment: string;
  configuredWorkers: readonly string[];
  maintenanceLoops: DashboardMaintenanceLoopCadences;
  operator: DashboardOperator;
  scheduleController?: DashboardScheduleController;
  queueController?: DashboardQueueController;
  taskController?: DashboardTaskController;
  workerController?: DashboardWorkerController;
  settingsController?: DashboardSettingsController;
  projectDurability?: DashboardDurabilityProjector;
  redactErrorStacks: boolean;
  readQueueHealth: DashboardQueueHealthReader;
  compatibility?: Promise<void>;
}

const SLOW_RPC_REQUEST_MS = 1_000;

/** The answer to a compatibility check that failed without a verdict, shared by every host. */
const UNVERIFIED_COMPATIBILITY =
  "Unable to verify Workhorse schema compatibility because the database query failed.";

/**
 * Largest RPC request body the host reads.
 *
 * The largest legitimate envelope carries a signal payload or a human-wait result, which the
 * database caps at 64 KiB, plus its audit fields. Twice that leaves room for JSON escaping.
 */
const MAX_RPC_BODY_BYTES = 128 * 1024;

function checkRequestTokens(text: string, checkRange = false): void {
  const objects: Set<string>[] = [];
  const tokens = /"(?:[^"\\]|\\.)*"(\s*:)?|[{}]|\d[\d.eE+-]*|[^"{}\d]+/gy;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (match[1]) {
      const keys = objects.at(-1);
      const literal = token.slice(0, -match[1].length);
      const key: string = literal.includes("\\") ? JSON.parse(literal) : literal.slice(1, -1);
      if (keys?.has(key)) throw new SyntaxError("Duplicate request key");
      keys?.add(key);
    } else if (token.length > 1000 && /^\d/.test(token)) {
      throw new ORPCError("BAD_REQUEST", {
        message: "request body has a number longer than 1000 characters",
      });
    } else if (checkRange && /^\d/.test(token) && Number(token) === Infinity) {
      throw new ORPCError("BAD_REQUEST", { message: NUMBER_PAST_DOUBLE_RANGE });
    }
  }
}

function checkedRequest(request: Request): Request {
  if (!request.body) return request;
  const contentType = request.headers.get("content-type");
  const decoder =
    !contentType || contentType.startsWith("application/json") ? new TextDecoder() : null;
  let text = "";
  let size = 0;
  const body = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_RPC_BODY_BYTES) throw new ORPCError("PAYLOAD_TOO_LARGE");
        if (decoder) text += decoder.decode(chunk, { stream: true });
        controller.enqueue(chunk);
      },
      flush() {
        if (decoder) checkRequestTokens(text + decoder.decode());
      },
    }),
  );
  return new Request(request, { body, duplex: "half" } as RequestInit);
}

/**
 * Below this an RPC body is no smaller once its framing is counted.
 *
 * Most dashboard answers are far above it: a task listing or a task detail document is tens of
 * kilobytes of highly repetitive JSON, which is what makes compressing it worth a few milliseconds.
 */
const RPC_COMPRESSION_THRESHOLD_BYTES = 1_024;

/**
 * Speed over ratio, because an RPC body is compressed once per request and never cached.
 *
 * The packaged assets are the opposite case and use the slow, thorough settings: they are
 * compressed once for the life of the process and served from memory afterwards.
 */
const brotliRpcAsync = promisify(brotliCompress);
const gzipRpcAsync = promisify(gzip);

const compressRpcBody: Record<"br" | "gzip", (body: Buffer) => Promise<Buffer>> = {
  br: (body) => brotliRpcAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
  gzip: (body) => gzipRpcAsync(body, { level: 6 }),
};

/**
 * Compress one RPC response to what the caller accepts.
 *
 * The dashboard is a guest in the embedder's server, so it cannot assume a proxy in front of it
 * compresses; SM-754 made the same argument for the packaged assets. Only a complete JSON body is
 * compressed. An event stream is left alone, because buffering one to compress it would hold back
 * the events it exists to deliver as they happen.
 */
async function compressRpcResponse(response: Response, request: Request): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  if (response.headers.has("content-encoding") || !contentType.startsWith("application/json")) {
    return response;
  }
  const encoding = negotiateAssetEncoding(request.headers.get("accept-encoding"));
  const headers = new Headers(response.headers);
  headers.append("vary", "accept-encoding");
  if (encoding === "identity" || !response.body) {
    return new Response(response.body, { status: response.status, headers });
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (body.byteLength < RPC_COMPRESSION_THRESHOLD_BYTES) {
    return new Response(new Uint8Array(body), { status: response.status, headers });
  }
  const compressed = await compressRpcBody[encoding](body);
  headers.set("content-encoding", encoding);
  headers.set("content-length", String(compressed.byteLength));
  return new Response(new Uint8Array(compressed), { status: response.status, headers });
}

function methodNotSupported(): Response {
  return Response.json(
    {
      json: {
        defined: false,
        code: "METHOD_NOT_SUPPORTED",
        status: 405,
        message: "Method Not Supported",
      },
    },
    { status: 405, headers: { allow: "POST" } },
  );
}

function payloadTooLarge(): Response {
  return Response.json(
    {
      json: {
        defined: false,
        code: "PAYLOAD_TOO_LARGE",
        status: 413,
        message: "Payload Too Large",
      },
    },
    { status: 413 },
  );
}

function readOnlyMutation(): Response {
  return Response.json(
    {
      json: {
        defined: false,
        code: "FORBIDDEN",
        status: 403,
        message: "This dashboard is read-only",
      },
    },
    { status: 403 },
  );
}

function rpcNotFound(message = "Not Found"): Response {
  return Response.json(
    {
      json: {
        defined: false,
        code: "NOT_FOUND",
        status: 404,
        message,
      },
    },
    { status: 404 },
  );
}
const rpcLogRecords = {
  completed: {
    severityNumber: SeverityNumber.DEBUG,
    severityText: "DEBUG",
    eventName: "workhorse.dashboard.rpc_completed",
    body: "Dashboard RPC request completed",
  },
  slow: {
    severityNumber: SeverityNumber.WARN,
    severityText: "WARN",
    eventName: "workhorse.dashboard.rpc_completed",
    body: "Dashboard RPC request completed slowly",
  },
  failed: {
    severityNumber: SeverityNumber.ERROR,
    severityText: "ERROR",
    eventName: "workhorse.dashboard.rpc_failed",
    body: "Dashboard RPC request failed",
  },
} as const;

function logRpcRequest(
  procedure: string,
  durationMs: number,
  statusCode: number,
  workspace: string | null,
): void {
  const record =
    statusCode >= 400
      ? rpcLogRecords.failed
      : durationMs >= SLOW_RPC_REQUEST_MS
        ? rpcLogRecords.slow
        : rpcLogRecords.completed;
  logs.getLogger("@stablemates/workhorse-dashboard").emit({
    ...record,
    attributes: {
      "rpc.system": "orpc",
      "rpc.method": procedure,
      "http.response.status_code": statusCode,
      "workhorse.dashboard.rpc.duration_ms": durationMs,
      // Single-workspace mode has no name; omitting the attribute keeps its records unchanged.
      ...(workspace === null ? {} : { "workhorse.dashboard.workspace": workspace }),
    },
  });
}

/**
 * Refuse a request body with a number past the double range in any member of the envelope, also
 * outside `json`, as the Python, Ruby, JVM, .NET and Rust hosts do (ADR 0132). oRPC parses the
 * body one time and keeps the result, so this check does not parse it again. A body that is not
 * JSON keeps the answer of the codec, and an unknown procedure keeps its 404.
 */
async function refuseEnvelopeNumbersPastDoubleRange<Result>(options: {
  request: { url: URL; body: () => Promise<unknown> };
  prefix?: string;
  next: () => Promise<Result>;
}): Promise<Result> {
  if (isDashboardProcedure(rpcProcedure(options.request.url.pathname, options.prefix ?? ""))) {
    let envelope: unknown;
    try {
      envelope = await options.request.body();
    } catch {
      return options.next();
    }
    if (envelope instanceof FormData) {
      const data = envelope.get("data");
      if (typeof data === "string") {
        try {
          checkRequestTokens(data, true);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new ORPCError("BAD_REQUEST", {
            message:
              "Malformed request. Ensure the request body is properly formatted and the 'Content-Type' header is set correctly.",
          });
        }
      }
    } else {
      refuseNumbersPastDoubleRange(envelope);
    }
  }
  return options.next();
}

function rpcProcedure(pathname: string, prefix: string): string {
  return pathname.slice(prefix.length).split("/").filter(Boolean).join(".");
}

/**
 * Build the check for `DashboardHostOptions.allowedHosts`.
 *
 * Each entry is compared the way `URL.host` reports the request's host, so letter case and a
 * default port for the request's protocol do not matter.
 */
function createHostCheck(allowedHosts: readonly string[]): (url: URL) => boolean {
  for (const entry of allowedHosts) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(`http://${entry}`);
    } catch {
      parsed = undefined;
    }
    if (
      !parsed ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}` !==
        entry.toLowerCase().replace(/:80$/, "")
    ) {
      throw new TypeError(`Dashboard allowed host must be a bare host[:port]: ${entry}`);
    }
  }
  return (url) =>
    allowedHosts.some((entry) => new URL(`${url.protocol}//${entry}`).host === url.host);
}

/**
 * Build a framework-neutral Workhorse dashboard request handler.
 *
 * The returned host serves the packaged React application, its private oRPC endpoint, and static
 * assets over standard `Request`/`Response` objects. It deliberately
 * never installs or migrates schema; it only asserts that the installed schema is compatible.
 *
 * Framework integration packages are expected to be thin: route every request under `basePath`
 * into `handle`, and fall through to their own routing when it resolves to `null`.
 */
export function createDashboardHost(options: DashboardHostOptions): DashboardHost {
  if (Boolean(options.authorize) === Boolean(options.singleAdmin)) {
    throw new TypeError("Configure exactly one dashboard authorization mode");
  }
  if (
    options.adminActors !== undefined &&
    (!options.authorize || !Array.isArray(options.adminActors))
  ) {
    throw new TypeError("Dashboard adminActors requires an array and an authorize callback");
  }
  const adminActors = options.adminActors === undefined ? undefined : new Set(options.adminActors);
  for (const actor of adminActors ?? []) {
    if (typeof actor !== "string" || !/[!-\u{10ffff}]/u.test(actor)) {
      throw new TypeError("Dashboard adminActors must contain nonblank actor names");
    }
  }
  if (Boolean(options.database) === Boolean(options.workspaces)) {
    throw new TypeError("Configure exactly one of a dashboard database or dashboard workspaces");
  }
  const path = normalizeDashboardPath(options.path ?? "/workhorse");
  const workhorseRevision = normalizeWorkhorseRevision(options.workhorseRevision);
  const hostAllowed = options.allowedHosts ? createHostCheck(options.allowedHosts) : undefined;
  const assets = dashboardAssetsDirectory();
  const singleAdmin = options.singleAdmin
    ? createSingleAdminAuthentication(
        options.singleAdmin,
        readFileSync(join(assets, "login.html"), "utf8"),
      )
    : undefined;
  const rpc = new RPCHandler(dashboardRouter, {
    interceptors: [refuseEnvelopeNumbersPastDoubleRange],
  });
  const staticAssets = createStaticAssetCache(assets);
  // The packaged template never changes for the life of the process; the dev hook stays
  // per-request because its whole point is to follow source edits.
  let packagedTemplate: Promise<string> | null = null;
  const readPackagedTemplate = (): Promise<string> => {
    packagedTemplate ??= readFileAsync(join(assets, "index.html"), "utf8");
    packagedTemplate.catch(() => {
      packagedTemplate = null;
    });
    return packagedTemplate;
  };

  const resolveWorkspace = (
    name: string | null,
    workspace: DashboardWorkspaceOptions,
  ): HostWorkspace => {
    const database = dashboardDatabase(
      workspace.database,
      workspace.statementTimeoutMs ?? options.statementTimeoutMs ?? DASHBOARD_STATEMENT_TIMEOUT_MS,
    );
    // The router reads only the retention preview through Admin, so its Admin reads under the bound.
    const admin = new Admin(boundedQueryable(database));
    return {
      name,
      basePath: name === null ? path : `${path}/${name}`,
      databaseHost: workspace.databaseHost,
      databaseName: workspace.databaseName,
      queryable: workspace.database,
      database,
      admin,
      queue: new Queue(workspace.database),
      environment: workspace.environment ?? options.environment ?? "unknown",
      configuredWorkers: workspace.configuredWorkers ?? options.configuredWorkers ?? [],
      maintenanceLoops: workspace.maintenanceLoops ??
        options.maintenanceLoops ?? { tickIntervalMs: 1_000 },
      operator: workspace.operator ?? options.operator ?? { mode: "read-only" },
      scheduleController: workspace.scheduleController ?? options.scheduleController,
      queueController: workspace.queueController ?? options.queueController,
      taskController: workspace.taskController ?? options.taskController,
      workerController: workspace.workerController ?? options.workerController,
      settingsController: workspace.settingsController ?? options.settingsController,
      projectDurability: workspace.projectDurability ?? options.projectDurability,
      redactErrorStacks: workspace.redactErrorStacks ?? options.redactErrorStacks ?? false,
      readQueueHealth: createDashboardQueueHealthReader(database),
    };
  };

  const workspaces = new Map<string, HostWorkspace>();
  for (const [name, workspace] of Object.entries(options.workspaces ?? {})) {
    if (!WORKSPACE_NAME.test(name) || RESERVED_WORKSPACE_NAMES.has(name.toLowerCase())) {
      throw new TypeError(`Invalid dashboard workspace name: ${JSON.stringify(name)}`);
    }
    workspaces.set(name, resolveWorkspace(name, workspace));
  }
  if (options.workspaces && workspaces.size === 0) {
    throw new TypeError("Configure at least one dashboard workspace");
  }
  const defaultWorkspaceName = options.defaultWorkspace ?? workspaces.keys().next().value ?? "";
  if (workspaces.size > 0 && !workspaces.has(defaultWorkspaceName)) {
    throw new TypeError(`Unknown default dashboard workspace: ${String(options.defaultWorkspace)}`);
  }
  const single = options.database
    ? resolveWorkspace(null, { ...options, database: options.database })
    : undefined;
  const workspaceLink = (workspace: HostWorkspace): DashboardWorkspaceLink => {
    const link: DashboardWorkspaceLink = {
      name: workspace.name as string,
      url: workspace.basePath,
    };
    if (workspace.databaseHost !== undefined) link.databaseHost = workspace.databaseHost;
    if (workspace.databaseName !== undefined) link.databaseName = workspace.databaseName;
    return link;
  };

  /**
   * The workspaces this request may open, each confirmed by its own authorization decision.
   *
   * A workspace name and its database labels describe the deployment, so the switcher lists only
   * the workspaces the embedding application grants. The request's own workspace was authorized
   * before the application was served, so it is listed without asking again.
   */
  async function authorizedWorkspaceLinks(
    request: Request,
    current: HostWorkspace,
  ): Promise<DashboardWorkspaceLink[]> {
    const links: DashboardWorkspaceLink[] = [];
    for (const workspace of workspaces.values()) {
      if (workspace !== current && options.authorize) {
        const decision = await options.authorize(request, workspace.name);
        if (decision instanceof Response || !decision) continue;
      }
      links.push(workspaceLink(workspace));
    }
    return links;
  }
  if (workspaces.size > 0) {
    logs.getLogger("@stablemates/workhorse-dashboard").emit({
      severityNumber: SeverityNumber.INFO,
      severityText: "INFO",
      eventName: "workhorse.dashboard.workspaces_configured",
      body: "Dashboard host serves named workspaces",
      attributes: {
        "workhorse.dashboard.workspace_count": workspaces.size,
        "workhorse.dashboard.workspace_names": [...workspaces.keys()],
        "workhorse.dashboard.default_workspace": defaultWorkspaceName,
      },
    });
  }

  const owns = (pathname: string): boolean =>
    path === "" || pathname === path || pathname.startsWith(`${path}/`);

  async function serveApplication(
    request: Request,
    url: URL,
    authenticatedActor: string,
    workspace: HostWorkspace,
    operator: DashboardOperator,
  ): Promise<Response> {
    const template = options.dev ? await options.dev.readTemplate() : await readPackagedTemplate();
    const nonce = randomBytes(16).toString("base64");
    const rendered = renderDashboardHtml(template, {
      scriptNonce: nonce,
      runtime: {
        basePath: workspace.basePath,
        rpcUrl: `${workspace.basePath}/rpc`,
        auditActor: authenticatedActor,
        workhorseVersion: WORKHORSE_VERSION,
        ...(workhorseRevision === undefined ? {} : { workhorseRevision }),
        authentication: singleAdmin
          ? { loginUrl: `${path}/login`, logoutUrl: `${path}/logout` }
          : null,
        demoTools: Boolean(operator.enqueueTest),
        workspaces: await authorizedWorkspaceLinks(request, workspace),
        workspace: workspace.name,
      },
      browserModules: options.browserModules,
    });
    // The development transform adds inline scripts of its own, so they get the nonce too.
    const html = options.dev
      ? addInlineScriptNonce(await options.dev.transformHtml(url.pathname, rendered), nonce)
      : rendered;
    const headers = new Headers({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    if (options.contentSecurityPolicy) {
      headers.set("content-security-policy", options.contentSecurityPolicy({ nonce }));
    }
    return new Response(html, { headers });
  }

  return {
    basePath: path,
    owns(request) {
      return owns(new URL(request.url).pathname);
    },
    async handle(request, context) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      if (!owns(pathname)) return null;

      // A name the dashboard does not answer to may resolve to this listener, so its requests
      // are refused before any credential or session is consulted.
      if (hostAllowed && !hostAllowed(url)) {
        return Response.json({ error: "Misdirected Request" }, { status: 421 });
      }

      const authenticationResponse = await singleAdmin?.handle(
        request,
        `${path}/login`,
        `${path}/logout`,
        context?.clientAddress,
      );
      if (authenticationResponse) return authenticationResponse;

      // Workspace resolution is pure path parsing, so it happens before authorization to give the
      // authorize callback the workspace name; it must never read from a database.
      let workspace = single;
      if (!workspace) {
        const segment = pathname.slice(path.length).split("/")[1] ?? "";
        workspace = workspaces.get(segment);
      }

      const authorization = options.authorize
        ? await options.authorize(request, workspace?.name ?? null)
        : (singleAdmin?.authorize(request, path) ?? false);
      if (authorization instanceof Response) return authorization;
      if (!authorization) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const authenticatedActor =
        typeof authorization === "object"
          ? authorization.actor
          : (options.auditActor ?? "dashboard");
      if (adminActors !== undefined && typeof authenticatedActor !== "string") {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }

      if (!workspace) {
        // The redirect names the default workspace, so a foreign page must not read it either.
        const rejection = rejectCrossOriginRead(request);
        if (rejection) return rejection;
        if (pathname === (path || "/") || pathname === `${path}/`) {
          // A relative Location keeps the redirect correct behind proxies that rewrite the host
          // or terminate TLS, which an absolute URL built from the inbound request would not.
          return new Response(null, {
            status: 302,
            headers: { location: `${path}/${defaultWorkspaceName}/tasks` },
          });
        }
        return Response.json({ error: "Unknown dashboard workspace" }, { status: 404 });
      }
      const basePath = workspace.basePath;
      const operator: DashboardOperator =
        adminActors !== undefined &&
        (typeof authorization !== "object" ||
          !adminActors.has(authenticatedActor) ||
          workspace.operator.mode !== "writable")
          ? { mode: "read-only" }
          : workspace.operator;

      workspace.compatibility ??= assertSchemaCompatible(workspace.queryable, {
        caller: "dashboard",
      });
      try {
        await workspace.compatibility;
      } catch (error) {
        workspace.compatibility = undefined;
        if (!(error instanceof SchemaCompatibilityError)) {
          // The answer names no driver detail, which can carry a database host, user, or path.
          logs.getLogger("@stablemates/workhorse-dashboard").emit({
            severityNumber: SeverityNumber.ERROR,
            severityText: "ERROR",
            eventName: "workhorse.dashboard.compatibility_check_failed",
            body: "Dashboard schema compatibility check failed",
            attributes: {
              "exception.message": String(
                error instanceof Error ? (error.cause ?? error).toString() : error,
              ),
              ...(workspace.name === null
                ? {}
                : { "workhorse.dashboard.workspace": workspace.name }),
            },
          });
          return Response.json({ error: UNVERIFIED_COMPATIBILITY }, { status: 503 });
        }
        return Response.json({ error: error.message }, { status: 503 });
      }

      if (pathname === `${basePath}/rpc` || pathname.startsWith(`${basePath}/rpc/`)) {
        const rpcPrefix = `${basePath}/rpc`;
        const procedure = rpcProcedure(pathname, rpcPrefix);
        // The oRPC matcher ignores the method, and the demo's operator throttles count only POST
        // as a mutation, so any other method must be refused before it can reach a procedure.
        if (request.method !== "POST") return methodNotSupported();
        const mutation = isDashboardMutation(procedure);
        const rejection = mutation
          ? rejectCrossOriginMutation(request)
          : rejectCrossOriginRead(request);
        if (rejection) return rejection;
        const startedAt = performance.now();
        // A read-only host refuses a mutation before it reads the body, as the other six hosts do.
        // So a body that is not JSON, or that holds a number past the double range, gets 403 too.
        if (adminActors !== undefined) {
          const name = pathname.slice(`${rpcPrefix}/dashboard/`.length);
          const routes = dashboardRouter.dashboard;
          if (
            !pathname.startsWith(`${rpcPrefix}/dashboard/`) ||
            !Object.hasOwn(routes, name) ||
            typeof routes[name as keyof typeof routes]["~orpc"].meta.mutation !== "boolean"
          ) {
            return rpcNotFound("Procedure not found");
          }
        }
        if (mutation && operator.mode !== "writable") {
          const forbidden = readOnlyMutation();
          logRpcRequest(procedure, performance.now() - startedAt, forbidden.status, workspace.name);
          return forbidden;
        }
        if (Number(request.headers.get("content-length")) > MAX_RPC_BODY_BYTES) {
          return payloadTooLarge();
        }
        const { response } = await rpc.handle(checkedRequest(request), {
          prefix: rpcPrefix as `/${string}`,
          context: {
            admin: workspace.admin,
            database: workspace.database,
            queue: workspace.queue,
            configuredWorkers: workspace.configuredWorkers,
            environment: workspace.environment,
            maintenanceLoops: workspace.maintenanceLoops,
            operator,
            scheduleController: workspace.scheduleController,
            queueController: workspace.queueController,
            taskController: workspace.taskController,
            workerController: workspace.workerController,
            settingsController: workspace.settingsController,
            projectDurability: workspace.projectDurability,
            redactErrorStacks: workspace.redactErrorStacks,
            authenticatedActor,
            readQueueHealth: workspace.readQueueHealth,
          },
        });
        if (!response) {
          const notFound = rpcNotFound();
          logRpcRequest(procedure, performance.now() - startedAt, notFound.status, workspace.name);
          return notFound;
        }
        logRpcRequest(procedure, performance.now() - startedAt, response.status, workspace.name);
        return compressRpcResponse(response, request);
      }

      const rejection = rejectCrossOriginRead(request);
      if (rejection) return rejection;

      if (pathname.startsWith(`${basePath}/assets/`)) {
        return (
          (await staticAssets.serve(pathname.slice(`${basePath}/`.length), request)) ??
          new Response("Not found", { status: 404 })
        );
      }

      if (pathname === (basePath || "/")) {
        // See the redirect note above; the same proxy constraint applies here.
        return new Response(null, { status: 302, headers: { location: `${basePath}/tasks` } });
      }

      return serveApplication(request, url, authenticatedActor, workspace, operator);
    },
  };
}
