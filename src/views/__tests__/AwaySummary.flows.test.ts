import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageBus } from '../../bus/MessageBus';
import { AwayProjectSource } from '../../host/AwayProjectSource';
import { requestCloseoutRecordId, type RequestCloseoutRecordV1 } from '../../observability/RequestCloseout';
import { RunLedger } from '../../observability/RunLedger';
import { readExpiredApprovals, retainExpiredApproval } from '../../state/ExpiredApprovalReceipts';
import type { KeyedWorkspaceMemento } from '../../state/RootScopedWorkspaceState';
import { AwaySummaryHost } from '../AwaySummaryHost';
import { ChatViewProvider, type ChatReply, type ChatViewDeps } from '../ChatViewProvider';
import { MessageLogProvider } from '../MessageLogProvider';
import { ApprovalDecisionBroker } from '../approvals';
import { bootWebviewScript, type WebviewElement } from './support/webviewBoot';

vi.mock('vscode', () => ({}));

const at = (minute: number) => new Date(Date.UTC(2026, 11, 26, 23, minute));
const tick = (minute: number) => vi.setSystemTime(at(minute));
const disposable = () => ({ dispose() {} });

function harness(beforeSave?: (key: string, value: unknown) => void | Promise<void>,
  onSaveError = () => { throw new Error('Could not persist receipt'); }) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  tick(0);
  const saved = new Map<string, unknown>();
  const state = { get: <T>(key: string) => saved.get(key) as T, keys: () => [...saved.keys()],
    update: async (key: string, value: unknown) => {
      if (beforeSave) await beforeSave(key, value);
      if (value === undefined) saved.delete(key); else saved.set(key, value);
    } } as KeyedWorkspaceMemento;
  const facts = new AwayProjectSource(state, () => { throw new Error('Could not persist observation'); });
  const host = new AwaySummaryHost(state, onSaveError, undefined,
    ids => ids.forEach(id => facts.retireExpired(id)));
  const broker = new ApprovalDecisionBroker();
  broker.subscribe({ onEvent: event => {
    facts.approval(event, 'req');
    if (event.type === 'expired') void retainExpiredApproval(state, event, 'req');
  } });
  const ledger = new RunLedger();
  ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'baseline', requestedAgent: 'dev', agentId: 'dev',
    instruction: 'Finish the report', originCorrelationId: 'req', dispatchedAt: at(0).toISOString() });
  const repeat = vi.fn();
  let receiveReply: ((reply: ChatReply) => void) | undefined;
  const closeouts: RequestCloseoutRecordV1[] = [];
  let project = 'project-A';
  let focused = true;
  let windowFocused = true;
  const read = vi.fn((agentId: string) => facts.read(agentId, { projectId: project, runs: ledger.snapshot(), closeouts }, new Date().toISOString()));
  const send = vi.fn();
  const interject = vi.fn<(agentId: string, text: string, entry: { messageId: string }) => void>();
  const members = [{ id: 'pm', name: 'Project Manager', role: 'Project Manager' }, { id: 'dev', name: 'Developer', role: 'Developer' }];
  const deps = {
    listAgents: () => members,
    send, interject, interrupt: vi.fn(), onReply: (listener: (reply: ChatReply) => void) => {
      receiveReply = listener;
      return () => {};
    }, state,
    getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval: vi.fn(), approvalBroker: broker,
    away: { host, pmId: () => 'pm', projectId: () => project, windowFocused: () => windowFocused, name: (id: string) => id,
      read, repeat, dismissExpired: (id: string) => facts.retireExpired(id), inspect: vi.fn(),
      canContinue: (_agentId, runId) => ledger.get(runId)?.delegations.some(task => task.handle === 'reply') ?? false },
  } as ChatViewDeps;
  const chat = new ChatViewProvider({} as never, deps);
  chat.selectAgent('pm');
  let receiver = (message: unknown): unknown => message;
  const outbound: Array<{ command: string; card?: unknown }> = [];
  const webview = { html: '', cspSource: 'test:', options: {},
    postMessage: (message: typeof outbound[number]) => { outbound.push(message); return Promise.resolve(true); },
    onDidReceiveMessage: (fn: typeof receiver) => { receiver = fn; return disposable(); } };
  let visibilityChanged = () => {};
  let disposed = () => {};
  const createView = () => ({ visible: true, webview, onDidChangeVisibility: (listener: () => void) => {
    visibilityChanged = listener;
    return disposable();
  }, onDidDispose: (listener: () => void) => {
    disposed = listener;
    return disposable();
  } });
  let view = createView();
  let page: ReturnType<typeof bootWebviewScript>;
  // Both sides speak through the real provider and its generated webview script.
  let sent = 0;
  let received = 0;
  function replacePage() {
    received = outbound.length;
    view = createView();
    chat.resolveWebviewView(view as never);
    page = bootWebviewScript(webview.html, { mutations: true, liveRows: true, focusModel: { hasFocus: () => focused } });
    sent = 0;
  }
  function setVisible(visible: boolean, notify = true) {
    view.visible = visible;
    if (notify) visibilityChanged();
  }
  function disposePage() {
    Object.defineProperty(view, 'visible', { get: () => { throw new Error('The view is disposed'); } });
    disposed();
  }
  replacePage();
  async function pump(holdApplied?: (message: unknown) => void) {
    for (let pass = 0; pass < 20; pass++) {
      const quiet = sent === page.postedMessages.length && received === outbound.length;
      while (sent < page.postedMessages.length) {
        const message = page.postedMessages[sent++];
        if (holdApplied && (message as { command?: string }).command === 'awayApplied') holdApplied(message);
        else await receiver(message);
      }
      while (received < outbound.length) {
        for (const listener of page.listeners.message ?? []) listener({ data: outbound[received] });
        received++;
      }
      if (quiet) return;
    }
    throw new Error('Chat did not finish exchanging projections');
  }
  function blur(wholeWindow = true) {
    focused = false;
    windowFocused = !wholeWindow;
    if (wholeWindow) chat.awayWindowBlurred();
    for (const listener of page.listeners.blur ?? []) listener({});
  }
  function focus(clickFirst = false) {
    focused = true;
    windowFocused = true;
    if (clickFirst) for (const listener of page.listeners.pointerdown ?? []) listener({ isTrusted: true });
    for (const listener of page.listeners.focus ?? []) listener({});
  }
  function refused(handle: string, requestedAgent?: string) {
    if (requestedAgent === undefined) {
      requestedAgent = `member-${members.length}`;
      members.push({ id: requestedAgent, name: handle, role: 'Developer' });
    }
    ledger.recordRefusedDispatch({ coordinatorId: 'pm', handle, requestedAgent,
      originCorrelationId: 'req', reason: 'No executor available', taskState: 'not-started', recordedAt: new Date().toISOString() });
  }
  const card = () => page.elements.get('awaySummaryCard');
  const open = (name = 'Developer', timeoutMs?: number) => broker.open({ kind: 'command', agentName: name,
    agentId: 'dev', sessionId: 'dev', command: 'echo safe fixture' }, { timeoutMs });
  function reply(agentId = 'pm', requestId = 'request-about-version') {
    const terminalTurnId = agentId === 'pm' ? 'pm-version-turn' : `dev-${requestId}`;
    closeouts.push({ schemaVersion: 1, revision: 1, recordId: requestCloseoutRecordId(requestId, terminalTurnId),
      requestId, rootAgentId: agentId, originTurnId: terminalTurnId, terminalTurnId, recordedAt: new Date().toISOString(),
      terminal: { kind: 'answered' }, coverage: { events: 'complete', limited: [] }, usageUnitIds: [],
      observations: { changes: { coverage: 'complete', files: [], omitted: 0, droppedPaths: 0 },
        checks: { coverage: 'complete', passed: 0, failed: 0, refused: 0 }, approvals: { coverage: 'complete', decisions: [] },
        context: { coverage: 'complete', sources: 0, estimatedTextTokens: 0 },
        routes: { coverage: 'complete', agents: [{ agentId: 'pm' }], omitted: 0 }, reasoning: { visibleItems: 0 } } });
    const epoch = send.mock.calls.findLast(call => call[0] === agentId)?.[4];
    receiveReply?.({ from: agentId, fromName: agentId, text: 'Tell me which version to keep.', isError: false, turnId: terminalTurnId, requestId, epoch });
  }
  return { host, state, facts, broker, chat, ledger, get page() { return page; }, receiver: (message: unknown) => receiver(message), repeat,
    outbound, reply, read, card, open, refused, focus, blur, pump, disposePage, replacePage, setVisible, interject,
    setProject: (id: string) => { project = id; } };
}

type Node = WebviewElement & { children?: Node[]; textContent?: string; hidden?: boolean; onclick?: () => void };
function all(node: Node | undefined): Node[] { return node ? [node, ...(node.children ?? []).flatMap(all)] : []; }
const text = (node: Node | undefined) => all(node).map(child => child.textContent).filter(Boolean).join(' ');

afterEach(() => vi.useRealTimers());

describe('Away summary in Project Manager Chat', () => {
  it('shows and saves a later accepted reply under Finished with Not checked', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(1);
    h.ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'reply', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Explain the delivery plan', originCorrelationId: 'reply-request', dispatchedAt: at(1).toISOString() });
    tick(2);
    const result = h.ledger.resultIdentity('pm', 'reply')!;
    h.ledger.recordDelegationEvidence({ handle: 'reply', agentId: 'dev', outcome: 'no-evidence', evidence: {
      outcome: 'no-evidence', completionState: 'complete', changedFiles: [], hadToolActions: false,
      verification: { ran: false, passed: false }, unrecordedWrites: false,
    } });
    h.ledger.recordResultSettlement(result, 'ready');
    h.ledger.recordDeliveryDelivered('reply', 'blocking-tool', at(2).toISOString(), result);
    tick(3);
    h.focus();
    await h.pump();
    await h.host.flush();
    expect(text(h.card())).toContain('Required work not confirmed');
    expect(text(h.card())).toContain('Continue');

    h.blur();
    tick(4);
    h.ledger.recordDisposition({ handle: 'reply', agentId: 'dev', outcome: 'no-evidence',
      disposition: 'accepted', recordedAt: at(4).toISOString() });
    tick(5);
    h.focus();
    await h.pump();
    await h.host.flush();
    const receipts = new AwaySummaryHost(h.state, vi.fn()).recent();
    expect(receipts).toHaveLength(2);
    const [receipt, previous] = receipts;
    expect(previous.summary.unfinished).toContainEqual(expect.objectContaining({ sourceId: 'reply' }));
    expect(receipt?.summary.finished).toMatchObject([{ sourceId: 'reply', check: 'not-checked' }]);
    expect(receipt?.summary.unfinished.map(row => row.sourceId)).not.toContain('reply');
    expect(text(h.card())).toMatch(/Finished \(1\).*Explain the delivery plan.*Not checked/);
    expect(text(h.card())).not.toContain('Required work not confirmed');
    expect(text(h.card())).not.toContain('Continue');
  });

  it('shows the roster name for a refusal with only a member id', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(12);
    h.refused('start-refused', 'dev');
    h.refused('unknown-member', '81381427-7cee-458d-9000-7dbf80452e94');
    tick(20);
    h.focus();
    await h.pump();
    await h.host.flush();
    expect(h.host.recent()[0]?.summary.unfinished.filter(row => row.reason === 'not-started')).toMatchObject([
      { sourceId: 'start-refused', title: 'Developer', reason: 'not-started' },
      { sourceId: 'unknown-member', title: 'Delegated work', reason: 'not-started' },
    ]);
  });

  it('shows a hidden outcome once, saves it on focused paint, and leaves short quiet switches alone', async () => {
    const h = harness();
    await h.pump();
    expect(h.outbound.filter(item => item.command === 'awaySummary' && item.card)).toEqual([]);
    h.blur();
    tick(5);
    h.focus();
    await h.pump();
    expect(h.host.recent()).toEqual([]);
    h.blur();
    tick(12);
    h.refused('Review work');
    h.chat.refresh();
    await h.pump();
    expect(h.host.recent()).toEqual([]);
    tick(20);
    h.focus();
    await h.pump();
    expect(text(h.card())).toContain('While you were away');
    expect(text(h.card())).toContain('Review work');
    expect(text(h.card())).toContain('Did not start');
    await h.host.flush();
    expect(h.host.recent()).toHaveLength(1);
    const reloaded = new AwaySummaryHost(h.state, vi.fn());
    expect(reloaded.recent()).toEqual(h.host.recent());
    h.blur();
    tick(22);
    h.focus();
    await h.pump();
    expect(text(h.card())).toContain('Review work');
    expect(h.host.recent()).toHaveLength(1);
    const close = all(h.card()).find(node => node.textContent === 'Close summary');
    expect(close).toBeDefined();
    h.page.dispatchElementEvent(close!, 'click');
    await h.pump();
    expect(h.card()?.hidden).toBe(true);
    expect(h.host.recent()).toHaveLength(1);
  });

  it('does not start an absence during ordinary PM chat or while the same chat is visible beside the editor', async () => {
    const h = harness();
    await h.pump();
    h.blur(false);
    tick(10);
    h.refused('Seen while the editor had focus');
    h.chat.refresh();
    await h.pump();
    h.focus();
    await h.pump();
    expect(text(h.card())).not.toContain('While you were away');
    for (let repaint = 0; repaint < 10; repaint++) h.chat.refresh();
    await h.pump();
    expect(h.read).not.toHaveBeenCalled();
    h.blur();
    tick(11);
    h.focus();
    await h.pump();
    expect(h.card()?.hidden).toBe(true);
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it('keeps a missed outcome while excluding the replies painted in another member’s chat', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(3);
    h.refused('Missed assignment');
    h.chat.selectAgent('dev');
    h.focus();
    await h.pump();
    tick(5);
    expect(h.chat.admitFirstUseTask('dev', 'Question answered in Developer chat', 'dev-request')).toBe(true);
    h.reply('dev', 'dev-request');
    await h.pump();
    expect(text(h.page.elements.get('transcript'))).toContain('Tell me which version to keep.');
    tick(600);
    h.focus(true);
    await h.pump();
    tick(601);
    h.refused('Latest unseen assignment');
    h.chat.selectAgent('pm');
    await h.pump();
    expect(text(h.card())).toContain('Missed assignment');
    expect(text(h.card())).toContain('Latest unseen assignment');
    expect(text(h.card())).not.toContain('Replies delivered');
    expect(h.host.recent()[0]?.summary.answered).toBeUndefined();
    expect(h.read).toHaveBeenCalledTimes(1);
    h.chat.refresh();
    await h.pump();
    expect(h.read).toHaveBeenCalledTimes(1);
  });

  it('starts at departure despite a return click and titles a plain answer from the admitted request', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(2);
    h.refused('Before the last interaction');
    tick(4);
    expect(h.chat.admitFirstUseTask('pm', 'Which version should I keep?\nWith more details.', 'request-about-version')).toBe(true);
    h.reply();
    tick(5);
    h.focus(true);
    await h.pump();
    await h.host.flush();
    expect(h.host.recent()[0]?.summary.period.from).toBe(at(0).toISOString());
    expect(text(h.card())).toContain('Replies delivered');
    const answer = all(h.card()).find(node => node.textContent === 'Which version should I keep?');
    expect(answer).toBeDefined();
    expect(text(answer)).not.toContain('Not checked');
    expect(h.host.recent()[0]?.summary.unfinished.map(row => row.title)).toEqual(['Finish the report', 'Before the last interaction']);
  });

  it('titles a queued message from its own request after the PM answers', async () => {
    const h = harness();
    await h.pump();
    const send = (requestId: string, text: string) => h.receiver({ command: 'send', agentId: 'pm', mode: 'act',
      attachments: [], requestId, text });
    await send('first', 'Review the plan.');
    const title = 'Review the waiting notes.';
    await send('second', title);
    expect(h.interject).toHaveBeenCalledOnce();
    h.blur();
    tick(1);
    const [, , { messageId }] = h.interject.mock.calls[0];
    h.chat.bindQueuedRequest('pm', messageId, 'queued-request');
    h.reply('pm', 'queued-request');
    tick(2);
    h.focus(true);
    await h.pump();
    await h.host.flush();
    expect(all(h.card()).some(node => node.textContent === title)).toBe(true);
  });

  it('excludes an older unseen expiry from quiet and unrelated returns, then ages it out', async () => {
    const h = harness();
    await h.pump();
    tick(1);
    const old = h.open('Old approval', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await old.outcome;
    expect(readExpiredApprovals(h.state)).toHaveLength(1);
    tick(42 * 24 * 60);
    h.blur();
    tick(42 * 24 * 60 + 1);
    h.focus();
    await h.pump();
    expect(h.card()?.hidden).toBe(true);
    expect(readExpiredApprovals(h.state)).toHaveLength(1);
    h.blur();
    tick(42 * 24 * 60 + 2);
    h.refused('Latest assignment');
    tick(42 * 24 * 60 + 3);
    h.focus();
    await h.pump();
    await h.facts.flush();
    expect(text(h.card())).toContain('Nothing needs you');
    expect(text(h.card())).not.toContain('Old approval');
    expect(readExpiredApprovals(h.state)).toHaveLength(1);
    h.facts.pruneExpired(at(12 * 24 * 60).toISOString()); // 42 days minus the existing 30-day retention.
    await h.facts.flush();
    expect(readExpiredApprovals(h.state)).toEqual([]);
  });

  it.each(['page', 'member', 'visibility'] as const)('keeps the original departure when %s changes before acknowledgement', async change => {
    const h = harness();
    await h.pump();
    tick(1);
    h.open();
    await h.pump();
    h.blur();
    tick(2);
    h.focus();
    await h.pump();
    expect(h.card()?.hidden).toBe(true);
    h.blur();
    tick(3);
    h.refused('Later task');
    h.focus();
    let oldAcknowledgement: unknown;
    await h.pump(message => { oldAcknowledgement = message; });
    expect(oldAcknowledgement).toBeDefined();
    if (change === 'page') {
      h.disposePage();
      h.replacePage();
    }
    if (change === 'member') h.chat.selectAgent('dev');
    if (change === 'visibility') h.setVisible(false);
    await h.receiver(oldAcknowledgement);
    await h.host.flush();
    expect(h.host.recent()).toEqual([]);
    expect(new AwaySummaryHost(h.state, vi.fn()).returnFrom()).toBe(at(2).toISOString());
    tick(4);
    if (change === 'member') h.chat.selectAgent('pm');
    if (change === 'visibility') h.setVisible(true);
    h.focus();
    await h.pump();
    await h.host.flush();
    expect(h.host.recent()).toHaveLength(1);
    expect(h.host.recent()[0].summary.period).toMatchObject({ from: at(2).toISOString(), to: at(4).toISOString() });
    h.broker.disposeAll();
  });

  it('shows an older live decision and an expiry, and permits only re-asking the exact expired receipt', async () => {
    const h = harness();
    await h.pump();
    tick(1);
    const live = h.open('Older live developer');
    await h.pump();
    h.blur();
    tick(6);
    const closed = h.open('Expired developer', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await closed.outcome).toMatchObject({ action: 'deny', expired: true });
    await h.facts.flush();
    tick(8);
    h.focus(true);
    await h.pump();
    const summary = h.host.recent()[0]?.summary;
    expect(text(h.card())).toContain('Not answered in time');
    expect(text(h.card())).toContain('Older live developer');
    expect(text(h.card())).toContain('Allow once');
    expect(summary?.waiting.map(item => item.state)).toEqual(['open', 'expired']);
    const packet = [...h.outbound].reverse().find(item => item.command === 'awaySummary' && item.card) as unknown as { page: string; receipt: number };
    await h.receiver({ command: 'awayAction', page: packet.page, receipt: packet.receipt, action: 'allow', index: 1 });
    expect(h.broker.list().map(item => item.id)).toEqual([live.approvalId]);
    await h.receiver({ command: 'awayAction', page: packet.page, receipt: packet.receipt, action: 'repeat', index: 1 });
    expect(h.repeat).toHaveBeenCalledWith('pm', summary!.waiting[1].sourceId);
    h.setProject('project-B');
    await h.receiver({ command: 'awayAction', page: packet.page, receipt: packet.receipt, action: 'allow', index: 0 });
    expect(h.broker.list().map(item => item.id)).toEqual([live.approvalId]);
    h.setProject('project-A');
    await h.receiver({ command: 'awayAction', page: packet.page, receipt: packet.receipt, action: 'allow', index: 0 });
    expect(await live.outcome).toMatchObject({ action: 'once' });
    const close = all(h.card()).find(node => node.textContent === 'Close summary');
    h.page.dispatchElementEvent(close!, 'click');
    await h.pump();
    await h.facts.flush();
    expect(readExpiredApprovals(h.state)).toEqual([]);
    h.blur();
    tick(9);
    h.refused('Another run');
    tick(10);
    h.focus();
    await h.pump();
    expect(text(h.card())).toContain('Nothing needs you');
    expect(text(h.card())).not.toContain('Expired developer');
  });

  it('retires only the previously shown expiry after a later return is saved', async () => {
    let releaseExpiry!: () => void;
    let releaseVisit!: () => void;
    const expiryWrite = new Promise<void>(resolve => { releaseExpiry = resolve; });
    const visitWrite = new Promise<void>(resolve => { releaseVisit = resolve; });
    const h = harness((key, value) => {
      if (key.startsWith('unode.expiredApproval.v1.') && (value as { agentName?: string } | undefined)?.agentName === 'Late expiry') return expiryWrite;
      if (key === 'unode.awaySummary.visit.v1' && (value as { at: string }).at === at(6).toISOString()) return visitWrite;
    });
    await h.pump();
    h.blur();
    tick(1);
    const shown = h.open('Shown expiry', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await shown.outcome;
    tick(2);
    h.focus(true);
    await h.pump();
    await h.host.flush();
    expect(text(h.card())).toContain('Shown expiry');
    const late = h.open('Late expiry', 4 * 60_000);
    h.blur();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await late.outcome;
    // The wait began at departure and the expiry write is still pending at return.
    h.focus(true);
    await h.pump();
    expect(readExpiredApprovals(h.state).map(item => item.agentName)).toEqual(['Shown expiry']);
    releaseExpiry();
    await vi.advanceTimersByTimeAsync(0);
    releaseVisit();
    await h.host.flush();
    await h.facts.flush();
    expect(h.host.recent()).toHaveLength(1);
    expect(readExpiredApprovals(h.state).map(item => item.agentName)).toEqual(['Late expiry']);
  });

  it.each(['receipt', 'visit'] as const)('keeps the shown expiry when saving the next %s fails', async failedWrite => {
    const onSaveError = vi.fn();
    let failNextReturn = false;
    const h = harness((key, value) => {
      const returningVisit = key === 'unode.awaySummary.visit.v1' && (value as { at: string }).at === at(5).toISOString();
      if (failNextReturn && (failedWrite === 'receipt' ? key.startsWith('unode.awaySummary.receipt.v1.') : returningVisit)) {
        throw new Error('Fixture save failure');
      }
    }, onSaveError);
    await h.pump();
    h.blur();
    tick(1);
    const shown = h.open('Shown expiry', 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await shown.outcome;
    tick(2);
    h.focus();
    await h.pump();
    await h.host.flush();
    expect(text(h.card())).toContain('Shown expiry');
    expect(readExpiredApprovals(h.state)).toHaveLength(1);
    tick(3);
    h.blur();
    tick(4);
    h.refused('Another assignment');
    failNextReturn = true;
    tick(5);
    h.focus();
    await h.pump();
    await h.host.flush();
    await h.facts.flush();
    expect(onSaveError).toHaveBeenCalledOnce();
    expect(text(h.card())).toContain('Another assignment');
    expect(readExpiredApprovals(h.state).map(item => item.agentName)).toEqual(['Shown expiry']);
  });

  it('starts an absence when the visible sidebar is disposed with no other visible Chat', async () => {
    const h = harness();
    await h.pump();
    expect(h.host.returnFrom()).toBeUndefined();
    tick(1);
    h.disposePage();
    await h.host.flush();
    expect(new AwaySummaryHost(h.state, vi.fn()).returnFrom()).toBe(at(1).toISOString());
  });

  it('does not start an absence when an already hidden Workbench is disposed', async () => {
    const h = harness();
    await h.pump();
    expect(h.host.returnFrom()).toBeUndefined();
    let disposeWorkbench = () => {};
    const workbench = {
      visible: false,
      webview: { html: '', cspSource: 'test:', onDidReceiveMessage: disposable, postMessage: async () => true },
      onDidChangeViewState: disposable, onDidDispose: (listener: () => void) => { disposeWorkbench = listener; return disposable(); },
    };
    h.chat.restoreWorkbench(workbench as never);
    // Isolate the disposal from any earlier sidebar visibility event.
    h.setVisible(false, false);
    tick(2);
    disposeWorkbench();
    await h.host.flush();
    expect(new AwaySummaryHost(h.state, vi.fn()).returnFrom()).toBeUndefined();
  });

  it('restores an open departure over sleep and restores no interval after the return', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    await h.host.flush();
    tick(8 * 60);
    const reload = new AwaySummaryHost(h.state, vi.fn());
    expect(reload.returnFrom()).toBe(at(0).toISOString());
    reload.interact(at(8 * 60).toISOString());
    expect(reload.returnFrom()).toBe(at(0).toISOString());
    h.refused('Finished during sleep');
    tick(8 * 60 + 1);
    h.focus(true);
    await h.pump();
    await h.host.flush();
    expect(text(h.card())).toContain('Finished during sleep');
    expect(h.host.recent()[0].summary.period.from).toBe(at(0).toISOString());
    expect(new AwaySummaryHost(h.state, vi.fn()).returnFrom()).toBeUndefined();
  });

  it('keeps an open background operation out of confirmed work and confirmed standstill', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(1);
    h.open();
    await h.pump();
    tick(2);
    h.facts.span('background', 'dev', 'background-1', true, at(2).toISOString());
    tick(5);
    h.focus();
    await h.pump();
    await h.host.flush();
    expect(h.host.recent()[0]?.summary.time).toMatchObject({ workedMs: 0, stoodStillMs: 60_000, unknownMs: 240_000 });
    h.broker.disposeAll();
  });

  it('links the exact unseen PM message and clears it after an admitted human reply', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(2);
    h.reply();
    tick(3);
    h.focus();
    await h.pump();
    expect(text(h.card())).toContain('Open PM message');
    expect(text(h.card())).not.toContain('Nothing needs you');
    const packet = [...h.outbound].reverse().find(item => item.command === 'awaySummary' && item.card) as unknown as { page: string; receipt: number };
    await h.receiver({ command: 'awayAction', page: packet.page, receipt: packet.receipt, action: 'pm-message', index: 0 });
    expect(h.outbound).toContainEqual({ command: 'awayRevealMessage', page: packet.page, turnId: 'pm-version-turn' });
    await h.host.flush();

    const other = harness();
    await other.pump();
    other.blur();
    tick(2);
    other.reply();
    tick(3);
    other.facts.reply('pm', at(3).toISOString());
    tick(4);
    other.focus();
    await other.pump();
    expect(text(other.card())).toContain('Nothing needs you');
    expect(text(other.card())).not.toContain('Open PM message');
  });

  it('offers only saved summaries in visible Activity after a reload', async () => {
    const h = harness();
    await h.pump();
    h.blur();
    tick(2);
    h.refused('Saved summary');
    tick(3);
    h.focus();
    await h.pump();
    await h.host.flush();
    const reopened = new AwaySummaryHost(h.state, vi.fn());
    const open = vi.fn();
    const bus = new MessageBus();
    let receive: (message: unknown) => void = () => {};
    const webview = { html: '', cspSource: 'activity:', postMessage: vi.fn(),
      onDidReceiveMessage: (callback: typeof receive) => { receive = callback; return disposable(); } };
    const view = { visible: true, webview, onDidChangeVisibility: disposable, onDidDispose: disposable };
    const activity = new MessageLogProvider(bus, undefined, undefined, undefined, undefined, {
      available: () => reopened.recent().length > 0,
      open: () => open(reopened.recent()[0].id),
    });
    activity.resolveWebviewView(view as never);
    expect(webview.html).toContain('id="openAwaySummary"');
    view.visible = false;
    receive({ command: 'openAwaySummary' });
    expect(open).not.toHaveBeenCalled();
    view.visible = true;
    receive({ command: 'openAwaySummary' });
    expect(open).toHaveBeenCalledWith(h.host.recent()[0].id);
    bus.dispose();
  });
});
