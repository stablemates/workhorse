import { seedStagingData, syncStagingSchedules } from "./staging.js";
import { assertSchemaCompatible, installSchema } from "@stablemates/workhorse";
import { createServer } from "node:http";
import { Pool } from "pg";
import {
  assertDemoSchemaCompatible,
  createDemoApplication,
  createLocalOperator,
  createLocalOperatorControllers,
  createLocalScheduleController,
  installDemoSchema,
  seedDemoData,
  syncDemoBudgets,
  syncDemoConcurrencyPolicies,
  syncDemoRateLimitPolicies,
  syncDemoSchedules,
} from "./app.js";
import { createDemoDatabase } from "./database.js";
import {
  demoDatabaseHostLabel,
  demoDatabaseNameLabel,
  resolveDemoDatabaseUrl,
} from "./environment.js";
import { startDemoMetricsObserver } from "./telemetry.js";
import { demoLogger } from "./logger.js";
import { prepareApplicationSchema } from "./schema-preparation.js";
import { DEMO_AUDIT_RETENTION_INTERVAL_MS, pruneDemoAudit } from "./audit-retention.js";
import {
  DEMO_OPERATOR_RECONCILE_INTERVAL_MS,
  reconcileDemoOperatorDefaults,
  reconciliationRestoredAnything,
} from "./operator-reconciler.js";
import { DemoOperatorRateLimiter } from "./operator-rate-limit.js";
import { createDemoRequestListener } from "./request-listener.js";
import { DEMO_REQUEST_TIMEOUT_MS, DemoOperatorMutationGuard } from "./request-guards.js";

/**
 * The demo's web tier.
 *
 * This process serves the application and mounts the dashboard. It deliberately runs **no**
 * workers: those live in `worker.ts` and are started as a dedicated process. Everything the
 * dashboard shows is therefore read from PostgreSQL on a bounded polling interval, which is the
 * same constraint a real deployment operates under.
 *
 * It serves the dashboard from `@stablemates/workhorse-dashboard`, exactly as any consumer would. In
 * development it additionally runs that package's Vite middleware, so the same origin serves the
 * live-compiled UI with hot reload while the HTML still goes through the packaged host. There is no
 * second server and no second URL.
 *
 */
const databaseUrl = resolveDemoDatabaseUrl();
const mode = process.env.WORKHORSE_DEMO_MODE ?? "production";
if (mode !== "development" && mode !== "production") {
  throw new Error("WORKHORSE_DEMO_MODE must be either development or production");
}
const port = Number(process.env.PORT ?? 3000);
const environment = process.env.WORKHORSE_DEMO_ENV ?? "development";
const pool = new Pool({ connectionString: databaseUrl, max: 10 });

// A provisioned staging database turns the dashboard into two switchable workspaces: the busy
// worker-driven "production" one, and a smaller "staging" one served by a dedicated TypeScript worker.
// Without the variable the demo keeps its familiar single-workspace URLs.
const stagingDatabaseUrl = process.env.DATABASE_URL_SECONDARY;
const stagingPool = stagingDatabaseUrl
  ? new Pool({ connectionString: stagingDatabaseUrl, max: 3 })
  : undefined;
if (stagingPool) {
  demoLogger.info(
    "workhorse.demo.workspaces_enabled",
    "Dashboard serves the busy production workspace and the quiet staging workspace",
    { "workhorse.demo.workspace_names": ["production", "staging"] },
  );
} else {
  demoLogger.info(
    "workhorse.demo.single_workspace_fallback",
    "DATABASE_URL_SECONDARY is not set; the dashboard serves a single workspace and renders no workspace switcher",
  );
}

const database = createDemoDatabase(pool);
const stagingDatabase = stagingPool ? createDemoDatabase(stagingPool) : undefined;
const databaseHostLabel = demoDatabaseHostLabel(databaseUrl);
const databaseNameLabel = demoDatabaseNameLabel(databaseUrl);
const stagingDatabaseHostLabel = stagingDatabaseUrl
  ? demoDatabaseHostLabel(stagingDatabaseUrl)
  : undefined;
const stagingDatabaseNameLabel = stagingDatabaseUrl
  ? demoDatabaseNameLabel(stagingDatabaseUrl)
  : undefined;
const localOperatorControllers = createLocalOperatorControllers(database);

await prepareApplicationSchema(mode, {
  assertCompatible: () => assertSchemaCompatible(pool),
  assertDemoCompatible: () => assertDemoSchemaCompatible(database),
  install: () => installSchema(pool),
  installDemo: () => installDemoSchema(database),
});
await pruneDemoAudit(pool);
const auditRetentionTimer = setInterval(() => {
  void pruneDemoAudit(pool).catch((error: unknown) => {
    demoLogger.error(
      "workhorse.demo.audit_retention_failed",
      "Demo audit retention pass failed",
      error,
    );
  });
}, DEMO_AUDIT_RETENTION_INTERVAL_MS);
auditRetentionTimer.unref();

// The operator surface is unauthenticated, so a pause or a retention override left behind by one
// visitor would greet every later one. A pass at startup and one on a fixed interval restore the
// defaults, so a deploy does not hand a restarted process someone else's paused fleet.
async function restoreOperatorDefaults(): Promise<void> {
  try {
    const reconciliation = await reconcileDemoOperatorDefaults(pool);
    if (!reconciliationRestoredAnything(reconciliation)) return;
    demoLogger.info(
      "workhorse.demo.operator_defaults_restored",
      "Restored the demo's default operator state",
      {
        "workhorse.demo.resumed_workers": reconciliation.resumedWorkers,
        "workhorse.demo.resumed_queues": reconciliation.resumedQueues,
        "workhorse.demo.resumed_schedules": reconciliation.resumedSchedules,
        "workhorse.demo.reverted_retention_settings": reconciliation.revertedRetentionSettings,
        "workhorse.demo.reverted_maintenance_settings": reconciliation.revertedMaintenanceSettings,
        "workhorse.demo.restored_queue_history": reconciliation.restoredQueueHistory,
        "workhorse.demo.restored_queue_tiers": reconciliation.restoredQueueTiers,
        "workhorse.demo.deferred_queue_tiers": reconciliation.deferredQueueTiers,
      },
    );
  } catch (error: unknown) {
    demoLogger.error(
      "workhorse.demo.operator_reconcile_failed",
      "Demo operator reconciliation pass failed",
      error,
    );
  }
}
await restoreOperatorDefaults();
const operatorReconcileTimer = setInterval(() => {
  void restoreOperatorDefaults();
}, DEMO_OPERATOR_RECONCILE_INTERVAL_MS);
operatorReconcileTimer.unref();
if (stagingPool && stagingDatabase) {
  await prepareApplicationSchema(mode, {
    assertCompatible: () => assertSchemaCompatible(stagingPool),
    assertDemoCompatible: () => assertDemoSchemaCompatible(stagingDatabase),
    install: () => installSchema(stagingPool),
    installDemo: () => installDemoSchema(stagingDatabase),
  });
}
if (stagingPool) {
  await syncStagingSchedules(stagingPool);
  // Staging stores the same admission policies, so the sync also removes its earlier `demo` policy.
  await syncDemoConcurrencyPolicies(stagingPool);
  await syncDemoRateLimitPolicies(stagingPool);
  await syncDemoBudgets(stagingPool);
}
const seedEnabled = process.env.SEED_DEMO_DATA !== "false";
await syncDemoSchedules(pool, seedEnabled);
await syncDemoConcurrencyPolicies(pool);
await syncDemoRateLimitPolicies(pool);
await syncDemoBudgets(pool);
demoLogger.info(
  "workhorse.demo.schedules_synchronized",
  "Synchronized recurring demo schedules for worker-owned execution",
);
demoLogger.info(
  "workhorse.demo.rate_limit_policies_synchronized",
  "Synchronized demo start-rate policies",
);
demoLogger.info(
  "workhorse.demo.concurrency_policies_synchronized",
  "Synchronized fleet-wide demo concurrency policies",
);

// Development compiles the dashboard from source in this process. Production serves the packaged
// bundle. Both render the page through the same host, so only module delivery differs.
//
// The dev server comes from the dashboard facade, a development dependency, and brings Vite and the
// React UI libraries with it. Importing it only here keeps all of that out of the production image,
// which serves the prebuilt bundle from @stablemates/workhorse-dashboard-server.
const dashboardDev =
  mode === "development"
    ? await (await import("@stablemates/workhorse-dashboard/dev")).createDashboardDevServer()
    : undefined;

// Optional dashboard authentication. When both credentials are configured, the demo serves the
// packaged single-administrator login instead of its default open access.
const adminUsername = process.env.WORKHORSE_DEMO_ADMIN_USERNAME;
const adminPasswordHash = process.env.WORKHORSE_DEMO_ADMIN_PASSWORD_HASH;
if ((adminUsername === undefined) !== (adminPasswordHash === undefined)) {
  throw new Error(
    "WORKHORSE_DEMO_ADMIN_USERNAME and WORKHORSE_DEMO_ADMIN_PASSWORD_HASH must be set together",
  );
}

const { app } = createDemoApplication(database, {
  dev: dashboardDev,
  environment,
  operator: createLocalOperator(database),
  publicOrigin: process.env.WORKHORSE_DEMO_PUBLIC_ORIGIN,
  // The image build bakes this in from its source checkout, which the build context omits. An
  // image built without it leaves the value empty and shows the version alone.
  ...(process.env.WORKHORSE_REVISION ? { workhorseRevision: process.env.WORKHORSE_REVISION } : {}),
  queueController: localOperatorControllers.queueController,
  scheduleController: createLocalScheduleController(database),
  ...(adminUsername && adminPasswordHash
    ? { singleAdmin: { username: adminUsername, passwordHash: adminPasswordHash } }
    : {}),
  stagingDatabase,
  // Workspace switcher labels: which database host and name back each workspace.
  ...(databaseHostLabel ? { databaseHost: databaseHostLabel } : {}),
  ...(databaseNameLabel ? { databaseName: databaseNameLabel } : {}),
  ...(stagingDatabaseHostLabel ? { stagingDatabaseHost: stagingDatabaseHostLabel } : {}),
  ...(stagingDatabaseNameLabel ? { stagingDatabaseName: stagingDatabaseNameLabel } : {}),
});
const metricsObserver = startDemoMetricsObserver(pool);
const seed = await seedDemoData(database, seedEnabled);
if (seedEnabled) {
  demoLogger.info(
    seed.seeded ? "workhorse.demo.seeded" : "workhorse.demo.seed_reused",
    seed.seeded ? "Seeded demo data" : "Live showcase and historical demo data already exist",
    {
      "workhorse.demo.live_task_count": seed.taskIds.length,
      "workhorse.demo.historical_task_count": seed.historicalTaskCount,
    },
  );
  if (stagingDatabase) {
    const stagingSeed = await seedStagingData(stagingDatabase);
    demoLogger.info(
      stagingSeed.seeded ? "workhorse.demo.staging_seeded" : "workhorse.demo.staging_seed_reused",
      stagingSeed.seeded
        ? "Seeded staging workspace data"
        : "Staging workspace data already exists",
    );
  }
}
const server = createServer(
  createDemoRequestListener({
    fetch: app.fetch,
    dev: dashboardDev?.middlewares,
    rateLimiter: new DemoOperatorRateLimiter(),
    mutationGuard: new DemoOperatorMutationGuard(),
  }),
);
server.requestTimeout = DEMO_REQUEST_TIMEOUT_MS;
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, () => {
    server.removeListener("error", reject);
    resolve();
  });
});
const address = server.address();
if (!address || typeof address === "string") throw new Error("Demo server did not bind a TCP port");
demoLogger.info("workhorse.demo.listening", "Workhorse demo server listening", {
  "server.address": process.env.PORTLESS_URL ?? `http://localhost:${address.port}`,
  "server.port": address.port,
});
demoLogger.info("workhorse.demo.worker_topology", "Workers run in dedicated language processes", {
  "workhorse.demo.worker_topology": "typescript_python_go",
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  demoLogger.info("workhorse.demo.shutdown_started", "Demo shutdown started", {
    "process.signal": signal,
  });
  metricsObserver?.stop();
  clearInterval(auditRetentionTimer);
  clearInterval(operatorReconcileTimer);
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await Promise.all([pool.end(), stagingPool?.end(), dashboardDev?.close()]);
  demoLogger.info("workhorse.demo.shutdown_completed", "Demo shutdown completed");
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
