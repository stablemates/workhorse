-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task
  DROP CONSTRAINT task_priority_check,
  ADD CONSTRAINT task_priority_check CHECK (priority BETWEEN -100 AND 100) NOT VALID;

ALTER TABLE workhorse.task_runtime
  DROP CONSTRAINT task_runtime_priority_check,
  ADD CONSTRAINT task_runtime_priority_check CHECK (priority BETWEEN -100 AND 100) NOT VALID;

ALTER TABLE workhorse.fast_task_runtime
  DROP CONSTRAINT fast_task_runtime_priority_check,
  ADD CONSTRAINT fast_task_runtime_priority_check CHECK (priority BETWEEN -100 AND 100) NOT VALID;

ALTER TABLE workhorse.schedule_definition
  DROP CONSTRAINT schedule_definition_priority_check,
  ADD CONSTRAINT schedule_definition_priority_check CHECK (priority BETWEEN -100 AND 100) NOT VALID;
