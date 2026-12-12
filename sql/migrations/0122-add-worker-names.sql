-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.worker_registry
  ADD COLUMN IF NOT EXISTS worker_name text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'workhorse.worker_registry'::regclass
       AND conname = 'worker_registry_worker_name_check'
  ) THEN
    ALTER TABLE workhorse.worker_registry
      ADD CONSTRAINT worker_registry_worker_name_check
      CHECK (worker_name IS NULL OR octet_length(worker_name) BETWEEN 1 AND 256) NOT VALID;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.register_worker_v2(
  p_worker_id text,
  p_instance_id uuid,
  p_hostname text,
  p_pid integer,
  p_queue_names text[],
  p_schedule_namespaces text[],
  p_concurrency integer,
  p_lease_ms integer,
  p_heartbeat_ms integer,
  p_poll_ms integer,
  p_maintenance_interval_ms integer,
  p_maintenance_routine_poll_ms integer,
  p_registry_interval_ms integer,
  p_active_slots integer,
  p_draining boolean,
  p_client_protocol_version integer,
  p_sdk_language text,
  p_sdk_version text,
  p_worker_name text
)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_paused boolean;
  v_tombstone workhorse.worker_pause_tombstone%ROWTYPE;
BEGIN
  IF octet_length(p_worker_name) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'worker name must contain 1 to 256 UTF-8 bytes';
  END IF;
  IF p_worker_id IS NULL OR p_worker_id = '' THEN
    RAISE EXCEPTION 'worker_id must not be empty';
  END IF;
  IF p_instance_id IS NULL THEN
    RAISE EXCEPTION 'instance_id must not be null';
  END IF;
  IF p_queue_names IS NULL OR cardinality(p_queue_names) = 0
     OR EXISTS (SELECT 1 FROM unnest(p_queue_names) queue_name WHERE queue_name IS NULL OR queue_name = '')
     OR cardinality(p_queue_names) <> (SELECT count(DISTINCT queue_name) FROM unnest(p_queue_names) queue_name) THEN
    RAISE EXCEPTION 'queue_names must contain distinct non-empty names';
  END IF;
  -- Each queue name of a worker, the first and the others, has the limit of an enqueue (ADR 0133).
  IF EXISTS (SELECT 1 FROM unnest(p_queue_names) queue_name WHERE octet_length(queue_name) > 256) THEN
    RAISE EXCEPTION 'queue name must contain at most 256 UTF-8 bytes';
  END IF;
  IF p_schedule_namespaces IS NULL
     OR EXISTS (
       SELECT 1 FROM unnest(p_schedule_namespaces) namespace
        WHERE namespace IS NULL OR namespace = ''
     )
     OR cardinality(p_schedule_namespaces) <>
       (SELECT count(DISTINCT namespace) FROM unnest(p_schedule_namespaces) namespace) THEN
    RAISE EXCEPTION 'schedule_namespaces must contain distinct non-empty names';
  END IF;
  IF p_hostname IS NULL OR p_hostname = '' THEN
    RAISE EXCEPTION 'hostname must not be empty';
  END IF;
  IF p_pid IS NULL OR p_pid <= 0 THEN
    RAISE EXCEPTION 'pid must be positive';
  END IF;
  -- A worker that reports nothing is expected and registers unchanged. A worker that reports a
  -- value has to mean it, because an operator reads these to decide whether to drop a protocol.
  IF p_client_protocol_version IS NOT NULL AND p_client_protocol_version < 1 THEN
    RAISE EXCEPTION 'client_protocol_version must be positive when supplied';
  END IF;
  IF p_sdk_language IS NOT NULL AND (p_sdk_language = '' OR char_length(p_sdk_language) > 40) THEN
    RAISE EXCEPTION 'sdk_language must be 1 to 40 characters when supplied';
  END IF;
  IF p_sdk_version IS NOT NULL AND (p_sdk_version = '' OR char_length(p_sdk_version) > 64) THEN
    RAISE EXCEPTION 'sdk_version must be 1 to 64 characters when supplied';
  END IF;

  -- Registration, resume, deregistration, and pruning of one worker ID run one at a time. Without
  -- this lock, a resume could miss the uncommitted row of a registration that restores a kept
  -- pause, and the worker would stay paused after the resume.
  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:worker-registry:' || p_worker_id, 0));

  INSERT INTO workhorse.worker_registry AS registry
    (worker_id, instance_id, hostname, pid, queue_names, schedule_namespaces, queue_name,
     concurrency, lease_ms, heartbeat_ms,
     poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
     active_slots, draining, client_protocol_version, sdk_language, sdk_version, worker_name)
  VALUES (p_worker_id, p_instance_id, p_hostname, p_pid, p_queue_names, p_schedule_namespaces,
          p_queue_names[1], p_concurrency,
          p_lease_ms, p_heartbeat_ms, p_poll_ms, p_maintenance_interval_ms,
          p_maintenance_routine_poll_ms, p_registry_interval_ms,
          COALESCE(p_active_slots, 0), COALESCE(p_draining, false),
          p_client_protocol_version, p_sdk_language, p_sdk_version, p_worker_name)
  ON CONFLICT (worker_id) DO UPDATE
    SET instance_id = EXCLUDED.instance_id,
        worker_name = EXCLUDED.worker_name,
        hostname = EXCLUDED.hostname,
        pid = EXCLUDED.pid,
        queue_names = EXCLUDED.queue_names,
        schedule_namespaces = EXCLUDED.schedule_namespaces,
        queue_name = EXCLUDED.queue_name,
        concurrency = EXCLUDED.concurrency,
        lease_ms = EXCLUDED.lease_ms,
        heartbeat_ms = EXCLUDED.heartbeat_ms,
        poll_ms = EXCLUDED.poll_ms,
        maintenance_interval_ms = EXCLUDED.maintenance_interval_ms,
        maintenance_routine_poll_ms = EXCLUDED.maintenance_routine_poll_ms,
        registry_interval_ms = EXCLUDED.registry_interval_ms,
        active_slots = EXCLUDED.active_slots,
        draining = EXCLUDED.draining,
        -- Overwritten rather than merged, so a downgraded worker stops claiming the build it no
        -- longer runs. What this refresh reported is the whole truth about this process.
        client_protocol_version = EXCLUDED.client_protocol_version,
        sdk_language = EXCLUDED.sdk_language,
        sdk_version = EXCLUDED.sdk_version,
        last_heartbeat_at = clock_timestamp(),
        -- A new incarnation of this worker id is a different process, so it starts running and
        -- inherits no operator decision made about the process it replaced.
        started_at = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.started_at
          ELSE clock_timestamp()
        END,
        paused = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused
          ELSE false
        END,
        paused_by = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused_by
          ELSE NULL
        END,
        paused_reason = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused_reason
          ELSE NULL
        END,
        paused_request_id_preview = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused_request_id_preview
          ELSE NULL
        END,
        paused_request_id_digest = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused_request_id_digest
          ELSE NULL
        END,
        paused_request_id_length = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused_request_id_length
          ELSE NULL
        END,
        paused_at = CASE
          WHEN registry.instance_id = EXCLUDED.instance_id THEN registry.paused_at
          ELSE NULL
        END
  RETURNING registry.paused INTO v_paused;

  -- Maintenance can prune the row of a live instance that missed its refreshes. A kept pause of
  -- this instance comes back with the new row. A kept pause of another instance ends, because a
  -- new instance starts running. This statement runs after the upsert, so it also sees a kept
  -- pause that a concurrent prune committed while the upsert waited for the row lock.
  DELETE FROM workhorse.worker_pause_tombstone tombstone
   WHERE tombstone.worker_id = p_worker_id
  RETURNING tombstone.* INTO v_tombstone;
  IF FOUND AND v_tombstone.instance_id = p_instance_id
     AND v_tombstone.expires_at > clock_timestamp() THEN
    UPDATE workhorse.worker_registry registry
       SET paused = true,
           paused_by = v_tombstone.paused_by,
           paused_reason = v_tombstone.paused_reason,
           paused_request_id_preview = v_tombstone.paused_request_id_preview,
           paused_request_id_digest = v_tombstone.paused_request_id_digest,
           paused_request_id_length = v_tombstone.paused_request_id_length,
           paused_at = v_tombstone.paused_at
     WHERE registry.worker_id = p_worker_id
       AND registry.instance_id = p_instance_id;
    v_paused := true;
  END IF;

  RETURN v_paused;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.register_worker_v1(
  p_worker_id text,
  p_instance_id uuid,
  p_hostname text,
  p_pid integer,
  p_queue_names text[],
  p_schedule_namespaces text[],
  p_concurrency integer,
  p_lease_ms integer,
  p_heartbeat_ms integer,
  p_poll_ms integer,
  p_maintenance_interval_ms integer,
  p_maintenance_routine_poll_ms integer,
  p_registry_interval_ms integer,
  p_active_slots integer,
  p_draining boolean,
  p_client_protocol_version integer,
  p_sdk_language text,
  p_sdk_version text
)
RETURNS boolean
LANGUAGE sql
AS $$
  SELECT workhorse.register_worker_v2(
    p_worker_id, p_instance_id, p_hostname, p_pid, p_queue_names, p_schedule_namespaces,
    p_concurrency, p_lease_ms, p_heartbeat_ms, p_poll_ms, p_maintenance_interval_ms,
    p_maintenance_routine_poll_ms, p_registry_interval_ms, p_active_slots, p_draining,
    p_client_protocol_version, p_sdk_language, p_sdk_version, NULL
  );
$$;

CREATE OR REPLACE VIEW workhorse.dashboard_worker_registry_v1 AS
  SELECT worker_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms, poll_ms,
         maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms, active_slots,
         draining, paused, started_at, last_heartbeat_at, queue_names, schedule_namespaces,
         client_protocol_version, sdk_language, sdk_version, worker_name
    FROM workhorse.worker_registry;

CREATE OR REPLACE FUNCTION workhorse.dashboard_workers_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_captured_at timestamptz := clock_timestamp();
  v_since timestamptz := v_captured_at - interval '1 hour';
BEGIN
  RETURN (
    WITH configured_workers AS (
      SELECT jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p_input->'configuredWorkers') = 'array'
                    THEN p_input->'configuredWorkers' END
             ) AS id
    ), fleet AS (
      SELECT worker_id AS id FROM workhorse.dashboard_worker_registry_v1
      UNION SELECT id FROM configured_workers
    ), active AS (
      SELECT worker_id AS id, count(*)::integer AS active_tasks, max(acquired_at) AS last_seen_at
        FROM workhorse.dashboard_task_runtime_v1
       WHERE state = 'active' AND worker_id IN (SELECT id FROM fleet)
       GROUP BY worker_id
    ), recent_history AS (
      SELECT worker_id AS id, count(*)::integer AS completed_attempts,
             count(*) FILTER (WHERE outcome = 'failed')::integer AS failed_attempts,
             avg(extract(epoch FROM finished_at - claimed_at) * 1000)::double precision
               AS average_execution_ms,
             max(finished_at) AS last_seen_at
        FROM workhorse.dashboard_attempt_history_v1
       WHERE occurred_at >= v_since
         AND finished_at >= v_since
         AND worker_id IN (SELECT id FROM fleet)
       GROUP BY worker_id
    ), workers AS (
      SELECT fleet.id, registry.worker_name, registry.worker_id IS NOT NULL AS registered,
             registry.hostname, registry.pid, registry.queue_names, registry.schedule_namespaces,
             registry.concurrency,
             registry.active_slots, registry.draining, registry.paused, registry.started_at,
             registry.last_heartbeat_at, registry.sdk_language, registry.sdk_version,
             COALESCE(active.active_tasks, 0)::integer AS active_tasks,
             COALESCE(recent_history.completed_attempts, 0)::integer AS completed_attempts,
             COALESCE(recent_history.failed_attempts, 0)::integer AS failed_attempts,
             recent_history.average_execution_ms,
             GREATEST(active.last_seen_at, recent_history.last_seen_at,
                      registry.last_heartbeat_at) AS last_seen_at
        FROM fleet
        LEFT JOIN workhorse.dashboard_worker_registry_v1 registry
          ON registry.worker_id = fleet.id
        LEFT JOIN active ON active.id = fleet.id
        LEFT JOIN recent_history ON recent_history.id = fleet.id
    )
    SELECT jsonb_build_object(
      'capturedAt', workhorse.dashboard_iso_v1(v_captured_at),
      'canManageWorkers', COALESCE((p_input->>'canManageWorkers')::boolean, false),
      'workers', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', id, 'workerName', worker_name, 'queues', COALESCE(to_jsonb(queue_names), '[]'::jsonb),
          'scheduleNamespaces', COALESCE(to_jsonb(schedule_namespaces), '[]'::jsonb),
          'hostname', hostname, 'pid', pid, 'activeTasks', active_tasks,
          'concurrency', concurrency, 'activeSlots', active_slots,
          'draining', COALESCE(draining, false), 'completedAttempts', completed_attempts,
          'failedAttempts', failed_attempts, 'averageExecutionMs', average_execution_ms,
          'lastSeenAt', workhorse.dashboard_iso_v1(last_seen_at),
          'startedAt', workhorse.dashboard_iso_v1(started_at), 'registered', registered,
          'lastHeartbeatAt', workhorse.dashboard_iso_v1(last_heartbeat_at),
          'paused', COALESCE(paused, false),
          'sdkLanguage', sdk_language, 'sdkVersion', sdk_version
        ) ORDER BY id) FROM workers
      ), '[]'::jsonb))
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_settings_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE sql
SET jit = off
AS $$
  WITH maintenance AS (
    SELECT * FROM workhorse.get_maintenance_policy_v1()
  ), retention AS (
    SELECT * FROM workhorse.get_retention_policy_v1()
  ), provenance_fields AS (
    SELECT field.*
      FROM maintenance CROSS JOIN retention CROSS JOIN LATERAL (VALUES
        ('maintenance', 'timezone', 'timezone',
          to_jsonb(maintenance.application_timezone)),
        ('maintenance', 'partitionPreparationIntervalMs',
          'partition_preparation_interval_ms',
          to_jsonb(maintenance.application_partition_preparation_interval_ms)),
        ('maintenance', 'terminalCleanupIntervalMs', 'terminal_cleanup_interval_ms',
          to_jsonb(maintenance.application_terminal_cleanup_interval_ms)),
        ('maintenance', 'historyRetentionLocalTime', 'history_retention_local_time',
          to_jsonb(to_char(maintenance.application_history_retention_local_time, 'HH24:MI'))),
        ('maintenance', 'statisticsRollupIntervalMs', 'statistics_rollup_interval_ms',
          to_jsonb(maintenance.application_statistics_rollup_interval_ms)),
        ('maintenance', 'statisticsGroupLimit', 'statistics_group_limit',
          to_jsonb(maintenance.application_statistics_group_limit)),
        ('maintenance', 'statisticsRecomputeBuckets', 'statistics_recompute_buckets',
          to_jsonb(maintenance.application_statistics_recompute_buckets)),
        ('retention', 'taskIdentityRetentionDays', 'task_identity_retention_days',
          to_jsonb(retention.application_task_identity_retention_days)),
        ('retention', 'terminalOutcomeRetentionDays', 'terminal_outcome_retention_days',
          to_jsonb(retention.application_terminal_outcome_retention_days)),
        ('retention', 'taskEventRetentionDays', 'task_event_retention_days',
          to_jsonb(retention.application_task_event_retention_days)),
        ('retention', 'attemptHistoryRetentionDays', 'attempt_history_retention_days',
          to_jsonb(retention.application_attempt_history_retention_days)),
        ('retention', 'scheduleOccurrenceRetentionDays', 'schedule_occurrence_retention_days',
          to_jsonb(retention.application_schedule_occurrence_retention_days)),
        ('retention', 'statisticsRetentionDays', 'statistics_retention_days',
          to_jsonb(retention.application_statistics_retention_days)),
        ('retention', 'terminalTaskPruneLimit', 'terminal_task_prune_limit',
          to_jsonb(retention.application_terminal_task_prune_limit)),
        ('retention', 'historyPartitionsPerPass', 'history_partitions_per_pass',
          to_jsonb(retention.application_history_partitions_per_pass)),
        ('retention', 'defaultPartitionRowsPerPass', 'default_partition_rows_per_pass',
          to_jsonb(retention.application_default_partition_rows_per_pass)),
        ('retention', 'occurrenceRowsPerPass', 'occurrence_rows_per_pass',
          to_jsonb(retention.application_occurrence_rows_per_pass)),
        ('retention', 'statisticsRowsPerPass', 'statistics_rows_per_pass',
          to_jsonb(retention.application_statistics_rows_per_pass))
      ) field(policy, wire_name, column_name, application_default)
  ), field_sources AS (
    SELECT fields.*,
           CASE WHEN fields.column_name = ANY(
             CASE fields.policy WHEN 'maintenance' THEN maintenance.operator_overrides
                                ELSE retention.operator_overrides END
           ) THEN 'operator' ELSE 'application' END AS source,
           CASE fields.policy WHEN 'maintenance' THEN maintenance.operator_audit
                              ELSE retention.operator_audit END -> fields.column_name AS audit
      FROM provenance_fields fields CROSS JOIN maintenance CROSS JOIN retention
  ), provenance AS (
    -- An override entry describes an operator value and a revert entry an application value. An
    -- entry whose action does not match the source of the setting is not shown. `provenance` keeps
    -- its released shape, and `lastChanges` holds the shown entries.
    SELECT fields.policy, jsonb_object_agg(fields.wire_name, jsonb_build_object(
             'source', fields.source,
             'applicationDefault', fields.application_default
           )) AS document,
           COALESCE(jsonb_object_agg(fields.wire_name, jsonb_build_object(
             'action', fields.audit->>'action',
             'actor', fields.audit->>'actor',
             'reason', fields.audit->>'reason',
             'requestIdPreview', fields.audit->>'requestIdPreview',
             'requestIdDigest', fields.audit->>'requestIdDigest',
             'requestIdLength', (fields.audit->>'requestIdLength')::integer,
             'changedAt', workhorse.dashboard_iso_v1((fields.audit->>'changedAt')::timestamptz))
           ) FILTER (WHERE fields.audit->>'action' = CASE fields.source
             WHEN 'operator' THEN 'override' ELSE 'revert' END), '{}'::jsonb) AS last_changes
      FROM field_sources fields
     GROUP BY fields.policy
  ), maintenance_provenance AS (
    SELECT document, last_changes FROM provenance WHERE policy = 'maintenance'
  ), retention_provenance AS (
    SELECT document, last_changes FROM provenance WHERE policy = 'retention'
  ), health AS (
    SELECT COALESCE(p_input->'health', workhorse.queue_health_v1()) AS document
  ), enqueue_rate AS (
    SELECT COALESCE(sum(stat.enqueued), 0)::bigint AS tasks
      FROM workhorse.stat_buckets_v1(
        date_bin('1 minute', clock_timestamp(), timestamp '2000-01-01' AT TIME ZONE 'UTC')
          - interval '1 hour' + interval '1 minute',
        clock_timestamp()
      ) stat
  ), workers AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'id', worker_id, 'workerName', worker_name,
             'queue', queue_names[1],
             'queues', to_jsonb(queue_names),
             'concurrency', concurrency,
             'leaseMs', lease_ms,
             'heartbeatMs', heartbeat_ms,
             'pollMs', poll_ms,
             'maintenanceIntervalMs', maintenance_interval_ms,
             'maintenanceRoutinePollMs', maintenance_routine_poll_ms,
             'registryIntervalMs', registry_interval_ms,
             'lastSeenAt', workhorse.dashboard_iso_v1(last_heartbeat_at)
           ) ORDER BY worker_id), '[]'::jsonb) AS document
      FROM workhorse.dashboard_worker_registry_v1
     WHERE last_heartbeat_at >= clock_timestamp() - GREATEST(
       interval '30 seconds', registry_interval_ms * 3 * interval '1 millisecond'
     )
  )
  SELECT jsonb_build_object(
    'capturedAt', workhorse.dashboard_iso_v1(clock_timestamp()),
    'editable', COALESCE((p_input->>'writable')::boolean, false)
      AND COALESCE((p_input->>'settingsController')::boolean, false),
    'maintenance', jsonb_build_object(
      'timezone', maintenance.timezone,
      'partitionPreparationIntervalMs', maintenance.partition_preparation_interval_ms,
      'terminalCleanupIntervalMs', maintenance.terminal_cleanup_interval_ms,
      'historyRetentionLocalTime', to_char(maintenance.history_retention_local_time, 'HH24:MI'),
      'statisticsRollupIntervalMs', maintenance.statistics_rollup_interval_ms,
      'statisticsGroupLimit', maintenance.statistics_group_limit,
      'statisticsRecomputeBuckets', maintenance.statistics_recompute_buckets,
      'provenance', maintenance_provenance.document,
      'lastChanges', maintenance_provenance.last_changes,
      'updatedAt', workhorse.dashboard_iso_v1(maintenance.updated_at)
    ),
    'retention', jsonb_build_object(
      'taskIdentityRetentionDays', retention.task_identity_retention_days,
      'terminalOutcomeRetentionDays', retention.terminal_outcome_retention_days,
      'taskEventRetentionDays', retention.task_event_retention_days,
      'attemptHistoryRetentionDays', retention.attempt_history_retention_days,
      'scheduleOccurrenceRetentionDays', retention.schedule_occurrence_retention_days,
      'statisticsRetentionDays', retention.statistics_retention_days,
      'terminalTaskPruneLimit', retention.terminal_task_prune_limit,
      'historyPartitionsPerPass', retention.history_partitions_per_pass,
      'defaultPartitionRowsPerPass', retention.default_partition_rows_per_pass,
      'occurrenceRowsPerPass', retention.occurrence_rows_per_pass,
      'statisticsRowsPerPass', retention.statistics_rows_per_pass,
      'provenance', retention_provenance.document,
      'lastChanges', retention_provenance.last_changes,
      'updatedAt', workhorse.dashboard_iso_v1(retention.updated_at)
    ),
    'recommendationInputs', jsonb_build_object(
      'reasons', health.document->'status'->'reasons',
      'statistics', jsonb_build_object(
        'rolledUpThrough', workhorse.dashboard_iso_v1(
          (health.document->>'rolled_up_through')::timestamptz),
        'lagMs', (health.document->>'rollup_lag_ms')::numeric,
        'lastRunAt', workhorse.dashboard_iso_v1(
          (health.document->>'last_run_at')::timestamptz)
      ),
      'defaultHistoryRows', jsonb_build_object(
        'taskEvents', (health.document->>'default_event_rows')::integer,
        'attemptHistory', (health.document->>'default_attempt_rows')::integer
      ),
      'defaultHistoryRowsCapped', jsonb_build_object(
        'taskEvents', (health.document->>'default_event_rows_capped')::boolean,
        'attemptHistory', (health.document->>'default_attempt_rows_capped')::boolean
      ),
      'enqueueRate', jsonb_build_object('tasks', enqueue_rate.tasks, 'windowMs', 3600000)
    ),
    'workers', workers.document
  )
    FROM maintenance CROSS JOIN retention
    CROSS JOIN maintenance_provenance CROSS JOIN retention_provenance
    CROSS JOIN health CROSS JOIN enqueue_rate CROSS JOIN workers;
$$;
