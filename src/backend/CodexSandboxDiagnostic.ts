import { realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { ResolvedCodexPermissionProfile } from './CodexPermissionProfile';
import type { CommandShellIdentity } from './CommandShell';
import { interruptionDetail, type InterruptionDetail } from './InterruptionDetail';
import { isPathInsideOrEqual } from './pathContainment';
import { isWindowsCodexHelperError, isWindowsLocalAbsolutePath, windowsCodexMetadataTarget } from './WindowsCodexSandboxAdapter';

export interface CodexSandboxAttempt {
  launch: object;
  threadId: string;
  turnId: string;
  turnRun: object;
  command: string;
  cwd?: string;
}

type RootRelation = 'inside' | 'outside' | 'unresolved' | 'none';

/** Closed-list evidence for local diagnostics and the live card. No paths, payloads or identifiers. */
export interface CodexSandboxCrossingDiagnostic {
  origin: 'requested-before-failure' | 'same-attempt-failure' | 'unknown';
  cwd: RootRelation;
  target: RootRelation;
  profile: ResolvedCodexPermissionProfile | 'unknown';
  network: 'on' | 'off' | 'unknown';
  networkRequested: boolean;
  failure?: 'command-failed';
  localMetadataRead: boolean;
}

function physicalLocalPath(value: string): string | undefined {
  if (!path.isAbsolute(value) || value.length > 1000 || /^[\\/]{2}|[\x00-\x1f\x7f*?]/.test(value)) return undefined;
  if (process.platform === 'win32' && !isWindowsLocalAbsolutePath(value)) return undefined;
  try {
    const physical = realpathSync.native(value);
    return /^[\\/]{2}/.test(physical) ? undefined : physical;
  } catch { return undefined; }
}

export function codexSandboxCrossingDiagnostic(input: {
  request?: CodexSandboxAttempt;
  failure?: CodexSandboxAttempt;
  failureSeen: boolean;
  cwd?: string;
  command: string;
  shell: CommandShellIdentity;
  actionCommands?: readonly string[];
  writeRoots?: readonly string[];
  profile?: ResolvedCodexPermissionProfile;
  network?: boolean;
  networkRequested: boolean;
}): CodexSandboxCrossingDiagnostic {
  const { request, failure, writeRoots, cwd } = input;
  const sameAttempt = !!request && !!failure && request.launch === failure.launch
    && request.threadId === failure.threadId && request.turnId === failure.turnId
    && request.turnRun === failure.turnRun && request.command === failure.command && request.cwd === failure.cwd;
  const physicalCwd = cwd ? physicalLocalPath(cwd) : undefined;
  const roots = writeRoots && writeRoots.length <= 32 ? writeRoots.map(physicalLocalPath) : undefined;
  const relation = (physical: string | undefined): RootRelation => {
    if (!physical || !roots) return 'unresolved';
    if (roots.some((root) => root && isPathInsideOrEqual(root, physical))) return 'inside';
    return roots.includes(undefined) ? 'unresolved' : 'outside';
  };
  const literalTarget = process.platform === 'win32' && request && input.actionCommands
    ? windowsCodexMetadataTarget(input.command, input.shell, input.actionCommands) : undefined;
  let physicalTarget: string | undefined;
  if (physicalCwd && literalTarget) {
    physicalTarget = physicalLocalPath(path.join(physicalCwd, literalTarget));
  }
  // A shell provider, special file, or a redirected target cannot establish a local metadata read in this folder.
  let localMetadataRead = false;
  if (physicalTarget && physicalCwd && isPathInsideOrEqual(physicalCwd, physicalTarget)) {
    try {
      const stat = statSync(physicalTarget);
      localMetadataRead = stat.isFile() || stat.isDirectory();
    } catch { /* The target changed or could not be read. */ }
  }
  return {
    origin: sameAttempt ? 'same-attempt-failure' : request && !input.failureSeen ? 'requested-before-failure' : 'unknown',
    cwd: cwd ? relation(physicalCwd) : 'none',
    target: input.command ? relation(physicalTarget) : 'none',
    profile: input.profile ?? 'unknown',
    network: input.network === undefined ? 'unknown' : input.network ? 'on' : 'off',
    networkRequested: input.networkRequested,
    ...(sameAttempt ? { failure: 'command-failed' as const } : {}),
    localMetadataRead,
  };
}

/** Called only for App Server turn failures, never model text or command output. */
export function codexNativeErrorDetail(error: unknown, folder: string): InterruptionDetail {
  const detail = interruptionDetail(error);
  if (process.platform === 'win32' && error instanceof Error
    && isWindowsCodexHelperError(error.message.slice(0, 16_384))
    && folder.length > 0 && folder.length <= 1000 && !/[\x00-\x1f\x7f]/.test(folder)) {
    detail.codexSandboxFolder = interruptionDetail(new Error(folder)).message;
  }
  return detail;
}
