import type { Data, Processor } from "unified";
import { CHAT_LINK_SCAN_LIMITS, createChatLinkScanBudget } from "./chat-link-scanner.ts";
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

const SPACED_DESTINATION = /(?<![\\!])(!?)\[([^\[\]\r\n]*)\]\(((?:[\\/]?[a-z]:[\\/]|file:\/\/(?:localhost)?\/|\.{1,2}[\\/]|\/(?![\\/])|\\\\[^\\/\s])(?:[^()"<>\r\n]|\([^()"<>\r\n]*\))*)(?:"([^"\r\n]*)")?\)/gi;
const COMMONMARK_ESCAPE = /\\([!-/:-@\[-\x60{-~])/g;

function recoverSpacedDestinations(
  parent: MarkdownNode,
  source: string,
  budget = createChatLinkScanBudget(),
): void {
  if (!parent.children || parent.type === "link" || parent.type === "linkReference") return;
  const { maxScanWorkCodeUnits, maxFileCandidates, maxLinks } = CHAT_LINK_SCAN_LIMITS;
  const hasCapacity = () => budget.fileCandidates < maxFileCandidates && budget.links < maxLinks;
  const children: MarkdownNode[] = [];
  for (const node of parent.children) {
    const remaining = maxScanWorkCodeUnits - budget.workCodeUnits;
    if (remaining <= 0 || !hasCapacity()) {
      children.push(node);
      continue;
    }
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (node.type !== "text" || !node.value || start === undefined || end === undefined) {
      recoverSpacedDestinations(node, source, budget);
      children.push(node);
      continue;
    }
    const raw = source.slice(start, Math.min(end, start + remaining));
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
      if (!hasCapacity()) break;
      budget.fileCandidates += 1;
      const [token, image, label, destination, title] = match;
      const path = destination.trimEnd();
      if (!path.includes(" ") || !decodeMarkdownPath(path)) continue;
      const parsed = token.replace(COMMONMARK_ESCAPE, "$1");
      const searchEnd = match.index + token.length;
      const searchLength = searchEnd - consumed;
      if (searchLength > searchRemaining) break;
      searchRemaining -= searchLength;
      const offset = node.value.slice(consumed, searchEnd).indexOf(parsed);
      if (offset < 0) continue;
      const index = consumed + offset;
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
    windowsPath = WINDOWS_DRIVE.test(raw) ||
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
