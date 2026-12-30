import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const temporary = await mkdtemp(join(root, "apps/desktop/.native-file-e2e-"));
try {
  const project = join(temporary, "native-project");
  await mkdir(project);
  await writeFile(join(project, "note.md"), "NATIVE FILE CONTENT");
  const local = join(temporary, "local-project");
  await mkdir(join(local, "output #1"), { recursive: true });
  await writeFile(join(local, "note.md"), "LOCAL FILE CONTENT");
  await writeFile(join(local, "output #1", "100% 对照 [ok].png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5DILsAAAAASUVORK5CYII=", "base64"));
  await build({ entryPoints: [join(root, "apps/desktop/electron/main/ipc/workspace-ipc.ts")], outfile: join(temporary, "workspace.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", nodePaths: [join(root, "apps/desktop/node_modules")] });
  await build({ entryPoints: [join(root, "scripts/e2e/chat-file-links.ts")], outfile: join(temporary, "chat-links.mjs"), bundle: true, platform: "node", format: "esm", packages: "external", nodePaths: [join(root, "apps/desktop/node_modules")] });
  await writeFile(join(temporary, "main.cjs"), `
const assert = require("node:assert/strict");
const { app } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");


app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const { IPC } = await import("@pi-desktop/shared");
  const { registerWorkspaceIpc } = await import("./workspace.mjs");
  const { renderChatFileRefs } = await import("./chat-links.mjs");
  const handlers = new Map();
  const host = { async call(method, input) {
    if (method === "session.getMetadata") {
      assert.deepEqual(input, { id: "desktop-fixture" });
      return { session: { projectPath: join(__dirname, "local-project") } };
    }
    if (method === "session.getScratchPath") {
      assert.deepEqual(input, { sessionId: "desktop-fixture" });
      return { path: join(__dirname, "data", "scratch", input.sessionId) };
    }
    assert.ok(!method.startsWith("session."), "unexpected history read");
    if (method === "project.groups.list") return { groups: [] };
    assert.fail("Unexpected Host request: " + method);
  } };
  const sidecar = { async call(method, input) {
    assert.equal(method, "native.session.get");
    if (input.id === "native-pi:missing") return { session: null };
    assert.equal(input.id, "native-pi:fixture");
    return { session: { projectPath: join(__dirname, "native-project"), source: "pi-native" } };
  } };
  registerWorkspaceIpc({
    registrar: { handle: (name, fn) => handlers.set(name, fn), handleWithEvent: (name, fn) => handlers.set(name, input => fn({}, input)), assertMainWindowSender() {} },
    getHost: () => host, getSidecar: () => sidecar, dataDir: join(__dirname, "data"),
    plugins: {}, browserHost: {}, currentWorkspacePath: () => "C:/unrelated-selected-project",
  });
  const sessionId = "native-pi:fixture";
  const listing = await handlers.get(IPC.invoke.fsList)({ sessionId });
  assert.ok(listing.entries.some(entry => entry.name === "note.md"));
  const file = await handlers.get(IPC.invoke.fsRead)({ sessionId, path: "note.md" });
  assert.equal(file.content, "NATIVE FILE CONTENT");
  const resolved = await handlers.get(IPC.invoke.fsResolveRef)({ sessionId, ref: "note.md" });
  assert.equal(resolved.match.absolutePath, join(__dirname, "native-project", "note.md"));
  await assert.rejects(handlers.get(IPC.invoke.fsRead)({ sessionId: "native-pi:missing", path: "note.md" }), { errorCode: "NOT_FOUND" });
  const desktop = { sessionId: "desktop-fixture" };
  const localFile = await handlers.get(IPC.invoke.fsRead)({ ...desktop, path: "note.md" });
  assert.equal(localFile.content, "LOCAL FILE CONTENT");
  const absolute = join(__dirname, "local-project", "output #1", "100% 对照 [ok].png");
  const mixed = join(__dirname, "local-project") + "/output #1/100% 对照 [ok].png";
  const spellings = process.platform === "win32" ? [mixed, "/" + mixed, "\\\\" + absolute] : [mixed];
  for (const destination of [...spellings, "<" + absolute + ">", pathToFileURL(absolute).href]) {
    const refs = renderChatFileRefs(destination, join(__dirname, "local-project"));
    assert.ok(refs.link && refs.image);
    assert.equal(refs.link, refs.image);
    const match = await handlers.get(IPC.invoke.fsResolveRef)({ ...desktop, ref: refs.link });
    assert.equal(match.match?.absolutePath, absolute);
    const image = await handlers.get(IPC.invoke.fsReadImageDataUrl)({ ...desktop, ref: refs.image });
    assert.equal(image.kind, "image");
    assert.ok(image.dataUrl.startsWith("data:image/png;base64,"));
  }
  console.log("NATIVE_WORKSPACE_FILES_E2E_OK");
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
`);
  const binary = resolveElectronBinary(root).electronBinary;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(binary, [join(temporary, "main.cjs")], { windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const timer = setTimeout(() => child.kill(), 60_000);
  const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  clearTimeout(timer);
  assert.equal(code, 0, output);
  assert.match(output, /NATIVE_WORKSPACE_FILES_E2E_OK/);
  console.log("Native workspace file IPC E2E passed");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
