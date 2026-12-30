/**
 * Original argument strings follow MagPie lib/util.mjs argumentsString and
 * lib/adapters.mjs toChatMessage, f23606053e5ff57348e4f6556e9aadd5757f039f (MIT),
 * copyright (c) 2026 alanbulan.
 * See personal-edition/third-party/magpie-casa-gemini-compat.LICENSE.
 */
import { createHash } from "node:crypto";
import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { hajimiUser } from "./hajimi-gemini-identity.js";
import { sorted } from "./hajimi-gemini-json.js";

type ToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;
export type HajimiRawArguments = { name: string; rawArguments: string; serializedArguments: string };

const MAX_CALLS = 512;
const MAX_BYTES = 2 * 1024 * 1024;

function key(scope: string, message: AssistantMessage, call: ToolCall): string {
  return createHash("sha256").update(JSON.stringify([
    scope, message.provider, message.api, message.model, message.timestamp,
    call.id, call.name, call.thoughtSignature ?? null, sorted(call.arguments),
  ])).digest("hex");
}

/** Adapter-owned LRU, not persisted state. Missing evidence uses normal SDK JSON. */
export class HajimiArgumentReplay {
  private readonly entries = new Map<string, { rawArguments: string; bytes: number }>();
  private bytes = 0;

  constructor(private readonly accountId?: string) {}

  remember(model: Model<string>, sessionId: string | undefined, message: AssistantMessage, originals: ReadonlyMap<string, string>): void {
    const scope = hajimiUser(this.accountId ?? model.provider, model, sessionId);
    if (!scope || message.stopReason === "error" || message.stopReason === "aborted") return;
    for (const call of message.content) {
      if (call.type !== "toolCall" || !call.thoughtSignature) continue;
      const rawArguments = originals.get(call.id);
      if (rawArguments === undefined || JSON.stringify(sorted(JSON.parse(rawArguments))) !== JSON.stringify(sorted(call.arguments))) continue;
      const id = key(scope, message, call);
      this.remove(id);
      const bytes = Buffer.byteLength(id) + Buffer.byteLength(rawArguments);
      if (bytes > MAX_BYTES) continue;
      this.entries.set(id, { rawArguments, bytes });
      this.bytes += bytes;
      while (this.entries.size > MAX_CALLS || this.bytes > MAX_BYTES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.remove(oldest);
      }
    }
  }

  history(model: Model<string>, sessionId: string | undefined, context: TranscriptContext): ReadonlyMap<string, HajimiRawArguments> {
    const scope = hajimiUser(this.accountId ?? model.provider, model, sessionId);
    const result = new Map<string, HajimiRawArguments>();
    if (!scope) return result;
    const seen = new Set<string>();
    for (const message of context.messages) {
      if (message.role !== "assistant" || message.provider !== model.provider || message.model !== model.id || message.api !== model.api) continue;
      for (const call of message.content) {
        if (call.type !== "toolCall") continue;
        // An ID repeated in history is ambiguous; never replace its arguments.
        if (seen.has(call.id)) { result.delete(call.id); continue; }
        seen.add(call.id);
        const id = key(scope, message, call);
        const stored = this.entries.get(id);
        if (!stored) continue;
        this.entries.delete(id);
        this.entries.set(id, stored);
        result.set(call.id, { name: call.name, rawArguments: stored.rawArguments, serializedArguments: JSON.stringify(call.arguments) });
      }
    }
    return result;
  }

  private remove(id: string): void {
    const previous = this.entries.get(id);
    if (previous) this.bytes -= previous.bytes;
    this.entries.delete(id);
  }
}
