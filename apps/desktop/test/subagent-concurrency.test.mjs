import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Keep the existing Vitest mocks while making both suites part of desktop's
// standard `node --test test/*.test.mjs` entry point. No package build is needed.
test("subagent concurrency settings and launch regressions", { timeout: 120_000 }, (t) => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const scratch = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-subagent-concurrency-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const suites = [
    "apps/desktop/test/subagent-concurrency-config.test.ts",
    "apps/desktop/test/subagent-concurrency-launch.test.ts",
  ];
  const configPath = join(scratch, "vitest.config.mjs");
  const reportPath = join(scratch, "results.json");
  writeFileSync(configPath, `export default ${JSON.stringify({
    root,
    cacheDir: join(scratch, "vite-cache"),
    resolve: {
      alias: ["shared", "agent-runtime", "i18n"].map((name) => ({
        find: `@pi-desktop/${name}`,
        replacement: join(root, "packages", name, "src", "index.ts"),
      })),
    },
    test: { include: suites, maxWorkers: 1, fileParallelism: false, cache: false },
  })};\n`);
  const env = { ...process.env, PI_SCRATCH_DIR: scratch, FORCE_COLOR: "0" };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    join(root, "packages", "agent-runtime", "node_modules", "vitest", "vitest.mjs"),
    "run", "--config", configPath, "--configLoader", "native",
    "--reporter=json", "--outputFile", reportPath,
  ], { cwd: root, env, encoding: "utf8", timeout: 90_000, maxBuffer: 2 * 1024 * 1024 });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  assert.equal(result.error, undefined, output);
  assert.equal(result.status, 0, output);

  // Do not accept a green subprocess that accidentally filtered out a suite.
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.success, true, output);
  assert.equal(report.testResults.length, suites.length, output);
  for (const suite of suites) {
    const entry = report.testResults.find((item) => item.name.replaceAll("\\", "/").endsWith(`/${suite}`));
    assert.ok(entry, `Missing Vitest suite: ${suite}`);
    assert.ok(entry.assertionResults.length > 0, `No tests executed: ${suite}`);
    assert.ok(entry.assertionResults.every((item) => item.status === "passed"), `Incomplete suite: ${suite}`);
    t.diagnostic(`${suite}: ${entry.assertionResults.length} tests passed`);
  }
});
