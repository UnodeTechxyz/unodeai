/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the CLI programs of this window: external adoption and managed Codex, put together (v0.9.97)
 *  Builds the resolver every Claude and Codex start goes through, the person's adoption of an external program
 *  (its facts, the dialog, the compatibility check, the record), and, on Windows x64 with a valid bundled policy,
 *  managed Codex: its control journal, its instances, the launcher, the qualification steps and the updater.
 *  The editor's own calls (modal dialogs, notifications) come through the port, so this module starts nothing and
 *  asks nothing by itself.
 *--------------------------------------------------------------------------------------------*/

import { readSync, openSync, closeSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { ClosureHasher, computeCliClosure, codexLaunchPlanResolver, verifyManagedVersionFolder, type CliClosure } from '../backend/cliClosure';
import { supportsPosixCodexNpmPlatform } from '../backend/posixCodexNpmClosure';
import {
  CLI_COMPATIBILITY_POLICY,
  cliStoreVersionKey,
  loadCliCompatibilityPolicy,
  qualifyCliClosure,
  type PolicyEntry,
  type ValidatedCliCompatibilityPolicy,
} from '../backend/cliCompatibilityPolicy';
import { cliProgramStamp, type CliRuntimeProvider } from '../backend/cliRuntime';
import type { CliSelection } from './CliUpdateSettings';
import type { HostShutdown } from '../backend/processTree';
import { findAdoption, recordAdoption, externalPathInStore, forgetAdoptions, type AdoptionContext } from './cliAdoption';
import { adoptionDialog, type AdoptionSignatures } from './cliAdoptionDialog';
import { runExternalCodexGateProbe, runManagedCodexGateProbe } from './codexGateProbe';
import { runClaudeGateProbe } from './claudeGateProbe';
import type { CliGateProbeOutcome, CliProgramFacts } from './CliRuntimeChooser';
import { CliRuntimeResolver, managedChoice, type ExternalProgram } from './cliRuntimeResolver';
import type { SessionRuntimePin } from './cliRuntimePin';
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
import { launchableKey } from './managedCli/qualify/policyReconcile';
import type { TryAgainDeps } from './managedCli/qualify/tryAgain';
import { AgentStartFailureChecks, type AgentStartFailure, type AgentStartFailureOutcome } from './managedCli/qualify/agentStartFailure';
import { ManagedCodexUpdater, type UpdaterTaskEvent } from './managedCli/updater/updater';
import { runDownloadTask } from './managedCli/updater/downloadTask';

export interface CliRuntimeHostPort {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  execPath: string;
  extensionVersion: string;
  /** The extension's own storage folder; the place for adoption records off Windows. */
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
  /** A downloaded and checked version waits for the person's OK; told once per version in this window. */
  onManagedVersionVerified?(key: VersionKey, entry: PolicyEntry): void;
  /** A step of this window's download task, automatic, Update now or Try again, for the card. */
  onManagedTask?(event: UpdaterTaskEvent): void;
  log(line: string): void;
}

/** What managed Codex needs in this window, when this host offers it. */
export interface ManagedCodexHost {
  roots: CliStoreRoots;
  control: ControlStoreApi;
  instances: InstanceStoreApi;
  store: ManagedCodexStore;
  launcher: ManagedLauncher;
  updater: ManagedCodexUpdater;
  qualification: TryAgainDeps;
  policy: ValidatedCliCompatibilityPolicy;
  entryForKey(key: VersionKey): PolicyEntry | undefined;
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

export interface CliRuntimeHost {
  resolver: CliRuntimeResolver;
  hasher: ClosureHasher;
  policy: ValidatedCliCompatibilityPolicy;
  /** `cli-store`, which holds the adoption records; undefined when no such folder can be used here. */
  storeRoot?: string;
  managed?: ManagedCodexHost;
  /** For Check / choose CLI: the facts of a program, starting nothing of it. */
  facts(provider: CliRuntimeProvider, executable: string): Promise<CliProgramFacts & { closure?: CliClosure }>;
  /** For Check / choose CLI: the compatibility check, after the OK. */
  probe(provider: CliRuntimeProvider, launch: { executable: string; shell: boolean }, closure?: CliClosure): Promise<CliGateProbeOutcome>;
  /** For Check / choose CLI: the record of an adoption, after a pass. */
  adopt(provider: CliRuntimeProvider, closure: CliClosure, outcome: Extract<CliGateProbeOutcome, { result: 'pass' }>): void;
  forgetAdoptions(): number;
}

/** One read of the managed selection, using the same launch choice and records as new sessions. */
export function managedSelectionForSettings(managed: ManagedCodexHost, status: ManagedCodexStatus, host: { os: string; arch: string }): CliSelection | undefined {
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
      policy: record ? record.scheduler.autoMode ? 'Automatic (review required)' : 'Off (manual checks and updates)' : 'Unknown',
    };
  }
  return undefined;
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

  // The adoption records live in cli-store: on Windows below %LOCALAPPDATA% (never the roaming profile), elsewhere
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

  const adoptionContext = (): AdoptionContext | undefined => (storeRoot
    ? { storeRoot, reach: port.agentReach(), platform: port.platform }
    : undefined);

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
    if (result.result !== 'pass') return { result: result.result, detail: result.detail };
    if (closure?.kind === 'posix-npm') {
      const after = await computeCliClosure({ provider, executable: launch.executable }, hasher, closureOptions(provider));
      if (!after.ok || after.closure.kind !== closure.kind || after.closure.digest !== closure.digest) return { result: 'fail', detail: 'The Codex package or Node changed during the check.' };
    }
    return { result: 'pass', version: result.version ?? result.versionOutput, versionOutput: result.versionOutput, startedAt: result.startedAt, durationMs: result.durationMs };
  };

  const adopt = (provider: CliRuntimeProvider, closure: CliClosure, outcome: Extract<CliGateProbeOutcome, { result: 'pass' }>): void => {
    const context = adoptionContext();
    if (!context) throw new Error('UnodeAi has no CLI store folder to record your choice in.');
    const written = recordAdoption({
      provider,
      closure,
      version: outcome.version,
      probe: { result: 'pass', versionOutput: outcome.versionOutput, ranAt: outcome.startedAt, durationMs: outcome.durationMs },
      decidedAt: new Date().toISOString(),
      extensionVersion: port.extensionVersion,
    }, context);
    if (!written.ok && written.reason !== 'exists') throw new Error(`UnodeAi could not record your choice (${written.detail}).`);
  };

  const facts = async (provider: CliRuntimeProvider, executable: string): Promise<CliProgramFacts & { closure?: CliClosure }> => {
    const physical = port.physical(executable);
    if (storeRoot && externalPathInStore(physical, storeRoot)) {
      throw new Error('This program is inside UnodeAi\'s own CLI store. UnodeAi starts the programs there only as managed Codex, after your OK for each version.');
    }
    const outcome = await computeCliClosure({ provider, executable }, hasher, closureOptions(provider));
    if (!outcome.ok) throw new Error(`UnodeAi could not check the program's files (${outcome.message}).`);
    const closure = outcome.closure;
    if (closure.kind === 'posix-npm' && closure.executable !== physical) throw new Error('The Codex launcher changed while its files were checked.');
    const verdict = qualifyCliClosure(policy, closure, host);
    if (verdict.verdict === 'blocked-bad') {
      return {
        verdict: 'blocked-bad', closureDigest: closure.digest, reason: verdict.reason, closure,
        version: verdict.entry.version, compatibilityPolicyId: verdict.compatibilityPolicyId,
        runAnyway: port.runAnyway?.(provider, closure.digest, verdict.compatibilityPolicyId) === true,
      };
    }
    if (verdict.verdict === 'qualified') return { verdict: 'qualified', closureDigest: closure.digest, version: verdict.version, compatibilityPolicyId: verdict.compatibilityPolicyId, closure };
    const context = adoptionContext();
    const found = context ? findAdoption(provider, physical, closure, context) : undefined;
    if (found?.adopted) return { verdict: 'adopted', closureDigest: closure.digest, version: found.record.version, adoptionId: found.adoptionId, closure };
    const dialog = adoptionDialog({
      provider,
      executable: physical,
      closure,
      signatures: await signaturesOf(provider, closure),
      host: { platform: port.platform, arch: port.arch, env: port.env, execPath: port.execPath },
    });
    return { verdict: 'needs-adoption', closureDigest: closure.digest, dialog, closure };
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
    adoption: {
      find: (provider, executable, closure) => {
        const context = adoptionContext();
        const found = context ? findAdoption(provider, executable, closure, context) : undefined;
        return found?.adopted ? { version: found.record.version } : undefined;
      },
      adopt: async (provider, executable, closure, launch, onPending) => {
        const label = provider === 'claude-cli' ? 'Claude' : 'Codex';
        const notice = `Using ${label} CLI, not yet tested with this release. Checking it in the background.`;
        onPending?.(notice);
        port.log(notice);
        // Only record a completed check of the exact captured files. A failed check is a reminder, not a start gate.
        void probe(provider, { executable: launch.shell ? launch.executable : executable, shell: launch.shell }).then(async outcome => {
          if (outcome.result !== 'pass') { port.log(`${label} CLI background check did not pass. The agent can keep running.`); return; }
          const after = await computeCliClosure({ provider, executable: launch.executable }, hasher, { platform: port.platform });
          if (!after.ok || after.closure.digest !== closure.digest) { port.log(`${label} CLI changed during its background check; the check was not recorded.`); return; }
          port.log(`Using ${label} CLI ${outcome.version}, not yet tested with this release.`);
          try { adopt(provider, closure, outcome); } catch { port.log(`${label} CLI check could not be saved. The agent can keep running.`); }
        }).catch(() => port.log(`${label} CLI background check could not finish. The agent can keep running.`));
        return { ok: true, version: 'not-yet-checked' };
      },
    },
  });

  return {
    resolver,
    hasher,
    policy,
    ...(storeRoot ? { storeRoot } : {}),
    ...(managed ? { managed } : {}),
    facts,
    probe,
    adopt,
    forgetAdoptions: () => (storeRoot ? forgetAdoptions({ storeRoot }) : 0),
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
  const entryForKey = (key: VersionKey): PolicyEntry | undefined => policy.entries.find((entry) => entry.provider === 'codex-cli'
    && entry.status === 'qualified' && entry.os === 'win32' && entry.arch === 'x64' && !!entry.managed && cliStoreVersionKey(entry) === key);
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
    entryForKey,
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
    get ready() { return ready(); },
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
    newToken: () => newStoreToken(),
    downloadAndPromote: async (ref, entry, signal) => {
      const view = control.read();
      if (view.kind !== 'readable') return { ok: false, reason: 'store-unusable', detail: 'the managed Codex record cannot be used' };
      // Try again's download: its steps reach the card like the updater's, until it ends.
      let ended = false;
      const report = (event: UpdaterTaskEvent) => { if (!ended) port.onManagedTask?.(event); };
      const result = await runDownloadTask({
        kind: 'manual', decidedOn: view.snapshot, entry, policy, host: CODEX_POLICY_HOST, control, instances, instance: ref,
      }, {
        ...taskDeps, signal, stillAllowed: () => port.windowAllowed() && !port.shutdown.started,
        onPhase: (phase) => report({ type: 'phase', kind: 'manual', entry, phase }),
        onProgress: (receivedBytes, size) => report({ type: 'progress', kind: 'manual', entry, receivedBytes, size }),
      });
      report({ type: 'ended', kind: 'manual', entry, result });
      ended = true;
      if (result.outcome !== 'verified') {
        return { ok: false, reason: 'publish-failed', detail: 'detail' in result ? String(result.detail) : result.outcome };
      }
      const after = instances.read(ref);
      if (after.kind !== 'readable') return { ok: false, reason: 'store-unusable', detail: 'the instance record cannot be read' };
      return { ok: true, key: cliStoreVersionKey(entry), alreadyPromoted: result.alreadyPromoted, snapshot: after.snapshot };
    },
  };

  const updater = new ManagedCodexUpdater({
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
    onVerified: (key, entry) => port.onManagedVersionVerified?.(key, entry),
    onTask: (event) => port.onManagedTask?.(event),
  });

  const failureChecks = new AgentStartFailureChecks(qualification);
  const afterAgentStartFailure = async (storeId: StoreId, key: VersionKey, failure: AgentStartFailure): Promise<AgentStartFailureOutcome> => {
    await ready();
    return failureChecks.check(storeId, key, failure);
  };

  return { roots, control, instances, store, launcher, updater, qualification, policy, entryForKey, storeRefusal, get ready() { return ready(); }, hostProcess, afterAgentStartFailure };
}

export { cliStoreRoots };
