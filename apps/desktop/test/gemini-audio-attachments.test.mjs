import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as agent from "@pi-desktop/agent-runtime";
import { formatPromptPathText } from "@pi-desktop/shared";
import { importComposerFiles, saveComposerPasteFiles } from "../electron/main/composer-paste.ts";
import { appendPromptFallbackPaths, preparePromptAttachments } from "../electron/main/prompt-attachments.ts";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { promptAttachmentsFromDraft, promptAttachmentsFromMessage } = await import("../src/stores/helpers/store-helpers.ts");
const { optimisticUserMessage } = await import("../src/lib/session-transcript.ts");

const session = "gemini-audio";
// Mono PCM, 8 kHz, two samples.
const wav = Buffer.from("524946462800000057415645666d74201000000001000100401f0000803e00000200100064617461040000000100ffff", "hex");
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-audio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  const path = join(root, "clip.WAV");
  await writeFile(path, wav);
  return { data, path };
}

test("file picker and drop keep audio chips structured through send, echo and retry", async t => {
  const { data, path } = await fixture(t);
  const [picked] = await importComposerFiles(data, session, [path]);
  const [dropped] = await saveComposerPasteFiles(data, session, [{ name: "voice.wav", mimeType: "audio/x-wav", data: wav }]);
  for (const file of [picked, dropped]) {
    const references = [{ ...file, token: "\ue001" }];
    const marker = formatPromptPathText(file.path);
    const input = `Listen ${marker} carefully`;
    const draft = promptAttachmentsFromDraft(references);
    assert.equal(draft.length, 1);
    assert.equal(optimisticUserMessage("user", input, references).attachments?.[0]?.ref, file.path);
    const [prepared] = await preparePromptAttachments(data, session, undefined, draft, false, input, false, true);
    assert.equal(prepared.message.mimeType, "audio/wav");
    assert.equal(prepared.message.inlinePath, marker);
    assert.match(prepared.message.ref, /^attachments\/[0-9a-f]{64}$/);
    assert.equal(prepared.message.data, undefined);
    assert.deepEqual(await readFile(join(data, prepared.message.ref)), wav);
    const retry = promptAttachmentsFromMessage([prepared.message]);
    const [resent] = await preparePromptAttachments(data, session, undefined, retry, false, "again", false, true);
    assert.deepEqual(Buffer.from(resent.inlineData, "base64"), wav);
    const [textOnly] = await preparePromptAttachments(data, session, undefined, draft, true, input, true, false);
    assert.equal(textOnly.inlineData, undefined);
    assert.equal(appendPromptFallbackPaths(input, [textOnly]), input);
  }
});

test("audio respects session roots, file references and the combined media limit", async t => {
  const { data, path } = await fixture(t);
  const [file] = await importComposerFiles(data, session, [path]);
  const prepare = files => preparePromptAttachments(data, session, undefined, files, false, "Listen", true, true);
  await assert.rejects(prepare([{ ...file, path }]), { errorCode: "PATH_OUTSIDE_WORKSPACE" });
  await assert.rejects(prepare([{ ...file, localReference: "invalid" }]));
  const [movie] = await saveComposerPasteFiles(data, session, [{ name: "movie.mp4", mimeType: "video/mp4", data: Buffer.alloc(8 * 1024 * 1024) }]);
  await assert.rejects(prepare([file, movie]), { errorCode: "INVALID_ARGUMENT" });
  await writeFile(file.path, Buffer.alloc(0));
  await assert.rejects(prepare([file]), { errorCode: "INVALID_ARGUMENT" });
});

test("a Magpie Gemini alias receives the original audio between text parts without requiring vision", async t => {
  const { data, path } = await fixture(t);
  const [picked] = await importComposerFiles(data, session, [path]);
  const modelId = "group/listener";
  const calls = [];
  const server = createServer(async (req, res) => {
    const route = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify(route.endsWith("/models") ? { data: [{ id: modelId, magpie_prefers: "/v1beta/models" }] } : {}));
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({ route, body: JSON.parse(raw) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Heard."}]},"finishReason":"STOP"}]}\n\n');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}/relay/agent/pi/v1`;
  const account = { id: "magpie", name: "Gateway", apiStyle: "chat_completions", vendorKey: "custom", baseUrl, modelId, apiKey: "fixture", authKind: "api_key_and_base_url" };
  const modelConfig = await agent.modelConfigWithMagpieLimits(account, modelId, agent.genericModelConfig(modelId, baseUrl));
  const provider = { ...account, modelConfig };
  const input = `Before ${formatPromptPathText(picked.path)} after`;
  const [part] = await preparePromptAttachments(data, session, undefined, [picked], false, input, false, agent.supportsNativeAudio(provider));
  const runtime = new agent.DesktopAgentRuntime({
    sessionId: session, mode: "agent", thinkingLevel: "off", provider,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async () => null }, onEvent: () => {},
  });
  t.after(() => runtime.dispose());
  await runtime.prompt({ text: input, attachments: [{ ...part.message, path: part.message.ref, data: part.inlineData }] });
  assert.equal(calls[0]?.route, "/relay/agent/pi/v1beta/models/group/listener:streamGenerateContent");
  const parts = calls[0].body.contents.at(-1).parts;
  assert.deepEqual(parts.map(p => p.text?.trim() ?? p.inlineData?.mimeType), ["Before", "audio/wav", "after"]);
  assert.deepEqual(Buffer.from(parts[1].inlineData.data, "base64"), wav);
});
