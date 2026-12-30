import { readTranscriptSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  TRANSCRIPT_INITIAL_MOUNT,
  TRANSCRIPT_WINDOW_MIN,
  TRANSCRIPT_WINDOW_STEP,
  growTranscriptWindow,
  reduceTranscriptWindow,
  transcriptBookmarkWindow,
} from "../src/lib/transcript-window.ts";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { buildTranscriptEntries, transcriptEntryMessages } = await import(
  "../src/lib/assistant-turns.ts"
);
const { useTranscriptScroll } = await import("../src/features/chat/transcript/hooks/useTranscriptScroll.ts");
const { buildConversationMinimapMarkers } = await import("../src/lib/conversation-minimap.ts");
const { upsertLiveSessionMessage } = await import("../src/lib/session-transcript.ts");
const { sessionReadingState, forgetTranscriptReadingState } = await import("../src/lib/transcript-reading-position.ts");

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [transcript, minimap, surface] = await Promise.all([
  readTranscriptSource(),
  read("../src/components/ConversationMinimap.tsx"),
  read("../src/components/ChatSurface.tsx"),
]);

function window(overrides = {}) {
  return reduceTranscriptWindow({
    historyLength: 400,
    windowSize: TRANSCRIPT_WINDOW_MIN,
    initialCommit: false,
    ...overrides,
  });
}

/* ---------- the mounted-history budget ---------- */

test("a long history mounts only the trailing window", () => {
  const result = window();

  assert.equal(result.mounted, TRANSCRIPT_WINDOW_MIN);
  assert.equal(result.hiddenAbove, 400 - TRANSCRIPT_WINDOW_MIN);
  assert.equal(result.bounded, true);
});

test("a history that fits the window mounts completely", () => {
  const result = window({ historyLength: 12 });

  assert.equal(result.mounted, 12);
  assert.equal(result.hiddenAbove, 0);
  assert.equal(result.bounded, false);
});

test("the first commit after a session switch mounts the initial budget", () => {
  const result = window({ initialCommit: true });

  assert.equal(result.mounted, TRANSCRIPT_INITIAL_MOUNT);
  assert.ok(
    TRANSCRIPT_INITIAL_MOUNT < TRANSCRIPT_WINDOW_MIN,
    "the first paint must be cheaper than the steady state",
  );
  assert.equal(result.bounded, true);
});

test("a short session switch is never bounded", () => {
  const result = window({ historyLength: 3, initialCommit: true });

  assert.equal(result.mounted, 3);
  assert.equal(result.bounded, false);
});

test("an empty history mounts nothing and reports no hidden rows", () => {
  const result = window({ historyLength: 0 });

  assert.equal(result.mounted, 0);
  assert.equal(result.hiddenAbove, 0);
  assert.equal(result.bounded, false);
});

test("a stale oversized window from a previous session cannot over-mount", () => {
  // `windowSize` is state, so a session switch can render one frame with the
  // previous session's grown budget before the reset effect runs.
  const result = window({ historyLength: 20, windowSize: 4_000 });

  assert.equal(result.mounted, 20);
  assert.equal(result.bounded, false);
});

test("the window budget never drops below the steady-state floor", () => {
  const result = window({ windowSize: 1 });

  assert.equal(result.mounted, TRANSCRIPT_WINDOW_MIN);
});

test("a pinned bookmark records the floor, a reading bookmark its window", () => {
  // Pinned means the reader is at the live tail; that pane remounts the newest
  // rows, so carrying a window grown while reading above it would remount all
  // of it on the next reveal.
  const grown = TRANSCRIPT_WINDOW_MIN + TRANSCRIPT_WINDOW_STEP * 3;
  assert.equal(transcriptBookmarkWindow(true, grown), TRANSCRIPT_WINDOW_MIN);
  assert.equal(transcriptBookmarkWindow(false, grown), grown);
});

/* ---------- growing the window ---------- */

test("reaching the top grows the window by one step", () => {
  assert.equal(
    growTranscriptWindow(TRANSCRIPT_WINDOW_MIN, 400),
    TRANSCRIPT_WINDOW_MIN + TRANSCRIPT_WINDOW_STEP,
  );
});

test("growth stops once the window covers the loaded history", () => {
  // This is the handoff to `loadOlder`: the transcript only fetches an older
  // page when mounting more of what it already has cannot help.
  assert.equal(growTranscriptWindow(TRANSCRIPT_WINDOW_MIN, 30), TRANSCRIPT_WINDOW_MIN);
  assert.equal(growTranscriptWindow(200, 200), 200);
});

test("growth is clamped to the loaded history instead of overshooting", () => {
  const length = TRANSCRIPT_WINDOW_MIN + 5;

  assert.equal(growTranscriptWindow(TRANSCRIPT_WINDOW_MIN, length), length);
});

test("repeated growth reaches full history and then reports a fixed point", () => {
  let size = TRANSCRIPT_WINDOW_MIN;
  for (let step = 0; step < 50; step += 1) {
    size = growTranscriptWindow(size, 300);
  }

  assert.equal(size, 300);
  assert.equal(growTranscriptWindow(size, 300), size);
  assert.equal(reduceTranscriptWindow({
    historyLength: 300,
    windowSize: size,
    initialCommit: false,
  }).bounded, false);
});

/* ---------- what the mounted rows contain ---------- */

function assistant(id, content) {
  return { id, role: "assistant", content, createdAt: "2026-01-01T00:00:00Z" };
}

function user(id, content) {
  return { id, role: "user", content, createdAt: "2026-01-01T00:00:00Z" };
}

test("mounted rows expose their user and assistant messages in order", () => {
  const { entries } = buildTranscriptEntries([
    user("u1", "first"),
    assistant("a1", "answer"),
    user("u2", "second"),
    assistant("a2", "answer two"),
  ]);

  const ids = transcriptEntryMessages(entries).map((message) => message.id);

  assert.deepEqual(ids, ["u1", "a1", "u2", "a2"]);
});

test("mounted rows exclude tool rows and delegate rows", () => {
  const { entries } = buildTranscriptEntries([
    user("u1", "go"),
    {
      id: "t1",
      role: "tool",
      content: "output",
      createdAt: "2026-01-01T00:00:00Z",
      toolCallId: "t1",
      toolName: "Bash",
    },
    {
      id: "d1",
      role: "assistant",
      content: "delegate said",
      createdAt: "2026-01-01T00:00:00Z",
      parentToolCallId: "t1",
    },
    assistant("a1", "done"),
  ]);

  const ids = transcriptEntryMessages(entries).map((message) => message.id);

  assert.deepEqual(ids, ["u1", "a1"]);
});

test("a windowed slice reports only the rows it mounts", () => {
  const messages = [];
  for (let index = 0; index < 10; index += 1) {
    messages.push(user(`u${index}`, `ask ${index}`));
    messages.push(assistant(`a${index}`, `answer ${index}`));
  }
  const { entries } = buildTranscriptEntries(messages);

  const mounted = transcriptEntryMessages(entries.slice(-4));
  const ids = mounted.map((message) => message.id);

  assert.ok(ids.length > 0);
  assert.ok(!ids.includes("u0"), "withheld rows must not be reported");
  assert.ok(ids.includes("a9"), "the newest row is always mounted");
});

// Replay immutable snapshots on one React hook instance without a DOM or timers.
// An unpinned bookmark restores the steady-state window without a hydration veil.
function minimapFrames(snapshots, readingWindow = false) {
  const sessionId = "synthetic-minimap";
  sessionReadingState(sessionId).position = {
    pinned: false, offset: 0, scrollTop: 0, windowSize: TRANSCRIPT_WINDOW_MIN,
  };
  const frames = [];
  function Probe() {
    const [index, advance] = useState(0);
    const scroll = useTranscriptScroll({
      sessionId, messages: snapshots[index], readingWindow, paneVisible: true,
      hasMoreBefore: false, isRunning: true, askPending: false, approvalPending: false, searchTarget: null,
    });
    frames.push(scroll.minimapMessages);
    if (index + 1 < snapshots.length) advance(index + 1);
    return null;
  }
  try {
    renderToStaticMarkup(createElement(Probe));
    return frames;
  } finally {
    forgetTranscriptReadingState(sessionId);
  }
}

for (const readingWindow of [false, true]) {
  test(`streaming keeps the ${readingWindow ? "full" : "windowed"} minimap input stable`, () => {
    const messages = Array.from({ length: 500 }, (_, i) => [
      user(`u${i}`, `问题 ${i}`), assistant(`a${i}`, "Answer"),
    ]).flat();
    const snapshots = [messages];
    for (let i = 0; i < 20; i++) {
      snapshots.push(upsertLiveSessionMessage(snapshots.at(-1), assistant("a499", `Answer ${i}`)));
    }
    const frames = minimapFrames(snapshots, readingWindow);
    const markers = buildConversationMinimapMarkers(frames[0]);
    assert.equal(markers.length, readingWindow ? 500 : TRANSCRIPT_WINDOW_MIN / 2);
    assert.equal(markers[0].id, readingWindow ? "u0" : `u${500 - TRANSCRIPT_WINDOW_MIN / 2}`);
    assert.deepEqual(markers.at(-1), { id: "u499", preview: "问题 499" });
    assert.equal(frames.length, snapshots.length);
    assert.equal(new Set(frames).size - 1, 0, "assistant deltas must not invalidate the memoized rail");
  });
}

test("the minimap follows user edits, steering and a user moving from tail to history", () => {
  const initial = [user("u", "  First  "), assistant("a", "Answer")];
  const edited = upsertLiveSessionMessage(initial, user("u", "  修改后  "));
  const steering = upsertLiveSessionMessage(edited, { ...user("s", "Next 继续"), steering: true });
  const reply = upsertLiveSessionMessage(steering, assistant("b", "Working"));
  const [before, changed, tail, history] = minimapFrames([initial, edited, steering, reply])
    .map(buildConversationMinimapMarkers);
  assert.deepEqual(before, [{ id: "u", preview: "First" }]);
  assert.deepEqual(changed, [{ id: "u", preview: "修改后" }]);
  assert.deepEqual(tail, [{ id: "u", preview: "修改后" }, { id: "s", preview: "Next 继续" }]);
  assert.deepEqual(history, tail);
});

/* ---------- renderer wiring ---------- */

test("the transcript bounds mounted history and escalates at the top", () => {
  assert.match(transcript, /reduceTranscriptWindow/);
  assert.match(transcript, /growTranscriptWindow/);
  assert.match(
    transcript,
    /const \[windowSize, setWindowSize\] = useState\(savedReadingPosition\?\.windowSize \?\? TRANSCRIPT_WINDOW_MIN\)/,
  );
  // Reaching the top mounts more of what is loaded first, and only fetches an
  // older page once the window already covers it.
  assert.match(
    transcript,
    /isHistoryRevealPosition\(el, pinnedRef\.current && !gesturing\)/,
  );
  const reachTop = transcript.match(
    /const reachTop = useCallback\(\(\) => \{([\s\S]*?)\n  \}, \[[^\]]*\]\);/,
  )?.[1];
  assert.ok(reachTop, "reachTop must exist with a stable identity");
  assert.match(reachTop, /growTranscriptWindow\(windowSize, historyLengthRef\.current\)/);
  assert.match(reachTop, /preserveHistory\(\(\) => setWindowSize\(grown\), windowSize\)/);
  assert.match(reachTop, /setWindowSize\(grown\)/);
  assert.match(reachTop, /loadOlder\(\)/);
});

test("mounting rows above the viewport is anchored like a fetched page", () => {
  // Both transitions use one viewport owner; the real DOM/native-wheel
  // behavior is exercised by e2e-transcript-history-loading.mjs.
  assert.match(transcript, /preserveHistory\(onLoadOlder, windowSize, true\)/);
  assert.match(transcript, /useTranscriptHistoryPaging\(\{/);
  assert.doesNotMatch(transcript, /prependHeightRef|el\.scrollTop \+= delta/);
});

test("the window is owned per session pane, so no switch can inherit a budget", () => {
  // With one retained pane per session (ADR 0137) the budget is per-instance
  // state, which is what makes it session-scoped. The reset effect that used to
  // unwind it on `sessionId` change must be gone: a pane that reset its own
  // window would throw away the history the user had already paged in.
  assert.match(transcript, /const \[windowSize, setWindowSize\] = useState\(savedReadingPosition\?\.windowSize \?\? TRANSCRIPT_WINDOW_MIN\)/);
  assert.doesNotMatch(
    transcript,
    /setWindowSize\(TRANSCRIPT_WINDOW_MIN\);\s*\}, \[sessionId\]\)/,
  );
  assert.match(surface, /<SessionPane\s*key=\{id\}/);
});

test("the minimap keeps message dashes reachable and represents withheld history explicitly", () => {
  // Message dashes still resolve to mounted DOM nodes. Older loaded/unloaded
  // history is one honest continuation control, never a phantom message dash.
  assert.match(minimap, /querySelectorAll<HTMLElement>\("\[data-minimap-id\]"\)/);
  assert.match(transcript, /messages=\{minimapMessages\}/);
  assert.match(transcript, /hasEarlier=\{hasEarlierHistory\}/);
  assert.match(transcript, /onRevealEarlier=\{revealEarlierHistory\}/);
  assert.match(
    transcript,
    /const hasEarlierHistory = transcriptWindow\.hiddenAbove > 0 \|\| hasMoreBefore/,
  );
});

test("a visible history boundary advances without waiting for a scroll event", () => {
  assert.match(transcript, /ref=\{historyBoundaryRef\}/);
  assert.match(transcript, /new IntersectionObserver\(/);
  assert.match(transcript, /advanceIfHistoryBoundaryVisible\(\);/);
  // An IntersectionObserver does not re-notify while the boundary stays visible,
  // so window growth (which changes neither the intersection nor messages.length)
  // must re-run the effect or a still-underfilled transcript advances once and
  // stalls with loaded rows unmounted.
  assert.match(
    transcript,
    /hasEarlierHistory,[\s\S]*?hydrationTick,[\s\S]*?loadingOlder,[\s\S]*?messages\.length,[\s\S]*?reachTop,[\s\S]*?sessionId,[\s\S]*?transcriptWindow\.hiddenAbove,/,
  );
  // Escalation is bounded per run: one growth step or one page request, and the
  // effect only re-runs when that step actually changed the projection.
  assert.match(transcript, /!isHistoryRevealPosition\(root, pinnedRef\.current\)/);
  assert.match(transcript, /observer\.disconnect\(\)/);
});

test("the hydration spacer stays scoped to the first commit", () => {
  // A permanent spacer under the steady-state window would make the user scroll
  // through a blank viewport before reaching the growth trigger.
  assert.match(
    transcript,
    /\{hydrationBounded \? \([\s\S]*?transcript-hydration-spacer/,
  );
  assert.doesNotMatch(
    transcript,
    /transcriptWindow\.bounded \? \([\s\S]{0,200}transcript-hydration-spacer/,
  );
});
