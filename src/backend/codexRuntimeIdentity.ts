/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the exact identity of a launched Codex binary (v0.9.111, design R7 §5.2 G/H)
 *
 *  Native image qualification is matched by version, platform and the binary's SHA-256. The hash is computed from the
 *  physical file that was launched, streamed, and cached by path, size and modification time, so an unchanged binary is
 *  hashed once per extension session. A file that cannot be read yields no identity, which is never qualified.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { NativeImageRuntime } from '../image/NativeImageQualification';

const cache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

export async function codexRuntimeIdentity(executable: string, version: string | undefined,
  platform = `${process.platform}-${process.arch}`): Promise<NativeImageRuntime | undefined> {
  if (!version) return undefined;
  try {
    const before = await stat(executable);
    if (!before.isFile()) return undefined;
    const known = cache.get(executable);
    if (known && known.size === before.size && known.mtimeMs === before.mtimeMs) return { version, platform, sha256: known.sha256 };
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      createReadStream(executable).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve());
    });
    const after = await stat(executable);
    // A file replaced while it was read has no single identity.
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return undefined;
    const sha256 = hash.digest('hex');
    cache.set(executable, { size: after.size, mtimeMs: after.mtimeMs, sha256 });
    return { version, platform, sha256 };
  } catch {
    return undefined;
  }
}
