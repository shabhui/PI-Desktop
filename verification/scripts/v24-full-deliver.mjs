import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const s = path.resolve(process.env.PI_SCRATCH_DIR);
const load = name => JSON.parse(fs.readFileSync(path.join(s, name)));
const build = load('v24-full-build-result.json');
const pack = load('v24-full-package-result.json');
const payload = load('v24-full-installer-payload-result.json');
const boot = load('v24-full-pack-smoke-result.json');
const runtime = load('v24-full-runtime-smoke-result.json');
const retention = load('v24-full-retention-result.json');
const freeze = load('v24-full-source-freeze.json');
assert.equal(build.status, 'passed'); assert.equal(pack.status, 'installer-built');
assert.equal(payload.status, 'payload-verified');
for (const receipt of [boot, runtime, retention]) assert.equal(receipt.status, 'passed');
assert.equal(pack.installer, payload.installer);
assert.equal(boot.executable, payload.executable); assert.equal(runtime.executable, payload.executable);
assert.equal(retention.extractedCandidateHost, path.join(payload.extracted, 'resources/bin/pi-desktop-host-core.exe'));
assert.equal(retention.sourceSchema, 34); assert.equal(retention.candidateSchema, 34);
assert.equal(fs.statSync(pack.installer).size, payload.installerBytes);
const root = path.resolve('G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release');
const output = path.resolve(pack.output);
assert(output.startsWith(root + path.sep));
const receipts = path.join(output, 'verification');
const sources = path.join(output, 'source-changes');
assert(!fs.existsSync(receipts) && !fs.existsSync(sources));
fs.mkdirSync(receipts); fs.mkdirSync(sources);
function copy(from, to) {
  assert(fs.lstatSync(from).isFile());
  const bytes = fs.readFileSync(from);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, bytes, { flag: 'wx' });
  assert(fs.readFileSync(to).equals(bytes));
}
for (const rel of freeze.files) {
  const current = path.join(freeze.stage, rel), frozen = path.join(freeze.snapshot, rel);
  assert(fs.readFileSync(current).equals(fs.readFileSync(frozen)), 'source changed after freeze: ' + rel);
  copy(frozen, path.join(sources, rel));
}
const receiptFiles = [
  'v24-full-build-result.json', 'v24-full-package-result.json', 'v24-full-installer-payload-result.json',
  'v24-full-pack-smoke-result.json', 'v24-full-runtime-smoke-result.json', 'v24-full-retention-result.json',
  'v24-full-source-freeze.json', 'v24-full-frozen-source.diff', 'v24-node-parent-acceptance.md',
  'v24-host-followup-report.md', 'v24-known-fix-parity.md',
  'v24-full-build.log', 'v24-full-package.log', 'v24-full-installer-extract.log',
  'v24-full-pack-smoke.log', 'v24-full-runtime-smoke.log', 'v24-full-retention.log',
  'v24-parent-codemode-red.log', 'v24-parent-runtime-compatibility-green.log',
  'v24-node-report-main-history.log', 'v24-node-report-desktop-affected.log',
  'v24-node-report-host.log', 'v24-node-report-runtime.log',
  'v24-node-runtime-compatibility-pure-final-v3.log',
  'v24-browser-frozen-green.log', 'v24-full-parent-regressions.log',
  'v24-full-screenshot-delivery-green.log', 'v24-full-native-capture-result.json',
  'v24-host-native-smoke-result.json',
];
for (const rel of receiptFiles) copy(path.join(s, rel), path.join(receipts, rel));
for (const check of build.checks) copy(check.log, path.join(receipts, 'build', path.basename(check.log)));
for (const rel of ['followup-full-tests-v1.log', 'followup-fmt-v1.log', 'followup-clippy-v1.log', 'followup-release-v1.log']) {
  copy(path.join(s, 'v24-host-fixer', rel), path.join(receipts, 'host', rel));
}
for (const rel of ['v24-full-freeze.mjs', 'v24-full-build.mjs', 'v24-full-package.mjs', 'v24-full-installer-extract.cjs', 'v24-full-pack-smoke.cjs', 'v24-full-runtime-smoke.mjs', 'v24-full-retention.mjs', 'v24-full-deliver.mjs', 'seven-fix-desktop-script.sh']) {
  copy(path.join(s, rel), path.join(receipts, 'scripts', rel));
}
const result = { status: 'passed', deliveredAt: new Date().toISOString(), installer: pack.installer,
  installerBytes: payload.installerBytes, version: pack.version, schemaVersion: 34,
  sourceFiles: freeze.files.length, sources, receipts,
  payloadFiles: payload.matchedFiles, desktopFiles: payload.matchedDesktopFiles, runtimeFiles: payload.matchedRuntimeFiles,
  gates: { build: true, installerPayload: true, extractedApp: true, extractedRuntime: true, schema34Retention: true },
  remainingKnownBlockers: [], installed: false, realProfilesUsed: false,
  validationLimits: ['No live provider calls', 'Existing live marketplace test ignored', 'No temperature claim', 'No actual installation over the running app'] };
fs.writeFileSync(path.join(output, 'delivery-result.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
fs.writeFileSync(path.join(s, 'v24-full-delivery-result.json'), JSON.stringify(result, null, 2));
console.log('DELIVERED', JSON.stringify(result));
