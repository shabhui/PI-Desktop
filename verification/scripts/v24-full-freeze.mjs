import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const scratch = path.resolve(process.env.PI_SCRATCH_DIR);
const stage = path.join(scratch, 'v24-full-stage');
const base = 'G:/pi/PI-Desktop-session-optimization';
const node = JSON.parse(fs.readFileSync(path.join(scratch, 'v24-node-changes-final.json')));
const extra = [
  'apps/desktop/electron/main/browser-cdp.ts', 'apps/desktop/electron/main/browser-host.ts',
  'apps/desktop/electron/main/browser-screenshot.ts', 'apps/desktop/electron/main/browser-view.ts',
  'apps/desktop/electron/main/open-attachment-video.ts',
  'apps/desktop/src/components/Markdown.tsx', 'apps/desktop/src/lib/latex-math.ts',
  'apps/desktop/src/lib/markdown-render-chunks.ts',
  'apps/desktop/test/browser-background-session.test.mjs', 'apps/desktop/test/browser-capture-resize.test.mjs',
  'apps/desktop/test/browser-screenshot.test.mjs', 'apps/desktop/test/browser-screenshot-delivery.test.mjs',
  'apps/desktop/test/helpers/browser-screenshot-fixture.mjs', 'apps/desktop/test/open-attachment-video.test.mjs',
  'apps/desktop/test/latex-math.test.mjs', 'apps/desktop/test/markdown-render-chunks.test.mjs',
  'crates/host-core/src/data_relocation.rs', 'crates/host-core/src/data_relocation/tests.rs',
  'crates/host-core/src/sessions.rs', 'crates/host-core/src/sessions/parity_tests.rs',
  'crates/host-core/src/rpc/mod.rs', 'crates/host-core/src/rpc/remote_tools.rs',
  'crates/host-core/src/rpc/remote_tools_tests.rs', 'crates/host-core/src/db/project_path_tests.rs',
];
const files = [...new Set([...node.changes.map(change => change.path), ...extra])].sort();
const snapshot = fs.mkdtempSync(path.join(scratch, 'v24-full-frozen-source-'));
const diffs = [];
for (const rel of files) {
  assert(!path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..'));
  const from = path.join(stage, rel), to = path.join(snapshot, rel);
  for (let current = from; current !== stage; current = path.dirname(current)) {
    assert(!fs.lstatSync(current).isSymbolicLink(), current);
  }
  const bytes = fs.readFileSync(from);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, bytes, { flag: 'wx' });
  assert(fs.readFileSync(to).equals(bytes));
  const original = path.join(base, rel);
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--text', '--', fs.existsSync(original) ? original : 'NUL', from], { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
  assert(result.status === 0 || result.status === 1, result.stderr || String(result.error));
  diffs.push(result.stdout);
}
const diff = path.join(scratch, 'v24-full-frozen-source.diff');
fs.writeFileSync(diff, diffs.join('\n'));
const receipt = { status: 'frozen', stage, base, baseHead: 'e92827e111774bdf9deea034055ff25950246941',
  baseNote: 'Read-only .24 source includes pre-existing provider-concurrency changes; this is not a clean-HEAD diff.',
  createdAt: new Date().toISOString(), owner: 'parent', snapshot, diff, files };
fs.writeFileSync(path.join(scratch, 'v24-full-source-freeze.json'), JSON.stringify(receipt, null, 2));
console.log('FROZEN', files.length, snapshot);
