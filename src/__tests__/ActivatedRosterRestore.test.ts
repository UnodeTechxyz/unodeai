import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migratePromptTemplateSource } from '../roles/PromptTemplateState';
import type { SessionManager } from '../session/SessionManager';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import type { AgentConfig } from '../types';
import { isolateActivatedCli } from './support/activatedCliIsolation';
import { agent, base, context, elsewhere, memento } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const rosterKey = 'roam.agents';
const authorityMigrationKey = 'unode.migration.projectAgentAuthority.v0_9_81';
const fetch = vi.fn(async () => { throw new Error('Unexpected network request'); });
const members = () => (host.views.get('unode.teamPanel') as { sessionManager: SessionManager }).sessionManager.getAll();

beforeEach(() => {
  isolateActivatedCli(base);
  vi.stubGlobal('fetch', fetch);
  fetch.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(fetch).not.toHaveBeenCalled();
});

afterAll(async () => {
  for (const folder of [base, elsewhere]) await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

async function seed(label: string, legacy: boolean) {
  const root = join(base, label);
  await mkdir(root, { recursive: true });
  const window = { ...context, subscriptions: [] as typeof context.subscriptions, globalState: memento(), workspaceState: memento(),
    globalStorageUri: { fsPath: join(root, 'global'), scheme: 'file' }, storageUri: { fsPath: join(root, 'storage'), scheme: 'file' } };
  host.overrides['vscode.workspace.workspaceFolders'] = [
    { uri: { fsPath: root, scheme: 'file', path: root, toString: () => `file://${root}` }, name: label, index: 0 },
  ];
  const state = new RootScopedWorkspaceState(window.workspaceState as never, root);
  const persistence = new PersistenceManager(window as never, undefined, () => root, undefined, undefined, state);
  const agents = [agent('pm', 'pm', 'PM', 'pm-model'), ...['dev', 'writer', 'reviewer'].map(id => agent('senior-dev', id, id, `${id}-model`))];
  if (!legacy) {
    for (const config of agents) migratePromptTemplateSource(config);
    await state.update(authorityMigrationKey, true);
  } else {
    delete agents[0].systemPromptSource;
  }
  await persistence.saveAgents(agents);
  const saved = () => state.get<AgentConfig[]>(rosterKey)!;
  return { window, agents, saved };
}

async function close(extension: typeof import('../extension'), window: typeof context): Promise<void> {
  try {
    await extension.deactivate();
  } finally {
    for (const subscription of window.subscriptions.splice(0)) subscription.dispose();
  }
}

it.each([false, true])('preserves the saved roster across an interrupted startup and reload (legacy: %s)', async legacy => {
  const { window, agents, saved } = await seed(`interrupted-${legacy}`, legacy);
  const original = saved();
  vi.resetModules();
  const extension = await import('../extension');
  const { AgentRosterEdits } = await import('../host/AgentRosterEdits');
  const { SessionManager } = await import('../session/SessionManager');
  const save = vi.spyOn(AgentRosterEdits.prototype, 'save');
  const create = SessionManager.prototype.create;
  const shutdown = SessionManager.prototype.shutdown;
  const failure = new Error('Synthetic failure creating the third restored agent');
  const injected = vi.spyOn(SessionManager.prototype, 'create').mockImplementation(function (this: SessionManager, config, options) {
    if (options?.restoring && config.id === agents[2].id) throw failure;
    return create.call(this, config, options);
  });
  const cleanup = vi.spyOn(SessionManager.prototype, 'shutdown').mockImplementation(async function (this: SessionManager, cause) {
    await shutdown.call(this, cause);
    // Let queued persistence run while shutdown waits for backend cleanup, before disposal clears the sessions.
    await setImmediate();
  });
  try {
    await expect(extension.activate(window as never)).rejects.toBe(failure);
    expect(injected.mock.results.map(result => result.type)).toEqual(['return', 'return', 'throw']);
  } finally {
    injected.mockRestore();
    try { await close(extension, window); }
    finally { cleanup.mockRestore(); }
  }
  const afterFailure = saved();
  const attemptedSaves = save.mock.calls.length;
  save.mockRestore();
  vi.resetModules();
  const reloaded = await import('../extension');
  try {
    await reloaded.activate(window as never);
    expect.soft(afterFailure.map(({ id }) => id), 'saved agent IDs after failed activation and deactivation').toEqual(agents.map(({ id }) => id));
    expect.soft(JSON.stringify(afterFailure) === JSON.stringify(original), 'saved roster bytes preserved').toBe(true);
    expect.soft(attemptedSaves, 'background saves queued during the failed restore').toBe(0);
    expect(members().map(({ id }) => id), 'agent IDs restored by next activation').toEqual(agents.map(({ id }) => id));
  } finally {
    await close(reloaded, window);
  }
});

it.each([false, true])('saves all members after a completed restore (legacy: %s)', async legacy => {
  const { window, agents, saved } = await seed(`completed-${legacy}`, legacy);
  const update = vi.spyOn(window.workspaceState, 'update');
  vi.resetModules();
  const extension = await import('../extension');
  try {
    await extension.activate(window as never);
    const ids = agents.map(({ id }) => id);
    expect(members().map(({ id }) => id)).toEqual(ids);
    await vi.waitFor(() => expect(update.mock.calls.some(([key]) => key.endsWith(rosterKey))).toBe(true));
    const writes = update.mock.calls.filter(([key]) => key.endsWith(rosterKey));
    expect(writes.length).toBeGreaterThan(0);
    for (const [, roster] of writes) expect((roster as AgentConfig[]).map(({ id }) => id)).toEqual(ids);
    expect(saved().map(({ id, model }) => ({ id, model }))).toEqual(agents.map(({ id, model }) => ({ id, model })));
    expect(saved()[0].systemPromptSource).toBeDefined();
    if (legacy) expect(saved()[0].autoApprove).not.toBe(true);
  } finally {
    update.mockRestore();
    await close(extension, window);
  }
});
