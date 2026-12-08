# ADR 0129: Recommend adaptive Django enqueue and support Django 5.2 for the enqueue helpers

- **Status:** Accepted
- **Date:** 2026-12-07
- **Amends:** [ADR 0087](0087-bounded-django-tasks-backend.md): the atomic requirement of the
  recipe and of the backend, and the Django version range of the `django` extra
- **Related:** [ADR 0054](0054-define-what-1-0-0-promises.md)

## Context

ADR 0087 made one guard for Django: `enqueue_in_atomic()` raises `TransactionManagementError`
outside `transaction.atomic(using=alias)`. `WorkhorseTaskBackend.enqueue()` uses the same guard.
Thus a view, a management command, or a signal handler that has no business write must open an
atomic block only to enqueue a task. If it does not, the call fails.

ADR 0087 also limited the `django` extra to Django 6.1. `workhorse.django` imported `django.tasks`
when it loaded, and `django.tasks` is not in Django 5.2. Django 5.2 is the current long-term support
release, with security fixes until April 2028. The enqueue helper uses no API that Django 5.2 does
not have, but a Django 5.2 project could not import it.

## Decision

### Add an adaptive helper and recommend it

`workhorse.django.enqueue(task_type, payload, *, using="default", options=None)` returns an
`EnqueueResult`.

- Inside `transaction.atomic(using=alias)`, it does the same checks and the same enqueue as
  `enqueue_in_atomic()`. The task commits or rolls back with the atomic block.
- Outside an atomic block, it calls `ensure_connection()` and enqueues on the connection of the
  alias in autocommit. The task commits at once.
- If the caller turned off autocommit without an atomic block, it raises
  `TransactionManagementError`. The caller then owns a transaction that Django does not manage, and
  the helper cannot say when the task commits.

The two helpers share the cache of the compatibility answer for each connection.

The documentation recommends `enqueue()`. One call is correct in both places, and the business
write still decides the outcome when the call is inside an atomic block.

### Keep the strict helper and the strict backend default

`enqueue_in_atomic()` does not change. It is part of the governed Python surface (ADR 0054). It is
also the correct call when a task must never commit without its business write. With `enqueue()`, a
call that is outside the atomic block by mistake commits the task alone. An atomic block on a
different alias does not stop that. `enqueue_in_atomic()` makes the same mistake an error.

`WorkhorseTaskBackend` gets the `REQUIRE_ATOMIC` option. The default is `True`, and then
`.enqueue()` uses `enqueue_in_atomic()` as before. With `False`, `.enqueue()` uses `enqueue()`. A
different default would change the behaviour of a deployed configuration in a minor release: a call
that raised would then commit. ADR 0054 does not permit that.

### Support Django 5.2 for the enqueue helpers

The `django` extra allows `django>=5.2.8,<6.2`.

- The floor is 5.2.8, because it is the first 5.2 release that supports Python 3.14. Workhorse
  supports Python 3.12 to 3.14.
- The upper bound stays below 6.2, so a Django minor release that CI has not tested does not
  install.
- Django 6.0 is in the range, because the helpers use only APIs that are in 5.2 and in 6.1. CI
  tests 6.0 too.

`workhorse.django` imports `django.tasks` only when a caller gets `WorkhorseTaskBackend`. The
backend stays on Django 6.1. With an earlier Django, getting the backend raises
`ImproperlyConfigured`, and the message gives the installed version.

`uv.lock` keeps Django 6.1 for the main Python suite. The Python CI lane also runs the enqueue tests
with Django 5.2 and with Django 6.0 in place of the locked release (`pnpm python:test:django-5.2`
and `pnpm python:test:django-6.0`).

## Consequences

A caller can enqueue from code that has no transaction, without a second connection or an explicit
`Queue`. The cost is a second way to call. A reader must know that `enqueue()` commits at once
outside an atomic block, so the documentation states this first.

A project on Django 5.2 can install the extra and use the two helpers. It cannot use the Django Tasks
backend until it moves to Django 6.1.

The CI tests of Django 5.2 and Django 6.0 each pin one patch release in `package.json`. Dependabot
does not update these pins.
