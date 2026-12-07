/**
 * The text that the schema runner writes, as templates.
 *
 * `installSchema`, `migrateSchema`, and `workhorse schema install|migrate` fill these templates,
 * and `sql/schema-plan.json` carries the same templates to the schema runners of the other SDKs.
 * Thus each runner writes the same sentence for the same outcome (ADR 0128). A template names each
 * value it needs as `{name}`.
 */
export const SCHEMA_MESSAGES = {
  planFormatUnsupported:
    "Workhorse schema plan format {formatVersion} is not supported. This runner reads format {supportedFormatVersion}.",
  unsupportedPostgres:
    "Workhorse requires PostgreSQL {minimumPostgresMajor} or newer. This server reports {serverVersion}.",
  installUnversioned: "refusing to install into an unversioned existing workhorse schema",
  installNotClean:
    "refusing to treat an existing non-v{currentVersion} or mixed workhorse schema as a clean installation",
  installed: "Installed Workhorse schema v{currentVersion}.",
  migrateNotInstalled: "Workhorse schema is not installed. Run installSchema for a fresh database.",
  migrateVersionUnreadable: "Unable to read the Workhorse schema version before migration.",
  migrateVersionAmbiguous:
    "Workhorse schema_version must contain exactly one version before migration",
  belowBaseline:
    "Workhorse schema version {installedVersion} predates the supported migration baseline {baselineVersion}",
  belowBaselineRoute:
    ". Workhorse {lastReleaseBelowBaseline} is the last release that migrates a schema this old: migrate to the baseline with it, then upgrade to this release",
  newerThanRuntime:
    "Workhorse schema version {installedVersion} is newer than runtime version {currentVersion}",
  noStepStarts: "No Workhorse schema migration starts at version {version}",
  stepRolledBack: "Workhorse migration {file} failed and was rolled back",
  stepFailedPartWay:
    "Workhorse migration {file} failed part-way and rolled nothing back; the schema is still at its starting version and the body reruns from the beginning",
  stepLockTimeout:
    " because it waited longer than {lockTimeoutMs}ms for a lock. Another transaction holds the table; end it and rerun the migration",
  stepFinishedShort:
    "Workhorse migration {file} finished at version {finishedVersion} instead of {toVersion}",
  alreadyCurrent: "Workhorse schema v{currentVersion} is already current.",
  migrated: "Migrated Workhorse schema v{beforeVersion} to v{finishedVersion}.",
  migratedThenStopped:
    "Migrated Workhorse schema v{beforeVersion} to v{finishedVersion}. {contractStop}",
  stoppedWithoutStep: "Workhorse schema v{finishedVersion} applied no step. {contractStop}",
  contractStop:
    'Stopped before {file}: a contract step retires SQL protocol {retiringProtocols}; run "workhorse schema contract" when the fleet has moved.',
} as const;

type SchemaMessageValue = string | number | null;

/**
 * Put the values into a template. A placeholder with no value is a defect in the caller, so it
 * throws rather than writing `{name}` to an operator.
 */
export function formatSchemaMessage(
  template: string,
  values: Readonly<Record<string, SchemaMessageValue>>,
): string {
  return template.replaceAll(/\{(\w+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(values, name)) {
      throw new Error(`Schema message placeholder ${placeholder} has no value`);
    }
    return String(values[name]);
  });
}

/** The protocol versions a contract step retires, as the stop report lists them. */
function formatRetiringProtocols(versions: readonly number[]): string {
  return versions.map((version) => `v${version}`).join(", ");
}

/** The sentence a migration run gives when it stops before a contract step. */
export function formatContractStop(step: {
  readonly file: string;
  readonly retiresProtocolVersions?: readonly number[];
}): string {
  return formatSchemaMessage(SCHEMA_MESSAGES.contractStop, {
    file: step.file,
    retiringProtocols: formatRetiringProtocols(step.retiresProtocolVersions ?? []),
  });
}

/**
 * The line `workhorse schema migrate` writes after a run that did not fail.
 *
 * `beforeVersion` is the version that the run itself read before its first step. A run that stops
 * before a contract step says so, and a run that changed nothing says that the schema is current.
 */
export function describeSchemaMigrateReport(run: {
  readonly beforeVersion: number;
  readonly finishedVersion: number;
  readonly currentVersion: number;
  readonly contractStop: {
    readonly file: string;
    readonly retiresProtocolVersions?: readonly number[];
  } | null;
}): string {
  const values = {
    beforeVersion: run.beforeVersion,
    finishedVersion: run.finishedVersion,
    currentVersion: run.currentVersion,
  };
  if (run.contractStop !== null) {
    return formatSchemaMessage(
      run.beforeVersion === run.finishedVersion
        ? SCHEMA_MESSAGES.stoppedWithoutStep
        : SCHEMA_MESSAGES.migratedThenStopped,
      { ...values, contractStop: formatContractStop(run.contractStop) },
    );
  }
  return formatSchemaMessage(
    run.beforeVersion === run.currentVersion
      ? SCHEMA_MESSAGES.alreadyCurrent
      : SCHEMA_MESSAGES.migrated,
    values,
  );
}
