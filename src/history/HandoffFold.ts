import type { HistoryEventEnvelope } from './HistoryRecords';
import { type HandoffBody, type HandoffSource, type HandoffVerdict } from './HandoffRecords';

type Require = Extract<HandoffBody, { op: 'require' }>;
export interface HandoffIntent {
  require: Require;
  requiredAt: number;
  boundary: number;
  revision: number;
  state: 'choice-required' | 'approved' | 'fresh' | 'attempted' | 'uncertain' | 'consumed' | 'cleared';
  configured: boolean;
  preview?: string;
  previewDigest?: string;
  clearReason?: Extract<HandoffBody, { op: 'clear' }>['reason'];
}
export interface HandoffClaim {
  agentId: string;
  intentId: string;
  revision: number;
  requestId: string;
  writerId: string;
  lineage: number;
  disposition?: 'accepted' | 'not-handed' | 'uncertain';
}

/** Ordered handoff transitions, independent of current provider configuration. */
export class HandoffFold {
  readonly verdicts = new Map<string, HandoffVerdict>();
  readonly current = new Map<string, HandoffIntent>();
  readonly claims = new Map<string, HandoffClaim>();
  readonly last = new Map<string, number>();
  readonly repair = new Set<string>();
  readonly seenAgents = new Set<string>();
  readonly fences = new Map<string, { revision: number; conversation: string; reason: 'reset' | 'remove' }>();
  readonly lineageConversations = new Map<string, Set<string>>();
  readonly boundConversations = new Map<string, string>();
  private readonly required = new Map<string, number>();

  apply(revision: number, envelope: HistoryEventEnvelope, contiguous: boolean,
    sourceMatches: (source: HandoffSource, boundary: number) => boolean, recorded?: HandoffVerdict, historicalGap = false): void {
    const body = envelope.body;
    if (body.kind !== 'handoff') return;
    this.seenAgents.add(body.agentId);
    if (body.op === 'lineage') {
      this.verdicts.set(envelope.eventId, 'accepted');
      this.fences.set(body.agentId, { revision, conversation: body.conversation, reason: body.reason });
      this.lineageConversations.set(body.agentId, new Set([body.conversation]));
      this.boundConversations.set(body.agentId, body.conversation);
      this.current.delete(body.agentId);
      this.last.set(body.agentId, revision);
      this.repair.delete(body.agentId);
      return;
    }
    const fence = this.fences.get(body.agentId);
    const lineage = fence?.revision ?? 0;
    const current = this.current.get(body.agentId);
    const claim = this.claims.get(body.intentId);
    const prior = this.last.get(body.agentId) ?? 0;
    const settlement = body.op === 'accepted' || body.op === 'not-handed' || body.op === 'uncertain';
    const historical = !!claim && claim.lineage < lineage;
    const requiredAt = this.required.get(body.intentId);
    const refuseFenced = () => {
      // A recorded contradiction in a snapshot is evidence, never authority to revive a discarded lineage.
      if (recorded === 'accepted') this.repair.add(body.agentId);
      this.verdicts.set(envelope.eventId, recorded ?? 'inert');
    };
    if (fence && requiredAt !== undefined && requiredAt < lineage && !settlement) {
      refuseFenced();
      return;
    }
    // A settlement of a hidden historical claim may become decidable when the old gap heals.
    if (settlement && !claim && historicalGap && recorded === undefined) return;
    // A temporary gap does not decide an event. Healing replays the undecided suffix.
    if (recorded === undefined && !contiguous) return;
    if (fence && body.op !== 'require' && !settlement && (this.required.get(body.intentId) ?? 0) < lineage) {
      refuseFenced();
      return;
    }
    if (body.op === 'require' && fence) {
      const sourceConversation = this.boundConversations.get(body.agentId) ?? fence.conversation;
      const pendingSource = !!current && ['choice-required', 'approved', 'attempted', 'uncertain', 'cleared'].includes(current.state)
        && current.require.source.conversation === body.source.conversation;
      if (!(body.source.conversation === sourceConversation || pendingSource)
        || (body.source.transcriptRevision !== 0 && body.source.transcriptRevision <= lineage)) {
        refuseFenced();
        return;
      }
    }
    let allowed = false;
    if (recorded !== undefined) {
      allowed = recorded === 'accepted';
    } else if (contiguous && !this.repair.has(body.agentId) && body.expected === prior) {
      if (body.op === 'require') {
        allowed = !claim && current?.require.intentId !== body.intentId;
      } else if (settlement) {
        allowed = !!claim && !claim.disposition && claim.agentId === body.agentId && claim.writerId === envelope.writerId
          && claim.requestId === body.requestId && claim.revision === body.attemptRevision;
      } else if (current?.require.intentId === body.intentId) {
        switch (body.op) {
          case 'approve':
            allowed = current.state === 'choice-required' && !body.redacted
              && sourceMatches(current.require.source, current.boundary);
            break;
          case 'fresh':
            allowed = current.state === 'choice-required';
            break;
          case 'configured':
            allowed = !current.configured && ['choice-required', 'approved', 'fresh'].includes(current.state);
            break;
          case 'attempt':
            allowed = current.state === 'approved' && current.configured && !!current.preview && !claim
              && sourceMatches(current.require.source, current.boundary);
            break;
          case 'clear':
            allowed = current.state !== 'cleared';
            break;
        }
      }
    }
    this.verdicts.set(envelope.eventId, allowed ? 'accepted' : 'inert');
    if (!allowed) return;
    if (body.op === 'require') {
      // A proven not-handed rearm keeps the original frozen source boundary, including when destination work
      // has been retained. It must not redefine the source to include the request that was refused.
      const boundary = current && body.target.conversation === current.require.target.conversation
        && ((body.path === 'retry' && JSON.stringify(body.source) === JSON.stringify(current.require.source))
          || (body.path === 'reselect' && body.source.conversation === current.require.source.conversation)) ? current.boundary : revision;
      this.required.set(body.intentId, revision);
      this.current.set(body.agentId, { require: body, requiredAt: revision, boundary, revision, state: 'choice-required', configured: false });
    } else if (settlement) {
      if (!claim) { this.repair.add(body.agentId); return; }
      claim.disposition = body.op;
      if (historical) return;
      if (current?.require.intentId === body.intentId && current.state !== 'cleared') {
        current.state = body.op === 'accepted' ? 'consumed' : body.op === 'not-handed' ? 'cleared' : 'uncertain';
        current.preview = undefined;
      }
    } else if (current?.require.intentId === body.intentId) {
      switch (body.op) {
        case 'approve':
          current.preview = body.preview;
          current.previewDigest = body.previewDigest;
          current.state = 'approved';
          break;
        case 'fresh':
          current.state = 'fresh';
          break;
        case 'configured':
          current.configured = true;
          this.lineageConversations.get(body.agentId)?.add(current.require.target.conversation);
          if (fence) this.boundConversations.set(body.agentId, current.require.target.conversation);
          break;
        case 'attempt':
          this.claims.set(body.intentId, { agentId: body.agentId, intentId: body.intentId, revision,
            requestId: body.requestId, writerId: envelope.writerId, lineage });
          current.state = 'attempted';
          break;
        case 'clear':
          current.clearReason = body.reason;
          current.preview = undefined;
          current.state = 'cleared';
          break;
      }
    } else {
      this.repair.add(body.agentId);
      return;
    }
    this.last.set(body.agentId, revision);
    const latest = this.current.get(body.agentId);
    if (latest) latest.revision = revision;
  }
}
