import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pixelData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
const browserToolName = "plugin_pi_browser_Browser";
const dataUrl = `data:image/png;base64,${pixelData}`;

function stream(res, request, delta, finishReason = null) {
  const body = {
    id: "browser-image-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: request.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  res.write(`data: ${JSON.stringify(body)}\n\n`);
}

test("bundled Browser screenshot bytes reach the next loopback vision-provider request", { timeout: 60_000 }, async (t) => {
  const providerRequests = [];
  const providerErrors = [];
  let screenshotIssued = false;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      providerRequests.push(request);
      res.writeHead(200, { "content-type": "text/event-stream" });

      const toolNames = request.tools?.map((tool) => tool.function?.name) ?? [];
      if (!screenshotIssued && toolNames.includes(browserToolName)) {
        screenshotIssued = true;
        stream(res, request, {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "browser-screenshot-call",
            type: "function",
            function: { name: browserToolName, arguments: JSON.stringify({ action: "screenshot" }) },
          }],
        });
        stream(res, request, {}, "tool_calls");
      } else if (!screenshotIssued && toolNames.includes("ToolSearch")) {
        stream(res, request, {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "browser-tool-search",
            type: "function",
            function: { name: "ToolSearch", arguments: JSON.stringify({ query: "Browser screenshot" }) },
          }],
        });
        stream(res, request, {}, "tool_calls");
      } else {
        stream(res, request, { role: "assistant", content: "Captured screenshot pixels reached the vision provider." });
        stream(res, request, {}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      providerErrors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const previousPi = globalThis.pi;
  const browserCalls = [];
  let registeredTool;
  globalThis.pi = {
    agent: {
      async registerTool(tool) { registeredTool = tool; },
      async unregisterTool(name) { assert.equal(name, "Browser"); },
    },
    browser: {
      async screenshot(input) {
        browserCalls.push(input);
        return { mimeType: "image/png", data: pixelData };
      },
    },
  };
  const browserPlugin = await import("../resources/plugins/pi.browser/main.js");
  await browserPlugin.onLoad();
  t.after(async () => {
    try { await browserPlugin.onUnload(); }
    finally { globalThis.pi = previousPi; }
  });
  assert.ok(registeredTool, "the bundled Browser plugin registers its tool");

  const sidecar = spawn(process.execPath, [fileURLToPath(new URL("../../../packages/agent-runtime/dist/sidecar.js", import.meta.url))], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { sidecar.kill(); });
  let stderr = "";
  sidecar.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: sidecar.stdout });
  t.after(() => lines.close());

  const pendingResponses = new Map();
  let turnEnded = false;
  let turnEndResolve;
  const ended = new Promise((resolve) => { turnEndResolve = resolve; });
  const send = (value) => sidecar.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "host.proxy") {
      const { method, params } = message.params;
      if (method === "session.get") {
        send({ id: message.id, result: { session: { messages: [] } } });
      } else if (method === "tools.fileBatchCapabilities") {
        send({ id: message.id, result: { version: 1, supported: false } });
      } else if (method === "tools.execute") {
        assert.equal(params.toolName, browserToolName);
        void registeredTool.execute(params.args).then((result) => {
          send({ id: message.id, result: { ok: true, content: result } });
        }, (error) => {
          send({ id: message.id, error: { code: -32000, message: String(error) } });
        });
      } else {
        send({ id: message.id, result: null });
      }
    } else if (message.id && pendingResponses.has(message.id)) {
      const resolve = pendingResponses.get(message.id);
      pendingResponses.delete(message.id);
      resolve(message);
    } else if (message.method === "agent.event" && message.params?.event?.type === "agent_end") {
      turnEnded = true;
      turnEndResolve();
    }
  });

  const requestId = "browser-image-turn";
  const accepted = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`sidecar admission timed out: ${stderr}`)), 15_000);
    pendingResponses.set(requestId, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    send({
      id: requestId,
      method: "agent.prompt",
      params: {
        sessionId: "browser-image-fixture",
        turnId: requestId,
        userMessageId: "browser-image-user",
        mode: "agent",
        content: "Capture the browser page and describe it.",
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        provider: {
          id: "fixture",
          modelId: "fixture",
          authKind: "none",
          apiStyle: "openai-chat",
          baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          modelConfig: { input: ["text", "image"] },
        },
        pluginTools: [{
          name: browserToolName,
          description: registeredTool.description,
          parameters: registeredTool.schema,
        }],
      },
    });
  });
  assert.equal((await accepted).result?.accepted, true, `sidecar rejected the prompt: ${stderr}`);
  let turnTimer;
  try {
    await Promise.race([
      ended,
      new Promise((_, reject) => {
        turnTimer = setTimeout(() => reject(new Error(`provider turn did not end: ${stderr}`)), 20_000);
      }),
    ]);
  } finally {
    clearTimeout(turnTimer);
  }

  assert.equal(turnEnded, true);
  assert.deepEqual(browserCalls, [{ fullPage: false }]);
  assert.equal(providerErrors.length, 0, providerErrors.map(String).join("\n"));
  assert.ok(providerRequests.length >= 2, "the sidecar sends the screenshot follow-up to the provider");
  const screenshotRequest = providerRequests.find((request) =>
    request.messages?.some((message) => JSON.stringify(message).includes(dataUrl)),
  );
  assert.ok(screenshotRequest, "the serialized provider request contains the captured PNG data URL");
  const toolResult = screenshotRequest.messages.find((message) =>
    message.role === "tool" && message.tool_call_id === "browser-screenshot-call",
  );
  assert.equal(toolResult?.content, "Captured screenshot (image/png).");
  const imageMessage = screenshotRequest.messages.find((message) =>
    message.role === "user" && Array.isArray(message.content) && message.content.some((part) =>
      part.type === "image_url" && part.image_url?.url === dataUrl,
    ),
  );
  assert.ok(imageMessage, "the next provider message contains the captured PNG as an image_url block");
});
