import { expect, it, vi } from 'vitest';
import type { ConfigurationChangeEvent } from 'vscode';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import * as vscode from 'vscode';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { TeamViewProvider } from '../views/TeamViewProvider';
import type { WebviewElement } from '../views/__tests__/support/webviewBoot';
import { agent, chatScreen, installActivatedExtension, pumpWhile, requests, scripts } from './support/activatedHarness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const agents = Array.from({ length: 7 }, (_, i) => agent('senior-dev', `dev-${i + 1}`, `Dev ${i + 1}`, `dev-model-${i + 1}`));
const configurationListeners: Array<(event: ConfigurationChangeEvent) => void> = [];
host.overrides['vscode.workspace.onDidChangeConfiguration'] = (listener: (event: ConfigurationChangeEvent) => void) => {
  configurationListeners.push(listener);
  return { dispose() {} };
};
const openSetting = vi.fn();
const stopAgent = vi.fn();
host.overrides['vscode.commands.executeCommand'] = async (command: string, ...args: unknown[]) => {
  if (command === 'workbench.action.openSettings') openSetting(...args);
  if (command === 'unode.agentStop') {
    stopAgent(...args);
    return host.commands.get(command)?.(...args);
  }
};

let chat: ChatViewProvider;
installActivatedExtension(host, ({ chatProvider }) => { chat = chatProvider; }, { agents });

function children(node: WebviewElement | undefined): WebviewElement[] {
  return (node?.children as unknown[] | undefined)?.filter((child): child is WebviewElement => typeof child === 'object' && child !== null) ?? [];
}

function descendants(node: WebviewElement | undefined): WebviewElement[] {
  return children(node).flatMap(child => [child, ...descendants(child)]);
}

it('explains both queued agents, rechecks a stale Stop, and starts them in FIFO order as slots open', async () => {
  await vscode.workspace.getConfiguration('unode').update('maxConcurrentAgents', 5, vscode.ConfigurationTarget.Global);
  for (const listener of configurationListeners) listener({ affectsConfiguration: key => key === 'unode.maxConcurrentAgents' });
  const sidebar = chatScreen(chat, { readable: true });
  let disposeWorkbench!: () => void;
  const workbench = chatScreen({
    resolveWebviewView(view: any) {
      host.overrides['vscode.window.createWebviewPanel'] = () => ({
        visible: true, viewColumn: 1, webview: view.webview, onDidChangeViewState: view.onDidChangeVisibility,
        onDidDispose: (listener: () => void) => { disposeWorkbench = listener; return { dispose() {} }; },
        reveal() {},
      });
      try { chat.openWorkbench(false); }
      finally { delete host.overrides['vscode.window.createWebviewPanel']; }
    },
  }, { readable: true });
  workbench.page().body.classList.add('container-workbench');
  const teamView = {
    visible: true,
    webview: { cspSource: 'test:', html: '', onDidReceiveMessage: () => ({ dispose() {} }) },
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
  };
  (host.views.get(TeamViewProvider.viewType) as TeamViewProvider).resolveWebviewView(teamView as never, {} as never, {} as never);
  const release: Array<() => void> = [];
  const pump = async () => { await sidebar.pump(); await workbench.pump(); };
  const findAction = (surface: typeof sidebar, label: string) =>
    descendants(surface.page().elements.get('transcript')).find(node => node.type === 'button' && node.textContent === label);
  const waiting = 'Waiting for a slot: 5 of 5 agents are running (setting UnodeAi › Max Concurrent Agents)';
  const firstInQueue = `${waiting}.`;
  const secondInQueue = `${waiting}, and 1 other agent is queued ahead of this one.`;
  const allBusy = 'All running agents are busy. Stop an agent to free a slot, or raise the limit.';
  const idleGuidance = 'Stop one of them to free a slot, or raise the limit. Queued agents start in order when a slot opens.';
  const [firstQueued, secondQueued] = agents.slice(5);
  const modelRequests = (model: string) => requests.filter(request => request.model === model);
  const surfaces = [sidebar, workbench];
  const expectNotice = async (headline: string, guidance: string) => {
    const notice = `${headline} ${guidance}`;
    await pumpWhile(() => surfaces.some(surface => !surface.transcript().includes(notice)), pump, {
      detail: () => `Expected ${notice}\nSidebar: ${sidebar.transcript()}\nWorkbench: ${workbench.transcript()}`,
    });
    for (const surface of surfaces) {
      expect(surface.transcript().split(waiting)).toHaveLength(2);
      expect(surface.transcript()).toContain(notice);
    }
  };
  try {
    for (const member of agents.slice(0, 5)) {
      const held = new Promise<void>(resolve => release.push(resolve));
      scripts.set(member.model, async () => { await held; return { text: 'Occupying turn finished.' }; });
      await sidebar.select(member.id);
      await sidebar.send(`Hold ${member.name}`);
    }
    await pumpWhile(() => agents.slice(0, 5).some(member => modelRequests(member.model).length === 0), pump);
    scripts.set(firstQueued.model, () => ({ text: 'Sixth turn finished.' }));
    scripts.set(secondQueued.model, () => ({ text: 'Seventh turn finished.' }));
    await sidebar.select(firstQueued.id);
    await sidebar.send('Run the sixth agent');
    await expectNotice(firstInQueue, allBusy);
    for (const surface of surfaces) expect(findAction(surface, 'Stop Dev 1')).toBeUndefined();
    expect(host.infos).toContain(`Dev 6: ${firstInQueue} ${allBusy}`);
    expect(teamView.webview.html).toMatch(/class="session-item status-queued [^"]*" data-agent-id="dev-6"/);
    const roster = workbench.page().elements.get('agent');
    expect(children(roster).find(option => option.value === 'dev-6')?.textContent).toMatch(/ · Queued$/);

    const setting = findAction(workbench, 'Open setting');
    expect(setting).toBeDefined();
    workbench.page().dispatchElementEvent(setting!, 'click');
    await pumpWhile(() => openSetting.mock.calls.length === 0, pump);
    expect(openSetting).toHaveBeenCalledWith('@id:unode.maxConcurrentAgents');
    expect(modelRequests(firstQueued.model)).toHaveLength(0);

    release[0]();
    await pumpWhile(() => !findAction(workbench, 'Stop Dev 1'), pump);
    await expectNotice(firstInQueue, `Idle now: Dev 1. ${idleGuidance}`);
    expect(modelRequests(firstQueued.model)).toHaveLength(0);

    await sidebar.select(secondQueued.id);
    await sidebar.send('Run the seventh agent');
    await expectNotice(secondInQueue, `Idle now: Dev 1. ${idleGuidance}`);
    expect(host.infos).toContain(`Dev 7: ${secondInQueue} Idle now: Dev 1. ${idleGuidance}`);

    release[1]();
    await pumpWhile(() => !findAction(workbench, 'Stop Dev 2'), pump);
    await expectNotice(secondInQueue, `Idle now: Dev 1, Dev 2. ${idleGuidance}`);
    expect(findAction(sidebar, 'Stop Dev 1')).toBeDefined();
    expect(findAction(sidebar, 'Stop Dev 2')).toBeDefined();
    expect(findAction(sidebar, 'Stop Dev 3')).toBeUndefined();

    const staleStop = findAction(workbench, 'Stop Dev 1')!;
    const heldAgain = new Promise<void>(resolve => release.push(resolve));
    scripts.set(agents[0].model, async () => { await heldAgain; return { text: 'Second occupying turn finished.' }; });
    await sidebar.select(agents[0].id);
    await sidebar.send('Hold Dev 1 again');
    await pumpWhile(() => modelRequests(agents[0].model).length < 2, pump);
    await sidebar.select(secondQueued.id);
    await expectNotice(secondInQueue, `Idle now: Dev 2. ${idleGuidance}`);
    workbench.page().dispatchElementEvent(staleStop, 'click');
    await pumpWhile(() => surfaces.some(surface => !surface.transcript().includes('Dev 1 is busy now.')), pump);
    expect(stopAgent).not.toHaveBeenCalled();
    await expectNotice(secondInQueue, `Idle now: Dev 2. ${idleGuidance}`);
    for (const surface of surfaces) {
      expect(surface.transcript()).toContain('Dev 1 is busy now.');
      expect(findAction(surface, 'Stop Dev 1')).toBeUndefined();
    }
    expect(modelRequests(firstQueued.model)).toHaveLength(0);
    expect(modelRequests(secondQueued.model)).toHaveLength(0);

    workbench.page().dispatchElementEvent(findAction(workbench, 'Stop Dev 2')!, 'click');
    await pumpWhile(() => modelRequests(firstQueued.model).length === 0 || !findAction(workbench, 'Stop Dev 6'), pump);
    expect(stopAgent.mock.calls).toEqual([[agents[1].id]]);
    await expectNotice(firstInQueue, `Idle now: Dev 6. ${idleGuidance}`);
    expect(modelRequests(firstQueued.model)).toHaveLength(1);
    expect(modelRequests(secondQueued.model)).toHaveLength(0);
    expect(teamView.webview.html).not.toMatch(/class="session-item status-queued [^"]*" data-agent-id="dev-6"/);
    expect(children(roster).find(option => option.value === 'dev-6')?.textContent).not.toContain('Queued');

    workbench.page().dispatchElementEvent(findAction(workbench, 'Stop Dev 6')!, 'click');
    await pumpWhile(() => !sidebar.transcript().includes('Seventh turn finished.'), pump);
    expect(modelRequests(secondQueued.model)).toHaveLength(1);
    for (const surface of surfaces) expect(surface.transcript()).not.toContain(waiting);
  } finally {
    release.forEach(done => done());
    disposeWorkbench();
  }
});
