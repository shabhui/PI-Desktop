import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createRendererFixture, renderer, find, task } from "./helpers/seven-area-renderer-fixture.mjs";
let f;
before(async () => { f = await createRendererFixture(); });
after(async () => { await f?.close(); });
const button = (tree, label) => find(tree, node => node.props?.ariaLabel === label);

// Wrong IPC payload, Stop reuse, or optimistic idle would break this test.
test("Composer Pause and Continue address the same busy turn without Stop or replacement", async () => {
  f.reset(); const calls = [];
  window.piDesktop.invoke = async (channel, payload) => {
    calls.push([channel, payload]); return { ok: true, data: { requested: true, continued: true } };
  };
  const render = renderer(f.Composer);
  let controls = f.toolbar(render());
  assert.equal(controls.props.canPause, true);
  await controls.props.togglePause(); await setImmediate();
  assert.deepEqual(calls, [["pi-desktop/agent/pause", { sessionId: "parent", turnId: "turn-1" }]]);
  let current = f.useAppStore.getState();
  assert.equal(current.isRunning, true); assert.equal(current.runningSessions.parent, true);
  assert.equal(current.agentStatuses.parent.currentTurnId, "turn-1");
  f.useAppStore.setState({ agentStatuses: { parent: { ...current.agentStatuses.parent, pauseState: "paused" } } });
  controls = f.toolbar(render());
  await controls.props.togglePause(); await setImmediate();
  assert.deepEqual(calls[1], ["pi-desktop/agent/continue-paused-turn", { sessionId: "parent", turnId: "turn-1" }]);
  current = f.useAppStore.getState();
  assert.equal(current.runningSessions.parent, true);
  assert.equal(current.agentStatuses.parent.currentTurnId, "turn-1");
});

test("a rejected Pause keeps ownership, reports the error and unlocks retry", async () => {
  const toasts = []; f.reset({ showToast: (message, options) => toasts.push([message, options]) });
  const blocked = Promise.withResolvers(), calls = [];
  window.piDesktop.invoke = async (channel) => { calls.push(channel); return blocked.promise; };
  const render = renderer(f.Composer);
  f.toolbar(render()).props.togglePause();
  assert.equal(f.toolbar(render()).props.pausePending, true);
  f.toolbar(render()).props.togglePause();
  assert.equal(calls.length, 1, "pending pause must not send a duplicate request");
  blocked.resolve({ ok: false, error: { code: "HOST_DOWN", message: "synthetic host failure" } });
  await setImmediate();
  assert.deepEqual(toasts, [["synthetic host failure", { variant: "error" }]]);
  assert.equal(f.toolbar(render()).props.pausePending, false);
  assert.equal(f.useAppStore.getState().isRunning, true);
  assert.equal(f.useAppStore.getState().agentStatuses.parent.currentTurnId, "turn-1");
  assert.deepEqual(calls, ["pi-desktop/agent/pause"]);
});

test("Pause distinguishes paused, pausing, idle and unsupported sessions while Stop stays separate", () => {
  f.reset(); const props = f.toolbar(renderer(f.Composer)()).props;
  const renderToolbar = (patch) => renderer(f.ComposerToolbar, { ...props, ...patch })();
  let tree = renderToolbar({ pausePending: false });
  assert.ok(button(tree, "Pause")); assert.ok(button(tree, "Stop generating"));
  tree = renderToolbar({ pauseState: "paused", pausePending: false });
  assert.ok(button(tree, "Continue")); assert.equal(button(tree, "Continue").props.disabled, false);
  assert.ok(button(tree, "Stop generating"));
  tree = renderToolbar({ pauseState: "pausing", pausePending: false });
  assert.equal(button(tree, "Pause").props.disabled, true);
  assert.equal(button(tree, "Pause").props["aria-busy"], true);
  for (const patch of [{ runActive: false }, { canPause: false }]) {
    tree = renderToolbar(patch); assert.equal(button(tree, "Pause"), null); assert.equal(button(tree, "Continue"), null);
  }
  for (const session of [{ id: "parent", source: "pi-native" }, { id: "remote:one", source: "remote" }]) {
    f.reset({ activeSessionId: session.id, sessions: [session], agentStatuses: { [session.id]: { isRunning: true, currentTurnId: "turn-1" } } });
    assert.equal(f.toolbar(renderer(f.Composer)()).props.canPause, false);
  }
});

test("settled subagent follow-ups go through the parent with the latest persisted delegation id", async () => {
  const sent = [];
  f.reset({ isRunning: false, runningSessions: {}, messages: [task("call-1", "del-1", "completed"),
    task("call-2", "del-2", "completed", { toolArgs: { agent: "explorer", task: "Follow-up", resume: "del-1" } })],
    sendPrompt: async (...args) => { sent.push(args); return true; } });
  const render = f.subagentSurface(); let tree = render();
  const input = find(tree, node => node.props?.rows === 2);
  assert.equal(input.props.disabled, false);
  assert.equal(input.props.placeholder, "Describe what the subagent should continue or check next.");
  input.props.onChange({ target: { value: "  Verify again.  " } }); tree = render();
  const form = find(tree, node => node.type === "form"); assert.ok(form, "follow-up must have a real submit path");
  await form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(sent, [[
    'Continue the existing explorer subagent delegation.\nUse Task with resume: "del-2" to continue its persisted history; do not start a new delegation.\nTask: Verify again.',
    undefined, "parent",
  ]]);
  assert.equal(find(render(), node => node.props?.rows === 2).props.value, "");
});

test("rejected follow-ups keep the draft; live, interrupted and historical chains stay disabled", async () => {
  f.reset({ isRunning: false, runningSessions: {}, messages: [task("call-1", "del-1", "failed")], sendPrompt: async () => false });
  const render = f.subagentSurface();
  find(render(), node => node.props?.rows === 2).props.onChange({ target: { value: "Retry this check" } });
  await find(render(), node => node.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(find(render(), node => node.props?.rows === 2).props.value, "Retry this check");
  for (const status of ["running", "interrupted", "aborted", "stopped", "denied"]) {
    f.reset({ isRunning: false, runningSessions: {}, messages: [task("call-1", "del-1", status)] });
    assert.equal(find(f.subagentSurface()(), node => node.props?.rows === 2).props.disabled, true, status);
  }
  f.reset({ messages: [task("call-1", "del-1", "completed")] });
  assert.equal(find(f.subagentSurface()(), node => node.props?.rows === 2).props.disabled, true, "busy parent");
  const saved = task("call-1", "del-1", "completed");
  f.reset({ isRunning: false, runningSessions: {}, messages: [saved],
    transcriptViews: { parent: { messages: [saved], messageStart: 0, hasMoreBefore: false, hasMoreAfter: true } } });
  assert.equal(f.useAppStore.getState().transcriptViews.parent?.hasMoreAfter, true, "fixture must retain the historical reading view");
  assert.equal(find(f.subagentSurface()(), node => node.props?.rows === 2).props.disabled, true, "unread newer history");
});

test("subagent controls follow the newest resumed run and preserve model and Stop UI", () => {
  f.reset({ messages: [task("call-1", "del-1", "completed"), task("call-2", "del-2", "running", {
    toolArgs: { agent: "explorer", task: "Second", resume: "del-1" },
    toolResult: { details: { delegationId: "del-2", status: "running", modelId: "model-2", thinkingLevel: "high" } },
  })] });
  const tree = f.subagentSurface()();
  const stop = find(tree, node => node.props?.running === true && node.props?.compact === true);
  assert.ok(stop, "latest resumed delegation must remain cancellable"); assert.equal(stop.props.delegationId, "del-2");
  const model = find(tree, node => node.props?.className?.includes("subagent-transcript-model-picker"));
  assert.match(model.props["aria-label"], /model-2.*high/);
});
