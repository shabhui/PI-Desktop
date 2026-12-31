import assert from "node:assert/strict";
import test from "node:test";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { remarkChatFileLinks } from "../src/lib/chat-links.ts";
import { absoluteImagePath, markdownImageFileTarget, remarkLocalImagePaths } from "../src/lib/markdown-image-paths.ts";

test("absolute image paths survive URL encoding without enabling URL protocols", () => {
  for (const path of [String.raw`C:\scratch\cup.png`, "D:/work/cup image.png", "/tmp/scratch/杯子.png"]) {
    assert.equal(absoluteImagePath(path), path);
    assert.equal(absoluteImagePath(encodeURIComponent(path)), path);
    const tree = { type: "root", children: [{ type: "image", url: path }] };
    remarkLocalImagePaths()(tree);
    assert.equal(tree.children[0].url, encodeURIComponent(path));
  }
});

test("remote, executable, network and malformed paths are not local image refs", () => {
  for (const source of ["https://example.com/image.png", "javascript:alert(1)", "data:image/png;base64,AA", "//server/share.png", String.raw`\\server\share.png`, "file://server/share.png", "C:relative.png", "../image.png", "%ZZ", "C:/image%00.png", "C:/image\n.png"]) {
    assert.equal(absoluteImagePath(source), null, source);
  }
});

test("the image transformer preserves ordinary links, relative and remote images", () => {
  const tree = { type: "root", children: [
    { type: "link", url: "C:/file.md" },
    { type: "image", url: "relative.png" },
    { type: "image", url: "https://example.com/image.png" },
  ] };
  const original = structuredClone(tree);
  remarkLocalImagePaths()(tree);
  assert.deepEqual(tree, original);
});

test("spaced workspace image destinations keep the directory and underscored filename through linkification", () => {
  const processor = unified().use(remarkParse).use(remarkLocalImagePaths).use(remarkChatFileLinks("X:/fiction"));
  const filename = "Toy_X_pose_202_sketch_00008_.png";
  for (const [destination, expected] of [
    ["render bin/sub/" + filename, "render bin/sub/" + filename],
    ["render bin\\_set\\" + filename, "render bin/_set/" + filename],
    ["render/图 片 (1).png", "render/图 片 (1).png"],
    ["sample image.png", "sample image.png"],
  ]) {
    const source = "![" + filename + "](" + destination + ")";
    const tree = processor.runSync(processor.parse(source), source);
    const children = tree.children[0].children;
    assert.equal(children.length, 1, source);
    assert.equal(children[0].type, "image", source);
    assert.equal(children[0].alt, filename);
    assert.equal(markdownImageFileTarget(children[0].url, "X:/fiction", "docs"), expected);
  }
});

test("a linked image keeps a spaced local preview and the wrapper's own destination", () => {
  const processor = unified().use(remarkParse).use(remarkLocalImagePaths).use(remarkChatFileLinks());
  const source = "[![Preview](render bin/sub/preview_00008_.png)](full/size_00008_.png)";
  const tree = processor.runSync(processor.parse(source), source);
  const link = tree.children[0].children[0];
  assert.equal(link.url, "full/size_00008_.png");
  assert.equal(link.children[0].type, "image");
  assert.equal(link.children[0].url, "render bin/sub/preview_00008_.png");
});

test("local image lookup uses one decoded path and retains workspace containment", () => {
  for (const [source, expected] of [
    ["file:///D:/Project/图%20%23%5B1%5D%25.png", "D:/Project/图 #[1]%.png"],
    ["file:///D:/Project/图%2520.png", "D:/Project/图%20.png"],
    ["<\\D:\\Project\\.tmp\\#1\\[结果]\\图 100%.png>", "\\D:\\Project\\.tmp\\#1\\[结果]\\图 100%.png"],
    ["/d:\\.tmp/图%20%231.png", "/d:\\.tmp/图 #1.png"],
  ]) {
    const markdown = "![result](" + source + ")";
    const processor = unified().use(remarkParse).use(remarkLocalImagePaths);
    const tree = processor.runSync(processor.parse(markdown), markdown);
    const image = tree.children[0].children[0];
    assert.equal(image.type, "image", markdown);
    assert.equal(image.url, encodeURIComponent(expected), markdown);
    assert.equal(markdownImageFileTarget(image.url, "D:/Project"), expected);
  }
  assert.equal(markdownImageFileTarget("./图%20片.png", "D:/Project", "docs"), "docs/图 片.png");
  assert.equal(markdownImageFileTarget("../../outside.png", "D:/Project", "docs"), null);
  for (const source of ["//server/share.png", "\\\\server\\share.png", "\\server\\share.png", "/\\server/share.png", "file://server/a.png", "https://example.com/image.png", "data:image/png,AA"]) {
    assert.equal(markdownImageFileTarget(source, "D:/Project"), null, source);
  }
});

test("Windows image destinations keep backslashes before ASCII punctuation (issue #2859)", () => {
  const processor = unified().use(remarkParse).use(remarkLocalImagePaths);

  for (const [markdown, expected] of [
    [
      String.raw`![cup](C:\Users\Alice\.pi-desktop\scratch\cup.png)`,
      String.raw`C:\Users\Alice\.pi-desktop\scratch\cup.png`,
    ],
    [
      String.raw`![cup](<C:\Users\Alice\.pi-desktop\dir name\cup 1.png> "t")`,
      String.raw`C:\Users\Alice\.pi-desktop\dir name\cup 1.png`,
    ],
    [
      String.raw`![cup](C:\\Users\\Alice\\.pi-desktop\\scratch\\cup.png)`,
      String.raw`C:\Users\Alice\.pi-desktop\scratch\cup.png`,
    ],
  ]) {
    const tree = processor.runSync(processor.parse(markdown), markdown);
    const image = tree.children[0].children[0];
    assert.equal(image.type, "image");
    assert.equal(decodeURIComponent(image.url), expected, markdown);
  }

  // UNC paths remain excluded from local image encoding.
  const uncMarkdown = String.raw`![net](\\server\share\.hidden\cup.png)`;
  const uncTree = processor.runSync(processor.parse(uncMarkdown), uncMarkdown);
  const uncImage = uncTree.children[0].children[0];
  assert.equal(uncImage.url, String.raw`\server\share.hidden\cup.png`);
});
