/** Coalesce refreshes for the same measured program, including manual refresh while it loads. */
export class CliInventoryRefresh {
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly attempted = new Set<string>();

  run(identity: string, manual: boolean, refresh: () => Promise<boolean>, inventoryNeeded = false): Promise<boolean> {
    const pending = this.pending.get(identity);
    if (pending) return pending;
    // A reviewer with no current list can retry a failure or replace an evicted inventory.
    if (!manual && !inventoryNeeded && this.attempted.has(identity)) return Promise.resolve(false);
    this.attempted.add(identity);
    const work = Promise.resolve().then(refresh).catch(() => false).finally(() => this.pending.delete(identity));
    this.pending.set(identity, work);
    return work;
  }
}

/** A background Codex refresh can spend an existing consent only for a changed version. */
export function shouldRefreshCodexInventory(previous: string | undefined, current: string,
  hasCurrentInventory: boolean, alreadyAllowed: boolean): boolean {
  return !!previous && previous !== current && !hasCurrentInventory && alreadyAllowed;
}
