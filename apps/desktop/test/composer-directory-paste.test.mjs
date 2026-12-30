import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { FILE_LINES_CLIPBOARD_TYPE } from "@pi-desktop/shared";

function extract(source, name) {
  const tree = ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true);
  let result;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(tree).replace(/^export\s+/, "");
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) result = node.initializer?.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(result, name);
  return result;
}

function harness(native, { files = [], text = "", items = [], paused, sourceSessionId = "source",
  attachmentsAllowed = true, insertSucceeds = true, references = [], selection = { start: 7, end: 7 },
  largePasteAsFile = true, types = ["Files"],
  failBatchAt = null,
} = {}) {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const editor = read("../src/features/chat/composer/editor.ts");
  const hook = read("../src/features/chat/composer/hooks/useComposerAttachments.ts");
  const drafts = [], errors = [], writes = [], imported = [], transfers = [], retentions = [], created = [];
  const nativeReads = [], textInsertions = [];
  let revision = 0;
  let activeSessionId = sourceSessionId;
  let workspacePath = "/synthetic/project";
  const element = { textContent: "before after" };
  const context = {
    inputBlocked: false, attachmentsAllowed, activeSessionId, fileReferencesRef: { current: references },
    draftKey: sourceSessionId ?? "home", largePasteThreshold: 1000, largePasteAsFile,
    ref: { current: element }, valueRef: { current: element.textContent },
    previousWorkspacePathRef: { current: "/synthetic/project" },
    snapshotReferences: () => references, invalidateComposerTransforms() {},
    applyEditorDraft: (text, references) => drafts.push({ text, references }),
    showToast(message, options) { if (options?.variant === "error") errors.push(message); },
    t: key => key,
  };
  let sequence = 0;
  const environment = {
    copied: { current: null },
    module: { exports: {} }, Array, TextEncoder, crypto, setTimeout, FILE_LINES_CLIPBOARD_TYPE,
    context: () => context, ...context, draft: context, isInputBlocked: false,
    setPasting() {}, readEditorValue: editor => editor.textContent,
    editorSelectionRange: () => selection,
    pasteSessionLinks: () => false, parseSessionLinks: () => [],
    showErrorToast: error => errors.push(error.message),
    api: {
      getDroppedFilePath: () => null,
      readClipboardDirectories: async () => { nativeReads.push(true); if (paused) await paused; return native; },
      recordClipboardPaste: async () => {},
      importFiles: async (session, token, reference) => {
        imported.push({ session, token });
        assert.equal(reference, true);
        return { files: [{ path: "/synthetic/original/notes.txt", name: "notes.txt", kind: "file", size: 67108865, localReference: "selection-id" }] };
      },
      pasteFiles: async (_session, payload, retain) => {
        transfers.push(payload);
        retentions.push(retain);
        if (failBatchAt !== null && transfers.length === failBatchAt) throw new Error("paste batch failed");
        return { files: payload.map((file, index) => ({
          path: "pi-draft:" + (transfers.length - 1) + "-" + index,
          name: file.name,
          kind: "file",
          mimeType: file.mimeType,
        })) };
      },
    },
    nextChipToken: () => String.fromCodePoint(0xe001 + sequence++),
    createFileReference: (path, name, sessionId, metadata) => ({ path, name, sessionId, ...metadata }),
    draftFileReference: reference => reference,
    writeComposerDraft: (key, snapshot) => writes.push({ key, snapshot }),
    readComposerDraftRevision: () => revision,
    readComposerDraft: () => undefined,
    document: { execCommand: (_command, _showUi, text) => { textInsertions.push(text); return true; } },
    insertClipboardText: (_editor, text) => { textInsertions.push(text); return insertSucceeds; },
    deleteComposerDraft() {}, HOME_DRAFT_KEY: "home",
    useAppStore: { getState: () => ({ activeSessionId, workspace: { path: workspacePath }, sessions: [{ id: "source" }, { id: "created" }] }) },
    materializeDraftSession: async () => { created.push(workspacePath); activeSessionId = "created"; return "created"; },
  };
  const code = ["clipboardFiles", "preferClipboardText", "normalizeClipboardLineEndings"].map(name => extract(editor, name)).join("\n")
    + "\n" + extract(read("../src/lib/composer-draft-cache.ts"), "isDraftAttachmentPath")
    + "\nconst MAX_PASTED_FILES = " + extract(hook, "MAX_PASTED_FILES") + ";"
    + "\nconst MAX_PASTED_FILE_BYTES = " + extract(hook, "MAX_PASTED_FILE_BYTES") + ";"
    + "\nconst MAX_PASTED_TOTAL_BYTES = " + extract(hook, "MAX_PASTED_TOTAL_BYTES") + ";"
    + "\nconst PASTE_BATCH_FILE_LIMIT = " + extract(hook, "PASTE_BATCH_FILE_LIMIT") + ";"
    + "\nconst PASTE_BATCH_BYTE_LIMIT = " + extract(hook, "PASTE_BATCH_BYTE_LIMIT") + ";"
    + "\n" + extract(hook, "retainedDraftFiles")
    + "\n" + extract(hook, "yieldComposerTask")
    + "\n" + extract(hook, "assertPastedFilesWithinLimits")
    + "\n" + extract(hook, "readFilePayloadsBounded")
    + "\n" + extract(hook, "pasteFilesInBoundedBatches")
    + "\nmodule.exports = " + extract(hook, "pasteClipboardFiles");
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, environment);
  return {
    drafts, errors, writes, imported, transfers, retentions, created, nativeReads, textInsertions,
    edit(text) { element.textContent = text; revision++; },
    switchSession() { activeSessionId = "other"; },
    switchProject() { workspacePath = "/synthetic/other-project"; },
    paste: () => environment.module.exports({
      currentTarget: element,
      preventDefault() {},
      clipboardData: { files, items, types, getData: (type) => type === "text/plain" ? text : "" },
    }),
  };
}

const folder = { kind: "directory", path: "/synthetic/copied folder", name: "copied folder" };
test("plain-text paste fallback keeps existing references except a chip replaced by the selection", async () => {
  const kept = { token: "\ue001", sessionId: "source" };
  const replaced = { token: "\ue002", sessionId: "source" };
  const directory = { ...folder, sessionId: "source" };
  const run = harness(null, {
    attachmentsAllowed: false, insertSucceeds: false, text: "two\r\nlines",
    references: [kept, replaced, directory], selection: { start: 2, end: 3 },
  });
  run.edit("\ue001 \ue002");
  await run.paste();
  assert.equal(run.drafts[0].text, "\ue001 two\nlines");
  assert.deepEqual(Array.from(run.drafts[0].references), [kept, directory]);
  assert.deepEqual(run.nativeReads, []);
});

test("paste uses native directory paths even when Chromium exposes no File", async () => {
  const run = harness({ items: [folder], token: null });
  await run.paste();
  assert.equal(run.drafts.length, 1);
  assert.equal(run.drafts[0].references[0].kind, "directory");
  assert.equal(run.drafts[0].references[0].path, folder.path);
  assert.equal(run.drafts[0].text, "before after");
  assert.equal(run.drafts[0].references[0].token, undefined);
  assert.equal(run.imported.length, 0);
  assert.equal(run.transfers.length, 0);
  assert.deepEqual(run.errors, []);
});

test("mixed native folders and files preserve their order and use the existing import token", async () => {
  const run = harness({ items: [folder, { kind: "file", name: "notes.txt" }], token: "native-selection" });
  await run.paste();
  assert.equal(run.drafts.length, 1);
  assert.deepEqual(Array.from(run.drafts[0].references, reference => reference.kind), ["directory", "file"]);
  assert.equal(run.drafts[0].text, "before \ue001after");
  assert.deepEqual(run.imported, [{ session: "source", token: "native-selection" }]);
});

test("pending directory paste stays with its captured session", async () => {
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  const run = harness({ items: [folder], token: null }, { paused });
  const pending = run.paste();
  run.switchSession();
  resume();
  await pending;
  assert.equal(run.drafts.length, 0);
  assert.equal(run.writes[0].key, "source");
  assert.equal(run.writes[0].snapshot.fileReferences[0].path, folder.path);
});

test("directory paste preserves edits made while native metadata is pending", async () => {
  let resume;
  const paused = new Promise(resolve => { resume = resolve; });
  const run = harness({ items: [folder], token: null }, { paused });
  const pending = run.paste();
  run.edit("newer edits remain");
  resume();
  await pending;
  assert.equal(run.drafts[0].text, "newer edits remain");
});

test("native directory paste never reads browser directory bytes", async () => {
  const directory = new File([], "copied folder", { type: "application/x-directory" });
  directory.arrayBuffer = () => assert.fail("directory bytes were read");
  const run = harness({ items: [folder], token: null }, { files: [directory] });
  await run.paste();
  assert.equal(run.drafts[0].references[0].kind, "directory");
  assert.equal(run.transfers.length, 0);
});

test("ordinary native files keep their existing byte attachment flow", async () => {
  const run = harness(null, { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] });
  await run.paste();
  assert.equal(run.drafts[0].references[0].kind, "file");
  assert.equal(run.transfers.length, 1);
  assert.equal(new TextDecoder().decode(run.transfers[0][0].data), "notes");
});

test("native large-file paste keeps original path and size without reading browser bytes", async () => {
  const file = new File([], "notes.txt", { type: "text/plain" });
  file.arrayBuffer = () => assert.fail("disk file contents must not cross IPC");
  const run = harness({ items: [{ kind: "file", name: "notes.txt" }], token: "selection" }, { files: [file] });
  await run.paste();
  assert.equal(run.drafts[0].references[0].path, "/synthetic/original/notes.txt");
  assert.equal(run.drafts[0].references[0].size, 67108865);
  assert.equal(run.drafts[0].references[0].localReference, "selection-id");
  assert.equal(run.writes[0].snapshot.fileReferences[0].size, 67108865);
  assert.deepEqual(run.transfers, []);
});

for (const navigate of ["switchSession", "switchProject"]) {
  test(`pending home folder paste cannot materialize in a destination after ${navigate}`, async () => {
    let resume;
    const paused = new Promise(resolve => { resume = resolve; });
    const run = harness({ items: [folder], token: null }, { paused, sourceSessionId: null });
    const pending = run.paste();
    run[navigate]();
    resume();
    await pending;
    assert.deepEqual(run.created, []);
    assert.deepEqual(run.writes, []);
    assert.deepEqual(run.drafts, []);
  });
}

test("home folder paste stays owned by the original in-memory draft", async () => {
  const run = harness({ items: [folder], token: null }, { sourceSessionId: null });
  await run.paste();
  assert.deepEqual(run.created, []);
  assert.equal(run.drafts[0].references[0].sessionId, "");
  assert.equal(run.writes[0].key, "home");
});

test("home screenshots and large text stay in the draft until submit", async () => {
  for (const input of [{ files: [new File(["png"], "image.png", { type: "image/png" })] }, { text: "x".repeat(1100) }]) {
    const run = harness(null, { sourceSessionId: null, ...input });
    await run.paste();
    assert.deepEqual(run.created, []);
    assert.equal(run.drafts[0].references[0].sessionId, "");
    assert.equal(run.writes[0].key, "home");
  }
});

test("Word text plus a generated image keeps text paste without a native file read", async () => {
  const run = harness(null, { text: "Copied text from Word", files: [new File([], "image.png", { type: "image/png" })] });
  await run.paste();
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.nativeReads, []);
  assert.deepEqual(run.textInsertions, ["Copied text from Word"]);
});

test("screenshot-only paste transfers image bytes without waiting for native directory discovery", async () => {
  const image = new File(["screenshot bytes"], "image.png", { type: "image/png" });
  const run = harness(null, { files: [image] });
  await run.paste();
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.nativeReads, []);
  assert.equal(run.transfers.length, 1);
  assert.equal(new TextDecoder().decode(run.transfers[0][0].data), "screenshot bytes");
});

test("oversized text paste spills into a session scratch text file by default", async () => {
  const text = "x".repeat(1001);
  const run = harness(null, { text, types: ["text/plain"] });
  await run.paste();
  assert.equal(run.transfers.length, 1);
  assert.match(run.transfers[0][0].name, /^pasted-text-[0-9a-f]{8}\.txt$/);
  assert.equal(new TextDecoder().decode(run.transfers[0][0].data), text);
  assert.deepEqual(run.textInsertions, []);
});

test("oversized text paste stays inline when the agent cannot read local scratch", async () => {
  const text = "remote\r\n".repeat(200);
  const run = harness(null, { text, largePasteAsFile: false, types: ["text/plain"] });
  await run.paste();
  assert.deepEqual(run.transfers, []);
  assert.deepEqual(run.nativeReads, []);
  assert.deepEqual(run.created, []);
  assert.deepEqual(run.textInsertions, [text]);
  assert.deepEqual(run.errors, []);
});

test("inline oversized text paste still materializes nothing from a home draft", async () => {
  const run = harness(null, { text: "y".repeat(5000), largePasteAsFile: false, sourceSessionId: null, types: ["text/plain"] });
  await run.paste();
  assert.deepEqual(run.created, []);
  assert.deepEqual(run.transfers, []);
  assert.equal(run.textInsertions.length, 1);
});

test("remote-workspace clipboard files keep their existing attachment flow", async () => {
  const run = harness(null, { files: [new File(["notes"], "notes.txt", { type: "text/plain" })], largePasteAsFile: false });
  await run.paste();
  assert.equal(run.transfers.length, 1);
});

test("many pasted images are read and sent in bounded batches in order", async () => {
  const files = Array.from({ length: 9 }, (_, index) => new File([String(index)], "shot-" + index + ".png", { type: "image/png" }));
  const run = harness(null, { files });
  await run.paste();
  assert.deepEqual(Array.from(run.transfers, batch => Array.from(batch, file => file.name)), [
    ["shot-0.png", "shot-1.png", "shot-2.png", "shot-3.png"],
    ["shot-4.png", "shot-5.png", "shot-6.png", "shot-7.png"],
    ["shot-8.png"],
  ]);
  assert.deepEqual(Array.from(run.drafts[0].references, reference => reference.name),
    files.map(file => file.name));
  assert.deepEqual(run.errors, []);
});

test("the byte budget splits batches and allows one larger file on its own", async () => {
  const half = new File([new Uint8Array(8 * 1024 * 1024)], "half.png", { type: "image/png" });
  const small = new File(["x"], "small.png", { type: "image/png" });
  const large = new File([half, half, small], "large.png", { type: "image/png" });
  const run = harness(null, { files: [half, half, small, large, small] });
  await run.paste();
  assert.deepEqual(Array.from(run.transfers, batch => Array.from(batch, file => file.name)), [
    ["half.png", "half.png"], ["small.png"], ["large.png"], ["small.png"],
  ]);
  assert.deepEqual(run.errors, []);
});

test("inconsistent file bytes cannot bypass the paste size preflight", async () => {
  const changed = new File(["x"], "changed.png", { type: "image/png" });
  changed.arrayBuffer = async () => new ArrayBuffer(2);
  const run = harness(null, { files: [changed] });
  await run.paste();
  assert.deepEqual(run.transfers, []);
  assert.deepEqual(run.drafts, []);
  assert.deepEqual(run.errors, ["chat.attachmentReadChanged"]);
});

test("pasted batches pass retained draft keys forward so earlier chips survive", async () => {
  const retained = { path: "pi-draft:existing", name: "existing.png" };
  const files = Array.from({ length: 5 }, (_, index) => new File([String(index)], "shot-" + index + ".png", { type: "image/png" }));
  const run = harness(null, { files, sourceSessionId: null, references: [retained] });
  await run.paste();
  assert.deepEqual(Array.from(run.retentions[0]), ["pi-draft:existing"]);
  assert.deepEqual(Array.from(run.retentions[1]).slice(0, 1), ["pi-draft:existing"]);
  assert.match(run.retentions[1][1], /^pi-draft:/);
  assert.equal(run.retentions[1].length, 5);
});

test("a failed paste batch stops the remaining batches and reports one error", async () => {
  const files = Array.from({ length: 5 }, (_, index) => new File([String(index)], "shot-" + index + ".png", { type: "image/png" }));
  const run = harness(null, { files, failBatchAt: 1 });
  await run.paste();
  assert.equal(run.transfers.length, 1);
  assert.deepEqual(run.errors, ["paste batch failed"]);
  assert.equal(run.drafts.length, 0);
});

test("oversized pasted batches are rejected before any IPC call", async () => {
  const tooMany = Array.from({ length: 21 }, (_, index) => new File(["x"], "shot-" + index + ".png", { type: "image/png" }));
  const many = harness(null, { files: tooMany });
  await many.paste();
  assert.deepEqual(many.errors, ["chat.attachmentCountLimit"]);
  assert.deepEqual(many.transfers, []);

  const draft = harness(null, { files: tooMany.slice(1), sourceSessionId: null,
    references: [{ path: "pi-draft:existing", name: "existing.png" }] });
  await draft.paste();
  assert.deepEqual(draft.errors, ["chat.attachmentCountLimit"]);
  assert.deepEqual(draft.transfers, []);

  const big = new File(["x"], "huge.png", { type: "image/png" });
  Object.defineProperty(big, "size", { value: 64 * 1024 * 1024 + 1 });
  const oversized = harness(null, { files: [big] });
  await oversized.paste();
  assert.deepEqual(oversized.errors, ["chat.attachmentFileSizeLimit"]);
  assert.deepEqual(oversized.transfers, []);

  const half = new File(["x"], "half.png", { type: "image/png" });
  Object.defineProperty(half, "size", { value: 64 * 1024 * 1024 });
  half.arrayBuffer = () => assert.fail("the total must be checked before reading bytes");
  const combined = harness(null, { files: [half, half, tooMany[0]] });
  await combined.paste();
  assert.deepEqual(combined.errors, ["chat.attachmentTotalSizeLimit"]);
  assert.deepEqual(combined.transfers, []);
});
