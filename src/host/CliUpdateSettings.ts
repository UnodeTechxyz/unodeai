import { compareCliVersions, cliUpdateInstructions, type CliRuntimeProvider } from '../backend/cliRuntime';
import type { PolicyEntry } from '../backend/cliCompatibilityPolicy';
import type { CurrentCliRuntime, CliRuntimeCheck } from './CliRuntimeChooser';
import type { SessionRuntimePin } from './cliRuntimePin';
import { keyVersion } from './managedCli/qualify/keyFacts';
import type { ManagedCodexCardView } from '../views/SettingsPanel';

export interface VersionObservation { version?: string; at?: string; source: string }
export interface CliSelection extends CurrentCliRuntime {
  identity: string;
  stamp?: string;
  managed?: boolean;
  managementSource?: string;
  installed?: VersionObservation;
  checked?: VersionObservation;
  policy: string;
  managedCard?: ManagedCodexCardView;
}
export interface CliUpdateRow extends CliSelection {
  generation: number;
  running: Array<VersionObservation & { name: string }>;
  latestOfficial: VersionObservation;
  latestSupported: VersionObservation;
  state: string;
  instructions?: string;
  canUpdate: boolean;
  editing: boolean;
  checkProblem?: string;
}

/** Selection generations survive redraws, but never a selection change (including A → B → A). */
export class CliSelectionGeneration {
  private identity?: string;
  private generation = 0;
  observe(identity: string): number {
    if (identity !== this.identity) { this.identity = identity; this.generation++; }
    return this.generation;
  }
  invalidate(): void { this.identity = undefined; this.generation++; }
  matches(generation: number, identity: string): boolean {
    return this.observe(identity) === generation;
  }
}

export function runningVersion(pin: SessionRuntimePin | undefined): string | undefined {
  const version = pin?.mode === 'managed' ? keyVersion(pin.storeKey) : pin?.version;
  return version && compareCliVersions(version, version) === 0 ? version : undefined;
}

export function cliUpdateRow(input: {
  provider: CliRuntimeProvider; selection: CliSelection; generation: number; editing: boolean;
  check?: CliRuntimeCheck; official?: { version: string; checkedAt: string }; supported?: PolicyEntry;
  running: CliUpdateRow['running']; checking?: boolean;
}): CliUpdateRow {
  const { provider, selection, check, official, supported, editing } = input;
  const checked = selection.checked ?? { version: check?.version, at: check?.checkedAt, source: 'Local check' };
  const installed = selection.installed ?? { version: check?.version, at: check?.checkedAt, source: 'Last matching program check' };
  const latestOfficial = { version: official?.version, at: official?.checkedAt, source: 'Official npm package' };
  const latestSupported = { version: supported?.version, at: supported?.qualifiedAt, source: 'Bundled compatibility policy (qualification time)' };
  const canUpdate = !editing && !selection.managed && !!selection.program;
  const instructions = canUpdate ? cliUpdateInstructions(provider, selection.program!, selection.source ?? 'chosen file').summary : undefined;
  const managedState = selection.managed ? selection.managedCard?.state : undefined;
  const state = editing || input.checking ? 'checking' : managedState === 'active' ? installed.version ? 'current' : 'unknown' : managedState === 'ready' || managedState === 'verified' ? 'pending next start / review' : managedState === 'downloading' || managedState === 'verifying' ? 'updating' : managedState ?? (selection.problem ? 'failed'
    : !installed.version || !official?.version ? 'unknown'
      : compareCliVersions(installed.version, official.version) === -1 ? 'available' : compareCliVersions(installed.version, official.version) === undefined ? 'unknown' : 'current');
  return { ...selection, checked, installed, generation: input.generation, editing, running: input.running,
    latestOfficial, latestSupported, state, canUpdate, instructions };
}
