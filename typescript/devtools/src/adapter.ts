import { X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { z } from "zod";
import { deadlineAfter, remaining } from "./deadline.js";
import { enqueueFact, reportLifetime, resultLimit } from "./evidence.js";
import { adapterKeySchema, bodyLimit, host, localOrigin, profileName } from "./settings.js";

const settings = z.strictObject({
  endpoint: localOrigin.refine((value) => /^https:\/\/127\.0\.0\.1(?::\d+)?$/.test(value)),
  certificate: z.string().min(1),
  adapterKey: adapterKeySchema,
  instance: z.uuidv4(),
  application: profileName,
  workspace: profileName,
  requestOrigin: localOrigin,
});
const idHeader = z.tuple([z.uuidv4().toLowerCase()]);
type Result = Omit<z.infer<typeof enqueueFact>, "ordinal">;
export type RequestAdapterOptions = z.infer<typeof settings>;

function configure(input: RequestAdapterOptions) {
  try {
    const { endpoint, certificate, adapterKey, ...scope } = settings.parse(input);
    const leaf = new X509Certificate(certificate);
    if (!leaf.checkIP(host)) throw new Error();
    return { endpoint, leaf, adapterKey, scope };
  } catch {
    throw new Error("Invalid DevTools adapter settings");
  }
}

export function createRequestAdapter(input: RequestAdapterOptions) {
  const { endpoint, leaf, adapterKey, scope } = configure(input);
  let inFlight = 0;

  function send(body: string, timeout: number) {
    return new Promise<boolean>((resolve) => {
      const operation = request(
        `${endpoint}/devtools/v1/evidence`,
        {
          method: "POST",
          agent: false,
          ca: leaf.toString(),
          allowPartialTrustChain: true,
          rejectUnauthorized: true,
          checkServerIdentity(hostname, peer) {
            return peer.raw.equals(leaf.raw) ? checkServerIdentity(hostname, peer) : new Error();
          },
          signal: AbortSignal.timeout(timeout),
          headers: {
            authorization: `Workhorse-Adapter ${adapterKey}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (response) => {
          resolve(response.statusCode === 204);
          response.destroy();
        },
      );
      operation.once("error", () => resolve(false));
      operation.once("close", () => resolve(false));
      operation.end(body);
    });
  }

  function bind(requestId?: string) {
    const expires = deadlineAfter(reportLifetime);
    let done = false;

    async function committed(results: readonly Result[], limited = false): Promise<boolean> {
      if (done) return false;
      done = true;
      if (!requestId || inFlight >= 8 || !remaining(expires)) return false;
      inFlight++;
      try {
        if (!Array.isArray(results) || typeof limited !== "boolean") return false;
        const facts = [];
        for (let ordinal = 0; ordinal < Math.min(resultLimit, results.length); ordinal++) {
          const { taskId, outcome } = results[ordinal]!;
          facts.push(enqueueFact.parse({ ordinal, taskId, outcome }));
        }
        const report = {
          ...scope,
          requestId,
          committed: true,
          results: facts,
          limited: limited || results.length > resultLimit,
        };
        let body = JSON.stringify(report);
        while (Buffer.byteLength(body) > bodyLimit) {
          if (!facts.pop()) return false;
          report.limited = true;
          body = JSON.stringify(report);
        }
        const timeout = Math.min(2000, remaining(expires));
        if (!timeout) return false;
        return await send(body, timeout);
      } catch {
        return false;
      } finally {
        inFlight--;
      }
    }

    return {
      committed,
      discard() {
        done = true;
      },
    };
  }

  function forRequest(incoming: Pick<IncomingMessage, "headersDistinct">) {
    try {
      const header = idHeader.safeParse(incoming.headersDistinct["x-workhorse-request-id"]);
      return bind(header.data?.[0]);
    } catch {
      return bind();
    }
  }

  return { forRequest };
}
