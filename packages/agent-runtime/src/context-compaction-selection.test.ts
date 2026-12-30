import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { MessageEntry } from "./pi-runtime-types.js";
import { compactionRangeIsValid, previewCompactionRanges } from "./context-compaction-selection.js";

function entry(id: string, message: AgentMessage): MessageEntry {
  return { id, type: "message", message, parentId: null, seq: 0, timestamp: 0 };
}
const user = (id: string, text = id) => entry(id, { role: "user", content: text, timestamp: 0 });
const answer = (id: string, content: unknown[] = [{ type: "text", text: id }], stopReason = "stop") =>
  entry(id, { role: "assistant", content, stopReason, timestamp: 0 } as AgentMessage);
const result = (id: string, toolCallId: string) => entry(id, {
  role: "toolResult", toolCallId, toolName: "Read", content: [{ type: "text", text: id }], isError: false, timestamp: 0,
});
const history = [user("u1"), answer("a1"), user("u2"), answer("a2")];

describe("model compaction range selection", () => {
  it("lists completed prefixes without changing entries and validates each listed range", () => {
    const before = JSON.stringify(history);
    const preview = previewCompactionRanges(history, {});
    expect(preview).toMatchObject({ ranges: [
      { fromMessageId: "u1", throughMessageId: "a1", messageCount: 2, preview: "u1" },
      { fromMessageId: "u1", throughMessageId: "a2", messageCount: 4, preview: "u2" },
    ], total: 2 });
    for (const range of preview.ranges) expect(compactionRangeIsValid(history, {}, range)).toBe(true);
    expect(JSON.stringify(history)).toBe(before);
  });
  it("respects checkpoints and the active task, including a missing checkpoint", () => {
    expect(previewCompactionRanges(history, { throughMessageId: "a1", activeMessageId: "u2" }).ranges).toEqual([]);
    expect(previewCompactionRanges(history, { throughMessageId: "missing" }).ranges).toEqual([]);
    expect(previewCompactionRanges(history, { blockAll: true }).ranges).toEqual([]);
    expect(compactionRangeIsValid(history, {}, { fromMessageId: "u2", throughMessageId: "a2" })).toBe(false);
    expect(previewCompactionRanges(history, { throughMessageId: "a1" }).ranges[0]).toMatchObject({ fromMessageId: "u2", throughMessageId: "a2" });
  });
  it("never splits parallel calls, orphan results or calls spanning the checkpoint", () => {
    const calls = answer("calls", [
      { type: "toolCall", id: "read-a", name: "Read", arguments: {} },
      { type: "toolCall", id: "read-b", name: "Read", arguments: {} },
    ], "toolUse");
    const rows = [user("u"), calls, result("ra", "read-a"), result("rb", "read-b"), answer("done")];
    expect(previewCompactionRanges(rows, {}).ranges.map(r => r.throughMessageId)).toEqual(["rb", "done"]);
    expect(previewCompactionRanges(rows, { throughMessageId: "ra" }).ranges).toEqual([]);
    expect(previewCompactionRanges([user("u"), result("orphan", "missing"), answer("done")], {}).ranges).toEqual([]);
    expect(previewCompactionRanges([user("u"), calls, answer("done")], {}).ranges).toEqual([]);
  });
  it("bounds and pages previews without copying image or thinking payloads", () => {
    const rows = Array.from({ length: 30 }, (_, i) => [user(`u${i}`, `Task ${i} ` + "x".repeat(10_000)), answer(`a${i}`, [
      { type: "thinking", thinking: "hidden reasoning" }, { type: "image", data: "base64-secret", mimeType: "image/png" },
    ])]).flat();
    const first = previewCompactionRanges(rows, {});
    expect(first.ranges).toHaveLength(12); expect(first.nextOffset).toBe(12); expect(first.total).toBe(30);
    const last = previewCompactionRanges(rows, {}, 24);
    expect(last.ranges).toHaveLength(6); expect(last.nextOffset).toBeUndefined();
    expect(last.ranges[0]?.throughMessageId).toBe("a24");
    expect(first.ranges.every(range => range.preview.length <= 240)).toBe(true);
    expect(JSON.stringify(first)).not.toContain("base64-secret"); expect(JSON.stringify(first)).not.toContain("hidden reasoning");
  });
});
