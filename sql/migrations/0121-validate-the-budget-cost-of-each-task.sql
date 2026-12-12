-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task VALIDATE CONSTRAINT task_budget_cost_check;
ALTER TABLE workhorse.task_runtime VALIDATE CONSTRAINT task_runtime_budget_cost_check;
