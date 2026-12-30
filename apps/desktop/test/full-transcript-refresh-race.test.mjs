import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { api } = await import("../src/lib/api.ts");

test("complete local reads pin a revision, shrink overflowing pages and merge the newest payload at its first position", async () => {
  const { readSessionActionHistory } = await import("../src/lib/session-action-history.ts");
  const requests = [];
  const page = (start, end, messages, marks) => ({ session: {
    id: "local", messageStart: start, messageEnd: end, messageRevision: "snapshot", hasMoreBefore: start > 0,
    messages, compactions: marks.map(id => ({ id })),
  } });
  const result = await readSessionActionHistory("local", async request => {
    requests.push(request);
    if (requests.length === 1) throw Object.assign(new Error("frame"), { code: "LIMIT_EXCEEDED" });
    if (request.messageBefore === undefined) return page(2, 4, [{ id: "edit", content: "new" }, { id: "last" }], ["b"]);
    return page(0, 2, [{ id: "edit", content: "old" }, { id: "middle" }], ["a", "b"]);
  });
  assert.equal(requests.length, 3);
  assert.equal(requests[0].messageRevision, null);
  assert.equal(requests[1].messageLimit, requests[0].messageLimit / 2);
  assert.equal(requests[2].messageRevision, "snapshot");
  assert.equal(requests[2].messageBefore, 2);
  assert.deepEqual(result.session.messages, [{ id: "edit", content: "new" }, { id: "middle" }, { id: "last" }]);
  assert.deepEqual(result.session.compactions, [{ id: "a" }, { id: "b" }]);
  assert.equal(result.session.messageStart, undefined);
  assert.equal(result.session.messageRevision, undefined);
});

test("a partial, changed or non-progressing history is never installed as a full transcript", async () => {
  const { readSessionActionHistory } = await import("../src/lib/session-action-history.ts");
  const first = { id: "local", messageStart: 1, messageEnd: 2, messageRevision: "first", hasMoreBefore: true, messages: [{ id: "last" }] };
  for (const continuation of [null, first, { ...first, id: "other" },
    { ...first, messageStart: 0, messageEnd: 1, hasMoreBefore: false, messageRevision: "next" }]) {
    const read = async request => ({ session: request.messageBefore === undefined ? first : continuation });
    await assert.rejects(readSessionActionHistory("local", read), /history/);
  }
  const failure = Object.assign(new Error("unavailable"), { code: "HOST_UNAVAILABLE" });
  await assert.rejects(readSessionActionHistory("local", async () => { throw failure; }), failure);
});

test("late full-history read cannot replace a newer streaming cache", async t => {
  const old = { id: "old", role: "user", content: "original" };
  const live = { id: "live", role: "assistant", content: "new reply", status: "streaming" };
  const state = { activeSessionId: "session", messages: [old], retainedTranscripts: {}, runningSessions: {} };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  runtime.cacheSessionTranscript("session", [old]);
  let finish;
  t.mock.method(api, "getSession", () => new Promise(resolve => { finish = resolve; }));
  const reading = runtime.loadFullSessionMessages("session");
  const newer = [old, live];
  runtime.cacheSessionTranscript("session", newer);
  finish({ session: { messages: [old] } });
  assert.deepEqual(await reading, [old]);
  assert.equal(runtime.sessionTranscriptCache.get("session"), newer);
});

test("unchanged full-history reads can populate the cache, while uncached reads leave it alone", async t => {
  const state = { activeSessionId: "session", messages: [], retainedTranscripts: {}, runningSessions: {} };
  const runtime = createSessionRuntime({ get: () => state, set() {} });
  const history = [{ id: "history", role: "user", content: "earlier input" }];
  t.mock.method(api, "getSession", async () => ({ session: { messages: history } }));
  assert.equal(await runtime.loadFullSessionMessages("session", false), history);
  assert.equal(runtime.sessionTranscriptCache.has("session"), false);
  assert.equal(await runtime.loadFullSessionMessages("session"), history);
  assert.equal(runtime.sessionTranscriptCache.get("session"), history);
  assert.deepEqual(runtime.sessionHistoryCache.get("session"), { messageStart: 0, hasMoreBefore: false });
});
