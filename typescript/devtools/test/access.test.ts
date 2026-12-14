import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccess, type Pairing } from "../src/access.js";
import { extensionOrigin, installation, tabOrigin } from "./client.js";

const scope = {
  extensionOrigin,
  origins: [tabOrigin, "http://localhost:3000"],
  instance: randomUUID(),
  queues: ["orders"],
  workspace: "local",
  application: "shop",
};

async function setup(approve = true) {
  const confirm = vi.fn<(pairing: Pairing) => Promise<boolean>>(async () => approve);
  const check = vi.fn<() => Promise<void>>(async () => undefined);
  const endSession = vi.fn<(id: string) => void>();
  const access = createAccess(scope, confirm, check, endSession);
  const key = await installation(scope.instance);
  const connection = new AbortController();
  async function issue(grantId?: string, signer = key) {
    const { nonce } = access.begin({ ...signer.challenge, grantId })!;
    return access.issue(await signer.sign(nonce, grantId), connection.signal);
  }
  return { access, confirm, key, check, issue, connection, endSession };
}

afterEach(() => vi.useRealTimers());

describe("DevTools grants", () => {
  it("rejects other instances and unapproved origins before confirmation", async () => {
    const { access, key, confirm } = await setup();
    expect(access.begin({ ...key.challenge, instance: randomUUID() })).toBeNull();
    expect(access.begin({ ...key.challenge, tabOrigin: "http://localhost:3001" })).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("consumes a failed challenge and requires a matching key on renewal", async () => {
    const { access, key, confirm, issue, connection } = await setup();
    const other = await installation(scope.instance);
    const { nonce } = access.begin(key.challenge)!;
    expect(await access.issue(await other.sign(nonce), connection.signal)).toBeNull();
    expect(await access.issue(await key.sign(nonce), connection.signal)).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    const session = (await issue())!;
    expect(await issue(session.grantId, other)).toBeNull();
    expect(confirm).toHaveBeenCalledOnce();
    access.revoke(session.grantId);
    expect(await issue(session.grantId)).toBeNull();
    expect(access.authorize(`Bearer ${session.token}`, tabOrigin)).toBeNull();
  });

  it("requires explicit approval and rejects expired challenges", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const { access, key, confirm, issue, connection, check } = await setup(false);
    expect(await issue()).toBeNull();
    const { nonce } = access.begin(key.challenge)!;
    vi.setSystemTime(Date.now() - 1_800_000);
    vi.advanceTimersByTime(60_000);
    expect(await access.issue(await key.sign(nonce), connection.signal)).toBeNull();
    expect(confirm).toHaveBeenCalledOnce();
    expect(check).not.toHaveBeenCalled();
  });

  it("expires a session before its grant and does not extend the grant on renewal", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const { access, issue, endSession } = await setup();
    const session = (await issue())!;
    expect(session.expiresAt).toBe(Date.now() + 300_000);
    vi.setSystemTime(Date.now() - 1_800_000);
    vi.advanceTimersByTime(300_000);
    expect(access.authorize(`Bearer ${session.token}`, tabOrigin)).toBeNull();
    vi.advanceTimersByTime(8 * 3600_000 - 301_000);
    const renewal = (await issue(session.grantId))!;
    expect(endSession).toHaveBeenCalledExactlyOnceWith(session.grantId);
    endSession.mockClear();
    expect(renewal.expiresAt).toBe(Date.now() + 1000);
    vi.advanceTimersByTime(1000);
    expect(await issue(session.grantId)).toBeNull();
    expect(endSession).toHaveBeenCalledExactlyOnceWith(session.grantId);
  });

  it("rejects a session when the wall clock passes its expiry during sleep", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const { access, issue } = await setup();
    const session = (await issue())!;
    vi.setSystemTime(session.expiresAt);
    expect(access.authorize(`Bearer ${session.token}`, tabOrigin)).toBeNull();
  });

  it("rejects malformed and near-match headers without revoking a valid session", async () => {
    const { access, issue } = await setup();
    const { token, grantId } = (await issue())!;
    const prefix = `Bearer ${token.slice(0, -1)}`;
    const other = token.endsWith("A") ? "B" : "A";
    for (const header of [
      undefined,
      token,
      prefix,
      `${prefix}${other}`,
      `${prefix}é`,
      `Bearer ${token}=`,
    ]) {
      expect(access.authorize(header, scope.origins[1]!)).toBeNull();
    }
    expect(access.authorize(`Bearer ${token}`, tabOrigin)).toBe(grantId);
  });

  it("invalidates the grant if the extension reports another tab origin", async () => {
    const { access, issue, endSession } = await setup();
    const session = (await issue())!;
    const authorization = `Bearer ${session.token}`;
    expect(access.authorize(authorization, tabOrigin)).toBe(session.grantId);
    expect(access.authorize(authorization, scope.origins[1]!)).toBeNull();
    expect(endSession).toHaveBeenCalledExactlyOnceWith(session.grantId);
    expect(access.authorize(authorization, tabOrigin)).toBeNull();
  });

  it("does not issue a grant after shutdown, disconnection or revocation during a check", async () => {
    const { access, issue, confirm, connection, check } = await setup();
    confirm.mockImplementationOnce(async () => {
      access.revokeAll();
      return true;
    });
    expect(await issue()).toBeNull();
    const session = (await issue())!;
    check.mockImplementationOnce(async () => {
      access.revoke(session.grantId);
      return undefined;
    });
    expect(await issue(session.grantId)).toBeNull();
    confirm.mockImplementationOnce(async () => {
      connection.abort();
      return true;
    });
    expect(await issue()).toBeNull();
  });
});
