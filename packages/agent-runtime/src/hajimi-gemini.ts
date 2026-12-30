import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type FetchFunction,
  type Model,
  type ProviderStreams,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { hajimiCompletion, hajimiRequest, object } from "./hajimi-gemini-wire.js";
import type { JsonObject } from "./hajimi-gemini-json.js";
import { HajimiArgumentReplay } from "./hajimi-gemini-replay.js";

function attachSignatures(message: AssistantMessage, signatures: Map<string, string>): void {
  for (const part of message.content) {
    if (part.type !== "toolCall") continue;
    const signature = signatures.get(part.id);
    if (signature) part.thoughtSignature = signature;
  }
}

function relaySignatures(
  source: AssistantMessageEventStream,
  signatures: Map<string, string>,
  completed: (message: AssistantMessage) => void,
): AssistantMessageEventStream {
  const result = createAssistantMessageEventStream();
  void (async () => {
    for await (const event of source) {
      if ("partial" in event) attachSignatures(event.partial, signatures);
      if (event.type === "done") {
        attachSignatures(event.message, signatures);
        completed(event.message);
      }
      if (event.type === "error") attachSignatures(event.error, signatures);
      result.push(event);
    }
    const message = await source.result();
    attachSignatures(message, signatures);
    result.end(message);
  })();
  return result;
}

function synchronousOptions<T extends StreamOptions>(
  model: Model<string>,
  context: TranscriptContext,
  options: T,
  signatures: Map<string, string>,
  originals: Map<string, string>,
  replay: HajimiArgumentReplay,
  accountId: string | undefined,
): T {
  const fetch = options.fetch ?? globalThis.fetch;
  const syncFetch: FetchFunction = async (input, init) => {
    // Keep SDK event parsing, authentication, timeout, and caller fetch wrappers.
    // The SDK sees stream:true; only the actual network request is synchronous.
    const payload = object(JSON.parse(String(init?.body)));
    if (!payload) throw new Error("Invalid Hajimi Gemini request body.");
    const declaredTools = new Map<string, JsonObject | boolean>();
    for (const tool of Array.isArray(payload.tools) ? payload.tools : []) {
      const fn = object(object(tool)?.function);
      const name = fn?.name;
      const schema = typeof fn?.parameters === "boolean" ? fn.parameters : object(fn?.parameters);
      if (typeof name !== "string" || !name || schema === undefined || declaredTools.has(name)) {
        throw new Error("Hajimi Gemini requires unique named tools with JSON schemas.");
      }
      declaredTools.set(name, schema);
    }
    const headers = new Headers(init?.headers);
    headers.set("accept", "application/json");
    headers.delete("content-length");
    const response = await fetch(input, { ...init, headers,
      body: JSON.stringify({ ...payload, stream: false }),
    });
    if (!response.ok) return response;
    let sse: string;
    try {
      const value: unknown = await response.json();
      init?.signal?.throwIfAborted();
      sse = hajimiCompletion(value, signatures, declaredTools, originals);
    } catch (error) {
      init?.signal?.throwIfAborted();
      const message = error instanceof SyntaxError
        ? "Hajimi Gemini returned invalid JSON."
        : error instanceof Error ? error.message : "Hajimi Gemini response conversion failed.";
      // Preserve the real HTTP status while surfacing a protocol failure through
      // the adapter's existing error channel, not as a retryable transport error.
      sse = `data: ${JSON.stringify({ error: { message, type: "invalid_response" } })}\n\n`;
    }
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("content-type", "text/event-stream");
    responseHeaders.delete("content-length");
    responseHeaders.delete("content-encoding");
    return new Response(sse, { status: response.status, statusText: response.statusText, headers: responseHeaders });
  };
  return {
    ...options,
    identity: { ...options.identity, userAgent: { custom: "codex_cli_rs" } },
    fetch: syncFetch,
    onPayload: async (payload, selectedModel) => {
      const request = hajimiRequest(payload, context, model, options, accountId, replay.history(model, options.sessionId, context));
      const replacement = await options.onPayload?.(request, selectedModel);
      const actual = hajimiRequest(replacement ?? request, context, model, options, accountId);
      return { ...actual, stream: true };
    },
  };
}

/** Explicit opt-in adapter. Ordinary Completions and native Google stay unchanged. */
export function hajimiGeminiApi(accountId?: string): ProviderStreams {
  const upstream = openAICompletionsApi();
  const replay = new HajimiArgumentReplay(accountId);
  return {
    stream(model, context, options = {}) {
      const signatures = new Map<string, string>();
      const originals = new Map<string, string>();
      return relaySignatures(upstream.stream(model, context, synchronousOptions(model, context, options, signatures, originals, replay, accountId)), signatures,
        message => replay.remember(model, options.sessionId, message, originals));
    },
    streamSimple(model, context, options = {}) {
      const signatures = new Map<string, string>();
      const originals = new Map<string, string>();
      return relaySignatures(upstream.streamSimple(model, context, synchronousOptions(model, context, options, signatures, originals, replay, accountId)), signatures,
        message => replay.remember(model, options.sessionId, message, originals));
    },
  };
}
