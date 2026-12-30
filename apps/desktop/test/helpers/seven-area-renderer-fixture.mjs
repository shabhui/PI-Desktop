import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import React from "react";
import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";

export async function createRendererFixture() {
  const originalWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32", on: () => () => {} } };
  const vite = await createServer({
    root: fileURLToPath(new URL("../..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { Composer } = await vite.ssrLoadModule("/src/components/Composer.tsx");
  const { ComposerToolbar } = await vite.ssrLoadModule("/src/features/chat/composer/ComposerToolbar.tsx");
  const { SubagentTranscriptTab } = await vite.ssrLoadModule("/src/components/workpanel/SubagentTranscriptTab.tsx");
  const { useAppStore } = await vite.ssrLoadModule("/src/stores/app-store.ts");
  const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
  await createInstance().use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  return { Composer, ComposerToolbar, SubagentTranscriptTab, useAppStore, api,
    async close() {
      await vite.close();
      if (originalWindow === undefined) delete globalThis.window;
      else globalThis.window = originalWindow;
    },
    reset(extra = {}) {
      useAppStore.setState({
        activeSessionId: "parent", sessions: [{ id: "parent", source: "desktop", mode: "agent" }],
        retainedSessionIds: [extra.activeSessionId ?? "parent"],
        messages: [], isRunning: true, runningSessions: { parent: true },
        agentStatuses: { parent: { sessionId: "parent", isRunning: true, currentTurnId: "turn-1" } },
        sessionHistory: {}, transcriptViews: {}, retainedTranscripts: {},
        planningStates: {}, pendingAsks: {}, planCheckpoints: {}, sessionCompactions: {},
        queuedPrompts: {}, providers: [], providerModels: {}, plugins: [], recentModels: [],
        settings: null, workspace: null, composerPrefill: null, draftConfiguration: {},
        showToast: () => {}, ...extra,
      });
    },
    toolbar(tree) {
      const element = find(tree, node => node.type === ComposerToolbar);
      assert.ok(element, "Composer must render its toolbar");
      return element;
    },
    subagentSurface() {
      const outer = renderer(SubagentTranscriptTab, { delegationId: "del-1" })();
      const element = outer.props.children.props.children;
      assert.equal(element.props.delegationId, "del-1", "reach the surface through the session and disclosure providers");
      return renderer(element.type, element.props);
    },
  };
}

// Shallow runner for real components: retain hook state, read real Zustand,
// suppress DOM effects. Tests callback/state contracts, not browser layout or
// React scheduling. Only IPC is replaced by a synthetic bridge in the tests.
export function renderer(Component, props = {}) {
  const values = [];
  let cursor = 0;
  const slot = (initial) => {
    const index = cursor++;
    if (!(index in values)) values[index] = typeof initial === "function" ? initial() : initial;
    return [values[index], (next) => { values[index] = typeof next === "function" ? next(values[index]) : next; }];
  };
  const dispatcher = {
    useState: slot, useRef: (initial) => slot(() => ({ current: initial }))[0],
    useMemo: (fn) => fn(), useCallback: (fn) => fn,
    useEffect() {}, useLayoutEffect() {}, useInsertionEffect() {}, useDebugValue() {},
    useContext: (context) => context._currentValue,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useReducer: (reduce, initial, init) => {
      const [value, set] = slot(() => init ? init(initial) : initial);
      return [value, (action) => set(previous => reduce(previous, action))];
    },
  };
  return () => {
    const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const previous = internals.H;
    cursor = 0; internals.H = dispatcher;
    try { return Component(props); } finally { internals.H = previous; }
  };
}
export function find(tree, predicate) {
  if (!tree || typeof tree !== "object") return null;
  if (Array.isArray(tree)) {
    for (const child of tree) { const found = find(child, predicate); if (found) return found; }
    return null;
  }
  if (predicate(tree)) return tree;
  return find(tree.props?.children, predicate);
}
export const task = (id, delegationId, status, extra = {}) => ({
  id, role: "tool", content: "", createdAt: "2026-01-01T00:00:00Z", toolName: "Task",
  toolCallId: id, toolStatus: "success", toolArgs: { agent: "explorer", task: "Inspect" },
  toolResult: { details: { delegationId, status, modelId: "model-1", thinkingLevel: "medium" } }, ...extra,
});
