// Use the production model resolver and pi-ai adapters with a loopback Magpie catalog.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeOneShot } from "../packages/agent-runtime/dist/index.js";

const prefix = "/relay/agent/pi-desktop";
const catalog = [
  { id: "group/first", magpie_prefers: "/v1/responses", native_endpoints: ["/v1/chat/completions", "/v1/responses"] },
  { id: "auto/second", native_endpoints: ["/v1/messages"] },
  { id: "relay/third", native_endpoints: ["/v1/chat/completions"] },
  { id: "any/fourth", native_endpoints: ["/v1beta/models"] },
];
const paths = ["/v1/responses", "/v1/messages", "/v1/chat/completions", "/v1beta/models/any/fourth:streamGenerateContent"];
const requests = [];
let lists = 0;
let failed;
const previousHome = process.env.XDG_CONFIG_HOME;
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "magpie-protocols-"));
process.env.XDG_CONFIG_HOME = temp;
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      if (path === prefix + "/v1/models") {
        assert.equal(req.headers["x-magpie-account"], "test-account");
        assert.equal(req.headers.authorization, "Bearer local-fixture");
        lists++;
        return res.end(JSON.stringify({ object: "list", data: catalog }));
      }
      assert.match(path, /^\/relay\/v1\/magpie\/(limit|concurrency|accounts)$/);
      return res.end("{}");
    }
    assert.equal(req.method, "POST");
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      assert.ok(raw.length < 200_000);
    }
    const body = JSON.parse(raw);
    const i = paths.findIndex(route => prefix + route === path);
    assert.ok(i >= 0, `Unexpected POST ${path}`);
    assert.equal(req.headers["x-magpie-account"], "test-account");
    if (i !== 3) {
      assert.equal(body.model, catalog[i].id);
      assert.equal(body.stream, true);
    }
    assert.ok(Array.isArray(i === 0 ? body.input : i === 3 ? body.contents : body.messages));
    requests.push(path);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const data = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
    const event = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    const text = `reply-${i}`;
    if (i === 0) {
      const response = { id: "resp_local", object: "response", model: body.model, status: "in_progress", output: [] };
      const item = { type: "message", id: "msg_local", role: "assistant", content: [] };
      const part = { type: "output_text", text, annotations: [] };
      const done = { ...item, content: [part], status: "completed" };
      const pos = { output_index: 0, item_id: item.id, content_index: 0 };
      event("response.created", { response });
      event("response.output_item.added", { output_index: 0, item });
      event("response.content_part.added", { ...pos, part: { ...part, text: "" } });
      event("response.output_text.delta", { ...pos, delta: text });
      event("response.output_item.done", { output_index: 0, item: done });
      event("response.completed", { response: { ...response, status: "completed", output: [done], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } });
    } else if (i === 1) {
      event("message_start", { message: { type: "message", id: "msg_local", role: "assistant", model: body.model, content: [], usage: { input_tokens: 5, output_tokens: 0 } } });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
      event("message_stop", {});
    } else if (i === 2) {
      data({ id: "chat_local", object: "chat.completion.chunk", model: body.model, created: 1,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }] });
      res.write("data: [DONE]\n\n");
    } else {
      data({ candidates: [{ index: 0, content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } });
    }
    res.end();
  } catch (error) {
    failed ??= error;
    if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Unexpected loopback request" } }));
  }
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const account = {
    id: "magpie", vendorKey: "custom", name: "Renamed gateway", apiStyle: "chat_completions",
    baseUrl: `http://127.0.0.1:${server.address().port}${prefix}/v1`, headers: { "X-Magpie-Account": "test-account" },
    apiKey: "local-fixture", authKind: "api_key_and_base_url", supportsReasoning: false, supportedThinkingLevels: ["off"],
  };
  const replies = await Promise.allSettled(catalog.map(({ id }) => completeOneShot({ ...account, modelId: id }, {
    messages: [{ role: "user", content: "ping", timestamp: 1 }],
  }, "off", { signal: AbortSignal.timeout(25_000) })));
  if (failed) throw failed;
  for (const [i, result] of replies.entries()) {
    if (result.status === "rejected") throw result.reason;
    assert.equal(result.value.text, `reply-${i}`);
  }
  assert.equal(lists, 1);
  assert.deepEqual(requests.sort(), paths.map(route => prefix + route).sort());
  console.log("PASS Magpie: one catalog, one account, four concurrent protocols, complete model IDs, agent prefix and streamed replies");
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  if (previousHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousHome;
  await rm(temp, { recursive: true, force: true });
}
