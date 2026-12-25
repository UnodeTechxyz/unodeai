/*---------------------------------------------------------------------------------------------
 *  TurnContextManifest
 *
 *  A host-owned, read-only account of the context assembled for one agent turn.  It deliberately
 *  records bytes and a plainly labelled byte-derived token estimate; it does not pretend a model
 *  tokenizer, image encoder, staleness detector, or sensitivity classifier exists before it does.
 *--------------------------------------------------------------------------------------------*/

import { redactDiagnosticText } from '../security/diagnosticRedaction';

export type ContextSourceKind =
  | 'user-request'
  | 'repository-instruction'
  | 'project-knowledge-index'
  | 'project-conventions'
  | 'shared-memory'
  | 'skill-summary'
  | 'context-mention'
  | 'user-attachment'
  | 'workspace-orientation'
  | 'historical-context';

export interface ContextManifestSource {
  kind: ContextSourceKind;
  /** What was supplied, without reproducing its potentially sensitive contents in the UI. */
  label: string;
  /** Where it came from: a workspace path, attachment name, or host surface. */
  location: string;
  /** The text actually supplied to the model. Omit only when a textual byte/token estimate is unavailable. */
  text?: string;
  /** Use when the host can disclose text size without retaining another copy of its contents. */
  textBytes?: number;
  /** Raw bytes supplied through a non-text modality (currently image attachments). */
  bytes?: number;
  /** The admission rule, rather than an invented model-side explanation. */
  reason: string;
  /** Filesystem fact captured by the host for a workspace source; never model-inferred. */
  modifiedAt?: string;
  /** POSIX permission bits from the filesystem, when the host could read them. */
  fileMode?: number;
  /** Whether the workspace's .gitignore mechanically matches this source path. */
  gitIgnored?: boolean;
  /** Mechanical sensitivity signals only. Labels never include the matched content. */
  sensitivitySignals?: readonly string[];
  /** Selected-row counts for this exact shared-memory text snapshot. Never includes note prose. */
  memoryTrustCounts?: SharedMemoryTrustCounts;
}

export interface SharedMemoryTrustCounts {
  untrusted: number;
  humanAttested: number;
}

/**
 * A non-rebuildable source supplied with the user's current turn, retained behind an opaque,
 * expiring content id so a coordinator can hand it to a delegate without copying its text into a
 * bus message or forking conversation history.
 */
export interface DelegationContentSource {
  assetId: string;
  kind: Extract<ContextSourceKind, 'user-request' | 'context-mention' | 'user-attachment'>;
  label: string;
  location: string;
  /** Honest size receipt; text is deliberately not repeated on the delegation path. */
  textBytes?: number;
  bytes?: number;
  mediaKind: 'text' | 'pdf' | 'image' | 'binary';
  wordReviewViews?: readonly import('../office/word/WordReviewViews').WordReviewView[];
}

export type ContextStaleness = 'modified-within-90-days' | 'unchanged-90-days-or-more' | 'unavailable';
export type ContextSensitivity = 'no-mechanical-signal' | 'potentially-sensitive' | 'unavailable';

/** A visible age threshold, not a claim that a source is incorrect. */
export const CONTEXT_STALENESS_WARNING_DAYS = 90;

export interface TurnContextManifestEntry {
  kind: ContextSourceKind;
  label: string;
  location: string;
  bytes: number;
  /** Undefined means the source was supplied but no honest text-token estimate is available. */
  estimatedTokens?: number;
  tokenEstimate: 'bytes / 4' | 'unavailable';
  reason: string;
  /** Source modification age, from filesystem metadata. It never asserts content correctness. */
  staleness: ContextStaleness;
  modifiedAt?: string;
  ageDays?: number;
  /** Mechanical signal only; no source content or model classification is exposed. */
  sensitivity: ContextSensitivity;
  sensitivitySignals?: string[];
  /** Present only for a shared-memory entry and bounded by the prompt row budget. */
  memoryTrustCounts?: SharedMemoryTrustCounts;
}

export interface TurnContextManifest {
  schemaVersion: 1;
  entries: TurnContextManifestEntry[];
  sourceCount: number;
  totalBytes: number;
  /** Text-only estimate. Image/non-text sources remain counted, but are visibly excluded from this number. */
  estimatedTextTokens: number;
  tokenEstimateLabel: TokenEstimateLabel;
}

/** Host identity for the first admitted turn of one delegation attempt. */
export interface DelegatedContextTurn {
  handle: string;
  coordinatorId: string;
  attemptId: string;
  turnId: string;
}

export type DelegatedContextSource = Pick<TurnContextManifestEntry, 'kind' | 'label' | 'location' | 'bytes'>;

export function delegatedContextSources(manifest: TurnContextManifest): DelegatedContextSource[] {
  return manifest.entries.map(({ kind, label, location, bytes, sensitivity }) => {
    const absolute = /^(?:[a-z]:[\\/]|[\\/]|file:)/i;
    const sensitive = sensitivity === 'potentially-sensitive';
    return {
      kind,
      label: sensitive ? 'Sensitive source' : absolute.test(label) ? 'File' : redactDiagnosticText(label),
      location: kind === 'user-attachment' ? 'Chat attachment'
        : sensitive || absolute.test(location) ? 'Private location' : redactDiagnosticText(location),
      bytes,
    };
  });
}

/** A deliberately lossy witness, not a tokenizer result. Four bytes/token is easy to inspect and label. */
/**
 * What the receipt's token number covers — and, as importantly, what it does not.
 *
 * It counts the ATTACHED SOURCES only. The request also carries the conversation history, the system
 * prompt, and the tool definitions, none of which appear here. A user on 2026-08-11 read "~9,147 text
 * tokens" beside a gateway rejecting the turn as too large and reasonably concluded one of the two was
 * lying. Neither was: they measure different things, and only one of them said so.
 */
export const TOKEN_ESTIMATE_LABEL = 'Attached sources only — the conversation, system prompt, and tool definitions are not counted here. Estimated from text bytes (bytes / 4); non-text sources excluded' as const;

export type TokenEstimateLabel = typeof TOKEN_ESTIMATE_LABEL;

export function estimateTokensFromBytes(bytes: number): number {
  return Math.ceil(Math.max(0, Math.floor(bytes)) / 4);
}

export function textContextSource(
  kind: ContextSourceKind,
  label: string,
  location: string,
  text: string | undefined,
  reason: string,
): ContextManifestSource | undefined {
  if (!text?.trim()) {
    return undefined;
  }
  return { kind, label, location, text, reason };
}

/**
 * Build a manifest-only receipt for an opaque source handed off by a coordinator. `on-demand`: the agent reads it
 * through the host's grant-checked reader tools. `inline`: the route has no such reader, and the source is listed
 * only after the route reported it in the input it sent.
 */
export function delegatedContentManifestSource(
  source: DelegationContentSource,
  delivery: 'on-demand' | 'inline' = 'on-demand',
): ContextManifestSource | undefined {
  if (!/^content-[1-9]\d*$/.test(source.assetId) ||
      (source.kind !== 'user-request' && source.kind !== 'context-mention' && source.kind !== 'user-attachment') ||
      (source.mediaKind !== 'text' && source.mediaKind !== 'pdf' && source.mediaKind !== 'image' && source.mediaKind !== 'binary')) {
    return undefined;
  }
  const textBytes = Number.isSafeInteger(source.textBytes) && source.textBytes! >= 0
    ? source.textBytes
    : undefined;
  const bytes = Number.isSafeInteger(source.bytes) && source.bytes! >= 0
    ? source.bytes
    : undefined;
  return {
    kind: source.kind,
    label: `Delegated user source: ${source.label || source.kind}`,
    location: source.location || 'coordinator source handoff',
    ...(textBytes !== undefined ? { textBytes } : {}),
    ...(textBytes === undefined && bytes !== undefined ? { bytes } : {}),
    reason: delivery === 'inline'
      ? `coordinator forwarded this turn-supplied ${source.mediaKind} source; the route reported it in the input it sent`
      : `coordinator forwarded this turn-supplied ${source.mediaKind} source as an opaque content asset; read it on demand`,
  };
}

/**
 * v0.9.97: what the turn's manifest leaves to the route. `at-dispatch`: forwarded sources are listed when the turn is
 * sent, because the agent reads them through the host's grant-checked reader. `when-delivered`: the route carries
 * them in its input, so they are listed only when it reports them sent, and the dispatch manifest leaves them out.
 */
export interface TurnManifestOptions {
  delegatedSources: 'at-dispatch' | 'when-delivered';
}

/** The forwarded sources an assignment's dispatch manifest lists: none for a route that lists them when delivered. */
export function dispatchDelegatedSources(
  messageType: string,
  sources: readonly DelegationContentSource[] | undefined,
  options: TurnManifestOptions | undefined,
): (ContextManifestSource | undefined)[] {
  if (messageType !== 'task.assign' || options?.delegatedSources === 'when-delivered') return [];
  return (sources ?? []).map((source) => delegatedContentManifestSource(source));
}

export function createTurnContextManifest(sources: readonly (ContextManifestSource | undefined)[]): TurnContextManifest {
  const entries: TurnContextManifestEntry[] = sources.filter((source): source is ContextManifestSource => !!source).map((source): TurnContextManifestEntry => {
    const textual = source.text !== undefined || source.textBytes !== undefined;
    const bytes = source.text !== undefined
      ? Buffer.byteLength(source.text, 'utf8')
      : textual
        ? Math.max(0, Math.floor(source.textBytes ?? 0))
        : Math.max(0, Math.floor(source.bytes ?? 0));
    const staleness = sourceStaleness(source.modifiedAt);
    const sensitivitySignals = sourceSensitivitySignals(source);
    const memoryTrustCounts = source.kind === 'shared-memory'
      ? validMemoryTrustCounts(source.memoryTrustCounts)
      : undefined;
    return {
      kind: source.kind,
      label: source.label,
      location: source.location,
      bytes,
      estimatedTokens: textual ? estimateTokensFromBytes(bytes) : undefined,
      tokenEstimate: textual ? 'bytes / 4' : 'unavailable',
      reason: source.reason,
      staleness: staleness.state,
      ...(staleness.modifiedAt ? { modifiedAt: staleness.modifiedAt } : {}),
      ...(staleness.ageDays !== undefined ? { ageDays: staleness.ageDays } : {}),
      sensitivity: sensitivitySignals.length > 0 ? 'potentially-sensitive' as const : sourceCanCarrySensitivity(source) ? 'no-mechanical-signal' as const : 'unavailable' as const,
      ...(sensitivitySignals.length > 0 ? { sensitivitySignals } : {}),
      ...(memoryTrustCounts ? { memoryTrustCounts } : {}),
    };
  });
  return {
    schemaVersion: 1,
    entries,
    sourceCount: entries.length,
    totalBytes: entries.reduce((total, entry) => total + entry.bytes, 0),
    estimatedTextTokens: entries.reduce((total, entry) => total + (entry.estimatedTokens ?? 0), 0),
    tokenEstimateLabel: TOKEN_ESTIMATE_LABEL,
  };
}

function sourceStaleness(modifiedAt: string | undefined): { state: ContextStaleness; modifiedAt?: string; ageDays?: number } {
  if (!modifiedAt) {
    return { state: 'unavailable' };
  }
  const parsed = Date.parse(modifiedAt);
  if (!Number.isFinite(parsed)) {
    return { state: 'unavailable' };
  }
  const ageDays = Math.max(0, Math.floor((Date.now() - parsed) / 86_400_000));
  return {
    state: ageDays >= CONTEXT_STALENESS_WARNING_DAYS ? 'unchanged-90-days-or-more' : 'modified-within-90-days',
    modifiedAt: new Date(parsed).toISOString(),
    ageDays,
  };
}

function sourceSensitivitySignals(source: ContextManifestSource): string[] {
  const signals = new Set(source.sensitivitySignals ?? []);
  if (source.gitIgnored) {
    signals.add('path is matched by .gitignore');
  }
  // A source readable only by its owner is not proof of a secret, but it is a conservative local signal.
  if (source.fileMode !== undefined && (source.fileMode & 0o077) === 0) {
    signals.add('owner-only filesystem mode');
  }
  return [...signals];
}

function sourceCanCarrySensitivity(source: ContextManifestSource): boolean {
  return source.modifiedAt !== undefined || source.fileMode !== undefined || source.gitIgnored !== undefined || source.sensitivitySignals !== undefined;
}

function validMemoryTrustCounts(value: SharedMemoryTrustCounts | undefined): SharedMemoryTrustCounts | undefined {
  if (!value
    || !Number.isSafeInteger(value.untrusted)
    || !Number.isSafeInteger(value.humanAttested)
    || value.untrusted < 0
    || value.humanAttested < 0
    || value.untrusted + value.humanAttested > 30) {
    return undefined;
  }
  return { untrusted: value.untrusted, humanAttested: value.humanAttested };
}

/**
 * Add the sources a route reported in the payload it sent: the user's attachments, and delegated sources a route
 * carries inline. They go right after the request and its @ context, where attachments stood when they were listed
 * at Send.
 */
export function insertDeliveredContextSources(
  manifest: TurnContextManifest,
  sources: readonly (ContextManifestSource | undefined)[],
): TurnContextManifest {
  const added = createTurnContextManifest(sources).entries;
  if (added.length === 0) {
    return manifest;
  }
  let at = 0;
  while (at < manifest.entries.length && (manifest.entries[at].kind === 'user-request' || manifest.entries[at].kind === 'context-mention')) {
    at++;
  }
  const entries = [...manifest.entries.slice(0, at), ...added, ...manifest.entries.slice(at)];
  return {
    ...manifest,
    entries,
    sourceCount: entries.length,
    totalBytes: entries.reduce((total, entry) => total + entry.bytes, 0),
    estimatedTextTokens: entries.reduce((total, entry) => total + (entry.estimatedTokens ?? 0), 0),
  };
}

/** Keep the immutable record model while adding a source discovered during asynchronous assembly. */
export function appendContextManifestSource(
  manifest: TurnContextManifest,
  source: ContextManifestSource | undefined,
): TurnContextManifest {
  if (!source) {
    return manifest;
  }
  const nextEntry = createTurnContextManifest([source]).entries[0];
  if (!nextEntry) {
    return manifest;
  }
  const entries = [...manifest.entries, nextEntry];
  return {
    ...manifest,
    entries,
    sourceCount: entries.length,
    totalBytes: manifest.totalBytes + nextEntry.bytes,
    estimatedTextTokens: manifest.estimatedTextTokens + (nextEntry.estimatedTokens ?? 0),
  };
}
