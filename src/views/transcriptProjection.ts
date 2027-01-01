import type { ProjectedItem, TranscriptBlockPatch, TranscriptDelta, TranscriptDisposition, TranscriptFrame, TranscriptIdentity, TranscriptRow, TranscriptSnapshot } from './transcriptProjectionProtocol';

import { transcriptRowId } from './transcriptProjectionProtocol';
export { transcriptRowId } from './transcriptProjectionProtocol';

function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
function copy<T>(value: T): T {
  return immutable(JSON.parse(JSON.stringify(value)) as T);
}
export { copy as copyProjectionValue };

function equal(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** Compare a detached JSON snapshot with current facts without serializing unchanged strings and blocks. */
export function sameProjectionValue(stored: unknown, current: unknown): boolean {
  return compareProjectionValue(stored, current) ?? equal(stored, current);
}

function compareProjectionValue(stored: unknown, current: unknown): boolean | undefined {
  if (stored === current) return true;
  if (typeof current === 'function' && 'toJSON' in current) return undefined;
  if (!current || typeof current !== 'object') {
    return stored === null && typeof current === 'number' && !Number.isFinite(current);
  }
  // Let the original serializer see the whole value so a custom toJSON receives its actual key.
  const prototype = Object.getPrototypeOf(current);
  if ('toJSON' in current || (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype)) {
    return undefined;
  }
  if (Array.isArray(current)) {
    if (!Array.isArray(stored) || stored.length !== current.length) return false;
    for (let index = 0; index < current.length; index++) {
      const item = current[index];
      if (typeof item === 'function' && 'toJSON' in item) return undefined;
      const equalItem = compareProjectionValue(stored[index], omittedFromObject(item) ? null : item);
      if (equalItem !== true) return equalItem;
    }
    return true;
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  const before = stored as Record<string, unknown>;
  const after = current as Record<string, unknown>;
  const keys = Object.keys(before);
  let index = 0;
  for (const key of Object.keys(after)) {
    const value = after[key];
    if (typeof value === 'function' && 'toJSON' in value) return undefined;
    if (omittedFromObject(value)) continue;
    if (key !== keys[index++]) return false;
    const equalField = compareProjectionValue(before[key], value);
    if (equalField !== true) return equalField;
  }
  return index === keys.length;
}

function omittedFromObject(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

export interface TranscriptFacts<R extends TranscriptRow, D, L, W> {
  readonly orderedRows: readonly R[];
  readonly dock: D;
  readonly liveness: L;
  readonly window: W;
  readonly dispositions: readonly TranscriptDisposition[];
}
export interface TranscriptCommit<R extends TranscriptRow, D, L, W> {
  readonly snapshot: TranscriptSnapshot<R, D, L, W>;
  readonly delta?: TranscriptDelta<R, D, L, W>;
}
export function sameTranscriptIdentity(a: TranscriptIdentity, b: TranscriptIdentity): boolean {
  return a.hostInstanceId === b.hostInstanceId && a.agentId === b.agentId
    && a.conversationId === b.conversationId && a.generation === b.generation;
}

/** Commit normalized facts once; unchanged rows are structurally shared with the prior projection. */
export function buildTranscriptProjection<R extends TranscriptRow, D, L, W>(
  identity: TranscriptIdentity, facts: TranscriptFacts<R, D, L, W>,
  previous?: TranscriptSnapshot<R, D, L, W>,
): TranscriptCommit<R, D, L, W> {
  const base = previous && sameTranscriptIdentity(previous.identity, identity) ? previous : undefined;
  const old = new Map(base?.orderedItems.map(item => [item.id, item]));
  const upserts: ProjectedItem<R>[] = [];
  const seen = new Set<string>();
  const items = facts.orderedRows.flatMap(row => {
    const id = transcriptRowId(row);
    if (seen.has(id)) {
      console.warn('[UnodeAi] Duplicate transcript identity:', id);
      return [];
    }
    seen.add(id);
    const before = old.get(id);
    old.delete(id);
    if (before && sameProjectionValue(before.row, row)) return before;
    const item = immutable({ id, version: (before?.version ?? 0) + 1, row: copy(row) });
    upserts.push(item);
    return item;
  });
  const order = items.map(item => item.id);
  const removes = [...old.keys()];
  const orderChanged = !equal(base?.orderedItems.map(item => item.id), order);
  const dockChanged = !equal(base?.dock, facts.dock);
  const livenessChanged = !equal(base?.liveness, facts.liveness);
  const windowChanged = !equal(base?.window, facts.window);
  if (base && !upserts.length && !removes.length && !orderChanged && !dockChanged && !livenessChanged && !windowChanged
    && !facts.dispositions.length) return { snapshot: base };
  const revision = (base?.revision ?? 0) + 1;
  const snapshot = immutable({ identity: base?.identity ?? copy(identity), revision, orderedItems: items,
    dock: dockChanged ? copy(facts.dock) : base!.dock,
    liveness: livenessChanged ? copy(facts.liveness) : base!.liveness,
    window: windowChanged ? copy(facts.window) : base!.window,
    dispositions: copy(facts.dispositions) });
  if (!base) return { snapshot };
  return { snapshot, delta: immutable({ identity: snapshot.identity, baseRevision: base.revision, revision, upserts, removes,
    ...(orderChanged ? { order } : {}), ...(dockChanged ? { dock: snapshot.dock } : {}),
    ...(livenessChanged ? { liveness: snapshot.liveness } : {}), ...(windowChanged ? { window: snapshot.window } : {}),
    dispositions: snapshot.dispositions }) };
}

/**
 * A live cursor is subordinate to the immutable semantic snapshot. The parser owns
 * the frame's block arrays (it replaces, never mutates, them). Retain that array
 * by reference and advance only the named live item's version and revision.
 * Materialize a new immutable snapshot only at a snapshot/semantic boundary.
 */
export class LiveTranscriptProjection<R extends TranscriptRow, D, L, W> {
  private readonly live = new Map<string, { index: number; version: number; blocks: readonly unknown[]; start?: R }>();
  private readonly known = new Set<string>();
  private nextIndex: number;
  private revision: number;

  constructor(private base: TranscriptSnapshot<R, D, L, W>) {
    this.revision = base.revision;
    this.nextIndex = base.orderedItems.length;
    base.orderedItems.forEach((item, index) => {
      this.known.add(item.id);
      if (item.row.live && item.row.blocks) this.live.set(item.id, { index, version: item.version, blocks: item.row.blocks });
    });
  }

  hasLive(id: string): boolean { return this.live.has(id); }

  patch(id: string, replaceFrom: number, blocks: readonly unknown[], allBlocks: readonly unknown[], start?: R): TranscriptFrame | undefined {
    const live = this.live.get(id);
    if (!live && start && start.live && !this.known.has(id) && transcriptRowId(start) === id) {
      this.known.add(id);
      this.live.set(id, { index: this.nextIndex++, version: 1, blocks: allBlocks, start });
      return { revision: ++this.revision, patch: { id, baseVersion: 0, version: 1, replaceFrom: 0, blocks: allBlocks, start } };
    }
    if (!live || replaceFrom < 0 || replaceFrom > live.blocks.length || replaceFrom + blocks.length !== allBlocks.length) return undefined;
    const patch: TranscriptBlockPatch = { id, baseVersion: live.version, version: live.version + 1, replaceFrom, blocks };
    live.version = patch.version;
    live.blocks = allBlocks;
    return { revision: ++this.revision, patch };
  }

  snapshot(): TranscriptSnapshot<R, D, L, W> {
    if (this.base.revision === this.revision) return this.base;
    const orderedItems = this.base.orderedItems.slice();
    for (const [id, live] of this.live) {
      const prior = orderedItems[live.index];
      if (!prior || prior.version !== live.version) {
        orderedItems[live.index] = immutable({ id, version: live.version,
          row: { ...(prior?.row ?? live.start!), blocks: copy(live.blocks) } });
      }
    }
    this.base = immutable({ ...this.base, revision: this.revision, orderedItems, dispositions: [] });
    return this.base;
  }
}

export function patchTranscriptProjection<R extends TranscriptRow, D, L, W>(
  cursor: LiveTranscriptProjection<R, D, L, W>, id: string, replaceFrom: number,
  blocks: readonly unknown[], allBlocks: readonly unknown[], start?: R,
): TranscriptFrame | undefined {
  return cursor.patch(id, replaceFrom, blocks, allBlocks, start);
}

/** Placement is computed by the host adapter (exact turn linkage and stable sequence), then ordered once here. */
export function orderProjectedRows<R extends { readonly ts: string }>(rows: readonly { row: R; position: number }[]): R[] {
  return [...rows].sort((a, b) => a.position - b.position || a.row.ts.localeCompare(b.row.ts)).map(item => item.row);
}

interface WindowRow extends TranscriptRow {
  readonly ts: string;
  readonly phase?: string;
  readonly working?: number;
  readonly items?: readonly { readonly status: string }[];
}

function finishedBefore(item: WindowRow, oldestAt: number): boolean {
  const at = Date.parse(item.ts);
  // A stored row without a time reads 1970-01-01 (the stores' placeholder): it has no time, and stays.
  if (!Number.isFinite(oldestAt) || !Number.isFinite(at) || at <= 0 || at > oldestAt) return false;
  switch (item.kind) {
    case 'tool': return item.phase !== 'use';
    case 'reasoning': return item.live !== true;
    case 'delegation': return item.working === 0 && !(item.items ?? []).some((task) => task.status === 'working' || task.status === 'delegating');
    case 'contextManifest':
    case 'soloSuggestion':
    case 'marker':
      return true;
    default:
      return false;
  }
}

export function windowProjectedRows<R extends WindowRow>(items: readonly R[], trimmed: boolean, marker: (ts: string) => R): R[] {
  if (!trimmed) return [...items];
  const oldest = items.find(item => item.kind === 'message');
  const at = oldest ? items.indexOf(oldest) : 0;
  const oldestAt = oldest ? Date.parse(oldest.ts) : Number.NaN;
  const rows = items.map((item, index) => index < at && finishedBefore(item, oldestAt) ? { ...item, beforeOldest: true as const } : item);
  return [marker(oldest?.ts ?? ''), ...rows];
}
