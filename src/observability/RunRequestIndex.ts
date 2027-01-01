import type { RunRecord } from './RunLedger';

interface Entry {
  run: RunRecord;
  order: number;
  links: readonly string[];
}

/** The ledger's request links, indexed in both directions and kept in ledger order. */
export class RunRequestIndex {
  private readonly entries = new Map<RunRecord, Entry>();
  private readonly byId = new Map<string, Set<Entry>>();
  private readonly incoming = new Map<string, Set<Entry>>();
  private nextOrder = 0;

  constructor(records: readonly RunRecord[]) {
    for (const run of records) this.add(run);
  }

  add(run: RunRecord): void {
    const entry = { run, order: this.nextOrder++, links: [...run.correlationIds] };
    this.entries.set(run, entry);
    this.addTo(this.byId, run.id, entry);
    for (const id of entry.links) this.addTo(this.incoming, id, entry);
  }

  remove(run: RunRecord): void {
    const entry = this.entries.get(run)!;
    this.entries.delete(run);
    this.removeFrom(this.byId, run.id, entry);
    for (const id of entry.links) this.removeFrom(this.incoming, id, entry);
  }

  reorder(records: readonly RunRecord[], added: ReadonlySet<string>): boolean {
    let reordered = false;
    let last = -1;
    records.forEach((run, order) => {
      const entry = this.entries.get(run)!;
      if (!added.has(run.id)) {
        reordered ||= entry.order < last;
        last = entry.order;
      }
      entry.order = order;
    });
    this.nextOrder = records.length;
    return reordered;
  }

  updateLinks(changed: ReadonlySet<string>): void {
    for (const id of changed) {
      for (const entry of this.byId.get(id) ?? []) {
        const links = entry.run.correlationIds;
        if (links.length === entry.links.length && links.every((link, index) => link === entry.links[index])) continue;
        for (const old of entry.links) this.removeFrom(this.incoming, old, entry);
        for (const link of links) this.addTo(this.incoming, link, entry);
        entry.links = [...links];
      }
    }
  }

  find(id: string): RunRecord | undefined {
    let first: Entry | undefined;
    for (const entry of this.byId.get(id) ?? []) {
      if (!first || entry.order < first.order) first = entry;
    }
    return first?.run;
  }

  requestRunsOf(run: RunRecord): RunRecord[] {
    return [...this.connected([run])].flatMap(row => this.entries.get(row) ?? [])
      .sort((a, b) => a.order - b.order).map(entry => entry.run);
  }

  relatedIds(changed: ReadonlySet<string>): Set<string> {
    const seeds = [...changed].flatMap(id => Array.from(this.byId.get(id) ?? [], entry => entry.run));
    return new Set([...changed, ...Array.from(this.connected(seeds), run => run.id)]);
  }

  private connected(seeds: RunRecord[]): Set<RunRecord> {
    const found = new Set(seeds);
    for (const run of found) {
      const visit = (entry: Entry) => {
        if (entry.run.coordinatorId === run.coordinatorId) found.add(entry.run);
      };
      for (const id of run.correlationIds) this.byId.get(id)?.forEach(visit);
      this.incoming.get(run.id)?.forEach(visit);
    }
    return found;
  }

  private addTo(index: Map<string, Set<Entry>>, id: string, entry: Entry): void {
    const entries = index.get(id) ?? new Set<Entry>();
    entries.add(entry);
    index.set(id, entries);
  }

  private removeFrom(index: Map<string, Set<Entry>>, id: string, entry: Entry): void {
    const entries = index.get(id);
    if (entries?.delete(entry) && entries.size === 0) index.delete(id);
  }
}
