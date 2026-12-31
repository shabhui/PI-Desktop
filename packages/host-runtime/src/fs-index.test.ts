import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { resolveChatFileRef } from "./chat-ref-resolve.js";
import {
  FS_INDEX_MAX_ENTRIES,
  getWorkspaceFileIndex,
  getWorkspaceFileListing,
  searchWorkspaceFiles,
} from "./fs-index.js";

const DEEP_SCRIPT = "Assets/_Game/Scripts/Gameplay/Player/Controllers/FeatureController.cs";

const temps: string[] = [];
afterAll(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function writeFiles(root: string, paths: string[]): void {
  // Keep fixture creation synchronous so a timeout cannot race cleanup with pending writes.
  const files = paths.map((path) => join(root, path));
  for (const directory of new Set(files.map((file) => dirname(file)))) {
    mkdirSync(directory, { recursive: true });
  }
  for (const file of files) {
    writeFileSync(file, "x");
  }
}

/** A Unity-like tree: more shallow assets than the snapshot holds, one deep script. */
async function largeTree(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temps.push(root);
  const assets = Array.from(
    { length: FS_INDEX_MAX_ENTRIES + 100 },
    (_, index) => `Assets/Art/Group${Math.floor(index / 300)}/asset_${index}.png`,
  );
  writeFiles(root, [...assets, DEEP_SCRIPT, "node_modules/pkg/FeatureController.cs"]);
  return root;
}

function gitAvailable(): boolean {
  return spawnSync("git", ["--version"]).status === 0;
}

it("can resolve a deep image after interactive search times out, without picking duplicates", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-slow-project-"));
  temps.push(root);
  const filename = "scene_test_00017_.png";
  const nested = "large/render/set/v2/frames/take1/" + filename;
  writeFiles(root, [nested, "one/other.png", "two/other.png", "node_modules/" + filename,
    ...Array.from({ length: 32 }, (_, index) => "asset-" + index + ".txt")]);
  const roots = { project: [{ path: root, name: "project", primary: true }] };
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now += 75);
  try {
    expect((await getWorkspaceFileIndex(root)).truncated).toBe(true);
    expect((await getWorkspaceFileListing(root)).complete).toBe(false);
    const [bare, suffix, duplicate] = await Promise.all([
      resolveChatFileRef(filename, roots), resolveChatFileRef("frames/take1/" + filename, roots),
      resolveChatFileRef("other.png", roots),
    ]);
    expect(bare?.relativePath).toBe(nested);
    expect(suffix?.relativePath).toBe(nested);
    expect(duplicate).toBeNull();
    expect(await resolveChatFileRef("wrong/" + filename, roots)).toBeNull();
  } finally {
    clock.mockRestore();
  }
});

it("finds a deep file that the truncated snapshot leaves out", async () => {
  const root = await largeTree("pi-fs-search-walk-");

  const index = await getWorkspaceFileIndex(root);
  expect(index.truncated).toBe(true);
  expect(index.entries).toHaveLength(FS_INDEX_MAX_ENTRIES);
  expect(index.entries.some((entry) => entry.path === DEEP_SCRIPT)).toBe(false);

  const reference = await resolveChatFileRef("FeatureController.cs", {
    project: [{ path: root, name: "project", primary: true }],
  });
  expect(reference?.relativePath).toBe(DEEP_SCRIPT);

  const found = await searchWorkspaceFiles(root, "FeatureController");
  expect(found.truncated).toBe(false);
  expect(found.entries[0]).toEqual({ path: DEEP_SCRIPT, kind: "file" });
  expect(found.entries.some((entry) => entry.path.startsWith("node_modules/"))).toBe(false);
});

it("searches a git repository's full listing and keeps its ignore rules", async (ctx) => {
  if (!gitAvailable()) ctx.skip();
  const root = await largeTree("pi-fs-search-git-");
  const deepReport = "deep/nested/reports/archive/report.md";
  await writeFiles(root, ["Generated/FeatureController.cs", "shallow/report.md", deepReport]);
  await writeFile(join(root, ".gitignore"), "Generated/\n");
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);

  const index = await getWorkspaceFileIndex(root);
  expect(index.truncated).toBe(true);
  expect(index.entries.some((entry) => entry.path === DEEP_SCRIPT)).toBe(false);

  const roots = { project: [{ path: root, name: "project", primary: true }] };
  expect(index.entries.some((entry) => entry.path === "shallow/report.md")).toBe(true);
  expect(index.entries.some((entry) => entry.path === deepReport)).toBe(false);
  expect(await resolveChatFileRef("report.md", roots)).toBeNull();
  expect((await resolveChatFileRef("FeatureController.cs", roots))?.relativePath).toBe(DEEP_SCRIPT);
  expect((await resolveChatFileRef("archive/report.md", roots))?.relativePath).toBe(deepReport);

  const found = await searchWorkspaceFiles(root, "FeatureController");
  expect(found.truncated).toBe(false);
  expect(found.entries.map((entry) => entry.path)).toEqual([DEEP_SCRIPT]);
});

it("resolves a typed directory prefix without including sibling matches", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-fs-scoped-"));
  temps.push(root);
  writeFiles(root, [DEEP_SCRIPT, "Assets/Sibling/FeatureController.cs"]);

  const result = await searchWorkspaceFiles(root, "Assets/_Game/Scripts/Gameplay/Player/Controllers/Feature");
  expect(result).toEqual({ entries: [{ path: DEEP_SCRIPT, kind: "file" }], truncated: false });
});

it("returns directories and honors the result limit", async () => {
  const root = await largeTree("pi-fs-search-limit-");

  const dirs = await searchWorkspaceFiles(root, "Controllers");
  expect(dirs.entries[0]).toEqual({
    path: "Assets/_Game/Scripts/Gameplay/Player/Controllers",
    kind: "dir",
  });

  const limited = await searchWorkspaceFiles(root, "asset_", 5);
  expect(limited.entries).toHaveLength(5);
});
