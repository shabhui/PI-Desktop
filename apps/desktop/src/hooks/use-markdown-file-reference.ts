import { createContext, useContext } from "react";
import { decodeMarkdownPath } from "../lib/markdown-local-paths";
import type { TurnImageLookup } from "../lib/turn-image-references";
import { useOpenChatFileRef } from "./use-preview-target";

export const TurnImageReferences = createContext<TurnImageLookup | null>(null);

export function useMarkdownFileReference(source: string | null | undefined, baseDir: string, plain = false) {
  const lookup = useContext(TurnImageReferences);
  const open = useOpenChatFileRef();
  const attachmentRef = lookup && !baseDir && source && source.length <= 4096
    ? lookup(plain ? source : decodeMarkdownPath(source)) : undefined;
  const openFileRef: typeof open = attachmentRef
    ? (_path, directory, mimeType, options) => open(attachmentRef.ref, directory, mimeType ?? attachmentRef.mimeType, options)
    : open;
  return { attachmentRef, openFileRef };
}
