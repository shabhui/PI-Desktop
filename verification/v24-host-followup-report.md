# .24 Rust Host followup — all five failures resolved

## Outcome

**Host acceptance gates are green: 1363 passed, 0 failed, 1 existing authorized-marketplace ignore; full-suite exit 0.** All five failures from `host-full-tests-v2.log` are resolved. Formatting, offline all-targets Clippy and a fresh release rebuild also exit 0. This report supersedes the incomplete acceptance result and prior binary information in `v24-host-port-report.md`.

- `S` = `C:/Users/23881/.pi-desktop/scratch/2148d604-3d57-4806-a689-361bcbed3ef2`.
- Source paths below are relative to `S/v24-full-stage`.
- Receipts below are relative to `S/v24-host-fixer`.

## Root causes and exact changes

| Failures | Root cause / contract | Final change |
| --- | --- | --- |
| `db::project_path_tests::path_repair_is_atomic_and_can_run_inside_an_import_transaction` | Fixture compared durable storage with raw Windows canonical spelling containing `//?/`. DB storage intentionally strips the extended prefix and normalizes separators (`crates/host-core/src/db/repositories.rs:15-61`). | `crates/host-core/src/db/project_path_tests.rs:203-233`: capture the durable path before directory creation; prove the canonical rewrite is nontrivial and visible inside the import transaction; compare both explicit rollback and trigger-aborted merge against the original stored spelling. Stable project-ID, duplicate-count and successful post-trigger merge checks remain. No DB production change. |
| `rpc::remote_tools::tests::{denied_remote_write_and_cancelled_read_never_run_locally,remote_read_dispatch_is_local_approval_then_relay_never_local_runner}` | Production interpreted POSIX remote paths through Windows `Path` semantics, incorrectly classifying in-root reads as external and emitting `permissions.request` instead of `tools.remoteExecute`. Remote bindings require `/`-prefixed paths (`crates/host-core/src/db/project_groups.rs:26-38`); their paths must not be probed/interpreted as Desktop-local paths. | `crates/host-core/src/rpc/remote_tools.rs:67-101`: classify remote paths lexically with POSIX `/` components, resolving `.`/`..` and using component-prefix containment. Backslashes remain POSIX filename characters. Local approvals, grants, modes, relay/cancellation behavior and the paired Host's symlink-aware enforcement are unchanged. |
| `rpc::tests::{project_group_update_rpc_follows_a_two_step_relocation,project_group_update_rpc_relocates_the_active_single_root_workspace}` | Fixtures expected slash-normalized DB identities from `workspace.get`. `WorkspaceState::set` deliberately retains native shell-compatible path spelling (`crates/host-core/src/workspace.rs:4-24,66-82`). | `crates/host-core/src/rpc/mod.rs:6648,6684,6696,6729,6742,6755`: capture the initial native workspace path and derive the renamed `new` sibling path independently. Assert the unchanged workspace after the first two-step update and relocated workspace afterward. Real directory rename, original group-ID requests and existing-session setup remain. No workspace serialization change. |

Regression additions in `crates/host-core/src/rpc/remote_tools_tests.rs:131-199`:
- `remote_posix_path_permissions_do_not_depend_on_the_desktop_platform`: literal expectations for all five file tools, roots with/without trailing slash, in-root relative/absolute paths, lexical traversal escapes, sibling-prefix paths and POSIX backslashes.
- `external_remote_read_is_denied_before_any_relay`: default outside-workspace approval, no pending relay before resolution, `TOOL_DENIED` after denial and no relay afterward. This safety guard already passed before the production fix; the new classification test failed alongside the two original remote failures.

## RED → GREEN receipts

All tests used the existing isolated `run-cargo.sh` runner with:
`cargo test -p host-core --locked --offline --jobs 2 FILTER -- --test-threads=3`.

| Filter | Behavioral RED, exit 101 | GREEN, exit 0 |
| --- | --- | --- |
| `db::project_path_tests` | `followup-red-db-v1.log:43-47`: 6 passed / 1 failed | `followup-green-db-v1.log:30-33`: 7 passed / 0 failed |
| `rpc::remote_tools::tests`, original tests | `followup-red-remote-v1.log:53-57`: 7 passed / 2 failed | Final filter below includes both new regressions. |
| `rpc::remote_tools::tests`, after adding regressions but before production fix | `followup-red-remote-regressions-v1.log:36-68`: 8 passed / 3 failed | `followup-green-remote-v1.log:33-36`: 11 passed / 0 failed |
| `project_group_update_rpc_` | `followup-red-group-v1.log:49-53`: 3 passed / 2 failed | `followup-green-group-v1.log:28-31`: 5 passed / 0 failed |

**23 focused tests pass; they are included in, not additional to, the full suite.**

## Fresh acceptance gates

| Gate / actual command | Result / receipt |
| --- | --- |
| `cargo test -p host-core --locked --offline --jobs 2 -- --test-threads=3` | **1363 passed / 0 failed / 1 ignored**, 307.88 seconds, exit 0; `followup-full-tests-v1.log:1386-1389`. Original five failures pass at `:177,603-604,708,711`. |
| `cargo fmt --all -- --check` | PASS, exit 0; `followup-fmt-v1.log:5-7`. |
| `cargo clippy -p host-core --all-targets --locked --offline --jobs 2` | Exit 0, five unchanged-file warnings duplicated for the test target; `followup-clippy-v1.log:6-75`. This is not a `-D warnings` gate. |
| `cargo build -p host-core --release --locked --offline --jobs 2` | PASS, exit 0; actual recompilation and fresh link, 10m 01s; `followup-release-v1.log:6-20`. |
| Bounded direct-byte preservation/delta review | PASS, exit 0; `followup-byte-review-v1.log:1-11,241-246`, generated by `verify-followup-v1.py`. No SHA256 rechecks. |

The sole ignore is unchanged: `plugins::tests::the_plugin_center_resolves_a_published_package`, requiring explicit live marketplace authorization (`followup-full-tests-v1.log:493`). No tests were disabled or newly ignored.

Clippy warnings remain in unchanged `computer/backend.rs:139`, `review.rs:233`, `tools/hashline/tag.rs:42,184`, and `transcripts.rs:1113`. The release build emits only the existing `unused_mut` warning; no unrelated warning cleanup was added.

## Preservation and rebuilt binary

Direct bytes confirm the original port's `data_relocation.rs`, `data_relocation/tests.rs`, `sessions.rs`, and `sessions/parity_tests.rs` are unchanged from the pre-followup snapshot. `rpc/mod.rs` differs only inside the two relocation fixtures; its original port is intact. The other three followup files have only the changes listed above (`followup-byte-review-v1.log:13-239`).

`crates/host-core/src/db.rs` and `db/migrations.rs` are byte-identical to original .24; `db.rs:10` remains `SCHEMA_VERSION = 34`. Existing .24 transcript/cache and provider-concurrency code was not edited. The full suite also passes the retained parity regressions.

**Actual rebuilt binary:**
`C:/Users/23881/.pi-desktop/scratch/2148d604-3d57-4806-a689-361bcbed3ef2/v24-host-target/release/pi-desktop-host-core.exe`

- Size: **15,119,360 bytes**.
- Modified UTC: **2026-11-27T19:40:26.666169+00:00**, after the followup release-build start.
- The binary was not executed. Build and direct-stat receipts establish the fresh rebuild without ordinary hash rechecks.

## Scope and remaining handoff boundary

Source edits stayed under `S/v24-full-stage/crates`; necessary helper scripts/receipts stayed under `S/v24-host-fixer`, with this requested report at `S/v24-host-followup-report.md`. References remained read-only. Gates used cached tools, offline dependencies, jobs 2, a scratch target and isolated app/test directories. No dependency installs, external network/provider calls, real profiles/databases/credentials, source-repository Git writes, application/installer execution or recursive delegation.

No unresolved Host failure remains. Packaging and original packaged .24 → final-candidate synthetic compatibility testing remain with the parent, alongside separately owned Node/Desktop and runtime interrupted-task resume work; they were not executed here.
