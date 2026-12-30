import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { hostedSearchReplayProjection } from "@earendil-works/pi-ai/utils/hosted-search";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { geminiAudioMimeType, MAX_INLINE_MEDIA_BYTES } from "@pi-desktop/shared";
import { orderToolArguments, toJsonValue } from "./agent-messages.js";
import { omitUnpairedHostedSearch } from "./hosted-search-pairing.js";
import { omitOversizedImages } from "./image-admission.js";
import { geminiVideoMimeType, isReadVideoMimeType, mediaBytes } from "./media-content.js";
import { toolResultForEvent, toolTextWithoutMedia } from "./tool-media-projection.js";

export type CompactionSummaryMessage = {
  role: "compactionSummary";
  summary: string;
  resumeActiveTurn?: true;
  followsCompletedTurn?: true;
  tokensBefore: number;
  timestamp: number;
};

export type BranchSummaryMessage = {
  role: "branchSummary";
  summary: string;
  fromId: string | null;
  timestamp: number;
};

type BashExecutionMessage = {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  timestamp: number;
  excludeFromContext?: boolean;
};

type CustomMessage = {
  role: "custom";
  content: string | Message["content"];
  timestamp: number;
};

type RuntimeMessage =
  | AgentMessage
  | CompactionSummaryMessage
  | BranchSummaryMessage
  | BashExecutionMessage
  | CustomMessage;

export const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const ACTIVE_TURN_SUMMARY_PREFIX =
  "This harness-generated checkpoint is newer than the original request above. " +
  "That request defines the goal, not the current state. Continue from the first unchecked step below; " +
  "do not restart completed work. Follow any newer user message that comes after this checkpoint.\n\n<summary>\n";
const COMPLETED_TURN_SUMMARY_PREFIX =
  "The preceding requests are retained as conversation history. Use this checkpoint for their current status. " +
  "Take your next task from the user message after this checkpoint.\n\n<summary>\n";
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
export const BRANCH_SUMMARY_PREFIX =
  "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";
export const BRANCH_SUMMARY_SUFFIX = "</summary>";

function normalizeTimestamp(timestamp: string | number): number {
  return typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime();
}

export function createCompactionSummaryMessage(
  summary: string,
  tokensBefore: number,
  timestamp: string | number,
  retainedUserMode?: "active_turn" | "completed_turn" | boolean,
): CompactionSummaryMessage {
  const resumeActive = retainedUserMode === true || retainedUserMode === "active_turn";
  return {
    role: "compactionSummary",
    summary,
    ...(resumeActive ? { resumeActiveTurn: true } : {}),
    ...(retainedUserMode === "completed_turn" ? { followsCompletedTurn: true } : {}),
    tokensBefore,
    timestamp: normalizeTimestamp(timestamp),
  };
}

export function createBranchSummaryMessage(
  summary: string,
  fromId: string | null,
  timestamp: string | number,
): BranchSummaryMessage {
  return {
    role: "branchSummary",
    summary,
    fromId,
    timestamp: normalizeTimestamp(timestamp),
  };
}

function bashExecutionToText(message: BashExecutionMessage): string {
  let text = `Ran \`${message.command}\`\n`;
  if (message.output) text += `\`\`\`\n${message.output}\n\`\`\``;
  else text += "(no output)";
  if (message.cancelled) text += "\n\n(command cancelled)";
  else if (message.exitCode !== undefined && message.exitCode !== 0) {
    text += `\n\nCommand exited with code ${message.exitCode}`;
  }
  if (message.truncated && message.fullOutputPath) {
    text += `\n\n[Output truncated. Full output: ${message.fullOutputPath}]`;
  }
  return text;
}

type PromptMedia = { supportsAudio: boolean; supportsVideo: boolean; supportsImages?: boolean };

/** Work on the fresh request array only. Newer blocks win across both roles;
 * unsupported, malformed or oversized blocks never consume the remaining budget. */
function admitPromptMedia(messages: Message[], media?: PromptMedia): void {
  const omitImages = media?.supportsImages === false;
  let remaining = MAX_INLINE_MEDIA_BYTES;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user" && message.role !== "toolResult") continue;
    if (!Array.isArray(message.content)) continue;
    let next: ToolResultMessage["content"] | undefined;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j]!;
      let replacement: ToolResultMessage["content"][number];
      if (part.type === "text") {
        if (message.role !== "toolResult") continue;
        const text = toolTextWithoutMedia(part.text, omitImages);
        if (text === part.text) continue;
        replacement = { ...part, text };
      } else {
        const mime = typeof part.mimeType === "string" ? part.mimeType.trim().toLowerCase() : "";
        const image = mime.startsWith("image/");
        const audio = mime.startsWith("audio/");
        if (image && !omitImages) continue;
        const allowed = audio && media?.supportsAudio && message.role === "user"
          ? geminiAudioMimeType(mime)
          : media?.supportsVideo && message.role === "user" ? geminiVideoMimeType(mime)
          : media?.supportsVideo && message.role === "toolResult" && message.toolName === "Read" &&
            !message.isError && isReadVideoMimeType(part.mimeType) ? part.mimeType : undefined;
        const bytes = allowed ? mediaBytes(part.data) : 0;
        if (allowed && bytes && bytes <= remaining) {
          remaining -= bytes;
          if (allowed === part.mimeType) continue;
          replacement = { ...part, mimeType: allowed };
        } else {
          const kind = image ? "Image" : audio ? "Audio" : "Video";
          replacement = { type: "text", text: `[${kind} omitted from this request.]` };
        }
      }
      next ??= message.content.slice();
      next[j] = replacement;
    }
    if (message.role === "toolResult" && message.details !== undefined) {
      const details = toolResultForEvent(message.details, omitImages);
      if (details !== message.details) {
        messages[i] = { ...message, content: next ?? message.content, details: toJsonValue(details) };
        continue;
      }
    }
    if (next) messages[i] = { ...message, content: next };
  }
}

/** Convert desktop-only transcript rows into provider messages. */
export function convertToLlm(messages: AgentMessage[], media?: PromptMedia): Message[] {
  const converted: Message[] = [];
  for (const message of messages) {
    const runtimeMessage = message as RuntimeMessage;
    switch (runtimeMessage.role) {
      case "bashExecution":
        if (runtimeMessage.excludeFromContext) continue;
        converted.push(asProviderMessage({
          role: "user",
          content: [{ type: "text", text: bashExecutionToText(runtimeMessage) }],
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "custom":
        converted.push(asProviderMessage({
          role: "user",
          content: typeof runtimeMessage.content === "string"
            ? [{ type: "text", text: runtimeMessage.content }]
            : runtimeMessage.content,
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "branchSummary":
        converted.push(asProviderMessage({
          role: "user",
          content: [{
            type: "text",
            text: `${BRANCH_SUMMARY_PREFIX}${runtimeMessage.summary}${BRANCH_SUMMARY_SUFFIX}`,
          }],
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "compactionSummary": {
        const prefix = "resumeActiveTurn" in runtimeMessage && runtimeMessage.resumeActiveTurn
          ? ACTIVE_TURN_SUMMARY_PREFIX
          : "followsCompletedTurn" in runtimeMessage && runtimeMessage.followsCompletedTurn
            ? COMPLETED_TURN_SUMMARY_PREFIX : COMPACTION_SUMMARY_PREFIX;
        converted.push(asProviderMessage({
          role: "user",
          content: [{
            type: "text",
            text: `${prefix}${runtimeMessage.summary}${COMPACTION_SUMMARY_SUFFIX}`,
          }],
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      }
      case "system":
      case "user":
      case "assistant":
      case "toolResult":
        converted.push(asProviderMessage(runtimeMessage));
        break;
      default:
        break;
    }
  }
  admitPromptMedia(converted, media);
  // Every provider request passes through here, including restored history
  // that already holds an image the provider would reject (issue #1913), and
  // a hosted search whose stream ended before its result arrived.
  return omitOversizedImages(omitUnpairedHostedSearch(converted));
}

function asProviderMessage(message: unknown): Message {
  // pi-agent-core and pi-ai may resolve separate copies of the same runtime
  // message declarations; hosted-search blocks also extend pi-ai's content union.
  const projected = message as Message;
  if (projected.role !== "assistant" || !projected.content.some(block => block.type === "toolCall")) {
    return projected;
  }
  return {
    ...projected,
    content: projected.content.map(block => block.type === "toolCall"
      ? { ...block, arguments: orderToolArguments(block.arguments) }
      : block),
  };
}

/** Match pi-ai's `contentText` projection while accepting hosted-search blocks. */
export function textFromContent(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    if (!block || typeof block !== "object") return [];
    if (Reflect.get(block, "type") !== "text") return [];
    const text = Reflect.get(block, "text");
    return typeof text === "string" ? [text] : [];
  }).join(separator);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/** Stable plain-text representation used for summary request sizing and input. */
export function serializeConversation(messages: Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const content = textFromContent(message.content, "");
      if (content) parts.push(`[User]: ${content}`);
      continue;
    }
    if (message.role === "assistant") {
      const thinking: string[] = [];
      const toolCalls: string[] = [];
      const hostedSearch: string[] = [];
      for (const block of message.content) {
        if (block.type === "thinking") thinking.push(block.thinking);
        else if (block.type === "toolCall") {
          const args = Object.entries(block.arguments)
            .map(([key, value]) => `${key}=${safeJsonStringify(value)}`)
            .join(", ");
          toolCalls.push(`${block.name}(${args})`);
        } else if (block.type === "hostedSearch") {
          const projection = hostedSearchReplayProjection(block);
          if (projection !== undefined) hostedSearch.push(safeJsonStringify(projection));
        }
      }
      if (thinking.length) parts.push(`[Assistant thinking]: ${thinking.join("\n")}`);
      if (message.content.some((block) => block.type === "text")) {
        parts.push(`[Assistant]: ${textFromContent(message.content)}`);
      }
      if (toolCalls.length) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
      if (hostedSearch.length) parts.push(`[Assistant hosted search]: ${hostedSearch.join("\n")}`);
      continue;
    }
    if (message.role === "toolResult") {
      const content = textFromContent(message.content, "");
      if (content) parts.push(`[Tool result]: ${truncateForSummary(content, 2_000)}`);
    }
  }
  return parts.join("\n\n");
}
