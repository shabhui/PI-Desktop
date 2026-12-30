import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Apply the pinned upstream script only to the new personal-package staging tree. */
export async function patchUnwrappedRuntime(context) {
  assert.equal(context.electronPlatformName, "win32", "Personal packaging hook is Windows-only");
  const runtime = path.join(context.appOutDir, "resources/agent-runtime");
  const entry = fs.readFileSync(path.join(runtime, "sidecar.js"), "utf8");
  assert(!fs.existsSync(path.join(runtime, "sidecar.orig.js")) && !entry.startsWith("// PI-Desktop injection bootstrap"),
    "Runtime already wrapped; use a freshly bundled runtime");
  const script = fileURLToPath(new URL("./third-party/pi-desktop-patches/fix-split-toolcalls.py", import.meta.url));
  const result = spawnSync(process.env.PI_DESKTOP_PATCH_PYTHON || "python", [script, "--dir", context.appOutDir], {
    env: { ...process.env, PYTHONUTF8: "1" },
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 256 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `Upstream Responses patch failed: ${result.stdout}${result.stderr}`);
  console.log(result.stdout.trim());
}

export default async function afterPack(context) {
  await patchUnwrappedRuntime(context);
  const { default: bootstrap } = await import("./runtime-bootstrap.mjs");
  await bootstrap(context);
}
