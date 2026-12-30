// Local provider -> production Runtime/pi -> real delegate loop -> real Host.
// Independent reads proceed while a writable delegate is running. TaskWait
// explicitly joins its final output. Python RED/GREEN and py_compile use Bash.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { createSession, configureSession, beginTurn, endTurn } from "./e2e/session.mjs";

const DELEGATE_MARKER = "delegate-marker";
const WRITTEN_MARKER = "written-by-delegate-marker";
const scratch = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-task-read-"));
const workspace = join(scratch, "workspace");
await mkdir(workspace);
await writeFile(join(workspace, "target.txt"), "original-marker\n");
await writeFile(join(workspace, "fixture.py"), "def answer():\n    return 0\n");
await writeFile(join(workspace, "test_fixture.py"), "import unittest\nfrom fixture import answer\n\nclass FixtureTest(unittest.TestCase):\n    def test_answer(self):\n        self.assertEqual(answer(), 42)\n");
const requests = [];
const events = [];
const dispatch = [];
const toolResults = new Map();
const commandResults = [];
let releaseChild;
const childGate = new Promise(resolve => { releaseChild = resolve; });
let childStage = 0;
let parentStage = 0;
let delegationId;
let fixtureError;
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const isDelegate = JSON.stringify(body.messages[0] ?? {}).includes(DELEGATE_MARKER);
    // No child file work may start until the parent has received all independent
    // reads. The old lifecycle wait deadlocks here and hits the bounded deadline.
    if (isDelegate && childStage === 0) await childGate;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = (value, finish = null) => res.write(`data: ${JSON.stringify({
      id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 1,
      model: body.model, choices: [{ index: 0, delta: value, finish_reason: finish }],
    })}\n\n`);
    const emitCalls = calls => {
      delta({ role: "assistant", tool_calls: calls.map((call, index) => ({
        index, id: call.id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })) });
      delta({}, "tool_calls");
    };
    if (isDelegate) {
      assert.ok(body.tools.some(tool => tool.function.name === "Bash"), "delegate lacks its required Bash tool");
      const calls = [
        { id: "red", name: "Bash", arguments: { command: "python -m unittest -v test_fixture.py" } },
        { id: "fix", name: "Write", arguments: { path: "fixture.py", content: "def answer():\n    return 42\n" } },
        { id: "green", name: "Bash", arguments: { command: "python -m unittest -v test_fixture.py" } },
        { id: "compile", name: "Bash", arguments: { command: "python -m py_compile fixture.py" } },
        { id: "write", name: "Write", arguments: { path: "target.txt", content: `${WRITTEN_MARKER}\n` } },
      ];
      const next = calls[childStage++];
      if (next) emitCalls([next]);
      else { delta({ role: "assistant", content: "delegate-done" }); delta({}, "stop"); }
    } else if (parentStage++ === 0) {
      emitCalls([
        { id: "task", name: "Task", arguments: { agent: "editor", task: "Run Python tests RED, fix fixture.py, run GREEN and py_compile, then rewrite target.txt.", requiredTools: ["Bash"] } },
        { id: "read", name: "Read", arguments: { path: "target.txt" } },
        { id: "glob", name: "Glob", arguments: { pattern: "*.txt" } },
        { id: "grep", name: "Grep", arguments: { path: "target.txt", pattern: "original-marker" } },
        { id: "code-read", name: "codemode", arguments: { code: "const result = await tools.Read({path: 'target.txt'}); return result;" } },
      ]);
    } else if (parentStage === 2) {
      for (const id of ["read", "glob", "grep", "code-read"]) {
        const event = events.find(event => event.type === "tool_end" && event.toolCallId === id);
        assert.ok(event && !event.isError, `independent ${id} failed or stalled`);
      }
      assert.match(JSON.stringify(toolResults.get("read")), /original-marker/);
      assert.equal(childStage, 0, "child unexpectedly completed before independent reads");
      releaseChild();
      emitCalls([{ id: "wait", name: "TaskWait", arguments: { delegationIds: [delegationId], timeoutSeconds: 60 } }]);
    } else if (parentStage === 3) {
      emitCalls([{ id: "final-read", name: "Read", arguments: { path: "target.txt" } }]);
    } else {
      delta({ role: "assistant", content: "parent-done" });
      delta({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  } catch (error) {
    fixtureError = error;
    releaseChild();
    if (!res.headersSent) res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const host = new Host(resolveHostBinary(), join(scratch, "data"));
let runtime, turnId;
try {
  await host.start(PROTOCOL_VERSION);
  const session = await createSession(host, workspace, "Task and independent reads");
  await configureSession(host, session, "agent", "auto");
  turnId = await beginTurn(host, session.id);
  const { effective: commandShell } = await host.call("commandShells.list");
  const call = host.call.bind(host);
  host.call = async (method, args, timeout) => {
    if (method !== "tools.execute") return call(method, args, timeout);
    dispatch.push(`${args.toolName}:start`);
    const result = await call(method, args, timeout);
    dispatch.push(`${args.toolName}:end`);
    toolResults.set(args.toolCallId, result);
    if (args.toolName === "Bash") commandResults.push({ command: args.args.command, result });
    return result;
  };
  runtime = new DesktopAgentRuntime({
    host, sessionId: session.id, turnId, mode: "agent", projectPath: workspace,
    scratchDir: join(scratch, "scratch"), codemodeEnabled: true,
    provider: {
      id: "fixture", name: "Local fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      modelId: "fixture", apiKey: "", authKind: "none", apiStyle: "chat_completions",
      supportsReasoning: false, supportedThinkingLevels: ["off"],
    },
    commandShell,
    subagents: [{
      name: "editor", description: "Edit and test files.", tools: ["Read", "Write", "Bash"],
      prompt: `${DELEGATE_MARKER}: execute the fixture task.`, source: "builtin",
    }],
    thinkingLevel: "off",
    onEvent: envelope => {
      const event = envelope.event;
      if (event.type === "tool_end" && event.toolCallId === "task") {
        dispatch.push("task:end");
        delegationId = event.result.details.delegationId;
      }
      events.push(event);
    },
  });
  let deadline;
  try {
    await Promise.race([
      runtime.prompt("Delegate the repair; read independently, wait explicitly, then read its output.", "fixture-user", turnId),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("Task/read E2E exceeded 90 seconds")), 90_000); }),
    ]);
  } finally { clearTimeout(deadline); }
  if (fixtureError) throw fixtureError;
  const taskEnd = events.find(event => event.type === "tool_end" && event.toolCallId === "task");
  assert.ok(taskEnd, "Task never returned its started state");
  assert.match(JSON.stringify(taskEnd.result), /working in the background/);
  assert.match(JSON.stringify(taskEnd.result), /"status":"running"/);
  assert.doesNotMatch(JSON.stringify(taskEnd.result), /delegate-done/);
  assert.ok(dispatch.indexOf("Read:end") < dispatch.indexOf("Bash:start"), "read waited for child work");
  assert.match(JSON.stringify(toolResults.get("read")), /original-marker/);
  assert.match(JSON.stringify(toolResults.get("final-read")), new RegExp(WRITTEN_MARKER));
  const wait = events.find(event => event.type === "tool_end" && event.toolCallId === "wait");
  assert.ok(wait && !wait.isError);
  assert.match(JSON.stringify(wait.result), /delegate-done/);
  assert.equal(commandResults.length, 3);
  assert.equal(commandResults[0].result.content.exitCode, 1, "Python RED must fail its assertion");
  assert.match(JSON.stringify(commandResults[0].result), /AssertionError/);
  assert.equal(commandResults[1].result.content.exitCode, 0, "Python GREEN must pass");
  assert.match(JSON.stringify(commandResults[1].result), /OK/);
  assert.equal(commandResults[2].result.content.exitCode, 0, "py_compile must pass");
  assert.equal(events.some(event => event.type === "error"), false);
  await endTurn(host, turnId);
  turnId = undefined;
  console.log("PASS Task/read E2E: Read/Glob/Grep/codemode before child completion; explicit TaskWait output; real Python RED/GREEN/py_compile");
} finally {
  releaseChild();
  await runtime?.dispose();
  if (turnId) await endTurn(host, turnId, "error");
  await host.stop();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
