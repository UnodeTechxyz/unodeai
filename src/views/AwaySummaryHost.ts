import { randomUUID } from 'node:crypto';
import { projectAway, type AwayReadModel, type AwaySummaryV1 } from '../observability/AwaySummary';
import type { KeyedWorkspaceMemento } from '../state/RootScopedWorkspaceState';

const VISIT = 'unode.awaySummary.visit.v1';
const RECEIPT = 'unode.awaySummary.receipt.v1.';

interface Visit { at: string; seen: string[]; pmTurn?: string; away?: { from: string }; presentedExpiredIds?: string[] }
export interface AwayReceipt { id: string; summary: AwaySummaryV1; stop?: AwayStop }
export interface AwayStop { at: string; reason: string }
export type AwaySnapshot = Omit<AwayReadModel, 'seenTriggerIds'> & { stop?: AwayStop };

interface Offer {
  page: string;
  agentId: string;
  token: number;
  returning?: { from: string; to: string };
  seen: string[];
  pmTurn?: string;
  receipt?: AwayReceipt;
  acknowledged?: true;
}

/** One project's return and presentation state. Pages receive tokens, never the ability to name seen events. */
export class AwaySummaryHost {
  private visit?: Visit;
  private sequence = 0;
  private offer?: Offer;
  private focused?: { page: string; agentId: string; replaying?: true };
  private card?: AwayReceipt;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly state: KeyedWorkspaceMemento, private readonly onError: () => void,
    private readonly onSaved?: () => void, private readonly retirePresentedExpiries?: (ids: readonly string[]) => void) {
    this.visit = state.get<Visit>(VISIT);
  }

  flush(): Promise<void> { return this.writes; }

  /** Losing the exact page or member invalidates its unacknowledged projection. */
  leave(page?: string): void {
    if (page !== undefined && this.focused?.page !== page) return;
    this.focused = undefined;
    this.offer = undefined;
  }

  interact(at: string): void {
    if (!this.visit) this.saveVisit({ at, seen: [] });
  }

  /** An editor can take keyboard focus while Chat remains visible. Only real departure starts an interval. */
  depart(at: string): void {
    if (!this.visit || this.visit.away) return;
    this.saveVisit({ ...this.visit, away: { from: at }, seen: [] });
  }

  begin(page: string, agentId: string, now: string): void {
    if (this.focused?.page === page && this.focused.agentId === agentId) return;
    this.leave();
    this.focused = { page, agentId };
    if (!this.visit) this.saveVisit({ at: now, seen: [] });
  }

  /** An earlier PM reply can remain seen even after a newer unrelated result has appeared. */
  hasSeen(eventId: string): boolean { return this.visit?.seen.includes(eventId) ?? false; }
  sawPmTurn(turnId: string): boolean { return this.visit?.pmTurn === turnId; }

  returnFrom(): string | undefined {
    return this.visit?.away?.from;
  }

  needsReturn(): boolean { return !!this.visit?.away && !this.offer?.returning && !this.focused?.replaying; }

  build(page: string, agentId: string, at: string, options: {
    pm: boolean; snapshot?: AwaySnapshot; shown?: readonly string[]; pmTurn?: string;
  }):
    { token: number; card?: AwayReceipt } | undefined {
    const focus = this.focused;
    const visit = this.visit;
    if (!focus || !visit || focus.page !== page || focus.agentId !== agentId) return;
    const { pm, snapshot, shown = [] } = options;
    const returning = pm && snapshot && visit.away && this.needsReturn() ? { from: visit.away.from, to: at } : undefined;
    const seen = !pm && visit.away ? shown.filter(id => !this.hasSeen(id)) : [];
    const pmTurn = pm && options.pmTurn !== visit.pmTurn ? options.pmTurn : undefined;
    if (this.offer && (this.offer.returning || (!returning && !seen.length && !pmTurn))) {
      return { token: this.offer.token, card: pm ? this.offer.receipt ?? this.card : undefined };
    }
    if (!returning && !seen.length && !pmTurn && (!pm || !this.card)) return;
    const model: AwayReadModel | undefined = snapshot && { ...snapshot, seenTriggerIds: new Set(visit.seen) };
    const summary = returning && model ? projectAway({ projectId: model.projectId, ...returning }, model) : undefined;
    const stop = snapshot?.stop;
    const receipt = summary ? { id: randomUUID(), summary, ...(stop && stop.at > summary.period.from && stop.at <= at ? { stop } : {}) } : undefined;
    this.offer = { page, agentId, token: ++this.sequence, seen, pmTurn, returning, receipt };
    return { token: this.offer.token, card: pm ? receipt ?? this.card : undefined };
  }

  acknowledge(page: string, agentId: string, token: number): boolean {
    const offer = this.offer;
    const visit = this.visit;
    if (!offer || offer.page !== page || offer.agentId !== agentId || offer.token !== token || !visit) return false;
    if (offer.acknowledged) return true;
    const { returning, receipt } = offer;
    if (returning && returning.from !== visit.away?.from) return false;
    const seen = [...new Set([...visit.seen, ...offer.seen, ...(receipt?.summary.triggerIds ?? [])])];
    const pmTurn = offer.pmTurn ?? visit.pmTurn;
    if (returning) {
      const presentedExpiredIds = receipt?.summary.waiting.filter(item => item.state === 'expired').map(item => item.sourceId) ?? [];
      const retire = visit.presentedExpiredIds?.filter(id => !presentedExpiredIds.includes(id)) ?? [];
      if (receipt) this.card = receipt;
      this.saveVisit({ at: returning.to, seen, pmTurn, presentedExpiredIds }, receipt, retire);
    } else if (seen.length !== visit.seen.length || pmTurn !== visit.pmTurn) {
      this.saveVisit({ ...visit, seen, pmTurn });
    }
    offer.acknowledged = true;
    offer.receipt = undefined;
    return true;
  }

  active(page: string, agentId: string, token: number): AwayReceipt | undefined {
    if (this.offer?.page === page && this.offer.agentId === agentId && this.offer.token === token && this.offer.acknowledged) return this.card;
  }

  reopen(page: string, agentId: string, receipt: AwayReceipt): void {
    if (this.focused?.page !== page || this.focused.agentId !== agentId) return;
    this.card = receipt;
    this.focused.replaying = true;
    this.offer = undefined;
  }

  dismiss(): void {
    this.card = undefined;
    this.offer = undefined;
  }

  recent(): AwayReceipt[] {
    return this.state.keys().filter(key => key.startsWith(RECEIPT)).flatMap(key => {
      const value = this.state.get<AwayReceipt>(key);
      return value?.summary?.version === 1 && key === RECEIPT + value.id ? [value] : [];
    }).sort((a, b) => Date.parse(b.summary.period.to) - Date.parse(a.summary.period.to));
  }

  private saveVisit(visit: Visit, receipt?: AwayReceipt, retire: readonly string[] = []): void {
    this.visit = visit;
    this.writes = this.writes.then(async () => {
      if (receipt) await this.state.update(RECEIPT + receipt.id, receipt);
      await this.state.update(VISIT, visit);
      if (retire.length) this.retirePresentedExpiries?.(retire);
      if (receipt) this.onSaved?.();
    }).catch(this.onError);
  }
}
