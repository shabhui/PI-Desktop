import type { MessageEntry } from "./pi-runtime-types.js";

export type ModelCompactionRange = { fromMessageId: string; throughMessageId: string };
export type CompactionSelectionBoundary = {
  throughMessageId?: string;
  activeMessageId?: string;
  blockAll?: boolean;
};
const PREVIEW_PAGE_SIZE = 12;
const PREVIEW_CHARS = 240;

/** One linear scan of pair endpoints; never copy image or reasoning payloads. */
function selection(entries: readonly MessageEntry[], boundary: CompactionSelectionBoundary) {
  const checkpoint = boundary.throughMessageId
    ? entries.findIndex(entry => entry.id === boundary.throughMessageId) : -1;
  const first = checkpoint + 1;
  if (boundary.blockAll || (boundary.throughMessageId && checkpoint < 0)) return { first, ends: [] as number[] };
  const active = boundary.activeMessageId ? entries.findIndex(entry => entry.id === boundary.activeMessageId) : -1;
  const limit = active < 0 ? entries.length : active;
  const pairs = new Map<string, { call?: number; result?: number }>();
  for (let i = 0; i < entries.length; i++) {
    const message = entries[i]!.message;
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall") pairs.set(block.id, { ...pairs.get(block.id), call: i });
      }
    } else if (message.role === "toolResult") {
      pairs.set(message.toolCallId, { ...pairs.get(message.toolCallId), result: i });
    }
  }
  const endpoints = new Map<number, string[]>();
  for (const [id, pair] of pairs) {
    for (const index of [pair.call, pair.result]) {
      if (index === undefined || index < first || index >= limit) continue;
      const values = endpoints.get(index) ?? [];
      values.push(id);
      endpoints.set(index, values);
    }
  }
  const open = new Set<string>();
  const ends: number[] = [];
  for (let i = first; i < limit; i++) {
    for (const id of endpoints.get(i) ?? []) {
      if (!open.delete(id)) open.add(id);
    }
    const message = entries[i]!.message;
    if (open.size === 0 && (message.role === "toolResult" ||
      (message.role === "assistant" && message.stopReason !== "toolUse"))) ends.push(i);
  }
  return { first, ends };
}

export function compactionRangeIsValid(
  entries: readonly MessageEntry[], boundary: CompactionSelectionBoundary, range: ModelCompactionRange,
): boolean {
  if (!range.fromMessageId.trim() || !range.throughMessageId.trim()) return false;
  const { first, ends } = selection(entries, boundary);
  return entries[first]?.id === range.fromMessageId && ends.some(index => entries[index]?.id === range.throughMessageId);
}

function excerpt(entries: readonly MessageEntry[], from: number, through: number): string {
  for (let i = from; i <= through; i++) {
    const message = entries[i]!.message;
    if (message.role !== "user") continue;
    if (typeof message.content === "string") return message.content.slice(0, PREVIEW_CHARS);
    const text = message.content.find(block => block.type === "text");
    if (text?.type === "text") return text.text.slice(0, PREVIEW_CHARS);
  }
  // A tool-only continuation needs a useful label, not its potentially huge result.
  const message = entries[through]?.message;
  return message?.role === "toolResult" ? `Completed ${message.toolName} result` : "Completed assistant response";
}

export function previewCompactionRanges(
  entries: readonly MessageEntry[], boundary: CompactionSelectionBoundary, offset = 0,
) {
  const { first, ends } = selection(entries, boundary);
  const ranges = ends.slice(offset, offset + PREVIEW_PAGE_SIZE).map((through, index) => ({
    fromMessageId: entries[first]!.id,
    throughMessageId: entries[through]!.id,
    messageCount: through - first + 1,
    preview: excerpt(entries, (ends[offset + index - 1] ?? first - 1) + 1, through),
  }));
  const nextOffset = offset + ranges.length;
  return { ranges, total: ends.length, ...(nextOffset < ends.length ? { nextOffset } : {}) };
}
