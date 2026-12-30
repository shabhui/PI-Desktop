import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicWindowsBuilderOverrides } from "./windows-builder-config.mjs";

assert.equal(process.platform, "win32", "The public NSIS installer requires Windows");
assert.equal(process.arch, "x64", "Use x64 Node and Electron for the Windows installer");
const projectDir = fileURLToPath(new URL("../apps/desktop/", import.meta.url));
const desktopRequire = createRequire(path.join(projectDir, "package.json"));
const manifest = desktopRequire("./package.json");
const electronDist = path.join(path.dirname(desktopRequire.resolve("electron/package.json")), "dist");
const electronVersion = desktopRequire("electron/package.json").version;
assert.equal(fs.readFileSync(path.join(electronDist, "version"), "utf8").trim(), electronVersion);
for (const input of [
  path.join(electronDist, "electron.exe"),
  "out/main/index.js",
  "out/preload/index.cjs",
  "out/renderer/index.html",
  "../../target/release/pi-desktop-host-core.exe",
  "../../packages/agent-runtime/dist-bundle/sidecar.js",
]) {
  assert(fs.statSync(path.resolve(projectDir, input)).isFile(), `Missing build input: ${input}`);
}

process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
delete process.env.CSC_LINK;
delete process.env.WIN_CSC_LINK;
const { build, Platform, Arch } = desktopRequire("electron-builder");
const config = publicWindowsBuilderOverrides(manifest, electronDist, electronVersion);
const output = path.resolve(projectDir, config.directories.output);
assert.equal(path.dirname(output), path.join(projectDir, "release"));
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.mkdirSync(output);
await build({ projectDir, config, targets: Platform.WINDOWS.createTarget("nsis", Arch.x64), publish: "never" });
