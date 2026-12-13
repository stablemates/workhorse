-- workhorse-migration: {"kind":"additive"}

LOCK TABLE workhorse.task, workhorse.task_runtime, workhorse.fast_task_runtime IN ACCESS EXCLUSIVE MODE;

ALTER TABLE workhorse.task
  ADD COLUMN handler_version text COLLATE "C",
  ADD CONSTRAINT task_handler_version_check CHECK (handler_version IS NULL OR octet_length(handler_version) BETWEEN 1 AND 256) NOT VALID;

ALTER TABLE workhorse.task_runtime
  ADD COLUMN handler_route text[] COLLATE "C",
  ADD COLUMN claimed_handler_version text COLLATE "C",
  ADD CONSTRAINT task_runtime_handler_route_check CHECK (
    claimed_handler_version IS NULL AND (handler_route IS NULL OR (
      array_ndims(handler_route) = 1 AND array_lower(handler_route, 1) = 1
      AND cardinality(handler_route) = 2 AND handler_route[1] IS NOT NULL
      AND handler_route[2] IS NOT NULL AND octet_length(handler_route[1]) BETWEEN 1 AND 256
      AND octet_length(handler_route[2]) BETWEEN 1 AND 256
    ))
  ) NOT VALID;

ALTER TABLE workhorse.fast_task_runtime
  ADD COLUMN handler_route text[] COLLATE "C",
  ADD COLUMN claimed_handler_version text COLLATE "C",
  ADD CONSTRAINT fast_task_runtime_handler_route_check CHECK (
    claimed_handler_version IS NULL AND (handler_route IS NULL OR (
      array_ndims(handler_route) = 1 AND array_lower(handler_route, 1) = 1
      AND cardinality(handler_route) = 2 AND handler_route[1] IS NOT NULL
      AND handler_route[2] IS NOT NULL AND octet_length(handler_route[1]) BETWEEN 1 AND 256
      AND octet_length(handler_route[2]) BETWEEN 1 AND 256
    ))
  ) NOT VALID;
