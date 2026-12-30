import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as stub from "./helpers/react-hook-stub.mjs";

const hookSource = readFileSync(
  new URL("../src/lib/use-referenced-image-data-url.ts", import.meta.url),
  "utf8",
);

class FakeIntersectionObserver {
  static instances = [];

  constructor(callback, options) {
    this.callback = callback;
    this.options = options;
    this.observed = new Set();
    this.disconnected = false;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element) {
    this.observed.add(element);
  }

  unobserve(element) {
    this.observed.delete(element);
  }

  disconnect() {
    this.observed.clear();
    this.disconnected = true;
  }

  fire(element, isIntersecting) {
    this.callback([{ target: element, isIntersecting }]);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let index = 0; index < 6; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function render(hookFn) {
  return stub.__render(hookFn);
}

function loadHook() {
  const calls = [];
  const state = {
    sessionId: "session-1",
    read: async (ref) => ({ kind: "image", dataUrl: `data:${ref}` }),
  };
  const { outputText } = ts.transpileModule(hookSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: "use-referenced-image-data-url.ts",
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      switch (id) {
        case "react":
          return stub;
        case "./remote-session-safety":
          return { sessionAllows: () => true };
        case "../plugins/renderer-slots/use-slots":
          return { useSlotSessionId: () => state.sessionId };
        case "./api":
          return {
            api: {
              fsReadImageDataUrl: (ref, mimeType, sessionId) => {
                calls.push({ ref, mimeType, sessionId });
                return state.read(ref, mimeType, sessionId);
              },
            },
          };
        case "../stores/app-store":
          return {
            useAppStore: (selector) => selector({
              activeSessionId: state.sessionId,
              sessions: [{ id: state.sessionId }],
              workspace: { path: "/workspace" },
            }),
          };
        default:
          throw new Error(`Unexpected hook import: ${id}`);
      }
    },
    module.exports,
    module,
  );
  return { hook: module.exports.useReferencedImageDataUrl, calls, state };
}

const saved = {};
test.beforeEach(() => {
  saved.window = Object.getOwnPropertyDescriptor(globalThis, "window");
  saved.intersectionObserver = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  globalThis.window = {};
  FakeIntersectionObserver.instances = [];
  globalThis.IntersectionObserver = FakeIntersectionObserver;
});

test.afterEach(() => {
  stub.__unmount();
  if (saved.window) Object.defineProperty(globalThis, "window", saved.window);
  else delete globalThis.window;
  if (saved.intersectionObserver) {
    Object.defineProperty(globalThis, "IntersectionObserver", saved.intersectionObserver);
  } else {
    delete globalThis.IntersectionObserver;
  }
});

test("an offscreen image reads only after it intersects the viewport", async () => {
  const { hook, calls } = loadHook();
  const element = {};
  const targetRef = { current: element };
  const hookFn = () => hook("chart.png", undefined, { targetRef });

  assert.equal(stub.__mount(hookFn), null);
  assert.equal(calls.length, 0, "mounting offscreen must not read the image");
  assert.equal(FakeIntersectionObserver.instances.length, 1);
  const observer = FakeIntersectionObserver.instances[0];
  assert.equal(observer.options.rootMargin, "240px 0px");
  assert.equal(observer.observed.has(element), true);

  observer.fire(element, false);
  assert.equal(render(hookFn), null);
  assert.equal(calls.length, 0, "a non-intersecting report must not read the image");

  observer.fire(element, true);
  render(hookFn);
  await flush();
  assert.equal(render(hookFn), "data:chart.png");
  assert.equal(calls.length, 1);
  assert.equal(observer.disconnected, true);
});

test("an image without IntersectionObserver or window reads immediately", async () => {
  delete globalThis.IntersectionObserver;
  const { hook, calls } = loadHook();
  const targetRef = { current: {} };
  const hookFn = () => hook("plain.png", undefined, { targetRef });

  stub.__mount(hookFn);
  await flush();
  assert.equal(render(hookFn), "data:plain.png");
  assert.equal(calls.length, 1);

  delete globalThis.window;
  const ssr = loadHook();
  const ssrRef = { current: {} };
  const ssrHook = () => ssr.hook("ssr.png", undefined, { targetRef: ssrRef });
  stub.__mount(ssrHook);
  await flush();
  assert.equal(render(ssrHook), "data:ssr.png");
  assert.equal(ssr.calls.length, 1);
});

test("switching reference or session never shows the previous image while loading", async () => {
  delete globalThis.IntersectionObserver;
  const { hook, calls, state } = loadHook();
  let currentRef = "first.png";
  const hookFn = () => hook(currentRef, undefined);

  stub.__mount(hookFn);
  await flush();
  assert.equal(render(hookFn), "data:first.png");

  const second = deferred();
  state.read = (ref) => (ref === "second.png" ? second.promise : Promise.resolve({ kind: "image", dataUrl: `data:${ref}` }));
  currentRef = "second.png";
  assert.equal(render(hookFn), null, "the old image must not survive a reference change");
  await flush();
  assert.equal(calls.at(-1).ref, "second.png");
  second.resolve({ kind: "image", dataUrl: "data:second.png" });
  await flush();
  assert.equal(render(hookFn), "data:second.png");

  const otherSession = deferred();
  state.sessionId = "session-2";
  state.read = () => otherSession.promise;
  assert.equal(render(hookFn), null, "the old session's image must not survive a session change");
  await flush();
  assert.equal(calls.at(-1).ref, "second.png");
  assert.equal(calls.at(-1).sessionId, "session-2");
  otherSession.resolve({ kind: "image", dataUrl: "data:session-2" });
  await flush();
  assert.equal(render(hookFn), "data:session-2");

  currentRef = null;
  assert.equal(render(hookFn), null);
});

test("concurrent image reads are capped and identical references share one read", async () => {
  delete globalThis.IntersectionObserver;
  const { hook, calls, state } = loadHook();
  const pending = new Map();
  state.read = (ref) => {
    const gate = deferred();
    pending.set(ref, gate);
    return gate.promise;
  };
  const mount = (ref) => {
    const hookFn = () => hook(ref, undefined);
    stub.__mount(hookFn);
    return { hookFn };
  };

  mount("a.png");
  mount("b.png");
  mount("c.png");
  mount("d.png");
  await flush();
  assert.equal(calls.length, 4, "four reads start immediately");
  mount("a.png");
  await flush();
  assert.equal(calls.length, 4, "a second subscriber for the same ref must not start a read");
  mount("e.png");
  mount("f.png");
  await flush();
  assert.equal(calls.length, 4, "queued reads wait for a concurrency slot");

  pending.get("a.png").resolve({ kind: "image", dataUrl: "data:a.png" });
  await flush();
  assert.deepEqual(calls.map((call) => call.ref), ["a.png", "b.png", "c.png", "d.png", "e.png"]);

  while (calls.length < 6 || pending.size < 6) {
    for (const gate of pending.values()) gate.resolve({ kind: "image", dataUrl: "data:done" });
    await flush();
  }
  await flush();
  assert.equal(calls.length, 6);
  stub.__unmount();
});

test("unmounting a queued image cancels its read without dropping other subscribers", async () => {
  delete globalThis.IntersectionObserver;
  const { hook, calls, state } = loadHook();
  const pending = new Map();
  state.read = (ref) => {
    const gate = deferred();
    pending.set(ref, gate);
    return gate.promise;
  };
  for (const ref of ["a.png", "b.png", "c.png", "d.png"]) stub.__mount(() => hook(ref, undefined));
  await flush();
  assert.equal(calls.length, 4);

  stub.__mount(() => hook("shared.png", undefined));
  stub.__mount(() => hook("shared.png", undefined));
  stub.__unmountLast();
  stub.__mount(() => hook("cancelled.png", undefined));
  stub.__unmountLast();
  stub.__mount(() => hook("next.png", undefined));
  await flush();
  assert.equal(calls.length, 4);

  pending.get("a.png").resolve({ kind: "image", dataUrl: "data:a.png" });
  await flush();
  assert.deepEqual(calls.map((call) => call.ref), ["a.png", "b.png", "c.png", "d.png", "shared.png"]);
  assert.equal(calls.some((call) => call.ref === "cancelled.png"), false);

  for (const gate of pending.values()) gate.resolve({ kind: "image", dataUrl: "data:done" });
  await flush();
  assert.equal(calls.length, 6);
});

test("a failed image is not cached forever and retries on a new mount", async () => {
  delete globalThis.IntersectionObserver;
  const { hook, calls, state } = loadHook();
  state.read = async () => ({ kind: "missing" });
  const hookFn = () => hook("retry.png", undefined);

  stub.__mount(hookFn);
  await flush();
  assert.equal(render(hookFn), null);
  assert.equal(calls.length, 1);
  stub.__unmount();

  state.read = async () => {
    throw new Error("temporary failure");
  };
  stub.__mount(hookFn);
  await flush();
  assert.equal(render(hookFn), null);
  assert.equal(calls.length, 2);
  stub.__unmount();

  state.read = async () => ({ kind: "image", dataUrl: "data:retry.png" });
  stub.__mount(hookFn);
  await flush();
  assert.equal(render(hookFn), "data:retry.png");
  assert.equal(calls.length, 3);
});

test("a cached image is reused without another read", async () => {
  delete globalThis.IntersectionObserver;
  const { hook, calls } = loadHook();
  const hookFn = () => hook("cached.png", undefined);

  stub.__mount(hookFn);
  await flush();
  assert.equal(render(hookFn), "data:cached.png");
  stub.__unmount();

  stub.__mount(hookFn);
  assert.equal(render(hookFn), "data:cached.png");
  assert.equal(calls.length, 1);
});
