import { createHash } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pin from './native/recorder-pin.json';

export const DARWIN_CAPTURE_UNAVAILABLE = 'Microphone capture is unavailable. Reinstall the trusted extension or type instead.';

function regularPath(root: string, relative: string): string {
  const parts = relative.split('/');
  let file = root;
  for (const part of parts.slice(0, -1)) {
    file = join(file, part);
    if (!lstatSync(file).isDirectory()) throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
  }
  file = join(file, parts.at(-1)!);
  if (!lstatSync(file).isFile()) throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
  return file;
}

export function verifiedDarwinRecorder(root: string, forLaunch = false): string {
  if (pin.status !== 'pinned' || !pin.size || !pin.sha256 || !lstatSync(resolve(root)).isDirectory()) {
    throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
  }
  const base = realpathSync(resolve(root));
  const manifest = regularPath(base, 'resources/voice/darwin-arm64/manifest.json');
  const manifestFd = openSync(manifest, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const expected = JSON.stringify(pin, null, 2) + '\n';
    if (fstatSync(manifestFd).size !== Buffer.byteLength(expected) || readFileSync(manifestFd, 'utf8') !== expected) {
      throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
    }
  } finally { closeSync(manifestFd); }

  const file = regularPath(base, pin.path);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== pin.size || createHash('sha256').update(readFileSync(fd)).digest('hex') !== pin.sha256) {
      throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
    }
    const installedMode = () => {
      const current = lstatSync(regularPath(base, pin.path));
      if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
      return current.mode;
    };
    const mode = installedMode();
    if (forLaunch && !(mode & constants.S_IXUSR)) {
      // Apply execute permission to the verified descriptor, even if the path gets replaced.
      fchmodSync(fd, (mode & 0o7777) | constants.S_IXUSR);
      if (!(installedMode() & constants.S_IXUSR)) throw new Error(DARWIN_CAPTURE_UNAVAILABLE);
    }
  } finally { closeSync(fd); }
  return file;
}
