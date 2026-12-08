import { describe, expect, it, vi } from 'vitest';
import { ChatViewProvider, type ChatViewDeps } from '../ChatViewProvider';
import { bootWebviewScript, type WebviewBootResult } from './support/webviewBoot';
import { projectionFixture } from './support/transcriptFixture';
import { renderMarkdown } from '../markdown';

vi.mock('vscode', () => ({}));

/*
 * v0.9.114: every full state rebuilds the approval cards. A Deny note the person typed is unsent text: it must survive a
 * rebuild on the card of the same approval, and only there. Before the fix a state arriving between typing and Deny
 * wiped the note, so the agent got a bare Deny (the intermittent ActivatedCodex 17c failure under load).
 */

const agent = 'dev';
function host(hasFocus: () => boolean = () => true) {
  const store = new Map<string, unknown>();
  const provider = new ChatViewProvider({} as never, {
    listAgents: () => [{ id: agent, name: 'Dev', role: 'developer' }, { id: 'qa', name: 'QA', role: 'developer' }],
    send: vi.fn(), interrupt: vi.fn(), interject: vi.fn(), onReply: () => () => {},
    state: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => { store.set(key, value); } },
    getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval: vi.fn(),
  } as ChatViewDeps);
  provider.selectAgent(agent);
  const shell = () => (provider as any).currentState();
  const page = bootWebviewScript((provider as any).getHtml({ cspSource: 'test:' }, 'sidebar'), {
    liveRows: true, focusModel: { hasFocus }, selection: true, window: { matchMedia: () => ({ matches: true, addEventListener() {} }) },
  });
  return { shell, page };
}

const row = (seq: number, text: string) => ({ kind: 'message', role: 'agent', seq, ts: '2026-12-07T00:00:00Z', text, blocks: renderMarkdown(text) });
const command = (id: string, text: string) => ({ id, agentId: 'qa', agentName: 'QA', kind: 'command', command: text });
const tool = (id: string) => ({ id, agentId: 'qa', agentName: 'QA', kind: 'tool', toolName: 'Fetch', toolDetail: 'https://example.test' });
function deliver(page: WebviewBootResult, data: unknown) { for (const listener of page.listeners.message ?? []) listener({ data }); }
const all = (node: any): any[] => [node, ...(node?.children ?? []).flatMap(all)];
const cardOf = (page: WebviewBootResult, id: string) => (page.elements.get('approvals')!.children as any[]).find((card) => card.id === 'approval-' + id);
const noteOf = (page: WebviewBootResult, id: string) => all(cardOf(page, id)).find((node) => node.className === 'appr-note');
const buttonOf = (page: WebviewBootResult, id: string, label: string) => all(cardOf(page, id)).find((node) => node.textContent === label);
const decisions = (page: WebviewBootResult) => page.postedMessages.filter((message: any) => message.command === 'approvalDecision');

const shown = new WeakSet<object>();
/** Show `pendingApprovals` through a real projection publication, which runs the page's full state render. */
function show(h: ReturnType<typeof host>, pendingApprovals: unknown[], text: string, extra: Record<string, unknown> = {}) {
  const first = !shown.has(h.page);
  shown.add(h.page);
  const message = projectionFixture(h.page, { ...h.shell(), runningAgentIds: [agent], pendingApprovals, ...extra },
    [row(1, text)], false, first ? {} : { delta: true });
  deliver(h.page, message);
}

describe('a typed Deny note across approval re-renders', () => {
  it.each([['command', command('a1', 'echo one')], ['tool', tool('a1')]] as const)(
    'a full state between typing and Deny keeps the %s note, its focus and selection, and Deny sends it', (_kind, approval) => {
      const h = host();
      show(h, [approval], 'First reply');
      const before = noteOf(h.page, 'a1');
      before.value = 'Wait for the review';
      before.focus();
      before.setSelectionRange(5, 8, 'backward');

      show(h, [approval], 'A different reply arrives');

      const after = noteOf(h.page, 'a1');
      expect(after).not.toBe(before);
      expect(after.value).toBe('Wait for the review');
      expect(h.page.activeElement()).toBe(after);
      expect([after.selectionStart, after.selectionEnd, after.selectionDirection]).toEqual([5, 8, 'backward']);

      h.page.dispatchElementEvent(buttonOf(h.page, 'a1', 'Deny'), 'click');
      expect(decisions(h.page)).toEqual([{ command: 'approvalDecision', id: 'a1', action: 'deny', note: 'Wait for the review' }]);
      expect(after.value).toBe('');
    },
  );

  it('keeps drafts on their own approval across reorder and removal; a new approval starts blank', () => {
    const h = host();
    show(h, [command('a1', 'echo one'), command('a2', 'echo two')], 'First reply');
    noteOf(h.page, 'a1').value = 'note one';
    noteOf(h.page, 'a2').value = 'note two';
    noteOf(h.page, 'a2').focus();

    show(h, [command('a2', 'echo two'), command('a1', 'echo one')], 'Reordered');
    expect(noteOf(h.page, 'a1').value).toBe('note one');
    expect(noteOf(h.page, 'a2').value).toBe('note two');
    expect(h.page.activeElement()).toBe(noteOf(h.page, 'a2'));

    show(h, [command('a3', 'echo three'), command('a1', 'echo one')], 'a2 settled, a3 opened');
    expect(noteOf(h.page, 'a3').value).toBe('');
    expect(noteOf(h.page, 'a1').value).toBe('note one');
    // The focused note's approval is gone: focus does not move to another card's note.
    expect(h.page.activeElement()).not.toBe(noteOf(h.page, 'a1'));
    expect(h.page.activeElement()).not.toBe(noteOf(h.page, 'a3'));

    // An approval that went away and comes back with the same id does not bring back the old draft.
    show(h, [command('a1', 'echo one')], 'only a1');
    show(h, [command('a1', 'echo one'), command('a2', 'echo two')], 'a2 again');
    expect(noteOf(h.page, 'a2').value).toBe('');
  });

  it('a restarted host does not inherit the drafts of the earlier one', () => {
    const h = host();
    show(h, [command('a1', 'echo one')], 'First reply');
    noteOf(h.page, 'a1').value = 'note for the old host';
    show(h, [command('a1', 'echo one')], 'restarted', { hostInstanceId: 'restarted-host' });
    expect(noteOf(h.page, 'a1').value).toBe('');
  });

  it('Allow sends no note, and does not steal focus from another control', () => {
    const h = host();
    show(h, [command('a1', 'echo one')], 'First reply');
    noteOf(h.page, 'a1').value = 'only if denied';
    const allow = buttonOf(h.page, 'a1', 'Allow once');
    allow.focus();
    show(h, [command('a1', 'echo one')], 'Another reply');
    expect(h.page.activeElement()).not.toBe(noteOf(h.page, 'a1'));
    h.page.dispatchElementEvent(buttonOf(h.page, 'a1', 'Allow once'), 'click');
    expect(decisions(h.page)).toEqual([{ command: 'approvalDecision', id: 'a1', action: 'once', note: '' }]);
    // A state that still shows the decided card (sent before the host settled it) does not bring the note back.
    show(h, [command('a1', 'echo one')], 'state in flight');
    expect(noteOf(h.page, 'a1').value).toBe('');
  });

  it('keeps the note but does not take focus while the page does not have focus', () => {
    let focused = true;
    const h = host(() => focused);
    show(h, [command('a1', 'echo one')], 'First reply');
    const before = noteOf(h.page, 'a1');
    before.value = 'typed, then switched windows';
    before.focus();
    focused = false;
    show(h, [command('a1', 'echo one')], 'Another reply');
    expect(noteOf(h.page, 'a1').value).toBe('typed, then switched windows');
    expect(h.page.activeElement()).not.toBe(noteOf(h.page, 'a1'));
  });
});
