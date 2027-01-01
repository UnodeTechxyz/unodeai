import { parseChatWebviewInboundMessage } from '../chatWebviewProtocol';
﻿import { describe, expect, it, vi } from 'vitest';
import { ChatViewProvider, type ChatViewDeps } from '../ChatViewProvider';
import { createTranscriptReducer } from '../transcriptProjectionProtocol';
import { bootWebviewScript, type WebviewBootResult } from './support/webviewBoot';
import { bootProjection, projectionFixture } from './support/transcriptFixture';
import { renderMarkdown } from '../markdown';
import { buildTranscriptProjection } from '../transcriptProjection';

vi.mock('vscode', () => ({}));

const agent = 'dev';
function host(overrides: Partial<ChatViewDeps> = {}) {
  const store = new Map<string, unknown>();
  const provider = new ChatViewProvider({} as never, {
    listAgents: () => [{ id: agent, name: 'Dev', role: 'developer' }, { id: 'qa', name: 'QA', role: 'developer' }],
    send: vi.fn(), interrupt: vi.fn(), interject: vi.fn(), onReply: () => () => {},
    state: { get: (key: string) => store.get(key), update: async (key: string, value: unknown) => { store.set(key, value); } },
    getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval: vi.fn(),
    ...overrides,
  } as ChatViewDeps);
  provider.selectAgent(agent);
  const shell = () => (provider as any).currentState();
  const open = (container: 'sidebar' | 'workbench', smooth = false) => {
    const html = (provider as any).getHtml({ cspSource: 'test:' }, container);
    const page = bootWebviewScript(html, { liveRows: true, mutations: true, focusModel: {}, window: { matchMedia: () => ({ matches: !smooth, addEventListener() {} }) } });
    return page;
  };
  return { provider, shell, open };
}
const row = (seq: number, text: string) => ({ kind: 'message', role: 'agent', seq, ts: '2026-12-06T00:00:00Z', text, blocks: renderMarkdown(text) });
function deliver(page: WebviewBootResult, data: unknown) { for (const listener of page.listeners.message ?? []) listener({ data }); }
function textOf(node: any): string { return [node?.textContent ?? '', ...(node?.children ?? []).map(textOf)].join(' '); }
const transcript = (page: WebviewBootResult) => textOf(page.elements.get('transcript'));
const reports = (page: WebviewBootResult) => page.postedMessages.filter((message: any) => message.command === 'renderedTranscriptItemsMissing');
const requests = (page: WebviewBootResult) => page.postedMessages.filter((message: any) => message.command === 'transcriptSnapshotRequest');

describe('S4 revisioned transcript', () => {
  it('keeps unchanged rows without serialization and compares mutable row parts to a fresh build', () => {
    const identity = { hostInstanceId: 'host', agentId: agent, conversationId: agent, generation: 0 };
    const input = { ...row(1, 'Reply'), extra: { seen: true, labels: ['First'], optional: undefined as string | undefined } };
    const facts = { orderedRows: [input], dock: {}, liveness: {}, window: {}, dispositions: [] };
    let snapshot = buildTranscriptProjection(identity, facts).snapshot;
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(buildTranscriptProjection(identity, facts, snapshot).snapshot).toBe(snapshot);
      expect(stringify.mock.calls.filter(([value]) => value?.kind === 'message')).toEqual([]);
      const changes = [
        () => { input.ts = '2026-12-07T00:00:00Z'; },
        () => { input.text = 'New wording'; },
        () => { input.blocks = renderMarkdown('New blocks'); },
        () => { input.extra.labels[0] = 'Changed in place'; },
        () => { input.extra.optional = 'Now present'; },
        () => { input.extra.optional = undefined; },
      ];
      for (const change of changes) {
        change();
        const next = buildTranscriptProjection(identity, facts, snapshot);
        expect(next.delta?.upserts).toHaveLength(1);
        expect(next.snapshot.orderedItems[0].row).toEqual(buildTranscriptProjection(identity, facts).snapshot.orderedItems[0].row);
        snapshot = next.snapshot;
      }
    } finally { stringify.mockRestore(); }
  });

  it('compares custom serialization with the original field key', () => {
    const identity = { hostInstanceId: 'host', agentId: agent, conversationId: agent, generation: 0 };
    let label = 'Original';
    const input = { ...row(1, 'Reply'), detail: { toJSON: (key: string) => key === 'detail' ? label : 'Original' } };
    const facts = { orderedRows: [input], dock: {}, liveness: {}, window: {}, dispositions: [] };
    const snapshot = buildTranscriptProjection(identity, facts).snapshot;
    label = 'Updated';
    const next = buildTranscriptProjection(identity, facts, snapshot);
    expect(next.delta?.upserts[0].row).toMatchObject({ detail: 'Updated' });
  });

  it('preserves approval nodes, typed deny note and Allow focus across live frames', () => {
    const h = host();
    const page = h.open('sidebar');
    const shell = { ...h.shell(), runningAgentIds: [agent], inspectorOpen: true,
      changedFileGroups: [{ agentId: agent, agentName: 'Dev',
        files: [{ path: 'notes.md', checkpointId: 'checkpoint-1', ts: Date.now() }] }],
      pendingApprovals: [{ id: 'pending-qa', agentId: 'qa', agentName: 'QA', kind: 'command', command: 'echo review' }] };
    const initial = projectionFixture(page, shell, [row(1, 'Committed reply')]);
    if (initial.command !== 'transcriptSnapshot') throw new Error('Expected snapshot');
    deliver(page, initial);
    const dock = page.elements.get('approvals')!;
    const children = [...dock.children] as any[];
    expect(children).toHaveLength(1);
    const all = (node: any): any[] => [node, ...node.children.flatMap(all)];
    const note = all(children[0]).find(node => node.className === 'appr-note');
    const allow = all(children[0]).find(node => node.textContent === 'Allow once');
    expect(note).toBeDefined();
    expect(allow).toBeDefined();
    note.value = 'Explain why this should wait';
    allow.focus();
    expect(page.activeElement()).toBe(allow);
    const transcriptEl = page.elements.get('transcript')!;
    const committedNode = all(transcriptEl).find(node => node.dataset.projectionIds === '["msg:1"]');
    expect(committedNode).toBeDefined();
    const inspectorFiles = page.elements.get('inspectorFiles')!;
    expect(page.body.classList.contains('rail-open')).toBe(true);
    expect(textOf(inspectorFiles)).toContain('notes.md');
    const beforeFrames = page.mutations.length;
    const first = renderMarkdown('First paragraph.\n\n');
    const second = renderMarkdown('New tail.');
    const { blocks: _blocks, ...start } = { ...row(2, ''), live: true };
    const token = initial.token;
    const revision = initial.snapshot.revision;
    deliver(page, { command: 'transcriptFrame', token, frame: { revision: revision + 1,
      patch: { id: 'msg:2', baseVersion: 0, version: 1, replaceFrom: 0, blocks: first, start } } });
    expect(transcript(page)).toContain('First paragraph.');
    const liveRoot = all(transcriptEl).find(node => node.dataset.liveBlocks === 'true');
    const settledBlock = liveRoot.children[0];
    expect(settledBlock).toBeDefined();
    deliver(page, { command: 'transcriptFrame', token, frame: { revision: revision + 2,
      patch: { id: 'msg:2', baseVersion: 1, version: 2, replaceFrom: first.length, blocks: second } } });
    expect(transcript(page)).toContain('First paragraph.');
    expect(transcript(page)).toContain('New tail.');
    expect(all(transcriptEl).find(node => node.dataset.projectionIds === '["msg:1"]')).toBe(committedNode);
    expect(liveRoot.children[0]).toBe(settledBlock);
    expect(page.mutations.slice(beforeFrames).filter(record =>
      record.type === 'childList' && page.observedUnder(record, inspectorFiles))).toEqual([]);
    expect(dock.children).toHaveLength(children.length);
    expect(dock.children[0]).toBe(children[0]);
    expect(all(dock.children[0]).find(node => node.className === 'appr-note')).toBe(note);
    expect(note.value).toBe('Explain why this should wait');
    expect(page.activeElement()).toBe(allow);
  });

  it('does not rewind the first visible frame when smooth streaming receives its next tail', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    try {
      const h = host(); const page = h.open('sidebar', true);
      const initial = projectionFixture(page, { ...h.shell(), smoothStreaming: true, runningAgentIds: [agent] }, []);
      if (initial.command !== 'transcriptSnapshot') throw new Error('Expected snapshot');
      deliver(page, initial);
      const { blocks: _blocks, ...start } = { ...row(1, ''), live: true };
      const first = 'A first reply with enough words to expose a rewind.';
      deliver(page, { command: 'transcriptFrame', token: initial.token, frame: { revision: initial.snapshot.revision + 1,
        patch: { id: 'msg:1', baseVersion: 0, version: 1, start, replaceFrom: 0, blocks: renderMarkdown(first) } } });
      expect(transcript(page)).toContain(first);
      deliver(page, { command: 'transcriptFrame', token: initial.token, frame: { revision: initial.snapshot.revision + 2,
        patch: { id: 'msg:1', baseVersion: 1, version: 2, replaceFrom: 0, blocks: renderMarkdown(first + ' More words arrive here.') } } });
      expect(transcript(page)).toContain(first);
    } finally { vi.unstubAllGlobals(); }
  });

  it('resets the observation baseline on a fresh snapshot but detects loss on its following delta', () => {
    const h = host(); const page = h.open('sidebar');
    const rows = [row(1, 'Old'), row(2, 'Retained'), row(3, 'Tail')];
    deliver(page, projectionFixture(page, h.shell(), rows));
    deliver(page, projectionFixture(page, h.shell(), rows.slice(1), false, { freshSnapshot: true }));
    expect(reports(page)).toEqual([]);
    deliver(page, projectionFixture(page, h.shell(), [rows[2]], false, { delta: true }));
    expect(reports(page)).toEqual([expect.objectContaining({ cause: 'unexplained', missing: [{ id: 'msg:2', delivery: 'committed' }] })]);
  });

  it('logs a duplicate row identity and retains the first row', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const identity = { hostInstanceId: 'host', agentId: agent, conversationId: agent, generation: 0 };
      const result = buildTranscriptProjection(identity, { orderedRows: [row(1, 'First'), row(1, 'Duplicate'), row(2, 'Next')],
        dock: {}, liveness: {}, window: {}, dispositions: [] });
      expect(result.snapshot.orderedItems.map(item => item.row.text)).toEqual(['First', 'Next']);
      expect(warn).toHaveBeenCalledWith('[UnodeAi] Duplicate transcript identity:', 'msg:1');
    } finally { warn.mockRestore(); }
  });

  it('renders the same ordered projection on both concrete surfaces', () => {
    const h = host();
    const pages = [h.open('sidebar'), h.open('workbench')];
    const posts: any[][] = [[], []];
    for (const [index, container] of ['sidebar', 'workbench'].entries()) {
      const surface = { visible: true, webview: { postMessage: async (message: unknown) => { posts[index].push(message); deliver(pages[index], message); return true; } } };
      (h.provider as any)[container === 'sidebar' ? 'sidebarView' : 'workbenchPanel'] = surface;
    }
    (h.provider as any).append(agent, { role: 'agent', text: 'First projected row', ts: '2026-12-06T00:00:01Z' });
    (h.provider as any).append(agent, { role: 'agent', text: 'Second projected row', ts: '2026-12-06T00:00:02Z' });
    h.provider.refresh('now');
    const payload = (message: any) => message.snapshot ?? message.delta;
    expect(payload(posts[0].at(-1))).toEqual(payload(posts[1].at(-1)));
    expect(transcript(pages[0])).toContain('First projected row');
    expect(transcript(pages[0])).toContain('Second projected row');
    expect(transcript(pages[0])).toEqual(transcript(pages[1]));
    expect(reports(pages[0])).toEqual([]);
    expect(reports(pages[1])).toEqual([]);
  });

  it('recovers the handoff member shell after an undelivered state push', async () => {
    const approved = 'Prior conversation context is approved for your next new message.';
    const uncertain = 'The earlier request may have been sent.';
    const h = host({
      handoffStatus: id => id === agent ? { text: approved, blocked: false } : { text: uncertain, blocked: true },
      handoffReviewAvailable: id => id === agent,
    });
    // The new member already has a running turn, so appendDelta will not send
    // another full state push before its live frame.
    (h.provider as any).markRunning('qa');
    const containers = ['sidebar', 'workbench'] as const;
    const pages = containers.map(container => h.open(container));
    const posts: any[][] = [[], []];
    let dropSidebar = true;
    for (const [index, container] of containers.entries()) {
      const surface = { visible: true, webview: { postMessage: async (message: unknown) => {
        posts[index].push(message);
        if (index === 0 && dropSidebar) { dropSidebar = false; return false; }
        deliver(pages[index], message);
        return true;
      } } };
      (h.provider as any)[container === 'sidebar' ? 'sidebarView' : 'workbenchPanel'] = surface;
    }
    for (const page of pages) {
      expect(page.elements.get('agent')!.value).toBe(agent);
      expect(page.elements.get('handoffText')!.textContent).toBe(approved);
      expect(page.elements.get('handoffStatus')!.classList.contains('handoff-blocked')).toBe(false);
      expect(page.elements.get('reviewHandoff')!.hidden).toBe(false);
    }
    const beforeRequests = pages.map(page => requests(page).length);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      h.provider.selectAgent('qa');
      await Promise.resolve(); // postMessage(false) invalidates the sidebar cursor.
      expect(h.provider.undeliveredPushCount()).toBe(1);
      expect((h.provider as any).projectionPages.get('sidebar').revision).toBe(-1);
      expect(posts[0]).toHaveLength(1);
      expect(posts[0][0]).toMatchObject({ command: 'transcriptSnapshot', state: { selectedAgentId: 'qa', handoffStatus: uncertain, handoffReviewAvailable: false } });
      expect(pages[0].elements.get('handoffText')!.textContent).toBe(approved);
      expect(pages[1].elements.get('handoffText')!.textContent).toBe(uncertain);
      expect(pages[1].elements.get('handoffStatus')!.classList.contains('handoff-blocked')).toBe(true);
      h.provider.appendDelta('qa', 'Current member live reply.');
      (h.provider as any).flushLiveMarkdownFrame('qa', 'message');
      expect(posts[0]).toHaveLength(2);
      expect(posts[1]).toHaveLength(2);
      expect(posts[0][1].command).toBe('transcriptSnapshot');
      expect(posts[1][1].command).toBe('transcriptFrame');
      expect(posts[1][1]).not.toHaveProperty('state');
      for (const [index, page] of pages.entries()) {
        expect(transcript(page)).toContain('Current member live reply.');
        expect(page.elements.get('handoffText')!.textContent).toBe(uncertain);
        expect(page.elements.get('reviewHandoff')!.hidden).toBe(true);
        expect(page.elements.get('agent')!.value).toBe('qa');
        expect(requests(page)).toHaveLength(beforeRequests[index]);
      }
      h.provider.appendDelta('qa', ' Continued.');
      (h.provider as any).flushLiveMarkdownFrame('qa', 'message');
      for (const [index, page] of pages.entries()) {
        expect(posts[index][2].command).toBe('transcriptFrame');
        expect(posts[index][2]).not.toHaveProperty('state');
        expect(transcript(page)).toContain('Continued.');
      }
    } finally { warn.mockRestore(); }
  });

  it('colors a handoff awaiting your choice with the normal foreground token', () => {
    const choice = 'Choose Send earlier conversation or Start fresh before work can start.';
    const h = host({ handoffStatus: () => ({ text: choice, blocked: false }) });
    const html = (h.provider as any).getHtml({ cspSource: 'test:' }, 'sidebar') as string;
    expect(html).toContain('class="handoff-status" id="handoffStatus"');
    expect(html).toMatch(/\.handoff-status\s*\{\s*color:\s*var\(--vscode-foreground\)/);
    expect(html).toMatch(/\.handoff-status\.handoff-blocked\s*\{\s*color:\s*var\(--vscode-errorForeground\)/);
    const page = bootWebviewScript(html, { liveRows: true });
    expect(page.elements.get('handoffText')!.textContent).toBe(choice);
    expect(page.elements.get('handoffStatus')!.classList.contains('handoff-blocked')).toBe(false);
  });

  it('keeps the same live identity on finalization and reload', () => {
    const h = host();
    h.provider.appendDelta(agent, 'A live reply');
    (h.provider as any).flushLiveMarkdownFrame(agent, 'message', true);
    const live = h.provider.projectionForTests().orderedItems.find(item => item.row.live)!;
    expect(live).toBeDefined();
    (h.provider as any).onReply({ from: agent, text: 'A live reply', isError: false });
    const final = h.provider.projectionForTests().orderedItems.find(item => item.row.kind === 'message')!;
    expect(final.id).toBe(live.id);
    expect(final.row.live).not.toBe(true);
    expect(bootProjection(h.open('sidebar')).snapshot.orderedItems.map(item => item.id)).toEqual([live.id]);
  });

  it('rejects old page envelopes and stale selection tokens before rendering', () => {
    const h = host();
    const old = h.open('sidebar');
    const delayed = projectionFixture(old, h.shell(), [row(1, 'Old page content')]);
    const current = h.open('sidebar');
    const initial = bootProjection(current);
    const newMessage = projectionFixture(current, h.shell(), [row(1, 'Current page content')]);
    expect(delayed.token).not.toBe(newMessage.token);
    deliver(current, newMessage);
    deliver(current, delayed);
    expect(transcript(current)).toContain('Current page content');
    expect(transcript(current)).not.toContain('Old page content');
    // Isolate page validation from the token and revision guards with a valid same-token transaction.
    const reducer = createTranscriptReducer(initial.page);
    expect(reducer.apply(initial).status).toBe('accepted');
    const sameToken = { ...delayed, token: initial.token };
    expect(reducer.apply(sameToken).status).toBe('ignored');
    expect(reducer.current()).toEqual(initial.snapshot);
    const newSelection = projectionFixture(current, { ...h.shell(), selectedAgentId: 'qa' }, [row(2, 'Other member')]);
    deliver(current, newSelection);
    deliver(current, newMessage);
    expect(transcript(current)).toContain('Other member');
    expect(transcript(current)).not.toContain('Current page content');
  });

  it('keeps the last accepted DOM and asks once on a revision gap, then repaints same-length edits via snapshot', () => {
    const h = host(); const page = h.open('sidebar');
    deliver(page, projectionFixture(page, h.shell(), [row(1, 'alpha')]));
    const next = projectionFixture(page, h.shell(), [row(1, 'bravo')], false, { delta: true });
    expect(next.command).toBe('transcriptDelta');
    if (next.command !== 'transcriptDelta') throw new Error('Expected delta');
    const gap = { ...next, delta: { ...next.delta, baseRevision: next.delta.baseRevision + 1, revision: next.delta.revision + 1 } };
    const before = requests(page).length;
    deliver(page, gap); deliver(page, gap);
    expect(requests(page)).toHaveLength(before + 1);
    expect(transcript(page)).toContain('alpha');
    expect(transcript(page)).not.toContain('bravo');
    deliver(page, projectionFixture(page, h.shell(), [row(1, 'bravo')]));
    expect(transcript(page)).toContain('bravo');
    expect(transcript(page)).not.toContain('alpha');
  });

  it('does not lose a same-length content revision', () => {
    const h = host(); const page = h.open('workbench');
    const a = projectionFixture(page, h.shell(), [row(1, 'alpha')]);
    deliver(page, a);
    const b = projectionFixture(page, h.shell(), [row(1, 'bravo')], false, { delta: true });
    expect(b.command).toBe('transcriptDelta');
    deliver(page, b);
    expect(transcript(page)).toContain('bravo');
    expect(transcript(page)).not.toContain('alpha');
  });

  it('reports an expected row omitted from the mounted DOM', () => {
    const h = host(); const page = h.open('sidebar');
    const root = page.elements.get('transcript')!;
    const insert = root.insertBefore as (node: any, before: unknown) => void;
    root.insertBefore = (node: any, before: unknown) => {
      // Keep the projection and envelope intact; omit exactly the middle rendered node at mounting.
      if (node.dataset.projectionIds !== '["msg:2"]') insert(node, before);
    };
    deliver(page, projectionFixture(page, h.shell(), [row(1, 'Head'), row(2, 'Middle'), row(3, 'Tail')]));
    expect(reports(page)).toContainEqual(expect.objectContaining({ cause: 'unexplained', missing: [{ id: 'msg:2', delivery: 'committed' }] }));
    expect(transcript(page)).not.toContain('Middle');
  });
  it('sends a current snapshot when a hidden sidebar is shown', () => {
    const h = host(); const posts: any[] = []; let onVisibility = () => {};
    const dispose = { dispose() {} };
    const view = { visible: true, webview: { html: '', cspSource: 'test:', options: {},
      postMessage: async (message: unknown) => { posts.push(message); return true; }, onDidReceiveMessage: () => dispose },
      onDidChangeVisibility: (listener: () => void) => { onVisibility = listener; return dispose; }, onDidDispose: () => dispose };
    h.provider.resolveWebviewView(view as never);
    view.visible = false; onVisibility();
    (h.provider as any).append(agent, { role: 'agent', text: 'While hidden', ts: '2026-12-06T00:00:01Z' });
    h.provider.refresh();
    expect(posts).toEqual([]);
    view.visible = true; onVisibility();
    expect(posts.at(-1)).toMatchObject({ command: 'transcriptSnapshot', snapshot: { orderedItems: [expect.objectContaining({ row: expect.objectContaining({ text: 'While hidden' }) })] } });
  });

  it('removes obsolete running and live tail state on stop', async () => {
    const h = host();
    h.provider.appendDelta(agent, 'Partial before stop');
    expect(h.provider.projectionForTests().orderedItems.some(item => item.row.live)).toBe(true);
    await (h.provider as any).onMessage({ command: 'interrupt', agentId: agent });
    const snapshot = h.provider.projectionForTests();
    expect(snapshot.liveness.runningAgentIds).not.toContain(agent);
    expect(snapshot.orderedItems.some(item => item.row.live)).toBe(false);
    expect(snapshot.orderedItems.some(item => JSON.stringify(item.row).includes('Partial before stop'))).toBe(true);
  });

  it.each(['sidebar', 'workbench'] as const)('keeps exact trim evidence distinct from a planted middle omission in %s', surface => {
    const h = host(); const page = h.open(surface);
    const rows = [row(1, 'Oldest'), row(2, 'Head'), row(3, 'Middle'), row(4, 'Tail')];
    deliver(page, projectionFixture(page, h.shell(), rows));
    expect(transcript(page)).toContain('Middle');
    deliver(page, projectionFixture(page, h.shell(), [rows[1], rows[3], row(5, 'New tail')], false,
      { delta: true, dispositions: [{ id: 'msg:1', kind: 'window-trim' }] }));
    expect(reports(page)).toEqual([expect.objectContaining({ cause: 'window-trim', missing: [{ id: 'msg:1', delivery: 'committed' }] }),
      expect.objectContaining({ cause: 'unexplained', missing: [{ id: 'msg:3', delivery: 'committed' }] })]);
    expect(transcript(page)).not.toContain('Middle');
  });

  it('rejects malformed order atomically without changing the current projection', () => {
    const h = host(); const page = h.open('sidebar');
    deliver(page, projectionFixture(page, h.shell(), [row(1, 'Head')]));
    const delta = projectionFixture(page, h.shell(), [row(1, 'Head'), row(2, 'Next')], false, { delta: true });
    if (delta.command !== 'transcriptDelta') throw new Error('Expected delta');
    const before = requests(page).length;
    deliver(page, { ...delta, delta: { ...delta.delta, order: ['msg:1', 'msg:1'] } });
    expect(requests(page)).toHaveLength(before + 1);
    expect(transcript(page)).toContain('Head');
    expect(transcript(page)).not.toContain('Next');
  });

  it('accepts exact observation counts over 256 for the merged retained windows, with a bounded diagnostic', () => {
    const h = host(); const page = h.open('sidebar');
    const rows = Array.from({ length: 300 }, (_, n) => row(n + 1, 'Retained ' + n));
    deliver(page, projectionFixture(page, h.shell(), rows));
    deliver(page, projectionFixture(page, h.shell(), rows.filter(item => item.seq !== 150), false, { delta: true }));
    const report = reports(page).at(-1) as Record<string, unknown>;
    expect(report).toMatchObject({ previousItemCount: 300, nextItemCount: 299, missing: [{ id: 'msg:150', delivery: 'committed' }] });
    expect(parseChatWebviewInboundMessage(report).ok).toBe(true);
    expect(parseChatWebviewInboundMessage({ ...report, previousItemCount: 4097 }).ok).toBe(false);
  });

});
