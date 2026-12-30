// Local provider -> production Runtime/pi -> real Host -> temporary files.
// A response barrier proves concurrent dispatch, not filesystem-body overlap.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { link, symlink, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { SubagentRun } from "../packages/agent-runtime/dist/subagent.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { resolveHostBinary } from "./e2e/host.mjs";
import { createSession, configureSession, beginTurn, endTurn } from "./e2e/session.mjs";

const scratch = await mkdtemp(join(tmpdir(), "pi-parallel-read-"));
const workspace = join(scratch, "workspace");
await mkdir(workspace);
await writeFile(join(workspace, "a.txt"), "alpha-marker\n");
await writeFile(join(workspace, "b.txt"), "beta-marker\n");
await writeFile(join(workspace, "c.txt"), "gamma-marker\n");
await writeFile(join(workspace, "d.txt"), "delta-marker\n");
const readCalls = [
  { id: "read-a", name: "Read", arguments: { path: "a.txt" } },
  { id: "read-b", name: "Read", arguments: { path: "b.txt" } },
  { id: "glob", name: "Glob", arguments: { pattern: "*.txt" } },
  { id: "grep", name: "Grep", arguments: { pattern: "alpha-marker", path: "." } },
];
/** Each scenario answers a request with tool calls, or `undefined` for the final text. */
let respond = body => body.messages.some(message => message.role === "tool") ? undefined : readCalls;
const requests = [];
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = (value, finish = null) => res.write(`data: ${JSON.stringify({
      id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 1,
      model: body.model, choices: [{ index: 0, delta: value, finish_reason: finish }],
    })}\n\n`);
    const calls = respond(body);
    if (calls) {
      delta({ role: "assistant", tool_calls: calls.map((call, index) => ({
        index, id: call.id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })) });
      delta({}, "tool_calls");
    } else {
      delta({ role: "assistant", content: "batch-complete" });
      delta({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const host = new HostProcess({ binaryPath: resolveHostBinary(), dataDir: join(scratch, "data"), onStderr: () => {} });
const permissions = [];
host.onNotification((method, params) => {
  if (method === "permissions.request") permissions.push(params);
});
let runtime, turnId;
const events = [];
const returnedReads = [];
let holdReadResponses = true;
let releaseReads;
let barrier = new Promise(resolve => { releaseReads = resolve; });
let barrierTimeout = setTimeout(releaseReads, 10_000);
/** Host dispatch timeline and results of every tools.execute, by call id. */
const dispatch = [];
const hostResults = new Map();
/** Provider tool-call ids the Runtime registered in a Host file batch. */
const registered = new Set();
/** Calls whose Host response waits until all of them have been dispatched. */
let gated = new Set();
let gatedEntered = new Set();
let releaseGate = () => {};
let gate = Promise.resolve();
let gateTimeout;
function holdUntilAllEnter(ids) {
  gated = new Set(ids);
  gatedEntered = new Set();
  gate = new Promise(resolve => { releaseGate = resolve; });
  gateTimeout = setTimeout(releaseGate, 10_000);
  return () => {
    clearTimeout(gateTimeout);
    gateTimeout = undefined;
  };
}
const toolMessages = request => request.messages.filter(message => message.role === "tool");
async function runTurn(session, prompt) {
  turnId = await beginTurn(host, session.id);
  const before = requests.length;
  await runtime.prompt(prompt, `fixture-user-${before}`, turnId);
  await endTurn(host, turnId);
  turnId = undefined;
  return requests.slice(before);
}
try {
  await host.handshake();
  const session = await createSession(host, workspace, "Parallel reads");
  await configureSession(host, session, "agent", "auto");
  turnId = await beginTurn(host, session.id);
  const call = host.call.bind(host);
  host.call = async (method, args, timeout) => {
    if (method === "tools.fileBatchRegister") registered.add(args.toolCallId);
    if (method !== "tools.execute") return call(method, args, timeout);
    const toolCallId = args.toolCallId;
    const toolName = args.toolName;
    const path = args.args?.path;
    dispatch.push(`${toolCallId}:start`);
    const result = await call(method, args, timeout);
    dispatch.push(`${toolCallId}:end`);
    hostResults.set(toolCallId, result);
    if (holdReadResponses && toolName === "Read" && ["a.txt", "b.txt"].includes(path)) {
      returnedReads.push(path);
      if (returnedReads.length === 2) releaseReads();
      await barrier;
      assert.equal(returnedReads.length, 2, "second Read never dispatched before the first response was released");
    }
    if (gated.has(toolCallId)) {
      gatedEntered.add(toolCallId);
      if (gatedEntered.size === gated.size) releaseGate();
      await gate;
      assert.equal(gatedEntered.size, gated.size, `${[...gated].join(", ")} did not all dispatch before the first response was released`);
    }
    return result;
  };
  runtime = new DesktopAgentRuntime({
    host, sessionId: session.id, turnId, mode: "agent", projectPath: workspace,
    provider: {
      id: "fixture", name: "Local fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      modelId: "fixture", apiKey: "", authKind: "none", apiStyle: "chat_completions",
      supportsReasoning: false, supportedThinkingLevels: ["off"],
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    thinkingLevel: "off", onEvent: envelope => events.push(envelope.event),
  });
  await runtime.prompt("Read and search the fixture files.", "fixture-user", turnId);
  assert.equal(requests.length, 2);
  assert.deepEqual(returnedReads.slice().sort(), ["a.txt", "b.txt"]);
  const results = toolMessages(requests[1]);
  assert.deepEqual(results.map(message => message.tool_call_id), readCalls.map(call => call.id));
  assert.match(JSON.stringify(results[0].content), /alpha-marker/);
  assert.match(JSON.stringify(results[1].content), /beta-marker/);
  assert.match(JSON.stringify(results[2].content), /a\.txt/);
  assert.match(JSON.stringify(results[3].content), /alpha-marker/);
  assert.equal(events.some(event => event.type === "error"), false);
  // Exercise the real delegate loop with the parent's scoped Host tool bridge.
  returnedReads.length = 0;
  clearTimeout(barrierTimeout);
  barrier = new Promise(resolve => { releaseReads = resolve; });
  barrierTimeout = setTimeout(releaseReads, 10_000);
  const definition = { name: "reader", description: "Read", tools: ["Read", "Glob", "Grep"], prompt: "Read", source: "builtin" };
  const names = new Set(definition.tools);
  const tools = [...runtime.toolCatalog.values()].filter(tool => names.has(tool.name));
  let child;
  const apply = instructions => child.setSystemPrompt(`Child rules: ${JSON.stringify(instructions)}`);
  const parentPrompt = runtime.agent.state.systemPrompt;
  // The same delegate hooks the runtime installs for a Task run.
  child = new SubagentRun({
    definition, sessionId: session.id, turnId, parentToolCallId: "fixture-task",
    task: "Read and search the fixture files.", provider: runtime.provider,
    thinkingLevel: "off", systemPrompt: "Read the fixture files.",
    tools: runtime.scopeDelegateTools(tools, definition, "fixture-delegate", apply),
    beforeToolCall: async context => {
      await runtime.preparePathToolCall(context, apply, names);
      await runtime.registerBatchCall(context, names, undefined, "fixture-delegate");
      return undefined;
    },
    onTurnEnd: message => runtime.batchPlanner.settleBatch(message),
    onEvent: envelope => events.push(envelope.event),
  });
  const report = await child.run();
  assert.equal(report.status, "completed");
  assert.deepEqual(returnedReads.slice().sort(), ["a.txt", "b.txt"]);
  assert.equal(requests.length, 4);
  assert.deepEqual(toolMessages(requests[3]).map(message => message.tool_call_id), readCalls.map(call => call.id));
  assert.equal(runtime.agent.state.systemPrompt, parentPrompt);
  await endTurn(host, turnId);
  turnId = undefined;
  releaseReads();
  clearTimeout(barrierTimeout);
  // Later scenarios reuse these paths but own their response gates.
  holdReadResponses = false;

  await mkdir(join(workspace, "lookup"));
  await writeFile(join(workspace, "lookup", "a[1].txt"), "marker[1]. first\nother\nmarker[1]. second\n");
  await writeFile(join(workspace, "lookup", "a1.txt"), "marker1Z\n");
  const precise = [
    { id: "lookup-exact", name: "Glob", arguments: { mode: "exact", path: "lookup", pattern: "a[1].txt" } },
    { id: "lookup-list", name: "Glob", arguments: { mode: "list", path: "lookup", pattern: "*", limit: 1 } },
    { id: "lookup-text", name: "Grep", arguments: { literal: true, path: "lookup", pattern: "marker[1].", scanLimit: 5, headLimit: 1 } },
  ];
  respond = body => toolMessages(body).some(m => m.tool_call_id === "lookup-exact") ? undefined : precise;
  const lookupRequests = await runTurn(session, "Find the exact filename and literal text, and list one item.");
  const lookupMessages = toolMessages(lookupRequests.at(-1)).slice(-3);
  assert.deepEqual(lookupMessages.map(message => message.tool_call_id), precise.map(call => call.id));
  assert.match(JSON.stringify(lookupMessages[0].content), /a\[1\]\.txt/);
  assert.match(JSON.stringify(lookupMessages[1].content), /nextOffset/);
  assert.match(JSON.stringify(lookupMessages[2].content), /marker\[1\]\./);
  assert.doesNotMatch(JSON.stringify(lookupMessages[2].content), /marker1Z/);
  assert.match(JSON.stringify(lookupMessages[2].content), /nextScanLine/);
  const cursor = hostResults.get("lookup-text").content;
  assert.equal(cursor.nextScanLine, 3);
  const resume = { ...precise[2].arguments, scanOffset: cursor.nextScanOffset, scanLine: cursor.nextScanLine };
  respond = body => toolMessages(body).some(m => m.tool_call_id === "lookup-resume")
    ? undefined : [{ id: "lookup-resume", name: "Grep", arguments: resume }];
  const resumed = await runTurn(session, "Continue the literal search from its cursor.");
  const lastHit = toolMessages(resumed.at(-1)).at(-1);
  assert.equal(lastHit.tool_call_id, "lookup-resume");
  assert.match(JSON.stringify(lastHit.content), /marker\[1\]\. second/);
  assert.doesNotMatch(JSON.stringify(lastHit.content), /marker\[1\]\. first/);
  assert.equal(hostResults.get("lookup-resume").content.truncated, false);

  // [Read a, Write b, Read c]: no claim conflicts, so all three reach Host
  // before any response is released, and results keep source order.
  const mixed = [
    { id: "mixed-read-a", name: "Read", arguments: { path: "a.txt" } },
    { id: "mixed-write-b", name: "Write", arguments: { path: "b.txt", content: "written-marker\n" } },
    { id: "mixed-read-c", name: "Read", arguments: { path: "c.txt" } },
  ];
  respond = body => toolMessages(body).some(m => m.tool_call_id === "mixed-read-a") ? undefined : mixed;
  let stopGate = holdUntilAllEnter(mixed.map(call => call.id));
  const mixedRequests = await runTurn(session, "Read a, write b, read c.");
  stopGate();
  assert.deepEqual([...gatedEntered].sort(), mixed.map(call => call.id).sort());
  assert.equal(await readFile(join(workspace, "b.txt"), "utf8"), "written-marker\n");
  const mixedResults = toolMessages(mixedRequests.at(-1)).filter(message => message.tool_call_id.startsWith("mixed-"));
  assert.deepEqual(mixedResults.map(message => message.tool_call_id), mixed.map(call => call.id));
  assert.match(JSON.stringify(mixedResults[0].content), /alpha-marker/);
  assert.match(JSON.stringify(mixedResults[2].content), /gamma-marker/);
  gated = new Set();

  // Both RPCs may be submitted together; Host now owns the actual body order.
  // The native RPC regression separately gates/reverses arrivals to prove it.
  // Edit still uses a real previous-step tag and must succeed.
  let tag;
  respond = body => {
    const results = toolMessages(body);
    if (!results.some(m => m.tool_call_id === "tag-read")) {
      return [{ id: "tag-read", name: "Read", arguments: { path: "a.txt" } }];
    }
    if (!results.some(m => m.tool_call_id === "order-edit")) {
      tag = /\[a\.txt#([0-9A-Fa-f]{4})\]/.exec(JSON.stringify(results.find(m => m.tool_call_id === "tag-read").content))?.[1];
      assert.ok(tag, "the fixture Read returned no hashline tag");
      return [
        { id: "order-read", name: "Read", arguments: { path: "a.txt" } },
        { id: "order-edit", name: "Edit", arguments: { path: "a.txt", tag, ops: "PUT >$:\n+edited-marker" } },
      ];
    }
    return undefined;
  };
  dispatch.length = 0;
  await runTurn(session, "Read a, then edit it.");
  assert.ok(dispatch.includes("order-read:end") && dispatch.includes("order-edit:end"));
  assert.equal(hostResults.get("order-edit")?.ok, true, `Edit failed: ${JSON.stringify(hostResults.get("order-edit"))}`);
  assert.match(await readFile(join(workspace, "a.txt"), "utf8"), /alpha-marker\n[\s\S]*edited-marker/);

  // Real differently named aliases through production parent Runtime/pi/Host.
  // They are intentionally not represented by a basename or local realpath key.
  await link(join(workspace,"a.txt"),join(workspace,"hard-alias.txt"));
  const aliases = ["hard-alias.txt"];
  try {
    await symlink(join(workspace,"a.txt"),join(workspace,"symbolic-alias.txt"),"file");
    aliases.push("symbolic-alias.txt");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    console.log("SKIP file symlink E2E: OS does not grant symlink creation; hard-link cases still run");
  }
  for (const alias of aliases) for (const writeFirst of [false,true]) {
    const before = await readFile(join(workspace,"a.txt"),"utf8");
    const after = `alias-written-${alias}-${writeFirst}\n`;
    const readId = `alias-read-${alias}-${writeFirst}`, writeId = `alias-write-${alias}-${writeFirst}`;
    const pair = [
      {id:readId,name:"Read",arguments:{path:alias}},
      {id:writeId,name:"Write",arguments:{path:"a.txt",content:after}},
    ];
    if(writeFirst) pair.reverse();
    respond = body => toolMessages(body).some(m=>m.tool_call_id===writeId) ? undefined : pair;
    const round = await runTurn(session,"Run the alias file batch in source order.");
    assert.equal(hostResults.get(writeId)?.ok,true,JSON.stringify(hostResults.get(writeId)));
    const readResult = toolMessages(round.at(-1)).find(m=>m.tool_call_id===readId);
    const readText = JSON.parse(readResult.content).content;
    for (const line of (writeFirst ? after : before).trim().split(/\r?\n/)) {
      assert.ok(readText.includes(line),JSON.stringify(readResult));
    }
    assert.equal(await readFile(join(workspace,alias),"utf8"),after);
    assert.deepEqual(toolMessages(round.at(-1)).filter(m=>[readId,writeId].includes(m.tool_call_id)).map(m=>m.tool_call_id),pair.map(c=>c.id));
    // Repeat through the real delegate loop and the runtime's scoped catalog.
    const childAfter = `child-${after}`;
    const childPair = pair.map(call => call.name === "Write"
      ? { ...call, arguments: { ...call.arguments, content: childAfter } } : call);
    respond = body => toolMessages(body).some(m=>m.tool_call_id===writeId) ? undefined : childPair;
    const childStart = requests.length;
    const writer = { name:"alias-writer",description:"Read and write aliases",tools:["Read","Write"],prompt:"Run the batch",source:"builtin" };
    const writerNames = new Set(writer.tools);
    const writerTools = [...runtime.toolCatalog.values()].filter(tool=>writerNames.has(tool.name));
    let writerRun;
    const childInstructions = instructions => writerRun.setSystemPrompt(`Child rules: ${JSON.stringify(instructions)}`);
    writerRun = new SubagentRun({ definition:writer,sessionId:session.id,task:"Run the file batch.",
      provider:runtime.provider,thinkingLevel:"off",systemPrompt:"Run the file batch.",
      tools:runtime.scopeDelegateTools(writerTools,writer,"alias-child",childInstructions),
      beforeToolCall:async context=>{
        await runtime.preparePathToolCall(context,childInstructions,writerNames);
        await runtime.registerBatchCall(context,writerNames,undefined,"alias-child");
      },
      onTurnEnd:message=>runtime.batchPlanner.settleBatch(message),onEvent:envelope=>events.push(envelope.event),
    });
    assert.equal((await writerRun.run()).status,"completed");
    await runtime.batchPlanner.drain();
    const childRead = toolMessages(requests.slice(childStart).at(-1)).find(m=>m.tool_call_id===readId);
    assert.ok(JSON.parse(childRead.content).content.includes((writeFirst ? childAfter : after).trim()),JSON.stringify(childRead));
    assert.equal(await readFile(join(workspace,alias),"utf8"),childAfter);
  }

  // Four same-batch Writes target independent existing files and each retain a
  // separate review snapshot. This exercises Runtime -> real Host and rollback;
  // the Rust spawn_blocking gate, not this response barrier, proves body overlap.
  const originals = new Map([
    ["c.txt", "gamma-marker\n"],
    ["d.txt", "delta-marker\n"],
    ["e.txt", "original-e\n"],
    ["f.txt", "original-f\n"],
  ]);
  for (const [path, content] of originals) await writeFile(join(workspace, path), content);
  const writes = [
    { id: "four-write-c", name: "Write", arguments: { path: "c.txt", content: "overwritten-c\n" } },
    { id: "four-write-d", name: "Write", arguments: { path: "d.txt", content: "overwritten-d\n" } },
    { id: "four-write-e", name: "Write", arguments: { path: "e.txt", content: "overwritten-e\n" } },
    { id: "four-write-f", name: "Write", arguments: { path: "f.txt", content: "overwritten-f\n" } },
  ];
  respond = body => toolMessages(body).some(message => message.tool_call_id === writes[0].id) ? undefined : writes;
  const releaseWriteResponses = holdUntilAllEnter(writes.map(({ id }) => id));
  let writeRequests;
  try {
    writeRequests = await runTurn(session, "Overwrite four independent fixture files.");
  } finally {
    releaseWriteResponses();
    releaseGate();
  }
  assert.deepEqual([...gatedEntered].sort(), writes.map(({ id }) => id).sort());
  const writeResults = toolMessages(writeRequests.at(-1)).filter(message =>
    writes.some(({ id }) => id === message.tool_call_id));
  assert.deepEqual(writeResults.map(message => message.tool_call_id), writes.map(({ id }) => id));
  const snapshots = [];
  for (const { id } of writes) {
    assert.equal(hostResults.get(id)?.ok, true, `${id}: ${JSON.stringify(hostResults.get(id))}`);
    const snapshotId = hostResults.get(id)?.content?.review?.snapshotId;
    assert.ok(snapshotId, `${id} left no review snapshot`);
    snapshots.push(snapshotId);
  }
  assert.equal(new Set(snapshots).size, writes.length, "writes did not retain distinct snapshots");
  for (const snapshotId of snapshots) {
    const outcome = await host.call("review.rollback", { sessionId: session.id, snapshotId });
    assert.equal(outcome.status ?? outcome.outcome?.status, "rolledBack", JSON.stringify(outcome));
  }
  for (const [path, content] of originals) {
    assert.equal(await readFile(join(workspace, path), "utf8"), content);
  }
  const drainedWrites = (await host.call("app.health")).toolBudget;
  assert.equal(drainedWrites.active, 0, "write batch left active Host capacity");
  assert.equal(drainedWrites.queued, 0, "write batch left queued Host calls");
  gated = new Set();

  // #2870: OpenAI Responses-style composite ids (`call_<id>|<item_id>`) exceed
  // the Host's 256-byte internal id budget. An all-file-tool message is still
  // registered as a Host file batch and must execute, not fail registration.
  // pi treats the `call_` part as the call identity, so it must differ per call.
  const composite = call => `call_${call.repeat(32)}|${"i".repeat(420)}`;
  const longIds = [
    { id: composite("c"), name: "Read", arguments: { path: "c.txt" } },
    { id: composite("d"), name: "Read", arguments: { path: "d.txt" } },
  ];
  assert.ok(longIds.every(({ id }) => Buffer.byteLength(id) === 458));
  let longIdsServed = false;
  respond = () => longIdsServed ? undefined : (longIdsServed = true, longIds);
  const longIdRequests = await runTurn(session, "Read c and d.");
  // This turn's results are the final request's trailing tool messages.
  const longIdResults = JSON.stringify(toolMessages(longIdRequests.at(-1)).slice(-longIds.length));
  for (const { id } of longIds) {
    assert.ok(registered.has(id), "the long-id Read was not registered in a Host file batch");
    assert.equal(hostResults.get(id)?.ok, true, `long-id Read did not execute: ${longIdResults}`);
  }
  assert.match(longIdResults, /gamma-marker/);
  assert.match(longIdResults, /delta-marker/);
  assert.doesNotMatch(longIdResults, /invalid file batch call/);

  // Ask mode: both same-batch Writes wait for approval at the same time;
  // denying one does not affect the other.
  await configureSession(host, session, "agent", "ask");
  // Existing targets exercise identified admission; absent targets fence the domain.
  await writeFile(join(workspace, "e.txt"), "original-e\n");
  await writeFile(join(workspace, "f.txt"), "original-f\n");
  const asks = [
    { id: "ask-write-e", name: "Write", arguments: { path: "e.txt", content: "denied\n" } },
    { id: "ask-write-f", name: "Write", arguments: { path: "f.txt", content: "approved\n" } },
  ];
  respond = body => toolMessages(body).some(m => m.tool_call_id === "ask-write-e") ? undefined : asks;
  const asked = runTurn(session, "Write e and f.");
  const permissionFor = id => permissions.find(request => request.toolCallId === id);
  for (let attempt = 0; attempt < 200 && !asks.every(({ id }) => permissionFor(id)); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(asks.every(({ id }) => permissionFor(id)), "both Writes should await approval together");
  await host.call("permissions.resolve", { requestId: permissionFor("ask-write-e").requestId, decision: "deny" });
  await host.call("permissions.resolve", { requestId: permissionFor("ask-write-f").requestId, decision: "allow-once" });
  const askRequests = await asked;
  assert.equal(await readFile(join(workspace, "e.txt"), "utf8"), "original-e\n");
  assert.equal(await readFile(join(workspace, "f.txt"), "utf8"), "approved\n");
  const askResults = toolMessages(askRequests.at(-1)).filter(message => message.tool_call_id.startsWith("ask-"));
  assert.deepEqual(askResults.map(message => message.tool_call_id), asks.map(call => call.id));
  assert.equal(hostResults.get("ask-write-e")?.ok, false);
  assert.equal(hostResults.get("ask-write-f")?.ok, true);
  assert.equal(events.some(event => event.type === "error"), false);
  console.log("PASS parallel-file E2E: parent/delegate Runtime/pi with real Host, concurrent dispatch, source-order results, alias Read/Write both orders, real-tag Edit, four-Write rollback, 458-byte provider tool-call ids, concurrent ask-mode approvals");
} finally {
  releaseReads();
  if (gateTimeout) clearTimeout(gateTimeout);
  gateTimeout = undefined;
  releaseGate();
  clearTimeout(barrierTimeout);
  await runtime?.dispose();
  if (turnId) await endTurn(host, turnId, "error");
  await host.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
