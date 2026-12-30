import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

type WireMessage = {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
    extra_content?: { google?: { thought_signature?: string } };
  }>;
};
type WireRequest = { stream: boolean; messages: WireMessage[]; prompt_cache_key?: string };

const calls = [
  { id: "read-call", type: "function", function: { name: "Read", arguments: ' {\n "path" : "fi\\u0078ture.txt"\n } ' },
    extra_content: { google: { thought_signature: "opaque-read-signature" } } },
  { id: "bash-call", type: "function", function: { name: "Bash", arguments: ' {\n "command" : "echo \\"fixture\\""\n } ' },
    extra_content: { google: { thought_signature: "opaque-bash-signature" } } },
];

function completion(first: boolean) {
  return {
    id: first ? "tool-response" : "final-response", object: "chat.completion", created: 1, model: "gemini-fixture",
    choices: [{ index: 0, finish_reason: first ? "tool_calls" : "stop", message: first
      ? { role: "assistant", content: "Checking both tools.", tool_calls: calls }
      : { role: "assistant", content: "Both tools completed." } }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  };
}

function historyFromEvents(events: AgentEventEnvelope[]): UiMessage[] {
  const history: UiMessage[] = [];
  for (const { event } of events) {
    if (event.type === "message_end") history.push(event.message);
    if (event.type !== "tool_end") continue;
    const start = events.map(entry => entry.event).find(entry => entry.type === "tool_start" && entry.toolCallId === event.toolCallId);
    if (start?.type !== "tool_start") throw new Error("Missing fixture tool start");
    history.push({
      id: event.toolCallId, role: "tool", content: "", createdAt: new Date().toISOString(),
      toolCallId: event.toolCallId, toolName: start.toolName, toolArgs: start.args,
      toolResult: event.result, toolStatus: event.isError ? "error" : "success", isError: event.isError,
    });
  }
  return history;
}

describe("Hajimi Gemini through the Desktop Agent tool loop", () => {
  it("waits for complete JSON, executes both calls once, and replays signatures after a history rebuild", async () => {
    const requests: WireRequest[] = [];
    const partialSent = deferred();
    const finishResponse = deferred();
    const executed: Array<{ tool: string; args: unknown; responseComplete: boolean }> = [];
    const events: AgentEventEnvelope[] = [];
    const runtimes: DesktopAgentRuntime[] = [];
    let responseComplete = false;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/json" });
      const first = requests.length === 1;
      const payload = JSON.stringify(completion(first));
      if (first) {
        // Include the complete tool objects, but withhold the JSON envelope end.
        response.write(payload.slice(0, -1), () => partialSent.resolve());
        await finishResponse.promise;
        responseComplete = true;
        response.end(payload.slice(-1));
      } else {
        response.end(payload);
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    const provider: RuntimeProviderConfig = {
      id: "synthetic-hajimi-flow", name: "Synthetic Hajimi", vendorKey: "custom",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "gemini-fixture", apiKey: "fixture-only",
      apiStyle: "hajimi_gemini", supportsReasoning: false, supportedThinkingLevels: ["off"],
    };
    const createRuntime = (history: UiMessage[] = []) => {
      const runtime = new DesktopAgentRuntime({
        sessionId: "hajimi-flow-session", mode: "agent", provider, thinkingLevel: "off", history,
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        host: {
          async call<T>(method: string, params?: unknown): Promise<T> {
            if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false } as T;
            if (method === "project.instructions.resolve") return { entries: [] } as T;
            if (method === "session.appendMessage") return undefined as T;
            if (method === "tools.execute") {
              const invocation = params as { toolName: string; args: unknown };
              executed.push({ tool: invocation.toolName, args: invocation.args, responseComplete });
              return { ok: true, content: `${invocation.toolName} fixture result` } as T;
            }
            throw new Error(`Unexpected fixture host method: ${method}`);
          },
        },
        onEvent: event => events.push(event),
      });
      runtimes.push(runtime);
      return runtime;
    };
    const directory = await mkdtemp(join(tmpdir(), "hajimi-flow-"));
    let pending: ReturnType<DesktopAgentRuntime["prompt"]> | undefined;
    try {
      const live = createRuntime();
      pending = live.prompt("Read the fixture and echo its name.");
      await partialSent.promise;
      expect(executed).toEqual([]);
      expect(events.filter(({ event }) => event.type === "tool_start")).toEqual([]);
      finishResponse.resolve();
      await pending;
      expect(events.filter(({ event }) => event.type === "error")).toEqual([]);
      expect(executed).toMatchObject([
        { tool: "Read", args: { path: "fixture.txt" }, responseComplete: true },
        { tool: "Bash", args: { command: 'echo "fixture"' }, responseComplete: true },
      ]);
      expect(executed).toHaveLength(2);
      expect(requests).toHaveLength(2);
      expect(requests.every(request => request.stream === false)).toBe(true);
      const signed = requests[1].messages.find(message => message.tool_calls)?.tool_calls;
      expect(signed).toEqual(calls);
      expect(requests[1].messages.filter(message => message.role === "tool").map(message => message.tool_call_id))
        .toEqual(["read-call", "bash-call"]);
      expect(events.some(({ event }) => event.type === "message_end" && event.message.content === "Both tools completed.")).toBe(true);

      const file = join(directory, "history.json");
      await writeFile(file, JSON.stringify(historyFromEvents(events)), { flag: "wx" });
      await live.dispose();
      const history = JSON.parse(await readFile(file, "utf8")) as UiMessage[];
      await createRuntime(history).prompt("Continue with the same history.");
      expect(requests).toHaveLength(3);
      // Adapter rebuild has no raw-string cache; persisted IDs/signatures survive.
      const rebuiltCalls = requests[2].messages.find(message => message.tool_calls)?.tool_calls;
      expect(rebuiltCalls?.map(call => call.function.arguments)).toEqual([
        '{"path":"fixture.txt"}', '{"command":"echo \\"fixture\\""}',
      ]);
      expect(rebuiltCalls?.map(({ id, extra_content }) => ({ id, extra_content })))
        .toEqual(calls.map(({ id, extra_content }) => ({ id, extra_content })));
      expect(requests[2].messages.filter(message => message.role === "tool")).toHaveLength(2);
      expect(requests[2].prompt_cache_key).toBe(requests[1].prompt_cache_key);
      expect(executed).toHaveLength(2);
    } finally {
      finishResponse.resolve();
      await Promise.all(runtimes.map(runtime => runtime.abort()));
      await pending;
      await Promise.all(runtimes.map(runtime => runtime.dispose()));
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
});
