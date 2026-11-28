# .24 Node/Desktop takeover and source acceptance

## Ownership and outcome

The user requested that the parent complete all remaining work directly. The parent stopped delegation `eb55e96e-53a5-4ca6-bd97-b22f5b0222fa`; TaskStop confirmed it stopped. There is no active source owner other than the parent. No delegate completion report was produced. Acceptance is based on the saved candidate, actual test receipts, and the parent's final code review, not an inferred delegate handoff.

The parent reviewed all Node production hunks in `v24-node-final-owned.diff` against `v24-known-fix-parity.md`, including Main/IPC/renderer/runtime/Host-runtime boundaries. Browser, Markdown/LaTeX, MP4 and Rust Host retain their previously frozen source and valid receipts. No new production defect was found in this final review.

## Parity decisions

- Same-turn Pause/Continue is wired from Composer through typed IPC and sidecar to the runtime pause gate. Requests are checked against turn ownership; stop/disposal release the gate.
- Crash settlement completes before replacement startup. Main and renderer reconciliation reject stale turn/session generations and preserve genuinely paused busy turns.
- Explicit Task model overrides receive a fresh Main authorization check; catalog refresh is advisory. Vendor auth bindings remain session-specific. Definition pins and inherited defaults retain their existing contracts.
- Settled follow-up goes through the idle parent with a Task resume prompt. Running, stopped, interrupted, remote/native, and incomplete historical-tail cases remain unavailable for follow-up.
- Persisted Task results retain terminal/error information; stale running snapshots become interrupted observations, not live work. Resume-chain ownership remains enforced by existing chain reconstruction.
- Historical reading retains bounded pages and physical Host offsets, prevents hot-cache reinsertion of evicted tails, and uses message-position anchoring. Remote cursors retain their distinct semantics.
- Selected compaction is exposed through `new_context` with paired `fromMessageId` / `throughMessageId`. It preserves complete tool pairs and the active user task, checks the uncompacted prefix, and never expands an explicitly selected range through fallback. Manual `AgentCompactRequest` remains its original `{ sessionId }` contract.
- Provider concurrency, schema 34, application identity, normal data paths and the preserved proxy bootstrap remain required packaging invariants.

## Final failure resolved by the parent

`v24-node-runtime-compatibility-focused-final-v3.log` recorded 151 passes and one failure in `holds a same-batch codemode script behind a writable delegate`; 297 other tests were outside the selector. The aggregate `v24-node-final-run.log` consequently exited 1. The subsequent owned-only refresh was not a replacement for that failed gate.

Root cause of the reproduced fixture defect: the ordering test used Vitest's one-second default polling deadline to wait for a real, lazily loaded Worker/WASM sandbox. This asserted worker startup latency as well as delegation order. With a controlled 1.2-second startup delay, the unchanged polling assertion failed at 1003.5 ms, but the same execution reached Host at 1512.3 ms and completed the real script. Evidence: `v24-parent-codemode-red.log` (exit 1). Unmodified-timing diagnostic runs passed and are not claimed as reproduction of the earlier machine's exact timing.

The parent changed only `packages/agent-runtime/src/runtime.test.ts`: the fixture now signals actual Host entry; the test directly asserts sandbox invocation is held while the writable delegate is active, awaits the Host event after settlement, validates the real script result, and keeps a 10-second test deadline. The controlled startup delay remains as a regression case. No production scheduling logic was changed. Temporary diagnostic output was removed.

Green: `v24-parent-runtime-compatibility-green.log` — **152 passed, 0 failed, 297 selector-excluded**, exit 0. The slow-start ordering case passed in 1640 ms.

## Accepted verification receipts

| Surface | Result | Receipt |
| --- | --- | --- |
| Main/history/recovery | 82 passed, exit 0 | `v24-node-report-main-history.log` |
| Affected Desktop controls and contracts | 109 passed, exit 0 | `v24-node-report-desktop-affected.log` |
| Host-runtime | 28 passed in 5 files, exit 0 | `v24-node-report-host.log` |
| Runtime repair representative paths | 26 passed, exit 0 | `v24-node-report-runtime.log` |
| Pure runtime compatibility | 166 passed in 6 files, exit 0 | `v24-node-runtime-compatibility-pure-final-v3.log` |
| Runtime selected compatibility | 152 passed; 297 excluded by selector, exit 0 | `v24-parent-runtime-compatibility-green.log` |
| Frozen package compilation, Desktop types, Electron production build and complete runtime bundle | All four gates exit 0 | `v24-full-build-result.json`; detailed logs archived under `verification/build/` |

Counts are not combined with overlapping earlier runs. Desktop/runtime results cover the listed selections. The full production build passed against the 91-file frozen integrated source, which remained byte-identical after building.

The screenshot-delivery integration receipt is still valid: its successful run at 2026-11-27T19:17:55Z postdates the final relevant runtime/sidecar/Host-runtime production edits (17:00–17:55Z). The takeover changed only a scheduling test, so no screenshot rerun is needed.

## Final build and payload acceptance

- `v24-full-build-result.json`: all four build gates passed.
- `v24-full-package-result.json`: complete installer built with Main/preload/renderer, the full runtime bundle and rebuilt Rust Host; original proxy bootstrap preserved.
- `v24-full-installer-payload-result.json`: actual installer extracted and verified against the accepted outputs: 168 external files, 239 Desktop files and 92 runtime files; rebuilt Host matched; 289 unrelated archive files unchanged.
- `v24-full-pack-smoke-result.json`: extracted application startup, preload, Ctrl+R blocking, Host protocol 11 and 800 synthetic sessions over eight list rounds passed; clean exit 0.
- `v24-full-runtime-smoke-result.json`: extracted runtime loaded the preserved bootstrap and passed health, configure and provider-concurrency checks; clean exit 0.
- `v24-full-retention-result.json`: original schema-34 synthetic data survived candidate reading, append and restart; three sessions, nine messages, three attachments and settings retained; schema remained 34.

The required application acceptance gates are closed. The installer is `PI-Desktop-Setup-0.24.0-beta.1-Seven-Area-Full-x64.exe` (121,324,838 bytes) in `G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD`.

No real profiles or live providers were used. No installation over the running application occurred. The existing live marketplace case remains ignored; no temperature improvement is claimed.
