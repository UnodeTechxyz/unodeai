import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { isolateActivatedCli } from './support/activatedCliIsolation';
import { AdminPolicyLoader, createAdminPolicyAdapter } from '../settings/AdminPolicyLoader';
import { adminPolicyInstalled, installAdminPolicy } from '../settings/AuthoritySettings';
import { TerminalManager } from '../terminal/TerminalManager';
import { RunLedger } from '../observability/RunLedger';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

it('logs a rejected startup wait exactly once and preserves the original error', async () => {
  const failure = new Error('fixture terminal cleanup failure');
  const dispose = vi.spyOn(TerminalManager.prototype, 'disposeAll').mockRejectedValueOnce(failure);
  const info = vi.fn<(line: string) => void>();
  host.overrides['vscode.window.createOutputChannel'] = () => ({ info });
  try {
    const { activate } = await import('../extension');
    const context = {
      extension: { extensionKind: 2 },
      globalStorageUri: { scheme: 'file', fsPath: join(process.cwd(), 'tmp', 'startup-timing-fixture') },
      globalState: { keys: () => [] },
      secrets: { get: async () => undefined },
      subscriptions: [],
    };
    await expect(activate(context as never)).rejects.toBe(failure);
    expect(info.mock.calls.map(([line]) => line).filter(line => line.startsWith('[startup]'))).toEqual([
      expect.stringMatching(/^\[startup\] activation-setup elapsedMs=\d+\.\d{2} cpuMs=\d+\.\d{2}$/),
      expect.stringMatching(/^\[startup\] terminal-cleanup elapsedMs=\d+\.\d{2} cpuMs=\d+\.\d{2}$/),
    ]);
  } finally {
    dispose.mockRestore();
    delete host.overrides['vscode.window.createOutputChannel'];
  }
}, 30_000);

it.each(['ledger-write', 'reconcile'])('logs each attempted legacy history stage once when %s fails', async failedStage => {
  const root = await mkdtemp(join(tmpdir(), 'unode-activation-legacy-history-'));
  isolateActivatedCli(root);
  const failure = new Error(`synthetic ${failedStage} failure`);
  const info = vi.fn<(line: string) => void>();
  host.overrides['vscode.window.createOutputChannel'] = () => ({ info, warn() {}, error() {} });
  host.overrides['vscode.workspace.workspaceFolders'] = [{ uri: { fsPath: root, scheme: 'file' } }];
  const values = new Map<string, unknown>();
  const workspaceState = {
    keys: () => [...values.keys()],
    get: <T>(key: string, fallback?: T) => (values.get(key) as T | undefined) ?? fallback!,
    update: async (key: string, value: unknown) => {
      if (failedStage === 'ledger-write' && key.endsWith('.roam.runs.merged.v8')) throw failure;
      values.set(key, value);
    },
  };
  const context = {
    extensionUri: { fsPath: root },
    extension: { extensionKind: 2, packageJSON: {} },
    globalStorageUri: { fsPath: join(root, 'storage'), scheme: 'file' },
    globalState: { keys: () => [], get: () => undefined, update: async () => {} },
    workspaceState,
    secrets: { get: async () => undefined },
    subscriptions: [] as { dispose(): void }[],
  };
  const ledger = new RunLedger();
  ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'stored', requestedAgent: 'dev', agentId: 'dev',
    dispatchedAt: new Date().toISOString(), instruction: 'Synthetic task', originCorrelationId: 'stored' });
  const reconcile = failedStage === 'reconcile'
    ? vi.spyOn(RunLedger.prototype, 'reconcileRestoredContinuations').mockImplementationOnce(() => { throw failure; })
    : undefined;
  try {
    await new RootScopedWorkspaceState(workspaceState, root).update('roam.runs', ledger.snapshot());
    const { activate } = await import('../extension');
    await expect(activate(context as never)).rejects.toBe(failure);
    expect(info.mock.calls.map(([line]) => line).filter(line => /^\[startup\] (ledger-write|reconcil\w*) /.test(line))).toEqual([
      expect.stringMatching(/^\[startup\] ledger-write elapsedMs=\d+\.\d{2} cpuMs=\d+\.\d{2}$/),
      ...(reconcile ? [expect.stringMatching(/^\[startup\] reconcile elapsedMs=\d+\.\d{2} cpuMs=\d+\.\d{2}$/)] : []),
      expect.stringMatching(/^\[startup\] reconciliation elapsedMs=\d+\.\d{2} cpuMs=\d+\.\d{2}$/),
    ]);
  } finally {
    reconcile?.mockRestore();
    for (const subscription of context.subscriptions) subscription.dispose();
    delete host.overrides['vscode.window.createOutputChannel'];
    delete host.overrides['vscode.workspace.workspaceFolders'];
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// Loads the whole extension inside the test, so it carries its own limit: mutation runs allow 5 s by default.
it('releases the administrator policy after editor initialization fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'unode-activation-policy-'));
  isolateActivatedCli(root);
  const fetch = vi.fn(async () => { throw new Error('Unexpected network request'); });
  vi.stubGlobal('fetch', fetch);
  const startupError = new Error('synthetic status bar initialization failure');
  const ready: boolean[] = [];
  host.overrides['vscode.window.createStatusBarItem'] = () => {
    ready.push(adminPolicyInstalled());
    throw startupError;
  };
  const context = {
    extensionUri: { fsPath: root },
    extension: { extensionKind: 2, packageJSON: {} },
    globalStorageUri: { fsPath: join(root, 'storage'), scheme: 'file' },
    globalState: { keys: () => [] },
    secrets: { get: async () => undefined },
    subscriptions: [],
  };
  try {
    const { activate } = await import('../extension');
    await expect(activate(context as never)).rejects.toBe(startupError);
    expect(ready).toEqual([true]);
    expect(adminPolicyInstalled()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(host.commands.size).toBe(0);
    const stop = await installAdminPolicy(new AdminPolicyLoader(createAdminPolicyAdapter(root)), () => {});
    stop();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
