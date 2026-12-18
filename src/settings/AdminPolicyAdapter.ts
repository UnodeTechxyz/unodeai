import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const MAX_ADMIN_POLICY_BYTES = 64 * 1024;

export type PolicyRead =
  | { kind: 'absent'; verified: boolean }
  | { kind: 'bytes'; bytes: Buffer }
  | { kind: 'unverifiable'; reason: string }
  | { kind: 'unsupported'; reason: string };

export interface AdminPolicyAdapter {
  read(reverify?: boolean, backgroundPoll?: boolean): Promise<PolicyRead>;
}

export interface PolicyPathEntry {
  readonly path: string;
  readonly stat: BigIntStats;
}

/** Native ownership/access probe. Fixture implementations may supply synthetic ownership. */
export type PolicyOwnershipProbe = (entries: readonly PolicyPathEntry[]) => Promise<boolean>;

interface Chain {
  entries: PolicyPathEntry[];
  missing: boolean;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev && a.mode === b.mode
    && a.uid === b.uid && a.gid === b.gid;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return sameEntry(a, b) && a.isFile() && b.isFile() && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function sameChain(a: Chain, b: Chain): boolean {
  return a.missing === b.missing && a.entries.length === b.entries.length
    && a.entries.every((entry, i) => sameEntry(entry.stat, b.entries[i].stat));
}

/** Shared bounded file reader. Production adapters supply the volume/filesystem root as trustRoot. */
export function createFilePolicyAdapter(
  policyPath: string,
  trustRoot: string,
  probe: PolicyOwnershipProbe,
  noFollow = false,
): AdminPolicyAdapter {
  const rel = relative(trustRoot, policyPath);
  if (!isAbsolute(policyPath) || !isAbsolute(trustRoot) || !rel || isAbsolute(rel)
    || rel === '..' || rel.startsWith('..' + sep)) {
    throw new Error('Invalid policy path');
  }
  const paths = [policyPath];
  for (let parent = dirname(policyPath); ; parent = dirname(parent)) {
    paths.unshift(parent);
    if (relative(trustRoot, parent) === '') break;
  }

  async function inspect(): Promise<Chain> {
    const entries: PolicyPathEntry[] = [];
    for (const path of paths) {
      let stat: BigIntStats;
      try {
        stat = await lstat(path, { bigint: true });
      } catch (error) {
        if (isMissing(error) && entries.length > 0) return { entries, missing: true };
        throw error;
      }
      if (stat.isSymbolicLink() || (path === policyPath ? !stat.isFile() : !stat.isDirectory())) {
        throw new Error('Policy path contains a link or unexpected file type');
      }
      entries.push({ path, stat });
    }
    return { entries, missing: false };
  }

  // Stat identity is checked at every decision and poll. The loader requests
  // occasional forced ownership probes for non-unmanaged state, even when
  // metadata has not changed (e.g. parent ACL changes).
  let cached: { chain: Chain; result: PolicyRead } | undefined;
  function sameIdentity(a: Chain, b: Chain): boolean {
    return sameChain(a, b)
      && (a.missing || sameFile(a.entries[a.entries.length - 1].stat, b.entries[b.entries.length - 1].stat));
  }

  async function verify(initial: Chain): Promise<PolicyRead> {
    try {
      if (initial.missing) {
        // Optional absence is unmanaged on first load, but only a stable, protected
        // parent chain can establish verified removal of an existing snapshot.
        let protectedChain = false;
        try { protectedChain = await probe(initial.entries); } catch { /* Unverified absence. */ }
        const after = await inspect();
        if (!sameChain(initial, after)) return { kind: 'unverifiable', reason: 'Policy path changed during verification' };
        let verified = false;
        try { verified = protectedChain && await probe(after.entries); } catch { /* Unverified absence. */ }
        if (!sameChain(after, await inspect())) return { kind: 'unverifiable', reason: 'Policy path changed during verification' };
        return { kind: 'absent', verified };
      }
      if (!await probe(initial.entries)) return { kind: 'unverifiable', reason: 'Policy ownership or access could not be verified' };
      const expected = initial.entries[initial.entries.length - 1].stat;
      if (expected.size > BigInt(MAX_ADMIN_POLICY_BYTES)) return { kind: 'unverifiable', reason: 'Policy exceeds size limit' };
      const handle = await open(policyPath, constants.O_RDONLY | (noFollow ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0));
      try {
        const before = await handle.stat({ bigint: true });
        if (!sameFile(expected, before)) return { kind: 'unverifiable', reason: 'Policy file changed during open' };
        const buffer = Buffer.alloc(MAX_ADMIN_POLICY_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length > MAX_ADMIN_POLICY_BYTES) return { kind: 'unverifiable', reason: 'Policy exceeds size limit' };
        const after = await inspect();
        if (!sameChain(initial, after) || !await probe(after.entries)
          || !sameFile(before, after.entries[after.entries.length - 1].stat)
          || !sameFile(before, await handle.stat({ bigint: true }))
          || BigInt(length) !== before.size) {
          return { kind: 'unverifiable', reason: 'Policy changed during read or verification' };
        }
        const final = await inspect();
        if (!sameChain(after, final) || !sameFile(before, final.entries[final.entries.length - 1].stat)) {
          return { kind: 'unverifiable', reason: 'Policy changed during final verification' };
        }
        return { kind: 'bytes', bytes: buffer.subarray(0, length) };
      } finally {
        await handle.close();
      }
    } catch {
      // A failed read/open/probe is not evidence of absence.
      return { kind: 'unverifiable', reason: 'Policy path could not be read or verified' };
    }
  }

  return {
    async read(reverify = false): Promise<PolicyRead> {
      try {
        const initial = await inspect();
        if (!reverify && cached && sameIdentity(cached.chain, initial)) return cached.result;
        cached = undefined;
        const result = await verify(initial);
        if (sameIdentity(initial, await inspect())) cached = { chain: initial, result };
        else return { kind: 'unverifiable', reason: 'Policy path changed during verification' };
        return result;
      } catch {
        cached = undefined;
        return { kind: 'unverifiable', reason: 'Policy path could not be read or verified' };
      }
    },
  };
}

export function posixOwnershipProbe(entries: readonly PolicyPathEntry[]): Promise<boolean> {
  return Promise.resolve(entries.every(({ stat }) => stat.uid === 0n && (stat.mode & 0o022n) === 0n));
}

export function policyPathUnder(base: string): string {
  return resolve(base, 'UnodeAi', 'policy.json');
}
