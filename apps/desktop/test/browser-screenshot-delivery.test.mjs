import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { browserFixture, JPEG, JPEG_BYTES } from "./helpers/browser-screenshot-fixture.mjs";

const requireRuntime = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url));
const { createJiti } = requireRuntime("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true, fsCache: false });
const { DesktopAgentRuntime } = await jiti.import("../../../packages/agent-runtime/src/runtime.ts");
const { genericModelConfig } = await jiti.import("../../../packages/agent-runtime/src/model-capabilities.ts");
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createHostRuntime } = await import("../electron/main/runtime/host.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const pluginDir = fileURLToPath(new URL("../resources/plugins/pi.browser", import.meta.url));
const SESSION = "requesting-session", TURN = "requesting-turn";
const json = (value) => JSON.parse(JSON.stringify(value));

async function pluginFixture(t, options = {}) {
  const browser = await browserFixture(t, options);
  const sessionIds = [];
  const plugins = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: (message) => { if (child.connected) child.send(json(message)); },
        onMessage: (handler) => child.on("message", handler),
        onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
    ...(options.missingService ? {} : { browser: {
      screenshot: (input, sessionId) => { sessionIds.push(sessionId); return browser.host.screenshot(input, sessionId); },
      cdp: (method, params) => browser.host.cdpCommand(method, params),
      click: (uid) => browser.host.click(uid),
      fill: (uid, text) => browser.host.fill(uid, text),
      evaluate: (expression) => browser.host.evaluate(expression),
    } }),
  });
  t.after(() => plugins.unload("pi.browser"));
  await plugins.loadFromPath(pluginDir, options.permissions || ["ui.view", "agent.tool.register", "browser.cdp"]);
  const tool = plugins.getTools().find((tool) => tool.name === "Browser");
  assert.equal(tool?.fullName, "plugin_pi_browser_Browser");
  return { ...browser, plugins, tool, sessionIds };
}

// The loopback replaces the Rust/native RPC transport, not the JS receiver or
// tool execution. JSON round-trips model the content-preserving Rust boundary.
function hostFixture(plugins) {
  const activeTurns = new Map([[SESSION, TURN]]);
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  let notify;
  const pending = new Map(), resolutions = [], executions = [];
  const host = {
    onNotification: (handler) => { notify = handler; },
    onExit() {},
    async call(method, params) {
      if (method === "tools.fileBatchCapabilities") return { version: 1, supported: true };
      if (method === "session.appendMessage") return undefined;
      if (method === "plugins.resolveExecution") {
        const result = json(params); resolutions.push(result);
        pending.get(result.executionId)(result); pending.delete(result.executionId);
        return { ok: true };
      }
      assert.equal(method, "tools.execute", `unexpected host method: ${method}`);
      executions.push(json(params));
      const executionId = `execution-${executions.length}`;
      return new Promise((resolve) => {
        pending.set(executionId, resolve);
        notify("plugins.execute", json({ ...params, executionId }));
      });
    },
  };
  const receiver = createHostRuntime({
    runtimeState: { host, sidecar: null, agentHostBridge: null }, dataDir: "/fixture-unused",
    logger: { app() {}, child: () => ({ app() {} }), flushChild() {} },
    persistenceOutbox: { size: () => 0, flush: async () => undefined },
    activeToolCalls: new Map(), activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    sessionProjects: new Map(), plugins, userMcp: { callTool: async () => null },
    pluginActiveInProject: () => true, sendToRenderer() {}, emitAgentEvent() {},
    togglePluginLauncher: async () => undefined, finishTurn: async () => undefined,
    isTurnDispatchable: coordination.isTurnDispatchable, finishApprovedExecution: async () => undefined,
    activeTurns, approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    importLegacyScheduled: async () => undefined, superviseRestart: async () => undefined, isQuitting: () => false,
  });
  receiver.wireHost(host);
  return { host, resolutions, executions };
}

function completion(step, toolName, args) {
  const delta = step < 2 ? {
    role: "assistant", tool_calls: [{ index: 0, id: `call_${step}`, type: "function", function: {
      name: step === 0 ? "ToolSearch" : toolName,
      arguments: JSON.stringify(step === 0 ? { query: "browser" } : args),
    } }],
  } : { role: "assistant", content: "Screenshot inspected." };
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-vision", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  return new Response(chunk(delta, null) + chunk({}, step < 2 ? "tool_calls" : "stop") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
function anthropic(step, toolName, args) {
  const event = (type, value) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
  let stream = event("message_start", { message: { id: "fixture", type: "message", role: "assistant", model: "fixture-vision", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  if (step < 2) {
    stream += event("content_block_start", { index: 0, content_block: { type: "tool_use", id: `call_${step}`, name: step === 0 ? "ToolSearch" : toolName, input: {} } });
    stream += event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step === 0 ? { query: "browser" } : args) } });
  } else {
    stream += event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    stream += event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Screenshot inspected." } });
  }
  stream += event("content_block_stop", { index: 0 });
  stream += event("message_delta", { delta: { stop_reason: step < 2 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
  stream += event("message_stop", {});
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
function visualBytes(payload) {
  const images = [];
  function walk(value) {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== "object") return;
    if (value.type === "image_url") {
      assert.match(value.image_url.url, /^data:image\/jpeg;base64,/);
      images.push(Buffer.from(value.image_url.url.split(",")[1], "base64"));
    } else if (value.type === "image") {
      assert.equal(value.source.type, "base64"); assert.equal(value.source.media_type, "image/jpeg");
      images.push(Buffer.from(value.source.data, "base64"));
    }
    Object.values(value).forEach(walk);
  }
  walk(payload.messages);
  return images;
}

async function runFlow(t, options = {}) {
  const f = await pluginFixture(t, options), bridge = hostFixture(f.plugins);
  const requests = [], events = [];
  const style = options.style || "chat_completions";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    try {
      const target = typeof url === "string" || url instanceof URL ? String(url) : url.url;
      assert.equal(target, `http://127.0.0.1:1/v1/${style === "anthropic_messages" ? "messages?beta=true" : "chat/completions"}`, "only the expected loopback adapter request may be intercepted");
      const step = requests.length;
      requests.push(JSON.parse(init?.body ?? await url.text()));
      assert.ok(step < 3, "unexpected provider retry or tool round");
      return (style === "anthropic_messages" ? anthropic : completion)(step, f.tool.fullName, options.args || { action: "screenshot", fullPage: true });
    } catch (error) {
      t.diagnostic(`Fixture provider fetch failed (${Object.prototype.toString.call(url)}): ${error}`);
      throw error;
    }
  });
  const modelConfig = genericModelConfig("fixture-vision");
  if (options.vision !== false) {
    modelConfig.input = ["text", "image"];
    modelConfig.modalities.input = ["text", "image"];
  }
  const runtime = new DesktopAgentRuntime({
    sessionId: SESSION, turnId: TURN, mode: options.mode || "agent", host: bridge.host,
    thinkingLevel: "off", systemPrompt: "Use ToolSearch, then Browser screenshot, and inspect the pixels.",
    provider: { id: "fixture", name: "Fixture", modelId: "fixture-vision", baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture-only", apiStyle: style, modelConfig, supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    pluginTools: [{ name: f.tool.fullName, description: f.tool.description, parameters: f.tool.schema, risk: f.tool.risk, planSafeActions: f.tool.planSafeActions }],
    onEvent: (event) => events.push(event),
  });
  t.after(() => runtime.dispose());
  await runtime.prompt("Inspect the pink pixels in the Browser screenshot.", undefined, TURN);
  assert.equal(requests.length, 3, JSON.stringify(events.filter((e) => e.event.type === "error")));
  assert.equal(bridge.executions.length, 1, "ToolSearch must activate the real bundled tool before capture");
  assert.equal(bridge.executions[0].sessionId, SESSION);
  assert.equal(bridge.executions[0].turnId, TURN);
  return { ...f, ...bridge, requests, events };
}

for (const style of ["chat_completions", "anthropic_messages"]) {
  test(`bundled Browser pixels reach the requesting model's ${style} visual request, not JSON/text`, { timeout: 20000 }, async (t) => {
    const f = await runFlow(t, { style });
    const images = visualBytes(f.requests[2]);
    assert.equal(images.length, 1);
    assert.deepEqual(images[0], JPEG_BYTES, "actual JPEG bytes must survive plugin child, host receiver and provider serializer");
    assert.deepEqual(f.sessionIds, [SESSION]);
    assert.equal(f.resolutions[0].content.images[0].data, JPEG);
    const text = f.requests[2].messages.flatMap((message) => typeof message.content === "string" ? [message.content] : []).join("\n");
    assert.equal(text.includes(JPEG), false, "base64 in a tool's text is not visual context");
    assert.equal(f.resolutions[0].ok, true);
  });
}

for (const mode of ["plan", "goal"]) {
  test(`${mode} retains the real bundled Browser mode denial`, { timeout: 20000 }, async (t) => {
    const f = await pluginFixture(t);
    // The current child registration omits planSafeActions. Do not widen
    // mode access as part of screenshot hardening (ADR 0211 drift).
    for (const action of ["navigate", "snapshot", "screenshot", "console", "click", "fill", "evaluate", "cdp"]) {
      await assert.rejects(f.tool.execute({ action }, { sessionId: SESSION, turnId: TURN, mode }), { code: "PERMISSION_DENIED" });
    }
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.sessionIds, []);
  });
}

test("text-only model keeps screenshot text but does not receive an unsupported visual block", { timeout: 20000 }, async (t) => {
  const f = await runFlow(t, { vision: false });
  assert.deepEqual(visualBytes(f.requests[2]), []);
  assert.match(JSON.stringify(f.requests[2].messages), /Captured screenshot/);
  assert.equal(JSON.stringify(f.requests[2].messages).includes(JPEG), false);
});

for (const [name, options, message] of [
  ["malformed capture", { reply: (method) => method === "Page.captureScreenshot" ? { data: "not image bytes" } : undefined }, /screenshot/i],
  ["native CDP failure", { reply: (method) => { if (method === "Page.captureScreenshot") throw new Error("native capture failed"); } }, /native capture failed/],
  ["missing browser host", { missingService: true }, /browser host missing/],
  ["unconnected session", { available: false }, /No Browser page is connected to this session\. Navigate or open a preview first\./],
  ["ungranted browser permission", { permissions: ["ui.view", "agent.tool.register"] }, /missing permission: browser.cdp/],
]) {
  test(`${name} returns a real tool error to the model without image blocks`, { timeout: 20000 }, async (t) => {
    const f = await runFlow(t, options);
    assert.equal(f.resolutions[0].ok, false);
    assert.match(JSON.stringify(f.requests[2].messages), message);
    assert.deepEqual(visualBytes(f.requests[2]), []);
    assert.equal(f.resolutions[0].errorCode, name === "ungranted browser permission" ? "PERMISSION_DENIED" : "TOOL_FAILED");
  });
}
