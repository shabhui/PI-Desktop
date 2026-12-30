import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope, ContextCompactionRecord, SubagentDefinition, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime, type AgentRuntimeOptions, type DelegationRecord, type RuntimeProviderConfig } from "./runtime.js";
import { SubagentScheduler } from "./subagent-scheduler.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
type Request = { model: string; stream?: boolean; messages: unknown[] };
type Reply = { text?: string; calls?: Array<{ id: string; name: string; args: unknown }>; status?: number };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

/** Real runtime and adapter; only fetch/Response and Host persistence are synthetic.
 * No sockets, external providers, filesystem tools, profiles or credentials. */
async function fixture(respond: (request: Request) => Reply | Promise<Reply>) {
  const requests: Request[] = [];
  const rows = new Map<string, UiMessage>();
  const calls = new Map<string, { name: string; args: unknown; ts: number }>();
  const checkpoints: ContextCompactionRecord[] = [];
  const events: AgentEventEnvelope[] = [];
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Request;
    requests.push(body);
    const signal = init?.signal;
    const reply = await new Promise<Reply>((resolve, reject) => {
      const abort = () => reject(new DOMException("Aborted", "AbortError"));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      Promise.resolve().then(() => respond(body)).then(resolve, reject)
        .finally(() => signal?.removeEventListener("abort", abort));
    });
    return responseFor(body, reply);
  });
  const provider: RuntimeProviderConfig = {
    id: "fixture", name: "Fixture", modelId: "parent", apiKey: "synthetic-key", authKind: "none",
    baseUrl: "https://synthetic.invalid/v1", apiStyle: "openai-chat",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
    modelConfig: {
      source: "generic", name: "Synthetic model", input: ["text"], reasoning: false,
      baseUrl: "https://synthetic.invalid/v1", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000, maxTokens: 8_192,
    },
  };
  const child = { ...provider, modelId: "child" };
  const definition: SubagentDefinition = {
    name: "explorer", description: "Report synthetic findings", tools: ["Read"],
    prompt: "Return the requested result.", source: "builtin",
  };
  const host = {
    call: vi.fn(async (method: string, params: unknown) => {
      if (method === "provider.resolveSubagentModel") return undefined;
      if (method === "session.appendCompaction") checkpoints.push((params as { compaction: ContextCompactionRecord }).compaction);
      return {};
    }),
    onNotification: () => () => undefined,
  };
  function onEvent(envelope: AgentEventEnvelope) {
    events.push(envelope);
    const event = envelope.event;
    if (event.type === "tool_start") calls.set(event.toolCallId, { name: event.toolName, args: event.args, ts: envelope.ts ?? 0 });
    if (event.type === "tool_end") {
      const call = calls.get(event.toolCallId);
      const row: UiMessage = {
        id: event.toolCallId, role: "tool", content: JSON.stringify(event.result),
        createdAt: new Date(call?.ts ?? 0).toISOString(), toolCompletedAt: new Date(envelope.ts ?? 0).toISOString(),
        toolName: call?.name, toolCallId: event.toolCallId, toolArgs: call?.args, toolResult: event.result,
        toolStatus: event.isError ? "error" : "success", status: "complete", isError: event.isError,
        parentToolCallId: envelope.parentToolCallId, agentName: envelope.agentName,
      };
      rows.set(row.id, row);
    }
    if (event.type === "message_end") rows.set(event.message.id, {
      ...event.message, parentToolCallId: envelope.parentToolCallId ?? event.message.parentToolCallId,
      agentName: envelope.agentName ?? event.message.agentName,
    });
  }
  function runtime(overrides: Partial<AgentRuntimeOptions> = {}) {
    const instance = new DesktopAgentRuntime({
      host: host as unknown as AgentRuntimeOptions["host"], sessionId: "synthetic-session", mode: "agent",
      provider, thinkingLevel: "off", subagents: [definition],
      subagentProviders: { "fixture/child": child }, subagentModelKeys: ["fixture/child"],
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      onEvent, ...overrides,
    });
    cleanup.push(() => instance.dispose());
    return instance;
  }
  function prompt(instance: DesktopAgentRuntime, text: string, id: string) {
    rows.set(id, { id, role: "user", content: text, createdAt: new Date().toISOString(), status: "complete" });
    return instance.prompt(text, id, `turn-${id}`);
  }
  return { provider, child, definition, host, runtime, prompt, requests, events, rows, checkpoints };
}
function responseFor(request: Request, reply: Reply): Response {
  if (reply.status) return new Response(JSON.stringify({ error: { message: "Synthetic authorization failure" } }), {
    status: reply.status, headers: { "content-type": "application/json" },
  });
  const toolCalls = reply.calls?.map((call, index) => ({
    index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) },
  }));
  const message = { role: "assistant", content: reply.text ?? null, ...(toolCalls ? { tool_calls: toolCalls } : {}) };
  const finish_reason = toolCalls ? "tool_calls" : "stop";
  const base = { id: "synthetic-response", created: 1, model: request.model };
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
  const text = request.stream ? [
    `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason }], usage })}\n\n`,
    "data: [DONE]\n\n",
  ].join("") : JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage });
  return new Response(text, { headers: { "content-type": request.stream ? "text/event-stream" : "application/json" } });
}
function agent(instance: DesktopAgentRuntime): Agent { return (instance as unknown as { agent: Agent }).agent; }
function tool(instance: DesktopAgentRuntime, name: string): AgentTool {
  const found = agent(instance).state.tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}
function taskRow(rows: Map<string, UiMessage>): UiMessage {
  const found = [...rows.values()].find((row) => row.toolName === "Task" && !row.parentToolCallId);
  if (!found) throw new Error("Missing Task row");
  return found;
}
function details(row: UiMessage): Record<string, unknown> { return (row.toolResult as { details: Record<string, unknown> }).details; }
const completedHistory: UiMessage[] = [
  { id: "old-user", role: "user", content: "Find the synthetic value", createdAt: "2026-01-01T00:00:00Z", status: "complete" },
  { id: "old-answer", role: "assistant", content: "The value is 41", createdAt: "2026-01-01T00:00:01Z", status: "complete" },
  { id: "other-user", role: "user", content: "Record a second value", createdAt: "2026-01-01T00:00:02Z", status: "complete" },
  { id: "other-answer", role: "assistant", content: "The second value is 42", createdAt: "2026-01-01T00:00:03Z", status: "complete" },
];

describe("seven-area runtime representative paths (offline .24 port)", () => {
  it("updates a warm catalog and dispatches a newly authorized model without retirement", async () => {
    const ready = deferred<void>(); const choose = deferred<Reply>(); let parentRequests = 0;
    const f = await fixture(async (request) => {
      if (request.model === "new-child") return { text: "Actual new model result" };
      if (++parentRequests === 1) { ready.resolve(); return choose.promise; }
      return { text: "Integrated new model result" };
    });
    const subagentScheduler = new SubagentScheduler<DelegationRecord>();
    const runtime = f.runtime({ requireSubagentModelAuthorization: true, subagentScheduler });
    const heldTask = tool(runtime, "Task");
    const running = f.prompt(runtime, "Use the new delegation model", "live-user");
    await ready.promise;
    const newChild = { ...f.child, modelId: "new-child", name: "Newly configured model" };
    runtime.setSubagentModels({ "fixture/new-child": newChild, "fixture/private": f.child }, ["fixture/new-child"]);
    f.host.call.mockImplementation(async (method, params) => method === "provider.resolveSubagentModel" &&
      (params as { key: string }).key === "fixture/new-child" ? newChild : undefined);
    expect(runtime.getSubagentModels().map((model) => model.key)).toEqual(["fixture/new-child"]);
    expect(tool(runtime, "Task").name).toBe(heldTask.name);
    choose.resolve({ calls: [{ id: "hot-task", name: "Task", args: { agent: "explorer", task: "Return a result", model: "fixture/new-child" } }] });
    await running;
    expect(f.requests.filter((request) => request.model === "new-child")).toHaveLength(1);
    await vi.waitFor(() => expect(subagentScheduler.outstandingDeliveryCount("synthetic-session")).toBe(1));
    expect(subagentScheduler.claimDeliveries("synthetic-session")).toMatchObject([{ report: "Actual new model result" }]);
    expect(parentRequests).toBe(2);
    expect(JSON.stringify(f.requests.filter((request) => request.model === "parent").at(-1)?.messages)).toContain("`fixture/new-child`");
    expect(runtime.getStatus().isRunning).toBe(false);
  });
  it("does not turn definition-only pins or a revoked catalog entry into grants", async () => {
    const f = await fixture(() => ({ text: "Unexpected child request" })); const runtime = f.runtime();
    runtime.setSubagentModels({ "fixture/private": f.child }, []);
    expect(JSON.stringify(await tool(runtime, "Task").execute("denied", { agent: "explorer", task: "Return a result", model: "fixture/private" }))).toContain("not available for delegation");
    expect(f.requests).toHaveLength(0); expect(runtime.getSubagentModels()).toEqual([]);
  });
  it("reauthorizes explicit overrides on every dispatch, even with a stale catalog", async () => {
    const f = await fixture(() => ({ text: "Synthetic authorized response" }));
    const runtime = f.runtime({ requireSubagentModelAuthorization: true }); const dispatch = tool(runtime, "Task");
    const params = { agent: "explorer", task: "Read the synthetic value", model: "fixture/child" };
    f.host.call.mockResolvedValueOnce(f.child);
    const first = await dispatch.execute("approved", params); const id = (first.details as { delegationId: string }).delegationId;
    await vi.waitFor(() => expect(runtime.getDelegationResult(id).status).toBe("completed"));
    expect(JSON.stringify(await dispatch.execute("revoked", params))).toContain("not available for delegation");
    expect(f.requests).toHaveLength(1);
  });
  it("does not let stale or colliding authorization repopulate a refreshed catalog", async () => {
    const f = await fixture(() => ({ text: "Unexpected child request" }));
    const runtime = f.runtime({ requireSubagentModelAuthorization: true });
    const params = { agent: "explorer", task: "Read the synthetic value", model: "fixture/child" };
    const held = deferred<RuntimeProviderConfig>(); f.host.call.mockImplementationOnce(() => held.promise);
    const first = tool(runtime, "Task").execute("late-grant", params);
    expect(f.host.call).toHaveBeenCalledWith("provider.resolveSubagentModel", { key: "fixture/child", sessionId: "synthetic-session" });
    runtime.refreshSubagentModelCatalog([]); held.resolve(f.child);
    expect(JSON.stringify(await first)).toContain("not available for delegation");
    runtime.refreshSubagentModelCatalog(["fixture/child"]); runtime.setSubagentModels({ "fixture/child": f.child }, ["fixture/child"]);
    f.host.call.mockResolvedValueOnce({ ...f.child, id: "another-account" });
    expect(JSON.stringify(await tool(runtime, "Task").execute("collision", params))).toContain("not available for delegation");
    expect(f.requests).toHaveLength(0);
  });
  it("persists the child result and restores TaskWait without rerunning the child", async () => {
    let parentRequests = 0; let restoredId = "";
    const f = await fixture((request) => {
      if (request.model === "child") return { text: "Actual child value: 73" };
      if (++parentRequests === 1) return { calls: [{ id: "durable-task", name: "Task", args: { agent: "explorer", task: "Return value 73", model: "fixture/child" } }] };
      if (restoredId && parentRequests === 3) return { calls: [{ id: "restored-wait", name: "TaskWait", args: { delegationIds: [restoredId] } }] };
      return { text: "Child report integrated" };
    });
    const runtime = f.runtime(); await f.prompt(runtime, "Get the child value", "durable-user");
    restoredId = String(details(taskRow(f.rows)).delegationId);
    await vi.waitFor(() => expect(details(taskRow(f.rows))).toMatchObject({ report: "Actual child value: 73", reportDelivered: false }));
    await tool(runtime, "TaskWait").execute("read-report", { delegationIds: [restoredId] });
    expect(details(taskRow(f.rows)).reportDelivered).toBe(true);
    const restored = f.runtime({ history: [...f.rows.values()] });
    expect(restored.getDelegationResult(restoredId)).toMatchObject({ status: "completed", report: "Actual child value: 73" });
    await f.prompt(restored, "Read the saved child result using TaskWait", "restored-user");
    expect(JSON.stringify(f.rows.get("restored-wait")?.toolResult)).toContain("Actual child value: 73");
    expect(f.requests.filter((request) => request.model === "child")).toHaveLength(1);
    expect(() => restored.getDelegationResult("unknown")).toThrow("not found");
  });
  it("restores failed and interrupted results with explicit errors, not fabricated success", async () => {
    let parentRequests = 0;
    const f = await fixture((request) => request.model === "child" ? { status: 401 } : ++parentRequests === 1 ?
      { calls: [{ id: "failed-task", name: "Task", args: { agent: "explorer", task: "Fail safely", model: "fixture/child" } }] } : { text: "Failure handled" });
    await f.prompt(f.runtime(), "Handle a failed child", "failed-user"); const failedRow = taskRow(f.rows);
    const id = String(details(failedRow).delegationId);
    expect(details(failedRow)).toMatchObject({ status: "failed", error: { code: expect.any(String), message: expect.any(String) } });
    const legacy: UiMessage = {
      id: "lost-task", role: "tool", toolName: "Task", toolCallId: "lost-task", toolArgs: { agent: "explorer", task: "unfinished" },
      content: "", createdAt: "2026-01-01T00:00:00Z", toolStatus: "success",
      toolResult: { details: { delegationId: "lost-child", agent: "explorer", status: "running", modelId: "child", thinkingLevel: "off", startedAt: 1 } },
    };
    const restored = f.runtime({ history: [failedRow, legacy] });
    expect(restored.getDelegationResult(id)).toMatchObject({ status: "failed", error: details(failedRow).error });
    expect(restored.getDelegationResult("lost-child")).toMatchObject({ status: "interrupted", error: { code: "DELEGATION_INTERRUPTED" } });
    expect((await tool(restored, "TaskWait").execute("lost-wait", { delegationIds: ["lost-child", id] })).details).toMatchObject({ delegations: [
      { delegationId: "lost-child", status: "interrupted", error: { code: "DELEGATION_INTERRUPTED" } },
      { delegationId: id, status: "failed", error: details(failedRow).error },
    ] });
    expect(f.requests.filter((request) => request.model === "child")).toHaveLength(1);
  });
  it.each(["completed", "failed", "timed_out"])("resumes an idle parent's persisted %s Task snapshot and only its child history", async (status) => {
    let parentRequests = 0;
    const f = await fixture((request) => request.model === "child"
      ? { text: "Continued child result: 74" }
      : ++parentRequests === 1
        ? { calls: [{ id: "resume-call", name: "Task", args: { agent: "explorer", task: "Verify the saved value", resume: "saved-delegation" } }] }
        : { text: "Continued child integrated" });
    const saved: UiMessage = {
      id: "saved-call", role: "tool", content: "", toolName: "Task", toolCallId: "saved-call",
      toolArgs: { agent: "explorer", task: "Find saved value 73" }, createdAt: "2026-01-01T00:00:01Z",
      toolStatus: "success", status: "complete",
      toolResult: { details: { delegationId: "saved-delegation", agent: "explorer", status,
        modelId: "child", thinkingLevel: "off", startedAt: 1, completedAt: 2,
        report: "Saved value is 73", reportDelivered: true } },
    };
    const prior: UiMessage = { id: "saved-answer", role: "assistant", content: "Saved value is 73",
      parentToolCallId: "saved-call", agentName: "explorer", createdAt: "2026-01-01T00:00:02Z", status: "complete" };
    const sibling: UiMessage = { ...prior, id: "sibling-answer", parentToolCallId: "sibling-call", content: "Sibling private context" };
    const runtime = f.runtime({ history: [saved, prior, sibling] });
    expect(runtime.getStatus().isRunning).toBe(false);
    await f.prompt(runtime, "Continue the saved explorer", "resume-user");
    const result = f.rows.get("resume-call")!;
    expect(details(result)).toMatchObject({ status: "completed", resumedFrom: "saved-delegation", report: "Continued child result: 74" });
    const resumedId = String(details(result).delegationId);
    expect(resumedId).not.toBe("saved-delegation");
    expect(f.requests.filter((request) => request.model === "child")).toHaveLength(1);
    const childInput = JSON.stringify(f.requests.find((request) => request.model === "child")?.messages);
    for (const text of ["Find saved value 73", "Saved value is 73", "Verify the saved value"]) expect(childInput).toContain(text);
    for (const text of ["Sibling private context", "Continue the saved explorer"]) expect(childInput).not.toContain(text);
    expect(runtime.getDelegationResult(resumedId)).toMatchObject({ status: "completed" });
    const restarted = f.runtime({ history: [saved, prior, sibling, ...f.rows.values()] });
    expect(restarted.getDelegationResult(resumedId)).toMatchObject({ status: "completed", report: "Continued child result: 74" });
  });
  it.each(["running", "interrupted", "stopped", "aborted"])("does not fabricate a resumable child from a persisted %s Task", async (status) => {
    const f = await fixture(() => ({ text: "Must not be requested" }));
    const runtime = f.runtime({ history: [{ id: "lost-call", role: "tool", content: "", toolName: "Task", toolCallId: "lost-call",
      toolArgs: { agent: "explorer", task: "Unfinished task" }, createdAt: "2026-01-01T00:00:01Z", toolStatus: "success",
      toolResult: { details: { delegationId: "lost-delegation", agent: "explorer", status, modelId: "child" } } },
      { id: "partial-answer", role: "assistant", content: "Partial untrusted result", agentName: "explorer",
        parentToolCallId: "lost-call", createdAt: "2026-01-01T00:00:02Z" }] });
    expect(JSON.stringify(await tool(runtime, "Task").execute("not-resumed", { agent: "explorer", task: "Continue", resume: "lost-delegation" }))).toMatch(/nothing to continue|cannot be resumed/);
    expect(f.requests).toHaveLength(0);
  });
  it("rejects a persisted snapshot from another agent and an unknown resume id", async () => {
    const f = await fixture(() => ({ text: "Must not be requested" }));
    const runtime = f.runtime({ history: [{ id: "other-call", role: "tool", content: "", toolName: "Task", toolCallId: "other-call",
      toolArgs: { agent: "reviewer", task: "Review" }, createdAt: "2026-01-01T00:00:01Z", toolStatus: "success",
      toolResult: { details: { delegationId: "other-delegation", agent: "reviewer", status: "completed", modelId: "child" } } }] });
    expect(JSON.stringify(await tool(runtime, "Task").execute("wrong-agent", { agent: "explorer", task: "Continue", resume: "other-delegation" }))).toContain("matching agent name");
    expect(JSON.stringify(await tool(runtime, "Task").execute("missing", { agent: "explorer", task: "Continue", resume: "missing-delegation" }))).toContain("Unknown delegation");
    expect(f.requests).toHaveLength(0);
  });

  it.each(["before", "after"])("pauses the same turn when the child settles %s Pause and delivers once", async (when) => {
    const childReady = deferred<void>(); const childReply = deferred<Reply>();
    const parentHeld = deferred<void>(); const parentReply = deferred<Reply>(); let parentRequests = 0;
    const f = await fixture(async (request) => {
      if (request.model === "child") { childReady.resolve(); return childReply.promise; }
      if (++parentRequests === 1) return { calls: [{ id: "surviving-task", name: "Task", args: { agent: "explorer", task: "Return a durable report", model: "fixture/child" } }] };
      if (parentRequests === 2) { parentHeld.resolve(); return parentReply.promise; }
      return { text: "Surviving child integrated" };
    });
    const subagentScheduler = new SubagentScheduler<DelegationRecord>();
    const runtime = f.runtime({ subagentScheduler }); const turnId = "turn-paused-user";
    const initial = f.prompt(runtime, "Start the child and continue working", "paused-user");
    await Promise.all([childReady.promise, parentHeld.promise]); const id = String(details(taskRow(f.rows)).delegationId);
    const settleChild = async () => { childReply.resolve({ text: "Child survives Pause" });
      await vi.waitFor(() => expect(runtime.getDelegationResult(id).status).toBe("completed")); };
    if (when === "before") await settleChild();
    expect(runtime.requestPause("stale-turn")).toEqual({ requested: false }); expect(runtime.requestPause(turnId)).toEqual({ requested: true });
    parentReply.resolve({ text: "Waiting for the child's findings" });
    await vi.waitFor(() => expect(runtime.getStatus()).toMatchObject({ isRunning: true, currentTurnId: turnId, pauseState: "paused" }));
    if (when === "after") await settleChild();
    await expect(runtime.prompt("Start a duplicate turn")).rejects.toMatchObject({ errorCode: "AGENT_BUSY" });
    expect(f.events.some(({ event }) => event.type === "agent_end")).toBe(false); expect(parentRequests).toBe(2);
    expect(details(taskRow(f.rows)).reportDelivered).toBe(false);
    expect(runtime.continuePausedTurn("stale-turn")).toEqual({ continued: false }); expect(runtime.continuePausedTurn(turnId)).toEqual({ continued: true });
    expect(runtime.continuePausedTurn(turnId)).toEqual({ continued: false }); expect(await initial).toEqual({ turnId });
    // Idle delivery belongs to the sidecar coordinator, not a hidden extra model request.
    expect(parentRequests).toBe(2);
    expect(subagentScheduler.claimDeliveries("synthetic-session")).toMatchObject([{ delegationId: id, report: "Child survives Pause" }]);
    subagentScheduler.ackDeliveries("synthetic-session", [id]);
    expect(subagentScheduler.claimDeliveries("synthetic-session")).toEqual([]);
    expect(f.requests.filter((request) => request.model === "child")).toHaveLength(1);
    expect([...f.rows.values()].filter((row) => row.role === "user").map((row) => row.id)).toEqual(["paused-user"]);
    expect(f.events.filter(({ event }) => event.type === "agent_end").map((event) => event.turnId)).toEqual([turnId]);
    expect(runtime.getStatus()).toMatchObject({ isRunning: false, currentTurnId: turnId });
  });
  it.each(["TaskWait", "before-wait"])("continues the paused parent during %s before its child settles", async (mode) => {
    const childReady = deferred<void>(); const childReply = deferred<Reply>();
    const parentReady = deferred<void>(); const parentReply = deferred<Reply>();
    const continued = deferred<void>(); let parentRequests = 0;
    const f = await fixture((request) => {
      if (request.model === "child") { childReady.resolve(); return childReply.promise; }
      if (++parentRequests === 1) return { calls: [{ id: "live-child", name: "Task", args: { agent: "explorer", task: "Keep working", model: "fixture/child" } }] };
      if (parentRequests === 2 && mode === "before-wait") { parentReady.resolve(); return parentReply.promise; }
      if (parentRequests === 2 && mode === "TaskWait") return { calls: [{ id: "wait-live-child", name: "TaskWait", args: {} }] };
      if (parentRequests === 3) continued.resolve();
      return { text: parentRequests === 2 ? "Waiting for the child" : "Parent continues independently" };
    });
    const subagentScheduler = new SubagentScheduler<DelegationRecord>();
    const runtime = f.runtime({ subagentScheduler });
    const initial = f.prompt(runtime, "Run independent work in parallel", "parallel-user");
    await childReady.promise;
    if (mode === "before-wait") await parentReady.promise;
    else await vi.waitFor(() => expect(runtime.getStatus().activity?.phase).toBe("waiting-subagents"));
    const id = String(details(taskRow(f.rows)).delegationId);
    expect(runtime.requestPause("turn-parallel-user")).toEqual({ requested: true });
    parentReply.resolve({ calls: [{ id: "wait-live-child", name: "TaskWait", args: {} }] });
    await vi.waitFor(() => expect(runtime.getStatus().pauseState).toBe("paused"));
    expect(runtime.continuePausedTurn("turn-parallel-user")).toEqual({ continued: true });
    try {
      await vi.waitFor(() => expect(parentRequests).toBeGreaterThanOrEqual(3));
      await continued.promise;
      expect(runtime.getDelegationResult(id).status).toBe("running");
      expect(f.requests.filter((request) => request.model === "child")).toHaveLength(1);
    } finally {
      childReply.resolve({ text: "Child completed after parent continuation" });
      await initial;
    }
    expect(details(f.rows.get("wait-live-child")!)).toMatchObject({ status: "interrupted" });
    await vi.waitFor(() => expect(subagentScheduler.outstandingDeliveryCount("synthetic-session")).toBe(1));
    expect(subagentScheduler.claimDeliveries("synthetic-session")).toMatchObject([{ delegationId: id, report: "Child completed after parent continuation" }]);
  });
  it.each(["before", "during"])("handles steering %s TaskWait without cancelling the child", async (timing) => {
    const childReply = deferred<Reply>(); const parentReady = deferred<void>(); const parentReply = deferred<Reply>();
    let parentRequests = 0;
    const f = await fixture((request) => {
      if (request.model === "child") return childReply.promise;
      if (++parentRequests === 1) return { calls: [{ id: "inspect", name: "Task", args: { agent: "explorer", task: "Inspect the fixture" } }] };
      if (parentRequests === 2) { parentReady.resolve(); return parentReply.promise; }
      return { text: "I have adjusted the plan." };
    });
    const subagentScheduler = new SubagentScheduler<DelegationRecord>();
    const runtime = f.runtime({ subagentScheduler });
    const initial = f.prompt(runtime, "Start inspection", "steering-user");
    await parentReady.promise;
    const correct = () => runtime.steer({ text: "Correct the plan now." }, "turn-steering-user", {
      id: "correction-user", role: "user", content: "Correct the plan now.", createdAt: new Date().toISOString(), steering: true,
    });
    if (timing === "before") correct();
    parentReply.resolve({ calls: [{ id: "steered-wait", name: "TaskWait", args: {} }] });
    if (timing === "during") {
      await vi.waitFor(() => expect(runtime.getStatus().activity?.phase).toBe("waiting-subagents"));
      correct();
    }
    await initial;
    const lastRequest = JSON.stringify(f.requests.filter((request) => request.model === "parent").at(-1)?.messages);
    expect(lastRequest).toContain("Correct the plan now.");
    expect(lastRequest).toContain("Interrupted by new user input");
    expect(runtime.getStatus()).toMatchObject({ isRunning: false, activeSubagentCount: 1 });
    childReply.resolve({ text: "Fixture inspected." });
    await vi.waitFor(() => expect(subagentScheduler.outstandingDeliveryCount("synthetic-session")).toBe(1));
    expect(subagentScheduler.claimDeliveries("synthetic-session")).toMatchObject([{ report: "Fixture inspected." }]);
  });
  it("previews compactable history and lets the model select a returned range", async () => {
    const f = await fixture(() => ({ text: "Unused" }));
    const runtime = f.runtime({ history: completedHistory });
    const compact = tool(runtime, "new_context");
    expect(compact.description).toContain("preview");
    const result = await compact.execute("preview", { action: "preview" });
    expect(result.details).toMatchObject({ queued: false, ranges: [
      { fromMessageId: "old-user", throughMessageId: "old-answer", preview: expect.stringContaining("synthetic value") },
      { fromMessageId: "old-user", throughMessageId: "other-answer" },
    ] });
    expect(f.requests).toHaveLength(0); expect(f.checkpoints).toHaveLength(0);
    expect((await compact.execute("choose", { fromMessageId: "old-user", throughMessageId: "old-answer" })).details).toMatchObject({ queued: true });
  });
  it("feeds preview IDs back through model tool calls and preserves unselected history", async () => {
    let parentRequests = 0;
    let selected: { fromMessageId: string; throughMessageId: string } | undefined;
    const f = await fixture((request) => {
      if (JSON.stringify(request.messages).includes("context summarization assistant")) return { text: "Selected history: value 41" };
      if (++parentRequests === 1) return { calls: [{ id: "model-preview", name: "new_context", args: { action: "preview" } }] };
      if (parentRequests === 2) {
        expect(f.checkpoints).toHaveLength(0);
        const response = (request.messages as Array<{ role?: string; tool_call_id?: string; content?: string }>)
          .find(message => message.role === "tool" && message.tool_call_id === "model-preview");
        expect(response?.content).toBeTruthy();
        const preview = JSON.parse(response!.content!) as { ranges: Array<{ fromMessageId: string; throughMessageId: string; preview: string }> };
        const range = preview.ranges.find(candidate => candidate.preview.includes("synthetic value"));
        expect(range).toBeDefined();
        selected = { fromMessageId: range!.fromMessageId, throughMessageId: range!.throughMessageId };
        return { calls: [{ id: "model-selection", name: "new_context", args: { action: "compact", ...selected, focus: "Keep value 41" } }] };
      }
      return { text: "Current task finished" };
    });
    const runtime = f.runtime({ history: completedHistory });
    await f.prompt(runtime, "Inspect and compact completed work, then finish this task", "selection-user");
    expect(details(f.rows.get("model-preview")!)).toMatchObject({ queued: false });
    expect(details(f.rows.get("model-selection")!)).toMatchObject({ queued: true, compactedRange: selected });
    expect(f.checkpoints).toHaveLength(1);
    expect(f.checkpoints[0]).toMatchObject({ throughMessageId: selected!.throughMessageId });
    const retained = JSON.stringify(agent(runtime).state.messages);
    for (const text of ["Selected history: value 41", "Record a second value", "The second value is 42", "Inspect and compact completed work"]) expect(retained).toContain(text);
    expect(agent(runtime).state.messages.filter(message => message.role === "compactionSummary")).toHaveLength(1);
  });
  it.each([
    { action: "preview", previewOffset: -1 }, { action: "preview", previewOffset: 0.5 },
    { action: "preview", previewOffset: "0" }, { action: "preview", focus: "Do not compact yet" },
    { action: "preview", fromMessageId: "old-user", throughMessageId: "old-answer" },
    { action: "compact", previewOffset: 0 }, { action: "unknown" },
  ])("rejects invalid preview requests without queuing or issuing summary requests: %j", async (args) => {
    const f = await fixture(() => ({ text: "Must not be requested" }));
    const runtime = f.runtime({ history: completedHistory });
    expect((await tool(runtime, "new_context").execute("invalid-preview", args)).details).toMatchObject({ queued: false, error: { code: "CONTEXT_RANGE_INVALID" } });
    expect(f.requests).toHaveLength(0); expect(f.checkpoints).toHaveLength(0);
    expect(JSON.stringify(agent(runtime).state.messages)).toContain("The value is 41");
  });
  it("compacts a selected prefix without dropping the active tool pair or stacking summaries", async () => {
    let parentRequests = 0;
    const f = await fixture((request) => {
      if (!request.stream || JSON.stringify(request.messages).includes("context summarization assistant")) return { text: `Range summary ${f.checkpoints.length + 1}: value 41` };
      if (++parentRequests === 1) return { calls: [
        { id: "range-context", name: "new_context", args: { fromMessageId: "old-user", throughMessageId: "old-answer", focus: "Keep the exact value" } },
        { id: "active-read", name: "Read", args: { path: "synthetic.txt" } },
      ] };
      return { text: "Active task completed" };
    });
    f.host.call.mockImplementation(async (method, params) => {
      if (method === "project.instructions.resolve") return undefined;
      if (method === "session.appendCompaction") f.checkpoints.push((params as { compaction: ContextCompactionRecord }).compaction);
      if (method === "tools.execute") return { ok: true, content: "Active tool result 99" };
      return {};
    });
    const runtime = f.runtime({ history: completedHistory }); const original = JSON.stringify(completedHistory);
    await f.prompt(runtime, "Use the active tool result", "active-user");
    expect(f.checkpoints[0]?.throughMessageId).toBe("old-answer"); expect(f.rows.get("active-read")?.toolStatus).toBe("success");
    expect(f.checkpoints[0]?.details).toMatchObject({ compactedRange: { fromMessageId: "old-user", throughMessageId: "old-answer" } });
    expect(f.requests.some((request) => JSON.stringify(request.messages).includes("Keep the exact value"))).toBe(true);
    const next = JSON.stringify(f.requests.filter((request) => request.stream && !JSON.stringify(request.messages).includes("context summarization assistant")).at(-1)?.messages);
    for (const text of ["Use the active tool result", "active-read", "Active tool result 99", "Record a second value"]) expect(next).toContain(text);
    expect(JSON.stringify(completedHistory)).toBe(original);
    expect((await tool(runtime, "new_context").execute("second-range", { fromMessageId: "other-user", throughMessageId: "other-answer" })).details).toMatchObject({ queued: true });
    await f.prompt(runtime, "Finish the next synthetic task", "second-user"); expect(f.checkpoints).toHaveLength(2);
    expect(agent(runtime).state.messages.filter((message) => message.role === "compactionSummary")).toHaveLength(1);
    expect(JSON.stringify(agent(runtime).state.messages)).toContain("Range summary 2");
    const restored = f.runtime({ history: [...completedHistory, ...f.rows.values()], compaction: f.checkpoints.at(-1) });
    expect(agent(restored).state.messages.filter((message) => message.role === "compactionSummary")).toHaveLength(1);
    expect(JSON.stringify(agent(restored).state.messages)).toContain("Active tool result 99");
  });
  it("rejects a gap after the current checkpoint", async () => {
    const f = await fixture(() => ({ text: "Must not be requested" }));
    const runtime = f.runtime({ history: completedHistory, compaction: {
      id: "existing-checkpoint", throughMessageId: "old-answer", firstKeptMessageId: "old-answer",
      createdAt: "2026-01-01T00:00:01Z", summary: "Existing summary", tokensBefore: 50,
    } });
    expect((await tool(runtime, "new_context").execute("skip", { fromMessageId: "other-answer", throughMessageId: "other-answer" })).details).toMatchObject({ queued: false, error: { code: "CONTEXT_RANGE_INVALID" } });
    expect(f.requests).toHaveLength(0); expect(f.checkpoints).toHaveLength(0);
  });
  it("keeps the original active user boundary during steering", async () => {
    const ready = deferred<void>(); const release = deferred<Reply>(); let requests = 0;
    const f = await fixture((request): Reply | Promise<Reply> => {
      if (JSON.stringify(request.messages).includes("context summarization assistant")) return { text: "Unexpected summary" };
      if (++requests === 1) { ready.resolve(); return release.promise; }
      if (requests === 2) {
        const answer = [...f.rows.values()].find((row) => row.role === "assistant" && row.content === "Initial task progress");
        if (!answer) throw new Error("Initial assistant message not persisted");
        return { calls: [{ id: "include-original-task", name: "new_context", args: { fromMessageId: "old-user", throughMessageId: answer.id } }] };
      }
      return { text: "Steered task completed" };
    });
    const runtime = f.runtime({ history: completedHistory }); const prompt = f.prompt(runtime, "Keep the original task", "active-user");
    await ready.promise; runtime.steer({ text: "Additional constraint" }, "turn-active-user", { id: "steering-user", role: "user", content: "Additional constraint", createdAt: new Date().toISOString() });
    release.resolve({ text: "Initial task progress" }); await prompt;
    expect(details(f.rows.get("include-original-task")!)).toMatchObject({ queued: false, error: { code: "CONTEXT_RANGE_INVALID" } });
    expect(f.checkpoints).toHaveLength(0); expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("Keep the original task");
  });
  it("does not widen an explicit range when its checkpoint cannot fit the safe budget", async () => {
    const f = await fixture(() => ({ text: "Oversized summary ".repeat(16_000) }));
    const runtime = f.runtime({ history: [...completedHistory,
      { ...completedHistory[2]!, id: "kept-user", content: "Untouched context ".repeat(40_000) },
      { ...completedHistory[3]!, id: "kept-answer", content: "Still outside the selected range" },
    ] });
    expect((await tool(runtime, "new_context").execute("large", { fromMessageId: "old-user", throughMessageId: "old-answer" })).details).toMatchObject({ queued: true });
    await f.prompt(runtime, "Do not discard untouched context", "new-user");
    expect(f.requests.some((request) => JSON.stringify(request.messages).includes("context summarization assistant"))).toBe(true);
    expect(f.checkpoints).toHaveLength(0); expect(f.events.some(({ event }) => event.type === "compaction_end" && !event.ok)).toBe(true);
  });
  it.each([
    { fromMessageId: "missing", throughMessageId: "old-answer" }, { fromMessageId: "other-answer", throughMessageId: "old-user" },
    { fromMessageId: "old-user" }, { fromMessageId: "other-user", throughMessageId: "other-answer" }, { fromMessageId: 3, throughMessageId: "old-answer" },
  ])("rejects invalid ranges without summary requests/persistence: %j", async (range) => {
    const f = await fixture(() => ({ text: "Must not be requested" })); const runtime = f.runtime({ history: completedHistory });
    expect((await tool(runtime, "new_context").execute("invalid", range)).details).toMatchObject({ queued: false, error: { code: "CONTEXT_RANGE_INVALID" } });
    expect(f.requests).toHaveLength(0); expect(f.checkpoints).toHaveLength(0);
  });
  it("rejects a cut through a tool pair", async () => {
    const f = await fixture(() => ({ text: "Must not be requested" })); const runtime = f.runtime({ history: [...completedHistory,
      { id: "read-row", role: "tool", content: "old tool result", createdAt: "2026-01-01T00:00:04Z", toolName: "Read", toolCallId: "old-read", toolArgs: { path: "synthetic.txt" }, toolResult: { content: [{ type: "text", text: "old tool result" }] }, toolStatus: "success" },
    ] });
    expect((await tool(runtime, "new_context").execute("split", { fromMessageId: "read-row", throughMessageId: "read-row" })).details).toMatchObject({ queued: false, error: { code: "CONTEXT_RANGE_INVALID" } });
  });
});
