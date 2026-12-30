/** Binary carriers shared by Host Read, restored attachments and final requests. */
import { MAX_INLINE_MEDIA_BYTES } from "@pi-desktop/shared";

export { geminiVideoMimeType } from "@pi-desktop/shared";

export function isReadVideoMimeType(type: unknown): type is "video/mp4" | "video/webm" {
  return type === "video/mp4" || type === "video/webm";
}

/** Buffer.byteLength accepts junk and noncanonical padding. Validate before
 * charging the exact decoded length, without allocating a second binary copy. */
export function mediaBytes(data: unknown): number {
  if (typeof data !== "string" || !data.length || data.length % 4 !== 0 ||
      data.length > 4 * Math.ceil(MAX_INLINE_MEDIA_BYTES / 3)) return 0;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = data.length / 4 * 3 - padding;
  if (bytes > MAX_INLINE_MEDIA_BYTES) return 0;
  const body = data.slice(0, data.length - padding);
  if (/[^A-Za-z0-9+/]/.test(body)) return 0;
  if (padding) {
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(body.at(-1)!);
    if ((last & (padding === 2 ? 15 : 3)) !== 0) return 0;
  }
  return bytes;
}
