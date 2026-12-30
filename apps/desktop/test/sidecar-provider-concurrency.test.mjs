import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

function signal() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function provider(id, modelId, limit, updatedAt, port) {
  return {
    id,
    name: id,
    modelId,
    apiKey: "",
    authKind: "none",
    apiStyle: "openai-chat",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    maxConcurrentRequests: limit,
    updatedAt,
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
    modelConfig: { input: ["text"] },
  };
}

test("production sidecar shares provider chat capacity across sessions and refreshes the live limit", { timeout: 45_000 }, async (t) => {
  const requests = [];
  const started = new Map();
  const serverErrors = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const modelId = body.model;
      requests.push({ modelId, body });
      const latch = started.get(modelId);
      assert(latch, `unexpected model request: ${modelId}`);
      const finish = signal();
      latch.finish = () => {
        const final = {
          id: `provider-concurrency-${modelId}`,
          object: "chat.completion.chunk",
          created: 1,
          model: modelId,
          choices: [{ index: 0, delta: { content: " done" }, finish_reason: "stop" }],
        };
        res.write(`data: ${JSON.stringify(final)}\n\n`);
        res.end("data: [DONE]\n\n");
        finish.resolve();
      };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({
        id: `provider-concurrency-${modelId}`,
        object: "chat.completion.chunk",
        created: 1,
        model: modelId,
        choices: [{ index: 0, delta: { role: "assistant", content: "working" }, finish_reason: null }],
      })}\n\n`);
      latch.finishSignal = finish.promise;
      latch.resolve({ modelId, body });
    } catch (error) {
      serverErrors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const port = server.address().port;

  for (const modelId of ["model-a", "model-b", "model-c", "model-d"]) started.set(modelId, signal());
  const sidecar = spawn(process.execPath, [fileURLToPath(new URL("../../../packages/agent-runtime/dist/sidecar.js", import.meta.url))], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => {
    if (sidecar.exitCode === null) sidecar.kill();
    if (sidecar.exitCode === null) await once(sidecar, "close");
  });
  let stderr = "";
  sidecar.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: sidecar.stdout });
  t.after(() => lines.close());

  const pending = new Map();
  const eventWaiters = [];
  const events = [];
  let nextId = 0;
  const send = (value) => sidecar.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = `provider-concurrency-${++nextId}`;
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`sidecar RPC ${method} timed out: ${stderr}`));
    }, 8_000);
    pending.set(id, (message) => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    send({ id, method, params });
  });
  const waitEvent = (sessionId, type) => {
    const existing = events.find((entry) => entry.sessionId === sessionId && entry.event?.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const index = eventWaiters.indexOf(waiter);
        if (index >= 0) eventWaiters.splice(index, 1);
        reject(new Error(`waiting for ${type} from ${sessionId} timed out: ${stderr}`));
      }, 8_000);
      const waiter = { sessionId, type, resolve: (event) => { clearTimeout(timeout); resolve(event); } };
      eventWaiters.push(waiter);
    });
  };
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "host.proxy") {
      const method = message.params?.method;
      if (method === "session.restoreContext") {
        send({ id: message.id, result: { session: { messages: [], overflow: false, omittedMessages: 0, readBytes: 0 } } });
      } else if (method === "tools.fileBatchCapabilities") {
        send({ id: message.id, result: { version: 1, supported: false } });
      } else {
        send({ id: message.id, result: null });
      }
      return;
    }
    if (message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === "agent.event") {
      const envelope = message.params;
      events.push(envelope);
      for (const waiter of [...eventWaiters]) {
        if (waiter.sessionId === envelope.sessionId && waiter.type === envelope.event?.type) {
          eventWaiters.splice(eventWaiters.indexOf(waiter), 1);
          waiter.resolve(envelope);
        }
      }
    }
  });

  const baseRevision = "2026-01-01T00:00:00.000Z";
  const prompt = async (sessionId, modelId, providerId, limit, updatedAt = baseRevision) => {
    const response = await call("agent.prompt", {
      sessionId,
      turnId: `turn-${sessionId}`,
      userMessageId: `user-${sessionId}`,
      mode: "agent",
      content: `Reply to ${modelId}`,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: provider(providerId, modelId, limit, updatedAt, port),
    });
    assert.equal(response?.accepted, true, `sidecar rejected ${sessionId}: ${stderr}`);
    return waitEvent(sessionId, "turn_start");
  };

  const firstTurnStarted = prompt("session-a", "model-a", "shared-row", 1);
  await started.get("model-a").promise;
  await firstTurnStarted;

  const secondTurnStarted = prompt("session-b", "model-b", "shared-row", 1);
  await secondTurnStarted;
  const independentTurnStarted = prompt("session-c", "model-c", "other-row", 1);
  await independentTurnStarted;
  await started.get("model-c").promise;
  assert.deepEqual(requests.map((request) => request.modelId).sort(), ["model-a", "model-c"]);

  await call("provider.concurrencyLimit", {
    providerId: "shared-row",
    maxConcurrentRequests: 2,
    updatedAt: "2026-01-01T00:00:01.000Z",
  });
  await started.get("model-b").promise;

  await call("provider.concurrencyLimit", {
    providerId: "shared-row",
    maxConcurrentRequests: 1,
    updatedAt: "2026-01-01T00:00:02.000Z",
  });
  const fourthTurnStarted = prompt("session-d", "model-d", "shared-row", 1);
  await fourthTurnStarted;

  started.get("model-a").finish();
  await waitEvent("session-a", "agent_end");
  assert.equal(requests.some((request) => request.modelId === "model-d"), false,
    "lowering the limit must keep the queued request waiting while another stream is active");
  started.get("model-b").finish();
  await started.get("model-d").promise;
  assert.deepEqual(requests.map((request) => request.modelId).sort(), ["model-a", "model-b", "model-c", "model-d"]);

  for (const modelId of ["model-b", "model-c", "model-d"]) started.get(modelId).finish();
  await Promise.all(["session-a", "session-b", "session-c", "session-d"].map((sessionId) => waitEvent(sessionId, "agent_end")));
  await Promise.all([...started.values()].filter((latch) => latch.finishSignal).map((latch) => latch.finishSignal));
  assert.equal(serverErrors.length, 0, serverErrors.map(String).join("\n"));
});
