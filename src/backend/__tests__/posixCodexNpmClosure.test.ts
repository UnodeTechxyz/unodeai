import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix as path } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { inspectPosixCodexNpmClosure, posixCodexNpmLaunchPlan, type PosixNpmInspectionFs } from '../posixCodexNpmClosure';
import { terminateChildProcessTree } from '../processTree';
import { ClosureHasher, computeCliClosure, npmClosure, revalidatePosixNpmLaunch } from '../cliClosure';
import { loadCliCompatibilityPolicy, qualifyCliClosure } from '../cliCompatibilityPolicy';
import { CliRuntimeResolver } from '../../host/cliRuntimeResolver';

// Exact measured 0.174.0 source bytes (OpenAI, Apache-2.0, P02 artifact). Never executed.
const launcherBytes = readFileSync(join(__dirname, 'fixtures/codex-0.174.0-launcher.js.txt'));
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function image(arch: 'arm64' | 'x64', platform: 'darwin' | 'linux' = 'darwin', machOType = 2): Buffer {
  const b = Buffer.alloc(64);
  if (platform === 'darwin') {
    b.writeUInt32LE(0xfeedfacf); b.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4); b.writeUInt32LE(machOType, 12);
  } else {
    b.writeUInt32BE(0x7f454c46); b[4] = 2; b[5] = 1; b.writeUInt16LE(3, 16); b.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
  }
  return b;
}
function fatNode(arches: Array<'arm64' | 'x64'>, wide: boolean): Buffer {
  const b = Buffer.alloc(128 + 64 * arches.length);
  b.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe);
  b.writeUInt32BE(arches.length, 4);
  for (const [i, arch] of arches.entries()) {
    const at = 8 + i * (wide ? 32 : 20);
    const offset = 128 + i * 64;
    b.writeUInt32BE(arch === 'arm64' ? 0x0100000c : 0x01000007, at);
    if (wide) {
      b.writeBigUInt64BE(BigInt(offset), at + 8);
      b.writeBigUInt64BE(64n, at + 16);
      b.writeUInt32BE(6, at + 24);
    } else {
      b.writeUInt32BE(offset, at + 8);
      b.writeUInt32BE(64, at + 12);
      b.writeUInt32BE(6, at + 16);
    }
    image(arch).copy(b, offset);
  }
  return b;
}
const json = (value: object) => Buffer.from(JSON.stringify(value));
const measuredManifest = (name: string) => readFileSync(join(__dirname, `fixtures/codex-0.174.0-darwin-arm64-${name}.json.txt`));
// Byte-for-byte P02c host measurement, not an inventory inferred from the inspector.
const measuredPaths = readFileSync(join(__dirname, 'fixtures/codex-0.174.0-darwin-arm64-paths.tsv'), 'utf8')
  .trimEnd().split(/\r?\n/).map(line => {
    const [relative, mode] = line.split('\t');
    return { relative, mode };
  });
function fixture(prefix = '/fixture home/.npm-global', platform: 'darwin' | 'linux' = 'darwin', arch: 'arm64' | 'x64' = 'arm64') {
  const root = path.join(prefix, 'lib/node_modules/@openai/codex');
  const entry = path.join(prefix, 'bin/codex');
  const launcher = path.join(root, 'bin/codex.js');
  const suffix = `${platform}-${arch}`;
  const version = `0.174.0-${suffix}`;
  const dep = path.join(root, `node_modules/@openai/codex-${suffix}`);
  const triple = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-${platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl'}`;
  const vendor = path.join(dep, 'vendor', triple);
  const first = path.join(prefix, 'first node/bin/node');
  const second = path.join(prefix, 'second node/bin/node');
  const measured = platform === 'darwin' && arch === 'arm64';
  const voice = path.join(vendor, 'codex-resources/voice');
  const files = new Map<string, Buffer>([
    [first, image(arch, platform)], [second, image(arch === 'arm64' ? 'x64' : 'arm64', platform)],
  ]);
  const links = new Map([[entry, launcher]]);
  const noExec = new Set<string>();
  const expectedRoles = new Map([[first, 'node']]);
  if (measured) {
    for (const { relative, mode } of measuredPaths) {
      const file = path.join(root, relative);
      let role: string;
      let contents: Buffer;
      switch (file) {
        case launcher: role = 'launcher'; contents = launcherBytes; break;
        case path.join(root, 'package.json'): role = 'main-manifest'; contents = measuredManifest('main-package'); break;
        case path.join(dep, 'package.json'): role = 'platform-manifest'; contents = measuredManifest('platform-package'); break;
        case path.join(vendor, 'codex-package.json'): role = 'package-metadata'; contents = measuredManifest('codex-package'); break;
        case path.join(root, 'README.md'): role = 'main-readme'; contents = Buffer.from('fixture main documentation'); break;
        case path.join(dep, 'README.md'): role = 'platform-readme'; contents = Buffer.from('fixture platform documentation'); break;
        case path.join(vendor, 'bin/codex'): role = 'native'; contents = image(arch); break;
        case path.join(vendor, 'bin/codex-code-mode-host'): role = 'code-mode-host'; contents = image(arch); break;
        case path.join(vendor, 'codex-path/rg'): role = 'rg'; contents = image(arch); break;
        case path.join(voice, 'bin/codex-voice-host'): role = 'voice-host'; contents = image(arch); break;
        default:
          if (path.dirname(file) === path.join(voice, 'lib')) {
            role = 'voice-library'; contents = image(arch, 'darwin', 6);
          } else if (path.dirname(file) === path.join(voice, 'plugins')) {
            role = 'voice-plugin'; contents = image(arch, 'darwin', 6);
          } else if (file.startsWith(`${voice}/`)) {
            role = 'voice-data'; contents = file.endsWith('.json') ? json({ fixture: relative }) : Buffer.from('fixture data');
          } else {
            throw new Error(`Unexpected measured fixture path: ${relative}`);
          }
      }
      files.set(file, contents);
      expectedRoles.set(file, role);
      if (!mode.includes('x')) noExec.add(file);
    }
  } else {
    for (const [file, contents] of [
      [launcher, launcherBytes],
      [path.join(root, 'package.json'), json({ name: '@openai/codex', version: '0.174.0', type: 'module', bin: { codex: 'bin/codex.js' }, optionalDependencies: { [`@openai/codex-${suffix}`]: `npm:@openai/codex@${version}` } })],
      [path.join(dep, 'package.json'), json({ name: '@openai/codex', version, os: [platform], cpu: [arch] })],
      [path.join(dep, 'README.md'), Buffer.from('fixture documentation')],
      [path.join(vendor, 'codex-package.json'), json({ layoutVersion: 1, version: '0.174.0', entrypoint: 'bin/codex', pathDir: 'codex-path' })],
      [path.join(vendor, 'bin/codex'), image(arch, platform)],
      [path.join(vendor, 'bin/codex-code-mode-host'), image(arch, platform)],
      [path.join(vendor, 'codex-path/rg'), image(arch, platform)],
    ] as const) files.set(file, contents);
    for (const [file, role] of [
      [launcher, 'launcher'], [path.join(root, 'package.json'), 'main-manifest'],
      [path.join(dep, 'package.json'), 'platform-manifest'], [path.join(vendor, 'codex-package.json'), 'package-metadata'],
      [path.join(vendor, 'bin/codex'), 'native'], [path.join(vendor, 'bin/codex-code-mode-host'), 'code-mode-host'],
      [path.join(vendor, 'codex-path/rg'), 'rg'],
    ]) expectedRoles.set(file, role);
  }
  const dirs = () => {
    const found = new Set<string>();
    for (const file of [...files.keys(), ...links.keys()]) {
      for (let dir = path.dirname(file); !found.has(dir); dir = path.dirname(dir)) { found.add(dir); if (dir === '/') break; }
    }
    return found;
  };
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
  const fs: PosixNpmInspectionFs = {
    realpath: async file => { const target = links.get(file) ?? file; if (!files.has(target) && !dirs().has(target)) throw missing(); return target; },
    lstat: async file => { const bytes = files.get(file); const directory = dirs().has(file); if (!bytes && !directory && !links.has(file)) throw missing(); return { isFile: () => !!bytes, isDirectory: () => directory, size: bytes?.length ?? 0, mode: noExec.has(file) ? 0o644 : 0o755 }; },
    readdir: async dir => [...new Set([...files.keys(), ...links.keys(), ...dirs()].filter(file => file !== dir && path.dirname(file) === dir).map(file => path.basename(file)))],
    executable: async file => !noExec.has(file),
    read: async (file, limit) => { const bytes = files.get(file); if (!bytes || bytes.length > limit) throw missing(); return { size: bytes.length, sha256: sha(bytes), prefix: bytes }; },
  };
  const env = { PATH: `${path.dirname(first)}:${path.dirname(second)}` };
  return { root, entry, launcher, dep, vendor, voice, first, second, files, links, noExec, expectedRoles, env, fs, inspect: () => inspectPosixCodexNpmClosure(entry, { platform, arch, env, fs }) };
}

function currentSourceWorker(folder: string): ClosureHasher {
  const workerFolder = join(folder, 'worker'); mkdirSync(workerFolder);
  for (const source of ['cliClosureWorker', 'posixCodexNpmClosure']) {
    const code = ts.transpileModule(readFileSync(join(__dirname, '..', `${source}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    writeFileSync(join(workerFolder, `${source}.js`), code);
  }
  return new ClosureHasher({ startWorker: () => new Worker(join(workerFolder, 'cliClosureWorker.js')) });
}

describe('POSIX npm closure diagnostic', () => {
  it.each([['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'arm64'], ['linux', 'x64']] as const)('lists exact nested %s %s closure with first Node and original launcher', async (platform, arch) => {
    const f = fixture(undefined, platform, arch);
    const result = await f.inspect();
    if (!result.ok) throw new Error(result.reason);
    expect(result.facts).toMatchObject({ entry: f.entry, launcher: f.launcher, node: f.first, nodeEntry: f.first, arch, platform, version: '0.174.0', native: path.join(f.vendor, 'bin/codex') });
    if (platform === 'darwin' && arch === 'arm64') {
      expect(result.facts.files.map(item => item.path).sort()).toEqual(
        [...measuredPaths.map(({ relative }) => path.join(f.root, relative)), f.first].sort(),
      );
    } else {
      expect(result.facts.files).toHaveLength(9);
      f.expectedRoles.set(path.join(f.dep, "README.md"), "platform-readme");
    }
    expect(new Map(result.facts.files.map(item => [item.path, item.role]))).toEqual(f.expectedRoles);
    expect(result.facts.files.every(item => item.sha256 === sha(f.files.get(item.path)!))).toBe(true);
    expect(f.env.PATH).toBe(`${path.dirname(f.first)}:${path.dirname(f.second)}`);
  });
  it.each(['0.173.0', '0.175.0'])('accepts compatible %s with changed launcher and resource inventory', async version => {
    const f = fixture();
    const before = await f.inspect();
    expect(before.ok).toBe(true);
    for (const file of [path.join(f.root, 'package.json'), path.join(f.dep, 'package.json'), path.join(f.vendor, 'codex-package.json')]) {
      f.files.set(file, Buffer.from(f.files.get(file)!.toString().replaceAll('0.174.0', version)));
    }
    f.files.set(f.launcher, Buffer.concat([launcherBytes, Buffer.from('\n// compatible release\n')]));
    f.files.set(path.join(f.voice, 'lib/new.dylib'), image('arm64', 'darwin', 6));
    f.files.set(path.join(f.voice, 'licenses/new.txt'), Buffer.from('license'));
    const after = await f.inspect();
    expect(after).toMatchObject({ ok: true, facts: { version } });
    if (!before.ok || !after.ok) throw new Error('fixture refused');
    expect(npmClosure(after.facts).digest).not.toBe(npmClosure(before.facts).digest);
    expect(after.facts.files).toHaveLength(before.facts.files.length + 2);
  });
  it('describes Node plus absolute launcher and preserves distinct arguments verbatim', async () => {
    const f = fixture();
    const outcome = await f.inspect();
    if (!outcome.ok) throw new Error(outcome.reason);
    const args = ['app-server', '--config', 'a value with spaces', '', 'literal "quotes"'];
    const env = { ...f.env };
    expect(posixCodexNpmLaunchPlan(outcome.facts, args)).toEqual({
      executable: f.first, args: [f.launcher, ...args], shell: false,
    });
    expect(args).toEqual(['app-server', '--config', 'a value with spaces', '', 'literal "quotes"']);
    expect(f.env).toEqual(env);
  });
  it('binds every measured file and physical path in a distinct unqualified identity', async () => {
    const f = fixture();
    const outcome = await f.inspect();
    if (!outcome.ok) throw new Error(outcome.reason);
    const closure = npmClosure(outcome.facts);
    expect(closure.kind).toBe('posix-npm');
    expect(closure.files).toHaveLength(measuredPaths.length + 1);
    expect(closure.posixNpm).toMatchObject({ node: f.first, launcher: f.launcher });
    expect(closure.listing).toContain(JSON.stringify([f.first, f.first]));
    const policy = loadCliCompatibilityPolicy();
    if (!policy.ok) throw new Error('invalid bundled policy');
    expect(qualifyCliClosure(policy.policy, closure, { os: 'darwin', arch: 'arm64' }).verdict).toBe('needs-adoption');
    for (const file of outcome.facts.files) {
      const modified = { ...outcome.facts, files: outcome.facts.files.map(item => item === file ? { ...item, sha256: sha(Buffer.from('changed')) } : item) };
      expect(npmClosure(modified).digest).not.toBe(closure.digest);
    }
    // Equal bytes at a different prefix are not the same adopted identity.
    const relocated = await fixture('/different home/.npm-global').inspect();
    if (!relocated.ok) throw new Error(relocated.reason);
    expect(npmClosure(relocated.facts).digest).not.toBe(closure.digest);
  });
  it('accepts the measured full manifest bytes, including a data-role executable-bit runtime.json', async () => {
    const f = fixture();
    expect(measuredManifest('main-package')).toHaveLength(1082);
    expect(measuredManifest('platform-package')).toHaveLength(517);
    expect(measuredManifest('codex-package')).toHaveLength(200);
    expect(measuredPaths).toHaveLength(46);
    expect(f.files.size - 2).toBe(measuredPaths.length); // Exclude the two fixture PATH Nodes.
    const outcome = await f.inspect();
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.facts.files.find(file => file.path === path.join(f.voice, 'runtime.json'))?.role).toBe('voice-data');
    expect(await f.fs.executable(path.join(f.voice, 'runtime.json'))).toBe(true);
  });
  it.each([
    ['target', 'x86_64-apple-darwin'], ['variant', 'other'], ['resourcesDir', 'other'], ['extraField', true],
    ['target', undefined], ['variant', undefined], ['resourcesDir', undefined], ['pathDir', undefined],
  ] as const)('refuses wrong or absent measured metadata %s=%s', async (key, value) => {
    const f = fixture();
    f.files.set(path.join(f.vendor, 'codex-package.json'), json({ ...JSON.parse(measuredManifest('codex-package').toString()), [key]: value }));
    expect(await f.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining('Native package metadata') });
  });
  it.each(['extra folder', 'wrong arch', 'wrong library role', 'wrong host role', 'wrong data role', 'non-executable library', 'symlink'] as const)('refuses %s in the measured inventory', async kind => {
    const f = fixture();
    const library = path.join(f.voice, 'lib/libffi.8.dylib');
    switch (kind) {
      case 'extra folder': f.files.set(path.join(f.voice, 'extra/file'), Buffer.from('data')); break;
      case 'wrong arch': f.files.set(library, image('x64', 'darwin', 6)); break;
      case 'wrong library role': f.files.set(library, image('arm64')); break;
      case 'wrong host role': f.files.set(path.join(f.voice, 'bin/codex-voice-host'), image('arm64', 'darwin', 6)); break;
      case 'wrong data role': f.files.set(path.join(f.voice, 'runtime.json'), image('arm64')); break;
      case 'non-executable library': f.noExec.add(library); break;
      case 'symlink': f.files.delete(library); f.links.set(library, f.first); break;
    }
    expect(await f.inspect()).toMatchObject({ ok: false });
  });
  it('does not admit the new metadata or resources on Linux', async () => {
    const f = fixture(undefined, 'linux');
    const metadata = path.join(f.vendor, 'codex-package.json');
    f.files.set(metadata, json({ ...JSON.parse(f.files.get(metadata)!.toString()), target: 'aarch64-unknown-linux-musl', variant: 'codex', resourcesDir: 'codex-resources' }));
    expect(await f.inspect()).toMatchObject({ ok: false });
    f.files.set(metadata, json({ layoutVersion: 1, version: '0.174.0', entrypoint: 'bin/codex', pathDir: 'codex-path' }));
    f.files.set(path.join(f.voice, 'manifest.json'), json({ fixture: true }));
    expect(await f.inspect()).toMatchObject({ ok: false });
  });
  it('validates the measured worker reply and refuses missing or wrongly assigned roles', async () => {
    const f = fixture();
    const outcome = await f.inspect();
    if (!outcome.ok) throw new Error(outcome.reason);
    const inspectReply = (files: typeof outcome.facts.files) => {
      const hasher = new ClosureHasher({ startWorker: () => new Worker(
        'const {parentPort, workerData} = require("node:worker_threads"); parentPort.once("message", () => parentPort.postMessage(workerData));',
        { eval: true, workerData: { ok: true, inspection: { ok: true, facts: { ...outcome.facts, files } } } },
      ) });
      return hasher.run('codex-cli', 'fixture-reply', (_hash, _signal, inspect) => inspect(f.entry, f.env, 'arm64'));
    };
    expect(await inspectReply(outcome.facts.files)).toEqual(outcome);
    await expect(inspectReply(outcome.facts.files.filter(file => file.role !== "native"))).rejects.toThrow('unreadable answer');
    await expect(inspectReply(outcome.facts.files.map(file => file.role === 'voice-host' ? { ...file, role: 'voice-data' } : file))).rejects.toThrow('unreadable answer');
  });
  it.each([false, true])('accepts a universal Node with the package and running architecture (fat64=%s)', async wide => {
    const f = fixture();
    f.files.set(f.first, fatNode(['x64', 'arm64'], wide));
    expect(await f.inspect()).toMatchObject({ ok: true, facts: { arch: 'arm64', node: f.first } });
  });
  it.each([false, true])('refuses a universal Node without the package and running architecture (fat64=%s)', async wide => {
    const f = fixture();
    f.files.set(f.first, fatNode(['x64'], wide));
    expect(await f.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining('First PATH Node') });
  });
  it('refuses a universal Node if the package is not the running architecture even when both slices exist', async () => {
    const f = fixture();
    f.files.set(f.first, fatNode(['x64', 'arm64'], false));
    expect(await inspectPosixCodexNpmClosure(f.entry, { platform: 'darwin', arch: 'x64', env: f.env, fs: f.fs })).toMatchObject({ ok: false });
  });
  it('runs the current inspection worker protocol without starting anything on this host', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'npm worker fixture '));
    try {
      const hasher = currentSourceWorker(temp);
      const result = await hasher.run('codex-cli', 'inert-worker-refusal', (_hash, _signal, inspect) => inspect('relative-fixture-entry', {}, process.arch));
      expect(result).toMatchObject({ ok: false });
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
  it('refuses truncated, out-of-bounds and duplicate architecture tables', async () => {
    const f = fixture();
    for (const bytes of [fatNode(['arm64'], false).subarray(0, 20), fatNode(['arm64'], false).subarray(0, 100), fatNode(['arm64', 'arm64'], true)]) {
      f.files.set(f.first, bytes);
      expect(await f.inspect()).toMatchObject({ ok: false });
    }
  });
  it('does not skip the first native Node when it has a different architecture', async () => {
    const f = fixture(); f.env.PATH = `${path.dirname(f.second)}:${path.dirname(f.first)}`;
    expect(await f.inspect()).toMatchObject({ ok: false });
  });
  it('does not skip an executable Node shim', async () => {
    const f = fixture(); f.files.set(f.first, Buffer.from('#!/bin/sh\n'));
    expect(await f.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining('First PATH Node') });
  });
  it('refuses unreviewed metadata and native loader overrides rather than claiming a complete closure', async () => {
    const f = fixture();
    const metadata = path.join(f.vendor, 'codex-package.json');
    f.files.set(metadata, json({ layoutVersion: 1, version: '0.174.0', entrypoint: 'bin/codex', resourcesDir: 'unknown' }));
    expect(await f.inspect()).toMatchObject({ ok: false });
    const g = fixture();
    Object.assign(g.env, { DYLD_INSERT_LIBRARIES: '/fixture/unreviewed' });
    expect(await g.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining('Native loader environment') });
  });
  it('skips a non-executable PATH file but not an ambiguous relative entry', async () => {
    const f = fixture(); f.noExec.add(f.second); f.env.PATH = `${path.dirname(f.second)}:${path.dirname(f.first)}`;
    expect(await f.inspect()).toMatchObject({ ok: true, facts: { node: f.first } });
    f.env.PATH = `relative:${f.env.PATH}`;
    expect(await f.inspect()).toMatchObject({ ok: false, reason: expect.stringContaining('ambiguous') });
  });
  it.each(['launcher', 'main', 'platform', 'metadata', 'native', 'companion', 'extra', 'link', 'missing'] as const)('rejects %s mismatch rather than falling back to another binary', async kind => {
    const f = fixture();
    switch (kind) {
      case 'launcher': f.files.set(f.launcher, Buffer.from('different JS')); break;
      case 'main': f.files.set(path.join(f.root, 'package.json'), json({ name: '@openai/codex', version: '0.174.1' })); break;
      case 'platform': f.files.set(path.join(f.dep, 'package.json'), json({ name: '@openai/codex', version: '0.174.1-darwin-arm64', os: ['darwin'], cpu: ['arm64'] })); break;
      case 'metadata': f.files.set(path.join(f.vendor, 'codex-package.json'), json({ layoutVersion: 1, version: '0.174.1', entrypoint: 'bin/codex' })); break;
      case 'native': f.files.set(path.join(f.vendor, 'bin/codex'), image('x64')); break;
      case 'companion': f.noExec.add(path.join(f.vendor, 'codex-path/rg')); break;
      case 'extra': f.files.set(path.join(f.vendor, 'bin/extraneous'), image('arm64')); break;
      case 'link': f.files.delete(path.join(f.vendor, 'codex-path/rg')); f.links.set(path.join(f.vendor, 'codex-path/rg'), f.first); break;
      case 'missing': f.files.delete(path.join(f.vendor, 'bin/codex')); break;
    }
    expect(await f.inspect()).toMatchObject({ ok: false });
  });
  it('rehashes replacement bytes on each inspection, including Node and companions', async () => {
    const f = fixture(); const before = await f.inspect();
    for (const file of [f.first, path.join(f.vendor, 'codex-path/rg')]) f.files.set(file, Buffer.concat([f.files.get(file)!, Buffer.from('replacement')]));
    const after = await f.inspect();
    expect(before.ok && after.ok).toBe(true);
    if (!before.ok || !after.ok) throw new Error('fixture unexpectedly rejected');
    expect(after.facts.files.filter((file, i) => file.sha256 !== before.facts.files[i].sha256).map(file => file.role).sort()).toEqual(['node', 'rg']);
  });
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')('reads and hashes an inert real POSIX fixture with a symlink entry', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'npm closure fixture '));
    try {
      const f = fixture(realpathSync.native(temp), process.platform as 'darwin' | 'linux', process.arch as 'arm64' | 'x64');
      for (const [file, bytes] of f.files) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes, { mode: f.noExec.has(file) ? 0o644 : 0o755 }); }
      mkdirSync(path.dirname(f.entry), { recursive: true }); symlinkSync(f.launcher, f.entry);
      const outcome = await inspectPosixCodexNpmClosure(f.entry, { env: f.env });
      expect(outcome).toMatchObject({ ok: true, facts: { launcher: f.launcher, node: f.first } });
      // Run the current worker source rather than depending on a previous out/ build.
      const hasher = currentSourceWorker(temp);
      const request = { provider: 'codex-cli' as const, executable: f.entry };
      const options = { posixNpm: { env: f.env, arch: process.arch } };
      const before = await computeCliClosure(request, hasher, options);
      expect(before).toMatchObject({ ok: true, closure: { kind: 'posix-npm', posixNpm: { node: f.first } } });
      if (!before.ok) throw new Error(before.message);
      expect(await revalidatePosixNpmLaunch(before.closure, hasher, f.env, ['--version'])).toEqual({
        executable: f.first, args: [f.launcher, '--version'], shell: false,
      });
      const policy = loadCliCompatibilityPolicy();
      if (!policy.ok) throw new Error('invalid policy');
      let asks = 0;
      let pin: unknown;
      const resolver = new CliRuntimeResolver({ platform: process.platform, host: { os: process.platform, arch: process.arch }, policy: policy.policy,
        hasher, posixNpmEnv: () => f.env, externalProgram: () => ({ executable: f.entry, shell: false }),
        physical: file => realpathSync.native(file), externalPathInStore: () => false,
        pins: { load: () => pin, save: async (_id, next) => { pin = next; } },
        chooseProgram: async () => { asks++; },
      });
      const launch = async (program: { codexLaunch?: import('../cliClosure').CodexLaunchPlanResolver }) => {
        expect(program.codexLaunch).toBeDefined();
        expect(await program.codexLaunch!(['app-server'], f.env)).toMatchObject({ executable: f.first, args: [f.launcher, 'app-server'], shell: false });
        return {} as never;
      };
      await resolver.start({ provider: 'codex-cli', sessionId: 'fixture', pin: 'take' }, launch);
      expect(asks).toBe(0);
      await resolver.start({ provider: 'codex-cli', sessionId: 'fixture', pin: 'reuse' }, launch);
      expect(asks).toBe(0);
      const rg = path.join(f.vendor, 'codex-path/rg');
      writeFileSync(rg, Buffer.concat([f.files.get(rg)!, Buffer.from('changed')]));
      await expect(revalidatePosixNpmLaunch(before.closure, hasher, f.env, ['app-server'])).rejects.toThrow('changed');
      const changed = await computeCliClosure(request, hasher, options);
      expect(changed).toMatchObject({ ok: true, closure: { kind: 'posix-npm' } });
      if (!changed.ok) throw new Error(changed.message);
      expect(changed.closure.digest).not.toBe(before.closure.digest);
      await resolver.start({ provider: 'codex-cli', sessionId: 'fixture', pin: 'reuse' }, launch);
      expect(asks).toBe(0);
      writeFileSync(rg, 'unsupported image');
      expect(await computeCliClosure(request, hasher, options)).toMatchObject({ ok: true, closure: { kind: 'unbounded' } });
      await expect(resolver.start({ provider: 'codex-cli', sessionId: 'fixture', pin: 'reuse' }, launch)).rejects.toMatchObject({ reason: 'closure-check-failed' });
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it.runIf((process.platform === 'darwin' || process.platform === 'linux') && (process.arch === 'arm64' || process.arch === 'x64'))('preserves upstream launcher version and app-server argv cwd environment and stops owned fixture trees', async () => {
    // This is execution parity only, not inspection of a qualifying native image.
    // The reviewed launcher is inert data elsewhere; here it can only reach this
    // temporary package's fake executable. No inherited user HOME, PATH or CLI store.
    const temp = mkdtempSync(join(tmpdir(), 'npm launch parity '));
    const children: ReturnType<typeof spawn>[] = [];
    try {
      const f = fixture(realpathSync.native(temp), process.platform as 'darwin' | 'linux', process.arch as 'arm64' | 'x64');
      const node = realpathSync.native(process.execPath); // fixture runtime, not product Node selection
      const native = path.join(f.vendor, 'bin/codex');
      const fake = `#!/usr/bin/env node\nconst stdin = process.stdin;\nconst seen = { argv: process.argv.slice(2), cwd: process.cwd(), env: process.env };\nconsole.log(JSON.stringify(seen));\nif (process.argv[2] === '--version') { console.log('codex-cli 0.174.0'); } else { require('node:readline').createInterface({ input: stdin }).on('line', line => { const request = JSON.parse(line); console.log(JSON.stringify({ id: request.id, result: { ready: request.method === 'initialize' } })); }); setInterval(() => {}, 1000); }\n`;
      f.files.set(native, Buffer.from(fake));
      for (const [file, bytes] of f.files) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, bytes, { mode: f.noExec.has(file) ? 0o644 : 0o755 }); }
      mkdirSync(path.dirname(f.entry), { recursive: true }); symlinkSync(f.launcher, f.entry);
      const nodeBin = path.join(temp, 'runtime bin');
      mkdirSync(nodeBin); symlinkSync(node, path.join(nodeBin, 'node'));
      const env = { PATH: nodeBin, HOME: temp, npm_config_user_agent: 'npm fixture', FIXTURE_MARKER: 'value with spaces' };
      const cwd = temp;
      for (const args of [['--version'], ['app-server', '--config', 'a value with spaces', '', 'literal "quotes"']]) {
        const results: unknown[] = [];
        for (const launch of [{ executable: f.entry, args, shell: false }, posixCodexNpmLaunchPlan({ node, launcher: f.launcher }, args)]) {
          const child = spawn(launch.executable, launch.args, { cwd, env, shell: launch.shell, stdio: ['pipe', 'pipe', 'pipe'] });
          children.push(child);
          const output = await new Promise<string>((resolve, reject) => {
            let seen = '';
            const timer = setTimeout(() => reject(new Error('fixture response timed out')), 5_000);
            const done = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve(seen); };
            child.once('error', done);
            child.once('exit', code => { if (args[0] === 'app-server') done(new Error(`fixture exited ${code}`)); });
            child.stdout!.setEncoding('utf8');
            child.stdout!.on('data', chunk => {
              seen += chunk;
              if (args[0] === 'app-server' && seen.split('\n').length >= 3) done();
            });
            child.once('close', code => { if (args[0] === '--version') code === 0 ? done() : done(new Error(`fixture exited ${code}`)); });
            if (args[0] === 'app-server') child.stdin!.write(JSON.stringify({ id: 1, method: 'initialize' }) + '\n');
          });
          const [line, version] = output.trim().split('\n');
          const seen = JSON.parse(line);
          expect(seen.argv).toEqual(args);
          // macOS tmpdir() can use /var while process.cwd() reports /private/var.
          expect(realpathSync.native(seen.cwd)).toBe(realpathSync.native(cwd));
          expect(seen.env).toMatchObject({ ...env, CODEX_MANAGED_PACKAGE_ROOT: f.root, CODEX_MANAGED_BY_NPM: '1' });
          if (args[0] === '--version') expect(version).toBe('codex-cli 0.174.0');
          else {
            expect(JSON.parse(version)).toEqual({ id: 1, result: { ready: true } });
            expect((await terminateChildProcessTree(child)).status).toBe('confirmed-stopped');
          }
          results.push(seen);
        }
        expect(results[0]).toEqual(results[1]);
      }
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) await terminateChildProcessTree(child);
      rmSync(temp, { recursive: true, force: true });
    }
  }, 30_000);
});
