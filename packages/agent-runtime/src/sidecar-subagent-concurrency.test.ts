import { afterAll, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DesktopAgentRuntime } from "./runtime.js";

const wire = vi.hoisted(() => ({
  receive: undefined as ((line: string) => Promise<void>) | undefined,
  signals: [] as AbortSignal[],
  onRestore: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@pi-desktop/shared", async (original) => ({
  ...await original<typeof import("@pi-desktop/shared")>(),
  readNdjsonLines: (_input: unknown, receive: (line: string) => Promise<void>) => { wire.receive = receive; },
}));
// The Host transport and model execution are external boundaries. Runtime
// construction, matching, Task admission and RPC routing stay real.
vi.mock("./parent-host-proxy.js", () => ({
  ParentHostProxy: class {
    handleParentMessage() { return false; }
    onNotification() { return () => {}; }
    onClose() { return () => {}; }
    async call(method: string) {
      if (method === "session.restoreContext" && wire.onRestore) {
        const update = wire.onRestore;
        wire.onRestore = undefined;
        await update();
      }
      if (method === "session.get") return { session: { messages: [], messageStart: 0, messageEnd: 0, messageRevision: "fixture", hasMoreBefore: false } };
      if (method === "session.restoreContext") return { session: { readBytes: 0, messages: [
        { id: "user", role: "user", content: "Audit the fixture.", createdAt: "2026-12-06T00:00:00Z" },
      ] } };
      return {};
    }
  },
}));
vi.mock("./node-proxy.js", () => ({ applyNodeNetworkProxy() {} }));
vi.mock("./system-ca.js", () => ({ applyAdditiveDefaultCaCertificates() {} }));
vi.mock("./subagent.js", async (original) => ({
  ...await original<typeof import("./subagent.js")>(),
  SubagentRun: class {
    constructor(private options: { signal: AbortSignal }) { wire.signals.push(options.signal); }
    run() {
      return new Promise(resolve => {
        this.options.signal.addEventListener("abort", () => resolve({
          agentName: "explorer", status: "aborted", report: "Stopped by fixture cleanup.", turns: 0, toolCalls: 0,
        }), { once: true });
      });
    }
  },
}));
const exitListeners = new Set(process.listeners("exit"));
const rejectionListeners = new Set(process.listeners("unhandledRejection"));
const runtimes: DesktopAgentRuntime[] = [];
// Compact creates/reuses the real session runtime without issuing a model call.
const compact = vi.spyOn(DesktopAgentRuntime.prototype, "compactManually").mockImplementation(async function (this: DesktopAgentRuntime) {
  runtimes.push(this);
});

afterAll(() => {
  compact.mockRestore();
  for (const listener of process.listeners("exit")) {
    if (!exitListeners.has(listener)) process.removeListener("exit", listener);
  }
  for (const listener of process.listeners("unhandledRejection")) {
    if (!rejectionListeners.has(listener)) process.removeListener("unhandledRejection", listener);
  }
});

async function rpc(method: string, params: unknown) {
  let output = "";
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
  try { await wire.receive!(JSON.stringify({ jsonrpc: "2.0", id: "fixture", method, params })); }
  finally { stdout.mockRestore(); }
  const response = output.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)).find(frame => frame.id === "fixture");
  expect(response).toBeDefined();
  expect(response.error).toBeUndefined();
}

function task(runtime: DesktopAgentRuntime, id: string) {
  const tool = (runtime as unknown as { agent: { state: { tools: AgentTool[] } } }).agent.state.tools.find(tool => tool.name === "Task");
  if (!tool) throw new Error("Task unavailable in fixture");
  return tool.execute(id, { agent: "explorer", description: "Audit fixture", task: "Audit the fixture.", userRequest: "Audit the fixture." });
}

const launch = {
  sessionId: "sidecar-concurrency", mode: "agent", thinkingLevel: "off",
  provider: { id: "fixture", name: "Fixture", modelId: "fixture", authKind: "none", apiStyle: "openai-completions", baseUrl: "http://unused.invalid/v1", apiKey: "", maxConcurrentRequests: 2 },
  commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
  subagents: [{ name: "explorer", source: "builtin", description: "Audit fixture", prompt: "Audit fixture", tools: ["Read"], permission: "ask" }],
};

describe("sidecar subagent concurrency configuration", () => {
  it("forwards launch and hot settings without cancelling active delegates", async () => {
    await import("./sidecar.js");
    try {
      await rpc("agent.compact", { ...launch, maxSubagentConcurrency: 2 });
      const runtime = runtimes.at(-1)!;
      expect((await task(runtime, "first")).details).toMatchObject({ status: "running" });
      expect((await task(runtime, "second")).details).toMatchObject({ status: "running" });
      expect((await task(runtime, "over-limit")).details).toMatchObject({ error: expect.stringContaining("2 subagents are already running") });
      await rpc("sidecar.configure", { maxSubagentConcurrency: 1 });
      expect(wire.signals.every(signal => !signal.aborted)).toBe(true);
      expect((await task(runtime, "lowered")).details).toMatchObject({ error: expect.stringContaining("1 subagents are already running") });
      await rpc("sidecar.configure", { maxSubagentConcurrency: 3 });
      expect((await task(runtime, "raised")).details).toMatchObject({ status: "running" });
      await rpc("sidecar.configure", { networkProxy: { mode: "system" } });
      expect((await task(runtime, "unrelated-config")).details).toMatchObject({ error: expect.stringContaining("3 subagents are already running") });
      expect(wire.signals.every(signal => !signal.aborted)).toBe(true);
    } finally {
      await rpc("agent.disposeSession", { sessionId: launch.sessionId });
    }
  });

  it("hot-updates a reused idle runtime instead of rebuilding it", async () => {
    await import("./sidecar.js");
    const params = { ...launch, sessionId: "sidecar-reuse" };
    try {
      await rpc("agent.compact", { ...params, maxSubagentConcurrency: 1, compactionThinkingLevel: "high", streamIdleTimeoutSeconds: 0 });
      const runtime = runtimes.at(-1)!;
      expect(runtime).toMatchObject({ modelRequestSettings: { compactionThinkingLevel: "high", streamIdleTimeoutSeconds: 0 } });
      await rpc("agent.compact", { ...params, maxSubagentConcurrency: 4, compactionThinkingLevel: "low", streamIdleTimeoutSeconds: 180 });
      expect(runtimes.at(-1)).toBe(runtime);
      expect(runtime).toMatchObject({ modelRequestSettings: { compactionThinkingLevel: "low", streamIdleTimeoutSeconds: 180 } });
      await rpc("sidecar.configure", { compactionThinkingLevel: "off", streamIdleTimeoutSeconds: 900 });
      expect(runtime).toMatchObject({ modelRequestSettings: { compactionThinkingLevel: "off", streamIdleTimeoutSeconds: 900 } });
      for (let index = 0; index < 4; index++) {
        expect((await task(runtime, `reused-${index}`)).details).toMatchObject({ status: "running" });
      }
      expect((await task(runtime, "reused-over-limit")).details).toMatchObject({ error: expect.stringContaining("4 subagents are already running") });
    } finally {
      await rpc("agent.disposeSession", { sessionId: params.sessionId });
    }
  });

  it("retains a hot setting delivered while a new runtime is restoring history", async () => {
    await import("./sidecar.js");
    const sessionId = "sidecar-restore-race";
    wire.onRestore = async () => {
      await wire.receive!(JSON.stringify({ id: "hot-update", method: "sidecar.configure", params: {
        maxSubagentConcurrency: 1, compactionThinkingLevel: "max", streamIdleTimeoutSeconds: 120,
      } }));
    };
    try {
      await rpc("agent.compact", { ...launch, sessionId, maxSubagentConcurrency: 12 });
      const runtime = runtimes.at(-1)!;
      expect(runtime).toMatchObject({ modelRequestSettings: { compactionThinkingLevel: "max", streamIdleTimeoutSeconds: 120 } });
      expect((await task(runtime, "race-first")).details).toMatchObject({ status: "running" });
      expect((await task(runtime, "race-over-limit")).details).toMatchObject({ error: expect.stringContaining("1 subagents are already running") });
    } finally {
      wire.onRestore = undefined;
      await rpc("agent.disposeSession", { sessionId });
    }
  });
});
