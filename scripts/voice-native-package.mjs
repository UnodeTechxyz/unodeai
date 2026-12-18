import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { fileURLToPath } from 'node:url';
import DARWIN_VOICE_PIN from '../src/media/voice/platform/darwin-arm64/native/recorder-pin.json' with { type: 'json' };

export { DARWIN_VOICE_PIN };

// The generated pin is shared by the runtime and the packaging verifier, not
// derived from a potentially modified manifest in a staging directory.
const pinText = readFileSync(new URL('../src/media/voice/platform/win32-x64/VoiceNativePin.ts', import.meta.url), 'utf8');
export const VOICE_PIN = JSON.parse(pinText.match(/export const VOICE_NATIVE_PIN = (\{[\s\S]*\}) as const;/)[1]);
for (const [file, expected] of [
  ['../src/media/voice/platform/win32-x64/native/audio-capture.cpp', VOICE_PIN.sourceSha256],
  ['./voice-native-build-lock.json', VOICE_PIN.buildLockSha256],
  ['../src/media/voice/platform/darwin-arm64/native/audio-capture.mm', DARWIN_VOICE_PIN.sourceSha256],
  ['./voice-darwin-build-lock.json', DARWIN_VOICE_PIN.buildLockSha256],
]) {
  if (createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex') !== expected) {
    throw new Error('Voice native source/build lock differs from generated pin: ' + file);
  }
}
export const VOICE_MANIFEST = 'resources/voice/manifest.json';
export const VOICE_RUNNER = 'out/media/voice/VoiceCaptureChild.js';
export const DARWIN_VOICE_MANIFEST = 'resources/voice/darwin-arm64/manifest.json';
export const VOICE_RESOURCES = [VOICE_MANIFEST, VOICE_PIN.path, DARWIN_VOICE_MANIFEST, DARWIN_VOICE_PIN.path];
export const VOICE_REQUIRED = [VOICE_RUNNER, ...VOICE_RESOURCES];

function assertDarwinVoicePinned() {
  if (DARWIN_VOICE_PIN.status !== 'pinned' || !Number.isSafeInteger(DARWIN_VOICE_PIN.size) ||
      DARWIN_VOICE_PIN.size < 1 || !/^[a-f0-9]{64}$/.test(DARWIN_VOICE_PIN.sha256)) {
    throw new Error('Darwin voice recorder has not been built and pinned. Packaging requires the signed Apple Silicon recorder.');
  }
}

export function verifyVoiceFile(root, file, bundled) {
  const target = join(root, file);
  if (file === DARWIN_VOICE_PIN.path) {
    assertDarwinVoicePinned();
    if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Packaged Apple Silicon recorder must be a regular file at ' + file);
    }
  }
  verifyVoiceBytes(file, readFileSync(target), bundled);
}

let runnerBytes;
// Rebuild just the small standalone runner in memory from the reviewed source. Never execute it.
export function expectedVoiceRunner() {
  runnerBytes ??= Buffer.from(buildSync({
    absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
    entryPoints: { 'media/voice/VoiceCaptureChild': 'src/media/voice/VoiceCaptureChild.ts' },
    outdir: 'out', bundle: true, platform: 'node', format: 'cjs', target: 'node18', write: false,
  }).outputFiles[0].contents);
  return Buffer.from(runnerBytes);
}

export function verifyVoiceBytes(file, bytes, bundled = true) {
  if (file === VOICE_PIN.path) {
    if (bytes.length !== VOICE_PIN.size || createHash('sha256').update(bytes).digest('hex') !== VOICE_PIN.sha256) {
      throw new Error('Voice module bytes do not match the pinned hash and size.');
    }
  } else if (file === DARWIN_VOICE_PIN.path) {
    assertDarwinVoicePinned();
    if (bytes.length !== DARWIN_VOICE_PIN.size || createHash('sha256').update(bytes).digest('hex') !== DARWIN_VOICE_PIN.sha256) {
      throw new Error('Voice module bytes do not match the pinned Apple Silicon recorder hash and size.');
    }
  } else if (file === VOICE_RUNNER && bundled) {
    if (!bytes.equals(expectedVoiceRunner())) throw new Error('Voice runner bytes differ from the standalone build.');
  } else if (file === VOICE_MANIFEST || file === DARWIN_VOICE_MANIFEST) {
    const pin = file === VOICE_MANIFEST ? VOICE_PIN : DARWIN_VOICE_PIN;
    if (bytes.toString('utf8') !== JSON.stringify(pin, null, 2) + '\n') {
      throw new Error('Voice manifest does not match the pinned inventory.');
    }
  }
}
export function voiceMembership(files, { bundled = true } = {}) {
  const seen = new Set();
  for (const file of files) {
    const folded = file.toLowerCase();
    if (file.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Noncanonical package entry: ' + file);
    if (/^\.v0911[45]-evidence\//.test(folded) || folded.startsWith('out/media/voice/__tests__/')) {
      throw new Error('Voice test or evidence must not ship: ' + file);
    }
    if (folded === 'resources/voice' || folded.startsWith('resources/voice/') || folded.startsWith(VOICE_RUNNER.toLowerCase()) || (bundled && folded.startsWith('out/media/voice/'))) {
      if (!VOICE_REQUIRED.includes(file) || seen.has(file)) throw new Error('Unexpected voice entry: ' + file);
      seen.add(file);
    }
  }
  for (const file of VOICE_REQUIRED) if (!seen.has(file)) throw new Error('Missing voice entry: ' + file);
}
