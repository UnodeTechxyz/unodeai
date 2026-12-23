import { createHash } from 'node:crypto';
import type { CoordinatorTaskStatus } from '../backend/TeamTools';
import type { DelegationResultProjection, ResultRef } from '../backend/DelegationResultProjection';
import type { PmStripTaskFacts } from '../observability/RunLedger';
import { pmStatusRelevant } from './PmTurnStatus';
import type { NativeSubagentSnapshot, TurnTimingPhase } from './TurnTiming';

/**
 * v0.9.102 (the Owner's decision): what a PM's team is doing now, shown in one
 * strip above the message box. Replies record only their own turn; this is the one place that follows the work. Every
 * line is read from typed host state at the moment it is drawn, nothing from model prose, and the strip is hidden only
 * when there is positively nothing to say.
 *
 * Finished work is owed a report to the person from the moment its result is placed into a PM turn until the PM ends a
 * later turn with a final reply. That reply is the host's only evidence of a report: it does not read what the reply
 * says. A recorded decision is not a report, so a decided result stays owed until that reply.
 *
 * v0.9.102 (the Owner, 2026-11-13: every leftover item can be resolved): the strip shows two things. Live status is what
 * this window observes now and changes by itself. An open obligation stays until its own closing fact is recorded, and
 * is shown with the task (teammate, instruction, date), what is known about it, and a button that starts the action the
 * host accepts for it. A decision owed closes with a disposition the tool accepts; a report owed with the PM's final
 * reply; the person's decision in Review Delivered Work; rework owed when it starts; doubt about execution only with an
 * observed end.
 */
export interface PmLiveFacts {
  /** Stop holds this PM: no result wake and no automatic turn runs until the person sends a message. */
  held: boolean;
  /** The PM's current turn, when it is in one: when it started. */
  turn?: { startedAt: string };
  /**
   * The PM's task records `pmLiveRelevant` keeps. Undefined: the records could not be read, and nothing is said about
   * the tasks.
   */
  tasks: readonly CoordinatorTaskStatus[] | undefined;
  /**
   * What only the strip reads about each task, by handle (RunLedger.pmStripFactsOf). A task without an entry is read as
   * started in this window, owned by no other window, in an open request, with no label.
   */
  stripFacts?: ReadonlyMap<string, PmStripTaskFacts>;
  savedReminderResult?: (ref: ResultRef) => boolean;
  /** When the PM last ended a turn with a final reply to the person; results placed into a turn after it are owed. */
  repliedAt: string;
  /** Results waiting in a queued wake that has not started a PM turn yet. */
  queued: ReadonlySet<string>;
  /** Dispatches accepted but whose teammate has not been admitted yet: they have no task record until then. */
  starting: number;
  /** What the PM's waiting request still needs, each target and access once. */
  waitingForAccess: ReadonlyArray<{ label: string; path: string; access: 'read' | 'readwrite' }>;
  /**
   * Each teammate's display name by agent id. A task is named by its teammate's name; without one, by the name the PM
   * asked for.
   */
  agentNames?: ReadonlyMap<string, string>;
  /**
   * v0.9.103 (slice 3 §4.1): the live turn of each task the strip lists as running, by handle, from
   * SessionManager.liveAttemptActivity. A task without an entry is unknown, and has no silent-teammate line.
   */
  activity?: ReadonlyMap<string, PmAttemptActivity>;
  /**
   * v0.9.103 (slice 3 §3, §4.2): the exchanges of each task the strip lists as running, by handle, from
   * SessionManager.taskExchangeFacts and awaitsExchange. A task without an entry has none known in this window.
   */
  exchanges?: ReadonlyMap<string, PmTaskExchanges>;
  taskActions?: ReadonlyMap<string, PmLiveTaskAction>;
}

/** v0.9.103 (slice 3 §3): what this window knows of a task's current attempt's exchanges with its PM. */
export interface PmTaskExchanges {
  /** Questions and blockers still owed to the teammate: one with no answer yet, or one whose answer is not delivered. */
  owed: ReadonlyArray<{ exchangeId: string; kind: 'question' | 'blocker'; state: 'question-open' | 'answer-queued' }>;
  /** The attempt ended its turn waiting for an answer, at a checkpoint. A checkpoint alone never means an answer exists. */
  waiting: boolean;
  /** How many exchanges the attempt opened, closed ones included. */
  exchangeCount: number;
  /** SessionManager.awaitsExchange: an exchange is owed or the attempt waits at a checkpoint. */
  awaitsExchange: boolean;
}

/** v0.9.103 (slice 3 §3, Q1): from this many exchanges on one attempt, the strip says how many there have been. */
export const PM_EXCHANGES_NAMED_FROM = 3;

/**
 * v0.9.103 (slice 3 §4.1): what the host observes of a task's current attempt in this window, from the teammate turn that
 * carries its handle. `startedHere` is affirmative: only a matched live turn says it, and nothing defaults it.
 */
export interface PmAttemptActivity {
  startedHere: boolean;
  phase: TurnTimingPhase;
  /** The last provider output, tool start or finish, or compaction the host observed in that turn. */
  lastActivityAt: string;
  /** The one open tool call, by the name its start gave, when the turn runs a tool. */
  tool?: string;
  /** The native observation is tied to the live turn that supplied it, not the agent's latest task. */
  nativeSubagent?: { handle: string; agentId: string; epoch: number; snapshot: NativeSubagentSnapshot };
}

/** Only a current active record may receive the exact live observation. */
export function nativeSubagentForTask(task: CoordinatorTaskStatus, activity: PmAttemptActivity | undefined): NativeSubagentSnapshot | undefined {
  const native = activity?.nativeSubagent;
  if (!native || activity?.startedHere !== true || activity.phase !== 'native-subagent'
    || native.handle !== task.handle || native.agentId !== task.agentId || !Number.isSafeInteger(native.epoch)
    || task.terminalAt || task.pmPending || task.pmClosure && task.pmClosure.state !== 'failed'
    || task.recordedState && task.recordedState !== 'active'
    || task.lifecycle !== 'active' && !(task.lifecycle === 'timed-out' && task.recordedState === 'active')
    || task.result && task.result.state !== 'running'
    || task.execution && task.execution.state !== 'running') return undefined;
  return native.snapshot;
}

/** The phases in which a turn that shows nothing counts as silent. Compaction says what it is doing on its own. */
export type PmQuietPhase = 'host' | 'provider-wait' | 'reasoning' | 'responding' | 'tool';

/**
 * v0.9.103 (slice 3 §4.3): a running task that may be silent. The page shows it once `quietSince` is
 * DELEGATION_STALLED_AFTER_MS old, on its own ticker, so the host sends it before the threshold and nothing when a minute
 * passes.
 */
export interface PmQuietCandidate {
  handle: string;
  agent: string;
  /** "Dev's task "Review the contract"", as a reminder names it; the Ask the PM draft names the task by it. */
  task: string;
  phase: PmQuietPhase;
  tool?: string;
  quietSince: string;
  taskControl?: PmLiveReminderItem;
}

/**
 * One item in the overflow list: what Show all offers. An item with a prompt is actionable: Ask the PM puts its prompt in
 * the message box, and Ask the PM about all names it. An item without one is informational: text only (slice 3 §3).
 */
export interface PmLiveTaskAction { ref: string; label: 'Cancel' | 'Close follow-up' }
export interface PmLiveReminderItem { label: string; detail: string; prompt?: string; action?: PmLiveTaskAction }
interface PmLiveGroupedReminder extends PmLiveReminderItem {
  prompt: string;
  dismissKey: string;
  interrupted?: true;
  savedResult?: ResultRef;
}

export type PmLiveLine = (
  | { kind: 'unavailable'; text: string }
  | { kind: 'stopped'; text: string }
  /** The person owes a decision: its button runs "UnodeAi: Review Delivered Work". */
  | { kind: 'decision'; text: string; review?: true }
  | { kind: 'access'; text: string }
  /** The page writes each task's minutes from `since`, its dispatch time; a task without one shows no minutes. */
  | { kind: 'running'; tasks: Array<{ agent: string; since?: string; nativeSubagent?: NativeSubagentSnapshot }> }
  | { kind: 'starting'; text: string }
  | { kind: 'promise'; text: string }
  | { kind: 'finished'; text: string }
  /**
   * Nothing will move this on by itself: the button (`button`, default Continue) fills the message box with `prompt`;
   * the person presses Send.
   */
  | { kind: 'continue'; text: string; prompt: string; button?: 'Continue rework' }
  /** Live in another UnodeAi window: nothing to do here. */
  | { kind: 'elsewhere'; text: string }
  /** An open obligation of one task: Ask the PM fills the message box with `prompt`; the person presses Send. */
  | { kind: 'reminder'; text: string; prompt: string }
  | { kind: 'reminder-group'; text: string; prompt: string; items: PmLiveGroupedReminder[] }
  | { kind: 'task'; text: string }
  /** v0.9.103 (slice 3 §3): an update that asks nothing of anyone: text only, no button. */
  | { kind: 'info'; text: string }
  /**
   * More open items than are named: Show all lists each, a reminder with its own Ask the PM, an update as text. Ask the PM
   * about all (`prompt`) names the reminders only, and is absent when no reminder is hidden.
   */
  | { kind: 'more'; text: string; items: PmLiveReminderItem[]; prompt?: string }
  /**
   * v0.9.103 (slice 3 §4): running tasks that may be silent. The page draws them in their own live region, once each has
   * been quiet for DELEGATION_STALLED_AFTER_MS, with one Ask the PM that fills the message box.
   */
  | { kind: 'quiet'; teammates: PmQuietCandidate[] }
) & { taskControl?: PmLiveReminderItem; showTasks?: true };

export interface PmLiveStrip {
  lines: PmLiveLine[];
  taskItems?: PmLiveReminderItem[];
  /** Presentation identities, aligned with lines; quiet groups are keyed by the handles actually shown. */
  dismissKeys?: string[];
  quietDismissKeys?: Record<string, string>;
  dismissedQuietKeys?: string[];
}

/** Action references are ephemeral capabilities, not facts shown to the person. */
function stripNoticeKey(line: unknown, identities: unknown): string {
  const fingerprint = JSON.stringify(['pm-live', line, identities], (key, value) =>
    key === 'ref' && typeof value === 'string' ? undefined : value);
  return `notice:${createHash('sha256').update(fingerprint).digest('hex')}`;
}

export function presentPmLiveStrip(strip: PmLiveStrip | undefined, dismissed: readonly string[]): PmLiveStrip | undefined {
  if (!strip?.dismissKeys) return strip;
  const hidden = new Set(dismissed);
  const lines: PmLiveLine[] = [];
  const dismissKeys: string[] = [];
  strip.lines.forEach((line, i) => {
    const key = strip.dismissKeys![i];
    if (line.kind === 'reminder-group') {
      const items = line.items.filter(item => !hidden.has(item.dismissKey));
      if (!items.length) return;
      lines.push(items.length === line.items.length ? line : reminderGroup(items));
      dismissKeys.push(key);
      return;
    }
    if (line.kind !== 'quiet' && hidden.has(key)) return;
    lines.push(line);
    dismissKeys.push(key);
  });
  if (!lines.length) return undefined;
  const dismissedQuietKeys = Object.values(strip.quietDismissKeys ?? {}).filter(key => hidden.has(key));
  return { ...strip, lines, dismissKeys, dismissedQuietKeys };
}

export const PM_REPORTS_HERE = 'The PM reports here when results come back.';
export const CONTINUE_REPORT = 'Please review the finished results and report to me.';
export const CONTINUE_REWORK = 'Please start the rework you requested, or tell me why not.';

const MAX_DECISIONS = 2;
const MAX_UPDATES = 2;
const FINISHED_STATES: ReadonlySet<string> = new Set(['ready', 'awaiting-decision', 'failed', 'decided']);

const time = (iso: string | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

/**
 * The result was placed into a PM turn no earlier than `repliedAt`, the PM's last final reply. A result placed at the
 * moment of a reply (a wake that starts as the turn before it ends) cannot have been reported in it.
 */
function deliveredSince(task: CoordinatorTaskStatus, repliedAt: string): boolean {
  if (task.delivery?.state !== 'delivered') return false;
  const at = time(task.delivery.observedAt);
  const replied = time(repliedAt);
  return Number.isFinite(at) && (!Number.isFinite(replied) || at >= replied);
}

/** The attempt was interrupted (worker lost, or found active when its window restarted). */
const interruptedTask = (task: CoordinatorTaskStatus): boolean => task.lifecycle === 'interrupted' || task.recordedState === 'interrupted';
/**
 * A result Stop suspended, or one the person's message resumed after its request closed (design §3 B): the resumption
 * ends the suspension, not the report. Either is owed until the PM's next final reply, whatever its run says.
 */
const resumedOrSuspended = (result: NonNullable<CoordinatorTaskStatus['result']>): boolean =>
  result.scope?.state === 'suspended' || result.scope?.state === 'reopened' && result.state === 'historical';

/**
 * A PM decision can close the result scope before the PM reports it. Acceptance can also archive the
 * body before Stop and leave a historical result with no scope event. In both cases the delivery
 * receipt still establishes whether the PM owes a report.
 */
function historicalResultCanOweReport(result: NonNullable<CoordinatorTaskStatus['result']>): boolean {
  if (result.state !== 'historical') return false;
  if (result.scope) {
    return result.scope.state === 'closed'
      && (result.scope.cause === 'handle-superseded' || result.scope.cause === 'handle-abandoned');
  }
  return !result.conflict && result.recovery !== 'decision-scope-unknown'
    && (result.decision?.value === 'accepted' || result.decision?.value === 'accepted-with-caveat');
}

/** Superseded or abandoned: the task ended for good. Any other decision (a rework asked before it) leaves it open. */
function endedForGood(task: CoordinatorTaskStatus): boolean {
  const decision = task.disposition;
  if (!decision || decision.resultRevision !== task.result?.ref?.revision
    || task.result?.ref && task.result.ref.handle !== task.handle) return false;
  return decision.value === 'abandoned' || decision.value === 'superseded' && decision.replacementAdmitted === true;
}

/**
 * The records the strip reads: anything running, uncertain or owing a decision, every interrupted task not yet
 * superseded or abandoned, and every result still owed a report. A result Stop suspended is owed unless the PM replied
 * after it was placed into a turn.
 *
 * v0.9.102 (Codex's audit of 2ddf9c46, F1): the report owed and the decision owed are separate facts; neither closes the
 * other. A decided result, or one the PM's decision closed, that reached the PM after its last reply is read whatever is
 * known about its saved text: only an uncertain hand-over says nothing about a report.
 */
/** Recorded or projected cancellation is not proof that the process ended. */
function observedTerminal(task: CoordinatorTaskStatus): boolean {
  const state = task.recordedState ?? task.lifecycle;
  return state === 'settled'
    || !!task.result && FINISHED_STATES.has(task.result.state);
}

export function pmLiveRelevant(repliedAt: string): (task: CoordinatorTaskStatus) => boolean {
  return (task) => {
    if (task.pmClosure?.followUpClosed) {
      return task.pmClosure.stop === 'unconfirmed' && !observedTerminal(task);
    }
    if (task.pmClosure && task.pmClosure.state !== 'failed') return true;
    if (task.pmPending && task.recordedState === 'active') return true;
    if (interruptedTask(task)) return !endedForGood(task);
    if (pmStatusRelevant(task)) return true;
    const result = task.result;
    if (!result) return false;
    if (unconfirmedReceipt(task)) return true;
    if ((FINISHED_STATES.has(result.state) || historicalResultCanOweReport(result)) && result.recovery !== 'delivery-unknown'
      && deliveredSince(task, repliedAt)) return true;
    if (result.recovery) return false;
    if (resumedOrSuspended(result)) return task.delivery?.state !== 'delivered' || deliveredSince(task, repliedAt);
    return false;
  };
}

/** Why a task owes the PM an action that only the PM can take, and so what the reminder asks for. */
export type PmReminderCause =
  /** A settled result whose saved text or hand-over is not known: a settled-result decision closes it. */
  | 'result'
  | 'receipt'
  /** A result whose copies conflict or whose decision scope is unknown: a real replacement or a rejection closes it. */
  | 'unresolved'
  /** Interrupted work: abandoned or a real replacement closes it. */
  | 'interrupted'
  /** Not known to have ended: only an observed end closes it; cancel_task stops it. */
  | 'doubt'
  /** A result the PM received and replied about without recording a decision: its decision is still owed (F1b). */
  | 'undecided';

type Item =
  | { kind: 'running' | 'elsewhere' | 'human' | 'rework' | 'finished' }
  | { kind: 'reminder'; cause: PmReminderCause };

const RUNNING: Item = { kind: 'running' };
const ELSEWHERE: Item = { kind: 'elsewhere' };
const FINISHED: Item = { kind: 'finished' };
const reminder = (cause: PmReminderCause): Item => ({ kind: 'reminder', cause });
const DEFAULT_FACTS: PmStripTaskFacts = { startedHere: true, liveElsewhere: false, runOpen: true };

/** Live work is shown running only where this window started it; elsewhere it is another window's, or in doubt. */
const live = (facts: PmStripTaskFacts): Item =>
  facts.startedHere ? RUNNING : facts.liveElsewhere ? ELSEWHERE : reminder('doubt');
const doubt = (facts: PmStripTaskFacts): Item => (facts.liveElsewhere ? ELSEWHERE : reminder('doubt'));
/** Execution states that say a task's work is over. Anything else (running, unknown, stop-unconfirmed) is not. */
const EXECUTION_OVER: ReadonlySet<string> = new Set(['ended', 'stopped', 'not-running']);
const unconfirmedReceipt = (task: CoordinatorTaskStatus): boolean => task.result?.recovery === 'delivery-unknown'
  && !task.result.conflict && !task.result.decision && task.result.state !== 'decided'
  && task.result.state !== 'awaiting-rework' && task.result.scope?.state !== 'closed';

/**
 * Every projected result state, read in the order the design fixes: the recorded state first (the person's decision,
 * rework owed, running work started here), then what is not known about the result. A new state does not compile until
 * it is placed here.
 */
const BY_RESULT_STATE = {
  running: (_task, facts) => live(facts),
  'stop-unconfirmed': (_task, facts) => doubt(facts),
  'awaiting-human': () => ({ kind: 'human' }),
  'awaiting-rework': () => ({ kind: 'rework' }),
  ready: () => FINISHED,
  'awaiting-decision': () => FINISHED,
  failed: () => FINISHED,
  decided: () => FINISHED,
  // Not known to have ended: doubt about execution, whatever is known of its result (design §3 E).
  unknown: (task, facts) => !EXECUTION_OVER.has(task.result?.execution ?? 'unknown') ? doubt(facts)
    : reminder(task.result?.conflict || task.result?.recovery === 'decision-scope-unknown' ? 'unresolved' : 'result'),
  // A result Stop suspended is read before this table; a stopped attempt with no result is interrupted work.
  stopped: () => reminder('interrupted'),
  cancelled: () => undefined,
  historical: (task) => (task.result && historicalResultCanOweReport(task.result) && task.delivery?.state === 'delivered' ? FINISHED : undefined),
} satisfies Record<DelegationResultProjection['state'], (task: CoordinatorTaskStatus, facts: PmStripTaskFacts) => Item | undefined>;

/** What one task record is on the strip: live status, an obligation, or nothing. */
export function pmStripItem(task: CoordinatorTaskStatus, facts: PmStripTaskFacts = DEFAULT_FACTS): Item | undefined {
  if (task.pmClosure?.followUpClosed || task.pmClosure && task.pmClosure.state !== 'failed') return undefined;
  // Interrupted work takes only abandoned or a real replacement, whatever its last result said.
  if (interruptedTask(task)) return endedForGood(task) ? undefined : reminder('interrupted');
  const result = task.result;
  if (result) {
    if (unconfirmedReceipt(task) && EXECUTION_OVER.has(result.execution)) return reminder('receipt');
    // v0.9.102: Stop suspended it in the result mailbox; the person's next message offers it to the PM again. Its run may
    // have closed with the stopped turn, which projects it as historical: the suspension is what still holds, and after
    // the person's message the report is still owed until the PM's final reply (design §3 B, §9.3).
    if (resumedOrSuspended(result)) return FINISHED;
    return BY_RESULT_STATE[result.state](task, facts);
  }
  // No standing result yet: the attempt is running, ended without one, or its state is not known.
  if (task.lifecycle === 'active' || task.lifecycle === 'timed-out' && task.recordedState === 'active') {
    return task.execution?.state === 'unknown' || task.execution?.state === 'stop-unconfirmed' ? doubt(facts) : live(facts);
  }
  if (task.lifecycle === 'unknown') return doubt(facts);
  // A result settled before results had revisions, with no decision recorded: owed, never continued.
  return task.lifecycle === 'settled' && !task.disposition ? FINISHED : undefined;
}

/** "2026-11-10 08:28", local time; empty when the time is not known. */
function localTime(value: string | undefined): string {
  const at = time(value);
  if (!Number.isFinite(at)) return '';
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** When, as the reminder names the task: finished, interrupted or started, with its date. */
function whenOf(task: CoordinatorTaskStatus, cause: PmReminderCause): string {
  const at = cause === 'interrupted' ? localTime(task.interruption?.detectedAt ?? task.terminalAt)
    : cause === 'doubt' ? localTime(task.dispatchedAt) : localTime(task.terminalAt);
  if (!at) return '';
  return `${cause === 'interrupted' ? 'interrupted' : cause === 'doubt' ? 'started' : 'finished'} ${at}`;
}

/**
 * What is known, composed from independent facts; nothing a fact does not establish (design §5). When facts disagree,
 * the uncertain one is said and no certainty beside it.
 */
function knownOf(task: CoordinatorTaskStatus, cause: PmReminderCause, facts: PmStripTaskFacts): string {
  if (cause === 'interrupted') {
    if (task.interruption?.notStarted) return 'this task did not start';
    if (task.interruption?.work?.execution === 'observed-end') return 'the task ended without a result';
    if (task.interruption?.work?.execution === 'unconfirmed') return 'UnodeAi cannot confirm that the task stopped';
    return task.interruption?.reason === 'worker-lost' ? 'its teammate\'s session ended before it finished'
      : task.interruption?.reason === 'host-restarted' ? 'it was interrupted when its window closed or reloaded'
        : 'it was interrupted before it finished';
  }
  if (cause === 'doubt') {
    return facts.startedHere ? 'UnodeAi cannot confirm whether it is still running' : 'this window did not start it and cannot observe it';
  }
  if (cause === 'unresolved') return 'UnodeAi cannot tell which decision applies to it';
  if (cause === 'receipt') return 'The PM’s receipt is unconfirmed.';
  if (cause === 'undecided') {
    const at = localTime(task.delivery?.state === 'delivered' ? task.delivery.observedAt : undefined);
    return `the PM received it${at ? ` ${at}` : ''} and has not recorded a decision on it`;
  }
  const result = task.result;
  const clauses: string[] = [];
  if (result?.recovery === 'body-unavailable') clauses.push('its saved result text is not available in this window');
  if (result?.recovery === 'recovery-data-not-saved') clauses.push('its saved copy could not be written');
  if (result?.recovery === 'delivery-unknown') clauses.push('UnodeAi cannot tell whether the PM received it');
  else if (result?.delivery === 'delivered') {
    const at = localTime(task.delivery?.state === 'delivered' ? task.delivery.observedAt : undefined);
    clauses.push(at ? `the PM received it ${at}` : 'the PM received it');
  } else if (result?.delivery === 'pending') clauses.push('UnodeAi has no recorded handoff');
  return clauses.length ? clauses.join(', and ') : 'UnodeAi cannot use its result';
}

/** What the PM is asked to do, listing only what the host accepts for this record (design §4). */
function askOf(task: CoordinatorTaskStatus, cause: PmReminderCause): string {
  switch (cause) {
    case 'receipt':
      return 'Inspect the exact result with inspect_task_status and check whether you received it.';
    case 'result':
      return 'Inspect it with inspect_task_status. If the work is still needed, redo it (dispatch_task, then '
        + 'record_task_disposition superseded with the new handle, or needs-rework for the same teammate); if it is not, '
        + 'record rejected or deferred with your reason.';
    case 'unresolved':
      return 'Inspect it with inspect_task_status. Redo it (dispatch_task, then record_task_disposition superseded with the '
        + 'new handle) or, if it is not needed, record rejected with your reason; either closes it.';
    case 'interrupted':
      if (task.interruption?.work) return 'Inspect it with inspect_task_status. Verify existing work and the current task status before deciding what still needs to be done.';
      return `Inspect it with inspect_task_status. Redo it (dispatch_task with replaces_handle "${task.handle}") or record_task_disposition `
        + 'abandoned with your reason.';
    case 'doubt':
      return 'Inspect it with inspect_task_status; if it should not continue, stop it with cancel_task. Record a decision '
        + 'only after its end is observed.';
    case 'undecided':
      return 'Inspect it with inspect_task_status and record your decision with record_task_disposition: accepted, rejected '
        + 'or deferred with your reason, needs-rework or needs-human, or superseded with the handle of a real new dispatch_task.';
  }
}

/** A finished result whose decision is still owed: undecided, or settled before results had revisions and undecided. */
function decisionOwed(task: CoordinatorTaskStatus): boolean {
  const result = task.result;
  if (!result) return task.lifecycle === 'settled' && !task.disposition;
  return (result.state === 'ready' || result.state === 'awaiting-decision' || result.state === 'failed') && result.blocksComplete;
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
const it = (tasks: readonly unknown[]): string => (tasks.length === 1 ? 'it' : 'them');

/** v0.9.103 (slice 3 §4.1): the handles the strip lists as running, the only tasks whose live turn the publisher reads. */
export function pmLiveRunningHandles(facts: Pick<PmLiveFacts, 'tasks' | 'stripFacts'>): string[] {
  return (facts.tasks ?? [])
    .filter((task) => pmStripItem(task, facts.stripFacts?.get(task.handle) ?? DEFAULT_FACTS)?.kind === 'running')
    .map((task) => task.handle);
}

/**
 * v0.9.103 (slice 3 §4.2, §7), the slice 2 seam: whether this task's current attempt has an open exchange with the PM or a
 * waiting checkpoint, as SessionManager.awaitsExchange answered it for this read. Each shows its own item, so such an
 * attempt has no silent-teammate line. A task with no exchange facts has none.
 */
export function attemptHasOpenExchangeOrCheckpoint(task: CoordinatorTaskStatus, exchanges: PmLiveFacts['exchanges']): boolean {
  return exchanges?.get(task.handle)?.awaitsExchange === true;
}

/**
 * v0.9.103 (slice 3 §3): a live task's exchange items, two independent ones.
 * - Its status, the first that applies: open questions, actionable (Ask the PM asks the PM to answer them); else an
 *   answer not yet delivered, an update. A checkpoint with nothing owed cannot occur (slice 2 opens one only for an owed
 *   exchange) and gives no item: a checkpoint alone is never read as an answer.
 * - From PM_EXCHANGES_NAMED_FROM exchanges, an update with the current count. It blocks nothing and asks nothing.
 */
function exchangeEntriesOf(task: CoordinatorTaskStatus, exchanges: PmTaskExchanges | undefined, agent: string, name: string): PmLiveEntry[] {
  if (!exchanges) return [];
  const entries: PmLiveEntry[] = [];
  const open = exchanges.owed.filter((exchange) => exchange.state === 'question-open');
  if (open.length) {
    const asked = open.length === 1 ? 'a question' : `${open.length} questions`;
    entries.push({
      text: `${agent} asked the PM ${asked} on ${name}. To answer, press Ask the PM, then Send.`,
      label: name,
      detail: `${agent} asked the PM ${asked}; ${agent} gets the answer when the PM replies with reply_to_task`,
      body: `${name} (handle ${task.handle}): ${agent} asked ${asked} (${open.map((exchange) => exchange.exchangeId).join(', ')}). `
        + `Answer ${open.length === 1 ? 'it' : 'each'} with reply_to_task.`,
    });
  } else if (exchanges.owed.some((exchange) => exchange.state === 'answer-queued')) {
    const text = `${agent} is waiting for the PM's answer to be delivered (${name}).`;
    entries.push({ text, label: name, detail: `${agent} is waiting for the PM's answer to be delivered` });
  }
  if (exchanges.exchangeCount >= PM_EXCHANGES_NAMED_FROM) {
    entries.push({
      text: `${agent} and the PM have exchanged ${exchanges.exchangeCount} questions on ${name}.`,
      label: name,
      detail: `${agent} and the PM have exchanged ${exchanges.exchangeCount} questions on this task`,
    });
  }
  return entries;
}

const QUIET_PHASES: ReadonlySet<string> = new Set<PmQuietPhase>(['host', 'provider-wait', 'reasoning', 'responding', 'tool']);

/** v0.9.103 (slice 3 §3): one item the strip names or Show all lists. One with `body` is actionable; one without is an update. */
export interface PmLiveEntry { text: string; label: string; detail: string; body?: string; taskControl?: PmLiveReminderItem }

function reminderGroup(items: PmLiveGroupedReminder[]): Extract<PmLiveLine, { kind: 'reminder-group' }> {
  const text = items.every(item => item.interrupted)
    ? (items.length === 1 ? '1 task was interrupted.' : `${items.length} tasks were interrupted.`)
    : (items.length === 1 ? '1 task needs the PM’s attention.' : `${items.length} tasks need the PM’s attention.`);
  return { kind: 'reminder-group', text, items,
    prompt: `Please check these task records:\n${items.map(item => `- ${item.prompt}`).join('\n')}` };
}

function pmLiveUpdateLines(updates: readonly PmLiveEntry[]): PmLiveLine[] {
  const lines: PmLiveLine[] = updates.slice(0, MAX_UPDATES).map(entry => ({
    kind: 'info', text: entry.text, ...(entry.taskControl ? { taskControl: entry.taskControl } : {}),
  }));
  if (updates.length > MAX_UPDATES) lines.push({
    kind: 'more', text: `${count(updates.length - MAX_UPDATES, 'more update')}.`,
    items: updates.map(entry => ({ label: entry.label, detail: entry.detail, ...entry.taskControl })),
  });
  return lines;
}

export function pmLiveStrip(facts: PmLiveFacts): PmLiveStrip | undefined {
  const lines: PmLiveLine[] = [];
  const identities = new Map<PmLiveLine, unknown>();
  const taskIdentity = (task: CoordinatorTaskStatus) => [task.handle, task.runId, task.dispatchedAt, task.terminalAt, task.result?.ref, task.result?.state, task.pmClosure?.actionId];
  const identify = (line: PmLiveLine, tasks: readonly CoordinatorTaskStatus[], extra?: unknown): PmLiveLine => {
    identities.set(line, [tasks.map(taskIdentity), extra]);
    return line;
  };
  const starting = Math.max(0, facts.starting);
  const inTurn = !!facts.turn;
  const turnStart = time(facts.turn?.startedAt);
  const agentOf = (task: CoordinatorTaskStatus): string =>
    (task.agentId ? facts.agentNames?.get(task.agentId) : undefined) || task.requestedAgent || 'A teammate';
  const factsOf = (task: CoordinatorTaskStatus): PmStripTaskFacts => facts.stripFacts?.get(task.handle) ?? DEFAULT_FACTS;
  /** "Dev's task "Review the contract"": the teammate, and the start of the instruction when it is known. */
  const taskName = (task: CoordinatorTaskStatus): string => {
    const label = factsOf(task).label;
    return `${agentOf(task)}'s task${label ? ` "${label}"` : ''}`;
  };
  const taskItems: PmLiveReminderItem[] = [];
  const unplacedActions = new Map(facts.taskActions);
  const takeTaskControl = (task: CoordinatorTaskStatus, detail: string, prompt?: string): PmLiveReminderItem | undefined => {
    const action = unplacedActions.get(task.handle);
    if (!action) return undefined;
    unplacedActions.delete(task.handle);
    const label = taskName(task);
    return { label, detail, prompt: prompt ?? `Please check ${label} (handle ${task.handle}).`, action };
  };
  const withTasks = (line: PmLiveLine, tasks: readonly CoordinatorTaskStatus[], grouped = tasks.length > 1): PmLiveLine => {
    const detail = 'text' in line ? line.text : 'In progress.';
    const controls = tasks.flatMap((task) => takeTaskControl(task, detail) ?? []);
    if (!controls.length) return identify(line, tasks);
    if (!grouped) return identify({ ...line, taskControl: controls[0] }, tasks);
    taskItems.push(...controls);
    return identify({ ...line, showTasks: true }, tasks, controls);
  };
  /** Each agent once, in the order first seen: "Dev", "Dev and Writer", "Dev, Writer and Analyst". */
  const names = (named: readonly CoordinatorTaskStatus[]): string => {
    const unique = [...new Set(named.map(agentOf))];
    if (unique.length <= 1) return unique[0] ?? 'A teammate';
    return `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
  };

  if (!facts.tasks) {
    lines.push({ kind: 'unavailable', text: 'UnodeAi cannot read its task records now, so it cannot show what the team is doing.' });
  }
  const items = (facts.tasks ?? []).map((task) => ({ task, item: pmStripItem(task, factsOf(task)) }));
  const of = (kind: Item['kind']) => items.filter((entry) => entry.item?.kind === kind).map((entry) => entry.task);
  const live = of('running');
  // v0.9.103 (slice 3 §4.2): a teammate waiting at a checkpoint is not running; its exchange item says what it waits for.
  const waitingAt = (task: CoordinatorTaskStatus): boolean => facts.exchanges?.get(task.handle)?.waiting === true;
  const running = live.filter((task) => !waitingAt(task));
  const waiting = live.filter(waitingAt);
  const elsewhere = of('elsewhere');
  const human = of('human');
  const rework = of('rework');
  const pending = (facts.tasks ?? []).filter((task) => task.lifecycle === 'not-started'
    && !task.pmClosure?.followUpClosed && (!task.pmClosure || task.pmClosure.state === 'failed'));
  const exchangeEntries = live.flatMap((task) => {
    const entries = exchangeEntriesOf(task, facts.exchanges?.get(task.handle), agentOf(task), taskName(task));
    const status = entries.find((entry) => entry.body !== undefined) ?? (waitingAt(task) ? entries[0] : undefined);
    if (status) {
      const taskControl = takeTaskControl(task, status.detail, status.body ? `Please look at ${status.body}` : undefined);
      if (taskControl) status.taskControl = taskControl;
    }
    return entries.map(entry => ({ ...entry, identity: [taskIdentity(task), facts.exchanges?.get(task.handle)] }));
  });

  if (facts.held) {
    lines.push(identify({ kind: 'stopped', text: running.length
      ? `Stopped. ${count(running.length, 'task')} still running; the PM does not continue until you send a message.`
      : 'Stopped. The PM does not continue until you send a message.' }, running));
  }
  for (const task of human.slice(0, MAX_DECISIONS)) {
    const reason = task.result?.decision?.reason;
    lines.push(withTasks({ kind: 'decision', text: `Needs your decision: ${taskName(task)}${reason ? ` — ${reason}` : ''}.`, review: true }, [task]));
  }
  if (human.length > MAX_DECISIONS) {
    lines.push(withTasks({ kind: 'decision', text: `${count(human.length - MAX_DECISIONS, 'more result')} also need your decision.`, review: true }, human.slice(MAX_DECISIONS), true));
  }
  if (facts.waitingForAccess.length) {
    const shown = facts.waitingForAccess.slice(0, 3)
      .map((need) => `${need.access === 'readwrite' ? 'Read + Write' : 'Read'} for ${need.label} (${need.path})`).join('; ');
    const more = facts.waitingForAccess.length > 3 ? `; ${facts.waitingForAccess.length - 3} more` : '';
    lines.push(withTasks({ kind: 'access', text: `Waiting for your access: ${shown}${more}. Choose Grant access on its item.` },
      pending.filter((task) => task.pmPending === 'access')));
    const accessLine = lines[lines.length - 1];
    identities.set(accessLine, [identities.get(accessLine), facts.waitingForAccess]);
  }
  let runningLine: PmLiveLine | undefined;
  if (running.length) {
    runningLine = withTasks({ kind: 'running', tasks: running.map((task) => {
      const nativeSubagent = !facts.held && !attemptHasOpenExchangeOrCheckpoint(task, facts.exchanges)
        ? nativeSubagentForTask(task, facts.activity?.get(task.handle)) : undefined;
      return { agent: agentOf(task),
        ...(Number.isFinite(time(task.dispatchedAt)) ? { since: task.dispatchedAt } : {}),
        ...(nativeSubagent ? { nativeSubagent } : {}) };
    }) }, running);
    lines.push(runningLine);
  }
  // v0.9.103 (slice 3 §4): each running task whose own live turn here may be silent, sent before the page's threshold.
  // Only an affirmative reading of that turn counts; a held PM shows Stopped instead.
  const quiet = facts.held ? [] : running.flatMap((task): PmQuietCandidate[] => {
    const activity = facts.activity?.get(task.handle);
    if (activity?.startedHere !== true || !QUIET_PHASES.has(activity.phase)) return [];
    if (!Number.isFinite(time(activity.lastActivityAt)) || attemptHasOpenExchangeOrCheckpoint(task, facts.exchanges)) return [];
    const taskControl = runningLine?.taskControl;
    return [{ handle: task.handle, agent: agentOf(task), task: taskName(task), phase: activity.phase as PmQuietPhase,
      ...(taskControl ? { taskControl } : {}),
      ...(activity.phase === 'tool' && activity.tool ? { tool: activity.tool } : {}), quietSince: activity.lastActivityAt }];
  });
  if (quiet.length) lines.push({ kind: 'quiet', teammates: quiet });
  for (const task of elsewhere) {
    lines.push(withTasks({ kind: 'elsewhere', text: `${taskName(task)} is being handled in another UnodeAi window.` }, [task]));
  }
  if (starting) lines.push(withTasks({ kind: 'starting', text: `Starting: ${count(starting, 'task')}.` },
    pending.filter((task) => task.pmPending === 'queued')));
  // The promise holds only while a result can wake the PM: never under Stop.
  // A teammate waiting for an answer is still owed a result: the promise holds for it as for running work.
  if ((running.length || waiting.length || starting) && !facts.held) {
    lines.push(identify({ kind: 'promise', text: PM_REPORTS_HERE },
      [...running, ...waiting, ...pending.filter(task => task.pmPending === 'queued')], starting));
  }

  // Finished work, by what happens to it next. Each task is in exactly one group.
  const reviewingNow: CoordinatorTaskStatus[] = [];
  const queuedBehind: CoordinatorTaskStatus[] = [];
  const aboutToStart: CoordinatorTaskStatus[] = [];
  const automatic: CoordinatorTaskStatus[] = [];
  const notYet: CoordinatorTaskStatus[] = [];
  const owed: CoordinatorTaskStatus[] = [];
  /** Reported on, with a decision still owed (F1b). */
  const undecided: CoordinatorTaskStatus[] = [];
  for (const task of of('finished')) {
    const delivered = task.delivery?.state === 'delivered' && task.result?.recovery !== 'delivery-unknown';
    const reported = delivered && time(task.delivery?.observedAt) < time(facts.repliedAt);
    const scheduled = task.result?.reviewContinuation === 'scheduled' && task.result.state !== 'decided';
    if (reported) {
      // The PM has replied since it received this result. An automatic review turn it is still owed is said. Without one,
      // a decision the PM has still not recorded is a reminder (v0.9.102, Codex's audit of 2ddf9c46, F1b): the reply
      // reported it, it did not decide it.
      if (scheduled && !facts.held) automatic.push(task);
      else if (decisionOwed(task)) undecided.push(task);
      continue;
    }
    if (!delivered && facts.queued.has(task.handle) && !facts.held) {
      (inTurn ? queuedBehind : aboutToStart).push(task);
    } else if (delivered && inTurn && !facts.held && time(task.delivery?.observedAt) >= turnStart) {
      reviewingNow.push(task);
    } else if (scheduled && !facts.held && !inTurn) {
      automatic.push(task);
    } else if (inTurn && !facts.held) {
      // The PM is in a turn that did not receive this result: it may still take it up. Nothing is promised.
      notYet.push(task);
    } else {
      owed.push(task);
    }
  }
  if (reviewingNow.length) lines.push(withTasks({ kind: 'finished', text: `${names(reviewingNow)} finished. The PM is reviewing ${it(reviewingNow)} now.` }, reviewingNow));
  if (aboutToStart.length) lines.push(withTasks({ kind: 'finished', text: `${names(aboutToStart)} finished. The PM is about to review ${it(aboutToStart)}.` }, aboutToStart));
  if (queuedBehind.length) {
    lines.push(withTasks({ kind: 'finished', text: `${names(queuedBehind)} finished. The PM gets ${queuedBehind.length === 1 ? 'the result' : 'the results'} when its current turn ends.` }, queuedBehind));
  }
  if (automatic.length) lines.push(withTasks({ kind: 'finished', text: `${names(automatic)} finished. The PM gets one automatic turn to review ${it(automatic)}.` }, automatic));
  if (notYet.length) lines.push(withTasks({ kind: 'finished', text: `${names(notYet)} finished. The PM has not reported on ${it(notYet)} yet.` }, notYet));
  if (owed.length) {
    lines.push(withTasks({ kind: 'continue', text: `${names(owed)} finished, but the PM has not reported on ${it(owed)}.`, prompt: CONTINUE_REPORT }, owed));
  }
  const reminders = [
    ...items.filter((entry): entry is { task: CoordinatorTaskStatus; item: { kind: 'reminder'; cause: PmReminderCause } } => entry.item?.kind === 'reminder'),
    ...undecided.map((task) => ({ task, item: { kind: 'reminder' as const, cause: 'undecided' as const } })),
  ]
    .map(({ task, item }) => {
      const taskFacts = factsOf(task);
      const when = whenOf(task, item.cause);
      const known = knownOf(task, item.cause, taskFacts);
      const subject = `${taskName(task)} (handle ${task.handle}${when ? `, ${when}` : ''})`;
      const ref = task.result?.ref;
      const savedResult = item.cause === 'receipt' && ref && facts.savedReminderResult?.(ref) ? ref : undefined;
      const detail = item.cause === 'receipt'
        ? known + (savedResult ? ' Open the saved result or ask the PM to check it.' : ' Ask the PM to check it.')
        : `${when ? `${when}: ` : ''}${known}`;
      return {
        task,
        cause: item.cause,
        savedResult,
        at: time(item.cause === 'doubt' ? task.dispatchedAt : item.cause === 'interrupted' ? task.interruption?.detectedAt ?? task.terminalAt : task.terminalAt),
        detail,
        body: `${subject}: ${known.replace(/\.$/, '')}. ${askOf(task, item.cause)}`,
      };
    })
    // Newest first; a task with no known time last.
    .sort((a, b) => (Number.isFinite(b.at) ? b.at : -Infinity) - (Number.isFinite(a.at) ? a.at : -Infinity));
  if (rework.length) {
    const text = `Rework requested from ${names(rework)}, but none is running.`;
    lines.push(withTasks(inTurn && !facts.held ? { kind: 'finished', text }
      : { kind: 'continue', text, prompt: CONTINUE_REWORK, button: 'Continue rework' }, rework));
  }
  const grouped: PmLiveGroupedReminder[] = [
    ...exchangeEntries.flatMap(entry => entry.body === undefined ? [] : [{
      label: entry.label, detail: entry.detail, prompt: entry.body,
      action: entry.taskControl?.action, dismissKey: stripNoticeKey(entry, entry.identity),
    }]),
    ...reminders.map(entry => {
      const label = taskName(entry.task);
      const action = takeTaskControl(entry.task, entry.detail)?.action;
      const row = { label, detail: entry.detail, prompt: entry.body, ...(action ? { action } : {}),
        ...(entry.savedResult ? { savedResult: entry.savedResult } : {}),
        ...(entry.cause === 'interrupted' ? { interrupted: true as const } : {}) };
      return { ...row, dismissKey: stripNoticeKey(row, taskIdentity(entry.task)) };
    }),
  ];
  if (grouped.length) lines.push(reminderGroup(grouped));
  const updates = exchangeEntries.filter(entry => entry.body === undefined);
  pmLiveUpdateLines(updates).forEach((line, i) => {
    identities.set(line, line.kind === 'more' ? updates.map(entry => entry.identity) : updates[i].identity);
    lines.push(line);
  });

  const withoutLine: PmLiveReminderItem[] = [];
  const withoutLineTasks: CoordinatorTaskStatus[] = [];
  for (const { task } of items) {
    if (interruptedTask(task) && endedForGood(task)) continue;
    const action = unplacedActions.get(task.handle);
    const closure = task.pmClosure;
    const label = taskName(task);
    if (closure && (closure.followUpClosed || closure.state !== 'failed')) {
      if (closure.followUpClosed && (observedTerminal(task) || closure.stop !== 'unconfirmed')) continue;
      const detail = closure.state === 'requested' ? action ? 'Cancellation pending.' : 'Cancelling.'
        : (observedTerminal(task) ? '' : 'Stop is unverified. ') + (closure.followUpClosed
          ? 'The PM will no longer continue or report on this task.'
          : 'If you close follow-up, the PM will no longer continue or report on this task.');
      lines.push(identify({ kind: 'task', text: `${label}. ${detail}`, ...(action ? { taskControl: { label, detail, action } } : {}) }, [task]));
    } else if (action) {
      const detail = task.pmPending === 'access' ? 'Waiting for access.' : task.pmPending === 'queued' ? 'Starting.' : 'PM follow-up pending.';
      const taskControl = takeTaskControl(task, detail);
      if (taskControl) { withoutLine.push(taskControl); withoutLineTasks.push(task); }
    }
  }
  if (withoutLine.length === 1) {
    const [task] = withoutLine;
    lines.push(identify({ kind: 'task', text: `${task.label}. ${task.detail}`, taskControl: task }, withoutLineTasks));
  } else if (withoutLine.length > 1) {
    taskItems.push(...withoutLine);
    if (!lines.some((line) => line.showTasks || line.kind === 'more')) lines.push(identify({ kind: 'more', text: '', items: [], showTasks: true }, withoutLineTasks, withoutLine));
  }
  // Quiet thresholds are crossed in the page. Precompute the identities of each possible visible group,
  // not the changing minute counts or the still-active candidates outside that group.
  const quietDismissKeys: Record<string, string> = {};
  const byTime = [...quiet].sort((a, b) => time(a.quietSince) - time(b.quietSince));
  for (let i = 1; i <= byTime.length; i++) {
    const group = byTime.slice(0, i).sort((a, b) => a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0);
    quietDismissKeys[JSON.stringify(group.map(task => task.handle))] = stripNoticeKey('quiet', group);
  }
  const dismissKeys = lines.map(line => stripNoticeKey(line, [identities.get(line),
    line.kind === 'more' || line.showTasks ? taskItems : undefined]));
  return lines.length ? { lines, dismissKeys, ...(quiet.length ? { quietDismissKeys } : {}), ...(taskItems.length ? { taskItems } : {}) } : undefined;
}

/** The strip says the same thing to the person. */
export function samePmLiveStrip(a: PmLiveStrip | undefined, b: PmLiveStrip | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}
