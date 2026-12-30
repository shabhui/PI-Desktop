import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import ts from "typescript";
import { IPC } from "../../../packages/shared/src/protocol.ts";

function load(relative, imports) {
  const source = readFileSync(new URL(relative, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}
const definitions = load("../../../packages/agent-runtime/src/subagent-definitions.ts", {
  "node:fs/promises": {}, "node:os": {}, "node:path": {},
  "@pi-desktop/shared": {}, "./model-capabilities.js": {},
});
const recovery = load("../electron/main/runtime/crash-recovery.ts", {});
const supervisor = load("../../../packages/host-runtime/src/runtime-supervisor.ts", {});

function sidecarHarness(overrides = {}) {
  class Sidecar {
    onNotification(fn) { this.notify = fn; }
    onExit(fn) { this.exit = fn; }
    setHost() {}
    setProjectInstructionResolver() {}
    setTrustedExtensionBridge() {}
    setVendorAuthResolver(fn) { this.auth = fn; }
    setSubagentModelResolver(fn) { this.resolve = fn; }
    setLocalTool() {}
    addVendorAuthBinding(sessionId, providerId) { this.bindings.push([sessionId, providerId]); }
    bindings = [];
    call = async () => ({});
  }
  const { createSidecarRuntime } = load("../electron/main/runtime/sidecar.ts", {
    "@pi-desktop/shared": { IPC },
    "@pi-desktop/agent-runtime": { ...definitions, classifySidecarCrash: () => ({ kind: "unknown" }),
      sidecarCrashErrorCode: () => "HOST_UNAVAILABLE" },
    "./crash-recovery": recovery,
    "../lan-webui/agent-tap": load("../electron/main/lan-webui/agent-tap.ts", {}),
    "../builtin-skills": {}, "../services/image-generation-service": { createImageGenerationTool: () => null },
    "../computer-use/service": { createComputerUseTool: () => null }, "../computer-use/provider": {},
    "../plugin-dev-tools": { registerPluginDevTools() {} }, "../browser-view": {},
    "../models-dev-catalog": { catalogModelConfigFor: () => ({ input: ["text"] }) },
    "../agent-sidecar": { AgentSidecar: Sidecar }, "../endpoint-policy": {},
    "../oauth": { OAUTH_AUTH_KIND: "oauth" }, "../logger": { summarizeToolResult: () => ({}) },
    "../skill-document": {}, "../network-proxy": { currentSystemProxyRelayUrl: () => null },
  });
  const published = []; const restarts = []; const finished = [];
  const runtimeState = { sidecar: null, host: { call: async () => ({}) } };
  const activeTurns = new Map([["foreground", "one"], ["background", "two"]]);
  const runtime = createSidecarRuntime({
    runtimeState, activeTurns, steeringReplies: new Set(), approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(), inflightCheckpointer: { flush: async () => {}, settle() {} },
    logger: { app() {}, flushChild() {}, child() {} },
    sendToRenderer: (...value) => published.push(value), persistAgentEvent: () => undefined,
    finishTurn: async (sessionId, _status, _code, { turnId }) => {
      finished.push([sessionId, turnId]);
      if (activeTurns.get(sessionId) === turnId) activeTurns.delete(sessionId);
    },
    finishApprovedExecution: async () => {}, superviseRestart: async () => restarts.push([...activeTurns]),
    isStaleTerminalEvent: () => false, isQuitting: () => false,
    vendorOAuth: { bindingFor: async () => ({ modelConfig: { input: ["text"] } }) },
    listRuntimeProviders: async () => [], modelsDevCatalog: { ensureLoaded: async () => {}, configureAccount() {} },
    effectiveSubagentModelConfig: () => ({ modelConfig: {}, capabilities: { supportedThinkingLevels: ["off"] } }),
    currentNetworkProxy: () => null, sessionProjects: new Map(), agentExtensions: {}, ...overrides,
  });
  return { runtime, runtimeState, activeTurns, published, restarts, finished, Sidecar };
}

test("Main sidecar restart is held until every crashed owner has settled", async () => {
  const blocked = Promise.withResolvers();
  const h = sidecarHarness({ inflightCheckpointer: { flush: async (id) => { if (id === "foreground") await blocked.promise; }, settle() {} } });
  const s = new h.Sidecar(); h.runtimeState.sidecar = s; h.runtime.wireSidecar(s);
  s.exit({ intentional: false, code: 1, stderrTail: "synthetic crash" });
  await setImmediate();
  assert.deepEqual(h.restarts, []);
  blocked.resolve(); await setImmediate(); await setImmediate();
  assert.deepEqual(h.restarts, [[]]);
  assert.equal(h.finished.length, 2);
});

test("all notifications from a retired sidecar are ignored", () => {
  const h = sidecarHarness(); const old = new h.Sidecar();
  h.runtime.wireSidecar(old); h.runtimeState.sidecar = new h.Sidecar();
  old.notify("native.agent.event", { sessionId: "native-pi:old", event: { type: "agent_end" } });
  assert.deepEqual(h.published, []);
});

test("Main reconciliation preserves a newer owner after a delayed idle status", async () => {
  const blocked = Promise.withResolvers(); const h = sidecarHarness(); const s = new h.Sidecar();
  h.runtimeState.sidecar = s;
  s.call = async (_method, { sessionId }) => {
    if (sessionId === "foreground") await blocked.promise;
    return { status: { sessionId, isRunning: false } };
  };
  const pending = h.runtime.reconcileActiveTurns?.();
  assert.ok(pending, "Main reconciliation is wired");
  await setImmediate(); h.activeTurns.set("foreground", "new"); blocked.resolve(); await pending;
  assert.deepEqual(h.finished, [["background", "two"]]);
  assert.equal(h.activeTurns.get("foreground"), "new");
});

test("fresh Main model authorization binds OAuth only to the requesting session and refuses revocation", async () => {
  const provider = { id: "account", name: "Vendor", vendorKey: "vendor", enabled: true, authKind: "oauth",
    models: [{ id: "model", availableForSubagents: true }] };
  const h = sidecarHarness({ listRuntimeProviders: async () => [provider] });
  await h.runtime.startSidecar(); const s = h.runtimeState.sidecar;
  assert.equal((await s.resolve("vendor/model", "parent-session")).id, "account");
  assert.deepEqual(s.bindings, [["parent-session", "account"]]);
  provider.models[0].availableForSubagents = false;
  await assert.rejects(s.resolve("vendor/model", "parent-session"), /not enabled for delegation/);
  assert.deepEqual(s.bindings, [["parent-session", "account"]]);
});

test("lifecycle reconciles orphaned turns before draining approved plans", async () => {
  const order = []; const blocked = Promise.withResolvers();
  const { createRuntimeLifecycle } = load("../electron/main/runtime/lifecycle.ts", {
    "node:fs": {}, "node:path": {}, "@pi-desktop/shared": { IPC }, "../linux-glibc": { isGlibcUnsupportedError: () => false },
    "../host-boot-diagnostics": { schemaTooNewOf: () => null }, "../plugin-display-locale": {},
    "@pi-desktop/host-runtime": { RuntimeSupervisor: class extends supervisor.RuntimeSupervisor {
      constructor(options) { super({ ...options, sleep: async () => {} }); }
    } },
  });
  const lifecycle = createRuntimeLifecycle({
    runtimeState: {}, startSidecar: async () => order.push("started"), startHost: async () => {},
    reconcileAgentTurns: async () => { order.push("reconcile"); await blocked.promise; },
    drainApprovedPlanExecutions: async () => order.push("drained"), isQuitting: () => false,
    logger: { app() {} }, sendToRenderer() {},
  });
  const pending = lifecycle.superviseRestart("sidecar"); await setImmediate();
  assert.deepEqual(order, ["started", "reconcile"]);
  blocked.resolve(); await pending; assert.deepEqual(order, ["started", "reconcile", "drained"]);
});
