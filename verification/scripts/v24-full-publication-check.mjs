import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const s = path.resolve(process.env.PI_SCRATCH_DIR);
const output = path.resolve('G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release/seven-area-v24-full-F6mtfD');
const evidence = path.join(output, 'verification');
const read = file => fs.readFileSync(file, 'utf8');
const load = file => JSON.parse(read(file));
const delivery = load(path.join(output, 'delivery-result.json'));
assert.deepEqual(delivery, load(path.join(s, 'v24-full-delivery-result.json')));
assert.equal(delivery.status, 'passed');
assert.deepEqual(delivery.remainingKnownBlockers, []);
assert.equal(delivery.installed, false);
assert.equal(delivery.realProfilesUsed, false);
assert(Object.values(delivery.gates).every(value => value === true));
assert.equal(path.dirname(delivery.installer), output);
assert(fs.lstatSync(delivery.installer).isFile());
assert.equal(fs.statSync(delivery.installer).size, delivery.installerBytes);
assert.equal(delivery.installerBytes, 121324838);
assert.equal(delivery.version, '0.24.0-beta.1');
assert.equal(delivery.schemaVersion, 34);

const freeze = load(path.join(evidence, 'v24-full-source-freeze.json'));
assert.equal(freeze.files.length, delivery.sourceFiles);
for (const rel of freeze.files) assert(fs.lstatSync(path.join(delivery.sources, rel)).isFile(), rel);
for (const [name, status] of [
  ['v24-full-build-result.json', 'passed'],
  ['v24-full-package-result.json', 'installer-built'],
  ['v24-full-installer-payload-result.json', 'payload-verified'],
  ['v24-full-pack-smoke-result.json', 'passed'],
  ['v24-full-runtime-smoke-result.json', 'passed'],
  ['v24-full-retention-result.json', 'passed'],
]) {
  const archived = load(path.join(evidence, name));
  assert.equal(archived.status, status, name);
  assert.deepEqual(archived, load(path.join(s, name)), name);
}
assert(fs.readFileSync(path.join(evidence, 'v24-node-parent-acceptance.md')).equals(fs.readFileSync(path.join(s, 'v24-node-parent-acceptance.md'))));

const document = read(path.join(output, 'DELIVERY.md'));
const links = [...document.matchAll(/\]\(([^)]+)\)/g)].map(match => match[1]);
assert(links.length > 0);
for (const link of links) {
  assert(path.resolve(link).startsWith(output + path.sep), link);
  assert(fs.lstatSync(link).isFile(), link);
}
for (const fragment of ['121,324,838', '1363 passed, 0 failed', '297 selector-excluded', 'schema **34**', 'not a standalone repository', 'not been run over the current application']) assert(document.includes(fragment), fragment);

const extraFiles = [
  ['pi-seven-area-optimization-handoff.md', 'pi-seven-area-optimization-handoff.md'],
  ['v24-full-deliver.log', 'v24-full-deliver.log'],
  ['v24-full-publication-check.mjs', 'scripts/v24-full-publication-check.mjs'],
];
for (const [from, to] of extraFiles) {
  assert(fs.lstatSync(path.join(s, from)).isFile());
  assert(!fs.existsSync(path.join(evidence, to)), to);
}
for (const [from, to] of extraFiles) {
  const bytes = fs.readFileSync(path.join(s, from));
  fs.writeFileSync(path.join(evidence, to), bytes, { flag: 'wx' });
  assert(fs.readFileSync(path.join(evidence, to)).equals(bytes));
}

const result = {
  status: 'passed', checkedAt: new Date().toISOString(), installer: delivery.installer,
  installerBytes: delivery.installerBytes, installerMiB: Number((delivery.installerBytes / 1024 / 1024).toFixed(1)),
  sourceFilesPresent: freeze.files.length, documentationFileLinks: links.length,
  finalRecordsCopied: extraFiles.length, receiptIdentityAndStatus: true,
  applicationTestsRerun: false, knownBlockers: [],
};
fs.writeFileSync(path.join(evidence, 'publication-result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
fs.writeFileSync(path.join(s, 'v24-full-publication-result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
console.log(JSON.stringify(result));
