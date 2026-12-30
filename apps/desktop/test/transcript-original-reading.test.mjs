import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { extendTranscriptView, transcriptViewFromSession, TRANSCRIPT_PAGE_SIZE, TRANSCRIPT_SEARCH_PAGE_SIZE,
  TRANSCRIPT_CONTENT_LIMIT } = await import("../src/lib/transcript-reading.ts");

const rows = Array.from({ length: 700 }, (_, index) => ({
  id: `original-${index}`, role: "assistant", content: `Synthetic ${index}`,
  createdAt: "2026-11-28T00:00:00Z", status: "complete",
}));
const page = (start, end) => ({
  messages: rows.slice(start, end), messageStart: start, messageEnd: end,
  hasMoreBefore: start > 0, hasMoreAfter: end < rows.length,
});

test("original later-page reading appends without evicting the selected message", () => {
  const focus = { sessionId: "synthetic", messageId: "original-50", query: "Synthetic", requestId: 1 };
  let view = transcriptViewFromSession(page(0, 100), focus);
  const selected = view.messages[50];
  for (let start = 100; start < 700; start += 100) {
    view = extendTranscriptView(view, page(start, start + 100), "after");
    assert.equal(view.messages[0].id, "original-0", "already-read rows must remain available");
    assert.equal(view.messages[50], selected, "the selected row must retain its identity");
    assert.equal(view.focus, focus);
    assert.equal(view.messageStart, 0);
    assert.equal(view.messageEnd, start + 100);
  }
  assert.equal(view.messages.length, 700);
  assert.equal(view.hasMoreAfter, false);
});

test("original older-page reading keeps the latest answer available", () => {
  let view = transcriptViewFromSession(page(600, 700));
  for (let start = 500; start >= 0; start -= 100) {
    view = extendTranscriptView(view, page(start, start + 100), "before");
    assert.equal(view.messages.at(-1), rows.at(-1));
    assert.equal(view.hasMoreAfter, false);
  }
  assert.equal(view.messages.length, 700);
  assert.equal(view.hasMoreBefore, false);
  assert.equal(TRANSCRIPT_PAGE_SIZE, 100);
  assert.equal(TRANSCRIPT_SEARCH_PAGE_SIZE, 60);
  assert.equal(TRANSCRIPT_CONTENT_LIMIT, 64 * 1024);
});
