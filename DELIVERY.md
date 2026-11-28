# PI-Desktop 0.24.0-beta.1 — complete Windows x64 delivery

## Installer

[PI-Desktop-Setup-0.24.0-beta.1-Seven-Area-Full-x64.exe](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/PI-Desktop-Setup-0.24.0-beta.1-Seven-Area-Full-x64.exe)

- Version: **0.24.0-beta.1**, Windows x64.
- Size: **121,324,838 bytes**.
- Acceptance: all required in-scope gates passed; no known acceptance blocker remains.
- Delivery receipt: [delivery-result.json](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/delivery-result.json).

This is the complete integrated installer. Main, preload, renderer, the full runtime bundle and the Rust Host were rebuilt and packaged. It supersedes the renderer-only streaming installer and the old schema-21 trial.

## Included repairs and preserved behavior

- Same-turn Pause/Continue, crash settlement and stale-turn reconciliation.
- Fresh authorization for explicit subagent models, settled-task follow-up, persisted settlement and interrupted-task handling.
- Bounded historical reading, message-based scroll anchoring and selected compaction through `new_context`.
- Hidden Browser first-frame capture, bounded screenshots, shared deadlines, cleanup and screenshot delivery to the runtime.
- MP4 attachment hard-link aliases, plus the preserved Markdown chunking and LaTeX fast path.
- Relocation collision rollback, capability-key normalization, owned scratch cleanup and Windows/POSIX remote-path containment.

Application identity, provider concurrency, normal data locations and schema **34** are preserved. The existing proxy bootstrap is retained ahead of the rebuilt runtime.

## Verification

The logs and receipts below are archived under the release's `verification/` directory. Counts describe distinct recorded selections and are not summed across overlapping runs.

| Gate | Accepted result |
| --- | --- |
| Rust Host full suite | **1363 passed, 0 failed, 1 existing live-marketplace ignore** |
| Rust formatting, offline all-targets Clippy and release build | Exit 0; Clippy retains five warnings in unchanged files |
| Main/history and affected Desktop selections | **82 passed** and **109 passed** |
| Host-runtime and runtime repair selections | **28 passed** and **26 passed** |
| Runtime compatibility selections | **166 passed** (pure); **152 passed, 0 failed, 297 selector-excluded** (focused) |
| Browser frozen suite | **76 passed** |
| Markdown/LaTeX/MP4 and adjacent regressions | **69 passed** |
| Plugin → Host → runtime screenshot delivery | **10 passed** |
| Full production build | Package compilation, Desktop typecheck, Electron production build and complete runtime bundle all exited 0 |
| Actual installer payload | Extracted EXE matched **168 external files, 239 Desktop files, 92 runtime files**, rebuilt Host and preserved bootstrap; **289 unrelated archive files** unchanged |
| Extracted application | Startup, preload, Ctrl+R blocking, Host protocol 11 and **800 synthetic sessions over eight list rounds** passed; clean exit |
| Extracted runtime | Bootstrap loading, health, configure and provider-concurrency checks passed; clean exit |
| Schema-34 retention | Original Host → extracted candidate → append/restart retained **3 sessions, 9 messages, 3 attachments and settings**; schema remained 34 |

Native Browser capture also verified expected pixels, retained scroll position and zero visible capture windows. The final runtime failure was a reproduced sandbox-startup polling defect in the test fixture; the repaired regression checks ordering directly and retains a controlled slow-start case. Production scheduling was unchanged.

Key records:

- [Parent acceptance report](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-node-parent-acceptance.md)
- [Rust Host acceptance report](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-host-followup-report.md)
- [Full build receipt](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-build-result.json)
- [Actual installer payload receipt](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-installer-payload-result.json)
- [Extracted application receipt](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-pack-smoke-result.json)
- [Extracted runtime receipt](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-runtime-smoke-result.json)
- [Schema-34 retention receipt](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-retention-result.json)

The historical parity inventory describes the unpatched baseline. The Host delegate report ends at its original handoff boundary; the later parent and payload receipts establish final startup and retention acceptance.

## Source and evidence archive

- `source-changes/` contains **91 task-related frozen files**, copied and checked byte-for-byte. It is a changed-source archive, not a standalone repository.
- [Source freeze manifest](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-source-freeze.json) records the exact file inventory and original staging/snapshot locations.
- [Combined source diff](G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD/verification/v24-full-frozen-source.diff) is against the read-only .24 source at HEAD `e92827e111774bdf9deea034055ff25950246941` **including its pre-existing provider-concurrency changes**. A clean Git HEAD alone is not that baseline.
- `verification/scripts/` retains the freeze, build, package, extraction, smoke, retention and delivery scripts. Their recorded absolute paths describe this machine's isolated build environment.

## Installation and verification boundary

The installer has **not been run over the current application**. Validation used synthetic profiles and local fixtures; no real profile, conversation, attachment, setting or credential was opened or changed. When ready to install, finish current work and close PI-Desktop before launching the installer. Keep the normal data directory; no manual data relocation is required by this build.

This local customized package preserves the existing dependency on `G:/pi/pi-masquerade-lite/inject/register.mjs`. Keep that proxy bootstrap installation available. The runtime smoke test loaded it with an isolated control endpoint, without contacting the live proxy.

Node/Desktop evidence covers the listed targeted selections; Rust Host has the full-suite result above. Live providers and the authorized-live-marketplace case were not exercised. Actual installation over the running application and temperature improvement were not verified. The production build's large-chunk warning and the existing Rust warnings are recorded non-failing warnings.
