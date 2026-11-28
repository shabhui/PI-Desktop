# Personal Edition — archived source snapshot

This branch is a **personal, unofficial working-tree snapshot** of PI-Desktop
`0.24.0-beta.1` for Windows x64. It is based on upstream
<https://github.com/vastsa/PI-Desktop> and retains its LGPL-3.0 licence.

The snapshot is not an upstream release, is not proposed to upstream `main`,
and is not supported by the upstream maintainers. It captures the source that
was used to build the installer attached to the
`personal-v0.24.0-beta.1-20261128` release.

The source was frozen before the production build and checked again after
building. Its installer was then extracted and verified: Main, preload,
renderer, the full runtime bundle and the rebuilt Rust Host matched the
accepted build; extracted startup and schema-34 retention passed on synthetic
data.

## Where to start

- `PERSONAL-EDITION.md` — what this build adds, verification scope, installer
  and privacy notes.
- `source-changes/` — the 91 task-related files, byte-for-byte from the frozen
  source. This is a changed-source archive, not a standalone repository.
- `verification/` — accepted receipts, combined diff and build scripts.
- `personal-edition/upstream-workflows/` — upstream workflow definitions kept
  as reference. They are deliberately outside `.github/workflows/`, so this
  archive branch does not trigger upstream release, mirror or paid-agent
  automation.

## Build baseline

The frozen source is based on upstream commit
`e92827e111774bdf9deea034055ff25950246941` **including its pre-existing
provider-concurrency changes**. A clean Git HEAD is not the comparison
baseline. The working tree that produced the installer was an isolated build
stage, not this Git checkout; see `verification/v24-full-source-freeze.json`
and `v24-full-frozen-source.diff`.

## Verification boundary

Rust Host has a full-suite result (1363 passed, 0 failed, 1 existing
live-marketplace ignore). Node/Desktop results cover the listed targeted
selections, not every upstream test. Live providers, the authorized
live-marketplace test, installation over a running application and
temperature improvements were not verified.

No real profile, conversation, attachment, setting or credential was read
during validation. Synthetic fixtures only. The build keeps the local proxy
dependency `G:/pi/pi-masquerade-lite/inject/register.mjs`; keep that
installation available when using the installer.

## Licence

Upstream PI-Desktop is licensed under LGPL-3.0. The upstream `LICENSE` and
attribution are preserved in this snapshot. See `PERSONAL-EDITION.md` for the
publication and security notes.
