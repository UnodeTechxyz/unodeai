import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lockPath = join(root, 'scripts', 'voice-native-build-lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const [toolchainArg, headersArg, ...extra] = process.argv.slice(2);
const syntheticOnly = extra.length === 1 && extra[0] === '--synthetic-only';
if (process.platform !== 'win32' || process.arch !== 'x64' || !toolchainArg || !headersArg || (extra.length && !syntheticOnly)) {
  throw new Error('Usage on Windows x64: node scripts/build-voice-native.mjs <approved llvm-mingw root> <approved node-api-headers root>');
}
const toolchain = resolve(toolchainArg);
const headers = resolve(headersArg);
for (const [base, pins] of [[toolchain, lock.toolchain.files], [headers, lock.headers.files]]) {
  for (const [name, digest] of Object.entries(pins)) {
    if (hash(readFileSync(join(base, name))) !== digest) throw new Error('Build input hash mismatch: ' + name);
  }
}
const source = join(root, 'src/media/voice/platform/win32-x64/native/audio-capture.cpp');
const sourceText = readFileSync(source, 'utf8');
if (!syntheticOnly && hash(readFileSync(source)) !== lock.sourceSha256) throw new Error('Native source differs from build lock');
const symbols = ['node_api.def', 'js_native_api.def'].map(name => readFileSync(join(headers, 'def', name), 'utf8')).join('\n');
const inventory = sourceText.split('#define API_LIST(X)')[1].split('#define DECLARE')[0];
for (const [, name] of inventory.matchAll(/X\((\w+)\)/g)) {
  if (!new RegExp('^\\s*' + name + '\\s*$', 'm').test(symbols)) throw new Error('Unapproved Node-API symbol ' + name);
}
const compiler = join(toolchain, 'bin/clang++.exe');
const objdump = join(toolchain, 'bin/llvm-objdump.exe');
const nativeTest = join(dirname(source), 'native-self-test.cjs');
const scratch = mkdtempSync(join(root, '.voice-native-build-'));
const args = [
  '--target=x86_64-w64-mingw32', '-std=c++17', '-DNAPI_VERSION=8', '-I' + join(headers, 'include'),
  '-O2', '-shared', '-static', '-fno-exceptions', '-fno-rtti',
  '-ffile-prefix-map=' + root + '=.', '-ffile-prefix-map=' + toolchain + '=toolchain',
  '-ffile-prefix-map=' + headers + '=headers',
  '-Wl,--no-insert-timestamp', '-Wl,--strip-all',
];
function run(exe, argv, cwd) {
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: join(toolchain, 'bin'),
    TEMP: cwd, TMP: cwd, TMPDIR: cwd };
  const result = spawnSync(exe, argv, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (result.status !== 0) throw new Error(exe + ': ' + result.status + '\n' + result.stdout + result.stderr + String(result.error ?? ''));
  return result.stdout;
}
function build(folder, fake = false) {
  const cwd = join(scratch, folder);
  mkdirSync(cwd);
  const output = join(cwd, 'audio-capture.node');
  run(compiler, [...args, ...(fake ? ['-DVOICE_TEST_BACKEND'] : []), source, '-lole32', '-luuid', '-o', output], cwd);
  return output;
}
try {
  if (syntheticOnly) {
    const fake = build('synthetic', true);
    console.log(run(process.execPath, [nativeTest, 'suite', fake], dirname(fake)).trim());
  } else {
  const first = build('first');
  const second = build('second');
  const bytes = readFileSync(first);
  const other = readFileSync(second);
  console.log('Build A SHA-256: ' + hash(bytes));
  console.log('Build B SHA-256: ' + hash(other));
  if (!bytes.equals(other)) throw new Error('Native builds differ');
  const pe = run(objdump, ['-p', first], dirname(first));
  if (!pe.includes('coff-x86-64') || !pe.includes('PE32+') || !pe.includes('napi_register_module_v1') ||
      !pe.includes('node_api_module_get_api_version_v1') || !/Entry d 0+ 0+ Delay Import Directory/.test(pe)) {
    throw new Error('Incorrect native module format');
  }
  const imports = [...pe.matchAll(/DLL Name: (\S+)/g)].map(m => m[1].toLowerCase()).sort();
  if (!imports.length || imports.some(name => !/^(kernel32|ole32|api-ms-win-crt-[a-z]+-l1-1-0)\.dll$/.test(name))) {
    throw new Error('Unexpected native DLL imports: ' + imports.join(', '));
  }
  run(process.execPath, [nativeTest, 'require-only', first], dirname(first));
  const fake = build('synthetic', true);
  console.log(run(process.execPath, [nativeTest, 'suite', fake], dirname(fake)).trim());
  const relative = 'resources/voice/win32-x64/audio-capture.node';
  const target = join(root, relative);
  const manifest = {
    schema: 1, platform: 'win32', arch: 'x64', path: relative, napiVersion: 8,
    sha256: hash(bytes), size: bytes.length, sourceSha256: hash(readFileSync(source)),
    buildLockSha256: hash(readFileSync(lockPath)), unsigned: true, imports,
  };
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  writeFileSync(join(root, 'resources/voice/manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(dirname(dirname(source)), 'VoiceNativePin.ts'),
    '// Generated by scripts/build-voice-native.mjs; do not edit.\n' +
    'export const VOICE_NATIVE_PIN = ' + JSON.stringify(manifest, null, 2) + ' as const;\n');
  console.log(pe);
  console.log('Module bytes: ' + bytes.length);
  }
} finally {
  // mkdtemp returned a fixed child of this checkout; never remove an external path.
  if (dirname(scratch) !== root) throw new Error('Unexpected build scratch path');
  rmSync(scratch, { recursive: true, force: true });
}
