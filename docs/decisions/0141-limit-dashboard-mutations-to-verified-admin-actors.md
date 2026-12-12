# ADR 0141: Limit dashboard mutations to verified admin actors

- **Status:** Accepted
- **Date:** 2026-12-13
- **Amends:** [ADR 0022](0022-built-in-dashboard-authentication.md) for embedded hosts only
- **Related:** [ADR 0029](0029-embeddable-dashboard-backends.md),
  [ADR 0032](0032-keep-single-admin-authentication-process-local.md),
  [ADR 0069](0069-isolate-tenants-by-database-and-carry-tenant-identity-as-task-metadata.md)

## Context

Two operators use the same embedded dashboard. One must inspect tasks. Only the other can cancel
them. The host can already verify each operator, but a writable mount gives both the same controls.
Hiding the controls does not stop a direct RPC request.

## Decision

The maintainer requested two fixed roles for embedded dashboards. This decision removes only
those roles from the premium capability in ADR 0022. Its rule about narrower permissions still
applies to the standalone service and to permissions beyond these two roles.

Let the host name the verified actors that have the admin role. Without this list, keep the
existing access rules. With the list, check each request after the host authorizes it. Only an
exact match on a principal actor gives admin access. Each host copies the list at construction.
Reject the configuration if an entry is not a string or has no character above U+0020.
Do not trim, normalize or change case. An invalid principal cannot grant admin access.
Every other authorized operator has read-only access. An empty list gives no admin access.
A bare allow has no verified actor. TypeScript rejects the list with `singleAdmin`.

The role can only reduce access. An admin still needs a writable host and workspace, an available
action and a same-origin request. Use the same effective access for built-in read results and the
server check before dispatch. The contract must classify each procedure as a read or a mutation.
With roles on, neither role can call a procedure outside the contract. A host replacement must
keep the classification of the procedure it replaces. A read must not change state.

The embedding application must supply stable, distinct actor names from its own authentication
system. Never use an audit default, `audit.actor`, `requestedBy` or a browser claim to grant access.
`requestedBy` records audit information only. Keep the standalone login and its process-local
sessions unchanged. This decision adds no accounts or single sign-on.

## Consequences

Both roles can read the same data, including task values. A role does not isolate tenants or
filter rows. Use separate databases for isolation. The check protects dashboard requests only.
It does not restrict a direct database connection, a CLI command or an SDK call. Controls without
a capability flag can remain visible. A host that replaces a read supplies its own flags and
does not receive the role. Neither a flag nor a visible control grants permission to mutate.
