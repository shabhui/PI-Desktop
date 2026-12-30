/** Desktop's prompt attachments: the shared preparation plus composer-only references. */
import type { AgentPromptAttachment } from "@pi-desktop/shared";
import { preparePromptAttachments as prepareShared, type PreparedPromptAttachment } from "@pi-desktop/host-runtime";
import { resolveComposerFileReference } from "./composer-file-references.ts";
import { mimeTypeForPath } from "./composer-paste.ts";
import { fileLinePathInProject } from "./file-line-reference.ts";

export { MAX_INLINE_IMAGE_BYTES } from "@pi-desktop/shared";
export { appendPromptFallbackPaths, type PreparedPromptAttachment } from "@pi-desktop/host-runtime";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Use the renderer's id for the new user row when it is a UUID the session
 * does not already hold (D288); otherwise mint one. The renderer inserted its
 * optimistic row under that id, so the durable echo lands on the same row.
 */
export function durableUserMessageId(
  requested: unknown,
  existing: ReadonlyArray<{ id?: unknown }>,
): string {
  if (
    typeof requested === "string" &&
    UUID_PATTERN.test(requested) &&
    !existing.some((message) => message?.id === requested)
  ) {
    return requested;
  }
  return crypto.randomUUID();
}

export function preparePromptAttachments(
  dataRoot: string,
  sessionId: string,
  projectPath: string | undefined,
  attachments: readonly AgentPromptAttachment[],
  supportsVision: boolean,
  promptContent: string,
  supportsVideo = false,
  supportsAudio = false,
): Promise<PreparedPromptAttachment[]> {
  return prepareShared(dataRoot, sessionId, projectPath, attachments, supportsVision, promptContent, {
    isProjectFile: fileLinePathInProject,
    mimeTypeForPath,
    resolveReference: resolveComposerFileReference,
  }, { supportsVideo, supportsAudio, referenceImages: true });
}
