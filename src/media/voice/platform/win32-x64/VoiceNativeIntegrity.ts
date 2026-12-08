import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { VOICE_NATIVE_PIN } from './VoiceNativePin';

export const NATIVE_UNAVAILABLE = 'Voice capture is unavailable. Reinstall the trusted extension or type instead.';

function resolvedRoot(root: string): string {
  return realpathSync(resolve(root));
}

function fixedPath(base: string, relative: string): string {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  let path = base;
  for (const segment of relative.split('/')) {
    path = join(path, segment);
    if (lstatSync(path).isSymbolicLink() || !same(realpathSync(path), path)) throw new Error(NATIVE_UNAVAILABLE);
  }
  if (!lstatSync(path).isFile()) throw new Error(NATIVE_UNAVAILABLE);
  return path;
}

export function verifiedNativeModule(root: string): string {
  if (!(Number(process.versions.napi) >= VOICE_NATIVE_PIN.napiVersion)) throw new Error(NATIVE_UNAVAILABLE);
  const base = resolvedRoot(root);
  const manifest = readFileSync(fixedPath(base, 'resources/voice/manifest.json'), 'utf8');
  if (manifest !== JSON.stringify(VOICE_NATIVE_PIN, null, 2) + '\n') throw new Error(NATIVE_UNAVAILABLE);
  const path = fixedPath(base, VOICE_NATIVE_PIN.path);
  if (lstatSync(path).size !== VOICE_NATIVE_PIN.size ||
      createHash('sha256').update(readFileSync(path)).digest('hex') !== VOICE_NATIVE_PIN.sha256) throw new Error(NATIVE_UNAVAILABLE);
  return path;
}
export function verifiedRunner(root: string): string {
  return fixedPath(resolvedRoot(root), 'out/media/voice/VoiceCaptureChild.js');
}
