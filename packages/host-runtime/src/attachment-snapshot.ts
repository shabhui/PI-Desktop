import { open } from "node:fs/promises";
import { setImmediate as yieldThread } from "node:timers/promises";

export const CHUNK_BYTES = 384 * 1024;

export async function readSnapshot(path: string, limit: number): Promise<Buffer | undefined> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > limit) return undefined;
    const bytes = Buffer.allocUnsafe(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, Math.min(CHUNK_BYTES, bytes.length - offset), offset);
      if (!bytesRead) throw new Error("Attachment changed while being read");
      offset += bytesRead;
    }
    const current = await file.stat();
    if (current.size !== bytes.length || current.mtimeMs !== info.mtimeMs) throw new Error("Attachment changed while being read");
    return bytes;
  } finally {
    await file.close();
  }
}

export async function encodeSnapshot(bytes: Buffer): Promise<string> {
  if (bytes.length <= CHUNK_BYTES) return bytes.toString("base64");
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    if (offset) await yieldThread();
    parts.push(bytes.toString("base64", offset, offset + CHUNK_BYTES));
  }
  return parts.join("");
}
