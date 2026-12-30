/** Session-root-confined attachment hydration for restored user messages. */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  formatFileInsert,
  imageExceedsInlineDimensions,
  isSvgAttachment,
  MAX_INLINE_IMAGE_BYTES,
  MAX_PROMPT_IMAGE_BYTES,
  MAX_INLINE_MEDIA_BYTES,
  geminiAudioMimeType,
  MAX_INLINED_IMAGE_HISTORY_BYTES,
  probeImageDimensions,
  SVG_MIME_TYPE,
  type MessageAttachment,
  type UiMessage,
} from "@pi-desktop/shared";
import { geminiVideoMimeType } from "./media-content.js";
import type { RuntimePromptAttachment } from "./runtime.js";

type ResolvedAttachment = {
  attachment: MessageAttachment;
  canonicalPath?: string;
  size?: number;
  fallbackPath?: string;
  inlined?: boolean;
  media?: boolean;
};

export type AttachmentHistoryContext = {
  scratchDir?: string;
  projectPath?: string;
  attachmentsDir?: string;
  supportsVision: boolean;
  supportsVideo?: boolean;
  supportsAudio?: boolean;
  /**
   * Maximum aggregate raw image bytes inlined during history restoration
   * (default: 30 MB, hard-capped by MAX_INLINED_IMAGE_HISTORY_BYTES).
   * The newest attachments are considered first; older ones use the safe path fallback.
   */
  maxInlinedImageBytes?: number;
};

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function replayedAttachmentPath(
  params: AttachmentHistoryContext,
  attachment: NonNullable<UiMessage["attachments"]>[number],
  source: string,
): Promise<string> {
  if (!params.scratchDir || !attachment.ref.startsWith("attachments/")) {
    return source;
  }
  const root = resolve(params.scratchDir, "replayed");
  await mkdir(root, { recursive: true });
  const safeName =
    attachment.name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const suffix = createHash("sha256")
    .update(attachment.ref)
    .digest("hex")
    .slice(0, 12);
  const target = resolve(root, `${safeName}-${suffix}`);
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  return target;
}

/** Read only the size already admitted by the history budget. */
async function readFileAtRecordedSize(
  path: string,
  expectedSize: number,
): Promise<Buffer | undefined> {
  const file = await open(path, "r");
  try {
    const current = await file.stat();
    if (!current.isFile() || current.size !== expectedSize) return undefined;
    const bytes = Buffer.allocUnsafe(expectedSize);
    let offset = 0;
    while (offset < expectedSize) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        expectedSize - offset,
        offset,
      );
      if (bytesRead === 0) return undefined;
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function forEachAttachment<Item>(items: Item[], visit: (item: Item, index: number) => Promise<void>) {
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await visit(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
}

type WireAttachment = RuntimePromptAttachment & { storedImage?: boolean };

export async function resolveStoredPromptImages(
  attachments: WireAttachment[] | undefined,
  attachmentsDir: string | undefined,
  check?: () => void,
): Promise<RuntimePromptAttachment[] | undefined> {
  if (!attachments?.some(item => item.storedImage)) return attachments;
  const invalid = () => Object.assign(new Error("Invalid or changed prompt image"), { errorCode: "INVALID_ARGUMENT" });
  if (!attachmentsDir) throw invalid();
  const root = await realpath(attachmentsDir).catch(() => { throw invalid(); });
  const output = attachments.slice();
  const reads = new Map<string, Promise<string>>();
  let remaining = MAX_PROMPT_IMAGE_BYTES;
  const read = async (digest: string, size: number) => {
    const canonical = await realpath(resolve(root, digest));
    if (relative(root, canonical) !== digest) throw invalid();
    const bytes = await readFileAtRecordedSize(canonical, size);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== digest ||
        imageExceedsInlineDimensions(probeImageDimensions(bytes))) throw invalid();
    return bytes.toString("base64");
  };
  await forEachAttachment(attachments, async (item, index) => {
    if (!item.storedImage) return;
    check?.();
    const digest = /^attachments\/([a-f0-9]{64})$/.exec(item.path)?.[1];
    const size = item.size;
    if (item.kind !== "image" || item.data !== undefined || !digest || typeof size !== "number" ||
        !Number.isSafeInteger(size) || size <= 0 || size > MAX_INLINE_IMAGE_BYTES || size > remaining ||
        isSvgAttachment(item.mimeType, item.path, item.name)) throw invalid();
    remaining -= size;
    const key = digest + ":" + size;
    const data = reads.get(key) ?? read(digest, size).catch(() => { throw invalid(); });
    reads.set(key, data);
    const { storedImage, ...attachment } = item;
    output[index] = { ...attachment, data: await data };
  });
  check?.();
  return output;
}

export async function hydrateAttachmentHistory(
  history: UiMessage[],
  params: AttachmentHistoryContext,
): Promise<UiMessage[]> {
  const attachments = history.flatMap(message => message.role === "user" ? message.attachments ?? [] : []);
  if (!attachments.length) return history;
  const supportsVision = params.supportsVision;
  const requestedBudget = params.maxInlinedImageBytes;
  const maxInlinedImageBytes =
    requestedBudget === undefined || !Number.isFinite(requestedBudget)
      ? MAX_INLINED_IMAGE_HISTORY_BYTES
      : Math.min(
          MAX_INLINED_IMAGE_HISTORY_BYTES,
          Math.max(0, Math.floor(requestedBudget)),
        );
  const roots = [
    params.scratchDir,
    params.projectPath,
    params.attachmentsDir,
  ].filter((value): value is string => Boolean(value));
  const canonicalRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return undefined;
      }
    }),
  );

  const paths = new Map<string, Promise<{ canonical: string; size: number } | undefined>>();
  const inspect = async (candidate: string) => {
    const canonical = await realpath(candidate);
    if (!canonicalRoots.some(root => root && pathInside(root, canonical))) return;
    return { canonical, size: (await stat(canonical)).size };
  };

  const resolveAttachment = async (
    sourceAttachment: NonNullable<UiMessage["attachments"]>[number],
  ): Promise<ResolvedAttachment> => {
    // History from the host never contains transient data. Strip stale in-memory
    // payloads as well so a caller cannot bypass the aggregate hydration budget.
    const cleanAttachment: MessageAttachment = {
      ...sourceAttachment,
      data: undefined,
    };
    const attachment: MessageAttachment = isSvgAttachment(
      sourceAttachment.mimeType,
      sourceAttachment.name,
      sourceAttachment.ref,
    )
      ? { ...cleanAttachment, kind: "file", mimeType: SVG_MIME_TYPE }
      : cleanAttachment;
    const ref = attachment.ref.trim();
    if (!ref) return { attachment };
    const candidate =
      ref.startsWith("attachments/") && params.attachmentsDir
        ? resolve(params.attachmentsDir, ref.slice("attachments/".length))
        : isAbsolute(ref)
          ? resolve(ref)
          : params.projectPath
            ? resolve(params.projectPath, ref)
            : undefined;
    if (!candidate) return { attachment };
    try {
      let pending = paths.get(candidate);
      if (!pending) {
        pending = inspect(candidate);
        paths.set(candidate, pending);
      }
      const metadata = await pending;
      if (!metadata) return { attachment };
      const { canonical, size } = metadata;
      const canInline =
        supportsVision &&
        attachment.kind === "image" &&
        (!attachment.mimeType || /^image\//i.test(attachment.mimeType)) &&
        size <= MAX_INLINE_IMAGE_BYTES;
      if (canInline) return { attachment, canonicalPath: canonical, size };
      if (attachment.kind === "file" && !attachment.localReference && !attachment.lineRange &&
          params.attachmentsDir && /^attachments\/[a-f0-9]{64}$/.test(ref) && size > 0 && size <= MAX_INLINE_MEDIA_BYTES) {
        const mimeType = (params.supportsVideo && geminiVideoMimeType(attachment.mimeType)) ||
          (params.supportsAudio && geminiAudioMimeType(attachment.mimeType));
        if (mimeType) return { attachment: { ...attachment, mimeType }, canonicalPath: canonical, size, media: true };
      }
      return {
        attachment,
        fallbackPath: await replayedAttachmentPath(
          params,
          attachment,
          canonical,
        ),
      };
    } catch {
      return { attachment };
    }
  };

  const items = new Array<ResolvedAttachment>(attachments.length);
  await forEachAttachment(attachments, async (attachment, index) => {
    items[index] = await resolveAttachment(attachment);
  });

  let remainingBytes = maxInlinedImageBytes;
  let remainingMediaBytes = MAX_INLINE_MEDIA_BYTES;
  const encoded = new Map<string, string | null>();
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (!item.canonicalPath || item.size === undefined || item.size > (item.media ? remainingMediaBytes : remainingBytes)) continue;
    const key = `${item.media ? "media" : "image"}:${item.size}:${item.canonicalPath}`;
    try {
      let data = encoded.get(key);
      if (data === undefined) {
        const bytes = await readFileAtRecordedSize(item.canonicalPath, item.size);
        data = bytes && (item.media || !imageExceedsInlineDimensions(probeImageDimensions(bytes)))
          ? bytes.toString("base64") : null;
        encoded.set(key, data);
      }
      if (data === null) continue;
      if (item.media) remainingMediaBytes -= item.size;
      else remainingBytes -= item.size;
      item.attachment = { ...item.attachment, data };
      item.inlined = true;
    } catch {
      // A failed transient read should not prevent the remaining history restoring.
    }
  }

  await forEachAttachment(items, async item => {
    if (!item.canonicalPath || item.inlined) return;
    try {
      item.fallbackPath = await replayedAttachmentPath(params, item.attachment, item.canonicalPath);
    } catch {
      // Path fallback is best-effort, matching the existing restore contract.
    }
  });

  let cursor = 0;
  return history.map(message => {
    if (message.role !== "user" || !message.attachments?.length) return message;
    const resolved = items.slice(cursor, cursor + message.attachments.length);
    cursor += message.attachments.length;
    const fallbackPaths = resolved
      .filter(
        (item) =>
          Boolean(item.fallbackPath) &&
          // A path the message already names at the user's own position needs no
          // second copy at the end; a rewritten replay copy still travels.
          formatFileInsert(item.fallbackPath!, "file").trim() !== item.attachment.inlinePath,
      )
      .map((item) => formatFileInsert(item.fallbackPath!, "file"))
      .join("")
      .trim();
    const content = message.content.trim()
      ? fallbackPaths
        ? `${message.content}\n${fallbackPaths}`
        : message.content
      : fallbackPaths;
    return {
      ...message,
      content,
      attachments: resolved.map((item) => item.attachment),
    };
  });
}
