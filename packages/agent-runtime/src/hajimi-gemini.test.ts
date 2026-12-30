import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { AssistantMessageEvent, Context, FetchFunction } from "@earendil-works/pi-ai";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";
import { captureAssistantProviderReplay, providerReplayToolCallSignatures } from "./assistant-provider-replay.js";
import { withProviderHeadersFetch } from "./provider-headers.js";

const provider: RuntimeProviderConfig = {
  id: "synthetic-hajimi", name: "Synthetic Hajimi", vendorKey: "custom",
  baseUrl: "https://synthetic.invalid/v1", modelId: "gemini-fixture",
  apiKey: "fixture-only", apiStyle: "hajimi_gemini",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const tools = ["Zulu", "Lookup"].map(name => ({
  name, description: `${name} fixture`, parameters: Type.Object({ query: Type.String() }),
}));
const context: Context = {
  systemPrompt: "Stable system instruction",
  messages: [{ role: "user", content: "Keep SinceStartup and my JSON unchanged.", timestamp: 1 }],
  tools,
};
const signature = "opaque+/signed==";
const toolReply = {
  id: "reply-1", object: "chat.completion", created: 1, model: "gemini-fixture",
  choices: [{ index: 0, finish_reason: "tool_calls", message: {
    role: "assistant", content: null,
    tool_calls: [{ id: "call-1", type: "function", function: {
      name: "Lookup", arguments: '{"query":"line\\n\\\"quoted\\\""}',
    }, extra_content: { google: { thought_signature: signature } } }],
  } }],
  usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240,
    prompt_tokens_details: { cached_tokens: 1000 } },
};
const textReply = {
  id: "reply-2", object: "chat.completion", created: 2, model: "gemini-fixture",
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Done." } }],
  usage: { prompt_tokens: 1300, completion_tokens: 10, total_tokens: 1310 },
};
function setup(config = provider) {
  const model = buildProviderModel(config);
  return { model, models: createProviderModels(config, model) };
}
function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
function body(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body));
}

describe("explicit Hajimi Gemini synchronous protocol", () => {
  it("selects a distinct adapter, sends one complete request, and replays the signed tool result", async () => {
    const { model, models } = setup();
    const sent: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetch: FetchFunction = async (input, init) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers), body: body(init) });
      return json(sent.length === 1 ? toolReply : textReply);
    };
    const firstStream = models.streamSimple(model, context, { fetch, sessionId: "session-one", maxRetries: 0 });
    const events: AssistantMessageEvent[] = [];
    for await (const event of firstStream) events.push(event);
    const first = await firstStream.result();
    expect(sent[0].url).toBe("https://synthetic.invalid/v1/chat/completions");
    expect(sent[0].body).toMatchObject({ stream: false, prompt_cache_key: "session-one", model: "gemini-fixture" });
    expect(sent[0].body.stream_options).toBeUndefined();
    expect(sent[0].headers.get("authorization")).toBe("Bearer fixture-only");
    expect(sent[0].headers.get("user-agent")).toContain("codex_cli_rs");
    expect(sent[0].body.tools).toMatchObject([{ function: { name: "Lookup" } }, { function: { name: "Zulu" } }]);
    expect(first.stopReason).toBe("toolUse");
    expect(first.content).toEqual([{ type: "toolCall", id: "call-1", name: "Lookup",
      arguments: { query: 'line\n"quoted"' }, thoughtSignature: signature }]);
    expect(events.filter(event => event.type === "toolcall_end")).toMatchObject([
      { toolCall: { id: "call-1", thoughtSignature: signature, arguments: { query: 'line\n"quoted"' } } },
    ]);
    expect(first.usage).toMatchObject({ input: 200, cacheRead: 1000, output: 40, totalTokens: 1240 });
    const saved = captureAssistantProviderReplay(first.content);
    expect(providerReplayToolCallSignatures(saved).get("call-1")).toBe(signature);
    const next: Context = { ...context, tools: [...tools].reverse(), messages: [...context.messages, first, {
      role: "toolResult", toolCallId: "call-1", toolName: "Lookup", content: [{ type: "text", text: "found" }],
      isError: false, timestamp: 2,
    }] };
    const final = await models.streamSimple(model, next, { fetch, sessionId: "session-one", maxRetries: 0 }).result();
    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "Done." }]);
    expect(sent).toHaveLength(2);
    expect(sent[1].body.tools).toEqual(sent[0].body.tools);
    expect(sent[1].body.prompt_cache_key).toBe("session-one");
    expect(sent[1].body.messages).toEqual([
      { role: "system", content: "Stable system instruction" },
      { role: "user", content: "Keep SinceStartup and my JSON unchanged." },
      { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function",
        function: { name: "Lookup", arguments: '{"query":"line\\n\\\"quoted\\\""}' },
        extra_content: { google: { thought_signature: signature } } }] },
      { role: "tool", content: "found", tool_call_id: "call-1" },
    ]);
    expect(final.usage.cacheRead).toBe(0);
    expect(final.usage.input).toBe(1300);
  });

  it("retains explicit protocol despite foreign model metadata, without changing old protocols", async () => {
    const catalog = { ...buildProviderModel(provider), source: "generic" as const, api: "google-generative-ai" };
    const { model, models } = setup({ ...provider, vendorKey: undefined, modelConfig: catalog });
    let sent: Record<string, unknown> | undefined;
    await models.streamSimple(model, context, { maxRetries: 0, fetch: async (_input, init) => {
      sent = body(init); return json(textReply);
    } }).result();
    expect(sent?.stream).toBe(false);
    const old = setup({ ...provider, apiStyle: "chat_completions" });
    await old.models.streamSimple(old.model, context, { maxRetries: 0, fetch: async (_input, init) => {
      sent = body(init);
      return new Response('data: {"choices":[{"delta":{"content":"old"},"finish_reason":"stop","index":0}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    } }).result();
    expect(sent?.stream).toBe(true);
  });

  it("keeps different sessions independent and never infers cache usage from smaller later totals", async () => {
    const { model, models } = setup();
    const requests: Record<string, unknown>[] = [];
    const fetch: FetchFunction = async (_input, init) => {
      requests.push(body(init));
      return json({ ...textReply, usage: { prompt_tokens: requests.length === 1 ? 8000 : 2000, completion_tokens: 10 } });
    };
    const first = await models.streamSimple(model, context, { fetch, sessionId: "one", maxRetries: 0 }).result();
    const second = await models.streamSimple(model, context, { fetch, sessionId: "two", maxRetries: 0 }).result();
    expect(requests.map(request => request.prompt_cache_key)).toEqual(["one", "two"]);
    expect(first.usage.cacheRead).toBe(0);
    expect(second.usage).toMatchObject({ input: 2000, cacheRead: 0 });
  });

  it("rejects malformed complete tool arguments before emitting any executable tool call", async () => {
    const { model, models } = setup();
    const malformed = structuredClone(toolReply);
    malformed.choices[0].message.tool_calls[0].function.arguments = '{"query":';
    const stream = models.streamSimple(model, context, { maxRetries: 0, fetch: async () => json(malformed) });
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    expect((await stream.result()).stopReason).toBe("error");
    expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
  });

  it("preserves upstream errors without switching model or retrying inside the adapter", async () => {
    const { model, models } = setup();
    const requests: Record<string, unknown>[] = [];
    const result = await models.streamSimple(model, context, { maxRetries: 0, fetch: async (_input, init) => {
      requests.push(body(init)); return json({ error: { message: "Synthetic account pool unavailable" } }, 503);
    } }).result();
    expect(requests).toHaveLength(1);
    expect(requests[0].model).toBe("gemini-fixture");
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("Synthetic account pool unavailable");
  });

  it("aborts while waiting for the complete response without delivering late tools", async () => {
    const { model, models } = setup();
    const controller = new AbortController();
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const fetch: FetchFunction = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
      started();
    });
    const stream = models.streamSimple(model, context, { fetch, signal: controller.signal, maxRetries: 0 });
    await waiting;
    controller.abort();
    expect((await stream.result()).stopReason).toBe("aborted");
  });

  it.each([
    ["concatenated arguments", { name: "Lookup", arguments: '{"query":"one"}{"query":"two"}' }],
    ["unknown tool name", { name: "tool", arguments: "{}" }],
    ["missing tool name", { name: "", arguments: "{}" }],
    ["non-object arguments", { name: "Lookup", arguments: "[]" }],
  ])("rejects %s without exposing an earlier valid sibling call", async (_label, fn) => {
    const { model, models } = setup();
    const response = structuredClone(toolReply);
    response.choices[0].message.tool_calls.push({
      ...response.choices[0].message.tool_calls[0], id: "call-invalid", function: fn,
    });
    const stream = models.streamSimple(model, context, { maxRetries: 0, fetch: async () => json(response) });
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    expect((await stream.result()).stopReason).toBe("error");
    expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
  });

  it.each([
    ["duplicate call IDs", (reply: typeof toolReply) => {
      reply.choices[0].message.tool_calls.push({ ...reply.choices[0].message.tool_calls[0] });
    }],
    ["missing finish reason", (reply: typeof toolReply) => { reply.choices[0].finish_reason = ""; }],
    ["missing calls", (reply: typeof toolReply) => { reply.choices[0].message.tool_calls = []; }],
    ["missing choice", (reply: typeof toolReply) => { reply.choices = []; }],
  ])("rejects %s before any tool event", async (_label, mutate) => {
    const { model, models } = setup();
    const reply = structuredClone(toolReply);
    mutate(reply);
    const stream = models.streamSimple(model, context, { maxRetries: 0, fetch: async () => json(reply) });
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    expect((await stream.result()).stopReason).toBe("error");
    expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
  });

  it("does not forward signed calls from a different provider or model", async () => {
    const { model, models } = setup();
    const signed = await models.streamSimple(model, context, { maxRetries: 0, fetch: async () => json(toolReply) }).result();
    for (const foreign of [{ ...signed, provider: "other" }, { ...signed, model: "other" }]) {
      let request: Record<string, unknown> | undefined;
      await models.streamSimple(model, { ...context, messages: [...context.messages, foreign, {
        role: "toolResult", toolCallId: "call-1", toolName: "Lookup",
        content: [{ type: "text", text: "found" }], isError: false, timestamp: 2,
      }] }, { maxRetries: 0, fetch: async (_input, init) => { request = body(init); return json(textReply); } }).result();
      expect(JSON.stringify(request?.messages)).not.toContain(signature);
    }
  });

  it("preserves payload hooks and final custom headers while enforcing the explicit wire profile", async () => {
    const headersOverride = { "User-Agent": "caller-agent", "X-Fixture": "header" };
    const { model, models } = setup({ ...provider, headers: headersOverride });
    let payload: Record<string, unknown> | undefined;
    let headers: Headers | undefined;
    const hookStreams: unknown[] = [];
    await models.streamSimple(model, context, {
      maxRetries: 0, sessionId: "uncached", cacheRetention: "none",
      onPayload(value) {
        const request = value as Record<string, unknown>;
        hookStreams.push(request.stream);
        return { ...request, stream: true, stream_options: { include_usage: true }, fixture: "hook" };
      },
      fetch: withProviderHeadersFetch(async (_input, init) => {
        payload = body(init); headers = new Headers(init?.headers); return json(textReply);
      }, headersOverride),
    }).result();
    expect(hookStreams).toEqual([false]);
    expect(payload).toMatchObject({ stream: false, fixture: "hook" });
    expect(payload?.stream_options).toBeUndefined();
    expect(payload?.prompt_cache_key).toBeUndefined();
    expect(headers?.get("user-agent")).toBe("caller-agent");
    expect(headers?.get("x-fixture")).toBe("header");
  });
});
