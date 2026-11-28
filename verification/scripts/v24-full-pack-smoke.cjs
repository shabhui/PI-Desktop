const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const p = require('node:path');
const scratch = p.resolve(process.env.PI_SCRATCH_DIR);
const payload = JSON.parse(fs.readFileSync(p.join(scratch, 'v24-full-installer-payload-result.json')));
assert.equal(payload.status, 'payload-verified');
assert(p.resolve(payload.extracted).startsWith(scratch + p.sep));
const isolated = fs.mkdtempSync(p.join(scratch, 'v24-full-boot-'));
const tmp = p.join(isolated, 'temp');
for (const dir of ['temp', 'user-data', 'home', 'roaming', 'local', 'agents']) fs.mkdirSync(p.join(isolated, dir));
const data = fs.mkdtempSync(p.join(tmp, 'pi-desktop-boot-'));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, OS: 'Windows_NT', PATH: [p.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';'), PATHEXT: '.EXE;.COM;.BAT;.CMD', TEMP: tmp, TMP: tmp, TMPDIR: tmp, HOME: p.join(isolated, 'home'), USERPROFILE: p.join(isolated, 'home'), APPDATA: p.join(isolated, 'roaming'), LOCALAPPDATA: p.join(isolated, 'local'), PI_DESKTOP_AGENTS_DIR: p.join(isolated, 'agents'), PI_DESKTOP_DATA_DIR: data, PI_DESKTOP_BOOT_PROBE: '1', PI_DESKTOP_START_MAXIMIZED: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
const child = spawn(payload.executable, [`--user-data-dir=${p.join(isolated, 'user-data')}`, '--proxy-server=http://127.0.0.1:9'], { cwd: isolated, env, stdio: ['ignore', 'pipe', 'pipe'] });
console.log('SMOKE_PID', child.pid, 'DATA', data);
let stdout = '', stderr = '';
child.stdout.on('data', b => { stdout += String(b); });
child.stderr.on('data', b => { stderr += String(b); });
const deadline = setTimeout(() => { console.error('Candidate did not exit within 55s'); child.kill(); }, 55000);
child.once('error', error => { clearTimeout(deadline); console.error(error); process.exitCode = 1; });
child.once('close', code => {
  clearTimeout(deadline);
  fs.writeFileSync(p.join(isolated, 'stdout.log'), stdout); fs.writeFileSync(p.join(isolated, 'stderr.log'), stderr);
  try {
    const line = [...stdout.split(/\r?\n/), ...stderr.split(/\r?\n/)].find(l => l.startsWith('BOOT_PROBE '));
    assert(line, 'missing boot receipt');
    const b = JSON.parse(line.slice('BOOT_PROBE '.length)), s = b.sessionList;
    assert.equal(code, 0); assert.equal(b.ok, true, b.reason); assert.equal(b.version, payload.version); assert.equal(b.appName, 'PI-Desktop'); assert.equal(b.platform, 'win32'); assert.equal(b.maximized, true); assert.equal(b.menuCount, 0); assert.equal(b.ctrlRBlocked, true);
    assert.deepEqual(b.projectRemove, { ok: true, removed: false, sessionsRemoved: 0 });
    assert(s.complete && s.capabilitiesConsistent && s.returnedCount >= 800);
    assert.equal(s.listDurationsMs.length, 8);
    assert(Math.max(...s.listDurationsMs) < 1000 && s.maxMainGapMs < 1000 && s.heartbeatDurationsMs.length > 0 && Math.max(...s.heartbeatDurationsMs) < 1000);
    assert(fs.existsSync(p.join(data, 'pi.sqlite')));
    const result = { status: 'passed', executable: payload.executable, pid: child.pid, exitCode: code, isolated, version: b.version, hostProtocol: b.hostProtocol, sessions: s.returnedCount, listRounds: s.listDurationsMs.length, worstListMs: Math.max(...s.listDurationsMs), heartbeatGapMs: s.maxMainGapMs, preload: true, ctrlRBlocked: b.ctrlRBlocked };
    fs.writeFileSync(p.join(scratch, 'v24-full-pack-smoke-result.json'), JSON.stringify(result, null, 2)); console.log('PASS', JSON.stringify(result));
  } catch (error) { console.error(error.stack); console.error('ARTIFACTS', isolated); process.exitCode = 1; }
});
