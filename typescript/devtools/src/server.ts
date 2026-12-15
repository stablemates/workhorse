import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { z } from "zod";
import { createAccess, type Pairing } from "./access.js";
import { createEvidence, evidenceRequest, linkRequest } from "./evidence.js";
import { inspectionReader } from "./inspector.js";
import { parseProfile, type InspectionProfile } from "./profile.js";
import { createStreams, eventSink, streamRequest } from "./streams.js";

const host = "127.0.0.1";
const localOrigin = z
  .string()
  .max(512)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      url.origin === value &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.port !== "0" &&
      (url.hostname === host ||
        url.hostname === "[::1]" ||
        url.hostname === "localhost" ||
        /^(?:[a-z0-9-]+\.)+localhost$/.test(url.hostname))
    );
  });
const settings = z.strictObject({
  extensionOrigin: z.string().regex(/^chrome-extension:\/\/[a-p]{32}$/),
  origins: z.array(localOrigin).min(1).max(32),
  port: z.int().min(0).max(65535),
  certificate: z.string().min(1),
  privateKey: z.string().min(1),
  adapterKey: z
    .string()
    .regex(/^[\w-]{43}$/)
    .optional(),
});
export interface DevToolsOptions extends z.infer<typeof settings> {
  profile: InspectionProfile;
  confirm: (pairing: Pairing) => Promise<boolean>;
}

async function body(request: IncomingMessage) {
  const size = Number(request.headers["content-length"]);
  if (request.headers["content-type"] !== "application/json" || !(size > 0 && size <= 4096))
    throw new Error();
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function send(response: ServerResponse, status: number, data?: unknown) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  response.end(JSON.stringify(data));
}

export async function startDevTools({ profile: input, confirm, ...options }: DevToolsOptions) {
  const profile = parseProfile(input);
  const config = settings.safeParse(options);
  if (!config.success || typeof confirm !== "function")
    throw new Error("Invalid DevTools settings");
  const { extensionOrigin, origins, port, certificate, privateKey } = config.data;
  const { application, workspace, queues } = profile;
  const scope = {
    instance: randomUUID(),
    extensionOrigin,
    origins,
    application,
    workspace,
    queues,
    ...(config.data.adapterKey ? { requestLinks: true } : {}),
  };
  const server = localServer(certificate, privateKey);
  const inspector = inspectionReader(profile);
  const streams = createStreams(inspector.sample, () => access.revokeAll());
  const evidence = config.data.adapterKey
    ? createEvidence(scope, config.data.adapterKey)
    : undefined;
  const access = createAccess(
    scope,
    confirm,
    () => read(inspector.check),
    (grant) => {
      evidence?.end(grant);
      streams.end(grant);
    },
  );
  let authority: string;
  let closing: Promise<void> | undefined;

  async function read<Result>(operation: () => Promise<Result>) {
    try {
      return await operation();
    } catch {
      access.revokeAll();
      throw new Error("DevTools cannot read this local database");
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const { headers, headersDistinct, url } = request;
    const denied = () => send(response, 403);
    if (
      request.method !== "POST" ||
      headers.host !== authority ||
      headersDistinct.host?.length !== 1 ||
      (headersDistinct.authorization?.length ?? 0) > 1
    )
      return denied();
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    if (url === "/devtools/v1/evidence") {
      if (!evidence || headersDistinct.origin || !evidence.authorized(headers.authorization))
        return denied();
      const report = await body(request);
      if (closing || disconnected.signal.aborted) return denied();
      evidence.receive(report);
      return send(response, 204);
    }
    if (headers.origin !== extensionOrigin || headersDistinct.origin?.length !== 1) return denied();
    const data = await body(request);
    if (closing || disconnected.signal.aborted) return denied();
    if (url === "/devtools/v1/capabilities") {
      return send(response, 200, { ...scope, disclosure: "metadata", streaming: true });
    }
    if (url === "/devtools/v1/challenge" || url === "/devtools/v1/session") {
      const result = url.endsWith("/challenge")
        ? access.begin(data)
        : await access.issue(data, disconnected.signal);
      return result ? send(response, 200, result) : denied();
    }
    const stream = url === "/devtools/v1/events" ? streamRequest.parse(data) : undefined;
    const ticket = url === "/devtools/v1/requests" ? evidenceRequest.parse(data) : undefined;
    const query = url === "/devtools/v1/links" ? linkRequest.parse(data) : undefined;
    const { tabOrigin } =
      stream ?? ticket ?? query ?? z.strictObject({ tabOrigin: z.string() }).parse(data);
    const authorize = () => access.authorize(headers.authorization, tabOrigin);
    const grant = authorize();
    if (!grant) return denied();
    if (ticket || query || url === "/devtools/v1/forget") {
      if (!evidence) return send(response, 404);
      if (ticket) {
        await read(inspector.check);
        if (disconnected.signal.aborted || authorize() !== grant) return denied();
        const issued = evidence.issue(grant, access.sessionDeadline(grant)!, ticket.requestOrigin);
        return issued ? send(response, 200, issued) : send(response, 429);
      }
      if (query) {
        const links = await evidence.links(grant, query.requestIds, (ids) =>
          read(() => inspector.visible(ids)),
        );
        if (disconnected.signal.aborted || authorize() !== grant) return denied();
        return send(response, 200, links);
      }
      evidence.end(grant);
      return send(response, 204);
    }
    if (stream) {
      await read(inspector.check);
      if (disconnected.signal.aborted || authorize() !== grant) return denied();
      const detach = streams.subscribe(
        grant,
        access.sessionDeadline(grant),
        eventSink(response),
        stream.resume,
      );
      if (!detach) return send(response, 409);
      response.once("close", detach);
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        Connection: "close",
      });
      return;
    }
    if (url === "/devtools/v1/disconnect") {
      access.revoke(grant);
      return send(response, 204);
    }
    const id = url?.match(/^\/devtools\/v1\/tasks\/([^/]+)$/)?.[1];
    let result;
    if (url === "/devtools/v1/snapshot") result = await read(() => inspector.page());
    else if (id && z.uuid().safeParse(id).success) result = await read(() => inspector.task(id));
    else return send(response, 404);
    if (authorize() !== grant) return denied();
    return result ? send(response, 200, result) : send(response, 404);
  }

  server.on("request", (request, response) => {
    void handle(request, response).catch(() => send(response, 403));
  });
  async function stop() {
    access.revokeAll();
    const stopped = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeAllConnections();
    await Promise.all([stopped, inspector.close()]);
  }
  try {
    await inspector.check();
    server.listen(port, host);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    authority = new URL(`https://${host}:${address.port}`).host;
    return {
      endpoint: `https://${authority}`,
      instance: scope.instance,
      revoke: access.revoke,
      revokeAll: access.revokeAll,
      close: () => (closing ??= stop()),
    };
  } catch {
    await stop();
    throw new Error("Cannot start local DevTools");
  }
}

function localServer(cert: string, key: string) {
  try {
    const leaf = new X509Certificate(cert);
    if (
      !leaf.checkIP(host) ||
      Date.parse(leaf.validFrom) > Date.now() ||
      Date.parse(leaf.validTo) <= Date.now()
    )
      throw new Error();
    const server = createServer({
      cert,
      key,
      minVersion: "TLSv1.2",
      handshakeTimeout: 5000,
      requestTimeout: 10_000,
      headersTimeout: 5000,
      connectionsCheckingInterval: 1000,
    });
    server.maxConnections = 32;
    server.setTimeout(65_000);
    return server;
  } catch {
    throw new Error("Invalid DevTools TLS configuration");
  }
}
