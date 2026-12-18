import { randomUUID } from 'node:crypto';
import type { HandoffBody } from '../history/HandoffRecords';
import type { HandoffIntent, HandoffClaim } from '../history/HandoffFold';
import type { HandoffState } from './HandoffAdmission';

/** All access is via the existing history lane; no second per-window authority. */
export interface HandoffJournal {
  state(agentId: string): HandoffState | undefined;
  refresh(agentId: string): Promise<HandoffState | undefined>;
  append(body: HandoffBody): Promise<boolean>;
  claimPrefixCurrent(): boolean;
}

export interface VerifiedHandoff {
  intent: HandoffIntent;
  claim: HandoffClaim;
}

/** Called only after the incomplete snapshot marker is durable. */
export async function claimHandoff(journal: HandoffJournal, agentId: string, intentId: string, requestId: string,
  stillSelected: () => boolean): Promise<VerifiedHandoff | undefined> {
  const state = await journal.refresh(agentId);
  const intent = state?.current;
  if (!state || state.repair || !state.sourceCurrent || !intent || intent.require.intentId !== intentId
    || intent.state !== 'approved' || !intent.configured || intent.preview === undefined
    || state.blockingClaims.length || !stillSelected()) return undefined;
  const captured = structuredClone(intent);
  if (!await journal.append({ kind: 'handoff', v: 1, agentId, intentId, expected: state.revision, op: 'attempt', requestId })) return undefined;
  const after = journal.state(agentId);
  const claim = after?.claims.find(candidate => candidate.intentId === intentId && candidate.requestId === requestId);
  // append's verified NEW readback proves ownership. An unrelated or superseding write is not our claim.
  if (!claim || claim.disposition) return undefined;
  return { intent: captured, claim: { ...claim } };
}

/** Check after all waits and immediately before handing the payload to the backend. */
export function claimIsCurrent(journal: HandoffJournal, verified: VerifiedHandoff): boolean {
  const { claim } = verified;
  const state = journal.state(claim.agentId);
  return !!state && !state.repair && !!state.sourceCurrent && state.revision === claim.revision
    && (state.fence?.revision ?? 0) === claim.lineage && verified.intent.requiredAt > (state.fence?.revision ?? 0)
    && journal.claimPrefixCurrent()
    && state.current?.require.intentId === claim.intentId && state.current.state === 'attempted'
    && state.claims.some(candidate => candidate.intentId === claim.intentId && candidate.revision === claim.revision
      && candidate.writerId === claim.writerId && candidate.requestId === claim.requestId && !candidate.disposition);
}

export async function settleHandoff(journal: HandoffJournal, verified: VerifiedHandoff,
  disposition: 'accepted' | 'uncertain' | 'not-handed', mayRearm: () => boolean): Promise<boolean> {
  const { claim, intent } = verified;
  const state = await journal.refresh(claim.agentId);
  if (!state || state.repair) return false;
  const matching = state.claims.find(candidate => candidate.intentId === claim.intentId);
  if (!matching || matching.disposition || matching.writerId !== claim.writerId
    || matching.revision !== claim.revision || matching.requestId !== claim.requestId) return false;
  const rearmable = state.current?.require.intentId === claim.intentId && state.current.state === 'attempted';
  const base = { kind: 'handoff' as const, v: 1 as const, agentId: claim.agentId, intentId: claim.intentId };
  if (!await journal.append({ ...base, op: disposition, expected: state.revision, attemptRevision: claim.revision, requestId: claim.requestId })) return false;
  if (disposition !== 'not-handed' || !mayRearm()) return true;
  const after = journal.state(claim.agentId);
  if (!after || after.repair || !after.sourceCurrent || after.current?.require.intentId !== claim.intentId
    || after.current.state !== 'cleared' || !rearmable || intent.preview === undefined || !intent.previewDigest) return true;
  // Never reopen the attempted UUID. Rearm only the identical approval, leaving a separate human Send to claim it.
  const next = { ...intent.require, intentId: randomUUID(), expected: after.revision, path: 'retry' as const };
  if (!await journal.append(next) || !mayRearm()) return true;
  const required = journal.state(claim.agentId);
  if (!required?.sourceCurrent || required.current?.require.intentId !== next.intentId) return true;
  const nextBase = { ...base, intentId: next.intentId };
  if (!await journal.append({ ...nextBase, op: 'approve', expected: required.revision, preview: intent.preview, previewDigest: intent.previewDigest }) || !mayRearm()) return true;
  const approved = journal.state(claim.agentId);
  if (approved?.current?.require.intentId !== next.intentId || !approved.sourceCurrent) return true;
  await journal.append({ ...nextBase, op: 'configured', expected: approved.revision });
  return true;
}
