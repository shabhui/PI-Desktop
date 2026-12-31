import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import afterPack, {
  PERSONAL_INJECTOR,
  personalBootstrapSource,
  wrapPersonalRuntime,
} from "../../../personal-edition/runtime-bootstrap.mjs";

import { fileURLToPath, pathToFileURL } from "node:url";
import { personalWindowsBuilderConfig, publicWindowsBuilderOverrides } from "../../../personal-edition/windows-builder-config.mjs";
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "personal-bootstrap-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runtime = path.join(directory, "resources", "agent-runtime");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module" }));
  return { directory, runtime, entry: path.join(runtime, "sidecar.js") };
}

function run(entry) {
  const result = spawnSync(process.execPath, [entry], {
    env: process.env,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("personal bootstrap preserves fresh runtime bytes and precedes its static dependencies", (t) => {
  const { directory, runtime, entry } = fixture(t);
  const injector = path.join(directory, "synthetic-injector.mjs");
  fs.writeFileSync(injector, 'globalThis.bootstrapTrace = ["injector"];\n');
  fs.writeFileSync(path.join(runtime, "dependency.mjs"), 'globalThis.bootstrapTrace.push("dependency");\n');
  const source = Buffer.from('import "./dependency.mjs";\nglobalThis.bootstrapTrace.push("runtime");\nconsole.log(JSON.stringify(globalThis.bootstrapTrace));\n');
  fs.writeFileSync(entry, source);

  const wrapped = wrapPersonalRuntime(runtime, injector);

  assert.deepEqual(fs.readFileSync(wrapped.original), source);
  assert.equal(fs.readFileSync(entry, "utf8"), personalBootstrapSource(injector));
  assert.deepEqual(JSON.parse(run(entry).stdout), ["injector", "dependency", "runtime"]);
});

test("an injector failure is logged and the new runtime still starts", (t) => {
  const { directory, runtime, entry } = fixture(t);
  const injector = path.join(directory, "failing-injector.mjs");
  fs.writeFileSync(injector, 'throw new Error("synthetic injection failure");\n');
  fs.writeFileSync(entry, 'console.log("fresh runtime started");\n');
  wrapPersonalRuntime(runtime, injector);

  const result = run(entry);

  assert.equal(result.stdout.trim(), "fresh runtime started");
  assert.match(result.stderr, /\[pi-inject:local\.pi-masquerade-lite\] bootstrap failed: synthetic injection failure/);
});

test("an unavailable local injector retains the fallback startup contract", (t) => {
  const { directory, runtime, entry } = fixture(t);
  fs.writeFileSync(entry, 'console.log("runtime without injection");\n');
  wrapPersonalRuntime(runtime, path.join(directory, "missing-injector.mjs"));

  const result = run(entry);

  assert.equal(result.stdout.trim(), "runtime without injection");
  assert.match(result.stderr, /bootstrap failed:/);
});

test("wrapping refuses an existing preserved runtime without changing either file", (t) => {
  const { directory, runtime, entry } = fixture(t);
  const injector = path.join(directory, "unused.mjs");
  fs.writeFileSync(entry, "export const freshRuntime = true;\n");
  const first = wrapPersonalRuntime(runtime, injector);
  const wrapper = fs.readFileSync(entry);
  const original = fs.readFileSync(first.original);

  assert.throws(() => wrapPersonalRuntime(runtime, injector), /refusing to overwrite/);
  assert.deepEqual(fs.readFileSync(entry), wrapper);
  assert.deepEqual(fs.readFileSync(first.original), original);
});

test("wrapping refuses an orphaned wrapper or a non-file entry", (t) => {
  const { runtime, entry } = fixture(t);
  fs.writeFileSync(entry, personalBootstrapSource());
  assert.throws(() => wrapPersonalRuntime(runtime), /already wrapped/);
  assert.equal(fs.existsSync(path.join(runtime, "sidecar.orig.js")), false);
  fs.unlinkSync(entry);
  fs.mkdirSync(entry);
  assert.throws(() => wrapPersonalRuntime(runtime), /freshly built runtime entry/);
});

test("the Windows afterPack hook wraps only the fresh staged fixture", async (t) => {
  const { directory, runtime, entry } = fixture(t);
  const source = "export const freshlyStaged = true;\n";
  fs.writeFileSync(entry, source);
  await assert.rejects(afterPack({ appOutDir: directory, electronPlatformName: "linux" }), /Windows-only/);
  assert.equal(fs.readFileSync(entry, "utf8"), source);

  await afterPack({ appOutDir: directory, electronPlatformName: "win32" });

  assert.equal(fs.readFileSync(entry, "utf8"), personalBootstrapSource(PERSONAL_INJECTOR));
  assert.equal(fs.readFileSync(path.join(runtime, "sidecar.orig.js"), "utf8"), source);
});

test("the personal packaging overlay installs the hook without replacing unrelated build settings", async (t) => {
  const { directory, runtime, entry } = fixture(t);
  fs.writeFileSync(entry, "export const currentBuild = true;\n");
  const chunks = path.join(runtime, "chunks");
  const sourceChunks = new URL("../../../packages/agent-runtime/dist-bundle/chunks/", import.meta.url);
  fs.cpSync(sourceChunks, chunks, { recursive: true, errorOnExist: true, force: false });
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const original = structuredClone(manifest.build);
  const config = personalWindowsBuilderConfig(manifest.build);

  assert.deepEqual(manifest.build, original);
  assert.deepEqual(config.extraResources.slice(0, original.extraResources.length), original.extraResources);
  const notice = config.extraResources.find(item => item.to === "third-party/magpie-casa-gemini-compat.LICENSE");
  assert(notice);
  const license = fs.readFileSync(notice.from, "utf8");
  assert(license.startsWith("MIT "));
  assert(license.includes("2026 alanbulan"));
  assert(Buffer.byteLength(license) >= 800, "Ship the complete upstream license, not only its title");
  assert.deepEqual(config.win, original.win);
  assert.equal(config.nsis.runAfterFinish, false);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
  const hook = (await import(pathToFileURL(config.afterPack).href)).default;
  await hook({ appOutDir: directory, electronPlatformName: "win32" });
  assert.equal(fs.readFileSync(entry, "utf8"), personalBootstrapSource());
  assert.equal(fs.readFileSync(path.join(runtime, "sidecar.orig.js"), "utf8"), "export const currentBuild = true;\n");
  const e2e = new URL("../../../personal-edition/third-party/pi-desktop-patches/e2e.mjs", import.meta.url);
  const checked = spawnSync(process.execPath, [fileURLToPath(e2e), chunks], {
    env: process.env, encoding: "utf8", timeout: 15000, maxBuffer: 128 * 1024,
  });
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /all cases passed/);
  const originals = fs.readdirSync(chunks).filter(name => name.endsWith(".js.orig"));
  assert.equal(originals.length, 1);
  const originalName = originals[0].slice(0, -5);
  assert.deepEqual(fs.readFileSync(path.join(chunks, originals[0])), fs.readFileSync(new URL(originalName, sourceChunks)));
  assert(config.extraResources.some(item => item.to === "third-party/pi-desktop-patches"));
});

test("the personal overlay does not silently discard another packaging hook", () => {
  assert.throws(() => personalWindowsBuilderConfig({ afterPack: "another-hook.mjs" }), /composed explicitly/);
});

test("the public installer patches the parser without wrapping the runtime or loading a local script", async (context) => {
  const { directory, runtime, entry } = fixture(context);
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const original = structuredClone(manifest.build);
  const config = publicWindowsBuilderOverrides(manifest, "local-electron", "43.6.0");
  assert.deepEqual(manifest.build, original);
  assert.equal(config.publish, undefined);
  assert.equal(config.win.extraResources, undefined);
  assert.equal(config.extraResources.length, 2);
  assert.notEqual(config.win.signAndEditExecutable, false);
  assert.equal(config.win.signExecutable, false);
  assert.equal(config.npmRebuild, false);
  assert.equal(config.electronDist, "local-electron");
  assert.equal(config.electronVersion, "43.6.0");
  assert.equal(config.directories.output, `release/personal-magpie-${manifest.version}-hotfix.2-public-x64`);
  assert.equal(config.nsis.artifactName, "PI-Desktop-Personal-Magpie-Setup-${version}-hotfix.2-x64.${ext}");
  assert.equal(config.appId, undefined);
  assert.equal(config.productName, undefined);
  assert.equal(config.win.executableName, undefined);
  assert.equal(config.nsis.guid, undefined);
  assert.equal(config.nsis.perMachine, undefined);
  assert.equal(config.nsis.runAfterFinish, false);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
  assert.equal(config.extraMetadata, undefined);
  assert(config.extraResources.some(item => item.to === "third-party/magpie-casa-gemini-compat.LICENSE"));
  assert(config.extraResources.some(item => item.to === "third-party/pi-desktop-patches" && item.filter.includes("LICENSE")));

  const source = Buffer.from('console.log("unwrapped runtime");\n');
  fs.writeFileSync(entry, source);
  const chunks = path.join(runtime, "chunks");
  fs.cpSync(new URL("../../../packages/agent-runtime/dist-bundle/chunks/", import.meta.url), chunks, { recursive: true });
  const staging = { appOutDir: directory, electronPlatformName: "win32" };
  await config.afterPack(staging);
  assert.deepEqual(fs.readFileSync(entry), source);
  assert.equal(fs.existsSync(path.join(runtime, "sidecar.orig.js")), false);
  assert.equal(fs.readdirSync(chunks).filter(name => name.endsWith(".js.orig")).length, 1);

  wrapPersonalRuntime(runtime);
  await assert.rejects(config.afterPack(staging), /already wrapped/);
});
