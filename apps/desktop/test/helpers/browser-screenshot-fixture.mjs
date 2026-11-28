import { register } from "node:module";

register(new URL("./ts-import-hooks.mjs", import.meta.url));
const { BrowserHost } = await import("../../electron/main/browser-host.ts");

// A real 2x2 RGB JPEG, encoded at the capture path's quality 70. All four
// pixels are pink (approximately RGB 231,24,73 after lossy encoding).
export const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDBooornP1A/9k=";
export const JPEG_BYTES = Buffer.from(JPEG, "base64");
export const flush = () => new Promise(setImmediate);
export function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
export function observe(promise) {
  const result = { settled: false };
  result.promise = promise.then(
    (value) => Object.assign(result, { settled: true, value }),
    (error) => Object.assign(result, { settled: true, error }),
  );
  return result;
}
export const METRICS = {
  cssContentSize: { x: 0, y: 0, width: 1920, height: 9000 },
  cssVisualViewport: { pageX: 12, pageY: 30, clientWidth: 1920, clientHeight: 1080 },
};

// Only the native WebContents/CDP edge is synthetic. Navigation, page
// availability, screenshot capture and artifact handling use the real host.
export async function browserFixture(t, { reply, scratch, available = true } = {}) {
  const commands = [];
  let attached = false;
  const wc = {
    id: 42,
    isDestroyed: () => false,
    getURL: () => "http://127.0.0.1/fixture",
    getTitle: () => "Screenshot fixture",
    debugger: {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; },
      on() {}, off() {},
      async sendCommand(method, params) {
        commands.push({ method, params });
        if (reply) {
          const result = reply(method, params);
          if (result !== undefined) return result;
        }
        if (method === "Page.getLayoutMetrics") return METRICS;
        if (method === "Runtime.evaluate") return { result: { value: 1 } };
        if (method === "Page.captureScreenshot") return { data: JPEG };
        return {};
      },
    },
  };
  const state = { url: wc.getURL(), title: wc.getTitle(), isLoading: false, canGoBack: false, canGoForward: false };
  const host = new BrowserHost({
    createPane: () => ({
      setWindow() {}, setBounds() {}, setVisible() {}, dispose() {},
      getState: () => state, getWebContents: () => wc,
      captureScreenshot: (run) => run(wc),
      withStableViewport: (run) => run(wc),
      navigateAndWait: async () => state,
    }),
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    getScratchDir: scratch,
    onState() {},
  });
  t.after(() => host.disposeGuest());
  if (available) await host.navigate({ url: state.url }, "requesting-session");
  // Version .24 routes tools by trusted session identity, independent of UI focus.
  const scoped = {
    screenshot: (input, sessionId = "requesting-session") => host.screenshot(input, sessionId),
    cdpCommand: (method, params) => host.cdpCommand(method, params, "requesting-session"),
    click: (uid) => host.click(uid, "requesting-session"),
    fill: (uid, text) => host.fill(uid, text, "requesting-session"),
    evaluate: (expression) => host.evaluate(expression, "requesting-session"),
  };
  return { host: scoped, nativeHost: host, wc, commands };
}
