# ADR: Separate Subagent Model Opt-In from Definition Pins

- Status: Accepted for implementation
- Date: 2026-09-13
- Related: D278, ADR 0062, ADR 0089, ADR 0237, E2E-166, issues #286, #386

## Context

Electron resolved definition pins and automatically selectable models into one
credential-bearing `subagentProviders` map, and treating every map key as a
`Task.model` selection both advertised private pins and bypassed main's
`availableForSubagents` check. A definition pin expresses one delegate's default, not
permission to select that model for any delegate.

## Decision

Add `subagentModelKeys: string[]` to the Electron-to-Sidecar launch payload and
runtime options, filled only from runnable bindings independently marked
`availableForSubagents`. `subagentProviders` keeps resolved definition bindings
so defaults still work. The credential-free keys are display/tool-schema hints,
not authorization. A definition's own primary/fallback pins cannot authorize
another definition's explicit override.

With `requireSubagentModelAuthorization: true`, Runtime freshly resolves every
other explicit override via `provider.resolveSubagentModel({ key, sessionId })`
against current Main-owned configuration before dispatch. Catalog membership or
an earlier resolution cannot bypass a revoked opt-in. Exact provider IDs win;
normalized vendor/name aliases must be unique and cannot overwrite another
account's pinned binding. The resolver's vendor-auth binding is scoped to the
requesting session. Missing or ambiguous authorization fails closed; late
responses from expired turns or changed catalogs are discarded. Grants expire
at every new parent prompt or approved plan/goal execution. Resume keeps the
current definition's pins, session inheritance, and authorized overrides
separate from other definitions' private pins.

Main refreshes the credential-free catalog in existing runtimes after provider
changes. An unpinned catalog-only change updates the same Agent rather than
retiring it. `subagentModelKeys` is not a reuse comparison; resolved definition
primary/fallback bindings and the provider concurrency limit still are.

The opt-in governs every entry point through which the AI picks a model for delegated
work, including `session/collaboration/spawn` (ADR 0237), whose `modelKey` is refused
with `PERMISSION_DENIED` before a worker exists. `models.list` keeps reporting every
ready model with its `availableForSubagents` flag, which is advice to the caller and
authority only in main (#386).

For `Task`, an unpinned definition defaults to the first runnable opted-in model in
Settings order. An explicit non-session `Task.model` still overrides the definition
pin or that default. Echoing the exact session model is treated as omission, so it
keeps a definition pin or enabled default; when neither exists, the Task inherits
the session model. A resumed Task keeps its recorded model and fresh authorization.

## Consequences

- No provider credential leaves its process boundary, and no host RPC, setting,
  schema, or Plugin SDK change is required.
- Explicit overrides still require fresh authorization and cannot use another
  definition's private pin.
- Unpinned Tasks use the user's first runnable opted-in model; with no such model,
  they retain session-model inheritance.
- `session/collaboration/spawn` keeps its existing model-key authorization contract.
