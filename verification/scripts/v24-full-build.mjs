import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const scratch = path.resolve(process.env.PI_SCRATCH_DIR);
const stage = path.join(scratch, 'v24-full-stage');
const desktop = path.join(stage, 'apps/desktop');
const output = fs.mkdtempSync(path.join(scratch, 'v24-full-build-'));
const result = { status: 'running', stage, output, startedAt: new Date().toISOString(), checks: [] };
const receipt = path.join(scratch, 'v24-full-build-result.json');
const save = () => fs.writeFileSync(receipt, JSON.stringify(result, null, 2));
for (const rel of ['packages', 'apps/desktop/electron', 'apps/desktop/src', 'apps/desktop/out']) assert(!fs.lstatSync(path.join(stage, rel)).isSymbolicLink(), rel);
for (const name of ['shared', 'i18n', 'agent-runtime', 'agent-host', 'host-runtime']) {
  assert.equal(fs.realpathSync(path.join(desktop, 'node_modules/@pi-desktop', name)), fs.realpathSync(path.join(stage, 'packages', name)));
}
save();
const checks = [
  ['packages', path.join(stage, 'node_modules/typescript/bin/tsc'), ['-b', '--force', 'packages/shared', 'packages/i18n', 'packages/agent-runtime', 'packages/host-runtime'], stage, 240_000],
  ['desktop-typecheck', path.join(stage, 'node_modules/typescript/bin/tsc'), ['-p', 'apps/desktop/tsconfig.json', '--noEmit'], stage, 180_000],
  ['desktop-production', path.join(desktop, 'node_modules/electron-vite/bin/electron-vite.js'), ['build'], desktop, 240_000],
  ['runtime-bundle', path.join(stage, 'packages/agent-runtime/scripts/bundle.mjs'), [], stage, 180_000],
];
try {
  for (const [label, command, args, cwd, timeout] of checks) {
    const log = path.join(output, label + '.log');
    const fd = fs.openSync(log, 'wx');
    const start = Date.now();
    let run;
    try { run = spawnSync(process.execPath, [command, ...args], { cwd, env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true' }, stdio: ['ignore', fd, fd], timeout }); }
    finally { fs.closeSync(fd); }
    result.checks.push({ label, command, args, log, exitCode: run.status, durationMs: Date.now() - start, ...(run.error ? { error: String(run.error) } : {}) });
    save(); console.log(label, 'exit', run.status, log);
    assert.equal(run.status, 0, label + ' failed; inspect ' + log);
  }
  for (const rel of ['apps/desktop/out/main/index.js', 'apps/desktop/out/preload/index.cjs', 'apps/desktop/out/renderer/index.html', 'packages/agent-runtime/dist-bundle/sidecar.js']) assert(fs.statSync(path.join(stage, rel)).size > 0, rel);
  result.status = 'passed'; result.finishedAt = new Date().toISOString(); save();
  console.log('PASS', receipt);
} catch (error) {
  result.status = 'failed'; result.error = String(error); result.finishedAt = new Date().toISOString(); save(); throw error;
}
