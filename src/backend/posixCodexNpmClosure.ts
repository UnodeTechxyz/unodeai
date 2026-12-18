/** Read-only M4 npm layout inspection. A candidate is NOT a qualified or accepted launch.
 * No package code, interpreter or companion is executed here. Structural checks are not a trust grant.
 */
import { createHash } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { access, lstat, open, opendir } from 'node:fs/promises';
import { posix as path } from 'node:path';

const MAX_BYTES = 1024 * 1024 * 1024;
const PREFIX_BYTES = 64 * 1024;
type Platform = 'darwin' | 'linux';
type Arch = 'arm64' | 'x64';

// Bounded resource roles shared with the worker reply validator.
const MAX_ENTRIES = 512;
const DOC = /^(README|LICENSE)(\.[a-zA-Z0-9]+)?$/;
const DATA = /^[a-zA-Z0-9_.-]+\.(json|md|txt)$/;
const LIBRARY = /^[a-zA-Z0-9_.-]+\.dylib$/;
const safeName = (name: string) => name !== '.' && name !== '..' && /^[a-zA-Z0-9_.-]+$/.test(name);
export function posixNpmResourceRole(packageRoot: string, platform: Platform, arch: Arch, file: string): { role: string; imageType?: number } | undefined {
  const dep = path.join(packageRoot, 'node_modules/@openai/codex-' + platform + '-' + arch);
  const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-' + (platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl');
  if (path.dirname(file) === packageRoot && DOC.test(path.basename(file))) return { role: 'main-readme' };
  if (path.dirname(file) === dep && DOC.test(path.basename(file))) return { role: 'platform-readme' };
  if (platform !== 'darwin' || arch !== 'arm64') return undefined;
  const voice = path.join(dep, 'vendor', triple, 'codex-resources/voice');
  const relative = path.relative(voice, file);
  if (relative === 'bin/codex-voice-host') return { role: 'voice-host', imageType: 2 };
  if (path.dirname(relative) === 'lib' && LIBRARY.test(path.basename(relative))) return { role: 'voice-library', imageType: 6 };
  if (path.dirname(relative) === 'plugins' && LIBRARY.test(path.basename(relative))) return { role: 'voice-plugin', imageType: 6 };
  if (['.', 'licenses'].includes(path.dirname(relative)) && DATA.test(path.basename(relative))) return { role: 'voice-data' };
  return undefined;
}

/** Recognize the ESM Node shim and its platform lookup/native launch shape.
 * This does not authenticate the publisher or prove arbitrary JS behavior. */
function supportedLauncher(data: FileRead, platform: Platform, arch: Arch): boolean {
  const source = data.prefix.toString('utf8');
  if (data.size !== data.prefix.length || !/^#!\/usr\/bin\/env node(?:\r?\n)/.test(source)) return false;
  // Inspect declarations and actual call sites, not text in comments. The supported
  // launcher may change its formatting, messages, or ancillary package-manager logic.
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\r\n]*/gm, '');
  const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-' + (platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl');
  const target = '@openai/codex-' + platform + '-' + arch;
  const mapped = new RegExp('["\\x27]' + triple + '["\\x27]\\s*:\\s*["\\x27]' + target + '["\\x27]');
  return /^\s*import\s*\{\s*spawn\s*\}\s*from\s*["']node:child_process["']/m.test(code)
    && /^\s*import\s*\{\s*createRequire\s*\}\s*from\s*["']node:module["']/m.test(code)
    && /^\s*const\s+require\s*=\s*createRequire\(\s*import\.meta\.url\s*\)/m.test(code)
    && /^\s*const\s+PLATFORM_PACKAGE_BY_TARGET\s*=\s*\{/m.test(code)
    && mapped.test(code)
    && /^\s*const\s+platformPackage\s*=\s*PLATFORM_PACKAGE_BY_TARGET\s*\[\s*targetTriple\s*\]/m.test(code)
    && /^\s*function\s+findCodexExecutable\s*\(\s*\)\s*\{/m.test(code)
    && /^\s*const\s+packageJsonPath\s*=\s*require\.resolve\([\s\S]{0,12}platformPackage[\s\S]{0,8}\/package\.json/m.test(code)
    && /^\s*vendorRoot\s*=\s*path\.join\(\s*path\.dirname\(packageJsonPath\),\s*["']vendor["']\s*\)/m.test(code)
    && /^\s*const\s+codexExecutable\s*=\s*path\.join\(\s*vendorRoot,\s*targetTriple,\s*["']bin["']/m.test(code)
    && /^\s*const\s+binaryPath\s*=\s*findCodexExecutable\(\s*\)/m.test(code)
    && /^\s*const\s+child\s*=\s*spawn\(\s*binaryPath,\s*process\.argv\.slice\(2\)/m.test(code);
}

interface FileStat { isFile(): boolean; isDirectory(): boolean; size: number; mode: number }
interface FileRead { size: number; sha256: string; prefix: Buffer }
export interface PosixNpmInspectionFs {
  realpath(file: string): Promise<string>;
  lstat(file: string): Promise<FileStat>;
  readdir(folder: string): Promise<string[]>;
  executable(file: string): Promise<boolean>;
  read(file: string, limit: number): Promise<FileRead>;
}

const disk: PosixNpmInspectionFs = {
  realpath: async file => realpathSync.native(file),
  lstat,
  async readdir(folder) {
    const names: string[] = [];
    for await (const entry of await opendir(folder)) {
      names.push(entry.name);
      if (names.length > MAX_ENTRIES) throw new Error(`Too many entries in ${folder}`);
    }
    return names;
  },
  executable: async file => {
    try { await access(file, constants.X_OK); return true; }
    catch (error) {
      if (code(error) === 'EACCES') return false;
      throw error;
    }
  },
  async read(file, limit) {
    const named = await lstat(file, { bigint: true });
    if (!named.isFile() || named.size > BigInt(limit)) throw new Error(`Not a bounded regular file: ${file}`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      const same = (a: typeof named, b: typeof named) => a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
        && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode;
      if (!same(named, opened)) throw new Error(`Changed before reading: ${file}`);
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(1024 * 1024);
      let prefix = Buffer.alloc(0);
      let size = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > limit) throw new Error(`File exceeds inspection bound: ${file}`);
        const chunk = buffer.subarray(0, bytesRead);
        if (prefix.length < PREFIX_BYTES) prefix = Buffer.concat([prefix, chunk.subarray(0, PREFIX_BYTES - prefix.length)]);
        hash.update(chunk);
      }
      if (BigInt(size) !== opened.size || !same(opened, await handle.stat({ bigint: true }))
        || !same(opened, await lstat(file, { bigint: true }))) throw new Error(`Changed while reading: ${file}`);
      return { size, sha256: hash.digest('hex'), prefix };
    } finally { await handle.close(); }
  },
};

export interface PosixNpmClosureFacts {
  entry: string;
  launcher: string;
  nodeEntry: string;
  node: string;
  platform: Platform;
  arch: Arch;
  version: string;
  platformPackageVersion: string;
  packageRoot: string;
  native: string;
  files: Array<{ role: string; path: string; size: number; sha256: string }>;
}
/** Pure launch description. Only use after the exact closure has been hashed and
 * revalidated. The caller retains its original cwd/env, without adding PATH entries
 * or reproducing any manager variables from the upstream launcher. */
export function posixCodexNpmLaunchPlan(facts: Pick<PosixNpmClosureFacts, 'node' | 'launcher'>, argv: readonly string[]) {
  if (!path.isAbsolute(facts.node) || !path.isAbsolute(facts.launcher)) throw new Error('The Node and launcher paths must be absolute');
  return { executable: facts.node, args: [facts.launcher, ...argv], shell: false as const };
}

export type PosixNpmInspection = { ok: true; facts: PosixNpmClosureFacts } | { ok: false; reason: string };

export function supportsPosixCodexNpmPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'linux';
}

export function isPosixCodexNpmLauncherCandidate(executable: string, platform: NodeJS.Platform = process.platform): boolean {
  return supportsPosixCodexNpmPlatform(platform) && executable.endsWith('/bin/codex.js');
}

/** Used before the first-use check, which still accepts a configured entry link. */
export function isPosixCodexNpmEntry(executable: string): boolean {
  if (!supportsPosixCodexNpmPlatform()) return false;
  try { return isPosixCodexNpmLauncherCandidate(realpathSync.native(executable)); }
  catch { return false; }
}

/** Send only resolution-affecting values to the read-only worker, no credential or CLI-home keys. */
export function posixNpmInspectionEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const entries = Object.entries(env).filter(([key]) => key === 'PATH' || key === 'NODE_OPTIONS' || key === 'NODE_PATH'
    || key.startsWith('LD_') || key.startsWith('DYLD_'));
  return Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function code(error: unknown): unknown { return (error as NodeJS.ErrnoException | undefined)?.code; }
function absent(error: unknown): boolean { return code(error) === 'ENOENT' || code(error) === 'ENOTDIR'; }
function requireFact(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function singleton(value: unknown, expected: string): boolean { return Array.isArray(value) && value.length === 1 && value[0] === expected; }

/** Only thin 64-bit executable formats for the native package roles.
 * This checks image architecture, not the Node runtime's actual version or capabilities.
 */
function imageArch(bytes: Buffer, platform: Platform, machOType = 2): Arch | undefined {
  if (bytes.length < 64) return undefined;
  if (platform === 'darwin') {
    if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(12) !== machOType) return undefined;
    const cpu = bytes.readUInt32LE(4);
    return cpu === 0x0100000c ? 'arm64' : cpu === 0x01000007 ? 'x64' : undefined;
  }
  if (bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1 || ![2, 3].includes(bytes.readUInt16LE(16))) return undefined;
  const cpu = bytes.readUInt16LE(18);
  return cpu === 183 ? 'arm64' : cpu === 62 ? 'x64' : undefined;
}

/** A universal Node must have a bounded, unambiguous architecture table.
 * FAT_MAGIC and FAT_MAGIC_64 use big-endian table fields. The table is not
 * proof of runtime provenance or capability; the whole image is hashed.
 */
function nodeSupportsArch(data: FileRead, platform: Platform, arch: Arch): boolean {
  if (imageArch(data.prefix, platform) === arch) return true;
  const bytes = data.prefix;
  if (platform !== 'darwin' || bytes.length < 8) return false;
  const magic = bytes.readUInt32BE(0);
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return false;
  const wide = magic === 0xcafebabf;
  const stride = wide ? 32 : 20;
  const count = bytes.readUInt32BE(4);
  const end = 8 + count * stride;
  if (count === 0 || count > 64 || end > bytes.length || end > data.size) return false;
  const cpu = arch === 'arm64' ? 0x0100000c : 0x01000007;
  const ranges: Array<{ offset: bigint; end: bigint }> = [];
  let matches = 0;
  for (let i = 0; i < count; i++) {
    const at = 8 + i * stride;
    const offset = wide ? bytes.readBigUInt64BE(at + 8) : BigInt(bytes.readUInt32BE(at + 8));
    const size = wide ? bytes.readBigUInt64BE(at + 16) : BigInt(bytes.readUInt32BE(at + 12));
    const align = bytes.readUInt32BE(at + (wide ? 24 : 16));
    if (align > 63 || offset < BigInt(end) || size < 32n || offset + size > BigInt(data.size)
      || offset % (1n << BigInt(align)) !== 0n || (wide && bytes.readUInt32BE(at + 28) !== 0)
      || ranges.some(range => offset < range.end && offset + size > range.offset)) return false;
    ranges.push({ offset, end: offset + size });
    if (bytes.readUInt32BE(at) === cpu) matches++;
  }
  return matches === 1;
}

/** The first executable named node in the inherited absolute PATH. Never skip an
 * executable shim or wrong-architecture interpreter in favor of a later one. */
async function firstNode(env: NodeJS.ProcessEnv, fs: PosixNpmInspectionFs): Promise<{ entry: string; physical: string }> {
  const entries = (env.PATH ?? '').split(':');
  requireFact(entries.length <= 256, 'PATH has too many entries');
  for (const folder of entries) {
    requireFact(path.isAbsolute(folder), 'Relative or empty PATH entry before Node makes normal launcher selection ambiguous');
    const entry = path.join(folder, 'node');
    try {
      const physical = await fs.realpath(entry);
      if (!(await fs.lstat(physical)).isFile() || !await fs.executable(physical)) continue;
      return { entry, physical };
    } catch (error) { if (!absent(error)) throw error; }
  }
  throw new Error('No standalone Node in inherited absolute PATH');
}

/** Inspect only the exact nested npm-global hierarchy measured in P02. No flat,
 * fallback vendor, pnpm or alternate npm layout is admitted. This read-only
 * result alone is not a launch or trust decision: cliClosure binds the identity
 * and revalidates each start. */
export async function inspectPosixCodexNpmClosure(entry: string, options: {
  platform?: NodeJS.Platform; arch?: string; env?: NodeJS.ProcessEnv; fs?: PosixNpmInspectionFs;
} = {}): Promise<PosixNpmInspection> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fs = options.fs ?? disk;
  try {
    requireFact(platform === 'darwin' || platform === 'linux', 'Not a supported POSIX platform');
    requireFact(path.isAbsolute(entry), 'Entry must be absolute');
    requireFact(!env.NODE_OPTIONS && !env.NODE_PATH, 'Node loader environment is not covered by this inspection');
    requireFact(!Object.entries(env).some(([key, value]) => value && (key.startsWith('LD_') || key.startsWith('DYLD_'))),
      'Native loader environment is not covered by this inspection');
    const launcher = await fs.realpath(entry);
    const packageRoot = path.dirname(path.dirname(launcher));
    requireFact(launcher === path.join(packageRoot, 'bin/codex.js') && packageRoot.endsWith('/lib/node_modules/@openai/codex'), 'Not the measured npm-global launcher hierarchy');
    const prefix = packageRoot.slice(0, -'/lib/node_modules/@openai/codex'.length) || '/';
    requireFact(entry === launcher || entry === path.join(prefix, 'bin/codex'), 'Unexpected launcher entry spelling');
    const node = await firstNode(env, fs);
    const files: PosixNpmClosureFacts['files'] = [];
    let remaining = MAX_BYTES;
    const read = async (role: string, file: string, executable = false, limit = remaining): Promise<FileRead> => {
      requireFact(await fs.realpath(file) === file, `Unexpected link: ${file}`);
      requireFact((await fs.lstat(file)).isFile(), `Not a regular file: ${file}`);
      if (executable) requireFact(await fs.executable(file), `Not executable: ${file}`);
      const result = await fs.read(file, Math.min(limit, remaining));
      requireFact(result.size <= Math.min(limit, remaining), `Inspection byte limit: ${file}`);
      remaining -= result.size;
      files.push({ role, path: file, size: result.size, sha256: result.sha256 });
      return result;
    };
    const folder = async (dir: string, required: string[], optional: string[] = []) => {
      requireFact(await fs.realpath(dir) === dir && (await fs.lstat(dir)).isDirectory(), `Unexpected directory link: ${dir}`);
      const names = await fs.readdir(dir);
      requireFact(names.length <= MAX_ENTRIES && names.every(name => name === "@openai" || safeName(name)), "Invalid directory listing");
      requireFact(required.every(name => names.includes(name)) && names.every(name => required.includes(name) || optional.includes(name)), `Missing or unexpected sibling in ${dir}`);
      for (const name of optional.filter(name => names.includes(name))) {
        const file = path.join(dir, name);
        requireFact(await fs.realpath(file) === file && (await fs.lstat(file)).isFile(), `Unexpected documentation entry: ${file}`);
      }
    };
    const json = async (role: string, file: string) => {
      const data = await read(role, file, false, PREFIX_BYTES);
      const value = JSON.parse(data.prefix.toString('utf8'));
      requireFact(value && typeof value === 'object' && !Array.isArray(value), `Invalid manifest: ${file}`);
      return value;
    };
    const arch = options.fs ? options.arch ?? process.arch : process.arch;
    requireFact(options.arch === undefined || arch === options.arch, 'Requested architecture differs from the running architecture');
    requireFact(arch === 'arm64' || arch === 'x64', 'Not a supported running architecture');
    const measured = platform === "darwin" && arch === "arm64";
    const docs = async (folderPath: string) => (await fs.readdir(folderPath)).filter(name => DOC.test(name));
    const mainDocs = await docs(packageRoot);
    await folder(packageRoot, ['bin', 'package.json', 'node_modules'], mainDocs);
    await folder(path.join(packageRoot, 'bin'), ['codex.js']);
    const launcherData = await read('launcher', launcher, true, PREFIX_BYTES);
    requireFact(supportedLauncher(launcherData, platform, arch), 'Unsupported Node launcher structure');
    const main = await json('main-manifest', path.join(packageRoot, 'package.json'));
    requireFact(main.name === '@openai/codex' && typeof main.version === 'string' && main.version.length <= 128 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(main.version) && main.type === 'module'
      && main.bin?.codex === 'bin/codex.js' && !('exports' in main) && !('imports' in main), 'Unexpected main manifest');
    requireFact(nodeSupportsArch(await read('node', node.physical, true), platform, arch),
      'First PATH Node is not a supported native image for the running architecture');
    const suffix = `${platform}-${arch}`;
    const packageName = `codex-${suffix}`;
    const platformVersion = `${main.version}-${suffix}`;
    requireFact(main.optionalDependencies?.[`@openai/${packageName}`] === `npm:@openai/codex@${platformVersion}`, 'Platform dependency alias or version does not match');
    const dependencyScope = path.join(packageRoot, 'node_modules/@openai');
    await folder(path.dirname(dependencyScope), ['@openai']);
    await folder(dependencyScope, [packageName]);
    const dependency = path.join(dependencyScope, packageName);
    const platformDocs = await docs(dependency);
    await folder(dependency, ['package.json', 'vendor'], platformDocs);
    const manifest = await json('platform-manifest', path.join(dependency, 'package.json'));
    requireFact(manifest.name === '@openai/codex' && manifest.version === platformVersion && singleton(manifest.os, platform)
      && singleton(manifest.cpu, arch) && !('exports' in manifest) && !('imports' in manifest), 'Platform package version, architecture or module resolution mismatch');
    const triple = `${arch === 'arm64' ? 'aarch64' : 'x86_64'}-${platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl'}`;
    const vendor = path.join(dependency, 'vendor');
    await folder(vendor, [triple]);
    const root = path.join(vendor, triple);
    const resourcesPresent = measured && (await fs.readdir(root)).includes('codex-resources');
    await folder(root, ['bin', 'codex-path', 'codex-package.json', ...(resourcesPresent ? ['codex-resources'] : [])]);
    await folder(path.join(root, 'bin'), ['codex', 'codex-code-mode-host']);
    await folder(path.join(root, 'codex-path'), ['rg']);
    const metadata = await json('package-metadata', path.join(root, 'codex-package.json'));
    const metadataKeys = ['layoutVersion', 'version', 'entrypoint', 'pathDir', 'target', 'variant', 'resourcesDir'];
    requireFact(metadata.layoutVersion === 1 && metadata.version === main.version && metadata.entrypoint === 'bin/codex'
      && Object.keys(metadata).every(key => metadataKeys.includes(key))
      && (resourcesPresent ? metadata.pathDir === 'codex-path' : metadata.pathDir === undefined || metadata.pathDir === 'codex-path')
      && (resourcesPresent ? metadata.target === triple : metadata.target === undefined || metadata.target === triple)
      && (resourcesPresent ? metadata.variant === 'codex' : metadata.variant === undefined || metadata.variant === 'codex')
      && (resourcesPresent ? metadata.resourcesDir === 'codex-resources' : metadata.resourcesDir === undefined),
      'Native package metadata does not match the launcher version, target or entrypoint');
    const extraPaths = [...mainDocs.map(name => path.join(packageRoot, name)), ...platformDocs.map(name => path.join(dependency, name))];
    if (resourcesPresent) {
      const resources = path.join(root, 'codex-resources');
      const voice = path.join(resources, 'voice');
      await folder(resources, ['voice']);
      const voiceNames = await fs.readdir(voice);
      await folder(voice, ['bin', 'lib', 'plugins', 'licenses'], voiceNames.filter(name => DATA.test(name)));
      await folder(path.join(voice, 'bin'), ['codex-voice-host']);
      extraPaths.push(path.join(voice, 'bin/codex-voice-host'));
      for (const dir of ['lib', 'plugins', 'licenses']) {
        const location = path.join(voice, dir);
        const names = await fs.readdir(location);
        requireFact(names.every(safeName), 'Unexpected resource path');
        await folder(location, names);
        extraPaths.push(...names.map(name => path.join(location, name)));
      }
      extraPaths.push(...voiceNames.filter(name => DATA.test(name)).map(name => path.join(voice, name)));
    }
    requireFact(extraPaths.length <= MAX_ENTRIES, 'Too many resources');
    const native = path.join(root, 'bin/codex');
    for (const [role, file] of [['native', native], ['code-mode-host', path.join(root, 'bin/codex-code-mode-host')], ['rg', path.join(root, 'codex-path/rg')]]) {
      requireFact(imageArch((await read(role, file, true)).prefix, platform) === arch, `Native image architecture mismatch: ${file}`);
    }
    for (const file of extraPaths) {
      const role = posixNpmResourceRole(packageRoot, platform, arch, file);
      requireFact(role, "Unsupported resource role: " + file);
      const extra = { ...role, path: file };
      const data = await read(extra.role, extra.path, extra.imageType !== undefined);
      if (extra.imageType !== undefined) {
        requireFact(imageArch(data.prefix, platform, extra.imageType) === arch, `Native image architecture or role mismatch: ${extra.path}`);
      } else {
        // runtime.json has its execute bit set in the real package; its role is still data.
        requireFact(data.prefix.length < 4 || ![0xcffaedfe, 0xfeedfacf, 0xcefaedfe, 0xfeedface, 0xcafebabe,
          0xcafebabf, 0xbebafeca, 0xbfbafeca, 0x7f454c46].includes(data.prefix.readUInt32BE(0)),
          `Unexpected native image in data role: ${extra.path}`);
      }
    }
    const finalNode = await firstNode(env, fs);
    requireFact(await fs.realpath(entry) === launcher && finalNode.physical === node.physical && finalNode.entry === node.entry, 'Launcher or PATH Node changed during inspection');
    return { ok: true, facts: { entry, launcher, nodeEntry: node.entry, node: node.physical, platform, arch, version: main.version,
      platformPackageVersion: platformVersion, packageRoot, native, files } };
  } catch (error) { return { ok: false, reason: error instanceof Error ? error.message : String(error) }; }
}
