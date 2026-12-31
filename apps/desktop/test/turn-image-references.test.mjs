import assert from "node:assert/strict";
import test from "node:test";
import { createTurnImageLookup } from "../src/lib/turn-image-references.ts";

const name = "frame07_f_pass_03_test_00017_.png";
const relative = "out/new folder/" + name;
const attached = { kind: "image", name, ref: "attachments/" + "f".repeat(64), mimeType: "image/png" };
const read = path => ({ role: "tool", toolName: "Read", toolStatus: "success", toolResult: { details: { path } } });
const reply = content => ({ role: "assistant", status: "complete", content });

test("a filename in an earlier reply uses the complete local destination later in that request", () => {
  const full = "G:/Pictures/scene set/输出/" + name;
  const lookup = createTurnImageLookup([], [], [], [
    reply("Saved `" + name + "`."),
    reply("![preview](<" + full + ">)\n\n[original](<" + full + ">)"),
  ]);
  assert.equal(lookup(name)?.ref, full);
  assert.equal(lookup("other/" + name), undefined);
  for (const source of ["[open](file:///G:/Pictures/scene%20set/输出/" + name + ")", "`" + full.replaceAll("/", "\\") + "`"]) {
    assert.equal(createTurnImageLookup([], [], [], [reply(source)])(name)?.ref, full);
  }
});

test("reply paths must be local, visible, complete, unambiguous and not from a code example", () => {
  const local = reply("[saved](<G:/output/" + name + ">)");
  for (const message of [
    reply("![image](https://host.invalid/" + name + ")"), reply("![](../output/" + name + ")"),
    reply("[image](<file://host/share/" + name + ">)"), reply("[image](<//host/share/" + name + ">)"),
    reply("`\\root\\" + name + "`"), reply("`example\nfolder/" + name + "`"),
    reply("```md\n" + local.content + "\n```"), reply("[" + name + "](other.png)"),
    { ...local, status: "streaming" }, { ...local, role: "tool" }, { ...local, parentToolCallId: "child" },
  ]) assert.equal(createTurnImageLookup([], [], [], [message])(name), undefined);
  const other = reply("![](G:/other/" + name + ")");
  assert.equal(createTurnImageLookup([], [], [], [local, other])(name), undefined);
  assert.equal(createTurnImageLookup([read(relative)], [], [], [local])(name), undefined);
});

test("oversized reply sets never bind a file using a partial set of links", () => {
  const chunk = reply("![preview](out/" + name + ")\n" + "text ".repeat(4000));
  const replies = Array.from({ length: 5 }, () => ({ ...chunk }));
  assert.equal(createTurnImageLookup([], [], [], replies)(name), undefined);
  assert.equal(createTurnImageLookup([read(relative)], [], [], replies)(name)?.ref, relative);
});

test("a bare image name can bind a same-turn Read or successful generated file, never a partial suffix", () => {
  const lookup = createTurnImageLookup([
    read(relative.replaceAll("/", "\\")),
    read(relative),
    { role: "tool", toolName: "GenerateImages", toolStatus: "success", toolResult: { details: {
      kind: "generated-images", results: [
        { status: "succeeded", path: "D:\\test output\\render_01_.png", mimeType: "image/png" },
        { status: "failed", path: "D:/test output/render_02_.png" },
      ],
    } } },
  ]);
  assert.equal(lookup(name)?.ref, relative);
  assert.equal(lookup("render_01_.png")?.ref, "D:/test output/render_01_.png");
  for (const path of [relative, "./" + name, "wrong/" + name, "/other/" + name, "render_02_.png", "00017_.png", "render_01_.png#fragment"]) {
    assert.equal(lookup(path), undefined, path);
  }
});

test("a named upload retains its blob ref and MIME only inside that prompt", () => {
  assert.deepEqual(createTurnImageLookup([], [attached])(name), {
    name, ref: attached.ref, mimeType: "image/png",
  });
  assert.equal(createTurnImageLookup([])(name), undefined);
  assert.equal(createTurnImageLookup([], [{ ...attached, ref: "attachments/not-a-hash" }])(name), undefined);
  assert.equal(createTurnImageLookup([], [{ ...attached, ref: "out/different.html" }])(name), undefined);
  assert.equal(createTurnImageLookup([], [{ ...attached, kind: "file" }])(name), undefined);
});

test("conflicting same-name references do not choose a tool, another directory or a user attachment", () => {
  const second = read("out/other/" + name);
  assert.equal(createTurnImageLookup([read(relative), second, second])(name), undefined);
  assert.equal(createTurnImageLookup([read(relative)], [attached])(name), undefined);
  assert.equal(createTurnImageLookup([], [attached, { ...attached, ref: "attachments/" + "e".repeat(64) }])(name), undefined);
});

test("only successful built-ins contribute structured local paths, never log text or schemes", () => {
  const unauthoritative = ["Bash", "other", "mcp:read", "Task"].map(toolName => ({
    ...read(relative), toolName, toolArgs: { path: relative }, content: "Image at " + relative,
  }));
  for (const message of [
    ...unauthoritative,
    ...["denied", "running", "error"].map(toolStatus => ({ ...read(relative), toolStatus })),
    { ...read(relative), parentToolCallId: "delegate" },
    { ...read(relative), isError: true },
    ...["../", "https://example.org/", "file:///", "\\\\server\\share\\", "~/.cache/", "D:/bad\u0000/"].map(prefix => read(prefix + name)),
  ]) assert.equal(createTurnImageLookup([message])(name), undefined);
  assert.equal(createTurnImageLookup([read("folder/test.exe")])("test.exe"), undefined);
});

test("building a lookup skips bytes and indexes paths once, on demand", () => {
  let reads = 0;
  const fixture = {
    ...read(),
    get content() { assert.fail("do not parse text"); },
    get toolResult() {
      reads += 1;
      return { details: { path: relative, get images() { assert.fail("do not inspect binary blocks"); } } };
    },
  };
  const lookup = createTurnImageLookup([fixture]);
  assert.equal(lookup("notes.md"), undefined);
  assert.equal(reads, 0);
  for (let index = 0; index < 100; index++) assert.equal(lookup(name)?.ref, relative);
  assert.equal(reads, 1);
});
