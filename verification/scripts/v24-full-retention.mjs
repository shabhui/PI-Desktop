import fs from 'node:fs';
import p from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Host } from 'file:///G:/pi/PI-Desktop-session-optimization/scripts/e2e/host.mjs';
const scratch = p.resolve(process.env.PI_SCRATCH_DIR);
const pack = JSON.parse(fs.readFileSync(p.join(scratch, 'v24-full-package-result.json')));
const payload = JSON.parse(fs.readFileSync(p.join(scratch, 'v24-full-installer-payload-result.json')));
assert.equal(payload.status, 'payload-verified');
const isolated = fs.mkdtempSync(p.join(scratch, 'v24-full-retention-'));
for (const name of ['home', 'roaming', 'local', 'temp', 'data', 'agents']) fs.mkdirSync(p.join(isolated, name));
const env = { HOME: p.join(isolated, 'home'), USERPROFILE: p.join(isolated, 'home'), APPDATA: p.join(isolated, 'roaming'), LOCALAPPDATA: p.join(isolated, 'local'), TEMP: p.join(isolated, 'temp'), TMP: p.join(isolated, 'temp'), TMPDIR: p.join(isolated, 'temp'), PI_DESKTOP_AGENTS_DIR: p.join(isolated, 'agents'), HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost,127.0.0.1' };
const data = p.join(isolated, 'data');
const source = new Host(p.join(pack.source, 'resources/bin/pi-desktop-host-core.exe'), data, { env });
const candidate = new Host(p.join(payload.extracted, 'resources/bin/pi-desktop-host-core.exe'), data, { env });
const stamp = '2026-11-27T01:02:03.000Z';
const expected = [], sessions = [], handshakes = [], exits = [];
async function close(host, label) {
  host.child.stdin.end();
  const timer = setTimeout(() => host.child?.kill(), 10000);
  const result = await host.exitPromise.finally(() => clearTimeout(timer));
  assert.equal(result.code, 0, label + ': ' + host.stderr);
  fs.writeFileSync(p.join(isolated, label + '-stderr.log'), host.stderr);
  exits.push({ label, ...result }); await host.stop();
}
function schema() {
  const db = new DatabaseSync(p.join(data, 'pi.sqlite'), { readOnly: true });
  try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); }
}
async function verify(host, appended) {
  for (let index = 0; index < sessions.length; index++) {
    const { session } = await host.call('session.get', { id: sessions[index].id });
    assert.equal(session.id, sessions[index].id); assert.equal(session.title, sessions[index].title);
    const messages = expected[index];
    assert.equal(session.messages.length, messages.length);
    for (let n = 0; n < messages.length; n++) {
      for (const key of ['id', 'role', 'content', 'createdAt']) assert.equal(session.messages[n][key], messages[n][key], `${index}/${n}/${key}`);
      if (messages[n].attachments) {
        assert.deepEqual(session.messages[n].attachments, messages[n].attachments);
        assert.equal(fs.readFileSync(messages[n].attachments[0].ref, 'utf8'), 'Synthetic attachment retained across installation.\n');
      }
    }
  }
  const settings = await host.call('settings.get');
  assert.equal(settings.language, 'zh-CN'); assert.equal(settings.theme, 'light'); assert.equal(settings.enterToSend, false);
  console.log('RETAINED', JSON.stringify({ sessions: sessions.length, messages: expected.reduce((n, rows) => n + rows.length, 0), appended }));
}
try {
  handshakes.push(await source.start());
  await source.call('settings.set', { language: 'zh-CN', theme: 'light', enterToSend: false });
  for (let index = 0; index < 3; index++) {
    const { session } = await source.call('session.create', { title: 'Synthetic retention ' + index }); sessions.push(session);
    const { path: sessionScratch } = await source.call('session.getScratchPath', { sessionId: session.id });
    assert(p.resolve(sessionScratch).startsWith(data + p.sep));
    const attachment = p.join(sessionScratch, 'pasted', 'fixture.txt'); fs.mkdirSync(p.dirname(attachment), { recursive: true });
    fs.writeFileSync(attachment, 'Synthetic attachment retained across installation.\n');
    const messages = [
      { id: randomUUID(), role: 'user', content: 'Preserve synthetic user content / 中文 / 🧪', createdAt: stamp, attachments: [{ kind: 'file', name: 'fixture.txt', ref: attachment, mimeType: 'text/plain' }] },
      { id: randomUUID(), role: 'assistant', content: ('## Retained section\n\nLong **formatted** history.\n\n').repeat(200), createdAt: stamp },
    ];
    expected.push(messages);
    for (const message of messages) await source.call('session.appendMessage', { sessionId: session.id, message });
  }
  await verify(source, false); await close(source, 'source');
  const sourceSchema = schema(); assert.equal(sourceSchema, 34);
  handshakes.push(await candidate.start()); await verify(candidate, false);
  for (let index = 0; index < sessions.length; index++) {
    const message = { id: randomUUID(), role: 'assistant', content: 'Appended by extracted candidate.', createdAt: stamp };
    await candidate.call('session.appendMessage', { sessionId: sessions[index].id, message }); expected[index].push(message);
  }
  await verify(candidate, true); await close(candidate, 'candidate-first');
  handshakes.push(await candidate.start()); await verify(candidate, true); await close(candidate, 'candidate-restart');
  const candidateSchema = schema(); assert.equal(candidateSchema, sourceSchema);
  const result = { status: 'passed', isolated, originalHost: source.binary, extractedCandidateHost: candidate.binary, sourceSchema, candidateSchema, sessions: sessions.map(s => s.id), messages: 9, attachmentCount: 3, settingsPreserved: true, appendAndRestart: true, protocols: handshakes.map(h => h.protocolVersion), exits };
  fs.writeFileSync(p.join(scratch, 'v24-full-retention-result.json'), JSON.stringify(result, null, 2)); console.log('PASS', JSON.stringify(result));
} finally { await source.stop(); await candidate.stop(); }
