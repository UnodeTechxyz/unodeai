import type { TurnOutcomeReceiptV1 } from '../session/turnOutcomeReceipt';
import type { RunDelegation } from './RunLedger';
import { finishedRequiredWork, requiredOutputsNotWritten } from './RunRemaining';

type ExecutionFact =
  | { execution: 'unknown'; reasonCode: 'unconfirmed-tool'; proofKind: 'incomplete-host-observation' }
  | { execution: 'not-executed'; reasonCode: 'refused'; proofKind: 'joined-host-refusal' }
  | { execution: 'observed'; reasonCode: 'tool-result'; proofKind: 'host-observation' };

export type OutcomePresentationV1 = ExecutionFact & { schemaVersion: 1; settledEventId: string };

export const UNKNOWN_TOOL_OUTCOME = 'Tool outcome unknown';
export const UNKNOWN_TOOL_OUTCOME_HOVER = 'UnodeAi did not get reliable evidence that the tool ran or was blocked.';

export function executionFact(receipt: TurnOutcomeReceiptV1 | undefined): ExecutionFact | undefined {
  const tools = receipt?.tools;
  if (!tools) return undefined;
  if (tools.coverage === 'partial' || tools.failureKinds.outcome_unknown) {
    return { execution: 'unknown', reasonCode: 'unconfirmed-tool', proofKind: 'incomplete-host-observation' };
  }
  if (tools.refused && tools.refused === tools.total) {
    return { execution: 'not-executed', reasonCode: 'refused', proofKind: 'joined-host-refusal' };
  }
  if (tools.success) return { execution: 'observed', reasonCode: 'tool-result', proofKind: 'host-observation' };
  return undefined;
}

export function parseOutcomePresentation(raw: unknown, settledEventId: string | undefined): OutcomePresentationV1 | undefined {
  if (!settledEventId || !raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== 1 || value.settledEventId !== settledEventId) return undefined;
  const { execution, reasonCode, proofKind } = value;
  const identity = { schemaVersion: 1 as const, settledEventId };
  if (execution === 'unknown' && reasonCode === 'unconfirmed-tool' && proofKind === 'incomplete-host-observation')
    return { ...identity, execution, reasonCode, proofKind };
  if (execution === 'not-executed' && reasonCode === 'refused' && proofKind === 'joined-host-refusal')
    return { ...identity, execution, reasonCode, proofKind };
  if (execution === 'observed' && reasonCode === 'tool-result' && proofKind === 'host-observation')
    return { ...identity, execution, reasonCode, proofKind };
  return undefined;
}

export interface AttemptCard {
  title: string;
  lines: string[];
  evidence: string[];
  files?: Array<{ text: string; reference?: string }>;
  hover?: string;
  canContinue?: true;
  canRetry?: true;
  replacementHandle?: string;
}

/** Resolve only paths that the same output inventory recognizes as delivered. */
export function attemptOutputFiles(attempt: Readonly<RunDelegation> | undefined) {
  const required = attempt?.contract?.outputs?.filter(output => output.required && output.kind === 'file') ?? [];
  const changed = attempt?.evidence?.changedFiles ?? [];
  const observed = attempt?.evidence?.outputsObservedOnDisk ?? [];
  return required.map(output => {
    const onDisk = observed.find(row => row.outputId === output.outputId
      && !requiredOutputsNotWritten([output], [row.path], attempt?.pathBases).length);
    const written = changed.find(file => !requiredOutputsNotWritten([output], [file], attempt?.pathBases).length);
    return {
      path: output.path,
      delivered: onDisk !== undefined || written !== undefined,
      // A write receipt names the worker's actual file, even when the contract used a relative path.
      recordedPath: onDisk?.path ?? written,
    };
  });
}

export function attemptCard(fact: {
  attempt?: Readonly<RunDelegation>;
  role: string;
  status: string;
  execution?: string;
  save?: 'pending' | 'saved' | 'failed' | 'unavailable';
  fileReference?: (recordedPath: string) => string | undefined;
}): AttemptCard {
  const { attempt, role, status } = fact;
  const standing = attempt?.resultHistory?.find(row => row.ref.revision === attempt.currentResultRevision && !row.conflict);
  const observation = parseOutcomePresentation(attempt?.outcomePresentationV1, standing?.settledEventId);
  const unknown = observation?.execution === 'unknown';
  const savedAs = attempt?.resultRecovery === 'body-unavailable' ? 'unavailable'
    : fact.save ?? (attempt?.resultRecovery === 'recovery-data-not-saved' ? 'failed' : undefined);
  const saveLine = savedAs === 'pending' ? 'Still saving the result. A reload may interrupt the save.'
    : savedAs === 'saved' ? 'Result saved.'
    : savedAs === 'failed' ? 'The result could not be saved for recovery.'
    : savedAs === 'unavailable' ? 'The saved result is unavailable. Check the files already delivered.' : undefined;
  const evidence = saveLine ? [saveLine] : [];
  const open = attempt?.state === 'active' || (!attempt && status === 'working');
  if (open && fact.execution === 'queued') return { title: 'Queued', lines: [`${role} will start when ready.`], evidence };
  if (open && status === 'working' && fact.execution !== 'stop-unconfirmed') return { title: 'In progress', lines: [`${role} is working.`], evidence };
  const required = attemptOutputFiles(attempt);
  const delivered = required.filter(output => output.delivered);
  const files = required.map(output => {
    const label = output.delivered ? 'Delivered' : unknown || !attempt?.evidence ? 'File status unknown' : 'Still needed';
    const reference = output.recordedPath && fact.fileReference?.(output.recordedPath);
    return { text: `${label} · ${output.path}`, ...(reference ? { reference } : {}) };
  });
  const unknownLine = 'Check the task details before trying again.';
  const terminalFailure = standing?.state === 'failed' || ['blocked', 'interrupted', 'not-started', 'policy-refused'].includes(status);
  let title: string;
  let lines: string[];
  if (fact.execution === 'stop-unconfirmed') {
    title = 'Stop not confirmed';
    lines = ['The old process may still be running. Check its status before retrying.'];
  } else if (status === 'cancelled' || attempt?.state === 'cancelled') {
    title = 'Task stopped';
    lines = [];
  } else if (status === 'not-started') {
    title = 'Did not start';
    lines = [];
  } else if (delivered.length > 0 && delivered.length < required.length) {
    title = 'Partially delivered';
    lines = [`${delivered.length} of ${required.length} files delivered.`];
    if (unknown) {
      lines.push(`${UNKNOWN_TOOL_OUTCOME}. Check the affected files before repeating the command.`);
      evidence.push('Check the files, then ask the Project Manager to finish the remaining work.');
    }
  } else if (unknown && (terminalFailure || !attempt || !finishedRequiredWork(attempt))) {
    title = UNKNOWN_TOOL_OUTCOME;
    lines = [unknownLine];
  } else if (status === 'policy-refused' || (terminalFailure && observation?.execution === 'not-executed')) {
    title = 'Task blocked';
    lines = ['Access was refused for the requested action.'];
  } else if (attempt && finishedRequiredWork(attempt) && !terminalFailure) {
    title = 'Task completed';
    lines = [`${role} delivered the requested result.`];
    if (unknown) evidence.push(`${UNKNOWN_TOOL_OUTCOME}. Check the affected files before repeating the command.`);
  } else if (terminalFailure || attempt?.evidence) {
    title = 'Task failed';
    lines = [`${role} stopped before delivering the remaining work.`];
  } else {
    title = 'Task ended';
    lines = ["The previous action's outcome is unavailable."];
  }
  if (saveLine && (savedAs === 'failed' || savedAs === 'unavailable')) {
    evidence.unshift(...lines);
    lines = [saveLine];
  }
  return { title, lines, evidence, ...(files.length ? { files } : {}),
    ...(unknown ? { hover: UNKNOWN_TOOL_OUTCOME_HOVER } : {}) };
}
