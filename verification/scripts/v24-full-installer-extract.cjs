const fs = require('node:fs');
const p = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const scratch = p.resolve(process.env.PI_SCRATCH_DIR);
const pack = JSON.parse(fs.readFileSync(p.join(scratch, 'v24-full-package-result.json')));
assert.equal(pack.status, 'installer-built');
const extracted = fs.mkdtempSync(p.join(scratch, 'v24-full-installer-payload-'));
const zip = p.join(scratch, 'v24-builder-cache/7zip@1.0.0/7zip-win-x64-a34pt/bin/7za.exe');
const extraction = spawnSync(zip, ['x', '-y', '-bd', pack.installer, '-o' + extracted], { encoding: 'utf8', timeout: 60000 });
fs.writeFileSync(p.join(extracted, 'extraction.log'), extraction.stdout + extraction.stderr);
assert.equal(extraction.status, 0, 'installer extraction failed');
const walk = root => {
  const files = [];
  function visit(dir, depth) {
    assert(depth < 16);
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      assert(!item.isSymbolicLink());
      const file = p.join(dir, item.name);
      if (item.isDirectory()) visit(file, depth + 1);
      else files.push(p.relative(root, file));
      assert(files.length < 15000);
    }
  }
  visit(root, 0); return files;
};
const unpacked = p.join(pack.output, 'win-unpacked');
const files = walk(unpacked);
assert(files.includes(p.normalize('resources/app.asar')));
for (const rel of files) {
  const from = p.join(unpacked, rel), to = p.join(extracted, rel);
  assert(fs.existsSync(to), 'installer missing ' + rel);
  assert(fs.readFileSync(from).equals(fs.readFileSync(to)), 'installer bytes differ: ' + rel);
}
const desktop = p.join(pack.stage, 'apps/desktop');
const req = createRequire(p.join(desktop, 'package.json'));
const asar = createRequire(req.resolve('electron-builder/package.json'))('@electron/asar');
const archive = p.join(extracted, 'resources/app.asar');
const read = rel => asar.extractFile(archive, p.normalize(rel));
const manifest = JSON.parse(read('package.json'));
assert.equal(manifest.version, '0.24.0-beta.1');
assert.equal(manifest.piDistribution, 'installed');
const out = p.join(desktop, 'out');
const desktopFiles = walk(out);
for (const rel of desktopFiles) assert(fs.readFileSync(p.join(out, rel)).equals(read(p.join('out', rel))), rel);
const bundle = p.join(pack.stage, 'packages/agent-runtime/dist-bundle');
const runtimeFiles = walk(bundle);
for (const rel of runtimeFiles) {
  const target = rel === 'sidecar.js' ? 'sidecar.orig.js' : rel;
  assert(fs.readFileSync(p.join(bundle, rel)).equals(fs.readFileSync(p.join(extracted, 'resources/agent-runtime', target))), rel);
}
const runtimeInventory = walk(p.join(extracted, 'resources/agent-runtime')).sort();
assert.deepEqual(runtimeInventory, [...runtimeFiles.map(rel => rel === 'sidecar.js' ? 'sidecar.orig.js' : rel), 'sidecar.js'].sort());
assert(fs.readFileSync(pack.hostBinary).equals(fs.readFileSync(p.join(extracted, 'resources/bin/pi-desktop-host-core.exe'))));
assert(fs.readFileSync(p.join(pack.source, 'resources/agent-runtime/sidecar.js')).equals(fs.readFileSync(p.join(extracted, 'resources/agent-runtime/sidecar.js'))));
const sourceArchive = p.join(pack.source, 'resources/app.asar');
let unchangedArchiveFiles = 0;
for (const entry of asar.listPackage(sourceArchive)) {
  const rel = p.normalize(entry.replace(/^[/\\]+/, ''));
  const info = asar.statFile(sourceArchive, rel);
  if (info.files || info.link || rel === 'package.json' || rel.startsWith('out' + p.sep)) continue;
  assert(asar.extractFile(sourceArchive, rel).equals(read(rel)), rel); unchangedArchiveFiles++;
}
const config = JSON.parse(fs.readFileSync(p.join(scratch, 'v24-full-installer-config.json')));
assert.equal(config.appId, 'net.aiuo.pi-desktop');
assert.equal(config.nsis.runAfterFinish, false);
assert.equal(config.nsis.deleteAppDataOnUninstall, false);
const result = { status: 'payload-verified', installer: pack.installer, installerBytes: fs.statSync(pack.installer).size,
  extracted, executable: p.join(extracted, 'PI-Desktop.exe'), matchedFiles: files.length,
  matchedDesktopFiles: desktopFiles.length, matchedRuntimeFiles: runtimeFiles.length,
  matchedRebuiltHost: true, proxyBootstrapPreserved: true, unchangedArchiveFiles,
  version: manifest.version, piDistribution: manifest.piDistribution };
fs.writeFileSync(p.join(scratch, 'v24-full-installer-payload-result.json'), JSON.stringify(result, null, 2));
console.log('PASS', JSON.stringify(result));
