import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'vscode';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { agent, chatScreen, context, fakeFetch, installActivatedExtension, latestUser, requests, scripts, workspace } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { SessionManager } from '../session/SessionManager';
import { OpenAICompatBackend } from '../backend/OpenAICompatBackend';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { RunFileStore } from '../state/RunFileStore';
import { RunHistoryFiles } from '../state/RunHistoryFiles';
import { MessageBus } from '../bus/MessageBus';

vi.setConfig({ testTimeout: 30000 });
const name = 'UNODE_API_KEY';
const ref = secretStorageKey(name);
const inherited = 'invented-inherited-key-for-audit';
const first = 'invented-prior-key-for-audit';
const second = 'invented-current-key-for-audit';
let key: string | undefined = first;
const secretChanged = new EventEmitter<{ key: string }>();
Object.assign(context.secrets, {
  get: async (id: string) => id === ref ? key : undefined,
  store: async (id: string, value: string) => {
    if (id !== ref) return;
    key = value;
    secretChanged.fire({ key: id });
  },
  delete: async (id: string) => { if (id === ref) key = undefined; },
  onDidChange: secretChanged.event,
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

/** The member is idle before its turn starts too, so wait for the turn's model request first, then for its end. */
async function turnEnded(manager: SessionManager, requestsBefore: number, id = 'fixture') {
  await vi.waitFor(() => {
    expect(requests.length).toBeGreaterThan(requestsBefore);
    expect(['idle', 'error']).toContain(manager.get(id)?.status);
  }, { timeout: 15_000 });
}

async function send(manager: SessionManager, text: string, id = 'fixture') {
  const requestsBefore = requests.length;
  await screen.send(text);
  await turnEnded(manager, requestsBefore, id);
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
  const inputBox = host.overrides['vscode.window.showInputBox'];
  const execute = host.overrides['vscode.commands.executeCommand'];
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

    vi.stubEnv(name, undefined);
    const page = screen.page();
    const input = page.elements.get('input')!;
    const sendButton = page.elements.get('send')!;
    const repair = page.elements.get('credentialRepair')!;
    const draft = 'Refuse when neither source has a key.';
    const beforeRefusal = calls.length;
    await screen.send(draft);
    await vi.waitFor(() => {
      expect(page.elements.get('sendStatus')?.textContent).toBe('Add an API key to send this. Your draft is kept.');
      expect(sendButton.disabled).toBe(true);
    });
    expect(calls).toHaveLength(beforeRefusal);
    expect(input.value).toBe(draft);
    expect(repair.hidden).toBe(false);
    expect(page.elements.get('credentialRepairText')?.textContent).toBe('Add an API key to send messages with Unode.');

    SettingsPanel.current?.dispose();
    const beforeOpen = panels.length;
    host.overrides['vscode.commands.executeCommand'] = (name: string, ...args: unknown[]) =>
      name === 'unode.openSettings' ? host.commands.get(name)?.(...args) : undefined;
    page.dispatchElementEvent(page.elements.get('credentialRepairAction')!, 'click');
    await screen.pump();
    const reopened = panels.slice(beforeOpen).find(p => p.viewType === 'unodeSettings')!;
    await reopened.receive?.({ command: 'credentialDisplayReady' });
    expect(reopened.posted).toContainEqual({ command: 'focusProvider', providerId: 'unode' });
    await vi.waitFor(() => {
      expect(reopened.webview.html).toMatch(/data-provider-section="provider:unode"(?:(?!data-provider-section)[\s\S])*?<span data-provider-key-status="unode">Key: not set/);
      expect(reopened.posted).toContainEqual(expect.objectContaining({ command: 'credentialDisplays',
        providers: expect.arrayContaining([expect.objectContaining({
          providerId: 'unode', rows: [expect.objectContaining({ nextStart: { kind: 'not-configured' } })],
        })]) }));
    });
    host.overrides['vscode.window.showInputBox'] = async () => second;
    await reopened.receive?.({ command: 'providerAction', cardId: 'provider:unode', action: 'saveProviderKey',
      revision: 1, clickId: 'restore-key' });
    await vi.waitFor(() => expect(sendButton.disabled).toBe(false));
    expect(calls).toHaveLength(beforeRefusal);
    const requestsBefore = requests.length;
    await screen.sendBox();
    await turnEnded(manager, requestsBefore);
    expect(manager.get('fixture')?.status).toBe('idle');
    expect(calls.slice(beforeRefusal)).toEqual([{ authorization: `Bearer ${second}`, summary: false }]);
    expect(latestUser(requests.at(-1)!)).toBe(draft);

    key = undefined;
    vi.stubEnv(name, inherited);
    await reloadFixture();
    manager = await startMember();
    await send(manager, 'Use the same environment key after reload.');
    expect(calls).toHaveLength(5);
    expect(calls.at(-1)?.authorization).toBe(`Bearer ${inherited}`);
  } finally {
    host.overrides['vscode.window.showWarningMessage'] = warning;
    if (inputBox === undefined) delete host.overrides['vscode.window.showInputBox'];
    else host.overrides['vscode.window.showInputBox'] = inputBox;
    if (execute === undefined) delete host.overrides['vscode.commands.executeCommand'];
    else host.overrides['vscode.commands.executeCommand'] = execute;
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

it('keeps file history authoritative when the first start after Reset cannot open the folder', async () => {
  const warning = host.overrides['vscode.window.showWarningMessage'];
  const execute = host.overrides['vscode.commands.executeCommand'];
  host.overrides['vscode.window.showWarningMessage'] = async () => 'Reset';
  const executeCommand = vi.fn();
  host.overrides['vscode.commands.executeCommand'] = executeCommand;
  const open = vi.spyOn(RunFileStore, 'open');
  const upgrade = vi.spyOn(RunHistoryFiles.prototype, 'upgrade');
  const unavailable = Object.assign(new Error('Synthetic unreadable run history folder'), { code: 'EACCES' });
  try {
    await host.commands.get('unode.resetWorkspaceState')!();
    expect(executeCommand).toHaveBeenCalledWith('workbench.action.reloadWindow');
    open.mockRejectedValueOnce(unavailable);
    await reloadFixture();
    expect(upgrade).toHaveBeenCalledOnce();
    expect(await upgrade.mock.results[0].value).toMatchObject({ mode: 'files', error: unavailable });
  } finally {
    open.mockRestore();
    upgrade.mockRestore();
    host.overrides['vscode.window.showWarningMessage'] = warning;
    host.overrides['vscode.commands.executeCommand'] = execute;
  }
});

it('keeps cleared messages out of storage after deleting team.json fails', async () => {
  const restoreMessages = vi.spyOn(MessageBus.prototype, 'importMessages');
  const remove = vi.spyOn(PersistenceManager.prototype, 'deleteTeamFile')
    .mockRejectedValueOnce(Object.assign(new Error('Synthetic team.json failure'), { code: 'EACCES' }));
  const warning = host.overrides['vscode.window.showWarningMessage'];
  const execute = host.overrides['vscode.commands.executeCommand'];
  host.overrides['vscode.window.showWarningMessage'] = async () => 'Reset';
  host.overrides['vscode.commands.executeCommand'] = vi.fn(async () => undefined);
  const persistence = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
    new RootScopedWorkspaceState(context.workspaceState as never, workspace));
  try {
    await reloadFixture();
    const bus = restoreMessages.mock.contexts[0] as MessageBus;
    const before = 'Reset fixture old message';
    const after = 'Reset fixture new message';
    bus.send('fixture', 'user', 'system.error', { instruction: before });
    await vi.waitFor(() => expect(JSON.stringify(persistence.loadMessages())).toContain(before));
    await host.commands.get('unode.resetWorkspaceState')!();
    expect(remove).toHaveBeenCalledOnce();
    expect(persistence.loadMessages()).toEqual([]);
    bus.send('fixture', 'user', 'system.error', { instruction: after });
    await vi.waitFor(() => expect(JSON.stringify(persistence.loadMessages())).toContain(after));
    expect(JSON.stringify(persistence.loadMessages())).not.toContain(before);
  } finally {
    restoreMessages.mockRestore();
    remove.mockRestore();
    host.overrides['vscode.window.showWarningMessage'] = warning;
    host.overrides['vscode.commands.executeCommand'] = execute;
  }
});

it('reports each Reset whose run-folder completion fails', async () => {
  const warning = host.overrides['vscode.window.showWarningMessage'];
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => {
    if (message.startsWith('Reset this workspace?')) return 'Reset';
    host.warnings.push(message);
    return undefined;
  };
  const failure = Object.assign(new Error('Synthetic Reset completion failure'), { code: 'EIO' });
  const complete = vi.spyOn(RunFileStore.prototype, 'completeReset').mockRejectedValue(failure);
  const pendingNotices = () => host.warnings.filter(text => text.includes('because Reset is pending')).length;
  const reset = host.commands.get('unode.resetWorkspaceState')!;
  const before = pendingNotices();
  try {
    await reset();
    expect(pendingNotices()).toBe(before + 1);
    await reset();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(pendingNotices()).toBe(before + 2);
  } finally {
    complete.mockRestore();
    host.overrides['vscode.window.showWarningMessage'] = warning;
  }
});
