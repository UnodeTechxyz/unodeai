import { describe, expect, it } from 'vitest';
import { REVIEW_EVIDENCE_NOT_SUBMITTED, type ReviewEvidenceState } from '../../backend/ReviewEvidence';
import type { ReviewSetV1 } from '../../backend/ReviewFindings';
import type { DelegationEvidenceRecord } from '../../backend/TeamTools';
import { compileTaskContract } from '../../backend/TaskContract';
import { presentDelegationEvidence, reviewDocumentCoverageLine } from '../DelegationEvidencePresentation';
import { RunLedger, type RunDelegation } from '../RunLedger';
import { renderRunEvidencePack } from '../RunEvidencePack';

const at = '2026-12-20T12:00:00.000Z';
const contract = compileTaskContract({
  version: 1, objective: 'Review the draft', expected_deliverable: 'Findings',
  inputs: [{ input_id: 'draft', kind: 'workspacePath', path: 'draft.md', required: true, freshness: 'current',
    purpose: 'Draft', provenance: { kind: 'workspace', source_refs: [] } }],
  constraints: [], dependencies: [], effects: { read_files: [], expected_file_effect: 'none' },
  review: { input_id: 'draft' },
  required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required',
}, 'pm').contract!;
const checked: ReviewEvidenceState = {
  schemaVersion: 1, state: 'citations-checked', receipt: {
    schemaVersion: 1, reportedCoverage: 'partial', citedSearchCoverage: 'none', citations: 5, citedFiles: 1,
    findings: { observed: { total: 1, cited: 1 }, 'source-traced': { total: 4, cited: 4 }, inferred: { total: 1, cited: 0 } },
    searches: { complete: 0, partial: 0 },
  },
};

function task(evidence: Partial<DelegationEvidenceRecord> = {}, extra: Partial<RunDelegation> = {}): RunDelegation {
  return {
    handle: 'task', agentId: 'reader', requestedAgent: 'reader', instruction: 'Review', dispatchedAt: at,
    state: 'settled', dispositions: [], contract,
    evidence: { outcome: 'no-applicable-sensor', completionState: 'complete', changedFiles: [], hadToolActions: true,
      verification: { ran: false, passed: false }, unrecordedWrites: false, verificationPlanStatus: 'no-applicable-sensor',
      reviewEvidence: checked, requiredInputCount: 3, requiredInputReadNotObservedCount: 1, ...evidence },
    ...extra,
  };
}

describe('delegation evidence presentation', () => {
  it('prints the two plain lines above the original protocol fields in the evidence pack', () => {
    const ledger = new RunLedger();
    const review = task();
    const runId = ledger.recordDelegationDispatched({ ...review, coordinatorId: 'pm' });
    ledger.recordDelegationEvidence({ handle: review.handle, agentId: review.agentId, outcome: review.evidence!.outcome, evidence: review.evidence! });
    const restored = new RunLedger(ledger.snapshot());
    const pack = renderRunEvidencePack(restored.get(runId)!, at);
    const summary = pack.indexOf('**Review \u00b7 6 findings, 5 with citations**');
    const inputs = pack.indexOf('**Required inputs read: 2 of 3**');
    const rawVerdict = pack.indexOf('Declared verification-plan result: **no-applicable-sensor**');
    expect(summary).toBeGreaterThan(-1);
    expect(inputs).toBeGreaterThan(summary);
    expect(rawVerdict).toBeGreaterThan(inputs);
    expect(pack).toContain('Required input receipts: declared **3**; read receipt not observed **1**.');
  });

  it('puts recorded review evidence ahead of a check and keeps the receipt tone separate', () => {
    const view = presentDelegationEvidence(task({ outcome: 'verified', verificationPlanStatus: 'satisfied',
      verificationSensors: [{ kind: 'run-checks', status: 'passed' }] }));
    expect(view.headline).toMatchObject({ text: 'Review \u00b7 6 findings, 5 with citations', tone: 'neutral' });
    expect(view.check).toMatchObject({ text: 'Task checks passed', tone: 'positive' });
    expect(view.details).toContain('1 of 1 checks passed');
    expect(view.inputs).toEqual({ text: 'Required inputs read: 2 of 3', tone: 'caution',
      hover: 'UnodeAi saw the agent open 2 of the 3 inputs this task required, in full or in part. Ask the Project Manager about the ones not read.' });
    expect([view.headline?.text, view.inputs?.text, view.check?.text].join(' ')).not.toMatch(/\b(receipt|observed|cited|uncited)\b/i);
  });

  it('keeps a failed check and a missing output visible even when the task verdict has another cause', () => {
    const view = presentDelegationEvidence(task({ outcome: 'required-input-read-not-observed', verificationPlanStatus: 'failed',
      requiredOutputGap: { written: [], missing: [{ outputId: 'out', path: 'out.md' }] } }));
    expect(view.headline).toMatchObject({ text: 'Review \u00b7 6 findings, 5 with citations \u00b7 Check failed \u00b7 Required output missing', tone: 'negative' });
  });

  it.each([
    ['satisfied', 'verified', 'Task checks passed', 'positive'],
    ['failed', 'verification-failed', 'Check failed', 'negative'],
    ['no-applicable-sensor', 'no-applicable-sensor', 'No automatic check applies', 'neutral'],
    ['not-run', 'replied-not-verified', 'Check not run', 'caution'],
  ] as const)('projects a mechanical %s result for legacy work', (verificationPlanStatus, outcome, text, tone) => {
    const view = presentDelegationEvidence(task({ outcome, verificationPlanStatus, reviewEvidence: undefined }, { contract: undefined }));
    expect(view.headline).toMatchObject({ text, tone });
    expect(view.review).toBeUndefined();
  });

  it('uses an unavailable check detail for legacy delivery without a declared result', () => {
    const view = presentDelegationEvidence(task({ outcome: 'tool-activity-recorded', verificationPlanStatus: undefined,
      reviewEvidence: undefined }, { contract: undefined }));
    expect(view.headline).toBeUndefined();
    expect(view.check).toMatchObject({ text: 'No automatic check recorded', tone: 'neutral' });
  });

  it('distinguishes absent submission, unavailable evidence and zero findings', () => {
    expect(presentDelegationEvidence(task({ reviewEvidence: REVIEW_EVIDENCE_NOT_SUBMITTED })).headline?.text).toBe('Review evidence not submitted');
    expect(presentDelegationEvidence(task({ reviewEvidence: undefined })).headline?.text).toBe('Review evidence unavailable');
    const empty = structuredClone(checked);
    for (const count of Object.values(empty.receipt.findings)) { count.total = 0; count.cited = 0; }
    empty.receipt.citations = 0;
    empty.receipt.citedFiles = 0;
    expect(presentDelegationEvidence(task({ reviewEvidence: empty })).headline).toMatchObject({ text: 'Review \u00b7 no findings', tone: 'neutral' });
  });

  it('joins a complete Word review claim only to the delivery evidence of the settled result', () => {
    const complete = structuredClone(checked);
    complete.receipt.reportedCoverage = 'complete';
    const ref = { handle: 'task', revision: 1 };
    const identity = { coordinatorId: 'pm', ref, attemptId: 'review-attempt', settledEventId: 'finished' };
    const docContract = { ...contract, inputs: contract.inputs.map(input => ({ ...input, path: 'draft.docx' })) };
    const exact = { ...identity, state: 'ready' as const, delivery: 'delivered' as const };
    const view = (delivered: number | undefined, evidence = complete, result = exact, receiptAttempt = identity.attemptId) =>
      presentDelegationEvidence(task({ reviewEvidence: evidence, reviewDocumentDelivery: { attemptId: receiptAttempt, required: 3, delivered } },
        { contract: docContract, currentResultRevision: result.ref.revision, resultReservation: identity, resultHistory: [result] })).documentCoverage;

    for (const delivered of [0, 1]) {
      const summary = `Reviewer reported complete coverage. UnodeAi recorded ${delivered} of 3 documents as fully delivered.`;
      expect(view(delivered)).toMatchObject({ text: `Reviewer: complete \u00b7 Delivered: ${delivered} of 3`, summary,
        hover: `${summary} Delivery records show the document text the host handed over. They cannot verify what the reviewer read.` });
    }
    expect(view(undefined)?.text).toBe('Reviewer: complete \u00b7 Evidence unavailable');
    expect(view(3)).toBeUndefined();
    expect(view(1, checked)).toBeUndefined();
    expect(view(1, complete, { ...exact, attemptId: 'different' })).toBeUndefined();
    expect(view(1, complete, { ...exact, ref: { ...ref, revision: 2 } })).toBeUndefined();
    expect(view(1, complete, exact, 'stale-receipt')).toBeUndefined();
  });

  it('uses singular document wording for one required document', () => {
    const summary = 'Reviewer reported complete coverage. UnodeAi recorded 0 of 1 document as fully delivered.';
    expect(reviewDocumentCoverageLine('complete', { attemptId: 'review-attempt', required: 1, delivered: 0 })).toMatchObject({
      text: 'Reviewer: complete \u00b7 Delivered: 0 of 1',
      summary,
      hover: `${summary} Delivery records show the document text the host handed over. They cannot verify what the reviewer read.`,
    });
  });

  it.each([
    ['cancelled', 'complete', 'Review stopped', 'caution'],
    ['settled', 'not-observed', 'Review failed', 'negative'],
    ['settled', 'partial', 'Review incomplete', 'caution'],
  ] as const)('keeps the %s/%s lifecycle visible and shows facts in details', (state, completionState, text, tone) => {
    const view = presentDelegationEvidence(task({ completionState }, { state }));
    expect(view.headline).toMatchObject({ text, tone });
    expect(view.details).toContain('Review \u00b7 6 findings, 5 with citations');
  });

  it('uses terminal counts ahead of timeout counts and omits zero or missing counts', () => {
    const timeout = { requiredInputCount: 3, requiredInputReadNotObservedCount: 2, observedAt: at };
    const terminal = { ...timeout, requiredInputReadNotObservedCount: 0 };
    expect(presentDelegationEvidence(task({ receiptSnapshots: { timeout } }, { state: 'active' })).inputs)
      .toMatchObject({ text: 'At timeout \u00b7 Required inputs read: 1 of 3', tone: 'caution' });
    expect(presentDelegationEvidence(task({ receiptSnapshots: { timeout, terminal } })).inputs)
      .toMatchObject({ text: 'Required inputs read: 3 of 3', tone: 'neutral' });
    expect(presentDelegationEvidence(task({ requiredInputCount: 0, requiredInputReadNotObservedCount: 0 })).inputs).toBeUndefined();
    expect(presentDelegationEvidence(task({ requiredInputCount: undefined })).inputs).toBeUndefined();
  });

  it('counts only the matching revision’s rechecks and warns when the reviewed version changed', () => {
    const refs = ['F1', 'F2', 'F3'].map((findingId) => ({ findingId, reviewSetId: 'original' }));
    const result = { handle: 'task', revision: 1, completionAttemptId: 'a1', settledEventId: 's1' };
    const set: ReviewSetV1 = { schemaVersion: 1, coverage: 'partial', findings: [], reviewSetId: 'recheck', result,
      text: 'retained', review: { attemptId: 'a1', reviewerAgentId: 'reader', admission: { policyId: 'p', code: 'admitted' },
        dispatchedAt: at, closedAt: at, recheckOf: refs, targetChangedAtSettlement: { changedByTeammate: false } },
      rechecks: [{ of: refs[0], status: 'resolved', citations: [] }, { of: refs[1], status: 'unresolved', citations: [] }] };
    const delegation = task({}, { contract: { ...contract, review: { inputId: 'draft', recheckOf: refs } },
      currentResultRevision: 1, reviewSets: [set], resultHistory: [{ ref: { handle: 'task', revision: 1 },
        attemptId: 'a1', settledEventId: 's1', state: 'ready', delivery: 'delivered' }] });
    expect(presentDelegationEvidence(delegation).headline).toMatchObject({
      text: 'Review \u00b7 6 findings, 5 with citations \u00b7 Recheck: 1 resolved, 1 unresolved, 1 not reported \u00b7 Reviewed version changed', tone: 'caution',
    });
    expect(presentDelegationEvidence({ ...delegation, currentResultRevision: 2 }).headline?.text)
      .toBe('Review evidence unavailable \u00b7 Recheck results unavailable');
    expect(presentDelegationEvidence({ ...delegation, reviewSets: [{ ...set, conflict: true }] }).headline?.text)
      .toContain('Recheck results unavailable');
  });
});
