import { expect, it, vi } from 'vitest';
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
const status = SessionManager.prototype.handoffStatus;
vi.spyOn(SessionManager.prototype, 'handoffStatus').mockImplementation(function (this: SessionManager, id) {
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

async function editDestination(providerId = 'roam') {
  await host.commands.get('unode.openAgentBuilder')?.('dev');
  const panel = panels.filter(entry => entry.viewType === 'unodeAgentBuilder').at(-1)!;
  await pumpWhile(() => !panel.webview.html.includes('let formToken ='), flush);
  const formToken = panel.webview.html.match(/let formToken = "([^"]+)"/)?.[1];
  expect(formToken).toBeTruthy();
  return { panel, save: () => panel.receive?.({ command: 'save', formToken, payload: {
    id: 'dev', name: 'Developer', roleKey: 'senior-dev', providerId, model: 'dev-model',
    systemPrompt: 'Developer instructions.', skillIds: [], playbooks: [], mcpServers: [],
  } }) };
}

it('Builder Close does not change config; Continue displays and sends only the approved block on a later chat Send', async () => {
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
  const ask = vi.fn(async (message: string, options?: { detail?: string }) => {
    if (message === 'Change conversation destination?') {
      expect(options?.detail).toContain('Destination:');
      expect(options?.detail).toContain('Remember the prior goal.');
      return undefined;
    }
    return undefined;
  });
  host.overrides['vscode.window.showWarningMessage'] = ask;
  const cancelled = await editDestination();
  await cancelled.save();
  await pumpWhile(() => !ask.mock.calls.some(([message]) => message === 'Change conversation destination?'), flush);
  await flush();
  expect(storage().loadAgents().find(agent => agent.id === 'dev')?.route).toEqual(before.route);
  expect(requests).toHaveLength(count);
  cancelled.panel.disposeListener?.();

  let block = '';
  host.overrides['vscode.window.showWarningMessage'] = async (message: string, options?: { detail?: string }) => {
    if (message !== 'Change conversation destination?') return undefined;
    const detail = options?.detail ?? '';
    const start = detail.indexOf('[UnodeAi prior conversation context - handoff v1]');
    const end = detail.indexOf('[End UnodeAi prior conversation context]');
    block = detail.slice(start, end + '[End UnodeAi prior conversation context]'.length);
    expect(block).toContain('Remember the prior goal.');
    expect(block).not.toContain('Destination:');
    expect(block).not.toContain('sk-test');
    expect(detail).toContain('Some prior content was omitted.');
    return 'Continue with context';
  };
  const edited = await editDestination();
  await edited.save();
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'roam', flush);
  await pumpWhile(() => !(screen.page().elements.get('handoffText')?.textContent ?? '').includes('approved'), screen.pump);
  expect(requests).toHaveLength(count);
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

it('chat review can choose Start fresh on a configured destination without sending a request', async () => {
  const count = requests.length;
  // The displayed approved status can still be from the previous intent even after its durable
  // settlement. Pump the new state after the actual Builder save has finished, not just its config commit.
  await screen.pump();
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === 'Change conversation destination?' ? 'Continue with context' : undefined;
  const edited = await editDestination('openai');
  await edited.save();
  await screen.pump();
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'openai', flush);
  await pumpWhile(() => !(screen.page().elements.get('handoffText')?.textContent ?? '').includes('approved'), screen.pump);
  expect(requests).toHaveLength(count);
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === 'Review conversation context?' ? 'Start fresh' : undefined;
  const button = screen.page().elements.get('reviewHandoff')!;
  expect(button.hidden).toBe(false);
  screen.page().dispatchElementEvent(button, 'click');
  await pumpWhile(() => !screen.page().elements.get('handoffStatus')?.hidden, screen.pump, { detail });
  expect(requests).toHaveLength(count);
  scripts.set('dev-model', () => ({ text: 'Fresh reply.' }));
  await screen.send('After the fresh choice.');
  await pumpWhile(() => !replies('dev').includes('Fresh reply.'), screen.pump);
  expect(requests).toHaveLength(count + 1);
  expect(latestUser(requests[count])).toBe('After the fresh choice.');
});

it('explicit model reset discards an approved context and never sends until a later human message', async () => {
  const count = requests.length;
  host.overrides['vscode.window.showWarningMessage'] = async (message: string) => message === 'Change conversation destination?' ? 'Continue with context' : undefined;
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
  const ask = vi.fn(async (message: string, options?: { detail?: string }) => {
    if (message !== 'Change conversation destination?') return undefined;
    expect(options?.detail).toContain('After the explicit reset.');
    return 'Start fresh';
  });
  host.overrides['vscode.window.showWarningMessage'] = ask;
  const edited = await editDestination('openai');
  await edited.save();
  await screen.pump();
  await pumpWhile(() => storage().loadAgents().find(agent => agent.id === 'dev')?.provider.providerId !== 'openai', flush);
  await pumpWhile(() => !screen.page().elements.get('handoffStatus')?.hidden, screen.pump, { detail });
  expect(ask.mock.calls.some(([message]) => message === 'Change conversation destination?')).toBe(true);
  scripts.set('dev-model', () => ({ text: 'Reply after second switch.' }));
  await screen.send('New route question.');
  await pumpWhile(() => !replies('dev').includes('Reply after second switch.'), screen.pump);
});
