/** Serialize writes of the current Edit history, including edits arriving during a save. */
export class EditHistorySave {
  private pending = new Set<string | undefined>();
  private timer?: ReturnType<typeof setTimeout>;
  private tail = Promise.resolve();

  constructor(private readonly save: () => Promise<void>, private readonly report: (error: unknown) => void) {}

  changed(turnId?: string): void {
    this.pending.add(turnId);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush().catch(this.report); }, 1500);
  }

  turnEnded(turnId: string): void {
    if (this.pending.has(turnId)) void this.flush().catch(this.report);
  }

  flush(force = false): Promise<void> {
    clearTimeout(this.timer);
    const write = this.tail.then(async () => {
      if (!this.pending.size && !force) return;
      const changes = this.pending;
      this.pending = new Set();
      try { await this.save(); }
      catch (error) {
        for (const id of changes) this.pending.add(id);
        if (force) this.pending.add(undefined);
        throw error;
      }
    });
    this.tail = write.catch(() => undefined);
    return write;
  }

  reset(clear: () => Promise<void>): Promise<void> {
    clearTimeout(this.timer);
    const reset = this.tail.then(clear).then(() => this.pending.clear());
    this.tail = reset.catch(() => { if (this.pending.size) this.changed(); });
    return reset;
  }
}
