import { expect, it } from "vitest";
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { convertToLlm } from "./pi-runtime-messages.js";

const block = (mimeType: string, size: number) => ({
  type: "image" as const, mimeType, data: Buffer.alloc(size, 1).toString("base64"),
});
const user = (...content: ReturnType<typeof block>[]): UserMessage => ({ role: "user", timestamp: 1, content });

it("removes audio on a model switch while preserving the original message and allowed media", () => {
  const audio = block("audio/wav", 48);
  const image = block("image/png", 4);
  const video = block("video/mp4", 8);
  const original = user(audio, image, video);
  const restricted = convertToLlm([original], { supportsAudio: false, supportsVideo: true });
  expect(restricted[0]?.content).toEqual([expect.objectContaining({ type: "text" }), image, video]);
  const allowed = convertToLlm([original], { supportsAudio: true, supportsVideo: false });
  expect(allowed[0]?.content).toEqual([audio, image, expect.objectContaining({ type: "text" })]);
  expect(original.content).toEqual([audio, image, video]);
});

it("counts decoded bytes across padded media parts, favoring the newest message", () => {
  const old = user(block("video/mp4", 1));
  const current = user(block("audio/wav", 1), block("audio/mpeg", 8 * 1024 * 1024 - 1));
  const projected = convertToLlm([old, current], { supportsVideo: true, supportsAudio: true });
  expect(projected[0]?.content).toEqual([expect.objectContaining({ type: "text" })]);
  expect(projected[1]?.content).toEqual(current.content);
});

const read = (...content: ToolResultMessage["content"]): ToolResultMessage => ({
  role: "toolResult", timestamp: 2, toolCallId: "call-read", toolName: "Read", content, isError: false,
});
const allMedia = { supportsAudio: true, supportsVideo: true };

it("rechecks tool video after a model switch without mutating the live Read, images or call identity", () => {
  const video = block("video/webm", 16);
  const image = block("image/png", 8);
  const original = read(image, video);
  for (const config of [undefined, { supportsAudio: true, supportsVideo: false }]) {
    const [out] = convertToLlm([original], config);
    expect(out).toMatchObject({ role: "toolResult", toolCallId: "call-read", isError: false,
      content: [image, { type: "text", text: expect.stringMatching(/video/i) }] });
    expect(JSON.stringify(out)).not.toContain(video.data);
  }
  expect(convertToLlm([original], allMedia)[0]?.content).toEqual([image, video]);
  expect(original.content).toEqual([image, video]);
});

it("charges user and tool media to one newest-first budget, also within the same result", () => {
  const audio = user(block("audio/wav", 3));
  const video = read(block("video/mp4", 1), block("video/webm", 8 * 1024 * 1024 - 2));
  const [oldAudio, newVideo] = convertToLlm([audio, video], allMedia);
  expect(Array.isArray(oldAudio?.content) && oldAudio.content[0]?.type).toBe("text");
  expect(newVideo?.content).toBe(video.content);
  const [oldVideo, newAudio] = convertToLlm([video, audio], allMedia);
  expect(newAudio?.content).toEqual(audio.content);
  expect(Array.isArray(oldVideo?.content) && oldVideo.content.map(part => part.type)).toEqual(["image", "text"]);
  const mixed = read(block("video/mp4", 8 * 1024 * 1024), block("video/webm", 4));
  const [newest] = convertToLlm([mixed], allMedia);
  expect(Array.isArray(newest?.content) && newest.content.map(part => part.type)).toEqual(["text", "image"]);
});

it("never treats untrusted, malformed, empty or oversized Read video as an image", () => {
  const video = block("video/mp4", 16);
  for (const message of [
    { ...read(video), toolName: "mcp_media" },
    { ...read(video), isError: true },
    read(block("video/unknown", 3)),
    read({ ...video, data: "%%%=" }),
    read(block("video/mp4", 0)),
    read(block("video/mp4", 8 * 1024 * 1024 + 1)),
  ]) {
    const [out] = convertToLlm([message], allMedia);
    expect(Array.isArray(out?.content) && out.content[0]?.type).toBe("text");
  }
  const [switched] = convertToLlm([read(block(" Video/MP4;codecs=x", 32))], { supportsAudio: true, supportsVideo: false });
  expect(Array.isArray(switched?.content) && switched.content[0]?.type).toBe("text");
});

it("drops legacy tool details and text mirrors even when the native video block is admitted", () => {
  const video = block("video/mp4", 9);
  const details = { blocks: [video], path: "clip.mp4" };
  const original = { ...read({ type: "text", text: JSON.stringify(details) }, video), details };
  expect(JSON.stringify(convertToLlm([original]))).not.toContain(video.data);
  expect(JSON.stringify(convertToLlm([original], allMedia)).split(video.data)).toHaveLength(2);
  expect(original.details.blocks[0]).toBe(video);
});

it("fails closed without a route, for tool audio, and for invalid user media", () => {
  const audio = block("audio/wav", 12);
  const video = block("video/mp4", 16);
  const [unknown] = convertToLlm([user(audio, video)]);
  expect(unknown?.content).toEqual([{ type: "text", text: expect.any(String) }, { type: "text", text: expect.any(String) }]);
  const [tool, prompt] = convertToLlm([read(audio), user(
    { ...video, data: "AA=A" }, { ...audio, data: "%%%=" }, block("video/unknown", 4),
    { ...video, data: "AB==" }, block("video/mov", 4),
  )], allMedia);
  expect(Array.isArray(tool?.content) && tool.content[0]?.type).toBe("text");
  expect(Array.isArray(prompt?.content) && prompt.content.map(part => part.type)).toEqual([
    "text", "text", "text", "text", "image",
  ]);
});

it("uses the explicit image capability independently of audio and video on both sides of a tool call", () => {
  const image = { ...block("image/png", 17), data: Buffer.from("ordinary image bytes").toString("base64") };
  const video = block("video/mp4", 31);
  const audio = block("audio/wav", 23);
  const prompt = user(image, audio);
  const tool = { ...read(image, video), details: { blocks: [image] } };
  for (const media of [allMedia, { supportsAudio: false, supportsVideo: false }]) {
    const projected = convertToLlm([prompt, tool], { ...media, supportsImages: false });
    expect(JSON.stringify(projected)).not.toContain(image.data);
    expect(projected.map(message => Array.isArray(message.content) && message.content.map(part => part.type)))
      .toEqual([["text", media.supportsAudio ? "image" : "text"], ["text", media.supportsVideo ? "image" : "text"]]);
  }
  expect(convertToLlm([prompt, tool], { ...allMedia, supportsImages: true })[1]?.content).toBe(tool.content);
  expect(tool.details.blocks).toEqual([image]);
});
