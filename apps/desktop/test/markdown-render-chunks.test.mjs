import assert from "node:assert/strict";
import test from "node:test";
import { reconcileMarkdownRenderChunks } from "../src/lib/markdown-render-chunks.ts";
import { advanceMarkdownBlocks, emptyMarkdownBlockCache } from "../src/lib/markdown-blocks.ts";

const blocks = Array.from({ length: 130 }, (_, i) => `Paragraph ${i}.\n\n`);

function assertSource(chunks, normalized, original = normalized.join("")) {
  assert.equal(chunks.flatMap((chunk) => chunk.blocks).join(""), normalized.join(""));
  assert.equal(chunks.map((chunk) => chunk.original).join(""), original);
  let offset = 0;
  for (const chunk of chunks) {
    assert.equal(chunk.offset, offset);
    offset += chunk.original.length;
  }
}

test("streaming retains completed Markdown render chunks instead of reconciling every paragraph", () => {
  const previous = reconcileMarkdownRenderChunks(undefined, blocks, blocks.join(""));
  const nextBlocks = [...blocks.slice(0, -1), blocks.at(-1) + "More text"];
  const next = reconcileMarkdownRenderChunks(previous, nextBlocks, nextBlocks.join(""));
  assert.ok(previous.length > 1);
  assert.equal(next[0], previous[0]);
  assert.equal(next[1], previous[1]);
  assert.notEqual(next.at(-1), previous.at(-1));
  assertSource(next, nextBlocks);
});

test("unchanged Markdown returns the committed render plan", () => {
  const previous = reconcileMarkdownRenderChunks(undefined, blocks, blocks.join(""));
  assert.equal(reconcileMarkdownRenderChunks(previous, [...blocks], blocks.join("")), previous);
});

test("appending across a chunk boundary preserves existing paragraph ownership", () => {
  let previous;
  for (let count = 1; count <= blocks.length; count++) {
    const input = blocks.slice(0, count);
    const next = reconcileMarkdownRenderChunks(previous, input, input.join(""));
    if (previous && next.length > previous.length) assert.equal(next[0], previous[0]);
    assertSource(next, input);
    previous = next;
  }
});

test("source rewrites invalidate affected chunks and recompute source offsets", () => {
  const previous = reconcileMarkdownRenderChunks(undefined, blocks, blocks.join(""));
  const input = ["Longer replacement paragraph.\n\n", ...blocks.slice(1)];
  const next = reconcileMarkdownRenderChunks(previous, input, input.join(""));
  for (let i = 0; i < next.length; i++) assert.notEqual(next[i], previous[i]);
  assertSource(next, input);
});

test("equal normalized math with different original delimiters invalidates the render context", () => {
  const input = ["$$a+b$$"];
  const previous = reconcileMarkdownRenderChunks(undefined, input, String.raw`\[a+b\]`);
  const next = reconcileMarkdownRenderChunks(previous, input, String.raw`\(a+b\)`);
  assert.notEqual(next[0], previous[0]);
  assertSource(next, input, String.raw`\(a+b\)`);
});

test("document-scoped definitions collapse cached chunks without retaining stale paragraphs", () => {
  const source = blocks.join("") + "See [reference].\n\n";
  const parsed = advanceMarkdownBlocks(emptyMarkdownBlockCache, source);
  const previous = reconcileMarkdownRenderChunks(undefined, parsed.blocks, source);
  const nextSource = source + "[reference]: /target\n";
  const nextParsed = advanceMarkdownBlocks(parsed, nextSource);
  assert.equal(nextParsed.singleUnit, true);
  const next = reconcileMarkdownRenderChunks(previous, nextParsed.blocks, nextSource);
  assert.equal(next.length, 1);
  assertSource(next, nextParsed.blocks);
  assert.deepEqual(reconcileMarkdownRenderChunks(next, [], ""), []);
});
