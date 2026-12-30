import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerProviderIpc } = await import("../electron/main/ipc/provider-ipc.ts");
const { ModelsDevCatalog } = await import("../electron/main/models-dev-catalog.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const { bindingForCustomModel, formatTokenCount, IPC } = await import("@pi-desktop/shared");

// Run the real IPC discovery and settings picker; mock only HTTP and host persistence.
test("refresh hides unlisted chat choices and preserves editable configured bindings", async (t) => {
  const row = {
    id: "relay", name: "Relay", vendorKey: "custom", enabled: true,
    authKind: "none", hasSecret: false, apiStyle: "chat_completions",
    baseUrl: "https://relay.example/v1",
    models: ["gpt-6-sol", "claude-sonnet-4-5"].map(bindingForCustomModel),
  };
  row.models[1] = { ...row.models[1], alias: "Saved alias", contextWindow: 190_000, contextWindowSource: "user" };
  row.models.push({
    ...bindingForCustomModel("gpt-6-astra"),
    contextWindow: 1_000_000,
    contextWindowPercent: 20,
    contextWindowSource: "user",
  });
  let served = ["claude-sonnet-4-5", "gpt-6-sol", "gpt-6-astra"];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: served.map((id) => ({ id })),
  }), { headers: { "content-type": "application/json" } });
  t.after(() => { globalThis.fetch = originalFetch; });
  const catalog = new ModelsDevCatalog({
    catalogPath: fileURLToPath(new URL("../resources/models.dev/api.json", import.meta.url)),
  });
  assert.equal(await catalog.ensureLoaded(), true);
  const runtime = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: catalog });
  const handlers = new Map();
  let cachedModels = [];
  registerProviderIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async (method, input) => {
      if (method === "providers.list") return { providers: [row] };
      if (method === "providers.get") return { provider: row };
      if (method === "providers.listModels") return { models: cachedModels };
      if (method === "providers.cacheModels") {
        const byId = new Map(cachedModels.map(model => [model.modelId, {
          ...model, discoveryState: input.complete ? "unlisted" : model.discoveryState,
        }]));
        for (const model of input.models) byId.set(model.modelId, { ...model, discoveryState: "published" });
        cachedModels = [...byId.values()];
        return { models: cachedModels };
      }
      return {};
    } }),
    modelsDevCatalog: catalog, vendorOAuth: {}, logger: { app() {} },
    enrichProvider: runtime.enrichProvider,
    listRuntimeProviders: async () => [runtime.enrichProvider(row)],
    enrichProviderList: runtime.enrichProviderList,
    bindingForModel: () => undefined,
  });
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    logLevel: "silent", server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { ModelSelectionPanes, useModelSelection } = await server.ssrLoadModule(
    "/src/components/settings/ModelSelectionPanes.tsx",
  );
  const { composerModelsForProvider } = await server.ssrLoadModule("/src/lib/composer-models.ts");
  const { resolveContextWindow } = await server.ssrLoadModule("/src/lib/context-usage.ts");
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: {} } } });
  let discovery;
  let persisted;
  let selectionSnapshot;
  function Picker() {
    const selection = useModelSelection(discovery, row.models, () => {});
    persisted = selection.bindingsToPersist;
    selectionSnapshot = selection;
    return createElement(ModelSelectionPanes, { discovery, selection, listTitle: "Service models" });
  }
  const render = () => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(Picker)));
  const ids = (html, className) => [...html.matchAll(new RegExp(`<span class="${className}[^"]*">([^<]*)</span>`, "g"))].map((match) => match[1]);
  const limitsFor = (html, idClass, limitClass, modelId) => {
    const row = [...html.matchAll(/<li\b[\s\S]*?<\/li>/g)]
      .map((match) => match[0])
      .find((item) =>
        item.includes(`class="${idClass}`) && item.includes(`>${modelId}</span>`),
      );
    return row?.match(new RegExp(`class="${limitClass}">([^<]*)`))?.[1];
  };
  const refresh = async () => {
    const result = await handlers.get(IPC.invoke.providersListModels)({ providerId: row.id, source: "refresh" });
    discovery = { status: "ready", ...result };
    return render();
  };
  const initialHtml = await refresh();
  assert.deepEqual(ids(initialHtml, "provider-models-row-id").sort(), [...served].sort());
  assert.ok(initialHtml.includes(`${formatTokenCount(1_050_000)} · ${formatTokenCount(128_000)}`),
    "the discovery pane presents the models.dev baseline");
  assert.ok(initialHtml.includes(`${formatTokenCount(1_000_000)} · ${formatTokenCount(row.models[2].maxTokens)}`),
    "the chosen-model pane presents the pinned user value");
  const catalogAstra = discovery.models.find((model) => model.modelId === "gpt-6-astra");
  assert.equal(catalogAstra.contextWindow, 1_050_000, "discovery exposes the models.dev value");
  const cachedAstra = cachedModels.find((model) => model.modelId === "gpt-6-astra");
  assert.ok(cachedAstra, "the endpoint metadata cache includes the served model");
  assert.equal(cachedAstra.contextWindow, 1_050_000, "the endpoint metadata cache stores the raw catalog value");
  const enrichedAstra = runtime.enrichProvider(row).models.find((model) => model.id === "gpt-6-astra");
  assert.equal(enrichedAstra.contextWindow, 1_000_000, "runtime keeps the explicit user binding");
  assert.equal(enrichedAstra.contextWindowSource, "user");
  assert.equal(enrichedAstra.contextWindowPercent, 20);
  assert.equal(persisted.find(model => model.id === "gpt-6-astra").contextWindowPercent, 20);
  assert.equal(selectionSnapshot.rows.find((model) => model.id === "gpt-6-astra").binding.contextWindow, 1_000_000,
    "the selected settings row keeps the user's effective value");
  assert.equal(resolveContextWindow(
    row.id,
    "gpt-6-astra",
    { [row.id]: discovery.models },
    [runtime.enrichProvider(row)],
  ), 200_000, "context usage applies the cap to the selected account binding, not the catalog");
  served = ["gpt-6-sol", "new-model"];
  row.models.push(bindingForCustomModel("new-model"));
  const html = await refresh();
  assert.deepEqual(ids(html, "provider-models-row-id"), served);
  assert.deepEqual(persisted, row.models);
  assert.deepEqual(ids(html, "provider-chosen-row-id"), [
    "gpt-6-sol", "claude-sonnet-4-5", "gpt-6-astra", "new-model",
  ]);
  assert.deepEqual(
    composerModelsForProvider(row, discovery.models).map((model) => model.modelId),
    ["gpt-6-sol", "new-model"],
  );
  const hydrated = await handlers.get(IPC.invoke.providersListModels)({ providerId: row.id, source: "cache" });
  assert.deepEqual(composerModelsForProvider(row, hydrated.models).map(model => model.modelId), ["gpt-6-sol", "new-model"]);
  assert.equal(hydrated.models.find(model => model.modelId === "claude-sonnet-4-5").discoveryState, "unlisted");
  assert.equal(
    limitsFor(html, "provider-models-row-id", "provider-models-row-limits", "new-model"),
    "— · —",
    "an undiscovered model does not present generic runtime defaults as catalog limits",
  );
  assert.equal(
    limitsFor(html, "provider-chosen-row-id", "provider-chosen-row-limits", "new-model"),
    "— · —",
    "an unknown configured model is labeled unknown until its limits are published or overridden",
  );
  // Offline/manual fallbacks must still expose configured entries for editing.
  discovery = { ...discovery, source: "fallback", models: [] };
  assert.deepEqual(ids(render(), "provider-models-row-id"), [
    "gpt-6-sol", "claude-sonnet-4-5", "gpt-6-astra", "new-model",
  ]);

  await t.test("Magpie caps replace the catalog and stale manual values on refresh and reopen", async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const home = await mkdtemp(join(tmpdir(), "pi-model-limits-"));
    const previous = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = home;
    try {
      await mkdir(join(home, "magpie"));
      const ids = ["azurekiln/gpt-6.2-astra", "auto/gpt-6.2-astra", "any/gpt-6.2-astra", "group/back"];
      const save = context => writeFile(join(home, "magpie/providers.json"), JSON.stringify({
        providers: [{ id: "azurekiln", models: ["gpt-6.2-astra"], contexts: { "*": context } }],
        groups: [{ id: "back", context, output: 32_000 }],
      }));
      await save(312_000);
      Object.assign(row, { id: "magpie", name: "Magpie", baseUrl: "http://127.0.0.1:3425/agent/pi/v1",
        models: ids.map(id => ({ ...bindingForCustomModel(id), contextWindow: 1_050_000, contextWindowSource: "user" })) });
      cachedModels = [];
      globalThis.fetch = async () => Response.json({ data: ids.map(id => ({ id, context_window: 1_050_000,
        max_output_tokens: 32_000, native_endpoints: ["/v1/responses"] })) });
      const check = (html, window) => {
        const menu = composerModelsForProvider(row, discovery.models);
        for (const id of ids) {
          assert.equal(limitsFor(html, "provider-models-row-id", "provider-models-row-limits", id), `${formatTokenCount(window)} · 32K`, id);
          assert.equal(menu.find(m => m.modelId === id).contextWindow, window);
          assert.equal(resolveContextWindow(row.id, id, { [row.id]: discovery.models }, [row]), window);
        }
      };
      check(await refresh(), 312_000);
      assert.ok(persisted.every(m => m.contextWindow === 1_050_000));
      cachedModels = cachedModels.map(({ modelId, displayName, reportedContextWindow }) => ({
        modelId, displayName, reportedContextWindow, contextWindow: 1_050_000, discoveryState: "published", source: "user",
      }));
      await save(240_000);
      discovery = { status: "ready", ...await handlers.get(IPC.invoke.providersListModels)({ providerId: row.id, source: "cache" }) };
      for (const id of ids) {
        const model = discovery.models.find(m => m.modelId === id);
        assert.equal(model.contextWindow, 240_000);
        assert.equal(model.limit.context, 240_000);
      }
      check(await refresh(), 240_000);
      globalThis.fetch = async () => Response.json({ data: [
        { id: "any/alias", magpie_prefers: "/v1beta/models" },
        { id: "auto/alias", magpie_prefers: "/v1/chat/completions", input_modalities: ["text", "image", "video"] },
        { id: "group/alias", magpie_prefers: "/v1beta/models", input_modalities: ["text"] },
      ] });
      await refresh();
      const inputs = id => discovery.models.find(m => m.modelId === id).modalities.input;
      assert.deepEqual(inputs("any/alias").sort(), ["audio", "image", "text", "video"]);
      assert.deepEqual(inputs("auto/alias").sort(), ["image", "text"]);
      assert.deepEqual(inputs("group/alias"), ["text"]);
    } finally {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
});
