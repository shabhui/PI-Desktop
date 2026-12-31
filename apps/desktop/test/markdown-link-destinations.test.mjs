import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import test from "node:test";
import { unified } from "unified";
import { markdownLinkFileTarget, remarkChatFileLinks } from "../src/lib/chat-links.ts";
import { remarkNormalizeWrappedMarkdownLinkDestinations } from "../src/lib/markdown-link-destinations.ts";
import { remarkLocalDestinations } from "../src/lib/markdown-local-paths.ts";

const markdownSource = await readFile(
  new URL("../src/components/Markdown.tsx", import.meta.url),
  "utf8",
);

function collectLinks(node, links = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectLinks(child, links);
  } else if (node && typeof node === "object") {
    if (node.type === "link") links.push(node.url);
    collectLinks(node.children, links);
  }
  return links;
}

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkNormalizeWrappedMarkdownLinkDestinations);

test("wrapped linked-host HTTP destinations become clickable HTTP links", () => {
  const source = [
    "[#1106](([github.com](https://github.com/vastsa/PI-Desktop/issues/1106)))",
    "[#1107](([github.com](https://github.com/vastsa/PI-Desktop/issues/1107)))",
  ].join("\n");
  const tree = processor.runSync(processor.parse(source));

  assert.deepEqual(collectLinks(tree), [
    "https://github.com/vastsa/PI-Desktop/issues/1106",
    "https://github.com/vastsa/PI-Desktop/issues/1107",
  ]);
});

test("ordinary links and non-HTTP destinations are not rewritten", () => {
  const tree = {
    type: "root",
    children: [
      { type: "link", url: "https://example.com/issue", children: [] },
      { type: "link", url: "([site](javascript:alert(1)))", children: [] },
      { type: "link", url: "([site](file:///tmp/issue))", children: [] },
    ],
  };
  processor.runSync(tree);

  assert.deepEqual(collectLinks(tree), [
    "https://example.com/issue",
    "([site](javascript:alert(1)))",
    "([site](file:///tmp/issue))",
  ]);
});

test("spaced workspace links keep their full path and source position instead of linking the label", () => {
  const local = unified().use(remarkParse).use(remarkGfm).use(remarkChatFileLinks("X:/fiction", "docs"));
  const source = '[report_01_.md](render bin/sub/report_01_.md:21:3 "Read report")';
  const tree = local.runSync(local.parse(source), source);
  const links = collectLinks(tree);
  assert.equal(links.length, 1);
  const target = markdownLinkFileTarget(links[0], "X:/fiction", "docs");
  assert.equal(target?.path, "render bin/sub/report_01_.md");
  assert.equal(target.line, 21);
  assert.equal(target.column, 3);
  assert.equal(tree.children[0].children[0].title, "Read report");
});

test("spaced path recovery leaves prose, schemes, network paths and unsafe relative destinations alone", () => {
  const local = unified().use(remarkParse).use(remarkLocalDestinations);
  for (const destination of [
    "some ordinary words", "https://images.example/sample image.png", "javascript:open file.png",
    "data:image/png; local image.png", "https%3A%2F%2Fexample.com/photo 1.png", "//server/my share/a.png",
    "folder name/%00bad.png", "folder name/%2e%2e/../outside.png", "~private/my image.png",
  ]) {
    const source = "[file](" + destination + ") ![image](" + destination + ")";
    const paragraph = local.parse(source).children[0];
    assert.deepEqual(paragraph.children.map(node => node.type), ["text"], destination);
  }
});

test("ordinary escapes, remote paths and emphasis outside a local destination stay CommonMark", () => {
  const common = unified().use(remarkParse);
  const local = unified().use(remarkParse).use(remarkLocalDestinations);
  for (const source of [
    "![x](photo\\_01.png) [x](report\\.md) [x](file\\-v1.md)",
    "![x](sub/escaped\\_dir/photo.png) [x](dir\\photo\\_01.png)",
    "![x](fig\\(1\\).png) [x](https://example.org/path\\_one\\a.md)",
    "![x](https%3A%2F%2Fexample.org\\_one\\a.png) [x](data:text/plain,one\\_two\\a.md)",
    "![x](https://example.org/render bin/_set_/photo.png)",
    "![x](render bin/../_set_/photo.png) [x](some _ordinary_ prose)",
    "\\![x](render bin/_set_/photo.png) [x _y_](render bin/a.png)",
    '![x](render bin/photo.png "_title_") _after_',
  ]) {
    assert.deepEqual(local.parse(source), common.parse(source), source);
  }
});

test("spaced image recovery preserves nearby prose, wrapped links and source offsets", () => {
  const local = unified().use(remarkParse).use(remarkLocalDestinations);
  const token = '![Preview](render bin/_set_/图.png "Draft")';
  const source = "_before_ [" + token + "](full.png) " + token + " after _end_";
  const nodes = local.parse(source).children[0].children;
  assert.deepEqual(nodes.map(node => node.type), ["emphasis", "text", "link", "text", "image", "text", "emphasis"]);
  assert.equal(nodes[2].url, "full.png");
  assert.equal(nodes[5].value, " after ");
  for (const image of [nodes[2].children[0], nodes[4]]) {
    assert.equal(image.url, "render bin/_set_/图.png");
    assert.equal(image.title, "Draft");
    assert.equal(source.slice(image.position.start.offset, image.position.end.offset), token);
  }
});

test("Markdown installs the normalizer before the rehype sanitizer", () => {
  assert.match(
    markdownSource,
    /staticRemarkPlugins\s*=\s*\[[\s\S]*?remarkNormalizeWrappedMarkdownLinkDestinations/,
  );
});
