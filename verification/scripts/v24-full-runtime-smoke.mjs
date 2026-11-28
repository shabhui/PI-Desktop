import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const scratch = path.resolve(process.env.PI_SCRATCH_DIR);
const payload = JSON.parse(fs.readFileSync(path.join(scratch, 'v24-full-installer-payload-result.json')));
assert.equal(payload.status, 'payload-verified');
const output = fs.mkdtempSync(path.join(scratch, 'v24-full-runtime-smoke-'));
for (const name of ['home', 'roaming', 'local', 'temp', 'data', 'logs']) fs.mkdirSync(path.join(output, name));
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: path.join(output, 'home'), USERPROFILE: path.join(output, 'home'), APPDATA: path.join(output, 'roaming'), LOCALAPPDATA: path.join(output, 'local'), TMP: path.join(output, 'temp'), TEMP: path.join(output, 'temp'), PI_DESKTOP_DATA_DIR: path.join(output, 'data'), PI_MASQ_LOG_DIR: path.join(output, 'logs'), PI_MASQ_CONTROL_HOST: '127.0.0.1', PI_MASQ_CONTROL_PORT: '9', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost,127.0.0.1' };
const child = spawn(payload.executable, [path.join(payload.extracted, 'resources/agent-runtime/sidecar.js')], { cwd: output, env, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '', stdout = '', nextId = 1;
const pending = new Map();
child.stderr.on('data', chunk => { stderr += chunk; });
child.stdout.on('data', chunk => { stdout += chunk; });
const exit = new Promise((resolve, reject) => { child.once('exit', (code, signal) => resolve({ code, signal })); child.once('error', reject); });
const lines = createInterface({ input: child.stdout });
lines.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id); clearTimeout(waiter.timer);
  if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
  else waiter.resolve(message.result);
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error('runtime timeout: ' + method)); }, 12_000);
  pending.set(id, { resolve, reject, timer });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const deadline = setTimeout(() => child.kill(), 30_000);
try {
  assert.deepEqual(await call('sidecar.health'), { ok: true, runtimes: 0 });
  assert.deepEqual(await call('sidecar.configure'), { ok: true, mode: 'host-proxy' });
  assert.deepEqual(await call('provider.concurrencyLimit', { providerId: 'synthetic-provider', maxConcurrentRequests: 2, updatedAt: '2026-11-27T00:00:00Z' }), { ok: true });
  assert.deepEqual(await call('sidecar.health'), { ok: true, runtimes: 0 });
  child.stdin.end();
  const ended = await exit;
  assert.equal(ended.code, 0, stderr);
  assert(!/bootstrap failed|unhandled|ERR_MODULE_NOT_FOUND|SyntaxError/.test(stderr), stderr);
  const result = { status: 'passed', executable: payload.executable, output, exit: ended, bootstrapLoaded: true, health: true, configure: true, providerConcurrency: true };
  fs.writeFileSync(path.join(scratch, 'v24-full-runtime-smoke-result.json'), JSON.stringify(result, null, 2));
  console.log('PASS', JSON.stringify(result));
} finally {
  clearTimeout(deadline); lines.close();
  for (const waiter of pending.values()) clearTimeout(waiter.timer);
  if (child.exitCode === null) child.kill();
  fs.writeFileSync(path.join(output, 'stdout.log'), stdout); fs.writeFileSync(path.join(output, 'stderr.log'), stderr);
}
