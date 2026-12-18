/** Display-only protocol: none of these identities or revisions authorise host actions. */
export interface TranscriptIdentity {
  readonly hostInstanceId: string;
  readonly agentId: string;
  readonly conversationId: string;
  readonly generation: number;
}
export interface TranscriptRow {
  readonly kind: string;
  readonly seq?: number;
  readonly id?: string;
  readonly live?: boolean;
  readonly blocks?: readonly unknown[];
}
/** All source rows arrive with normalized durable identity, including a live row's future committed sequence. */
export function transcriptRowId(row: TranscriptRow): string {
  switch (row.kind) {
    case 'message': return 'msg:' + row.seq;
    case 'reasoning': return 'reasoning:' + (row.seq ?? row.id);
    case 'marker': return 'marker:' + (row.seq ?? row.id);
    case 'jobOutcome': return 'outcome:' + row.id;
    case 'requestSummary': return 'summary:' + row.id;
    case 'contextManifest': return 'context:' + row.id;
    case 'earlierResults': return 'earlier:' + row.id;
    default: return row.kind + ':' + row.id;
  }
}

export interface ProjectedItem<R extends TranscriptRow = TranscriptRow> {
  readonly id: string;
  readonly version: number;
  readonly row: Readonly<R>;
}
export type DispositionKind = 'deleted' | 'window-trim' | 'notice-hidden' | 'finalized' | 'replaced';
export interface TranscriptDisposition {
  readonly id: string;
  readonly kind: DispositionKind;
  readonly replacementId?: string;
}
export interface TranscriptSnapshot<R extends TranscriptRow = TranscriptRow, D = unknown, L = unknown, W = unknown> {
  readonly identity: TranscriptIdentity;
  readonly revision: number;
  readonly orderedItems: readonly ProjectedItem<R>[];
  readonly dock: D;
  readonly liveness: L;
  readonly window: W;
  readonly dispositions: readonly TranscriptDisposition[];
}
export interface TranscriptBlockPatch {
  readonly id: string;
  readonly baseVersion: number;
  readonly version: number;
  readonly replaceFrom: number;
  readonly blocks: readonly unknown[];
  /** First frame of a new trailing live row; blocks are supplied by this patch. */
  readonly start?: TranscriptRow;
}
export interface TranscriptFrame {
  readonly revision: number;
  readonly patch: TranscriptBlockPatch;
}
export interface TranscriptDelta<R extends TranscriptRow = TranscriptRow, D = unknown, L = unknown, W = unknown> {
  readonly identity: TranscriptIdentity;
  readonly baseRevision: number;
  readonly revision: number;
  readonly upserts: readonly ProjectedItem<R>[];
  readonly removes: readonly string[];
  readonly order?: readonly string[];
  readonly blockPatches?: readonly TranscriptBlockPatch[];
  readonly dock?: D;
  readonly liveness?: L;
  readonly window?: W;
  readonly dispositions: readonly TranscriptDisposition[];
}
export interface TranscriptSubscription {
  readonly page: string;
  readonly selection: number;
  readonly token: number;
}
export type TranscriptEnvelope<R extends TranscriptRow = TranscriptRow, D = unknown, L = unknown, W = unknown> =
  | (TranscriptSubscription & { readonly command: 'transcriptSnapshot'; readonly snapshot: TranscriptSnapshot<R, D, L, W> })
  | (TranscriptSubscription & { readonly command: 'transcriptDelta'; readonly delta: TranscriptDelta<R, D, L, W> })
  | { readonly command: 'transcriptFrame'; readonly token: number; readonly frame: TranscriptFrame };

export function encodeTranscript<R extends TranscriptRow, D, L, W>(
  subscription: TranscriptSubscription,
  snapshot: TranscriptSnapshot<R, D, L, W>,
  delta?: TranscriptDelta<R, D, L, W>,
): TranscriptEnvelope<R, D, L, W> {
  return delta ? { ...subscription, command: 'transcriptDelta', delta } : { ...subscription, command: 'transcriptSnapshot', snapshot };
}

/** Kept self-contained so the exact reducer can be injected in the single emitted chat script. */
export function createTranscriptReducer(page: string, rowId = transcriptRowId) {
  let selection = -1;
  let token = -1;
  let accepted: TranscriptSnapshot | undefined;
  let resyncing = false;
  const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  const bounded = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;
  const identityValid = (identity: TranscriptIdentity) => !!identity && bounded(identity.hostInstanceId)
    && typeof identity.agentId === 'string' && identity.agentId.length <= 512 && bounded(identity.conversationId)
    && integer(identity.generation);
  const sameIdentity = (a: TranscriptIdentity, b: TranscriptIdentity) => a.hostInstanceId === b.hostInstanceId
    && a.agentId === b.agentId && a.conversationId === b.conversationId && a.generation === b.generation;
  const rowKinds = ['message', 'reasoning', 'marker', 'tool', 'delegation', 'jobOutcome', 'requestSummary', 'contextManifest', 'earlierResults', 'soloSuggestion', 'historyTrimmed'];
  const itemValid = (item: ProjectedItem) => !!item && bounded(item.id) && integer(item.version) && item.version > 0
    && !!item.row && rowKinds.includes(item.row.kind) && rowId(item.row) === item.id
    && (item.row.blocks === undefined || Array.isArray(item.row.blocks));
  const distinct = (ids: readonly string[]) => new Set(ids).size === ids.length;
  const record = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
  const dispositionsValid = (items: readonly TranscriptDisposition[]) => Array.isArray(items)
    && items.every(item => item && bounded(item.id) && ['deleted', 'window-trim', 'notice-hidden', 'finalized', 'replaced'].includes(item.kind)
      && (item.replacementId === undefined || bounded(item.replacementId)))
    && distinct(items.map(item => item.id));
  function gap() {
    if (resyncing) return { status: 'ignored' as const, snapshot: accepted };
    resyncing = true;
    return { status: 'request' as const, snapshot: accepted };
  }
  function apply(envelope: TranscriptEnvelope) {
    if (envelope?.command === 'transcriptFrame') {
      if (!accepted || envelope.token !== token || resyncing) return { status: 'ignored' as const, snapshot: accepted };
      const frame = envelope.frame;
      if (!frame || !integer(frame.revision)) return gap();
      if (frame.revision <= accepted.revision) return { status: 'ignored' as const, snapshot: accepted };
      const p = frame.patch;
      if (frame.revision !== accepted.revision + 1 || !p || !bounded(p.id) || !integer(p.baseVersion)
        || p.version !== p.baseVersion + 1 || !integer(p.replaceFrom) || !Array.isArray(p.blocks)) return gap();
      const index = accepted.orderedItems.findIndex(item => item.id === p.id);
      const prior = accepted.orderedItems[index];
      const rows = accepted.orderedItems.slice();
      if (p.start) {
        if (prior || p.baseVersion !== 0 || p.replaceFrom !== 0 || p.start.live !== true || p.start.blocks !== undefined
          || !itemValid({ id: p.id, version: p.version, row: p.start })) return gap();
        rows.push({ id: p.id, version: p.version, row: { ...p.start, blocks: p.blocks } });
      } else {
        if (!prior || !prior.row.live || !prior.row.blocks || prior.version !== p.baseVersion || p.replaceFrom > prior.row.blocks.length) return gap();
        rows[index] = { id: p.id, version: p.version, row: { ...prior.row, blocks: [...prior.row.blocks.slice(0, p.replaceFrom), ...p.blocks] } };
      }
      accepted = { ...accepted, revision: frame.revision, orderedItems: rows, dispositions: [] };
      return { status: 'accepted' as const, snapshot: accepted, frameItem: rows[p.start ? rows.length - 1 : index] };
    }
    if (!envelope || envelope.page !== page || !integer(envelope.selection) || envelope.selection < selection) {
      return { status: 'ignored' as const, snapshot: accepted };
    }
    if (envelope.command === 'transcriptSnapshot') {
      if (envelope.token < token) return { status: 'ignored' as const, snapshot: accepted };
      const next = envelope.snapshot;
      if (!integer(envelope.token) || !next || !identityValid(next.identity) || !integer(next.revision) || !Array.isArray(next.orderedItems)
        || !next.orderedItems.every(itemValid) || !distinct(next.orderedItems.map(item => item.id))
        || !record(next.dock) || !record(next.liveness) || !record(next.window) || !dispositionsValid(next.dispositions)) return gap();
      if (accepted && envelope.selection === selection) {
        if (!sameIdentity(accepted.identity, next.identity)) {
          if (accepted.identity.hostInstanceId !== next.identity.hostInstanceId || accepted.identity.conversationId !== next.identity.conversationId
            || next.identity.generation <= accepted.identity.generation) return { status: 'ignored' as const, snapshot: accepted };
        } else if (next.revision < accepted.revision) return { status: 'ignored' as const, snapshot: accepted };
      }
      selection = envelope.selection;
      token = envelope.token;
      accepted = next;
      resyncing = false;
      return { status: 'accepted' as const, snapshot: accepted };
    }
    if (envelope.command !== 'transcriptDelta') return { status: 'ignored' as const, snapshot: accepted };
    if (envelope.token !== token) return { status: 'ignored' as const, snapshot: accepted };
    const delta = envelope.delta;
    if (!delta || !identityValid(delta.identity) || !integer(delta.revision) || !integer(delta.baseRevision)) return gap();
    if (!accepted || envelope.selection > selection) return gap();
    if (!sameIdentity(accepted.identity, delta.identity) || delta.revision <= accepted.revision || resyncing) {
      return { status: 'ignored' as const, snapshot: accepted };
    }
    if (delta.baseRevision !== accepted.revision || delta.revision !== delta.baseRevision + 1
      || !Array.isArray(delta.upserts) || !delta.upserts.every(itemValid) || !Array.isArray(delta.removes)
      || !delta.removes.every(bounded) || !dispositionsValid(delta.dispositions)
      || (delta.dock !== undefined && !record(delta.dock)) || (delta.liveness !== undefined && !record(delta.liveness))
      || (delta.window !== undefined && !record(delta.window))
      || (delta.blockPatches !== undefined && !Array.isArray(delta.blockPatches))) return gap();
    const patches = delta.blockPatches ?? [];
    if (!patches.every(p => p && bounded(p.id) && integer(p.baseVersion) && integer(p.version)
      && integer(p.replaceFrom) && Array.isArray(p.blocks))) return gap();
    if (!distinct([...delta.removes, ...delta.upserts.map(item => item.id), ...patches.map(patch => patch.id)])) return gap();
    const rows = new Map(accepted.orderedItems.map(item => [item.id, item]));
    for (const id of delta.removes) if (!rows.delete(id)) return gap();
    for (const item of delta.upserts) {
      const prior = rows.get(item.id);
      if (prior && item.version <= prior.version) return gap();
      rows.set(item.id, item);
    }
    for (const patch of patches) {
      const prior = rows.get(patch.id);
      if (!prior || !prior.row.live || !prior.row.blocks || prior.version !== patch.baseVersion
        || patch.version !== patch.baseVersion + 1 || patch.replaceFrom > prior.row.blocks.length) return gap();
      rows.set(patch.id, { id: patch.id, version: patch.version,
        row: { ...prior.row, blocks: [...prior.row.blocks.slice(0, patch.replaceFrom), ...patch.blocks] } });
    }
    const order = delta.order ?? accepted.orderedItems.map(item => item.id);
    if (!Array.isArray(order) || !distinct(order) || order.length !== rows.size || order.some(id => !rows.has(id))) return gap();
    accepted = { identity: delta.identity, revision: delta.revision, orderedItems: order.map(id => rows.get(id)!),
      dock: delta.dock === undefined ? accepted.dock : delta.dock,
      liveness: delta.liveness === undefined ? accepted.liveness : delta.liveness,
      window: delta.window === undefined ? accepted.window : delta.window, dispositions: delta.dispositions };
    return { status: 'accepted' as const, snapshot: accepted };
  }
  return { apply, current: () => accepted, selection: () => selection };
}
