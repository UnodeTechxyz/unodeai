/** Local receipt counters. Cards and work intervals may overlap across teammates. */
export class TeamApprovalTiming {
  private readonly active = new Set<string>();
  private readonly cards = new Map<string, string | undefined>();
  private readonly waits = new Map<string, { since: number; count: number }>();
  private workStarted?: number;
  private workMs = 0;
  private waitingMs = 0;
  private shown = 0;
  private withoutItem = 0;
  private reviews = 0;
  private reviewMs = 0;
  private readonly reviewOutcomes = new Map<string, number>();

  working(agent: string, running: boolean, at: number): void {
    if (running) this.active.add(agent);
    else this.active.delete(agent);
    if (this.active.size > 0) this.workStarted ??= at;
    else if (this.workStarted !== undefined) {
      this.workMs += Math.max(0, at - this.workStarted);
      this.workStarted = undefined;
    }
  }

  shownCard(id: string, item: string | undefined, at: number): void {
    if (this.cards.has(id)) return;
    this.cards.set(id, item);
    this.shown++;
    if (!item) { this.withoutItem++; return; }
    const wait = this.waits.get(item);
    if (wait) wait.count++;
    else this.waits.set(item, { since: at, count: 1 });
  }

  answered(id: string, at: number): void {
    const item = this.cards.get(id);
    this.cards.delete(id);
    if (!item) return;
    const wait = this.waits.get(item);
    if (wait && --wait.count === 0) {
      this.waitingMs += Math.max(0, at - wait.since);
      this.waits.delete(item);
    }
  }

  reviewed(elapsedMs: number): void {
    this.reviews++;
    this.reviewMs += Math.max(0, elapsedMs);
  }

  reviewOutcome(outcome: string): void {
    this.reviewOutcomes.set(outcome, (this.reviewOutcomes.get(outcome) ?? 0) + 1);
  }

  read(at: number) {
    const teamWorkMs = this.workMs + (this.workStarted === undefined ? 0 : Math.max(0, at - this.workStarted));
    return {
      shown: this.shown,
      withoutItem: this.withoutItem,
      teamWorkMs,
      cardsPerTeamHour: teamWorkMs > 0 ? this.shown * 3_600_000 / teamWorkMs : undefined,
      completedWaitMs: this.waitingMs,
      openItemWaits: this.waits.size,
      reviews: this.reviews,
      reviewMs: this.reviewMs,
      ...(this.reviewOutcomes.size ? { reviewOutcomes: Object.fromEntries(this.reviewOutcomes) } : {}),
    };
  }
}
