# ADR 0023: Independent Conversation Session Fork

## Status

Accepted.

## Context

PI-Desktop already keeps linear regenerate variants inside one conversation, but
users also need a Codex-style command that copies the conversation so later prompts
and configuration changes diverge without rewriting the source. Composing
`session.create` with message replacement in the renderer would expose partial
children, lose canonical transcript blocks, omit per-session execution
configuration, and cross the Rust host's persistence ownership, while protocol v4
would let an older host fail only when the new command runs.

## Decision

- Protocol v5 adds the required host RPC `session.fork` and renderer IPC
  `session/fork`.
- The Rust host owns one snapshot: it copies the source's complete active canonical
  transcript into a new session and remaps message and tool-call identifiers,
  including the parent and nested-parent links of delegated tools.
  Optional `throughMessageId` ends the snapshot inclusively there; an unknown
  boundary creates no child and returns `NOT_FOUND`.
- The child inherits project, provider, model, mode, thinking, and permission mode,
  but no turns, regenerate revisions, notifications, artifacts, session grants,
  scratch outputs, pin state, conversation compaction focus, or live runtime state. Files under the source's
  `scratch/<id>/pasted/` directory are copied into the child's own input directory and
  the references rewritten before indexing, so pasted inputs survive source deletion
  without widening scratch access.
- No parent/child lineage is stored: this is an independent copy, not a message tree.
  Response Fork uses the bounded snapshot, and Response Edit builds the same child and
  stores original and edited tails in its linear revision store.
- Whole-session fork stays idle-only. A desktop message-scoped fork may copy a
  completed assistant prefix while a later turn runs (issue #837): under the same host
  lock as append/publication, a non-assistant, streaming/error, or live-turn anchor is
  rejected with `CONFLICT`, which Electron maps to `AGENT_BUSY`, and the renderer
  sends only the anchor id so the parent keeps running.
- Host workers stage at most two snapshots at once without holding the application
  mutex. Read the last version of each ID in first-appearance order, remap and write
  one canonical record at a time. Keep only the requested view, ID maps and index
  metadata in memory. Never publish a child from a detached worker. Under the
  application mutex recheck source existence, file generation and running-turn
  ownership before publication. Only an anchored snapshot may tolerate verified
  appends; replacement invalidates it. An unpublished snapshot owns its temporary
  file and copied inputs and drops both on failure or cancellation.
- Commit message identities, ordering, roles and attribution together. Inline up
  to 256 KiB of searchable text, not an unbounded synchronous trigram rebuild.
  Record unfinished search work in the same transaction. A serial Host worker
  reads the child's own canonical rows, rechecks generation, matches IDs and
  fills missing text in small transactions; startup resumes interrupted work.
  A handled publication failure rolls back the child and copied inputs; crashes
  follow the transcript store's orphan-file recovery.

## Consequences

- Protocol v4 peers are rejected at startup instead of failing on Create branch.
- Source and child evolve, reconfigure, persist, and delete independently, and each
  child reseeds its own pi runtime instead of reusing source cache state.
- Storage cost tracks the copied transcript, its pasted inputs, and child-only
  revision payloads.
- Full message content and history paging are available immediately. Older or
  large messages may take longer to appear in full-text search. The derived
  search work does not need the parent to exist or change the file schema.
- There is no ancestry UI, merge operation, or message-level branch tree; Edit
  rollback stays a two-entry linear revision family (D109).

## Alternatives

- Renderer-owned `create + replaceMessages`: not atomic across the host-owned
  transcript and index.
- Persistent parent/child lineage: deferred, since D109 keeps revisions linear.
- Copy regenerate revisions: it would need a second branch graph and ambiguous pager
  history.
