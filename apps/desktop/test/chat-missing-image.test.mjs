import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createInstance } from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IPC } from "@pi-desktop/shared";
import { catalogs } from "@pi-desktop/i18n";

const flush = () => new Promise(resolve => setImmediate(resolve));
const local = { id: "session-1", source: "desktop" };
const name = "Figure 1 图.png";

test("an unresolved image never opens a picker or triggers an obsolete session action", async context => {
  const { outputFiles } = await build({
    stdin: {
      contents: 'export { useAppStore } from "./stores/app-store"; export * as hooks from "./hooks/use-preview-target";',
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react-dom", "react-i18next", "i18next"],
    define: { "import.meta.env": JSON.stringify({ DEV: false, MODE: "test" }) },
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
  const { useAppStore, hooks } = module.exports;
  const { I18nextProvider } = createRequire(import.meta.url)("react-i18next");
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  const render = component => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(component)));
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  context.after(() => { globalThis.window = previousWindow; globalThis.document = previousDocument; });
  const calls = [];
  let lookup;
  globalThis.window = {
    matchMedia: () => ({ matches: false }),
    piDesktop: {
      platform: "win32",
      getDroppedFilePath: file => file.nativePath,
      invoke: async (channel, request) => {
        calls.push({ channel, request });
        assert.equal(channel, IPC.invoke.fsResolveRef);
        return { ok: true, data: await lookup(request.ref) };
      },
    },
  };
  globalThis.document = { createElement: () => assert.fail("No local file picker") };
  const current = useAppStore.getState;
  const reset = (patch = {}) => {
    calls.length = 0;
    lookup = async () => ({ match: null });
    const state = {
      sessions: [local], activeSessionId: local.id, workspace: { path: "C:/project" },
      toasts: [], workPanelOpen: false, workPanelTabs: [], workPanelContexts: {}, activeWorkPanelTabId: null,
      ...patch,
    };
    Object.assign(useAppStore.getInitialState(), state);
    useAppStore.setState(state);
    let actions;
    function Probe() {
      actions = { open: hooks.useOpenChatFileRef(), copy: hooks.useCopyChatFileRef(), reveal: hooks.useRevealChatFileRef() };
      return null;
    }
    render(Probe);
    return actions;
  };
  await context.test("a missing image reports the unresolved reference once without a manual picker", async () => {
    reset().open(name);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].request.ref, name);
    assert.equal(current().toasts.length, 1);
    assert.equal(current().toasts[0].action, undefined);
    assert.equal(current().workPanelOpen, false);
  });

  await context.test("copy, reveal, explicit destinations, non-images, remote paths and restrictions never offer a picker", async () => {
    const { open, reveal, copy } = reset();
    for (const perform of [
      () => reveal(name), () => copy(name, undefined, "absolute"),
      () => open(name, undefined, undefined, { destination: "default-browser" }),
      () => open("text.txt"), () => open("https://example.invalid/image.png"), () => open("//server/share/image.png"),
    ]) {
      perform();
      await flush();
      assert.equal(current().toasts.at(-1)?.action, undefined);
    }
    lookup = async () => ({ match: null, reason: "outside-allowed-roots" });
    open(name);
    await flush();
    assert.equal(current().toasts.at(-1)?.action, undefined);
    for (const patch of [
      { workspace: { path: "C:/project", remote: true } }, { sessions: [{ ...local, remoteWorkspace: {} }] },
      { sessions: [{ ...local, source: "remote" }] }, { sessions: [{ ...local, capabilities: { canUseLocalTools: false } }] },
    ]) {
      reset(patch).open(name);
      await flush();
      assert.equal(current().toasts.at(-1)?.action, undefined);
    }
  });

  await context.test("a newer click or changed session silences both missing and failed older lookups", async () => {
    for (const stale of ["click", "session", "workspace"]) {
      const { open } = reset();
      const prior = Promise.withResolvers();
      lookup = ref => ref === name ? prior.promise : { match: null };
      open(name);
      if (stale === "click") open("new.png");
      if (stale === "workspace") useAppStore.setState({ workspace: { path: "D:/other" } });
      if (stale === "session") useAppStore.setState({ activeSessionId: "other" });
      if (stale === "session") prior.reject(new Error("expired"));
      else prior.resolve({ match: null });
      await flush();
      assert.equal(current().toasts.length, stale === "click" ? 1 : 0, stale);
    }
  });
});
