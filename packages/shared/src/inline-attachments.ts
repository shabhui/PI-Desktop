/**
 * Inline prompt attachments: where a draft's attachment chips sit in the text.
 *
 * The Composer keeps images as chips inside the draft, so the outgoing prompt
 * names them at the position the user typed them. Electron main records that
 * text as `inlinePath` on the attachment it prepared, and every consumer — the
 * transcript renderer, the restored history, and the agent runtime that builds
 * the provider request — reads the placement back through the helpers below
 * instead of appending every image after the text.
 */
import { formatFileInsert } from "./composer-trigger.js";

/** Audio and video share the native Gemini request budget, before base64 encoding. */
export const MAX_INLINE_MEDIA_BYTES = 8 * 1024 * 1024;
export const MAX_INLINE_VIDEO_BYTES = MAX_INLINE_MEDIA_BYTES;

const videoTypes = new Set([
  "video/mp4", "video/mpeg", "video/mpg", "video/mov", "video/avi",
  "video/x-flv", "video/webm", "video/wmv", "video/3gpp",
]);
const videoAliases = new Map([
  ["video/quicktime", "video/mov"], ["video/x-msvideo", "video/avi"], ["video/x-ms-wmv", "video/wmv"],
]);

export function geminiVideoMimeType(mimeType?: string): string | undefined {
  const type = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (!type) return undefined;
  return videoTypes.has(type) ? type : videoAliases.get(type);
}

const audioExtensions = new Map([
  ["wav", "audio/wav"], ["mp3", "audio/mpeg"], ["m4a", "audio/mp4"],
  ["aac", "audio/aac"], ["flac", "audio/flac"], ["ogg", "audio/ogg"],
  ["oga", "audio/ogg"], ["aiff", "audio/aiff"], ["aif", "audio/aiff"],
]);
const audioTypes = new Map([...audioExtensions.values()].map(type => [type, type] as const));
for (const [alias, type] of [
  ["audio/x-wav", "audio/wav"], ["audio/wave", "audio/wav"], ["audio/vnd.wave", "audio/wav"],
  ["audio/mp3", "audio/mpeg"], ["audio/x-mp3", "audio/mpeg"], ["audio/x-m4a", "audio/mp4"],
  ["audio/m4a", "audio/mp4"], ["audio/x-aac", "audio/aac"], ["audio/x-flac", "audio/flac"],
  ["audio/x-aiff", "audio/aiff"], ["audio/webm", "audio/webm"],
] as const) audioTypes.set(alias, type);

/** Use the filename only if the operating system supplied no specific type. */
export function geminiAudioMimeType(mimeType?: string, name?: string): string | undefined {
  const type = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (type && type !== "application/octet-stream") return audioTypes.get(type);
  const extension = name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  return extension ? audioExtensions.get(extension) : undefined;
}

/** The attachment field placement reads. Both durable and prompt shapes qualify. */
export type InlinePlacedAttachment = { readonly inlinePath?: string };

/** An inclusive-exclusive span of prompt text, in `content` offsets. */
export type InlinePathSpan = { start: number; end: number };

/** The `@path` text a prompt uses for one attachment path. */
export function formatPromptPathText(path: string): string {
  return formatFileInsert(path, "file").trim();
}

/**
 * Match one marker text per entry, in order, from the previous match. An entry
 * without a marker, or one the prompt does not name, yields null and leaves the
 * cursor untouched, so a later entry can still claim its own text.
 */
function locateMarkers(
  content: string,
  markers: ReadonlyArray<string | undefined>,
): Array<InlinePathSpan | null> {
  let cursor = 0;
  return markers.map((marker) => {
    const text = marker?.trim() ?? "";
    if (!text) return null;
    const start = content.indexOf(text, cursor);
    if (start === -1) return null;
    cursor = start + text.length;
    return { start, end: cursor };
  });
}

/**
 * Locate the path text of each entry, in order. A producer records a placement
 * with this call: it holds attachment paths, not prompt text.
 */
export function locateInlinePromptPaths(
  content: string,
  paths: ReadonlyArray<string | undefined>,
): Array<InlinePathSpan | null> {
  return locateMarkers(
    content,
    paths.map((path) => (path ? formatPromptPathText(path) : undefined)),
  );
}

/** One ordered piece of a prompt: a run of text, or an attachment inside it. */
export type InlineContentPart<A> =
  | { kind: "text"; text: string; start: number; end: number }
  | { kind: "attachment"; attachment: A; start: number; end: number };

/**
 * Split a prompt into ordered parts: the text runs with every attachment whose
 * recorded `inlinePath` sits inside them. Offsets stay relative to the whole
 * prompt, so a caller can render one message as several runs without losing
 * source positions.
 *
 * `trailing` reports the attachments the prompt does not name inline; they keep
 * the previous behavior of following the text.
 */
export function splitInlineContent<A extends InlinePlacedAttachment>(
  content: string,
  attachments: readonly A[],
): { parts: Array<InlineContentPart<A>>; trailing: A[] } {
  const parts: Array<InlineContentPart<A>> = [];
  const trailing: A[] = [];
  const located = locateMarkers(
    content,
    attachments.map((attachment) => attachment.inlinePath),
  );
  let cursor = 0;
  attachments.forEach((attachment, index) => {
    const span = located[index];
    if (!span) {
      trailing.push(attachment);
      return;
    }
    if (span.start > cursor) {
      parts.push({
        kind: "text",
        text: content.slice(cursor, span.start),
        start: cursor,
        end: span.start,
      });
    }
    parts.push({ kind: "attachment", attachment, start: span.start, end: span.end });
    cursor = span.end;
  });
  if (cursor < content.length) {
    parts.push({ kind: "text", text: content.slice(cursor), start: cursor, end: content.length });
  }
  return { parts, trailing };
}
