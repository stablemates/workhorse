import {
  createPublicKey,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { z } from "zod";

interface Scope {
  instance: string;
  extensionOrigin: string;
  origins: string[];
  application: string;
  workspace: string;
  queues: string[];
}

export interface Pairing extends Scope {
  tabOrigin: string;
  code: string;
  signal: AbortSignal;
}

const challenge = z.strictObject({
  instance: z.uuid(),
  tabOrigin: z.string(),
  publicKey: z.string().regex(/^[\w-]{87}$/),
  grantId: z.uuid().optional(),
});
const proof = z.strictObject({ nonce: z.string(), signature: z.string().regex(/^[\w-]{86}$/) });

type Request = z.infer<typeof challenge>;
interface Pending {
  request: Request;
  code: string;
  expires: number;
}
interface Grant {
  publicKey: string;
  tabOrigin: string;
  expires: number;
  authorization: Buffer;
  sessionExpires: number;
}

function validSignature(request: Request, origin: string, nonce: string, signature: string) {
  const raw = Buffer.from(request.publicKey, "base64url");
  if (raw[0] !== 4 || raw.toString("base64url") !== request.publicKey) return false;
  const key = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: raw.subarray(1, 33).toString("base64url"),
      y: raw.subarray(33).toString("base64url"),
    },
  });
  const message = JSON.stringify([
    "devtools/v1",
    request.instance,
    origin,
    request.tabOrigin,
    request.publicKey,
    request.grantId ?? null,
    nonce,
  ]);
  return verify(
    "sha256",
    Buffer.from(message),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
}

export function createAccess(
  scope: Scope,
  confirm: (pairing: Pairing) => Promise<boolean>,
  check: () => Promise<void>,
) {
  const pending = new Map<string, Pending>();
  const grants = new Map<string, Grant>();
  let confirming: AbortController | undefined;

  function revokeAll() {
    pending.clear();
    grants.clear();
    confirming?.abort();
  }

  function expire() {
    const now = Date.now();
    for (const [nonce, item] of pending) if (item.expires <= now) pending.delete(nonce);
    for (const [id, grant] of grants) if (grant.expires <= now) grants.delete(id);
  }

  function begin(input: unknown) {
    expire();
    const request = challenge.parse(input);
    if (
      pending.size >= 16 ||
      request.instance !== scope.instance ||
      !scope.origins.includes(request.tabOrigin)
    )
      return null;
    const nonce = randomBytes(32).toString("base64url");
    const code = randomInt(1_000_000).toString().padStart(6, "0");
    pending.set(nonce, { request, code, expires: Date.now() + 60_000 });
    return { nonce, code };
  }

  async function issue(input: unknown, disconnected: AbortSignal) {
    expire();
    const { nonce, signature } = proof.parse(input);
    const item = pending.get(nonce);
    if (!item) return null;
    pending.delete(nonce);
    const { request, code, expires } = item;
    if (!validSignature(request, scope.extensionOrigin, nonce, signature)) return null;
    const { publicKey, tabOrigin, grantId } = request;
    const previous = grantId ? grants.get(grantId) : undefined;
    if (
      grantId &&
      (!previous || previous.publicKey !== publicKey || previous.tabOrigin !== tabOrigin)
    )
      return null;
    if (!previous && (confirming || grants.size >= 16)) return null;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      disconnected,
      controller.signal,
      AbortSignal.timeout(Math.max(0, expires - Date.now())),
    ]);
    try {
      if (!previous) {
        confirming = controller;
        if ((await confirm({ ...structuredClone(scope), tabOrigin, code, signal })) !== true)
          return null;
      }
      if (signal.aborted) return null;
      await check();
      const now = Date.now();
      if (signal.aborted || now >= expires || (grantId && grants.get(grantId) !== previous))
        return null;
      const grantExpires = previous?.expires ?? now + 8 * 60 * 60_000;
      if (now >= grantExpires) return null;
      const id = grantId ?? randomUUID();
      const token = randomBytes(32).toString("base64url");
      const sessionExpires = Math.min(grantExpires, now + 5 * 60_000);
      const authorization = Buffer.from(`Bearer ${token}`);
      grants.set(id, {
        publicKey,
        tabOrigin,
        expires: grantExpires,
        authorization,
        sessionExpires,
      });
      return { grantId: id, token, expiresAt: sessionExpires, instance: scope.instance };
    } finally {
      if (confirming === controller) confirming = undefined;
    }
  }

  function authorize(authorization: string | undefined, tabOrigin: string) {
    expire();
    if (!authorization) return null;
    const candidate = Buffer.from(authorization);
    for (const [id, grant] of grants) {
      if (
        candidate.length !== grant.authorization.length ||
        !timingSafeEqual(candidate, grant.authorization)
      )
        continue;
      if (grant.tabOrigin !== tabOrigin) grants.delete(id);
      else if (grant.sessionExpires > Date.now()) return id;
    }
    return null;
  }

  return { begin, issue, authorize, revoke: (id: string) => grants.delete(id), revokeAll };
}
