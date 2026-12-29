import { DISPLAY_CLASSES, type AggregateResult, type DisplayClass } from '../models/spend/SpendAggregate';
import { requestSummaryState, requestVerification, type RequestCloseoutRecordV1 } from './RequestCloseout';
import { finishedRequiredWork, logicalTasks, remainingReason, terminalDisposition } from './RunRemaining';
import { projectReviewLoop, type ReviewFindingView } from './ReviewLoopProjection';
import { isReviewSetV1 } from '../backend/ReviewFindings';
import { isAcceptanceDisposition } from '../backend/TeamTools';
import { redactDiagnosticText } from '../security/diagnosticRedaction';
import type { RunDelegation, RunRecord } from './RunLedger';
import type { TurnTiming } from '../session/TurnTiming';

export interface AwayPeriod { projectId: string; from: string; to: string }

export interface AwayTrigger {
  id: string;
  at: string;
  kind: 'ended' | 'failed' | 'waiting';
  presentation?: { kind: 'run' | 'task' | 'turn' | 'approval'; id: string };
}

/** Facts read by the host at return. IDs are display references; only the original owner can answer a decision. */
export type AwayDecision = { id: string; requestId: string; openedAt: string; title: string; sourceId: string } & (
  | { kind: 'approval'; state: 'open' }
  | { kind: 'approval'; state: 'expired'; expiredAt: string }
  | { kind: 'review' | 'access'; state: 'open' }
);

export type AwayPmMessage = { state: 'clear' | 'unknown' } | {
  state: 'unseen'; id: string; requestId: string; at: string; decisionId?: string;
};

export type AwaySpan = { from: string; to: string; sourceId: string };
export type AwayWait = AwaySpan & { reason: 'answer' | 'access' | 'reconnecting' | 'dependency' };

/** One project's normalized host records. Other projects must be read and projected separately. */
export interface AwayReadModel {
  projectId: string;
  runs: readonly RunRecord[];
  closeouts: readonly RequestCloseoutRecordV1[];
  requestTitles?: ReadonlyMap<string, string>;
  agentNames?: ReadonlyMap<string, string>;
  seenTriggerIds: ReadonlySet<string>;
  /** Retained host events whose source is separate from the ledger and current decision list. */
  observedTriggers?: readonly AwayTrigger[];
  decisionsAtReturn: readonly AwayDecision[];
  pmMessage: AwayPmMessage;
  /** Explicit observations cover live phases, background tools and waits whose exact edges are known. */
  work?: readonly AwaySpan[];
  /** Open background work has no confirmed end, but rules out a confirmed standstill. */
  uncertainWork?: readonly AwaySpan[];
  waits?: readonly AwayWait[];
  spend?: AggregateResult;
}

type AwayReview = { state: 'checked' | 'result-not-recorded'; reviewerId: string; sourceId: string };
type AwayWorkReason = NonNullable<ReturnType<typeof remainingReason>> | ReturnType<typeof requestSummaryState>
  | 'required-work-not-confirmed' | 'required-check-not-passed' | 'review-unresolved' | 'not-started' | 'policy-refused' | 'partial-job';

export interface AwayWorkRow {
  id: string;
  sourceId: string;
  runId?: string;
  requestId?: string;
  title: string;
  at: string;
  state: 'finished' | 'unfinished' | 'answered';
  check: 'passed' | 'failed' | 'not-checked';
  reason?: AwayWorkReason;
  reviews: AwayReview[];
}

export interface AwaySummaryV1 {
  version: 1;
  period: AwayPeriod;
  triggerIds: string[];
  waiting: AwayDecision[];
  pmMessage: AwayPmMessage;
  nothingNeedsYou: boolean;
  finished: AwayWorkRow[];
  unfinished: AwayWorkRow[];
  answered?: AwayWorkRow[];
  time: { workedMs: number; stoodStillMs: number; unknownMs: number; standstills: number; waits: AwayWait[] };
  spend: { byClass: { displayClass: DisplayClass; nanoUsd?: string }[]; partial: boolean };
}

type Bounds = { from: number; to: number };
type RunReviews = ReturnType<typeof reviewsForRun>;
const key = (...parts: Array<string | number>): string => JSON.stringify(parts);
export const awayPmMessageTriggerId = (messageId: string): string => key('pm-message', messageId);
export const awayShownTurnId = (turnId: string): string => key('shown-turn', turnId);
export const awayShownRunId = (runId: string): string => key('shown-run', runId);
export const awayShownTaskId = (handle: string, at: string): string => key('shown-task', handle, Date.parse(at));
const expiryId = (id: string): string => key('expiry', id);
const stamp = (value: number): string => new Date(value).toISOString();
const inPeriod = (at: string, period: Bounds): boolean => {
  const ms = Date.parse(at);
  return ms > period.from && ms <= period.to;
};

function taskEnd(task: RunDelegation): string | undefined {
  return task.interruption?.detectedAt ?? task.cancelledAt
    ?? (task.currentResultRevision !== undefined ? task.resultSettledAt?.[String(task.currentResultRevision)] : undefined)
    ?? task.settledAt;
}

/** Stable event identities for the host to acknowledge only after a qualifying presentation. */
export function listAwayTriggers(model: AwayReadModel): AwayTrigger[] {
  const period = { from: -Infinity, to: Infinity };
  return awayTriggers(model, period, readReviews(model, period));
}

function readReviews(model: AwayReadModel, period: Bounds): Map<RunRecord, RunReviews> {
  return new Map(model.runs.filter(run => run.reviewObservations.length).map(run => [run, reviewsForRun(run, period)]));
}

function awayTriggers(model: AwayReadModel, period: Bounds, reviews: ReadonlyMap<RunRecord, RunReviews>): AwayTrigger[] {
  const events = new Map<string, AwayTrigger>();
  const add = (id: string, at: string | undefined, kind: AwayTrigger['kind'], presentation?: AwayTrigger['presentation']) => {
    if (at && Number.isFinite(Date.parse(at))) events.set(id, { id, at, kind, ...(presentation ? { presentation } : {}) });
  };
  for (const event of model.observedTriggers ?? []) add(event.id, event.at, event.kind, event.presentation);
  for (const run of model.runs) {
    if (run.status === 'closed') add(key('job', run.id), run.endedAt, 'ended', { kind: 'run', id: run.id });
    for (const task of run.delegations) {
      if (task.state === 'active') continue;
      const end = taskEnd(task);
      const { reason, acceptedAt } = taskOutcome(task, end, reviews.get(run)?.get(task.handle)?.unresolved === true, period.to);
      if (acceptedAt) {
        // Seeing the settlement while it was unfinished does not acknowledge a later acceptance.
        add(acceptedTaskTriggerId(run, task), acceptedAt, 'ended');
        continue;
      }
      // The ledger synthesizes revision one for a legacy settled attempt when it is restored.
      add(key('task', run.id, task.handle, task.currentResultRevision ?? 1), end,
        reason ? 'failed' : 'ended', { kind: 'task', id: task.handle });
    }
    for (const dispatch of run.refusedDispatches) {
      if (dispatch.taskState !== 'needs-access') {
        add(refusalId(run, dispatch), dispatch.recordedAt, 'failed');
      }
    }
  }
  for (const record of latestCloseouts(model.closeouts)) {
    if (!record.observations.run || record.terminal.kind === 'failed' || record.terminal.kind === 'stopped') {
      const failed = record.terminal.kind === 'failed' || record.terminal.kind === 'stopped' || record.terminal.kind === 'host-deadline';
      add(key('turn', record.recordId), record.timing?.settledAt ?? record.recordedAt, failed ? 'failed' : 'ended',
        { kind: 'turn', id: record.terminalTurnId });
    }
  }
  for (const decision of model.decisionsAtReturn) {
    if (decision.state === 'expired') add(expiryId(decision.id), decision.expiredAt, 'waiting');
    else add(key('decision', decision.id), decision.openedAt, 'waiting', decision.kind === 'approval'
      ? { kind: 'approval', id: decision.sourceId } : undefined);
  }
  if (model.pmMessage.state === 'unseen') add(awayPmMessageTriggerId(model.pmMessage.id), model.pmMessage.at, 'waiting',
    { kind: 'turn', id: model.pmMessage.id });
  return [...events.values()].sort(byTime);
}

/** Pure projection. The caller freezes the period and seen IDs before refreshing the returning view. */
export function projectAway(period: AwayPeriod, model: AwayReadModel): AwaySummaryV1 | undefined {
  const bounds = { from: Date.parse(period.from), to: Date.parse(period.to) };
  if (period.projectId !== model.projectId || !Number.isFinite(bounds.to - bounds.from) || bounds.to <= bounds.from) return;
  const reviews = readReviews(model, bounds);
  const triggerIds = awayTriggers(model, bounds, reviews).filter(event => inPeriod(event.at, bounds) && !seenTrigger(event, model.seenTriggerIds))
    .map(event => event.id);
  if (!triggerIds.length) return;

  const waiting = [...new Map(model.decisionsAtReturn.filter(decision => Date.parse(decision.openedAt) <= bounds.to
    && (decision.state !== 'expired' || (inPeriod(decision.expiredAt, bounds)
      && !model.seenTriggerIds.has(expiryId(decision.id))))).map(decision => [decision.id, decision])).values()];
  waiting.sort((left, right) => Date.parse(left.openedAt) - Date.parse(right.openedAt) || left.id.localeCompare(right.id));
  const message = model.pmMessage;
  const pmMessage = message.state === 'unseen' && message.decisionId
    && waiting.some(decision => decision.id === message.decisionId && decision.requestId === message.requestId)
    ? { state: 'clear' as const } : message;
  const rows = workRows(model, bounds, reviews);
  const answered = rows.filter(row => row.state === 'answered');
  return {
    version: 1, period: { ...period }, triggerIds, waiting, pmMessage,
    nothingNeedsYou: waiting.length === 0 && pmMessage.state === 'clear',
    finished: rows.filter(row => row.state === 'finished'), unfinished: rows.filter(row => row.state === 'unfinished'),
    ...(answered.length ? { answered } : {}),
    time: timeInPeriod(model, bounds), spend: spendInPeriod(model.spend, bounds),
  };
}

function seenTrigger(event: AwayTrigger, seen: ReadonlySet<string>): boolean {
  if (seen.has(event.id)) return true;
  const witness = event.presentation;
  if (witness?.kind === 'turn') return seen.has(awayShownTurnId(witness.id));
  if (witness?.kind === 'run') return seen.has(awayShownRunId(witness.id));
  return witness?.kind === 'task' && seen.has(awayShownTaskId(witness.id, event.at));
}

function byTime(left: { at: string; id: string }, right: { at: string; id: string }): number {
  return Date.parse(left.at) - Date.parse(right.at) || left.id.localeCompare(right.id);
}

function latestCloseouts(records: readonly RequestCloseoutRecordV1[]): RequestCloseoutRecordV1[] {
  const byId = new Map<string, RequestCloseoutRecordV1>();
  for (const record of records) {
    if ((byId.get(record.recordId)?.revision ?? 0) < record.revision) byId.set(record.recordId, record);
  }
  return [...byId.values()];
}

function refusalId(run: RunRecord, dispatch: RunRecord['refusedDispatches'][number]): string {
  return key('refusal', run.id, dispatch.handle ?? dispatch.requestedAgent, dispatch.recordedAt, dispatch.taskState ?? '');
}

function titleLine(value: string | undefined, fallback: string): string {
  const line = value?.trim().split(/\r?\n/, 1)[0].trim() || fallback;
  // Use the same compact label width as Job outcome.
  const chars = [...line.slice(0, 161)];
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : line;
}

function workRows(model: AwayReadModel, period: Bounds, reviews: ReadonlyMap<RunRecord, RunReviews>): AwayWorkRow[] {
  const rows: AwayWorkRow[] = [];
  for (const run of model.runs) {
    const startIndex = rows.length;
    const runReviews = reviews.get(run);
    const refusals = run.refusedDispatches.filter(dispatch => dispatch.taskState !== 'needs-access'
      && inPeriod(dispatch.recordedAt, period));
    const refusedHandles = new Set(refusals.map(dispatch => dispatch.handle));
    const represented = new Set<string>();
    for (const { final, attempts } of logicalTasks(run).tasks) {
      if (isReview(final) || terminalDisposition(final) === 'superseded') continue;
      const review = runReviews?.get(final.handle);
      if (!review && !attempts.some(task => taskInPeriod(task, period))) continue;
      const end = taskEnd(final);
      const { reason, acceptedAt } = taskOutcome(final, end, review?.unresolved === true, period.to);
      const shown = acceptedAt ? acceptedTaskTriggerId(run, final) : end && awayShownTaskId(final.handle, end);
      if (!review?.at && shown && model.seenTriggerIds.has(shown)) continue;
      // A refusal of the final attempt owns that row. Earlier attempts are part of the same logical task.
      for (const attempt of attempts) {
        if (attempt !== final || !refusedHandles.has(final.handle)) represented.add(attempt.handle);
      }
      if (refusedHandles.has(final.handle)) continue;
      const at = acceptedAt && (!review?.at || Date.parse(acceptedAt) > Date.parse(review.at))
        ? acceptedAt : review?.at ?? end ?? final.dispatchedAt;
      rows.push({ id: key('work', run.id, attempts[0].handle), sourceId: final.handle, runId: run.id, at,
        title: titleLine(final.contract?.expectedDeliverable || final.instruction, 'Delegated work'),
        state: reason ? 'unfinished' : 'finished', check: taskCheck(final), ...(reason ? { reason } : {}),
        reviews: review?.rows ?? [] });
    }
    const tasksByHandle = new Map(run.delegations.map(task => [task.handle, task]));
    for (const dispatch of refusals) {
      if (dispatch.handle && represented.has(dispatch.handle)) continue;
      if (dispatch.handle) represented.add(dispatch.handle);
      const task = dispatch.handle ? tasksByHandle.get(dispatch.handle) : undefined;
      const agentId = task?.agentId ?? dispatch.requestedAgent;
      const name = model.agentNames?.get(agentId)?.trim();
      const label = task?.contract?.expectedDeliverable?.trim() || task?.instruction.trim() || (name !== agentId ? name : undefined);
      rows.push({ id: refusalId(run, dispatch), sourceId: dispatch.handle ?? run.id, runId: run.id, at: dispatch.recordedAt,
        title: titleLine(label && redactDiagnosticText(label), 'Delegated work'), state: 'unfinished', check: 'not-checked',
        reason: dispatch.taskState === 'policy-refused' ? 'policy-refused' : 'not-started', reviews: [] });
    }
    if (run.status === 'closed' && run.endedAt && inPeriod(run.endedAt, period) && run.closeoutCompletionState === 'partial'
      && !model.seenTriggerIds.has(awayShownRunId(run.id))
      && rows.slice(startIndex).every(row => row.state === 'finished')) {
      rows.push({ id: key('unfinished-job', run.id), sourceId: run.id, runId: run.id, at: run.endedAt,
        title: titleLine(run.objective, 'Team work'), state: 'unfinished', check: 'not-checked', reason: 'partial-job', reviews: [] });
    }
  }
  const solo = new Map<string, RequestCloseoutRecordV1>();
  const closeouts = latestCloseouts(model.closeouts);
  // A request with a coordinated run is represented by its work, not a second row for the PM reply.
  const coordinated = new Set(closeouts.filter(record => record.observations.run).map(record => record.requestId));
  for (const record of closeouts) {
    if (coordinated.has(record.requestId) || model.seenTriggerIds.has(awayShownTurnId(record.terminalTurnId))) continue;
    const at = record.timing?.settledAt ?? record.recordedAt;
    if (!inPeriod(at, period)) continue;
    const previous = solo.get(record.requestId);
    if (!previous || Date.parse(at) > Date.parse(previous.timing?.settledAt ?? previous.recordedAt)) solo.set(record.requestId, record);
  }
  for (const record of solo.values()) rows.push(soloRow(record, model.requestTitles?.get(record.requestId)));
  return rows.sort(byTime);
}

function taskInPeriod(task: RunDelegation, period: Bounds): boolean {
  const end = taskEnd(task);
  return !!end && inPeriod(end, period) || inPeriod(task.dispatchedAt, period)
    || task.state === 'active' && Date.parse(task.dispatchedAt) <= period.to
    || task.dispositions.some(disposition => inPeriod(disposition.recordedAt, period));
}

function taskCheck(task: RunDelegation): AwayWorkRow['check'] {
  const evidence = task.evidence;
  if (!evidence) return 'not-checked';
  if (evidence.outcome === 'verification-failed' || evidence.verificationPlanStatus === 'failed'
    || evidence.verificationSensors?.some(sensor => sensor.status === 'failed')
    || (evidence.verification.ran && !evidence.verification.passed)) return 'failed';
  const sensed = evidence.verificationPlanStatus === 'satisfied' && evidence.verificationSensors?.some(sensor => sensor.status === 'passed');
  return sensed || (evidence.verification.ran && evidence.verification.passed) ? 'passed' : 'not-checked';
}

function currentResultDecision(task: RunDelegation, settledAt: string, through: number) {
  const decision = task.dispositions.at(-1);
  if (decision?.resultRevision !== undefined && decision.resultRevision === task.currentResultRevision
    && Date.parse(decision.recordedAt) >= Date.parse(settledAt) && Date.parse(decision.recordedAt) <= through) return decision;
}

function taskOutcome(task: RunDelegation, settledAt: string | undefined, unresolvedReview: boolean, through: number) {
  const decision = settledAt && task.evidence?.outcome === 'no-evidence' ? currentResultDecision(task, settledAt, through) : undefined;
  const accepted = decision !== undefined && isAcceptanceDisposition(decision.disposition);
  const reason = taskReason(task, unresolvedReview, accepted);
  return { reason, acceptedAt: accepted && !reason ? decision.recordedAt : undefined };
}

function acceptedTaskTriggerId(run: RunRecord, task: RunDelegation): string {
  return key('task-accepted', run.id, task.handle, task.currentResultRevision!);
}

function taskReason(task: RunDelegation, unresolvedReview: boolean, accepted: boolean): AwayWorkReason | undefined {
  const remaining = remainingReason(task);
  if (remaining) return remaining;
  if (unresolvedReview) return 'review-unresolved';
  if (taskCheck(task) === 'failed') return 'required-check-not-passed';
  const standing = task.resultHistory?.find(result => result.ref.revision === task.currentResultRevision);
  if ((task.currentResultRevision !== undefined && (!standing || standing.conflict || standing.ref.handle !== task.handle))
    || task.evidence?.completionState !== 'complete' || (task.evidence.outcome === 'no-evidence' && !accepted)
    || !finishedRequiredWork(task)) return 'required-work-not-confirmed';
  if (task.verificationPlan?.sensors.length && (task.evidence.verificationPlanStatus === undefined
    || (accepted && task.evidence.verificationPlanStatus !== 'satisfied'))) return 'required-check-not-passed';
  return undefined;
}

function soloRow(record: RequestCloseoutRecordV1, title?: string): AwayWorkRow {
  const state = requestSummaryState(record);
  const verification = requestVerification(record);
  const lastCheck = record.observations.checks.lastCompletionCheck;
  const check = verification === 'checks-failed' || lastCheck?.kind === 'failed' ? 'failed'
    : verification === 'verified' ? 'passed' : 'not-checked';
  const required = record.observations.checks.verificationConfigured || lastCheck?.kind === 'outcome-unknown';
  const reason = check === 'failed' || (required && check !== 'passed') ? 'required-check-not-passed'
    : state !== 'completed' && state !== 'answered' ? state : undefined;
  return { id: key('request', record.requestId), sourceId: record.recordId, requestId: record.requestId,
    at: record.timing?.settledAt ?? record.recordedAt, title: titleLine(title, 'Request'),
    state: reason ? 'unfinished' : state === 'answered' ? 'answered' : 'finished',
    check, ...(reason ? { reason } : {}), reviews: [] };
}

function isReview(task: RunDelegation): boolean {
  return !!(task.contract?.review || task.evidence?.reviewEvidence || task.reviewSets?.length);
}

function findingOpen(finding: ReviewFindingView): boolean {
  return !!finding.gap || !!finding.changedLaterBy || (finding.state !== 'closed-by-recheck'
    && finding.state !== 'resolved-file-unchanged' && finding.state !== 'not-adopted');
}

/** Match only recorded upstream artifact reads and their result revisions. File-name resemblance proves nothing. */
function reviewsForRun(run: RunRecord, period: Bounds) {
  const byProducer = new Map<string, { rows: AwayReview[]; at?: string; unresolved: boolean }>();
  if (!run.reviewObservations.length) return byProducer;
  const loop = projectReviewLoop([run]);
  const byAttempt = new Map(run.delegations.filter(task => task.attemptId).map(task => [task.attemptId, task]));
  for (const observation of run.reviewObservations) {
    const producer = byAttempt.get(observation.producerAttemptId);
    const reviewer = byAttempt.get(observation.reviewerAttemptId);
    if (!producer || !reviewer || producer.agentId === reviewer.agentId || !isReview(reviewer)) continue;
    const reviewAt = taskEnd(reviewer);
    if (!reviewAt || Date.parse(reviewAt) > period.to) continue;
    if (!taskInPeriod(producer, period) && !inPeriod(reviewAt, period)) continue;

    const set = reviewer.reviewSets?.find(entry => isReviewSetV1(entry) && entry.review.attemptId === observation.reviewerAttemptId
      && entry.result.revision === reviewer.currentResultRevision);
    const reviewResult = reviewer.resultHistory?.find(result => result.ref.revision === reviewer.currentResultRevision);
    const usable = set && isReviewSetV1(set) && reviewResult?.state === 'ready' && !reviewResult.conflict && !set.conflict
      && set.result.handle === reviewer.handle && set.result.completionAttemptId === reviewResult.attemptId
      && set.result.settledEventId === reviewResult.settledEventId && !set.review.targetChangedAtSettlement;
    const findings = usable ? loop.findings.filter(finding => finding.reviewSetId === set.reviewSetId) : [];
    const unresolved = findings.some(findingOpen);
    const producerResult = producer.resultHistory?.find(result => result.ref.revision === producer.currentResultRevision);
    const reviewedStandingArtifact = producerResult?.attemptId === observation.producerAttemptId
      && !producerResult.conflict && producer.evidence?.taskArtifacts?.some(artifact => artifact.artifactId === observation.artifactId
        && artifact.producerAttemptId === observation.producerAttemptId);
    const decision = currentResultDecision(reviewer, reviewAt, period.to);
    const accepted = decision?.disposition === 'accepted' || decision?.disposition === 'accepted-after-rework';
    const entry = byProducer.get(producer.handle) ?? { rows: [], unresolved: false };
    const at = accepted ? decision.recordedAt : reviewAt;
    if (inPeriod(at, period) && (!entry.at || Date.parse(entry.at) < Date.parse(at))) entry.at = at;
    entry.unresolved ||= unresolved;
    const checked = usable && accepted && reviewedStandingArtifact && finishedRequiredWork(reviewer) && !unresolved
      && !loop.notLinked.some(gap => gap.handle === reviewer.handle);
    entry.rows.push({ state: checked ? 'checked' : 'result-not-recorded', reviewerId: reviewer.agentId, sourceId: reviewer.handle });
    byProducer.set(producer.handle, entry);
  }
  return byProducer;
}

function clip(span: Bounds, period: Bounds): Bounds | undefined {
  const from = Math.max(span.from, period.from);
  const to = Math.min(span.to, period.to);
  return to > from ? { from, to } : undefined;
}

function union(spans: Bounds[]): Bounds[] {
  const result: Bounds[] = [];
  for (const span of spans.sort((a, b) => a.from - b.from || a.to - b.to)) {
    const previous = result.at(-1);
    if (previous && span.from <= previous.to) previous.to = Math.max(previous.to, span.to);
    else result.push({ ...span });
  }
  return result;
}

function duration(spans: Bounds[]): number {
  return spans.reduce((sum, span) => sum + span.to - span.from, 0);
}

function subtract(span: Bounds, work: readonly Bounds[]): Bounds[] {
  const gaps: Bounds[] = [];
  let cursor = span.from;
  for (const part of work) {
    if (part.to <= cursor) continue;
    if (part.from >= span.to) break;
    if (part.from > cursor) gaps.push({ from: cursor, to: part.from });
    cursor = Math.max(cursor, part.to);
  }
  if (cursor < span.to) gaps.push({ from: cursor, to: span.to });
  return gaps;
}

function timeInPeriod(model: AwayReadModel, period: Bounds): AwaySummaryV1['time'] {
  const work: Bounds[] = [];
  const addWork = (span: Bounds) => {
    const bounded = clip(span, period);
    if (bounded) work.push(bounded);
  };
  const addTurn = (timing: TurnTiming, confirmedTo?: string) => {
    const from = Date.parse(timing.startedAt);
    const to = Date.parse(timing.settledAt);
    // Totals for waits do not locate their edges. Use only whole spans with recorded queue time and no unplaced wait.
    const queue = timing.phases?.queuedMs;
    if (queue === undefined || queue < 0 || timing.approvalWaitMs !== 0 || to - from !== timing.durationMs) return;
    addWork({ from: from + queue, to: confirmedTo === undefined ? to : Math.min(to, Date.parse(confirmedTo)) });
  };
  const turnIds = new Set<string>();
  for (const run of model.runs) {
    const workers = new Map(run.delegations.map(task => [task.handle, task]));
    for (const turn of run.turns) {
      turnIds.add(turn.turnId); // A conflicting ledger entry must not become a fallback timing claim.
      if (turn.state !== 'recorded' || turn.ended !== 'completed') continue;
      const worker = workers.get(turn.correlationId)?.progress;
      const observed = worker?.settledAt === turn.timing.settledAt ? worker.lastMaterialProgressAt : undefined;
      addTurn(turn.timing, observed);
    }
  }
  for (const record of latestCloseouts(model.closeouts)) {
    if (record.timing && record.terminal.kind === 'answered' && !turnIds.has(record.terminalTurnId)) addTurn(record.timing);
  }
  for (const observed of model.work ?? []) addWork({ from: Date.parse(observed.from), to: Date.parse(observed.to) });
  const working = union(work);
  const possibleWork = union([...working, ...(model.uncertainWork ?? []).flatMap(span => {
    const bounded = clip({ from: Date.parse(span.from), to: Date.parse(span.to) }, period);
    return bounded ? [bounded] : [];
  })]);
  const gaps: Bounds[] = [];
  const waits: AwayWait[] = [];
  for (const wait of model.waits ?? []) {
    const bounded = clip({ from: Date.parse(wait.from), to: Date.parse(wait.to) }, period);
    if (!bounded) continue;
    for (const gap of subtract(bounded, possibleWork)) {
      gaps.push(gap);
      waits.push({ from: stamp(gap.from), to: stamp(gap.to), reason: wait.reason, sourceId: wait.sourceId });
    }
  }
  waits.sort((a, b) => a.from.localeCompare(b.from) || a.sourceId.localeCompare(b.sourceId));
  const blocked = union(gaps);
  const workedMs = duration(working);
  const stoodStillMs = duration(blocked);
  return { workedMs, stoodStillMs, unknownMs: period.to - period.from - workedMs - stoodStillMs, standstills: blocked.length, waits };
}

function spendInPeriod(spend: AggregateResult | undefined, period: Bounds): AwaySummaryV1['spend'] {
  const byClass: AwaySummaryV1['spend']['byClass'] = [];
  if (!spend) return { byClass, partial: true };
  const amounts = new Map<DisplayClass, bigint | undefined>();
  let partial = spend.unattributedGaps > 0 || spend.quarantined.size > 0
    || !spend.firstRecordedAt || Date.parse(spend.firstRecordedAt) > period.from;
  for (const contribution of spend.contributions) {
    if (!inPeriod(contribution.recordedAt, period)) continue;
    if (spend.quarantined.has(contribution.usageUnitId)) continue;
    const basis = contribution.displayClass;
    if (contribution.unattributed || contribution.displayNano === undefined) partial = true;
    if (!amounts.has(basis)) amounts.set(basis, contribution.displayNano);
    else {
      const prior = amounts.get(basis);
      amounts.set(basis, prior === undefined || contribution.displayNano === undefined ? undefined : prior + contribution.displayNano);
    }
  }
  for (const unit of spend.units.values()) {
    if (unit.state !== 'settled' && Date.parse(unit.firstRecordedAt) <= period.to) partial = true;
  }
  for (const displayClass of DISPLAY_CLASSES) {
    if (!amounts.has(displayClass)) continue;
    const amount = amounts.get(displayClass);
    byClass.push({ displayClass, ...(amount !== undefined ? { nanoUsd: amount.toString() } : {}) });
  }
  return { byClass, partial: partial || byClass.length === 0 };
}
