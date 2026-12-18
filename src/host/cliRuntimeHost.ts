/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the CLI programs of this window: external adoption and managed Codex, put together (v0.9.97)
 *  Builds the resolver every Claude and Codex start goes through, background diagnostics of an external program
 *  (closure, signature and idle observations), and, on Windows x64 with a valid bundled policy,
 *  managed Codex: its control journal, its instances, the launcher, the qualification steps and the updater.
 *  The editor's own calls (modal dialogs, notifications) come through the port, so this module starts nothing and
 *  asks nothing by itself.
 *--------------------------------------------------------------------------------------------*/

import { readSync, openSync, closeSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { ClosureHasher, computeCliClosure, codexLaunchPlanResolver, verifyManagedVersionFolder, type CliClosure } from '../backend/cliClosure';
import { isPosixCodexNpmLauncherCandidate, supportsPosixCodexNpmPlatform } from '../backend/posixCodexNpmClosure';
import {
  CLI_COMPATIBILITY_POLICY,
  loadCliCompatibilityPolicy,
  denyCliClosure,
  type ValidatedCliCompatibilityPolicy,
} from '../backend/cliCompatibilityPolicy';
import { cliProgramStamp, type CliRuntimeProvider } from '../backend/cliRuntime';
import { CODEX_STARTUP_FAILURE_SUMMARY } from '../backend/codexStartupStderr';
import type { CliSelection } from './CliUpdateSettings';
import type { HostShutdown } from '../backend/processTree';
import { externalPathInStore } from './cliAdoption';
import type { AdoptionSignatures } from './cliAdoptionDialog';
import { runExternalCodexGateProbe, runManagedCodexGateProbe } from './codexGateProbe';
import { runClaudeGateProbe } from './claudeGateProbe';
import type { CliGateProbeOutcome, CliProgramFacts } from './CliRuntimeChooser';
import { CliRuntimeResolver, managedChoice, type ExternalProgram } from './cliRuntimeResolver';
import { runtimeIdentityKey, type SessionRuntimePin } from './cliRuntimePin';
import {
  checkAuthenticodeSignatures,
  type AuthenticodeCheckResult,
  type AuthenticodeFile,
  type AuthenticodeFileVerdict,
} from './windowsAuthenticode';
import { createControlStore } from './managedCli/controlStore';
import { createInstanceStore } from './managedCli/instanceStore';
import { processCreationQuery, type ProcessCreationQuery } from './managedCli/processIdentity';
import { cliStoreReachableFrom, cliStoreRoots, newStoreToken, resolveCliStoreLocation, type CliStoreRoots } from './managedCli/storeLayout';
import type { ControlStoreApi, InstanceStoreApi, Liveness, ProcessIdentity, StoreId, VersionKey } from './managedCli/contracts';
import type { DownloadFetch, DownloadResponse } from './cliDelivery/boundedDownload';
import { ManagedCodexStore, type ManagedCodexStatus } from './managedCli/managedCodexStore';
import { ManagedLauncher, managedEntrypoint } from './managedCli/managedLauncher';
import type { ManagedHost } from './managedCli/qualify/keyFacts';
import { launchableKey } from './managedCli/qualify/policyReconcile';
import type { TryAgainDeps } from './managedCli/qualify/tryAgain';
import { AgentStartFailureChecks, type AgentStartFailure, type AgentStartFailureOutcome } from './managedCli/qualify/agentStartFailure';
import { CurrentReleaseUpdater, type CurrentTaskEvent } from './managedCli/updater/updater';
import { runCurrentDownloadTask } from './managedCli/updater/downloadTask';

import { receiptForKey, type ReceiptEntry } from './managedCli/qualify/receipt';
import { migrateLegacyReceipt } from './managedCli/qualify/migration';
import { qualifyVersion, activateVersion, type QualificationDeps } from './managedCli/qualify/qualification';
import { candidateId, CODEX_PACKAGE_ASSET, type ManagedCandidate } from './managedCli/updater/currentCandidate';

export interface CliRuntimeHostPort {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  execPath: string;
  extensionVersion: string;
  /** The extension's own storage folder; the place for the local store off Windows. */
  globalStorage: string;
  workspaceRoots(): string[];
  /** Every folder an agent may write, and every Folder Access grant: none may reach the store. */
  agentReach(): { writeRoots: string[]; folderAccessGrants: string[] };
  /** UnodeAi's own folder for checks, prepared outside every workspace; throws with the reason. */
  checkFolder(): string;
  externalProgram(provider: CliRuntimeProvider): ExternalProgram;
  physical(file: string): string;
  /** v0.9.106: asks the person for a program when none is set (see `CliRuntimeResolverDeps.chooseProgram`). */
  chooseProgram?(provider: CliRuntimeProvider): Promise<void>;
  /** The environment an agent starts with, every layer merged. */
  agentEnv(): NodeJS.ProcessEnv;
  pins: { load(sessionId: string): unknown; save(sessionId: string, pin: SessionRuntimePin): Promise<void> };
  /** v0.9.99: the person's Run anyway for a version a release marked bad (see `CliRuntimeResolverDeps.runAnyway`). */
  runAnyway?(provider: CliRuntimeProvider, closureDigest: string, compatibilityPolicyId: string): boolean;
  /** The window is trusted and its workspace binding is current. */
  windowAllowed(): boolean;
  shutdown: HostShutdown;
  /** Plain failure or LKG notice. Ordinary successful activation is silent. */
  onManagedNotice?(text: string): void;
  onManagedDiscoveryFailure?(detail: string): void;
  onManagedQualificationFailure?(version: string, detail?: string): void;
  onManagedCandidate?(version: string): void;
  onManagedMissingHosts?(hosts: string[]): void;
  /** A step of this window's download task, automatic, Update now or Try again, for the card. */
  onManagedTask?(event: CurrentTaskEvent): void;
  previousDiagnostics?(): unknown;
  onExternalDiagnostic?(record: Omit<ExternalCliDiagnostic, 'startupFailure'>): void | PromiseLike<void>;
  onExternalDiagnosticProblem?(message: string): void;
  log(line: string): void;
}

/** What managed Codex needs in this window, when this host offers it. */
export interface ManagedCodexHost {
  roots: CliStoreRoots;
  control: ControlStoreApi;
  instances: InstanceStoreApi;
  store: ManagedCodexStore;
  launcher: ManagedLauncher;
  updater: CurrentReleaseUpdater;
  qualification: TryAgainDeps;
  policy: ValidatedCliCompatibilityPolicy;
  entryForKey(key: VersionKey): ReceiptEntry | undefined;
  /** Why the store must not be used now, or undefined. */
  storeRefusal(): string | undefined;
  /**
   * Settles once this extension host's own creation time was asked. A lease names its holder by that time, and one
   * written with a pending holder could never be proved dead, so managed starts and tasks wait for it.
   */
  ready: Promise<void>;
  hostProcess(): ProcessIdentity;
  /**
   * After a real agent start of a managed version failed at the program's own level: one immediate check of that
   * version through the same final admission as every check. A failed check marks it `local-bad`; a passing one
   * makes the failure the environment's. Nothing is started again for the agent.
   */
  afterAgentStartFailure(storeId: StoreId, key: VersionKey, failure: AgentStartFailure): Promise<AgentStartFailureOutcome>;
}

export interface ExternalCliDiagnostic {
  provider: CliRuntimeProvider; physical: string; digest: string; checkedAt: string;
  version?: string; detail: string; result: 'pass' | 'problem';
  programStamp?: string;
  /** Version printed by a successful probe in this invocation. Advisory history may have other version sources. */
  measuredVersion?: string;
  /** Screened startup stderr is advisory text for this session only. */
  startupFailure?: string;
  failureCategory?: 'codex-startup';
  /** Returned to an explicit check when the earlier probe still owns the check slot. */
  blockedByEarlierProbe?: true;
}

export interface CliRuntimeHost {
  readonly host: ManagedHost;
  resolver: CliRuntimeResolver;
  hasher: ClosureHasher;
  policy: ValidatedCliCompatibilityPolicy;
  /** `cli-store`, which holds managed runtimes; undefined when no such folder can be used here. */
  storeRoot?: string;
  managed?: ManagedCodexHost;
  /** For Check / choose CLI: the facts of a program, starting nothing of it. */
  facts(provider: CliRuntimeProvider, executable: string): Promise<CliProgramFacts & { closure?: CliClosure }>;
  diagnose(provider: CliRuntimeProvider, physical: string, closure: CliClosure, launch: ExternalProgram, recheck?: boolean, explicitCurrent?: () => boolean): Promise<ExternalCliDiagnostic | undefined>;
  diagnostic(provider: CliRuntimeProvider, physical: string): ExternalCliDiagnostic | undefined;
  codexStartupDiagnostic(program: string): ExternalCliDiagnostic | undefined;
  clearCodexStartupFailure(programStamp: string): Promise<void>;
}

/** One read of the managed selection, using the same launch choice and records as new sessions. */
export function managedSelectionForSettings(managed: ManagedCodexHost, status: ManagedCodexStatus, host: ManagedHost): CliSelection | undefined {
  const choice = managedChoice(status);
  if (choice.kind !== 'external') {
    const record = status.control.kind === 'readable' ? status.control.snapshot.record : undefined;
    const instance = status.instance?.view;
    const launch = instance && choice.kind === 'managed' ? launchableKey({
      suspension: status.suspension, control: status.control, instance, policy: managed.policy, host,
    }) : undefined;
    const active = launch?.launchable ? launch : undefined;
    const entry = active ? managed.entryForKey(active.version.key) : undefined;
    const opened = status.instance?.open;
    const program = active && opened?.ok && entry?.managed
      ? managedEntrypoint(managed.instances.versionFolder(opened.ref, active.version.key), entry.managed.layout.entrypoint) : undefined;
    const stamp = program && cliProgramStamp(program);
    const facts = instance?.kind === 'readable' && active ? instance.snapshot.record : undefined;
    const installed = active && facts ? facts.versions[active.version.key] : undefined;
    const checked = active && facts ? facts.probes[active.version.key] : undefined;
    return { program, stamp, origin: 'configured', settingValue: '', managed: true, managementSource: choice.kind === 'refuse' ? 'Unknown (managed control unavailable)' : 'Managed Codex',
      identity: JSON.stringify([choice.kind, record?.enrolledStoreId, record?.generation, active?.version.key, active?.closureDigest, stamp]),
      problem: choice.kind === 'refuse' ? choice.message : launch && !launch.launchable ? launch.reason : program && !stamp ? 'The selected managed program file cannot be read. See Details on the Codex card.' : undefined,
      installed: { version: stamp ? installed?.version : undefined, at: stamp ? installed?.promotedAt : undefined, source: 'Managed download record' },
      checked: { version: checked ? installed?.version : undefined, at: checked?.startedAt, source: 'Managed compatibility check' },
      policy: record ? record.scheduler.autoMode ? 'Automatic' : 'Off (manual checks and updates)' : 'Unknown',
    };
  }
  return undefined;
}

export function managedCandidateFailureNotice(version: string, detail: string, active: string | undefined, auto: boolean): string {
  return active
    ? `Codex ${version} could not be checked: ${detail}. Still using ${active}.`
    : `Managed Codex ${version} isn't ready: ${detail}. ${auto ? "We'll check the next release automatically." : "Update now checks again."}`;
}

/** One advisory failure per exact candidate identity in this window; the card still gets every refusal. */
export function managedCandidateFailureReporter(
  notice: (version: string, detail: string) => void,
) {
  const noticed = new Set<string>();
  return (identity: string, version: string, detail: string, reportCard: () => void): void => {
    reportCard();
    if (noticed.has(identity)) return;
    noticed.add(identity);
    notice(version, detail);
  };
}

const CODEX_POLICY_HOST = { os: 'win32', arch: 'x64' } as const;

/** The download's fetch: the extension host's own, with VS Code's proxy support; no child process. */
const downloadFetch: DownloadFetch = async (url, init) => (await fetch(url, init)) as unknown as DownloadResponse;

/** The bundled policy, validated; an empty one when it does not validate, so nothing is ever qualified by mistake. */
function bundledPolicy(log: (line: string) => void): { policy: ValidatedCliCompatibilityPolicy; valid: boolean } {
  const loaded = loadCliCompatibilityPolicy();
  if (loaded.ok) return { policy: loaded.policy, valid: true };
  log(`The bundled CLI compatibility policy is not valid (${loaded.problems.slice(0, 3).join('; ')}); no CLI version is qualified and managed Codex is not offered.`);
  const empty = loadCliCompatibilityPolicy({ ...CLI_COMPATIBILITY_POLICY, entries: [] });
  if (!empty.ok) throw new Error('UnodeAi cannot read even an empty CLI compatibility policy.');
  return { policy: empty.policy, valid: false };
}

/** Creates one folder of the store's own path when it is missing; its parent already exists. */
function ensureFolder(folder: string): void {
  try {
    mkdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Whether a file starts with `MZ`: a program file Windows signs. */
function startsLikeProgram(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head[0] === 0x4d && head[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function createCliRuntimeHost(port: CliRuntimeHostPort): CliRuntimeHost {
  const hasher = new ClosureHasher();
  const { policy, valid: policyValid } = bundledPolicy(port.log);
  const host = { os: port.platform, arch: port.arch };

  // The CLI store lives in cli-store: on Windows below %LOCALAPPDATA% (never the roaming profile), elsewhere
  // in the extension's own storage.
  let storeRoot: string | undefined;
  if (port.platform === 'win32') {
    const location = resolveCliStoreLocation(port.env, 'win32', 'x64');
    if (location.ok) storeRoot = location.root;
    else port.log(`UnodeAi's CLI store is not available (${location.detail}). External programs can run while their checks refresh in the background; managed Codex is not offered.`);
  } else {
    storeRoot = path.join(port.globalStorage, 'cli-store');
  }
  if (storeRoot) {
    try {
      if (port.platform === 'win32') ensureFolder(path.dirname(storeRoot));
      else mkdirSync(path.dirname(storeRoot), { recursive: true });
      ensureFolder(storeRoot);
    } catch (error) {
      port.log(`UnodeAi could not prepare its CLI store (${error instanceof Error ? error.message : String(error)}).`);
      storeRoot = undefined;
    }
  }

  const signaturesOf = async (provider: CliRuntimeProvider, closure: CliClosure): Promise<AdoptionSignatures> => {
    if (port.platform !== 'win32') return { status: 'not-checked', reason: 'publisher signatures are checked on Windows only' };
    if (provider === 'claude-cli') return { status: 'not-checked', reason: 'this UnodeAi records no Claude publisher to check against' };
    let cwd: string;
    try {
      cwd = port.checkFolder();
    } catch (error) {
      return { status: 'not-checked', reason: error instanceof Error ? error.message : String(error) };
    }
    const absolute = (relative: string) => (closure.root ? path.join(closure.root, ...relative.split('/')) : closure.executable);
    const programs = closure.files.map((file) => absolute(file.path)).filter(startsLikeProgram);
    // Shown, never gating: each program file is checked against the OpenAI signer, then against Microsoft's, then as
    // a file without a signature, and the dialog says which held.
    const request = (files: AuthenticodeFile[]) => checkAuthenticodeSignatures({
      files, signers: policy.signers, ownedFolder: cwd, ownedTmp: cwd, workspaceRoots: port.workspaceRoots(), worktreeRoots: [],
    });
    const verdicts = new Map<string, AuthenticodeFileVerdict>();
    let remaining = programs;
    let revocation: Extract<AuthenticodeCheckResult, { status: 'checked' }>['revocation'] = 'not-applicable';
    for (const signer of ['openai', 'microsoft-crt', 'unsigned'] as const) {
      if (remaining.length === 0) break;
      const result = await request(remaining.map((file) => ({ path: file, signer })));
      if (result.status !== 'checked') return result;
      for (const verdict of result.files) {
        if (verdict.accepted || signer === 'unsigned' || verdict.revoked) verdicts.set(verdict.path, verdict);
      }
      if (result.revocation === 'not-confirmed-offline') revocation = 'not-confirmed-offline';
      else if (result.revocation === 'confirmed-online' && revocation === 'not-applicable') revocation = 'confirmed-online';
      remaining = remaining.filter((file) => !verdicts.has(file));
    }
    const files = programs.map((file) => verdicts.get(file)).filter((verdict): verdict is AuthenticodeFileVerdict => verdict !== undefined);
    const counts = { openai: 0, 'microsoft-crt': 0, unsigned: 0 };
    for (const verdict of files) if (verdict.accepted) counts[verdict.signer]++;
    return {
      status: 'checked',
      accepted: files.every((verdict) => verdict.accepted),
      revoked: files.some((verdict) => !verdict.accepted && verdict.revoked),
      files,
      notSent: closure.files.map((file) => absolute(file.path)).filter((file) => !programs.includes(file)),
      counts,
      unsignedFiles: files.filter((verdict) => verdict.accepted && verdict.signer === 'unsigned').map((verdict) => verdict.path),
      revocation,
    };
  };

  const closureOptions = (provider: CliRuntimeProvider) => ({ platform: port.platform,
    ...(provider === 'codex-cli' && supportsPosixCodexNpmPlatform(port.platform) ? { posixNpm: { env: port.agentEnv(), arch: port.arch } } : {}) });
  const probe = async (provider: CliRuntimeProvider, launch: { executable: string; shell: boolean }, closure?: CliClosure): Promise<CliGateProbeOutcome> => {
    let cwd: string;
    try {
      cwd = port.checkFolder();
    } catch (error) {
      return { result: 'fail', detail: error instanceof Error ? error.message : String(error) };
    }
    const request = { probeCwd: cwd, workspaceRoots: port.workspaceRoots(), agentEnv: port.agentEnv() };
    const result = provider === 'codex-cli'
      ? await runExternalCodexGateProbe({ executable: launch.executable, ...request, ...(closure?.kind === 'posix-npm' ? { codexLaunch: codexLaunchPlanResolver(closure, hasher) } : {}) })
      : await runClaudeGateProbe({ launch, ...request });
    if (result.result !== 'pass') {
      const startup = 'startupFailure' in result && typeof result.startupFailure === 'string' ? result.startupFailure : undefined;
      return { result: result.result, detail: result.detail,
        ...(provider === 'codex-cli' && result.endedBeforeStop ? { endedBeforeStop: true } : {}),
        ...(result.confirmStopped ? { confirmStopped: result.confirmStopped } : {}),
        ...(startup ? { startupFailure: startup, version: result.version } : {}) };
    }
    if (closure?.kind === 'posix-npm') {
      const after = await computeCliClosure({ provider, executable: launch.executable }, hasher, closureOptions(provider));
      if (!after.ok || after.closure.kind !== closure.kind || after.closure.digest !== closure.digest) return { result: 'fail', detail: 'The Codex package or Node changed during the check.' };
    }
    return { result: 'pass', version: result.version ?? result.versionOutput, measuredVersion: result.version, versionOutput: result.versionOutput, startedAt: result.startedAt, durationMs: result.durationMs };
  };

  // Completed results are observations, never admission facts. Do not read legacy adoption records.
  const checked = new Map<string, ExternalCliDiagnostic>();
  const seen = new Set<string>();
  const current = new Map<CliRuntimeProvider, string>();
  const diagnosticKey = (provider: CliRuntimeProvider, physical: string, digest: string) => runtimeIdentityKey({ pinVersion: 1, mode: 'external', provider, executable: physical, closureDigest: digest }, port.platform);
  // Restore only advisory observations. Corrupt history must not affect resolution or authorization.
  try {
    const raw = port.previousDiagnostics?.();
    if (Array.isArray(raw)) for (const item of raw.slice(0, 32)) {
      if (!item || (item.provider !== 'claude-cli' && item.provider !== 'codex-cli')
        || typeof item.physical !== 'string' || !path.isAbsolute(item.physical) || item.physical.length > 4096
        || typeof item.digest !== 'string' || !/^[0-9a-f]{64}$/.test(item.digest)
        || typeof item.checkedAt !== 'string' || item.checkedAt.length > 40
        || typeof item.detail !== 'string' || item.detail.length > 1000
        || (item.result !== 'pass' && item.result !== 'problem')
        || (item.version !== undefined && (typeof item.version !== 'string' || item.version.length > 128))) continue;
      const record: ExternalCliDiagnostic = { provider: item.provider, physical: item.physical, digest: item.digest,
        checkedAt: item.checkedAt, detail: item.detail, result: item.result, version: item.version,
        programStamp: typeof item.programStamp === 'string' && item.programStamp.length <= 4200 ? item.programStamp : undefined,
        ...(item.provider === 'codex-cli' && item.result === 'problem' && item.failureCategory === 'codex-startup'
          ? { failureCategory: 'codex-startup' } : {}) };
      const key = diagnosticKey(record.provider, record.physical, record.digest);
      checked.set(key, record);
      seen.add(key);
    }
  } catch { /* no usable observations */ }
  let probeStopUnconfirmed: { endedBeforeStop?: true; confirmStopped?: () => boolean } | undefined;
  let diagnosticQueue: Promise<ExternalCliDiagnostic | undefined> = Promise.resolve(undefined);
  const saveDiagnostic = async (key: string, record: ExternalCliDiagnostic) => {
    checked.set(key, record);
    if (checked.size > 32) checked.delete(checked.keys().next().value!);
    const { startupFailure, ...stored } = record;
    try { await port.onExternalDiagnostic?.(stored); } catch (error) { port.log('CLI diagnostic could not be saved: ' + String(error)); }
  };
  const diagnose: CliRuntimeHost['diagnose'] = async (provider, physical, closure, launch, recheck = false, explicitCurrent) => {
    const key = diagnosticKey(provider, physical, closure.digest);
    current.set(provider, key);
    if (!recheck && seen.has(key)) return;
    seen.add(key);
    diagnosticQueue = diagnosticQueue.then(async (): Promise<ExternalCliDiagnostic | undefined> => {
      // An early Codex exit allows a clicked retry, while idle checks still honor the unconfirmed stop.
      const retryAfterEarlyExit = recheck && probeStopUnconfirmed?.endedBeforeStop;
      if (recheck && probeStopUnconfirmed && !retryAfterEarlyExit
        && !port.shutdown.started && port.windowAllowed() && explicitCurrent?.() !== false) {
        if (!probeStopUnconfirmed.confirmStopped?.()) {
          const detail = probeStopUnconfirmed.confirmStopped
            ? 'An earlier check may still be running. Check again after it stops.'
            : 'UnodeAi could not verify that the earlier check stopped. Reload the window before checking again.';
          return { provider, physical, digest: closure.digest, checkedAt: new Date().toISOString(), result: 'problem',
            blockedByEarlierProbe: true, detail };
        }
        probeStopUnconfirmed = undefined;
      }
      let version = closure.posixNpm?.version;
      let measuredVersion: string | undefined;
      let startupFailure: string | undefined;
      const programStamp = provider === 'codex-cli' ? cliProgramStamp(physical) : undefined;
      const problems: string[] = [];
      let signatureDetail = 'Publisher signature not checked';
      const unchanged = async () => {
        const after = await computeCliClosure({ provider, executable: launch.executable }, hasher, closureOptions(provider));
        return after.ok && after.closure.digest === closure.digest && after.closure.executable === closure.executable;
      };
      try {
        if (!await unchanged()) throw new Error('Program changed before check');
        const signatures = await signaturesOf(provider, closure);
        if (signatures.status === 'checked') {
          signatureDetail = signatures.accepted ? 'Signature check passed' : 'Signature check failed';
          if (!signatures.accepted || signatures.revocation === 'not-confirmed-offline') problems.push(signatureDetail + ' (revocation: ' + signatures.revocation + ')');
        } else {
          signatureDetail += ': ' + signatures.reason;
          if (provider === 'codex-cli' && port.platform === 'win32') problems.push(signatureDetail);
        }
      } catch (error) { problems.push('Signature check unavailable: ' + String(error)); }
      try {
        if ((probeStopUnconfirmed && !retryAfterEarlyExit) || !await unchanged()
          || port.shutdown.started || !port.windowAllowed() || explicitCurrent?.() === false) {
          problems.push('Idle check unavailable');
        } else {
          const outcome = await probe(provider, { executable: launch.shell ? launch.executable : physical, shell: launch.shell }, closure);
          if (outcome.result === 'stop-unconfirmed') probeStopUnconfirmed = outcome;
          version = outcome.version ?? version;
          if (outcome.result === 'pass') measuredVersion = outcome.measuredVersion;
          else {
            startupFailure = outcome.startupFailure;
            problems.push(startupFailure ? 'Codex CLI could not start' : 'Idle check: ' + outcome.detail);
          }
        }
      } catch (error) { problems.push('Idle check unavailable: ' + String(error)); }
      if (!await unchanged()) {
        problems.push('Program changed during check; result not attributed to the changed bytes');
        version = undefined;
        measuredVersion = undefined;
        startupFailure = undefined;
      }
      if (explicitCurrent?.() === false) return undefined;
      const record: ExternalCliDiagnostic = { provider, physical, digest: closure.digest, checkedAt: new Date().toISOString(),
        version, detail: (problems.length ? problems.join('; ') + '; ' + signatureDetail : 'Idle check passed; ' + signatureDetail).slice(0, 1000),
        result: problems.length ? 'problem' : 'pass', ...(programStamp ? { programStamp, startupFailure } : {}),
        ...(startupFailure ? { failureCategory: 'codex-startup' } : {}) };
      await saveDiagnostic(key, record);
      port.log(provider + ' ' + (version ?? '') + ': ' + record.detail);
      if (!explicitCurrent && record.result === 'problem') {
        port.onExternalDiagnosticProblem?.(record.failureCategory === 'codex-startup'
          ? CODEX_STARTUP_FAILURE_SUMMARY
          : provider + ': ' + record.detail + '. The agent can keep running.');
      }
      return measuredVersion ? { ...record, measuredVersion } : record;
    }).catch(error => {
      port.log('CLI diagnostic unavailable: ' + String(error));
      if (!explicitCurrent) port.onExternalDiagnosticProblem?.(provider + ': background check unavailable. The agent can keep running.');
      return undefined;
    });
    return diagnosticQueue;
  };

  const facts = async (provider: CliRuntimeProvider, executable: string): Promise<CliProgramFacts & { closure?: CliClosure }> => {
    const physical = port.physical(executable);
    if (storeRoot && externalPathInStore(physical, storeRoot)) {
      throw new Error('This program is inside UnodeAi\'s own CLI store. UnodeAi starts the programs there only as managed Codex.');
    }
    const outcome = await computeCliClosure({ provider, executable }, hasher, closureOptions(provider));
    if (!outcome.ok) throw new Error(`UnodeAi could not check the program's files (${outcome.message}).`);
    const closure = outcome.closure;
    if (provider === 'codex-cli' && isPosixCodexNpmLauncherCandidate(physical, port.platform) && closure.kind !== 'posix-npm') {
      throw new Error('Unsupported Codex npm launcher or package structure.');
    }
    if (closure.kind === 'posix-npm' && closure.executable !== physical) throw new Error('The Codex launcher changed while its files were checked.');
    const verdict = denyCliClosure(policy, closure, host);
    if (verdict) {
      return {
        verdict: 'blocked-bad', closureDigest: closure.digest, reason: verdict.reason, closure,
        version: verdict.entry.version, compatibilityPolicyId: verdict.compatibilityPolicyId,
        runAnyway: port.runAnyway?.(provider, closure.digest, verdict.compatibilityPolicyId) === true,
      };
    }
    return { verdict: 'external', closureDigest: closure.digest, version: closure.posixNpm?.version, closure };
  };

  const managed = port.platform === 'win32' && port.arch === 'x64' && policyValid && storeRoot
    ? createManagedCodexHost(port, storeRoot, policy, hasher)
    : undefined;

  const resolver = new CliRuntimeResolver({
    platform: port.platform,
    host,
    policy,
    hasher,
    ...(supportsPosixCodexNpmPlatform(port.platform) ? { posixNpmEnv: () => port.agentEnv() } : {}),
    pins: port.pins,
    externalProgram: (provider) => port.externalProgram(provider),
    physical: (file) => port.physical(file),
    ...(port.chooseProgram ? { chooseProgram: (provider: CliRuntimeProvider) => port.chooseProgram!(provider) } : {}),
    ...(storeRoot ? { storeRoot } : {}),
    ...(port.runAnyway ? { runAnyway: (provider: CliRuntimeProvider, digest: string, policyId: string) => port.runAnyway!(provider, digest, policyId) } : {}),
    externalPathInStore: (physical, root) => externalPathInStore(physical, root),
    ...(managed ? { managed: { status: () => managed.store.status(), launcher: managed.launcher } } : {}),
    diagnose,
  });

  return {
    host,
    resolver,
    hasher,
    policy,
    ...(storeRoot ? { storeRoot } : {}),
    ...(managed ? { managed } : {}),
    facts,
    diagnose,
    clearCodexStartupFailure: (programStamp) => {
      // An earlier idle probe may still be writing its result. Clear after it, before any later explicit check.
      const clearing = diagnosticQueue.then(async () => {
        for (const [key, record] of checked) {
          if (record.provider === 'codex-cli' && record.programStamp === programStamp && (record.startupFailure || record.failureCategory)) {
            await saveDiagnostic(key, { ...record, startupFailure: undefined, failureCategory: undefined });
          }
        }
        return undefined;
      });
      diagnosticQueue = clearing;
      return clearing;
    },
    codexStartupDiagnostic: (program) => {
      const stamp = cliProgramStamp(program);
      if (!stamp) return undefined;
      const observed = checked.get(current.get('codex-cli') ?? '');
      if (observed?.programStamp === stamp) return observed;
      // Restored observations are newest first. A failed check of different program bytes does not follow the selection.
      return [...checked.values()].find(record => record.provider === 'codex-cli' && record.programStamp === stamp);
    },
    diagnostic: (provider, physical) => {
      const record = checked.get(current.get(provider) ?? "");
      return record && diagnosticKey(provider, physical, record.digest) === diagnosticKey(record.provider, record.physical, record.digest) ? record : undefined;
    },
  };
}

function createManagedCodexHost(
  port: CliRuntimeHostPort,
  root: string,
  policy: ValidatedCliCompatibilityPolicy,
  hasher: ClosureHasher,
): ManagedCodexHost {
  const roots = cliStoreRoots(root);
  // The query's own folder is prepared when the first lease is judged, not at activation.
  const processCreations: ProcessCreationQuery = (pids) => {
    let folder: string;
    try {
      folder = port.checkFolder();
    } catch {
      return Promise.resolve('unavailable');
    }
    return processCreationQuery({ ownedFolder: folder, ownedTmp: folder, workspaceRoots: port.workspaceRoots() })(pids);
  };
  const identity: ProcessIdentity = { pid: process.pid, creation: 'pending' };
  // Asked when managed Codex is first used in this window, not at activation: a window that never uses it runs no query.
  let asked: Promise<void> | undefined;
  const ready = (): Promise<void> => (asked ??= processCreations([process.pid]).then((answer) => {
    const creation = answer === 'unavailable' ? undefined : answer.get(process.pid);
    if (creation) identity.creation = creation;
    else port.log('UnodeAi could not read its own process creation time, so no managed Codex version it uses is ever collected.');
  }, () => undefined));
  const hostProcess = (): ProcessIdentity => identity;
  const ownerLiveness = async (owner: ProcessIdentity): Promise<Liveness> => {
    if (owner.creation === 'pending') return 'unknown';
    const answer = await processCreations([owner.pid]);
    if (answer === 'unavailable') return 'unknown';
    const creation = answer.get(owner.pid);
    return creation === undefined || creation !== owner.creation ? 'dead' : 'alive';
  };
  const taskDeps = {
    fetch: downloadFetch,
    hostIdentity: hostProcess,
    ownerLiveness,
    writeRoots: () => { const reach = port.agentReach(); return [...reach.writeRoots, ...reach.folderAccessGrants]; },
    workspaceRoots: port.workspaceRoots(),
  };
  const instances = createInstanceStore(roots, { processCreations, log: port.log });
  const control = createControlStore({
    root,
    admissionState: (storeId) => {
      const open = instances.open(storeId);
      return open.ok ? instances.admissionState(open.ref) : 'missing';
    },
  });
  const entryForKey = (key: VersionKey): ReceiptEntry | undefined => {
    const state = control.read();
    if (state.kind !== 'readable' || !state.snapshot.record.enrolledStoreId) return;
    const opened = instances.open(state.snapshot.record.enrolledStoreId);
    if (!opened.ok) return;
    const view = instances.read(opened.ref);
    if (view.kind !== 'readable') return;
    const receipt = receiptForKey(policy, view.snapshot.record, key, CODEX_POLICY_HOST);
    return receipt.kind === 'verified' ? receipt.entry : undefined;
  };
  const storeRefusal = (): string | undefined => {
    const reach = port.agentReach();
    return cliStoreReachableFrom(root, [...reach.writeRoots, ...reach.folderAccessGrants])
      ? 'A folder an agent may use reaches UnodeAi\'s CLI store, so managed Codex is not used. Remove that folder from the agent\'s Folder Access.'
      : undefined;
  };

  // A Reset recorded here wakes this window's updater, which then finds no enrolled instance and stops its task.
  const store = new ManagedCodexStore({ control, instances, onInstanceRetired: () => updater.refresh() });
  const launcher = new ManagedLauncher({
    control,
    instances,
    policy, managedHost: CODEX_POLICY_HOST, onFallback: port.onManagedNotice,
    launchableKey: (record, instance) => {
      const decided = launchableKey({
        suspension: { present: false },
        control: { kind: 'readable', authority: 'ok', floor: record.reductionEpoch, snapshot: { generation: record.generation, digest: '', record } },
        instance: { kind: 'readable', snapshot: { generation: instance.generation, digest: '', record: instance } },
        policy,
        host: CODEX_POLICY_HOST,
      });
      return decided.launchable && decided.version.storeId === record.enrolledStoreId
        ? { key: decided.version.key, closureDigest: decided.closureDigest }
        : undefined;
    },
    hasher,
    host: hostProcess,
    get ready() { return prepare(); },
    queryCreation: async (pid) => {
      const answer = await processCreations([pid]);
      return answer === 'unavailable' ? undefined : answer.get(pid);
    },
    storeRefusal,
  });

  const qualification: TryAgainDeps = {
    control,
    instance: instances,
    policy,
    host: CODEX_POLICY_HOST,
    get hostProcess() { return hostProcess(); },
    checkClosure: (folder, layout) => verifyManagedVersionFolder(folder, layout, hasher),
    runManagedProbe: async (executable, workFolder, hooks, entry) => {
      const result = await runManagedCodexGateProbe({ executable, workFolder, expectedVersionOutput: entry.versionOutput, hostEnv: port.env }, {
        onSpawned: (pid, step) => { if (step === 'app-server') hooks.onSpawned(pid); },
      });
      return result.result === 'pass'
        ? { result: 'pass', versionOutput: result.versionOutput, durationMs: result.durationMs }
        : { result: result.result, detail: result.detail, ...(result.versionOutput ? { versionOutput: result.versionOutput } : {}), durationMs: result.durationMs };
    },
    now: () => new Date().toISOString(),
    stillAllowed: () => port.windowAllowed() && !port.shutdown.started && !storeRefusal(),
    newToken: () => newStoreToken(),
    downloadAndPromote: async (ref, entry, signal, repair) => {
      const view = control.read();
      if (view.kind !== 'readable') return { ok: false, reason: 'store-unusable', detail: 'the managed Codex record cannot be used' };
      // Try again's download: its steps reach the card like the updater's, until it ends.
      let ended = false;
      const candidate: ManagedCandidate = { version: entry.version, os: entry.os, arch: entry.arch, asset: CODEX_PACKAGE_ASSET, sha256: entry.managed.artifact.sha256, size: entry.managed.artifact.size };
      const report = (event: CurrentTaskEvent) => { if (!ended) port.onManagedTask?.(event); };
      const result = await runCurrentDownloadTask({
        kind: 'manual', decidedOn: view.snapshot, candidate, repair, policy, host: CODEX_POLICY_HOST, control, instances, instance: ref, promoteCandidate: instances.promote,
      }, {
        ...taskDeps, signal, stillAllowed: () => port.windowAllowed() && !port.shutdown.started,
        onPhase: (phase) => report({ type: 'phase', kind: 'manual', candidate, phase }),
        onProgress: (receivedBytes, size) => report({ type: 'progress', kind: 'manual', candidate, receivedBytes, size }),
      });
      report({ type: 'ended', kind: 'manual', candidate, result });
      ended = true;
      if (result.outcome !== 'verified') {
        return { ok: false, reason: 'publish-failed', detail: 'detail' in result ? String(result.detail) : result.outcome };
      }
      const after = instances.read(ref);
      if (after.kind !== 'readable') return { ok: false, reason: 'store-unusable', detail: 'the instance record cannot be read' };
      return { ok: true, key: result.key, alreadyPromoted: result.alreadyPromoted, snapshot: after.snapshot };
    },
  };

  const prepare = async (): Promise<void> => {
    await ready();
    await migrateLegacyReceipt(qualification).catch(error => port.log('Managed Codex receipt migration refused: ' + String(error)));
  };
  const failureNotice = managedCandidateFailureReporter((version, detail) => {
    const status = store.status();
    const active = status.instance?.view && launchableKey({ suspension: status.suspension, control: status.control, instance: status.instance.view, host: CODEX_POLICY_HOST, policy });
    const auto = status.control.kind === 'readable' && status.control.snapshot.record.scheduler.autoMode;
    port.onManagedNotice?.(managedCandidateFailureNotice(version, detail, active?.launchable ? active.versionName : undefined, auto));
  });
  const updater = new CurrentReleaseUpdater({
    control,
    instances,
    policy,
    host: CODEX_POLICY_HOST,
    timers: {
      now: () => Date.now(),
      setTimeout: (callback, ms) => setTimeout(callback, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    windowAllowed: () => port.windowAllowed(),
    shutdown: port.shutdown,
    task: taskDeps,
    beforeCheck: prepare,
    promoteCandidate: instances.promote,
    onCurrentTask: event => {
      const report = () => port.onManagedTask?.(event);
      if (event.type === 'ended' && event.kind === 'automatic' && event.result.outcome === 'failed') failureNotice(candidateId(event.candidate), event.candidate.version, event.result.detail, report);
      else report();
    },
    onCandidate: candidate => port.onManagedCandidate?.(candidate.version),
    onDiscoveryFailure: port.onManagedDiscoveryFailure,
    onMissingHosts: port.onManagedMissingHosts,
    onPromoted: async (ref, key, allowed, kind) => {
      const view = control.read();
      if (!allowed() || view.kind !== 'readable') return;
      const facts = instances.read(ref);
      if (facts.kind !== 'readable') return;
      const receipt = receiptForKey(policy, facts.snapshot.record, key, CODEX_POLICY_HOST);
      if (receipt.kind !== 'verified') return;
      const reportFailure = (detail: string) => {
        const report = () => port.onManagedQualificationFailure?.(receipt.entry.version, detail);
        if (kind === 'automatic') failureNotice(receipt.entry.id, receipt.entry.version, detail, report);
        else report();
      };
      const reportSuccess = () => port.onManagedQualificationFailure?.(receipt.entry.version);
      const deps: QualificationDeps = { ...qualification, stillAllowed: () => allowed() && qualification.stillAllowed?.() !== false };
      if (facts.snapshot.record.probes[key]?.closureDigest === receipt.closureDigest &&
        facts.snapshot.record.probes[key]?.versionOutput === receipt.entry.versionOutput) {
        if (view.snapshot.record.active?.key !== key) {
          const result = await activateVersion(deps, ref, key);
          if (!result.activated && allowed()) reportFailure(result.reason);
          else if (result.activated) reportSuccess();
          return result.activated ? 'activated' as const : 'ready' as const;
        }
        return 'activated' as const;
      }
      const result = await qualifyVersion(deps, ref, key, 'qualification');
      if (result.outcome !== 'ready') {
        reportFailure(result.detail);
        return 'check-failed' as const;
      }
      if (!result.activation.activated && allowed()) reportFailure(result.activation.reason);
      else if (result.activation.activated) reportSuccess();
      return result.activation.activated ? 'activated' as const : 'ready' as const;
    },
  });

  const failureChecks = new AgentStartFailureChecks(qualification);
  const afterAgentStartFailure = async (storeId: StoreId, key: VersionKey, failure: AgentStartFailure): Promise<AgentStartFailureOutcome> => {
    await ready();
    return failureChecks.check(storeId, key, failure);
  };

  return { roots, control, instances, store, launcher, updater, qualification, policy, entryForKey, storeRefusal, get ready() { return prepare(); }, hostProcess, afterAgentStartFailure };
}

export { cliStoreRoots };
