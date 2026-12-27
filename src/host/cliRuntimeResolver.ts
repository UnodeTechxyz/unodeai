/*---------------------------------------------------------------------------------------------
 *  UnodeAi - which program each CLI start runs (v0.9.97)
 *  Every start of Claude CLI or Codex CLI comes here: an agent's start, an App Server restart, the restart after a
 *  confirmed exit, a start for a message to a stopped agent, a start an agent or a tool asks for, and the first start
 *  after a window reload.
 *
 *  - A start the user asked for (`take`) resolves afresh and saves the session's new pin before the process starts.
 *    Managed Codex is used when it is set up and selected; otherwise the external program.
 *  - Every other start (`reuse`) checks the session's pin. An observed external update is repinned automatically;
 *    external diagnostics run in the background.
 *  - External files are hashed at each start. Known-bad and managed-runtime rules stay distinct from this
 *    background check. A program inside UnodeAi's own CLI store is never started as external.
 *--------------------------------------------------------------------------------------------*/

import type { ChildProcess } from 'node:child_process';
import { computeCliClosure, codexLaunchPlanResolver, type CodexLaunchPlanResolver, type CliClosure, type ClosureHasher } from '../backend/cliClosure';
import { isPosixCodexNpmLauncherCandidate } from '../backend/posixCodexNpmClosure';
import { denyCliClosure, type ValidatedCliCompatibilityPolicy } from '../backend/cliCompatibilityPolicy';
import type { CliRuntimeProvider } from '../backend/cliRuntime';
import { parseSessionRuntimePin, PINNED_START_REFUSAL_TEXT, runtimeIdentityKey, type PinMode, type PinnedStartRefusal, type SessionRuntimePin } from './cliRuntimePin';
import type { ManagedCodexStatus } from './managedCli/managedCodexStore';
import type { ManagedLaunchPlan, ManagedLauncher, ManagedLaunchRefusalReason } from './managedCli/managedLauncher';
import { CLI_PROVIDER_LABEL as CLI_LABEL } from './CliRuntimeChooser';

/**
 * v0.9.106 (retest R3): a start with no program set for its CLI. Nothing was started; the text names the way out, in
 * numbered steps through the places the person sees (NC-1). The person also gets an Open Settings button
 * (`extension.ts`, `offerCliProgramChoice`); a coordinator reads these same steps in the refused task's result.
 */
export const NO_PROGRAM_TEXT: Record<CliRuntimeProvider, string> = {
  'claude-cli': noProgramText('Claude CLI'),
  'codex-cli': noProgramText('Codex CLI'),
};

function noProgramText(label: string): string {
  return `No ${label} is selected, so nothing was started. To choose one:\n`
    + '1. Open UnodeAi Settings and its Providers tab.\n'
    + `2. On the ${label} card, select Choose program…, pick a program and confirm Use this CLI.\n`
    + '3. Send your message again.';
}

export type CliStartRefusalReason =
  | PinnedStartRefusal
  | ManagedLaunchRefusalReason
  | 'external-path-in-store'
  | 'program-unavailable'
  /** v0.9.106: no program is set for the CLI and none was chosen when asked. Nothing is wrong with the agent. */
  | 'program-not-chosen'
  | 'closure-check-failed'
  | 'runner-admission'
  | 'blocked-bad';

/** A start that did not happen. Nothing was started for it, and no other program was started instead. */
export class CliStartRefused extends Error {
  constructor(readonly reason: CliStartRefusalReason, message: string) {
    super(message);
    this.name = 'CliStartRefused';
  }
}

/**
 * v0.9.106 (retest R3 rerun): a start refused only because no program is chosen for its CLI. The agent stays startable,
 * so the next request to it starts it again and asks again; any other refusal leaves the agent blocked as before.
 */
export function isProgramNotChosen(error: unknown): boolean {
  return error instanceof CliStartRefused && error.reason === 'program-not-chosen';
}

export interface ExternalProgram {
  /** The program as configured or found, before links are resolved. */
  executable: string;
  /** npm's `.cmd` launcher, started through cmd.exe. */
  shell: boolean;
}

/** An external program a start may run now, with the session's pin saved. */
export interface ResolvedExternalProgram {
  /** What to start: npm's launcher through cmd.exe, or the physical program. */
  executable: string;
  shell: boolean;
  codexLaunch?: CodexLaunchPlanResolver;
  physical: string;
  pin: Extract<SessionRuntimePin, { mode: 'external' }>;
  identityKey: string;
  qualification: 'qualified' | 'external';
  version: string;
}

/** What one start runs, with the identity its session is pinned to. */
export interface ResolvedCliStart {
  child: ChildProcess;
  pin: SessionRuntimePin;
  identityKey: string;
  mode: 'external' | 'managed';
  qualification: 'qualified' | 'external';
  /** Managed policy version or observed external version. */
  version?: string;
  executable: string;
  /** Managed only: releases the version's lease. Called after a confirmed stop of the process tree only. */
  release(): void;
}

export interface CliRuntimeResolverDeps {
  platform: NodeJS.Platform;
  host: { os: string; arch: string };
  policy: ValidatedCliCompatibilityPolicy;
  hasher: ClosureHasher;
  /** POSIX npm inspection is enabled only with a matching launch-plan consumer. */
  posixNpmEnv?(): NodeJS.ProcessEnv;
  pins: {
    load(sessionId: string): unknown;
    /** Saved with the session's record before the process starts. A failed save refuses the start. */
    save(sessionId: string, pin: SessionRuntimePin): Promise<void>;
  };
  /** The configured program (or the lookup UnodeAi always used), resolved by the host's executable resolver. */
  externalProgram(provider: CliRuntimeProvider): ExternalProgram;
  /** The physical path, every link resolved. */
  physical(file: string): string;
  /** An embedding host may require a bounded closure before it authorizes a start. */
  validateExternalClosure?(closure: CliClosure): void;
  /**
   * v0.9.106 (retest R3): no program is set for this CLI, as in a profile that never chose a Codex CLI. An agent's start
   * asks the person to choose one, as Choose program… does, and settles once the choice was saved or declined. The
   * start then reads the program again. Without this, or with nothing chosen, the start is refused in plain words.
   */
  chooseProgram?(provider: CliRuntimeProvider): Promise<void>;
  /** The CLI store folder when this host has one (Windows x64), for the `external-path-in-store` rule. */
  storeRoot?: string;
  /**
   * v0.9.99: the person chose "Run anyway" in Choose program… for exactly these files under exactly this bad-list
   * entry. Without it a version a release marked bad is not started.
   */
  runAnyway?(provider: CliRuntimeProvider, closureDigest: string, compatibilityPolicyId: string): boolean;
  externalPathInStore(physicalExecutable: string, storeRoot: string): boolean;
  /** Managed Codex, when this host offers it. */
  managed?: { status(): ManagedCodexStatus; launcher: ManagedLauncher };
  /** Advisory only; never awaited. */
  diagnose?(provider: CliRuntimeProvider, physical: string, closure: CliClosure, launch: ExternalProgram): void;
}

export interface CliStartRequest {
  provider: CliRuntimeProvider;
  sessionId: string;
  pin: PinMode;
  /** A continuation can reuse the selected program without opening the chooser. */
  existingOnly?: true;
  /** Shown on the agent's row and in the chat while the start waits, for example for the files to be checked. */
  onPending?(message: string): void;
  /**
   * Called with the program the start will run, after it is chosen and checked and before anything of it runs: the
   * egress consent. For managed Codex it is called before the admission, since it may wait for the person.
   */
  beforeStart?(executable: string): Promise<void>;
}

export type CliSpawn = (program: { executable: string; shell: boolean; managed?: ManagedLaunchPlan; codexLaunch?: CodexLaunchPlanResolver }) => ChildProcess | Promise<ChildProcess>;

type TransientStartRequest = Omit<CliStartRequest, 'sessionId' | 'pin'> & {
  /** Use the explicit picker selection or current local discovery for this use only. */
  external?: () => ExternalProgram;
  diagnose?: false;
};

const CHECKING: Record<CliRuntimeProvider, string> = { 'claude-cli': 'Checking the Claude program…', 'codex-cli': 'Checking the Codex program…' };

function noRelease(): void { /* nothing is leased for an external program */ }

function startOf(child: ChildProcess, external: ResolvedExternalProgram): ResolvedCliStart {
  return { child, pin: external.pin, identityKey: external.identityKey, mode: 'external', qualification: external.qualification, version: external.version, executable: external.physical, release: noRelease };
}

export class CliRuntimeResolver {
  /** v0.9.106: the open question for a CLI with no program set. Starts that arrive meanwhile wait for the same one. */
  private readonly choosing = new Map<CliRuntimeProvider, Promise<void>>();

  constructor(private readonly deps: CliRuntimeResolverDeps) {}

  private configuredProgram(provider: CliRuntimeProvider): ExternalProgram {
    try {
      return this.deps.externalProgram(provider);
    } catch (error) {
      throw new CliStartRefused('program-unavailable', error instanceof Error ? error.message : String(error));
    }
  }

  /** One question at a time per CLI. A failed or declined question settles it; the caller reads the setting again. */
  private choiceFor(provider: CliRuntimeProvider): Promise<void> {
    const open = this.choosing.get(provider);
    if (open) return open;
    const asked = Promise.resolve()
      .then(() => this.deps.chooseProgram!(provider))
      .catch(() => undefined)
      .finally(() => { this.choosing.delete(provider); });
    this.choosing.set(provider, asked);
    return asked;
  }

  async start(request: CliStartRequest, spawn: CliSpawn): Promise<ResolvedCliStart> {
    if (request.pin === 'reuse') {
      const saved = this.deps.pins.load(request.sessionId);
      if (saved !== undefined) {
        const parsed = parseSessionRuntimePin(saved);
        if (!parsed.ok) throw new CliStartRefused(parsed.reason, PINNED_START_REFUSAL_TEXT[parsed.reason]);
        if (parsed.pin.provider !== request.provider) throw new CliStartRefused('identity-changed', PINNED_START_REFUSAL_TEXT['identity-changed']);
        return this.startPinned(request, parsed.pin, spawn);
      }
    }
    return this.startFresh(request, spawn);
  }

  private async startPinned(request: CliStartRequest, pin: SessionRuntimePin, spawn: CliSpawn): Promise<ResolvedCliStart> {
    if (pin.mode === 'managed') {
      const managed = this.deps.managed;
      if (!managed) throw new CliStartRefused('managed-store-replaced', PINNED_START_REFUSAL_TEXT['managed-store-replaced']);
      request.onPending?.(CHECKING['codex-cli']);
      const launched = await managed.launcher.launch({ kind: 'pinned', pin, beforeAdmission: request.beforeStart }, (plan) => spawn({ executable: plan.executable, shell: false, managed: plan }));
      if (!launched.ok) throw new CliStartRefused(launched.reason, launched.message);
      return { child: launched.child, pin, identityKey: runtimeIdentityKey(pin), mode: 'managed', qualification: 'qualified', version: launched.plan.entry.version, executable: launched.plan.executable, release: launched.release };
    }
    const external = await this.pinnedExternal(request, pin);
    const child = await spawn({ executable: external.executable, shell: external.shell, ...(external.codexLaunch ? { codexLaunch: external.codexLaunch } : {}) });
    return startOf(child, external);
  }

  /**
   * The external program of a start, checked now: for `reuse`, the session's pinned program and nothing else; for
   * `take`, the configured program, with the new pin
   * saved. Managed Codex is not resolved here (see `start`).
   */
  async resolveExternal(request: CliStartRequest): Promise<ResolvedExternalProgram> {
    if (request.pin === 'reuse') {
      const saved = this.deps.pins.load(request.sessionId);
      if (saved !== undefined) {
        const parsed = parseSessionRuntimePin(saved);
        if (!parsed.ok) throw new CliStartRefused(parsed.reason, PINNED_START_REFUSAL_TEXT[parsed.reason]);
        if (parsed.pin.provider !== request.provider || parsed.pin.mode !== 'external') {
          throw new CliStartRefused('identity-changed', PINNED_START_REFUSAL_TEXT['identity-changed']);
        }
        return this.pinnedExternal(request, parsed.pin);
      }
    }
    return this.freshExternal(request);
  }

  private async pinnedExternal(request: CliStartRequest, pin: Extract<SessionRuntimePin, { mode: 'external' }>): Promise<ResolvedExternalProgram> {
    const resolved = await this.externalClosure(request);
    const current: SessionRuntimePin = { pinVersion: 1, mode: 'external', provider: request.provider, executable: resolved.physical, closureDigest: resolved.closure.digest };
    if (runtimeIdentityKey(current, this.deps.platform) !== runtimeIdentityKey(pin, this.deps.platform)) {
      request.onPending?.('The installed CLI changed. Checking and using the current program automatically.');
      const next = await this.freshExternal(request);
      request.onPending?.(next.version === 'not-yet-checked'
        ? 'CLI updated. Using the current program; its version is being checked.'
        : `CLI updated: ${pin.version ?? 'previous version not recorded'} → ${next.version}. Using the current program.`);
      return next;
    }
    const verdict = this.externalVerdict(request.provider, resolved.closure);
    if (verdict.kind === 'blocked-bad') throw new CliStartRefused('blocked-bad', verdict.message);
    if (verdict.warning) request.onPending?.(verdict.warning);
    await request.beforeStart?.(resolved.physical);
    return this.external(resolved, pin, verdict);
  }

  private async startFresh(request: CliStartRequest, spawn: CliSpawn): Promise<ResolvedCliStart> {
    if (request.provider === 'codex-cli' && this.deps.managed) {
      const status = this.deps.managed.status();
      const use = managedChoice(status);
      if (use.kind === 'refuse') throw new CliStartRefused(use.reason, use.message);
      if (use.kind === 'managed') {
        request.onPending?.(CHECKING['codex-cli']);
        let saved: SessionRuntimePin | undefined;
        const launched = await this.deps.managed.launcher.launch({
          kind: 'new',
          savePin: async (pin) => { await this.deps.pins.save(request.sessionId, pin); saved = pin; },
          beforeAdmission: request.beforeStart,
        }, (plan) => spawn({ executable: plan.executable, shell: false, managed: plan }));
        if (!launched.ok) throw new CliStartRefused(launched.reason, launched.message);
        const pin = saved ?? launched.pin;
        return { child: launched.child, pin, identityKey: runtimeIdentityKey(pin), mode: 'managed', qualification: 'qualified', version: launched.plan.entry.version, executable: launched.plan.executable, release: launched.release };
      }
    }
    const external = await this.freshExternal(request);
    const child = await spawn({ executable: external.executable, shell: external.shell, ...(external.codexLaunch ? { codexLaunch: external.codexLaunch } : {}) });
    return startOf(child, external);
  }

  /**
   * A start that belongs to no session and is asked for by the person, such as loading Codex's model list: managed
   * Codex through its admission when it is set up and selected, otherwise the external program, No pin is saved.
   */
  async startTransient(request: TransientStartRequest, spawn: CliSpawn): Promise<ResolvedCliStart> {
    if (request.provider === 'codex-cli' && this.deps.managed) {
      const use = managedChoice(this.deps.managed.status());
      if (use.kind === 'refuse') throw new CliStartRefused(use.reason, use.message);
      if (use.kind === 'managed') {
        request.onPending?.(CHECKING['codex-cli']);
        const launched = await this.deps.managed.launcher.launch({ kind: 'transient', beforeAdmission: request.beforeStart }, (plan) => spawn({ executable: plan.executable, shell: false, managed: plan }));
        if (!launched.ok) throw new CliStartRefused(launched.reason, launched.message);
        return { child: launched.child, pin: launched.pin, identityKey: runtimeIdentityKey(launched.pin), mode: 'managed', qualification: 'qualified', version: launched.plan.entry.version, executable: launched.plan.executable, release: launched.release };
      }
    }
    const external = await this.freshExternal({ ...request, sessionId: '', pin: 'take' }, false);
    const child = await spawn({ executable: external.executable, shell: external.shell, ...(external.codexLaunch ? { codexLaunch: external.codexLaunch } : {}) });
    return startOf(child, external);
  }

  /**
   * The external program for a use that belongs to no session and that the person asked for (the model list):
   * checked by hash, with no pin saved and nothing started.
   */
  resolveExternalTransient(request: TransientStartRequest): Promise<ResolvedExternalProgram> {
    return this.freshExternal({ ...request, sessionId: '', pin: 'take' }, false);
  }

  private async freshExternal(request: CliStartRequest & Pick<TransientStartRequest, 'external' | 'diagnose'>, savePin = true): Promise<ResolvedExternalProgram> {
    const resolved = await this.externalClosure(request);
    const verdict = this.externalVerdict(request.provider, resolved.closure);
    if (verdict.kind === 'blocked-bad') throw new CliStartRefused('blocked-bad', verdict.message);
    if (verdict.warning) request.onPending?.(verdict.warning);
    const pin: Extract<SessionRuntimePin, { mode: 'external' }> = { pinVersion: 1, mode: 'external', provider: request.provider, executable: resolved.physical, closureDigest: resolved.closure.digest, version: verdict.version };
    // The consent comes before the pin: a declined start keeps the session's earlier pin.
    await request.beforeStart?.(resolved.physical);
    if (!savePin) return this.external(resolved, pin, verdict, request.diagnose);
    try {
      await this.deps.pins.save(request.sessionId, pin);
    } catch (error) {
      throw new CliStartRefused('program-unavailable', `UnodeAi could not save which program this agent uses (${error instanceof Error ? error.message : String(error)}). Nothing was started.`);
    }
    return this.external(resolved, pin, verdict);
  }

  private external(
    resolved: { program: ExternalProgram; physical: string; closure: CliClosure },
    pin: Extract<SessionRuntimePin, { mode: 'external' }>,
    verdict: { kind: 'qualified' | 'external'; version: string },
    diagnose = true,
  ): ResolvedExternalProgram {
    try {
      if (diagnose) this.deps.diagnose?.(pin.provider, resolved.physical, resolved.closure, resolved.program);
    } catch { /* diagnostics cannot prevent a start */ }
    return {
      executable: resolved.program.shell ? resolved.program.executable : resolved.physical,
      shell: resolved.program.shell,
      ...(resolved.closure.kind === 'posix-npm' ? { codexLaunch: codexLaunchPlanResolver(resolved.closure, this.deps.hasher) } : {}),
      physical: resolved.physical,
      pin,
      identityKey: runtimeIdentityKey(pin, this.deps.platform),
      qualification: verdict.kind,
      version: verdict.version,
    };
  }

  /** The configured external program, its physical path, the store rule, and its closure hashed now. */
  private async externalClosure(request: CliStartRequest & Pick<TransientStartRequest, 'external'>): Promise<{ program: ExternalProgram; physical: string; closure: CliClosure }> {
    let program = request.external ? request.external() : this.configuredProgram(request.provider);
    // v0.9.106 (retest R3): an empty program is never resolved, since realpath('') only says ENOENT. An agent's start
    // asks for a program once; a start that belongs to no session (the model list) asks on its own path.
    if (!program.executable && request.sessionId && this.deps.chooseProgram && !request.existingOnly) {
      request.onPending?.(`No ${CLI_LABEL[request.provider]} is selected. Choose one in the list at the top of the window.`);
      await this.choiceFor(request.provider);
      program = this.configuredProgram(request.provider);
    }
    if (!program.executable) throw new CliStartRefused('program-not-chosen', NO_PROGRAM_TEXT[request.provider]);
    let physical: string;
    try {
      physical = this.deps.physical(program.executable);
    } catch (error) {
      throw new CliStartRefused('program-unavailable', error instanceof Error ? error.message : String(error));
    }
    if (this.deps.storeRoot && this.deps.externalPathInStore(physical, this.deps.storeRoot)) {
      throw new CliStartRefused('external-path-in-store', 'This program is inside UnodeAi\'s own CLI store. UnodeAi starts the programs there only as managed Codex. Choose another program with Choose program….');
    }
    request.onPending?.(CHECKING[request.provider]);
    const outcome = await computeCliClosure({ provider: request.provider, executable: program.executable }, this.deps.hasher, { platform: this.deps.platform,
      ...(request.provider === 'codex-cli' && this.deps.posixNpmEnv ? { posixNpm: { env: this.deps.posixNpmEnv(), arch: this.deps.host.arch } } : {}) });
    if (!outcome.ok) throw new CliStartRefused('closure-check-failed', `UnodeAi could not check the program's files (${outcome.message}). Nothing was started.`);
    if (request.provider === 'codex-cli' && isPosixCodexNpmLauncherCandidate(physical, this.deps.platform) && outcome.closure.kind !== 'posix-npm') {
      throw new CliStartRefused('closure-check-failed', 'Unsupported Codex npm launcher or package structure. Nothing was started.');
    }
    if (outcome.closure.kind === 'posix-npm' && outcome.closure.executable !== physical) throw new CliStartRefused('closure-check-failed', 'The Codex launcher changed while it was checked. Nothing was started.');
    this.deps.validateExternalClosure?.(outcome.closure);
    return { program, physical, closure: outcome.closure };
  }

  private externalVerdict(provider: CliRuntimeProvider, closure: CliClosure):
    | { kind: 'qualified' | 'external'; version: string; warning?: string }
    | { kind: 'blocked-bad'; message: string } {
    const verdict = denyCliClosure(this.deps.policy, closure, this.deps.host);
    if (verdict) {
      const label = provider === 'codex-cli' ? 'Codex' : 'Claude';
      // v0.9.99: the person's explicit Run anyway for these exact files starts it, with a warning on every start.
      if (this.deps.runAnyway?.(provider, closure.digest, verdict.compatibilityPolicyId)) {
        return {
          kind: 'external',
          version: verdict.entry.version,
          warning: `Running ${label} CLI ${verdict.entry.version}, which a UnodeAi release marked bad (${verdict.reason}), because you chose Run anyway. It may not work correctly; update it when you can.`,
        };
      }
      return {
        kind: 'blocked-bad',
        message: `This UnodeAi does not run this ${label} version: ${verdict.reason}. Update it, or choose another program. `
          + `To run it anyway: open UnodeAi Settings, Providers tab, select Choose program… on the ${label} card, pick this program and choose Run anyway.`,
      };
    }
    return { kind: 'external', version: closure.posixNpm?.version ?? 'not-yet-checked' };
  }
}

/** For a start the user asked for: managed Codex, the external program, or a refusal while managed Codex is paused. */
export function managedChoice(status: ManagedCodexStatus):
  | { kind: 'managed' }
  | { kind: 'external' }
  | { kind: 'refuse'; reason: ManagedLaunchRefusalReason; message: string } {
  // The shared suspension: new sessions use the external program.
  if (status.suspension.present) return { kind: 'external' };
  const control = status.control;
  if (control.kind === 'fresh') return { kind: 'external' };
  if (control.kind === 'unusable') {
    return {
      kind: 'refuse',
      reason: control.reason === 'floor-unavailable' ? 'authority-floor-unavailable' : control.reason === 'sealed' ? 'store-sealed' : 'control-unavailable',
      message: 'UnodeAi cannot read its record of managed Codex, so it does not know which Codex program you chose. Choose Use external CLI on the Codex card, or see Details there.',
    };
  }
  if (control.authority === 'behind-floor') {
    return { kind: 'refuse', reason: 'authority-behind-floor', message: 'UnodeAi could not confirm your last change to managed Codex after an unexpected shutdown. Review it on the Codex card before new sessions start.' };
  }
  const record = control.snapshot.record;
  return record.enrolledStoreId && record.selection === 'managed' ? { kind: 'managed' } : { kind: 'external' };
}
