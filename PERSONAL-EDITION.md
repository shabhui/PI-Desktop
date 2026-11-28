# PI-Desktop 0.24.0-beta.1 — Personal Edition

This is **my personal, unofficial build** of PI-Desktop for Windows x64. It is
based on the upstream project and keeps its LGPL-3.0 licence and attribution.
It is not an official upstream release and is not supported by the upstream
maintainers.

The goal was simple: make the desktop workspace I use every day faster and
less brittle, and add the controls I was missing.

## What this build adds

- **Pause / Continue** for the current turn, from the Composer through IPC and
  the runtime.
- **Crash-safe turns**: interrupted turns are settled before a replacement
  runtime starts, and stale renderer updates cannot clear a newer turn.
- **Subagent work I can actually continue**: explicit subagent model
  authorization, settled-task follow-up, resumable delegations and retained
  terminal/error state.
- **Long-conversation control**: bounded history paging, message-based scroll
  anchoring, and selected compaction through `new_context`.
- **Reliable hidden-browser screenshots**: first-frame waiting for hidden
  views, bounded image size, shared deadlines, cleanup on every outcome, and
  delivery back into the agent runtime.
- **MP4 attachments without symlink privilege**: hard-link aliases with
  reuse and conflict protection.
- **Faster long Markdown**: memoized render chunks, a non-TeX LaTeX fast path,
  and preserved streaming/disclosure behaviour.
- **Host reliability**: relocation collision rollback, normalized capability
  keys, owned scratch cleanup, and correct POSIX remote-path containment on
  Windows.
- **Provider concurrency controls** carried forward from my working tree.

## Verification

| Gate | Result |
| --- | --- |
| Rust Host full suite | 1363 passed, 0 failed, 1 existing live-marketplace ignore |
| Rust fmt / offline all-targets Clippy / release build | exit 0 |
| Targeted Node, Desktop, Host-runtime and runtime selections | listed selections passed; see `verification/` |
| Browser frozen suite | 76 passed |
| Markdown/LaTeX/MP4 and adjacent regressions | 69 passed |
| Plugin → Host → runtime screenshot delivery | 10 passed |
| Full production build | package compilation, Desktop typecheck, Electron build and runtime bundle exit 0 |
| Actual installer payload | 168 external, 239 Desktop and 92 runtime files matched; rebuilt Host and proxy bootstrap preserved |
| Extracted application / runtime startup | clean exit 0; protocol 11 and synthetic 800-session list check passed |
| Schema-34 retention | 3 sessions, 9 messages, 3 attachments and settings retained across append/restart |

Targeted selections are not a claim that every upstream Desktop/runtime test
was run. Live providers, the authorized live-marketplace test, actual
installation over a running application, and temperature improvements were
not verified.

## Installer

The Windows x64 installer is attached to the
`personal-v0.24.0-beta.1-20261128` release:

`PI-Desktop-Setup-0.24.0-beta.1-Seven-Area-Full-x64.exe`

- Size: **121,324,838 bytes** (115.7 MiB).
- Schema: **34**.
- Application identity, normal data locations and the existing local proxy
  bootstrap are preserved.
- The build keeps the local proxy dependency
  `G:/pi/pi-masquerade-lite/inject/register.mjs`. Keep that installation
  available when using this build.
- No real profile, conversation, attachment, setting or credential was read
  during validation.

Close the running application before installing over it. The normal data
directory is kept; this build does not require manual data relocation.

## Source layout

- `source-changes/` contains the 91 task-related source files from the frozen
  build, copied byte-for-byte. It is a changed-source archive, not a complete
  repository.
- `verification/` contains the accepted build, payload, startup and retention
  receipts and the combined diff.
- `personal-edition/upstream-workflows/` keeps upstream workflow definitions
  for reference. They are not active at the repository root, so pushing this
  archive branch does not start upstream release, mirror or paid-agent
  automation.
- The snapshot branch is an **archived working tree**, not a claim that this
  working tree's commit history is clean or reproducible from one commit.

## Security and privacy

Before publication the snapshot was checked for credentials, private keys,
user profiles, databases and local logs. Matches in tests and translation
strings are synthetic fixtures or documentation examples (for example
`example.test`, `s3cret`, `fixture-access-token` and the canonical AWS example
key). No real credential or user data is included. The local proxy bootstrap
path is a documented dependency, not a credential.

## Licence

Upstream PI-Desktop is licensed under **LGPL-3.0**. This personal build
preserves the upstream `LICENSE` and attribution. Upstream project:
<https://github.com/vastsa/PI-Desktop>.
