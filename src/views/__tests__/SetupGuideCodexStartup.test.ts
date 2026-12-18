import { expect, it, vi } from 'vitest';
import { SetupGuideSession, type SetupGuideConnection, type SetupGuideHost } from '../setupGuideSession';

const reason = 'Codex CLI 0.169.0 could not start: config.toml:220:23: unknown configuration field computer_use.windows.always_allowed_app_ids';
const guidance = 'Fix the problem it names, or choose another Codex CLI in Settings \u2192 Providers \u2192 Codex CLI \u2192 Choose program\u2026';

it('shows a ready check even while an older Codex startup failure is still in the snapshot', async () => {
  const connection: SetupGuideConnection = {
    id: 'codex-cli', name: 'Codex CLI', kind: 'codex-cli', configured: true, hasKey: false, canSetKey: false,
    status: 'version 0.169.0', startupFailure: reason + '\n' + guidance,
  };
  const guide = new SetupGuideSession({
    snapshot: async () => ({ defaultConnectionId: connection.id, defaultExplicit: true, connections: [connection], agents: [] }),
    readiness: { check: async () => ({ ready: true, version: '0.169.0' }) },
    log: vi.fn(),
  } as unknown as SetupGuideHost, vi.fn());
  expect((await guide.view()).steps[0].mark).toBe('attention');
  await guide.action('check');
  const view = await guide.view();
  expect(view.steps[0].mark).toBe('ready');
  expect(view.blocks).toContainEqual(expect.objectContaining({ kind: 'card', title: 'Codex CLI is ready', tone: 'ready' }));
  expect(view.blocks).not.toContainEqual(expect.objectContaining({ title: reason }));
});

it('shows a new Codex startup failure after an earlier ready check', async () => {
  const connection = {
    id: 'codex-cli', name: 'Codex CLI', kind: 'codex-cli', configured: true, hasKey: false, canSetKey: false,
    status: 'version 0.169.0', startupFailure: undefined as string | undefined, startupFailureAt: undefined as string | undefined,
  };
  const guide = new SetupGuideSession({
    snapshot: async () => ({ defaultConnectionId: connection.id, defaultExplicit: true, connections: [connection], agents: [] }),
    readiness: { check: async () => ({ ready: true, version: '0.169.0' }) },
    log: vi.fn(),
  } as unknown as SetupGuideHost, vi.fn());
  await guide.action('check');
  connection.startupFailure = reason + '\n' + guidance;
  connection.startupFailureAt = new Date(Date.now() + 1).toISOString();
  const view = await guide.view();
  expect(view.steps[0].mark).toBe('attention');
  expect(view.blocks).toContainEqual(expect.objectContaining({ kind: 'card', title: reason, tone: 'attention' }));
});

it('shows the failed Codex start in setup and still offers the CLI chooser and team creation', async () => {
  const connection: SetupGuideConnection & { startupFailure?: string } = {
    id: 'codex-cli', name: 'Codex CLI', kind: 'codex-cli', configured: true, hasKey: false, canSetKey: false,
    status: 'version 0.169.0',
  };
  const chooseCli = vi.fn(async () => 'unchanged');
  const host = {
    snapshot: async () => ({ defaultConnectionId: connection.id, defaultExplicit: true, connections: [connection], agents: [] }),
    readiness: { check: async () => ({ ready: true, version: '0.169.0' }), chooseCli },
    log: vi.fn(),
  } as unknown as SetupGuideHost;
  const guide = new SetupGuideSession(host, vi.fn());
  expect((await guide.view()).steps[0].mark).toBe('ready');
  connection.startupFailure = reason + '\n' + guidance;
  const connectionView = await guide.view();
  expect(connectionView.steps[0].mark).toBe('attention');
  expect(connectionView.blocks).toContainEqual(expect.objectContaining({
    kind: 'card', title: reason, detail: guidance, tone: 'attention',
    buttons: expect.arrayContaining([expect.objectContaining({ action: 'choose-cli', id: 'codex-cli' })]),
  }));
  expect(connectionView.blocks.some(block => block.kind === 'card' && block.tone === 'ready')).toBe(false);
  await guide.action('choose-cli', 'codex-cli');
  expect(chooseCli).toHaveBeenCalledExactlyOnceWith('codex-cli');
  await guide.action('step', 'team');
  expect((await guide.view()).blocks).toContainEqual(expect.objectContaining({
    kind: 'card', buttons: expect.arrayContaining([expect.objectContaining({ action: 'create-solo' })]),
  }));
  delete connection.startupFailure;
  await guide.action('step', 'connections');
  expect((await guide.view()).steps[0].mark).toBe('ready');
});
