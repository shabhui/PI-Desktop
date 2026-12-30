/**
 * Prompt attachment preparation, shared by Electron main and the headless Host.
 *
 * Resolves renderer-supplied attachment paths against the session roots
 * (project, session scratch, content-addressed attachments), stores image
 * bytes as content-addressed blobs, and decides whether an image is inlined
 * for a vision-capable model or handed to the agent as a file reference.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { copyFile, link, mkdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { setImmediate as yieldThread } from "node:timers/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  ErrorCodes,
  appendLocalFileReferenceContext,
  fileLineLabel,
  MAX_FILE_LINE_REFERENCES,
  parseFileLineRange,
  formatFileInsert,
  formatPromptPathText,
  imageExceedsInlineDimensions,
  isSvgAttachment,
  locateInlinePromptPaths,
  probeImageDimensions,
  SVG_MIME_TYPE,
  MAX_INLINE_IMAGE_BYTES,
  MAX_PROMPT_IMAGE_BYTES,
  MAX_INLINE_MEDIA_BYTES,
  geminiAudioMimeType,
  geminiVideoMimeType,
  type AgentPromptAttachment,
  type ComposerPastedFile,
  type MessageAttachment,
} from "@pi-desktop/shared";
import { CHUNK_BYTES, encodeSnapshot, readSnapshot } from "./attachment-snapshot.js";

export { MAX_INLINE_IMAGE_BYTES } from "@pi-desktop/shared";

const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "jpeg",
  "jpg",
  "png",
  "tif",
  "tiff",
  "webp",
]);
const IMAGE_MIME_TYPES = new Set([
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/heic",
  "image/jpeg",
  "image/png",
  "image/tiff",
  "image/webp",
]);
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
};
type PromptPath = {
  absolute: string;
  root: "project" | "scratch" | "attachment";
};

export type LocalAttachmentResolver = {
  mimeTypeForPath?: (path: string) => string;
  isProjectFile(path: string, projectPath: string | null): boolean;
  resolveReference(
    dataRoot: string, projectPath: string | undefined, path: string, localReference: string,
  ): Promise<ComposerPastedFile>;
};

export type PreparedPromptAttachment = {
  message: MessageAttachment;
  fallbackPath: string;
  inlineData?: string;
  storedImage?: true;
};

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function canonicalPath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

function promptMimeType(path: string, supplied?: string, name?: string, local?: LocalAttachmentResolver): string {
  if (isSvgAttachment(supplied, path, name)) return SVG_MIME_TYPE;
  const value = supplied?.trim().toLowerCase();
  if (value && value !== "application/octet-stream") return value;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return IMAGE_MIME_BY_EXTENSION[extension] ?? IMAGE_MIME_BY_EXTENSION[name?.split(".").at(-1)?.toLowerCase() ?? ""] ??
    local?.mimeTypeForPath?.(name || path) ?? "application/octet-stream";
}

function isImagePromptAttachment(
  attachment: AgentPromptAttachment,
  path: string,
  mimeType: string,
): boolean {
  if (mimeType === SVG_MIME_TYPE) return false;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return (
    attachment.kind === "image" ||
    mimeType.startsWith("image/") ||
    IMAGE_MIME_TYPES.has(mimeType) ||
    IMAGE_EXTENSIONS.has(extension)
  );
}

async function resolvePromptPath(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  rawPath: string,
  rootsByPath: Map<string, Promise<string | undefined>>,
): Promise<PromptPath | undefined> {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  const scratchRoot = join(dataRoot, "scratch", sessionId);
  const attachmentRoot = join(dataRoot, "attachments");
  const roots: Array<{ path: string; root: PromptPath["root"] }> = [
    { path: scratchRoot, root: "scratch" },
    { path: attachmentRoot, root: "attachment" },
    ...(projectPath ? [{ path: projectPath, root: "project" as const }] : []),
  ];
  const candidate = isAbsolute(trimmed)
    ? resolve(trimmed)
    : trimmed.startsWith("attachments/")
      ? resolve(dataRoot, trimmed)
      : projectPath
        ? resolve(projectPath, trimmed)
        : undefined;
  if (!candidate) return undefined;
  const realCandidate = await canonicalPath(candidate);
  if (!realCandidate) return undefined;
  for (const entry of roots) {
    let root = rootsByPath.get(entry.path);
    if (!root) {
      root = canonicalPath(entry.path);
      rootsByPath.set(entry.path, root);
    }
    const realRoot = await root;
    if (realRoot && pathInside(realRoot, realCandidate)) {
      try {
        if (!(await stat(realCandidate)).isFile()) return undefined;
      } catch {
        return undefined;
      }
      return { absolute: realCandidate, root: entry.root };
    }
  }
  return undefined;
}

function displayPromptPath(
  promptPath: PromptPath,
  projectPath: string | undefined,
): string {
  if (promptPath.root !== "project" || !projectPath) return promptPath.absolute;
  const relativePath = relative(projectPath, promptPath.absolute);
  return relativePath && !relativePath.startsWith("..")
    ? relativePath
    : promptPath.absolute;
}

async function copyExclusive(source: string, target: string): Promise<void> {
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function storeSnapshot(dataRoot: string, source: Buffer | string): Promise<string> {
  const root = join(dataRoot, "attachments");
  await mkdir(root, { recursive: true });
  const temporary = join(root, ".pending-" + randomUUID());
  try {
    const hash = createHash("sha256");
    if (typeof source === "string") {
      await copyFile(source, temporary, fsConstants.COPYFILE_EXCL);
      for await (const chunk of createReadStream(temporary, { highWaterMark: CHUNK_BYTES })) hash.update(chunk);
    } else {
      for (let offset = 0; offset < source.length; offset += CHUNK_BYTES) {
        if (offset) await yieldThread();
        hash.update(source.subarray(offset, offset + CHUNK_BYTES));
      }
      await writeFile(temporary, source, { flag: "wx" });
    }
    const digest = hash.digest("hex");
    const target = join(root, digest);
    try {
      await link(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOSYS" || code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
        await copyExclusive(temporary, target);
      } else if (code !== "EEXIST") throw error;
    }
    return "attachments/" + digest;
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function fallbackPathForStoredAttachment(
  dataRoot: string,
  sessionId: string,
  source: PromptPath,
  name: string,
): Promise<string> {
  if (source.root !== "attachment") return source.absolute;
  const root = join(dataRoot, "scratch", sessionId, "replayed");
  await mkdir(root, { recursive: true });
  const safeName = name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "attachment";
  const target = join(root, `${safeName}-${createHash("sha256").update(source.absolute).digest("hex").slice(0, 12)}`);
  await copyExclusive(source.absolute, target);
  return target;
}

export async function preparePromptAttachments(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  attachments: readonly AgentPromptAttachment[],
  supportsVision: boolean,
  /**
   * The prompt text this input carries, with the attachment chips the Composer
   * left inline. An image named there keeps that text on the durable message and
   * in the prompt, instead of being appended after the body.
   */
  promptContent: string,
  /** References only the Desktop composer can create; refused without it. */
  local?: LocalAttachmentResolver,
  options: { supportsVideo?: boolean; supportsAudio?: boolean; referenceImages?: boolean } = {},
): Promise<PreparedPromptAttachment[]> {
  const { supportsVideo, supportsAudio, referenceImages } = options;
  const prepared: PreparedPromptAttachment[] = [];
  const roots = new Map<string, Promise<string | undefined>>();
  const images = new Map<string, { ref: string; size: number; inlineData?: string; storedImage?: boolean }>();
  let remainingMediaBytes = MAX_INLINE_MEDIA_BYTES;
  let remainingImageBytes = MAX_PROMPT_IMAGE_BYTES;
  if (attachments.filter(attachment => attachment.lineRange !== undefined).length > MAX_FILE_LINE_REFERENCES) {
    throw Object.assign(new Error("Too many file line references"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  // Reference order is the user's order, so each entry takes the next matching
  // `@path` text the prompt holds.
  const inlineSpans = locateInlinePromptPaths(
    promptContent,
    attachments.map((attachment) => attachment.path),
  );
  for (const [index, attachment] of attachments.entries()) {
    if (attachment.lineRange !== undefined) {
      if (attachment.localReference !== undefined) {
        throw Object.assign(new Error("File references cannot combine a line range and local reference"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const lineRange = parseFileLineRange(attachment.lineRange);
      if (!lineRange || attachment.kind !== "file" || !local?.isProjectFile(attachment.path, projectPath ?? null)) {
        throw Object.assign(new Error("Invalid file line reference for the session project"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const name = attachment.name || attachment.path.split(/[\\/]/).at(-1) || "file";
      const inlinePath = fileLineLabel(attachment.path, lineRange);
      prepared.push({
        message: { kind: "file", name, ref: attachment.path, lineRange, inlinePath },
        fallbackPath: attachment.path,
      });
      continue;
    }
    if (attachment.localReference !== undefined) {
      if (!local) {
        throw Object.assign(new Error("Local file references are not available on this Host"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
      }
      const file = await local.resolveReference(dataRoot, projectPath, attachment.path, attachment.localReference);
      prepared.push({
        message: {
          kind: "file", name: file.name, ref: file.path, mimeType: file.mimeType,
          size: file.size, localReference: file.localReference,
          ...(inlineSpans[index] ? { inlinePath: formatPromptPathText(file.path) } : {}),
        },
        fallbackPath: file.path,
      });
      continue;
    }
    const source = await resolvePromptPath(dataRoot, sessionId, projectPath, attachment.path, roots);
    if (!source) {
      throw Object.assign(new Error(`Attachment path is outside the session roots: ${attachment.path}`), {
        errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE,
      });
    }
    const name = attachment.name.trim() || source.absolute.split(/[\\/]/).at(-1) || "attachment";
    const mimeType = promptMimeType(source.absolute, attachment.mimeType, name, local);
    const audioMime = attachment.kind === "file" ? geminiAudioMimeType(mimeType, name) : undefined;
    const mediaMime = (supportsVideo && geminiVideoMimeType(mimeType)) || (supportsAudio && audioMime);
    if (mediaMime) {
      const bytes = await readSnapshot(source.absolute, remainingMediaBytes);
      if (!bytes) {
        throw Object.assign(new Error("Attach non-empty audio or video files totaling at most 8 MiB per message."), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      remainingMediaBytes -= bytes.length;
      prepared.push({
        message: {
          kind: "file", name, ref: await storeSnapshot(dataRoot, bytes), mimeType: mediaMime, size: bytes.length,
          ...(inlineSpans[index] ? { inlinePath: formatPromptPathText(attachment.path) } : {}),
        },
        fallbackPath: displayPromptPath(source, projectPath),
        inlineData: await encodeSnapshot(bytes),
      });
      continue;
    }
    const isImage = isImagePromptAttachment(attachment, source.absolute, mimeType);
    if (!isImage) {
      prepared.push({
        message: {
          kind: "file",
          name,
          ref: attachment.path,
          ...(audioMime && inlineSpans[index] ? { inlinePath: formatPromptPathText(attachment.path) } : {}),
          ...(mimeType !== "application/octet-stream" ? { mimeType } : {}),
          ...(Number.isFinite(attachment.size) ? { size: attachment.size } : {}),
        },
        fallbackPath: mimeType === SVG_MIME_TYPE && source.root === "attachment"
          ? await fallbackPathForStoredAttachment(dataRoot, sessionId, source, name)
          : displayPromptPath(source, projectPath),
      });
      continue;
    }

    let image = images.get(source.absolute);
    if (!image) {
      const bytes = supportsVision ? await readSnapshot(source.absolute, Math.min(MAX_INLINE_IMAGE_BYTES, remainingImageBytes)) : undefined;
      const size = bytes?.length ?? (await stat(source.absolute)).size;
      const ref = source.root === "attachment" && attachment.path.trim().startsWith("attachments/")
        ? attachment.path.trim()
        : await storeSnapshot(dataRoot, bytes ?? source.absolute);
      const allowed = bytes && !imageExceedsInlineDimensions(probeImageDimensions(bytes));
      const storedImage = !!(allowed && referenceImages && (attachments.length >= 4 || size >= 2 * 1024 * 1024) &&
        /^attachments\/[a-f0-9]{64}$/.test(ref));
      const inlineData = allowed && !storedImage ? await encodeSnapshot(bytes) : undefined;
      image = { ref, size, inlineData, storedImage };
      images.set(source.absolute, image);
    }
    const { ref, size, inlineData, storedImage } = image;
    const inline = (inlineData || storedImage) && size <= remainingImageBytes;
    if (inline) remainingImageBytes -= size;
    // The user's own position for this image: the draft named its path between
    // words, so the text stays in the prompt and the transcript renders the
    // image there.
    const inlinePath = inlineSpans[index]
      ? formatPromptPathText(attachment.path)
      : undefined;
    const fallbackPath = inline
      ? displayPromptPath(source, projectPath)
      : await fallbackPathForStoredAttachment(
          dataRoot,
          sessionId,
          source,
          name,
        );
    prepared.push({
      message: {
        kind: "image",
        name,
        ref,
        mimeType,
        size,
        ...(inlinePath ? { inlinePath } : {}),
      },
      fallbackPath,
      ...(inline && inlineData ? { inlineData } : {}),
      ...(inline && storedImage ? { storedImage: true } : {}),
    });
  }
  return prepared;
}

export function appendPromptFallbackPaths(
  content: string,
  attachments: readonly PreparedPromptAttachment[],
): string {
  const paths = attachments
    .filter((attachment) => !attachment.inlineData && !attachment.storedImage && !attachment.message.localReference && !attachment.message.lineRange)
    // A path the prompt already names at the user's own position needs no second
    // copy at the end; a rewritten fallback (a replayed copy) still travels.
    .filter(
      (attachment) =>
        attachment.message.inlinePath !== formatPromptPathText(attachment.fallbackPath),
    )
    .map((attachment) => formatFileInsert(attachment.fallbackPath, "file"))
    .join("")
    .trim();
  const text = content.trim();
  return appendLocalFileReferenceContext([text, paths].filter(Boolean).join("\n"),
    attachments.map(attachment => ({ ...attachment.message, path: attachment.fallbackPath })));
}

/** The attachment list `agent.prompt` takes: inline image bytes and line references. */
export function sidecarPromptAttachments(attachments: readonly PreparedPromptAttachment[]) {
  return attachments.filter(({ inlineData, storedImage, message }) => inlineData || storedImage || message.lineRange).map(({ message, inlineData, storedImage }) => ({
    path: message.ref,
    name: message.name,
    kind: message.kind,
    mimeType: message.mimeType,
    size: message.size,
    ...(storedImage ? { storedImage } : { data: inlineData }),
    ...(message.lineRange ? { lineRange: message.lineRange } : {}),
    ...(message.inlinePath ? { inlinePath: message.inlinePath } : {}),
  }));
}
