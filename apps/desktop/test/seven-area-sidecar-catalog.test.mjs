import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { IPC } from "../../../packages/shared/src/protocol.ts";
import { subagentProviderPart } from "@pi-desktop/agent-runtime";

function load(relative, imports, extra = "", processStub = process) {
  const source = readFileSync(new URL(relative, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source + extra, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", "process", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
    return imports[id];
  }, module.exports, module, processStub);
  return module.exports;
}

function sidecarHarness() {
  const instances = [];
  class Runtime {
    constructor(options) { this.options = options; this.status = { isRunning: false }; this.catalog = options.subagentModelKeys; instances.push(this); }
    getStatus() { return this.status; }
    firstMismatch(config) { this.matchConfig = config; return null; }
    async loadTrustedExtensions() {}
    setSubagentModels(providers, keys) { this.providers = providers; this.catalog = keys; }
    refreshSubagentModelCatalog(keys) { this.catalog = keys; }
    setPluginSkills() {} setCompactionSettings() {} setInfiniteProviderRetry() {}
    setBackgroundJobContinuationEnabled() {} setFastMode() {} setMode() {}
    requestPause(id) { this.pauseId = id; return { requested: id === "turn-one" }; }
    continuePausedTurn(id) { this.continueId = id; return { continued: id === "turn-one" }; }
    async compactManually(range) { this.range = range; }
  }
  class HostProxy { async call(method) { assert.equal(method, "session.get"); return { session: { messages: [] } }; } }
  const api = load("../../../packages/agent-runtime/src/sidecar.ts", {
    "node:crypto": { randomUUID: () => "fixture-id" },
    "./mcp-tool-selection.js": {}, "./parent-host-proxy.js": { ParentHostProxy: HostProxy },
    "./model-capabilities.js": { visionFromModelConfig: () => false },
    "./attachment-history.js": { hydrateAttachmentHistory: async (messages) => messages },
    "./agent-errors.js": {}, "./local-request-errors.js": {}, "./runtime.js": { DesktopAgentRuntime: Runtime },
    "./sidecar-config.js": { normalizeSupportedThinkingLevels: (levels) => levels ?? ["off"], normalizeThinkingLevel: () => "off" },
    "./turn-target.js": {}, "./node-proxy.js": {}, "./system-ca.js": { applyAdditiveDefaultCaCertificates() {} },
    "./native-pi-session-id.js": { NATIVE_PI_SESSION_PREFIX: "native-pi:" },
    "./modes/mode-params.js": { parseModeLaunchParams: () => ({ mode: "agent" }) },
    "./provider-request-concurrency.js": {},
    "@pi-desktop/shared": { OAUTH_AUTH_KIND: "oauth", isCommandShellOption: () => true, readNdjsonLines() {} },
  }, "\nexport { handle, runtimeFor };\n", { env: {}, stdin: {}, stderr: { write() {} }, stdout: { write() {} }, on() {} });
  const params = { sessionId: "parent", provider: { id: "account", modelId: "parent-model", authKind: "none", apiKey: "", supportsReasoning: false },
    commandShell: { id: "bash", available: true }, subagentModelKeys: ["account/allowed"],
    subagentProviders: { "account/allowed": { id: "account", modelId: "allowed", authKind: "none", apiKey: "" } },
    requireSubagentModelAuthorization: true };
  return { ...api, params, instances };
}

test("sidecar launch and warm reuse keep fresh-authorization policy and replace model bindings", async () => {
  const h = sidecarHarness(); const runtime = await h.runtimeFor(h.params);
  assert.equal(runtime.options.requireSubagentModelAuthorization, true);
  const next = { ...h.params, subagentProviders: {}, subagentModelKeys: [] };
  assert.equal(await h.runtimeFor(next), runtime);
  assert.equal(h.instances.length, 1);
  assert.equal(runtime.matchConfig.requireSubagentModelAuthorization, true);
  assert.deepEqual(runtime.providers, {});
  assert.deepEqual(runtime.catalog, []);
});

test("live catalog refresh updates warm runtimes with hints but no credential binding", async () => {
  const h = sidecarHarness(); const runtime = await h.runtimeFor(h.params);
  assert.deepEqual(await h.handle("agent.refreshSubagentModelCatalog", { keys: ["account/new", 1, "invalid"] }), { ok: true });
  assert.deepEqual(runtime.catalog, ["account/new"]);
  assert.equal(runtime.providers, undefined);
});

test("sidecar Pause and Continue forward the same owned turn and reject absent runtimes", async () => {
  const h = sidecarHarness(); const runtime = await h.runtimeFor(h.params);
  assert.deepEqual(await h.handle("agent.pause", { sessionId: "parent", turnId: "turn-one" }), { requested: true });
  assert.deepEqual(await h.handle("agent.continuePausedTurn", { sessionId: "parent", turnId: "turn-one" }), { continued: true });
  assert.equal(runtime.pauseId, "turn-one"); assert.equal(runtime.continueId, "turn-one");
  assert.deepEqual(await h.handle("agent.pause", { sessionId: "missing", turnId: "turn-one" }), { requested: false });
  assert.deepEqual(await h.handle("agent.continuePausedTurn", { sessionId: "parent", turnId: 1 }), { continued: false });
  assert.equal(runtime.continueId, "");
});

function providerHarness(listRuntimeProviders) {
  const handlers = new Map(); const catalogs = [];
  const { registerProviderIpc } = load("../electron/main/ipc/provider-ipc.ts", {
    "@pi-desktop/agent-runtime": { subagentProviderPart }, "@pi-desktop/shared": { IPC },
    "../oauth": {}, "../model-discovery": {}, "../provider-endpoint-probe": {}, "../models-dev-catalog": {},
  });
  registerProviderIpc({ registrar: { handle: (channel, fn) => handlers.set(channel, fn) }, getHost: () => ({}),
    listRuntimeProviders, enrichProviderList: async (value) => value,
    onSubagentModelCatalog: async (keys) => catalogs.push(keys), modelsDevCatalog: {}, vendorOAuth: {}, logger: {} });
  return { handlers, catalogs };
}

test("catalog refresh excludes disabled or credentialless providers and uses resolver-safe aliases", async () => {
  const base = { id: "first", name: "Vendor", vendorKey: "vendor", enabled: true, authKind: "none", models: [{ id: "allowed", availableForSubagents: true }] };
  const rows = [base, { ...base, id: "second", name: "Other", models: [{ id: "private", availableForSubagents: true }] },
    { ...base, id: "disabled", enabled: false }, { ...base, id: "no-secret", authKind: "api-key" },
    { ...base, id: "oauth", name: "OAuth", vendorKey: "oauth", authKind: "oauth", hasOauth: true }];
  const h = providerHarness(async () => rows);
  const result = await h.handlers.get(IPC.invoke.providersList)();
  assert.equal(result.providers, rows);
  assert.deepEqual(h.catalogs, [["first/allowed", "Other/private", "oauth/allowed"]]);
});

test("a delayed older provider-list response cannot overwrite the new advisory catalog", async () => {
  const blocked = Promise.withResolvers(); let reads = 0;
  const h = providerHarness(async () => ++reads === 1 ? blocked.promise : []);
  const older = h.handlers.get(IPC.invoke.providersList)();
  await h.handlers.get(IPC.invoke.providersList)();
  blocked.resolve([{ id: "old", name: "Old", enabled: true, authKind: "none", models: [{ id: "model", availableForSubagents: true }] }]);
  await older;
  assert.deepEqual(h.catalogs, [[]]);
});
