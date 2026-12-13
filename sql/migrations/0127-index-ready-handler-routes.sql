-- workhorse-migration: {"kind":"additive","execution":"nontransactional"}

ALTER TABLE workhorse.task VALIDATE CONSTRAINT task_handler_version_check;
ALTER TABLE workhorse.task_runtime VALIDATE CONSTRAINT task_runtime_handler_route_check;
ALTER TABLE workhorse.fast_task_runtime VALIDATE CONSTRAINT fast_task_runtime_handler_route_check;

DO $$
DECLARE
  v_index text;
BEGIN
  FOREACH v_index IN ARRAY ARRAY[
    'workhorse.task_runtime_unversioned_ready_idx',
    'workhorse.task_runtime_versioned_ready_idx',
    'workhorse.task_runtime_handler_backlog_idx',
    'workhorse.fast_task_runtime_unversioned_ready_idx',
    'workhorse.fast_task_runtime_versioned_ready_idx',
    'workhorse.fast_task_runtime_handler_backlog_idx'
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_index entry WHERE entry.indexrelid = to_regclass(v_index)
        AND NOT (entry.indisvalid AND entry.indisready)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
        MESSAGE = format('%s is invalid. Run DROP INDEX CONCURRENTLY IF EXISTS %s, then run the migration again.',
                         v_index, v_index);
    END IF;
  END LOOP;
END;
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS task_runtime_unversioned_ready_idx
  ON workhorse.task_runtime (queue_name, priority DESC, sequence, task_id)
  WHERE state = 'ready' AND handler_route IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS task_runtime_versioned_ready_idx
  ON workhorse.task_runtime (queue_name, handler_route, priority DESC, sequence, task_id)
  WHERE state = 'ready' AND handler_route IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS fast_task_runtime_unversioned_ready_idx
  ON workhorse.fast_task_runtime (queue_name, priority DESC, run_at, sequence)
  WHERE state = 'ready' AND handler_route IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS fast_task_runtime_versioned_ready_idx
  ON workhorse.fast_task_runtime (queue_name, handler_route, priority DESC, run_at, sequence)
  WHERE state = 'ready' AND handler_route IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS task_runtime_handler_backlog_idx
  ON workhorse.task_runtime (queue_name, task_id) WHERE handler_route IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS fast_task_runtime_handler_backlog_idx
  ON workhorse.fast_task_runtime (queue_name, task_id) WHERE handler_route IS NOT NULL;

DO $$
DECLARE
  v_index text;
BEGIN
  FOREACH v_index IN ARRAY ARRAY[
    'workhorse.task_runtime_unversioned_ready_idx',
    'workhorse.task_runtime_versioned_ready_idx',
    'workhorse.task_runtime_handler_backlog_idx',
    'workhorse.fast_task_runtime_unversioned_ready_idx',
    'workhorse.fast_task_runtime_versioned_ready_idx',
    'workhorse.fast_task_runtime_handler_backlog_idx'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index entry WHERE entry.indexrelid = to_regclass(v_index)
        AND (entry.indisvalid AND entry.indisready)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
        MESSAGE = format('%s is missing or invalid. Run DROP INDEX CONCURRENTLY IF EXISTS %s, then run the migration again.',
                         v_index, v_index);
    END IF;
  END LOOP;
END;
$$;
