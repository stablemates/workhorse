import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { createRequestAdapter } from "../../devtools/src/adapter.js";
import { createDemoApplication, createLocalOperator } from "../src/app.js";
import type { DemoDatabase } from "../src/database.js";

type Adapter = ReturnType<typeof createRequestAdapter>;

export async function linkedDemo(
  database: DemoDatabase,
  origin: string,
  adapter: Adapter,
): Promise<(request: Request, incoming: IncomingMessage) => Response | Promise<Response>> {
  const helper = await readFile(new URL("../../devtools/dist/browser.js", import.meta.url), "utf8");
  const host = new URL(origin).host;
  const traces = new AsyncLocalStorage<ReturnType<Adapter["forRequest"]>>();
  const operator = createLocalOperator(database);
  const { app } = createDemoApplication(database, {
    environment: "local",
    localRequestLinks: `${helper.replace(/^\/\/# sourceMappingURL=.*$/m, "")}\nwindow.workhorseDashboard.requestLinks = installRequestLinks();`,
    operator: {
      ...operator,
      async enqueueTest(...args) {
        const trace = traces.getStore();
        try {
          if (args[0] === "feature") throw new Error("This example needs the full demo");
          const result = await operator.enqueueTest!(...args);
          if (result.outcome)
            void trace?.committed([{ taskId: result.taskId, outcome: result.outcome }]);
          return result;
        } catch (error) {
          trace?.discard();
          throw error;
        }
      },
    },
  });
  return (request: Request, incoming: IncomingMessage) => {
    const { headersDistinct } = incoming;
    if (
      headersDistinct.host?.length !== 1 ||
      headersDistinct.host[0] !== host ||
      new URL(request.url).origin !== origin ||
      (request.method !== "GET" &&
        request.method !== "HEAD" &&
        (headersDistinct.origin?.length !== 1 || headersDistinct.origin[0] !== origin))
    ) {
      return new Response(null, { status: 403 });
    }
    const handle = () => app.fetch(request, { incoming });
    return request.method === "POST" && incoming.url === "/rpc/dashboard/enqueueTest"
      ? traces.run(adapter.forRequest(incoming), handle)
      : handle();
  };
}
