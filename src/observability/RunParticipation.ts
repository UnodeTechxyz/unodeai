import { recordedReviewSet, type EvidenceLine } from './DelegationEvidencePresentation';
import type { RunRecord } from './RunLedger';
import type { RunTurnEntry } from './RunTurnEntries';

export function projectRunParticipation(
  chain: readonly RunRecord[],
  agentName?: (agentId: string) => string | undefined,
): EvidenceLine | undefined {
  const participants = new Set<string>();
  const writers = new Set<string>();
  const reviewers = new Set<string>();
  for (const run of chain) {
    const turns = (run.turns ?? []).filter((turn): turn is Extract<RunTurnEntry, { state: 'recorded' }> =>
      turn.state === 'recorded' && turn.runId === run.id);
    const ownTurns = turns.filter(turn => turn.agentId === run.coordinatorId && run.correlationIds?.includes(turn.correlationId));
    if (ownTurns.some(turn => turn.work?.categories.length)) participants.add(run.coordinatorId);
    if (ownTurns.some(turn => turn.work?.confirmedFileWrite)) writers.add(run.coordinatorId);
    const refused = new Set((run.refusedDispatches ?? []).filter(entry => entry.taskState === 'not-started'
      || entry.taskState === 'policy-refused').map(entry => entry.handle));
    for (const delegation of run.delegations) {
      const { agentId, handle, progress } = delegation;
      if (agentId === run.coordinatorId || delegation.pmPending || delegation.interruption?.notStarted || refused.has(handle)) continue;
      const attemptTurns = turns.filter(turn => turn.agentId === agentId && turn.correlationId === handle);
      const started = delegation.started === true || attemptTurns.length > 0 || (progress?.agentId === agentId && progress.correlationId === handle
        && (progress.modelRequests > 0 || progress.toolCalls > 0));
      if (!started) continue;
      participants.add(agentId);
      if (attemptTurns.some(turn => turn.work?.confirmedFileWrite)) writers.add(agentId);
      if (delegation.contract?.review || recordedReviewSet(delegation)) reviewers.add(agentId);
    }
  }
  const count = participants.size;
  if (count < 2) return undefined;
  const parts = Array.from(participants, (agentId) => {
    const name = (agentName?.(agentId) ?? agentId).replace(/\s+/g, ' ').trim() || agentId;
    return name + ' (' + ([...(writers.has(agentId) ? ['wrote'] : []), ...(reviewers.has(agentId) ? ['reviewed'] : [])].join(', ') || 'worked') + ')';
  });
  return {
    text: count + ' agents worked on this',
    tone: count === 2 ? 'purple' : 'info',
    hover: parts.join(' \u00b7 ') + '\nThis counts who took part. It is not a check.',
  };
}
