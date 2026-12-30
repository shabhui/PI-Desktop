// Exercise real Host search admission against an isolated, wide, no-hit tree.
import assert from "node:assert/strict";
import { link, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { configureSession, createSession } from "./e2e/session.mjs";
import { waitFor } from "./e2e/wait.mjs";

await withScenario("large-search", async ({ host, workspace }) => {
  const session = await createSession(host, workspace, "Search and file I/O");
  await configureSession(host, session, "agent", "auto");
  await writeFile(join(workspace, "probe.txt"), "independent\n");
  for (let i = 0; i < 64; i++) {
    const dir = join(workspace, "tree", String(i));
    await mkdir(dir, { recursive: true });
    const sample = join(dir, "0.txt");
    await writeFile(sample, "plain line\n".repeat(4096));
    await Promise.all(Array.from({ length: 127 }, (_, j) => link(sample, join(dir, `${j + 1}.txt`))));
  }
  const run = (toolName, toolCallId, args, timeoutMs) => host.call("tools.execute", {
    sessionId: session.id, mode: "agent", toolName, toolCallId, args, timeoutMs,
  }, 15000);
  const health = async () => (await host.call("app.health", {}, 2000)).toolBudget;
  const searches = Array.from({ length: 8 }, (_, i) => run(i % 2 ? "Glob" : "Grep", `search-${i}`,
    { path: "tree", pattern: i % 2 ? "**/*.absent" : "absent" }, 250));
  const results = Promise.all(searches);
  await waitFor(async () => (await health()).queued > 0, 3000, "search contention", 5);
  const start = performance.now();
  const read = await run("Read", "direct-read", { path: "probe.txt" });
  const readMs = Math.round(performance.now() - start);
  assert.equal(read.ok, true);
  assert.match(read.content.content, /independent/);
  assert.ok((await health()).queued > 0, "Read waited behind the entire search queue");
  const write = run("Write", "write-after-search", { path: "probe.txt", content: "saved\n" });
  const completed = await results;
  for (const result of completed) {
    assert.equal(result.ok, true, JSON.stringify(result.content));
    assert.equal(result.content.count, 0);
  }
  const partial = completed.filter(r => r.content.truncated);
  assert.ok(partial.length > 0);
  for (const result of partial) assert.match(result.content.notice, /incomplete/);
  assert.equal((await write).ok, true);
  assert.equal(await readFile(join(workspace, "probe.txt"), "utf8"), "saved\n");
  const idle = await health();
  for (const key of ["active", "queued", "reads", "mutations"]) assert.equal(idle[key], 0);
  console.log(`PASS 8192 entries, 8 searches, ${partial.length} bounded partials, Read ${readMs}ms while queued, Write persisted, budget drained`);

  const flat = join(workspace, "flat");
  await mkdir(flat);
  for (let i = 0; i < 20000; i += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, j) => writeFile(join(flat, `${i + j}.txt`), "x1Z\n")));
  }
  const target = "zz[1].txt";
  await writeFile(join(flat, target), "x[1].\n");
  const lookup = performance.now();
  const exact = await run("Glob", "exact", { mode: "exact", path: "flat", pattern: target });
  assert.deepEqual(exact.content.matches, [`flat/${target}`]);
  const lookupMs = Math.round(performance.now() - lookup);
  const seen = new Set();
  let offset = 0;
  let listMs = 0;
  const listingStart = performance.now();
  for (let i = 0; i < 40; i++) {
    const page = await run("Glob", `flat-list-${i}`, { mode: "list", path: "flat", pattern: "*", offset, limit: 1000 });
    assert.ok(page.ok);
    if (!i) listMs = Math.round(performance.now() - listingStart);
    if (i === 1) {
      const retries = await Promise.all([0, 1].map(index => run("Glob", `retry-list-${index}`,
        { mode: "list", path: "flat", pattern: "*", offset, limit: 1000 })));
      for (const retry of retries) {
        assert.ok(retry.ok);
        assert.deepEqual(retry.content.matches, page.content.matches);
        assert.equal(retry.content.nextOffset, page.content.nextOffset);
      }
    }
    for (const path of page.content.matches) {
      assert.ok(!seen.has(path), `duplicate ${path}`);
      seen.add(path);
    }
    if (!page.content.truncated) break;
    assert.ok(page.content.nextOffset > offset);
    offset = page.content.nextOffset;
  }
  assert.equal(seen.size, 20001);
  assert.ok(seen.has(`flat/${target}`));
  const listingMs = Math.round(performance.now() - listingStart);
  const scan = performance.now();
  let scanOffset = 0;
  let pages = 0;
  const hits = [];
  do {
    const result = await run("Grep", `flat-scan-${pages++}`, {
      path: "flat", pattern: "x[1].", literal: true, scanOffset, scanLimit: 4000,
    });
    assert.ok(result.ok);
    hits.push(...result.content.matches);
    if (!result.content.truncated) break;
    assert.ok(pages < 40 && result.content.nextScanOffset > scanOffset);
    scanOffset = result.content.nextScanOffset;
  } while (true);
  assert.deepEqual(hits.map(hit => hit.path), [`flat/${target}`]);
  console.log(`PASS 20001 files, exact ${lookupMs}ms, first 1000 listed ${listMs}ms, full listing with concurrent retries ${listingMs}ms, no duplicate or missing entries, literal match in ${pages} pages (${Math.round(performance.now() - scan)}ms)`);
}, resolveHostBinary(), process.env.PI_SCRATCH_DIR ?? tmpdir(), PROTOCOL_VERSION);
