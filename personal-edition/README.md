# Personal Windows packaging

## Public Windows x64 installer

From the repository root, use x64 Node on Windows with the locked workspace
dependencies, local Electron distribution, Rust toolchain and Python installed.
Build the inputs, test both packaging hooks, then create only the NSIS installer:

```powershell
pnpm -C apps/desktop run build:deps
$cargoRoot = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$env:CARGO_ENCODED_RUSTFLAGS = @(
  '-C', 'target-feature=+crt-static',
  "--remap-path-prefix=$cargoRoot=/cargo",
  "--remap-path-prefix=$($PWD.Path)=/pi-desktop"
) -join [char]31
cargo build --release --locked -p host-core
pnpm -C apps/desktop run bundle:runtime
pnpm -C apps/desktop run build
node --test apps/desktop/test/personal-runtime-bootstrap.test.mjs
node personal-edition/build-windows.mjs
```

The last command uses the existing build outputs and installed native modules.
Electron-builder loads the complete desktop `package.json` build configuration
and merges only the public overrides to avoid duplicating resources or feeds.
Keep the static CRT flag while remapping source paths so the runtime works
on a clean Windows machine without embedding the builder's user directory.
Run these commands in a fresh PowerShell session. The packager refuses to
reuse `apps/desktop/release/personal-magpie-<version>-hotfix.1-public-x64`.
The unsigned installer is named `PI-Desktop-Personal-Magpie-Setup-<version>-hotfix.1-x64.exe`.
The command does not publish, install or start the application. The installer
keeps the upstream application ID and update feed. It does not launch the app
after installation or delete user data on uninstall.

The public hook applies only the pinned Responses patch to a staged chunk
and ships its backup, third-party notices and tests. Verify that the packaged
`resources/agent-runtime/sidecar.js` matches the freshly bundled entry byte for
byte. There must be no `sidecar.orig.js` or local proxy bootstrap in the package.

## Local-only build with proxy registration

The local-only build loads its existing local proxy registration before the
newly built agent runtime. Apply `personalWindowsBuilderConfig` from
`windows-builder-config.mjs` to the complete electron-builder configuration;
upstream packaging remains unchanged.

```js
import { personalWindowsBuilderConfig } from "./windows-builder-config.mjs";

const config = personalWindowsBuilderConfig({
  ...desktopManifest.build,
  directories: { ...desktopManifest.build.directories, output: freshOutput },
});
```

The Windows `afterPack` hook first runs the unmodified, pinned
`third-party/pi-desktop-patches/fix-split-toolcalls.py` against the fresh staging
tree, retaining its `.js.orig` backup. Python is required on the build host only.
It then preserves the freshly staged `sidecar.js` as
`resources/agent-runtime/sidecar.orig.js` and replaces only that entry with the
bootstrap. It rejects double wrapping or overwriting an existing original and
never copies a runtime from a previous release. The upstream patch, tests, MIT
license, and [scope/rollback guide](third-party/pi-desktop-patches/UPSTREAM.md)
are shipped under `resources/third-party/pi-desktop-patches`.

The local-only bootstrap imports `inject/register.mjs` from the sibling
`pi-masquerade-lite` directory next to this checkout. This path is a
personal dependency, not a bundled plugin. An unavailable or failing injector
is logged and the runtime still starts, matching the previous personal build.
The installer does not launch the app automatically or delete its data on
uninstall.
