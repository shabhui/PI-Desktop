// Real Host admission and persistence; inference is held at the prompt boundary.
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { createScheduledRunner, createSessionStopDispatcher, executeScheduledTask, releaseScheduledRun } from "../apps/desktop/electron/main/runtime/scheduled-runner.ts";

const root = await mkdtemp(join(tmpdir(), "pi-scheduled-dispatch-"));
const project = join(root, "project");
await mkdir(project);
const host = new Host(resolveHostBinary(), join(root, "data"));
const held = Promise.withResolvers();
const bothStarted = Promise.withResolvers();
const launches = [], executions = [], errors = [];
let runner;
let deadline;
try {
  await host.start();
  await host.call("workspace.set", { path: project });
  const tasks = [];
  for (const title of ["First", "Second"]) {
    const { task } = await host.call("scheduled.create", {
      title, prompt: "Reply OK", cadence: "hourly",
      schedule: { hour: 0, minute: 0, weekday: 0 },
    });
    // Controlled due instant in an isolated profile, without wall-clock sleeps.
    await host.call("scheduled.update", { id: task.id, configJson: { nextRunAt: Date.now() } });
    tasks.push(task);
  }
  runner = createScheduledRunner({
    getHost: () => host,
    report: error => errors.push(error),
    execute: id => {
      const execution = executeScheduledTask({
        host, id, automatic: true, runs: new Map(), isCurrent: () => true,
        prompt: async sessionId => {
          launches.push({ id, sessionId });
          if (launches.length === 2) bothStarted.resolve();
          if (launches.length === 1) await held.promise;
        },
      });
      executions.push(execution);
      return execution;
    },
  });
  const tick = runner.tick();
  await Promise.race([
    bothStarted.promise,
    new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("Second task blocked by first prompt setup")), 5000); }),
  ]);
  clearTimeout(deadline);
  await tick;
  await runner.tick();
  assert.equal(launches.length, 2);
  for (const task of tasks) {
    assert.equal((await host.call("scheduled.listRuns", { taskId: task.id })).runs.length, 1);
  }
  held.resolve();
  for (const run of await Promise.all(executions)) {
    await host.call("scheduled.finishRun", { runId: run.runId, status: "completed" });
  }
  runner.stop();
  assert.deepEqual(errors, []);
  await host.restart();
  for (const task of tasks) {
    assert.equal((await host.call("scheduled.listRuns", { taskId: task.id })).runs[0].status, "completed");
  }
  console.log("PASS independent admission, overlap prevention, stop, durable completed runs after restart");
  await host.call("workspace.set", { path: project });
  const { session } = await host.call("session.create", { title: "Existing chat", mode: "agent", projectPath: project });
  const sessionId = session.id;
  const { task } = await host.call("scheduled.create", {
    title: "Stop follow-up", prompt: "Check the result", cadence: "daily",
    schedule: { hour: 9, minute: 0, weekday: 0 }, workspacePath: project,
    sessionMode: "reuse", targetSessionId: sessionId, runOnSessionStop: true,
  });
  assert.equal(task.runOnSessionStop, true);
  const user = await host.call("session.beginTurn", { sessionId });
  assert.deepEqual((await host.call("scheduled.sessionStopped", { sessionId })).ids, []);
  await host.call("session.endTurn", { turnId: user.turnId, status: "aborted", createNotification: false });
  const runs = new Map();
  const triggered = [];
  const stopped = createSessionStopDispatcher({
    getHost: () => host, isQuitting: () => false, isSessionBusy: () => false,
    runs, waitForTurnSettlement: assert.fail, report: error => errors.push(error),
    prompt: async (target, content, permission, runId) => {
      assert.equal(target, sessionId);
      assert.equal(content, task.prompt);
      assert.equal(permission, "ask");
      const { turnId } = await host.call("session.beginTurn", { sessionId: target });
      triggered.push({ turnId, runId });
      return { turnId };
    },
  });
  await Promise.all([stopped(sessionId, user.turnId), stopped(sessionId, user.turnId)]);
  assert.deepEqual(errors, []);
  assert.equal(triggered.length, 1);
  const [{ runId, turnId }] = triggered;
  assert.equal(runs.get(sessionId).get(turnId), runId);
  const armed = (await host.call("scheduled.list")).tasks.find(candidate => candidate.id === task.id);
  assert.equal(armed.nextRunAt, task.nextRunAt);
  await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  await host.call("scheduled.finishRun", { runId, status: "completed" });
  releaseScheduledRun(runs, sessionId, turnId, runId);
  await host.call("scheduled.update", { id: task.id, enabled: false });
  await stopped(sessionId, "disabled");
  assert.equal(triggered.length, 1);
  assert.equal((await host.call("scheduled.listRuns", { taskId: task.id })).runs[0].sessionId, sessionId);
  console.log("PASS stop trigger reuses the idle chat once, respects disabled tasks and leaves the clock intact");
} finally {
  clearTimeout(deadline);
  runner?.stop();
  held.resolve();
  await Promise.allSettled(executions);
  await host.stop();
}
