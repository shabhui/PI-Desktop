import fs from 'node:fs';
import p from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { finished } from 'node:stream/promises';

const scratch = p.resolve(process.env.PI_SCRATCH_DIR);
const stage = p.join(scratch, 'v24-full-stage');
const desktop = p.join(stage, 'apps/desktop');
const build = JSON.parse(fs.readFileSync(p.join(scratch, 'v24-full-build-result.json')));
assert.equal(build.status, 'passed');
assert.equal(p.resolve(build.stage), stage);
const hostBinary = p.resolve(process.argv[2] || p.join(scratch, 'v24-host-target/release/pi-desktop-host-core.exe'));
assert(hostBinary.startsWith(scratch + p.sep));
assert(fs.statSync(hostBinary).size > 1_000_000);
const source = 'G:/pi/PI-Desktop-session-optimization/apps/desktop/release/candidate-provider-concurrency-c79b6ca5/win-unpacked';
const release = 'G:/pi/PI-Desktop-seven-area-optimization-20261125/apps/desktop/release';
const output = fs.mkdtempSync(p.join(release, 'seven-area-v24-full-'));
const unpacked = p.join(output, 'win-unpacked');
const req = createRequire(p.join(desktop, 'package.json'));
const asar = createRequire(req.resolve('electron-builder/package.json'))('@electron/asar');
const archive = p.join(source, 'resources/app.asar');
const manifest = JSON.parse(asar.extractFile(archive, 'package.json'));
assert.equal(manifest.version, '0.24.0-beta.1');
assert.equal(manifest.main, './out/main/index.js');
const tree = fs.mkdtempSync(p.join(scratch, 'v24-full-asar-'));
function walk(root) {
  const files = [];
  function visit(dir, depth) {
    assert(depth < 16);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = p.join(dir, entry.name);
      assert(!entry.isSymbolicLink(), 'unexpected artifact link: ' + file);
      if (entry.isDirectory()) visit(file, depth + 1);
      else if (entry.isFile()) files.push(p.relative(root, file));
      else throw new Error('unexpected artifact: ' + file);
      assert(files.length < 15000);
    }
  }
  visit(root, 0); return files;
}
const sourceFiles = walk(source);
fs.cpSync(source, unpacked, { recursive: true, errorOnExist: true, force: false });
asar.extractAll(archive, tree);
fs.rmSync(p.join(tree, 'out'), { recursive: true });
fs.cpSync(p.join(desktop, 'out'), p.join(tree, 'out'), { recursive: true });
const desktopFiles = walk(p.join(desktop, 'out'));
assert(desktopFiles.includes(p.normalize('main/index.js')));
assert(desktopFiles.includes(p.normalize('preload/index.cjs')));
assert(desktopFiles.includes(p.normalize('renderer/index.html')));
manifest.piDistribution = 'installed';
fs.writeFileSync(p.join(tree, 'package.json'), JSON.stringify(manifest, null, 2));
const archiveNext = p.join(unpacked, 'resources/app.asar');
fs.unlinkSync(archiveNext);
fs.rmSync(p.join(unpacked, 'resources/app.asar.unpacked'), { recursive: true, force: true });
const settings = JSON.parse(fs.readFileSync(p.join(desktop, 'package.json'), 'utf8'));
const archiveStream = await asar.createPackageWithOptions(tree, archiveNext, { unpack: '{' + settings.build.asarUnpack.join(',') + '}' });
await finished(archiveStream);
const runtime = p.join(unpacked, 'resources/agent-runtime');
fs.rmSync(runtime, { recursive: true });
const bundle = p.join(stage, 'packages/agent-runtime/dist-bundle');
const runtimeFiles = walk(bundle);
fs.cpSync(bundle, runtime, { recursive: true });
// Keep the installed proxy bootstrap, but load the freshly rebuilt runtime.
const bootstrap = fs.readFileSync(p.join(source, 'resources/agent-runtime/sidecar.js'));
assert(bootstrap.toString().includes("await import('./sidecar.orig.js')"));
fs.renameSync(p.join(runtime, 'sidecar.js'), p.join(runtime, 'sidecar.orig.js'));
fs.writeFileSync(p.join(runtime, 'sidecar.js'), bootstrap);
fs.copyFileSync(hostBinary, p.join(unpacked, 'resources/bin/pi-desktop-host-core.exe'));
let unchangedArchiveFiles = 0;
for (const entry of asar.listPackage(archive)) {
  const rel = p.normalize(entry.replace(/^[/\\]+/, ''));
  const info = asar.statFile(archive, rel);
  if (info.files || info.link || rel === 'package.json' || rel.startsWith('out' + p.sep)) continue;
  assert(asar.extractFile(archive, rel).equals(asar.extractFile(archiveNext, rel)), rel);
  unchangedArchiveFiles++;
}
for (const rel of sourceFiles) {
  if (rel === p.normalize('resources/app.asar') || rel === p.normalize('resources/bin/pi-desktop-host-core.exe') ||
      rel.startsWith(p.normalize('resources/app.asar.unpacked') + p.sep) || rel.startsWith(p.normalize('resources/agent-runtime') + p.sep)) continue;
  assert(fs.readFileSync(p.join(source, rel)).equals(fs.readFileSync(p.join(unpacked, rel))), rel);
}
const cache = p.join(scratch, 'v24-builder-cache');
assert(fs.existsSync(cache));
const config = {
  ...settings.build,
  directories: { ...settings.build.directories, output }, npmRebuild: false, electronVersion: '43.6.0',
  win: { ...settings.build.win, signAndEditExecutable: false },
  nsis: { ...settings.build.nsis, runAfterFinish: false, deleteAppDataOnUninstall: false,
    artifactName: 'PI-Desktop-Setup-${version}-Seven-Area-Full-x64.${ext}' },
};
const configFile = p.join(scratch, 'v24-full-installer-config.json');
fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
const receipt = { source, stage, hostBinary, output, executable: p.join(unpacked, 'PI-Desktop.exe'),
  version: manifest.version, schemaVersion: 34, unchangedArchiveFiles, desktopFiles: desktopFiles.length,
  runtimeFiles: runtimeFiles.length, proxyBootstrapPreserved: true, status: 'payload-ready',
  installer: p.join(output, 'PI-Desktop-Setup-0.24.0-beta.1-Seven-Area-Full-x64.exe') };
const receiptFile = p.join(scratch, 'v24-full-package-result.json');
fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
console.log('PAYLOAD_READY', JSON.stringify(receipt));
const env = { ...process.env, ELECTRON_BUILDER_CACHE: cache, CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true', GOMAXPROCS: '3',
  HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost,127.0.0.1' };
const result = spawnSync(process.execPath, [req.resolve('electron-builder/cli.js'), '--win', 'nsis', '--x64',
  '--publish', 'never', '--prepackaged', unpacked, '--config', configFile],
  { cwd: desktop, env, stdio: 'inherit', timeout: 240000 });
receipt.exitCode = result.status;
receipt.status = result.status === 0 ? 'installer-built' : 'installer-failed';
if (result.error) receipt.error = String(result.error);
fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
assert.equal(result.status, 0, 'NSIS build failed');
assert(fs.statSync(receipt.installer).size > 1_000_000);
console.log('INSTALLER_OK', receipt.installer, fs.statSync(receipt.installer).size);
