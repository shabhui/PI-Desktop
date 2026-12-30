import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Tests the actual packaged parser and serializer, without provider traffic.
const directory = path.resolve(process.argv[2]);
const signature = "OpenAI Responses stream ended before a terminal response event";
let parser, serialize;
for (const file of fs.readdirSync(directory).filter(name => name.endsWith(".js"))) {
  if (!fs.readFileSync(path.join(directory, file), "utf8").includes(signature)) continue;
  const values = Object.values(await import(pathToFileURL(path.join(directory, file)).href));
  parser = values.find(value => typeof value === "function" && value.constructor.name === "AsyncFunction" && value.toString().includes(signature));
  serialize = values.find((value) =>
    typeof value === "function" && value.constructor.name !== "AsyncFunction" &&
    (value.toString().includes('"function_call_output"') ||
      // Pi 1.8 exports a four-argument wrapper around the transcript renderer.
      (value.length === 4 && /return [\w$]+\([^{}]+\)\.input\}/.test(value.toString()))),
  );
  if (parser && serialize) break;
}
assert(parser && serialize, "Packaged Responses parser and continuation serializer must be exported");
const model = { id: "synthetic-gemini", provider: "synthetic", api: "openai-responses", input: ["text"], reasoning: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const terminal = { type: "response.completed", response: { id: "r_test", status: "completed",
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } };
async function parse(events) {
  const output = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [], usage: {}, stopReason: "stop", timestamp: 1700000000000 };
  await parser((async function* () { yield* events; })(), output, { push() {} }, model, {});
  return output;
}
const cases = [
  { name: "split pair", calls: [["Read", "{}"], ["tool", '{"path":"docs/a.md"}']],
    expected: [{ id: "call_1|fc_1", name: "Read", arguments: { path: "docs/a.md" } }], wireIds: ["call_1"] },
  { name: "concatenated parallel calls", calls: [["Write", '{"path":"a.py","content":"x"}{"path":"b.py","content":"y"}']],
    expected: [{ id: "call_0|fc_0", name: "Write", arguments: { path: "a.py", content: "x" } },
      { id: "call_0_part1|fc_0_part1", name: "Write", arguments: { path: "b.py", content: "y" } }],
    wireIds: ["call_0", "call_0_part1"] },
];
for (const scenario of cases) {
  const events = [{ type: "response.created", response: { id: "r_test" } }];
  scenario.calls.forEach(([name, args], index) => {
    const item = { type: "function_call", id: `fc_${index}`, call_id: `call_${index}`, name, arguments: "", status: "in_progress" };
    events.push({ type: "response.output_item.added", output_index: index, item });
    events.push({ type: "response.output_item.done", output_index: index, item: { ...item, arguments: args, status: "completed" } });
  });
  const assistant = await parse([...events, terminal]);
  assert.equal(assistant.stopReason, "toolUse");
  const calls = assistant.content.filter(item => item.type === "toolCall");
  assert.deepEqual(calls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })), scenario.expected);
  assert(calls.every(call => call.argumentsError === undefined));
  const results = calls.map(call => ({ role: "toolResult", toolCallId: call.id, toolName: call.name,
    content: [{ type: "text", text: "synthetic tool result" }], isError: false, timestamp: 1700000000001 }));
  const wire = serialize(model, { messages: [{ role: "user", content: "Run the synthetic tools", timestamp: 1700000000000 }, assistant, ...results] }, new Set([model.provider]), {});
  assert.deepEqual(wire.filter(item => item.type === "function_call").map(item => item.call_id), scenario.wireIds);
  assert.deepEqual(wire.filter(item => item.type === "function_call_output").map(item => item.call_id), scenario.wireIds);
  assert.deepEqual(wire.filter(item => item.type === "function_call").map(item => JSON.parse(item.arguments)), scenario.expected.map(item => item.arguments));
  console.log(`PASS ${scenario.name}: repaired identities and paired results survive continuation serialization`);
}
const result = { status: "passed", directory, casesPassed: cases.length,
  scope: "Actual packaged Responses parser and continuation serializer with synthetic tool results; no live relay or tool execution" };
if (process.env.PI_SCRATCH_DIR) fs.writeFileSync(path.join(process.env.PI_SCRATCH_DIR, "upstream-continuation-result.json"), JSON.stringify(result, null, 2), { flag: "wx" });
console.log(JSON.stringify(result));
