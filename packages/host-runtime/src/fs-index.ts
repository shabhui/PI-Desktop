import { spawn } from "node:child_process";
import { opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  fuzzyMatchPath,
  selectBestMatches,
  type FsIndexEntry,
  type FsIndexResult,
} from "@pi-desktop/shared";
import { isIgnoredName } from "./workspace-files.js";

/**
 * Workspace file index for the composer "@" menu (D124, ADR 0024).
 *
 * Served from the main process like the files tab (ADR 0019): user-driven
 * browsing must not round-trip agent tools or permission prompts. The index
 * prefers `git ls-files` for exact gitignore semantics and falls back to a
 * bounded walk over the panel's ignore set. The renderer fuzzy-filters the
 * snapshot itself; when the snapshot is truncated, a query is also answered
 * here from the full listing (D669).
 */

export const FS_INDEX_MAX_ENTRIES = 8000;
/** Most entries a query searches when the snapshot is truncated. */
const FS_SEARCH_MAX_ENTRIES = 200_000;
/** The composer menu shows at most this many file rows. */
const FS_SEARCH_MAX_RESULTS = 50;
/** `fuzzyMatchPath` lowercases the query once per entry. */
const FS_SEARCH_MAX_QUERY = 256;
const SEARCH_WALK_TIMEOUT_MS = 2000;
const CHAT_WALK_TIMEOUT_MS = 12_000;
const CHAT_WALK_CONCURRENCY = 8;
const CACHE_TTL_MS = 15_000;
const GIT_TIMEOUT_MS = 4000;
const MAX_GIT_BUFFER = 32 * 1024 * 1024;

/** Shallow-first entries; `complete` is false when a cap or timeout cut them short. */
type Listing = { entries: FsIndexEntry[]; complete: boolean };
type CacheSlot = {
  at: number;
  index: FsIndexResult;
  listing: Listing;
  /** The listing came from the snapshot-sized walk, so a query may deepen it. */
  walked: boolean;
  deeper?: Promise<Listing>;
  chatFiles?: Promise<Map<string, FsIndexEntry[]> | null>;
};
const cache = new Map<string, CacheSlot>();

function hasIgnoredSegment(path: string): boolean {
  for (const segment of path.split("/")) {
    if (isIgnoredName(segment)) return true;
  }
  return false;
}

/** `git ls-files -co --exclude-standard -z`, null when git is unusable. */
function gitListFiles(root: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    const child = spawn(
      "git",
      ["ls-files", "-co", "--exclude-standard", "-z"],
      { cwd: root, env: process.env },
    );
    let out = "";
    let failed = false;
    let settled = false;
    const finish = (files: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(files);
    };
    const timer = setTimeout(() => {
      failed = true;
      // Settle at the deadline: a descendant that inherited stdout may never emit close.
      finish(null);
      child.kill();
      child.stdout.destroy();
      child.stderr?.destroy();
    }, GIT_TIMEOUT_MS);
    // A filename's UTF-8 bytes can straddle stdout chunks.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.length > MAX_GIT_BUFFER) {
        failed = true;
        finish(null);
        child.kill();
        child.stdout.destroy();
        child.stderr?.destroy();
      }
    });
    child.on("error", () => {
      finish(null);
    });
    child.on("close", (code) => {
      if (failed || code !== 0) return finish(null);
      finish(out.split("\0").filter((p) => p.length > 0));
    });
  });
}

/** Bounded recursive walk honoring the files-tab ignore set. */
async function walkFiles(
  root: string,
  budget: number,
  deadline = Number.POSITIVE_INFINITY,
  concurrency = 1,
): Promise<{ files: string[]; dirs: string[]; exhausted: boolean }> {
  const files: string[] = [];
  const dirs: string[] = [];
  let exhausted = false;
  const queue: string[] = [""];
  async function visit(rel: string) {
    let directory;
    try {
      directory = await opendir(join(root, rel), { bufferSize: 128 });
    } catch {
      return;
    }
    for await (const dirent of directory) {
      if (exhausted || Date.now() > deadline || files.length + dirs.length >= budget) {
        exhausted = true;
        return;
      }
      if (isIgnoredName(dirent.name)) continue;
      const childRel = rel ? `${rel}/${dirent.name}` : dirent.name;
      // Symlinks are skipped: the snapshot must never cycle or leave root.
      if (dirent.isDirectory()) {
        dirs.push(childRel);
        queue.push(childRel);
      } else if (dirent.isFile()) {
        files.push(childRel);
      }
    }
  }
  let next = 0;
  while (!exhausted && next < queue.length) {
    if (Date.now() > deadline) {
      exhausted = true;
      break;
    }
    const batch = queue.slice(next, next + concurrency);
    next += batch.length;
    await Promise.all(batch.map(visit));
  }
  return { files, dirs, exhausted };
}

function dirsFromFilePaths(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    let at = file.indexOf("/");
    while (at > 0) {
      dirs.add(file.slice(0, at));
      at = file.indexOf("/", at + 1);
    }
  }
  return [...dirs];
}

function depth(path: string): number {
  let count = 0;
  for (const ch of path) if (ch === "/") count += 1;
  return count;
}

/** Shallow entries first so truncation keeps the top-level tree visible. */
function compareEntries(a: FsIndexEntry, b: FsIndexEntry): number {
  const depthDelta = depth(a.path) - depth(b.path);
  if (depthDelta !== 0) return depthDelta;
  return a.path.localeCompare(b.path);
}

function toListing(files: string[], dirs: string[], complete: boolean): Listing {
  const entries: FsIndexEntry[] = [
    ...dirs.map((path): FsIndexEntry => ({ path, kind: "dir" })),
    ...files.map((path): FsIndexEntry => ({ path, kind: "file" })),
  ].sort(compareEntries);
  if (entries.length > FS_SEARCH_MAX_ENTRIES) {
    return { entries: entries.slice(0, FS_SEARCH_MAX_ENTRIES), complete: false };
  }
  return { entries, complete };
}

async function walkListing(root: string, budget: number, deadline?: number): Promise<Listing> {
  const walked = await walkFiles(root, budget, deadline);
  return toListing(walked.files, walked.dirs, !walked.exhausted);
}

async function buildSlot(root: string): Promise<CacheSlot> {
  const viaGit = await gitListFiles(root);
  let listing: Listing;
  if (viaGit) {
    // -o lists untracked-but-not-ignored files; repos without a .gitignore
    // would still surface build output, so the panel ignore set applies too.
    const files = viaGit.filter((p) => !hasIgnoredSegment(p));
    listing = toListing(files, dirsFromFilePaths(files), true);
  } else {
    listing = await walkListing(root, FS_INDEX_MAX_ENTRIES + 1, Date.now() + SEARCH_WALK_TIMEOUT_MS);
  }
  const { entries, complete } = listing;
  const index =
    entries.length > FS_INDEX_MAX_ENTRIES
      ? { entries: entries.slice(0, FS_INDEX_MAX_ENTRIES), truncated: true }
      : { entries, truncated: !complete };
  return { at: Date.now(), index, listing, walked: !viaGit };
}

/** TTL-cached workspace listing; concurrent calls share one build. */
const pending = new Map<string, Promise<CacheSlot>>();

function slotFor(root: string): Promise<CacheSlot> {
  const cached = cache.get(root);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return Promise.resolve(cached);
  const inFlight = pending.get(root);
  if (inFlight) return inFlight;
  const build = buildSlot(root)
    .then((slot) => {
      cache.set(root, slot);
      // A large tree's listing is held for the TTL only, not until the next build.
      setTimeout(() => {
        if (cache.get(root) === slot) cache.delete(root);
      }, CACHE_TTL_MS).unref();
      return slot;
    })
    .finally(() => {
      pending.delete(root);
    });
  pending.set(root, build);
  return build;
}

export async function getWorkspaceFileIndex(root: string): Promise<FsIndexResult> {
  return (await slotFor(root)).index;
}

async function indexChatFiles(root: string) {
  const result = await walkFiles(root, FS_SEARCH_MAX_ENTRIES, Date.now() + CHAT_WALK_TIMEOUT_MS, CHAT_WALK_CONCURRENCY);
  if (result.exhausted) return null;
  const groups = new Map<string, FsIndexEntry[]>();
  for (let index = 0; index < result.files.length; index++) {
    if (index && index % 4096 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    const path = result.files[index]!;
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    const entry: FsIndexEntry = { path, kind: "file" };
    const group = groups.get(name);
    if (group) group.push(entry);
    else groups.set(name, [entry]);
  }
  return groups;
}

export async function getWorkspaceFileListing(root: string, fileName?: string): Promise<Listing> {
  const slot = await slotFor(root);
  if (fileName && slot.walked && !slot.listing.complete) {
    const groups = await (slot.chatFiles ??= indexChatFiles(root));
    return { entries: groups?.get(fileName.toLowerCase()) ?? [], complete: groups !== null };
  }
  return slot.walked && !slot.listing.complete
    ? (slot.deeper ??= walkListing(
        root,
        FS_SEARCH_MAX_ENTRIES,
        Date.now() + SEARCH_WALK_TIMEOUT_MS,
      ))
    : slot.listing;
}

/**
 * The best `limit` entries for an "@" query over the whole listing, ranked
 * like the renderer ranks the snapshot. A truncated snapshot keeps the
 * shallowest entries, so deep files of a large tree can only be found here
 * (#1781). A listing from the snapshot-sized walk is deepened once per slot.
 */
export async function searchWorkspaceFiles(
  root: string,
  query: string,
  limit = FS_SEARCH_MAX_RESULTS,
): Promise<FsIndexResult> {
  const raw = query.trim().slice(0, FS_SEARCH_MAX_QUERY);
  const needle = sep === "\\" ? raw.replaceAll("\\", "/") : raw;
  if (!needle) return { entries: [], truncated: false };
  const prefixEnd = needle.lastIndexOf("/");
  if (prefixEnd > 0 && !isAbsolute(raw)) {
    const prefix = needle.slice(0, prefixEnd);
    const segments = prefix.split("/");
    if (segments.every((part) => part !== "" && part !== "." && part !== ".." && !isIgnoredName(part))) {
      const canonicalRoot = await realpath(root).catch(() => undefined);
      if (canonicalRoot) {
        const directory = join(canonicalRoot, prefix);
        const canonicalDirectory = await realpath(directory).catch(() => undefined);
        const actualPrefix = canonicalDirectory && relative(canonicalRoot, canonicalDirectory).split(sep).join("/");
        if (canonicalDirectory && actualPrefix && (sep === "\\"
          ? actualPrefix.toLowerCase() === prefix.toLowerCase()
          : actualPrefix === prefix)) {
          return rankListing(await getWorkspaceFileListing(canonicalDirectory), needle.slice(prefixEnd + 1), prefix, limit);
        }
      }
    }
  }
  return rankListing(await getWorkspaceFileListing(root), needle, "", limit);
}

async function rankListing(listing: Listing, needle: string, prefix: string, limit: number): Promise<FsIndexResult> {
  const best = needle ? await rankMatches(listing.entries, needle, limit) : listing.entries.slice(0, limit);
  return {
    entries: prefix ? best.map((entry) => ({ ...entry, path: `${prefix}/${entry.path}` })) : best,
    truncated: !listing.complete,
  };
}

async function rankMatches(entries: FsIndexEntry[], query: string, limit: number): Promise<FsIndexEntry[]> {
  const score = (hit: { entry: FsIndexEntry; score: number }) => ({ score: hit.score, text: hit.entry.path });
  const batchSize = 4096;
  let best: Array<{ entry: FsIndexEntry; score: number }> = [];
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    if (offset > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const batch = selectBestMatches(matchEntries(entries.slice(offset, offset + batchSize), query), limit, score);
    best = selectBestMatches([...best, ...batch], limit, score);
  }
  return best.map(({ entry }) => entry);
}

function* matchEntries(
  entries: FsIndexEntry[],
  query: string,
): Generator<{ entry: FsIndexEntry; score: number }> {
  for (const entry of entries) {
    const match = fuzzyMatchPath(query, entry.path, entry.kind);
    if (match) yield { entry, score: match.score };
  }
}
