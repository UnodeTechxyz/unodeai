import { voiceFixtureBytes } from './voice-package-test-fixture.mjs';
import { VOICE_REQUIRED, VOICE_RUNNER, VOICE_PIN, VOICE_MANIFEST, expectedVoiceRunner } from './voice-native-package.mjs';
import { assertVsixArchiveBoundary } from './check-vsix-boundary.mjs';
import { selectBuildProfile, buildIdentity, profileMarker, archiveName } from './unode-build-profile.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN_POLICY_HELPER, assertVsixBoundary } from './check-vsix-boundary.mjs';
import { bundleCopyDirectories, bundleCopyFiles } from './package-bundle.mjs';
import { publishedSkillFixture } from './skill-resource-fixtures.mjs';
import { copyWebpDecoderWasm, WEBP_DECODER_WASM } from './image-decode-worker-bundle.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixtures = [];
const fixture = () => { const value = publishedSkillFixture(); fixtures.push(value); return value; };
afterEach(() => { for (const item of fixtures.splice(0)) item.dispose(); });
function quietly(run) { const log = console.log; console.log = () => {}; try { return run(); } finally { console.log = log; } }
function check(f, files = f.files()) { return quietly(() => assertVsixBoundary(files, { bundled: true, cwd: f.root })); }

describe('v0.9.107 byte-aware published skill resource boundary', () => {
  it('requires the actual managed Office runner entry in a bundled file list', () => {
    const f = fixture(); expect(() => check(f, f.files().filter(file => file !== 'out/office/DocumentRunner.js'))).toThrow('missing the managed Office runner');
  });
  it('passes the real bundle copy list and shipped resource bytes with complete external identity', () => {
    const copiedResources = bundleCopyDirectories.flatMap(directory => fs.readdirSync(join(ROOT, directory), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => relative(ROOT, join(entry.parentPath, entry.name)).split(sep).join('/')))
      .filter(file => !file.startsWith('images/_brand/'));
    expect(copiedResources).toContain('skills/development/mcp-builder/LICENSE.txt');
    // The admitted decoder is hashed where it lies; the build step puts it in out/ exactly as a build does.
    copyWebpDecoderWasm(ROOT);
    const runner = join(ROOT, VOICE_RUNNER);
    fs.mkdirSync(dirname(runner), { recursive: true });
    fs.writeFileSync(runner, expectedVoiceRunner());
    expect(() => quietly(() => assertVsixBoundary([...bundleCopyFiles(), ...copiedResources], { bundled: true, cwd: ROOT }))).not.toThrow();
  });

  it('admits source languages, extensionless helpers, scripts/bin and binary data only as recorded resources, without importing them', () => {
    const f = fixture(); const marker = join(f.root, 'must-not-execute.txt');
    for (const suffix of ['js', 'cjs', 'mjs', 'ts', 'py', 'pyw', 'rb', 'pl', 'php', 'ps1', 'psm1', 'cmd', 'bat', 'sh', 'bash', 'zsh', 'vbs', 'wsf']) {
      f.write(f.skill + 'scripts/helper.' + suffix, 'source data');
    }
    f.write(f.skill + 'scripts/helper.js', 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "executed")');
    f.write(f.skill + 'bin/launcher', 'ordinary source data');
    f.write(f.skill + 'asset.bin', Buffer.from([0, 255, 7])); f.identities();
    expect(() => check(f)).not.toThrow(); expect(fs.existsSync(marker)).toBe(false);
  });

  it('requires exact voice runner, manifest, and module bytes in staging', () => {
    const f = fixture();
    for (const file of VOICE_REQUIRED) expect(() => check(f, f.files().filter(x => x !== file))).toThrow('Missing voice entry');
    for (const file of VOICE_REQUIRED) {
      const original = fs.readFileSync(join(f.root, file));
      const tampered = Buffer.from(original); tampered[0] ^= 1; f.write(file, tampered);
      expect(() => check(f)).toThrow(/Voice (module|manifest|runner)/);
      f.write(file, original);
    }
    expect(() => check(f, [...f.files(), VOICE_PIN.path.toUpperCase()])).toThrow();
    expect(() => check(f, [...f.files(), VOICE_MANIFEST.toUpperCase()])).toThrow();
    expect(() => check(f, [...f.files(), 'out/media/voice/extra.js'])).toThrow('Unexpected voice entry');
    expect(() => check(f)).not.toThrow();
  });

  it('requires the admin-policy helper at its exact path and pinned bytes in staging', () => {
    const f = fixture();
    const file = ADMIN_POLICY_HELPER.path;
    const original = fs.readFileSync(join(f.root, file));
    expect(() => check(f)).not.toThrow();
    expect(() => check(f, f.files().filter(x => x !== file))).toThrow('admin-policy helper entry');
    expect(() => check(f, [...f.files(), file])).toThrow('admin-policy helper entry');
    for (const alias of [file.toUpperCase(), 'resources/admin-policy/Other.ps1', 'out/ReadAdminPolicyAcl.ps1']) {
      f.write(alias === file.toUpperCase() ? file : alias, original);
      expect(() => check(f, [...f.files(), alias])).toThrow('native or executable payloads');
    }
    f.write(file, Buffer.concat([original, Buffer.from(' ')]));
    expect(() => check(f)).toThrow('pinned SHA-256');
  });

  it('admits the WebP decoder only at its exact path with its pinned bytes, and requires it (v0.9.111)', () => {
    const f = fixture();
    expect(() => check(f)).not.toThrow();
    expect(() => check(f, f.files().filter(file => file !== WEBP_DECODER_WASM.target))).toThrow('missing the pinned');
    f.write('out/other.wasm', fs.readFileSync(join(f.root, WEBP_DECODER_WASM.target)));
    expect(() => check(f, [...f.files(), 'out/other.wasm'])).toThrow('native or executable payloads');
    const forged = fs.readFileSync(join(f.root, WEBP_DECODER_WASM.target)); forged[0] ^= 1; f.write(WEBP_DECODER_WASM.target, forged);
    expect(() => check(f)).toThrow('native or executable payloads');
  });

  it.each(['ps1', 'sh', 'cmd', 'bat'])('retains the existing %s boundary outside an admitted skill root', suffix => {
    const f = fixture(); expect(() => check(f, [...f.files(), 'out/other.' + suffix])).toThrow('native or executable payloads');
  });

  it.each(['exe', 'dll', 'node', 'wasm', 'pyc', 'jar'])('rejects an uninventoried compiled %s resource even with a matching file manifest', suffix => {
    const f = fixture(); f.write(f.skill + 'assets/data.' + suffix, 'not approved by the empty binary inventory'); f.identities();
    expect(() => check(f)).toThrow('Uninventoried bundled executable/loadable binary');
  });

  it('rejects a native header disguised as an unrelated extension', () => {
    const f = fixture(); f.write(f.skill + 'assets/data.dat', Buffer.from([127, 69, 76, 70, 0, 0])); f.identities();
    expect(() => check(f)).toThrow('Uninventoried bundled executable/loadable binary');
  });

  it('rejects packaged runtime cache even though its ignored bytes leave the manifest digest unchanged', () => {
    const f = fixture(); f.write(f.skill + '__pycache__/module.pyc', Buffer.from([0, 1]));
    expect(() => check(f)).toThrow('Publishing rejects __pycache__');
  });

  it.each(['missing-manifest', 'modified-resource', 'omitted-resource', 'unlisted-resource'])('fails incomplete/mismatched byte admission: %s', mode => {
    const f = fixture(); let files = f.files();
    if (mode === 'missing-manifest') fs.unlinkSync(join(f.root, 'skills/resource-manifest.json'));
    if (mode === 'modified-resource') f.write(f.skill + 'LICENSE.txt', 'changed after identity was generated');
    if (mode === 'omitted-resource') files = files.filter(file => !file.endsWith('LICENSE.txt'));
    if (mode === 'unlisted-resource') files.push(f.skill + 'extra.py');
    expect(() => check(f, files)).toThrow();
  });

  it('keeps credential/runtime hygiene even for an otherwise matching skill resource', () => {
    const f = fixture(); f.write(f.skill + '.env', 'synthetic fixture only'); f.identities();
    expect(() => check(f)).toThrow('environment files may contain secrets');
  });
});

const productionProfile = selectBuildProfile([]);
const smokeProfile = selectBuildProfile(['--live-smoke-test']);
const stamp = 'inputs-0123456789ab';
async function profileArchive(profile, entries, check, name = archiveName('fixture', buildIdentity(profile, stamp))) {
  const root = await mkdtemp(join(tmpdir(), 'unode-profile-fixture-'));
  try {
    const archive = join(root, name);
    const identity = buildIdentity(profile, stamp);
    const zip = new yazl.ZipFile();
    const files = { 'extension/package.json': '{}', 'extension/out/extension.js': JSON.stringify(profileMarker(identity)),
      'extension/out/unode-build-profile.json': JSON.stringify(identity),
      ['extension/' + ADMIN_POLICY_HELPER.path]: fs.readFileSync(join(ROOT, ADMIN_POLICY_HELPER.path)),
      ...Object.fromEntries(VOICE_REQUIRED.map(file => ['extension/' + file, voiceFixtureBytes(file)])), ...entries };
    for (const [file, body] of Object.entries(files)) if (body !== null) zip.addBuffer(Buffer.from(body), file);
    zip.end();
    await pipeline(zip.outputStream, fs.createWriteStream(archive));
    await check(archive);
  } finally { await rm(root, { recursive: true, force: true }); }
}
it('requires the exact reviewed admin-policy helper bytes in either archive profile', async () => {
  const name = 'extension/' + ADMIN_POLICY_HELPER.path;
  const original = fs.readFileSync(join(ROOT, ADMIN_POLICY_HELPER.path));
  for (const profile of [productionProfile, smokeProfile]) {
    const check = pattern => path => expect(assertVsixArchiveBoundary(path, { profile })).rejects.toThrow(pattern);
    await profileArchive(profile, { [name]: null }, check('admin-policy helper entry'));
    await profileArchive(profile, { [name]: Buffer.concat([original, Buffer.from(' ')]) }, check('pinned SHA-256'));
    await profileArchive(profile, { [name.toUpperCase()]: original }, check(/Noncanonical|Unexpected PowerShell/));
    await profileArchive(profile, { 'extension/resources/admin-policy/Other.ps1': original }, check('Unexpected PowerShell'));
  }
});
it('accepts only matching compiled archive identities in each build mode', async () => {
  await profileArchive(productionProfile, {}, path => expect(assertVsixArchiveBoundary(path)).resolves.toBeUndefined());
  await profileArchive(smokeProfile, {}, path => expect(assertVsixArchiveBoundary(path, { profile: smokeProfile })).resolves.toBeUndefined());
});
it('release archive rejects smoke marker or stray test host', async () => {
  await profileArchive(smokeProfile, {}, path => expect(assertVsixArchiveBoundary(path)).rejects.toThrow(/smoke profile|test host/));
  await profileArchive(productionProfile, { 'extension/out/worker.js': 'https://test.unodetech.xyz/v1' },
    path => expect(assertVsixArchiveBoundary(path)).rejects.toThrow(/smoke profile|test host/));
});
it('smoke archive rejects production marker and release basename', async () => {
  await profileArchive(productionProfile, {}, path => expect(assertVsixArchiveBoundary(path, { profile: smokeProfile })).rejects.toThrow(),
    archiveName('fixture', buildIdentity(smokeProfile, stamp)));
  await profileArchive(smokeProfile, { 'extension/out/worker.js': JSON.stringify(profileMarker(buildIdentity(productionProfile, stamp))) },
    path => expect(assertVsixArchiveBoundary(path, { profile: smokeProfile })).rejects.toThrow('outside extension bundle'));
  await profileArchive(smokeProfile, {}, path => expect(assertVsixArchiveBoundary(path, { profile: smokeProfile })).rejects.toThrow('artifact name'),
    'unodeai-fixture-bundled.vsix');
});
it('rejects absent and conflicting compiled identities', async () => {
  for (const entries of [
    { 'extension/out/unode-build-profile.json': null },
    { 'extension/out/extension.js': null },
    { 'extension/out/extension.js': JSON.stringify(profileMarker(buildIdentity(productionProfile, 'unknown'))) },
  ]) await profileArchive(productionProfile, entries, path => expect(assertVsixArchiveBoundary(path)).rejects.toThrow());
});
