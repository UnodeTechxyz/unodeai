import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { workspacePhysicalFacts, type WorkspaceIdentityFileSystem } from '../security/PhysicalControlIdentity';

export interface WorkspaceRootBinding {
  readonly root: string;
  readonly id: string;
  /** Old key is usable only with filesystem ownership evidence (or on Windows). */
  readonly legacyId?: string;
}

export interface WorkspaceRootIdentityDeps {
  platform?: NodeJS.Platform;
  fileSystem?: WorkspaceIdentityFileSystem;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Bind once at activation. Windows retains the exact published formula, including slash handling. */
export function bindWorkspaceRootIdentity(root: string, deps: WorkspaceRootIdentityDeps = {}): WorkspaceRootBinding {
  const platform = deps.platform ?? process.platform;
  const paths = platform === process.platform ? path : platform === 'win32' ? path.win32 : path.posix;
  const resolved = paths.resolve(root);
  const legacy = () => digest(resolved.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
  if (platform === 'win32') {
    const id = legacy();
    return { root, id, legacyId: id };
  }
  // Do not collapse '..' through a symlink before observing a POSIX path.
  const absolute = paths.isAbsolute(root) ? root.replace(/\/+$/, '') || '/' : resolved;
  const facts = workspacePhysicalFacts(absolute, platform, deps.fileSystem, paths);
  // Domain separation from every old path hash, including an already-lowercase POSIX path.
  // Keep exact lexical spelling when the location's rule is not established.
  const name = facts?.rule === 'insensitive' ? facts.physical.toLowerCase()
    : facts?.rule === 'sensitive' ? facts.physical : absolute;
  const id = digest(JSON.stringify(['workspace-root-v2', name, facts?.identity.dev.toString(), facts?.identity.ino.toString()]));
  return { root, id, ...(facts?.legacyOwned && resolved === absolute ? { legacyId: legacy() } : {}) };
}

/** All consumers use the same digest; the optional activation binding avoids repeated filesystem reads. */
export function workspaceRootIdentity(root: string, binding?: WorkspaceRootBinding): string {
  return binding?.root === root ? binding.id : bindWorkspaceRootIdentity(root).id;
}
