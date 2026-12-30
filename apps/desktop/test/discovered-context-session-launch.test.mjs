import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch resolves the saved endpoint's context window", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "discovered-context-launch-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bundleDir = join(temp, "bundle");
  await build({
    entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
    outdir: bundleDir,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    // Resolve external packages from the workspace even when the bundle is in the system temp directory.
    plugins: [{ name: "resolve-packages", setup(builder) {
      builder.onResolve({ filter: /^[a-z@]/ }, ({ path }) => ({
        path: import.meta.resolve(path),
        external: true,
      }));
    } }],
    splitting: true,
  });
  // Split output keeps the Electron certificate-retry chunk lazy: the entry
  // chunk never imports `electron`, so plain Node can load the production
  // launch code without an app runtime.
  const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "session-launch.js")).href);

  const modelId = "relay/large-model";
  const binding = {
    id: modelId,
    contextWindow: 1_050_000,
    contextWindowSource: "catalog",
    maxTokens: 128_000,
    thinkingLevels: [],
    defaultThinkingLevel: null,
  };
  const provider = {
    id: "relay",
    name: "Relay",
    authKind: "none",
    baseUrl: "http://127.0.0.1:9/v1",
    apiStyle: "responses",
    models: [binding],
  };
  const discoveredModel = {
    providerId: provider.id,
    modelId,
    source: "discovered",
    discoveryState: "published",
    contextWindow: 500_000,
    reportedContextWindow: 500_000,
  };
  let cachedModels = [discoveredModel];
  let cacheError;
  const warnings = [];
  const shell = {
    id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true,
  };
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      switch (method) {
        case "commandShells.list":
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        case "providers.list": return { providers: [provider] };
        case "providers.getSecret": return {};
        case "providers.listModels":
          assert.equal(params.providerId, provider.id);
          assert.deepEqual(params.endpoint, { baseUrl: provider.baseUrl, apiStyle: provider.apiStyle });
          if (cacheError) throw cacheError;
          return { models: cachedModels };
        case "skills.disabledBuiltins": return { disabled: [] };
        case "skills.active": return { skills: [] };
        case "mcp.active": return { servers: [] };
        case "agents.active": return { subagents: [] };
        case "agents.disabledBuiltins": return { disabled: [] };
        default: throw new Error(`Unexpected fixture Host method: ${method}`);
      }
    },
  };
  const launchRuntime = createSessionLaunchRuntime({
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app(...args) { warnings.push(args); } },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(),
    dataDir: temp,
    vendorOAuth: { async bindingFor() { return undefined; } },
    modelsDevCatalog: {
      async ensureLoaded() {},
      configureAccount() {},
      modelConfigFor: () => ({
        source: "models.dev", name: "Large model", input: ["text"], reasoning: false,
        contextWindow: 1_050_000, catalogContextWindow: 1_050_000, maxTokens: 128_000,
      }),
    },
    getWorkspacePath: () => null,
    pluginActiveInProject: () => true,
    bindingForModel: (row, selectedId) => row.models?.find((entry) => entry.id === selectedId),
    effectiveSubagentModelConfig: (_row, _id, modelConfig) => ({
      modelConfig, capabilities: { supportsReasoning: false, supportedThinkingLevels: ["off"] },
    }),
    normalizeThinkingLevel: () => "off",
  });
  async function launchModel() {
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-fixture", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    );
    return sidecarParams.provider.modelConfig;
  }

  const discovered = await launchModel();
  assert.equal(discovered.contextWindow, 500_000);
  assert.equal(discovered.maxTokens, 128_000);

  await t.test("a user window takes precedence", async () => {
    provider.models = [{ ...binding, contextWindow: 300_000, contextWindowSource: "user" }];
    assert.equal((await launchModel()).contextWindow, 300_000);
    provider.models = [binding];
  });

  await t.test("a legacy binding keeps its saved window", async () => {
    provider.models = [{ ...binding, contextWindow: 350_000, contextWindowSource: undefined }];
    assert.equal((await launchModel()).contextWindow, 350_000);
    provider.models = [binding];
  });

  await t.test("an enriched cache row without a report leaves the catalog window in place", async () => {
    cachedModels = [{ ...discoveredModel, reportedContextWindow: undefined }];
    assert.equal((await launchModel()).contextWindow, 1_050_000);
  });

  await t.test("another route and an unlisted record leave the catalog window in place", async () => {
    cachedModels = [
      { ...discoveredModel, modelId: "another-relay/large-model" },
      { ...discoveredModel, discoveryState: "unlisted" },
    ];
    assert.equal((await launchModel()).contextWindow, 1_050_000);
  });

  await t.test("a cache read failure leaves the catalog window in place", async () => {
    cacheError = new Error("fixture cache read failure");
    assert.equal((await launchModel()).contextWindow, 1_050_000);
    assert.ok(warnings.some(([, level, message]) => level === "warn" && message.includes("cache")));
  });

  await t.test("Magpie supplies the session and delegated model settings without changing the saved row", async (t) => {
    provider.enabled = true;
    provider.name = "Magpie";
    provider.vendorKey = "custom";
    provider.baseUrl = "https://relay.example/agent/pi/v1";
    provider.models = [
      { ...binding, contextWindowSource: "user", maxTokensSource: "user" },
      { ...binding, id: "relay/second", availableForSubagents: true },
    ];
    const probe = t.mock.method(globalThis, "fetch", async (url) => {
      assert.equal(url, `${provider.baseUrl}/models`);
      return Response.json({ data: [
        { id: modelId, magpie_label: "A", context_window: 320_000, max_output_tokens: 16_000, native_endpoints: ["/v1/messages"] },
        { id: "relay/second", context_window: 460_000, native_endpoints: ["/v1/chat/completions"] },
      ] });
    });
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-fixture", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    );
    assert.equal(sidecarParams.provider.apiStyle, "anthropic_messages");
    assert.equal(sidecarParams.provider.modelConfig.contextWindow, 320_000);
    assert.equal(sidecarParams.provider.magpieWindow?.contextWindow, 320_000);
    assert.equal(sidecarParams.provider.magpieWindow.modelId, modelId);
    assert.ok(Number.isSafeInteger(sidecarParams.provider.magpieWindow.observedAt));
    assert.equal(sidecarParams.provider.modelConfig.maxTokens, 16_000);
    const delegated = Object.values(sidecarParams.subagentProviders).find((row) => row.modelId === "relay/second");
    assert.equal(delegated.apiStyle, "chat_completions");
    assert.equal(delegated.modelConfig.contextWindow, 460_000);
    const switched = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-fixture", { providerId: provider.id, modelId: "relay/second" }, { defaultMode: "agent" },
    );
    assert.equal(switched.sidecarParams.provider.apiStyle, "chat_completions");
    assert.equal(switched.sidecarParams.provider.modelConfig.contextWindow, 460_000);
    const hot = await launchRuntime.resolveSessionModel("session-fixture", { providerId: provider.id, modelId }, {}, { modelId: "relay/second" });
    assert.equal(hot.binding.apiStyle, switched.sidecarParams.provider.apiStyle);
    assert.equal(hot.binding.modelConfig.contextWindow, 460_000);
    assert.equal(hot.binding.magpieWindow?.contextWindow, 460_000);
    assert.equal(hot.binding.magpieWindow.modelId, "relay/second");
    assert.equal(hot.binding.magpieWindow.providerId, provider.id);
    const originalModels = provider.models;
    t.after(() => { provider.models = originalModels; });
    provider.models = originalModels.map(row => ({ ...row }));
    provider.models[0].contextWindowPercent = 50;
    provider.models[0].availableForSubagents = true;
    provider.models[1].contextWindowPercent = 40;
    const capped = (await launchRuntime.resolveAgentRuntimeLaunch(
      "capped", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    )).sidecarParams;
    assert.equal(capped.provider.magpieWindow.contextWindow, 320_000);
    assert.equal(capped.provider.modelConfig.contextWindow, 160_000);
    const config = id => Object.values(capped.subagentProviders).find(row => row.modelId === id).modelConfig;
    assert.equal(config(modelId).contextWindow, 160_000);
    assert.equal(config("relay/second").ceilingContextWindow, 460_000);
    assert.equal(config("relay/second").contextWindow, 184_000);
    assert.equal(config("relay/second").limit.input, 184_000);
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(provider.apiStyle, "responses");
    assert.equal(provider.models[0].contextWindow, 1_050_000);
  });

  await t.test("the same local Magpie cap governs a large session and a delegated model", async t => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = temp;
    t.after(() => {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previous;
    });
    cacheError = undefined;
    provider.baseUrl = "http://127.0.0.1:3425/agent/launch/v1";
    await mkdir(join(temp, "magpie"));
    await writeFile(join(temp, "magpie/providers.json"), JSON.stringify({
      providers: [{ id: "relay", contexts: { "*": 312_000 } }],
    }));
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: provider.models.map(({ id }) => ({
      id, context_window: 1_050_000, max_output_tokens: 32_000, native_endpoints: ["/v1/messages"],
    })) }));
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
      "ctx-session", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    );
    const delegate = Object.values(sidecarParams.subagentProviders).find(row => row.modelId === "relay/second");
    for (const target of [sidecarParams.provider, delegate]) {
      assert.equal(target.modelConfig.contextWindow, 312_000);
      assert.equal(target.modelConfig.catalogContextWindow, 312_000);
      assert.equal(target.modelConfig.limit.context, 312_000);
      assert.equal(target.apiStyle, "anthropic_messages");
    }
  });

  await t.test("offline Magpie restores the last exact route report for unmarked CLI rows, including delegates", async t => {
    cacheError = undefined;
    provider.id = "magpie";
    provider.name = "Renamed gateway";
    provider.baseUrl = "https://offline.invalid/agent/pi/v1";
    provider.enabled = true;
    provider.models = [modelId, "any/large-model", "group/back"].map(id => ({
      ...binding, id, contextWindowSource: undefined, availableForSubagents: id !== modelId,
    }));
    cachedModels = [
      { ...discoveredModel, modelId: "other/large-model", reportedContextWindow: 900_000 },
      { ...discoveredModel, modelId, reportedContextWindow: 312_000 },
      { ...discoveredModel, modelId: "any/large-model", reportedContextWindow: 256_000 },
      { ...discoveredModel, modelId: "group/back", reportedContextWindow: 111_000, discoveryState: "unlisted" },
    ];
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    const session = { providerId: provider.id, modelId };
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch("offline", session, { defaultMode: "agent" });
    const target = await launchRuntime.resolveSessionModel("offline", session, {}, { modelId: "any/large-model" });
    const delegates = Object.values(sidecarParams.subagentProviders);
    const delegate = id => delegates.find(item => item.modelId === id).modelConfig;
    assert.deepEqual([sidecarParams.provider.modelConfig.contextWindow, target.binding.modelConfig.contextWindow,
      delegate("any/large-model").contextWindow, delegate("group/back").contextWindow], [312_000, 256_000, 256_000, 1_050_000]);
    assert.equal(target.binding.modelConfig.catalogContextWindow, 256_000);
    assert.equal(target.binding.modelConfig.limit.context, 256_000);
  });
});

test("session launch authenticates the local engine probe with the stored secret", async (t) => {
  const temp = await mkdtemp(join(root, "apps/desktop/.authenticated-engine-launch-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bundleDir = join(temp, "bundle");
  await build({
    entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
    outdir: bundleDir,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    splitting: true,
  });
  // Split output keeps the Electron certificate-retry chunk lazy: the entry
  // chunk never imports `electron`, so plain Node can load the production
  // launch code without an app runtime.
  const { createSessionLaunchRuntime } = await import(pathToFileURL(join(bundleDir, "session-launch.js")).href);

  const fixtureKey = "local-engine-fixture-key";
  const modelId = "engine/local-model";
  const binding = {
    id: modelId,
    contextWindow: 1_050_000,
    contextWindowSource: "catalog",
    maxTokens: 128_000,
    thinkingLevels: [],
    defaultThinkingLevel: null,
  };

  // The engine starts at 1M tokens; the subtests below reconfigure it like an
  // engine restart reporting a new capacity, and rotate the stored secret.
  let engineReportedWindow = 1_048_576;
  let secretValue = fixtureKey;
  const authHeaders = [];
  const server = createServer((request, response) => {
    authHeaders.push(request.headers.authorization ?? null);
    if (request.url === "/v1/models" && request.headers.authorization === `Bearer ${fixtureKey}`) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: modelId, max_model_len: engineReportedWindow }] }));
      return;
    }
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "missing bearer token" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

  const provider = {
    id: "local-engine",
    name: "Local engine",
    authKind: "api_key",
    hasSecret: true,
    baseUrl,
    apiStyle: "openai",
    models: [binding],
  };
  // Published cache row the fallback path reads when the probe cannot
  // authenticate; it stays stale through every assertion below.
  const cachedModels = [{
    providerId: provider.id,
    modelId,
    source: "discovered",
    discoveryState: "published",
    contextWindow: 500_000,
    reportedContextWindow: 500_000,
  }];
  const shell = {
    id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true,
  };
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      switch (method) {
        case "commandShells.list":
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        case "providers.list": return { providers: [provider] };
        case "providers.getSecret":
          assert.equal(params.id, provider.id);
          return { value: secretValue };
        case "providers.listModels": return { models: cachedModels };
        case "skills.disabledBuiltins": return { disabled: [] };
        case "skills.active": return { skills: [] };
        case "mcp.active": return { servers: [] };
        case "agents.active": return { subagents: [] };
        case "agents.disabledBuiltins": return { disabled: [] };
        default: throw new Error(`Unexpected fixture Host method: ${method}`);
      }
    },
  };
  const launchRuntime = createSessionLaunchRuntime({
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app() {} },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(),
    dataDir: temp,
    vendorOAuth: { async bindingFor() { return undefined; } },
    modelsDevCatalog: {
      async ensureLoaded() {},
      configureAccount() {},
      modelConfigFor: () => ({
        source: "models.dev", name: "Engine model", input: ["text"], reasoning: false,
        contextWindow: 1_050_000, catalogContextWindow: 1_050_000, maxTokens: 128_000,
      }),
    },
    getWorkspacePath: () => null,
    pluginActiveInProject: () => true,
    bindingForModel: (row, selectedId) => row.models?.find((entry) => entry.id === selectedId),
    effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
    normalizeThinkingLevel: () => "off",
  });
  async function launchModel() {
    const { sidecarParams } = await launchRuntime.resolveAgentRuntimeLaunch(
      "session-fixture", { providerId: provider.id, modelId }, { defaultMode: "agent" },
    );
    return sidecarParams.provider.modelConfig;
  }

  // Without the credential the host never exposes, the old probe sent
  // `Bearer unused`, got a 401, and silently kept the stale published window.
  const probed = await launchModel();
  assert.equal(probed.contextWindow, 1_048_576);
  assert.equal(authHeaders.at(-1), `Bearer ${fixtureKey}`);

  await t.test("a restarted engine reporting a new window wins on the next launch", async () => {
    engineReportedWindow = 2_097_152;
    assert.equal((await launchModel()).contextWindow, 2_097_152);
    assert.equal(authHeaders.at(-1), `Bearer ${fixtureKey}`);
  });

  await t.test("a rotated-away secret falls back to the published cache", async () => {
    secretValue = "wrong-key-after-rotation";
    authHeaders.length = 0;
    assert.equal((await launchModel()).contextWindow, 500_000);
    assert.equal(authHeaders.at(-1), "Bearer wrong-key-after-rotation");
  });
});
