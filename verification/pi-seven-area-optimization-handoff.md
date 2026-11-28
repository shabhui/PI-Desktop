# Seven-area repair and .24 installer — final delivery

## Delivery complete

The complete Windows x64 `0.24.0-beta.1` installer is built and accepted. All confirmed in-scope repairs, the full production build, actual-installer payload comparison, extracted application/runtime startup and schema-34 synthetic retention gates passed. Source and evidence were archived successfully by `v24-full-deliver.mjs` (exit 0). No known acceptance blocker remains. The parent finished directly under the user's instruction; no further subagent, build or test job is pending. Do not restart unrelated audits or paused manual E2E.

The old `.16` isolated launcher is superseded: its schema 21 Host is incompatible with the running package's schema 34. Do not recommend that trial or use it on real data.

## Candidate roots and authority

- Writable worktree: `G:/pi/PI-Desktop-seven-area-optimization-20261125`.
- Branch: `fix/seven-area-optimization-20261125`; pinned HEAD: `c79b6ca564ab46355b99a2818d364574433ab1c4`.
- Current worktree has 107 tracked changes and previously 12 untracked files; no staging, commits, pushes, dependency installation or changes to other checkouts are authorized.
- Scratch: `C:/Users/23881/.pi-desktop/scratch/2148d604-3d57-4806-a689-361bcbed3ef2`.
- Matching .24 staging renderer: `v24-stage/apps/desktop`. Its `packages`, `target`, `node_modules` and desktop `node_modules` are junctions into existing dependencies/source. **Do not write through these junctions.**
- Full writable stage: `v24-full-stage` under scratch. Its packages, crates, desktop sources and outputs are independent copies; internal dependency links point to staged packages. Third-party dependencies remain read-only junctions. Use this stage for all further ports and builds.
- Read-only running package: `G:/pi/PI-Desktop-session-optimization/apps/desktop/release/candidate-provider-concurrency-c79b6ca5/win-unpacked`.
- Read-only .24 source: `G:/pi/PI-Desktop-session-optimization`, source HEAD `e92827e111774bdf9deea034055ff25950246941` with pre-existing provider-concurrency edits.
- Never touch running PI processes, real profiles, databases, credentials, or unrelated workloads. Tests use synthetic scratch profiles. Do not execute installation on this machine.

## Historical renderer-only candidate (superseded)

The earlier renderer-only candidate ported the non-TeX LaTeX fast return and memoized 64-block render chunks, retaining offsets, menus and large-content fallbacks. It preserved the original Main/preload/Host/sidecar and omitted later seven-area ports. The complete installer below supersedes it; retain these historical receipts only for their original candidate.

- Typecheck: `v24-tsc.log`.
- Focused LaTeX/production Markdown/chunk tests: 12/12, `v24-focused-v2.log`.
- Parsing/link-menu/search tests: 16/16, `v24-related.log`.
- Production renderer build: exit 0, `v24-renderer-build-v2.log`.
- Actual Markdown streaming path: exit 0, `v24-ui-load-markdown.log`, artifacts `v24-heat-probe-OTmS5H`. 302 messages, 13,200 initial reply characters, 200 headings, 240 tool elements; 32 updates reached the DOM, headings/tool elements retained, offsets correct, no plain-text fallback or renderer errors.
- Matched .24 baseline: `v24-ui-load-baseline.log`, `v24-matched-render-result.json`. Script per delta 36.7985 -> 26.1967 ms (28.81% reduction); one sample per variant. No temperature claim.
- Initial NSIS build failed because the ASAR output stream remained open; `v24-package.mjs` now waits for stream completion. A retry reused a stale incomplete archive and omitted `app.asar`; it was rejected and quarantined under `failed-v2-missing-asar`.
- Historical clean repack: exit 0, `v24-package-clean-resume.log`. Superseded intermediate installer: `G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/streaming-v24-l9uUIC/PI-Desktop-Setup-0.24.0-beta.1-Streaming-x64.exe` (121,408,651 bytes).
- Actual installer extracted to scratch `v24-installer-payload-5dP7r9`; all 170 payload files and 193 renderer files match; 335 non-renderer ASAR files unchanged. Receipt `v24-installer-payload-result.json`.
- Extracted EXE smoke: exit 0, version .24, protocol 11, preload/Main/Host IPC, 800 sessions x 8 list refreshes (worst 124.4 ms), normal exit. `v24-pack-smoke-result.json`.
- Original packaged Host -> extracted candidate -> restart with the same disposable DB: schema 34 throughout; three sessions, nine total messages, three attachments, settings preserved and append/reopen passed. `v24-retention-result.json`.

These receipts apply to the superseded renderer-only candidate. The final integrated installer has separate payload, startup and retention receipts below.

## Integrated .24 source and parent ownership

- Node/runtime/Main/renderer fixer `eb55e96e-53a5-4ca6-bd97-b22f5b0222fa` was stopped successfully at the user's request. The parent owns all remaining work. No child final report was produced; `v24-node-parent-acceptance.md` records direct review, accepted tests and the final fixture repair. Pause/Continue, crash reconciliation, explicit subagent authorization, settled follow-up, persisted resume, bounded history and selected compaction are integrated.
- Rust fixer original `f868cd76-f485-4c37-8000-be804f8d5752` and its continuation `a5e382bc-a945-426d-bd55-c96cd2d21104` are completed. Reports `v24-host-port-report.md` and superseding `v24-host-followup-report.md`. All Host failures resolved; isolated `v24-host-target` release binary is ready. No active crate owner remains.
- Parent: MP4 aliases are ported and red/green-tested (3 tests); `v24-full-mp4-red.log`, `v24-full-mp4-green.log`.
- Parent: screenshot deadline/validation/async persistence are ported to `browser-cdp.ts`, `browser-host.ts`, and new `browser-screenshot.ts`. Keeps .24 1280x2048 limits, per-session routing, viewport serialization, focus emulation and other CDP 30-second deadlines. New safety + existing deadline tests: 35 passed. Related run: 76/77; remaining background fixture adapted and 11/11 passed. Logs: `v24-full-screenshot-red.log`, `v24-full-screenshot-green.log`, `v24-full-browser-related.log`, `v24-full-browser-background-green.log`.
- Screenshot delivery integration: 10/10 pass (`v24-full-screenshot-delivery-green.log`), real plugin child -> Host receiver -> runtime serializers for chat completions and Anthropic messages, exact JPEG bytes, text-only models, mode/permission denial and error paths. Parent adapted only the old fixture to .24's `tools.fileBatchCapabilities` handshake and session-specific missing-page error (red receipts `v24-full-screenshot-delivery-v1.log`, `v24-full-screenshot-delivery-v2.log`). Final relevant production edits predate the passing receipt; only an unrelated runtime scheduling test changed during takeover, so this evidence remains valid for the frozen candidate.
- Native screenshot blocker resolved in `browser-view.ts`: idle hidden WebContentsViews stop supplying compositor frames. A capture-scoped frame subscription must await its first frame before CDP capture; the first-frame wait shares the 10-second deadline, and success/error/timeout always release the subscription. No visible-window, focus, or backing-host architecture changes. Red regressions: `v24-hidden-frame-red.log`, `v24-first-frame-red.log`; current Browser suites 74/74: `v24-first-frame-green.log`. Native DPR=2 viewport/full-page capture, bottom-page pixels, unchanged scroll/DPR and zero visible windows passed: `v24-full-native-capture-final-v2.log`, `v24-full-native-capture-result.json`. Earlier subscription-only success was intermittent and is superseded. `captureBeyondViewport: true` is required for bounded viewport clips as well as full pages; no arbitrary viewport stretching.
- Final Browser freeze: 76/76 pass in `v24-browser-frozen-green.log`. Raw CDP first-frame and capture now share its existing 30-second deadline and report the correct budget; red logs `v24-cdp-shared-deadline-red.log` and `v24-cdp-readiness-timeout-red.log`. Independent Markdown/LaTeX/MP4/Browser-adjacent regressions: 69/69 (`v24-full-parent-regressions.log`).
- Complete installer creation and extraction passed: `v24-full-package-result.json`, `v24-full-installer-payload-result.json`. Main/preload/renderer, all runtime chunks (rebuilt bundle as `sidecar.orig.js`, original bootstrap retained), and rebuilt Host are included. Actual EXE extraction matched 168 external files, 239 Desktop files, 92 runtime files and the rebuilt Host; 289 unrelated archive files remained unchanged.
- `v24-full-build-result.json`: forced staged package compilation, Desktop typecheck, Electron production build and runtime bundle all passed, exit 0. Detailed logs: `v24-full-build-mGuRuV`. Extracted application startup passed with protocol 11, preload, Ctrl+R blocking and 800 synthetic sessions over eight list rounds; extracted runtime passed bootstrap loading, health, configure and provider concurrency. Both exited cleanly. Receipts: `v24-full-pack-smoke-result.json`, `v24-full-runtime-smoke-result.json`.
- Host final acceptance: **1363 passed / 0 failed / 1 existing live-marketplace ignore** (`v24-host-fixer/followup-full-tests-v1.log`), fmt pass, Clippy exit 0 with five unchanged-file warnings, fresh release rebuild pass (`followup-release-v1.log`). Root causes: remote POSIX path containment incorrectly used Windows Desktop path semantics (production fix + two new tests); the other three failures were incorrect Windows fixture expectations, repaired without weakening rollback/identity/workspace checks. Rebuilt binary `v24-host-target/release/pi-desktop-host-core.exe` is 15,119,360 bytes. Parent verified native startup with system-only PATH, protocol 11, .24 version, synthetic session/capability RPC and clean exit 0 (`v24-host-native-smoke-v2.log`, `v24-host-native-smoke-result.json`). Final installer retention also passed: original Host -> extracted candidate -> append/restart preserved three sessions, nine messages, three attachments and settings; schema remained 34 (`v24-full-retention-result.json`).
- Parent found the latest Node aggregate was not green: the runtime selector had 151 passes / 1 codemode-startup polling failure. It was repaired in the test fixture without changing production scheduling. Controlled 1.2-second sandbox startup reproduced a false failure at 1003.5 ms followed by successful Host entry at 1512.3 ms (`v24-parent-codemode-red.log`). The test now verifies that sandbox invocation waits for delegate settlement, awaits the Host event, and retains a 10-second deadline. Final selected compatibility: 152 passed / 0 failed / 297 selector-excluded (`v24-parent-runtime-compatibility-green.log`). Other final groups: Main/history 82, Desktop affected 109, Host-runtime 28, runtime repair paths 26, pure compatibility 166; all exit 0. Do not sum overlapping earlier runs.
- Source freeze: `v24-full-source-freeze.json`, 91 task-related files copied byte-for-byte to `v24-full-frozen-source-A0IOcW`; generated current diff `v24-full-frozen-source.diff`. Production edits predate valid screenshot-delivery evidence. Only `runtime.test.ts` changed during takeover. Parent performed the final review directly; no new reviewer or implementation delegate is authorized.

## Final delivery files

- Release root: `G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD`.
- Installer: `PI-Desktop-Setup-0.24.0-beta.1-Seven-Area-Full-x64.exe`, **121,324,838 bytes**, version `0.24.0-beta.1`, Windows x64.
- Machine receipt: release `delivery-result.json`, mirrored as scratch `v24-full-delivery-result.json`; status `passed`, no remaining known blockers, actual installation `false`, real profiles used `false`.
- `source-changes/`: 91 task-related frozen source files, copied and byte-checked. This is a changed-source archive, not a complete standalone repository. Its baseline includes the read-only .24 source's pre-existing provider-concurrency edits.
- `verification/`: accepted reports, logs, JSON receipts, combined source diff and build/package/verification scripts. Historical inventory and delegate reports retain their original assessment scope; the parent acceptance report and final receipts record the completed integration.
- The preserved local proxy bootstrap imports `G:/pi/pi-masquerade-lite/inject/register.mjs`; this existing local dependency remains required.
- No actual installation or live-provider call was performed. The running application and normal user-data paths were left intact.

## Earlier seven-area repairs (old .16 candidate only)

The original repairs and 65 former full-suite failures were closed in the old worktree, with Desktop 3538 passes/3 skips, Runtime 1256 passes in two shards, Host 750 passes, builds, Rust fmt/Clippy, Composer/MP4 and storage migration/reopen E2E. Detailed scope, exact receipts and previously completed owners are in `seven-area-optimization-ledger.md`. These are useful porting specifications and old-candidate regression evidence, not .24 validation.

## Remaining limitations and paused work

Temperature sensor access failed (`0x80041003`), no live Performance trace was captured. Opening-temperature improvement is not verified. No further user profiling is requested. Unrelated Browser/settings/subagent broad E2E remains paused; relevant automated regression tests for actual ports are required. Existing data must remain in normal application paths; no empty-profile trial is a substitute for the requested installable result.
