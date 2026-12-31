import type { Data, Processor } from "unified";
import { CHAT_LINK_SCAN_LIMITS, createChatLinkScanBudget, isTerminalFileToken } from "./chat-link-scanner.ts";
import type { MarkdownSourcePosition } from "./markdown-windows-paths.ts";

export const WINDOWS_DRIVE = /^[\\/]?[A-Za-z]:[\\/]/;

const CONTROL = /\p{Cc}/u;
const FILE_URL = /^file:\/\/(?:localhost)?\//i;
const LINE_ANCHOR = /^#L\d+(?:-L?\d+)?$/i;

function localFileUrlPath(source: string): string | null {
  if (!FILE_URL.test(source)) return null;
  const url = new URL(source);
  if (url.hostname || url.search || (url.hash && !LINE_ANCHOR.test(url.hash))) return null;
  const pathname = decodeURIComponent(url.pathname);
  if (!pathname.startsWith("/") || /^\/[\\/]/.test(pathname)) return null;
  const path = WINDOWS_DRIVE.test(pathname) ? pathname.slice(1) : pathname;
  return path + url.hash;
}

export function decodeMarkdownPath(source: string): string | null {
  if (!source || CONTROL.test(source)) return null;
  try {
    const path = /^file:/i.test(source)
      ? localFileUrlPath(source)
      : decodeURIComponent(source.replace(/%(?![\da-f]{2})/gi, "%25"));
    return path && !CONTROL.test(path) ? path : null;
  } catch {
    return null;
  }
}

export function stripLineRef(path: string): string {
  return path.replace(/(?::\d+(?::\d+|-\d+)?|#[lL]\d+(?:-[lL]?\d+)?)$/u, "");
}

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  title?: string;
  children?: MarkdownNode[];
  position?: MarkdownSourcePosition;
};

const SPACED_DESTINATION = /(?<![\\!])(!?)\[([^\[\]\r\n]*)\]\(((?:[^()"<>\r\n]|\([^()"<>\r\n]*\))+)(?:"([^"\r\n]*)")?\)/g;
const ANCHORED_DESTINATION = /^(?:[\\/]?[a-z]:[\\/]|file:\/\/(?:localhost)?\/|\.{1,2}[\\/]|\/(?![\\/])|\\\\[^\\/\s])/i;
const COMMONMARK_ESCAPE = /\\([!-/:-@\[-\x60{-~])/g;

function isRelativeWindowsDestination(path: string): boolean {
  if (path.length > CHAT_LINK_SCAN_LIMITS.maxFileCandidateCodeUnits || !/\\[_.-]/.test(path)) return false;
  const segments = stripLineRef(path).split("\\");
  const filename = segments[segments.length - 1];
  return segments.length >= 3 && /^[\p{L}\p{N}]/u.test(filename) && isTerminalFileToken(filename) &&
    segments.every(segment => segment !== ".." && /^[\p{L}\p{N}._ -]+$/u.test(segment));
}

function isSpacedLocalDestination(path: string): boolean {
  if (!path.includes(" ")) return false;
  const decoded = decodeMarkdownPath(path);
  if (!decoded) return false;
  if (ANCHORED_DESTINATION.test(path)) return true;
  if (path.length > CHAT_LINK_SCAN_LIMITS.maxFileCandidateCodeUnits) return false;
  const relative = stripLineRef(decoded);
  if (/^[\s\\/~@]|[:*?"<>|]/u.test(relative)) return false;
  const segments = relative.split(/[\\/]/);
  return !segments.includes("..") && isTerminalFileToken(segments[segments.length - 1]);
}

function textAfterUnderscores(nodes: MarkdownNode[], index: number, offset: number) {
  const emphasis = nodes[index + 1];
  const tail = nodes[index + 2];
  const start = tail?.position?.start?.offset;
  const end = tail?.position?.end?.offset;
  if ((emphasis?.type !== "emphasis" && emphasis?.type !== "strong") ||
      emphasis.children?.length !== 1 || emphasis.children[0].type !== "text" ||
      emphasis.position?.start?.offset !== offset || emphasis.position?.end?.offset !== start ||
      tail?.type !== "text" || !tail.value || start === undefined || end === undefined) return;
  return { start, end, value: tail.value };
}

function recoverSpacedDestinations(
  parent: MarkdownNode,
  source: string,
  budget = createChatLinkScanBudget(),
  insideLink = false,
): void {
  if (!parent.children) return;
  const imagesOnly = insideLink || parent.type === "link" || parent.type === "linkReference";
  const { maxScanWorkCodeUnits, maxFileCandidates, maxFileCandidateCodeUnits, maxLinks } = CHAT_LINK_SCAN_LIMITS;
  const hasCapacity = () => budget.fileCandidates < maxFileCandidates && budget.links < maxLinks;
  const children: MarkdownNode[] = [];
  for (let childIndex = 0; childIndex < parent.children.length; childIndex++) {
    const node = parent.children[childIndex];
    const remaining = maxScanWorkCodeUnits - budget.workCodeUnits;
    if (remaining <= 0 || !hasCapacity()) {
      children.push(node);
      continue;
    }
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (node.type !== "text" || !node.value || start === undefined || end === undefined) {
      recoverSpacedDestinations(node, source, budget, imagesOnly);
      children.push(node);
      continue;
    }
    let raw = source.slice(start, Math.min(end, start + remaining));
    const tail = source[end] === "_" && raw.includes("](")
      ? textAfterUnderscores(parent.children, childIndex, end)
      : undefined;
    if (tail) raw += source.slice(end, Math.min(tail.end, end + maxFileCandidateCodeUnits, start + remaining));
    budget.workCodeUnits += raw.length;
    let searchRemaining = Math.min(remaining, raw.length * 2);
    let consumed = 0;
    let rawOffset = 0;
    const appendText = (until: number, rawEnd: number) => {
      if (until <= consumed) return;
      children.push({
        type: "text",
        value: node.value?.slice(consumed, until),
        position: { start: { offset: start + rawOffset }, end: { offset: start + rawEnd } },
      });
    };
    for (const match of raw.matchAll(SPACED_DESTINATION)) {
      if (!hasCapacity() || start + match.index >= end) break;
      budget.fileCandidates += 1;
      const [token, image, label, destination, title] = match;
      if (imagesOnly && !image) continue;
      const path = destination.trimEnd();
      if (!isSpacedLocalDestination(path)) continue;
      const parsed = token.slice(0, end - start - match.index).replace(COMMONMARK_ESCAPE, "$1");
      const searchEnd = match.index + token.length;
      const searchLength = searchEnd - consumed;
      if (searchLength > searchRemaining) break;
      searchRemaining -= searchLength;
      const offset = node.value.slice(consumed, searchEnd).indexOf(parsed);
      if (offset < 0) continue;
      const index = consumed + offset;
      if (start + searchEnd > end) {
        const pathStart = start + match.index + image.length + label.length + 3;
        if (!tail || path.length > maxFileCandidateCodeUnits || pathStart > end ||
            pathStart + path.length < tail.start || index + parsed.length !== node.value.length) continue;
        const suffix = source.slice(tail.start, start + searchEnd).replace(COMMONMARK_ESCAPE, "$1");
        if (!tail.value.startsWith(suffix)) continue;
        childIndex += 2;
        if (suffix.length < tail.value.length) {
          parent.children[childIndex] = {
            type: "text",
            value: tail.value.slice(suffix.length),
            position: { start: { offset: start + searchEnd }, end: { offset: tail.end } },
          };
          childIndex -= 1;
        }
      }
      appendText(index, match.index);
      const prefix = path.startsWith("\\\\") ? 2 : 0;
      const url = path.slice(0, prefix) + path.slice(prefix).replaceAll("\\\\", "\\");
      consumed = index + parsed.length;
      rawOffset = searchEnd;
      budget.links += 1;
      const position = { start: { offset: start + match.index }, end: { offset: start + rawOffset } };
      children.push(image
        ? { type: "image", url, alt: label, title, position }
        : { type: "link", url, children: [{ type: "text", value: label }], title, position });
    }
    if (consumed) appendText(node.value.length, end - start);
    else children.push(node);
  }
  parent.children = children;
}

type MarkdownExtension = Exclude<NonNullable<Data["fromMarkdownExtensions"]>[number], unknown[]>;
type MarkdownHandler = NonNullable<MarkdownExtension["exit"]>[string];

export function remarkLocalDestinations(this: Processor) {
  const parse = this.parser;
  if (parse) {
    this.parser = (source, file) => {
      const tree = parse(source, file);
      if (source.includes("](") && source.includes(" ")) recoverSpacedDestinations(tree, source);
      return tree;
    };
  }
  const extensions = this.data("fromMarkdownExtensions") ?? [];
  let windowsPath = false;
  const enterDestination: MarkdownHandler = function (token) {
    const raw = this.sliceSerialize(token);
    windowsPath = WINDOWS_DRIVE.test(raw) || isRelativeWindowsDestination(raw) ||
      (this.stack[this.stack.length - 1].type !== "image" && /^\\\\[^\\]/.test(raw));
    this.buffer();
  };
  const exitDestination: MarkdownHandler = function () {
    const url = this.resume();
    const node = this.stack[this.stack.length - 1];
    if (node.type === "link" || node.type === "definition" || node.type === "image") node.url = url;
    windowsPath = false;
  };
  extensions.push({
    enter: {
      resourceDestinationString: enterDestination,
      definitionDestinationString: enterDestination,
    },
    exit: {
      resourceDestinationString: exitDestination,
      definitionDestinationString: exitDestination,
      characterEscapeValue(token) {
        const node = this.stack[this.stack.length - 1];
        if (windowsPath && node.type === "text" && (this.sliceSerialize(token) !== "\\" || node.value === "")) {
          node.value += "\\";
        }
        this.config.exit.data.call(this, token);
      },
    },
  });
  this.data("fromMarkdownExtensions", extensions);
}
