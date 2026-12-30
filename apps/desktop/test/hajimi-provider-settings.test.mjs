import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { createServer } from "vite";

register(new URL("./helpers/provider-settings-source-hooks.mjs", import.meta.url));
const { IPC, bindingForCustomModel, inferEndpointProfile } = await import("@pi-desktop/shared");
const { catalogs } = await import("@pi-desktop/i18n");
const { modelListRequest } = await import("../electron/main/model-discovery.ts");
const { probeDiscoveryCandidates } = await import("../electron/main/provider-endpoint-probe.ts");
const { renderer, find } = await import("./helpers/seven-area-renderer-fixture.mjs");

const style = "hajimi_gemini";
const baseUrl = "https://hajimi.example/relay/v1";
const labels = {
  en: "Hajimi Gemini (synchronous compatibility)",
  "zh-CN": "哈机密 Gemini（同步兼容）",
};
const drainPromises = () => new Promise((resolve) => setImmediate(resolve));

async function settingsFixture(t, language = "en") {
  assert.ok(process.env.PI_SCRATCH_DIR, "settings state must be isolated in session scratch");
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "hajimi-settings-"));
  const file = join(directory, "fixture-providers.json");
  await writeFile(file, JSON.stringify({ providers: [] }));
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const writes = [];
  const requests = [];
  const discoveryInputs = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), `${baseUrl}/models`, "no real host or generation request is permitted");
    requests.push({ url: String(url), method: options?.method ?? "GET", headers: options?.headers });
    return new Response(JSON.stringify({ data: [{ id: "gemini-fixture" }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  const load = async () => JSON.parse(await readFile(file, "utf8"));
  const invoke = async (channel, input) => {
    if (channel === IPC.invoke.providersList) return load();
    if (channel === IPC.invoke.providersCreate || channel === IPC.invoke.providersUpdate) {
      const document = await load();
      const current = document.providers.find((row) => row.id === input.id);
      const { secretValue, ...publicInput } = input;
      const provider = {
        enabled: true, hasSecret: false, hasOauth: false, createdAt: "fixture", updatedAt: "fixture",
        ...current, ...publicInput, id: input.id ?? "fixture-provider",
        hasSecret: Boolean(secretValue || current?.hasSecret),
      };
      document.providers = [provider];
      writes.push({ channel, input: structuredClone(input) });
      await writeFile(file, JSON.stringify(document));
      return { provider: structuredClone(provider) };
    }
    if (channel === IPC.invoke.providersListModels) {
      discoveryInputs.push(structuredClone(input));
      if (input.source === "cache") return { models: [], source: "cache" };
      const profile = inferEndpointProfile({ baseUrl: input.baseUrl, apiStyle: input.apiStyle, explicitApiStyle: true });
      const { outcome } = await probeDiscoveryCandidates({
        origin: profile.origin, candidates: profile.candidates, apiKey: input.apiKey ?? "fixture-key",
      });
      assert.ok(outcome, "the synthetic model list must answer");
      return {
        ...outcome, source: "remote", evidence: outcome.evidence.type,
        // A down-level discovery hint must not replace an explicit generation style.
        apiStyleHint: "chat_completions",
        models: outcome.models.map((model) => ({
          ...model, providerId: input.providerId ?? "", source: "discovered", toolCall: true,
        })),
      };
    }
    throw new Error(`Unexpected fixture IPC channel: ${channel}`);
  };
  globalThis.window = {
    piDesktop: { invoke: async (...args) => ({ ok: true, data: await invoke(...args) }), on: () => () => {}, platform: "win32" },
    setTimeout: () => 0,
  };
  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    cacheDir: join(directory, "vite-cache"), logLevel: "silent",
    resolve: { alias: [
      { find: /^@pi-desktop\/shared$/, replacement: fileURLToPath(new URL("../../../packages/shared/src/index.ts", import.meta.url)) },
      { find: /^@pi-desktop\/i18n$/, replacement: fileURLToPath(new URL("../../../packages/i18n/src/index.ts", import.meta.url)) },
    ] },
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(async () => {
    await vite.close();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  });
  const { ProviderSetupDialog } = await vite.ssrLoadModule("/src/components/settings/ProviderSetupDialog.tsx");
  const { ProviderConnectionFields } = await vite.ssrLoadModule("/src/components/settings/ProviderConnectionFields.tsx");
  const { SettingsMenuSelect } = await vite.ssrLoadModule("/src/components/settings/SettingsMenuSelect.tsx");
  const { ModelSelectionPanes } = await vite.ssrLoadModule("/src/components/settings/ModelSelectionPanes.tsx");
  const { ServiceChooser } = await vite.ssrLoadModule("/src/components/settings/ServiceChooser.tsx");
  const { Button } = await vite.ssrLoadModule("/src/components/ui.tsx");
  const { useAppStore } = await vite.ssrLoadModule("/src/stores/app-store.ts");
  const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({ lng: language, resources: { [language]: { translation: catalogs[language] } } });
  let pendingSave;
  useAppStore.setState({ providers: [], showToast: (message) => {
    if (pendingSave) pendingSave.reject(new Error(message));
    else assert.fail(message);
  } });
  const connection = (tree) => find(tree, (node) => node.type === ProviderConnectionFields);
  const panes = (tree) => find(tree, (node) => node.type === ModelSelectionPanes);
  const menu = (tree) => {
    const fields = connection(tree);
    assert.ok(fields, "the custom connection form must be visible");
    const fieldsTree = renderer(ProviderConnectionFields, fields.props)();
    return find(fieldsTree, (node) => node.type === SettingsMenuSelect);
  };
  const open = (provider) => renderer(ProviderSetupDialog, {
    provider, onClose() {}, onSaved: (saved) => pendingSave.resolve(structuredClone(saved)),
  });
  const save = async (tree) => {
    const button = find(tree, (node) => node.type === Button && node.props.children === i18n.t("settings.saveProvider"));
    assert.ok(button, "save is reachable from the real settings dialog");
    assert.equal(button.props.disabled, false);
    const receipt = new Promise((resolve, reject) => { pendingSave = { resolve, reject }; });
    try {
      button.props.onClick();
      const saved = await receipt;
      await drainPromises();
      return saved;
    } finally {
      pendingSave = undefined;
    }
  };
  return { open, save, connection, panes, menu, SettingsMenuSelect, ServiceChooser, api, requests, discoveryInputs, writes };
}

test("the independent settings option has exact English and Chinese labels", () => {
  assert.equal(catalogs.en.settings.apiStyleHajimiGemini, labels.en);
  assert.equal(catalogs["zh-CN"].settings.apiStyleHajimiGemini, labels["zh-CN"]);
  for (const catalog of Object.values(catalogs)) assert.ok(catalog.settings.apiStyleHajimiGemini);
});

test("Hajimi discovery uses the existing GET /models Bearer request without generating a response", async () => {
  const profile = inferEndpointProfile({ baseUrl: `${baseUrl}/chat/completions/`, apiStyle: style, explicitApiStyle: true });
  const request = modelListRequest({ baseUrl: profile.effectiveBaseUrl, apiStyle: profile.apiStyle, apiKey: "fixture-key" });
  assert.deepEqual(request, { url: `${baseUrl}/models`, headers: { Authorization: "Bearer fixture-key" } });
});

// This uses the existing headless hook/state runner: real dialog, menu, hooks and
// IPC client, with only HTTP and persistence replaced. It does not test DOM,
// React scheduling, automatic debounce, Electron, or real Host storage.
for (const language of Object.keys(labels)) {
  test(`${language}: explicit choice survives discovery, save, reopen, edit and reload`, { timeout: 20_000 }, async (t) => {
    const fixture = await settingsFixture(t, language);
    const render = fixture.open();
    const chooser = find(render(), (node) => node.type === fixture.ServiceChooser);
    assert.ok(chooser);
    chooser.props.onPickService("custom");
    let tree = render();
    let fields = fixture.connection(tree);
    assert.equal(fields.props.apiStyle, "chat_completions", "creation keeps the previous default");
    fields.props.onNameChange("Fixture relay");
    fields.props.onBaseUrlChange(`${baseUrl}/chat/completions/`);
    fields.props.onApiKeyChange("fixture-key");
    tree = render();
    const menu = fixture.menu(tree);
    const option = menu.props.options.find((item) => item.id === style);
    assert.deepEqual(option, { id: style, label: labels[language] });
    const menuTree = renderer(fixture.SettingsMenuSelect, menu.props)();
    const optionList = find(menuTree, node => node.props?.options === menu.props.options && typeof node.props?.choose === "function");
    assert.ok(optionList, "the custom protocol selector renders its options");
    const menuOptions = renderer(optionList.type, optionList.props)();
    const choice = find(menuOptions, (node) => node.props?.role === "option" && node.props.children?.[0]?.props.title === labels[language]);
    assert.ok(choice, "the real settings menu exposes the selectable protocol");
    choice.props.onClick();
    tree = render();
    fields = fixture.connection(tree);
    assert.equal(fields.props.apiStyle, style);
    fields.props.commitBaseUrl();
    tree = render();
    assert.equal(fixture.connection(tree).props.baseUrl, baseUrl);
    fixture.panes(tree).props.onReload();
    await drainPromises();
    tree = render();
    assert.equal(fixture.panes(tree).props.discovery.status, "ready");
    assert.equal(fixture.panes(tree).props.discovery.apiStyleHint, "chat_completions");
    assert.equal(fixture.connection(tree).props.apiStyle, style, "discovery cannot downgrade the selected generation style");
    fixture.panes(tree).props.selection.setModels(() => [bindingForCustomModel("gemini-fixture")]);
    await fixture.save(render());
    assert.equal(fixture.writes[0].input.apiStyle, style);
    assert.equal(fixture.writes[0].input.baseUrl, baseUrl);
    assert.deepEqual(fixture.requests[0], { url: `${baseUrl}/models`, method: "GET", headers: { Authorization: "Bearer fixture-key" } });
    assert.equal(fixture.discoveryInputs[0].apiStyle, style);

    const { providers } = await fixture.api.listProviders();
    const reopen = fixture.open(providers[0]);
    tree = reopen();
    fields = fixture.connection(tree);
    assert.equal(fields.props.apiStyle, style);
    assert.equal(fields.props.custom, true);
    assert.equal(fields.props.baseUrl, baseUrl);
    assert.equal(fixture.menu(tree).props.value, style);
    fields.props.onNameChange("Edited fixture relay");
    fixture.panes(reopen()).props.onReload();
    await drainPromises();
    tree = reopen();
    assert.equal(fixture.connection(tree).props.apiStyle, style);
    await fixture.save(tree);
    const updated = (await fixture.api.listProviders()).providers[0];
    assert.equal(updated.apiStyle, style);
    assert.equal(updated.name, "Edited fixture relay");
    assert.equal(updated.models[0].id, "gemini-fixture");
    assert.equal(fixture.writes[1].input.secretValue, undefined, "an ordinary edit does not rewrite the saved key");
    assert.equal(fixture.connection(fixture.open(updated)()).props.apiStyle, style);
  });
}

test("a Magpie service needs no manual protocol or limits on creation, edit or reopen", async (t) => {
  const fixture = await settingsFixture(t, "zh-CN");
  const render = fixture.open();
  find(render(), (node) => node.type === fixture.ServiceChooser).props.onPickService("custom");
  const fields = fixture.connection(render());
  fields.props.onNameChange("Local gateway");
  fields.props.onBaseUrlChange("http://127.0.0.1:3425/agent/pi/v1");
  const binding = { ...bindingForCustomModel("relay/alpha"), contextWindow: 300_000, contextWindowSource: "user" };
  fixture.panes(render()).props.selection.setModels(() => [binding]);
  const assertAutomatic = (tree) => {
    assert.ok(!fixture.menu(tree), "Magpie selects the protocol for each model");
    const panes = fixture.panes(tree);
    const chosen = renderer(panes.type, panes.props)();
    const limits = find(chosen, (node) => node.props?.className === "provider-chosen-row-limits");
    assert.equal(limits.props.children, "Magpie · 跟随模型");
    const connection = fixture.connection(tree);
    const fieldsTree = renderer(connection.type, connection.props)();
    assert.ok(find(fieldsTree, node => node.props?.readOnly && node.props.value === "Magpie · 跟随模型"));
    const advanced = find(chosen, (node) => node.props?.id === "model-advanced-relay/alpha");
    const form = renderer(advanced.type, advanced.props)();
    assert.ok(!find(form, (node) => node.props?.presets), "manual token inputs are hidden");
  };
  assertAutomatic(render());
  const created = await fixture.save(render());
  assert.equal(created.apiStyle, "chat_completions");
  assertAutomatic(fixture.open({ ...created, apiStyle: "hajimi_gemini" })());
  const reopen = fixture.open({ ...created, apiStyle: "responses" });
  assertAutomatic(reopen());
  fixture.connection(reopen()).props.onNameChange("Magpie remote");
  fixture.connection(reopen()).props.onBaseUrlChange("https://relay.example/agent/pi/v1");
  assertAutomatic(reopen());
  const edited = await fixture.save(reopen());
  assert.equal(edited.apiStyle, "responses", "the old fallback stays available");
  assert.equal(edited.models[0].contextWindow, 300_000);
  const other = fixture.open(edited);
  fixture.connection(other()).props.onNameChange("Ordinary relay");
  assert.equal(fixture.menu(other()).props.value, "responses");
});

test("Magpie refresh shows the selected protocol and enables the matching controls per model", async (t) => {
  const fixture = await settingsFixture(t, "zh-CN");
  const render = fixture.open({ id: "magpie", name: "Renamed relay", vendorKey: "custom", authKind: "none",
    apiStyle: "chat_completions", baseUrl, models: ["group/first", "auto/second"].map(bindingForCustomModel) });
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${baseUrl}/models`);
    return Response.json({ data: [
      { id: "group/first", magpie_prefers: "/v1/messages", native_endpoints: ["/v1/chat/completions"] },
      { id: "auto/second", native_endpoints: ["/v1/responses"] },
    ] });
  };
  fixture.panes(render()).props.onReload();
  await drainPromises();
  const panes = fixture.panes(render());
  assert.equal(panes.props.discovery.status, "ready");
  assert.equal(panes.props.magpieManaged, true);
  const tree = renderer(panes.type, panes.props)();
  const advanced = id => find(tree, node => node.props?.id === `model-advanced-${id}`).props;
  assert.equal(advanced("group/first").apiStyle, "anthropic_messages");
  assert.equal(advanced("auto/second").apiStyle, "responses");
  assert.equal(advanced("auto/second").fastModeBilling, "usage");
  assert.ok(find(tree, node => node.props?.children === catalogs["zh-CN"].settings.apiStyleAnthropic));
  assert.ok(find(tree, node => node.props?.children === catalogs["zh-CN"].settings.apiStyleResponses));
});
