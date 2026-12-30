import { describe, expect, it, vi } from "vitest";
import { IPC, type AppSettings } from "@pi-desktop/shared";
import { createProviderCatalogRuntime } from "../electron/main/runtime/provider-catalog";
import { registerSettingsIpc, type SettingsIpcDependencies } from "../electron/main/ipc/settings-ipc";
import { normalizeSettings as normalizeRendererSettings, validateSettingsWrite as validateRendererSettingsWrite } from "../src/lib/api";
import { searchSettings } from "../src/lib/settings-search";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
// Do not initialize Electron or the OS proxy relay in this isolated IPC test.
vi.mock("../electron/main/network-proxy", () => ({ currentSystemProxyRelayUrl: () => undefined }));

const catalog = createProviderCatalogRuntime({
  getHost: () => null,
  modelsDevCatalog: {} as Parameters<typeof createProviderCatalogRuntime>[0]["modelsDevCatalog"],
});

function fixture(initial: Partial<AppSettings> = {}) {
  let stored = { defaultMode: "agent", theme: "system", enterToSend: true, ...initial } as AppSettings;
  const writes: unknown[] = [];
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const host = {
    binaryPath: "fixture-host",
    async call(method: string, patch: Partial<AppSettings>) {
      if (method === "settings.get") return stored;
      if (method === "settings.set") {
        writes.push(patch);
        stored = { ...stored, ...patch };
        return { ok: true };
      }
      throw new Error(`unexpected host call: ${method}`);
    },
  };
  const sidecar = { call: vi.fn(async () => ({ ok: true })) };
  registerSettingsIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    dataDir: "fixture-data",
    normalizeSettings: catalog.normalizeSettings,
    validateSettingsWrite: catalog.validateSettingsWrite,
    testNetworkProxy: async () => undefined,
    applyNetworkProxyFromAppSettings: async () => undefined,
    currentNetworkProxy: () => ({ mode: "system" }),
    sendToRenderer: vi.fn(),
    applyApplicationMenuSettings: vi.fn(),
    applyDeveloperMode: vi.fn(),
    applyPreventScreenSleep: vi.fn(),
    applyKeepAwakeWhileRunning: vi.fn(),
    applyForegroundCacheWarming: vi.fn(),
    applyUpdatePreference: vi.fn(),
    resolveEffectiveCommandShell: async () => undefined,
  } as unknown as SettingsIpcDependencies);
  return { writes, sidecar, get: () => handlers.get(IPC.invoke.settingsGet)!(), set: (patch: unknown) => handlers.get(IPC.invoke.settingsSet)!(patch) };
}

describe("subagent concurrency settings boundary", () => {
  it("saves and forwards independent compaction and idle settings without losing either", async () => {
    const app = fixture();
    expect(await app.get()).toMatchObject({ compactionThinkingLevel: "auto" });
    await app.set({ compactionThinkingLevel: "xhigh" });
    for (const streamIdleTimeoutSeconds of [0, 30, 3600]) {
      await app.set({ streamIdleTimeoutSeconds });
      const expected = { compactionThinkingLevel: "xhigh", streamIdleTimeoutSeconds };
      expect(await app.get()).toMatchObject(expected);
      expect(app.sidecar.call).toHaveBeenLastCalledWith("sidecar.configure", expect.objectContaining(expected));
    }
    for (const patch of [{ compactionThinkingLevel: "omit" }, { streamIdleTimeoutSeconds: 29 }, { streamIdleTimeoutSeconds: 3601 }]) {
      await expect(app.set(patch)).rejects.toThrow(/compactionThinkingLevel|streamIdleTimeoutSeconds/);
    }
    expect(app.writes).toHaveLength(4);
  });

  it("normalizes legacy reads without rewriting storage", async () => {
    const app = fixture();
    expect(await app.get()).toMatchObject({ maxSubagentConcurrency: 10 });
    expect(app.writes).toEqual([]);
    expect(catalog.normalizeSettings({ maxSubagentConcurrency: "4" })).toMatchObject({ maxSubagentConcurrency: 10 });
  });

  it("persists both bounds and hot-forwards the saved limit without invalidating runtimes", async () => {
    const app = fixture();
    for (const value of [64, 1]) {
      await app.set({ maxSubagentConcurrency: value });
      expect(await app.get()).toMatchObject({ maxSubagentConcurrency: value });
      expect(app.sidecar.call).toHaveBeenLastCalledWith("sidecar.configure", expect.objectContaining({ maxSubagentConcurrency: value }));
    }
    expect(app.writes).toEqual([{ maxSubagentConcurrency: 64 }, { maxSubagentConcurrency: 1 }]);
    expect(app.sidecar.call.mock.calls.every(([method]) => method === "sidecar.configure")).toBe(true);
  });

  it("does not reset the concurrency limit when another setting is written", async () => {
    const app = fixture({ maxSubagentConcurrency: 32 });
    await app.set({ enterToSend: false });
    expect(await app.get()).toMatchObject({ maxSubagentConcurrency: 32, enterToSend: false });
    expect(app.sidecar.call).toHaveBeenLastCalledWith("sidecar.configure", expect.objectContaining({ maxSubagentConcurrency: 32 }));
  });

  it("rejects malformed writes before they reach persistence or running work", async () => {
    const app = fixture({ maxSubagentConcurrency: 16 });
    for (const value of [undefined, null, "4", false, 0, -1, 65, 1.5, NaN, Infinity, [], {}]) {
      await expect(app.set({ maxSubagentConcurrency: value })).rejects.toThrow(/maxSubagentConcurrency/);
    }
    expect(app.writes).toEqual([]);
    expect(app.sidecar.call).not.toHaveBeenCalled();
  });

  it("reports a deferred runtime update while preserving the successful settings write", async () => {
    const app = fixture();
    app.sidecar.call.mockRejectedValueOnce(new Error("fixture configure failure"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(app.set({ maxSubagentConcurrency: 12 })).resolves.toEqual({ ok: true });
      expect(await app.get()).toMatchObject({ maxSubagentConcurrency: 12 });
      expect(warning).toHaveBeenCalledWith("[settings] Runtime configuration update failed; saved settings will apply on the next session launch.");
    } finally { warning.mockRestore(); }
  });
});

describe("subagent concurrency renderer boundary", () => {
  const settings = (maxSubagentConcurrency?: unknown) => ({
    defaultMode: "agent", theme: "system", enterToSend: true,
    defaultCommandShell: "windows-powershell", maxSubagentConcurrency,
  }) as AppSettings;

  it("normalizes legacy and malformed reads while retaining configured bounds", () => {
    for (const [value, expected] of [[undefined, 10], [null, 10], ["4", 10], [0, 10], [65, 10], [1.5, 10], [1, 1], [64, 64]]) {
      expect(normalizeRendererSettings(settings(value)).maxSubagentConcurrency).toBe(expected);
    }
  });

  it("accepts valid partial writes and rejects malformed values before IPC", () => {
    for (const value of [1, 10, 64]) {
      expect(validateRendererSettingsWrite(settings(value)).maxSubagentConcurrency).toBe(value);
    }
    expect(validateRendererSettingsWrite({ enterToSend: false } as AppSettings)).toEqual({ enterToSend: false });
    for (const value of [undefined, null, "4", false, 0, -1, 65, 1.5, NaN, Infinity, [], {}]) {
      expect(() => validateRendererSettingsWrite(settings(value))).toThrow(/maxSubagentConcurrency/);
    }
  });

  it("finds provider limits and compaction controls from translated settings search", () => {
    for (const language of ["en", "zh-CN"] as const) {
      const translations = flattenCatalog(catalogs[language]);
      for (const key of ["settings.maxSubagentConcurrency", "settings.maxSubagentConcurrencyDesc",
        "settings.streamIdleTimeoutSeconds", "settings.streamIdleTimeoutSecondsDesc",
        "settings.compactionThinkingLevel", "settings.compactionThinkingLevelDesc"]) {
        const tab = key.includes("compaction") ? "chat" : "behavior";
        expect(translations[key]).toBeTruthy();
        const hits = searchSettings(translations[key], (entry) => translations[entry] ?? entry);
        expect(hits).toContainEqual({ tab, tabLabelKey: "settings.nav." + tab, rowKey: key });
      }
    }
  });
});
