/**
 * Wire normalization and atomic validation adapted from MagPie lib/prefix.mjs,
 * f23606053e5ff57348e4f6556e9aadd5757f039f (MIT), copyright (c) 2026 alanbulan.
 * See personal-edition/third-party/magpie-casa-gemini-compat.LICENSE.
 */
import type { Model, StreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { clampOpenAIPromptCacheKey } from "@earendil-works/pi-ai/api/openai-prompt-cache";

import { hajimiUser } from "./hajimi-gemini-identity.js";
import { normalizedSchema, object, type JsonObject } from "./hajimi-gemini-json.js";
import { hajimiUsage } from "./hajimi-gemini-usage.js";
import type { HajimiRawArguments } from "./hajimi-gemini-replay.js";
import { hajimiSchemaMatches } from "./hajimi-gemini-schema.js";
export { object } from "./hajimi-gemini-json.js";

function signedHistory(context: TranscriptContext, model: Model<string>): Map<string, string> {
  const signatures = new Map<string, string>();
  for (const message of context.messages) {
    if (message.role !== "assistant" || message.provider !== model.provider ||
        message.model !== model.id || message.api !== model.api) continue;
    for (const part of message.content) {
      if (part.type === "toolCall" && part.thoughtSignature) signatures.set(part.id, part.thoughtSignature);
    }
  }
  return signatures;
}

/** The selected profile owns only its wire envelope, not conversation content. */
export function hajimiRequest(
  payload: unknown,
  context: TranscriptContext,
  model: Model<string>,
  options: StreamOptions,
  accountId = model.provider,
  originals?: ReadonlyMap<string, HajimiRawArguments>,
): JsonObject {
  const source = object(payload);
  if (!source || !Array.isArray(source.messages)) throw new Error("Hajimi Gemini requires Chat Completions messages.");
  const signatures = signedHistory(context, model);
  let hasSystem = false;
  const messages = source.messages.map(value => {
    const message = object(value);
    if (!message) throw new Error("Invalid Hajimi Gemini message.");
    let next = { ...message };
    if (next.role === "system" || next.role === "developer") {
      next.role = hasSystem ? "user" : "system";
      hasSystem = true;
    }
    if (Array.isArray(next.tool_calls)) {
      next.tool_calls = next.tool_calls.map(value => {
        const call = object(value);
        if (!call) return value;
        const fn = object(call.function);
        const original = typeof call.id === "string" ? originals?.get(call.id) : undefined;
        const nextCall = original && fn?.name === original.name && fn.arguments === original.serializedArguments
          ? { ...call, function: { ...fn, arguments: original.rawArguments } } : call;
        const signature = typeof call.id === "string" ? signatures.get(call.id) : undefined;
        if (!signature) return nextCall;
        const extra = object(nextCall.extra_content);
        return { ...nextCall, extra_content: { ...extra, google: {
          ...object(extra?.google), thought_signature: signature,
        } } };
      });
    }
    return next;
  });
  const next = { ...source, messages, stream: false };
  const body: JsonObject = next;
  delete body.stream_options;
  if (Array.isArray(source.tools)) {
    const name = (tool: unknown) => String(object(object(tool)?.function)?.name ?? "");
    body.tools = source.tools.map(value => {
      const tool = object(value);
      const fn = object(tool?.function);
      if (!tool || tool.type !== "function" || typeof fn?.name !== "string" || !fn.name) {
        throw new Error("Hajimi Gemini requires named function declarations.");
      }
      const { name, description, parameters, ...rest } = fn;
      return { ...tool, function: { name, ...(description !== undefined ? { description } : {}),
        parameters: normalizedSchema(parameters), ...rest } };
    }).sort((left, right) => name(left) < name(right) ? -1 : name(left) > name(right) ? 1 : 0);
  }
  const user = hajimiUser(accountId, model, options.sessionId);
  if (user) body.user = user;
  if (options.cacheRetention === "none") {
    delete body.prompt_cache_key;
  } else if (body.prompt_cache_key == null) {
    const key = clampOpenAIPromptCacheKey(options.sessionId?.trim() || undefined);
    if (key) body.prompt_cache_key = key;
  }
  // MagPie prefix.finalBody: fixed envelope, declarations before conversation.
  // Parameters/hooks keep their values; no dynamic-head freezing or relocation.
  const { model: requestModel, tools, messages: requestMessages, stream: _stream, ...parameters } = body;
  return { model: requestModel, ...(tools !== undefined ? { tools } : {}), messages: requestMessages, ...parameters, stream: false };
}

/** Validate the whole response before exposing even the first tool event. */
export function hajimiCompletion(
  value: unknown,
  signatures: Map<string, string>,
  declaredTools: ReadonlyMap<string, JsonObject | boolean>,
  originals?: Map<string, string>,
): string {
  const reply = object(value);
  if (!reply || !Array.isArray(reply.choices) || reply.choices.length !== 1) {
    throw new Error("Hajimi Gemini returned an invalid completion (expected one choice).");
  }
  const choice = object(reply.choices[0]);
  const message = object(choice?.message);
  if (!message || message.role !== "assistant") throw new Error("Hajimi Gemini returned no assistant message.");
  const finish = choice?.finish_reason;
  if (typeof finish !== "string" || !finish) throw new Error("Hajimi Gemini returned no finish_reason.");
  if (message.content != null && typeof message.content !== "string") {
    throw new Error("Hajimi Gemini returned unsupported assistant content.");
  }
  const calls = message.tool_calls;
  if (calls !== undefined && calls !== null && !Array.isArray(calls)) {
    throw new Error("Hajimi Gemini returned invalid tool calls.");
  }
  const ids = new Set<string>();
  const pendingSignatures = new Map<string, string>();
  const pendingOriginals = new Map<string, string>();
  const toolCalls = Array.isArray(calls) ? calls.map((value, index) => {
    const call = object(value);
    const fn = object(call?.function);
    if (!call || call.type !== "function" || typeof call.id !== "string" || !call.id ||
        ids.has(call.id) || typeof fn?.name !== "string" || !fn.name) {
      throw new Error("Hajimi Gemini returned an invalid or duplicate tool identity.");
    }
    const schema = declaredTools.get(fn.name);
    if (schema === undefined) {
      throw new Error("Hajimi Gemini returned a tool not declared in this request.");
    }
    ids.add(call.id);
    let args: unknown;
    try { args = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : fn.arguments; }
    catch { throw new Error("Hajimi Gemini returned incomplete tool arguments."); }
    if (!object(args)) throw new Error("Hajimi Gemini tool arguments must be a JSON object.");
    if (!hajimiSchemaMatches(schema, args)) throw new Error("Hajimi Gemini tool arguments do not match the declared schema structure.");
    const google = object(object(call.extra_content)?.google);
    const signature = google?.thought_signature ?? call.thoughtSignature;
    if (signature !== undefined && typeof signature !== "string") {
      throw new Error("Hajimi Gemini returned an invalid tool signature.");
    }
    if (signature) {
      pendingSignatures.set(call.id, signature);
      if (typeof fn.arguments === "string") pendingOriginals.set(call.id, fn.arguments);
    }
    return { ...call, index, function: { ...fn, arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(args) } };
  }) : undefined;
  if (finish === "tool_calls" && !toolCalls?.length) throw new Error("Hajimi Gemini finished with no tool calls.");
  const usage = hajimiUsage(reply.usage ?? choice?.usage);
  for (const [id, signature] of pendingSignatures) signatures.set(id, signature);
  for (const [id, args] of pendingOriginals) originals?.set(id, args);
  const delta = { ...message, ...(toolCalls ? { tool_calls: toolCalls } : {}) };
  const envelope = { id: reply.id, object: "chat.completion.chunk", created: reply.created, model: reply.model };
  const chunks = [
    { ...envelope, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage },
  ];
  return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}
