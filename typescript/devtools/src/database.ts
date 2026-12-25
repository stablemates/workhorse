import { Pool, type PoolClient } from "pg";
import { parseProfile, permitsScope, type InspectionProfile } from "./profile.js";

const identity = `
  SELECT (
    SELECT substring(setting FROM length('workhorse.devtools_owners=') + 1)
      FROM unnest(settings.setconfig) setting
     WHERE starts_with(setting, 'workhorse.devtools_owners=')
  ) AS owners
  FROM pg_database db
  JOIN pg_db_role_setting settings ON settings.setdatabase = db.oid AND settings.setrole = 0
  JOIN pg_roles reader ON reader.rolname = session_user
  WHERE current_database() = $1 AND db.datname = $1 AND db.oid = $2
    AND current_user = session_user AND session_user = $3
    AND current_setting('port')::int = $4
    AND CASE WHEN starts_with($5, '/') THEN inet_server_addr() IS NULL
             ELSE host(inet_server_addr()) = $5 END
    AND ('workhorse.devtools_id=' || $6) = ANY(settings.setconfig)
    AND NOT (reader.rolsuper OR reader.rolcreaterole OR reader.rolcreatedb
             OR reader.rolreplication OR reader.rolbypassrls)
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = reader.oid)
    AND db.datdba <> reader.oid AND NOT has_database_privilege(db.oid, 'CREATE')
    AND NOT has_schema_privilege('workhorse', 'CREATE')
    AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = 'workhorse' AND nspowner = reader.oid)
    AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'workhorse'::regnamespace AND proowner = reader.oid)
    AND NOT EXISTS (
      SELECT FROM pg_class relation WHERE relnamespace = 'workhorse'::regnamespace
        AND CASE WHEN relkind = 'S' THEN has_sequence_privilege(relation.oid, 'USAGE,UPDATE')
                 WHEN relkind IN ('r','p','v','m','f') THEN
                   relowner = reader.oid OR has_table_privilege(relation.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
                   OR has_any_column_privilege(relation.oid, 'INSERT,UPDATE,REFERENCES')
                   OR EXISTS (SELECT FROM aclexplode(relation.relacl) acl
                               WHERE acl.grantee IN (0, reader.oid) AND acl.privilege_type = 'MAINTAIN')
                 ELSE false END
    )`;

export const compatibility = `
  SELECT ARRAY(SELECT version FROM workhorse.schema_version) IN (ARRAY[139], ARRAY[143], ARRAY[144], ARRAY[145], ARRAY[146], ARRAY[147], ARRAY[148])
     AND ARRAY(SELECT version FROM workhorse.protocol_version) = ARRAY[5] AS supported`;

export function inspectionDatabase(input: InspectionProfile) {
  const profile = parseProfile(input);
  const { host, port, database, user, password, oid, developmentId } = profile;
  const pool = new Pool({
    host,
    port,
    database,
    user,
    password,
    options: "-c search_path=pg_catalog -c default_transaction_read_only=on -c timezone=UTC",
    application_name: "workhorse-devtools",
    max: 2,
    connectionTimeoutMillis: 3000,
    statement_timeout: 3000,
    idle_in_transaction_session_timeout: 5000,
  });
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= pool.end());
  }
  pool.on("error", () => undefined);

  async function read<Result>(query: (client: PoolClient, queues: string[]) => Promise<Result>) {
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const { rows } = await client.query<{ owners: string }>(identity, [
        database,
        oid,
        user,
        profile.container?.port ?? port,
        profile.container?.address ?? host,
        developmentId,
      ]);
      if (rows.length !== 1 || !permitsScope(JSON.parse(rows[0]!.owners), profile)) {
        throw new Error();
      }
      const check = await client.query<{ supported: boolean }>(compatibility);
      if (!check.rows[0]?.supported) throw new Error();
      const result = await query(client, profile.queues);
      await client.query("COMMIT");
      client.release();
      return result;
    } catch {
      client?.release(true);
      throw new Error("DevTools cannot read this local database");
    }
  }

  return { read, close };
}
