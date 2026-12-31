import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createInstance } from "i18next";
import { Children, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IPC } from "@pi-desktop/shared";
import { catalogs } from "@pi-desktop/i18n";

const flush = () => new Promise(resolve => setImmediate(resolve));
const local = { id: "session-1", source: "desktop" };
const name = "Figure 1 图.png";
const selected = "C:/Pictures/" + name;
const exact = { root: "external", absolutePath: selected, relativePath: name, matchedBy: "exact-absolute" };

test("recovering a missing local image stays a user-initiated, session-owned preview", async context => {
  const { outputFiles } = await build({
    stdin: {
      contents: 'export { useAppStore } from "./stores/app-store"; export { ToastCard } from "./components/Toast"; export * as hooks from "./hooks/use-preview-target";',
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
    },
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react-dom", "react-i18next", "i18next"],
    define: { "import.meta.env": JSON.stringify({ DEV: false, MODE: "test" }) },
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
  const { useAppStore, ToastCard, hooks } = module.exports;
  const { I18nextProvider } = createRequire(import.meta.url)("react-i18next");
  const i18n = createInstance();
  const chat = { ...catalogs.en.chat, chooseOriginalImage: "Choose original image…" };
  await i18n.init({ lng: "en", resources: { en: { translation: { ...catalogs.en, chat } } } });
  const render = component => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, createElement(component)));
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  context.after(() => { globalThis.window = previousWindow; globalThis.document = previousDocument; });
  const calls = [];
  const pickers = [];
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
  globalThis.document = { createElement: tag => {
    assert.equal(tag, "input");
    const input = new EventTarget();
    input.click = () => pickers.push(input);
    return input;
  } };
  const current = useAppStore.getState;
  const reset = (patch = {}) => {
    calls.length = pickers.length = 0;
    lookup = async ref => ({ match: ref === selected ? exact : null });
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
  const clickAction = () => {
    const item = current().toasts.at(-1);
    assert.equal(item?.variant, "error");
    assert.equal(item.action?.label, "Choose original image…");
    let click;
    function ToastProbe() {
      const card = ToastCard({ item });
      click = Children.toArray(card.props.children).find(child => child.props?.children === item.action.label)?.props.onClick;
      return card;
    }
    assert.match(render(ToastProbe), /<button[^>]*>Choose original image…</);
    click();
    assert.equal(current().toasts.length, 0);
    return pickers.at(-1);
  };
  const choose = async (picker, overrides = {}) => {
    picker.files = [{ name, type: "image/png", nativePath: selected, ...overrides }];
    picker.dispatchEvent(new Event("change"));
    await flush();
  };

  await context.test("the toast button alone opens the picker and the resolved original stays in the file panel", async () => {
    reset().open("lost/" + name);
    await flush();
    assert.equal(pickers.length, 0);
    assert.equal(current().workPanelOpen, false);
    const picker = clickAction();
    assert.equal(picker.type, "file");
    assert.equal(picker.accept, "image/*");
    await choose(picker);
    assert.deepEqual(calls, ["lost/" + name, selected].map(ref => ({
      channel: IPC.invoke.fsResolveRef, request: { ref, sessionId: local.id },
    })));
    assert.equal(current().activeWorkPanelTabId, "file:" + selected);
    assert.equal(current().toasts.length, 0);
  });

  await context.test("cancel does not fetch the image, open a panel or repeat the prompt", async () => {
    reset().open(name);
    await flush();
    clickAction().dispatchEvent(new Event("cancel"));
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(current().workPanelOpen, false);
    assert.equal(current().toasts.length, 0);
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
    assert.equal(pickers.length, 0);
  });

  await context.test("rejects substitutes, non-image selections, relative paths and missing native paths before lookup", async () => {
    for (const picked of [
      { name: "other.png" }, { type: "text/html" }, { nativePath: "C:/Pictures/other.png" },
      { nativePath: "../" + name }, { nativePath: "//server/" + name }, { nativePath: null },
    ]) {
      reset().open(name);
      await flush();
      await choose(clickAction(), picked);
      assert.equal(calls.length, 1);
      assert.equal(pickers.length, 1);
      assert.equal(current().workPanelOpen, false);
      assert.equal(current().toasts.at(-1)?.variant, "error");
    }
  });

  await context.test("requires the exact selected file on recheck, never a suffix match, directory or redirect", async () => {
    for (const reply of [
      { match: { ...exact, matchedBy: "basename" } }, { match: { ...exact, target: "directory" } },
      { match: { ...exact, absolutePath: "C:/Other/" + name } }, { match: null, reason: "outside-allowed-roots" },
    ]) {
      reset().open(name);
      await flush();
      lookup = async () => reply;
      await choose(clickAction());
      assert.equal(calls.length, 2);
      assert.equal(current().workPanelOpen, false);
      assert.equal(current().toasts.at(-1)?.variant, "error");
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

  await context.test("the action, picker and completion each revalidate the session, workspace and permission", async () => {
    reset().open(name);
    await flush();
    useAppStore.setState({ activeSessionId: "other" });
    assert.equal(clickAction(), undefined);
    reset().open(name);
    await flush();
    const stalePicker = clickAction();
    useAppStore.setState({ workspace: { path: "D:/other" } });
    await choose(stalePicker);
    assert.equal(calls.length, 1);
    reset().open(name);
    await flush();
    const pending = Promise.withResolvers();
    lookup = () => pending.promise;
    await choose(clickAction());
    useAppStore.setState({ sessions: [{ ...local, capabilities: { canUseLocalTools: false } }] });
    pending.resolve({ match: exact });
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(current().workPanelOpen, false);
    assert.equal(current().toasts.length, 0);
  });
});
