import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { AssistantMessageEvent, Context, FetchFunction } from "@earendil-works/pi-ai";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";

const provider: RuntimeProviderConfig = {
  id: "reference-account", name: "Reference fixture", vendorKey: "custom",
  baseUrl: "https://reference.invalid/v1", modelId: "gemini-reference",
  apiKey: "fixture-key", apiStyle: "hajimi_gemini",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const context: Context = {
  systemPrompt: "Keep the original instruction.",
  messages: [{ role: "user", content: "SinceStartup: 123; keep this text.", timestamp: 1 }],
  tools: [{ name: "Lookup", description: "Lookup fixture", parameters: Type.Object({ query: Type.String() }) }],
};
const signature = "opaque+/reference-signature==";
const rawArguments = ' {\n  "query" : "line\\n\\\"quoted\\\" \\u0041"\n } ';
const call = {
  id: "signed-original-id", type: "function", function: { name: "Lookup", arguments: rawArguments },
  extra_content: { google: { thought_signature: signature } },
};
function completion(usage: Record<string, unknown> | undefined = { prompt_tokens: 1200, completion_tokens: 40 }, calls?: unknown[]) {
  return {
    id: "reference-reply", object: "chat.completion", created: 1, model: "gemini-reference",
    choices: [{ index: 0, finish_reason: calls ? "tool_calls" : "stop", message: {
      role: "assistant", content: calls ? null : "Complete.", ...(calls ? { tool_calls: calls } : {}),
    } }],
    ...(usage === undefined ? {} : { usage }),
  };
}
function json(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
}
function setup(config = provider) {
  const model = buildProviderModel(config);
  return { model, models: createProviderModels(config, model) };
}
async function eventsAndResult(response: unknown) {
  const { model, models } = setup();
  const stream = models.streamSimple(model, context, { maxRetries: 0, fetch: async () => json(response) });
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

describe("MagPie reference measured usage through fake fetch", () => {
  it.each([
    ["num_cached_tokens", { num_cached_tokens: 1000 }, { input: 200, cacheRead: 1000 }],
    ["nested zero with positive alias", { prompt_tokens_details: { cached_tokens: 0 }, cached_tokens: 1000 }, { input: 200, cacheRead: 1000 }],
    ["first positive alias", { prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 900, cached_tokens: 1000, num_cached_tokens: 1100 }, { input: 300, cacheRead: 900 }],
    ["first positive nested count", { prompt_tokens_details: { cached_tokens: 800 }, num_cached_tokens: 1000 }, { input: 400, cacheRead: 800 }],
    ["explicit all-zero aliases", { prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 0, cached_tokens: 0, num_cached_tokens: 0 }, { input: 1200, cacheRead: 0 }],
    ["missing cache evidence", {}, { input: 1200, cacheRead: 0 }],
  ])("normalizes %s without changing inclusive Chat totals", async (_label, fields, expected) => {
    const { result } = await eventsAndResult(completion({ prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240, ...fields }));
    expect(result.stopReason).toBe("stop");
    expect(result.usage).toMatchObject({ ...expected, output: 40, cacheWrite: 0, totalTokens: 1240 });
  });

  it("uses choice.usage only when root usage is absent", async () => {
    const response = completion();
    const choiceUsage = { prompt_tokens: 1200, completion_tokens: 40, num_cached_tokens: 1000, reasoning_tokens: 25 };
    const withoutRoot = { ...response, usage: undefined, choices: [{ ...response.choices[0], usage: choiceUsage }] };
    expect((await eventsAndResult(withoutRoot)).result.usage).toMatchObject({
      input: 200, cacheRead: 1000, output: 40, reasoning: 25, totalTokens: 1240,
    });
    expect((await eventsAndResult({ ...withoutRoot, usage: { prompt_tokens: 10, completion_tokens: 2 } })).result.usage)
      .toMatchObject({ input: 10, cacheRead: 0, output: 2, reasoning: 0, totalTokens: 12 });
  });

  it("retains cache writes, top-level reasoning, and model-price provenance without double-counting", async () => {
    const model = { ...buildProviderModel(provider), cost: { input: 1, output: 2, cacheRead: 0.2, cacheWrite: 1.25 } };
    const models = createProviderModels(provider, model);
    const result = await models.streamSimple(model, context, { maxRetries: 0, fetch: async () => json(completion({
      prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240, num_cached_tokens: 1000,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 100 }, reasoning_tokens: 25,
    })) }).result();
    expect(result.usage).toMatchObject({ input: 100, cacheRead: 1000, cacheWrite: 100, output: 40, reasoning: 25, totalTokens: 1240 });
    expect(result.usage.cost.input).toBeCloseTo(0.0001, 10);
    expect(result.usage.cost.output).toBeCloseTo(0.00008, 10);
    expect(result.usage.cost.cacheRead).toBeCloseTo(0.0002, 10);
    expect(result.usage.cost.cacheWrite).toBeCloseTo(0.000125, 10);
    expect(result.usage.cost.total).toBeCloseTo(0.000505, 10);
  });

  it.each([
    ["negative prompt", { prompt_tokens: -1 }],
    ["fractional alias", { cached_tokens: 1.5 }],
    ["string alias", { num_cached_tokens: "1000" }],
    ["invalid unused alias", { prompt_tokens_details: { cached_tokens: 1000 }, num_cached_tokens: -1 }],
    ["cache exceeds inclusive prompt", { num_cached_tokens: 1201 }],
    ["writes exceed inclusive prompt", { prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 201 } }],
    ["reasoning exceeds inclusive output", { reasoning_tokens: 41 }],
  ])("rejects %s before exposing any tool event", async (_label, fields) => {
    const { result, events } = await eventsAndResult(completion({ prompt_tokens: 1200, completion_tokens: 40, ...fields }, [call]));
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/usage|token/i);
    expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
  });
});

describe("MagPie reference canonical request envelope", () => {
  it("sends byte-identical tool schemas after deep key sorting and Gemini type normalization", async () => {
    const schemas = [
      { type: "OBJECT", properties: {
        query: { description: "query", type: "STRING" },
        modes: { type: "ARRAY", items: { enum: ["beta", "alpha"], type: "STRING" } },
      }, required: ["query", "modes"], default: { type: "STRING", modes: ["beta", "alpha"] } },
      { default: { modes: ["beta", "alpha"], type: "STRING" }, required: ["query", "modes"], properties: {
        modes: { items: { type: "STRING", enum: ["beta", "alpha"] }, type: "ARRAY" },
        query: { type: "STRING", description: "query" },
      }, type: "OBJECT" },
    ];
    const before = JSON.stringify(schemas);
    const { model, models } = setup();
    const wires: string[] = [];
    const fetch: FetchFunction = async (_input, init) => { wires.push(String(init?.body)); return json(completion()); };
    for (const parameters of schemas) {
      await models.streamSimple(model, { ...context, tools: [{ name: "Lookup", description: "Lookup fixture", parameters }] },
        { fetch, sessionId: "canonical-session", maxRetries: 0 }).result();
    }
    expect(wires[1]).toBe(wires[0]);
    const body = JSON.parse(wires[0]);
    expect(Object.keys(body).slice(0, 3)).toEqual(["model", "tools", "messages"]);
    expect(body.tools[0].function.parameters).toEqual({
      default: { modes: ["beta", "alpha"], type: "STRING" }, properties: {
        modes: { items: { enum: ["beta", "alpha"], type: "string" }, type: "array" },
        query: { description: "query", type: "string" },
      }, required: ["query", "modes"], type: "object",
    });
    expect(body.messages).toEqual([
      { role: "system", content: "Keep the original instruction." },
      { role: "user", content: "SinceStartup: 123; keep this text." },
    ]);
    expect(JSON.stringify(schemas)).toBe(before);
  });

  it("retains schema array order and chronological dynamic-head text", async () => {
    const { model, models } = setup();
    const wires: string[] = [];
    for (const values of [["beta", "alpha"], ["alpha", "beta"]]) {
      await models.streamSimple(model, context, { sessionId: "array-session", maxRetries: 0,
        onPayload(value) {
          const payload = value as { messages: unknown[]; tools: unknown[] };
          return { ...payload, tools: [{ type: "function", function: { name: "Lookup", parameters: {
            type: "OBJECT", properties: { query: { type: "STRING", enum: values } }, required: ["query"],
          } } }], messages: [...payload.messages, { role: "developer", content: "SinceStartup: 456; do not move me." }] };
        },
        fetch: async (_input, init) => { wires.push(String(init?.body)); return json(completion()); },
      }).result();
    }
    expect(wires[0]).not.toBe(wires[1]);
    expect(JSON.parse(wires[0]).messages).toEqual([
      { role: "system", content: "Keep the original instruction." },
      { role: "user", content: "SinceStartup: 123; keep this text." },
      { role: "user", content: "SinceStartup: 456; do not move me." },
    ]);
    expect(JSON.parse(wires[0]).tools[0].function.parameters.properties.query.enum).toEqual(["beta", "alpha"]);
  });
});

describe("MagPie reference account-scoped sticky user", () => {
  it("keeps a bounded hashed user stable across turns and credential refresh, isolating accounts/models/sessions/routes", async () => {
    async function send(config: RuntimeProviderConfig, sessionId: string, messages = context.messages) {
      const { model, models } = setup(config);
      let wire: Record<string, unknown> = {};
      let headers = new Headers();
      await models.streamSimple(model, { ...context, messages }, { sessionId, maxRetries: 0,
        fetch: async (_input, init) => { wire = JSON.parse(String(init?.body)); headers = new Headers(init?.headers); return json(completion()); },
      }).result();
      return { user: wire.user, key: wire.prompt_cache_key, affinity: headers.get("x-session-affinity"), auth: headers.get("authorization") };
    }
    const first = await send(provider, "sticky-session");
    expect(typeof first.user).toBe("string");
    expect(first.user).toMatch(/^[a-f0-9]{64}$/);
    expect(first).toMatchObject({ key: "sticky-session", affinity: "sticky-session", auth: "Bearer fixture-key" });
    expect((await send(provider, "sticky-session", [...context.messages, { role: "user", content: "Another turn", timestamp: 2 }])).user).toBe(first.user);
    expect((await send({ ...provider, apiKey: "refreshed-fixture-key" }, "sticky-session")).user).toBe(first.user);
    for (const [config, session] of [
      [{ ...provider, id: "other-selected-account", apiKey: "other-fixture-key" }, "sticky-session"],
      [{ ...provider, modelId: "other-gemini" }, "sticky-session"],
      [{ ...provider, baseUrl: "https://other-reference.invalid/v1" }, "sticky-session"],
      [provider, "other-session"],
    ] as const) {
      expect((await send(config, session)).user).not.toBe(first.user);
    }
  });

  it("retains sticky user even with prompt caching disabled", async () => {
    const { model, models } = setup();
    const wires: Record<string, unknown>[] = [];
    for (const cacheRetention of ["short", "none"] as const) {
      await models.streamSimple(model, context, { sessionId: "uncached-session", cacheRetention, maxRetries: 0,
        fetch: async (_input, init) => { wires.push(JSON.parse(String(init?.body))); return json(completion()); },
      }).result();
    }
    expect(typeof wires[0].user).toBe("string");
    expect(wires[0].user).toMatch(/^[a-f0-9]{64}$/);
    expect(wires[1].user).toBe(wires[0].user);
    expect(wires[1].prompt_cache_key).toBeUndefined();
  });
});

describe("MagPie reference all-sibling schema validation", () => {
  it.each([
    ["missing required property", "{}"],
    ["string type violation", '{"query":42}'],
    ["nested object instead of string", '{"query":{"text":"not a string"}}'],
  ])("rejects %s without emitting an earlier valid signed sibling", async (_label, argumentsString) => {
    const { result, events } = await eventsAndResult(completion(undefined, [call, {
      ...call, id: "invalid-sibling", function: { name: "Lookup", arguments: argumentsString },
    }]));
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/schema|structure/i);
    expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
  });

  it("checks nested arrays, required properties, enums and additionalProperties without coercion", async () => {
    const { model, models } = setup();
    const parameters = Type.Object({ rows: Type.Array(Type.Object({ state: Type.Literal("ready") }, { additionalProperties: false })) }, { additionalProperties: false });
    for (const argumentsString of ['{"rows":[{"state":"ready"}]}', '{"rows":[{"state":"other"}]}', '{"rows":[{}]}', '{"rows":[{"state":"ready","extra":1}]}']) {
      const stream = models.streamSimple(model, { ...context, tools: [{ name: "Lookup", description: "Nested fixture", parameters }] },
        { maxRetries: 0, fetch: async () => json(completion(undefined, [{ ...call, function: { name: "Lookup", arguments: argumentsString } }])) });
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) events.push(event);
      const result = await stream.result();
      expect(result.stopReason).toBe(argumentsString === '{"rows":[{"state":"ready"}]}' ? "toolUse" : "error");
      if (result.stopReason === "error") expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
    }
  });

  it("validates the actual normalized wire schema after caller payload hooks", async () => {
    const { model, models } = setup();
    for (const argumentsString of ['{"query":"allowed"}', '{"query":"other"}', '{"query":42}']) {
      const stream = models.streamSimple(model, context, { maxRetries: 0,
        onPayload(value) {
          return { ...(value as Record<string, unknown>), tools: [{ type: "function", function: {
            name: "Lookup", parameters: { type: "OBJECT", properties: { query: { type: "STRING", enum: ["allowed"] } }, required: ["query"] },
          } }] };
        },
        fetch: async () => json(completion(undefined, [{ ...call, function: { name: "Lookup", arguments: argumentsString } }])),
      });
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) events.push(event);
      const result = await stream.result();
      expect(result.stopReason).toBe(argumentsString === '{"query":"allowed"}' ? "toolUse" : "error");
      if (result.stopReason === "error") expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
    }
  });

  it("treats format as an annotation like the reference without dropping a property named format", async () => {
    const { model, models } = setup();
    const parameters = Type.Object({ query: Type.String({ format: "email" }), format: Type.Literal("literal") });
    const result = await models.streamSimple(model, { ...context, tools: [{ name: "Lookup", description: "Format fixture", parameters }] }, {
      maxRetries: 0, fetch: async () => json(completion(undefined, [{ ...call, function: { name: "Lookup", arguments: '{"query":"not an email","format":"literal"}' } }])),
    }).result();
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toMatchObject([{ type: "toolCall", arguments: { query: "not an email", format: "literal" } }]);
  });

  it("rejects ambiguous duplicate tool declarations before making a request", async () => {
    const { model, models } = setup();
    let requests = 0;
    const result = await models.streamSimple(model, context, {
      maxRetries: 0,
      onPayload(value) {
        const request = value as { tools: unknown[] };
        return { ...request, tools: [...request.tools, ...request.tools] };
      },
      fetch: async () => { requests++; return json(completion(undefined, [call])); },
    }).result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toMatch(/duplicate|unique/i);
    expect(requests).toBe(0);
  });

  it("rejects an invalid sibling signature before any executable tool event", async () => {
    const { result, events } = await eventsAndResult(completion(undefined, [call, {
      ...call, id: "invalid-signature", extra_content: { google: { thought_signature: 42 } },
    }]));
    expect(result.stopReason).toBe("error");
    expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
  });
});

describe("MagPie reference exact argument-string continuation", () => {
  it("replays the upstream whitespace and escapes with the original signed ID on the next tool-result request", async () => {
    const { model, models } = setup();
    const requests: Array<{ messages: Array<{ tool_calls?: typeof call[]; tool_call_id?: string }> }> = [];
    const fetch: FetchFunction = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return json(completion(undefined, requests.length === 1 ? [call] : undefined));
    };
    const first = await models.streamSimple(model, context, { fetch, sessionId: "raw-session", maxRetries: 0 }).result();
    expect(first.stopReason).toBe("toolUse");
    expect(first.content).toEqual([{ type: "toolCall", id: "signed-original-id", name: "Lookup",
      arguments: { query: 'line\n"quoted" A' }, thoughtSignature: signature }]);
    const next: Context = { ...context, messages: [...context.messages, first, {
      role: "toolResult", toolCallId: call.id, toolName: "Lookup", content: [{ type: "text", text: "found" }], isError: false, timestamp: 2,
    }] };
    const final = await models.streamSimple(model, next, { fetch, sessionId: "raw-session", maxRetries: 0 }).result();
    expect(final.stopReason).toBe("stop");
    expect(final.content).toEqual([{ type: "text", text: "Complete." }]);
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.find(message => message.tool_calls)?.tool_calls).toEqual([call]);
    expect(requests[1].messages.at(-1)?.tool_call_id).toBe(call.id);

    // No persisted contract is added: a new adapter can replay only the parsed JSON,
    // while the existing persisted signature/ID path remains intact.
    const rebuilt = setup();
    await rebuilt.models.streamSimple(rebuilt.model, next, { fetch, sessionId: "raw-session", maxRetries: 0 }).result();
    const restored = requests[2].messages.find(message => message.tool_calls)?.tool_calls?.[0];
    expect(restored?.id).toBe(call.id);
    expect(restored?.extra_content).toEqual(call.extra_content);
    expect(restored?.function.arguments).toBe('{"query":"line\\n\\\"quoted\\\" A"}');
  });

  it("does not reuse originals for edited or stale history, another session, or a caller's argument replacement", async () => {
    const { model, models } = setup();
    const requests: Array<{ messages: Array<{ tool_calls?: typeof call[] }> }> = [];
    const fetch: FetchFunction = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return json(completion(undefined, requests.length === 1 ? [call] : undefined));
    };
    const first = await models.streamSimple(model, context, { fetch, sessionId: "guard-session", maxRetries: 0 }).result();
    const edited = structuredClone(first);
    const tool = edited.content.find(part => part.type === "toolCall");
    if (!tool || tool.type !== "toolCall") throw new Error("Missing fixture tool call");
    tool.arguments = { query: "edited" };
    const stale = { ...first, timestamp: first.timestamp + 1 };
    const canonical = '{"query":"line\\n\\\"quoted\\\" A"}';
    for (const [message, sessionId, expected] of [
      [edited, "guard-session", '{"query":"edited"}'],
      [stale, "guard-session", canonical],
      [first, "another-session", canonical],
    ] as const) {
      await models.streamSimple(model, { ...context, messages: [...context.messages, message, {
        role: "toolResult", toolCallId: call.id, toolName: "Lookup", content: [{ type: "text", text: "found" }], isError: false, timestamp: 2,
      }] }, { fetch, sessionId, maxRetries: 0 }).result();
      const replayed = requests.at(-1)?.messages.find(entry => entry.tool_calls)?.tool_calls?.[0];
      expect(replayed?.function.arguments).toBe(expected);
      expect(replayed?.id).toBe(call.id);
      expect(replayed?.extra_content).toEqual(call.extra_content);
    }
    const callerArguments = ' { "query" : "line\\n\\\"quoted\\\" A" } ';
    await models.streamSimple(model, { ...context, messages: [...context.messages, first] }, {
      fetch, sessionId: "guard-session", maxRetries: 0,
      onPayload(value) {
        const request = value as { messages: Array<{ tool_calls?: typeof call[] }> };
        return { ...request, messages: request.messages.map(message => ({ ...message, ...(message.tool_calls ? {
          tool_calls: message.tool_calls.map(toolCall => ({ ...toolCall, function: { ...toolCall.function, arguments: callerArguments } })),
        } : {}) })) };
      },
    }).result();
    expect(requests.at(-1)?.messages.find(message => message.tool_calls)?.tool_calls?.[0].function.arguments).toBe(callerArguments);
  });

  it("evicts the oldest originals beyond 512 retained calls without changing signed IDs", async () => {
    const { model, models } = setup();
    const batch = Array.from({ length: 513 }, (_, index) => ({ ...call, id: `bounded-${index}`,
      function: { name: "Lookup", arguments: ' { "query" : "bounded" } ' },
    }));
    const requests: Array<{ messages: Array<{ tool_calls?: typeof call[] }> }> = [];
    const fetch: FetchFunction = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return json(completion(undefined, requests.length === 1 ? batch : undefined));
    };
    const first = await models.streamSimple(model, context, { fetch, sessionId: "bound-session", maxRetries: 0 }).result();
    expect(first.stopReason).toBe("toolUse");
    await models.streamSimple(model, { ...context, messages: [...context.messages, first, ...batch.map(toolCall => ({
      role: "toolResult" as const, toolCallId: toolCall.id, toolName: "Lookup", content: [{ type: "text" as const, text: "found" }], isError: false, timestamp: 2,
    }))] }, { fetch, sessionId: "bound-session", maxRetries: 0 }).result();
    const replayed = requests[1].messages.find(message => message.tool_calls)?.tool_calls;
    expect(replayed?.[0]).toEqual({ ...batch[0], function: { name: "Lookup", arguments: '{"query":"bounded"}' } });
    expect(replayed?.at(-1)).toEqual(batch.at(-1));
  });

  it("bounds retained raw-string bytes to 2 MiB and degrades to parsed JSON", async () => {
    const { model, models } = setup();
    const value = "x".repeat(1_100_000);
    const argumentsString = ` ${JSON.stringify({ query: value })} `;
    const batch = ["bytes-first", "bytes-last"].map(id => ({ ...call, id, function: { name: "Lookup", arguments: argumentsString } }));
    const requests: Array<{ messages: Array<{ tool_calls?: typeof call[] }> }> = [];
    const fetch: FetchFunction = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return json(completion(undefined, requests.length === 1 ? batch : undefined));
    };
    const first = await models.streamSimple(model, context, { fetch, sessionId: "byte-session", maxRetries: 0 }).result();
    expect(first.stopReason).toBe("toolUse");
    await models.streamSimple(model, { ...context, messages: [...context.messages, first, ...batch.map(toolCall => ({
      role: "toolResult" as const, toolCallId: toolCall.id, toolName: "Lookup", content: [{ type: "text" as const, text: "found" }], isError: false, timestamp: 2,
    }))] }, { fetch, sessionId: "byte-session", maxRetries: 0 }).result();
    const replayed = requests[1].messages.find(message => message.tool_calls)?.tool_calls;
    expect(replayed?.[0].function.arguments).toBe(JSON.stringify({ query: value }));
    expect(replayed?.[1].function.arguments).toBe(argumentsString);
  });
});
