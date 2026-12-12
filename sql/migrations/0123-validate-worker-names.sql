-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.worker_registry VALIDATE CONSTRAINT worker_registry_worker_name_check;
