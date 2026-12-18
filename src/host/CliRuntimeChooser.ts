/*---------------------------------------------------------------------------------------------
 * v0.9.96: Check / choose CLI, for Claude CLI and Codex CLI. The flow is the policy; the port is the editor.
 *
 * Listing starts nothing. v0.9.97: picking a program is not consent to run it either. The order is pick, prepare,
 * read static closure and deny-list facts, then confirm the source choice.
 * Diagnostics run in the background; the chosen files must not have
 * changed while the user decided. Choosing a program is not network consent, starts no agent and stops none. The
 * latest published version is looked up by the port, only as the user's network consent allows, and is shown beside
 * what was measured; it never chooses.
 *--------------------------------------------------------------------------------------------*/

import { compareCliVersions } from '../backend/cliRuntime';
import type { CliCandidateSource, CliLaunchRoute, CliRuntimeCandidate, CliRuntimeProvider } from '../backend/cliRuntime';
import type { CliClosure } from '../backend/cliClosure';

export interface CliRuntimeCheck {
  provider: CliRuntimeProvider;
  /** The program that was started, as resolved. */
  program: string;
  version: string;
  checkedAt: string;
  /** The identity of the program file that was checked (see `cliProgramStamp`). Another file was not checked. */
  stamp: string;
}

export interface CurrentCliRuntime {
  /** The program UnodeAi starts now, found without starting it. */
  program?: string;
  /** `configured`: the user setting. `legacy`: the PATH lookup UnodeAi used before 0.9.96. `none`: nothing. */
  origin: 'configured' | 'legacy' | 'none';
  source?: CliCandidateSource;
  /** Why the current program cannot be started, when it cannot. */
  problem?: string;
  /** The raw setting, so a change made while a program is being checked is noticed. */
  settingValue: string;
}

export interface PreparedCliRuntime {
  /** What the setting will hold: the chosen launcher, kept stable for later resolution. */
  settingValue: string;
  /** The program actually started, links resolved. */
  program: string;
  route: CliLaunchRoute;
  source: CliCandidateSource;
  /** The identity of that program file when it was prepared. */
  stamp: string;
}

/**
 * v0.9.97: what is known of a prepared program without starting it. `closureDigest` is the digest of the files a
 * start of it binds; the program the user confirms is the one with this digest.
 */
export type CliProgramFacts = { closure?: CliClosure } & (
  | { verdict: 'external'; closureDigest: string; version?: string }
  /**
   * A release marked these bytes bad. v0.9.99: the person may still choose Run anyway, after a warning; `runAnyway` says that choice is already recorded for these files and this entry.
   */
  | { verdict: 'blocked-bad'; closureDigest: string; reason: string; version?: string; compatibilityPolicyId?: string; runAnyway?: boolean });

/** The compatibility check's outcome, as the chooser reads it. */
export type CliGateProbeOutcome =
  | { result: 'pass'; version: string; measuredVersion?: string; versionOutput: string; startedAt: string; durationMs: number }
  | { result: 'fail' | 'stop-unconfirmed'; detail: string; version?: string; startupFailure?: string;
      endedBeforeStop?: true; confirmStopped?: () => boolean };

export type CliPickItem =
  | { kind: 'candidate'; label: string; description: string; detail: string; path: string; current: boolean }
  | { kind: 'browse'; label: string; description: string };

export interface CliRuntimeConfirmation {
  provider: CliRuntimeProvider;
  kind: 'use' | 'run-anyway';
  current: CurrentCliRuntime;
  currentVersion?: string;
  next: PreparedCliRuntime & { facts: CliProgramFacts; version?: string };
  /** What starts after an OK to `use`, in the words of the check (`CLI_CHECK_RUNS`). */
  startsAfterOk: string;
  /** The latest published version, when it was looked up. */
  latest?: string;
}

/** What a latest-version lookup found: a version, or in plain words why there is none. */
export interface CliLatestLookup {
  version?: string;
  note: string;
  reason?: string;
  denied?: boolean;
}

export interface CliRuntimeChooserPort {
  current(): CurrentCliRuntime;
  /** The latest published version, looked up only as the user's network consent allows. Never throws. */
  latest(): PromiseLike<CliLatestLookup>;
  /** File-system discovery only. */
  candidates(): CliRuntimeCandidate[];
  lastCheck(program: string): CliRuntimeCheck | undefined;
  pick(items: CliPickItem[], placeHolder: string): PromiseLike<CliPickItem | undefined>;
  browse(): PromiseLike<string | undefined>;
  /**
   * Resolve a chosen path the way a start would, refusing what a start would refuse, and read the identity of the
   * program file. Throws with the reason. Called again before saving, so a target that changed is noticed.
   */
  prepare(path: string): PreparedCliRuntime;
  /** Static closure and deny-list facts, re-read before saving the selection. */
  facts(prepared: PreparedCliRuntime): Promise<CliProgramFacts>;
  /** Schedule an advisory check of the chosen identity. */
  diagnose?(prepared: PreparedCliRuntime, facts: CliProgramFacts): void;
  /** Record Run anyway for these exact denied bytes. */
  recordRunAnyway?(prepared: PreparedCliRuntime, facts: Extract<CliProgramFacts, { verdict: 'blocked-bad' }>): PromiseLike<void>;
  confirm(question: CliRuntimeConfirmation): PromiseLike<boolean>;
  persist(settingValue: string): PromiseLike<void>;
  /** The window is closing or the bound workspace changed: nothing more happens. */
  blocked(): boolean;
  /** Agents of this provider that have a running process, which keeps the program it was started with. */
  runningAgents(): number;
  report(kind: 'information' | 'warning', message: string): void;
  now(): Date;
  samePath(a: string, b: string): boolean;
  /** Physical equivalence only for the list, not for checking a prepared program or saving a setting. */
  sameCandidate?(a: string, b: string): boolean;
}

export const CLI_PROVIDER_LABEL: Record<CliRuntimeProvider, string> = { 'claude-cli': 'Claude CLI', 'codex-cli': 'Codex CLI' };

/** The advisory check scheduled after choosing the source. */
export const CLI_CHECK_RUNS: Record<CliRuntimeProvider, string> = {
  'claude-cli': 'background idle check',
  'codex-cli': 'background idle check',
};

export interface CliRuntimeChoice {
  program: string;
  version: string;
  changed: boolean;
  closure?: CliClosure;
  /** What the setting holds for this choice, and the identity of the program file that was checked. */
  settingValue: string;
  stamp: string;
  /** The latest published version, when it was looked up. */
  latest?: string;
}

function originLabel(current: CurrentCliRuntime): string {
  if (current.origin === 'configured') return 'your setting';
  if (current.origin === 'legacy') return 'found automatically';
  return 'not set';
}

export async function chooseCliRuntime(provider: CliRuntimeProvider, port: CliRuntimeChooserPort, awaitsCheck = false): Promise<CliRuntimeChoice | undefined> {
  const label = CLI_PROVIDER_LABEL[provider];
  const start = port.current();
  const latest = await port.latest();
  const selectionCurrent = (phase = 'read') => {
    const now = port.current();
    const same = now.settingValue === start.settingValue && (now.program === start.program || (!!now.program && !!start.program && port.samePath(now.program, start.program)));
    if (!same) port.report('warning', `The ${label} setting changed during the ${phase === 'check' ? 'check' : 'lookup'}. Nothing was saved. Check again.`);
    return same;
  };
  if (!selectionCurrent() || port.blocked()) return undefined;
  const older = (version: string) => latest.version !== undefined && compareCliVersions(version, latest.version) === -1;
  const describe = (program: string) => {
    const check = port.lastCheck(program);
    if (!check) return 'Version not checked yet.';
    return `${check.version} · checked ${check.checkedAt.slice(0, 10)}${older(check.version) ? `. Newer version: ${latest.version}` : ''}`;
  };
  const items: CliPickItem[] = [];
  if (start.program) {
    items.push({
      kind: 'candidate', label: `$(check) Current · ${originLabel(start)}`, description: describe(start.program),
      detail: start.program, path: start.program, current: true,
    });
  }
  for (const candidate of port.candidates()) {
    if (items.some(item => item.kind === 'candidate' && (port.sameCandidate ?? port.samePath)(candidate.path, item.path))) continue;
    items.push({
      kind: 'candidate', label: candidate.source, description: describe(candidate.path),
      detail: candidate.note ? `${candidate.path} — ${candidate.note}` : candidate.path, path: candidate.path, current: false,
    });
  }
  // v0.9.105 (P6, the Owner's decision of 2026-11-16): the newest version first. A program whose version was checked is
  // listed by that version, newest at the top, so the newest is what the picker offers first; one not checked yet keeps
  // its place after them, in the order it was found. The current program keeps its "Current" label wherever it lands.
  const checkedVersion = (item: CliPickItem) => (item.kind === 'candidate' ? port.lastCheck(item.path)?.version : undefined);
  const comparable = (item: CliPickItem) => {
    const version = checkedVersion(item);
    return version !== undefined && compareCliVersions(version, version) === 0;
  };
  const byVersion = items.filter(comparable)
    .sort((left, right) => compareCliVersions(checkedVersion(right)!, checkedVersion(left)!) ?? 0);
  items.splice(0, items.length, ...byVersion, ...items.filter((item) => !comparable(item)));
  items.push({ kind: 'browse', label: '$(folder-opened) Browse for the program…', description: 'Choose another file' });
  const picked = await port.pick(items,
    `${latest.note} Choose a ${label} to check. UnodeAi reads its files first, then checks the selected program${awaitsCheck ? '.' : ' in the background.'} Not installed? See Install help on the card.`);
  if (!picked) return undefined;
  const chosenPath = picked.kind === 'browse' ? await port.browse() : picked.path;
  if (!chosenPath || port.blocked() || !selectionCurrent()) return undefined;

  let prepared: PreparedCliRuntime;
  try {
    prepared = port.prepare(chosenPath);
  } catch (error) {
    port.report('warning', `UnodeAi will not use that ${label}: ${messageOf(error)}`);
    return undefined;
  }
  // Static facts only: nothing of the chosen program runs before the user's answer below.
  let facts: CliProgramFacts;
  try {
    facts = await port.facts(prepared);
  } catch (error) {
    port.report('warning', `UnodeAi will not use that ${label}: ${messageOf(error)} Nothing was started.`);
    return undefined;
  }
  if (port.blocked() || !selectionCurrent()) return undefined;
  // v0.9.99: a version a release marked bad gets a warning and Run anyway, not a dead end. Without a place to record
  // the choice, or without the entry's identity, it is refused as before.
  const bad = facts.verdict === 'blocked-bad' ? facts : undefined;
  if (bad && (!port.recordRunAnyway || !bad.compatibilityPolicyId || !bad.version)) {
    port.report('warning', `UnodeAi will not use that ${label}: a UnodeAi release marked this version bad (${bad.reason}). Nothing was started.`);
    return undefined;
  }
  const known = latest.version ? { latest: latest.version } : {};
  const isCurrent = !!start.program && port.samePath(prepared.program, start.program);
  const factVersion = facts.version;
  if (isCurrent && (!bad || bad.runAnyway)) {
    try { port.diagnose?.(prepared, facts); } catch { /* advisory only */ }
    return { program: prepared.program, version: factVersion ?? 'not-yet-checked', changed: false, settingValue: prepared.settingValue, stamp: prepared.stamp, ...known, ...(facts.closure ? { closure: facts.closure } : {}) };
  }
  // The choice is made against the setting the user saw. If it changed meanwhile, this choice is about the past.
  if (port.current().settingValue !== start.settingValue) {
    port.report('warning', `The ${label} setting changed while UnodeAi read the program. Nothing was changed; check again.`);
    return undefined;
  }
  const currentVersion = start.program ? port.lastCheck(start.program)?.version : undefined;
  const confirmed = await port.confirm({
    provider, kind: facts.verdict === 'blocked-bad' ? 'run-anyway' : 'use', current: start,
    ...(currentVersion ? { currentVersion } : {}),
    next: { ...prepared, facts, ...(factVersion !== undefined ? { version: factVersion } : {}) },
    startsAfterOk: awaitsCheck ? 'idle check' : CLI_CHECK_RUNS[provider], ...known,
  });
  if (!confirmed || !selectionCurrent() || port.blocked()) return undefined;
  // What a launcher or link starts is decided when it starts, not when it was read. Resolve the choice again: a
  // launcher pointed elsewhere, or a program file replaced, while the user decided is a program nobody confirmed.
  let now: PreparedCliRuntime;
  try {
    now = port.prepare(chosenPath);
  } catch (error) {
    port.report('warning', `UnodeAi will not use that ${label} now: ${messageOf(error)} Nothing was saved.`);
    return undefined;
  }
  if (now.settingValue !== prepared.settingValue || now.route !== prepared.route
    || !port.samePath(now.program, prepared.program) || now.stamp !== prepared.stamp) {
    const moved = port.samePath(now.program, prepared.program) ? '' : ` It now starts ${now.program}.`;
    port.report('warning', `The ${label} program at ${chosenPath} changed while you decided.${moved} Nothing was saved; check it again.`);
    return undefined;
  }
  // The files are hashed again: a change to any of them while the user decided is a program nobody confirmed.
  let again: CliProgramFacts;
  try {
    again = await port.facts(now);
  } catch (error) {
    port.report('warning', `UnodeAi will not use that ${label} now: ${messageOf(error)} Nothing was started.`);
    return undefined;
  }
  if (again.verdict !== facts.verdict || again.closureDigest !== facts.closureDigest) {
    port.report('warning', `The files of the ${label} program at ${chosenPath} changed while you decided. Nothing was started; check it again.`);
    return undefined;
  }
  if (port.blocked() || !selectionCurrent()) return undefined;

  if (bad && !bad.runAnyway) {
    try {
      await port.recordRunAnyway!(prepared, bad);
    } catch (error) {
      port.report('warning', 'Run anyway wasn’t saved. ' + messageOf(error));
      return undefined;
    }
  }
  if (port.blocked() || !selectionCurrent('check')) return undefined;
  const version = factVersion ?? 'not-yet-checked';
  if (!isCurrent) await port.persist(prepared.settingValue);
  try { port.diagnose?.(prepared, again); } catch { /* advisory only */ }
  return { program: prepared.program, version, changed: !isCurrent, settingValue: prepared.settingValue, stamp: prepared.stamp, ...known, ...(again.closure ? { closure: again.closure } : {}) };
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}
