// Actual Runtime delegates and Host stdio, using a local model and isolated data.
// --64-delegates exercises a 384-file-call wave; the default retains the 10-delegate soak.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { resolveHostBinary } from "./e2e/host.mjs";
import { createSession, configureSession, beginTurn, endTurn } from "./e2e/session.mjs";

const stress = process.argv.includes("--64-delegates");
const PRODUCERS = stress ? 64 : 10;
const WAVES = stress ? 3 : 20;
const CALLS_PER_WAVE = 6;
const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-delegate-fanout-"));
const workspace = join(scratch, "workspace");
await mkdir(workspace);
await writeFile(join(workspace, "fixture.txt"), "fanout-marker\nsecond line\n");
const ids = [];
const waves = new Map();
const failures = [];
const callIds = new Set();
const counts = { Read: 0, Glob: 0, Grep: 0 };
let parentStage = 0;
let serverError;
let waitResult;
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const child = JSON.stringify(body.messages[0] ?? {}).includes("fanout-child-marker");
    const producer = child ? /producer:(\d+)/.exec(JSON.stringify(body.messages.filter(row => row.role === "user")))?.[1] : undefined;
    if (child) assert.notEqual(producer, undefined, "missing producer identity");
    let calls = [];
    if (child) {
      const wave = waves.get(producer) ?? 0;
      if (wave < WAVES) {
        waves.set(producer, wave + 1);
        calls = Array.from({ length: CALLS_PER_WAVE }, (_, index) => {
          const name = ["Read", "Glob", "Grep"][index % 3];
          const args = name === "Read" ? { path: "fixture.txt", offset: 0, limit: 1 }
            : name === "Glob" ? { pattern: "*.txt" }
              : { path: "fixture.txt", pattern: "fanout-marker" };
          // Equal provider IDs across siblings must remain isolated at the Host.
          return { id: `wave-${wave}-call-${index}`, name, args };
        });
      }
    } else if (parentStage++ === 0) {
      calls = Array.from({ length: PRODUCERS }, (_, index) => ({
        id: `task-${index}`, name: "Task", args: { agent: "reader", task: `Read independent fixtures; producer:${index}` },
      }));
    } else if (parentStage === 2) {
      assert.equal(ids.length, PRODUCERS, "all requested delegates must start");
      calls = [{ id: "wait", name: "TaskWait", args: { delegationIds: ids, timeoutSeconds: 120 } }];
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: "fanout", object: "chat.completion.chunk", created: 1, model: body.model };
    const delta = calls.length ? {
      role: "assistant", tool_calls: calls.map(({ id, name, args }, index) => ({
        index, id, type: "function", function: { name, arguments: JSON.stringify(args) },
      })),
    } : { role: "assistant", content: child ? `producer-${producer}-done` : "fanout-done" };
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  } catch (error) {
    serverError = error;
    if (!res.headersSent) res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const host = new HostProcess({ binaryPath: resolveHostBinary(), dataDir: join(scratch, "data"), onStderr: () => {} });
let runtime, turnId;
try {
  await host.handshake();
  const session = await createSession(host, workspace, `${PRODUCERS}-delegate file fan-out`);
  await configureSession(host, session, "agent", "auto");
  turnId = await beginTurn(host, session.id);
  const { effective: commandShell } = await host.call("commandShells.list");
  const call = host.call.bind(host);
  host.call = async (method, args, timeout) => {
    const result = await call(method, args, timeout);
    if (method === "tools.execute") {
      assert.equal(callIds.has(args.toolCallId), false, "sibling Host IDs must be unique");
      callIds.add(args.toolCallId);
      counts[args.toolName]++;
      if (!result.ok) failures.push({ tool: args.toolName, result });
      const text = JSON.stringify(result.content);
      assert.match(text, args.toolName === "Glob" ? /fixture\.txt/ : /fanout-marker/);
    }
    return result;
  };
  runtime = new DesktopAgentRuntime({
    host, sessionId: session.id, turnId, mode: "agent", projectPath: workspace,
    ...(stress ? { maxSubagentConcurrency: PRODUCERS } : {}),
    scratchDir: join(scratch, "scratch"), commandShell, thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      authKind: "none", apiKey: "", apiStyle: "chat_completions", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    subagents: [{ name: "reader", description: "Read the fixture.", tools: ["Read", "Glob", "Grep"], source: "builtin", prompt: "fanout-child-marker" }],
    onEvent: ({ event }) => {
      if (event.type === "tool_end") {
        if (event.toolCallId.startsWith("task-")) {
          if (event.result.details?.delegationId) ids.push(event.result.details.delegationId);
          else failures.push(event.result);
        }
        if (event.toolCallId === "wait") waitResult = event.result;
        if (event.isError) failures.push(event.result);
      } else if (event.type === "error") failures.push(event.error);
    },
  });
  let timer;
  try {
    await Promise.race([
      runtime.prompt(`Dispatch ${PRODUCERS} readers and wait for their independent results.`, "fanout-user", turnId),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("fan-out exceeded 180 seconds")), 180_000); }),
    ]);
  } finally { clearTimeout(timer); }
  if (serverError) throw serverError;
  assert.equal(failures.length, 0, `first error: ${JSON.stringify(failures[0])?.slice(0, 800)}`);
  assert.equal(waves.size, PRODUCERS);
  assert.ok([...waves.values()].every(value => value === WAVES));
  const perTool = PRODUCERS * WAVES * 2;
  assert.deepEqual(counts, { Read: perTool, Glob: perTool, Grep: perTool });
  assert.equal(callIds.size, PRODUCERS * WAVES * CALLS_PER_WAVE);
  for (let index = 0; index < PRODUCERS; index++) assert.match(JSON.stringify(waitResult), new RegExp(`producer-${index}-done`));
  const budget = (await host.call("app.health")).toolBudget;
  for (const key of ["active", "queued", "reads", "mutations"]) assert.equal(budget[key], 0, `${key} must drain`);
  await endTurn(host, turnId);
  turnId = undefined;
  console.log(`PASS fan-out: ${PRODUCERS} delegates, ${callIds.size} real Read/Glob/Grep calls, distinct Host IDs, all reports delivered, budget drained`);
} finally {
  await runtime?.dispose();
  if (turnId) await endTurn(host, turnId, "error");
  await host.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
