import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  auditCsvChunks, auditJsonChunks, normalizeAuditPeriod, projectAuditExport,
  type AuditExport, type AuditPeriod, type AuditSource, type AuditWorkspaceSnapshot,
} from './AuditExport';
import { deserializeRequestCloseouts, REQUEST_CLOSEOUT_STORE_KEY_PREFIX } from './RequestCloseoutStore';
import type { RequestCloseoutRecordV1 } from './RequestCloseout';
import type { RunRecord } from './RunLedger';
import type { ImageOperationRecord } from '../image/ImageOperationHistory';
import type { SpendEventV1 } from '../models/spend/SpendTypes';

/** Bound the acquisition even for sources with no existing retention limit. Never claim full coverage. */
export const AUDIT_SOURCE_LIMIT = 50_000;
const IMAGE_PREFIX = 'unode.imageOperation.v1.';

export interface AuditSnapshotPorts {
  workspaceId: string;
  currentWorkspaceId(): string | undefined;
  runs(): readonly RunRecord[];
  state: { keys(): readonly string[]; get(key: string): unknown };
  spend(limit: number): readonly SpendEventV1[] | undefined;
}

/** No awaits: capture the activation-bound window's held records at one synchronous high-water mark.
 * Other windows' not-yet-visible records, pending writes and terminal message copies are not guaranteed.
 */
export function captureAuditSnapshot(requestedId: string, ports: AuditSnapshotPorts): AuditWorkspaceSnapshot | undefined {
  if (requestedId !== ports.workspaceId || requestedId !== ports.currentWorkspaceId()) return undefined;
  const snapshot: AuditWorkspaceSnapshot = { workspaceId: requestedId, consistency: 'partial' };
  const partialSources: AuditSource[] = [];
  const boundedSources: AuditSource[] = [];
  const attempt = (source: AuditSource, read: () => void) => {
    try { read(); } catch { partialSources.push(source); }
  };
  attempt('runs', () => {
    const runs = ports.runs();
    if (runs.length > AUDIT_SOURCE_LIMIT) boundedSources.push('runs');
    snapshot.runs = runs.slice(0, AUDIT_SOURCE_LIMIT);
  });
  attempt('spend', () => {
    const spend = ports.spend(AUDIT_SOURCE_LIMIT + 1);
    if (spend && spend.length > AUDIT_SOURCE_LIMIT) boundedSources.push('spend');
    snapshot.spend = spend?.slice(0, AUDIT_SOURCE_LIMIT);
  });
  attempt('closeouts', () => {
    const records: RequestCloseoutRecordV1[] = [];
    let keysRead = 0, recordsRead = 0;
    for (const key of ports.state.keys()) {
      if (!key.startsWith(REQUEST_CLOSEOUT_STORE_KEY_PREFIX)) continue;
      if (++keysRead > AUDIT_SOURCE_LIMIT || recordsRead >= AUDIT_SOURCE_LIMIT) { boundedSources.push('closeouts'); break; }
      const raw = ports.state.get(key);
      if (!Array.isArray(raw)) continue;
      const remaining = AUDIT_SOURCE_LIMIT - recordsRead;
      recordsRead += Math.min(remaining, raw.length);
      if (raw.length > remaining) { boundedSources.push('closeouts'); }
      for (const record of deserializeRequestCloseouts(raw.slice(0, remaining), key.slice(REQUEST_CLOSEOUT_STORE_KEY_PREFIX.length))) records.push(record);
    }
    snapshot.closeouts = records;
  });
  attempt('image-operations', () => {
    const records: ImageOperationRecord[] = [];
    let keysRead = 0;
    for (const key of ports.state.keys()) {
      if (!key.startsWith(IMAGE_PREFIX)) continue;
      if (++keysRead > AUDIT_SOURCE_LIMIT) { boundedSources.push('image-operations'); break; }
      const raw = ports.state.get(key);
      if (raw && typeof raw === 'object') records.push(structuredClone(raw as ImageOperationRecord));
    }
    snapshot.imageOperations = records;
  });
  snapshot.partialSources = partialSources;
  snapshot.boundedSources = [...new Set(boundedSources)];
  return ports.currentWorkspaceId() === requestedId ? snapshot : undefined;
}

export function localAuditInstant(value: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return undefined;
  const [, y, m, d, h, min, sec = '00'] = match;
  const date = new Date(0);
  date.setFullYear(Number(y), Number(m) - 1, Number(d));
  date.setHours(Number(h), Number(min), Number(sec), 0);
  if (!Number.isFinite(date.getTime()) || date.getFullYear() !== Number(y) || date.getMonth() !== Number(m) - 1
    || date.getDate() !== Number(d) || date.getHours() !== Number(h) || date.getMinutes() !== Number(min)
    || date.getSeconds() !== Number(sec)) return undefined;
  return date.toISOString();
}

export type AuditFormat = 'json' | 'csv';
export interface AuditExportUI {
  workspaceId(): string | undefined;
  input(prompt: string): Promise<string | undefined>;
  format(): Promise<AuditFormat | undefined>;
  review(exported: AuditExport): Promise<boolean>;
  save(format: AuditFormat): Promise<string | undefined>;
  status(message: string, error?: boolean): void;
  capture(workspaceId: string): AuditWorkspaceSnapshot | undefined;
}

/** Only an explicitly chosen destination is touched. Never unlink the destination, even on failure. */
export async function writeAuditFile(destination: string, format: AuditFormat, exported: AuditExport, io = fs): Promise<void> {
  const temp = path.join(path.dirname(destination), '.unode-audit-' + randomUUID() + '.tmp');
  let owned = false;
  try {
    const handle = await io.open(temp, 'wx', 0o600);
    owned = true;
    try {
      const chunks = format === 'json' ? auditJsonChunks(exported) : auditCsvChunks(exported);
      // Batch small records, not the entire artifact. FileHandle.writeFile handles short writes.
      let batch = '';
      for (const chunk of chunks) {
        batch += chunk;
        if (batch.length >= 64 * 1024) { await handle.writeFile(batch, 'utf8'); batch = ''; }
      }
      if (batch) await handle.writeFile(batch, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await io.rename(temp, destination);
    owned = false;
  } finally {
    if (owned) await io.unlink(temp);
  }
}

export async function runAuditExport(ui: AuditExportUI, write = writeAuditFile): Promise<void> {
  const workspaceId = ui.workspaceId();
  if (!workspaceId) { ui.status('Open a workspace folder, or reload after switching folders, before exporting audit records.', true); return; }
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const start = await ui.input('Start (inclusive), ' + zone + ': YYYY-MM-DD HH:mm[:ss]');
  if (start === undefined) return;
  const end = await ui.input('End (exclusive), ' + zone + ': YYYY-MM-DD HH:mm[:ss]');
  if (end === undefined) return;
  const period: AuditPeriod | undefined = normalizeAuditPeriod(localAuditInstant(start) ?? '', localAuditInstant(end) ?? '');
  if (!period) { ui.status('Invalid or empty interval. Enter valid local times with end after start.', true); return; }
  const format = await ui.format();
  if (!format) return;
  try {
    const snapshot = ui.capture(workspaceId);
    if (!snapshot) { ui.status('The current workspace changed or is unavailable. No audit file was saved.', true); return; }
    const exported = projectAuditExport(workspaceId, [snapshot], period.start, period.end);
    if (!exported?.rows.length) { ui.status('No retained audit rows in this interval; coverage may be incomplete. No file was saved.'); return; }
    if (!await ui.review(exported)) return;
    const destination = await ui.save(format);
    if (!destination) return;
    if (ui.workspaceId() !== workspaceId) { ui.status('The current workspace changed. No audit file was saved.', true); return; }
    await write(destination, format, exported);
    ui.status('Saved ' + exported.rows.length + ' audit rows. Coverage is incomplete; see the file for exclusions and retention.');
  } catch {
    ui.status('Audit export failed. No replacement was completed; check the selected location and try again.', true);
  }
}
