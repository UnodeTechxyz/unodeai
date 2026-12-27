import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectionFixture } from './support/transcriptFixture';
import { bootWebviewScript, type WebviewElement } from './support/webviewBoot';
vi.mock('vscode', () => ({ env: { clipboard: { writeText: vi.fn() } } }));
import * as vscode from 'vscode';
import { ChatViewProvider } from '../ChatViewProvider';
import { projectRequestSummary } from '../../observability/RequestCloseout';
import { RequestCloseoutAccumulator } from '../../session/RequestCloseoutAccumulator';

const ts = '2026-11-12T10:00:00.000Z';
const cap = '(shortened by UnodeAi)';
const nodes = (root: unknown): WebviewElement[] => {
  const node = root as WebviewElement;
  return node ? [node, ...((node.children as unknown[]) || []).flatMap(nodes)] : [];
};
const attr = (node: WebviewElement, name: string) => (node.getAttribute as ((name: string) => string) | undefined)?.(name);
const tool = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'tool', id, name: 'read_file', title: id, category: 'read', phase: 'result', ts, ok: true,
  summary: 'short headline', ...extra,
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

for (const container of ['sidebar', 'workbench'] as const) {
  describe('Report copy ' + container, () => {
    function setup(rows: Record<string, unknown>[] | undefined, shell = {}, receiveReply?: (provider: ChatViewProvider) => void) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-12T10:12:00.000Z'));
      const write = vi.mocked(vscode.env.clipboard.writeText);
      write.mockReset().mockResolvedValue(undefined);
      // Embedded Workbench clipboard may resolve without changing the client clipboard.
      const embeddedClipboard = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal('navigator', { clipboard: { writeText: embeddedClipboard } });
      const provider = new ChatViewProvider({} as never, {
        listAgents: () => [{ id: 'pm', name: 'PM', role: 'pm' }],
        send: vi.fn(), interject: vi.fn(), interrupt: vi.fn(), onReply: () => vi.fn(),
        state: { get: () => undefined, update: async () => {} },
        getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval: vi.fn(),
      } as never);
      provider.selectAgent('pm');
      receiveReply?.(provider);
      const html: string = (provider as any).getHtml({ cspSource: 'test:' }, container);
      const page = bootWebviewScript(html, { mutations: true, focusModel: {} });
      const surface = { visible: true, webview: { postMessage: vi.fn((data: unknown) => {
        page.listeners.message[0]({ data });
        return Promise.resolve(true);
      }) } };
      (provider as any)[container === 'sidebar' ? 'sidebarView' : 'workbenchPanel'] = surface;
      if (rows) page.listeners.message[0]({ data: projectionFixture(page, { ...(provider as any).currentState(), ...shell }, rows.map((row, index) => ({ seq: index + 1, ts, ...row }))) });
      const root = page.elements.get('transcript')!;
      const buttons = (label: string, area = root) => nodes(area).filter(node => attr(node, 'aria-label') === label);
      const postCopy = (button: WebviewElement, keyboard = false) => {
        expect(button.type).toBe('button');
        const stopPropagation = vi.fn();
        const preventDefault = vi.fn();
        const posts = page.postedMessages.length;
        const saved = page.savedStates.length;
        (button.focus as () => void)();
        // Native buttons produce click events with detail=0 for Enter and Space.
        const event = { stopPropagation, preventDefault, detail: keyboard ? 0 : 1 };
        page.dispatchElementEvent(button, 'click', event);
        if (!stopPropagation.mock.calls.length) {
          for (const parent of page.ancestors(button)) page.dispatchElementEvent(parent as WebviewElement, 'click', event);
        }
        expect(stopPropagation).toHaveBeenCalled();
        expect(preventDefault).toHaveBeenCalled();
        expect(page.activeElement()).toBe(button);
        expect(page.postedMessages).toHaveLength(posts + 1);
        const request = page.postedMessages[posts];
        expect(request).toMatchObject({ command: 'copyChatText', page: expect.any(String), id: expect.any(Number), text: expect.any(String) });
        expect(embeddedClipboard).not.toHaveBeenCalled();
        expect(page.savedStates).toHaveLength(saved);
        return request;
      };
      const click = (button: WebviewElement, keyboard = false) => {
        (provider as any).onMessage(postCopy(button, keyboard), container);
        return write.mock.lastCall![0];
      };
      const copy = (label: string, index = 0, area = root) => click(buttons(label, area)[index]);
      return { html, page, root, buttons, write, postCopy, click, copy, provider, surface };
    }

    function finishedPmReply() {
      const paragraphs = ['审查已经完成。', '我会暂缓处理这项结果。', "UnodeAi: The PM deferred Reviewer's result; nothing is running."];
      const text = paragraphs.join('\n\n');
      const h = setup(undefined, {}, provider => {
        provider.appendDelta('pm', paragraphs.slice(0, 2).join('\n\n'), 1);
        (provider as any).onReply({
          from: 'pm', fromName: 'PM', text, isError: false, epoch: 1, turnId: 'turn-1',
          delegationReceipt: { accepted: 0, refused: 0, pending: 0 },
          timing: { startedAt: ts, settledAt: '2026-11-12T10:00:02.000Z', durationMs: 2000, approvalWaitMs: 0,
            phases: { queuedMs: 0, hostMs: 0, reasoningMs: 0, respondingMs: 500, toolMs: 0,
              providerWaitMs: 1500, providerWaitCount: 1, longestProviderWaitMs: 1500 } },
        });
      });
      const bubble = nodes(h.root).find(node => attr(node, 'aria-label') === 'Conclusion')!;
      const body = nodes(bubble).find(node => node.className === 'md')!;
      expect(nodes(body).filter(node => node.nodeType === 3).map(node => node.textContent)).toEqual(paragraphs);
      const footer = nodes(bubble).find(node => node.className === 'turn-footer')!;
      expect(nodes(footer).slice(1).map(node => node.textContent)).toEqual([
        expect.stringContaining('Delegations this turn: 0 accepted'),
        expect.stringContaining('Turn time:'),
        expect.stringContaining('Observed:'),
      ]);
      return { ...h, text, button: nodes(bubble).find(node => node.title === 'Copy reply')! };
    }

    it.each([true, false])('copies the complete finished PM reply when the surface is visible at delivery: %s', async visible => {
      const h = finishedPmReply();
      const request = h.postCopy(h.button);
      expect(request).toMatchObject({ text: h.text });
      h.surface.visible = visible;
      (h.provider as any).onMessage(request, container);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.write).toHaveBeenCalledExactlyOnceWith(h.text);
      expect(h.button.textContent).toBe('✓');
    });

    it('reports a stale page copy promptly without writing to the clipboard', async () => {
      const h = finishedPmReply();
      const request = h.postCopy(h.button);
      (h.provider as any).getHtml({ cspSource: 'test:' }, container);
      (h.provider as any).onMessage(request, container);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.write).not.toHaveBeenCalled();
      expect(h.button.textContent).toBe('Copy failed');
    });

    it('shows Copy failed promptly when the client clipboard rejects the full reply', async () => {
      const h = finishedPmReply();
      h.write.mockRejectedValueOnce(new Error('clipboard unavailable'));
      h.click(h.button);
      await vi.advanceTimersByTimeAsync(0);
      expect(h.write).toHaveBeenCalledExactlyOnceWith(h.text);
      expect(h.button.textContent).toBe('Copy failed');
    });

    it('copies full tool fields and known caps, even closed, with fenced literal whitespace', () => {
      const input = '  redacted: [REDACTED]\n    indented\n';
      const detail = 'cause\n' + String.fromCharCode(96).repeat(4) + '\n  details\n[detail truncated 13 chars]';
      const diff = '+ new\n- old\n\n… [diff truncated — 5 more characters not kept in the transcript]';
      const title = 'Long clipped title '.repeat(20);
      const h = setup([tool('blocked', { title, ok: false, failureKind: 'blocked', input, detail, diff,
        completedAt: '2026-11-12T10:00:03.000Z', humanWaitMs: 1000, retainedOutput: 'PRIVATE-SENTINEL' }),
        tool('run', { category: 'run', name: 'run', detail: 'stdout\n  next' }),
        tool('preview', { category: 'other', detail: '# Markdown source', detailBlocks: [] }),
        tool('running', { phase: 'use', summary: '', detail: undefined }),
        tool('missing', { ok: false, failureKind: 'outcome_unknown' }),
        tool('equal', { detail: 'short headline' }),
        tool('exact', { category: 'other', detail: 'x'.repeat(4000) }),
        tool('output-cap', { category: 'other', detail: 'output\n\n… [output truncated — 1,000 more characters not kept in the transcript]' }),
        tool('receipt', { category: 'read', detail: 'retained receipt', detailTruncatedChars: 24 }),
        tool('failed', { category: 'other', ok: false, failureKind: 'integration_error', detail: 'typed error details' }),
      ]);
      const card = nodes(h.root).find(node => String(node.className).includes('tool-card read blocked'))!;
      card.classList.remove('expanded');
      const copied = h.copy('Copy tool card');
      for (const value of [title, 'Blocked', '2.0s', 'human approval 1.0s excluded', input, diff]) expect(copied).toContain(value);
      const fence = String.fromCharCode(96).repeat(5);
      expect(copied).toContain(fence + '\n' + detail + '\n' + fence + '\n' + cap);
      expect(copied.split(cap)).toHaveLength(3);
      expect(copied).not.toContain('PRIVATE-SENTINEL');
      expect(card.classList.contains('expanded')).toBe(false);
      expect(h.copy('Copy tool card', 1)).toContain('Output:');
      expect(h.copy('Copy tool card', 1)).toContain('stdout\n  next');
      expect(h.copy('Copy tool card', 2)).toContain('# Markdown source');
      expect(h.copy('Copy tool card', 3)).toContain('Running');
      expect(h.copy('Copy tool card', 3)).toContain('duration not recorded');
      expect(h.copy('Copy tool card', 4)).toContain('No result');
      expect(h.copy('Copy tool card', 5).split('short headline')).toHaveLength(2);
      expect(h.copy('Copy tool card', 6)).not.toContain(cap);
      expect(h.copy('Copy tool card', 7)).toContain(cap);
      expect(h.copy('Copy tool card', 8)).toContain(cap);
      expect(h.copy('Copy tool card', 9)).toContain('Integration error');
    });

    it('copies a closed group in display order, or only a selected child', () => {
      const h = setup([tool('first', { detail: 'first child details', completedAt: '2026-11-12T10:00:02.000Z' }),
        tool('second', { detail: 'second child details' })]);
      const group = nodes(h.root).find(node => String(node.className).includes('tool-group'))!;
      const copied = h.click(h.buttons('Copy tool group')[0], true);
      expect(copied).toContain('partial span');
      expect(copied.indexOf('first child details')).toBeGreaterThan(-1);
      expect(copied.indexOf('second child details')).toBeGreaterThan(copied.indexOf('first child details'));
      expect(group.classList.contains('expanded')).toBe(false);
      const child = h.copy('Copy tool card', 1);
      expect(child).toContain('second child details');
      expect(child).not.toContain('first child details');
    });

    it('copies every delegation row, scope and disposition, not private identifiers', () => {
      const reason = 'No executor: task scope requires per turn enforcement';
      const h = setup([{ kind: 'delegation', id: 'private-run', renderKey: 'd1', coordinatorName: 'PM', done: 1, partial: 1, blocked: 1,
        historical: 1, closeoutCompletionState: 'partial', items: [
          { agentName: 'Builder', status: 'done', instruction: 'a'.repeat(160), result: 'Delivery complete', scope: 'workspace', scopeMode: 'per-turn-enforced' },
          { agentName: 'Reviewer', status: 'blocked', completionState: 'partial', dispositionReason: reason, activity: 'Attempt refused', historical: 'retried', scopeMode: 'fixed-session-permissions' },
          { agentName: 'Gap', status: 'blocked', scope: 's'.repeat(160), taskState: { kind: 'context-gap', inputId: 'brief', reason: 'not read', purpose: 'Understand requirements' } },
        ] }]);
      const summary = h.copy('Copy delegation summary');
      for (const value of ['1 complete · 1 partial · 1 blocked · 1 in history · run partial', 'Delivery complete', 'Temporary scope ended: workspace', reason, 'retried by the host', cap]) expect(summary).toContain(value);
      expect(summary).not.toContain('private-run');
      expect(summary).toContain('Understand requirements');
      expect(h.copy('Copy task row', 2)).toContain(cap);
      const row = h.copy('Copy task row', 1);
      expect(row).toContain(reason);
      expect(row).toContain('Fixed session permissions used');
      expect(row).not.toContain('Builder');
      expect(row).not.toContain(cap);
    });

    it.each([
      ['needs-rework', 'Coordinator asked for changes'],
      ['deferred', 'Coordinator deferred'],
      ['superseded', 'Coordinator replaced the task'],
      ['abandoned', 'Coordinator abandoned the task'],
      ['rejected', 'Coordinator changed the result to Rejected'],
    ])('shows the %s decision above attempt details', (decision, label) => {
      const rejected = decision === 'rejected';
      const h = setup([{ kind: 'delegation', id: 'decision', renderKey: 'decision', coordinatorName: 'PM',
        done: 1, partial: 0, blocked: 0, items: [{
          agentName: 'Writer', status: rejected ? 'coordinator-rejected' : decision, coordinatorDisposition: decision,
          attemptCard: { title: 'Deliverables saved', lines: [], evidence: ['Checks passed'], files: [] },
        }] }]);
      const row = nodes(h.root).find((node) => node.className === 'delegation-row')!;
      expect(nodes(row).find(node => node.className === 'delegation-status ' + (rejected ? 'coordinator-rejected' : 'coordinator-neutral'))?.textContent).toBe(label);
      expect(nodes(h.root).some(node => node.className === (rejected ? 'dot err' : 'dot unknown'))).toBe(true);
      expect(h.copy('Copy task row')).toContain(label);
    });

    it('shows and copies review evidence above details without a green card dot', () => {
      const text = 'Review \u00b7 6 findings, 5 with citations';
      const inputs = 'Required inputs read: 2 of 3';
      const h = setup([{ kind: 'delegation', id: 'review', renderKey: 'r1', coordinatorName: 'PM', done: 1, partial: 0, blocked: 0,
        items: [{ agentName: 'Reviewer', status: 'no-applicable-sensor', instruction: 'Review', scopeMode: 'fixed-session-permissions',
          evidenceHeadline: { text, tone: 'neutral', hover: 'Review hover' }, inputHeadline: { text: inputs, tone: 'caution', hover: 'Inputs hover' },
          evidencePresentation: { details: ['No automatic check applies'] },
          attemptCard: { title: 'Delivered', lines: [], evidence: [], files: [] } }] }]);
      const row = nodes(h.root).find((node) => node.className === 'delegation-row')!;
      const children = row.children as WebviewElement[];
      expect(children.find((child) => child.textContent === text)).toMatchObject({ title: 'Review hover' });
      expect(children.find((child) => child.textContent === inputs)).toMatchObject({ title: 'Inputs hover', className: 'delegation-evidence evidence-caution' });
      const details = children.find((child) => child.className === 'delegation-scope')!;
      expect(nodes(details).map((node) => node.textContent).join(' ')).toContain('Show details');
      expect(nodes(details).map((node) => node.textContent).join(' ')).toContain('No automatic check applies');
      expect(nodes(h.root).find((node) => node.className === 'dot unknown')).toBeDefined();
      expect(h.copy('Copy task row')).toContain(text);
      expect(h.copy('Copy delegation summary')).toContain(inputs);
    });

    it('copies only the context metadata displayed on the selected attempt', () => {
      const h = setup([{ kind: 'delegation', id: 'context', renderKey: 'context', items: [
        { agentName: 'Builder', status: 'done', historical: 'retried', contextSources: [
          { kind: 'user-attachment', label: 'Old brief', location: 'Chat attachment', bytes: 12 },
        ] },
        { agentName: 'Builder', status: 'done', contextSources: [
          { kind: 'user-attachment', label: 'Current brief', location: 'Chat attachment', bytes: 2420, text: 'PRIVATE-SENTINEL' },
          { kind: 'project-knowledge', label: 'Project guide', location: 'Workspace', bytes: 315 },
        ] },
        { agentName: 'Legacy', status: 'done', contextMissing: 'Context sources unavailable for this attempt.' },
      ] }]);
      const rows = nodes(h.root).filter(node => node.className === 'delegation-row');
      const displayed = nodes(rows[1]).filter(node => node.className === 'context-entry-meta').map(node => node.textContent);
      expect(displayed).toEqual([
        'user attachment · Current brief · Chat attachment · ' + (2420).toLocaleString() + ' bytes',
        'project knowledge · Project guide · Workspace · 315 bytes',
      ]);
      const copy = h.copy('Copy task row', 1);
      expect(copy.split('\n').slice(-3)).toEqual(['Context supplied:', ...displayed.map(line => '- ' + line)]);
      expect(copy).not.toMatch(/Old brief|PRIVATE-SENTINEL/);
      expect(h.copy('Copy task row', 2)).not.toMatch(/Context supplied|Context sources unavailable/);
      expect(h.copy('Copy delegation summary')).not.toMatch(/Context supplied|Old brief|Current brief|Project guide/);
    });

    it('copies delivered paths in display order without labels or file references', () => {
      const first = 'deliveries/z final.md';
      const second = 'deliveries/a[1].md';
      const pending = { text: 'Still needed · pending.md' };
      const h = setup([{ kind: 'delegation', id: 'deliveries', renderKey: 'deliveries', items: [
        { agentName: 'Builder', status: 'done', attemptCard: { title: 'Partially delivered', lines: [], evidence: [], files: [
          { text: 'Delivered · ' + first, deliveryPath: first, reference: 'private-reference' },
          pending,
          { text: 'Delivered · ' + second, deliveryPath: second },
        ] } },
        { agentName: 'Pending', status: 'working', attemptCard: { title: 'In progress', lines: [], evidence: [], files: [pending] } },
        { agentName: 'Legacy', status: 'done' },
      ] }]);
      expect(h.buttons('Copy file list')).toHaveLength(1);
      const [button] = h.buttons('Copy file list');
      expect(button.textContent).toBe('Copy file list');
      expect(h.click(button, true)).toBe(first + '\n' + second);
    });

    it('returns to the latest message and restores following after the reader scrolls up', () => {
      const initial = { kind: 'message', id: 'before', from: 'pm', text: 'Earlier message' };
      const h = setup([initial]);
      const button = h.page.elements.get('backToLatest')!;
      expect(h.html).toMatch(/<button id="backToLatest" type="button"[^>]* hidden>Back to latest<\/button>/);
      let height = 700;
      Object.assign(h.root, { clientHeight: 300, scrollHeight: height, scrollTop: 400,
        scrollTo: ({ top }: { top: number }) => { h.root.scrollTop = Math.min(top, height - 300); } });
      const scroll = () => h.page.dispatchElementEvent(h.root, 'scroll', {});
      scroll();
      expect(button.hidden).toBe(true);
      vi.advanceTimersByTime(500);
      for (const listener of h.page.listeners.wheel) listener({ deltaY: -30 });
      h.root.scrollTop = 370;
      scroll();
      expect(button.hidden).toBe(false);

      const rows = [initial, { ...initial, id: 'new', text: 'Incoming message' }];
      const receive = () => h.page.listeners.message[0]({
        data: projectionFixture(h.page, (h.provider as any).currentState(), rows.map((row, index) => ({ ...row, seq: index + 1, ts })), false, { delta: true }),
      });
      h.root.scrollHeight = height = 710;
      receive();
      vi.advanceTimersByTime(500);
      expect(h.root.scrollTop).toBe(370);
      expect(nodes(h.root).map(node => node.textContent)).toContain('Incoming message');
      expect(button.hidden).toBe(false);

      (button.focus as () => void)();
      h.page.dispatchElementEvent(button, 'click', { detail: 0 });
      expect(h.root.scrollTop).toBe(410);
      expect(button.hidden).toBe(true);
      expect(h.page.activeElement()).toBe(h.root);

      h.root.scrollHeight = height = 730;
      rows.push({ ...initial, id: 'next', text: 'Next message' });
      receive();
      expect(h.root.scrollTop).toBe(430);
    });

    it('escapes inline Markdown in short fields', () => {
      const h = setup([{ kind: 'delegation', id: 'scope', renderKey: 'scope', items: [
        { agentName: 'Builder', status: 'done', scope: String.raw`C:\AI_Program\[draft]*`, scopeMode: 'per-turn-enforced' },
      ] }]);
      expect(h.copy('Copy task row')).toContain(String.raw`Temporary scope ended: C:\\AI\_Program\\\[draft\]\*`);
    });

    it('keeps the latest click result if an earlier write resolves later', async () => {
      const h = setup([tool('one')]);
      const button = h.buttons('Copy tool card')[0];
      let resolve!: () => void;
      h.write.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
      h.click(button);
      h.write.mockRejectedValueOnce(new Error('newer failure'));
      h.click(button);
      await Promise.resolve();
      await Promise.resolve();
      expect(button.textContent).toBe('Copy failed');
      resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(button.textContent).toBe('Copy failed');
    });

    it('confirms only the host clipboard result for the originating page and request', async () => {
      const h = setup([tool('one', { detail: 'fixture detail' })]);
      const button = h.buttons('Copy tool card')[0];
      let resolve!: () => void;
      h.write.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
      h.click(button);
      const request = h.page.postedMessages.at(-1) as { page: string; id: number; text: string; command: string };
      expect(h.write).toHaveBeenCalledExactlyOnceWith(request.text);
      expect(button.textContent).toBe('⧉');
      const reply = { command: 'copyChatTextResult', page: request.page, id: request.id, ok: true };
      h.page.listeners.message[0]({ data: { ...reply, page: 'other-page' } });
      h.page.listeners.message[0]({ data: { ...reply, id: request.id + 1 } });
      await Promise.resolve();
      expect(button.textContent).toBe('⧉');
      (h.provider as any).onMessage({ ...request, page: 'old-page' }, container);
      (h.provider as any).onMessage(request, container === 'sidebar' ? 'workbench' : 'sidebar');
      expect(h.write).toHaveBeenCalledTimes(1);
      resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(h.surface.webview.postMessage).toHaveBeenCalledWith(reply);
      expect(button.textContent).toBe('✓');
    });

    it('uses the same client clipboard route for the entire chat webview', () => {
      const h = setup([tool('one')]);
      expect(h.page.script).not.toContain('navigator.clipboard');
      expect(h.page.script).toContain("bindLiveCopy(copy, 'Copy path', result.path)");
      expect(h.page.script).toContain("bindLiveCopy(copy, 'Copy', block.code)");
    });

    it('does not claim success or retry when the write result cannot reach the page', async () => {
      const h = setup([tool('one')]);
      const button = h.buttons('Copy tool card')[0];
      h.surface.webview.postMessage.mockImplementationOnce(() => Promise.resolve(false));
      h.click(button);
      await Promise.resolve();
      expect(button.textContent).toBe('⧉');
      await vi.advanceTimersByTimeAsync(3000);
      expect(button.textContent).toBe('Copy failed');
      expect(h.write).toHaveBeenCalledTimes(1);
      const request = h.page.postedMessages.find((m: any) => m.command === 'copyChatText') as { page: string; id: number };
      h.page.listeners.message[0]({ data: { command: 'copyChatTextResult', page: request.page, id: request.id, ok: true } });
      await Promise.resolve();
      expect(button.textContent).toBe('Copy failed');
    });

    it('copies error details, count, missing details and repair labels without hidden fields', () => {
      const h = setup([
        { id: 'error', role: 'agent', text: 'Full projected error', isError: true, interruption: {}, interruptionDetail: { name: 'ProviderError', code: 'ERR', message: 'x'.repeat(1000), codexSandboxFolder: "fixture's folder", private: 'PRIVATE' }, notice: { key: 'PRIVATE', count: 3 } },
        { id: 'missing', role: 'agent', text: 'Restored interruption', interruption: {}, interruptedReply: true },
        { id: 'repair', role: 'agent', outcomeCard: { title: 'Repair is needed', detail: 'Repair details', actions: [{ label: 'Review', kind: 'PRIVATE' }], outcomeId: 'PRIVATE' } },
        { id: 'reply', role: 'agent', text: 'Ordinary reply', turnFinal: true },
        { id: 'notice', role: 'agent', text: 'Compacted', runtimeNotice: true, compactionSummary: 'Model context summary' },
      ]);
      const error = h.copy('Copy notice');
      for (const value of ['Full projected error', 'ProviderError', 'ERR', 'x'.repeat(1000), cap, 'Identical notices', '3', 'Review logs before sharing']) expect(error).toContain(value);
      expect(error).not.toContain('PRIVATE');
      const check = "(Get-Acl -LiteralPath 'fixture''s folder').Owner";
      expect(error).toContain('one possible cause');
      expect(error).toContain(check);
      expect(h.click(h.buttons('Copy read-only folder owner check')[0])).toBe(check);
      expect(h.copy('Copy notice', 1)).toContain('No live error details are retained here');
      expect(h.copy('Copy repair notice')).toContain('Repair details');
      expect(h.copy('Copy repair notice')).toContain('Review');
      expect(h.copy('Copy repair notice')).not.toContain('PRIVATE');
      expect(h.copy('Copy notice', 2)).toContain('Model context summary');
      const replies = nodes(h.root).filter(node => node.title === 'Copy reply');
      expect(replies).toHaveLength(1);
      expect(h.click(replies[0])).toBe('Ordinary reply');
    });

    it.each([[2, 'purple', 'purple', '#b180d7'], [3, 'info', 'blue', '#3794ff']])('renders %i participants with the theme colour', (count, tone, colour, fallback) => {
      const text = count + ' agents worked on this';
      const title = 'PM (worked) \u00b7 Worker (wrote)\nThis counts who took part. It is not a check.';
      const review = { text, tone, title };
      const sections = [{ title: 'Outcome', rows: [{ label: 'Participation', value: text, tone, title }] }];
      const h = setup([{ kind: 'jobOutcome', id: 'outcome:run', renderKey: 'job', reports: 2,
        view: { available: true, headline: [review], sections },
        earlier: [{ recordedAt: ts, report: 1, headline: [review], sections }] }]);
      expect(h.html).toContain('.job-outcome .tone-' + tone + ' { color: var(--vscode-charts-' + colour + ', ' + fallback + '); }');
      const labels = nodes(h.root).filter(node => node.textContent === text);
      expect(labels.map(node => node.className)).toEqual(['job-outcome-segment tone-' + tone, 'tone-' + tone, 'tone-' + tone]);
      expect(labels.map(node => node.title)).toEqual([title, title, title]);
      expect(h.copy('Copy job outcome')).toContain(text);
      expect(h.copy('Copy job outcome')).not.toMatch(/vscode-charts-(blue|purple)|#3794ff|#b180d7|tone-(info|purple)/);
    });

    it('copies job sections, earlier reports and lazy earlier-results without opening anything', () => {
      const job = { kind: 'jobOutcome', id: 'PRIVATE', renderKey: 'job', reports: 2, notVerifiedAfterRestore: true,
        view: { available: true, headline: [{ text: 'Partial' }], sections: [
          { title: 'Timing', rows: [{ label: 'Closed', value: ts, instant: ts }] },
          { title: 'Files', items: ['File item'], note: 'Section note' },
        ], actions: [{ section: 'Files', label: 'Open evidence', id: 'PRIVATE' }] },
        entries: [{ section: 'Files', label: 'report.txt', id: 'PRIVATE', openRefusal: 'not available' }],
        earlier: [{ recordedAt: ts, report: 1, revised: true, headline: [{ text: 'Earlier headline' }], sections: [{ title: 'Earlier section', note: 'Earlier note' }] }] };
      const h = setup([job, { ...job, id: 'req', renderKey: 'req', kind: 'requestSummary' },
        { kind: 'earlierResults', id: 'wrapper', renderKey: 'wrapper', cards: [{ ...job, reply: 'trimmed' }] }]);
      const copied = h.copy('Copy job outcome');
      for (const value of ['Partial', 'Not verified after restore', 'Latest of 2 reports', 'Closed', 'Files', 'File item', 'Section note', 'report.txt: not available', 'Open evidence', 'Report 1, as it read earlier', 'Earlier note']) expect(copied).toContain(value);
      expect(copied).not.toContain('PRIVATE');
      expect(copied).not.toContain(ts);
      const renderedTimeRow = nodes(h.root).find(node => node.className === 'job-outcome-rows')!;
      const localTime = String((renderedTimeRow.children as WebviewElement[])[1].textContent);
      expect(localTime).not.toBe('');
      expect(copied).toContain(localTime);
      expect(h.copy('Copy request summary')).toContain('Observed by UnodeAi');
      expect(h.copy('Copy earlier results')).toContain('Its reply is older than');
      expect(h.copy('Copy earlier results')).toContain('Earlier note');
      expect(h.copy('Copy earlier report')).toContain('Earlier note');
      expect(h.copy('Copy earlier report')).not.toContain('Section note');
      expect(nodes(h.root).filter(node => node.className === 'earlier-results-body')[0].children).toEqual([]);
      expect(nodes(h.root).filter(node => node.className === 'job-outcome-earlier-report')[0].open).toBe(false);
    });

    it('copies the subscription qualifier on the Request summary headline', () => {
      const accumulator = new RequestCloseoutAccumulator({ requestId: 'request', rootAgentId: 'pm', originTurnId: 'turn', terminalTurnId: 'turn' });
      accumulator.usageUnit('unit');
      const record = accumulator.finish({ terminal: { kind: 'answered' }, recordedAt: ts, eventsCut: false })!;
      const view = projectRequestSummary(record, { usage: () => ({
        state: 'settled', quarantined: false, unattributed: false,
        rows: [{ displayClass: 'api-equivalent', inputTokens: 15, cachedInputTokens: 0, outputTokens: 5, nanoUsd: '22100000000' }],
      }) });
      const h = setup([{ kind: 'requestSummary', id: 'request', renderKey: 'request', view }]);
      const copy = h.copy('Copy request summary');
      expect(copy).toContain('\\~$22.10 Subscription (at API rates)');
      expect(copy).toContain('$22.10 for 20 tokens');
    });

    it('copies PM text and current running/quiet facts without prompts or controls; reports resolved and rejected writes', async () => {
      const h = setup([], { pmLive: { lines: [
        { kind: 'continue', text: 'Visible update', prompt: 'PRIVATE' },
        { kind: 'running', tasks: [{ agent: 'Dev', since: ts }, { agent: 'Native', nativeSubagent: { openParents: 1, kinds: ['Agent'], openedAt: ts } }] },
        { kind: 'task', text: 'Individual projected task', taskControl: { label: 'Hidden label', prompt: 'PRIVATE', action: { label: 'Cancel', ref: 'PRIVATE' } } },
        { kind: 'more', text: '2 more tasks', items: [{ label: 'PRIVATE', prompt: 'PRIVATE' }], prompt: 'PRIVATE' },
        { kind: 'quiet', teammates: [{ handle: 'PRIVATE', agent: 'Quiet', quietSince: ts, phase: 'provider-wait' },
          { handle: 'OTHER', agent: 'Not yet quiet', quietSince: '2026-11-12T10:11:59.000Z' }] },
      ] } });
      const lines = h.page.elements.get('pmLiveLines')!;
      const quiet = h.page.elements.get('pmLiveQuiet')!;
      const button = h.buttons('Copy PM live row', lines)[0];
      const runningButton = h.buttons('Copy PM live row', lines)[1];
      expect(h.copy('Copy PM live row', 2, lines)).toBe('Individual projected task');
      expect(h.copy('Copy PM live row', 3, lines)).toBe('2 more tasks');
      let resolve!: () => void;
      h.write.mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
      expect(button.textContent).toBe('⧉');
      expect(h.click(button, true)).toBe('Visible update');
      expect(button.textContent).toBe('⧉');
      resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(button.textContent).toBe('✓');
      vi.advanceTimersByTime(1200);
      expect(button.textContent).toBe('⧉');
      h.write.mockRejectedValueOnce(new Error('denied'));
      h.click(button);
      await Promise.resolve();
      await Promise.resolve();
      expect(button.textContent).toBe('Copy failed');
      const quietButton = h.buttons('Copy quiet row', quiet)[0];
      vi.setSystemTime(new Date('2026-11-12T10:13:00.000Z'));
      const runningText = h.click(runningButton);
      expect(runningText).toContain('Dev (13 min)');
      expect(runningText).toContain('Native: Claude subagent call open (Agent) - open 13m 0s');
      const quietText = h.click(quietButton);
      expect(quietText).toContain('Quiet (13 min, waiting on the model provider)');
      expect(quietText).not.toContain('Not yet quiet');
      expect(quietText).not.toContain('PRIVATE');
    });
  });
}
