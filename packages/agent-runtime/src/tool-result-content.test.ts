import { expect, it } from "vitest";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared";
import type { UiMessage } from "@pi-desktop/shared";
import { chainRowsToMessages } from "./delegation-history.js";
import { genericModelConfig } from "./model-capabilities.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import { buildProviderModel, supportsNativeVideo, type RuntimeProviderConfig } from "./provider-binding.js";
import { toolResultFromUi } from "./runtime.js";
import { readVideoToolResult, restoredToolResultContent, toolEventForEmission, toolResultForEvent } from "./tool-result-content.js";

const bytes = Buffer.from("synthetic video payload");
const video = { mimeType: "video/mp4", data: bytes.toString("base64") };
const raw = { path: "clip.mp4", fileBytes: bytes.length, text: "clip.mp4", videos: [video] };
const part = { type: "image" as const, ...video };
const image = { type: "image" as const, mimeType: "image/png", data: "cG5n" };
const row = (toolResult: unknown): UiMessage => ({
  id: "read", toolCallId: "read", toolName: "Read", role: "tool", toolStatus: "success",
  toolArgs: { path: raw.path }, content: "", createdAt: "2026-10-01T00:00:00Z", toolResult,
});
const provider: RuntimeProviderConfig = {
  id: "example", name: "Example", modelId: "gemini-3-flash-preview", apiStyle: "google_generative_ai",
  baseUrl: "https://example.invalid", apiKey: "", authKind: "none", supportsReasoning: false,
  supportedThinkingLevels: ["off"], modelConfig: {
    ...genericModelConfig("gemini-3-flash-preview"), modalities: { input: ["text", "video"], output: ["text"] },
  },
};

it("extracts only the single Host Read video block and bounded metadata, never a JSON mirror", () => {
  const live = readVideoToolResult({ ...raw, text: JSON.stringify(raw), details: raw });
  expect(live).toMatchObject({ isError: false, details: { path: raw.path, fileBytes: bytes.length },
    content: [{ type: "text", text: expect.stringContaining(raw.path) }, part] });
  expect(JSON.stringify(live).split(video.data)).toHaveLength(2);
  expect(readVideoToolResult({ images: [image] })).toBeUndefined();
  expect(readVideoToolResult({ path: "clip.mp4", content: "ordinary text" })).toBeUndefined();
  expect(readVideoToolResult({ ...raw, root: "scratch", path: "C:\\session\\clip.MP4" })?.content[1]).toEqual(part);
  expect(readVideoToolResult({ ...raw, root: "scratch", path: "/tmp/session/clip.mp4" })?.content[1]).toEqual(part);
  for (const malformed of [
    { ...raw, fileBytes: bytes.length + 1 }, { ...raw, videos: [] }, { ...raw, videos: [video, video] },
    { ...raw, root: "external" }, { ...raw, path: "clip.webm" }, { ...raw, path: "https://invalid/clip.mp4" },
    { ...raw, path: "../clip.mp4" }, { ...raw, path: "\\\\remote\\share\\clip.mp4" },
    { ...raw, videos: [{ ...video, mimeType: "video/unknown" }] }, { ...raw, videos: [{ ...video, data: "%%%=" }] },
  ]) {
    const safe = readVideoToolResult(malformed);
    expect(safe?.content).toEqual([{ type: "text", text: expect.stringMatching(/video.*omitted/i) }]);
    expect(JSON.stringify(safe)).not.toContain(video.data);
  }
});

it("projects lightweight, immutable nested tool events without erasing normal images", () => {
  const original = { content: [{ type: "text", text: JSON.stringify(raw) }, part, image],
    details: { path: raw.path, blocks: [part], result: raw } };
  const envelope = { sessionId: "session", turnId: "turn", nestedParentToolCallId: "code", ts: 1,
    event: { type: "tool_end" as const, toolCallId: "read", result: original, isError: false } };
  const out = toolEventForEmission(envelope);
  expect(out).toMatchObject({ nestedParentToolCallId: "code", event: { toolCallId: "read", result: {
    content: expect.arrayContaining([image, expect.objectContaining({ text: expect.stringMatching(/video.*omitted/i) })]),
  } } });
  expect(JSON.stringify(out)).not.toContain(video.data);
  expect(envelope.event.result.content[1]).toBe(part);
  expect(toolEventForEmission(out)).toBe(out);
  const ordinary = { content: [image], details: { blocks: [image] } };
  expect(toolResultForEvent(ordinary)).toBe(ordinary);
  for (const value of [raw, [part], { content: [part] }, { details: { blocks: [part] } }]) {
    const safe = JSON.stringify(toolResultForEvent(value));
    expect(safe).toMatch(/video.*omitted/i);
    expect(safe).not.toContain(video.data);
  }
});

it("redacts progress, legacy JSON text and replacement tool snapshots, leaving unrelated text alone", () => {
  const mirror = JSON.stringify(raw, null, 2);
  const base = { sessionId: "s", ts: 1, parentToolCallId: "task" };
  for (const event of [
    { type: "tool_update" as const, toolCallId: "read", partialResult: { details: raw } },
    { type: "message_end" as const, message: { ...row([part, image]), content: mirror } },
    { type: "tool_end" as const, toolCallId: "read", result: { content: [{ type: "text", text: mirror }] } },
  ]) {
    const safe = toolEventForEmission({ ...base, event });
    expect(JSON.stringify(safe)).not.toContain(video.data);
    expect(JSON.stringify(safe)).toMatch(/video.*omitted/i);
    expect(toolEventForEmission(safe)).toBe(safe);
  }
  const normal = { content: [{ type: "text", text: "video/mp4 and audio/wav are MIME types" }, image] };
  expect(toolResultForEvent(normal)).toBe(normal);
  expect(restoredToolResultContent(normal)).toEqual(normal.content);
  expect(JSON.stringify(restoredToolResultContent(mirror))).not.toContain(video.data);
  const metadata = { videos: [{ name: "search result", url: "https://example.invalid/clip" }] };
  expect(restoredToolResultContent(metadata)).toEqual([{ type: "text", text: JSON.stringify(metadata) }]);
});

it("removes stale nested video details while rebuilding a delegate Read result", () => {
  const message = chainRowsToMessages([row({ content: [part, image], details: { blocks: [part], path: raw.path } })],
    provider, buildProviderModel(provider)).at(-1);
  expect(message?.content).toEqual([part, image]);
  expect(JSON.stringify(message).split(video.data)).toHaveLength(2);
});

it("restores bounded notices for saved Read rows without reopening their paths, in parent and Task histories", () => {
  const saved = row(toolResultForEvent(readVideoToolResult(raw)));
  const model = buildProviderModel(provider);
  const parent = toolResultFromUi(saved, 1);
  const child = chainRowsToMessages([saved], provider, model).at(-1);
  for (const restored of [parent, child]) {
    expect(JSON.stringify(restored)).toMatch(/video.*omitted/i);
    expect(JSON.stringify(restored)).not.toContain(video.data);
    expect(JSON.stringify(restored)).toContain(raw.path);
  }
  expect(restoredToolResultContent({ path: raw.path, fileBytes: 42 })).toEqual([
    { type: "text", text: JSON.stringify({ path: raw.path, fileBytes: 42 }) },
  ]);
});

it.each(["gemini-3-flash-preview", "gemini-2.5-flash"])("replays Read through the installed pi-ai %s converter only on a native route", (id) => {
  const native = { ...provider, modelId: id };
  const model = buildProviderModel(native) as Model<"google-generative-ai">;
  expect(supportsNativeVideo(native)).toBe(true);
  expect(model.input).toContain("image");
  for (const result of [raw, { content: [{ type: "text", text: raw.path }, image, part] }]) {
    const saved = row(result);
    const history = chainRowsToMessages([saved], native, model);
    const parent = toolResultFromUi(saved, 1);
    expect(parent.content).toEqual(history.at(-1)?.content);
    expect(parent.content.at(-1)).toEqual(part);
    const wire = (supportsVideo: boolean) => convertMessages(model, normalizeContext({
      messages: convertToLlm(history, { supportsAudio: false, supportsVideo, supportsImages: false }),
    }));
    const restricted = JSON.stringify(wire(false));
    expect(restricted).not.toContain(video.data);
    expect(restricted).not.toContain("inlineData");
    const request = wire(true);
    expect(JSON.stringify(request).split(video.data)).toHaveLength(2);
    expect(JSON.stringify(request)).not.toContain(image.data);
    const binary = { inlineData: video };
    if (id.startsWith("gemini-3")) {
      expect(request.at(-1)?.parts?.[0]?.functionResponse?.parts).toEqual([binary]);
    } else {
      expect(request.at(-1)).toMatchObject({ role: "user", parts: expect.arrayContaining([binary]) });
    }
  }
});
