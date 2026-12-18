import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { captureAuditSnapshot, localAuditInstant, runAuditExport, writeAuditFile, AUDIT_SOURCE_LIMIT, type AuditExportUI, type AuditSnapshotPorts } from '../AuditExportCommand';
import { auditJsonChunks, auditCsvChunks, projectAuditExport, serializeAuditCsv, type AuditWorkspaceSnapshot } from '../AuditExport';
import { RunLedger, type StoredRunRecord } from '../RunLedger';
import { RootScopedWorkspaceState, type KeyedWorkspaceMemento } from '../../state/RootScopedWorkspaceState';
import type { ImageOperationRecord } from '../../image/ImageOperationHistory';
import type { SpendEventV1 } from '../../models/spend/SpendTypes';

const secret = 'SYNTHETIC_SECRET';
const privatePath = path.join('private-folder', 'synthetic-file.txt');
const at = new Date(2026, 11, 1, 12).toISOString();
const start = '2026-12-01 00:00';
const end = '2026-12-02 00:00';
const run = new RunLedger([{
  schemaVersion: 11, id: secret, coordinatorId: secret, correlationIds: [], objective: privatePath,
  status: 'open', startedAt: at, delegations: [], refusedDispatches: [], permissions: [
    { agentId: secret, kind: 'tool-approval', decision: 'allowed', recordedAt: at, label: privatePath },
  ], contentReceipts: [], contextReceipts: [], activity: [], droppedActivityItems: 0,
} satisfies StoredRunRecord]).snapshot()[0];
const snapshot: AuditWorkspaceSnapshot = { workspaceId: 'A', consistency: 'partial', runs: [run] };
const data = projectAuditExport('A', [snapshot], localAuditInstant(start)!, localAuditInstant(end)!)!;
const dirs: string[] = [];
async function location() {
  const folder = await fs.mkdtemp(path.join(tmpdir(), 'unode-audit-test-'));
  dirs.push(folder);
  return folder;
}
afterEach(async () => { for (const folder of dirs.splice(0)) await fs.rm(folder, { recursive: true, force: true }); });
function ui(overrides: Partial<AuditExportUI> = {}): AuditExportUI {
  return { workspaceId: () => 'A', input: vi.fn().mockResolvedValueOnce(start).mockResolvedValueOnce(end),
    format: async () => 'json', review: vi.fn(async () => true), save: vi.fn(async () => undefined),
    status: vi.fn(), capture: vi.fn(() => snapshot), ...overrides };
}

// Command-flow tests never touch the filesystem, even if a regression reaches the writer.
const fakeWriter = () => vi.fn<typeof writeAuditFile>(async () => {});
function memoryWriter() {
  const files = new Map<string, string>();
  const write = vi.fn<typeof writeAuditFile>(async (destination, format, exported) => {
    files.set(destination, [...(format === 'json' ? auditJsonChunks(exported) : auditCsvChunks(exported))].join(''));
  });
  return { files, write };
}

describe('local audit export command', () => {
  it('canceled save writes nothing; review precedes save', async () => {
    const write = fakeWriter();
    const ports = ui({ save: vi.fn(async () => undefined) });
    await runAuditExport(ports, write);
    expect(ports.review).toHaveBeenCalledWith(data);
    expect(ports.save).toHaveBeenCalledWith('json');
    expect(vi.mocked(ports.review).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(ports.save).mock.invocationCallOrder[0]);
    expect(write).not.toHaveBeenCalled();
  });
  it('writes only the chosen path; JSON and CSV equal the same projected rows and exclude secrets', async () => {
    const json = 'chosen.json', csv = 'chosen.csv';
    const { files, write } = memoryWriter();
    await runAuditExport(ui({ save: async () => json }), write);
    await runAuditExport(ui({ format: async () => 'csv', save: async () => csv }), write);
    expect(write.mock.calls).toEqual([[json, 'json', data], [csv, 'csv', data]]);
    expect([...files.keys()].sort()).toEqual(['chosen.csv', 'chosen.json']);
    const jsonText = files.get(json)!, csvText = files.get(csv)!;
    expect(jsonText.startsWith('{')).toBe(true);
    expect(csvText.startsWith('"record",')).toBe(true);
    expect(JSON.parse(jsonText)).toEqual(JSON.parse(JSON.stringify(data)));
    expect(csvText).toBe(serializeAuditCsv(JSON.parse(jsonText)));
    // Independently read the CSV's quoted cells; every event row maps back to the JSON row.
    const cells = (line: string) => [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(match => match[1].replaceAll('""', '"'));
    const [header, ...lines] = csvText.trimEnd().split('\r\n').map(cells);
    const records = lines.map(line => Object.fromEntries(header.map((column, i) => [column, line[i]])));
    const events = records.filter(record => record.record === 'event');
    expect(events).toHaveLength(data.rows.length);
    for (const row of data.rows) {
      const event = events.find(record => record.id === row.id);
      expect(event).toBeDefined();
      for (const [column, value] of Object.entries(row)) expect(event?.[column]).toBe(String(value));
    }
    expect(data.rows.length).toBeGreaterThan(0);
    for (const text of [jsonText, csvText]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(privatePath);
      expect(text).not.toContain('synthetic-file.txt');
    }
  });
  it('replaces an existing file only on successful save', async () => {
    const folder = await location(), target = path.join(folder, 'chosen.json');
    await fs.writeFile(target, 'old');
    await writeAuditFile(target, 'json', data);
    expect(JSON.parse(await fs.readFile(target, 'utf8')).rows).toHaveLength(data.rows.length);
    expect(await fs.readdir(folder)).toEqual(['chosen.json']);
  });
  it('failed write and failed rename preserve existing output and remove only owned temp', async () => {
    const folder = await location(), target = path.join(folder, 'chosen.json'), unrelated = path.join(folder, '.unode-audit-other.tmp');
    await fs.writeFile(target, 'old');
    await fs.writeFile(unrelated, 'unrelated');
    const badWrite = { ...fs, open: (async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      handle.writeFile = vi.fn(async () => { throw new Error('synthetic write failure'); });
      return handle;
    }) };
    for (const io of [badWrite, { ...fs, rename: vi.fn(async () => { throw new Error('synthetic rename failure'); }) }]) {
      await expect(writeAuditFile(target, 'json', data, io)).rejects.toThrow('synthetic');
      expect(await fs.readFile(target, 'utf8')).toBe('old');
      expect(await fs.readFile(unrelated, 'utf8')).toBe('unrelated');
      expect((await fs.readdir(folder)).sort()).toEqual(['.unode-audit-other.tmp', 'chosen.json']);
    }
  });
  it('failed exclusive open never removes another file', async () => {
    const folder = await location(), target = path.join(folder, 'chosen.json');
    const unlink = vi.fn(fs.unlink);
    await expect(writeAuditFile(target, 'json', data, { ...fs, open: vi.fn(async () => { throw new Error('exists'); }), unlink })).rejects.toThrow('exists');
    expect(unlink).not.toHaveBeenCalled();
    expect(await fs.readdir(folder)).toEqual([]);
  });
  it('invalid, zero-width and reversed intervals are clear and make no save request', async () => {
    for (const [a, b] of [['bad', end], [start, start], [end, start], ['2026-02-30 12:00', end]]) {
      const ports = ui({ input: vi.fn().mockResolvedValueOnce(a).mockResolvedValueOnce(b) });
      const write = fakeWriter();
      await runAuditExport(ports, write);
      expect(write).not.toHaveBeenCalled();
      expect(ports.status).toHaveBeenCalledWith(expect.stringContaining('Invalid or empty interval'), true);
      expect(ports.capture).not.toHaveBeenCalled();
      expect(ports.save).not.toHaveBeenCalled();
    }
    expect(localAuditInstant(start)).toBe(new Date(2026, 11, 1).toISOString());
  });
  it('declining the coverage review never opens the save dialog', async () => {
    const ports = ui({ review: async () => false });
    const write = fakeWriter();
    await runAuditExport(ports, write);
    expect(ports.save).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
  it('unavailable acquisition sources are declared rather than treated as empty', () => {
    const result = captureAuditSnapshot('A', { workspaceId: 'A', currentWorkspaceId: () => 'A',
      runs: () => [run], spend: () => { throw new Error(secret); },
      state: { keys: () => { throw new Error(secret); }, get: vi.fn() } })!;
    const exported = projectAuditExport('A', [result], localAuditInstant(start)!, localAuditInstant(end)!)!;
    expect(exported.coverage.filter(item => item.availability === 'unavailable').map(item => item.source)).toEqual(
      ['closeouts', 'spend', 'image-operations', 'search-history', 'transcription-history']);
    expect(exported.incomplete).toBe(true);
    expect(JSON.stringify(exported)).not.toContain(secret);
  });
  it('valid interval without records says so and does not save', async () => {
    const ports = ui({ capture: () => ({ workspaceId: 'A', consistency: 'partial', runs: [] }) });
    const write = fakeWriter();
    await runAuditExport(ports, write);
    expect(write).not.toHaveBeenCalled();
    expect(ports.status).toHaveBeenCalledWith(expect.stringContaining('No retained audit rows'));
    expect(ports.save).not.toHaveBeenCalled();
  });
  it('workspace change after dialog does not write', async () => {
    let current = 'A';
    const ports = ui({ workspaceId: () => current, save: async () => { current = 'B'; return 'ignored'; } });
    const write = fakeWriter();
    await runAuditExport(ports, write);
    expect(write).not.toHaveBeenCalled();
    expect(ports.status).toHaveBeenCalledWith(expect.stringContaining('workspace changed'), true);
  });
  it('does not read another root even in a shared memento; rejects mismatched acquisition before reads', async () => {
    const values = new Map<string, unknown>();
    const get = vi.fn((key: string) => values.get(key));
    const backing = { get, keys: () => [...values.keys()], update: async (key: string, value: unknown) => { values.set(key, value); } } as KeyedWorkspaceMemento;
    const rootA = new RootScopedWorkspaceState(backing, path.join(process.cwd(), 'fixture-a'));
    const rootB = new RootScopedWorkspaceState(backing, path.join(process.cwd(), 'fixture-b'));
    const key = 'unode.imageOperation.v1.synthetic.started';
    await rootA.update(key, { phase: 'started' });
    await rootB.update(key, { phase: 'settled' });
    const bKey = [...values.keys()][1];
    const ports: AuditSnapshotPorts = { workspaceId: 'A', currentWorkspaceId: () => 'A', runs: vi.fn(() => [run]), state: rootA, spend: vi.fn(() => []) };
    expect(captureAuditSnapshot('B', ports)).toBeUndefined();
    expect(ports.runs).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    const result = captureAuditSnapshot('A', ports)!;
    expect(result.imageOperations).toEqual([{ phase: 'started' }]);
    expect(get).not.toHaveBeenCalledWith(bKey);
    expect(get).toHaveBeenCalledTimes(1);
  });
  it('discloses runs truncated at the acquisition limit', () => {
    // The run limit is not injectable. Repeat one synthetic record by reference;
    // the overflow needs only one distinct record beyond the retained prefix.
    const overflow = { ...run, id: 'overflow-run' };
    const runs = Array<typeof run>(AUDIT_SOURCE_LIMIT).fill(run);
    const ports: AuditSnapshotPorts = { workspaceId: 'A', currentWorkspaceId: () => 'A',
      runs: () => runs, state: { keys: () => [], get: vi.fn() }, spend: () => [] };
    const exact = captureAuditSnapshot('A', ports)!;
    expect(exact.runs).toHaveLength(AUDIT_SOURCE_LIMIT);
    expect(exact.boundedSources).toEqual([]);
    runs.push(overflow);
    const bounded = captureAuditSnapshot('A', ports)!;
    expect(bounded.runs).toHaveLength(AUDIT_SOURCE_LIMIT);
    expect(bounded.runs).not.toContain(overflow);
    expect(bounded.boundedSources).toEqual(['runs']);
    const exported = projectAuditExport('A', [bounded], localAuditInstant(start)!, localAuditInstant(end)!)!;
    expect(exported.rows).toEqual(data.rows);
    expect(exported.incomplete).toBe(true);
    expect(exported.coverage.find(item => item.source === 'runs')?.availability).toBe('partial');
    expect(exported.exclusions).toContain('runs: acquisition limit reached; further records omitted.');
  });
  it('reports bounded sources explicitly and retains all rows for a large snapshot below the bound', async () => {
    const { files, write } = memoryWriter();
    const images = Array.from({ length: 5_000 }, (_, i): ImageOperationRecord => {
      const operationId = 'image-12345678-1234-1234-1234-' + i.toString(16).padStart(12, '0');
      return { schemaVersion: 1, phase: 'started', operationId, agentId: secret,
        receipt: { kind: 'generated-image', version: 1, operation_id: operationId, state: 'succeeded', model: 'gpt-image-1',
          quality: 'unknown', requested_size: '1024x1024', output_format: 'png', started_at: at, may_have_cost: true,
          pricing: { status: 'unavailable', source: secret, basis: secret } } };
    });
    const keys = images.map((_, i) => 'unode.imageOperation.v1.' + i);
    const ports: AuditSnapshotPorts = { workspaceId: 'A', currentWorkspaceId: () => 'A', runs: () => [], spend: () => [],
      state: { keys: () => keys, get: key => images[Number(key.split('.').at(-1))] } };
    const target = 'large.json';
    await runAuditExport(ui({ capture: id => captureAuditSnapshot(id, ports), save: async () => target }), write);
    expect(JSON.parse(files.get(target)!).rows).toHaveLength(images.length);
    const bounded = captureAuditSnapshot('A', { ...ports, spend: () => Array.from({ length: AUDIT_SOURCE_LIMIT + 1 }, () => ({} as SpendEventV1)) })!;
    expect(bounded.spend).toHaveLength(AUDIT_SOURCE_LIMIT);
    expect(bounded.boundedSources).toEqual(['spend']);
    expect(projectAuditExport('A', [bounded], localAuditInstant(start)!, localAuditInstant(end)!)!.exclusions).toContain('spend: acquisition limit reached; further records omitted.');
  });
});
