-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task_child VALIDATE CONSTRAINT task_child_join_shape;
