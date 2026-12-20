import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { agent, chatScreen, context, fakeFetch, installActivatedExtension, scripts, workspace } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { SessionManager } from '../session/SessionManager';
import { OpenAICompatBackend } from '../backend/OpenAICompatBackend';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';

vi.setConfig({ testTimeout: 30000 });
const name = 'UNODE_API_KEY';
const ref = secretStorageKey(name);
const inherited = 'invented-inherited-key-for-audit';
const first = 'invented-prior-key-for-audit';
const second = 'invented-current-key-for-audit';
let key: string | undefined = first;
Object.assign(context.secrets, {
  get: async (id: string) => id === ref ? key : undefined,
  store: async (id: string, value: string) => { if (id === ref) key = value; },
  delete: async (id: string) => { if (id === ref) key = undefined; },
});
const member = agent('senior-dev', 'fixture', 'Fixture member', 'audit-model');
member.provider = { providerId: 'unode', apiKeySecretName: name };
scripts.set(member.model, () => ({ text: 'Audit fixture response.' }));
const panels = recordPanels(host);
let screen: ReturnType<typeof chatScreen>;
let chat: any;
installActivatedExtension(host, ready => { chat = ready.chatProvider; screen = ready.screen; }, { agents: [member] });

function modelFetch(summaryBody?: string) {
  const calls: Array<{ authorization: string | null; summary: boolean }> = [];
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/chat/completions')) {
      const body = JSON.parse(String(init?.body));
      const summary = !body.stream && !body.tools;
      calls.push({ authorization: new Headers(init?.headers).get('Authorization'), summary });
      if (summary && summaryBody) return new Response(summaryBody, { status: 401 });
    }
    return fakeFetch(input, init);
  });
  return calls;
}

async function startMember(id = 'fixture') {
  const start = vi.spyOn(SessionManager.prototype, 'start');
  try {
    await host.commands.get('unode.agentStart')!(id);
    await screen.select(id);
    return start.mock.contexts[0] as SessionManager;
  } finally {
    start.mockRestore();
  }
}

async function send(manager: SessionManager, text: string, id = 'fixture') {
  await screen.send(text);
  await vi.waitFor(() => expect(['idle', 'error']).toContain(manager.get(id)?.status), { timeout: 15_000 });
}

async function reloadFixture() {
  const extension = await import('../extension');
  SettingsPanel.current?.dispose();
  await extension.deactivate();
  for (const sub of context.subscriptions.splice(0)) sub.dispose();
  await extension.activate(context as never);
  chat = host.views.get('unode.chat');
  screen = chatScreen(chat);
}

// These flows carry their own limit: mutation runs allow 5 s by default, too little on a loaded CI runner.
it('shows only a safe provider failure in the manual compaction notice after key rotation', async () => {
  key = first;
  const calls = modelFetch(JSON.stringify({ error: {
    message: `Rejected ${second} after ${first}`, diagnostic: 'private provider payload',
  } }));
  try {
    const manager = await startMember();
    await send(manager, 'Establish the previous credential.');
    expect(calls[0]?.authorization).toBe(`Bearer ${first}`);
    const backend = manager.getBackend('fixture') as OpenAICompatBackend;
    const snapshot = backend.snapshot();
    const messages = Array.from({ length: 12 }, (_, i) => [
      { role: 'user', content: `Historical question ${i}. ` + 'Earlier project context. '.repeat(800) },
      { role: 'assistant', content: `Historical answer ${i}.` },
    ]).flat();
    expect(backend.restore({ ...snapshot, messages, completedMessageCount: messages.length })).toBe(true);
    key = second;
    await host.commands.get('unode.compactContext')!();
    expect(calls.filter(call => call.summary)).toEqual([{ authorization: `Bearer ${second}`, summary: true }]);
    const transcript = JSON.stringify(chat.loadHistory('fixture'));
    expect(transcript).not.toContain(second);
    expect(transcript).not.toContain(first);
    expect(transcript).not.toContain('private provider payload');
    expect(transcript).toContain('HTTP 401 while summarizing history: Unauthorized');
  } finally {
    await host.commands.get('unode.stopAllAgents')!();
    vi.stubGlobal('fetch', fakeFetch);
  }
}, 30_000);

it('announces and uses the environment key after Settings removal and after reload', async () => {
  key = undefined;
  vi.stubEnv(name, inherited);
  const calls = modelFetch();
  const warning = host.overrides['vscode.window.showWarningMessage'];
  try {
    let manager = await startMember();
    await send(manager, 'Environment-only connection.');
    expect(calls.at(-1)?.authorization).toBe(`Bearer ${inherited}`);
    key = first;
    await send(manager, 'Stored key takes precedence.');
    expect(calls.at(-1)?.authorization).toBe(`Bearer ${first}`);

    host.overrides['vscode.window.showWarningMessage'] = async () => 'Remove key';
    await host.commands.get('unode.openSettings')!('providers', 'unode');
    const panel = panels.findLast(p => p.viewType === 'unodeSettings')!;
    await vi.waitFor(() => expect(panel.webview.html).toContain('data-command="removeProviderKey"'));
    await panel.receive?.({ command: 'providerAction', cardId: 'provider:unode', action: 'removeProviderKey',
      revision: 1, clickId: 'remove-key' });
    expect(panel.posted).toContainEqual(expect.objectContaining({
      clickId: 'remove-key', text: 'Key removed. UnodeAi now uses UNODE_API_KEY from your environment.',
    }));
    expect(JSON.stringify(panel.posted)).not.toContain(inherited);
    expect(key).toBeUndefined();
    await send(manager, 'Use the environment key immediately after removal.');
    expect(calls.map(call => call.authorization)).toEqual([`Bearer ${inherited}`, `Bearer ${first}`, `Bearer ${inherited}`]);

    await reloadFixture();
    manager = await startMember();
    await send(manager, 'Use the same environment key after reload.');
    expect(calls).toHaveLength(4);
    expect(calls.at(-1)?.authorization).toBe(`Bearer ${inherited}`);

    vi.stubEnv(name, undefined);
    const beforeRefusal = calls.length;
    await send(manager, 'Refuse when neither source has a key.');
    expect(calls).toHaveLength(beforeRefusal);
    expect(JSON.stringify(chat.loadHistory('fixture'))).toContain('No API key for UNODE_API_KEY');

    await host.commands.get('unode.openSettings')!('providers', 'unode');
    const reopened = panels.findLast(p => p.viewType === 'unodeSettings')!;
    await vi.waitFor(() => {
      expect(reopened.webview.html).toMatch(/data-provider-section="provider:unode"(?:(?!data-provider-section)[\s\S])*?<p class="meta">Key: not set/);
      expect(reopened.posted).toContainEqual(expect.objectContaining({ command: 'credentialDisplays',
        providers: expect.arrayContaining([expect.objectContaining({
          providerId: 'unode', rows: [expect.objectContaining({ nextStart: { kind: 'not-configured' } })],
        })]) }));
    });
  } finally {
    host.overrides['vscode.window.showWarningMessage'] = warning;
    SettingsPanel.current?.dispose();
    await host.commands.get('unode.stopAllAgents')!();
    vi.unstubAllEnvs();
    vi.stubGlobal('fetch', fakeFetch);
  }
}, 30_000);

it('announces the environment key when Clear the stored value deletes the built-in key', async () => {
  key = first;
  vi.stubEnv(name, inherited);
  const calls = modelFetch();
  const quickPick = host.overrides['vscode.window.showQuickPick'];
  host.overrides['vscode.window.showQuickPick'] = vi.fn()
    .mockResolvedValueOnce({ label: 'Unode', secretName: name })
    .mockResolvedValueOnce('Clear the stored value');
  try {
    const manager = await startMember();
    const noticeStart = host.infos.length;
    await host.commands.get('unode.setApiKey')!();
    expect(key).toBeUndefined();
    expect(host.infos.slice(noticeStart)).toEqual(['Key removed. UnodeAi now uses UNODE_API_KEY from your environment.']);
    await send(manager, 'Use the environment key after the command clears the stored key.');
    expect(calls).toEqual([{ authorization: `Bearer ${inherited}`, summary: false }]);
  } finally {
    host.overrides['vscode.window.showQuickPick'] = quickPick;
    await host.commands.get('unode.stopAllAgents')!();
    vi.unstubAllEnvs();
    vi.stubGlobal('fetch', fakeFetch);
  }
});

it('clears the stored key on reset and uses the environment key after reload', async () => {
  key = first;
  vi.stubEnv(name, inherited);
  const calls = modelFetch();
  const warning = host.overrides['vscode.window.showWarningMessage'];
  const execute = host.overrides['vscode.commands.executeCommand'];
  const executeCommand = vi.fn();
  try {
    const manager = await startMember();
    await send(manager, 'Verify the stored key before reset.');
    expect(calls).toEqual([{ authorization: `Bearer ${first}`, summary: false }]);
    host.overrides['vscode.window.showWarningMessage'] = async () => 'Reset + clear built-in API keys';
    host.overrides['vscode.commands.executeCommand'] = executeCommand;
    await host.commands.get('unode.resetWorkspaceState')!();
    expect(key).toBeUndefined();
    expect(manager.getAll()).toEqual([]);
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.reloadWindow');

    const persistence = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
      new RootScopedWorkspaceState(context.workspaceState as never, workspace));
    // A new ID: the removed member's chat stays closed to a member that reuses its ID.
    await persistence.saveAgents([{ ...member, id: 'added-after-reset' }]);
    await reloadFixture();
    const reloaded = await startMember('added-after-reset');
    await send(reloaded, 'Send from the newly added member after reset.', 'added-after-reset');
    expect(calls.map(call => call.authorization)).toEqual([`Bearer ${first}`, `Bearer ${inherited}`]);
  } finally {
    host.overrides['vscode.window.showWarningMessage'] = warning;
    host.overrides['vscode.commands.executeCommand'] = execute;
    await host.commands.get('unode.stopAllAgents')!();
    vi.unstubAllEnvs();
    vi.stubGlobal('fetch', fakeFetch);
  }
});
