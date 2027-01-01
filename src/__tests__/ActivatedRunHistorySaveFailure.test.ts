import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('node:fs/promises', async importOriginal => {
  const disk = await importOriginal<typeof import('node:fs/promises')>();
  return { ...disk, stat: vi.fn(disk.stat) };
});

import { RunLedger, type RunRecord } from '../observability/RunLedger';
import { maintainRunOwnershipTick } from '../observability/RunOwnershipMaintenance';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { RunFileStore } from '../state/RunFileStore';
import { RunHistoryFiles } from '../state/RunHistoryFiles';
import { workspaceRootIdentity } from '../state/WorkspaceRootIdentity';
import { base, context, flush, installActivatedExtension, pumpWhile, workspace } from './support/activatedHarness';

let files: RunHistoryFiles;
let ledger: RunLedger;
let heartbeatUnreadable = true;
let restored: RunRecord;
const attempts: RunRecord[][] = [];
const saveNotice = 'Run history could not be saved. Restore access to the run history folder. UnodeAi will retry on the next save.';

beforeAll(async () => {
  await import('../extension');
  const old = new RunLedger([], { host: { hostInstanceId: 'ended-host', epoch: 'ended-epoch' } });
  old.recordDelegationDispatched({ coordinatorId: 'pm', agentId: 'dev', requestedAgent: 'dev',
    handle: 'disk-full', instruction: 'Private test instruction', originCorrelationId: 'disk-full',
    dispatchedAt: '2020-01-01T00:00:00.000Z' });
  [restored] = old.snapshot();
  const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(stat).mockImplementation(async (path, options) => {
    if (heartbeatUnreadable && String(path).endsWith('heartbeat.ended-epoch')) {
      throw Object.assign(new Error('Synthetic unreadable heartbeat'), { code: 'EIO' });
    }
    return disk.stat(path, options);
  });
  await new RootScopedWorkspaceState(context.workspaceState as never, workspace).update('roam.runs', [restored]);
  const start = RunHistoryFiles.prototype.start;
  vi.spyOn(RunHistoryFiles.prototype, 'start').mockImplementationOnce(function (this: RunHistoryFiles, ...args) {
    files = this;
    [ledger] = args;
    const save = RunFileStore.prototype.save;
    vi.spyOn(RunFileStore.prototype, 'save').mockImplementation(function (this: RunFileStore, rows) {
      if (rows.length) {
        attempts.push(structuredClone([...rows]));
        if (attempts.length === 1) return Promise.reject(Object.assign(new Error('Synthetic full disk'), { code: 'ENOSPC' }));
      }
      return save.call(this, rows);
    });
    return start.apply(this, args);
  });
}, 120_000);

installActivatedExtension(host, () => {});

it('defers repair when the startup heartbeat check fails, then retries a failed repair save', async () => {
  expect(host.views.has('unode.chat')).toBe(true);
  expect(stat).toHaveBeenCalledWith(expect.stringContaining('heartbeat.ended-epoch'));
  expect(ledger.snapshot().find(run => run.id === restored.id)?.delegations[0].state).toBe('active');
  expect(attempts).toHaveLength(0);
  heartbeatUnreadable = false;
  const now = new Date().toISOString();
  await maintainRunOwnershipTick(ledger, () => files.refresh(), { previousTickAtMs: Date.parse(now) },
    now, undefined, undefined, at => files.touch(at));
  await pumpWhile(() => !host.warnings.includes(saveNotice), flush);
  expect(attempts).toHaveLength(1);
  expect(attempts[0][0]).toMatchObject({ id: restored.id, delegations: [{ state: 'interrupted' }] });
  await files.flush();
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  const folder = join(context.storageUri.fsPath, 'run-ledger', 'v1', workspaceRootIdentity(workspace));
  const stored = await (await RunFileStore.open(folder)).readChanged();
  expect(stored).toContainEqual(attempts[0][0]);
  expect(host.warnings.filter(text => text === saveNotice)).toHaveLength(1);
});

it('exports the in-memory run when the disk refresh fails', async () => {
  const destination = join(base, 'in-memory-run.json');
  const read = vi.spyOn(RunFileStore.prototype, 'readChanged')
    .mockRejectedValueOnce(Object.assign(new Error('Synthetic unreadable run history folder'), { code: 'EACCES' }));
  host.overrides['vscode.window.showQuickPick'] = async (items: Array<{ runId: string }>) =>
    items.find(({ runId }) => runId === restored.id);
  host.overrides['vscode.window.showSaveDialog'] = async () => ({ fsPath: destination, scheme: 'file' });
  try {
    await host.commands.get('unode.exportPortableRun')!();
    const exported = await readFile(destination, 'utf8');
    expect(read).toHaveBeenCalled();
    expect(exported).toContain('disk-full');
    expect(exported).not.toContain('Private test instruction');
  } finally {
    read.mockRestore();
    delete host.overrides['vscode.window.showQuickPick'];
    delete host.overrides['vscode.window.showSaveDialog'];
  }
});
