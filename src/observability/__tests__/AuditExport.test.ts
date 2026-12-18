import { describe, expect, it } from 'vitest';
import { auditCsvCell, normalizeAuditPeriod, projectAuditExport, serializeAuditCsv, serializeAuditJson, type AuditWorkspaceSnapshot } from '../AuditExport';
import { RunLedger, type StoredRunRecord } from '../RunLedger';
import { limitedCoverageAreas, type RequestCloseoutRecordV1 } from '../RequestCloseout';
import { TurnOutcomeAccumulator } from '../../session/turnOutcomeReceipt';
import type { SpendEventV1 } from '../../models/spend/SpendTypes';
import type { ImageOperationRecord } from '../../image/ImageOperationHistory';

const START = '2026-12-01T00:00:00.000Z';
const AT = '2026-12-01T01:00:00.000Z';
const END = '2026-12-02T00:00:00.000Z';
const SECRET = 'NEUTRAL_SENTINEL';
const receipt = {
  schemaVersion: 1 as const, receiptId: 'turn-outcome:turn-1', turnId: 'turn-1', agentId: SECRET,
  recordedAt: AT, delivery: { kind: 'reply' as const }, tools: {
    coverage: 'complete' as const, total: 1, success: 1, refused: 0, failed: 0, failureKinds: {}, refusalReasons: {},
    unmatchedUses: 0, unmatchedResults: 0, excludedNativeActivities: 0, unjoinedHostDecisions: 0, observationGaps: 0,
  },
};
function run(overrides: Partial<StoredRunRecord> = {}) {
  const record: StoredRunRecord = {
    schemaVersion: 11, id: 'r1', coordinatorId: SECRET, correlationIds: ['thread'], status: 'closed', startedAt: START, endedAt: END,
    objective: SECRET, delegations: [{ handle: 'h1', requestedAgent: SECRET, agentId: SECRET, instruction: SECRET, dispatchedAt: START, state: 'settled', settledAt: AT, dispositions: [] }],
    refusedDispatches: [{ handle: 'h2', requestedAgent: SECRET, reason: SECRET, recordedAt: AT, taskState: 'policy-refused' }],
    permissions: [{ agentId: SECRET, kind: 'web-access-approval', decision: 'allowed', recordedAt: AT, label: SECRET },
      { agentId: SECRET, kind: 'web-access-approval', decision: 'allowed', recordedAt: AT, label: SECRET }],
    contentReceipts: [{ agentId: SECRET, recordedAt: AT, assetId: 'content-1', contentClass: 'image', action: 'sent', processingClass: 'remote-vision', consentOutcome: 'approved' },
      { agentId: SECRET, recordedAt: AT, assetId: 'content-1', contentClass: 'image', action: 'sent', processingClass: 'remote-vision', consentOutcome: 'approved' },
      { agentId: SECRET, recordedAt: AT, contentClass: 'local-scope', action: 'file-read', rootId: 'local-scope-1', count: 1 }],
    contextReceipts: [], activity: [], droppedActivityItems: 0,
    turnOutcomes: [{ state: 'available', receipt }], ...overrides,
  };
  return new RunLedger([record]).snapshot()[0];
}
function closeout(revision = 1): RequestCloseoutRecordV1 {
  const record: RequestCloseoutRecordV1 = {
    schemaVersion: 1, recordId: 'request-closeout:req-1:turn-1', requestId: 'req-1', rootAgentId: SECRET, originTurnId: 'turn-1', terminalTurnId: 'turn-1',
    revision, recordedAt: AT, terminal: { kind: 'answered' }, turnOutcome: receipt, usageUnitIds: ['unit-1'],
    observations: {
      changes: { coverage: 'partial', files: [{ path: `folder/${SECRET}.txt`, operation: 'write' }], omitted: 0, droppedPaths: 0 },
      checks: { coverage: 'complete', passed: 0, failed: 0, refused: 0 },
      approvals: { coverage: 'partial', decisions: [{ kind: 'tool-approval', allowed: 0, denied: 1, expired: 0 }] },
      context: { coverage: 'complete', sources: 0, estimatedTextTokens: 0 },
      routes: { coverage: 'complete', agents: [{ agentId: SECRET, model: SECRET }], omitted: 0 }, reasoning: { visibleItems: 0 },
      turnActivity: { schemaVersion: 1, coverage: 'partial', tools: [{ tool: 'search_web', success: revision, refused: 0, failed: 0, unfinished: 0 },
        { tool: 'native-tool', success: 1, refused: 0, failed: 0, unfinished: 0 }], reads: [], changes: [], decisions: [], todoUpdates: 0, omitted: { events: 0, reads: 0, changes: 0 } },
    }, coverage: { events: 'complete', limited: [] },
  };
  record.coverage.limited = limitedCoverageAreas(record);
  return record;
}
function usage(unit = 'unit-1', basis: 'billed' | 'api-equivalent' | 'unavailable' = 'billed'): SpendEventV1 {
  return { schemaVersion: 1, eventId: `usage:${unit}`, hostEpoch: 'host', sequence: 1, recordedAt: END, kind: 'usage-receipt', receipt: {
    schemaVersion: 1, receiptId: `usage:${unit}`, usageUnitId: unit, requestId: 'req-1', agentId: SECRET, connectionId: SECRET, modelId: SECRET,
    providerAttempts: 1, observedAt: AT, tokens: { input: 25, output: 0, basis: basis === 'unavailable' ? 'unavailable' : 'reported' },
    displayCost: basis === 'unavailable' ? { basis } : { basis, nanoUsd: '12345678901234567890', sourceId: SECRET }, reminderValue: { basis: 'not-eligible' },
    web_search_requests: 2, audio_seconds: 1.25,
  } };
}
function image(phase: 'started' | 'settled'): ImageOperationRecord {
  return { schemaVersion: 1, phase, operationId: 'image-12345678-1234-1234-1234-123456789abc', agentId: SECRET, requestId: 'req-1', endpointBase: SECRET, rawUsage: { prompt: SECRET },
    receipt: { kind: 'generated-image', version: 1, operation_id: 'image-12345678-1234-1234-1234-123456789abc', state: 'succeeded', model: 'gpt-image-1', quality: 'unknown', requested_size: '1024x1024', output_format: 'png', started_at: START, ended_at: AT, may_have_cost: true,
      error_code: SECRET, pricing: { status: 'unavailable', source: SECRET, basis: SECRET } } };
}
const project = (snapshot: Partial<AuditWorkspaceSnapshot>) => projectAuditExport('A', [{ workspaceId: 'A', consistency: 'fixed', ...snapshot }], START, END)!;

describe('workspace audit export', () => {
  it('projects live duration evidence and the pinned rate without provider content or a source id leak', () => {
    const event = usage();
    if (event.kind !== 'usage-receipt') throw Error('fixture');
    Object.assign(event.receipt, { connectionId: 'unode', modelId: 'gpt-live-transcribe', audio_seconds: 1,
      audio_seconds_basis: 'gateway-reported', live_upstream_seconds: 0.6, live_gateway_seconds: 1, live_price_nano_usd_per_second: '254999',
      live_price_source_id: SECRET, live_price_source_date: '2026-12-10', live_price_basis: 'unode-reference' });
    const data = project({ spend: [event] });
    expect(data.rows).toContainEqual(expect.objectContaining({ category: 'media-audio-rate-per-second', basis: 'unode-reference', quantity: '254999', priceSourceDate: '2026-12-10' }));
    expect(data.rows).toContainEqual(expect.objectContaining({ category: 'media-audio-usage', basis: 'upstream-reported', quantity: 0.6 }));
    expect(serializeAuditJson(data)).not.toContain(SECRET);
    expect(serializeAuditCsv(data)).toContain('2026-12-10');
  });
  it('uses exact explicit timezone offsets and rejects invalid, ambiguous and empty intervals', () => {
    expect(normalizeAuditPeriod('2026-12-01T02:00:00+02:00', '2026-12-01T19:00:00-05:00')).toEqual({ start: START, end: END });
    for (const start of ['2026-12-01T00:00:00', '2026-02-30T00:00:00Z', 'bad', END]) expect(normalizeAuditPeriod(start, END)).toBeUndefined();
  });
  it('filters by root provenance and half-open event time, not spend event envelope time', () => {
    const data = projectAuditExport('A', [{ workspaceId: 'B', consistency: 'fixed', runs: [run({ id: 'other', startedAt: AT })] },
      { workspaceId: 'A', consistency: 'fixed', runs: [run()], spend: [usage()] }], START, END)!;
    expect(data.rows.filter(row => row.category === 'run').map(row => row.status)).toEqual(['started']);
    expect(data.rows.some(row => row.category === 'cost')).toBe(true);
    expect(data.rows.every(row => row.time >= START && row.time < END)).toBe(true);
    expect(projectAuditExport('C', [{ workspaceId: 'A', consistency: 'fixed', runs: [run()] }], START, END)!.rows).toEqual([]);
  });
  it('keeps typed categories and distinct identical-looking ID-less events, deduplicates authoritative copies', () => {
    const data = project({ runs: [run()], closeouts: [closeout(), closeout(2)], turnOutcomes: [receipt, receipt], spend: [usage(), usage(), usage('unit-2', 'api-equivalent')], imageOperations: [image('started'), image('settled'), image('settled')] });
    const rows = data.rows;
    expect(rows.filter(row => row.category === 'task').map(row => row.status)).toEqual(['dispatched', 'settled']);
    expect(rows.filter(row => row.category === 'web-access-approval')).toHaveLength(2);
    expect(rows.filter(row => row.category === 'media-remote-vision')).toHaveLength(2);
    expect(rows.find(row => row.category === 'media-remote-vision')?.basis).toBe('approved');
    expect(rows.filter(row => row.category === 'turn-delivery')).toHaveLength(1);
    expect(rows.filter(row => row.category === 'tool-search_web')).toMatchObject([{ quantity: 2 }]);
    expect(rows.filter(row => row.category === 'tool-native-tool')).toHaveLength(0);
    expect(rows.find(row => row.category === 'tool-approval')).toMatchObject({ status: 'denied', granularity: 'turn-aggregate', quantity: 1 });
    expect(rows.filter(row => row.category === 'media-image-generation').map(row => row.status)).toEqual(['started', 'succeeded']);
    expect(rows.filter(row => row.category === 'cost').map(row => row.status)).toEqual(expect.arrayContaining(['actual', 'estimate']));
    expect(rows.filter(row => row.category === 'cost')).toHaveLength(2);
    expect(rows.find(row => row.category === 'cost')).toMatchObject({ quantity: '12345678901234567890', currency: 'USD', unit: 'nanoUSD' });
    expect(rows.find(row => row.category === 'network-search-usage')).toMatchObject({ quantity: 2, unit: 'count' });
    expect(rows.find(row => row.category === 'media-audio-usage')).toMatchObject({ quantity: 1.25, unit: 'seconds' });
    expect(rows.find(row => row.category === 'tokens-output')).toMatchObject({ quantity: 0, unit: 'tokens' });
    expect(rows.find(row => row.category === 'task')?.member).toBe(rows.find(row => row.category === 'turn-delivery')?.member);
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
    expect(serializeAuditJson(data)).not.toContain(SECRET);
    expect(serializeAuditCsv(data)).not.toContain(SECRET);
  });
  it('reports retention, source gaps, unknown units and conflicts without false zero', () => {
    const data = project({ consistency: 'partial', retainedFrom: { runs: AT }, runs: [run({ turnOutcomes: [{ state: 'conflict', receiptId: receipt.receiptId, observedAt: AT }] })],
      turnOutcomes: [receipt], spend: [usage('unit-1', 'unavailable')] });
    expect(data.incomplete).toBe(true);
    expect(data.coverage).toHaveLength(7);
    expect(data.coverage.find(item => item.source === 'runs')).toMatchObject({ availability: 'partial', retainedFrom: AT, periodBeforeRetention: true, retention: '100 runs; time window unknown' });
    expect(data.coverage.find(item => item.source === 'closeouts')).toMatchObject({ availability: 'unavailable', periodBeforeRetention: null });
    expect(data.coverage.find(item => item.source === 'turn-outcomes')?.unknownOrConflicting).toBeGreaterThan(0);
    expect(data.rows.some(row => row.category === 'turn-delivery')).toBe(false);
    expect(data.rows.find(row => row.category === 'cost')).toMatchObject({ status: 'unknown' });
    expect(data.rows.find(row => row.category === 'cost')?.quantity).toBeUndefined();
    expect(data.rows.find(row => row.category === 'tokens-input')?.quantity).toBeUndefined();
  });
  it('does not manufacture a success or zero for a partial receipt', () => {
    const accumulator = new TurnOutcomeAccumulator();
    accumulator.use('call-1');
    const partial = accumulator.finish({ turnId: 'turn-1', agentId: SECRET, recordedAt: AT, delivery: { kind: 'reply' } })!;
    const data = project({ turnOutcomes: [partial] });
    expect(data.rows.filter(row => row.category === 'observed-tools')).toEqual([]);
    expect(data.coverage.find(item => item.source === 'turn-outcomes')?.availability).toBe('partial');
  });
  it('projects each typed content class, preserving event identity rather than asset or content equality', () => {
    const wk = { agentId: SECRET, recordedAt: AT, contentClass: 'workbook' as const, receiptId: 'workbook-delivery-12345678-1234-1234-1234-123456789abc',
      action: 'payload-submitted' as const, route: 'http' as const, scopeDigest: 'a'.repeat(64), payloadDigest: 'b'.repeat(64), submittedUnits: 3, observedUnits: 0 };
    const data = project({ runs: [run({ contentReceipts: [wk, wk, { ...wk, action: 'observed', observedUnits: 2 },
      { ...wk, contentClass: 'office', receiptId: 'office-delivery-12345678-1234-1234-1234-123456789abc', action: 'unknown', submittedUnits: 0 },
      { agentId: SECRET, recordedAt: AT, contentClass: 'pdf', assetId: 'content-2', action: 'stored', extractionAttempted: false, extractionSucceeded: false, truncated: false, ocrRequired: false },
      { agentId: SECRET, recordedAt: AT, contentClass: 'conversation', action: 'read', entries: { start: 1, end: 1, total: 1, returned: 1 } }] })] });
    expect(data.rows.filter(row => row.category === 'content-workbook').map(row => [row.status, row.quantity])).toEqual([['payload-submitted', 3], ['observed', 2]]);
    expect(data.rows.find(row => row.category === 'content-office')?.quantity).toBeUndefined();
    expect(data.rows.find(row => row.category === 'content-pdf')?.status).toBe('stored');
    expect(data.rows.find(row => row.category === 'content-conversation')?.status).toBe('read');
    expect(serializeAuditJson(data)).not.toContain(wk.scopeDigest);
  });
  it('does not select a conflicting authoritative spend receipt, and does not invent missing cost', () => {
    const original = usage();
    if (original.kind !== 'usage-receipt') throw new Error('fixture');
    const different = structuredClone(original);
    different.receipt.tokens.input = 99;
    const data = project({ closeouts: [closeout()], spend: [original, different] });
    expect(data.rows.filter(row => row.source === 'spend')).toEqual([]);
    expect(data.coverage.find(row => row.source === 'spend')).toMatchObject({ availability: 'partial', unknownOrConflicting: 2 });
    const missing = project({ closeouts: [closeout()], spend: [] });
    expect(missing.rows.find(row => row.category === 'cost')).toBeUndefined();
    expect(missing.coverage.find(row => row.source === 'spend')?.unknownOrConflicting).toBe(1);
    const duplicate = structuredClone(original);
    duplicate.receipt.observedAt = END;
    expect(project({ spend: [duplicate, original] }).rows.filter(row => row.category === 'cost')).toHaveLength(1);
  });
  it('retains progress and adjustment observations separately from terminal usage', () => {
    const original = usage();
    const progress: SpendEventV1 = { schemaVersion: 1, eventId: 'progress:unit-1:1', hostEpoch: 'host', sequence: 2, recordedAt: AT, kind: 'usage-progress', progressId: 'progress:unit-1:1', usageUnitId: 'unit-1', requestId: 'req-1', providerAttempt: 1,
      tokens: { input: 15, output: 2, basis: 'reported' }, displayCost: { basis: 'api-equivalent', nanoUsd: '123', sourceId: SECRET }, reminderValue: { basis: 'not-eligible' } };
    const adjustment: SpendEventV1 = { schemaVersion: 1, eventId: 'adjustment-1', hostEpoch: 'host', sequence: 3, recordedAt: AT, kind: 'cost-adjustment', adjustmentId: 'adjustment-1', receiptId: 'usage:unit-1', expectedCostBasis: 'api-equivalent',
      displayCost: { basis: 'billed', nanoUsd: '456', sourceId: SECRET }, reminderValue: { basis: 'not-eligible' } };
    const data = project({ spend: [original, progress, progress, adjustment] });
    expect(data.rows.filter(row => row.category === 'progress-cost')).toMatchObject([{ quantity: '123', status: 'estimate' }]);
    expect(data.rows.find(row => row.category === 'progress-tokens-input')).toMatchObject({ quantity: 15, unit: 'tokens' });
    expect(data.rows.find(row => row.category === 'adjustment-cost')).toMatchObject({ quantity: '456', status: 'actual', relatedObservation: data.rows.find(row => row.category === 'cost')?.observation });
    expect(data.rows.filter(row => row.category === 'cost')).toHaveLength(1);
  });
  it('keeps explicit unknown image pricing, and an independent typed estimate without provider text', () => {
    const unknown = image('settled');
    expect(project({ imageOperations: [unknown] }).rows.find(row => row.category === 'image-pricing')).toMatchObject({ status: 'unknown' });
    const estimate = image('settled');
    estimate.receipt.pricing = { status: 'estimated', estimate_usd: 0.0125, source: SECRET, snapshot_at: AT, basis: SECRET,
      usd_per_million_tokens: { text_input: 1, cached_text_input: 1, image_input: 1, cached_image_input: 1, image_output: 1 } };
    const data = project({ imageOperations: [estimate] });
    expect(data.rows.find(row => row.category === 'image-pricing')).toMatchObject({ status: 'estimate', quantity: '12500000', currency: 'USD' });
    const pricingLine = serializeAuditCsv(data).split('\r\n').find(line => line.includes('"image-pricing"'))!;
    expect(pricingLine).toContain(',"12500000","nanoUSD","USD",');
    expect(auditCsvCell('-12500000')).toBe('"\'-12500000"');
  });
  it('drops conflicting image operation identities in emit and counts a source gap', () => {
    const first = image('started');
    const second = image('started');
    second.receipt.started_at = AT;
    for (const record of [first, second]) {
      expect(project({ imageOperations: [record] }).rows.filter(row => row.source === 'image-operations')).toMatchObject([
        { category: 'media-image-generation', status: 'started', time: record.receipt.started_at },
      ]);
    }
    const data = project({ imageOperations: [first, second, first] });
    expect(data.rows.filter(row => row.source === 'image-operations')).toEqual([]);
    expect(data.coverage.find(item => item.source === 'image-operations')).toMatchObject({ availability: 'partial', unknownOrConflicting: 1 });
  });
  it('distinguishes a missing root snapshot and ambiguous duplicate root snapshots from an available empty source', () => {
    const empty = project({ runs: [] });
    expect(empty.coverage.find(row => row.source === 'runs')?.availability).toBe('available');
    const ambiguous = projectAuditExport('A', [{ workspaceId: 'A', consistency: 'fixed', runs: [run()] }, { workspaceId: 'A', consistency: 'fixed', runs: [] }], START, END)!;
    expect(ambiguous.rows).toEqual([]);
    expect(ambiguous.coverage.find(row => row.source === 'runs')?.availability).toBe('unavailable');
  });
  it('quotes delimiters and newlines and protects spreadsheet formula prefixes even after whitespace', () => {
    expect(auditCsvCell('a,"b"\nnext')).toBe('"a,""b""\nnext"');
    for (const value of ['=1', '+1', '-1', '@SUM(A1)', '  =1', ' \u0001-500', '\ttext', '\rtext']) expect(auditCsvCell(value)).toBe('"\'' + value + '"');
    const data = project({ runs: [run()] });
    expect(JSON.parse(serializeAuditJson(data))).toMatchObject({ schemaVersion: 1, scope: 'current-workspace', rows: JSON.parse(JSON.stringify(data.rows)) });
    expect(serializeAuditCsv(data)).toContain('"coverage-exclusion"');
    expect(serializeAuditCsv(data)).toContain('"coverage"');
    expect(serializeAuditCsv(data)).toContain('"event"');
  });
  it('preserves a finite negative numeric quantity without a formula prefix', () => {
    expect(auditCsvCell(-500)).toBe('"-500"');
    expect(auditCsvCell(-0.25)).toBe('"-0.25"');
    expect(auditCsvCell(-Infinity)).toBe('"\'-Infinity"');
    const data = project({ spend: [usage()] });
    // Exercise the numeric AuditRow contract without changing the exact-money spend schema.
    const cost = data.rows.find(row => row.category === 'cost')!;
    cost.quantity = -500;
    const costLine = serializeAuditCsv(data).split('\r\n').find(line => line.includes('"cost"'))!;
    expect(costLine).toContain(',"-500","nanoUSD","USD",');
  });
});
