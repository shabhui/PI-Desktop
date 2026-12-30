import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Existing personal-edition dependency, not a bundled plugin or user profile.
export const PERSONAL_INJECTOR = fileURLToPath(new URL("../../pi-masquerade-lite/inject/register.mjs", import.meta.url));

export function personalBootstrapSource(injectorFile = PERSONAL_INJECTOR) {
  return `// PI-Desktop injection bootstrap v1; original bytes are in sidecar.orig.js.
try {
  await import(${JSON.stringify(pathToFileURL(injectorFile).href)});
} catch (error) {
  console.error("[pi-inject:local.pi-masquerade-lite] bootstrap failed:", (error && error.message) || String(error));
}
await import('./sidecar.orig.js');
`;
}

/** Wrap only a newly staged runtime, never an installed application or old payload. */
export function wrapPersonalRuntime(runtimeDirectory, injectorFile = PERSONAL_INJECTOR) {
  const entry = path.join(runtimeDirectory, "sidecar.js");
  const original = path.join(runtimeDirectory, "sidecar.orig.js");
  assert(fs.lstatSync(entry).isFile(), "Expected a freshly built runtime entry");
  assert(!fs.existsSync(original), "Runtime already has an original entry; refusing to overwrite it");
  assert(!fs.readFileSync(entry, "utf8").startsWith("// PI-Desktop injection bootstrap"), "Runtime is already wrapped");
  fs.renameSync(entry, original);
  try {
    fs.writeFileSync(entry, personalBootstrapSource(injectorFile), { flag: "wx" });
  } catch (error) {
    if (!fs.existsSync(entry)) fs.renameSync(original, entry);
    throw error;
  }
  return { entry, original, injectorFile };
}

/** electron-builder afterPack hook; opt in only for this personal Windows package. */
export default async function afterPack(context) {
  assert.equal(context.electronPlatformName, "win32", "Personal bootstrap hook is Windows-only");
  wrapPersonalRuntime(path.join(context.appOutDir, "resources/agent-runtime"));
}
