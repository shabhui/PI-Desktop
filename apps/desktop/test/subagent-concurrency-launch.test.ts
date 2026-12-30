import { expect, it, vi } from "vitest";
import { createSessionLaunchRuntime, type SessionLaunchRuntimeDependencies } from "../electron/main/runtime/session-launch";

// Main owns remote transports and OAuth; neither is used by this local fixture.
vi.mock("../electron/main/bootstrap/remote-hosts", () => ({ getActiveRemoteHostsBoot: () => null }));
vi.mock("../electron/main/oauth", () => ({ OAUTH_AUTH_KIND: "oauth" }));

it("session launch forwards normalized subagent concurrency separately from provider capacity", async () => {
  const provider = { id: "fixture", name: "Fixture", authKind: "none", apiStyle: "openai-completions", enabled: true, models: [], defaultModelId: "fixture-model", maxConcurrentRequests: 3 };
  const host = {
    isAvailable: () => true,
    async call(method: string) {
      const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
      switch (method) {
        case "commandShells.list": return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        case "providers.list": return { providers: [provider] };
        case "providers.getSecret": return { value: "" };
        case "skills.disabledBuiltins":
        case "agents.disabledBuiltins": return { disabled: [] };
        case "skills.active": return { skills: [] };
        case "mcp.active": return { servers: [] };
        case "agents.active": return { subagents: [] };
        default: throw new Error(`unexpected fixture Host method: ${method}`);
      }
    },
  };
  const launch = createSessionLaunchRuntime({
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app() {} },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir: process.env.PI_SCRATCH_DIR || "fixture-data",
    vendorOAuth: { async bindingFor() { return undefined; } },
    modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
    getWorkspacePath: () => null, pluginActiveInProject: () => true, bindingForModel: () => undefined,
    effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
    normalizeThinkingLevel: () => "off",
  } as unknown as SessionLaunchRuntimeDependencies);
  for (const [value, expected] of [[undefined, 10], [1, 1], [64, 64], ["4", 10]]) {
    const result = await launch.resolveAgentRuntimeLaunch("fixture-session", { providerId: provider.id, modelId: provider.defaultModelId }, {
      defaultMode: "agent", maxSubagentConcurrency: value, compactionThinkingLevel: "high", streamIdleTimeoutSeconds: 0,
    });
    expect(result.sidecarParams.maxSubagentConcurrency).toBe(expected);
    expect(result.sidecarParams).toMatchObject({ compactionThinkingLevel: "high", streamIdleTimeoutSeconds: 0 });
    expect(result.sidecarParams.provider.maxConcurrentRequests).toBe(3);
  }
});
