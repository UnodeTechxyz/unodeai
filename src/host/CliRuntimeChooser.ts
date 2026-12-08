/*---------------------------------------------------------------------------------------------
 * v0.9.96: Check / choose CLI, for Claude CLI and Codex CLI. The flow is the policy; the port is the editor.
 *
 * Listing starts nothing. v0.9.97: picking a program is not consent to run it either. The order is pick, prepare,
 * read its static facts (its files and their hashes, the bundled policy, an adoption record, the signatures; none of
 * this starts the program), ask, and only then start it: the existing check for a program this UnodeAi qualified or
 * the user already adopted, or the compatibility check for any other, whose pass alone writes the adoption record. A
 * different program is used only after the user confirms it, and only if neither the setting nor the program's files
 * changed while the user decided. Choosing a program is not network consent, starts no agent and stops none. The
 * latest published version is looked up by the port, only as the user's network consent allows, and is shown beside
 * what was measured; it never chooses.
 *--------------------------------------------------------------------------------------------*/

import { compareCliVersions } from '../backend/cliRuntime';
import type { CliCandidateSource, CliLaunchRoute, CliRuntimeCandidate, CliRuntimeProvider } from '../backend/cliRuntime';
import type { AdoptionDialogText } from './cliAdoptionDialog';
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
  /** These exact files were qualified by this UnodeAi: the version is the policy's. */
  | { verdict: 'qualified'; closureDigest: string; version: string; compatibilityPolicyId: string }
  /** The user adopted these exact files before, after a check that passed: the version is the record's. */
  | { verdict: 'adopted'; closureDigest: string; version: string; adoptionId: string }
  /** Nothing qualifies or adopted these files: the dialog asks, and the compatibility check runs after an OK. */
  | { verdict: 'needs-adoption'; closureDigest: string; dialog: AdoptionDialogText }
  /**
   * A release marked these bytes bad. v0.9.99: the person may still choose Run anyway, after a warning and a passing
   * compatibility check; `runAnyway` says that choice is already recorded for these files and this entry.
   */
  | { verdict: 'blocked-bad'; closureDigest: string; reason: string; version?: string; compatibilityPolicyId?: string; runAnyway?: boolean });

/** The compatibility check's outcome, as the chooser reads it. */
export type CliGateProbeOutcome =
  | { result: 'pass'; version: string; versionOutput: string; startedAt: string; durationMs: number }
  | { result: 'fail' | 'stop-unconfirmed'; detail: string };

export type CliPickItem =
  | { kind: 'candidate'; label: string; description: string; detail: string; path: string; current: boolean }
  | { kind: 'browse'; label: string; description: string };

export interface CliRuntimeConfirmation {
  provider: CliRuntimeProvider;
  /**
   * `adopt`: show `next.facts.dialog`, the adoption question, whose buttons are its own. `use`: the program is
   * qualified or adopted; ask whether to start and use it. `run-anyway` (v0.9.99): a release marked this version
   * bad; warn and offer Run anyway.
   */
  kind: 'adopt' | 'use' | 'run-anyway';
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
  /**
   * v0.9.97: the program's static facts: its closure, hashed; the policy verdict; its adoption record; for a program
   * to adopt, the signature check and the dialog text. Starts nothing of the program. Throws with the reason, for
   * example when the program lies inside UnodeAi's CLI store. Called again after the OK, so changed files are noticed.
   */
  facts(prepared: PreparedCliRuntime): Promise<CliProgramFacts>;
  /**
   * Start that one qualified or adopted program to check it, after the OK; resolves its version. Throws with the
   * reason. Never called before the confirmation.
   */
  check(prepared: PreparedCliRuntime, facts?: CliProgramFacts): Promise<string>;
  /**
   * v0.9.97: the compatibility check of a program to adopt, after the OK to the adoption dialog. Never called before
   * it. Never throws: a failure is an outcome.
   */
  probe(prepared: PreparedCliRuntime, facts: Extract<CliProgramFacts, { verdict: 'needs-adoption' | 'blocked-bad' }>): Promise<CliGateProbeOutcome>;
  /** v0.9.97: write the adoption record of those exact files. Called only after a pass. Throws with the reason. */
  adopt(prepared: PreparedCliRuntime, facts: Extract<CliProgramFacts, { verdict: 'needs-adoption' }>, outcome: Extract<CliGateProbeOutcome, { result: 'pass' }>): PromiseLike<void>;
  /**
   * v0.9.99: record the person's Run anyway for a version a release marked bad, after its compatibility check
   * passed. Absent where nothing can be recorded; the bad version is then refused as before.
   */
  recordRunAnyway?(prepared: PreparedCliRuntime, facts: Extract<CliProgramFacts, { verdict: 'blocked-bad' }>): PromiseLike<void>;
  confirm(question: CliRuntimeConfirmation): PromiseLike<boolean>;
  persist(settingValue: string): PromiseLike<void>;
  record(check: CliRuntimeCheck): PromiseLike<void>;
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

/** What the check of a qualified or adopted program starts, after the OK. Codex keeps its login check as well. */
export const CLI_CHECK_RUNS: Record<CliRuntimeProvider, string> = {
  'claude-cli': 'once, with --version',
  'codex-cli': 'twice, with --version and then login status',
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
  if (current.origin === 'legacy') return 'found on PATH, as before 0.9.96';
  return 'not set';
}

export async function chooseCliRuntime(provider: CliRuntimeProvider, port: CliRuntimeChooserPort, checkCurrent = false): Promise<CliRuntimeChoice | undefined> {
  const label = CLI_PROVIDER_LABEL[provider];
  const start = port.current();
  const latest = await port.latest();
  const selectionCurrent = (phase = 'read') => {
    const now = port.current();
    const same = now.settingValue === start.settingValue && (now.program === start.program || (!!now.program && !!start.program && port.samePath(now.program, start.program)));
    if (!same) port.report('warning', `The ${label} setting changed while UnodeAi ${phase === 'check' ? 'checked' : 'read'} the program. Nothing was saved; check again.`);
    return same;
  };
  if (!selectionCurrent() || port.blocked()) return undefined;
  const older = (version: string) => latest.version !== undefined && compareCliVersions(version, latest.version) === -1;
  const describe = (program: string) => {
    const check = port.lastCheck(program);
    if (!check) return 'version not checked yet';
    return `${check.version} · checked ${check.checkedAt.slice(0, 10)}${older(check.version) ? ` · older than ${latest.version}` : ''}`;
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
    `${latest.note} Choose a ${label} to check. UnodeAi reads that program's files first and starts it only after you confirm; nothing else is started.`);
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
  const factVersion = facts.verdict === 'needs-adoption' ? undefined
    : facts.verdict === 'blocked-bad' ? (facts.runAnyway ? facts.version : undefined)
      : facts.version;
  if (isCurrent && factVersion !== undefined && !checkCurrent) {
    // Qualified or adopted already, and already in use: there is nothing to decide, so nothing is started.
    const behind = older(factVersion) ? ` It is older than the latest published ${label}, ${latest.version}.` : '';
    const how = facts.verdict === 'qualified' ? 'qualified by this UnodeAi'
      : facts.verdict === 'blocked-bad' ? `run anyway by you, though a UnodeAi release marked it bad (${facts.reason})` : 'adopted by you';
    port.report(behind ? 'warning' : 'information', `${label} ${factVersion} (${how}): ${prepared.program}. UnodeAi already starts this program; nothing was started.${behind}`);
    return { program: prepared.program, version: factVersion, changed: false, settingValue: prepared.settingValue, stamp: prepared.stamp, ...known };
  }
  // The choice is made against the setting the user saw. If it changed meanwhile, this choice is about the past.
  if (port.current().settingValue !== start.settingValue) {
    port.report('warning', `The ${label} setting changed while UnodeAi read the program. Nothing was changed; check again.`);
    return undefined;
  }
  const currentVersion = start.program ? port.lastCheck(start.program)?.version : undefined;
  const confirmed = await port.confirm({
    provider, kind: facts.verdict === 'needs-adoption' ? 'adopt' : facts.verdict === 'blocked-bad' ? 'run-anyway' : 'use', current: start,
    ...(currentVersion ? { currentVersion } : {}),
    next: { ...prepared, facts, ...(factVersion !== undefined ? { version: factVersion } : {}) },
    startsAfterOk: CLI_CHECK_RUNS[provider], ...known,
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

  let version: string;
  if (facts.verdict === 'needs-adoption' || (facts.verdict === 'blocked-bad' && !facts.runAnyway)) {
    // The compatibility check runs before a bad version is used, too: it proves UnodeAi's tool gate still holds.
    const outcome = await port.probe(prepared, facts);
    if (outcome.result !== 'pass') {
      port.report('warning', outcome.result === 'stop-unconfirmed'
        ? `UnodeAi will not use that ${label}: ${outcome.detail}. Restart Windows if you are not sure it stopped. Nothing was saved.`
        : `UnodeAi will not use that ${label}: its check failed (${outcome.detail}). Nothing was saved.`);
      return undefined;
    }
    if (port.blocked() || !selectionCurrent('check')) return undefined;
    try {
      if (facts.verdict === 'blocked-bad') await port.recordRunAnyway!(prepared, facts);
      else await port.adopt(prepared, facts, outcome);
    } catch (error) {
      port.report('warning', `UnodeAi could not record that you chose that ${label}: ${messageOf(error)} Nothing was saved.`);
      return undefined;
    }
    version = outcome.version;
  } else {
    try {
      version = facts.closure?.kind === 'posix-npm' ? await port.check(prepared, facts) : await port.check(prepared);
    } catch (error) {
      port.report('warning', `UnodeAi could not check that ${label}: ${messageOf(error)} Nothing was changed.`);
      return undefined;
    }
  }
  if (port.blocked() || !selectionCurrent('check')) return undefined;
  await port.record({ provider, program: prepared.program, version, checkedAt: port.now().toISOString(), stamp: prepared.stamp });
  if (port.blocked() || !selectionCurrent('check')) return undefined;
  const behind = older(version) ? ` It is older than the latest published ${label}, ${latest.version}.` : '';
  if (isCurrent) {
    port.report(behind ? 'warning' : 'information', `${label} ${version} checked: ${prepared.program}. UnodeAi already starts this program.${behind}`);
    return { program: prepared.program, version, changed: false, settingValue: prepared.settingValue, stamp: prepared.stamp, ...known };
  }
  if (port.current().settingValue !== start.settingValue) {
    port.report('warning', `The ${label} setting changed while UnodeAi checked the program. Nothing was saved; check again.`);
    return undefined;
  }
  await port.persist(prepared.settingValue);
  const running = port.runningAgents();
  port.report(behind ? 'warning' : 'information', `${label} ${version} saved: ${prepared.program}.${behind}`
    + (running > 0 ? ` Agents that are already running still use the previous program. Stop and restart them when you are ready; nothing is resent.` : ''));
  return { program: prepared.program, version, changed: true, settingValue: prepared.settingValue, stamp: prepared.stamp, ...known,
    ...(facts.closure?.kind === 'posix-npm' ? { closure: facts.closure } : {}) };
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}
