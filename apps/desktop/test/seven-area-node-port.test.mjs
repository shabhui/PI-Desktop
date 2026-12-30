import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const reading = await import("../src/lib/transcript-reading.ts");
const scroll = await import("../src/lib/transcript-scroll.ts");
const message = (id) => ({ id, role: "user", content: id, createdAt: "2026-01-01T00:00:00Z" });
const page = (start, end, count = end - start) => ({
  id: "s", messages: Array.from({ length: count }, (_, i) => message(`m${start + i}`)),
  messageStart: start, messageEnd: end, hasMoreBefore: start > 0, hasMoreAfter: end < 1000,
});

// These are the verified .16 crash-recovery behavior assertions, not symbol probes.
test("restart waits for foreground and background crashed turns to settle", async () => {
  const { settleCrashedTurns } = await import("../electron/main/runtime/crash-recovery.ts");
  const activeTurns = new Map([["foreground", "turn-a"], ["background", "turn-b"]]);
  const settlements = []; const restarts = []; const blocked = Promise.withResolvers();
  const recovery = settleCrashedTurns({ activeTurns,
    settleSession: async (sessionId, turnId) => {
      settlements.push([sessionId, turnId]);
      if (sessionId === "foreground") await blocked.promise;
      if (activeTurns.get(sessionId) === turnId) activeTurns.delete(sessionId);
    }, onSettleError: () => {}, restart: async () => restarts.push([...activeTurns.keys()]),
  });
  await setImmediate();
  assert.deepEqual(settlements.sort(), [["background", "turn-b"], ["foreground", "turn-a"]]);
  assert.deepEqual(restarts, []);
  blocked.resolve(); await recovery;
  assert.deepEqual(restarts, [[]]);
});
test("settlement failures are logged without stranding restart", async () => {
  const { settleCrashedTurns } = await import("../electron/main/runtime/crash-recovery.ts");
  const failures = []; let restarted = false;
  await settleCrashedTurns({ activeTurns: new Map([["broken", "turn-x"], ["healthy", "turn-y"]]),
    settleSession: async (sessionId) => { if (sessionId === "broken") throw new Error("synthetic host write failure"); },
    onSettleError: (sessionId, error) => failures.push([sessionId, error.message]),
    restart: async () => { restarted = true; },
  });
  assert.deepEqual(failures, [["broken", "synthetic host write failure"]]);
  assert.equal(restarted, true);
});
test("recovery settles idle owners but a late status cannot clear a newer turn", async () => {
  const { reconcileActiveTurns } = await import("../electron/main/runtime/crash-recovery.ts");
  const activeTurns = new Map([["idle", "turn-a"], ["live", "turn-b"], ["late", "turn-c"], ["unavailable", "turn-d"]]);
  const finalized = []; const blocked = Promise.withResolvers();
  const recovery = reconcileActiveTurns({ activeTurns,
    getStatus: async (sessionId) => {
      if (sessionId === "unavailable") throw new Error("synthetic status failure");
      if (sessionId === "late") await blocked.promise;
      return { sessionId, isRunning: sessionId === "live" };
    }, finishTurn: async (sessionId, turnId) => {
      finalized.push([sessionId, turnId]);
      if (activeTurns.get(sessionId) === turnId) activeTurns.delete(sessionId);
    }, onStatusError: () => {}, onSettleError: () => {},
  });
  await setImmediate(); activeTurns.set("late", "turn-new"); blocked.resolve(); await recovery;
  assert.deepEqual(finalized, [["idle", "turn-a"]]);
  assert.deepEqual([...activeTurns], [["live", "turn-b"], ["late", "turn-new"], ["unavailable", "turn-d"]]);
});
test("ordinary history is capped by whole pages and retains physical outer cursors", () => {
  let view = reading.transcriptViewFromSession(page(900, 1000, 99));
  for (let end = 900; end >= 600; end -= 100) view = reading.extendTranscriptView(view, page(end - 100, end, 95), "before");
  assert.equal(reading.TRANSCRIPT_READING_MAX_MESSAGES, 400);
  assert.equal(view.messages.length, 380);
  assert.equal(view.messageStart, 500);
  assert.equal(view.messageEnd, 900);
  assert.equal(view.hasMoreAfter, true);
  assert.equal(view.discardedAfterEnd, 1000);
  assert.equal(view.pages.length, 4);
  const refetched = reading.extendTranscriptView(view, page(900, 1000, 99), "after");
  assert.equal(refetched.messageEnd, 1000);
  assert.equal(refetched.hasMoreAfter, false);
  assert.ok(refetched.messages.length <= 400);
});
test("an evicted tail cannot leak back through the hot live cache", () => {
  const live = page(900, 1000, 99).messages;
  let view = reading.transcriptViewFromSession(page(900, 1000, 99));
  for (let end = 900; end >= 600; end -= 100) view = reading.extendTranscriptView(view, page(end - 100, end, 95), "before");
  assert.equal(reading.transcriptViewMessages(live, view).length, 380);
  assert.equal(reading.isTranscriptAtLiveTail(live, reading.transcriptViewMessages(live, view), view), false);
});
test("prepend adjusts by the visible message, not total height when the opposite edge is evicted", () => {
  assert.equal(scroll.adjustScrollTopForAnchor(500, 120, 220), 600);
  assert.equal(scroll.adjustScrollTopForAnchor(30, 200, 100), 0);
});
