import { execFileSync } from "node:child_process";
import { webcrypto } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";

export const extensionOrigin = `chrome-extension://${"a".repeat(32)}`;
export const tabOrigin = "https://shop.localhost:8443";

export function localTLS(issuer?: string) {
  const pem = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      issuer ? "/CN=DevTools Server" : "/CN=DevTools",
      ...(issuer ? ["-CA", issuer, "-addext", "basicConstraints=critical,CA:FALSE"] : []),
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      "-",
      "-out",
      "-",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const boundary = pem.indexOf("-----BEGIN CERTIFICATE-----");
  return { privateKey: pem.slice(0, boundary), certificate: pem.slice(boundary) };
}

export async function installation(instance: string) {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const publicKey = Buffer.from(await webcrypto.subtle.exportKey("raw", pair.publicKey)).toString(
    "base64url",
  );
  return {
    challenge: { publicKey, instance, tabOrigin },
    async sign(nonce: string, grantId?: string) {
      const message = JSON.stringify([
        "devtools/v1",
        instance,
        extensionOrigin,
        tabOrigin,
        publicKey,
        grantId ?? null,
        nonce,
      ]);
      const signature = await webcrypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        Buffer.from(message),
      );
      return { nonce, signature: Buffer.from(signature).toString("base64url") };
    },
  };
}

export function client(endpoint: string, ca: string, origin: string | null = extensionOrigin) {
  return (path: string, data: unknown = {}, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const payload = JSON.stringify(data);
      const options = {
        ca,
        method: "POST",
        agent: false as const,
        headers: {
          ...(origin === null ? {} : { origin }),
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          ...headers,
        },
      };
      const operation = request(`${endpoint}/devtools/v1/${path}`, options, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode!, text }));
      });
      operation.on("error", reject);
      operation.end(payload);
    });
}

export async function events(
  endpoint: string,
  ca: string,
  token: string,
  resume?: { epoch: string; sequence: number },
) {
  const payload = JSON.stringify({ tabOrigin, resume });
  const operation = request(`${endpoint}/devtools/v1/events`, {
    method: "POST",
    agent: false,
    ca,
    headers: {
      origin: extensionOrigin,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    },
  });
  const connected = once(operation, "response");
  operation.end(payload);
  const [response] = (await connected) as [IncomingMessage];
  const frames: Record<string, unknown>[] = [];
  let buffer = "";
  response.setEncoding("utf8");
  response.on("data", (chunk) => {
    buffer += chunk;
    const records = buffer.split("\n\n");
    buffer = records.pop()!;
    for (const record of records) {
      const data = record.split("\n").find((line) => line.startsWith("data: "));
      if (data) frames.push(JSON.parse(data.slice(6)));
    }
  });
  response.on("error", () => undefined);
  return { response, frames };
}
