import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';
import { compileTaskContract } from '../backend/TaskContract';
import { RunLedger } from '../observability/RunLedger';
import type { SessionManager } from '../session/SessionManager';
import type { PolicyRead } from '../settings/AdminPolicyAdapter';
import { adminPolicyStatus, ensureAdminPolicyRead } from '../settings/AuthoritySettings';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { agent, type chatScreen, context, installActivatedExtension, pumpWhile, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const policy = vi.hoisted(() => Promise.withResolvers<PolicyRead>());
vi.mock('../settings/AdminPolicyLoader', async importOriginal => ({
  ...await importOriginal<typeof import('../settings/AdminPolicyLoader')>(),
  createAdminPolicyAdapter: () => ({ read: () => policy.promise }),
}));

let screen: ReturnType<typeof chatScreen>;
let policyRead: Promise<void>;
beforeAll(async () => {
  const file = join(workspace, 'delivered.txt');
  writeFileSync(file, 'Delivered in the previous window.');
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const persistence = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined, state);
  await persistence.saveAgents([agent('pm', 'pm', 'PM', 'pm-model'), agent('senior-dev', 'dev', 'Dev', 'dev-model')]);
  const { contract, error } = compileTaskContract({
    version: 2, objective: 'Write the report', expected_deliverable: 'A report file',
    outputs: [{ output_id: 'report', path: file, kind: 'file', required: true }],
    effects: { read_files: [], expected_file_effect: 'create' }, inputs: [], constraints: [], dependencies: [],
    required_capabilities: { version: 1, capabilities: ['write'] }, execution_strategy: 'delegate-required',
  }, 'pm', workspace);
  expect(contract, error).toBeDefined();
  const previous = new RunLedger();
  previous.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'previous-attempt', requestedAgent: 'dev',
    agentId: 'dev', instruction: 'Write the report', contract, pathBases: { contract: workspace, changes: workspace } });
  previous.recordDelegationEvidence({ handle: 'previous-attempt', agentId: 'dev', outcome: 'no-applicable-sensor',
    evidence: { outcome: 'no-applicable-sensor', completionState: 'complete', changedFiles: [file], hadToolActions: true,
      verification: { ran: false, passed: false }, unrecordedWrites: false } });
  await persistence.saveRuns(previous.snapshot());

  const key = 'vscode.window.registerWebviewViewProvider';
  const register = host.overrides[key] as (id: string, provider: unknown) => unknown;
  host.overrides[key] = (id: string, provider: unknown) => {
    if (id === 'unode.chat') policyRead = ensureAdminPolicyRead();
    return register(id, provider);
  };
});

installActivatedExtension(host, ready => { screen = ready.screen; }, { agents: 'stored' });

it('restores delivered work with the file action deferred until organization policy is read', async () => {
  try {
    expect(adminPolicyStatus()?.kind).toBe('not-read');
    const team = host.views.get('unode.teamPanel') as { sessionManager: Pick<SessionManager, 'getAll'> };
    expect(team.sessionManager.getAll().map(session => session.config.id)).toEqual(['pm', 'dev']);
    expect(screen.transcript()).toContain('Delivered');
    expect(screen.transcript()).toContain('delivered.txt');
    expect(screen.transcript()).not.toContain('Open file');
  } finally {
    policy.resolve({ kind: 'absent', verified: true });
    await policyRead;
  }
  await pumpWhile(() => !screen.transcript().includes('Open file'), screen.pump, { deadlineMs: 4_000 });
  expect(adminPolicyStatus()?.kind).toBe('unmanaged');
  expect(screen.transcript()).toContain('Delivered');
  expect(screen.transcript()).toContain('Open file');
});
