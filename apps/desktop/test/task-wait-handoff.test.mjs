import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const requireRuntime = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url));
const { createJiti } = requireRuntime("jiti");
const jiti = createJiti(import.meta.url, { interopDefault: true, fsCache: false });
const { SubagentScheduler } = await jiti.import("../../../packages/agent-runtime/src/subagent-scheduler.ts");
const { handleSubagentSchedulerRpc } = await import("../../../packages/agent-runtime/src/sidecar-subagent-rpc.ts");
const { createAsyncContinuationServices } = await import("../electron/main/runtime/subagent-continuations.ts");
const { createRequestLifecycle } = await import("../electron/main/runtime/request-lifecycle.ts");
const { assertReportCurrent, persistTaskReport, recordPromptReceipt } = await import("../electron/main/runtime/subagent-handoff.ts");

function setup(context, options = {}) {
  const sessionId = "parent";
  const calls = [], attempts = [], accepted = [], releases = [], errors = [], reports = [];
  const scheduler = new SubagentScheduler({ onLifecycle: event => coordinator.lifecycle(sidecar, event) });
  const sidecar = {
    async call(method, params) {
      calls.push(method);
      const reply = await handleSubagentSchedulerRpc(method, params, scheduler);
      assert.ok(reply.handled, method);
      if (method === "agent.claimSubagentDeliveries") await options.afterClaim?.();
      return reply.result;
    },
  };
  const host = { async call(method, params) {
    if (method === "session.appendMessage") {
      reports.push(params.message);
      if (options.failAppend && reports.length === 1) throw new Error("lost append receipt");
      return { ok: true };
    }
    assert.ok(["backgroundContinuations.list", "backgroundTasks.list"].includes(method));
    return { pending: [], tasks: [] };
  } };
  const requests = createRequestLifecycle({
    busy: () => false, released: (...args) => releases.push(args), log: error => errors.push(error),
  });
  const services = createAsyncContinuationServices({
    getSidecar: () => sidecar, getHost: () => host, getLocale: () => "en", sendToast: assert.fail,
    debounceMs: 0, isQuitting: () => false, log: (...args) => {
      if (options.failAppend && args[0] === "Subagent continuation could not start; requeueing") return;
      errors.push(args);
    },
    isSessionBusy: options.isSessionBusy,
    onSessionDrained: id => void requests.reconcile(id),
    async start(id, origin) {
      attempts.push(origin.ids);
      await options.beforeStart?.(origin);
      assertReportCurrent(origin, sidecar, id);
      if (options.persist) {
        await persistTaskReport(origin, id, "automatic", host, sidecar, () => true, () => {});
        await options.afterPersist?.(origin);
      }
      if (options.busy?.()) throw { errorCode: "AGENT_BUSY" };
      accepted.push(origin.ids);
      recordPromptReceipt(origin, "automatic", { accepted: true, turnId: "automatic" });
    },
  });
  const coordinator = services.subagentContinuations;
  context.after(() => {
    requests.dispose();
    services.dispose();
    scheduler.suppressPendingDeliveries(sessionId);
    assert.deepEqual(errors, []);
  });
  function settle(...ids) {
    for (const delegationId of ids) {
      const record = {
        delegationId, agentName: "explorer", parentToolCallId: `task-${delegationId}`, taskTurnId: "source",
        modelId: "fixture", thinkingLevel: "off", status: "running", startedAt: 1,
        completion: Promise.resolve(), abort() {}, stopRequested: false, turns: 1, toolCalls: 0, reportDelivered: false,
      };
      scheduler.sessionDelegations(sessionId).set(delegationId, record);
      scheduler.recordStarted(sessionId, record);
      record.status = "completed";
      record.result = { status: "completed", report: `report for ${delegationId}` };
      scheduler.recordSettled(sessionId, record);
    }
    coordinator.wake();
  }
  return {
    settle, attempts, accepted, calls, releases, coordinator, requests, reports,
    join: ids => scheduler.ackDeliveries(sessionId, ids, "task-wait"),
    pending: () => services.hasPendingBackgroundWork(sessionId),
    outstanding: () => scheduler.outstandingDeliveryCount(sessionId),
    holdQueue() {
      requests.bind(sessionId, "source");
      requests.settle(sessionId, "source", true, services.hasPendingBackgroundWork);
    },
  };
}

test("TaskWait retires a busy retry and its recovery run, releasing the parent's FIFO exactly once", async context => {
  const state = setup(context, { busy: () => true });
  state.settle("read");
  await context.waitFor(() => assert.ok(state.calls.includes("agent.requeueSubagentDeliveries")));
  assert.equal(await state.pending(), true);
  state.holdQueue();
  state.coordinator.lifecycle({}, { sessionId: "parent", phase: "joined", ids: ["read"] });
  assert.equal(state.coordinator.pending("parent"), true);
  state.join(["read"]);
  assert.equal(state.outstanding(), 0);
  assert.equal(await state.pending(), false);
  await state.requests.reconcile("parent");
  await state.requests.reconcile("parent");
  assert.deepEqual(state.releases, [["parent", "source"]]);
  assert.equal(state.coordinator.hasOutstandingWork(), false);
  assert.deepEqual(state.accepted, []);
});

test("a partial TaskWait during admission revokes only that batch and returns its unread leases", async context => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const state = setup(context, { beforeStart: async origin => {
    if (origin.ids.includes("read")) { entered.resolve(); await resume.promise; }
  } });
  state.settle("read", "unread");
  await entered.promise;
  state.join(["read"]);
  resume.resolve();
  assert.equal(await state.pending(), true);
  await context.waitFor(() => assert.equal(state.outstanding(), 0));
  assert.deepEqual(state.accepted, [["unread"]]);
  assert.equal(state.coordinator.hasOutstandingWork(), false);
});

test("a TaskWait that beats the claim response cannot be dispatched from the stale payload", async context => {
  const state = setup(context, { afterClaim: () => state.join(["read"]) });
  state.settle("read", "unread");
  await context.waitFor(() => assert.equal(state.accepted.length, 1));
  assert.deepEqual(state.attempts, [["unread"]]);
  assert.equal(await state.pending(), false);
  assert.equal(state.coordinator.hasOutstandingWork(), false);
});

test("a busy parent keeps its reports in the scheduler for TaskWait instead of repeatedly claiming", async context => {
  const state = setup(context, { isSessionBusy: () => true });
  state.settle("read");
  await context.waitFor(() => assert.ok(state.calls.includes("agent.listPendingSubagentDeliveries")));
  assert.equal(state.calls.includes("agent.claimSubagentDeliveries"), false);
  state.join(["read"]);
  assert.equal(await state.pending(), false);
  assert.equal(state.coordinator.hasOutstandingWork(), false);
});

test("a failed append followed by a full join has nothing left to retry or recover", async context => {
  const state = setup(context, { persist: true, failAppend: true });
  state.settle("first", "second");
  await context.waitFor(() => assert.ok(state.calls.includes("agent.requeueSubagentDeliveries")));
  state.join(["first", "second"]);
  assert.equal(await state.pending(), false);
  assert.equal(state.coordinator.hasOutstandingWork(), false);
  assert.deepEqual(state.accepted, []);
});

test("an in-flight join waits for negative admission before retrying only unread reports", async context => {
  const admission = Promise.withResolvers(), response = Promise.withResolvers();
  const state = setup(context, { persist: true, afterPersist: async origin => {
    if (!origin.ids.includes("read")) return;
    admission.resolve();
    await response.promise;
    throw { errorCode: "AGENT_BUSY" };
  } });
  state.settle("read", "unread");
  await admission.promise;
  state.join(["read"]);
  assert.equal(state.coordinator.pending("parent"), true);
  assert.equal(state.calls.includes("agent.requeueSubagentDeliveries"), false);
  response.resolve();
  await context.waitFor(() => assert.deepEqual(state.accepted, [["unread"]]));
  assert.deepEqual(state.reports.map(report => report.toolArgs.delegationIds), [["read", "unread"], ["unread"]]);
  assert.notEqual(state.reports[0].id, state.reports[1].id);
  assert.equal(await state.pending(), false);
});

test("a join during an accepted dispatch does not release the request early or replay the prompt", async context => {
  const admission = Promise.withResolvers(), response = Promise.withResolvers();
  const state = setup(context, { persist: true, afterPersist: async () => {
    admission.resolve();
    await response.promise;
  } });
  state.settle("read");
  await admission.promise;
  state.join(["read"]);
  assert.equal(await state.pending(), true);
  response.resolve();
  await context.waitFor(() => assert.equal(state.coordinator.hasOutstandingWork(), false));
  assert.deepEqual(state.attempts, [["read"]]);
  assert.deepEqual(state.accepted, [["read"]]);
  assert.equal(state.calls.includes("agent.requeueSubagentDeliveries"), false);
});
