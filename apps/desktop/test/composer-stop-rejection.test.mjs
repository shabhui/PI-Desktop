import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import i18n from "i18next";
import { catalogs } from "@pi-desktop/i18n";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptSlice } = await import("../src/stores/slices/transcript-slice.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { api } = await import("../src/lib/api.ts");

// Based on the reproduction in #2234 by yg2224.

function fixture(overrides = {}) {
  let state = {
    activeSessionId: "session",
    sessions: [{ id: "session", source: "desktop" }],
    messages: [],
    isRunning: true,
    runningSessions: { session: true },
    retainedTranscripts: {},
    pendingPermissions: {},
    sessionHistory: {},
    ...overrides,
  };
  const access = {
    get: () => state,
    set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
  };
  const runtime = createSessionRuntime(access);
  const slice = createTranscriptSlice({ ...access, runtime, flushPendingSessionConfiguration: async () => {} });
  return { runtime, slice, state: access.get, set: access.set };
}

test("a failed Stop keeps the turn running and its submitted draft for retry", async t => {
  const rows = [
    { id: "prompt", role: "user", content: "work" },
    { id: "answer", role: "assistant", content: "partial", status: "streaming" },
  ];
  const f = fixture({ messages: rows });
  const submitted = { messageCountBeforeSend: 0, draft: { text: "work", fileReferences: [] } };
  f.runtime.submittedComposerDrafts.set("session", submitted);
  t.mock.method(api, "abort", async () => { throw new Error("host disconnected"); });
  await assert.rejects(f.slice.abort(), /host disconnected/);
  assert.equal(f.state().isRunning, true);
  assert.equal(f.state().runningSessions.session, true);
  assert.equal(f.state().messages, rows);
  assert.equal(f.runtime.submittedComposerDrafts.get("session"), submitted);
  assert.equal(submitted.abortResolution, undefined, "a failed stop must not leave a pending abort waiter");

  t.mock.method(api, "abort", async () => ({ ok: true }));
  await f.slice.abort();
  assert.equal(f.state().isRunning, false);
  assert.equal(f.state().runningSessions.session, false);
  assert.equal(f.state().messages[1].status, "aborted");
  assert.equal(f.runtime.submittedComposerDrafts.has("session"), false);
});

test("a failed Stop releases a submission already waiting on its abort", async t => {
  const f = fixture();
  const submitted = { messageCountBeforeSend: 0, draft: { text: "work", fileReferences: [] } };
  f.runtime.submittedComposerDrafts.set("session", submitted);
  let reject;
  t.mock.method(api, "abort", () => new Promise((_, fail) => { reject = fail; }));
  const stopping = f.slice.abort();
  const waiter = submitted.abortResolution;
  assert.ok(waiter, "Stop registers an abort waiter for the submission");
  reject(new Error("Stop rejected"));
  await assert.rejects(stopping, /Stop rejected/);
  assert.equal(await waiter, false);
});

test("a failed Stop does not replace a newer submitted draft", async t => {
  const f = fixture();
  const newer = { messageCountBeforeSend: 0, draft: { text: "new submission", fileReferences: [] } };
  let reject;
  t.mock.method(api, "abort", () => new Promise((_, fail) => { reject = fail; }));
  const stopping = f.slice.abort();
  f.runtime.submittedComposerDrafts.set("session", newer);
  reject(new Error("Stop rejected"));
  await assert.rejects(stopping, /Stop rejected/);
  assert.equal(f.runtime.submittedComposerDrafts.get("session"), newer);
  assert.equal(f.state().isRunning, true);
});

test("a failed Stop drops only the permission cards whose denial the Host settled", async t => {
  const denied = { requestId: "denied", sessionId: "session" };
  const gone = { requestId: "gone", sessionId: "session" };
  const unreachable = { requestId: "unreachable", sessionId: "session" };
  const f = fixture({ pendingPermissions: { session: [denied, gone, unreachable] } });
  t.mock.method(api, "abort", async () => { throw new Error("Stop rejected"); });
  t.mock.method(api, "resolvePermission", async ({ requestId }) => {
    if (requestId === "denied") return { ok: true };
    if (requestId === "gone") throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" });
    throw new Error("disconnected");
  });
  await assert.rejects(f.slice.abort(), /Stop rejected/);
  assert.deepEqual(f.state().pendingPermissions.session, [unreachable]);
  assert.equal(f.state().isRunning, true);
});

function waitingRequest(overrides = {}) {
  const toasts = [];
  const store = fixture({
    messages: [
      { id: "prompt", role: "user", content: "work" },
      { id: "answer", role: "assistant", content: "finished", status: "completed" },
    ],
    agentStatuses: {},
    runningSessions: { session: true, other: true },
    requestTurnIds: { session: ["source"], other: ["unrelated"] },
    showToast: (message, options) => toasts.push({ message, options }),
    ...overrides,
  });
  return { ...store, toasts };
}

test("Stop explains pending results without denying permissions, then Stop all settles only the waiting request", async context => {
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: catalogs["zh-CN"] } } });
  const permissions = [
    { requestId: "background", sessionId: "session" },
    { requestId: "child", sessionId: "session", parentToolCallId: "delegate" },
  ];
  const store = waitingRequest({ pendingPermissions: { session: permissions } });
  const before = store.state();
  const scopes = [];
  context.mock.method(api, "abort", async (sessionId, options) => {
    assert.equal(sessionId, "session");
    scopes.push(options.scope);
    return options.scope === "all" ? { ok: true } : { ok: true, aborted: false, requestPending: true };
  });
  const deny = context.mock.method(api, "resolvePermission", async () => ({ ok: true }));
  await store.slice.abort("turn");
  assert.deepEqual(scopes, ["turn"]);
  assert.equal(deny.mock.callCount(), 0);
  assert.equal(store.state().pendingPermissions.session, permissions);
  assert.equal(store.state().requestTurnIds, before.requestTurnIds);
  assert.equal(store.state().isRunning, true);
  assert.equal(store.toasts.length, 1);
  assert.match(store.toasts[0].message, /后台.*全部停止/);
  assert.deepEqual(store.toasts[0].options, { variant: "info", sessionId: "session" });
  await store.slice.abort("all");
  assert.deepEqual(scopes, ["turn", "all"]);
  assert.equal(store.state().pendingPermissions.session, undefined);
  assert.deepEqual(store.state().requestTurnIds, { other: ["unrelated"] });
  assert.deepEqual(store.state().runningSessions, { session: false, other: true });
  assert.equal(store.state().isRunning, false);
  assert.equal(store.state().messages, before.messages);
});

test("a drained Stop recheck does not retract a prompt or mark transcript rows aborted", async context => {
  context.mock.method(api, "abort", async () => ({ ok: true, aborted: false, requestPending: false }));
  const retract = context.mock.method(api, "retractPendingSessionPrompt", async () => ({ retracted: true }));
  const prompt = { id: "prompt", role: "user", content: "work" };
  for (const messages of [[prompt], [prompt, { id: "tool", role: "tool", toolStatus: "running" }]]) {
    const store = waitingRequest({ messages });
    await store.slice.abort("turn");
    assert.equal(retract.mock.callCount(), 0);
    assert.equal(store.state().messages, messages);
    assert.equal(store.state().composerPrefill, undefined);
    assert.deepEqual(store.state().requestTurnIds, { other: ["unrelated"] });
    assert.deepEqual(store.state().runningSessions, { session: false, other: true });
    assert.equal(store.state().isRunning, false);
    assert.equal(store.toasts.length, 0);
  }
});

test("a delayed Stop reply settles its own wait, not a newly selected session", async context => {
  const result = Promise.withResolvers();
  context.mock.method(api, "abort", () => result.promise);
  const store = waitingRequest();
  const stopping = store.slice.abort();
  const messages = [{ id: "unrelated", role: "user", content: "other" }];
  store.set({ activeSessionId: "other", messages });
  result.resolve({ ok: true, aborted: false, requestPending: false });
  await stopping;
  assert.equal(store.state().messages, messages);
  assert.equal(store.state().isRunning, true);
  assert.deepEqual(store.state().runningSessions, { session: false, other: true });
  assert.deepEqual(store.state().requestTurnIds, { other: ["unrelated"] });
  assert.equal(store.toasts.length, 0);
});

for (const scope of ["turn", "all"]) {
  test(`a late ${scope} stop cannot settle a successor or clear its permissions`, async context => {
    let result;
    context.mock.method(api, "abort", () => result.promise);
    for (const successor of ["turn", "request", "draft"]) {
      result = Promise.withResolvers();
      const store = waitingRequest();
      const stopping = store.slice.abort(scope);
      if (successor === "turn") store.set({ agentStatuses: { session: { currentTurnId: "new" } } });
      if (successor === "request") store.set({ requestTurnIds: { session: ["new"] } });
      const draft = { draft: { text: "new", fileReferences: [] } };
      if (successor === "draft") store.runtime.submittedComposerDrafts.set("session", draft);
      store.set({ pendingPermissions: { session: [{ requestId: "new", sessionId: "session" }] } });
      const latest = store.state();
      result.resolve(scope === "all" ? { ok: true } : { ok: true, aborted: false, requestPending: false });
      await stopping;
      assert.equal(store.state().isRunning, true, successor);
      assert.equal(store.state().runningSessions.session, true, successor);
      assert.equal(store.state().messages, latest.messages, successor);
      assert.equal(store.state().requestTurnIds, latest.requestTurnIds, successor);
      assert.equal(store.state().pendingPermissions, latest.pendingPermissions, successor);
      if (successor === "draft") assert.equal(store.runtime.submittedComposerDrafts.get("session"), draft);
      assert.equal(store.toasts.length, 0);
    }
  });
}

test("a pending Stop reply arriving after request_idle is silent", async context => {
  const result = Promise.withResolvers();
  context.mock.method(api, "abort", () => result.promise);
  const store = waitingRequest();
  const stopping = store.slice.abort("turn");
  store.set({ isRunning: false, runningSessions: { session: false }, requestTurnIds: {} });
  result.resolve({ ok: true, aborted: false, requestPending: true });
  await stopping;
  assert.equal(store.state().isRunning, false);
  assert.equal(store.toasts.length, 0);
});

test("Stop also explains background work if the foreground ends while the click is in flight", async context => {
  const result = Promise.withResolvers();
  context.mock.method(api, "abort", () => result.promise);
  const store = waitingRequest({ agentStatuses: { session: { currentTurnId: "source" } }, requestTurnIds: {} });
  const stopping = store.slice.abort("turn");
  store.set({ requestTurnIds: { session: ["source"] }, agentStatuses: {} });
  result.resolve({ ok: true, requestPending: true });
  await stopping;
  assert.equal(store.state().isRunning, true);
  assert.equal(store.toasts.length, 1);
});

test("a non-aborting recheck crossing agent_end never retracts the prompt or settles a successor", async context => {
  let reply;
  context.mock.method(api, "abort", () => reply.promise);
  const retract = context.mock.method(api, "retractPendingSessionPrompt", async () => ({ retracted: true }));
  for (const sources of [["source"], ["source", "successor"], ["other"], []]) {
    reply = Promise.withResolvers();
    const messages = [{ id: "prompt", role: "user", content: "work" }];
    const store = waitingRequest({ messages, agentStatuses: { session: { currentTurnId: "source" } }, requestTurnIds: {} });
    const submitted = { messageCountBeforeSend: 0, draft: { text: "work", fileReferences: [] } };
    store.runtime.submittedComposerDrafts.set("session", submitted);
    const stopping = store.slice.abort("turn");
    const waiter = submitted.abortResolution;
    store.runtime.submittedComposerDrafts.delete("session");
    store.set({
      requestTurnIds: sources.length ? { session: sources } : {}, agentStatuses: {},
      runningSessions: { session: !!sources.length }, isRunning: !!sources.length,
    });
    reply.resolve({ ok: true, aborted: false, requestPending: false });
    await stopping;
    assert.equal(retract.mock.callCount(), 0);
    assert.equal(await waiter, false);
    assert.equal(store.state().messages, messages);
    const successor = !!sources.length && sources.at(-1) !== "source";
    assert.equal(store.state().isRunning, successor);
    assert.equal(store.state().runningSessions.session, successor);
    assert.equal(store.state().requestTurnIds.session, successor ? sources : undefined);
  }
});

test("a failed Stop all leaves a waiting request available for retry", async context => {
  context.mock.method(api, "abort", async () => { throw new Error("host disconnected"); });
  const store = waitingRequest();
  const before = store.state();
  await assert.rejects(store.slice.abort("all"), /host disconnected/);
  assert.equal(store.state().isRunning, true);
  assert.equal(store.state().requestTurnIds, before.requestTurnIds);
  assert.equal(store.state().messages, before.messages);
  assert.equal(store.toasts.length, 0);
});
