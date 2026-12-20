import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { isolateActivatedCli } from './support/activatedCliIsolation';
import { AdminPolicyLoader, createAdminPolicyAdapter } from '../settings/AdminPolicyLoader';
import { adminPolicyInstalled, installAdminPolicy } from '../settings/AuthoritySettings';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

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
