import { createHash } from 'node:crypto';
import type { RunDelegation } from './RunLedger';

/** Host-issued binding. P2 keeps this behind an opaque view action reference. */
export interface PmTaskTarget {
  runId: string;
  coordinatorId: string;
  handle: string;
  agentId: string;
  dispatchedAt: string;
  attempt: string;
  binding: 'attempt' | 'result' | 'legacy';
  revision?: number;
  fingerprint?: string;
}

/** Reserved name at the model call boundaries. The typed host action has no tool spec. */
export const PM_TASK_CLOSURE_TOOL = 'close_pm_task';

export type PmStopReceipt = 'stopped' | 'not-started' | 'settled' | 'unconfirmed' | 'failed';
export interface PmTaskClosure {
  actionId: string;
  by: 'user';
  requestedAt: string;
  updatedAt: string;
  kind: 'cancel' | 'close-follow-up';
  state: 'requested' | 'confirmed' | 'unconfirmed' | 'failed';
  target: PmTaskTarget;
  /** Execution evidence is independent of the discharge of the PM obligation. */
  stop: PmStopReceipt;
  stopReceipt?: { outcome: Exclude<PmStopReceipt, 'settled'>; recordedAt: string };
  followUpClosed: boolean;
}
export interface PmTaskWake {
  id: string;
  attempt: string;
  state: 'pending' | 'queued' | 'held' | 'consumed';
  closureActionId?: string;
}

export function pmAttempt(delegation: RunDelegation): string {
  const reservation = delegation.resultReservation;
  return reservation ? `${reservation.attemptId}#${reservation.ref.revision}` : delegation.attemptId ?? delegation.dispatchedAt;
}

export function pmFingerprint(delegation: RunDelegation): string {
  return createHash('sha256').update(JSON.stringify({ state: delegation.state, settledAt: delegation.settledAt,
    interruption: delegation.interruption, evidence: delegation.evidence, dispositions: delegation.dispositions,
    resultHistory: delegation.resultHistory })).digest('hex');
}

export function matchesPmTarget(target: PmTaskTarget, delegation: RunDelegation): boolean {
  if (target.handle !== delegation.handle || target.agentId !== delegation.agentId
    || target.dispatchedAt !== delegation.dispatchedAt || target.attempt !== pmAttempt(delegation)) return false;
  if (target.binding === 'attempt') return true; // The selected execution may have settled since render.
  if (target.binding === 'result') return delegation.state !== 'active' && target.revision === delegation.currentResultRevision;
  return target.fingerprint === pmFingerprint(delegation);
}

/** Recorded closures continue to cover late output, even when a legacy row's fingerprint changes at settlement. */
export function pmClosureOf(delegation: RunDelegation): PmTaskClosure | undefined {
  return delegation.pmClosures?.slice().sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)).find(closure => closure.target.attempt === pmAttempt(delegation)
    && closure.target.handle === delegation.handle && closure.target.agentId === delegation.agentId
    && closure.target.dispatchedAt === delegation.dispatchedAt);
}
export function pmFollowUpBlocked(delegation: RunDelegation): boolean {
  const closure = pmClosureOf(delegation);
  return !!closure && closure.state !== 'failed';
}

export type PmCancellationStatus = 'cancelled' | 'unverified';

/** A user cancellation can end follow-up while the execution still has no terminal receipt. */
export function pmCancellationStatus(delegation: RunDelegation): PmCancellationStatus | undefined {
  const closure = pmClosureOf(delegation);
  if (!closure || closure.state === 'requested' || closure.state === 'failed') return undefined;
  if (delegation.state === 'settled') return undefined;
  if (delegation.state === 'interrupted' && delegation.interruption
    && delegation.interruption.detectedAt < closure.requestedAt) return undefined;
  return closure.stop === 'unconfirmed' || closure.stopReceipt?.outcome === 'unconfirmed' ? 'unverified' : 'cancelled';
}

/** Strict restore: arbitrary saved properties never become user authority. */
export function parsePmClosures(raw: unknown, delegation: RunDelegation): PmTaskClosure[] {
  if (!Array.isArray(raw)) return [];
  const str = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 500;
  const date = (value: unknown): value is string => str(value) && Number.isFinite(Date.parse(value));
  return raw.flatMap((value): PmTaskClosure[] => {
    if (!value || typeof value !== 'object') return [];
    const c = value as PmTaskClosure; const t = c.target;
    if (!str(c.actionId) || c.by !== 'user' || !date(c.requestedAt) || !date(c.updatedAt)
      || !['cancel', 'close-follow-up'].includes(c.kind) || !['requested', 'confirmed', 'unconfirmed', 'failed'].includes(c.state)
      || !['stopped', 'not-started', 'settled', 'unconfirmed', 'failed'].includes(c.stop) || typeof c.followUpClosed !== 'boolean'
      || !t || !str(t.runId) || !str(t.coordinatorId) || !str(t.attempt) || t.handle !== delegation.handle
      || !str(t.agentId) || !date(t.dispatchedAt)
      || !['attempt', 'result', 'legacy'].includes(t.binding)
      || (t.binding === 'result' && (!Number.isSafeInteger(t.revision) || t.revision! < 1))
      || (t.binding === 'legacy' && (typeof t.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(t.fingerprint)))
      || (c.stopReceipt && (!['stopped', 'not-started', 'unconfirmed', 'failed'].includes(c.stopReceipt.outcome)
        || !date(c.stopReceipt.recordedAt)))
      || (c.state === 'confirmed' && !c.followUpClosed) || (c.state === 'failed' && c.followUpClosed)) return [];
    return [{ actionId: c.actionId, by: 'user', requestedAt: c.requestedAt, updatedAt: c.updatedAt, kind: c.kind,
      state: c.state, stop: c.stop, followUpClosed: c.followUpClosed,
      ...(c.stopReceipt ? { stopReceipt: { outcome: c.stopReceipt.outcome, recordedAt: c.stopReceipt.recordedAt } } : {}),
      target: { runId: t.runId, coordinatorId: t.coordinatorId, handle: t.handle, agentId: t.agentId,
        dispatchedAt: t.dispatchedAt, attempt: t.attempt, binding: t.binding,
        ...(t.binding === 'result' ? { revision: t.revision } : {}),
        ...(t.binding === 'legacy' ? { fingerprint: t.fingerprint } : {}) } }];
  });
}

export function parsePmWakes(raw: unknown): PmTaskWake[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((w): PmTaskWake[] => w && typeof w.id === 'string' && w.id.length > 0 && w.id.length <= 500
    && typeof w.attempt === 'string' && w.attempt.length > 0 && w.attempt.length <= 500
    && ['pending', 'queued', 'held', 'consumed'].includes(w.state)
    ? [{ id: w.id, attempt: w.attempt, state: w.state,
      ...(typeof w.closureActionId === 'string' && w.closureActionId.length <= 500 ? { closureActionId: w.closureActionId } : {}) }] : []);
}
