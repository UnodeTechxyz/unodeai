import { isDeepStrictEqual } from 'node:util';
import type { RunRecord, RunPermissionKind } from './RunLedger';
import { parseRequestCloseoutRecord, type RequestCloseoutRecordV1 } from './RequestCloseout';
import { ACTIVITY_DISPOSITIONS, ACTIVITY_TOOLS } from './TurnActivity';
import { parseTurnOutcomeReceipt, type TurnOutcomeReceiptV1 } from '../session/turnOutcomeReceipt';
import { sanitizeContentReceipt } from '../content/ContentReceipt';
import { COST_BASES, eventIdentityPayload, validateSpendEvent, type SpendEventV1 } from '../models/spend/SpendTypes';
import { billedUsdToNano } from '../models/spend/Money';
import type { ImageOperationRecord } from '../image/ImageOperationHistory';

export const AUDIT_EXPORT_SCHEMA_VERSION = 1;
const SOURCES = ['runs', 'closeouts', 'turn-outcomes', 'spend', 'image-operations', 'search-history', 'transcription-history'] as const;
export type AuditSource = typeof SOURCES[number];
const RETENTION: Record<AuditSource, string> = {
  runs: '100 runs; time window unknown', closeouts: '100 per agent plus retained conversation turns; time window unknown',
  'turn-outcomes': 'run and closeout limits; terminal message retention unknown', spend: 'unknown',
  'image-operations': 'unknown', 'search-history': '100 operations; event time unavailable',
  'transcription-history': '100 operations; event time unavailable',
};
const EXCLUSIONS = [
  'Only current workspace retained UnodeAi observations; no profile-wide records.',
  'Local export uses records visible in this window; pending or other-window records may be missing. Acquisition is bounded to 50,000 records or keys per source; partial sources may omit further records.',
  'No raw prompts, arbitrary names, paths, file contents, search queries, error bodies, keys or credential references.',
  'Native Claude CLI built-ins and Codex native sandbox operations without host receipts are excluded.',
  'Turn tool and approval aggregates are not individual events and must not be added to individual receipts.',
  'Individual tool times, approval scope and policy revision, and approved receiver origins are not retained.',
  'Search and transcription history has storage time, not event time; only typed spend and turn observations are projected.',
  'Cost receipts, progress and adjustments are independent observations, not additive or a current billing total.',
  'ID-less receipts are retained observations, not deduplicated by their content; earlier shard merges may already have lost identical events.',
  'No complete model/network egress ledger or proof of absence of activity.',
  'Codex native images have no durable ImageOperationHistory record; image operation rows describe host API operations only.',
  'Image receipt pricing is an independent estimate, not additive to spend receipts.',
] as const;

/** All arrays are from a single root-bound, fixed snapshot. Omit an unavailable source, never substitute an empty array. */
export interface AuditWorkspaceSnapshot {
  workspaceId: string;
  consistency: 'fixed' | 'partial';
  runs?: readonly RunRecord[];
  closeouts?: readonly RequestCloseoutRecordV1[];
  turnOutcomes?: readonly TurnOutcomeReceiptV1[];
  spend?: readonly SpendEventV1[];
  imageOperations?: readonly ImageOperationRecord[];
  /** A boundary only when acquisition can establish it, not the oldest file mtime. */
  retainedFrom?: Partial<Record<AuditSource, string>>;
  partialSources?: readonly AuditSource[];
  boundedSources?: readonly AuditSource[];
}

export interface AuditPeriod { start: string; end: string }

/** Explicit offsets avoid dependence on the extension host timezone. The caller resolves displayed local times. */
function instant(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return undefined;
  const local = match[1] + '.' + (match[2] ?? '').padEnd(3, '0') + 'Z';
  const localMs = Date.parse(local);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || !Number.isFinite(localMs) || new Date(localMs).toISOString() !== local) return undefined;
  return new Date(ms).toISOString();
}

export function normalizeAuditPeriod(start: string, end: string): AuditPeriod | undefined {
  const from = instant(start), to = instant(end);
  return from && to && from < to ? { start: from, end: to } : undefined;
}

export interface AuditCoverage {
  source: AuditSource;
  retention: string;
  retainedFrom: string | null;
  oldestObserved: string | null;
  newestObserved: string | null;
  periodBeforeRetention: boolean | null;
  periodBeforeOldestObserved: boolean | null;
  availability: 'available' | 'partial' | 'unavailable';
  unknownOrConflicting: number;
}

/** Flat, closed output columns; IDs are export-local and arbitrary input strings are never copied. */
export interface AuditRow {
  id: string;
  observation?: string;
  relatedObservation?: string;
  source: AuditSource;
  time: string;
  category: string;
  status: string;
  granularity: 'event' | 'turn-aggregate' | 'retained-observation';
  run?: string;
  task?: string;
  member?: string;
  request?: string;
  turn?: string;
  usage?: string;
  quantity?: number | string;
  unit?: 'count' | 'tokens' | 'seconds' | 'nanoUSD';
  currency?: 'USD';
  basis?: string;
  priceSourceDate?: string;
  decisionScope?: 'unknown';
  coverage?: 'complete' | 'partial' | 'unavailable' | 'excluded';
}
export interface AuditExport {
  schemaVersion: 1;
  scope: 'current-workspace';
  period: AuditPeriod;
  incomplete: boolean;
  exclusions: readonly string[];
  coverage: AuditCoverage[];
  rows: AuditRow[];
}
type Draft = Omit<AuditRow, 'id' | 'time'>;
const PERMISSIONS: readonly RunPermissionKind[] = ['command-approval', 'write-approval', 'web-access-approval', 'tool-approval', 'folder-access', 'mcp-grant', 'outward-action', 'security-setting'];
function allowed(value: unknown, choices: readonly string[]): string {
  return typeof value === 'string' && choices.includes(value) ? value : 'unknown';
}
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function projectAuditExport(workspaceId: string, snapshots: readonly AuditWorkspaceSnapshot[], start: string, end: string): AuditExport | undefined {
  const period = normalizeAuditPeriod(start, end);
  if (!period || !workspaceId) return undefined;
  const matches = snapshots.filter(snapshot => snapshot.workspaceId === workspaceId);
  const snapshot = matches.length === 1 ? matches[0] : undefined;
  const coverage = SOURCES.map(source => ({ source, retention: RETENTION[source], retainedFrom: instant(snapshot?.retainedFrom?.[source]) ?? null,
    oldestObserved: null, newestObserved: null, periodBeforeRetention: null, periodBeforeOldestObserved: null, availability: 'unavailable', unknownOrConflicting: 0 } as AuditCoverage));
  const meta = (source: AuditSource) => coverage.find(item => item.source === source)!;
  const gap = (source: AuditSource) => { meta(source).unknownOrConflicting++; };
  const arrays = [snapshot?.runs, snapshot?.closeouts, snapshot?.turnOutcomes, snapshot?.spend, snapshot?.imageOperations];
  arrays.forEach((array, index) => {
    if (array) meta(SOURCES[index]).availability = snapshot?.consistency === 'fixed' && !snapshot.partialSources?.includes(SOURCES[index]) ? 'available' : 'partial';
  });
  // Outcome receipt copies can also be supplied by run and closeout records.
  if (!snapshot?.turnOutcomes && (snapshot?.runs || snapshot?.closeouts)) meta('turn-outcomes').availability = 'partial';
  const aliases = new Map<string, string>();
  const alias = (kind: string, raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const key = JSON.stringify([kind, raw]);
    if (!aliases.has(key)) aliases.set(key, `${kind}-${aliases.size + 1}`);
    return aliases.get(key);
  };
  const entries = new Map<string, AuditRow | null>();
  const emit = (key: readonly unknown[], at: unknown, draft: Draft) => {
    const time = instant(at);
    if (!time) { gap(draft.source); return; }
    const info = meta(draft.source);
    if (!info.oldestObserved || time < info.oldestObserved) info.oldestObserved = time;
    if (!info.newestObserved || time > info.newestObserved) info.newestObserved = time;
    const identity = JSON.stringify(key);
    const row = { id: alias('event', identity)!, time, ...draft };
    const prior = entries.get(identity);
    if (prior === undefined) entries.set(identity, row);
    else if (prior !== null && JSON.stringify(prior) !== JSON.stringify(row)) { entries.set(identity, null); gap(draft.source); }
  };
  const outcomeConflicts = new Set<string>();
  const outcomes = new Map<string, TurnOutcomeReceiptV1>();
  const addOutcome = (raw: TurnOutcomeReceiptV1) => {
    const receipt = parseTurnOutcomeReceipt(raw);
    if (!receipt) { gap('turn-outcomes'); return; }
    const previous = outcomes.get(receipt.receiptId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(receipt)) outcomeConflicts.add(receipt.receiptId);
    else outcomes.set(receipt.receiptId, receipt);
  };
  const runs = new Map<string, RunRecord>();
  const runConflicts = new Set<string>();
  for (const run of snapshot?.runs ?? []) {
    if (!run.id) { gap('runs'); continue; }
    const existing = runs.get(run.id);
    if (!existing) runs.set(run.id, run);
    else if (!isDeepStrictEqual(existing, run)) runConflicts.add(run.id);
  }
  for (const id of runConflicts) { runs.delete(id); gap('runs'); }
  for (const run of runs.values()) {
    const ref = { run: alias('run', run.id), member: alias('member', run.coordinatorId) };
    const base = { source: 'runs', granularity: 'event', ...ref } as const;
    emit(['run', run.id, 'start'], run.startedAt, { ...base, category: 'run', status: 'started' });
    if (run.status === 'closed') emit(['run', run.id, 'end'], run.endedAt, { ...base, category: 'run', status: 'closed' });
    for (const task of run.delegations) {
      const fields = { ...base, task: alias('task', task.handle), member: alias('member', task.agentId), category: 'task' };
      emit(['task', run.id, task.handle, 'dispatch'], task.dispatchedAt, { ...fields, status: task.pmPending ? 'pending' : 'dispatched' });
      if (task.state !== 'active') emit(['task', run.id, task.handle, 'terminal'], task.state === 'settled' ? task.settledAt : task.state === 'cancelled' ? task.cancelledAt : task.interruption?.detectedAt,
        { ...fields, status: allowed(task.state, ['settled', 'cancelled', 'interrupted']) });
      for (const [index, decision] of task.dispositions.entries()) {
        emit(['task-disposition', run.id, task.handle, decision.eventId ?? index], decision.recordedAt,
          { ...fields, category: 'task-disposition', status: allowed(decision.disposition, ACTIVITY_DISPOSITIONS), granularity: decision.eventId ? 'event' : 'retained-observation' });
      }
      if (task.delivery) emit(['task-delivery', run.id, task.handle, task.delivery.state], task.delivery.observedAt,
        { ...fields, category: 'task-delivery', status: allowed(task.delivery.state, ['pending', 'delivered']) });
    }
    run.refusedDispatches.forEach((receipt, index) => emit(['refusal', run.id, receipt.handle ?? index], receipt.recordedAt,
      { ...base, member: undefined, task: alias('task', receipt.handle), category: 'task-dispatch', status: allowed(receipt.taskState ?? 'unknown', ['no-executor', 'policy-refused', 'not-started', 'needs-access']) }));
    run.permissions.forEach((receipt, index) => emit(['permission', run.id, index], receipt.recordedAt,
      { ...base, member: alias('member', receipt.agentId), category: allowed(receipt.kind, PERMISSIONS), status: allowed(receipt.decision, ['allowed', 'denied', 'expired']), decisionScope: 'unknown', granularity: 'retained-observation' }));
    for (const [index, raw] of run.contentReceipts.entries()) {
      const receipt = sanitizeContentReceipt(raw);
      if (!receipt) { gap('runs'); continue; }
      const fields = { ...base, member: alias('member', raw.agentId), category: `content-${receipt.contentClass}`, status: receipt.action };
      if (receipt.contentClass === 'office' || receipt.contentClass === 'workbook') {
        emit(['content', run.id, receipt.receiptId, receipt.action], raw.recordedAt, { ...fields, quantity: receipt.action === 'unknown' ? undefined : receipt.action === 'observed' ? receipt.observedUnits : receipt.submittedUnits, unit: 'count' });
      } else if (receipt.contentClass === 'image') {
        emit(['content', run.id, index], raw.recordedAt, { ...fields, category: `media-${receipt.processingClass}`, basis: receipt.consentOutcome, granularity: 'retained-observation' });
      } else emit(['content', run.id, index], raw.recordedAt, { ...fields, granularity: 'retained-observation' });
    }
    for (const entry of run.turnOutcomes) {
      if (entry.state === 'conflict') outcomeConflicts.add(entry.receiptId);
      else addOutcome(entry.receipt);
    }
    meta('turn-outcomes').unknownOrConflicting += run.droppedTurnOutcomes;
    meta('runs').unknownOrConflicting += run.droppedTurns;
    for (const turn of run.turns) {
      if (turn.state === 'conflict') { gap('runs'); continue; }
      emit(['run-turn', turn.turnId], turn.timing.settledAt, { ...base, member: alias('member', turn.agentId), turn: alias('turn', turn.turnId), usage: alias('usage', turn.usageUnitId), category: 'turn-ending', status: allowed(turn.ended, ['completed', 'failed', 'stopped', 'interrupted']) });
    }
  }
  const referencedUsage = new Set<string>();
  const closeouts = new Map<string, RequestCloseoutRecordV1>();
  const closeoutConflicts = new Set<string>();
  for (const raw of snapshot?.closeouts ?? []) {
    const record = parseRequestCloseoutRecord(raw);
    if (!record) { gap('closeouts'); continue; }
    const prior = closeouts.get(record.recordId);
    if (!prior || record.revision > prior.revision) { closeouts.set(record.recordId, record); closeoutConflicts.delete(record.recordId); }
    else if (record.revision === prior.revision && JSON.stringify(prior) !== JSON.stringify(record)) closeoutConflicts.add(record.recordId);
  }
  for (const record of closeouts.values()) {
    if (closeoutConflicts.has(record.recordId)) { gap('closeouts'); continue; }
    for (const id of record.usageUnitIds) referencedUsage.add(id);
    if (record.coverage.events === 'partial' || record.coverage.limited.length > 0) gap('closeouts');
    const base = { source: 'closeouts', observation: alias('observation', record.recordId), granularity: 'turn-aggregate', member: alias('member', record.rootAgentId), request: alias('request', record.requestId), turn: alias('turn', record.terminalTurnId), run: alias('run', record.observations.run?.runId) } as const;
    emit(['closeout', record.recordId], record.recordedAt, { ...base, category: 'request-turn', status: record.terminal.kind, coverage: record.coverage.events });
    if (record.turnOutcome) addOutcome(record.turnOutcome); else gap('turn-outcomes');
    const approvals = record.observations.approvals;
    for (const decision of approvals.decisions) for (const status of ['allowed', 'denied', 'expired'] as const) {
      if (decision[status] > 0) emit(['approval-summary', record.recordId, decision.kind, status], record.recordedAt,
        { ...base, category: allowed(decision.kind, [...PERMISSIONS, 'unclassified']), status, quantity: decision[status], unit: 'count', decisionScope: 'unknown', coverage: approvals.coverage });
    }
    const activity = record.observations.turnActivity;
    if (activity) for (const tool of activity.tools) {
      if (tool.tool === 'native-tool' || !ACTIVITY_TOOLS.includes(tool.tool)) continue;
      for (const status of ['success', 'refused', 'failed', 'unfinished'] as const) {
        if (tool[status] > 0) emit(['tool-summary', record.recordId, tool.tool, status], record.recordedAt,
          { ...base, category: `tool-${tool.tool}`, status, quantity: tool[status], unit: 'count', coverage: activity.coverage });
      }
    }
  }
  for (const receipt of snapshot?.turnOutcomes ?? []) addOutcome(receipt);
  for (const conflict of outcomeConflicts) { outcomes.delete(conflict); gap('turn-outcomes'); }
  for (const receipt of outcomes.values()) {
    const base = { source: 'turn-outcomes', observation: alias('observation', receipt.receiptId), granularity: 'turn-aggregate', member: alias('member', receipt.agentId), turn: alias('turn', receipt.turnId), run: alias('run', receipt.runId) } as const;
    emit(['outcome', receipt.receiptId], receipt.recordedAt, { ...base, category: 'turn-delivery', status: receipt.delivery.kind });
    for (const status of ['success', 'refused', 'failed'] as const) {
      if (receipt.tools[status] > 0 || receipt.tools.coverage === 'complete') emit(['outcome-tools', receipt.receiptId, status], receipt.recordedAt,
        { ...base, category: 'observed-tools', status, quantity: receipt.tools[status], unit: 'count', coverage: receipt.tools.coverage });
    }
    if (receipt.tools.coverage === 'partial') gap('turn-outcomes');
  }
  const spendEvents = new Map<string, SpendEventV1>();
  const spendConflicts = new Set<string>();
  for (const raw of snapshot?.spend ?? []) {
    const event = validateSpendEvent(raw);
    if (!event) { gap('spend'); continue; }
    const previous = spendEvents.get(event.eventId);
    if (!previous) spendEvents.set(event.eventId, event);
    else if (eventIdentityPayload(previous) !== eventIdentityPayload(event)) spendConflicts.add(event.eventId);
    else {
      // Duplicate settles can have different timestamps. The earliest observation represents the event.
      const at = event.kind === 'usage-receipt' ? event.receipt.observedAt : event.recordedAt;
      const oldAt = previous.kind === 'usage-receipt' ? previous.receipt.observedAt : previous.recordedAt;
      if ((instant(at) ?? '') < (instant(oldAt) ?? '')) spendEvents.set(event.eventId, event);
    }
  }
  for (const id of spendConflicts) { spendEvents.delete(id); gap('spend'); }
  const settledUsage = new Set<string>();
  for (const event of spendEvents.values()) {
    const base = { source: 'spend', observation: alias('observation', event.eventId), granularity: 'event' } as const;
    if (event.kind === 'coverage-gap') {
      settledUsage.add(event.usageUnitId);
      emit(['usage-gap', event.eventId], event.recordedAt, { ...base, category: 'usage', status: 'unknown', usage: alias('usage', event.usageUnitId), request: alias('request', event.requestId) });
      gap('spend');
    }
    if (event.kind === 'usage-unit-start') {
      referencedUsage.add(event.usageUnitId);
      emit(['usage-start', event.eventId], event.recordedAt, { ...base, category: 'usage', status: 'started', usage: alias('usage', event.usageUnitId), request: alias('request', event.requestId), member: alias('member', event.agentId) });
    }
    if (event.kind === 'usage-progress' || event.kind === 'cost-adjustment') {
      const cost = event.displayCost;
      const refs = event.kind === 'usage-progress'
        ? { request: alias('request', event.requestId), usage: alias('usage', event.usageUnitId) }
        : { relatedObservation: alias('observation', event.receiptId) };
      emit(['spend-observation', event.eventId, 'cost'], event.recordedAt, { ...base, ...refs,
        category: event.kind === 'usage-progress' ? 'progress-cost' : 'adjustment-cost',
        status: cost.basis === 'unavailable' ? 'unknown' : cost.basis === 'billed' ? 'actual' : 'estimate', basis: allowed(cost.basis, COST_BASES),
        ...(cost.basis === 'unavailable' ? {} : { quantity: cost.nanoUsd, unit: 'nanoUSD', currency: 'USD' }) });
      if (event.kind === 'usage-progress') {
        referencedUsage.add(event.usageUnitId);
        for (const metric of ['input', 'output', 'cachedInput', 'reasoningOutput'] as const) {
          const value = count(event.tokens[metric]);
          emit(['spend-observation', event.eventId, metric], event.recordedAt, { ...base, ...refs, category: `progress-tokens-${metric}`,
            status: value === undefined ? 'unknown' : 'recorded', quantity: value, unit: 'tokens', basis: 'reported' });
        }
      }
      if (cost.basis === 'unavailable') gap('spend');
    }
    if (event.kind !== 'usage-receipt') continue;
    const receipt = event.receipt;
    settledUsage.add(receipt.usageUnitId);
    const refs = { ...base, usage: alias('usage', receipt.usageUnitId), request: alias('request', receipt.requestId), run: alias('run', receipt.runId), member: alias('member', receipt.agentId) };
    const cost = receipt.displayCost;
    emit(['cost', receipt.receiptId], receipt.observedAt, { ...refs, category: 'cost', status: cost.basis === 'unavailable' ? 'unknown' : cost.basis === 'billed' ? 'actual' : 'estimate',
      basis: allowed(cost.basis, COST_BASES), ...(cost.basis === 'unavailable' ? {} : { quantity: cost.nanoUsd, unit: 'nanoUSD', currency: 'USD' }) });
    for (const metric of ['input', 'output', 'cachedInput', 'reasoningOutput'] as const) {
      const value = receipt.tokens.basis === 'unavailable' ? undefined : count(receipt.tokens[metric]);
      emit(['tokens', receipt.receiptId, metric], receipt.observedAt, { ...refs, category: `tokens-${metric}`, status: value === undefined ? 'unknown' : 'recorded', basis: receipt.tokens.basis, quantity: value, unit: 'tokens' });
    }
    for (const metric of ['web_search_requests', 'audio_seconds'] as const) if (receipt[metric] !== undefined) {
      emit(['service-usage', receipt.receiptId, metric], receipt.observedAt, { ...refs, category: metric === 'web_search_requests' ? 'network-search-usage' : 'media-audio-usage', status: metric === 'audio_seconds' && receipt.audio_seconds_basis === 'local-estimate' ? 'estimate' : 'reported',
        ...(metric === 'audio_seconds' && receipt.audio_seconds_basis ? { basis: receipt.audio_seconds_basis } : {}), quantity: count(receipt[metric]), unit: metric === 'web_search_requests' ? 'count' : 'seconds' });
    }
    for (const metric of ['live_upstream_seconds', 'live_gateway_seconds'] as const) if (receipt[metric] !== undefined) {
      emit(['live-duration', receipt.receiptId, metric], receipt.observedAt, { ...refs, category: 'media-audio-usage', status: 'reported',
        basis: metric === 'live_gateway_seconds' ? 'gateway-reported' : 'upstream-reported', quantity: count(receipt[metric]), unit: 'seconds' });
    }
    if (receipt.live_price_nano_usd_per_second !== undefined) {
      emit(['live-rate', receipt.receiptId], receipt.observedAt, { ...refs, category: 'media-audio-rate-per-second', status: 'estimate',
        quantity: receipt.live_price_nano_usd_per_second, unit: 'nanoUSD', currency: 'USD', basis: allowed(receipt.live_price_basis, COST_BASES),
        relatedObservation: alias('price-source', receipt.live_price_source_id), priceSourceDate: receipt.live_price_source_date?.length === 10
          ? instant(receipt.live_price_source_date + 'T00:00:00Z')?.slice(0, 10) : instant(receipt.live_price_source_date) });
    }
    if (receipt.coverageGap || receipt.live_seconds_discrepancy || receipt.tokens.basis === 'unavailable' || cost.basis === 'unavailable') gap('spend');
  }
  for (const id of referencedUsage) if (!settledUsage.has(id)) gap('spend');
  for (const record of snapshot?.imageOperations ?? []) {
    const receipt = record?.receipt;
    if (!receipt || record.schemaVersion !== 1 || receipt.kind !== 'generated-image' || receipt.version !== 1 || receipt.model === 'codex-native' || !/^image-[a-f0-9-]{36}$/.test(record.operationId) || record.operationId !== receipt.operation_id || !['started', 'settled'].includes(record.phase)) { gap('image-operations'); continue; }
    const base = { source: 'image-operations', granularity: 'event', observation: alias('observation', record.operationId), member: alias('member', record.agentId), request: alias('request', record.requestId) } as const;
    emit(['image-operation', record.operationId, record.phase], record.phase === 'started' ? receipt.started_at : receipt.ended_at,
      { ...base, category: 'media-image-generation', status: record.phase === 'started' ? 'started' : allowed(receipt.state, ['succeeded', 'failed', 'cancelled', 'outcome-unknown']) });
    if (record.phase === 'settled') {
      const amount = receipt.pricing?.status === 'estimated' ? billedUsdToNano(receipt.pricing.estimate_usd) : undefined;
      emit(['image-pricing', record.operationId], receipt.ended_at, { ...base, category: 'image-pricing', status: amount === undefined ? 'unknown' : 'estimate',
        ...(amount === undefined ? {} : { quantity: amount.toString(), unit: 'nanoUSD', currency: 'USD' }) });
      if (amount === undefined) gap('image-operations');
    }
  }
  for (const item of coverage) {
    item.periodBeforeRetention = item.retainedFrom ? period.start < item.retainedFrom : null;
    item.periodBeforeOldestObserved = item.oldestObserved ? period.start < item.oldestObserved : null;
    if (item.unknownOrConflicting > 0 && item.availability === 'available') item.availability = 'partial';
  }
  const rows = [...entries.values()].filter((row): row is AuditRow => row !== null && row.time >= period.start && row.time < period.end)
    .sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  return { schemaVersion: AUDIT_EXPORT_SCHEMA_VERSION, scope: 'current-workspace', period, incomplete: true, exclusions: [...EXCLUSIONS, ...SOURCES.filter(source => snapshot?.boundedSources?.includes(source)).map(source => source + ": acquisition limit reached; further records omitted.")], coverage, rows };
}

export function serializeAuditJson(value: AuditExport): string { return JSON.stringify(value, null, 2); }

/** Quoting alone does not prevent spreadsheet formula evaluation. */
export function auditCsvCell(value: string | number | boolean | null | undefined): string {
  let text = value == null ? '' : String(value);
  if (!(typeof value === 'number' && Number.isFinite(value))
    && (/^[\s\u0000-\u001f]*[=+\-@]/u.test(text) || /^[\t\r\n]/u.test(text))) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function* auditCsvChunks(value: AuditExport): Iterable<string> {
  const columns = ['record', 'schemaVersion', 'scope', 'start', 'end', 'incomplete', 'source', 'retention', 'retainedFrom', 'oldestObserved', 'newestObserved', 'periodBeforeRetention', 'periodBeforeOldestObserved', 'availability', 'unknownOrConflicting', 'exclusion', 'id', 'observation', 'relatedObservation', 'time', 'category', 'status', 'granularity', 'run', 'task', 'member', 'request', 'turn', 'usage', 'quantity', 'unit', 'currency', 'basis', 'decisionScope', 'coverage', 'priceSourceDate'] as const;
  type Cell = string | number | boolean | null | undefined;
  const line = (record: Partial<Record<typeof columns[number], Cell>>) => columns.map(column => auditCsvCell(record[column])).join(',');
  yield columns.map(auditCsvCell).join(',') + '\r\n';
  yield line({ record: 'export', schemaVersion: value.schemaVersion, scope: value.scope, start: value.period.start, end: value.period.end, incomplete: value.incomplete }) + '\r\n';
  for (const exclusion of value.exclusions) yield line({ record: 'coverage-exclusion', exclusion }) + '\r\n';
  for (const item of value.coverage) yield line({ record: 'coverage', ...item }) + '\r\n';
  for (const row of value.rows) yield line({ record: 'event', ...row }) + '\r\n';
}

export function serializeAuditCsv(value: AuditExport): string { return [...auditCsvChunks(value)].join(''); }

export function* auditJsonChunks(value: AuditExport): Iterable<string> {
  const { rows, ...metadata } = value;
  yield JSON.stringify(metadata).slice(0, -1) + ',"rows":[';
  for (const [index, row] of rows.entries()) yield (index ? ',' : '') + JSON.stringify(row);
  yield ']}';
}
