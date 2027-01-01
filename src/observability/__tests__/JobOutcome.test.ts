import { describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { requestEffectPath } from '../../backend/fileWritePolicy';
import { RequestCloseoutAccumulator } from '../../session/RequestCloseoutAccumulator';
import { ResultCardProjection } from '../ResultCardProjection';
import { DOCUMENT_LAYOUT_POLICY } from '../../content/document/DocumentLayoutAdmission';
import type { DelegationEvidenceRecord } from '../../backend/TeamTools';
import type { Message } from '../../types';
import { TurnOutcomeAccumulator } from '../../session/turnOutcomeReceipt';
import type { TurnTiming, TurnTimingPhases } from '../../session/TurnTiming';
import { RunLedger, type RunDelegation, type RunRecord } from '../RunLedger';
import type { RunTurnWork } from '../RunTurnEntries';
import { renderRunEvidencePack } from '../RunEvidencePack';
import {
  JOB_OUTCOME_SECTIONS,
  jobContinuationRequest,
  jobOutcomeId,
  jobOutcomeView,
  projectJobOutcome,
  renderJobOutcomeMarkdown,
  type JobOutcomeProjectionV1,
  type JobUsageLookup,
  type JobUsageUnitFacts,
} from '../JobOutcome';

const at = (second: number): string => new Date(Date.UTC(2026, 9, 4, 10, 0, second)).toISOString();

const PHASES: TurnTimingPhases = {
  queuedMs: 0, hostMs: 1_000, providerWaitMs: 10_000, reasoningMs: 2_000, respondingMs: 3_000, toolMs: 4_000,
  providerWaitCount: 2, longestProviderWaitMs: 7_000,
};

function timing(startSecond: number): TurnTiming & { phases: TurnTimingPhases } {
  return { startedAt: at(startSecond), settledAt: at(startSecond + 20), durationMs: 20_000, approvalWaitMs: 0, phases: { ...PHASES } };
}

const VERIFIED: DelegationEvidenceRecord = {
  outcome: 'verified',
  completionState: 'complete',
  changedFiles: ['src/feature.ts'],
  hadToolActions: true,
  verification: { ran: true, passed: true },
  unrecordedWrites: false,
  verificationPlan: { sensors: ['run-checks'], noneApplies: 'report-no-applicable-sensor' },
  verificationPlanStatus: 'satisfied',
  verificationSensors: [{ kind: 'run-checks', status: 'passed' }],
};

const settled = (unit: Partial<JobUsageUnitFacts> = {}): JobUsageUnitFacts => ({
  state: 'settled', quarantined: false, unattributed: false,
  rows: [{ displayClass: 'exact-route', inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 200, nanoUsd: '710000000' }],
  ...unit,
});

const usageOf = (units: Record<string, JobUsageUnitFacts>): JobUsageLookup => (id) => units[id];

interface Fixture {
  evidence?: DelegationEvidenceRecord | null;
  openingTurnId?: string | null;
  closingType?: 'task.complete' | 'task.partial';
  closingText?: string;
  pmTurn?: boolean;
  workerTurn?: boolean;
  write?: boolean;
  receipt?: (accumulator: TurnOutcomeAccumulator) => void;
  before?: (ledger: RunLedger, runId: string) => void;
}

/** One coordinated run through the ledger's own entry points: a dispatch, a result, both turns and a closing reply. */
function closedRun(fixture: Fixture = {}): RunRecord {
  const ledger = new RunLedger();
  const runId = ledger.recordDelegationDispatched({
    coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review the modules.',
    originCorrelationId: 'origin-1', dispatchedAt: at(10),
    ...(fixture.openingTurnId === null ? {} : { originTurnId: fixture.openingTurnId ?? 'turn-pm' }),
  });
  if (fixture.write !== false) {
    ledger.recordFileChange({ agentId: 'arch', correlationId: 'h-1', path: 'src/feature.ts', before: 'a', after: 'b' });
  }
  fixture.before?.(ledger, runId);
  if (fixture.evidence !== null) {
    const evidence = fixture.evidence ?? VERIFIED;
    ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'arch', outcome: evidence.outcome, evidence });
  }
  if (fixture.workerTurn !== false) {
    ledger.recordTurn('arch', { turnId: 'turn-arch', correlationId: 'h-1', runId, usageUnitId: 'unit-arch', ended: 'completed', timing: timing(11) });
  }
  if (fixture.pmTurn !== false) {
    ledger.recordTurn('pm', { turnId: 'turn-pm', correlationId: 'origin-1', runId, usageUnitId: 'unit-pm', ended: 'completed', timing: timing(0) });
  }
  const accumulator = new TurnOutcomeAccumulator();
  fixture.receipt?.(accumulator);
  const closing: Message = {
    id: 'closing-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: fixture.closingType ?? 'task.complete',
    priority: 'normal', timestamp: at(40),
    payload: {
      instruction: fixture.closingText ?? 'Done.',
      metadata: {
        turnId: 'turn-pm',
        ...(fixture.receipt ? {
          turnOutcome: accumulator.finish({ turnId: 'turn-pm', agentId: 'pm', correlationId: 'origin-1', runId, recordedAt: at(40), delivery: { kind: 'reply' } }),
        } : {}),
      },
    },
  };
  ledger.observeMessage(closing);
  return ledger.get(runId)!;
}

function project(run: RunRecord, units: Record<string, JobUsageUnitFacts> = { 'unit-pm': settled(), 'unit-arch': settled() }): JobOutcomeProjectionV1 {
  const outcome = projectJobOutcome(run.id, run, usageOf(units));
  if (outcome.state !== 'available') throw new Error(`expected an available outcome, got ${outcome.reason}`);
  return outcome;
}

describe('ResultCardProjection', () => {
  const root = path.resolve('fixture-workspace');
  const fixture = (records: RunRecord[]) => {
    let ledger = new RunLedger(records), workspace = root, coordinator = 'pm';
    const names = new Map<string, string>();
    const participantNames = new Map<string, string>();
    const units = new Map<string, JobUsageUnitFacts>();
    const closeouts = new Map<string, ReturnType<RequestCloseoutAccumulator['finish']>>();
    const read = vi.fn((...args: Parameters<RunLedger['jobOutcomeRuns']>) => RunLedger.prototype.jobOutcomeRuns.apply(ledger, args));
    const watchReads = () => vi.spyOn(ledger, 'jobOutcomeRuns').mockImplementation(read);
    watchReads();
    const physical = vi.fn((value: string) => value);
    const inputs = { ledger: () => ledger, workspaceRoot: () => workspace,
      effectPath: requestEffectPath, physicalPath: physical, agentName: id => names.get(id),
      participationName: id => participantNames.get(id) ?? names.get(id) ?? id, coordinatorId: () => coordinator,
      usage: () => id => units.get(id), closeout: (_agent, turn) => closeouts.get(turn) } satisfies ConstructorParameters<typeof ResultCardProjection>[0];
    const cards = new ResultCardProjection(inputs);
    const fresh = (ids: readonly string[]) => {
      const projection = new ResultCardProjection(inputs);
      try { return ids.map(id => projection.jobView(id)); }
      finally { projection.dispose(); }
    };
    return { cards, read, readIds: () => read.mock.calls.map(([id]) => id), fresh, physical, names, participantNames, units, closeouts, ledger: () => ledger,
      replace: (next: RunRecord[]) => { ledger = new RunLedger(next); watchReads(); },
      setRoot: (value: string) => { workspace = value; }, setCoordinator: (value: string) => { coordinator = value; } };
  };

  function namedRun(id: string, parent?: string, second = 10): RunRecord {
    const run = closedRun({ pmTurn: false, workerTurn: false });
    return { ...run, id, startedAt: at(second), correlationIds: parent ? [parent] : ['thread-' + id],
      delegations: [{ ...run.delegations[0], started: true, handle: 'task-' + id, agentId: 'member-' + id }] };
  }

  it('reads no task records on a hit and only the connected requests on a change', () => {
    const first = namedRun('first'), second = namedRun('second', first.id), third = namedRun('third', second.id);
    const other = namedRun('other');
    const foreign = { ...namedRun('foreign', first.id), coordinatorId: 'different-coordinator' };
    const ids = [first, second, third, other, foreign].map(run => run.id);
    const h = fixture([first, second, third, other, foreign]);
    const chains = vi.spyOn(h.ledger(), 'requestRunsOf');
    const before = ids.map(id => h.cards.jobView(id));
    h.read.mockClear();
    chains.mockClear();
    expect(ids.map(id => h.cards.jobView(id))).toEqual(before);
    expect(chains).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();

    const observed = vi.fn(() => ids.map(id => h.cards.jobView(id)));
    h.ledger().onDidChange(observed);
    h.ledger().recordDisposition({ handle: 'task-second', agentId: 'member-second', outcome: 'verified',
      disposition: 'needs-rework', reason: 'Revise this result.', recordedAt: at(45) });
    const after = observed.mock.results[0].value;
    expect(after[1]).not.toEqual(before[1]);
    expect(after[3]).toBe(before[3]);
    expect(after[4]).toBe(before[4]);
    expect(h.readIds()).toEqual(['first', 'second', 'third']);
    expect(chains.mock.results.map(result => result.value.map((run: RunRecord) => run.id)))
      .toEqual([['first', 'second', 'third']]);
    expect(after).toEqual(h.fresh(ids));
    h.participantNames.set('member-second', 'Participant label');
    const named = h.cards.jobView(second.id);
    h.names.set('member-second', 'Renamed member');
    const renamed = h.cards.jobView(second.id);
    expect(renamed).not.toEqual(named);
    expect(JSON.stringify(renamed)).toContain('Renamed member');
    expect([renamed]).toEqual(h.fresh([second.id]));
  });

  it('invalidates the old card when a merge links two already retained requests', () => {
    const first = namedRun('first'), second = namedRun('second', undefined, 20);
    const h = fixture([first, second]);
    const before = h.cards.jobView(first.id);
    h.cards.jobView(second.id);
    h.ledger().mergePersistedRuns([{ ...h.ledger().get(second.id)!, correlationIds: [first.id] }]);

    const after = [first.id, second.id].map(id => h.cards.jobView(id));
    expect(JSON.stringify(before)).not.toContain('member-second');
    expect(JSON.stringify(after[0])).toContain('member-second (worked)');
    expect(after).toEqual(h.fresh([first.id, second.id]));
  });

  it('refreshes the existing card when a newly merged request links to it, then follows changes in either direction', () => {
    const first = namedRun('first'), other = namedRun('other');
    const second = namedRun('second', first.id, 20);
    const h = fixture([first, other]);
    const before = h.cards.jobView(first.id), unrelated = h.cards.jobView(other.id);
    h.ledger().mergePersistedRuns([second]);
    const ids = [first.id, second.id];
    const linked = ids.map(id => h.cards.jobView(id));
    expect(linked[0]).not.toEqual(before);
    expect(linked).toEqual(h.fresh(ids));
    expect(h.cards.jobView(other.id)).toBe(unrelated);
    for (const id of ids) {
      const changed = h.ledger().get(id)!;
      changed.delegations[0].reviewSetsRecovery = 'partial';
      h.ledger().batchChanges(() => h.ledger().mergePersistedRuns([changed]));
      const after = ids.map(runId => h.cards.jobView(runId));
      expect(after).toEqual(h.fresh(ids));
      expect(JSON.stringify(after)).toContain('Review not linked');
    }
  });

  it('checks old links when the ledger prunes a request', () => {
    const first = namedRun('first'), child = namedRun('child', first.id, 11);
    const other = namedRun('other', undefined, 12);
    const filler = Array.from({ length: 97 }, (_, i) => ({ ...other, id: 'filler-' + i, delegations: [] }));
    const h = fixture([first, child, other, ...filler]);
    const ids = [first.id, child.id, other.id];
    const before = ids.map(id => h.cards.jobView(id));
    h.read.mockClear();
    h.ledger().mergePersistedRuns([namedRun('newest', undefined, 80)]);
    const after = ids.map(id => h.cards.jobView(id));
    expect(h.readIds()).toEqual(['first', 'child']);
    expect(after[0].available).toBe(false);
    expect(after[1]).not.toEqual(before[1]);
    expect(after[2]).toBe(before[2]);
    expect(after).toEqual(h.fresh(ids));
  });

  it('checks all cards once after a merge changes their source order without changing records', () => {
    const first = namedRun('first'), second = namedRun('second', first.id, 20), other = namedRun('other', undefined, 30);
    const h = fixture([second, first, other]);
    const ids = [first.id, second.id, other.id];
    const before = ids.map(id => h.cards.jobView(id));
    h.read.mockClear();
    h.ledger().batchChanges(() => h.ledger().mergePersistedRuns([]));
    const after = ids.map(id => h.cards.jobView(id));
    expect(after[0]).not.toEqual(before[0]);
    expect(h.readIds()).toEqual(['first', 'second', 'other']);
    expect(ids.map(id => h.cards.jobView(id))).toEqual(after);
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(after).toEqual(h.fresh(ids));
  });

  it('updates a linked closed card on a progress-only announcement', () => {
    const first = namedRun('first');
    const active = { ...namedRun('active', first.id, 20), status: 'open' as const, endedAt: undefined };
    active.delegations[0] = { ...active.delegations[0], state: 'active', started: undefined, settledAt: undefined };
    const h = fixture([first, active]);
    const before = h.cards.jobView(first.id);
    const changed = vi.fn();
    h.ledger().onDidChange(changed);
    const agentId = 'member-active', handle = 'task-active';
    h.ledger().recordDelegationProgress({ agentId, handle, progress: {
      schemaVersion: 1, agentId, correlationId: handle, backend: 'openai-compat', model: 'fixture',
      startedAt: at(20), settledAt: at(30), durationMs: 10_000, modelRequests: 1, toolCalls: 0,
      fingerprintSequence: [], droppedFingerprintCount: 0, materialProgressCount: 0,
      lastMaterialProgressAt: at(20), longestNoMaterialProgressMs: 10_000, outcome: 'no-framework-evidence',
      hasFinalReply: false, terminalState: 'error-or-unresolved',
    } });
    expect(changed.mock.calls[0]?.slice(0, 2)).toEqual([true, new Set(['active'])]);
    const updated = h.cards.jobView(first.id);
    expect(updated).not.toEqual(before);
    expect([updated]).toEqual(h.fresh([first.id]));
  });

  it('does no work on repeated reads or activity-only changes and rebuilds only the changed run', () => {
    const first = closedRun();
    const second = { ...closedRun(), id: 'another-run', coordinatorId: 'another-coordinator' };
    const h = fixture([first, second]);
    const a = h.cards.jobView(first.id), b = h.cards.jobView(second.id);
    h.read.mockClear();
    for (let index = 0; index < 20; index++) {
      h.ledger().observeMessage({ id: String(index), correlationId: 'h-1', from: 'arch', to: 'pm', type: 'task.status',
        priority: 'low', timestamp: at(45), payload: { instruction: 'Read a file', metadata: { activity: 'Read a file', turnEpoch: 1 } } });
      expect(h.cards.jobView(first.id)).toBe(a);
      expect(h.cards.jobView(second.id)).toBe(b);
    }
    expect(h.read).not.toHaveBeenCalled();
    h.ledger().recordDisposition({ handle: 'h-1', agentId: 'arch', outcome: 'verified', disposition: 'needs-rework',
      reason: 'Revise the result.', recordedAt: at(46) });
    expect(h.cards.jobView(first.id).headline).toContainEqual(expect.objectContaining({ text: '1 task unfinished' }));
    expect(h.cards.jobView(second.id)).toBe(b);
    expect(h.readIds()).toEqual([first.id]);
  });

  it('picks up a later linked run and its participant; unrelated spend does no work', () => {
    const run = closedRun({ before: (ledger, id) => ledger.recordTurn('pm', {
      runId: id, turnId: 'turn-pm', correlationId: 'origin-1', timing: timing(0),
      ended: 'completed', usageUnitId: 'unit-pm', work: { categories: ['read'] },
    }), pmTurn: false });
    const h = fixture([run]);
    const before = h.cards.jobView(run.id);
    h.units.set('unrelated', settled());
    expect(h.cards.jobView(run.id)).toBe(before);
    h.units.set('unit-pm', settled());
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('0.71');
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
    const linked = closedRun();
    linked.id = 'linked-run';
    linked.correlationIds = [run.id];
    linked.delegations = [{ ...linked.delegations[0], handle: 'h-2', agentId: 'extra', started: true }];
    h.replace([run, linked]);
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('extra (worked)');
    h.names.set('extra', 'Renamed teammate');
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('Renamed teammate (worked)');
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
    h.participantNames.set('extra', 'Participant label');
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('Participant label (worked)');
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
    expect(h.cards.jobView(run.id, 'conflict').available).toBe(false);
    h.replace([]);
    expect(h.cards.jobView(run.id).available).toBe(false);
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
  });

  it('refreshes a late turn receipt and a linked review observation', () => {
    const primary = closedRun();
    const linked = closedRun();
    linked.id = 'later-review';
    linked.correlationIds = [primary.id];
    linked.delegations[0].handle = 'review-work';
    const h = fixture([primary, linked]);
    const initial = h.cards.jobView(primary.id);
    const receipt = new TurnOutcomeAccumulator().finish({ turnId: 'turn-pm', agentId: 'pm',
      correlationId: 'origin-1', runId: primary.id, recordedAt: at(40), delivery: { kind: 'reply' } });
    const withReceipt: RunRecord = { ...primary, turnOutcomes: [{ state: 'available', receipt }] };
    h.replace([withReceipt, linked]);
    const received = h.cards.jobView(primary.id);
    expect(received).not.toBe(initial);
    const reviewed = structuredClone(linked);
    reviewed.delegations[0].reviewSetsRecovery = 'partial';
    h.replace([withReceipt, reviewed]);
    expect(JSON.stringify(h.cards.jobView(primary.id))).toContain('Review not linked');
  });

  it('resolves each distinct path once on focus and rebuilds only the card with a retargeted path', () => {
    const file = path.join(root, 'source.txt');
    const shared = path.join(root, 'shared.txt');
    const run = closedRun({ evidence: { ...VERIFIED, changedFiles: [file, shared] }, write: false });
    const second = { ...closedRun({ evidence: { ...VERIFIED, changedFiles: [shared] }, write: false }),
      id: 'another-run', coordinatorId: 'another-coordinator' };
    // The same absolute path occurs in both sources of changed-file evidence.
    run.delegations[0].diffDigest = { algorithm: 'sha256', value: 'a'.repeat(64),
      files: [{ path: file, beforeContentHash: null, afterContentHash: 'b'.repeat(64) }] };
    const h = fixture([run, second]);
    const before = h.cards.jobView(run.id);
    expect(JSON.stringify(before)).toContain('source.txt');
    expect(h.physical.mock.calls).toEqual([[root], [file], [shared]]);
    const other = h.cards.jobView(second.id);
    h.physical.mockClear();
    h.read.mockClear();
    expect(h.cards.refreshPaths()).toBe(false);
    expect(h.physical.mock.calls).toEqual([[root], [file], [shared]]);
    expect(h.cards.jobView(run.id)).toBe(before);
    expect(h.cards.jobView(second.id)).toBe(other);
    expect(h.read).not.toHaveBeenCalled();

    h.physical.mockClear();
    h.physical.mockImplementation(target => target === file ? path.resolve('elsewhere', 'source.txt') : target);
    expect(h.cards.refreshPaths()).toBe(true);
    expect(h.physical.mock.calls).toEqual([[root], [file], [shared]]);
    expect(JSON.stringify(h.cards.jobView(run.id))).not.toContain('source.txt');
    expect(h.cards.jobView(second.id)).toBe(other);
    expect(h.readIds()).toEqual([run.id]);
    expect([h.cards.jobView(run.id), h.cards.jobView(second.id)]).toEqual(h.fresh([run.id, second.id]));
    expect(h.cards.refreshPaths()).toBe(false);

    h.setRoot(path.resolve('elsewhere'));
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('source.txt');
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
  });

  it('rechecks an unavailable resolution once per focus and rebuilds when it recovers', () => {
    const file = path.join(root, 'source.txt');
    const run = closedRun({ evidence: { ...VERIFIED, changedFiles: [file] }, write: false });
    const h = fixture([run]);
    h.physical.mockImplementation(target => {
      if (target === file) throw new Error('Cannot resolve file');
      return target;
    });
    const before = h.cards.jobView(run.id);
    expect(JSON.stringify(before)).not.toContain('source.txt');
    h.physical.mockClear();
    expect(h.cards.refreshPaths()).toBe(false);
    expect(h.physical.mock.calls).toEqual([[root], [file]]);
    expect(h.cards.jobView(run.id)).toBe(before);
    h.physical.mockImplementation(target => target);
    expect(h.cards.refreshPaths()).toBe(true);
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('source.txt');
  });

  it('refreshes closing-turn limits, own files and document receipts from the current record', () => {
    const run = closedRun();
    const h = fixture([run]);
    const builder = new RequestCloseoutAccumulator({ requestId: 'req', rootAgentId: 'pm',
      terminalTurnId: run.closingTurnId!, originTurnId: run.openingTurnId! });
    const record = builder.finish({ terminal: { kind: 'answered' }, recordedAt: at(40), eventsCut: false })!;
    h.closeouts.set(run.closingTurnId!, record);
    const before = h.cards.jobView(run.id);
    const revised = structuredClone(record);
    revised.observations.limits = { coverage: 'complete', tokens: { observed: 12, ceiling: 10 },
      crossings: 1, allowances: 0, decision: 'stopped' };
    h.closeouts.set(run.closingTurnId!, revised);
    expect(h.cards.jobView(run.id).sections).toContainEqual(expect.objectContaining({ title: 'Request limit' }));
    expect(h.cards.jobView(run.id)).not.toBe(before);
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
    revised.observations.changes.files = [{ path: 'own-file.txt', origin: 'own', operation: 'write' }];
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('own-file.txt');
    revised.observations.changes.documents = [{
      kind: 'document-written', version: 1, path: 'result.pdf', format: 'pdf', bytes: 20,
      sha256: 'a'.repeat(64), effect: 'created', template: 'report-v1', blocks: 1, headings: 0, clauses: 0,
      tables: 0, rendererRevision: 2, fontManifestDigest: 'b'.repeat(64), layoutAdmissionPolicy: DOCUMENT_LAYOUT_POLICY,
      layoutWarnings: [],
    }];
    expect(JSON.stringify(h.cards.jobView(run.id))).toContain('result.pdf');
    expect([h.cards.jobView(run.id)]).toEqual(h.fresh([run.id]));
  });

  it('matches fresh cards after each change in a seeded mix', () => {
    const first = closedRun({ evidence: { ...VERIFIED, changedFiles: [path.join(root, 'fixture.txt')] }, write: false });
    const rows = [first, namedRun('second', first.id, 20), namedRun('third', 'second', 30), namedRun('other', undefined, 40)];
    const ids = rows.map(run => run.id);
    const h = fixture(rows);
    for (const id of ids) h.cards.jobView(id);
    const closeout = new RequestCloseoutAccumulator({
      requestId: 'req', rootAgentId: 'pm', terminalTurnId: 'turn-pm', originTurnId: 'turn-pm',
    }).finish({ terminal: { kind: 'answered' }, recordedAt: at(45), eventsCut: false })!;
    let seed = 20261229;
    const next = () => (seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0);
    for (let i = 0; i < 72; i++) {
      const id = ids[next() % ids.length];
      switch (next() % 7) {
        case 0:
          h.units.set('unit-pm', settled({ unattributed: i % 2 === 0 }));
          break;
        case 1:
          h.names.set('arch', 'Reviewer ' + i);
          break;
        case 2:
          h.participantNames.set('member-second', 'Participant ' + i);
          break;
        case 3:
          h.closeouts.set('turn-pm', { ...closeout, observations: { ...closeout.observations,
            limits: { coverage: 'complete', tokens: { observed: i + 10, ceiling: 10 },
              crossings: 1, allowances: 0, decision: 'stopped' } } });
          break;
        case 4:
          h.setRoot(i % 2 === 0 ? root : path.resolve('elsewhere'));
          break;
        case 5: {
          const newRun = namedRun('added-' + i, id, 50 + i);
          h.ledger().mergePersistedRuns([newRun]);
          ids.push(newRun.id);
          break;
        }
        case 6: {
          const run = h.ledger().get(id)!;
          const task = run.delegations[0];
          h.ledger().recordDisposition({ handle: task.handle, agentId: task.agentId,
            outcome: 'verified', disposition: 'needs-rework', reason: 'Revision ' + i, recordedAt: at(80 + i) });
          break;
        }
      }
      expect(ids.map(runId => h.cards.jobView(runId)), `seeded change ${i}`).toEqual(h.fresh(ids));
    }
  });

  it('reuses a frozen Request summary until that record, its exact spend, names or coordinator change', () => {
    const h = fixture([]);
    const builder = new RequestCloseoutAccumulator({ requestId: 'req', rootAgentId: 'pm', terminalTurnId: 'turn', originTurnId: 'turn' });
    builder.route({ agentId: 'pm', backend: 'claude', model: 'sonnet' });
    const record = Object.freeze({ ...builder.finish({ terminal: { kind: 'answered' }, recordedAt: at(40), eventsCut: false })!,
      usageUnitIds: ['unit'] });
    const first = h.cards.summaryView(record);
    expect(h.cards.summaryView(record)).toBe(first);
    h.units.set('other', settled());
    expect(h.cards.summaryView(record)).toBe(first);
    h.units.set('unit', settled());
    const charged = h.cards.summaryView(record);
    expect(charged).not.toBe(first);
    h.names.set('pm', 'Renamed PM');
    const named = h.cards.summaryView(record);
    expect(JSON.stringify(named)).toContain('Renamed PM');
    h.setCoordinator('other');
    const differentCoordinator = h.cards.summaryView(record);
    expect(differentCoordinator).not.toBe(named);
    expect(h.cards.summaryView(Object.freeze({ ...record }))).not.toBe(differentCoordinator);
  });
});

describe('projectJobOutcome', () => {
  it.each([
    { ending: 'failed' as const, work: undefined, count: 1 },
    { ending: 'completed' as const, work: { categories: [], confirmedFileWrite: true } satisfies RunTurnWork, count: 1 },
    { ending: 'completed' as const, work: { categories: ['read'] } satisfies RunTurnWork, count: 2 },
    { ending: 'completed' as const, work: { categories: ['write'], confirmedFileWrite: true } satisfies RunTurnWork, count: 2 },
  ])('requires host PM tool work even when a worker started ($work)', ({ ending, work, count }) => {
    const run = closedRun({ pmTurn: false, workerTurn: false, before: (ledger, runId) => {
      ledger.recordTurn('pm', { runId, turnId: 'turn-pm', correlationId: 'origin-1', timing: timing(0), ended: 'completed', work });
      ledger.recordTurn('arch', { runId, turnId: 'turn-arch', correlationId: 'h-1', timing: timing(11), ended: ending });
    } });
    const line = project(run).participation;
    if (count === 1) expect(line).toBeUndefined();
    else expect(line).toEqual({ text: '2 agents worked on this', tone: 'purple',
      hover: (work?.confirmedFileWrite ? 'pm (wrote)' : 'pm (worked)')
        + ' \u00b7 arch (worked)\nThis counts who took part. It is not a check.' });
  });

  it('counts a started failure, deduplicates attempts and excludes refusal and restored dispatches without start facts', () => {
    const run = closedRun({ pmTurn: false });
    for (const [handle, agentId] of [['repeat', 'arch'], ['failed', 'dev'], ['not-started', 'pending'], ['refused', 'blocked']]) {
      run.delegations.push({ ...run.delegations[0], handle, agentId });
      if (handle !== 'not-started') run.turns.push({ state: 'recorded', runId: run.id, agentId,
        turnId: 'turn-' + handle, correlationId: handle, timing: timing(11), ended: 'failed' });
    }
    run.refusedDispatches.push({ handle: 'refused', taskState: 'not-started', requestedAgent: 'blocked', reason: '', recordedAt: at(30) });
    const restored = new RunLedger([run]).get(run.id)!;
    expect(project(restored).participation).toEqual({ text: '2 agents worked on this', tone: 'purple',
      hover: 'arch (worked) \u00b7 dev (worked)\nThis counts who took part. It is not a check.' });
    run.delegations.find(({ handle }) => handle === 'not-started')!.started = true;
    const admitted = new RunLedger([run]).get(run.id)!;
    expect(project(admitted).participation).toMatchObject({ text: '3 agents worked on this', tone: 'info' });
  });

  it('keeps failed verification and missing output beside the purple participation line', () => {
    const run = closedRun({
      pmTurn: false,
      evidence: {
        ...VERIFIED,
        verificationPlanStatus: 'failed',
        verificationSensors: [{ kind: 'run-checks', status: 'failed' }],
        requiredOutputGap: { written: [], missing: [{ outputId: 'out', path: 'out.md' }] },
      },
      before: (ledger, runId) => ledger.recordTurn('pm', {
        runId, turnId: 'turn-pm', correlationId: 'origin-1', timing: timing(0), ended: 'completed', work: { categories: ['read'] },
      }),
    });
    const view = jobOutcomeView(project(run));
    expect(view.headline.slice(1, 4)).toMatchObject([
      { text: 'Checks failed', tone: 'negative' },
      { text: 'Required output missing', tone: 'negative' },
      { text: '2 agents worked on this', tone: 'purple' },
    ]);
    expect(view.sections.find(({ title }) => title === 'Outcome')?.rows.slice(2, 5)).toMatchObject([
      { label: 'Verification', value: 'Checks failed', tone: 'negative' },
      { label: 'Output', value: 'Required output missing', tone: 'negative' },
      { label: 'Participation', value: '2 agents worked on this', tone: 'purple' },
    ]);
  });

  it.each([
    { checkFailed: false, missingOutput: false },
    { checkFailed: true, missingOutput: false },
    { checkFailed: false, missingOutput: true },
    { checkFailed: true, missingOutput: true },
  ])('shares the request participation label with the Outcome row and both exports (%o)', ({ checkFailed, missingOutput }) => {
    const run = closedRun({ write: false });
    const review = (agentId: string): RunDelegation => {
      const handle = 'review-' + agentId;
      const attemptId = 'attempt-' + agentId;
      const ref = { handle, revision: 1 };
      const settledEventId = 'settlement-' + agentId;
      return {
        ...run.delegations[0], handle, agentId, currentResultRevision: 1,
        evidence: {
          ...VERIFIED,
          ...(checkFailed ? { verificationPlanStatus: 'failed', verificationSensors: [{ kind: 'run-checks', status: 'failed' }] } : {}),
          ...(missingOutput ? { requiredOutputGap: { written: [], missing: [{ outputId: 'out', path: 'out.md' }] } } : {}),
        },
        resultHistory: [{ ref, attemptId, settledEventId, state: 'ready', delivery: 'delivered' }],
        reviewSets: [{
          schemaVersion: 1, reviewSetId: 'review-set-' + agentId, text: 'retained', coverage: 'complete', findings: [],
          result: { ...ref, completionAttemptId: attemptId, settledEventId },
          review: { attemptId, reviewerAgentId: agentId, authorAgentId: 'dev', admission: { policyId: 'fixture', code: 'not-selected' },
            dispatchedAt: at(10), closedAt: at(12) },
        }],
      };
    };
    run.delegations = [review('reader')];
    const turn = (runId: string, agentId: string, correlationId: string, work?: RunTurnWork) => ({
      state: 'recorded' as const, runId, agentId, turnId: 'turn-' + agentId, correlationId, ended: 'completed' as const, timing: timing(0), work,
    });
    run.turns = [turn(run.id, 'reader', 'review-reader')];
    const earlier = { ...run, id: 'earlier-run', delegations: [review('writer')], turns: [
      turn('earlier-run', 'pm', 'origin-1', { categories: ['read'] }),
      turn('earlier-run', 'writer', 'review-writer', { categories: ['write'], confirmedFileWrite: true }),
    ] };
    const requestRuns = [earlier, run];
    const agentName = (id: string) => ({ pm: 'PM', writer: 'Writer', reader: 'Reader' })[id as 'pm' | 'writer' | 'reader'];
    const view = jobOutcomeView(projectJobOutcome(run.id, run, usageOf({}), undefined, requestRuns, agentName));
    const hover = 'PM (worked) \u00b7 Writer (wrote, reviewed) \u00b7 Reader (reviewed)\nThis counts who took part. It is not a check.';
    const text = '3 agents worked on this';
    const tone = 'info';
    const reviewText = 'Review \u00b7 no findings' + (checkFailed ? ' \u00b7 Check failed' : '') + (missingOutput ? ' \u00b7 Required output missing' : '');
    const reviewTone = checkFailed || missingOutput ? 'negative' : 'neutral';
    expect(view.headline.slice(1, 3)).toMatchObject([
      { text: reviewText, tone: reviewTone },
      { text, tone, title: hover },
    ]);
    expect(view.sections.find(({ title }) => title === 'Outcome')?.rows.slice(2, 4)).toMatchObject([
      { label: 'Review', value: reviewText, tone: reviewTone },
      { label: 'Participation', value: text, tone, title: hover },
    ]);
    const markdown = renderJobOutcomeMarkdown(view, at(45));
    expect(markdown).toContain(`**${text}** ${hover.replace('\n', ' ')}`);
    const pack = renderRunEvidencePack(run, at(45), { requestRuns, agentName });
    expect(pack).toContain(`**${text}** ${hover.replace('\n', ' ')}`);
    expect(pack).toContain('**Review \u00b7 no findings');
    for (const exported of [markdown, pack]) expect(exported).not.toMatch(/vscode-charts-(blue|purple)|#3794ff|#b180d7|tone-(info|purple)/);
    expect(jobOutcomeView(project(run)).headline[1]).toMatchObject({ text: expect.stringMatching(/^Review \u00b7 no findings/),
      tone: checkFailed || missingOutput ? 'negative' : 'neutral' });
    run.delegations.unshift(review('writer'));
    run.turns = [...earlier.turns.map(entry => ({ ...entry, runId: run.id })), ...run.turns];
    expect(jobOutcomeView(projectJobOutcome(run.id, run, usageOf({}), undefined, [], agentName)).headline)
      .toContainEqual({ text, tone, title: hover });
    expect(renderRunEvidencePack(run, at(45), { requestRuns: [], agentName })).toContain(`**${text}** ${hover.replace('\n', ' ')}`);
  });

  it('leads with a neutral review result and exposes its automatic check in Checks', () => {
    const run = closedRun({ write: false, evidence: { ...VERIFIED, outcome: 'no-applicable-sensor', changedFiles: [],
      verificationPlan: { sensors: [], noneApplies: 'report-no-applicable-sensor' }, verificationSensors: [],
      verificationPlanStatus: 'no-applicable-sensor', requiredInputCount: 3, requiredInputReadNotObservedCount: 1,
      reviewEvidence: { schemaVersion: 1, state: 'citations-checked', receipt: { schemaVersion: 1,
        findings: { observed: { total: 0, cited: 0 }, 'source-traced': { total: 0, cited: 0 }, inferred: { total: 0, cited: 0 } },
        citations: 0, citedFiles: 0, searches: { complete: 0, partial: 0 }, citedSearchCoverage: 'none', reportedCoverage: 'partial' } } } });
    const view = jobOutcomeView(project(run));
    expect(view.headline.slice(0, 3)).toMatchObject([
      { text: 'Complete', tone: 'neutral' }, { text: 'Review \u00b7 no findings', tone: 'neutral' },
      { text: 'Required inputs read: 2 of 3', tone: 'caution' },
    ]);
    expect(view.sections.find(({ title }) => title === 'Checks')?.rows[0]).toMatchObject({ value: 'No automatic check applies', tone: 'neutral' });
    const markdown = renderJobOutcomeMarkdown(view, at(45));
    expect(markdown).toContain('**Required inputs read: 2 of 3** UnodeAi saw the agent open 2 of the 3 inputs');
    expect(markdown).toContain('**Review \u00b7 no findings** A citation points to the part of a file');
  });

  it('sums known counts once per standing task and omits replaced or retried attempts', () => {
    const run = closedRun({ write: false, evidence: { ...VERIFIED, requiredInputCount: 3, requiredInputReadNotObservedCount: 1,
      reviewEvidence: { schemaVersion: 1, state: 'not-submitted' } } });
    const original = run.delegations[0];
    run.delegations.push(
      { ...original, handle: 'retry', dispatchedAt: at(12), retryOfHandle: original.handle, retryStage: 'firm-retry',
        evidence: { ...VERIFIED, requiredInputCount: 3, requiredInputReadNotObservedCount: 0,
          reviewEvidence: { schemaVersion: 1, state: 'not-submitted' } } },
      { ...original, handle: 'second', dispatchedAt: at(13), evidence: VERIFIED },
      { ...original, handle: 'abandoned', dispatchedAt: at(14), dispositions: [{
        handle: 'abandoned', disposition: 'abandoned', recordedAt: at(20), reason: 'Fixture abandoned',
      }] },
    );
    const view = jobOutcomeView(project(run));
    expect(view.headline).toContainEqual(expect.objectContaining({ text: 'Required inputs read: 3 of 3', tone: 'neutral',
      title: expect.stringContaining('Some tasks have no stored counts.') }));
    expect(view.headline).toContainEqual(expect.objectContaining({ text: 'Reviews recorded: 0 of 1', tone: 'neutral' }));
    expect(view.sections.find(({ title }) => title === 'Review')?.rows).toContainEqual(expect.objectContaining({ value: 'Review evidence not submitted' }));
  });

  it('has no outcome for a run that is not held or not closed, and says which', () => {
    const run = closedRun();
    expect(projectJobOutcome('gone', undefined, usageOf({}))).toEqual({
      schemaVersion: 1, state: 'unavailable', id: 'outcome:gone', runId: 'gone', reason: 'run-not-retained',
    });
    const open = { ...run, status: 'open' as const };
    expect(projectJobOutcome(run.id, open, usageOf({}))).toMatchObject({ state: 'unavailable', reason: 'run-not-closed' });
    const view = jobOutcomeView(projectJobOutcome('gone', undefined, usageOf({})));
    expect(view.available).toBe(false);
    expect(view.headline.map((segment) => segment.text)).toEqual(['Outcome evidence unavailable']);
    // No derived figure survives an unavailable run.
    expect(JSON.stringify(view)).not.toMatch(/\d+ file|checks passed|\$/);
    expect(view.actions).toEqual([]);
  });

  it('projects a complete, verified run from stored facts alone', () => {
    const run = closedRun();
    const outcome = project(run);
    expect(outcome).toMatchObject({
      id: jobOutcomeId(run.id), lifecycle: 'closed', completion: 'complete', humanVerdict: 'unjudged',
      work: { logicalTasks: 1, attempts: 1, retryChains: 0, settled: 1, unfinished: 0, coverage: 'complete' },
      verification: { state: 'verified', checks: { planned: 1, passed: 1, failed: 0, notRun: 0 }, coverage: 'complete' },
      changes: { coverage: 'complete', fileCount: 1, files: ['src/feature.ts'], unrecordedWrites: false },
      remaining: { state: 'none', items: [] },
      approvals: { total: 0 },
    });
    expect(outcome.closeoutBasis).toBeUndefined();
    expect(outcome.usage).toMatchObject({
      state: 'recorded', coverage: 'complete', turns: 2, unitsSettled: 2,
      tokens: { input: 2_000, cachedInput: 800, output: 400 },
      cost: { state: 'single-basis', displayClass: 'exact-route', nanoUsd: '1420000000' },
    });
    expect(outcome.timing).toMatchObject({
      clock: {
        requestAcceptedAt: { state: 'recorded', at: at(0) }, firstDispatchAt: { state: 'recorded', at: at(10) },
        recordOpenedAt: at(10), closedAt: at(40),
      },
      elapsedMs: 40_000, elapsedBasis: 'since-request', timeToFirstDispatchMs: { state: 'recorded', ms: 10_000 },
      phases: { state: 'recorded', coverage: 'complete', turns: 2, dominant: 'provider-wait' },
    });
    const view = jobOutcomeView(outcome);
    expect(view.headline.map((segment) => segment.text)).toEqual([
      'Complete', 'Task checks passed', '1 file changed', '1/1 checks passed', '$1.42 estimated', '40s',
    ]);
    // `Verified` is the Request summary's word for the project's verification command. The checks a task
    // declared are another thing, and the stored state keeps its name.
    expect(view.headline.map((segment) => segment.text)).not.toContain('Verified');
    expect(outcome.verification.state).toBe('verified');
    // Nothing is left over, so the line names no unfinished task.
    expect(view.headline.some((segment) => segment.text.includes('unfinished'))).toBe(false);
    expect(view.sections.map((section) => section.title)).toEqual([...JOB_OUTCOME_SECTIONS]);
  });

  it('never reads Verified out of prose: a reply and a task that say the tests pass change nothing', () => {
    const prose: DelegationEvidenceRecord = {
      outcome: 'replied-not-verified', completionState: 'complete', changedFiles: [], hadToolActions: false,
      verification: { ran: false, passed: false }, unrecordedWrites: false,
    };
    const run = closedRun({ evidence: prose, closingText: 'All tests pass. Verified. 12 files changed. Cost $0.00.', write: false });
    const outcome = project(run);
    expect(outcome.verification.state).toBe('not-run');
    expect(outcome.verification.checks).toEqual({ planned: 0, passed: 0, failed: 0, notRun: 0 });
    expect(outcome.changes.fileCount).toBe(0);
    const text = jobOutcomeView(outcome).headline.map((segment) => segment.text);
    expect(text).toContain('Checks not run');
    expect(text).not.toContain('Verified');
    expect(text).not.toContain('Task checks passed');
  });

  // A command a worker ran is not a task check. A job whose task declared none read `Checks failed · 0/1 checks
  // passed` after a command the host had refused, and would have read `Task checks passed` after any command that
  // exited 0.
  it('takes no check from a command when the task declared none, whatever the command returned', () => {
    for (const passed of [false, true]) {
      const undeclared: DelegationEvidenceRecord = {
        outcome: 'replied-not-verified', completionState: 'complete', changedFiles: ['src/feature.ts'], hadToolActions: true,
        verification: { ran: true, passed, command: 'echo hi', source: 'command-exit-zero' }, unrecordedWrites: false,
      };
      const outcome = project(closedRun({ evidence: undeclared }));
      expect(outcome.verification.state).toBe('not-run');
      expect(outcome.verification.checks).toEqual({ planned: 0, passed: 0, failed: 0, notRun: 0 });
      const text = jobOutcomeView(outcome).headline.map((segment) => segment.text);
      expect(text).toContain('Checks not run');
      expect(text).not.toContain('Checks failed');
      expect(text).not.toContain('Task checks passed');
      expect(text.some((segment) => /\d+\/\d+ checks passed/.test(segment))).toBe(false);
    }
  });

  it('keeps a complete run complete when a tool failed on the way, and names the failure', () => {
    const run = closedRun({
      receipt: (accumulator) => {
        accumulator.use('call-1');
        accumulator.result('call-1', { status: 'failed', observedBy: 'host', failureKind: 'error' });
        accumulator.use('call-2');
        accumulator.result('call-2', { status: 'success', observedBy: 'host' });
      },
    });
    const outcome = project(run);
    expect(outcome.completion).toBe('complete');
    expect(outcome.verification.state).toBe('verified');
    expect(outcome.tools).toMatchObject({ total: 2, success: 1, failed: 1, failureKinds: [{ kind: 'error', count: 1 }] });
    // The worker's turn published no receipt in this fixture, so the count is not presented as the whole job's.
    expect(outcome.tools.coverage).toBe('partial');
  });

  it('says tool outcomes were not recorded when the run has no receipt, never zero tools', () => {
    const outcome = project(closedRun());
    expect(outcome.tools).toMatchObject({ coverage: 'not-recorded', turns: 0, total: 0 });
  });

  it('joins usage through the turn entries, so the coordinator turn that opened the run is counted', () => {
    // A selection by run id would miss this unit: it began before the run existed.
    const outcome = project(closedRun(), { 'unit-pm': settled(), 'unit-arch': settled() });
    expect(outcome.usage).toMatchObject({ state: 'recorded', turns: 2, unitsSettled: 2 });
  });

  it('reports usage as partial when a turn has no settled unit, and as not recorded without turn entries', () => {
    const missing = project(closedRun(), { 'unit-arch': settled() });
    expect(missing.usage).toMatchObject({ state: 'recorded', coverage: 'partial', unitsSettled: 1 });
    const gap = project(closedRun(), { 'unit-pm': settled({ state: 'gap', rows: [] }), 'unit-arch': settled() });
    expect(gap.usage).toMatchObject({ coverage: 'partial' });
    const unattributed = project(closedRun(), { 'unit-pm': settled({ unattributed: true }), 'unit-arch': settled() });
    expect(unattributed.usage).toMatchObject({ coverage: 'partial' });
    // The note says which kind of partial it is, and never "2 of 2 ... the rest is missing".
    const usageNote = (outcome: JobOutcomeProjectionV1) => jobOutcomeView(outcome).sections.find((section) => section.title === 'Usage')!.note!;
    expect(usageNote(missing)).toContain('known for 1 of 2 recorded turn(s); the rest is missing');
    expect(usageNote(unattributed)).toContain('known for all 2 recorded turn(s), but it cannot be shown to be the whole job\'s');
    expect(usageNote(unattributed)).not.toContain('the rest is missing');
    const none = project(closedRun({ pmTurn: false, workerTurn: false }));
    expect(none.usage).toEqual({ state: 'not-recorded' });
    expect(jobOutcomeView(none).headline.map((segment) => segment.text)).toContain('usage not recorded');
    const noWorkerTurn = project(closedRun({ workerTurn: false }));
    expect(noWorkerTurn.usage).toMatchObject({ state: 'recorded', coverage: 'partial' });
  });

  it('shares the subscription estimate label across the job headline, usage row and Markdown copy', () => {
    const usage = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 };
    const withPrice = settled({ rows: [{ ...usage, displayClass: 'api-equivalent', nanoUsd: '110000000' }] });
    const outcome = jobOutcomeView(project(closedRun(), { 'unit-pm': withPrice, 'unit-arch': withPrice }));
    expect(outcome.headline.map(segment => segment.text), 'the priced job headline names the subscription estimate')
      .toContain('~$0.22 Subscription (at API rates)');
    expect(outcome.sections.find(section => section.title === 'Usage')?.rows)
      .toContainEqual({ label: 'Subscription (at API rates)', value: '$0.22 for 30 tokens' });
    const copied = renderJobOutcomeMarkdown(outcome, at(45));
    expect(copied).toContain('Subscription (at API rates)');
    expect(copied).toContain('**$0.22 for 30 tokens**');

    const withoutPrice = settled({ rows: [{ ...usage, displayClass: 'subscription-unpriced' }] });
    const unpriced = jobOutcomeView(project(closedRun(), { 'unit-pm': withoutPrice, 'unit-arch': withoutPrice }));
    expect(unpriced.sections.find(section => section.title === 'Usage')?.rows)
      .toContainEqual({ label: 'Subscription (no per-turn amount)', value: '30 tokens, no price' });
    const unpricedCopy = renderJobOutcomeMarkdown(unpriced, at(45));
    expect(unpricedCopy).not.toContain('Subscription (at API rates)');
    expect(unpricedCopy).toContain('Subscription (no per-turn amount)');

    const billed = settled({ rows: [{ ...usage, displayClass: 'billed', nanoUsd: '500000000' }] });
    const mixed = jobOutcomeView(project(closedRun(), { 'unit-pm': withPrice, 'unit-arch': billed }));
    expect(mixed.headline.map(segment => segment.text)).toContain('cost on mixed basis');
    expect(mixed.sections.find(section => section.title === 'Usage')?.rows).toEqual(expect.arrayContaining([
      { label: 'Billed', value: '$0.50 for 15 tokens' },
      { label: 'Subscription (at API rates)', value: '$0.11 for 15 tokens' },
    ]));
    const mixedCopy = renderJobOutcomeMarkdown(mixed, at(45));
    expect(mixedCopy).toContain('Billed: **$0.50 for 15 tokens**');
    expect(mixedCopy).toContain('Subscription (at API rates): **$0.11 for 15 tokens**');
  });

  it('never adds different cost bases into one amount, and never shows a missing price as zero', () => {
    const mixed = project(closedRun(), {
      'unit-pm': settled({ rows: [{ displayClass: 'billed', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, nanoUsd: '500000000' }] }),
      'unit-arch': settled(),
    });
    expect(mixed.usage).toMatchObject({ cost: { state: 'mixed-basis' } });
    const mixedView = jobOutcomeView(mixed);
    expect(mixedView.headline.map((segment) => segment.text)).toContain('cost on mixed basis');
    expect(mixedView.headline.some((segment) => segment.text.includes('$'))).toBe(false);
    const unpriced = project(closedRun(), {
      'unit-pm': settled({ rows: [{ displayClass: 'unavailable', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 }] }),
      'unit-arch': settled({ rows: [{ displayClass: 'unavailable', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 }] }),
    });
    expect(unpriced.usage).toMatchObject({ cost: { state: 'unavailable' }, tokens: { input: 20, output: 10 } });
    const unpricedView = jobOutcomeView(unpriced);
    expect(unpricedView.headline.map((segment) => segment.text)).toContain('cost unavailable');
    expect(JSON.stringify(unpricedView)).not.toContain('$0');
    // One basis, part of it without a price: no amount at all, because a part-sum would read as the whole.
    const partPriced = project(closedRun(), {
      'unit-pm': settled(),
      'unit-arch': settled({ rows: [{ displayClass: 'exact-route', inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 }] }),
    });
    expect(partPriced.usage).toMatchObject({ cost: { state: 'unavailable' }, rows: [{ displayClass: 'exact-route', tokens: 1_215 }] });
    expect((partPriced.usage as { rows: Array<{ nanoUsd?: string }> }).rows[0].nanoUsd).toBeUndefined();
  });

  it('reports a usage conflict when two turns name one unit or a unit is quarantined', () => {
    const shared = closedRun({
      before: (ledger, runId) => {
        ledger.recordTurn('pm', { turnId: 'turn-mid', correlationId: 'origin-1', runId, usageUnitId: 'unit-pm', ended: 'completed', timing: timing(2) });
      },
    });
    expect(project(shared).usage).toMatchObject({ coverage: 'conflict' });
    const quarantined = project(closedRun(), { 'unit-pm': settled({ quarantined: true }), 'unit-arch': settled() });
    expect(quarantined.usage).toMatchObject({ coverage: 'conflict' });
  });

  it('measures from the first dispatch, and says so, when the opening turn is not recorded', () => {
    const outcome = project(closedRun({ openingTurnId: null }));
    expect(outcome.timing).toMatchObject({
      clock: { requestAcceptedAt: { state: 'not-recorded' } },
      elapsedMs: 30_000, elapsedBasis: 'since-first-dispatch', timeToFirstDispatchMs: { state: 'not-recorded' },
    });
    expect(jobOutcomeView(outcome).headline.at(-1)?.text).toBe('30s since first dispatch');
    // Without the opening turn the turn set cannot be proved whole, so no dominant phase is named.
    expect(outcome.timing.phases).toMatchObject({ state: 'recorded', coverage: 'partial' });
    expect((outcome.timing.phases as { dominant?: string }).dominant).toBeUndefined();
  });

  it('adds agent-turn phases over the turns and keeps them apart from the wall clock', () => {
    const outcome = project(closedRun());
    expect(outcome.timing.phases).toMatchObject({
      state: 'recorded',
      totals: { providerWaitMs: 20_000, toolMs: 8_000, providerWaitCount: 4, longestProviderWaitMs: 7_000 },
    });
    const timingSection = jobOutcomeView(outcome).sections.find((section) => section.title === 'Timing')!;
    expect(timingSection.note).toContain('can exceed the elapsed time');
    expect(timingSection.rows.find((row) => row.label === 'Longest provider wait')?.value).toBe('7s');
  });

  it('aggregates measured compaction and renders it, without adding zero to unmeasured older turns', () => {
    expect(project(closedRun()).timing.phases).not.toHaveProperty('totals.compactingMs');
    const run = closedRun();
    for (const entry of run.turns) {
      if (entry.state !== 'recorded') continue;
      entry.timing.phases.providerWaitMs = 1000;
      entry.timing.phases.longestProviderWaitMs = 1000;
      entry.timing.phases.compactingMs = 9000;
    }
    const outcome = project(run);
    expect(outcome.timing.phases).toMatchObject({ totals: { compactingMs: 18000 }, dominant: 'compacting' });
    const section = jobOutcomeView(outcome).sections.find(section => section.title === 'Timing')!;
    expect(section.rows).toContainEqual({ label: 'Compacting context', value: '18s' });
  });

  it('aggregates native subagent timing with measured coverage rather than treating historical turns as zero', () => {
    const run = closedRun();
    expect(project(run).timing.phases).toMatchObject({ nativeSubagentTurns: 0 });
    expect(project(run).timing.phases).not.toHaveProperty('totals.nativeSubagentMs');
    const recorded = run.turns.filter(entry => entry.state === 'recorded');
    recorded[0].timing.phases.providerWaitMs = 1000;
    recorded[0].timing.phases.longestProviderWaitMs = 1000;
    recorded[0].timing.phases.nativeSubagentMs = 9000;
    let outcome = project(run);
    expect(outcome.timing.phases).toMatchObject({ nativeSubagentTurns: 1, totals: { nativeSubagentMs: 9000 } });
    expect(outcome.timing.phases).not.toHaveProperty('dominant');
    expect(jobOutcomeView(outcome).sections.find(section => section.title === 'Timing')?.rows).toContainEqual({
      label: 'Native subagent coverage', value: '1 of 2 turns', tone: 'caution',
    });
    recorded[1].timing.phases.providerWaitMs = 1000;
    recorded[1].timing.phases.longestProviderWaitMs = 1000;
    recorded[1].timing.phases.nativeSubagentMs = 9000;
    outcome = project(run);
    expect(outcome.timing.phases).toMatchObject({ nativeSubagentTurns: 2, totals: { nativeSubagentMs: 18000 }, dominant: 'native-subagent' });
    expect(jobOutcomeView(outcome).sections.find(section => section.title === 'Timing')?.rows).toContainEqual({
      label: 'Native subagent open', value: '18s',
    });
    expect(renderJobOutcomeMarkdown(jobOutcomeView(outcome), at(40))).toContain('Native subagent open');
  });

  it('counts a host retry as one task, and leaves a run without recorded retry links ungrouped', () => {
    const retried = closedRun({
      before: (ledger) => {
        ledger.recordDelegationDispatched({
          coordinatorId: 'pm', handle: 'h-2', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review the modules.',
          originCorrelationId: 'origin-1', dispatchedAt: at(15), retryOfHandle: 'h-1', retryStage: 'firm-retry',
        });
        ledger.recordDelegationEvidence({ handle: 'h-2', agentId: 'arch', outcome: 'verified', evidence: VERIFIED });
      },
    });
    expect(project(retried).work).toMatchObject({ logicalTasks: 1, attempts: 2, retryChains: 1, settled: 1, coverage: 'complete' });
    const legacy = structuredClone(retried);
    delete legacy.retryTopology;
    for (const delegation of legacy.delegations) {
      delete delegation.retryOfHandle;
      delete delegation.retryStage;
    }
    expect(project(legacy).work).toMatchObject({ logicalTasks: 2, attempts: 2, retryChains: 0, coverage: 'not-recorded' });
  });

  it('does not call a task finished when the host refused a file change it asked for', () => {
    // The worker's turn ended normally and its reply says the file was written. The host's own tool result says
    // the write was refused and never made: the task is not finished, and the job is not complete.
    const refused = closedRun({
      write: false,
      closingText: 'I updated src/feature.ts as asked. Everything is complete.',
      evidence: { ...VERIFIED, outcome: 'tool-activity-recorded', changedFiles: [], verification: { ran: false, passed: false }, refusedEffects: 1 },
    });
    const outcome = project(refused);
    expect(outcome.work).toMatchObject({ settled: 1, unfinished: 1 });
    expect(outcome.remaining).toMatchObject({ state: 'some', items: [{ handle: 'h-1', reason: 'changes-refused' }] });
    const view = jobOutcomeView(outcome, { agentName: (id) => (id === 'arch' ? 'System Architect' : undefined) });
    // The run closes partial (0.9.100), and the unfinished task is said beside it, as for any other.
    expect(view.headline.map((segment) => segment.text).slice(0, 1)).toEqual(['Partial']);
    expect(view.headline.map((segment) => segment.text)).toContain('1 task unfinished');
    expect(view.sections.find((section) => section.title === 'Remaining')?.items)
      .toEqual(['System Architect: had a file change refused and did not make it']);

    // Nothing refused: the same record stands as finished, with or without a file change.
    const clean = project(closedRun({
      write: false,
      evidence: { ...VERIFIED, outcome: 'tool-activity-recorded', changedFiles: [], verification: { ran: false, passed: false } },
    }));
    expect(clean.work.unfinished).toBe(0);
    expect(clean.remaining.items).toEqual([]);
    expect(jobOutcomeView(clean).headline.map((segment) => segment.text).join(' ')).not.toContain('unfinished');
  });

  // The Owner, 2026-11-02 (field T2): "Complete, 1 task unfinished" should not be shown. A coordinator's
  // task.complete over a task it left unfinished closes the run as partial, and only then.
  it('closes a run partial, not Complete, when the coordinator ends it with a task left unfinished', () => {
    const headline = (run: RunRecord) => jobOutcomeView(project(run)).headline.map((segment) => segment.text);
    const decided = (disposition: 'needs-human' | 'rejected' | 'needs-rework' | 'deferred' | 'accepted') => closedRun({
      before: (ledger) => {
        ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'arch', outcome: 'verified', evidence: VERIFIED });
        ledger.recordDisposition({ handle: 'h-1', agentId: 'arch', outcome: 'verified', disposition, reason: 'Decided.', recordedAt: at(20) });
      },
      evidence: null,
    });
    for (const disposition of ['needs-human', 'rejected', 'needs-rework', 'deferred'] as const) {
      const left = decided(disposition);
      expect(left.closeoutCompletionState, disposition).toBe('partial');
      expect(headline(left).slice(0, 1), disposition).toEqual(['Partial']);
      expect(headline(left), disposition).toContain('1 task unfinished');
    }
    // A result the host did not observe: the same.
    expect(closedRun({ evidence: { ...VERIFIED, completionState: 'not-observed' } }).closeoutCompletionState).toBe('partial');
    // An accepted task, and a rejected task whose host retry was accepted, close complete.
    const accepted = decided('accepted');
    expect(accepted.closeoutCompletionState).toBe('complete');
    expect(headline(accepted)[0]).toBe('Complete');
    const retried = closedRun({
      before: (ledger) => {
        ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'arch', outcome: 'verified', evidence: VERIFIED });
        ledger.recordDisposition({ handle: 'h-1', agentId: 'arch', outcome: 'verified', disposition: 'rejected', reason: 'Wrong file.', recordedAt: at(12) });
        ledger.recordDelegationDispatched({
          coordinatorId: 'pm', handle: 'h-2', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review the modules.',
          originCorrelationId: 'origin-1', dispatchedAt: at(15), retryOfHandle: 'h-1', retryStage: 'firm-retry',
        });
        ledger.recordDelegationEvidence({ handle: 'h-2', agentId: 'arch', outcome: 'verified', evidence: VERIFIED });
        ledger.recordDisposition({ handle: 'h-2', agentId: 'arch', outcome: 'verified', disposition: 'accepted', recordedAt: at(20) });
      },
      evidence: null,
    });
    expect(project(retried).work).toMatchObject({ logicalTasks: 1, unfinished: 0 });
    expect(retried.closeoutCompletionState).toBe('complete');
  });

  it('lists interrupted work as remaining and offers a new request for it, not a resume', () => {
    const run = closedRun({
      evidence: null,
      closingType: 'task.partial',
      before: (ledger) => {
        ledger.recordDelegationInterrupted({
          coordinatorId: 'pm', handle: 'h-1', agentId: 'arch', reason: 'worker-lost', lastObservedAt: at(12), detectedAt: at(13),
        });
      },
    });
    const outcome = project(run);
    expect(outcome.completion).toBe('partial');
    expect(outcome.work).toMatchObject({ interrupted: 1, unfinished: 1 });
    expect(outcome.remaining).toMatchObject({ state: 'some', items: [{ handle: 'h-1', reason: 'interrupted' }], closeoutPartial: false });
    expect(outcome.verification).toMatchObject({ state: 'coverage-incomplete', coverage: 'partial' });
    const view = jobOutcomeView(outcome, { agentName: (id) => (id === 'arch' ? 'System Architect' : undefined) });
    expect(view.sections.find((section) => section.title === 'Remaining')?.items).toEqual(['System Architect: interrupted before a result']);
    expect(view.actions.map((action) => action.id)).toContain('continueUnfinished');
    expect(view.headline[0]).toEqual({ text: 'Partial', tone: 'caution' });
    expect(view.headline.map((segment) => segment.text)).toContain('1 task unfinished');
  });

  it('shows a job the host ended at a stop: partial, the stopped task left over, the time measured to the stop', () => {
    const ledger = new RunLedger([], { activeTurnId: () => undefined });
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review the modules.',
      originCorrelationId: 'origin-1', dispatchedAt: at(10), originTurnId: 'turn-pm',
    });
    ledger.recordTurn('pm', { turnId: 'turn-pm', correlationId: 'origin-1', runId, usageUnitId: 'unit-pm', ended: 'completed', timing: timing(0) });
    ledger.observeMessage({
      id: 'dispatch-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(20), payload: { instruction: 'Dispatched. I will report back.', metadata: { turnId: 'turn-pm' } },
    });
    // The person stops the only task while the coordinator is idle. Nobody answers anything afterwards.
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-1', agentId: 'arch', reason: 'Stopped by user.', cancelledAt: at(25) });
    const run = ledger.get(runId)!;
    expect(run).toMatchObject({ status: 'closed', closingTurnId: 'turn-pm', endedAt: at(25) });
    const outcome = project(run, { 'unit-pm': settled() });
    expect(outcome).toMatchObject({ completion: 'partial', closeoutBasis: 'stopped-work-resolved' });
    expect(outcome.work).toMatchObject({ logicalTasks: 1, settled: 0, cancelled: 1, unfinished: 1 });
    expect(outcome.remaining).toMatchObject({ state: 'some', items: [{ handle: 'h-1', reason: 'stopped' }] });
    // From the accepted request to the stop: no waiting for a later request is counted into the job.
    expect(outcome.timing).toMatchObject({ elapsedMs: 25_000, elapsedBasis: 'since-request', clock: { closedAt: at(25) } });
    const view = jobOutcomeView(outcome);
    expect(view.headline.map((segment) => segment.text)).toEqual(expect.arrayContaining(['Partial', '1 task unfinished', '25s']));
    expect(view.sections[0].rows.find((row) => row.label === 'Closed by')?.value).toBe('UnodeAi, after a task was stopped and no work was left running');
    expect(view.actions.map((action) => action.id)).toContain('continueUnfinished');
  });

  // Codex's audit of 2026-10-04: the same stop while the coordinator was still in its turn. Its own reply closes
  // the run, and the card said Complete beside "1 task unfinished".
  it('shows a job the coordinator closed over a stopped task as partial too, with the stopped task left over', () => {
    const ledger = new RunLedger([], { activeTurnId: () => 'turn-pm' });
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review the modules.',
      originCorrelationId: 'origin-1', dispatchedAt: at(10), originTurnId: 'turn-pm',
    });
    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-1', agentId: 'arch', reason: 'Stopped by user.', cancelledAt: at(15) });
    // The coordinator is in a turn, so the host leaves the run to it.
    expect(ledger.get(runId)!.status).toBe('open');
    ledger.recordTurn('pm', { turnId: 'turn-pm', correlationId: 'origin-1', runId, usageUnitId: 'unit-pm', ended: 'completed', timing: timing(0) });
    ledger.observeMessage({
      id: 'closing-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(20), payload: { instruction: 'The review was stopped before it finished.', metadata: { turnId: 'turn-pm' } },
    });
    const run = ledger.get(runId)!;
    expect(run).toMatchObject({ status: 'closed', closingTurnId: 'turn-pm', endedAt: at(20) });
    expect(run.closeoutBasis).toBeUndefined();
    const outcome = project(run, { 'unit-pm': settled() });
    expect(outcome.completion).toBe('partial');
    expect(outcome.work).toMatchObject({ logicalTasks: 1, settled: 0, cancelled: 1, unfinished: 1 });
    // The stopped task accounts for the partial close: the card does not say that nothing does.
    expect(outcome.remaining).toMatchObject({ state: 'some', closeoutPartial: false, items: [{ handle: 'h-1', reason: 'stopped' }] });
    const view = jobOutcomeView(outcome);
    expect(view.headline[0]).toEqual({ text: 'Partial', tone: 'caution' });
    expect(view.headline.map((segment) => segment.text)).toContain('1 task unfinished');
    expect(view.sections[0].rows.find((row) => row.label === 'Closed by')?.value).toBe('The coordinator\'s closing reply');
    expect(view.actions.map((action) => action.id)).toContain('continueUnfinished');
  });

  // Field smoke, 2026-10-04: a worker that admitted its task after the coordinator's dispatching turn had ended.
  it('counts the coordinator\'s dispatching turn when the dispatch was recorded only after that turn had ended', () => {
    const ledger = new RunLedger();
    expect(ledger.recordTurn('pm', { turnId: 'turn-pm', correlationId: 'origin-1', usageUnitId: 'unit-pm', ended: 'completed', timing: timing(0) })).toBe(false);
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review the modules.',
      originCorrelationId: 'origin-1', originTurnId: 'turn-pm', dispatchedAt: at(10),
    });
    ledger.recordFileChange({ agentId: 'arch', correlationId: 'h-1', path: 'src/feature.ts', before: 'a', after: 'b' });
    ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'arch', outcome: VERIFIED.outcome, evidence: VERIFIED });
    ledger.recordTurn('arch', { turnId: 'turn-arch', correlationId: 'h-1', runId, usageUnitId: 'unit-arch', ended: 'completed', timing: timing(21) });
    ledger.recordTurn('pm', { turnId: 'turn-close', correlationId: runId, runId, usageUnitId: 'unit-close', ended: 'completed', timing: timing(42) });
    ledger.observeMessage({
      id: 'closing-reply', correlationId: runId, from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(62), payload: { instruction: 'Done.', metadata: { turnId: 'turn-close' } },
    });
    const outcome = project(ledger.get(runId)!, { 'unit-pm': settled(), 'unit-arch': settled(), 'unit-close': settled() });
    // From the accepted request, with the dispatching turn's usage in the job: nothing is "since first dispatch".
    expect(outcome.timing).toMatchObject({
      elapsedBasis: 'since-request', elapsedMs: 62_000, timeToFirstDispatchMs: { state: 'recorded', ms: 10_000 },
      clock: { requestAcceptedAt: { state: 'recorded', at: at(0) } },
      phases: { state: 'recorded', coverage: 'complete', turns: 3 },
    });
    expect(outcome.usage).toMatchObject({ state: 'recorded', coverage: 'complete', turns: 3, unitsSettled: 3 });
  });

  it('writes a continuation request that names replaces_handle for an interrupted task only', () => {
    const stoppedLedger = new RunLedger([], { activeTurnId: () => undefined });
    const stoppedId = stoppedLedger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-stopped', requestedAgent: 'architect', agentId: 'arch', instruction: 'Review.',
      originCorrelationId: 'origin-1', dispatchedAt: at(10),
    });
    stoppedLedger.observeMessage({
      id: 'dispatch-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(20), payload: { instruction: 'Dispatched.', metadata: { turnId: 'turn-pm' } },
    });
    stoppedLedger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-stopped', agentId: 'arch', reason: 'Stopped by user.', cancelledAt: at(25) });
    const labels = { agentName: (id: string) => (id === 'arch' ? 'System Architect' : undefined) };
    const stopped = jobContinuationRequest(project(stoppedLedger.get(stoppedId)!, {}), labels);
    expect(stopped).toContain('System Architect\'s task was stopped before it returned a result (task handle h-stopped).');
    // The host refuses replaces_handle for a stopped task, so the request must not send the coordinator there.
    expect(stopped).toContain('dispatch it as a new task, without replaces_handle');
    expect(stopped).not.toContain('with replaces_handle set to its handle');
    // Field re-check, 2026-10-04: the coordinator tried to mark the stopped task abandoned, and the host refused.
    expect(stopped).toContain('A stopped task has no result and takes no disposition: do not call record_task_disposition for it.');

    const interrupted = jobContinuationRequest(project(closedRun({
      evidence: null,
      closingType: 'task.partial',
      before: (ledger) => {
        ledger.recordDelegationInterrupted({
          coordinatorId: 'pm', handle: 'h-1', agentId: 'arch', reason: 'worker-lost', lastObservedAt: at(12), detectedAt: at(13),
        });
      },
    })), labels);
    expect(interrupted).toContain('System Architect\'s task was interrupted before it returned a result (task handle h-1).');
    expect(interrupted).toContain('To redo an interrupted task, dispatch it again with replaces_handle set to its handle.');
    expect(interrupted).not.toContain('without replaces_handle');
    // An interrupted task does take a disposition, so nothing about dispositions is said of it.
    expect(interrupted).not.toContain('record_task_disposition');

    const refused = jobContinuationRequest(project(refusedRun(), { 'unit-pm': settled() }), labels);
    expect(refused).toContain('A dispatch to System Architect was refused by team policy before it started (policy reviewers-only).');
    expect(refused).toContain('Do not send a refused dispatch again unchanged');
    expect(refused).not.toContain('replaces_handle');
    expect(refused).not.toContain('record_task_disposition');
  });

  it('lists a dispatch whose teammate did not start under Remaining, apart from a policy refusal, in the card and the continuation', () => {
    const labels = { agentName: (id: string) => ({ arch: 'System Architect', 'codex-reviewer': 'Codex Reviewer' }[id]) };
    const outcome = project(refusedRun({ alsoNotStarted: true }), { 'unit-pm': settled() });
    expect(outcome.completion).toBe('partial');
    expect(outcome.work).toMatchObject({ logicalTasks: 0, refusedBeforeDispatch: 2, policyRefused: 1 });
    expect(outcome.remaining).toMatchObject({
      state: 'some', closeoutPartial: false, omittedBlocked: 0,
      blocked: [{ requested: 'arch', reason: 'policy-refused', policyId: 'reviewers-only' }, { requested: 'codex-reviewer', reason: 'not-started' }],
    });
    const view = jobOutcomeView(outcome, labels);
    const line = view.headline.map((segment) => segment.text);
    expect(line).toEqual(expect.arrayContaining(['Partial', '1 dispatch refused by team policy', '1 dispatch not started']));
    const remaining = view.sections.find((section) => section.title === 'Remaining')!;
    expect(remaining.rows).toEqual([
      { label: 'Unfinished work', value: '0' },
      { label: 'Refused by team policy', value: '1', tone: 'caution' },
      { label: 'Not started', value: '1', tone: 'caution' },
    ]);
    expect(remaining.items).toEqual([
      'System Architect: refused by team policy before it started (policy reviewers-only)',
      'Codex Reviewer: did not start, so it never took this task',
    ]);
    expect(remaining.note).toContain('A dispatch that did not start was taken by no one');
    expect(remaining.note).not.toContain('nothing listed here accounts for it');
    const request = jobContinuationRequest(outcome, labels);
    expect(request).toContain('- A dispatch to Codex Reviewer did not start, so Codex Reviewer never took it. No work was done for it.');
    expect(request).toContain('Do not send a refused dispatch again unchanged');
  });

  // Codex's audit of 78814528, R3-F1: refusals past the listed twenty keep their kind.
  it('counts omitted dispatches that did not start as such, and gives them no team-policy wording', () => {
    const ledger = new RunLedger();
    ledger.observeMessage({
      id: 'closing-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(40), payload: { instruction: 'Dispatched.', metadata: { turnId: 'turn-pm' } },
    });
    for (let index = 0; index < 21; index++) {
      ledger.recordRefusedDispatch({
        coordinatorId: 'pm', handle: `h-not-started-${index}`, requestedAgent: 'codex-reviewer', taskState: 'not-started',
        reason: 'It did not start, so it never took this task.', recordedAt: at(41), originCorrelationId: 'origin-1', originTurnId: 'turn-pm',
      });
    }
    const outcome = project(new RunLedger(ledger.snapshot()).snapshot()[0], {});
    expect(outcome.work).toMatchObject({ refusedBeforeDispatch: 21, policyRefused: 0 });
    expect(outcome.remaining).toMatchObject({ omittedBlocked: 1, omittedNotStarted: 1 });
    const view = jobOutcomeView(outcome);
    const line = view.headline.map((segment) => segment.text);
    expect(line).toContain('21 dispatches not started');
    expect(line.some((text) => text.includes('team policy'))).toBe(false);
    const remaining = view.sections.find((section) => section.title === 'Remaining')!;
    expect(remaining.rows.map((row) => row.label)).toEqual(['Unfinished work', 'Not started']);
    expect(remaining.rows.find((row) => row.label === 'Not started')?.value).toBe('21');
    expect(remaining.note).not.toContain('would be refused again');
    const request = jobContinuationRequest(outcome);
    expect(request).toContain('- 1 more refused dispatch(es) are not listed here.');
    expect(request).not.toContain('team policy');
  });

  it('keeps the team-policy wording for an omitted policy refusal', () => {
    const ledger = new RunLedger();
    for (let index = 0; index < 21; index++) {
      ledger.recordRefusedDispatch({
        coordinatorId: 'pm', handle: `h-${index}`, requestedAgent: 'arch', reason: 'Team policy refused this attempt.',
        taskState: index === 20 ? 'policy-refused' : 'not-started', recordedAt: at(10), originCorrelationId: 'origin-1', originTurnId: 'turn-pm',
      });
    }
    ledger.observeMessage({
      id: 'closing-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(40), payload: { instruction: 'Done.', metadata: { turnId: 'turn-pm' } },
    });
    const outcome = project(ledger.snapshot()[0], {});
    expect(outcome.remaining).toMatchObject({ omittedBlocked: 1, omittedNotStarted: 0 });
    const line = jobOutcomeView(outcome).headline.map((segment) => segment.text);
    expect(line).toEqual(expect.arrayContaining(['1 dispatch refused by team policy', '20 dispatches not started']));
    expect(jobContinuationRequest(outcome)).toContain('Do not send a refused dispatch again unchanged');
  });

  it('gives a job whose only dispatch did not start no team-policy wording', () => {
    const ledger = new RunLedger();
    ledger.observeMessage({
      id: 'closing-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(40), payload: { instruction: 'Dispatched.', metadata: { turnId: 'turn-pm' } },
    });
    ledger.recordRefusedDispatch({
      coordinatorId: 'pm', handle: 'h-not-started', requestedAgent: 'codex-reviewer', taskState: 'not-started',
      reason: 'It did not start, so it never took this task.', recordedAt: at(41), originCorrelationId: 'origin-1', originTurnId: 'turn-pm',
    });
    const run = ledger.snapshot()[0];
    const outcome = project(run, {});
    expect(outcome.completion).toBe('partial');
    const view = jobOutcomeView(outcome);
    expect(view.headline.map((segment) => segment.text)).not.toContain('1 dispatch refused by team policy');
    const remaining = view.sections.find((section) => section.title === 'Remaining')!;
    expect(remaining.rows.map((row) => row.label)).toEqual(['Unfinished work', 'Not started']);
    expect(remaining.note).not.toContain('would be refused again');
    expect(jobContinuationRequest(outcome)).not.toContain('team policy');
  });

  it('never says that nobody was asked when the turns recorded a wait for a person and no approval was recorded', () => {
    const approvals = (run: RunRecord) => jobOutcomeView(project(run)).sections.find((section) => section.title === 'Approvals')!;
    // No approval and no wait: a plain statement of what is recorded.
    expect(approvals(closedRun())).toEqual({ title: 'Approvals', rows: [{ label: 'Approvals', value: 'None recorded' }] });
    // A consent dialog that writes no approval receipt still paused the worker's turn clock for 5 s.
    const asked = closedRun({
      workerTurn: false,
      before: (ledger, runId) => {
        ledger.recordTurn('arch', {
          turnId: 'turn-arch', correlationId: 'h-1', runId, usageUnitId: 'unit-arch', ended: 'completed',
          timing: { startedAt: at(11), settledAt: at(36), durationMs: 20_000, approvalWaitMs: 5_000, phases: { ...PHASES } },
        });
      },
    });
    const section = approvals(asked);
    expect(section.rows).toEqual([{ label: 'Approvals', value: 'None recorded', tone: 'caution' }]);
    expect(section.note).toContain('recorded 5s of waiting for a person');
    expect(section.note).toContain('are not counted here');
    expect(JSON.stringify(section)).not.toContain('None observed');
  });

  /** A run that a refusal by team policy opened: the host started nothing, and the coordinator's reply closed it. */
  function refusedRun(options: { openingTurn?: boolean; thenDispatch?: boolean; alsoNotStarted?: boolean } = {}): RunRecord {
    const ledger = new RunLedger();
    ledger.recordRefusedDispatch({
      coordinatorId: 'pm', handle: 'h-refused', requestedAgent: 'arch', reason: 'Team policy refused this attempt.',
      recordedAt: at(10), originCorrelationId: 'origin-1', taskState: 'policy-refused', policyId: 'reviewers-only',
      ...(options.openingTurn === false ? {} : { originTurnId: 'turn-pm' }),
    });
    // v0.9.106 (retest 3): a teammate whose start was refused (no Codex CLI chosen) never took its dispatch.
    if (options.alsoNotStarted) {
      ledger.recordRefusedDispatch({
        coordinatorId: 'pm', handle: 'h-not-started', requestedAgent: 'codex-reviewer', taskState: 'not-started',
        reason: 'It did not start, so it never took this task. No Codex CLI is selected.', recordedAt: at(11), originCorrelationId: 'origin-1',
      });
    }
    const runId = ledger.openRunIdForCorrelation('pm', 'origin-1')!;
    if (options.thenDispatch) {
      ledger.recordDelegationDispatched({
        coordinatorId: 'pm', handle: 'h-1', requestedAgent: 'developer', agentId: 'dev', instruction: 'Review the modules.',
        originCorrelationId: 'origin-1', dispatchedAt: at(18),
      });
      ledger.recordDelegationEvidence({ handle: 'h-1', agentId: 'dev', outcome: VERIFIED.outcome, evidence: VERIFIED });
    }
    ledger.recordTurn('pm', { turnId: 'turn-pm', correlationId: 'origin-1', runId, usageUnitId: 'unit-pm', ended: 'completed', timing: timing(0) });
    ledger.observeMessage({
      id: 'closing-reply', correlationId: 'origin-1', from: 'pm', to: 'user', type: 'task.complete', priority: 'normal',
      timestamp: at(40), payload: { instruction: 'The team policy did not allow it.', metadata: { turnId: 'turn-pm' } },
    });
    return ledger.get(runId)!;
  }

  it('shows a job whose only dispatch team policy refused as blocked work, and gives it no first dispatch', () => {
    const run = refusedRun();
    expect(run.status).toBe('closed');
    expect(run.delegations).toEqual([]);
    const outcome = project(run, { 'unit-pm': settled() });
    expect(outcome.work).toMatchObject({ logicalTasks: 0, attempts: 0, unfinished: 0, refusedBeforeDispatch: 1, policyRefused: 1 });
    expect(outcome.remaining).toEqual({
      state: 'some', items: [], omittedItems: 0,
      blocked: [{ requested: 'arch', reason: 'policy-refused', policyId: 'reviewers-only' }], omittedBlocked: 0,
      omittedNotStarted: 0, closeoutPartial: false,
    });
    expect(outcome.timing).toMatchObject({
      clock: {
        requestAcceptedAt: { state: 'recorded', at: at(0) }, firstDispatchAt: { state: 'none' },
        recordOpenedAt: at(10), closedAt: at(40),
      },
      elapsedMs: 40_000, elapsedBasis: 'since-request', timeToFirstDispatchMs: { state: 'not-recorded' },
    });
    // v0.9.106 (the Owner, retest 3): no dispatch was taken, so the job reads Partial, and Remaining accounts for it.
    expect(outcome.completion).toBe('partial');
    const view = jobOutcomeView(outcome, { agentName: (id) => (id === 'arch' ? 'System Architect' : undefined) });
    const line = view.headline.map((segment) => segment.text);
    expect(line[0]).toBe('Partial');
    expect(line).toContain('1 dispatch refused by team policy');
    expect(line.some((text) => text.includes('first dispatch') || text.includes('unfinished'))).toBe(false);
    expect(line.at(-1)).toBe('40s');
    const remaining = view.sections.find((section) => section.title === 'Remaining')!;
    expect(remaining.rows).toEqual([
      { label: 'Unfinished work', value: '0' },
      { label: 'Refused by team policy', value: '1', tone: 'caution' },
    ]);
    expect(remaining.items).toEqual(['System Architect: refused by team policy before it started (policy reviewers-only)']);
    expect(remaining.note).toContain('would be refused again');
    // The way on is a new request, the same as for any other work that is left.
    expect(view.actions.map((action) => action.id)).toContain('continueUnfinished');
    const timingRows = view.sections.find((section) => section.title === 'Timing')!.rows;
    expect(timingRows.find((row) => row.label === 'First dispatch')).toEqual({ label: 'First dispatch', value: 'none accepted', tone: 'caution' });
    expect(timingRows.find((row) => row.label === 'Job recorded')).toEqual({ label: 'Job recorded', value: at(10), instant: at(10) });
    const markdown = renderJobOutcomeMarkdown(view, at(59));
    expect(markdown).toContain(`- Job recorded (UTC): **${at(10)}**`);
    expect(markdown).toContain('- First dispatch: **none accepted**');
    expect(timingRows.some((row) => row.label === 'Time to first dispatch')).toBe(false);
  });

  it('measures a job without any dispatch from its record, and says so, when the opening turn is not recorded', () => {
    const outcome = project(refusedRun({ openingTurn: false }), { 'unit-pm': settled() });
    expect(outcome.timing).toMatchObject({
      clock: { requestAcceptedAt: { state: 'not-recorded' }, firstDispatchAt: { state: 'none' } },
      elapsedMs: 30_000, elapsedBasis: 'since-record-opened', timeToFirstDispatchMs: { state: 'not-recorded' },
    });
    const view = jobOutcomeView(outcome);
    expect(view.headline.at(-1)?.text).toBe('30s since the job was recorded');
    expect(JSON.stringify(view)).not.toContain('since first dispatch');
  });

  it('takes the first dispatch from the attempts, not from the refusal that opened the run, and keeps the refusal listed', () => {
    const outcome = project(refusedRun({ thenDispatch: true }), { 'unit-pm': settled() });
    expect(outcome.timing).toMatchObject({
      clock: { firstDispatchAt: { state: 'recorded', at: at(18) }, recordOpenedAt: at(10) },
      elapsedBasis: 'since-request', timeToFirstDispatchMs: { state: 'recorded', ms: 18_000 },
    });
    expect(outcome.work).toMatchObject({ logicalTasks: 1, settled: 1, unfinished: 0, policyRefused: 1 });
    // No link says the later dispatch replaced the refused one, so the refusal is not taken to be resolved.
    expect(outcome.remaining).toMatchObject({ state: 'some', items: [], blocked: [{ requested: 'arch', reason: 'policy-refused' }] });
  });

  it('does not list a refusal that is not a policy refusal as blocked work', () => {
    const run = closedRun({
      before: (ledger) => {
        ledger.recordRefusedDispatch({
          coordinatorId: 'pm', requestedAgent: 'nobody', reason: 'No teammate has that id.', recordedAt: at(11), originCorrelationId: 'origin-1',
        });
      },
    });
    const outcome = project(run);
    expect(outcome.work).toMatchObject({ refusedBeforeDispatch: 1, policyRefused: 0 });
    expect(outcome.remaining).toEqual({ state: 'none', items: [], omittedItems: 0, blocked: [], omittedBlocked: 0, omittedNotStarted: 0, closeoutPartial: false });
  });

  it('drops a path it cannot prove workspace-relative, counts it and bounds the list', () => {
    const many = Array.from({ length: 60 }, (_, index) => `src/file-${String(index).padStart(2, '0')}.ts`);
    const run = closedRun({
      write: false,
      evidence: { ...VERIFIED, changedFiles: [...many, 'C:/Users/someone/secret.txt', '../outside.ts', '<img src=x onerror=alert(1)>.ts'] },
    });
    const outcome = project(run);
    expect(outcome.changes.fileCount).toBe(61);
    expect(outcome.changes.files).toHaveLength(50);
    expect(outcome.changes.omittedFiles).toBe(11);
    expect(outcome.changes.droppedPaths).toBe(2);
    expect(JSON.stringify(outcome)).not.toContain('secret.txt');
    // An evidence list without a complete digest is not a whole list.
    expect(outcome.changes.coverage).toBe('partial');
  });

  it('shows a recorded absolute path inside the workspace by its relative path, and never one outside it', () => {
    // Field, 4c06a304 N1: Codex reports absolute paths, and a file in the workspace came out as Files changed 0, 1 hidden.
    const run = closedRun({ write: false, evidence: { ...VERIFIED, changedFiles: ['C:/ws/n1-approve.txt', 'D:/elsewhere/secret.txt', 'src/kept.ts'] } });
    const inside = (recorded: string) => recorded.startsWith('C:/ws/') ? recorded.slice('C:/ws/'.length) : undefined;
    const outcome = projectJobOutcome(run.id, run, usageOf({ 'unit-pm': settled(), 'unit-arch': settled() }), inside);
    if (outcome.state !== 'available') throw new Error('expected an available outcome');
    expect(outcome.changes.files).toEqual(['n1-approve.txt', 'src/kept.ts']);
    expect(outcome.changes.fileCount).toBe(2);
    expect(outcome.changes.droppedPaths).toBe(1);
    expect(JSON.stringify(outcome)).not.toContain('secret.txt');
    // What the lookup answers is held to the same rule as a recorded relative path.
    const escaping = projectJobOutcome(run.id, run, usageOf({ 'unit-pm': settled(), 'unit-arch': settled() }), () => '../up.txt');
    if (escaping.state !== 'available') throw new Error('expected an available outcome');
    expect(escaping.changes.files).toEqual(['src/kept.ts']);
    expect(escaping.changes.droppedPaths).toBe(2);
  });

  it('says a run with no file changes counts delegated tasks, not the workspace', () => {
    // Field, 4c06a304 T4: the coordinator wrote the report itself, and the line said no file changes were observed.
    const outcome = project(closedRun({ write: false, evidence: { ...VERIFIED, changedFiles: [] } }));
    expect(outcome.changes).toMatchObject({ coverage: 'complete', fileCount: 0 });
    expect(JSON.stringify(jobOutcomeView(outcome))).toContain('no file changes by delegated tasks');
  });

  it('shows a human verdict apart, without letting it change completion or verification', () => {
    const run = closedRun({ evidence: { ...VERIFIED, verificationPlanStatus: 'failed', verificationSensors: [{ kind: 'run-checks', status: 'failed' }], verification: { ran: true, passed: false }, outcome: 'verification-failed' } });
    const judged: RunRecord = {
      ...run,
      verdicts: [{ verdict: 'accepted', approverId: 'owner', recordedAt: at(50), evidenceReviewedAt: at(49), unresolvedItems: [] }],
    };
    const outcome = project(judged);
    expect(outcome.humanVerdict).toBe('accepted');
    expect(outcome.verification.state).toBe('failed');
    expect(jobOutcomeView(outcome).headline[1]).toEqual({ text: 'Checks failed', tone: 'negative' });
  });
});

describe('one view for the card and the report', () => {
  it('writes the report from the same view the card shows, so the two cannot disagree', () => {
    const view = jobOutcomeView(project(closedRun()));
    const markdown = renderJobOutcomeMarkdown(view, at(59));
    for (const segment of view.headline) expect(markdown).toContain(segment.text.replace(/[\\`*_{}\[\]<>|]/g, '\\$&'));
    for (const section of view.sections) {
      expect(markdown).toContain(`## ${section.title}`);
      for (const row of section.rows) {
        expect(markdown).toContain(`${row.label.replace(/[\\`*_{}\[\]<>|]/g, '\\$&')}${row.instant ? ' (UTC)' : ''}: **`);
      }
    }
    expect(markdown).toContain('Host-observed');
    expect(markdown).toContain('Nothing was run, checked or measured again');
  });

  // The Owner, 2026-10-04: exported evidence that states its times in UTC must say that they are UTC.
  it('states every instant in UTC, says so in the report, and marks the rows a card may show in local time', () => {
    const view = jobOutcomeView(project(closedRun()));
    const timingRows = view.sections.find((section) => section.title === 'Timing')!.rows;
    const instants = timingRows.filter((row) => row.instant !== undefined);
    expect(instants.map((row) => row.label)).toEqual(['Request accepted', 'First dispatch', 'Closed']);
    for (const row of instants) {
      expect(row.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(row.instant).toBe(row.value);
    }
    // Durations and counts are not instants, in this section or any other.
    for (const section of view.sections) {
      for (const row of section.rows) {
        if (!instants.includes(row)) expect(row.instant).toBeUndefined();
      }
    }
    const markdown = renderJobOutcomeMarkdown(view, at(59));
    expect(markdown).toContain(`- Report written (UTC): ${at(59)}`);
    expect(markdown).toContain('- Timestamps in this document are UTC (Coordinated Universal Time), in ISO 8601 form with a trailing `Z`. They are not local times.');
    for (const row of instants) expect(markdown).toContain(`- ${row.label} (UTC): **${row.value}**`);
    // Only an instant is called UTC.
    const marked = markdown.split('\n').filter((line) => line.includes('(UTC)'));
    expect(marked).toHaveLength(instants.length + 1);
    expect(view.sections.find((section) => section.title === 'Timing')!.note).toContain('An exported report shows the same instants in UTC.');
  });

  it('states a stored instant that carries an offset as the same instant in UTC', () => {
    const run = closedRun();
    // 18:00:40 at +08:00 is the fixture's own close, 10:00:40 UTC, written the other way.
    const outcome = project({ ...run, endedAt: '2026-10-04T18:00:40.000+08:00' });
    const closed = jobOutcomeView(outcome).sections.find((section) => section.title === 'Timing')!.rows.find((row) => row.label === 'Closed')!;
    expect(closed).toMatchObject({ value: at(40), instant: at(40) });
  });

  it('is a pure function of its inputs: the same run and usage give the same bytes', () => {
    const run = closedRun();
    const units = { 'unit-pm': settled(), 'unit-arch': settled() };
    const first = JSON.stringify(jobOutcomeView(projectJobOutcome(run.id, run, usageOf(units))));
    const second = JSON.stringify(jobOutcomeView(projectJobOutcome(run.id, structuredClone(run), usageOf(structuredClone(units)))));
    expect(second).toBe(first);
  });

  it('offers the spend actions as usage actions that say they do not change the job', () => {
    const view = jobOutcomeView(project(closedRun()));
    expect(view.actions.map((action) => action.id)).toEqual(['reviewChanges', 'openEvidence', 'changeTarget', 'resetCounter']);
    for (const action of view.actions.filter((entry) => entry.section === 'Usage')) {
      expect(action.title).toContain('does not change the job');
    }
  });
});
