import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DesktopAgentRuntime, genericModelConfig, modelConfigWithBinding } from "@pi-desktop/agent-runtime";
import { sidecarPromptAttachments } from "@pi-desktop/host-runtime";
import { appendPromptFallbackPaths, preparePromptAttachments } from "../electron/main/prompt-attachments.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9z8AAAAASUVORK5CYII=",
  "base64",
);
const sessionId = "inline-placement";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-inline-attachments-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const pasted = join(data, "scratch", sessionId, "pasted");
  await mkdir(pasted, { recursive: true });
  const path = join(pasted, "pasted-a.png");
  await writeFile(path, png);
  return { data, path };
}

test("an image the draft named inline records that text and keeps its place", async (t) => {
  const { data, path } = await fixture(t);
  const attachment = { path, name: "pasted-a.png", kind: "image", mimeType: "image/png" };
  const content = `compare @${path} with the rest`;
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    true,
    content,
  );
  assert.equal(prepared.message.kind, "image");
  assert.equal(prepared.message.inlinePath, `@${path}`);
  assert.ok(prepared.inlineData);
  // The prompt already names the path where the user put it, so no copy follows.
  assert.equal(appendPromptFallbackPaths(content, [prepared]), content);
});

test("an image past the pixel limit takes the path fallback instead of inline bytes", async (t) => {
  const { data, path } = await fixture(t);
  // A small, valid PNG header for a 780 x 14182 full-page screenshot (#1913).
  const tall = Buffer.from(png);
  tall.writeUInt32BE(780, 16);
  tall.writeUInt32BE(14182, 20);
  await writeFile(path, tall);
  const attachment = { path, name: "pasted-a.png", kind: "image", mimeType: "image/png" };
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    true,
    "look at this",
  );
  assert.equal(prepared.message.kind, "image");
  assert.match(prepared.message.ref, /^attachments\//);
  assert.equal(prepared.inlineData, undefined);
  assert.ok(appendPromptFallbackPaths("look at this", [prepared]).includes(prepared.fallbackPath));
});

test("a large draft sends only ordered content addresses across the sidecar boundary", async context => {
  const { data, path } = await fixture(context);
  const bytes = Buffer.concat([png, Buffer.alloc(1_300_003, 42)]);
  await writeFile(path, bytes);
  const files = Array.from({ length: 20 }, (_, index) => ({ path, kind: "image", name: index + ".png", mimeType: "image/png" }));
  const text = "compare @" + path + " and the rest";
  const prepared = await preparePromptAttachments(data, sessionId, undefined, files, true, text);
  const wire = sidecarPromptAttachments(prepared);
  assert.equal(wire.length, files.length);
  assert.deepEqual(wire.map(item => item.name), files.map(item => item.name));
  assert.equal(wire[0].inlinePath, "@" + path);
  assert.equal(wire[1].inlinePath, undefined);
  const digest = createHash("sha256").update(bytes).digest("hex");
  assert.ok(wire.every(item => item.storedImage && !item.data && item.path === "attachments/" + digest));
  assert.ok(prepared.every(item => !item.inlineData && !item.message.data && !item.message.storedImage));
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) < 6_000);
  assert.equal(appendPromptFallbackPaths(text, prepared), text);
  assert.deepEqual(await readFile(join(data, "attachments", digest)), bytes);
  assert.deepEqual(await readdir(join(data, "attachments")), [digest]);
  await writeFile(path, png);
  const next = await preparePromptAttachments(data, sessionId, undefined, files, true, text);
  assert.notEqual(next[0].message.ref, prepared[0].message.ref);
});

test("chunk boundaries preserve exact inline bytes and non-vision snapshots", async context => {
  const { data, path } = await fixture(context);
  const bytes = Buffer.concat([png, Buffer.alloc(512_003, 63)]);
  await writeFile(path, bytes);
  const file = { path, name: "screen.png", kind: "image", mimeType: "image/png" };
  const [inline] = await preparePromptAttachments(data, sessionId, undefined, [file], true, "look");
  assert.equal(inline.inlineData, bytes.toString("base64"));
  const [fallback] = await preparePromptAttachments(data, sessionId, undefined, [file], false, "look");
  assert.equal(fallback.message.ref, inline.message.ref);
  assert.equal(fallback.inlineData, undefined);
  assert.deepEqual(await readFile(join(data, fallback.message.ref)), bytes);
  assert.equal(appendPromptFallbackPaths("look", [fallback]).includes(path), true);
});

test("an image the prompt does not name inline keeps the trailing position", async (t) => {
  const { data, path } = await fixture(t);
  const attachment = { path, name: "pasted-a.png", kind: "image", mimeType: "image/png" };
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    false,
    "look at this",
  );
  assert.equal(prepared.message.inlinePath, undefined);
  assert.equal(prepared.inlineData, undefined);
  const text = appendPromptFallbackPaths("look at this", [prepared]);
  assert.ok(text.startsWith("look at this"));
  assert.ok(text.includes(path));
});

test("a replayed copy still travels for the path the prompt names", async (t) => {
  const { data } = await fixture(t);
  const ref = `attachments/${"a".repeat(64)}`;
  await mkdir(join(data, "attachments"), { recursive: true });
  await writeFile(join(data, ref), png);
  const attachment = { path: ref, name: "a.png", kind: "image", mimeType: "image/png" };
  const content = `look @${ref}`;
  const [prepared] = await preparePromptAttachments(
    data,
    sessionId,
    undefined,
    [attachment],
    false,
    content,
  );
  assert.equal(prepared.message.inlinePath, `@${ref}`);
  const text = appendPromptFallbackPaths(content, [prepared]);
  assert.ok(text.startsWith(content));
  // The stored blob is replayed into scratch, so that working path is added.
  assert.notEqual(prepared.fallbackPath, ref);
  assert.ok(text.includes(prepared.fallbackPath));
});

test("line ranges stay deferred and cannot escape the session project", async (t) => {
  const { data, path: outside } = await fixture(t);
  const project = join(dirname(data), "project");
  const path = join(project, "sample.txt");
  const escapeLink = join(project, "escape");
  const escape = process.platform === "win32" ? join(escapeLink, "pasted-a.png") : escapeLink;
  await mkdir(project);
  await writeFile(path, "before\nselected\nafter\n");
  await symlink(process.platform === "win32" ? dirname(outside) : outside, escapeLink, process.platform === "win32" ? "junction" : "file");
  const range = { start: 2, end: 2 };
  const attachment = { path, name: "sample.txt", kind: "file", lineRange: range };
  const [prepared] = await preparePromptAttachments(data, sessionId, project, [attachment], false, "Review this");
  assert.deepEqual(prepared.message.lineRange, range);
  assert.equal(prepared.message.ref, path);
  assert.equal(prepared.inlineData, undefined);
  assert.equal(appendPromptFallbackPaths("Review this", [prepared]), "Review this");

  for (const references of [
    Array.from({ length: 5 }, () => attachment),
    [{ ...attachment, lineRange: { start: 1, end: 9e15 } }],
    [{ ...attachment, lineRange: { start: 1, end: 4001 } }],
  ]) {
    await assert.rejects(
      preparePromptAttachments(data, sessionId, project, references, false, "Review this"),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }

  for (const invalidPath of [outside, escape]) {
    await assert.rejects(
      preparePromptAttachments(data, sessionId, project, [{ ...attachment, path: invalidPath }], false, ""),
      /Invalid file line reference/,
    );
  }
});

test("the native Gemini request receives the attached video with its real MIME type", async (t) => {
  const { data, path } = await fixture(t);
  const videoPath = join(dirname(path), "sample.mp4");
  const bytes = Buffer.from("synthetic MP4 payload");
  await writeFile(videoPath, bytes);
  const attachment = { path: videoPath, name: "sample.mp4", kind: "file" };
  const [fallback] = await preparePromptAttachments(data, sessionId, undefined, [attachment], false, "Describe it.");
  assert.equal(fallback.inlineData, undefined);

  const [prepared] = await preparePromptAttachments(data, sessionId, undefined, [attachment], false, "Describe it.", true);
  assert.equal(prepared.message.kind, "file");
  assert.match(prepared.message.ref, /^attachments\//);
  assert.equal(prepared.message.mimeType, "video/mp4");
  assert.deepEqual(Buffer.from(prepared.inlineData, "base64"), bytes);

  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Video observed."}]},"finishReason":"STOP"}]}\n\n');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
  const modelId = "gemini-video";
  const runtime = new DesktopAgentRuntime({
    sessionId,
    mode: "agent",
    thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async () => null },
    onEvent: () => {},
    provider: {
      id: "fixture", name: "Fixture", apiStyle: "google_generative_ai", authKind: "api_key_and_base_url",
      apiKey: "fixture", modelId, baseUrl,
      modelConfig: modelConfigWithBinding(genericModelConfig(modelId, baseUrl), { thinkingLevels: ["off"], supportsVideo: true, supportsImages: false }),
    },
  });
  t.after(() => runtime.dispose());
  await runtime.prompt({ text: "Describe it.", attachments: [{ ...attachment, mimeType: prepared.message.mimeType, data: prepared.inlineData }] });
  assert.deepEqual(requests[0]?.contents.at(-1).parts, [
    { text: "Describe it." },
    { inlineData: { mimeType: "video/mp4", data: bytes.toString("base64") } },
  ]);
});
