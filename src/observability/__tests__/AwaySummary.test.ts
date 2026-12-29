import { describe, expect, it, vi } from 'vitest';
import type { ReviewSetV1 } from '../../backend/ReviewFindings';
import type { CoordinatorDisposition, DelegationEvidenceRecord } from '../../backend/TeamTools';
import { aggregateSpend } from '../../models/spend/SpendAggregate';
import type { DisplayCost, SpendEventPayload, StoredSpendEvent } from '../../models/spend/SpendTypes';
import { awayShownTaskId, listAwayTriggers, projectAway, type AwayDecision, type AwayReadModel } from '../AwaySummary';
import { limitedCoverageAreas, parseRequestCloseoutRecord, requestCloseoutRecordId, type RequestCloseoutRecordV1 } from '../RequestCloseout';
import { RunLedger, type RunDelegation, type RunRecord } from '../RunLedger';
import type { RunTurnEntry } from '../RunTurnEntries';

const minute = 60_000;
const at = (n: number) => new Date(Date.UTC(2026, 11, 26, 23, n)).toISOString();
const period = { projectId: 'project-one', from: at(0), to: at(60) };
const verified: DelegationEvidenceRecord = {
  outcome: 'verified', completionState: 'complete', changedFiles: ['src/result.ts'], hadToolActions: true,
  verification: { ran: true, passed: true }, unrecordedWrites: false, verificationPlanStatus: 'satisfied',
  verificationSensors: [{ kind: 'run-checks', status: 'passed' }],
};
const replyOnly: DelegationEvidenceRecord = {
  outcome: 'no-evidence', completionState: 'complete', changedFiles: [], hadToolActions: false,
  verification: { ran: false, passed: false }, unrecordedWrites: false,
};

function replyLedger() {
  vi.useFakeTimers({ toFake: ['Date'] });
  const ledger = new RunLedger();
  const dispatch = (handle: string, options: Partial<Parameters<RunLedger['recordDelegationDispatched']>[0]> = {}) =>
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
      instruction: handle, originCorrelationId: 'r', dispatchedAt: at(2), ...options });
  const settle = (handle: string, minute: number, fields: Partial<DelegationEvidenceRecord> = {}) => {
    vi.setSystemTime(new Date(at(minute)));
    const identity = ledger.resultIdentity('pm', handle)!;
    const evidence = { ...replyOnly, ...fields };
    ledger.recordDelegationEvidence({ handle, agentId: 'dev', outcome: evidence.outcome, evidence });
    ledger.recordResultSettlement(identity, 'ready');
    ledger.recordDeliveryDelivered(handle, 'blocking-tool', at(minute), identity);
  };
  const decide = (handle: string, disposition: CoordinatorDisposition, minute: number) => ledger.recordDisposition({
    handle, agentId: 'dev', outcome: 'no-evidence', disposition, reason: 'Fixture decision', recordedAt: at(minute),
  });
  return { ledger, dispatch, settle, decide, read: () => model({ runs: ledger.snapshot() }) };
}

function closeout(requestId: string, end: number, options: {
  terminal?: RequestCloseoutRecordV1['terminal'];
  checks?: Partial<RequestCloseoutRecordV1['observations']['checks']>;
  changed?: boolean;
  run?: RequestCloseoutRecordV1['observations']['run'];
  revision?: number;
} = {}): RequestCloseoutRecordV1 {
  const turnId = `turn-${end}`;
  const recorded: RequestCloseoutRecordV1 = {
    schemaVersion: 1, recordId: requestCloseoutRecordId(requestId, turnId), requestId, rootAgentId: 'pm',
    originTurnId: 'origin', terminalTurnId: turnId, recordedAt: at(end), revision: options.revision ?? 1,
    terminal: options.terminal ?? { kind: 'answered' }, usageUnitIds: [],
    observations: {
      changes: { coverage: 'complete', files: options.changed ? [{ path: 'result.md', operation: 'write' }] : [], omitted: 0, droppedPaths: 0 },
      checks: { coverage: 'complete', passed: 0, failed: 0, refused: 0, ...options.checks },
      approvals: { coverage: 'complete', decisions: [] }, context: { coverage: 'complete', sources: 0, estimatedTextTokens: 0 },
      routes: { coverage: 'complete', agents: [{ agentId: 'pm' }], omitted: 0 }, reasoning: { visibleItems: 0 },
      ...(options.run ? { run: options.run } : {}),
    },
    coverage: { events: 'complete', limited: [] },
  };
  recorded.coverage.limited = limitedCoverageAreas(recorded);
  return parseRequestCloseoutRecord(recorded)!;
}

const model = (fields: Partial<AwayReadModel> = {}): AwayReadModel => ({
  projectId: period.projectId, runs: [], closeouts: [], seenTriggerIds: new Set(), decisionsAtReturn: [],
  pmMessage: { state: 'clear' }, ...fields,
});

const ended = (fields: Partial<AwayReadModel> = {}): AwayReadModel => model({ closeouts: [closeout('r', 20)], ...fields });

function task(handle: string, fields: Partial<RunDelegation> = {}): RunDelegation {
  return { handle, agentId: handle, requestedAgent: handle, state: 'settled', instruction: handle,
    dispatchedAt: at(2), settledAt: at(12), evidence: verified, dispositions: [], ...fields };
}

function run(delegations: RunDelegation[], fields: Partial<RunRecord> = {}): RunRecord {
  return { schemaVersion: 11, id: 'run-1', coordinatorId: 'pm', status: 'open', correlationIds: ['r'], startedAt: at(1),
    delegations, refusedDispatches: [], permissions: [], contextReceipts: [], activity: [], droppedActivityItems: 0,
    outcomeRepairs: [], verdicts: [], contentReceipts: [], reviewObservations: [], turnOutcomes: [], droppedTurnOutcomes: 0,
    turns: [], droppedTurns: 0, ...fields };
}

const approval = (id: string, opened: number): AwayDecision => ({ id, requestId: 'r', openedAt: at(opened),
  title: 'Publish the package?', sourceId: `source-${id}`, kind: 'approval', state: 'open' });

describe('Away summary data', () => {
  it('shows an unseen end after the last interaction, preserves its ID after reload, and suppresses a seen end', () => {
    const input = ended();
    const triggers = listAwayTriggers(input);
    expect(triggers).toHaveLength(1);
    expect(projectAway(period, input)?.triggerIds).toEqual([triggers[0].id]);
    const restored = model({ closeouts: JSON.parse(JSON.stringify(input.closeouts)), seenTriggerIds: new Set([triggers[0].id]) });
    expect(listAwayTriggers(restored)).toEqual(triggers);
    expect(projectAway(period, restored)).toBeUndefined();
    expect(projectAway({ ...period, from: at(20) }, input)).toBeUndefined();
    expect(projectAway({ ...period, to: at(20) }, input)?.triggerIds).toEqual([triggers[0].id]);
    expect(projectAway({ ...period, projectId: 'other-project' }, input)).toBeUndefined();
    expect(projectAway({ ...period, from: 'bad clock' }, input)).toBeUndefined();
    expect(projectAway(period, model())).toBeUndefined();
  });

  it('lists an older open approval and an unanswered expiry by exact ID', () => {
    const older = approval('earlier', -15);
    const timed: AwayDecision = { ...approval('timed', -1), state: 'expired', expiredAt: at(3) };
    const summary = projectAway(period, model({ decisionsAtReturn: [older, timed, older] }));
    expect(summary?.waiting).toEqual([older, timed]);
    expect(summary?.triggerIds).toHaveLength(1);
    expect(summary?.nothingNeedsYou).toBe(false);
  });

  it('allows a retained waiting event to trigger the summary after the decision has been resolved', () => {
    const event = { id: 'resolved-decision', at: at(10), kind: 'waiting' } as const;
    const observedTriggers = [event, event];
    expect(projectAway(period, model({ observedTriggers })))
      .toMatchObject({ triggerIds: [event.id], waiting: [], nothingNeedsYou: true });
    expect(projectAway(period, model({ observedTriggers, seenTriggerIds: new Set([event.id]) }))).toBeUndefined();
  });

  it('withholds Nothing needs you when PM message evidence is missing or the last message is unseen', () => {
    const unseen = { state: 'unseen', id: 'm-1', requestId: 'r', at: at(7), decisionId: 'earlier' } as const;
    expect(projectAway(period, model({ pmMessage: unseen }))).toMatchObject({ pmMessage: unseen, nothingNeedsYou: false });
    expect(projectAway(period, ended({ pmMessage: { state: 'unknown' } }))?.nothingNeedsYou).toBe(false);
    expect(projectAway(period, ended())?.nothingNeedsYou).toBe(true);
    expect(projectAway(period, model({ pmMessage: unseen, decisionsAtReturn: [approval('earlier', -15)] })))
      .toMatchObject({ pmMessage: { state: 'clear' }, nothingNeedsYou: false });
    expect(projectAway(period, model({ pmMessage: unseen, decisionsAtReturn: [{ ...approval('earlier', -15), requestId: 'other' }] })))
      .toMatchObject({ pmMessage: unseen, nothingNeedsYou: false });
  });

  it('reads a settled delegation through the production ledger, including after normalization on reload', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'worker', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Bilingual guide\nInternal detail', originCorrelationId: 'r', dispatchedAt: at(2) });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(at(19)));
      ledger.recordDelegationEvidence({ handle: 'worker', agentId: 'dev', outcome: verified.outcome, evidence: verified });
    } finally {
      vi.useRealTimers();
    }
    const first = projectAway(period, model({ runs: [ledger.get(runId)!] }));
    expect(first?.finished).toMatchObject([{ sourceId: 'worker', runId, title: 'Bilingual guide', check: 'passed', at: at(19) }]);
    expect(first?.unfinished).toEqual([]);
    const restored = new RunLedger(JSON.parse(JSON.stringify(ledger.snapshot())));
    expect(projectAway(period, model({ runs: restored.snapshot() }))).toEqual(first);
  });

  it.each(['accepted', 'accepted-with-caveat', 'accepted-after-rework', 'accepted-despite-framework-no-evidence'] as const)(
    'shows a reply without tool evidence as Finished and Not checked after %s', disposition => {
      const h = replyLedger();
      try {
        h.dispatch('reply');
        h.settle('reply', 5);
        expect(projectAway(period, h.read())?.unfinished).toMatchObject([
          { sourceId: 'reply', reason: 'required-work-not-confirmed', check: 'not-checked' },
        ]);
        expect.soft(listAwayTriggers(h.read())).toMatchObject([{ kind: 'failed' }]);
        if (disposition === 'accepted-after-rework') {
          h.decide('reply', 'needs-rework', 6);
          h.ledger.beginResultRework('pm', 'reply');
          h.settle('reply', 7);
        }
        h.decide('reply', disposition, 8);
        const restored = new RunLedger(JSON.parse(JSON.stringify(h.ledger.snapshot())));
        const input = model({ runs: restored.snapshot() });
        expect(listAwayTriggers(input)).toMatchObject([{ kind: 'ended', at: at(8) }]);
        expect(projectAway(period, input)).toMatchObject({
          finished: [{ sourceId: 'reply', state: 'finished', check: 'not-checked' }], unfinished: [],
        });
      } finally {
        vi.useRealTimers();
      }
    });

  it('requires the latest decision on the standing revision and keeps required work and checks binding', () => {
    const h = replyLedger();
    try {
      h.dispatch('stale');
      h.settle('stale', 5);
      h.decide('stale', 'accepted', 6);
      h.ledger.beginResultRework('pm', 'stale');
      h.settle('stale', 7);
      h.dispatch('output', { contract: { contractId: 'c', version: 2, proposedBy: 'pm', compiledAt: at(2),
        objective: 'Write the report', expectedDeliverable: 'A report file', effects: { readFiles: [], expectedFileEffect: 'create' },
        inputs: [], outputs: [{ outputId: 'report', path: 'report.md', kind: 'file', required: true }], constraints: [], dependencies: [],
        requiredCapabilities: { version: 1, capabilities: [] }, executionStrategy: 'delegate-preferred' } });
      h.dispatch('missing-check', { verificationPlan: { sensors: ['run-checks'], noneApplies: 'report-no-applicable-sensor' } });
      const acceptedEvidence = {
        reply: {}, output: {}, 'missing-check': { verificationPlanStatus: 'not-run' },
        'failed-check': { verification: { ran: true, passed: false } }, partial: { completionState: 'partial' },
        unobserved: { completionState: 'not-observed' }, refused: { refusedEffects: 1 },
      } as const;
      for (const [handle, evidence] of Object.entries(acceptedEvidence)) {
        if (handle !== 'output' && handle !== 'missing-check') h.dispatch(handle);
        h.settle(handle, 5, evidence);
        h.decide(handle, 'accepted', 8);
      }
      for (const disposition of ['needs-human', 'needs-rework', 'rejected'] as const) {
        h.dispatch(disposition);
        h.settle(disposition, 5);
        h.decide(disposition, 'accepted', 8);
        h.decide(disposition, disposition, 9);
      }
      const summary = projectAway(period, h.read());
      expect(summary?.unfinished.map(({ sourceId, reason }) => [sourceId, reason])).toEqual(expect.arrayContaining([
        ['stale', 'required-work-not-confirmed'], ['output', 'required-work-not-confirmed'],
        ['missing-check', 'required-work-not-confirmed'], ['failed-check', 'required-check-not-passed'],
        ['partial', 'partial-result'], ['unobserved', 'result-not-observed'], ['refused', 'changes-refused'],
        ['needs-human', 'needs-human'], ['needs-rework', 'needs-rework'], ['rejected', 'rejected'],
      ]));
      expect(summary?.unfinished).toHaveLength(10);
      expect(summary?.finished).toMatchObject([{ sourceId: 'reply', check: 'not-checked' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a later acceptance on the next visit even if the earlier settlement was seen', () => {
    const h = replyLedger();
    try {
      h.dispatch('reply');
      h.settle('reply', 5);
      const first = projectAway({ ...period, to: at(10) }, h.read())!;
      expect(first.unfinished).toMatchObject([{ sourceId: 'reply', reason: 'required-work-not-confirmed' }]);
      const seenTriggerIds = new Set([...first.triggerIds, awayShownTaskId('reply', at(5))]);
      h.decide('reply', 'accepted', 15);
      const secondPeriod = { ...period, from: at(12), to: at(20) };
      const input = { ...h.read(), seenTriggerIds };
      const second = projectAway(secondPeriod, input);
      expect(second).toMatchObject({ finished: [{ sourceId: 'reply', at: at(15), check: 'not-checked' }], unfinished: [] });
      expect(second?.triggerIds).toHaveLength(1);
      expect(projectAway(secondPeriod, { ...input, seenTriggerIds: new Set([...seenTriggerIds, ...second!.triggerIds]) })).toBeUndefined();
      expect(projectAway({ ...period, from: at(21) }, input)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the final retry and never promotes a failed check or an unknown standing result to Finished', () => {
    const earlier = task('earlier', { evidence: { ...verified, outcome: 'verification-failed', verificationPlanStatus: 'failed' } });
    const retry = task('retry', { dispatchedAt: at(13), settledAt: at(25), retryOfHandle: 'earlier', retryStage: 'firm-retry' });
    const failed = task('failed', { evidence: { ...verified, verificationPlanStatus: 'failed' } });
    const unknown = task('unknown', { currentResultRevision: 2, resultHistory: [] });
    const unsupported = task('unsupported', { evidence: { ...verified, outcome: 'no-evidence', verification: { ran: false, passed: false },
      verificationPlanStatus: undefined } });
    const summary = projectAway(period, model({ runs: [run([earlier, retry, failed, unknown, unsupported])] }));
    expect(summary?.finished).toMatchObject([{ sourceId: 'retry' }]);
    expect(summary?.unfinished).toMatchObject([{ sourceId: 'failed', reason: 'required-check-not-passed', check: 'failed' },
      { sourceId: 'unknown', reason: 'required-work-not-confirmed' }, { sourceId: 'unsupported', reason: 'required-work-not-confirmed' }]);
  });

  it('bounds the first line used when a task has no named deliverable', () => {
    const instruction = 'x'.repeat(3000);
    expect(projectAway(period, model({ runs: [run([task('long', { instruction })])] }))?.finished)
      .toMatchObject([{ title: 'x'.repeat(79) + '…' }]);
  });

  it('keeps a never-started dispatch visible even when it has no delegation', () => {
    const denied = { requestedAgent: '81381427-7cee-458d-9000-7dbf80452e94', reason: 'No executor',
      taskState: 'not-started', recordedAt: at(3) } as const;
    const ledger = new RunLedger(JSON.parse(JSON.stringify([run([], { refusedDispatches: [denied] })])));
    const summary = projectAway(period, model({ runs: ledger.snapshot() }));
    expect(summary?.unfinished).toMatchObject([{ title: 'Delegated work', reason: 'not-started', check: 'not-checked' }]);
    expect(summary?.finished).toEqual([]);
  });

  it('uses one redacted task title for a matched refusal after ledger reload', () => {
    const ledger = new RunLedger();
    const requestedAgent = '81381427-7cee-458d-9000-7dbf80452e94';
    const source = { coordinatorId: 'pm', handle: 'work', originCorrelationId: 'r', requestedAgent };
    ledger.recordDelegationDispatched({ ...source, agentId: requestedAgent,
      instruction: 'Check the tally with token=fixture-private\nInternal details', dispatchedAt: at(2) });
    ledger.recordRefusedDispatch({ ...source, taskState: 'not-started', reason: 'No executor', recordedAt: at(3) });
    const restored = new RunLedger(JSON.parse(JSON.stringify(ledger.snapshot())));
    const summary = projectAway(period, model({ runs: restored.snapshot(), agentNames: new Map([[requestedAgent, 'Reviewer']]) }));
    expect(summary?.unfinished).toMatchObject([
      { sourceId: 'work', title: 'Check the tally with token=[redacted]', reason: 'not-started', check: 'not-checked' },
    ]);
    expect(summary?.finished).toEqual([]);
  });

  it('uses typed solo completion and the newest closeout revision, and never treats an answer as finished work', () => {
    const original = closeout('checked', 10, { checks: { passed: 1, verificationConfigured: true } });
    const revised = closeout('checked', 10, { revision: 2, checks: { failed: 1, verificationConfigured: true } });
    const justAnswered = closeout('answer', 15);
    const changed = closeout('write', 20, { changed: true });
    const refusedCheck = closeout('unverified', 21, { changed: true, checks: { verificationConfigured: true, refused: 1 } });
    const summary = projectAway(period, model({ closeouts: [revised, justAnswered, original, changed, refusedCheck],
      requestTitles: new Map([['write', 'Draft ready']]) }));
    expect(summary?.finished).toMatchObject([{ requestId: 'write', title: 'Draft ready', check: 'not-checked' }]);
    expect(summary?.answered).toMatchObject([{ requestId: 'answer', state: 'answered' }]);
    expect(summary?.unfinished).toMatchObject([
      { requestId: 'checked', check: 'failed', reason: 'required-check-not-passed' },
      { requestId: 'unverified', reason: 'required-check-not-passed' },
    ]);
  });

  it('shows a review under its exact producer only and requires the current recorded acceptance to say Checked by', () => {
    const standing = (handle: string, attemptId: string) => ({ ref: { handle, revision: 1 }, attemptId,
      settledEventId: `settled-${handle}`, state: 'ready' as const, delivery: 'delivered' as const });
    const artifact = { artifactId: 'a', contentAssetId: 'asset', producerAttemptId: 'dev-attempt', producerAgentId: 'dev',
      delegableByAgentIds: ['pm'], provenance: [], state: 'artifact-ready' as const };
    const producer = task('dev', { attemptId: 'dev-attempt', currentResultRevision: 1, resultHistory: [standing('dev', 'dev-attempt')],
      evidence: { ...verified, taskArtifacts: [artifact] } });
    const reviewSet: ReviewSetV1 = {
      schemaVersion: 1, reviewSetId: 'set', coverage: 'complete', text: 'retained', findings: [],
      review: { attemptId: 'review-attempt', reviewerAgentId: 'review', admission: { policyId: 'policy', code: 'not-selected' },
        dispatchedAt: at(14), closedAt: at(20) },
      result: { handle: 'review', revision: 1, completionAttemptId: 'review-attempt', settledEventId: 'settled-review' },
    };
    const reviewer = task('review', { attemptId: 'review-attempt', currentResultRevision: 1,
      resultHistory: [standing('review', 'review-attempt')], reviewSets: [reviewSet], settledAt: at(20),
      dispositions: [{ handle: 'review', agentId: 'review', disposition: 'accepted', outcome: 'verified', resultRevision: 1, recordedAt: at(21) }] });
    const observed = { schemaVersion: 1 as const, artifactId: 'a', reviewInputId: 'target', producerAttemptId: 'dev-attempt',
      reviewerAttemptId: 'review-attempt', artifactReadAt: at(15), sameReportedModel: false, sameConfiguredRouteAndModel: false,
      policyDecision: 'not-selected' as const, observedAt: at(15) };
    const project = () => projectAway(period, model({ runs: [run([producer, reviewer], { reviewObservations: [observed] })] }));
    expect(project()?.finished).toMatchObject([{ sourceId: 'dev', reviews: [{ state: 'checked', reviewerId: 'review' }] }]);
    reviewer.dispositions[0].resultRevision = 2;
    expect(project()?.finished).toMatchObject([{ sourceId: 'dev', reviews: [{ state: 'result-not-recorded' }] }]);
    reviewer.dispositions[0].resultRevision = 1;
    reviewSet.findings.push({ findingId: 'F1', classification: 'observed', citations: [] });
    expect(project()?.unfinished).toMatchObject([{ sourceId: 'dev', reason: 'review-unresolved' }]);
    expect(project()?.finished).toEqual([]);
  });

  it('unions overlapping work and counts only the non-working part of a recorded wait', () => {
    const span = (from: number, to: number, sourceId: string) => ({ from: at(from), to: at(to), sourceId });
    const summary = projectAway(period, ended({ work: [span(-5, 20, 'a'), span(10, 35, 'b'), span(46, 55, 'background')],
      waits: [{ ...span(18, 46, 'approval'), reason: 'answer' }, { ...span(40, 44, 'link'), reason: 'reconnecting' }] }));
    expect(summary?.time).toEqual({ workedMs: 44 * minute, stoodStillMs: 11 * minute, unknownMs: 5 * minute, standstills: 1,
      waits: [{ ...span(35, 46, 'approval'), reason: 'answer' }, { ...span(40, 44, 'link'), reason: 'reconnecting' }] });
  });

  it('uses ledger timing only where queue and wait facts locate the observed work', () => {
    const recorded: RunTurnEntry = { state: 'recorded', runId: 'run-1', turnId: 'good', agentId: 'pm', correlationId: 'r',
      ended: 'completed', timing: { startedAt: at(0), settledAt: at(20), approvalWaitMs: 0, durationMs: 20 * minute,
        phases: { queuedMs: 5 * minute, hostMs: 15 * minute, providerWaitMs: 0, reasoningMs: 0, respondingMs: 0, toolMs: 0,
          providerWaitCount: 0, longestProviderWaitMs: 0 } } };
    const missingEdges: RunTurnEntry = { ...recorded, turnId: 'unknown', timing: { ...recorded.timing, startedAt: at(20),
      settledAt: at(41), approvalWaitMs: minute } };
    const summary = projectAway(period, ended({ runs: [run([], { turns: [recorded, missingEdges] })] }));
    expect(summary?.time).toMatchObject({ workedMs: 15 * minute, stoodStillMs: 0, unknownMs: 45 * minute });
  });

  it('leaves the time after the last worker progress unknown, even when the worker later ends', () => {
    const observed = task('worker', { settledAt: at(20), progress: { schemaVersion: 1, correlationId: 'worker', agentId: 'worker',
      backend: 'claude', model: 'model', startedAt: at(0), settledAt: at(20), durationMs: 20 * minute,
      modelRequests: 1, toolCalls: 0, fingerprintSequence: [], droppedFingerprintCount: 0, materialProgressCount: 1,
      lastMaterialProgressAt: at(11), longestNoMaterialProgressMs: 11 * minute, outcome: 'framework-evidenced-output',
      hasFinalReply: false, terminalState: 'completed' } });
    const recorded: RunTurnEntry = { state: 'recorded', runId: 'run-1', turnId: 'worker-turn', agentId: 'worker', correlationId: 'worker',
      ended: 'completed', timing: { startedAt: at(0), settledAt: at(20), approvalWaitMs: 0, durationMs: 20 * minute,
        phases: { queuedMs: 0, hostMs: 0, providerWaitMs: 9 * minute, reasoningMs: 0, respondingMs: 11 * minute, toolMs: 0,
          providerWaitCount: 1, longestProviderWaitMs: 9 * minute } } };
    const summary = projectAway(period, model({ runs: [run([observed], { turns: [recorded] })] }));
    expect(summary?.time).toMatchObject({ workedMs: 11 * minute, stoodStillMs: 0, unknownMs: 49 * minute });
  });

  it('uses reconciled spend recorded in the period, keeps billing classes, and leaves unreported cost unpriced', () => {
    const events: StoredSpendEvent[] = [];
    const add = (eventId: string, time: number, payload: SpendEventPayload) => events.push({ segment: 'test',
      event: { schemaVersion: 1, eventId, hostEpoch: 'test', sequence: events.length + 1, recordedAt: at(time), ...payload } });
    const start = (usageUnitId: string, time: number) => add(`start:${usageUnitId}`, time, {
      kind: 'usage-unit-start', usageUnitId, requestId: 'r', agentId: 'pm', connectionId: 'route', modelId: 'model', providerAttempts: 1,
    });
    const receipt = (usageUnitId: string, time: number, displayCost: DisplayCost, coveredProgressIds?: string[], subscription?: true) =>
      add(`usage:${usageUnitId}`, time, { kind: 'usage-receipt', receipt: { schemaVersion: 1, receiptId: `usage:${usageUnitId}`,
        usageUnitId, requestId: 'r', agentId: 'pm', connectionId: 'route', modelId: 'model', providerAttempts: 1, coveredProgressIds,
        observedAt: at(time - 15), tokens: { input: 20, output: 0, basis: 'reported' }, displayCost,
        reminderValue: { basis: 'not-eligible' }, ...(subscription ? { billingRoute: 'subscription' } : {}) } });
    const billed = (nanoUsd: string): DisplayCost => ({ basis: 'billed', nanoUsd, sourceId: 'service' });
    start('unit', -5);
    add('progress:unit:1', -1, { kind: 'usage-progress', usageUnitId: 'unit', requestId: 'r', progressId: 'progress:unit:1', providerAttempt: 1,
      tokens: { input: 10, output: 0, basis: 'reported' }, displayCost: billed('40'), reminderValue: { basis: 'not-eligible' } });
    receipt('unit', 11, billed('100'), ['progress:unit:1']);
    start('zero', 1); receipt('zero', 12, { basis: 'gateway-published', nanoUsd: '0', sourceId: 'prices' });
    start('plan', 30); receipt('plan', 60, { basis: 'unavailable' }, undefined, true);
    start('outside', 62); receipt('outside', 63, billed('999'));
    const spend = aggregateSpend([...events, events[2]]);
    expect(projectAway(period, ended({ spend }))?.spend).toEqual({ partial: true, byClass: [
      { displayClass: 'billed', nanoUsd: '50' }, { displayClass: 'published', nanoUsd: '0' }, { displayClass: 'subscription-unpriced' },
    ] });
    expect(projectAway(period, ended())?.spend).toEqual({ partial: true, byClass: [] });
  });
});
