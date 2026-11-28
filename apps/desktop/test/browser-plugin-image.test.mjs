import assert from "node:assert/strict";
import test from "node:test";

const pixelData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

test("the bundled Browser screenshot tool returns host pixels as image content", async () => {
  const calls = [];
  const registered = [];
  const previousPi = globalThis.pi;
  globalThis.pi = {
    agent: {
      async registerTool(tool) {
        registered.push(tool);
      },
      async unregisterTool(name) {
        assert.equal(name, "Browser");
      },
    },
    browser: {
      async screenshot(input) {
        calls.push(input);
        return { mimeType: "image/png", data: pixelData };
      },
    },
  };

  try {
    const module = await import("../resources/plugins/pi.browser/main.js");
    await module.onLoad();
    assert.equal(registered.length, 1);
    const result = await registered[0].execute({ action: "screenshot" });

    assert.deepEqual(calls, [{ fullPage: false }]);
    assert.deepEqual(result.images, [{ mimeType: "image/png", data: pixelData }]);
    assert.match(result.text, /Captured screenshot \(image\/png\)/);

    await module.onUnload();
  } finally {
    globalThis.pi = previousPi;
  }
});
