-- workhorse-migration: {"kind":"additive"}

-- Validate the check constraint of queue_control.default_retry_policy (ADR 0130).
--
-- Migration 0111 adds the constraint NOT VALID, so that step does not scan queue_control while it
-- holds ACCESS EXCLUSIVE. This step validates the constraint alone. VALIDATE CONSTRAINT takes
-- SHARE UPDATE EXCLUSIVE, so reads and writes of queue_control continue while it scans the table.
-- A clean installation creates the same validated constraint.
--
-- The step changes no function and rewrites no row. Each row already satisfies the constraint,
-- because the column is NULL in each row that existed before migration 0111, and the constraint
-- checks each row that a write changed after it.

ALTER TABLE workhorse.queue_control VALIDATE CONSTRAINT queue_control_default_retry_policy_normalized;
