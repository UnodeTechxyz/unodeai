export interface QueuedStart {
  running: number;
  limit: number;
  queuedAhead: number;
  idleAgents: Array<{ id: string; name: string }>;
}

export function queuedStartNotice({ running, limit, queuedAhead, idleAgents }: QueuedStart) {
  const position = queuedAhead === 1 ? ', and 1 other agent is queued ahead of this one'
    : queuedAhead > 1 ? `, and ${queuedAhead} other agents are queued ahead of this one` : '';
  return {
    headline: `Waiting for a slot: ${running} of ${limit} agents are running (setting UnodeAi › Max Concurrent Agents)${position}.`,
    guidance: idleAgents.length
      ? `Idle now: ${idleAgents.map(({ name }) => name).join(', ')}. Stop one of them to free a slot, or raise the limit. Queued agents start in order when a slot opens.`
      : 'All running agents are busy. Stop an agent to free a slot, or raise the limit.',
    idleAgents,
  };
}
