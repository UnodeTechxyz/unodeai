import { declaredDirectShellIdentity } from '../backend/CommandShell';
import type { SecurityControlHostFileSystem } from '../security/SecurityControlLocations';

/** The editor's remote window alone does not locate a UI extension host. Shared with security locations. */
export function executionHostLocation(fileStorage: boolean, remoteName: string | undefined, workspaceExtension: boolean): SecurityControlHostFileSystem {
  if (!fileStorage) return 'unknown';
  return remoteName && workspaceExtension ? 'remote-extension-host' : 'local-desktop';
}

export type FileNavigationLocation = 'local' | 'remote' | 'virtual' | 'unqualified';

export function fileNavigationLocation(folderSchemes: readonly string[], fileStorage: boolean,
  remoteName: string | undefined, workspaceExtension: boolean): FileNavigationLocation {
  if (!folderSchemes.every((scheme) => scheme === 'file')) return 'virtual';
  if (!remoteName) return 'local';
  return executionHostLocation(fileStorage, remoteName, workspaceExtension) === 'remote-extension-host' ? 'remote' : 'unqualified';
}

/** Bounded diagnostic only: the window's remote authority and the actual host location are separate facts. */
export function executionHostDiagnostic(facts: {
  platform: NodeJS.Platform;
  arch: string;
  remoteName: string | undefined;
  workspaceExtension: boolean;
  fileStorage: boolean;
}): string {
  const location = executionHostLocation(facts.fileStorage, facts.remoteName, facts.workspaceExtension);
  const remote = facts.remoteName
    ? (/^[a-z0-9-]{1,40}$/i.test(facts.remoteName) ? facts.remoteName : 'unknown')
    : 'none';
  const wsl = location === 'unknown' ? 'unknown'
    : location === 'remote-extension-host' && facts.remoteName === 'wsl' && facts.platform === 'linux';
  const direct = declaredDirectShellIdentity(facts.platform);
  return `[execution-host] platform=${facts.platform} arch=${facts.arch} location=${location} windowRemote=${remote} `
    + `wslRemoteHost=${wsl} declaredDirectShell=${direct.kind} grammar=${direct.grammar}`;
}
