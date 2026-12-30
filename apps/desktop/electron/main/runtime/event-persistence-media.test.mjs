import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("../../../test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createEventPersistence } = await import("./event-persistence.ts");

const video = { type: "image", mimeType: "video/mp4", data: Buffer.from("synthetic payload").toString("base64") };
const image = { type: "image", mimeType: "image/png", data: "cG5n" };
const raw = { path: "clip.mp4", videos: [video] };

function harness() {
  const writes = [];
  const { persistAgentEvent } = createEventPersistence({
    runtimeState: { host: null }, activeTurns: new Map(), activeToolCalls: new Map(),
    activeToolCallKey: (session, call) => `${session}:${call}`,
    approvedExecutionIdsBySession: new Map(),
    transcriptRewrite: { deferTranscriptEvent: () => false, isStaleTranscriptEvent: () => false },
    persistenceOutbox: { enqueue: async ({ message }) => writes.push(message) },
  });
  const send = event => persistAgentEvent({ ts: 1000, sessionId: "session", turnId: "turn", event });
  send({ type: "tool_start", toolName: "Read", toolCallId: "read", args: { path: raw.path } });
  return { send, writes };
}

test("tool_end and replacement snapshots never persist video bytes, including their JSON mirror", () => {
  const mixed = { content: [{ type: "text", text: JSON.stringify(raw) }, video, image], details: raw };
  for (const result of [raw, mixed, { content: [video] }, { details: { blocks: [video] } }]) {
    const { send, writes } = harness();
    const message = send({ type: "tool_end", toolCallId: "read", result, isError: false });
    send({ type: "message_end", message: { ...message, content: JSON.stringify(result), toolResult: result } });
    assert.equal(writes.length, 2);
    for (const row of [message, ...writes]) {
      assert.equal(row.toolName, "Read");
      assert.equal(row.toolArgs.path, raw.path);
      assert.ok(!JSON.stringify(row).includes(video.data));
      assert.match(JSON.stringify(row.toolResult), /video.*omitted/i);
      if (result === mixed) assert.ok(JSON.stringify(row.toolResult).includes(image.data));
    }
  }
  assert.equal(mixed.content[1], video);
});

test("ordinary image results still reach image storage unmodified", () => {
  const { send, writes } = harness();
  const result = { content: [image], details: { path: "image.png" } };
  send({ type: "tool_end", toolCallId: "read", result, isError: false });
  assert.deepEqual(writes[0].toolResult, result);
  assert.equal(writes[0].content, JSON.stringify(result));
});

test("legacy JSON-only video mirrors do not survive the outbox or a later snapshot", () => {
  const { send, writes } = harness();
  const mirror = JSON.stringify(raw, null, 2);
  const message = send({ type: "tool_end", toolCallId: "read", result: mirror });
  send({ type: "message_end", message: { ...message, content: mirror, toolResult: { content: [image] } } });
  assert.ok(!JSON.stringify(writes).includes(video.data));
  assert.match(writes[0].content, /video.*omitted/i);
  assert.deepEqual(writes[1].toolResult.content, [image]);
});
