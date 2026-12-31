import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { patchUnwrappedRuntime } from "./after-pack.mjs";

/** Opt-in packaging overlay; upstream builds keep their existing configuration. */
export function personalWindowsBuilderConfig(base) {
  return windowsBuilderConfig(base, fileURLToPath(new URL("./after-pack.mjs", import.meta.url)));
}

export function publicWindowsBuilderOverrides({ build, version }, electronDist, electronVersion) {
  const releaseSuffix = "hotfix.2";
  return windowsBuilderConfig({
    afterPack: build.afterPack,
    directories: { output: `release/personal-magpie-${version}-${releaseSuffix}-public-x64` },
    electronDist,
    electronVersion,
    npmRebuild: false,
    win: { signExecutable: false },
    nsis: { artifactName: `PI-Desktop-Personal-Magpie-Setup-\${version}-${releaseSuffix}-x64.\${ext}` },
  }, patchUnwrappedRuntime);
}

function windowsBuilderConfig(base, afterPack) {
  assert.equal(base.afterPack, undefined, "An existing afterPack hook must be composed explicitly");
  return {
    ...base,
    afterPack,
    extraResources: [
      ...(base.extraResources ?? []),
      {
        from: fileURLToPath(new URL("./third-party/magpie-casa-gemini-compat.LICENSE", import.meta.url)),
        to: "third-party/magpie-casa-gemini-compat.LICENSE",
      },
      {
        from: fileURLToPath(new URL("./third-party/pi-desktop-patches", import.meta.url)),
        to: "third-party/pi-desktop-patches",
        filter: ["LICENSE", "UPSTREAM.md", "fix-split-toolcalls.py", "e2e.mjs"],
      },
    ],
    nsis: {
      ...base.nsis,
      runAfterFinish: false,
      deleteAppDataOnUninstall: false,
    },
  };
}
