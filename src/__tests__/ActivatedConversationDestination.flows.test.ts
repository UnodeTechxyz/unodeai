import { expect, it, vi } from 'vitest';
import type { CancellationToken } from 'vscode';
import { SessionManager } from '../session/SessionManager';
import { HistoryStore } from '../history/HistoryStore';
import { HistoryService } from '../history/HistoryService';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { recordPanels } from './support/setupGuidePage';
import { context, flush, installActivatedExtension, latestUser, pumpWhile, replies, requests, scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const panels = recordPanels(host);
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
let manager: SessionManager | undefined;
let chat: any;
const status = SessionManager.prototype.handoffDisplayStatus;
vi.spyOn(SessionManager.prototype, 'handoffDisplayStatus').mockImplementation(function (this: SessionManager, id) {
  manager = this;
  return status.call(this, id);
});
installActivatedExtension(host, ready => { screen = ready.screen; chat = ready.chatProvider; });
// Test-only timing of readback and admission: keep the last 80 events, including refusals.
const timing: Array<Record<string, unknown>> = [];
const mark = (event: Record<string, unknown>) => {
  timing.push({ at: performance.now(), ...event });
  if (timing.length > 80) timing.shift();
};
const storeProto = HistoryStore.prototype as any;
const readEvent = storeProto.readEvent;
let releaseRead: (() => void) | undefined;
let delayedRead: Promise<void> | undefined;
let injected = false;
vi.spyOn(storeProto, 'readEvent').mockImplementation(async function (this: any, revision: number) {
  const start = performance.now();
  const before = this.handoffState('dev');
  const tracked = before.current?.configured && before.current.state === 'approved';
  if (tracked) mark({ step: 'readEvent start', revision, highest: this.highest, loaded: this.loadedThrough, repair: before.repair });
  if (tracked && process.env.UNODE_G2_DELAY_READ === '1' && !injected) {
    injected = true;
    delayedRead = new Promise<void>(resolve => { releaseRead = resolve; });
    await delayedRead;
    mark({ step: 'injected read released', revision, ms: performance.now() - start });
  }
  const result = await readEvent.call(this, revision);
  if (tracked) mark({ step: 'readEvent end', revision, result, ms: performance.now() - start });
  return result;
});
const admission = SessionManager.prototype.handoffAdmissionReason;
vi.spyOn(SessionManager.prototype, 'handoffAdmissionReason').mockImplementation(function (this: SessionManager, id) {
  const result = admission.call(this, id);
  if (id === 'dev') mark({ step: 'admission', reason: result, state: this['deps'].handoffJournal?.state(id)?.repair });
  return result;
});
const managerProto = SessionManager.prototype as any;
const blockReason = managerProto.handoffBlockReason;
vi.spyOn(managerProto, 'handoffBlockReason').mockImplementation(function (this: any, info: any, ...args: any[]) {
  const result = blockReason.call(this, info, ...args);
  if (info.id === 'dev' && result) mark({ step: 'blockReason', reason: result, repair: this.deps.handoffJournal?.state(info.id)?.repair });
  return result;
});
const detail = () => {
  const notices = chat.loadHistory('dev').filter((message: { runtimeNotice?: boolean }) => message.runtimeNotice);
  return JSON.stringify({
    timing,
    handoff: manager?.['deps'].handoffJournal?.state('dev'),
    session: manager?.get('dev'), editing: manager?.['handoffEditing'].has('dev'),
    turn: manager?.['activeTurnEpochs'].get('dev'), postTurnWork: manager?.['postTurnWork'].has('dev'),
    notices, lastReviewRefusal: notices.filter((notice: { text: string }) => notice.text.endsWith('No request was sent.')).at(-1),
    status: screen.page().elements.get('handoffText')?.textContent,
    reviewHidden: screen.page().elements.get('reviewHandoff')?.hidden,
    posted: screen.page().postedMessages, requests: requests.length,
  }, null, 2);
};
const storage = () => new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
  new RootScopedWorkspaceState(context.workspaceState as never, workspace));

const openRouterQuestion = 'Send the earlier conversation to OpenRouter?';
const openAIQuestion = 'Send the earlier conversation to OpenAI?';
const roamQuestion = 'Send the earlier conversation to Roam?';
const editChoices = ['Keep current settings', 'Send earlier conversation', 'Start fresh'];
const reviewChoices = ['Close', 'Send earlier conversation', 'Start fresh'];

function previewEditor(choice?: string) {
  class CancellationTokenSource {
    readonly token = { isCancellationRequested: false };
    cancel() { this.token.isCancellationRequested = true; }
    dispose() {}
  }
  class TabInputText {
    constructor(readonly uri: { scheme: string; toString(): string }) {}
  }
  type Tab = { input: TabInputText };
  type TabListener = (event: { closed: Tab[] }) => void;
  const disposeProvider = vi.fn();
  const disposeListener = vi.fn();
  const provide = vi.fn((_scheme: string, _provider: { provideTextDocumentContent(): string }) => ({ dispose: disposeProvider }));
  let listener: TabListener | undefined;
  let input: TabInputText | undefined;
  let block = '';
  const addListener = vi.fn((callback: TabListener) => { listener = callback; return { dispose: disposeListener }; });
  const open = vi.fn(async (uri: TabInputText['uri']) => {
    input = new TabInputText(uri);
    block = provide.mock.calls.find(([scheme]) => scheme === uri.scheme)![1].provideTextDocumentContent();
    return { uri };
  });
  const show = vi.fn(async (_document: { uri: TabInputText['uri'] }, _options: unknown) => undefined);
  const pick = vi.fn(async (_items: readonly string[], _options: unknown, _token: CancellationToken) => choice);
  Object.assign(host.overrides, {
    'vscode.Uri': { ...(host.overrides['vscode.Uri'] as object), parse: (value: string) => ({ scheme: value.split(':', 1)[0], toString: () => value }) },
    'vscode.CancellationTokenSource': CancellationTokenSource,
    'vscode.TabInputText': TabInputText,
    'vscode.window.tabGroups.onDidChangeTabs': addListener,
    'vscode.workspace.registerTextDocumentContentProvider': provide,
    'vscode.workspace.openTextDocument': open,
    'vscode.window.showTextDocument': show,
    'vscode.window.showQuickPick': pick,
  });
  return {
    block: () => block, open, show, pick, disposeProvider, disposeListener,
    close: (uri = input!.uri) => listener?.({ closed: [{ input: new TabInputText(uri) }] }),
    closeOther: () => listener?.({ closed: [{ input: new TabInputText({ scheme: 'file', toString: () => 'file:/other.txt' }) }] }),
  };
}

async function editDestination(providerId = 'openrouter', id = 'dev') {
  const builder = () => panels.filter(entry => entry.viewType === 'unodeAgentBuilder').at(-1);
  const token = () => builder()?.webview.html.match(/let formToken = "([^"]+)"/)?.[1];
  const previous = token();
  await host.commands.get('unode.openAgentBuilder')?.(id);
  await pumpWhile(() => !token() || token() === previous, flush, { deadlineMs: 10_000 });
  const panel = builder()!;
  const formToken = token();
  return { panel, save: () => panel.receive?.({ command: 'save', formToken, payload: {
    id, name: 'Developer', roleKey: 'senior-dev', providerId, model: `${id}-model`,
    systemPrompt: 'Developer instructions.', skillIds: [], playbooks: [], mcpServers: [],
  } }) };
}

it('keeping current settings cancels the edit and sending earlier conversation carries exactly the displayed block', async () => {
  const reads = vi.spyOn(HistoryService.prototype, 'refreshHandoff');
  const writes = vi.spyOn(HistoryService.prototype, 'appendHandoff');
  scripts.set('dev-model', () => ({ text: 'Source reply with ordinary progress. sk-test' }));
  await screen.select('dev');
  await screen.send('Remember the prior goal.');
  await pumpWhile(() => !replies('dev').includes('Source reply with ordinary progress. sk-test'), screen.pump);
  // This real activation's lazy Start and ordinary Send did not enter either new history operation.
  // Ordinary transcript persistence is still active and is not a handoff read or write.
  expect(reads).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();
  reads.mockRestore(); writes.mockRestore();
  const before = storage().loadAgents().find(agent => agent.id === 'dev')!;
  const count = requests.length;
  const ask = vi.fn(async (message: string, _options?: { detail?: string; modal?: boolean }, ..._buttons: string[]) =>
    message === openRouterQuestion ? 'Keep current settings' : undefined);
  host.overrides['vscode.window.showWarningMessage'] = ask;
  const cancelled = await editDestination();
  await cancelled.save();
  await pumpWhile(() => !ask.mock.calls.some(([message]) => message === openRouterQuestion), flush);
  const [, options, ...buttons] = ask.mock.calls.find(([message]) => message === openRouterQuestion)!;
  expect(options?.modal).toBe(true);
  expect(options?.detail).toContain('Address: https://openrouter.ai/api/v1');
  expect(options?.detail).not.toContain('Remember the prior goal.');
  expect(options?.detail?.split('\n').length).toBeLessThanOrEqual(3);
  expect(options?.detail).toContain('Some earlier content was left out or shortened.');
  expect(buttons).toEqual([...editChoices, 'Show conversation']);
  await flush();
  expect(storage().loadAgents().find(agent => agent.id === 'dev')?.route).toEqual(before.route);
  expect(requests).toHaveLength(count);
  cancelled.panel.disposeListener?.();

  const editor = previewEditor('Send earlier conversation');
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === openRouterQuestion ? 'Show conversation' : undefined;
  const edited = await editDestination();
  await edited.save();
  expect(editor.show).toHaveBeenCalledWith({ uri: expect.anything() }, { viewColumn: -2, preview: false });
  expect(editor.open.mock.calls[0]?.[0].scheme).toMatch(/^unode-/);
  expect(editor.pick).toHaveBeenCalledWith(editChoices, expect.objectContaining({ title: openRouterQuestion, ignoreFocusOut: true }), expect.anything());
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'openrouter', flush);
  const block = editor.block();
  expect(block).toContain('Remember the prior goal.');
  expect(block).not.toContain('Address:');
  expect(block).not.toContain('sk-test');
  await pumpWhile(() => !(screen.page().elements.get('handoffText')?.textContent ?? '').includes('approved'), screen.pump);
  expect(manager?.['deps'].handoffJournal?.state('dev')?.current?.preview).toBe(block);
  expect(requests).toHaveLength(count);
  editor.closeOther();
  expect(editor.disposeProvider).not.toHaveBeenCalled();
  editor.close();
  expect(editor.disposeProvider).toHaveBeenCalledOnce();
  expect(editor.disposeListener).toHaveBeenCalledOnce();
  await pumpWhile(() => !replies('dev').some(reply => reply.includes('The new destination will receive the approved context once')), screen.pump, { detail });
  const settlements = vi.spyOn(HistoryService.prototype, 'appendHandoff');
  scripts.set('dev-model', () => ({ text: 'Destination received.' }));
  if (process.env.UNODE_G2_DELAY_READ === '1') {
    await pumpWhile(() => !releaseRead, flush, { detail });
    try { await screen.send('Current question.'); }
    finally { releaseRead?.(); }
    await delayedRead;
  } else {
    await screen.send('Current question.');
  }
  await pumpWhile(() => !replies('dev').includes('Destination received.'), screen.pump, { detail });
  expect(requests).toHaveLength(count + 1);
  expect(latestUser(requests[count])).toContain(block + '\n\nCurrent question.');
  await pumpWhile(() => !settlements.mock.calls.some(([body]) => body.op === 'accepted'), flush);
  const settled = settlements.mock.calls.findIndex(([body]) => body.op === 'accepted');
  expect(await settlements.mock.results[settled].value).toBe(true);
  settlements.mockRestore();
});

it('chat review can close the preview choice or start fresh without sending a request', async () => {
  // The displayed approved status can still be from the previous intent even after its durable
  // settlement. Pump the new state after the actual Builder save has finished, not just its config commit.
  await screen.pump();
  scripts.set('dev-model', () => ({ text: 'Reply before Chat review.' }));
  await screen.select('dev');
  await screen.send('Keep these details available for review.');
  await pumpWhile(() => !replies('dev').includes('Reply before Chat review.'), screen.pump);
  const count = requests.length;
  const switchToOpenAI = storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'openai';
  const provider = switchToOpenAI ? 'openai' : 'openrouter';
  const question = switchToOpenAI ? openAIQuestion : openRouterQuestion;
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === question ? 'Send earlier conversation' : undefined;
  const edited = await editDestination(provider);
  await edited.save();
  await screen.pump();
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== provider, flush);
  await pumpWhile(() => !(screen.page().elements.get('handoffText')?.textContent ?? '').includes('approved'), screen.pump);
  expect(requests).toHaveLength(count);
  const review = vi.fn(async (message: string, _options?: { detail?: string }, ..._buttons: string[]) =>
    message === question ? 'Show conversation' : undefined);
  host.overrides['vscode.window.showWarningMessage'] = review;
  const button = screen.page().elements.get('reviewHandoff')!;
  expect(button.hidden).toBe(false);
  const approvedRevision = manager?.['deps'].handoffJournal?.state('dev')?.revision;
  const closed = previewEditor('Close');
  screen.page().dispatchElementEvent(button, 'click');
  await pumpWhile(() => !review.mock.calls.some(([message]) => message === question) || manager?.['handoffEditing'].has('dev') === true,
    screen.pump, { detail });
  expect(review.mock.calls.find(([message]) => message === question)?.slice(2)).toEqual([...reviewChoices, 'Show conversation']);
  expect(closed.pick).toHaveBeenCalledWith(reviewChoices, expect.objectContaining({ ignoreFocusOut: true }), expect.anything());
  expect(manager?.['deps'].handoffJournal?.state('dev')?.revision).toBe(approvedRevision);
  expect(manager?.['deps'].handoffJournal?.state('dev')?.current?.state).toBe('approved');
  expect(requests).toHaveLength(count);
  closed.close();
  const fresh = previewEditor('Start fresh');
  screen.page().dispatchElementEvent(button, 'click');
  await pumpWhile(() => !fresh.pick.mock.calls.length || manager?.['handoffEditing'].has('dev') === true, screen.pump, { detail });
  expect(fresh.pick).toHaveBeenCalledWith(reviewChoices, expect.objectContaining({ title: question }), expect.anything());
  expect(manager?.['deps'].handoffJournal?.state('dev')?.current?.state).toBe('fresh');
  fresh.close();
  expect(requests).toHaveLength(count);
  scripts.set('dev-model', () => ({ text: 'Fresh reply.' }));
  await screen.send('After the fresh choice.');
  await pumpWhile(() => !replies('dev').includes('Fresh reply.'), screen.pump);
  expect(requests).toHaveLength(count + 1);
  expect(latestUser(requests[count])).toBe('After the fresh choice.');
});

it('explicit model reset discards an approved context and never sends until a later human message', async () => {
  const count = requests.length;
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === roamQuestion ? 'Send earlier conversation' : undefined;
  const edited = await editDestination('roam');
  await edited.save();
  await screen.pump();
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'roam', flush);
  await pumpWhile(() => !(screen.page().elements.get('handoffText')?.textContent ?? '').includes('approved'), screen.pump);
  expect(requests).toHaveLength(count);
  await host.commands.get('unode.newModelConversation')?.();
  await screen.pump();
  expect(requests).toHaveLength(count);
  scripts.set('dev-model', () => ({ text: 'Reset reply.' }));
  await screen.send('After the explicit reset.');
  await pumpWhile(() => !replies('dev').includes('Reset reply.'), screen.pump);
  expect(requests).toHaveLength(count + 1);
  expect(latestUser(requests[count])).toBe('After the explicit reset.');
});

it('after the reset, a destination change asks the Builder choice and finishes', async () => {
  const ask = vi.fn(async (message: string, _options?: { detail?: string }) => message === openAIQuestion ? 'Start fresh' : undefined);
  host.overrides['vscode.window.showWarningMessage'] = ask;
  const edited = await editDestination('openai');
  await edited.save();
  await screen.pump();
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'openai', flush);
  await pumpWhile(() => !screen.page().elements.get('handoffStatus')?.hidden, screen.pump, { detail });
  expect(ask.mock.calls.find(([message]) => message === openAIQuestion)?.[1]?.detail).not.toContain('After the explicit reset.');
  scripts.set('dev-model', () => ({ text: 'Reply after second switch.' }));
  await screen.send('New route question.');
  await pumpWhile(() => !replies('dev').includes('Reply after second switch.'), screen.pump);
});

it('shows the address of a custom gateway before offering earlier conversation', async () => {
  const address = 'https://team.example.test/api/v1';
  const answers = ['Team Gateway', address, 'fixture-gateway-key'];
  host.overrides['vscode.window.showInputBox'] = async () => answers.shift();
  host.overrides['vscode.window.showInformationMessage'] = async (message: string) =>
    message.startsWith('Create Team Gateway at') ? 'Create gateway' : undefined;
  await host.commands.get('unode.openSettings')!('providers');
  const settings = panels.find(panel => panel.viewType === 'unodeSettings')!;
  await settings.receive?.({ command: 'providerAction', action: 'addCustomGateway', cardId: 'add-gateway', clickId: 'add-lab', revision: 0 });
  const gateway = (settings.posted as Array<{ command: string; sections?: Array<{ key: string }> }>)
    .findLast(msg => msg.command === 'providerSections')?.sections
    ?.find(section => section.key.startsWith('provider:custom:'))?.key.slice('provider:'.length);
  expect(gateway).toBeDefined();

  const ask = vi.fn(async (_message: string, _options?: { detail?: string }) => undefined);
  host.overrides['vscode.window.showWarningMessage'] = ask;
  const count = requests.length;
  const edited = await editDestination(gateway);
  await edited.save();
  const question = 'Send the earlier conversation to Team Gateway?';
  await pumpWhile(() => !ask.mock.calls.some(([message]) => message === question), flush);
  expect(ask.mock.calls.find(([message]) => message === question)?.[1]?.detail).toContain(`Address: ${address}`);
  expect(requests).toHaveLength(count);
});

it.each(['dismiss the choice', 'close the tab', 'fail to show the tab'])('keeps the current destination when users %s', async action => {
  const reply = `Reply before I ${action}.`;
  scripts.set('dev-model', () => ({ text: reply }));
  await screen.select('dev');
  await screen.send(`Compare the destination before I ${action}.`);
  await pumpWhile(() => !replies('dev').includes(reply), screen.pump);
  const before = storage().loadAgents().find(agent => agent.id === 'dev')!;
  const count = requests.length;
  const editor = previewEditor();
  if (action === 'close the tab') {
    editor.pick.mockImplementationOnce(async () => {
      editor.close();
      return 'Send earlier conversation';
    });
  }
  if (action === 'fail to show the tab') editor.show.mockRejectedValueOnce(new Error('Editor unavailable'));
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === openRouterQuestion ? 'Show conversation' : undefined;
  const edited = await editDestination();
  await edited.save();
  await pumpWhile(() => manager?.['handoffEditing'].has('dev') === true, flush);
  expect(editor.show).toHaveBeenCalledOnce();
  expect(editor.pick).toHaveBeenCalledTimes(action === 'fail to show the tab' ? 0 : 1);
  if (action === 'close the tab') expect(editor.pick.mock.calls[0]?.[2].isCancellationRequested).toBe(true);
  if (action === 'dismiss the choice') editor.close();
  expect(editor.disposeProvider).toHaveBeenCalledOnce();
  expect(editor.disposeListener).toHaveBeenCalledOnce();
  expect(storage().loadAgents().find(agent => agent.id === 'dev')?.route).toEqual(before.route);
  expect(requests).toHaveLength(count);
  edited.panel.disposeListener?.();
});

it('Builder starts fresh without a dialog when the earlier conversation has no content', async () => {
  await screen.select('writer');
  await host.commands.get('unode.newModelConversation')!();
  await screen.pump();
  const ask = vi.fn(async () => undefined);
  host.overrides['vscode.window.showWarningMessage'] = ask;
  const count = requests.length;
  const edited = await editDestination('openrouter', 'writer');
  await edited.save();
  await pumpWhile(() => storage().loadAgents().find(member => member.id === 'writer')?.provider.providerId !== 'openrouter', flush, {
    detail: () => JSON.stringify({ posted: edited.panel.posted, warnings: host.warnings, writer: manager?.get('writer')?.status }),
  });
  await pumpWhile(() => !replies('writer').some(reply => reply.includes('They were not sent to the new destination.')), screen.pump);
  expect(ask).not.toHaveBeenCalled();
  expect(requests).toHaveLength(count);
  scripts.set('writer-model', () => ({ text: 'New conversation reply.' }));
  await screen.send('First question on the new provider.');
  await pumpWhile(() => !replies('writer').includes('New conversation reply.'), screen.pump);
  expect(requests).toHaveLength(count + 1);
  expect(latestUser(requests[count])).toBe('First question on the new provider.');
});

it.each(['the tab closes while opening', 'the choice rejects'])(
  'Builder cancels without an error when %s', async event => {
    const reply = `Reply before ${event}.`;
    scripts.set('dev-model', () => ({ text: reply }));
    await screen.select('dev');
    await screen.send(`Keep this conversation before ${event}.`);
    await pumpWhile(() => !replies('dev').includes(reply), screen.pump, { deadlineMs: 10_000 });
    const before = storage().loadAgents().find(agent => agent.id === 'dev')!;
    const count = requests.length;
    const warning = vi.fn(async (message: string) => message === openRouterQuestion ? 'Show conversation' : undefined);
    const error = vi.fn(async (_message: string) => undefined);
    host.overrides['vscode.window.showWarningMessage'] = warning;
    host.overrides['vscode.window.showErrorMessage'] = error;
    const editor = previewEditor();
    const closesDuringOpen = event === 'the tab closes while opening';
    if (closesDuringOpen) editor.show.mockImplementationOnce(async () => { editor.close(); });
    editor.pick.mockRejectedValueOnce(new Error('Canceled'));
    const edited = await editDestination();
    await edited.save();
    expect(editor.show).toHaveBeenCalledOnce();
    expect(error.mock.calls.map(([message]) => message)).toEqual([]);
    expect(warning.mock.calls.map(([message]) => message)).toEqual([openRouterQuestion]);
    expect(edited.panel.posted).toContainEqual({ command: 'saveProblem', text: 'No changes were saved. No request was sent.' });
    expect(editor.pick).toHaveBeenCalledTimes(closesDuringOpen ? 0 : 1);
    if (!closesDuringOpen) editor.close();
    expect(editor.disposeProvider).toHaveBeenCalledOnce();
    expect(storage().loadAgents().find(agent => agent.id === 'dev')?.route).toEqual(before.route);
    expect(requests).toHaveLength(count);
    edited.panel.disposeListener?.();
  });

it('gives a preview opened after reload a different URI from the restored tab', async () => {
  scripts.set('dev-model', () => ({ text: 'Reply before the preview reload.' }));
  await screen.select('dev');
  await screen.send('Keep this conversation across reload.');
  await pumpWhile(() => !replies('dev').includes('Reply before the preview reload.'), screen.pump);
  const count = requests.length;
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === openRouterQuestion ? 'Show conversation' : undefined;
  const reload = async (extension: typeof import('../extension')) => {
    await extension.deactivate();
    for (const subscription of context.subscriptions.splice(0)) subscription.dispose();
    vi.resetModules();
    const next = await import('../extension');
    await next.activate(context as never);
    return next;
  };
  let extension = await reload(await import('../extension'));
  const first = previewEditor();
  try {
    const before = await editDestination();
    await before.save();
    expect(first.open).toHaveBeenCalledOnce();
    const restoredUri = first.open.mock.calls[0][0];
    before.panel.disposeListener?.();

    extension = await reload(extension);
    const second = previewEditor();
    second.pick.mockImplementationOnce(async () => { second.close(restoredUri); return undefined; });
    const after = await editDestination();
    await after.save();
    expect(second.open).toHaveBeenCalledOnce();
    expect(second.open.mock.calls[0][0].toString()).not.toBe(restoredUri.toString());
    expect(second.pick).toHaveBeenCalledOnce();
    expect(second.pick.mock.calls[0][2].isCancellationRequested).toBe(false);
    expect(second.disposeProvider).not.toHaveBeenCalled();
    second.close();
    expect(second.disposeProvider).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(count);
    after.panel.disposeListener?.();
  } finally {
    if (first.open.mock.calls.length) first.close();
    await extension.deactivate();
  }
});
