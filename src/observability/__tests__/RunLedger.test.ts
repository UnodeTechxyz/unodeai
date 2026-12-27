import { describe, expect, it } from 'vitest';
import { DelegationCancellationEvent, DelegationEvidenceRecord } from '../../backend/TeamTools';
import { Message } from '../../types';
import { createTurnContextManifest } from '../../session/TurnContextManifest';
import {
  acceptedWorkCountForPeriod,
  acceptedWorkCountForRun,
  latestRunVerdict,
  RunLedger,
  RUN_ACTIVITY_RETAINED_LIMIT,
  RUN_SCHEMA_VERSIONS,
  RUN_SUMMARY_DERIVED,
  RUN_SUMMARY_DIRECT_FIELDS,
  type StoredRunRecord,
} from '../RunLedger';
import { TurnOutcomeAccumulator, type TurnOutcomeReceiptV1 } from '../../session/turnOutcomeReceipt';
import { deriveRunMechanicalAccounting, renderRunEvidencePack, renderWorkerTaskProgressReport } from '../RunEvidencePack';
import { buildPortableRunEvidence } from '../PortableRunEvidence';
import { compileTaskContract, type EffectiveTaskContract } from '../../backend/TaskContract';
import * as nodePath from 'path';
import * as os from 'os';
import { finishedRequiredWork } from '../RunRemaining';
import { attemptCard } from '../AttemptOutcomePresentation';

const evidence: DelegationEvidenceRecord = {
  outcome: 'verified',
  completionState: 'complete',
  changedFiles: ['src/feature.ts'],
  hadToolActions: true,
  verification: { ran: true, passed: true, command: 'npm test --token=not-for-export' },
  unrecordedWrites: false,
};

it('detaches imported temporary scope and builds a durable view with the same retained activity and closeout', () => {
  const seed = new RunLedger();
  seed.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'stored', requestedAgent: 'dev',
    agentId: 'dev', instruction: 'Synthetic task', dispatchedAt: '2026-12-20T00:00:00Z' });
  const saved = seed.snapshot();
  const run = saved[0];
  run.status = 'closed';
  run.closeoutBasis = 'stopped-work-resolved';
  run.delegations[0].temporaryScope = { readGrants: 1, readwriteGrants: 0 };
  const live = new RunLedger(saved);
  run.delegations[0].temporaryScope.readGrants = 2;
  expect(live.get(run.id)).toMatchObject({
    closeoutBasis: 'stopped-work-resolved', delegations: [{ temporaryScope: { readGrants: 1 } }],
  });

  const retained = live.snapshot();
  const changed = structuredClone(retained);
  changed[0].activity.push({ ...changed[0].activity[0], content: 'A changed activity entry.' });
  const expected = new RunLedger();
  expected.snapshotForPersistence(retained);
  expected.snapshotForPersistence(changed);
  expect(live.snapshotForRunConsolidation([retained, changed], {})).toEqual(expected.snapshot());
  expect(live.snapshot()).toEqual(retained);
});

const phaseAProgress = {
  schemaVersion: 1 as const,
  correlationId: 'h-progress',
  agentId: 'dev',
  backend: 'claude' as const,
  model: 'claude-sonnet',
  startedAt: '2026-08-09T12:01:00.000Z',
  settledAt: '2026-08-09T12:07:00.000Z',
  durationMs: 360_000,
  modelRequests: 2,
  toolCalls: 4,
  inputTokens: 1234,
  fingerprintSequence: ['read_file:0123456789abcdef'],
  droppedFingerprintCount: 0,
  materialProgressCount: 1,
  lastMaterialProgressAt: '2026-08-09T12:02:00.000Z',
  longestNoMaterialProgressMs: 300_000,
  outcome: 'framework-evidenced-output' as const,
  hasFinalReply: true,
  terminalState: 'completed' as const,
};

function message(from: string, to: string, type: Message['type'], instruction = '', correlationId?: string): Message {
  return {
    id: `${from}-${to}-${type}-${Math.random()}`,
    ...(correlationId ? { correlationId } : {}),
    from,
    to,
    type,
    priority: 'normal',
    payload: { instruction },
    timestamp: '2026-08-09T12:00:00.000Z',
  };
}

describe('RunLedger', () => {
  describe('attempt card for a coordinator decision', () => {
    function decidedResult(
      disposition: 'needs-rework' | 'rejected' | 'deferred' | 'needs-human' | 'accepted',
      facts: Partial<DelegationEvidenceRecord> = {},
      contract?: EffectiveTaskContract,
    ) {
      const ledger = new RunLedger();
      const handle = 'decided-result';
      ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
        instruction: 'Return the requested result.', contract });
      const recorded = { ...evidence, changedFiles: [], ...facts };
      ledger.recordDelegationEvidence({ handle, agentId: 'dev', outcome: recorded.outcome, evidence: recorded });
      ledger.recordResultSettlement(ledger.resultIdentity('pm', handle)!, 'ready');
      ledger.recordDisposition({ handle, agentId: 'dev', outcome: recorded.outcome, disposition,
        recordedAt: '2026-12-25T09:00:00Z' });
      const live = ledger.delegationAttempt('pm', handle)!;
      const restored = new RunLedger(ledger.snapshot()).delegationAttempt('pm', handle)!;
      return [live, restored];
    }

    it.each(['needs-rework', 'rejected', 'deferred', 'needs-human'] as const)(
      'shows a returned result with %s before and after reload', disposition => {
        for (const attempt of decidedResult(disposition)) {
          expect(finishedRequiredWork(attempt)).toBe(false);
          expect(attemptCard({ attempt, role: 'Dev', status: 'done' })).toMatchObject({
            title: 'Result returned', lines: ['Dev returned a result.'],
          });
        }
      });

    it('keeps a missing required output a failure after the coordinator asks for changes', () => {
      const { contract } = compileTaskContract({
        version: 2, objective: 'Write a summary.', effects: { read_files: [], expected_file_effect: 'create' }, inputs: [],
        outputs: [{ output_id: 'summary', path: 'summary.txt', kind: 'file', required: true }],
        required_capabilities: { version: 1, capabilities: ['write'] }, execution_strategy: 'delegate-required',
      }, 'pm');
      expect(contract).toBeDefined();
      for (const attempt of decidedResult('needs-rework', {}, contract)) {
        expect(attemptCard({ attempt, role: 'Dev', status: 'done' })).toMatchObject({
          title: 'Task failed', lines: ['Dev stopped before delivering the remaining work.'],
          files: [{ text: 'Still needed · summary.txt' }],
        });
      }
    });

    it.each(['failed', 'not-run'] as const)(
      'keeps a declared check with status %s a failure after the coordinator asks for changes', verificationPlanStatus => {
        for (const attempt of decidedResult('needs-rework', { verificationPlanStatus })) {
          expect(attemptCard({ attempt, role: 'Dev', status: 'done' })).toMatchObject({
            title: 'Task failed', lines: ['Dev stopped before delivering the remaining work.'],
          });
        }
      });

    it.each([
      { completionState: 'partial' },
      { completionState: 'not-observed' },
      { refusedEffects: 1 },
      { outcome: 'timed-out' },
    ] as const)('keeps incomplete work with %j a failure after a decision', facts => {
      for (const attempt of decidedResult('deferred', facts)) {
        expect(attemptCard({ attempt, role: 'Dev', status: 'done' })).toMatchObject({
          title: 'Task failed', lines: ['Dev stopped before delivering the remaining work.'],
        });
      }
    });

    it('keeps the failure and save message when recovery data could not be saved', () => {
      for (const attempt of decidedResult('rejected')) {
        expect(attemptCard({ attempt, role: 'Dev', status: 'done', save: 'failed' })).toMatchObject({
          title: 'Task failed', lines: ['The result could not be saved for recovery.'],
        });
      }
    });

    it('keeps a returned result failed when every tool call was refused', () => {
      const ledger = new RunLedger();
      const handle = 'all-refused';
      const attemptId = 'attempt-all-refused';
      const turnId = 'refused-turn';
      const runId = ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
        attemptId, instruction: 'Return the requested result.' });
      const tools = new TurnOutcomeAccumulator();
      tools.use('call-1');
      tools.result('call-1', { status: 'refused', observedBy: 'host', reason: 'consent' });
      const turnOutcome = tools.finish({ turnId, runId, correlationId: handle, agentId: 'dev',
        recordedAt: '2026-12-25T09:00:00Z', delivery: { kind: 'error' } });
      ledger.observeMessage({ ...message('dev', 'pm', 'system.error', 'Tool refused', handle),
        payload: { metadata: { delegationAttemptId: attemptId, turnId, turnOutcome } } });
      ledger.recordDelegationEvidence({ handle, agentId: 'dev', outcome: evidence.outcome,
        evidence: { ...evidence, changedFiles: [] } });
      ledger.recordResultSettlement(ledger.resultIdentity('pm', handle)!, 'ready');
      ledger.recordDisposition({ handle, agentId: 'dev', outcome: evidence.outcome,
        disposition: 'deferred', recordedAt: '2026-12-25T09:00:00Z' });
      const attempt = ledger.delegationAttempt('pm', handle)!;
      expect(attempt.outcomePresentationV1).toMatchObject({ execution: 'not-executed', reasonCode: 'refused' });
      expect(attemptCard({ attempt, role: 'Dev', status: 'done' })).toMatchObject({
        title: 'Task failed', lines: ['Dev stopped before delivering the remaining work.'],
      });
    });

    it('keeps an accepted result completed', () => {
      for (const attempt of decidedResult('accepted')) {
        expect(finishedRequiredWork(attempt)).toBe(true);
        expect(attemptCard({ attempt, role: 'Dev', status: 'done' })).toMatchObject({
          title: 'Task completed', lines: ['Dev delivered the requested result.'],
        });
      }
    });
  });

  it('returns detached narrow delivery facts for closed, replaced and foreign handles', () => {
    const time = '2026-12-25T09:00:00.000Z';
    const foreign = { hostInstanceId: 'foreign', epoch: 'old', heartbeatAt: time };
    const source = new RunLedger([], { host: foreign });
    source.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'work', requestedAgent: 'dev',
      agentId: 'dev', instruction: 'Make the synthetic change', dispatchedAt: time });
    const first = source.resultIdentity('pm', 'work')!;
    source.recordResultSettlement(first, 'ready');
    source.beginResultRework('pm', 'work');
    const persisted = source.snapshot();
    persisted[0].status = 'closed';
    const ledger = new RunLedger(persisted, { host: { ...foreign, hostInstanceId: 'local' } });
    const expected = ledger.snapshot()[0].delegations[0];
    const ownership = ledger.delegationOwnership('pm', 'work')!;
    expect(ownership.owner).toEqual(expected.owner);
    expect(ownership.owner?.hostInstanceId).toBe('foreign');
    ownership.owner!.hostInstanceId = 'changed by caller';
    expect(ledger.delegationOwnership('pm', 'work')?.owner?.hostInstanceId).toBe('foreign');
    expect(ledger.delegationOwnership('someone else', 'work')).toBeUndefined();
    expect(ledger.coordinatorOfDelegation('work')).toBe('pm');
    const refs = ledger.delegationRunRefs();
    expect(refs).toEqual([{ coordinatorId: 'pm', handle: 'work' }]);
    refs[0].handle = 'changed by caller';
    expect(ledger.delegationRunRefs()[0].handle).toBe('work');
    const replaced = ledger.resultDeliveryFacts('work', first.ref.revision, 'pm')!;
    expect(replaced).toMatchObject({ agentId: 'dev', reservedRevision: 2,
      result: { attemptId: first.attemptId, settledEventId: first.settledEventId } });
    replaced.result!.attemptId = 'changed by caller';
    expect(ledger.resultDeliveryFacts('work', first.ref.revision)?.result?.attemptId).toBe(first.attemptId);
    expect(ledger.resultDeliveryFacts('work', first.ref.revision, 'someone else')).toBeUndefined();
    expect(ledger.resultDeliveryFacts('missing', first.ref.revision)).toBeUndefined();
  });

  it('retains a joined outcome only for the exact result settlement and ignores a later replay', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'd1-attempt', agentId: 'dev',
      requestedAgent: 'dev', attemptId: 'attempt-d1', instruction: 'Synthetic work' });
    const identity = ledger.resultIdentity('pm', 'd1-attempt')!;
    const terminal = (turnId: string, attemptId: string, unknown: boolean, to = 'pm') => {
      const tools = new TurnOutcomeAccumulator();
      tools.use('call-1');
      if (unknown) tools.unjoinedHostDecision();
      tools.result('call-1', unknown
        ? { status: 'failed', observedBy: 'host', failureKind: 'outcome_unknown' }
        : { status: 'success', observedBy: 'host' });
      const turnOutcome = tools.finish({ turnId, runId, correlationId: 'd1-attempt', agentId: 'dev',
        recordedAt: '2026-12-20T00:00:00.000Z', delivery: { kind: 'error' } });
      ledger.observeMessage({ ...message('dev', to, 'system.error', 'fixture', 'd1-attempt'),
        payload: { metadata: { delegationAttemptId: attemptId, turnId, turnOutcome } } });
    };
    terminal('old', 'attempt-previous', true);
    terminal('unmatched', 'attempt-d1', true, '*');
    terminal('first-joined', 'attempt-d1', false);
    expect(ledger.inspectTaskStatus('pm', ['d1-attempt'])[0].executionOutcome).not.toBe('unknown');
    terminal('exact', 'attempt-d1', true);
    terminal('later-confirmed', 'attempt-d1', false);
    expect(ledger.inspectTaskStatus('pm', ['d1-attempt'])[0].executionOutcome).toBe('unknown');
    expect(ledger.resumePredecessor('pm', 'd1-attempt')?.executionUnknown).toBe(true);
    ledger.recordResultSettlement(identity, 'failed');
    terminal('replayed', 'attempt-d1', false);
    ledger.recordResultSettlement(identity, 'ready');
    const stored = ledger.snapshot();
    expect(ledger.liveDelegationInstruction('pm', 'd1-attempt')).toBe('Synthetic work');
    expect(new RunLedger(stored).liveDelegationInstruction('pm', 'd1-attempt')).toBeUndefined();
    const expected = { schemaVersion: 1, settledEventId: identity.settledEventId, execution: 'unknown',
      reasonCode: 'unconfirmed-tool', proofKind: 'incomplete-host-observation' };
    expect(stored[0].delegations[0].outcomePresentationV1).toEqual(expected);
    expect(new RunLedger(stored).snapshot()[0].delegations[0]).toMatchObject({ state: 'settled', outcomePresentationV1: expected });
    const textDelivery = structuredClone(stored[0].delegations[0]);
    textDelivery.resultHistory![0].state = 'ready';
    textDelivery.evidence = { ...evidence, changedFiles: [] };
    const card = attemptCard({ attempt: textDelivery, role: 'Dev', status: 'done' });
    expect(card.title).toBe('Task completed');
    expect(card.evidence).toContain('Tool outcome unknown. Check the affected files before repeating the command.');
    stored[0].delegations[0].outcomePresentationV1!.settledEventId = 'other-settlement';
    expect(new RunLedger(stored).snapshot()[0].delegations[0].outcomePresentationV1).toBeUndefined();
  });
  // F7-20: the run a coordinator's turn thread belongs to, as one stable key for its delegation card.
  it('names a run by its origin thread, also from a woken turn that runs on the run id', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Build it.', originCorrelationId: 'origin-a',
    });
    expect(ledger.runPresentationKeyForCorrelation('pm', 'origin-a')).toBe('origin-a');
    expect(ledger.runPresentationKeyForCorrelation('pm', runId!)).toBe('origin-a');
    expect(ledger.runPresentationKeyForCorrelation('other-pm', 'origin-a')).toBeUndefined();
    expect(ledger.runPresentationKeyForCorrelation('pm', 'unknown-thread')).toBeUndefined();
  });

  it('keeps the auditable task contract internally and exports a context gap without prose or source identity', () => {
    const parsed = compileTaskContract({
      version: 1,
      objective: 'SECRET-CONTRACT-OBJECTIVE',
      expected_deliverable: 'SECRET-CONTRACT-DELIVERABLE',
      effects: { read_files: ['docs/private-source.md'], expected_file_effect: 'none' },
      inputs: [{
        input_id: 'owner_source', kind: 'workspacePath', purpose: 'SECRET-INPUT-PURPOSE', required: true,
        provenance: { kind: 'workspace', source_refs: ['SECRET-SOURCE-REF'] },
        freshness: 'current', path: 'docs/private-source.md',
      }],
      constraints: [{ text: 'SECRET-CONSTRAINT-TEXT', basis_refs: ['owner_source'] }],
      coordinator_brief: { text: 'SECRET-COORDINATOR-BRIEF', basis_refs: ['owner_source'] },
      dependencies: [],
      required_capabilities: { version: 1, capabilities: ['read'] },
      execution_strategy: 'delegate-required',
    }, 'pm');
    expect(parsed.contract).toBeDefined();
    const contract = parsed.contract!;
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'gap-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Use the declared source.', contract, attemptId: 'attempt-private-123',
      originCorrelationId: 'root-gap',
    });
    ledger.recordDelegationEvidence({
      handle: 'gap-handle', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: {
        outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true,
        verification: { ran: false, passed: false }, unrecordedWrites: false,
        contextGaps: [{
          attemptId: 'attempt-private-123', contractId: contract.contractId, inputId: 'owner_source',
          reason: 'unreadable', purpose: 'SECRET-INPUT-PURPOSE', reportedAt: '2026-08-25T12:00:00.000Z',
        }],
        inputGrants: [{
          attemptId: 'attempt-private-123', agentId: 'dev', inputId: 'owner_source', kind: 'workspacePath',
          sourceRef: 'docs/private-source.md', suppliedAt: '2026-08-25T11:59:00.000Z',
          reachableAt: '2026-08-25T11:59:30.000Z',
        }],
      },
    });

    // Restart normalization keeps the internal audit record, including what the human reviewer needs.
    const [run] = new RunLedger(ledger.snapshot()).snapshot();
    expect(run.delegations[0]).toMatchObject({
      attemptId: 'attempt-private-123',
      contract: { objective: 'SECRET-CONTRACT-OBJECTIVE', coordinatorBrief: { text: 'SECRET-COORDINATOR-BRIEF', basisRefs: ['owner_source'] } },
      evidence: { contextGaps: [{ inputId: 'owner_source', reason: 'unreadable', purpose: 'SECRET-INPUT-PURPOSE' }] },
    });
    const internalPack = renderRunEvidencePack(run);
    expect(internalPack).toContain('SECRET-CONTRACT-OBJECTIVE');
    expect(internalPack).toContain('Task state **context-gap**');
    expect(internalPack).toContain('SECRET-INPUT-PURPOSE');
    expect(internalPack).not.toContain('SECRET-COORDINATOR-BRIEF');
    expect(internalPack).toContain('supplied **yes**; reachable **yes**; read receipt **not-observed**');
    for (const reason of ['missing', 'expired', 'outside-task-scope'] as const) {
      const projected = structuredClone(run);
      projected.delegations[0].evidence!.contextGaps![0].reason = reason;
      const rendered = renderRunEvidencePack(projected);
      expect(rendered).toContain(`reason **${reason}**`);
      expect(rendered).not.toContain('Unreadable');
      expect(rendered).not.toContain('host observed a read failure');
    }

    const portable = buildPortableRunEvidence(run);
    expect(portable.delegations[0].taskStates).toEqual([{ kind: 'context-gap', input: 'input-1', reason: 'unreadable' }]);
    expect(portable.delegations[0].inputReceipts).toEqual([{ input: 'input-1', supplied: true, reachable: true, readReceipt: 'not-observed' }]);
    const exported = JSON.stringify(portable);
    expect(exported).not.toContain('SECRET-');
    expect(exported).not.toContain('docs/private-source.md');
    expect(exported).not.toContain('owner_source');
    expect(exported).not.toContain('attempt-private-123');
    expect(portable.omitted.excluded.map((entry) => entry.field)).toEqual(expect.arrayContaining([
      'contract.objective', 'contract.expectedDeliverable', 'contract.input.purpose',
      'contract.constraint.text', 'contract.sourceIdentifiers', 'taskAttempt.id',
    ]));
  });

  it('retains a dispatch timeout as a distinct verdict on an attempt that then ended', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'timeout-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Inspect the supplied source.', originCorrelationId: 'root-timeout',
    });
    ledger.recordDelegationEvidence({
      handle: 'timeout-handle', agentId: 'dev', outcome: 'timed-out', evidence: {
        outcome: 'timed-out', changedFiles: [], hadToolActions: false,
        verification: { ran: false, passed: false }, unrecordedWrites: false,
      },
    });

    const [run] = ledger.snapshot();
    expect(run.delegations[0]).toMatchObject({ state: 'settled', evidence: { outcome: 'timed-out' } });
    expect(renderRunEvidencePack(run)).toContain('**timed-out**');
  });

  /*
   * v0.9.97 L0 (DESIGN_v0997 review resolution, section 6): "等待超时不是执行已终止" - a wait timeout is not the end of
   * the attempt. Recorded as a settlement, it made the later cancellation, the host-restart reconciliation and the
   * worker-loss record all skip a still-running attempt.
   */
  describe('a wait timeout that leaves the attempt running (v0.9.97)', () => {
    const timeoutEvidence = {
      outcome: 'timed-out' as const, changedFiles: [], hadToolActions: false,
      verification: { ran: false, passed: false }, unrecordedWrites: false, completionState: 'not-observed' as const,
    };
    function timedOut(handle: string): RunLedger {
      const ledger = new RunLedger();
      ledger.recordDelegationDispatched({
        coordinatorId: 'pm', handle, requestedAgent: 'developer', agentId: 'dev',
        instruction: 'Draft it.', originCorrelationId: `root-${handle}`,
      });
      ledger.recordDelegationEvidence({ handle, agentId: 'dev', outcome: 'timed-out', evidence: timeoutEvidence, executionEnded: false });
      return ledger;
    }
    const disposition = (handle: string) => ({
      handle, agentId: 'dev', disposition: 'deferred' as const, reason: 'Later.', recordedAt: '2026-10-19T04:56:00.000Z', outcome: 'timed-out' as const,
    });

    it('keeps the attempt active with its timeout verdict, so the cancellation that follows is recorded', () => {
      const ledger = timedOut('t1');
      expect(ledger.snapshot()[0].delegations[0]).toMatchObject({ state: 'active', evidence: { outcome: 'timed-out' } });
      expect(ledger.inspectTaskStatus('pm', ['t1'])[0]).toMatchObject({ lifecycle: 'timed-out', recordedState: 'active' });
      ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 't1', agentId: 'dev', reason: 'User stop.', cancelledAt: '2026-10-19T04:27:57.850Z' });
      expect(ledger.snapshot()[0].delegations[0]).toMatchObject({ state: 'cancelled', evidence: { outcome: 'timed-out' } });
    });

    it('lets a host restart and a worker loss end a timed-out attempt that was still running', () => {
      const restarted = timedOut('t2');
      expect(restarted.reconcileRestoredActiveDelegations('2026-10-19T05:00:00.000Z')).toHaveLength(1);
      const lost = timedOut('t3');
      expect(lost.recordWorkerInterrupted('dev', 'worker-lost', '2026-10-19T05:00:00.000Z')).toHaveLength(1);
    });

    it('takes a decision on an attempt cancelled after its timeout, never on one still active or cancelled before any result', () => {
      const running = timedOut('t4');
      running.recordDisposition(disposition('t4'));
      expect(running.snapshot()[0].delegations[0].dispositions).toEqual([]);

      running.recordDelegationCancelled({ coordinatorId: 'pm', handle: 't4', agentId: 'dev', reason: 'User stop.', cancelledAt: '2026-10-19T04:27:57.850Z' });
      running.recordDisposition(disposition('t4'));
      expect(running.snapshot()[0].delegations[0]).toMatchObject({
        state: 'cancelled', evidence: { outcome: 'timed-out' }, dispositions: [expect.objectContaining({ disposition: 'deferred' })],
      });

      const early = new RunLedger();
      early.recordDelegationDispatched({
        coordinatorId: 'pm', handle: 't5', requestedAgent: 'developer', agentId: 'dev', instruction: 'Draft it.', originCorrelationId: 'root-t5',
      });
      early.recordDelegationCancelled({ coordinatorId: 'pm', handle: 't5', agentId: 'dev', reason: 'User stop.', cancelledAt: '2026-10-19T04:27:57.850Z' });
      early.recordDisposition(disposition('t5'));
      expect(early.snapshot()[0].delegations[0].dispositions).toEqual([]);
    });
  });

  it('closes a correlated run as partial only after every delegation is terminal and projects that fact', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'partial-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Inspect it.', originCorrelationId: 'partial-root',
    });
    const partialWhileActive = message('pm', 'unode', 'task.partial', 'Interim report.', 'partial-root');
    partialWhileActive.payload.metadata = { completionState: 'partial', unfinishedActivity: 'Finish the table.' };
    ledger.observeMessage(partialWhileActive);
    expect(ledger.snapshot()[0]).toMatchObject({ status: 'open' });
    expect(ledger.snapshot()[0].closeoutCompletionState).toBeUndefined();
    expect(ledger.snapshot()[0].activity.at(-1)?.type).toBe('task.partial');

    ledger.recordDelegationEvidence({
      handle: 'partial-handle', agentId: 'dev', outcome: 'verified', evidence: {
        ...evidence, completionState: 'complete',
      },
    });
    ledger.observeMessage(partialWhileActive);

    const [run] = ledger.snapshot();
    expect(run).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial', endedAt: partialWhileActive.timestamp });
    expect(ledger.list()[0]).toMatchObject({ closeoutCompletionState: 'partial' });
    expect(renderRunEvidencePack(run)).toContain('Status: **PARTIAL**');
    const portable = buildPortableRunEvidence(run);
    expect(portable).toMatchObject({ version: 'portable-run-evidence/5', closeoutCompletionState: 'partial' });
  });

  // The Owner, 2026-10-04: exported evidence that states its times in UTC must say that they are UTC.
  it('says in the evidence pack and in the progress report that their timestamps are UTC', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'utc-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Inspect it.', originCorrelationId: 'utc-root', dispatchedAt: '2026-10-04T08:00:00.000Z',
    });
    ledger.recordDelegationEvidence({ handle: 'utc-handle', agentId: 'dev', outcome: 'verified', evidence });
    ledger.observeMessage({ ...message('pm', 'user', 'task.complete', 'Complete.', 'utc-root'), timestamp: '2026-10-04T08:05:00.000Z' });
    const pack = renderRunEvidencePack(ledger.get(runId)!, '2026-10-04T09:00:00.000Z');
    const statement = 'Timestamps in this document are UTC (Coordinated Universal Time), in ISO 8601 form with a trailing `Z`. They are not local times.';
    expect(pack).toContain(statement);
    // The statement stands before the first timestamp of the document.
    expect(pack.indexOf(statement)).toBeLessThan(pack.indexOf('2026-10-04T'));
    expect(pack).toContain('- Started (UTC): 2026-10-04T08:00:00.000Z');
    expect(pack).toContain('(closed 2026-10-04T08:05:00.000Z, UTC)');
    expect(pack).toContain('- Exported (UTC): 2026-10-04T09:00:00.000Z');

    const progress = renderWorkerTaskProgressReport(ledger.snapshot(), '2026-10-04T09:00:00.000Z');
    expect(progress).toContain('- Exported (UTC): 2026-10-04T09:00:00.000Z');
    expect(progress).toContain(statement);
  });

  it('records complete for the existing correlated closeout path', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'complete-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Inspect it.', originCorrelationId: 'complete-root',
    });
    ledger.recordDelegationEvidence({ handle: 'complete-handle', agentId: 'dev', outcome: 'verified', evidence });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Complete.', 'complete-root'));
    expect(ledger.snapshot()[0]).toMatchObject({ status: 'closed', closeoutCompletionState: 'complete' });
  });

  it('forces a correlated complete closeout to partial when any delegation was interrupted', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'interrupted-closeout', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Deliver the release note.', originCorrelationId: 'interrupted-closeout-root',
      dispatchedAt: '2026-09-11T12:00:00.000Z',
    });
    ledger.reconcileRestoredActiveDelegations('2026-09-11T12:01:00.000Z');

    ledger.observeMessage(message(
      'pm', 'user', 'task.complete', 'Everything is complete.', 'interrupted-closeout-root',
    ));

    const run = ledger.get(runId)!;
    expect(run).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial' });
    expect(renderRunEvidencePack(run)).toContain('Interrupted delegation handles: `interrupted-closeout`.');
    expect(renderRunEvidencePack(run)).toContain('Status: **PARTIAL**');

    // v0.9.100: an interrupted task stays partial when a replacement finished it. The unfinished-task rule passes
    // over a superseded task, so this rule alone keeps the run from reading complete.
    const replaced = new RunLedger();
    const replacedRun = replaced.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'interrupted-original', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Deliver the release note.', originCorrelationId: 'replaced-root', dispatchedAt: '2026-09-11T12:00:00.000Z',
    });
    replaced.reconcileRestoredActiveDelegations('2026-09-11T12:01:00.000Z');
    replaced.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'interrupted-replacement', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Deliver the release note.', originCorrelationId: 'replaced-root', dispatchedAt: '2026-09-11T12:02:00.000Z',
      replacesHandle: 'interrupted-original', replacementReason: 'Worker continuity was lost.',
    });
    replaced.recordDelegationEvidence({ handle: 'interrupted-replacement', agentId: 'dev', outcome: 'verified', evidence });
    replaced.recordDisposition({ handle: 'interrupted-replacement', agentId: 'dev', outcome: 'verified', disposition: 'accepted', recordedAt: '2026-09-11T12:03:00.000Z' });
    replaced.observeMessage(message('pm', 'user', 'task.complete', 'Everything is complete.', 'replaced-root'));
    expect(replaced.get(replacedRun)).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial' });
  });

  it('keeps host-derived read-receipt gaps in evidence, status, and the ledger without a disposition', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'unread-inputs', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Inspect the declared source.', originCorrelationId: 'root-unread',
    });
    ledger.recordDelegationEvidence({
      handle: 'unread-inputs', agentId: 'dev', outcome: 'required-input-read-not-observed', evidence: {
        outcome: 'required-input-read-not-observed', completionState: 'complete', changedFiles: [], hadToolActions: true,
        verification: { ran: false, passed: false }, unrecordedWrites: false,
        requiredInputCount: 3, requiredInputReadNotObservedCount: 3,
      },
    });

    const [run] = ledger.snapshot();
    expect(run.delegations[0].dispositions).toEqual([]);
    expect(run.delegations[0].evidence).toMatchObject({ requiredInputCount: 3, requiredInputReadNotObservedCount: 3 });
    expect(renderRunEvidencePack(run)).toContain('Required input receipts: declared **3**; read receipt not observed **3**');
    expect(ledger.inspectTaskStatus('pm', ['unread-inputs'])[0]).toMatchObject({
      evidenceOutcome: 'required-input-read-not-observed', requiredInputCount: 3, requiredInputReadNotObservedCount: 3,
    });
  });

  it('keeps tool-check timings on the exact task attempt for its coordinator and worker', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-check', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Inspect progress.', originCorrelationId: 'root-check', attemptId: 'attempt-fixture',
    });
    const check = { correlation: 'a7e0098423ab', toolClass: 'hosted', ingressMs: 0, bodyReadyMs: 200, ackMs: 300,
      terminal: 'closed-awaiting-reply', heartbeatSlipMs: 800, hookStage: 'heartbeat-lost' } as const;
    ledger.recordToolCheck('dev', 'h-check', 'attempt-other', check);
    expect(ledger.inspectTaskStatus('pm', ['h-check'])[0].toolChecks).toBeUndefined();
    ledger.recordToolCheck('dev', 'h-check', 'attempt-fixture', { ...check, command: 'private' } as typeof check);
    ledger.recordToolCheck('dev', 'h-check', 'attempt-fixture', check);
    expect(ledger.snapshot()[0].delegations[0].toolChecks).toMatchObject([check]);
    expect(ledger.inspectTaskStatus('pm', ['h-check'])[0].toolChecks).toMatchObject([check]);
    expect(ledger.inspectAssignedToolChecks('dev', ['h-check'])).toMatchObject([{ handle: 'h-check', toolChecks: [check] }]);
    expect(ledger.inspectAssignedToolChecks('other', ['h-check'])).toEqual([]);
    expect(JSON.stringify(ledger.snapshot()[0].delegations[0].toolChecks)).not.toContain('private');
  });

  it('attaches a Phase A progress receipt that arrived before synchronous dispatch bookkeeping and exports its distribution', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationProgress({ handle: 'h-progress', agentId: 'dev', progress: phaseAProgress });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-progress', requestedAgent: 'developer', agentId: 'dev', instruction: 'Inspect progress.',
      originCorrelationId: 'root-progress',
    });

    const [run] = ledger.snapshot();
    expect(run.delegations[0].progress).toMatchObject({ modelRequests: 2, longestNoMaterialProgressMs: 300_000 });
    expect(renderRunEvidencePack(run)).toContain('longest no-material-progress gap: **5m**');
    const report = renderWorkerTaskProgressReport([run]);
    expect(report).toContain('Tasks ≥ 5m (n=1)');
    expect(report).toContain('Separation assessment: **insufficient-data**');
    expect(report).toContain('| framework-evidenced-output | 1 |');
    expect(report).toContain('| no-framework-evidence | 0 |');
    expect(report).toContain('Separation needs at least **n=8** in each cohort.');
    expect(report).not.toContain('| mean |');
  });

  it('keeps one run-scoped, mechanical account through its final coordinator closeout', () => {
    const ledger = new RunLedger();
    const root = message('user', 'pm', 'ask.question', 'Implement the report with api_key=should-not-appear.');
    ledger.observeMessage(root);
    ledger.recordRefusedDispatch({ coordinatorId: 'pm', requestedAgent: 'missing', reason: 'No teammate named missing.', originCorrelationId: root.id });
    ledger.recordContextManifest('pm', createTurnContextManifest([
      {
        kind: 'repository-instruction', label: 'AGENTS.md', location: 'AGENTS.md', text: 'Use focused tests.', reason: 'repository instruction',
      },
      {
        kind: 'shared-memory', label: 'Shared team memory', location: '.unode/memory/notes.md',
        text: 'PRIVATE-MEMORY-NOTE-BODY', reason: 'same selected snapshot',
        memoryTrustCounts: { untrusted: 2, humanAttested: 1 },
      },
    ]), root.id);
    // SessionManager emits this synchronously while MessageBus delivers task.assign, before TeamTools
    // returns and records the dispatch receipt.
    ledger.recordTaskScopeApplied('h-1', { folderAccess: [{ path: 'src', permission: 'readwrite' }] }, '2026-08-09T12:01:01.000Z');
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'developer', agentId: 'dev', instruction: 'Implement src/feature.ts',
      scope: { folderAccess: [{ path: 'src', permission: 'readwrite' }] }, dispatchedAt: '2026-08-09T12:01:00.000Z', originCorrelationId: root.id,
      scopeMode: 'per-turn-requested',
      routing: {
        taskClassification: 'implementation', requiredCapabilities: ['read', 'write'],
        compatibilityFilters: ['target-resolved', 'task-scope-per-turn-checked'], selectionReason: 'pinned by exact id',
      },
      route: {
        routeId: 'custom:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        connectionKind: 'openai-compatible',
        executionDomain: 'https://private-gateway.corp.example/v1',
        privacyDomain: {
          id: 'unresolved-user-selected:https://private-gateway.corp.example/v1|model-a',
          status: 'unresolved-user-selected',
        },
      },
    });
    ledger.recordContextManifest('dev', createTurnContextManifest([{
      kind: 'user-request', label: 'Current task', location: 'delegation', text: 'Implement src/feature.ts', reason: 'delegated instruction',
    }]), 'h-1');
    ledger.recordFileChange({
      agentId: 'dev', correlationId: 'h-1', path: 'src/feature.ts', before: 'old source', after: 'new source',
    });
    ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'dev', outcome: 'verified', evidence });
    ledger.recordDisposition({
      handle: 'h-1', agentId: 'dev', outcome: 'verified', disposition: 'accepted', recordedAt: '2026-08-09T12:02:00.000Z',
    });
    ledger.recordPermission({
      agentId: 'dev', kind: 'command-approval', decision: 'allowed', correlationId: 'h-1', approverId: 'local:machine-1',
    });
    ledger.recordPermission({ agentId: 'dev', kind: 'mcp-grant', decision: 'allowed', correlationId: 'h-1' });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Complete.', root.id));

    const [run] = ledger.snapshot();
    expect(run.status).toBe('closed');
    expect(run.objective).toContain('api_key=[redacted]');
    expect(run.refusedDispatches).toHaveLength(1);
    expect(run.delegations[0]).toMatchObject({
      handle: 'h-1', state: 'settled', scopeMode: 'per-turn-enforced',
      temporaryScope: { readGrants: 0, readwriteGrants: 1, appliedAt: '2026-08-09T12:01:01.000Z' },
    });
    expect(run.delegations[0].evidence?.outcome).toBe('verified');
    expect(run.delegations[0].route?.executionDomain).toBe('https://private-gateway.corp.example/v1');
    expect(run.delegations[0].diffDigest).toMatchObject({ algorithm: 'sha256', files: [{ path: 'src/feature.ts' }] });
    expect(run.delegations[0].dispositions.map((entry) => entry.disposition)).toEqual(['accepted']);
    expect(run.permissions).toEqual([
      expect.objectContaining({ kind: 'command-approval', decision: 'allowed', approverId: 'local:machine-1' }),
      expect.objectContaining({ kind: 'mcp-grant', decision: 'allowed' }),
    ]);
    expect(run.permissions[1]).not.toHaveProperty('approverId');
    expect(run.contextReceipts.map((receipt) => receipt.agentId)).toEqual(['pm', 'dev']);
    const pack = renderRunEvidencePack(run);
    expect(pack).not.toContain('not-for-export');
    expect(pack).toContain('private-gateway.corp.example');
    expect(pack).toContain('by `local:machine-1`');
    expect(pack).toContain('no contemporaneous human approver recorded');
    expect(pack).toContain('Routing receipt: implementation');
    expect(pack).toContain('selected rows: 2 untrusted, 1 human-attested');
    expect(pack).not.toContain('PRIVATE-MEMORY-NOTE-BODY');
  });

  it('keeps only a bounded PDF receipt in the internal evidence pack', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'pdf-handle', requestedAgent: 'researcher', agentId: 'researcher', instruction: 'Read the document.',
      originCorrelationId: 'pdf-root',
    });
    ledger.recordContentReceipt({
      agentId: 'researcher', correlationId: 'pdf-handle', assetId: 'content-7', contentClass: 'pdf', action: 'read',
      extractionAttempted: true, extractionSucceeded: true, pages: { start: 1, end: 5, total: 42, extracted: 5 },
      truncated: false, ocrRequired: true,
      sourceUrl: 'https://private.example.test/a.pdf?secret=not-for-pack',
      extractedText: 'PDF-TEXT-NOT-FOR-PACK',
    } as Parameters<RunLedger['recordContentReceipt']>[0]);

    const [run] = ledger.snapshot();
    const pack = renderRunEvidencePack(run);
    expect(pack).toContain('## Bounded content consultation receipts');
    expect(pack).toContain('`content-7` | pdf | read | extraction succeeded; pages 1-5 of 42 (5 extracted)');
    expect(pack).toContain('OCR required: yes');
    expect(pack).not.toContain('private.example.test');
    expect(pack).not.toContain('PDF-TEXT-NOT-FOR-PACK');
  });

  it('records local-scope access without retaining a path, query, or file content, including in portable evidence', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'local-scope-handle', requestedAgent: 'researcher', agentId: 'researcher', instruction: 'Inspect sibling source.',
      originCorrelationId: 'local-scope-root',
    });
    ledger.recordContentReceipt({
      agentId: 'researcher', correlationId: 'local-scope-handle', contentClass: 'local-scope', action: 'tree-scan',
      rootId: 'local-scope-1', count: 17,
      path: 'C:\\Users\\alice', query: 'SECRET-LOCAL-SCOPE-QUERY', content: 'SECRET-LOCAL-SCOPE-CONTENT',
    } as Parameters<RunLedger['recordContentReceipt']>[0]);

    const [run] = ledger.snapshot();
    const internal = renderRunEvidencePack(run);
    const portable = buildPortableRunEvidence(run);
    expect(internal).toContain('local-scope-1 | local scope | tree-scan | 17 items');
    expect(internal).not.toContain('C:\\Users\\alice');
    expect(internal).not.toContain('SECRET-LOCAL-SCOPE-');
    expect(portable.content).toEqual([{
      ordinal: 'local-scope-1', contentClass: 'local-scope', action: 'tree-scan', count: 17,
    }]);
    expect(JSON.stringify(portable)).not.toContain('SECRET-LOCAL-SCOPE-');
    expect(JSON.stringify(portable)).not.toContain('C:\\Users\\alice');
  });

  it('keeps image routing evidence bounded to action, processing class and consent outcome', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'image-handle', requestedAgent: 'researcher', agentId: 'researcher', instruction: 'Inspect image.',
      originCorrelationId: 'image-root',
    });
    ledger.recordContentReceipt({
      agentId: 'researcher', correlationId: 'image-handle', assetId: 'content-8', contentClass: 'image', action: 'sent',
      processingClass: 'remote-vision', consentOutcome: 'approved',
      sourceUrl: 'https://private.example.test/image.png?secret=not-for-pack',
      bytes: 'RAW-IMAGE-BYTES-MUST-NOT-REACH-EVIDENCE', providerPayload: 'MODEL-PAYLOAD-MUST-NOT-REACH-EVIDENCE',
    } as Parameters<RunLedger['recordContentReceipt']>[0]);

    const [run] = ledger.snapshot();
    const internal = renderRunEvidencePack(run);
    const portable = buildPortableRunEvidence(run);
    expect(internal).toContain('`content-8` | image | sent | remote-vision; media consent: approved.');
    expect(internal).not.toContain('private.example.test');
    expect(internal).not.toContain('RAW-IMAGE-BYTES-MUST-NOT-REACH-EVIDENCE');
    expect(portable.content).toEqual([{
      ordinal: 'content-1', contentClass: 'image', action: 'sent', processingClass: 'remote-vision', consentOutcome: 'approved',
    }]);
    expect(JSON.stringify(portable)).not.toContain('MODEL-PAYLOAD-MUST-NOT-REACH-EVIDENCE');
  });

  it('records only own-conversation range facts, never transcript text or search terms', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'conversation-handle', requestedAgent: 'researcher', agentId: 'researcher', instruction: 'Recover an earlier decision.',
      originCorrelationId: 'conversation-root',
    });
    ledger.recordContentReceipt({
      agentId: 'researcher', correlationId: 'conversation-handle', contentClass: 'conversation', action: 'read',
      entries: { start: 4, end: 5, total: 19, returned: 2 },
      query: 'SECRET-CONVERSATION-QUERY', transcript: 'SECRET-CONVERSATION-TEXT',
    } as Parameters<RunLedger['recordContentReceipt']>[0]);

    const [run] = ledger.snapshot();
    const internal = renderRunEvidencePack(run);
    const portable = buildPortableRunEvidence(run);
    expect(internal).toContain('own conversation | read | entries 4-5 of 19 (2 returned)');
    expect(internal).not.toContain('SECRET-CONVERSATION-');
    expect(portable.content).toEqual([{
      ordinal: 'own-conversation', contentClass: 'conversation', action: 'read',
      entries: { start: 4, end: 5, total: 19, returned: 2 },
    }]);
    expect(JSON.stringify(portable)).not.toContain('SECRET-CONVERSATION-');
  });

  it('retains only an explicit valid fixed scope fallback across restoration and evidence rendering', () => {
    const ledger = new RunLedger();
    const contract = compileTaskContract({
      version: 1, objective: 'Review', expected_deliverable: 'Report',
      effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'docs', permission: 'read' }] } },
      inputs: [], constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] },
      execution_strategy: 'delegate-required',
    }, 'pm').contract!;
    const scope = { folderAccess: [{ path: 'docs', permission: 'read' as const }] };
    ledger.recordTaskScopeApplied('fixed-request', scope);
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'fixed-request', requestedAgent: 'writer', agentId: 'writer', instruction: 'Review',
      scopeMode: 'fixed-session-permissions', requestedScopeNotEnforced: true, contract,
      routing: { taskClassification: 'general', requiredCapabilities: ['read'], compatibilityFilters: ['fixed-session-permissions-used', 'requested-task-scope-not-enforced'], selectionReason: 'exact' },
    });
    ledger.recordTaskScopeApplied('fixed-request', scope);
    const [run] = new RunLedger(ledger.snapshot()).snapshot();
    expect(run.delegations[0]).toMatchObject({ scopeMode: 'fixed-session-permissions', requestedScopeNotEnforced: true, contract, routing: { compatibilityFilters: ['fixed-session-permissions-used', 'requested-task-scope-not-enforced'] } });
    expect(run.delegations[0].temporaryScope).toBeUndefined();
    expect(renderRunEvidencePack(run)).toContain("Task scope was requested but not enforced: this task used the agent's fixed session permissions, not task-level isolation. Existing Folder Access applies.");
    expect(renderRunEvidencePack(run)).not.toContain('No task scope was requested');
    expect(renderRunEvidencePack(run)).not.toContain('Temporary folder scope applied');
    expect(JSON.stringify(buildPortableRunEvidence(run))).not.toContain('docs');
    const noScope = structuredClone(contract);
    delete noScope.effects.writeScope;
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'no-scope', requestedAgent: 'writer', agentId: 'writer', instruction: 'Review',
      scopeMode: 'fixed-session-permissions', requestedScopeNotEnforced: true, contract: noScope });
    expect(ledger.snapshot().flatMap(r => r.delegations).find(d => d.handle === 'no-scope')?.requestedScopeNotEnforced).toBeUndefined();
    const raw = ledger.snapshot();
    delete raw[0].delegations[0].contract;
    expect(new RunLedger(raw).snapshot()[0].delegations[0].requestedScopeNotEnforced).toBeUndefined();
  });

  it('records an unscoped delegation as fixed session permissions, not task-level isolation', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'fixed-session', requestedAgent: 'writer', agentId: 'writer', instruction: 'Write copy.',
      scopeMode: 'fixed-session-permissions',
      routing: { taskClassification: 'general', requiredCapabilities: [], compatibilityFilters: ['fixed-session-permissions-used'], selectionReason: 'pinned by exact id' },
    });
    const run = ledger.snapshot()[0];
    expect(run.delegations[0].scopeMode).toBe('fixed-session-permissions');
    expect(renderRunEvidencePack(run)).toContain('fixed session permissions, not task-level isolation');
  });

  it('hashes source only at the write boundary and fails closed when either side was not observed', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'digest-handle', requestedAgent: 'dev', agentId: 'dev', instruction: 'Edit.',
    });
    ledger.recordFileChange({
      agentId: 'dev', correlationId: 'digest-handle', path: 'src/a.ts', before: 'before-canary', after: 'middle-canary',
    });
    ledger.recordFileChange({
      agentId: 'dev', correlationId: 'digest-handle', path: 'src/a.ts', before: 'middle-canary', after: 'after-canary',
    });

    let delegation = ledger.snapshot()[0].delegations[0];
    expect(delegation.diffDigest?.files[0]).toMatchObject({
      path: 'src/a.ts',
      beforeContentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      afterContentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(ledger.snapshot())).not.toMatch(/before-canary|middle-canary|after-canary/);

    // Claude can observe that an edit succeeded without being able to reconstruct its old bytes. `null`
    // would falsely mean "new file", so that production receipt makes the complete digest unavailable.
    ledger.recordFileChange({
      agentId: 'dev', correlationId: 'digest-handle', path: 'src/b.ts', before: null, after: 'after-only',
      contentObserved: false,
    });
    delegation = ledger.snapshot()[0].delegations[0];
    expect(delegation.diffDigest).toBeUndefined();
    expect(delegation.diffDigestUnavailable).toBe('file-content-not-observed');
    expect(JSON.stringify(ledger.snapshot())).not.toContain('after-only');
  });

  it('will not attach an approver to an MCP grant exercise even if a caller supplies one', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'mcp-handle', requestedAgent: 'dev', agentId: 'dev', instruction: 'Use MCP.',
    });
    ledger.recordPermission({
      agentId: 'dev', correlationId: 'mcp-handle', kind: 'mcp-grant', decision: 'allowed',
      approverId: 'local:plausible-but-false',
    });
    expect(ledger.snapshot()[0].permissions[0]).not.toHaveProperty('approverId');
  });

  it('does not let a later unrelated task close an open run', () => {
    const ledger = new RunLedger();
    const first = message('user', 'pm', 'ask.question', 'First task.');
    ledger.observeMessage(first);
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'first-handle', requestedAgent: 'developer', agentId: 'dev', instruction: 'First task work.',
      originCorrelationId: first.id,
    });
    ledger.recordDelegationEvidence({ handle: 'first-handle', agentId: 'dev', outcome: 'verified', evidence });

    const later = message('user', 'pm', 'ask.question', 'Unrelated later task.');
    ledger.observeMessage(later);
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'later-handle', requestedAgent: 'tester', agentId: 'qa', instruction: 'Later task work.',
      originCorrelationId: later.id,
    });
    ledger.recordDelegationEvidence({ handle: 'later-handle', agentId: 'qa', outcome: 'verified', evidence });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Later task complete.', later.id));

    const runs = ledger.snapshot();
    const firstRun = runs.find((run) => run.delegations.some((delegation) => delegation.handle === 'first-handle'))!;
    const laterRun = runs.find((run) => run.delegations.some((delegation) => delegation.handle === 'later-handle'))!;
    expect(firstRun.status).toBe('open');
    expect(laterRun.status).toBe('closed');
    expect(firstRun.activity.map((item) => item.content)).not.toContain('Later task complete.');

    ledger.observeMessage(message('pm', 'user', 'task.complete', 'First task complete.', first.id));
    expect(ledger.snapshot().find((run) => run.id === firstRun.id)?.status).toBe('closed');
  });

  it('does not mix a reused worker\'s other-thread messages, context, or permissions into this run', () => {
    const ledger = new RunLedger();
    const root = message('user', 'pm', 'ask.question', 'Audit package A.');
    ledger.observeMessage(root);
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'run-a', requestedAgent: 'developer', agentId: 'dev', instruction: 'Audit A.', originCorrelationId: root.id,
    });
    ledger.observeMessage(message('dev', 'pm', 'task.status', 'A progress.', 'run-a'));
    ledger.recordContextManifest('dev', createTurnContextManifest([{
      kind: 'user-request', label: 'A task', location: 'delegation', text: 'Audit A.', reason: 'delegated instruction',
    }]), 'run-a');
    ledger.recordPermission({ agentId: 'dev', kind: 'command-approval', decision: 'allowed', correlationId: 'run-a' });

    ledger.observeMessage(message('dev', 'other-pm', 'task.status', 'B progress.', 'run-b'));
    ledger.recordContextManifest('dev', createTurnContextManifest([{
      kind: 'user-request', label: 'B task', location: 'delegation', text: 'Audit B.', reason: 'delegated instruction',
    }]), 'run-b');
    ledger.recordPermission({ agentId: 'dev', kind: 'command-approval', decision: 'denied', correlationId: 'run-b' });
    ledger.observeMessage(message('dev', 'pm', 'task.status', 'Unthreaded narration.'));

    const [run] = ledger.snapshot();
    expect(run.activity.map((item) => item.content)).toEqual(['Audit A.', 'A progress.']);
    expect(run.contextReceipts).toHaveLength(1);
    expect(run.contextReceipts[0].entries[0].label).toBe('A task');
    expect(run.permissions).toEqual([expect.objectContaining({ decision: 'allowed' })]);
  });

  it('derives Job B accounting from durable receipts without reconstructing chat history', () => {
    const ledger = new RunLedger();
    const root = message('user', 'pm', 'ask.question', 'Account for the round.');
    ledger.observeMessage(root);
    ledger.recordRefusedDispatch({ coordinatorId: 'pm', requestedAgent: 'missing', reason: 'No matching worker.', originCorrelationId: root.id });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'developer', agentId: 'dev', instruction: 'Inspect the first area.', originCorrelationId: root.id,
    });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-2', requestedAgent: 'tester', agentId: 'qa', instruction: 'Inspect the second area.', originCorrelationId: root.id,
    });
    ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'dev', outcome: 'verified', evidence });
    ledger.recordDisposition({ handle: 'h-1', agentId: 'dev', outcome: 'verified', disposition: 'accepted', recordedAt: '2026-08-09T12:03:00.000Z' });
    ledger.recordDisposition({ handle: 'h-1', agentId: 'dev', outcome: 'verified', disposition: 'accepted-with-caveat', reason: 'Needs owner review.', recordedAt: '2026-08-09T12:04:00.000Z' });

    const run = ledger.snapshot()[0];
    expect(deriveRunMechanicalAccounting(run)).toMatchObject({
      dispatched: 2,
      settled: 1,
      refusedBeforeDispatch: 1,
      dispositions: [
        { handle: 'h-1', task: 'Inspect the first area.', disposition: 'accepted' },
        { handle: 'h-1', task: 'Inspect the first area.', disposition: 'accepted-with-caveat' },
      ],
    });
    const pack = renderRunEvidencePack(run);
    expect(pack).toContain('## Mechanical accounting');
    expect(pack).toContain('Dispatched: **2**');
    expect(pack).toContain('This pack proves that Job B');
  });

  it('records cancellation separately from results, evidence verdicts, and coordinator dispositions', () => {
    const ledger = new RunLedger();
    const root = message('user', 'pm', 'ask.question', 'Stop the delegated task.');
    ledger.observeMessage(root);
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'cancel-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Work that will be stopped.', originCorrelationId: root.id,
    });
    const cancellation: DelegationCancellationEvent = {
      coordinatorId: 'pm', handle: 'cancel-handle', agentId: 'dev', reason: 'Stopped by user.',
      cancelledAt: '2026-08-10T12:03:00.000Z',
    };
    ledger.recordDelegationCancelled(cancellation);
    ledger.recordDelegationCancelled({ ...cancellation, reason: 'Coordinator cancelled the assignment.', cancelledAt: '2026-08-10T12:05:00.000Z', provenance: { kind: 'coordinator-tool', actorId: 'pm' } });
    expect(ledger.snapshot()[0].delegations[0].cancellationProvenance).toBeUndefined();
    // Late evidence and a stray disposition callback cannot turn a cancellation into a result.
    ledger.recordDelegationEvidence({ handle: 'cancel-handle', agentId: 'dev', outcome: 'verified', evidence });
    ledger.recordDisposition({
      handle: 'cancel-handle', agentId: 'dev', outcome: 'verified', disposition: 'rejected',
      reason: 'must not attach to a cancellation', recordedAt: '2026-08-10T12:04:00.000Z',
    });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Stopped.', root.id));

    const run = ledger.snapshot()[0];
    expect(run.status).toBe('closed');
    expect(run.delegations[0]).toMatchObject({
      state: 'cancelled', cancelledAt: cancellation.cancelledAt, cancellationReason: 'Stopped by user.', dispositions: [],
    });
    expect(run.delegations[0].evidence).toBeUndefined();
    expect(deriveRunMechanicalAccounting(run)).toMatchObject({ dispatched: 1, settled: 0, cancelled: 1, dispositions: [] });
    expect(renderRunEvidencePack(run)).toContain('Cancellation: 2026-08-10T12:03:00.000Z - Stopped by user.');
  });

  it('round trips explicit cancellation provenance and accepts only the first exact terminal receipt', () => {
    const ledger = new RunLedger();
    for (const handle of ['cancelled', 'settled', 'queued']) {
      ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle, agentId: 'dev', requestedAgent: 'dev', instruction: 'Review', originCorrelationId: 'thread' });
    }
    ledger.recordDelegationEvidence({ handle: 'settled', agentId: 'dev', outcome: 'verified', evidence });
    const event: DelegationCancellationEvent = { coordinatorId: 'pm', handle: 'cancelled', agentId: 'dev', reason: 'No longer needed', cancelledAt: '2026-12-09T18:37:00Z', provenance: { kind: 'coordinator-tool', actorId: 'pm' } };
    ledger.recordDelegationCancelled({ ...event, coordinatorId: 'other' });
    expect(ledger.inspectTaskStatus('pm', ['cancelled'])[0].recordedState).toBe('active');
    ledger.recordDelegationCancelled(event);
    ledger.recordDelegationCancelled({ ...event, reason: 'new reason', provenance: undefined });
    ledger.recordDelegationCancelled({ ...event, handle: 'settled' });
    const receipt = message('dev', 'pm', 'system.error', 'Agent cancellation', 'queued');
    receipt.payload.metadata = { cancelled: true, cancellationProvenance: event.provenance };
    ledger.observeMessage(receipt);
    expect(ledger.inspectTaskStatus('pm', ['queued'])[0]).toMatchObject({ recordedState: 'cancelled', cancellationReason: 'Agent cancellation', cancellationProvenance: event.provenance });
    const restored = new RunLedger(ledger.snapshot());
    expect(restored.inspectTaskStatus('pm', ['cancelled'])[0]).toMatchObject({ recordedState: 'cancelled', cancellationReason: event.reason, terminalAt: event.cancelledAt, cancellationProvenance: event.provenance });
    expect(restored.inspectTaskStatus('pm', ['settled'])[0]).toMatchObject({ recordedState: 'settled' });
    expect(restored.inspectTaskStatus('pm', ['settled'])[0].cancellationProvenance).toBeUndefined();
  });

  it('declares per-run omission even when the global activity window is irrelevant', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'dev', agentId: 'dev', instruction: 'Inspect.' });
    for (let index = 0; index <= RUN_ACTIVITY_RETAINED_LIMIT; index++) {
      ledger.observeMessage(message('dev', 'pm', 'task.status', `progress ${index}`, 'h-1'));
    }

    const run = ledger.snapshot()[0];
    expect(run.activity).toHaveLength(RUN_ACTIVITY_RETAINED_LIMIT);
    expect(run.droppedActivityItems).toBe(2); // first dispatch + first status were evicted
    expect(renderRunEvidencePack(run)).toContain('**Incomplete:** 2 earlier activity item(s)');
  });

  it('reports a complete run excerpt independently of older unrelated global messages', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'dev', agentId: 'dev', instruction: 'Inspect.' });
    ledger.observeMessage(message('other-pm', 'other-dev', 'task.status', 'unrelated'));
    const run = ledger.snapshot()[0];

    expect(run.droppedActivityItems).toBe(0);
    expect(renderRunEvidencePack(run)).toContain('**Complete for this run:**');
  });

  it('keeps an unterminated run open across persistence and excludes raw commands from the pack', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'dev', agentId: 'dev', instruction: 'Check token=secretvalue.' });
    const restored = new RunLedger(ledger.snapshot());
    const run = restored.snapshot()[0];
    const pack = renderRunEvidencePack(run);

    expect(run.status).toBe('open');
    expect(pack).toContain('still open');
    expect(pack).not.toContain('secretvalue');
    expect(pack).toContain('plain Markdown');
  });

  // The pack is designed to be handed to a third party, so its own limits section must not state a
  // pattern match as if it were an exclusion. This repository has shipped that exact shape before:
  // CHANGELOG 0.9.29 asserted an absolute "ZERO network requests" that SECURITY.md then disclaimed.
  it('states the redaction limit as best effort, not as a guarantee', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'dev', agentId: 'dev', instruction: 'Ship it.' });
    const pack = renderRunEvidencePack(ledger.snapshot()[0]);

    expect(pack).toContain('never enter this pack');
    expect(pack).toContain('not a guarantee');
    expect(pack).toContain('Review this pack before sharing it.');
    // The strong claim must not be extended over credentials, which are only pattern-matched.
    expect(pack).not.toMatch(/credential values are deliberately excluded/);
  });
});

describe('durable coordinator task status', () => {
  function dispatched(ledger: RunLedger, coordinatorId: string, handle: string, dispatchedAt: string): void {
    ledger.recordDelegationDispatched({
      coordinatorId,
      handle,
      requestedAgent: 'GRC Analyst',
      agentId: `${coordinatorId}-grc`,
      instruction: 'SECRET-INSTRUCTION --token=never-status',
      dispatchedAt,
      originCorrelationId: `${coordinatorId}-turn-${handle}`,
    });
  }

  it('projects active progress without consuming or mutating durable state (T2a/T2g)', () => {
    const ledger = new RunLedger();
    dispatched(ledger, 'pm', 'active-handle', '2026-08-29T01:00:00.000Z');
    ledger.recordDelegationProgress({ handle: 'active-handle', agentId: 'pm-grc', progress: phaseAProgress });
    const before = ledger.snapshot();

    const first = ledger.inspectTaskStatus('pm', ['active-handle']);
    const second = ledger.inspectTaskStatus('pm', ['active-handle']);

    expect(first).toEqual(second);
    expect(first[0]).toMatchObject({
      handle: 'active-handle', lifecycle: 'active', progress: { activity: '4 tool calls observed' },
    });
    expect(first[0].delivery).toBeUndefined();
    expect(ledger.snapshot()).toEqual(before);
  });

  it('keeps settlement and mailbox delivery as independent durable observations (T2b/T2c/T2d/T2i)', () => {
    const ledger = new RunLedger();
    dispatched(ledger, 'pm', 'wake-handle', '2026-08-29T01:00:00.000Z');
    ledger.recordDelegationEvidence({ handle: 'wake-handle', agentId: 'pm-grc', outcome: 'verified', evidence });
    ledger.recordDeliveryPending('wake-handle', '2026-08-29T01:02:00.000Z');
    expect(ledger.inspectTaskStatus('pm', ['wake-handle'])[0]).toMatchObject({
      lifecycle: 'settled', delivery: { state: 'pending', observedAt: '2026-08-29T01:02:00.000Z' },
    });

    ledger.recordDeliveryDelivered('wake-handle', 'auto-wake', '2026-08-29T01:03:00.000Z');
    const restored = new RunLedger(ledger.snapshot());
    expect(restored.inspectTaskStatus('pm', ['wake-handle'])[0]).toMatchObject({
      lifecycle: 'settled', delivery: { state: 'delivered', via: 'auto-wake', observedAt: '2026-08-29T01:03:00.000Z' },
    });

    dispatched(restored, 'pm', 'collect-handle', '2026-08-29T01:04:00.000Z');
    restored.recordDelegationEvidence({ handle: 'collect-handle', agentId: 'pm-grc', outcome: 'verified', evidence });
    restored.recordDeliveryPending('collect-handle');
    restored.recordDeliveryDelivered('collect-handle', 'collect-ready', '2026-08-29T01:05:00.000Z');
    expect(restored.inspectTaskStatus('pm', ['collect-handle'])[0].delivery).toMatchObject({
      state: 'delivered', via: 'collect-ready',
    });

    const legacyRun = restored.snapshot()[0];
    legacyRun.schemaVersion = 4;
    delete legacyRun.delegations[0].delivery;
    expect(new RunLedger([legacyRun]).inspectTaskStatus('pm', ['wake-handle'])[0]).toMatchObject({
      lifecycle: 'settled', delivery: { state: 'not-observed' },
    });
  });

  it('returns cancellation distinctly and gives foreign or invented handles identical unknown rows (T2e/T2f)', () => {
    const ledger = new RunLedger();
    dispatched(ledger, 'pm', 'cancelled-handle', '2026-08-29T01:00:00.000Z');
    ledger.recordDelegationCancelled({
      coordinatorId: 'pm', handle: 'cancelled-handle', agentId: 'pm-grc', reason: 'owner stopped it',
      cancelledAt: '2026-08-29T01:01:00.000Z',
    });
    dispatched(ledger, 'other-pm', 'foreign-handle', '2026-08-29T01:02:00.000Z');

    expect(ledger.inspectTaskStatus('pm', ['cancelled-handle'])[0]).toMatchObject({ lifecycle: 'cancelled' });
    expect(ledger.inspectTaskStatus('pm', ['cancelled-handle'])[0].delivery).toBeUndefined();
    expect(ledger.inspectTaskStatus('pm', ['foreign-handle', 'invented-handle'])).toEqual([
      { handle: 'foreign-handle', lifecycle: 'unknown' },
      { handle: 'invented-handle', lifecycle: 'unknown' },
    ]);
  });

  it('lists this coordinator recent history newest-first and exposes no result/source/command data (T2h/T2k)', () => {
    const ledger = new RunLedger();
    dispatched(ledger, 'pm', 'older-handle', '2026-08-29T01:00:00.000Z');
    ledger.recordDelegationEvidence({ handle: 'older-handle', agentId: 'pm-grc', outcome: 'verified', evidence: {
      ...evidence,
      changedFiles: ['C:\\Private\\SECRET-SOURCE.txt'],
      verification: { ran: true, passed: true, command: 'printenv SECRET_ENV' },
    } });
    ledger.recordDeliveryDelivered('older-handle', 'blocking-tool');
    dispatched(ledger, 'pm', 'newer-handle', '2026-08-29T02:00:00.000Z');
    dispatched(ledger, 'other-pm', 'other-handle', '2026-08-29T03:00:00.000Z');

    const rows = ledger.inspectTaskStatus('pm');
    expect(rows.map((row) => row.handle)).toEqual(['newer-handle', 'older-handle']);
    expect(rows.every((row) => typeof row.runId === 'string')).toBe(true);
    const rendered = JSON.stringify(rows);
    expect(rendered).not.toContain('SECRET-INSTRUCTION');
    expect(rendered).not.toContain('SECRET-SOURCE');
    expect(rendered).not.toContain('printenv');
    expect(rendered).not.toContain('SECRET_ENV');
    expect(rendered).not.toContain('other-handle');
  });
});

describe('human run verdicts', () => {
  function closedRun(): { ledger: RunLedger; runId: string } {
    const ledger = new RunLedger();
    const root = message('user', 'pm', 'ask.question', 'Deliver the feature.');
    ledger.observeMessage(root);
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'human-verdict', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Implement the feature.', originCorrelationId: root.id,
    });
    ledger.recordDelegationEvidence({ handle: 'human-verdict', agentId: 'dev', outcome: 'verified', evidence });
    ledger.recordDisposition({
      handle: 'human-verdict', agentId: 'dev', outcome: 'verified', disposition: 'accepted',
      recordedAt: '2026-08-24T12:00:00.000Z',
    });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Done.', root.id));
    return { ledger, runId };
  }

  it('keeps a closed, coordinator-accepted and verified run explicitly unjudged until a human records a verdict', () => {
    const { ledger, runId } = closedRun();
    const before = ledger.get(runId)!;

    expect(before.status).toBe('closed');
    expect(latestRunVerdict(before)).toBeUndefined();
    expect(acceptedWorkCountForRun(before)).toBe(0);
    expect(ledger.list().find((run) => run.id === runId)).not.toHaveProperty('verdict');
  });

  it('requires a contemporaneous approver and unresolved items for accepted-with-exceptions, then appends rather than overwriting', () => {
    const { ledger, runId } = closedRun();
    const evidenceReviewedAt = '2026-08-24T12:01:00.000Z';

    expect(ledger.recordVerdict({ runId, verdict: 'accepted', evidenceReviewedAt })).toBe(false);
    expect(ledger.recordVerdict({ runId, verdict: 'accepted-with-exceptions', approverId: 'local:owner-1', evidenceReviewedAt })).toBe(false);
    expect(ledger.recordVerdict({
      runId, verdict: 'accepted-with-exceptions', approverId: 'local:owner-1', evidenceReviewedAt,
      unresolvedItems: ['Add a release note.'], recordedAt: '2026-08-24T12:02:00.000Z',
    })).toBe(true);
    expect(ledger.recordVerdict({
      runId, verdict: 'accepted', approverId: 'local:owner-1', evidenceReviewedAt,
      unresolvedItems: ['A non-blocking follow-up is permitted for a full acceptance.'], recordedAt: '2026-08-24T12:02:30.000Z',
    })).toBe(true);
    expect(ledger.recordVerdict({
      runId, verdict: 'rejected', approverId: 'local:owner-2', evidenceReviewedAt,
      recordedAt: '2026-08-24T12:03:00.000Z',
    })).toBe(true);

    const run = ledger.get(runId)!;
    expect(run.verdicts).toHaveLength(3);
    expect(run.verdicts[0].unresolvedItems).toEqual(['Add a release note.']);
    expect(latestRunVerdict(run)).toMatchObject({ verdict: 'rejected', approverId: 'local:owner-2' });
  });

  it('loads a pre-v0.9.59 persisted run as unjudged and counts only human acceptance inside the requested period', () => {
    const { ledger, runId } = closedRun();
    const legacy = ledger.get(runId)!;
    legacy.schemaVersion = 3;
    delete legacy.verdicts;
    const restored = new RunLedger([legacy]);
    const run = restored.get(runId)!;
    expect(latestRunVerdict(run)).toBeUndefined();
    expect(acceptedWorkCountForRun(run)).toBe(0);

    expect(restored.recordVerdict({
      runId, verdict: 'accepted', approverId: 'local:owner-1', evidenceReviewedAt: '2026-08-24T14:00:00.000Z',
      recordedAt: '2026-08-24T14:00:00.000Z',
    })).toBe(true);
    expect(acceptedWorkCountForPeriod(restored.snapshot(), {
      startsAt: '2026-08-24T13:00:00.000Z', endsAt: '2026-08-24T15:00:00.000Z',
    })).toBe(1);
    expect(acceptedWorkCountForPeriod(restored.snapshot(), {
      startsAt: '2026-08-24T15:00:00.000Z', endsAt: '2026-08-24T16:00:00.000Z',
    })).toBe(0);
  });

  it('drops a persisted system-authored verdict through the shared verdict normalizer', () => {
    const { ledger, runId } = closedRun();
    const raw = ledger.get(runId)!;
    raw.verdicts = [{
      verdict: 'accepted',
      approverId: 'system:host-disposed',
      recordedAt: '2026-08-24T14:00:00.000Z',
      evidenceReviewedAt: '2026-08-24T14:00:00.000Z',
      unresolvedItems: [],
    }];

    const restored = new RunLedger([raw]);
    const restoredRun = restored.get(runId)!;
    expect(restoredRun.verdicts).toEqual([]);
    expect(restoredRun.verdictWithholdings).toEqual([{
      reason: 'non-human-approver',
      acceptedVerdictCount: 0,
    }]);
    expect(renderRunEvidencePack(restoredRun)).toMatch(/Stored verdict: \*\*WITHHELD\*\*.*human approver/i);
    expect(renderRunEvidencePack(restoredRun)).not.toContain('system:host-disposed');
    expect(latestRunVerdict(raw)).toBeUndefined();
  });

  it('preserves verdict ordering when invalid persisted values are separated from accepted verdicts', () => {
    const { ledger, runId } = closedRun();
    const valid = {
      verdict: 'accepted' as const,
      approverId: 'local:owner-1',
      recordedAt: '2026-08-24T14:00:00.000Z',
      evidenceReviewedAt: '2026-08-24T14:00:00.000Z',
      unresolvedItems: [],
    };
    const invalid = {
      ...valid,
      approverId: 'system:host-disposed',
      recordedAt: '2026-08-24T14:01:00.000Z',
    };

    const invalidLast = ledger.get(runId)!;
    invalidLast.verdicts = [valid, invalid];
    const withheld = new RunLedger([invalidLast]).get(runId)!;
    expect(latestRunVerdict(withheld)).toBeUndefined();
    expect(acceptedWorkCountForRun(withheld)).toBe(0);
    expect(withheld.verdictWithholdings).toEqual([{
      reason: 'non-human-approver',
      acceptedVerdictCount: 1,
    }]);

    const validLast = ledger.get(runId)!;
    validLast.verdicts = [invalid, valid];
    const accepted = new RunLedger([validLast]).get(runId)!;
    expect(latestRunVerdict(accepted)).toMatchObject({ approverId: 'local:owner-1' });
    expect(acceptedWorkCountForRun(accepted)).toBe(1);
  });
});

describe('v0.9.70 review and policy receipts', () => {
  it('round-trips a v8 partial closeout through the field whitelist', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'round-trip', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Do it.', originCorrelationId: 'round-trip-root',
    });
    ledger.recordDelegationEvidence({ handle: 'round-trip', agentId: 'dev', outcome: 'verified', evidence });
    const partial = message('pm', 'user', 'task.partial', 'Report.', 'round-trip-root');
    partial.payload.metadata = { completionState: 'partial', unfinishedActivity: 'One item remains.' };
    ledger.observeMessage(partial);

    const restored = new RunLedger(ledger.snapshot()).get(runId)!;
    expect(restored).toMatchObject({ schemaVersion: 11, status: 'closed', closeoutCompletionState: 'partial' });
  });

  it('migrates a v6 receipt snapshot and old outcome without losing the delegation', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'v6-handle', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Inspect it.', originCorrelationId: 'v6-root',
    });
    ledger.recordDelegationEvidence({
      handle: 'v6-handle', agentId: 'dev', outcome: 'required-input-read-not-observed', evidence: {
        ...evidence,
        outcome: 'required-input-read-not-observed',
        requiredInputCount: 1,
        requiredInputReadNotObservedCount: 1,
      },
    });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Done.', 'v6-root'));
    const legacy = ledger.get(runId)! as any;
    legacy.schemaVersion = 6;
    delete legacy.closeoutCompletionState;
    legacy.delegations[0].evidence.outcome = 'required-inputs-unread';
    legacy.delegations[0].evidence.unreadRequiredInputCount = 1;
    delete legacy.delegations[0].evidence.requiredInputReadNotObservedCount;
    delete legacy.delegations[0].evidence.receiptSnapshots;

    const restored = new RunLedger([legacy]).get(runId)!;
    expect(restored).toMatchObject({ schemaVersion: 11, closeoutCompletionState: 'complete' });
    expect(restored.delegations[0]).toMatchObject({
      state: 'settled',
      evidence: {
        outcome: 'required-input-read-not-observed',
        requiredInputReadNotObservedCount: 1,
        receiptSnapshots: { terminal: { requiredInputCount: 1, requiredInputReadNotObservedCount: 1 } },
      },
    });
  });

  it('persists a content-free exact-attempt review observation and restores old records as not observed', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'review-handle', requestedAgent: 'reviewer', agentId: 'reviewer',
      instruction: 'SECRET REVIEW PROMPT', attemptId: 'review-attempt', originCorrelationId: 'root-review',
    });
    ledger.recordReviewObservation({
      schemaVersion: 1,
      artifactId: 'artifact-1',
      reviewInputId: 'artifact',
      producerAttemptId: 'producer-attempt',
      reviewerAttemptId: 'review-attempt',
      artifactReadAt: '2026-08-29T10:00:00.000Z',
      sameReportedModel: false,
      sameConfiguredRouteAndModel: false,
      policyDecision: 'allowed-different-reported-model',
      observedAt: '2026-08-29T10:00:01.000Z',
    });
    const restored = new RunLedger(ledger.snapshot()).get(runId)!;
    expect(restored.schemaVersion).toBe(11);
    expect(restored.reviewObservations).toEqual([expect.objectContaining({
      reviewerAttemptId: 'review-attempt',
      sameReportedModel: false,
      sameConfiguredRouteAndModel: false,
    })]);
    expect(JSON.stringify(restored.reviewObservations)).not.toMatch(/route-a|reported-a|SECRET REVIEW PROMPT|source content/i);

    const legacy = structuredClone(restored);
    legacy.schemaVersion = 5;
    delete legacy.reviewObservations;
    expect(new RunLedger([legacy]).get(runId)?.reviewObservations).toEqual([]);
  });

  it('normalizes v1, v8 and v9 stored rows to the same total in-memory arrays', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'legacy-shape', requestedAgent: 'developer', agentId: 'developer',
      instruction: 'Inspect the stored shape.',
    });
    const v9 = ledger.get(runId)!;
    const v8: StoredRunRecord = structuredClone(v9);
    v8.schemaVersion = 8;
    delete v8.turnOutcomes;
    delete v8.droppedTurnOutcomes;
    const v1: StoredRunRecord = structuredClone(v8);
    v1.schemaVersion = 1;
    delete v1.outcomeRepairs;
    delete v1.verdicts;
    delete v1.contentReceipts;
    delete v1.reviewObservations;

    const restored = new RunLedger([v1, v8, v9]).snapshot();
    expect(RUN_SCHEMA_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    for (const run of restored) {
      expect(run.schemaVersion).toBe(11);
      expect(run.outcomeRepairs).toEqual([]);
      expect(run.verdicts).toEqual([]);
      expect(run.contentReceipts).toEqual([]);
      expect(run.reviewObservations).toEqual([]);
      // A row from before v9 recorded no turn outcomes: an empty list, which no reader may count as zero tools.
      expect(run.turnOutcomes).toEqual([]);
      expect(run.droppedTurnOutcomes).toBe(0);
      // A row from before v10 recorded no turn entries: not recorded, never a turn that took no time.
      expect(run.turns).toEqual([]);
      expect(run.droppedTurns).toBe(0);
    }

    const unsupported = { ...v9, schemaVersion: 12 } as unknown as StoredRunRecord;
    expect(new RunLedger([unsupported]).snapshot()).toEqual([]);
  });

  it('projects direct and computed summary fields from their declarations', () => {
    const ledger = new RunLedger();
    const root = message('user', 'pm', 'ask.question', 'Ship it.', 'summary-root');
    ledger.observeMessage(root);
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'summary-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Ship it.', originCorrelationId: root.id,
    });
    ledger.recordDelegationEvidence({ handle: 'summary-handle', agentId: 'dev', outcome: 'verified', evidence });
    ledger.observeMessage(message('pm', 'user', 'task.complete', 'Done.', root.id));
    ledger.recordVerdict({
      runId, verdict: 'accepted', approverId: 'local:owner', evidenceReviewedAt: '2026-09-01T10:01:00.000Z',
      recordedAt: '2026-09-01T10:01:00.000Z',
    });

    const run = ledger.get(runId)!;
    const [summary] = ledger.list();
    expect(RUN_SUMMARY_DIRECT_FIELDS).toEqual([
      'id', 'coordinatorId', 'status', 'startedAt', 'closeoutCompletionState', 'objective',
    ]);
    for (const field of RUN_SUMMARY_DIRECT_FIELDS) {
      expect(summary[field]).toEqual(run[field]);
    }
    expect(RUN_SUMMARY_DERIVED.verdict.from).toEqual(['verdicts', 'verdictWithholdings']);
    expect(summary.verdict).toBe('accepted');
  });

  it('records policy-refused durably without fabricating a worker delegation or no-executor state', () => {
    const ledger = new RunLedger();
    ledger.recordRefusedDispatch({
      coordinatorId: 'pm', handle: 'refused-handle', requestedAgent: 'reviewer',
      reason: 'Same reported model identity.', recordedAt: '2026-08-29T11:00:00.000Z',
      originCorrelationId: 'root-refused', taskState: 'policy-refused',
      policyId: 'artifact-review-different-reported-model-v1',
    });
    const [run] = ledger.snapshot();
    expect(run.delegations).toEqual([]);
    expect(run.refusedDispatches).toEqual([expect.objectContaining({ taskState: 'policy-refused' })]);
    expect(new RunLedger([run]).inspectTaskStatus('pm', ['refused-handle'])).toEqual([expect.objectContaining({
      lifecycle: 'policy-refused',
      policyId: 'artifact-review-different-reported-model-v1',
    })]);
    expect(new RunLedger([run]).inspectTaskStatus('other', ['refused-handle'])).toEqual([
      { handle: 'refused-handle', lifecycle: 'unknown' },
    ]);
  });

  it('reconciles restored active work to a durable interruption with both observation timestamps', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'orphaned-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Continue the release.', attemptId: 'attempt-orphaned',
      originCorrelationId: 'root-orphaned', dispatchedAt: '2026-09-11T10:00:00.000Z',
    });

    const restored = new RunLedger(ledger.snapshot());
    expect(restored.reconcileRestoredActiveDelegations('2026-09-11T10:05:00.000Z')).toEqual([{
      coordinatorId: 'pm', handle: 'orphaned-handle', agentId: 'dev', attemptId: 'attempt-orphaned',
      reason: 'host-restarted', lastObservedAt: '2026-09-11T10:00:00.000Z', detectedAt: '2026-09-11T10:05:00.000Z',
    }]);
    expect(restored.inspectTaskStatus('pm', ['orphaned-handle'])[0]).toMatchObject({
      lifecycle: 'interrupted',
      interruption: {
        reason: 'host-restarted',
        lastObservedAt: '2026-09-11T10:00:00.000Z',
        detectedAt: '2026-09-11T10:05:00.000Z',
      },
    });
    expect(new RunLedger(restored.snapshot()).get(runId)?.delegations[0]).toMatchObject({
      state: 'interrupted', interruption: { reason: 'host-restarted' },
    });
    expect(deriveRunMechanicalAccounting(restored.get(runId)!)).toMatchObject({
      dispatched: 1, settled: 0, cancelled: 0, interrupted: 1,
    });
    expect(renderRunEvidencePack(restored.get(runId)!)).toContain(
      'Interruption: **host-restarted**; last observed 2026-09-11T10:00:00.000Z; detected 2026-09-11T10:05:00.000Z.',
    );
  });

  it('atomically admits a replacement and links the interrupted original as superseded', () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'original-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Build it.', originCorrelationId: 'root-replacement', dispatchedAt: '2026-09-11T11:00:00.000Z',
    });
    ledger.reconcileRestoredActiveDelegations('2026-09-11T11:02:00.000Z');

    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'replacement-handle', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Resume from durable inputs.', originCorrelationId: 'root-replacement',
      replacesHandle: 'original-handle', replacementReason: 'Worker continuity was lost.',
      dispatchedAt: '2026-09-11T11:03:00.000Z',
    });

    const run = ledger.get(runId)!;
    expect(run.delegations.find((item) => item.handle === 'replacement-handle')?.state).toBe('active');
    expect(run.delegations.find((item) => item.handle === 'original-handle')).toMatchObject({
      state: 'interrupted',
      dispositions: [{
        disposition: 'superseded', replacementHandle: 'replacement-handle',
        reason: 'Worker continuity was lost.',
      }],
    });
    const afterSuperseded = ledger.snapshot();
    ledger.recordDisposition({
      handle: 'original-handle', agentId: 'dev', outcome: 'no-evidence', disposition: 'abandoned',
      reason: 'This conflicting terminal state must be refused.', recordedAt: '2026-09-11T11:04:00.000Z',
    });
    expect(ledger.snapshot()).toEqual(afterSuperseded);

    const legacyContradiction = structuredClone(afterSuperseded);
    legacyContradiction[0].delegations.find(({ handle }) => handle === 'original-handle')!.dispositions.push({
      handle: 'original-handle', agentId: 'dev', outcome: 'no-evidence', disposition: 'abandoned',
      reason: 'A pre-fix contradictory append.', recordedAt: '2026-09-11T11:04:00.000Z',
    });
    expect(new RunLedger(legacyContradiction).inspectTaskStatus('pm', ['original-handle'])[0]).toMatchObject({
      lifecycle: 'interrupted',
      disposition: { value: 'superseded', replacementHandle: 'replacement-handle' },
    });
  });

  it('keeps a live delegation owned by another window and merges it instead of clobbering it on save', () => {
    const ownerA = { hostInstanceId: 'window-a', epoch: 'host-a-1' };
    const ownerB = { hostInstanceId: 'window-b', epoch: 'host-b-1' };
    const windowA = new RunLedger([], { host: ownerA, ownerLeaseMs: 30_000 });
    const runA = windowA.recordDelegationDispatched({
      coordinatorId: 'pm-a', handle: 'live-a', requestedAgent: 'developer', agentId: 'dev-a',
      instruction: 'Keep working in window A.', originCorrelationId: 'root-a',
      dispatchedAt: '2026-09-11T13:00:00.000Z',
    });
    let sharedSnapshot = windowA.snapshotForPersistence([]);

    const windowB = new RunLedger(sharedSnapshot, { host: ownerB, ownerLeaseMs: 30_000 });
    expect(windowB.reconcileRestoredActiveDelegations('2026-09-11T13:00:05.000Z')).toEqual([]);
    expect(windowB.get(runA)?.delegations[0]).toMatchObject({
      state: 'active', owner: ownerA,
    });

    windowA.recordHostHeartbeat('2026-09-11T13:00:06.000Z');
    sharedSnapshot = windowA.snapshotForPersistence(sharedSnapshot);
    windowB.recordDelegationDispatched({
      coordinatorId: 'pm-b', handle: 'live-b', requestedAgent: 'reviewer', agentId: 'dev-b',
      instruction: 'Work independently in window B.', originCorrelationId: 'root-b',
      dispatchedAt: '2026-09-11T13:00:07.000Z',
    });
    sharedSnapshot = windowB.snapshotForPersistence(sharedSnapshot);

    const persistedA = new RunLedger(sharedSnapshot).get(runA)?.delegations[0];
    expect(persistedA).toMatchObject({
      handle: 'live-a', state: 'active',
      owner: { ...ownerA, heartbeatAt: '2026-09-11T13:00:06.000Z' },
    });
    expect(new RunLedger(sharedSnapshot).snapshot().flatMap((run) => run.delegations.map((item) => item.handle)))
      .toEqual(expect.arrayContaining(['live-a', 'live-b']));
  });

  it('reconciles only an earlier epoch from this window or a demonstrably stale foreign owner', () => {
    const first = new RunLedger([], {
      host: { hostInstanceId: 'window-a', epoch: 'epoch-1' }, ownerLeaseMs: 30_000,
    });
    first.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'same-window', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Owned by the old host epoch.', originCorrelationId: 'root-same-window',
      dispatchedAt: '2026-09-11T14:00:00.000Z',
    });
    const restarted = new RunLedger(first.snapshot(), {
      host: { hostInstanceId: 'window-a', epoch: 'epoch-2' }, ownerLeaseMs: 30_000,
    });
    const sameWindowBranches: string[] = [];
    expect(restarted.reconcileRestoredActiveDelegations(
      '2026-09-11T14:00:01.000Z',
      (decision) => sameWindowBranches.push(decision.branch),
    ))
      .toEqual([expect.objectContaining({ handle: 'same-window', reason: 'host-restarted' })]);
    expect(sameWindowBranches).toEqual(['same-host-older-epoch']);

    const foreign = new RunLedger(first.snapshot(), {
      host: { hostInstanceId: 'window-b', epoch: 'epoch-1' }, ownerLeaseMs: 30_000,
    });
    const foreignBranches: string[] = [];
    expect(foreign.reconcileRestoredActiveDelegations(
      '2026-09-11T14:00:29.999Z',
      (decision) => foreignBranches.push(decision.branch),
    )).toEqual([]);
    expect(foreign.reconcileRestoredActiveDelegations(
      '2026-09-11T14:00:30.000Z',
      (decision) => foreignBranches.push(decision.branch),
    ))
      .toEqual([expect.objectContaining({ handle: 'same-window', reason: 'host-restarted' })]);
    expect(foreignBranches).toEqual(['foreign-owner-lease-active', 'foreign-owner-lease-expired']);
  });

  it('keeps this host own active row when a foreign merge presents a terminal copy first', () => {
    const host = { hostInstanceId: 'window-a', epoch: 'epoch-a' };
    const owned = new RunLedger([], { host });
    const runId = owned.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'owned-live', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Keep working.', originCorrelationId: 'root-owned',
      dispatchedAt: '2026-09-11T15:00:00.000Z',
    });
    const terminalCopy = owned.snapshot();
    terminalCopy[0].delegations[0].state = 'interrupted';
    terminalCopy[0].delegations[0].interruption = {
      reason: 'host-restarted',
      lastObservedAt: '2026-09-11T15:00:00.000Z',
      detectedAt: '2026-09-11T15:01:00.000Z',
    };
    owned.recordHostHeartbeat('2026-09-11T15:01:01.000Z');

    const hostAwareMerge = new RunLedger(terminalCopy, { host });
    hostAwareMerge.snapshotForPersistence(owned.snapshot());

    expect(hostAwareMerge.get(runId)?.delegations[0]).toMatchObject({
      handle: 'owned-live', state: 'active', owner: host,
    });
  });

  it('lets a resumed owner heartbeat repair a foreign interruption recorded while it slept', () => {
    const owner = { hostInstanceId: 'window-a', epoch: 'epoch-a' };
    const observer = { hostInstanceId: 'window-b', epoch: 'epoch-b' };
    const active = new RunLedger([], { host: owner });
    active.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'sleeping-owner', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Resume safely.', originCorrelationId: 'root-sleep',
      dispatchedAt: '2026-09-11T14:00:00.000Z',
    });
    const interrupted = new RunLedger(active.snapshot(), { host: observer, ownerLeaseMs: 30_000 });
    interrupted.reconcileRestoredActiveDelegations('2026-09-11T14:00:30.000Z');
    active.recordHostHeartbeat('2026-09-11T14:00:31.000Z');

    const merged = new RunLedger(interrupted.snapshot(), { host: observer });
    merged.snapshotForPersistence(active.snapshot());
    expect(merged.inspectTaskStatus('pm', ['sleeping-owner'])[0]).toMatchObject({ lifecycle: 'active' });
  });

  it('does not revive a resumed owner after a coordinator superseded its interruption', () => {
    const owner = { hostInstanceId: 'window-a', epoch: 'epoch-a' };
    const observer = { hostInstanceId: 'window-b', epoch: 'epoch-b' };
    const active = new RunLedger([], { host: owner });
    active.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'original', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Original attempt.', originCorrelationId: 'root-superseded',
      dispatchedAt: '2026-09-11T14:00:00.000Z',
    });
    const replacement = new RunLedger(active.snapshot(), { host: observer, ownerLeaseMs: 30_000 });
    replacement.reconcileRestoredActiveDelegations('2026-09-11T14:00:31.000Z');
    replacement.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'replacement', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Replacement attempt.', originCorrelationId: 'root-superseded',
      replacesHandle: 'original', replacementReason: 'The original owner lease expired.',
      dispatchedAt: '2026-09-11T14:00:32.000Z',
    });
    active.recordHostHeartbeat('2026-09-11T14:00:33.000Z');

    for (const host of [undefined, owner, observer]) {
      for (const [first, second] of [
        [replacement.snapshot(), active.snapshot()],
        [active.snapshot(), replacement.snapshot()],
      ] as const) {
        const merged = new RunLedger(first, host ? { host } : undefined);
        merged.snapshotForPersistence(second);
        const delegations = merged.snapshot()[0].delegations;
        expect(delegations.find(({ handle }) => handle === 'original')).toMatchObject({
          state: 'interrupted',
          dispositions: [expect.objectContaining({
            disposition: 'superseded', replacementHandle: 'replacement',
          })],
        });
        expect(delegations.find(({ handle }) => handle === 'replacement')).toMatchObject({ state: 'active' });
      }
    }
  });

  it('retains repeated settled dispositions when their reasons are different', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'repeat-disposition', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Revise until acceptable.', originCorrelationId: 'root-repeat-disposition',
    });
    ledger.recordDelegationEvidence({
      handle: 'repeat-disposition', agentId: 'dev', outcome: 'verified', evidence,
    });
    ledger.recordDisposition({
      handle: 'repeat-disposition', agentId: 'dev', outcome: 'verified', disposition: 'needs-rework',
      reason: 'No tests.', recordedAt: '2026-09-11T15:00:00.000Z',
    });
    ledger.recordDisposition({
      handle: 'repeat-disposition', agentId: 'dev', outcome: 'verified', disposition: 'needs-rework',
      reason: 'The new test misses the failure path.', recordedAt: '2026-09-11T15:01:00.000Z',
    });

    expect(ledger.snapshot()[0].delegations[0].dispositions).toEqual([
      expect.objectContaining({ disposition: 'needs-rework', reason: 'No tests.' }),
      expect.objectContaining({ disposition: 'needs-rework', reason: 'The new test misses the failure path.' }),
    ]);
  });
});

// F7-23 (v0.9.88 §5.9): a run whose interrupted work was superseded or abandoned closes once, as partial.
describe('RunLedger resolved interrupted runs', () => {
  const host = { hostInstanceId: 'window-1', epoch: 'activation-1' };
  const at = (minute: number) => `2026-09-26T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const dispatch = (ledger: RunLedger, handle: string, origin: string, minute: number, extra: Record<string, unknown> = {}) =>
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev', instruction: `Task ${handle}`,
      originCorrelationId: origin, dispatchedAt: at(minute), ...extra,
    });
  const interrupt = (ledger: RunLedger, handle: string, minute: number) => ledger.recordDelegationInterrupted({
    coordinatorId: 'pm', handle, agentId: 'dev', reason: 'worker-lost', lastObservedAt: at(minute), detectedAt: at(minute),
  });
  const run = (ledger: RunLedger, id: string) => ledger.snapshot().find((record) => record.id === id)!;

  it('closes the original run once as partial when its task is replaced from the next request (the field shape)', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    interrupt(ledger, 'h-old', 1);
    expect(run(ledger, original).status).toBe('open');

    dispatch(ledger, 'h-new', 'origin-b', 2, { replacesHandle: 'h-old', replacementReason: 'The worker was lost.' });
    expect(run(ledger, original)).toMatchObject({
      status: 'closed', closeoutCompletionState: 'partial', closeoutBasis: 'interrupted-work-resolved', endedAt: at(2),
    });
    // A repeated receipt changes nothing, and the replacement's own run is untouched.
    dispatch(ledger, 'h-new', 'origin-b', 3, { replacesHandle: 'h-old', replacementReason: 'The worker was lost.' });
    expect(run(ledger, original).endedAt).toBe(at(2));
    expect(ledger.snapshot().find((record) => record.id !== original)?.status).toBe('open');
  });

  it('waits while another task in the run is still working, and closes when that task is later cancelled', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    dispatch(ledger, 'h-other', 'origin-a', 0);
    interrupt(ledger, 'h-old', 1);
    dispatch(ledger, 'h-new', 'origin-b', 2, { replacesHandle: 'h-old', replacementReason: 'The worker was lost.' });
    expect(run(ledger, original).status).toBe('open');

    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-other', agentId: 'dev', reason: 'owner stopped it', cancelledAt: at(4) });
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'interrupted-work-resolved', endedAt: at(4) });
  });

  // Field test, 2026-09-26: the user pressed Stop on a working delegate (cancelled, which replaces_handle refuses),
  // then asked the PM to redo it; the PM dispatched a new task from the next request and the old run stayed open.
  it('closes a run whose task the user stopped once the coordinator dispatches from the next request', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-old', agentId: 'dev', reason: 'Stopped by user.', cancelledAt: at(1) });
    expect(run(ledger, original).status).toBe('open');

    dispatch(ledger, 'h-new', 'origin-b', 2);
    expect(run(ledger, original)).toMatchObject({
      status: 'closed', closeoutCompletionState: 'partial', closeoutBasis: 'stopped-work-resolved', endedAt: at(2),
    });
    dispatch(ledger, 'h-later', 'origin-c', 3);
    expect(run(ledger, original).endedAt).toBe(at(2));
  });

  it('closes a stopped run when the coordinator answers another request, and keeps it open until then', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-old', agentId: 'dev', reason: 'Stopped by user.', cancelledAt: at(1) });
    // The coordinator may still be working in this run: nothing proves it left.
    expect(run(ledger, original).status).toBe('open');
    ledger.observeMessage({
      id: 'reply', correlationId: 'origin-z', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      payload: { instruction: 'Answered the next request.' }, timestamp: at(3),
    } as never);
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'stopped-work-resolved', endedAt: at(3) });
  });

  // v0.9.93 (the Owner's decision after the field smoke of 2026-10-04): a stop that leaves nothing running ends the
  // job at the stop when the coordinator is idle, under the coordinator's last reply in that job.
  describe('a stop while the coordinator is idle', () => {
    const idle = { host, activeTurnId: () => undefined };
    const reply = (ledger: RunLedger, correlationId: string, minute: number, turnId?: string) => ledger.observeMessage({
      id: `reply-${correlationId}-${minute}`, correlationId, from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      payload: { instruction: 'Dispatched. I will report back.', ...(turnId ? { metadata: { turnId } } : {}) }, timestamp: at(minute),
    } as never);
    const stop = (ledger: RunLedger, handle: string, minute: number) => ledger.recordDelegationCancelled({
      coordinatorId: 'pm', handle, agentId: 'dev', reason: 'Stopped by user.', cancelledAt: at(minute),
    });
    const settle = (ledger: RunLedger, handle: string) => ledger.recordDelegationEvidence({
      handle, agentId: 'dev', outcome: 'tool-activity-recorded',
      evidence: { outcome: 'tool-activity-recorded', completionState: 'complete', changedFiles: [], hadToolActions: true, verification: { ran: false, passed: false }, unrecordedWrites: false },
    });

    it('closes the job at the stop, as partial, under the coordinator\'s last reply in it', () => {
      const ledger = new RunLedger([], idle);
      const original = dispatch(ledger, 'h-1', 'origin-a', 0, { originTurnId: 'turn-dispatch' })!;
      reply(ledger, 'origin-a', 1, 'turn-dispatch');
      // The reply cannot close the run: its task is running.
      expect(run(ledger, original).status).toBe('open');
      stop(ledger, 'h-1', 2);
      expect(run(ledger, original)).toMatchObject({
        status: 'closed', closeoutCompletionState: 'partial', closeoutBasis: 'stopped-work-resolved',
        endedAt: at(2), closingTurnId: 'turn-dispatch',
      });
      expect(ledger.closedRunAnchorFacts()).toEqual([
        { runId: original, coordinatorId: 'pm', closingTurnId: 'turn-dispatch', endedAt: at(2) },
      ]);
      // What the coordinator does afterwards does not move the close or its place.
      reply(ledger, 'origin-z', 3, 'turn-elsewhere');
      expect(run(ledger, original)).toMatchObject({ endedAt: at(2), closingTurnId: 'turn-dispatch' });
    });

    it('takes the latest reply of the run when the coordinator replied more than once', () => {
      const ledger = new RunLedger([], idle);
      const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
      reply(ledger, 'origin-a', 1, 'turn-first');
      reply(ledger, original, 2, 'turn-woken');
      stop(ledger, 'h-1', 3);
      expect(run(ledger, original)).toMatchObject({ status: 'closed', closingTurnId: 'turn-woken' });
    });

    it('leaves the job to the coordinator while the coordinator is in a turn', () => {
      const ledger = new RunLedger([], { host, activeTurnId: () => 'turn-busy' });
      const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
      reply(ledger, 'origin-a', 1, 'turn-dispatch');
      stop(ledger, 'h-1', 2);
      expect(run(ledger, original).status).toBe('open');
      // Its own reply in the run then closes it. The task was stopped all the same, so the run is partial whether
      // the host or the coordinator closed it; only the host's close carries a basis.
      reply(ledger, 'origin-a', 3, 'turn-close');
      expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial', closingTurnId: 'turn-close' });
      expect(run(ledger, original).closeoutBasis).toBeUndefined();

      // v0.9.100: the same when a replacement then finished the stopped task. The unfinished-task rule passes over a
      // superseded task, so the stopped-task rule alone keeps this run partial.
      const replaced = new RunLedger([], { host, activeTurnId: () => 'turn-busy' });
      const replacedRun = dispatch(replaced, 'h-1', 'origin-a', 0)!;
      reply(replaced, 'origin-a', 1, 'turn-dispatch');
      // Its wait timed out and the person stopped it: a stopped task that can still take a decision.
      replaced.recordDelegationEvidence({ handle: 'h-1', agentId: 'dev', outcome: 'timed-out', executionEnded: false, evidence: {
        outcome: 'timed-out', changedFiles: [], hadToolActions: false, verification: { ran: false, passed: false },
        unrecordedWrites: false, completionState: 'not-observed' } });
      stop(replaced, 'h-1', 2);
      dispatch(replaced, 'h-2', 'origin-a', 3);
      // The coordinator's own record: the stopped task was superseded by the new dispatch.
      replaced.recordDisposition({ handle: 'h-1', agentId: 'dev', outcome: 'no-evidence', disposition: 'superseded',
        replacementHandle: 'h-2', reason: 'Stopped; sent again.', recordedAt: at(3) });
      settle(replaced, 'h-2');
      replaced.recordDisposition({ handle: 'h-2', agentId: 'dev', outcome: 'tool-activity-recorded', disposition: 'accepted', recordedAt: at(4) });
      reply(replaced, 'origin-a', 5, 'turn-close');
      expect(run(replaced, replacedRun).delegations[0]).toMatchObject({ state: 'cancelled', dispositions: [expect.objectContaining({ disposition: 'superseded' })] });
      expect(run(replaced, replacedRun)).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial' });
    });

    it('closes a job complete when its coordinator replies complete and nothing was stopped or interrupted', () => {
      const ledger = new RunLedger([], { host, activeTurnId: () => 'turn-busy' });
      const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
      dispatch(ledger, 'h-2', 'origin-a', 0);
      settle(ledger, 'h-1');
      settle(ledger, 'h-2');
      reply(ledger, 'origin-a', 3, 'turn-close');
      expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutCompletionState: 'complete' });

      // One stopped task among settled ones is enough.
      const mixed = new RunLedger([], { host, activeTurnId: () => 'turn-busy' });
      const second = dispatch(mixed, 'h-1', 'origin-a', 0)!;
      dispatch(mixed, 'h-2', 'origin-a', 0);
      settle(mixed, 'h-1');
      stop(mixed, 'h-2', 2);
      reply(mixed, 'origin-a', 3, 'turn-close');
      expect(run(mixed, second)).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial' });
    });

    it('stays open while another task runs, and while a settled result has not reached the coordinator', () => {
      const ledger = new RunLedger([], idle);
      const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
      dispatch(ledger, 'h-2', 'origin-a', 0);
      dispatch(ledger, 'h-3', 'origin-a', 0);
      reply(ledger, 'origin-a', 1, 'turn-dispatch');
      stop(ledger, 'h-1', 2);
      expect(run(ledger, original).status).toBe('open');
      settle(ledger, 'h-2');
      stop(ledger, 'h-3', 3);
      // The coordinator will be woken with h-2's result, and its reply to that is the run's own closeout.
      expect(run(ledger, original).status).toBe('open');

      const delivered = new RunLedger([], idle);
      const second = dispatch(delivered, 'h-2', 'origin-a', 0)!;
      dispatch(delivered, 'h-3', 'origin-a', 0);
      reply(delivered, 'origin-a', 1, 'turn-dispatch');
      settle(delivered, 'h-2');
      delivered.recordDeliveryDelivered('h-2', 'auto-wake', at(2));
      stop(delivered, 'h-3', 3);
      expect(run(delivered, second)).toMatchObject({ status: 'closed', closeoutBasis: 'stopped-work-resolved', endedAt: at(3), closingTurnId: 'turn-dispatch' });
    });

    it('guesses no closing turn: without a placeable reply of the coordinator in the run, the older rule closes it later', () => {
      const ledger = new RunLedger([], idle);
      const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
      stop(ledger, 'h-1', 1);
      expect(run(ledger, original).status).toBe('open');
      reply(ledger, 'origin-z', 2, 'turn-elsewhere');
      expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'stopped-work-resolved', endedAt: at(2), closingTurnId: 'turn-elsewhere' });

      const untagged = new RunLedger([], idle);
      const second = dispatch(untagged, 'h-1', 'origin-a', 0)!;
      reply(untagged, 'origin-a', 1);
      stop(untagged, 'h-1', 2);
      expect(run(untagged, second).status).toBe('open');
    });

    it('does not act for a ledger that cannot tell whether the coordinator is in a turn', () => {
      const ledger = new RunLedger([], { host });
      const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
      reply(ledger, 'origin-a', 1, 'turn-dispatch');
      stop(ledger, 'h-1', 2);
      expect(run(ledger, original).status).toBe('open');
    });

    // Field smoke, 2026-10-04: the worker compacted its context for 47 s before it admitted the task. The dispatch
    // receipt, and with it the run, came after the coordinator's dispatching turn and reply.
    it('gives a run that opens late the turn and the reply that came before it, by exact agent and thread', () => {
      const timing = {
        startedAt: '2026-09-26T09:59:30.000Z', settledAt: '2026-09-26T09:59:50.000Z', durationMs: 20_000, approvalWaitMs: 0,
        phases: {
          queuedMs: 0, hostMs: 1_000, providerWaitMs: 10_000, reasoningMs: 2_000, respondingMs: 3_000, toolMs: 4_000,
          providerWaitCount: 1, longestProviderWaitMs: 10_000,
        },
      };
      const ledger = new RunLedger([], idle);
      // No run holds the thread yet, so the ledger keeps nothing in a run and says so.
      expect(ledger.recordTurn('pm', { turnId: 'turn-dispatch', correlationId: 'origin-a', usageUnitId: 'unit-1', ended: 'completed', timing })).toBe(false);
      ledger.recordTurn('pm', { turnId: 'turn-elsewhere', correlationId: 'origin-other', ended: 'completed', timing });
      ledger.recordTurn('dev', { turnId: 'turn-dev', correlationId: 'origin-a', ended: 'completed', timing });
      reply(ledger, 'origin-a', 0, 'turn-dispatch');
      expect(ledger.snapshot()).toEqual([]);

      const original = dispatch(ledger, 'h-1', 'origin-a', 1, { originTurnId: 'turn-dispatch' })!;
      expect(run(ledger, original).openingTurnId).toBe('turn-dispatch');
      // Only the coordinator's turn on the run's own thread: not its turn on another thread, not another agent's.
      expect(run(ledger, original).turns).toEqual([
        expect.objectContaining({ state: 'recorded', runId: original, turnId: 'turn-dispatch', agentId: 'pm', correlationId: 'origin-a', usageUnitId: 'unit-1' }),
      ]);
      // The reply that came before the run is the coordinator's last reply in it.
      stop(ledger, 'h-1', 2);
      expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'stopped-work-resolved', closingTurnId: 'turn-dispatch' });

      // Taken once: a later run on the same thread does not get the turn again, and another thread's run gets its own.
      const again = dispatch(ledger, 'h-2', 'origin-a', 3)!;
      expect(run(ledger, again).turns).toEqual([]);
      const other = dispatch(ledger, 'h-3', 'origin-other', 4)!;
      expect(run(ledger, other).turns).toEqual([expect.objectContaining({ turnId: 'turn-elsewhere', runId: other })]);
    });
  });

  it('never host-closes a run whose tasks all settled normally, even after the coordinator moved on', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-done', 'origin-a', 0)!;
    ledger.recordDelegationEvidence({
      handle: 'h-done', agentId: 'dev', outcome: 'tool-activity-recorded',
      evidence: { outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true, verification: { ran: false, passed: false }, unrecordedWrites: false },
    });
    dispatch(ledger, 'h-next', 'origin-b', 2);
    expect(run(ledger, original).status).toBe('open');
  });

  it('says in the evidence pack which host closeout it was, and never calls it complete', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-old', agentId: 'dev', reason: 'Stopped by user.', cancelledAt: at(1) });
    dispatch(ledger, 'h-new', 'origin-b', 2);
    const pack = renderRunEvidencePack(run(ledger, original), at(5));
    expect(pack).toContain('- Status: **PARTIAL**');
    expect(pack).toContain('a task in this run was stopped before it finished, the coordinator was idle or had moved on, and no work remains');
    expect(pack).not.toContain('every interrupted task was superseded or abandoned');
  });

  it('keeps the stopped-work basis through persistence', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-old', agentId: 'dev', reason: 'Stopped by user.', cancelledAt: at(1) });
    dispatch(ledger, 'h-new', 'origin-b', 2);
    const restored = new RunLedger(ledger.snapshot());
    expect(restored.snapshot().find((record) => record.id === original)).toMatchObject({ status: 'closed', closeoutBasis: 'stopped-work-resolved' });
  });

  it('leaves a same-run replacement to the run\'s own closeout, which records partial with no host basis', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    interrupt(ledger, 'h-old', 1);
    dispatch(ledger, 'h-new', 'origin-a', 2, { replacesHandle: 'h-old', replacementReason: 'Retry in this turn.' });
    expect(run(ledger, original).status).toBe('open');

    ledger.recordDelegationEvidence({
      handle: 'h-new', agentId: 'dev', outcome: 'tool-activity-recorded',
      evidence: { outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true, verification: { ran: false, passed: false }, unrecordedWrites: false },
    });
    ledger.observeMessage({
      id: 'closeout', correlationId: 'origin-a', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      payload: { instruction: 'Done after the retry.' }, timestamp: at(5),
    } as never);
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutCompletionState: 'partial' });
    expect(run(ledger, original).closeoutBasis).toBeUndefined();
  });

  it('closes an abandoned run once the coordinator ends a turn elsewhere, even when the decision comes later', () => {
    const ledger = new RunLedger();
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    interrupt(ledger, 'h-old', 1);
    // The coordinator answers the next request first; the abandoned decision is recorded afterwards.
    ledger.observeMessage({
      id: 'reply', correlationId: 'origin-z', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      payload: { instruction: 'Started something else.' }, timestamp: at(3),
    } as never);
    expect(run(ledger, original).status).toBe('open');
    ledger.recordDisposition({
      handle: 'h-old', agentId: 'dev', outcome: 'no-evidence', disposition: 'abandoned',
      reason: 'No longer needed.', recordedAt: at(4),
    });
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'interrupted-work-resolved', endedAt: at(4) });
  });

  it('never takes another window\'s newer run as proof, and does after this host dispatches one', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    interrupt(ledger, 'h-old', 1);
    ledger.recordDisposition({
      handle: 'h-old', agentId: 'dev', outcome: 'no-evidence', disposition: 'superseded',
      reason: 'Replaced in the other window.', replacementHandle: 'h-foreign', recordedAt: at(2),
    });
    const otherWindow = new RunLedger([], { host: { hostInstanceId: 'window-2', epoch: 'activation-9' } });
    otherWindow.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-foreign', requestedAgent: 'dev', agentId: 'dev', instruction: 'Other window.',
      originCorrelationId: 'origin-foreign', dispatchedAt: at(3),
    });
    ledger.snapshotForPersistence(otherWindow.snapshot());
    expect(run(ledger, original).status).toBe('open');

    dispatch(ledger, 'h-local', 'origin-c', 5);
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'interrupted-work-resolved' });
  });

  it('keeps the host basis through persistence and drops it from a run that is not closed', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-old', 'origin-a', 0)!;
    interrupt(ledger, 'h-old', 1);
    dispatch(ledger, 'h-new', 'origin-b', 2, { replacesHandle: 'h-old', replacementReason: 'Lost.' });
    const reloaded = new RunLedger(JSON.parse(JSON.stringify(ledger.snapshot())));
    expect(reloaded.get(original)?.closeoutBasis).toBe('interrupted-work-resolved');
    const forged = JSON.parse(JSON.stringify(ledger.snapshot()));
    forged[0].status = 'open';
    expect(new RunLedger(forged).get(original)?.closeoutBasis).toBeUndefined();
  });
});

describe('v0.9.91 turn outcome receipts in the run ledger', () => {
  const receiptFor = (turnId: string, agentId: string, runId: string | undefined, refused = 0): TurnOutcomeReceiptV1 => {
    const turn = new TurnOutcomeAccumulator();
    for (let index = 0; index < refused; index++) {
      turn.use(`call-${index}`);
      turn.result(`call-${index}`, { status: 'refused', observedBy: 'host', reason: 'consent' });
    }
    return turn.finish({
      turnId, agentId, ...(runId ? { runId } : {}), recordedAt: '2026-09-30T10:00:00.000Z', delivery: { kind: 'reply' },
    })!;
  };
  const terminal = (from: string, to: string, correlationId: string, turnOutcome: unknown, type: Message['type'] = 'task.complete') => {
    const sent = message(from, to, type, 'Done.', correlationId);
    sent.payload.metadata = { turnOutcome };
    return sent;
  };
  const dispatched = (ledger: RunLedger) => ledger.recordDelegationDispatched({
    coordinatorId: 'pm', handle: 'h-dev', requestedAgent: 'dev', agentId: 'dev', instruction: 'Do it.', originCorrelationId: 'root',
  });

  it('keeps worker and coordinator receipts in the run the host resolved, before the closeout closes it', () => {
    const ledger = new RunLedger();
    const runId = dispatched(ledger);
    expect(ledger.turnRunId('dev', 'h-dev')).toBe(runId);
    expect(ledger.turnRunId('pm', 'root')).toBe(runId);
    // Membership is the run's own thread or delegation, never an agent id alone.
    expect(ledger.turnRunId('dev', 'root')).toBeUndefined();
    expect(ledger.turnRunId('qa', 'h-dev')).toBeUndefined();

    // The worker's turn had a refused tool: an intermediate fact that cannot change the run's lifecycle.
    const worker = receiptFor('m-dev', 'dev', runId, 1);
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', worker));
    ledger.recordDelegationEvidence({ handle: 'h-dev', agentId: 'dev', outcome: 'verified', evidence });
    const coordinator = receiptFor('m-pm', 'pm', runId);
    ledger.observeMessage(terminal('pm', 'user', 'root', coordinator));

    const run = ledger.get(runId)!;
    expect(run.status).toBe('closed');
    expect(run.turnOutcomes).toEqual([
      { state: 'available', receipt: worker },
      { state: 'available', receipt: coordinator },
    ]);
    // Stored, never read as control state: the closeout is the coordinator's reply, not the receipt.
    expect(run.closeoutCompletionState).toBe('complete');
  });

  it('keeps the receipt a worker-lost error carries, so a dead worker turn is recorded, not missing', () => {
    const ledger = new RunLedger();
    const runId = dispatched(ledger);
    const lost = receiptFor('m-lost', 'dev', runId);
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', lost, 'system.error'));
    expect(ledger.get(runId)!.turnOutcomes).toEqual([{ state: 'available', receipt: lost }]);
  });

  it('keeps no receipt that names another run, another agent, or no run, or arrives on a thread the run does not own', () => {
    const ledger = new RunLedger();
    const runId = dispatched(ledger);
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', receiptFor('m-1', 'dev', 'other-run')));
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', receiptFor('m-2', 'qa', runId)));
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', receiptFor('m-3', 'dev', undefined)));
    ledger.observeMessage(terminal('dev', 'pm', 'unrelated-thread', receiptFor('m-4', 'dev', runId)));
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', { forged: true }));
    expect(ledger.get(runId)!.turnOutcomes).toEqual([]);
  });

  it('turns a different receipt under the same id into a sticky conflict that no later write resolves', () => {
    const ledger = new RunLedger();
    const runId = dispatched(ledger);
    const first = receiptFor('m-dev', 'dev', runId);
    const other = receiptFor('m-dev', 'dev', runId, 1);
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', first));
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', first));
    expect(ledger.get(runId)!.turnOutcomes).toEqual([{ state: 'available', receipt: first }]);
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', other));
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', first));
    expect(ledger.get(runId)!.turnOutcomes).toEqual([
      // The conflict's time comes from the receipts, never from when or where it was merged.
      { state: 'conflict', receiptId: 'turn-outcome:m-dev', observedAt: '2026-09-30T10:00:00.000Z' },
    ]);
  });

  it('merges another window by receipt id: union for new ids, conflict for unequal copies', () => {
    const local = new RunLedger();
    const runId = dispatched(local);
    const shared = receiptFor('m-shared', 'dev', runId);
    local.observeMessage(terminal('dev', 'pm', 'h-dev', shared));
    const external = structuredClone(local.snapshot());
    external[0].turnOutcomes.push({ state: 'available', receipt: receiptFor('m-other-window', 'dev', runId) });
    external[0].turnOutcomes[0] = { state: 'available', receipt: receiptFor('m-shared', 'dev', runId, 2) };

    const merged = local.snapshotForPersistence(external).find((run) => run.id === runId)!;
    expect(merged.turnOutcomes.map((entry) => [entry.state, entry.state === 'available' ? entry.receipt.receiptId : entry.receiptId]))
      .toEqual([['available', 'turn-outcome:m-other-window'], ['conflict', 'turn-outcome:m-shared']]);
    // Merging the same copies again changes nothing: the conflict and its time are stable.
    expect(local.snapshotForPersistence(external).find((run) => run.id === runId)!.turnOutcomes).toEqual(merged.turnOutcomes);
  });

  it('converges on one conflict when two windows hold different receipts under one id, merged in either direction', () => {
    const left = new RunLedger();
    const runId = dispatched(left);
    const right = new RunLedger(left.snapshot());
    const later = { ...receiptFor('m-split', 'dev', runId, 1), recordedAt: '2026-09-30T11:00:00.000Z' };
    left.observeMessage(terminal('dev', 'pm', 'h-dev', receiptFor('m-split', 'dev', runId)));
    right.observeMessage(terminal('dev', 'pm', 'h-dev', later));
    const leftCopy = left.snapshot();
    const rightCopy = right.snapshot();

    const leftThenRight = new RunLedger(leftCopy).snapshotForPersistence(rightCopy).find((run) => run.id === runId)!;
    const rightThenLeft = new RunLedger(rightCopy).snapshotForPersistence(leftCopy).find((run) => run.id === runId)!;
    expect(leftThenRight.turnOutcomes).toEqual([
      { state: 'conflict', receiptId: 'turn-outcome:m-split', observedAt: '2026-09-30T10:00:00.000Z' },
    ]);
    expect(rightThenLeft).toEqual(leftThenRight);
    // A third window holding either receipt, merged in any order, reaches the same conflict.
    expect(new RunLedger(rightCopy).snapshotForPersistence([leftThenRight]).find((run) => run.id === runId)!.turnOutcomes)
      .toEqual(leftThenRight.turnOutcomes);
  });

  it('converges: two windows with disjoint receipts merge to the same entries in either direction, and again', () => {
    const left = new RunLedger();
    const runId = dispatched(left);
    const right = new RunLedger(left.snapshot());
    for (let index = 0; index < 250; index++) {
      const window = index % 2 === 0 ? left : right;
      window.observeMessage(terminal('dev', 'pm', 'h-dev', receiptFor(`m-${index}`, 'dev', runId)));
    }
    // Replaying a terminal message changes nothing, however many receipts the run holds.
    const replayed = terminal('dev', 'pm', 'h-dev', receiptFor('m-249', 'dev', runId));
    right.observeMessage(replayed);
    right.observeMessage(replayed);
    const leftCopy = left.snapshot();
    const rightCopy = right.snapshot();

    const leftThenRight = new RunLedger(leftCopy).snapshotForPersistence(rightCopy).find((run) => run.id === runId)!;
    const rightThenLeft = new RunLedger(rightCopy).snapshotForPersistence(leftCopy).find((run) => run.id === runId)!;
    expect(leftThenRight.turnOutcomes).toHaveLength(250);
    expect(rightThenLeft.turnOutcomes).toEqual(leftThenRight.turnOutcomes);
    expect(leftThenRight.droppedTurnOutcomes).toBe(0);

    const again = new RunLedger([leftThenRight]);
    const twice = again.snapshotForPersistence([rightThenLeft]);
    expect(again.snapshotForPersistence(twice).find((run) => run.id === runId)).toEqual(leftThenRight);
  });

  it('counts stored entries that fail validation once, however often the copies are merged', () => {
    const ledger = new RunLedger();
    const runId = dispatched(ledger);
    ledger.observeMessage(terminal('dev', 'pm', 'h-dev', receiptFor('m-ok', 'dev', runId)));
    const stored = structuredClone(ledger.get(runId)!) as StoredRunRecord;
    (stored.turnOutcomes as unknown[]).push({ state: 'available', receipt: { schemaVersion: 1, receiptId: 'bad' } }, { state: 'mystery' });

    const restored = new RunLedger([stored]);
    expect(restored.get(runId)!.turnOutcomes).toHaveLength(1);
    expect(restored.get(runId)!.droppedTurnOutcomes).toBe(2);
    // The same stored copy merged again, or a second window restoring it, still counts the two entries once.
    restored.snapshotForPersistence([stored]);
    const merged = restored.snapshotForPersistence(new RunLedger([stored]).snapshot());
    expect(merged.find((run) => run.id === runId)!.droppedTurnOutcomes).toBe(2);
  });
});

// v0.9.94: a coordinator the person stops before it has replied in a job leaves no reply for the job to end under.
describe('RunLedger: a coordinator stopped before its first reply', () => {
  const host = { hostInstanceId: 'window-1', epoch: 'activation-1' };
  const at = (minute: number) => `2026-10-08T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const dispatch = (ledger: RunLedger, handle: string, origin: string, minute: number, extra: Record<string, unknown> = {}) =>
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev', instruction: `Task ${handle}`,
      originCorrelationId: origin, dispatchedAt: at(minute), ...extra,
    });
  const run = (ledger: RunLedger, id: string) => ledger.snapshot().find((record) => record.id === id)!;
  const stopTask = (ledger: RunLedger, handle: string, minute: number) => ledger.recordDelegationCancelled({
    coordinatorId: 'pm', handle, agentId: 'dev', reason: 'delegation cancelled by user', cancelledAt: at(minute),
  });
  const terminal = (ledger: RunLedger, type: string, correlationId: string, minute: number, metadata: Record<string, unknown>, text = 'Stopped by user.') =>
    ledger.observeMessage({
      id: `${type}-${correlationId}-${minute}`, correlationId, from: 'pm', to: 'user', type, priority: 'normal',
      payload: { instruction: text, metadata }, timestamp: at(minute),
    } as never);
  const stopCoordinator = (ledger: RunLedger, correlationId: string, minute: number, turnId: string | null = 'turn-request') =>
    terminal(ledger, 'system.error', correlationId, minute, { isError: true, cancelled: true, ...(turnId ? { turnId } : {}) });

  it('ends the job at the stop, as partial, under the stopped turn, when its tasks were stopped with it', () => {
    let activeTurn: string | undefined = 'turn-request';
    const ledger = new RunLedger([], { host, activeTurnId: () => activeTurn });
    const original = dispatch(ledger, 'h-1', 'origin-a', 0, { originTurnId: 'turn-request' })!;
    // The stop cancels the coordinator's dispatch first; its own turn is still held, so nothing closes yet.
    stopTask(ledger, 'h-1', 1);
    expect(run(ledger, original).status).toBe('open');
    activeTurn = undefined;
    stopCoordinator(ledger, 'origin-a', 1);
    expect(run(ledger, original)).toMatchObject({
      status: 'closed', closeoutCompletionState: 'partial', closeoutBasis: 'stopped-work-resolved',
      endedAt: at(1), closingTurnId: 'turn-request',
    });
    expect(ledger.closedRunAnchorFacts()).toEqual([
      { runId: original, coordinatorId: 'pm', closingTurnId: 'turn-request', endedAt: at(1) },
    ]);
    // A later reply to something else neither moves the close nor takes the card.
    terminal(ledger, 'task.complete', 'origin-z', 5, { turnId: 'turn-later' }, 'Answered the next request.');
    expect(run(ledger, original)).toMatchObject({ endedAt: at(1), closingTurnId: 'turn-request' });
  });

  it('keeps the job open while one of its tasks is still running, and ends it under the stopped turn when that task is stopped', () => {
    const ledger = new RunLedger([], { host, activeTurnId: () => undefined });
    const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
    stopCoordinator(ledger, 'origin-a', 1);
    // On a route where a stop of the coordinator leaves its tasks running, the job is not over.
    expect(run(ledger, original).status).toBe('open');
    stopTask(ledger, 'h-1', 4);
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closeoutBasis: 'stopped-work-resolved', endedAt: at(4), closingTurnId: 'turn-request' });
  });

  it('prefers a reply of the coordinator in the job over a later stopped turn', () => {
    const ledger = new RunLedger([], { host, activeTurnId: () => undefined });
    const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
    terminal(ledger, 'task.complete', 'origin-a', 1, { turnId: 'turn-dispatch' }, 'Dispatched. I will report back.');
    stopCoordinator(ledger, original, 2, 'turn-woken');
    stopTask(ledger, 'h-1', 3);
    expect(run(ledger, original)).toMatchObject({ status: 'closed', closingTurnId: 'turn-dispatch' });
  });

  it('does not end a job on an error that is not a stop, on a stop told only in words, or on a stop without a turn', () => {
    const ledger = new RunLedger([], { host, activeTurnId: () => undefined });
    const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
    stopTask(ledger, 'h-1', 1);
    // A failure of the coordinator's turn is not a stop by the person.
    terminal(ledger, 'system.error', 'origin-a', 2, { isError: true, turnId: 'turn-request' }, 'Provider error.');
    expect(run(ledger, original).status).toBe('open');
    // The word in the text, or a value that is not the typed fact, is not the fact.
    terminal(ledger, 'system.error', 'origin-a', 2, { isError: true, cancelled: 'true', turnId: 'turn-request' });
    expect(run(ledger, original).status).toBe('open');
    stopCoordinator(ledger, 'origin-a', 3, null);
    expect(run(ledger, original).status).toBe('open');
    const other = new RunLedger([], { host, activeTurnId: () => undefined });
    const second = dispatch(other, 'h-2', 'origin-b', 0)!;
    stopTask(other, 'h-2', 1);
    stopCoordinator(other, 'origin-b', 2);
    expect(run(other, second).status).toBe('closed');
  });

  it('cannot show the coordinator idle without being told, and then waits', () => {
    const ledger = new RunLedger([], { host });
    const original = dispatch(ledger, 'h-1', 'origin-a', 0)!;
    stopTask(ledger, 'h-1', 1);
    stopCoordinator(ledger, 'origin-a', 1);
    expect(run(ledger, original).status).toBe('open');
  });
});

describe('RunLedger.requestRunFacts', () => {
  const host = { hostInstanceId: 'window-1', epoch: 'activation-1' };
  const at = (minute: number) => `2026-10-08T11:${String(minute).padStart(2, '0')}:00.000Z`;
  const dispatch = (ledger: RunLedger, handle: string, origin: string, extra: Record<string, unknown> = {}) =>
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev', instruction: `Task ${handle}`,
      originCorrelationId: origin, dispatchedAt: at(0), ...extra,
    });

  it('reads the open run of a coordinator\'s thread: its tasks by state and its running handles', () => {
    const ledger = new RunLedger([], { host });
    const runId = dispatch(ledger, 'h-1', 'origin-a')!;
    dispatch(ledger, 'h-2', 'origin-a');
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-2', agentId: 'dev', reason: 'stopped', cancelledAt: at(1) });
    expect(ledger.requestRunFacts('pm', { correlationId: 'origin-a' })).toEqual({
      runId,
      state: 'open',
      tasks: { active: 1, settled: 0, cancelled: 1, interrupted: 0 },
      refusedDispatches: 0,
      policyRefused: 0,
      handles: ['h-1'],
      omittedHandles: 0,
    });
    expect(ledger.requestRunFacts('pm', { runId })?.runId).toBe(runId);
    // Both tasks went to the same teammate: it is named once.
    expect(ledger.runAgentIds(runId)).toEqual(['dev']);
    expect(ledger.runAgentIds('no-such-run')).toEqual([]);
  });

  it('gives no run for another agent, another thread, or a thread whose run has closed', () => {
    const ledger = new RunLedger([], { host });
    const runId = dispatch(ledger, 'h-1', 'origin-a', { originTurnId: 'turn-open' })!;
    expect(ledger.requestRunFacts('dev', { correlationId: 'origin-a' })).toBeUndefined();
    expect(ledger.requestRunFacts('pm', { correlationId: 'origin-b' })).toBeUndefined();
    expect(ledger.requestRunFacts('dev', { runId })).toBeUndefined();
    ledger.recordDelegationEvidence({
      handle: 'h-1', agentId: 'dev', outcome: 'tool-activity-recorded',
      evidence: { outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true, verification: { ran: false, passed: false }, unrecordedWrites: false },
    });
    ledger.observeMessage({
      id: 'close', correlationId: 'origin-a', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      payload: { instruction: 'Done.', metadata: { turnId: 'turn-close' } }, timestamp: at(3),
    } as never);
    // Closed: no longer found by its thread, still found by its id and by the turns it recorded.
    expect(ledger.requestRunFacts('pm', { correlationId: 'origin-a' })).toBeUndefined();
    expect(ledger.requestRunFacts('pm', { runId })).toMatchObject({ state: 'closed', tasks: { active: 0, settled: 1 }, handles: [] });
    expect(ledger.requestRunFacts('pm', { turnId: 'turn-close' })?.runId).toBe(runId);
    expect(ledger.requestRunFacts('pm', { turnId: 'turn-open' })?.runId).toBe(runId);
    expect(ledger.requestRunFacts('pm', { turnId: 'turn-unknown' })).toBeUndefined();
  });
});

// v0.9.101 (G1): a stored contract is re-parsed by the strict parser after a restart. A version 2 contract keeps its
// outputs; a version 1 contract gets none.
describe('v0.9.101 G1: a stored task contract keeps its version and outputs across a restart', () => {
  it('re-parses a version 2 contract with its outputs, and a version 1 contract without any', () => {
    const contractOf = (version: 1 | 2) => compileTaskContract({
      version,
      objective: 'Write the summary.',
      expected_deliverable: 'The summary.',
      effects: { read_files: [], expected_file_effect: 'create' },
      inputs: [],
      ...(version === 2 ? { outputs: [{ output_id: 'summary', path: 'out/summary.docx', kind: 'file', required: true }] } : {}),
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'delegate-required',
    }, 'pm').contract!;
    const ledger = new RunLedger();
    for (const version of [1, 2] as const) {
      ledger.recordDelegationDispatched({
        coordinatorId: 'pm', handle: `h-v${version}`, requestedAgent: 'dev', agentId: 'dev',
        instruction: 'Write it.', contract: contractOf(version), originCorrelationId: 'root-g1',
      });
    }
    const [run] = new RunLedger(ledger.snapshot()).snapshot();
    const stored = (handle: string) => run.delegations.find((delegation) => delegation.handle === handle)?.contract;
    expect(stored('h-v2')).toMatchObject({ version: 2, outputs: [{ outputId: 'summary', path: 'out/summary.docx', kind: 'file', required: true }] });
    expect(stored('h-v1')?.version).toBe(1);
    expect(stored('h-v1')).not.toHaveProperty('outputs');
  });
});

// v0.9.101 (the Owner named it: fix): a contract compiled without expected_deliverable is stored with an empty one,
// which the strict re-parse refused, so a reload silently dropped the task's inputs, outputs and checks.
describe('v0.9.101: every contract the compiler accepted survives a reload', () => {
  it('keeps a contract that named no deliverable, with its requirements, across a restart', () => {
    const compiled = compileTaskContract({
      version: 2,
      objective: 'Translate the contract into a bilingual summary.',
      effects: { read_files: ['source/contract.docx'], expected_file_effect: 'create' },
      inputs: [{ input_id: 'contract', kind: 'workspacePath', path: 'source/contract.docx', purpose: 'The source.', required: true,
        freshness: 'current', provenance: { kind: 'workspace', source_refs: [] } }],
      outputs: [{ output_id: 'summary', path: 'out/summary.docx', kind: 'file', required: true }],
      required_capabilities: { version: 1, capabilities: ['read', 'write'] },
      execution_strategy: 'delegate-required',
    }, 'pm');
    expect(compiled.error).toBeUndefined();
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-no-deliverable', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Write it.', contract: compiled.contract!, originCorrelationId: 'root-reload',
    });
    const [run] = new RunLedger(ledger.snapshot()).snapshot();
    const stored = run.delegations.find((delegation) => delegation.handle === 'h-no-deliverable')?.contract;
    expect(stored).toMatchObject({
      version: 2,
      expectedDeliverable: '',
      inputs: [expect.objectContaining({ inputId: 'contract', path: 'source/contract.docx', required: true })],
      outputs: [{ outputId: 'summary', path: 'out/summary.docx', kind: 'file', required: true }],
    });
  });

  // v0.9.103 (field smoke of d71485c5): a required output a command made is kept as observed on disk, across a reload, and
  // counts as written when a replacement's finished work is judged; one never observed still does not.
  it('keeps a required output observed on disk across a reload and counts it as written; without it the output is missing', () => {
    const workspaceRoot = nodePath.resolve(os.tmpdir(), 'unode-observed-output');
    const compiled = compileTaskContract({
      version: 2, objective: 'Run the long job.', expected_deliverable: 'long-job-done.txt',
      effects: { read_files: [], expected_file_effect: 'create' }, inputs: [],
      outputs: [{ output_id: 'done', path: 'long-job-done.txt', kind: 'file', required: true }],
      required_capabilities: { version: 1, capabilities: ['read', 'write'] }, execution_strategy: 'delegate-required',
    }, 'pm');
    expect(compiled.error).toBeUndefined();
    const settledWith = (handle: string, observed: Array<{ outputId: string; path: string }> | undefined) => {
      const ledger = new RunLedger();
      ledger.recordDelegationDispatched({
        coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev', instruction: 'Run it.', contract: compiled.contract!,
        pathBases: { contract: workspaceRoot, changes: workspaceRoot }, originCorrelationId: `root-${handle}`,
      });
      ledger.recordDelegationEvidence({
        handle, agentId: 'dev', outcome: 'replied-not-verified',
        evidence: { outcome: 'replied-not-verified', completionState: 'complete', changedFiles: [], hadToolActions: true,
          verification: { ran: false, passed: false }, ...(observed ? { outputsObservedOnDisk: observed } : {}) } as any,
      });
      const [run] = new RunLedger(ledger.snapshot()).snapshot();
      return run.delegations.find((delegation) => delegation.handle === handle)!;
    };
    const place = nodePath.join(workspaceRoot, 'long-job-done.txt');
    const observed = settledWith('h-observed', [{ outputId: 'done', path: place }]);
    expect(observed.evidence?.outputsObservedOnDisk).toEqual([{ outputId: 'done', path: place }]);
    expect(finishedRequiredWork(observed)).toBe(true);
    expect(attemptCard({ attempt: observed, role: 'Dev', status: 'done' }).files).toEqual([
      { text: 'Delivered · long-job-done.txt', deliveryPath: 'long-job-done.txt' },
    ]);
    const missing = settledWith('h-missing', undefined);
    expect(missing.evidence?.outputsObservedOnDisk).toBeUndefined();
    expect(finishedRequiredWork(missing)).toBe(false);
    expect(attemptCard({ attempt: missing, role: 'Dev', status: 'done' }).files).toEqual([
      { text: 'Still needed · long-job-done.txt' },
    ]);
    // A stored value of another shape is left out on the way in.
    const odd = settledWith('h-odd', [{ outputId: 7, path: place } as any]);
    expect(odd.evidence?.outputsObservedOnDisk).toBeUndefined();
  });

  // Audit R1 (fd740e81, 85ebb229): a stored contract is re-parsed without a workspace, so an outside input or output,
  // which the compiler names by its absolute path, made the whole contract fail and a reload dropped it.
  const workspace = nodePath.resolve(os.tmpdir(), 'unode-r1-workspace');
  const outsideSource = nodePath.resolve(os.tmpdir(), 'unode-r1-outside', 'lease.docx');
  const outsideFolder = nodePath.resolve(os.tmpdir(), 'unode-r1-outside', 'output');
  const contractCase = (options: { outsideInput: boolean; outsideOutput: boolean; deliverable: boolean }) => compileTaskContract({
    version: 2,
    objective: 'Summarise the lease in both languages.',
    ...(options.deliverable ? { expected_deliverable: 'A bilingual summary document.' } : {}),
    effects: {
      read_files: ['notes/brief.md'],
      write_scope: { folder_access: [
        { path: options.outsideOutput ? outsideFolder : 'out', permission: 'readwrite' },
        { path: 'notes', permission: 'read' },
      ] },
      expected_file_effect: 'create',
    },
    inputs: [{ input_id: 'lease', kind: 'workspacePath', path: options.outsideInput ? outsideSource : 'notes/lease.docx',
      purpose: 'The source lease.', required: true, freshness: 'current', provenance: { kind: 'user-turn', source_refs: ['turn-1'] } }],
    outputs: [{ output_id: 'summary', path: options.outsideOutput ? outsideFolder : 'out', kind: 'directory', required: true }],
    constraints: [{ text: 'Keep the clause numbers.', basis_refs: ['lease'] }],
    coordinator_brief: { text: 'Start with the payment clauses.', basis_refs: ['lease'] },
    review: { input_id: 'lease' },
    delivery: { mode: 'incremental', sections: [{ key: 'terms', title: 'Terms' }, { key: 'summary' }], batch_target: 'one complete section' },
    verification_plan: { sensors: ['command-exit-zero'], none_applies: 'report-no-applicable-sensor' },
    required_capabilities: { version: 1, capabilities: ['read', 'write'] },
    execution_strategy: 'delegate-required',
  }, 'pm', workspace, () => undefined);
  const reloaded = (contract: EffectiveTaskContract, handle: string, edit?: (stored: any) => void) => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Write it.', contract, originCorrelationId: `root-${handle}`,
    });
    const disk = JSON.parse(JSON.stringify(ledger.snapshot()));
    edit?.(disk[0].delegations.find((delegation: any) => delegation.handle === handle).contract);
    const [run] = new RunLedger(disk).snapshot();
    return run.delegations.find((delegation) => delegation.handle === handle);
  };

  for (const options of [
    { name: 'workspace input and output, deliverable stated (control)', outsideInput: false, outsideOutput: false, deliverable: true },
    { name: 'no deliverable', outsideInput: false, outsideOutput: false, deliverable: false },
    { name: 'outside output, deliverable stated', outsideInput: false, outsideOutput: true, deliverable: true },
    { name: 'outside input, deliverable stated', outsideInput: true, outsideOutput: false, deliverable: true },
    { name: 'outside input and output, no deliverable', outsideInput: true, outsideOutput: true, deliverable: false },
  ]) it(`keeps the whole stored contract through a JSON round trip and a restart: ${options.name}`, () => {
    const compiled = contractCase(options);
    expect(compiled.error).toBeUndefined();
    const delegation = reloaded(compiled.contract!, `h-r1-${options.outsideInput}-${options.outsideOutput}-${options.deliverable}`);
    expect(delegation).toBeDefined();
    expect(delegation!.contract).toEqual(compiled.contract);
    if (options.outsideInput) {
      expect(delegation!.contract!.inputs[0]).toMatchObject({ kind: 'workspacePath', path: outsideSource, required: true });
      expect(delegation!.contract!.effects.writeScope!.folderAccess).toContainEqual({ path: outsideSource, permission: 'read' });
    }
    if (options.outsideOutput) expect(delegation!.contract!.outputs).toEqual([{ outputId: 'summary', path: outsideFolder, kind: 'directory', required: true }]);
  });

  it('still drops a stored contract whose outside path is not the spelling the compiler wrote, and keeps the task', () => {
    const compiled = contractCase({ outsideInput: true, outsideOutput: false, deliverable: true });
    const tampered = [nodePath.dirname(outsideSource), '..', 'unode-r1-outside', 'lease.docx'].join(nodePath.sep);
    expect(nodePath.resolve(tampered)).toBe(outsideSource);
    const delegation = reloaded(compiled.contract!, 'h-r1-tampered', (stored) => { stored.inputs[0].path = tampered; });
    expect(delegation).toBeDefined();
    expect(delegation!.contract).toBeUndefined();
    const relative = reloaded(compiled.contract!, 'h-r1-relative-escape', (stored) => { stored.inputs[0].path = '../lease.docx'; });
    expect(relative!.contract).toBeUndefined();
  });
});
