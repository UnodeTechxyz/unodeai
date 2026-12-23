import { isReviewSetV1, sameFindingRef, type ReviewSetV1 } from '../backend/ReviewFindings';
import type { RunDelegation } from './RunLedger';
import type { ReviewCoverage } from '../backend/ReviewEvidence';
import { isTaskDocumentName, type ReviewDocumentDelivery } from '../backend/TaskDocumentRead';

export interface EvidenceLine {
  text: string;
  hover: string;
  tone: 'neutral' | 'caution' | 'negative' | 'positive' | 'info' | 'purple';
}

export const NO_AUTOMATIC_CHECK: EvidenceLine = {
  text: 'No automatic check applies', tone: 'neutral',
  hover: 'This kind of task has no automatic check. This is not a pass and not a failure.',
};
export const CHECK_FAILED: EvidenceLine = {
  text: 'Check failed', tone: 'negative',
  hover: 'UnodeAi recorded a failed automatic check. See the task details.',
};
export const REQUIRED_OUTPUT_MISSING: EvidenceLine = {
  text: 'Required output missing', tone: 'negative',
  hover: 'UnodeAi did not observe the required output where the task specified it. See the task details.',
};

export interface RequiredInputCounts {
  read: number;
  required: number;
  timeoutAt?: string;
}

export function requiredInputsLine(counts: RequiredInputCounts | undefined, missingCounts = false): EvidenceLine | undefined {
  if (!counts || counts.required === 0) return undefined;
  const { read, required, timeoutAt } = counts;
  const missing = read < required;
  const hover = missing
    ? `UnodeAi saw the agent open ${read} of the ${required} inputs this task required, in full or in part. Ask the Project Manager about the ones not read.`
    : 'UnodeAi saw the agent open every input this task required, in full or in part.';
  return {
    text: `${timeoutAt ? 'At timeout \u00b7 ' : ''}Required inputs read: ${read} of ${required}`,
    hover: missingCounts ? `${hover} Some tasks have no stored counts.` : hover,
    tone: missing ? 'caution' : 'neutral',
  };
}

export interface DelegationEvidencePresentation {
  headline?: EvidenceLine;
  review?: EvidenceLine;
  reviewRecorded?: true;
  check?: EvidenceLine;
  output?: EvidenceLine;
  counts?: RequiredInputCounts;
  inputs?: EvidenceLine;
  documentCoverage?: EvidenceLine & { summary: string };
  details: string[];
}

export function reviewDocumentCoverageLine(
  claim: ReviewCoverage | undefined, delivery: ReviewDocumentDelivery | undefined, requiredDocuments = !!delivery,
): DelegationEvidencePresentation['documentCoverage'] {
  if (!requiredDocuments || claim !== 'complete'
    || (delivery && delivery.delivered === delivery.required)) return undefined;
  const count = delivery?.delivered === undefined ? undefined : `${delivery.delivered} of ${delivery.required}`;
  const summary = 'Reviewer reported complete coverage. ' + (count
    ? `UnodeAi recorded ${count} ${delivery?.required === 1 ? 'document' : 'documents'} as fully delivered.`
    : 'Evidence unavailable.');
  return {
    text: `Reviewer: complete \u00b7 ${count ? `Delivered: ${count}` : 'Evidence unavailable'}`,
    summary,
    hover: `${summary} Delivery records show the document text the host handed over. They cannot verify what the reviewer read.`,
    tone: 'caution',
  };
}

function documentCoverageOf(delegation: RunDelegation, set: ReviewSetV1 | undefined): DelegationEvidencePresentation['documentCoverage'] {
  if (delegation.state !== 'settled') return undefined;
  const identity = delegation.resultReservation;
  const result = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision);
  const matched = identity && result && !result.conflict && result.state === 'ready'
    && result.ref.handle === delegation.handle && identity.ref.handle === result.ref.handle && identity.ref.revision === result.ref.revision
    && identity.attemptId === result.attemptId && identity.settledEventId === result.settledEventId;
  const evidence = delegation.evidence;
  const delivery = matched && evidence?.reviewDocumentDelivery?.attemptId === result.attemptId ? evidence.reviewDocumentDelivery : undefined;
  const claim = matched && (!evidence?.reviewDocumentDelivery || delivery) && evidence?.reviewEvidence?.state === 'citations-checked'
    ? evidence.reviewEvidence.receipt.reportedCoverage : set?.coverage;
  const requiredDocuments = !!delivery || delegation.contract?.inputs.some(input => input.required
    && ((input.kind === 'workspacePath' && isTaskDocumentName(input.path))
      || evidence?.documentReads?.inputs.some(document => document.inputId === input.inputId)));
  return reviewDocumentCoverageLine(claim, delivery, requiredDocuments);
}

function retainedReview(delegation: RunDelegation): ReviewSetV1 | undefined {
  const result = delegation.resultHistory?.find((row) => row.ref.revision === delegation.currentResultRevision);
  if (!result || result.conflict || result.state !== 'ready' || result.ref.handle !== delegation.handle) return undefined;
  const matches = delegation.reviewSets?.filter(isReviewSetV1).filter(({ result: linked, review }) =>
    linked.handle === result.ref.handle && linked.revision === result.ref.revision
    && linked.completionAttemptId === result.attemptId && linked.settledEventId === result.settledEventId
    && review.attemptId === result.attemptId && review.reviewerAgentId === delegation.agentId);
  return matches?.length === 1 && !matches[0].conflict ? matches[0] : undefined;
}

/** The standing review set behind a recorded per-task review. Settlement counts alone have no linked set. */
export function recordedReviewSet(delegation: RunDelegation): ReviewSetV1 | undefined {
  if (delegation.state === 'active') return undefined;
  const set = retainedReview(delegation);
  return set && reviewLine(delegation, set).recorded ? set : undefined;
}

function reviewLine(delegation: RunDelegation, set: ReviewSetV1 | undefined): { line?: EvidenceLine; recorded?: true } {
  // Settlement counts describe the dispatched attempt. A later rework reply cannot inherit those findings.
  const evidence = set?.evidenceSnapshot ?? ((delegation.currentResultRevision ?? 1) === 1
    && (delegation.resultReservation?.ref.revision ?? 1) === 1 ? delegation.evidence?.reviewEvidence : undefined);
  const relation = delegation.contract?.review;
  if (!relation && !evidence && !set) return {};
  let text: string;
  let hover: string;
  let recorded: true | undefined;
  if (evidence?.state === 'citations-checked' || (!evidence && set?.text === 'retained')) {
    const receipt = evidence?.state === 'citations-checked' ? evidence.receipt : undefined;
    const categories = receipt && Object.values(receipt.findings);
    const findings = categories?.reduce((sum, value) => sum + value.total, 0) ?? set!.findings.length;
    const withCitations = categories?.reduce((sum, value) => sum + value.cited, 0)
      ?? set!.findings.filter((finding) => finding.citations.length || finding.officeCitations?.length).length;
    text = findings === 0 ? 'Review \u00b7 no findings'
      : `Review \u00b7 ${findings} ${findings === 1 ? 'finding' : 'findings'}, ${withCitations} with citations`;
    hover = 'A citation points to the part of a file a finding relies on. UnodeAi checked each citation against what the reviewer read. The reviewer judged the findings.';
    recorded = true;
  } else if (evidence?.state === 'not-submitted') {
    text = 'Review evidence not submitted';
    hover = 'UnodeAi has no structured review evidence for this attempt. See the task reply.';
  } else {
    text = 'Review evidence unavailable';
    hover = 'The record identifies a review. Its structured evidence is unavailable. See the task reply if retained.';
  }
  const refs = relation?.recheckOf ?? set?.review.recheckOf;
  if (relation?.recheck?.length || refs?.length) {
    const linked = set?.review.recheckOf;
    const rechecks = set?.rechecks ?? [];
    if (refs?.length && linked?.length === refs.length && refs.every((ref) => linked.some((other) => sameFindingRef(ref, other)))
      && rechecks.every((row) => refs.some((ref) => sameFindingRef(ref, row.of))
        && rechecks.filter((other) => sameFindingRef(row.of, other.of)).length === 1)) {
      const resolved = rechecks.filter((row) => row.status === 'resolved').length;
      const unresolved = rechecks.length - resolved;
      const missing = refs.length - rechecks.length;
      const parts = [resolved && `${resolved} resolved`, unresolved && `${unresolved} unresolved`, missing && `${missing} not reported`];
      text += ` \u00b7 Recheck: ${parts.filter(Boolean).join(', ')}`;
      hover += ' These are the reviewer’s reported results for the version reviewed. See Review for which findings closed.';
    } else {
      text += ' \u00b7 Recheck results unavailable';
    }
  }
  return { line: { text, hover, tone: 'neutral' }, recorded };
}

function checkLine(delegation: RunDelegation): EvidenceLine | undefined {
  const { evidence } = delegation;
  if (!evidence) return undefined;
  switch (evidence.verificationPlanStatus) {
    case 'satisfied': return { text: 'Task checks passed', hover: 'UnodeAi recorded that the declared automatic checks passed.', tone: 'positive' };
    case 'no-applicable-sensor': return NO_AUTOMATIC_CHECK;
    case 'failed': return CHECK_FAILED;
    case 'not-run': return { text: 'Check not run', hover: 'UnodeAi has no result for a declared automatic check.', tone: 'caution' };
    default:
      if (evidence.outcome === 'no-applicable-sensor') return NO_AUTOMATIC_CHECK;
      if (evidence.verificationSensors?.some((sensor) => sensor.status === 'failed')) return CHECK_FAILED;
      return { text: 'No automatic check recorded', hover: 'The task record has no declared check result.', tone: 'neutral' };
  }
}

function inputCounts(delegation: RunDelegation): RequiredInputCounts | undefined {
  const { evidence, state } = delegation;
  const terminal = evidence?.receiptSnapshots?.terminal
    ?? (state === 'settled' && evidence?.outcome !== 'timed-out' && evidence?.requiredInputCount !== undefined
      && evidence.requiredInputReadNotObservedCount !== undefined ? evidence : undefined);
  const timeout = evidence?.receiptSnapshots?.timeout;
  const pair = terminal ?? timeout;
  const required = pair?.requiredInputCount;
  const missing = pair?.requiredInputReadNotObservedCount;
  if (required === undefined || missing === undefined || !Number.isSafeInteger(required) || !Number.isSafeInteger(missing)
    || missing < 0 || missing > required) return undefined;
  return { required, read: required - missing, ...(!terminal && timeout ? { timeoutAt: timeout.observedAt } : {}) };
}

/** Projects display-only facts without reading replies, changing verdicts, or exposing evidence paths. */
export function presentDelegationEvidence(delegation: RunDelegation): DelegationEvidencePresentation {
  const { evidence, state, progress } = delegation;
  const set = retainedReview(delegation);
  const { line: review, recorded } = state === 'active' ? {} : reviewLine(delegation, set);
  const check = state === 'active' ? undefined : checkLine(delegation);
  const output = evidence?.requiredOutputGap?.missing.length ? REQUIRED_OUTPUT_MISSING : undefined;
  const counts = inputCounts(delegation);
  const inputs = requiredInputsLine(counts);
  const documentCoverage = documentCoverageOf(delegation, set);
  const details: string[] = [];
  if (counts?.timeoutAt && inputs) details.push(`Input counts at ${counts.timeoutAt}`);
  if (check) {
    details.push(check.text);
    const sensors = evidence?.verificationSensors;
    if (sensors?.length) details.push(`${sensors.filter((sensor) => sensor.status === 'passed').length} of ${sensors.length} checks passed`);
  }
  let headline: EvidenceLine | undefined;
  if (review) {
    const lifecycle = state === 'cancelled' || progress?.terminalState === 'stopped' ? 'Review stopped'
      : evidence?.completionState === 'not-observed' && evidence.outcome !== 'timed-out' && state === 'settled' ? 'Review failed'
        : evidence?.completionState === 'partial' ? 'Review incomplete' : undefined;
    if (lifecycle) details.push(review.text);
    headline = lifecycle ? {
      text: lifecycle, tone: lifecycle === 'Review failed' ? 'negative' : 'caution',
      hover: 'See the task details for where the review ended.',
    } : review;
    if (evidence?.reviewTargetChange || set?.review.targetChangedAtSettlement) {
      headline = { text: `${headline.text} \u00b7 Reviewed version changed`, tone: 'caution',
        hover: `${headline.hover} This review covers the version at dispatch. See the review details.` };
    }
    for (const issue of [check?.tone === 'negative' ? check : undefined, output]) {
      if (issue) headline = { text: `${headline.text} \u00b7 ${issue.text}`, tone: issue.tone, hover: `${headline.hover} ${issue.hover}` };
    }
  } else if (state === 'settled') {
    // Keep the legacy delivery verdict, and show a declared result only where it describes this outcome.
    headline = check?.tone === 'negative' ? check : output
      ?? (evidence?.verificationPlanStatus === 'not-run' || evidence?.outcome === 'verified' && check?.tone === 'positive'
        || check === NO_AUTOMATIC_CHECK && evidence?.outcome === 'no-applicable-sensor' ? check : undefined);
  }
  return { headline, review, reviewRecorded: recorded, check, output, counts, inputs, documentCoverage, details };
}
