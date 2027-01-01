/** Dirty IDs and the newest outstanding version of each ID. Has no storage backend. */
export class DirtyRunIds {
  private pending = new Map<string, object>();
  private readonly latest = new Map<string, object>();

  add(ids: ReadonlySet<string>): void {
    for (const id of ids) {
      const version = {};
      this.latest.set(id, version);
      this.pending.set(id, version);
    }
  }

  /** Call at write start, when the caller takes the matching record snapshots. */
  take(): { ids: ReadonlySet<string>; confirm(): void; retry(): void } {
    const captured = this.pending;
    this.pending = new Map();
    let settled = false;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      for (const [id, version] of captured) {
        // A newer change owns its own save, even if that save finished before this one.
        if (this.latest.get(id) !== version) continue;
        if (confirmed) this.latest.delete(id);
        else this.pending.set(id, version);
      }
    };
    return { ids: new Set(captured.keys()), confirm: () => finish(true), retry: () => finish(false) };
  }
}
