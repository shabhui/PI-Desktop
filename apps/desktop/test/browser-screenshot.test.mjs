import assert from "node:assert/strict";
import { promises as fs, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserFixture, deferred, flush, observe, JPEG, JPEG_BYTES, METRICS } from "./helpers/browser-screenshot-fixture.mjs";

function scratch(t) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "browser-screenshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const fullPage of [false, true]) {
  test(`captures ${fullPage ? "the whole page" : "the scrolled viewport"} with bounded physical pixels at DPR 2`, async (t) => {
    const f = await browserFixture(t, {
      reply: (method) => method === "Runtime.evaluate" ? { result: { value: 2 } } : undefined,
    });
    const result = await f.host.screenshot({ fullPage });
    assert.equal(result.mimeType, "image/jpeg");
    assert.deepEqual(Buffer.from(result.data, "base64"), JPEG_BYTES);
    const capture = f.commands.find((command) => command.method === "Page.captureScreenshot").params;
    if (fullPage) {
      assert.deepEqual({ ...capture.clip, scale: undefined }, { x: 0, y: 0, width: 1920, height: 9000, scale: undefined });
      assert.ok(capture.clip.width * capture.clip.scale * 2 <= 1280);
      assert.ok(capture.clip.height * capture.clip.scale * 2 <= 2048);
    } else {
      assert.equal(capture.clip, undefined, "capture the actual scrolled viewport");
    }
    assert.equal(capture.captureBeyondViewport, fullPage ? true : undefined);
    assert.equal(capture.format, "jpeg");
    assert.equal(capture.quality, 70);
  });
}

test("captures an already-bounded viewport without asking Chromium to change its viewport", async (t) => {
  const metrics = { cssVisualViewport: { pageX: 12, pageY: 30, clientWidth: 640, clientHeight: 500 } };
  const f = await browserFixture(t, { reply: (method) => method === "Page.getLayoutMetrics" ? metrics : undefined });
  await f.host.screenshot();
  const capture = f.commands.find((command) => command.method === "Page.captureScreenshot").params;
  assert.equal(capture.clip, undefined);
  assert.equal(capture.captureBeyondViewport, undefined);
});

for (const [name, metrics] of [
  ["missing", {}],
  ["zero", { cssContentSize: { width: 0, height: 100 } }],
  ["negative", { cssContentSize: { width: 100, height: -10 } }],
  ["non-finite", { cssContentSize: { width: Infinity, height: 100 } }],
  ["string", { cssContentSize: { width: "100", height: 100 } }],
  ["extreme aspect", { cssContentSize: { width: 100, height: 1e12 } }],
]) {
  test(`rejects ${name} layout before requesting screenshot bytes`, async (t) => {
    const f = await browserFixture(t, { reply: (method) => method === "Page.getLayoutMetrics" ? metrics : undefined });
    await assert.rejects(f.host.screenshot({ fullPage: true }), /screenshot.*(layout|dimensions)/i);
    assert.equal(f.commands.some((command) => command.method === "Page.captureScreenshot"), false);
  });
}

const oversizedDimensions = Buffer.from(JPEG_BYTES);
const frame = oversizedDimensions.indexOf(Buffer.from([0xff, 0xc0]));
assert.ok(frame >= 0);
oversizedDimensions.writeUInt16BE(65535, frame + 5);
oversizedDimensions.writeUInt16BE(65535, frame + 7);
const skinnyDimensions = Buffer.from(JPEG_BYTES);
skinnyDimensions.writeUInt16BE(1, frame + 5);
skinnyDimensions.writeUInt16BE(3100, frame + 7);
const noScan = Buffer.concat([JPEG_BYTES.subarray(0, JPEG_BYTES.indexOf(Buffer.from([0xff, 0xda]))), Buffer.from([0xff, 0xd9])]);
for (const [name, reply] of [
  ["empty", { data: "" }],
  ["missing", {}],
  ["non-string", { data: 42 }],
  ["invalid base64", { data: "not an image!" }],
  ["wrong image format", { data: Buffer.from("not a JPEG").toString("base64") }],
  ["truncated JPEG", { data: JPEG_BYTES.subarray(0, -2).toString("base64") }],
  ["header without pixels", { data: noScan.toString("base64") }],
  ["decoded byte overflow", { data: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64") }],
  ["encoded byte overflow", { data: "A".repeat(4 * Math.ceil(4 * 1024 * 1024 / 3) + 4) }],
  ["pixel overflow", { data: oversizedDimensions.toString("base64") }],
  ["single-dimension overflow", { data: skinnyDimensions.toString("base64") }],
]) {
  test(`rejects ${name} CDP screenshot payload without writing an artifact`, async (t) => {
    const dir = scratch(t);
    const f = await browserFixture(t, { scratch: () => dir, reply: (method) => method === "Page.captureScreenshot" ? reply : undefined });
    await assert.rejects(f.host.screenshot(), /screenshot/i);
    assert.deepEqual(await fs.readdir(dir), []);
  });
}

for (const stalledMethod of ["Console.enable", "Page.getLayoutMetrics", "Runtime.evaluate", "Page.captureScreenshot"]) {
  test(`expires stalled ${stalledMethod} inside the capture deadline and ignores its late reply`, async (t) => {
    const dir = scratch(t);
    const late = deferred();
    const f = await browserFixture(t, { scratch: () => dir, reply: (method) => method === stalledMethod ? late.promise : undefined });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const result = observe(f.host.screenshot({ fullPage: true }));
    await flush();
    t.mock.timers.tick(9999); await flush();
    assert.equal(result.settled, false);
    t.mock.timers.tick(1); await flush();
    assert.equal(result.settled, true, "the whole operation must settle at 10 seconds");
    assert.equal(result.error?.code, "TIMEOUT");
    assert.match(result.error.message, /screenshot.*deadline/i);
    const captures = f.commands.filter((command) => command.method === "Page.captureScreenshot").length;
    late.resolve(stalledMethod === "Page.getLayoutMetrics" ? METRICS : stalledMethod === "Runtime.evaluate" ? { result: { value: 1 } } : { data: JPEG });
    await flush(); await flush();
    assert.equal(f.commands.filter((command) => command.method === "Page.captureScreenshot").length, captures);
    assert.deepEqual(await fs.readdir(dir), []);
  });
}

test("attachment, metrics and capture share one deadline, not a timeout per command", async (t) => {
  const attach = deferred(), metrics = deferred(), capture = deferred();
  const f = await browserFixture(t, { reply: (method) => ({ "Console.enable": attach, "Page.getLayoutMetrics": metrics, "Page.captureScreenshot": capture })[method]?.promise });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const result = observe(f.host.screenshot({ fullPage: true }));
  await flush(); t.mock.timers.tick(4000); attach.resolve({}); await flush();
  t.mock.timers.tick(3000); metrics.resolve(METRICS); await flush();
  t.mock.timers.tick(2999); await flush(); assert.equal(result.settled, false);
  t.mock.timers.tick(1); await flush(); assert.equal(result.settled, true);
  assert.equal(result.error?.code, "TIMEOUT");
  capture.resolve({ data: JPEG }); await flush();
});

test("a layout reply arriving at the deadline cannot start another CDP command", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const f = await browserFixture(t, { reply: (method) => {
    if (method !== "Page.getLayoutMetrics") return;
    // A busy main thread can deliver a reply before the expired timer runs.
    return Promise.resolve().then(() => { now += 10_000; return METRICS; });
  } });
  await assert.rejects(f.host.screenshot({ fullPage: true }), { code: "TIMEOUT" });
  assert.equal(f.commands.at(-1).method, "Page.getLayoutMetrics");
});

test("an artifact directory reply arriving at the deadline cannot start a file write", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const dir = scratch(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(fs, "mkdir", async () => { await Promise.resolve(); now += 10_000; });
  const writes = t.mock.method(fs, "writeFile", async () => {});
  const f = await browserFixture(t, { scratch: () => dir });
  const result = await f.host.screenshot({ fullPage: true });
  assert.equal(result.data, JPEG);
  assert.equal(result.path, undefined);
  assert.equal(writes.mock.callCount(), 0);
});

test("writes the actual validated JPEG bytes to a real scratch artifact", async (t) => {
  const dir = scratch(t);
  const sessions = [];
  const f = await browserFixture(t, { scratch: (id) => { sessions.push(id); return dir; } });
  const result = await f.host.screenshot({}, "requesting-session");
  assert.deepEqual(readFileSync(result.path), JPEG_BYTES);
  assert.deepEqual(sessions, ["requesting-session"]);
});

test("a real scratch-path failure is observable but does not discard captured pixels", async (t) => {
  const dir = scratch(t);
  const blocker = join(dir, "not-a-directory"); writeFileSync(blocker, "fixture");
  const warnings = []; t.mock.method(console, "warn", (...args) => warnings.push(args));
  const f = await browserFixture(t, { scratch: () => blocker });
  const result = await f.host.screenshot();
  assert.equal(result.path, undefined);
  assert.equal(result.data, JPEG);
  assert.equal(warnings.length, 1, "artifact failure must not be silently swallowed");
  assert.match(String(warnings[0][0]), /screenshot.*artifact/i);
});

test("a scratch directory lookup error keeps the image and reports the artifact failure", async (t) => {
  const warnings = []; t.mock.method(console, "warn", (...args) => warnings.push(args));
  const f = await browserFixture(t, { scratch: () => { throw new Error("scratch lookup unavailable"); } });
  const result = await f.host.screenshot();
  assert.equal(result.data, JPEG); assert.equal(result.path, undefined);
  assert.equal(warnings.length, 1);
});

test("stalled artifact creation cannot extend the capture deadline or start a late write", async (t) => {
  const dir = scratch(t), late = deferred();
  const warnings = []; t.mock.method(console, "warn", (...args) => warnings.push(args));
  t.mock.method(fs, "mkdir", () => late.promise);
  const writes = t.mock.method(fs, "writeFile", async () => {});
  const f = await browserFixture(t, { scratch: () => dir });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const result = observe(f.host.screenshot()); await flush();
  t.mock.timers.tick(10000); await flush();
  assert.equal(result.settled, true);
  assert.equal(result.value?.data, JPEG); assert.equal(result.value?.path, undefined);
  late.resolve(); await flush();
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(warnings.length, 1);
});

test("actual native/CDP capture failures propagate unchanged instead of returning a fake image", async (t) => {
  const failure = Object.assign(new Error("fixture guest capture failed"), { code: "NATIVE_CAPTURE_FAILED" });
  const f = await browserFixture(t, { reply: (method) => { if (method === "Page.captureScreenshot") throw failure; } });
  await assert.rejects(f.host.screenshot(), (error) => error === failure);
  const absent = await browserFixture(t, { available: false });
  await assert.rejects(absent.host.screenshot(), { code: "UNAVAILABLE" });
});

test("raw CDP still refuses cookie, target and storage methods before attaching", async (t) => {
  const f = await browserFixture(t);
  for (const method of ["Network.getAllCookies", "Storage.getCookies", "Target.createTarget"]) {
    await assert.rejects(f.host.cdpCommand(method), { code: "PERMISSION_DENIED" });
  }
  assert.deepEqual(f.commands, []);
});
