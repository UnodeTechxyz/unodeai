import { randomUUID } from 'node:crypto';
import type { AwayDecision, AwaySpan, AwayTrigger, AwayWait } from '../observability/AwaySummary';
import type { RunRecord } from '../observability/RunLedger';
import { readExpiredApproval, readExpiredApprovals, removeExpiredApproval } from '../state/ExpiredApprovalReceipts';
import type { KeyedWorkspaceMemento } from '../state/RootScopedWorkspaceState';
import type { AwaySnapshot, AwayStop } from '../views/AwaySummaryHost';
import type { ApprovalEvent } from '../views/approvals';

type Sources = Pick<AwaySnapshot, 'projectId' | 'runs' | 'closeouts' | 'spend' | 'requestTitles'>;
type ScopedSnapshot = Omit<AwaySnapshot, 'pmMessage'> & { lastHumanReplyAt?: string };
const PREFIX = 'unode.awayEvidence.v1.';
const APPROVAL_PREFIX = `${PREFIX}approval.`;
const SPAN_PREFIX = `${PREFIX}span.`;

interface WaitReceipt { trigger: AwayTrigger; wait: AwayWait }
interface SpanReceipt { work?: AwaySpan; wait?: AwayWait }

/** Adapts project-local host facts for the summary. Approval decisions still belong to the live broker. */
export class AwayProjectSource {
  private readonly pending = new Map<string, AwayDecision>();
  private readonly spans = new Map<string, { id: string; at: string; kind: 'background' | 'reconnecting' }>();
  private readonly removing = new Set<string>();
  private readonly humanReplies = new Map<string, string>();
  private readonly stops = new Map<string, AwayStop>();
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly state: KeyedWorkspaceMemento, private readonly onError: () => void) {}

  flush(): Promise<void> { return this.writes; }

  approval(event: ApprovalEvent, requestId: string | undefined): void {
    if (event.type === 'pending') {
      const approval = event.approval;
      this.pending.set(approval.id, { kind: 'approval', state: 'open', id: approval.id, sourceId: approval.id,
        requestId: requestId ?? approval.id, openedAt: approval.requestedAt, title: `${approval.agent.name}: ${approval.action.summary}` });
      return;
    }
    const open = this.pending.get(event.approvalId);
    this.pending.delete(event.approvalId);
    if (!open) return;
    const at = event.type === 'decided' ? event.decidedAt : event.type === 'expired' ? event.expiredAt : event.withdrawnAt;
    const receipt: WaitReceipt = {
      trigger: { kind: 'waiting', id: JSON.stringify(['decision', open.id]), at: open.openedAt,
        presentation: { kind: 'approval', id: open.id } },
      wait: { from: open.openedAt, to: at, sourceId: open.id, reason: 'answer' },
    };
    this.save(APPROVAL_PREFIX + open.id, receipt);
  }

  span(kind: 'background' | 'reconnecting', sessionId: string, eventId: string, running: boolean, at: string): void {
    const key = JSON.stringify([kind, sessionId, eventId]);
    const previous = this.spans.get(key);
    if (running) {
      if (!previous) this.spans.set(key, { id: randomUUID(), at, kind });
      return;
    }
    if (!previous) return;
    this.spans.delete(key);
    const edge = { from: previous.at, to: at, sourceId: previous.id };
    const receipt: SpanReceipt = kind === 'background' ? { work: edge } : { wait: { ...edge, reason: 'reconnecting' } };
    this.save(SPAN_PREFIX + previous.id, receipt);
  }

  reply(agentId: string, at: string): void {
    this.humanReplies.set(agentId, at);
    this.save(PREFIX + 'reply.' + agentId, at);
  }

  stopped(agentId: string, stop: AwayStop): void {
    this.stops.set(agentId, stop);
    this.save(PREFIX + 'stop.' + agentId, stop);
  }

  expired(id: string) { return this.removing.has(id) || this.state.get<boolean>(PREFIX + 'reasked.' + id)
    ? undefined : readExpiredApproval(this.state, id); }

  retireExpired(id: string): void {
    if (this.removing.has(id)) return;
    this.removing.add(id);
    this.writes = this.writes.then(async () => {
      const receipt = readExpiredApproval(this.state, id);
      if (receipt) await this.state.update(APPROVAL_PREFIX + receipt.approvalId, undefined);
      await removeExpiredApproval(this.state, id);
      if (this.state.get(PREFIX + 'reasked.' + id)) await this.state.update(PREFIX + 'reasked.' + id, undefined);
    }).catch(this.onError).finally(() => this.removing.delete(id));
  }

  pruneExpired(at: string): void {
    for (const receipt of readExpiredApprovals(this.state)) {
      if (Date.parse(receipt.expiredAt) <= Date.parse(at)) this.retireExpired(receipt.id);
    }
  }

  read(agentId: string, sources: Sources, now: string): ScopedSnapshot {
    const observedTriggers: AwayTrigger[] = [];
    const work: AwaySpan[] = [];
    const uncertainWork: AwaySpan[] = [];
    const waits: AwayWait[] = [];
    for (const span of this.spans.values()) {
      const edge = { from: span.at, to: now, sourceId: span.id };
      if (span.kind === 'background') uncertainWork.push(edge);
      else waits.push({ ...edge, reason: 'reconnecting' });
    }
    for (const key of this.state.keys()) {
      if (key.startsWith(APPROVAL_PREFIX)) {
        const record = this.state.get<WaitReceipt>(key);
        if (record?.trigger && record.wait) { observedTriggers.push(record.trigger); waits.push(record.wait); }
      } else if (key.startsWith(SPAN_PREFIX)) {
        const record = this.state.get<SpanReceipt>(key);
        if (record?.work) work.push(record.work);
        if (record?.wait) waits.push(record.wait);
      }
    }
    const decisionsAtReturn = [...this.pending.values()];
    for (const decision of decisionsAtReturn) waits.push({ from: decision.openedAt, to: now, sourceId: decision.id, reason: 'answer' });
    for (const receipt of readExpiredApprovals(this.state)) {
      if (this.removing.has(receipt.id) || this.state.get<boolean>(PREFIX + 'reasked.' + receipt.id)) continue;
      const action = receipt.kind === 'request-limit' ? 'Request limit' : receipt.kind === 'tool' ? 'Tool approval'
        : receipt.kind === 'write' ? 'File approval' : 'Command approval';
      const recorded = waits.find(wait => wait.sourceId === receipt.approvalId);
      decisionsAtReturn.push({ kind: 'approval', state: 'expired', id: receipt.approvalId, sourceId: receipt.id,
        requestId: receipt.requestId ?? receipt.approvalId, openedAt: recorded?.from ?? receipt.expiredAt,
        expiredAt: receipt.expiredAt, title: `${receipt.agentName}: ${action}` });
    }
    const requests = new Map(sources.closeouts.flatMap(record => record.observations.run
      ? [[record.observations.run.runId, record.requestId] as const] : []));
    for (const run of sources.runs) {
      const entries = outstanding(run, requests.get(run.id) ?? run.id);
      decisionsAtReturn.push(...entries);
      const access = run.awaitingAccess;
      if (access) waits.push({ from: access.since, to: access.ended?.at ?? now, sourceId: run.id, reason: 'access' });
    }
    return { ...sources, observedTriggers, decisionsAtReturn, work, uncertainWork, waits,
      lastHumanReplyAt: this.humanReplies.get(agentId) ?? this.state.get<string>(PREFIX + 'reply.' + agentId),
      stop: this.stops.get(agentId) ?? this.state.get<AwayStop>(PREFIX + 'stop.' + agentId) };
  }

  private save(key: string, value: unknown): void {
    this.writes = this.writes.then(() => this.state.update(key, value)).catch(this.onError);
  }
}

function outstanding(run: RunRecord, requestId: string): AwayDecision[] {
  if (run.status !== 'open') return [];
  const entries: AwayDecision[] = [];
  if (run.awaitingAccess && !run.awaitingAccess.ended && (run.awaitingAccess.needs.some(need => need.state !== 'met')
    || run.awaitingAccess.omittedNeeds)) {
    entries.push({ id: `access:${run.id}`, requestId, sourceId: run.id, title: 'Folder access needed', kind: 'access', state: 'open',
      openedAt: run.awaitingAccess.since });
  }
  for (const task of run.delegations) {
    const decision = task.dispositions.at(-1);
    if (task.state !== 'settled' || decision?.disposition !== 'needs-human'
      || (decision.resultRevision !== undefined && decision.resultRevision !== task.currentResultRevision)) continue;
    entries.push({ id: decision.eventId ?? `review:${run.id}:${task.handle}:${decision.recordedAt}`, requestId, sourceId: run.id,
      kind: 'review', state: 'open', openedAt: decision.recordedAt, title: task.contract?.expectedDeliverable ?? 'Review a task result' });
  }
  return entries;
}
