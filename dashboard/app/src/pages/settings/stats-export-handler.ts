import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type { StatsExportSectionProps } from "./stats-export.js";

/**
 * The export handler of the Settings page, or undefined when the host client has no `statsExport`
 * procedure. A client from a release before the statistics export has none, and the page then
 * shows no Statistics export section.
 *
 * This module holds no user interface, so the shell can import it without the lazy Settings page.
 * The handler calls the procedure as a method on the client: the packaged browser client is an
 * oRPC proxy, so a reference lifted off it would address another procedure path.
 */
export function statsExportHandler(
  client: Pick<DashboardClient, "statsExport">,
): StatsExportSectionProps["onExport"] | undefined {
  if (!client.statsExport) return undefined;
  return (request) => client.statsExport!(request);
}
