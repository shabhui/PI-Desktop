import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import type { MessageEntry } from "./pi-runtime-types.js";
import { compactionRangeIsValid, previewCompactionRanges, type CompactionSelectionBoundary, type ModelCompactionRange } from "./context-compaction-selection.js";

export function buildContextCompactionTool(options: {
  entries: () => readonly MessageEntry[];
  boundary: () => CompactionSelectionBoundary;
  queue: (range: ModelCompactionRange | undefined, focus: string) => void;
  reply: () => string;
}): AgentTool {
  const invalid = () => ({
    content: [{ type: "text" as const, text: "Use action=preview to find completed history ranges. Select a returned prefix without splitting tool calls and results or including the active task." }],
    details: { queued: false, error: { code: "CONTEXT_RANGE_INVALID" } },
  });
  return {
    name: "new_context",
    label: "New Context",
    description: "Start a new context window at the next turn boundary. Use action=preview first to inspect bounded eligible history ranges without compacting; use previewOffset to page. Then pass a returned fromMessageId/throughMessageId pair to select the completed prefix worth condensing, optionally with focus on what must survive. Omit the IDs to use the automatic boundary. Prior summaries are merged and superseded details removed, not stacked. The active task and complete tool pairs are preserved; environment state and durable transcript are unchanged.",
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal("preview"), Type.Literal("compact")])),
      previewOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Candidate offset returned by the previous preview page; only for action=preview." })),
      focus: Type.Optional(Type.String({ maxLength: 2_000, description: "Important goals, decisions and unfinished work to retain. Guides summary relevance without widening the selected range." })),
      fromMessageId: Type.Optional(Type.String()),
      throughMessageId: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, input) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) return invalid();
      const args = input as Record<string, unknown>;
      if (args.action === "preview") {
        if (args.fromMessageId !== undefined || args.throughMessageId !== undefined || args.focus !== undefined) return invalid();
        const offset = args.previewOffset ?? 0;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return invalid();
        const preview = previewCompactionRanges(options.entries(), options.boundary(), offset);
        return {
          content: [{ type: "text", text: JSON.stringify({
            instruction: "Choose a range whose completed work can be condensed; previews label the newly included segment, while messageCount counts the whole prefix. Call new_context with its exact fromMessageId and throughMessageId. Supply focus for important details; omit IDs for automatic selection.",
            ...preview,
          }) }],
          details: { queued: false, ...preview },
        };
      }
      if ((args.action !== undefined && args.action !== "compact") || args.previewOffset !== undefined) return invalid();
      if (args.focus !== undefined && typeof args.focus !== "string") return invalid();
      const focus = (args.focus ?? "").trim().slice(0, 2_000);
      let range: ModelCompactionRange | undefined;
      if (Object.hasOwn(args, "fromMessageId") || Object.hasOwn(args, "throughMessageId")) {
        if (typeof args.fromMessageId !== "string" || typeof args.throughMessageId !== "string") return invalid();
        range = { fromMessageId: args.fromMessageId, throughMessageId: args.throughMessageId };
        if (!compactionRangeIsValid(options.entries(), options.boundary(), range)) return invalid();
      }
      options.queue(range, focus);
      return {
        content: [{ type: "text", text: options.reply() }],
        details: { queued: true, ...(range ? { compactedRange: range } : {}) },
      };
    },
  };
}
