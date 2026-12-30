/** Keep native media in the live model transcript, not in UI events, durable
 * tool snapshots, JSON fallback text or copies in tool-result details. */
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";

function notice(kind: string): string {
  return `[${kind} omitted: binary data is not included in this result.]`;
}

function projectText(text: string, omitImages: boolean, depth: number): string {
  // Older runtimes serialized the entire Host result as text. Do not touch
  // ordinary tool output just because it mentions a media MIME type.
  if (!/^\s*[[{"]/.test(text) || !/(?:videos|audios|mimeType|"(?:video|audio)")/i.test(text)) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const safe = project(parsed, omitImages, depth + 1);
  return safe === parsed ? text : JSON.stringify(safe);
}

function project(value: unknown, omitImages: boolean, depth: number): unknown {
  // Inputs may include untrusted MCP or plugin JSON. Never recurse unboundedly.
  if (depth > 64) return "[Nested tool data omitted.]";
  if (typeof value === "string") return projectText(value, omitImages, depth);
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((entry, index) => {
      const safe = project(entry, omitImages, depth + 1);
      if (safe === entry) return;
      copy ??= value.slice();
      copy[index] = safe;
    });
    return copy ?? value;
  }
  if (!isRecord(value)) return value;
  if ("data" in value || "blob" in value) {
    const mime = typeof value.mimeType === "string" ? value.mimeType.trim().toLowerCase() : "";
    const kind = mime.startsWith("video/") || value.type === "video" ? "Video"
      : mime.startsWith("audio/") || value.type === "audio" ? "Audio"
      : omitImages && (mime.startsWith("image/") || value.type === "image") ? "Image" : undefined;
    if (kind) return { type: "text", text: notice(kind) };
  }
  let copy: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(value)) {
    // A malformed Host payload may be missing the MIME field. Do not trust
    // its individual parts when this is the Host binary array itself.
    const binaryList = (key === "videos" || key === "audios" || (omitImages && key === "images")) &&
      Array.isArray(entry) && entry.some(item => isRecord(item) && "data" in item);
    const safe = binaryList ? notice(key === "videos" ? "Video" : key === "audios" ? "Audio" : "Image")
      : project(entry, omitImages, depth + 1);
    if (safe === entry) continue;
    copy ??= { ...value };
    copy[key] = safe;
  }
  return copy ?? value;
}

export function toolResultForEvent(value: unknown, omitImages = false): unknown {
  return project(value, omitImages, 0);
}

export function toolTextWithoutMedia(text: string, omitImages = false): string {
  return projectText(text, omitImages, 0);
}

/** Preserve lineage, call identity and unmodified references through coalescing. */
export function toolEventForEmission(envelope: AgentEventEnvelope): AgentEventEnvelope {
  const { event } = envelope;
  if (event.type === "tool_end") {
    const result = toolResultForEvent(event.result);
    if (result !== event.result) return { ...envelope, event: { ...event, result } };
  } else if (event.type === "tool_update") {
    const partialResult = toolResultForEvent(event.partialResult);
    if (partialResult !== event.partialResult) return { ...envelope, event: { ...event, partialResult } };
  } else if ((event.type === "message_start" || event.type === "message_update" || event.type === "message_end") &&
      event.message.role === "tool") {
    const { message } = event;
    const toolResult = toolResultForEvent(message.toolResult);
    const content = toolTextWithoutMedia(message.content);
    if (toolResult !== message.toolResult || content !== message.content) {
      return { ...envelope, event: { ...event, message: { ...message, toolResult, content } } };
    }
  }
  return envelope;
}
