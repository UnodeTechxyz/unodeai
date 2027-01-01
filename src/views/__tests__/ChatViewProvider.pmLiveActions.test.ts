import { describe, expect, it, vi } from 'vitest';

const vscode = vi.hoisted(() => ({
  showQuickPick: vi.fn(),
  executeCommand: vi.fn(async () => undefined),
}));
vi.mock('vscode', () => ({
  window: { showQuickPick: vscode.showQuickPick },
  commands: { executeCommand: vscode.executeCommand },
}));

import { ChatViewProvider } from '../ChatViewProvider';
import { pmLiveStrip, type PmLiveStrip } from '../../session/PmLiveStrip';
import { legacyTaskContract } from '../../backend/TaskContract';
import { MessageBus } from '../../bus/MessageBus';
import { connectPmLive } from '../../host/pmLiveView';
import { RunLedger } from '../../observability/RunLedger';
import { SessionManager } from '../../session/SessionManager';
import type { AgentConfig } from '../../types';
import { bootWebviewScript, type WebviewBootResult, type WebviewElement } from './support/webviewBoot';

/*
 * v0.9.102 (the Owner, 2026-11-13: every leftover item can be resolved; design §8): the host's side of the PM strip's
 * buttons. Review Delivered Work runs the existing command; Show all lists every open reminder of the selected PM, and
 * the one chosen goes into the message box. Nothing is sent and no turn starts.
 */
function provider(pmTaskAction?: (id: string, ref: string) => Promise<void>) {
  const sent: unknown[] = [];
  const chat = new ChatViewProvider({} as never, {
    pmTaskAction,
    listAgents: () => [{ id: 'pm', name: 'Project Manager', role: 'Project Manager', backend: 'openai' }],
    send: (...args: unknown[]) => { sent.push(args); }, interject() {}, interrupt() {}, onReply: () => () => undefined,
    state: { get: () => undefined, update: async () => {} },
    getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval() {},
  } as never);
  chat.selectAgent('pm');
  return { chat, sent };
}

function hostView() {
  let listener: (message: unknown) => void;
  let page: WebviewBootResult;
  const view = {
    visible: true, active: true, viewColumn: 1,
    onDidDispose: () => ({ dispose() {} }),
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidChangeVisibility: () => ({ dispose() {} }),
    webview: {
      cspSource: 'test:', html: '', options: {},
      onDidReceiveMessage: (receive: typeof listener) => { listener = receive; },
      postMessage: async (message: unknown) => {
        for (const receive of page?.listeners.message ?? []) receive({ data: message });
        return true;
      },
    },
  };
  const descendants = (node?: WebviewElement): WebviewElement[] =>
    node ? [node, ...(node.children as WebviewElement[] ?? []).flatMap(descendants)] : [];
  const button = (label: string, task: string, region = 'pmLiveLines') => descendants(page.elements.get(region))
    .find((node) => node.textContent === label && String(node.getAttribute && (node.getAttribute as Function)('aria-label')).includes(task));
  return {
    view, button,
    rows: () => (page.elements.get('pmLiveLines')?.children as WebviewElement[] | undefined) ?? [],
    boot: () => { page = bootWebviewScript(view.webview.html); },
    draft: () => page.elements.get('input')!,
    click: (element: WebviewElement) => {
      const start = page.postedMessages.length;
      page.dispatchElementEvent(element, 'click');
      return page.postedMessages.slice(start);
    },
    send: (message: unknown) => listener(message),
  };
}

const STRIP: PmLiveStrip = { lines: [
  { kind: 'reminder', text: 'Reminder: one.', prompt: 'Please look at one.' },
  { kind: 'reminder', text: 'Reminder: two.', prompt: 'Please look at two.' },
  { kind: 'more', text: '1 more task needs a decision.', prompt: 'Please look at these 3 tasks and settle each one:', items: [
    { label: 'Dev\'s task "One"', detail: 'finished 2026-11-10 08:28: its saved result text is not available in this window', prompt: 'Please look at one.' },
    { label: 'Dev\'s task "Two"', detail: 'interrupted 2026-11-11 09:00: it was interrupted when its window closed or reloaded', prompt: 'Please look at two.' },
    { label: 'Dev\'s task "Three"', detail: 'UnodeAi cannot tell which decision applies to it', prompt: 'Please look at three.' },
  ] },
] };

describe('the PM strip buttons the host answers', () => {
  it.each(['sidebar', 'workbench'] as const)(
    '%s sends only a reference, preserves both drafts, and closes only its selected task in both views',
    async (source) => {
      const bus = new MessageBus();
      const ledger = new RunLedger();
      const persist = vi.fn(async () => undefined);
      const sessions = new SessionManager(2, bus, {
        createBackend: () => { throw new Error('A model turn was started'); },
        resolveEnv: async () => ({}),
        coordinatorTaskStatus: (id, keep) => ledger.inspectTaskStatusWhere(id, keep),
        coordinatorStripFacts: (id, handles) => ledger.pmStripFactsOf(id, handles),
        closeOfflinePmTask: (target, kind) => ledger.closeOfflinePmTask(target, kind, persist),
      });
      sessions.create({ id: 'pm', role: 'pm', name: 'PM' } as AgentConfig);
      for (const [handle, instruction] of [['selected-handle', 'Selected task'], ['other-handle', 'Other task']]) {
        ledger.recordPmPendingTask({ coordinatorId: 'pm', handle, agentId: 'dev', instruction,
          stage: 'queued', contract: legacyTaskContract(instruction, 'pm') });
      }
      const now = new Date().toISOString();
      ledger.recordDelegationInterrupted({ coordinatorId: 'pm', agentId: 'dev', handle: 'other-handle',
        reason: 'host-stopped', lastObservedAt: now, detectedAt: now,
        notStarted: { requestedAgent: 'dev', instruction: 'Other task', queuedAt: now } });
      const { chat, sent } = provider(async (id, ref) => { await live.act(id, ref); });
      const sidebar = hostView(), workbench = hostView();
      chat.resolveWebviewView(sidebar.view as never, undefined as never, undefined as never);
      chat.restoreWorkbench(workbench.view as never);
      sidebar.boot();
      workbench.boot();
      const live = connectPmLive({
        sessionManager: sessions, runLedger: ledger, taskLedger: ledger,
        accessTable: { waitingNeedsOf: () => [], onChange: () => () => undefined },
        publish: (strips) => chat.setPmLive(strips),
      });
      const page = source === 'sidebar' ? sidebar : workbench;
      try {
        await vi.waitFor(() => {
          expect(sidebar.button('Cancel', 'Selected task')).toBeDefined();
          expect(workbench.button('Cancel', 'Selected task')).toBeDefined();
        });
        sidebar.draft().value = 'Sidebar draft';
        workbench.draft().value = 'Workbench draft';
        const button = page.button('Cancel', 'Selected task')!;
        const [message] = page.click(button);
        expect(message).toEqual({ command: 'pmTaskAction', ref: expect.any(String) });
        expect(JSON.stringify(message)).not.toContain('selected-handle');
        const otherPage = source === 'sidebar' ? workbench : sidebar;
        otherPage.send({ ...message as object, handle: 'other-handle' });
        expect(ledger.pmTaskClosure('pm', 'selected-handle')).toBeUndefined();
        page.send(message);
        otherPage.send(message);
        await vi.waitFor(() => {
          expect(sidebar.button('Close follow-up', 'Selected task')).toBeDefined();
          expect(workbench.button('Close follow-up', 'Selected task')).toBeDefined();
        });
        for (const view of [sidebar, workbench]) {
          const selected = view.rows().filter((row) => String((row.children as WebviewElement[])[0].textContent).includes('Selected task'));
          expect(selected).toHaveLength(1);
          expect((selected[0].children as WebviewElement[])[0].textContent).toContain('Stop is unverified.');
        }
        expect(persist).toHaveBeenCalledTimes(2);
        expect(ledger.pmTaskClosure('pm', 'selected-handle')).toMatchObject({ state: 'unconfirmed', followUpClosed: false });
        page.send(page.click(page.button('Close follow-up', 'Selected task')!)[0]);
        await vi.waitFor(() => {
          expect(sidebar.button('Close follow-up', 'Selected task')).toBeUndefined();
          expect(workbench.button('Close follow-up', 'Selected task')).toBeUndefined();
        });
        for (const view of [sidebar, workbench]) {
          const group = view.rows().find(row => row.dataset?.kind === 'reminder-group');
          const details = (group?.children as WebviewElement[] | undefined)?.find(child => child.textContent === 'Show details');
          expect(details).toBeDefined();
          view.click(details!);
        }
        expect(sidebar.button('Cancel', 'Other task')).toBeDefined();
        expect(workbench.button('Cancel', 'Other task')).toBeDefined();
        expect(sidebar.draft().value).toBe('Sidebar draft');
        expect(workbench.draft().value).toBe('Workbench draft');
        expect(sent).toEqual([]);
        const reload = new RunLedger(ledger.snapshot());
        expect(reload.pmTaskClosure('pm', 'selected-handle')).toMatchObject({ state: 'confirmed', stop: 'unconfirmed', followUpClosed: true });
        expect(reload.pmTaskClosure('pm', 'other-handle')).toBeUndefined();
      } finally {
        live.dispose();
        chat.dispose();
        sessions.dispose();
        bus.dispose();
      }
    },
  );

  it('Review Delivered Work runs the existing command', () => {
    const { chat } = provider();
    (chat as any).onMessage({ command: 'pmLiveReview' });
    expect(vscode.executeCommand).toHaveBeenCalledWith('unode.reviewRun');
  });

  it('moves Cancel beside Ask the PM on the existing quiet row once the activity threshold is reached', async () => {
    const { chat } = provider(async () => undefined);
    const workbench = hostView();
    chat.restoreWorkbench(workbench.view as never);
    workbench.boot();
    const publish = (lastActivityAt: number) => {
      const strip = pmLiveStrip({ held: false, repliedAt: '', queued: new Set(), starting: 0, waitingForAccess: [],
        tasks: [{ handle: 'task-handle', requestedAgent: 'Dev', lifecycle: 'active', recordedState: 'active' }],
        activity: new Map([['task-handle', { startedHere: true, phase: 'provider-wait', lastActivityAt: new Date(lastActivityAt).toISOString() }]]),
        taskActions: new Map([['task-handle', { ref: 'task-ref', label: 'Cancel' }]]),
      });
      chat.setPmLive(new Map([['pm', strip!]]));
    };
    publish(Date.now());
    await vi.waitFor(() => expect(workbench.button('Cancel', "Dev's task")).toBeDefined());
    expect(workbench.button('Cancel', "Dev's task", 'pmLiveQuiet')).toBeUndefined();
    publish(Date.now() - 3 * 60_000);
    await vi.waitFor(() => expect(workbench.button('Cancel', "Dev's task", 'pmLiveQuiet')).toBeDefined());
    expect(workbench.rows()).toHaveLength(2);
    expect(workbench.button('Cancel', "Dev's task")).toBeUndefined();
    expect(workbench.button('Ask the PM', '', 'pmLiveQuiet')).toBeDefined();
    const cancel = workbench.button('Cancel', "Dev's task", 'pmLiveQuiet');
    expect(cancel).toBeDefined();
    expect(workbench.click(cancel!)).toEqual([{ command: 'pmTaskAction', ref: 'task-ref' }]);
    chat.dispose();
  });

  it('Show all offers individual actions for a grouped row', async () => {
    const act = vi.fn(async () => undefined);
    const { chat, sent } = provider(act);
    const workbench = hostView();
    chat.restoreWorkbench(workbench.view as never);
    workbench.boot();
    const strip = pmLiveStrip({ held: false, repliedAt: '', queued: new Set(), starting: 0, waitingForAccess: [],
      tasks: [
        { handle: 'first', requestedAgent: 'First', lifecycle: 'settled', recordedState: 'settled' },
        { handle: 'second', requestedAgent: 'Second', lifecycle: 'settled', recordedState: 'settled' },
      ],
      taskActions: new Map([
        ['first', { ref: 'first-action', label: 'Cancel' }],
        ['second', { ref: 'second-action', label: 'Cancel' }],
      ]),
    });
    chat.setPmLive(new Map([['pm', strip!]]));
    await vi.waitFor(() => expect(workbench.rows()).toHaveLength(1));
    expect((workbench.rows()[0].children as WebviewElement[]).map((node) => node.textContent))
      .toEqual(['First and Second finished, but the PM has not reported on them.', 'Continue', 'Show all', 'Dismiss', '⧉']);
    vscode.showQuickPick.mockImplementationOnce(async (
      items: Array<{ label: string; description: string }>,
    ) => items.find((item) => item.label === "Second's task" && item.description === 'Cancel'));
    workbench.send(workbench.click(workbench.button('Show all', '')!)[0]);
    await vi.waitFor(() => expect(act).toHaveBeenCalledExactlyOnceWith('pm', 'second-action'));
    expect(sent).toEqual([]);
    chat.dispose();
  });

  it('Show all lists each reminder with its own Ask the PM; the chosen message goes into the box, and nothing is sent', async () => {
    const { chat, sent } = provider();
    chat.setPmLive(new Map([['pm', STRIP]]));
    vscode.showQuickPick.mockImplementationOnce(async (items: Array<{ prompt: string }>) => items[2]);
    (chat as any).onMessage({ command: 'pmLiveShowAll' });
    await vi.waitFor(() => expect((chat as any).currentState().composerInsertion).toBeDefined());
    const [items] = vscode.showQuickPick.mock.calls.at(-1)!;
    expect((items as Array<{ label: string; description: string }>).map((item) => [item.label, item.description])).toEqual([
      ['Dev\'s task "One"', 'Ask the PM'], ['Dev\'s task "Two"', 'Ask the PM'], ['Dev\'s task "Three"', 'Ask the PM'],
    ]);
    expect((chat as any).currentState().composerInsertion).toMatchObject({ agentId: 'pm', text: 'Please look at three.' });
    expect(sent).toEqual([]);
  });

  // v0.9.103 (slice 3 §3): an update is listed for reading only. Choosing it puts nothing in the message box.
  it('Show all lists an update without Ask the PM, and choosing it inserts nothing; a reminder beside it still does', async () => {
    const { chat, sent } = provider();
    const mixed: PmLiveStrip = { lines: [
      STRIP.lines[0], STRIP.lines[1],
      { kind: 'more', text: '1 more reminder and 1 update.', prompt: 'Please look at these 3 tasks and settle each one:', items: [
        ...(STRIP.lines[2] as Extract<PmLiveStrip['lines'][number], { kind: 'more' }>).items,
        { label: 'Dev\'s task "Four"', detail: 'Dev and the PM have exchanged 3 questions on this task' },
      ] },
    ] };
    chat.setPmLive(new Map([['pm', mixed]]));
    vscode.showQuickPick.mockImplementationOnce(async (items: Array<{ prompt?: string }>) => items[3]);
    (chat as any).onMessage({ command: 'pmLiveShowAll' });
    await vi.waitFor(() => expect(vscode.showQuickPick).toHaveBeenCalled());
    await Promise.resolve();
    const [items, options] = vscode.showQuickPick.mock.calls.at(-1)!;
    expect((items as Array<{ label: string; description: string }>).map((item) => item.description))
      .toEqual(['Ask the PM', 'Ask the PM', 'Ask the PM', 'Update']);
    expect((options as { title: string }).title).toBe('Open reminders and updates');
    expect((chat as any).currentState().composerInsertion).toBeUndefined();
    vscode.showQuickPick.mockImplementationOnce(async (items: Array<{ prompt?: string }>) => items[0]);
    (chat as any).onMessage({ command: 'pmLiveShowAll' });
    await vi.waitFor(() => expect((chat as any).currentState().composerInsertion).toBeDefined());
    expect((chat as any).currentState().composerInsertion).toMatchObject({ text: 'Please look at one.' });
    expect(sent).toEqual([]);
  });

  it('Show all with nothing chosen changes nothing; with no overflow line it shows nothing', async () => {
    const { chat } = provider();
    chat.setPmLive(new Map([['pm', STRIP]]));
    vscode.showQuickPick.mockImplementationOnce(async () => undefined);
    (chat as any).onMessage({ command: 'pmLiveShowAll' });
    await vi.waitFor(() => expect(vscode.showQuickPick).toHaveBeenCalled());
    await Promise.resolve();
    expect((chat as any).currentState().composerInsertion).toBeUndefined();
    vscode.showQuickPick.mockClear();
    chat.setPmLive(new Map([['pm', { lines: STRIP.lines.slice(0, 2) }]]));
    (chat as any).onMessage({ command: 'pmLiveShowAll' });
    await Promise.resolve();
    expect(vscode.showQuickPick).not.toHaveBeenCalled();
  });
});
