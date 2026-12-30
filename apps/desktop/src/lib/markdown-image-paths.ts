import type { Processor } from "unified";
import { toWorkspaceRel } from "./chat-links.ts";
import { decodeMarkdownPath, remarkLocalDestinations, stripLineRef, WINDOWS_DRIVE } from "./markdown-local-paths.ts";
import {
  markdownSourceOf,
  restoreWindowsMarkdownDestination,
  type MarkdownDestinationNode,
  type MarkdownFileLike,
} from "./markdown-windows-paths.ts";

interface ImagePathNode extends MarkdownDestinationNode {
  children?: ImagePathNode[];
}

function imagePath(source: string): string | null {
  const decoded = decodeMarkdownPath(source);
  if (!decoded) return null;
  const path = stripLineRef(decoded);
  if (!path || /[\\/]$/.test(path)) return null;
  if (WINDOWS_DRIVE.test(path)) return path;
  if (/^(?:\\|\/[\\/]|[a-z][a-z\d+.-]*:)/i.test(path)) return null;
  return path;
}

/** Recognition only: the host image reader remains responsible for containment. */
export function absoluteImagePath(source: string): string | null {
  const path = imagePath(source);
  return path && (WINDOWS_DRIVE.test(path) || path.startsWith("/")) ? path : null;
}

export function markdownImageFileTarget(
  source: string,
  root?: string | null,
  baseDir?: string | null,
): string | null {
  const path = imagePath(source);
  if (!path || WINDOWS_DRIVE.test(path) || path.startsWith("/")) return path;
  return toWorkspaceRel(path, root, baseDir);
}

/** Encode drive letters before URL sanitization without allowing new protocols. */
export function remarkLocalImagePaths(this: Processor | void) {
  this?.use(remarkLocalDestinations);
  return (tree: ImagePathNode, file?: MarkdownFileLike) => {
    const source = markdownSourceOf(file);
    const visit = (node: ImagePathNode) => {
      if (node.type === "image" && typeof node.url === "string") {
        const restored = restoreWindowsMarkdownDestination(node, source) ?? node.url;
        const path = absoluteImagePath(restored);
        if (path) node.url = encodeURIComponent(path);
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
