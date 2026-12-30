import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
// Never import `electron`: some installations auto-download on import.
const electronBinary = process.env.PI_DESKTOP_TEST_ELECTRON_BINARY || join(root, "apps/desktop/node_modules/electron/dist",
  process.platform === "win32" ? "electron.exe" : process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { AgentBehaviorSettings } from "../src/features/settings/pages/AgentBehaviorSettings";
import { ContextStrategySettings } from "../src/features/settings/pages/ContextStrategySettings";

const writes = [];
let rejectWrite = false;
window.piDesktop = { platform: "win32", on() { return () => {}; }, async invoke() { return { ok: true, data: null }; } };
await i18n.use(initReactI18next).init({
  lng: "en", fallbackLng: "en", keySeparator: false,
  resources: Object.fromEntries(["en", "zh-CN"].map(lang => [lang, { translation: flattenCatalog(catalogs[lang]) }])),
  interpolation: { escapeValue: false },
});
let persisted = { defaultMode: "agent", theme: "light", enterToSend: true };
function Harness() {
  const [settings, setSettings] = React.useState(persisted);
  const saveSettings = async patch => {
    if (rejectWrite) throw new Error("fixture save failure");
    writes.push(patch);
    persisted = { ...persisted, ...patch };
    setSettings(persisted);
  };
  return <>
    <AgentBehaviorSettings settings={settings} saveSettings={saveSettings} />
    <ContextStrategySettings settings={settings} saveSettings={saveSettings} />
  </>;
}
const rootNode = createRoot(document.getElementById("root"));
flushSync(() => rootNode.render(<Harness />));
const settle = () => new Promise(resolve => setTimeout(resolve, 32));
const input = () => document.querySelector('input[aria-label="Maximum concurrent subagents"]');
const timeout = () => document.querySelector('input[aria-label="Model idle timeout (seconds)"]');
const thinking = () => document.querySelector('[aria-haspopup="listbox"][aria-label="Compaction thinking level"]');
const ensure = (value, message) => { if (!value) throw new Error(message); };
async function enter(value, key = false, control = input()) {
  control.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  flushSync(() => { setter.call(control, value); control.dispatchEvent(new Event("input", { bubbles: true })); });
  flushSync(() => key ? control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) : control.blur());
  // A hidden Electron window has no native focus, so blur does not dispatch
  // focusout even though activeElement changes. Deliver the browser event.
  flushSync(() => control.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  await settle();
}
window.runConcurrencySettingsProbe = async () => {
  await settle();
  ensure(input(), "subagent concurrency numeric control missing");
  ensure(input().type === "number" && input().value === "10", "legacy default must be 10");
  ensure(input().min === "1" && input().max === "64" && input().step === "1", "numeric bounds missing");
  await enter("64", true);
  ensure(input().value === "64" && persisted.maxSubagentConcurrency === 64, "Enter did not persist 64: " + JSON.stringify({ value: input().value, persisted, writes, active: document.activeElement?.tagName, alert: document.querySelector('[role="alert"]')?.textContent }));
  for (const bad of ["", "0", "65", "1.5", "-2"]) {
    await enter(bad);
    ensure(writes.length === 1, "invalid value was persisted: " + bad);
    ensure(input().getAttribute("aria-invalid") === "true", "invalid input is not marked");
    ensure(document.querySelector('[role="alert"]').textContent.includes("1") && document.querySelector('[role="alert"]').textContent.includes("64"), "translated validation error missing");
  }
  await enter("1");
  ensure(persisted.maxSubagentConcurrency === 1, "lower bound not persisted");
  ensure(!document.querySelector('[role="alert"]'), "validation error did not clear");
  flushSync(() => rootNode.render(null));
  flushSync(() => rootNode.render(<Harness />));
  await settle();
  ensure(input().value === "1", "persisted limit lost on reopening");
  rejectWrite = true;
  await enter("12");
  ensure(input().value === "1" && persisted.maxSubagentConcurrency === 1, "save failure did not restore saved limit");
  ensure(document.querySelector('[role="alert"]').textContent.includes("save"), "save failure not visible");
  ensure(timeout().value === "180", "legacy idle timeout default missing");
  await enter("31", true, timeout());
  ensure(timeout().value === "180" && !persisted.streamIdleTimeoutSeconds, "failed timeout save was not rolled back");
  rejectWrite = false;
  for (const invalid of ["", "1", "29", "45.7", "3601"]) {
    await enter(invalid, false, timeout());
    ensure(timeout().getAttribute("aria-invalid") === "true" && writes.length === 2, "invalid timeout was accepted: " + invalid);
  }
  await enter("30", true, timeout());
  await enter("0", false, timeout());
  ensure(persisted.streamIdleTimeoutSeconds === 0, "disabling stream watchdog failed");
  ensure(thinking()?.textContent.includes("Auto"), "legacy compaction thinking default missing");
  thinking().scrollIntoView({ block: "center" });
  flushSync(() => thinking().click());
  await settle();
  const options = Array.from(document.querySelectorAll('.settings-menu-select-list [role="option"]'));
  const levels = options.map(option => option.textContent.trim()).join(",");
  ensure(levels === "Auto,off,minimal,low,medium,high,xhigh,max", "unexpected compaction options: " + levels);
  options.find(option => option.textContent.trim() === "high").click();
  await settle();
  ensure(persisted.compactionThinkingLevel === "high", "thinking level was not saved");
  flushSync(() => rootNode.render(null));
  flushSync(() => rootNode.render(<Harness />));
  await settle();
  ensure(timeout().value === "0" && thinking().textContent.includes("high"), "request settings were lost on reopen");
  await i18n.changeLanguage("zh-CN");
  await settle();
  ensure(document.querySelector('input[aria-label="子代理并发上限"]'), "Chinese label missing");
  ensure(document.querySelector('input[aria-label="模型空闲超时（秒）"]'), "Chinese timeout label missing");
  ensure(document.querySelector('[aria-haspopup="listbox"][aria-label="压缩思考等级"]'), "Chinese compaction label missing");
  return { writes, persisted: persisted.maxSubagentConcurrency };
};
`;

test("subagent, timeout and compaction controls validate, persist, reopen and report save errors", {
  timeout: 60_000,
  skip: !existsSync(electronBinary) ? "Existing Electron binary unavailable; no downloads allowed" : process.platform === "linux" && !process.env.DISPLAY ? "Isolated component test requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "subagent-concurrency-ui-"));
  try {
    await build({
      stdin: { contents: fixtureSource, resolveDir: join(root, "apps/desktop/test"), sourcefile: "subagent-concurrency-fixture.tsx", loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'none\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.runConcurrencySettingsProbe()");
    console.log("CONCURRENCY_PROBE " + JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`);
    const env = { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: "1" };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronBinary, ["--disable-background-networking", join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 45_000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find(value => value.startsWith("CONCURRENCY_PROBE "));
    assert.ok(line, output.slice(-6000));
    assert.deepEqual(JSON.parse(line.slice("CONCURRENCY_PROBE ".length)), { writes: [
      { maxSubagentConcurrency: 64 }, { maxSubagentConcurrency: 1 }, { streamIdleTimeoutSeconds: 30 },
      { streamIdleTimeoutSeconds: 0 }, { compactionThinkingLevel: "high" },
    ], persisted: 1 });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
