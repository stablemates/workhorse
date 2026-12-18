import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import type { DashboardClient } from "./client.js";
import type { DashboardRouter } from "./server/router.js";

export type { DashboardAuthenticationRoutes } from "./runtime-config.js";

export interface DashboardClientOptions {
  /** Mounted login URL for built-in authentication. Omit for host-owned authorization. */
  unauthorizedRedirectUrl?: string;
}

/** Create the browser client used by the packaged dashboard application. */
export function createDashboardClient(
  rpcUrl: string,
  options: DashboardClientOptions = {},
): DashboardClient {
  let redirecting = false;
  const navigationPending = new Promise<Response>(() => {
    // Navigation leaves the page, so this request deliberately remains pending.
  });
  const link = new RPCLink<{ enqueueFetch?: (request: Request) => Promise<Response> }>({
    url: () => new URL(rpcUrl, window.location.origin),
    fetch: async (request, init, { context }, path) => {
      const response =
        context.enqueueFetch && path.join("/") === "dashboard/enqueueTest"
          ? await context.enqueueFetch(new Request(request, { redirect: "error" }))
          : await globalThis.fetch(request, init);
      if (response.status === 401 && options.unauthorizedRedirectUrl && !redirecting) {
        redirecting = true;
        window.location.replace(options.unauthorizedRedirectUrl);
      }
      if (response.status === 401 && options.unauthorizedRedirectUrl) return navigationPending;
      return response;
    },
  });
  return createORPCClient<RouterClient<DashboardRouter>>(link).dashboard;
}
