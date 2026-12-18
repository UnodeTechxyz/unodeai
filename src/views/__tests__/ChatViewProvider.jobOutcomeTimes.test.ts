import { projectionFixture } from './support/transcriptFixture';
import { describe, expect, it, vi } from 'vitest';

// These times are compared with the runtime's own clock; systemClock.test.ts covers a runtime that has no zone.
vi.mock('../systemClock', async importOriginal => ({ ...await importOriginal<typeof import('../systemClock')>(), systemClockBias: () => undefined }));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1, Active: 1 },
  commands: { executeCommand: vi.fn() },
  window: {
    showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), showWarningMessage: vi.fn(),
  },
}));

import { ChatViewProvider } from '../ChatViewProvider';
import { formatLocalInstant } from '../localInstant';
import { bootWebviewScript, type WebviewBootResult, type WebviewElement } from './support/webviewBoot';

/*
 * What the card RENDERS for an instant. The host's view states every instant in UTC; Chat is on the person's
 * machine and shows local time with the zone. This drives the real webview script and reads the text of the row.
 */

const CLOSED_AT = '2026-10-04T08:12:33.000Z';

function renderedRows(checkClock?: (boot: WebviewBootResult, showTime: (visible: boolean) => void) => void): Array<{ label: string; text: string; title: unknown }> {
  const store = new Map<string, unknown>();
  const provider = new ChatViewProvider({} as never, {
    listAgents: () => [{ id: 'pm', name: 'PM', role: 'pm' }],
    send: vi.fn(), interject: vi.fn(), interrupt: vi.fn(),
    onReply: () => vi.fn(),
    state: {
      get: (key: string) => store.get(key),
      update: (key: string, value: unknown) => { store.set(key, value); return Promise.resolve(); },
    },
    getApprovals: () => ({ command: 'ask', write: 'none' }),
    setApproval: vi.fn(),
  } as never);
  const html = (provider as any).getHtml({ cspSource: 'test:' }, 'sidebar') as string;
  let hasVisibleTime = false;
  let rendered: WebviewBootResult | undefined;
  const markedTimes = (node: WebviewElement | undefined): WebviewElement[] => {
    if (!node) return [];
    const children = (Array.isArray(node.children) ? node.children : []) as WebviewElement[];
    const marked = Object.hasOwn(node.dataset as object, 'localClock') ? [node] : [];
    return [...marked, ...children.flatMap(markedTimes)];
  };
  const boot = bootWebviewScript(html, { window: { innerHeight: 800, innerWidth: 800,
    getComputedStyle: () => ({ overflowY: 'auto', overflowX: 'visible' }),
  }, document: {
    querySelectorAll: selector => selector === '[data-local-clock]'
      ? markedTimes(rendered?.elements.get('transcript')).map(() => ({
        getClientRects: () => [{ bottom: 30, right: 50, top: 10, left: 10 }],
        parentElement: { getBoundingClientRect: () => ({ top: hasVisibleTime ? 0 : 100, bottom: 500, left: 0, right: 500 }) },
      })) : [],
  } });
  rendered = boot;
  const handlers = boot.listeners.message ?? [];
  expect(handlers.length).toBeGreaterThan(0);
  for (const handler of handlers) {
    handler({
      data: projectionFixture(boot, { agents: [{ id: 'pm', name: 'PM', role: 'pm' }], selectedAgentId: 'pm', runningAgentIds: [], mode: 'act' }, [{
            kind: 'jobOutcome', id: 'outcome:run-1', ts: CLOSED_AT, renderKey: 'outcome:run-1:k',
            view: {
              schemaVersion: 1, id: 'outcome:run-1', runId: 'run-1', available: true,
              headline: [{ text: 'Partial', tone: 'caution' }],
              sections: [{
                title: 'Timing',
                rows: [
                  { label: 'Elapsed', value: '25s' },
                  { label: 'Closed', value: CLOSED_AT, instant: CLOSED_AT },
                  { label: 'First dispatch', value: 'none accepted', tone: 'caution' },
                ],
              }],
              actions: [],
            },
          }]),
    });
  }
  checkClock?.(boot, visible => { hasVisibleTime = visible; });
  const transcript = boot.elements.get('transcript');
  if (!transcript) throw new Error('the chat did not render a transcript');
  const rows: Array<{ label: string; text: string; title: unknown }> = [];
  const walk = (node: WebviewElement): void => {
    const children = (Array.isArray(node.children) ? node.children : []) as WebviewElement[];
    if (node.className === 'job-outcome-rows') {
      for (let index = 0; index + 1 < children.length; index += 2) {
        rows.push({
          label: String(children[index].textContent ?? ''),
          text: String(children[index + 1].textContent ?? ''),
          title: children[index + 1].title,
        });
      }
      return;
    }
    children.forEach(walk);
  };
  walk(transcript);
  return rows;
}

describe('Job outcome card: instants', () => {
  it('requests Windows clock correction only when an instant is visible and redraws with the returned bias', () => {
    const offset = new Date().getTimezoneOffset();
    const bias = offset === 420 ? 480 : 420;
    const rows = renderedRows((boot, showTime) => {
      const reports = () => boot.postedMessages.filter(message => (message as { command: string }).command === 'clockReport');
      const focus = () => { for (const handler of boot.listeners.focus ?? []) handler({}); };
      for (const handler of boot.listeners.click ?? []) handler({ isTrusted: true, target: boot.body, preventDefault() {}, stopPropagation() {} });
      focus();
      expect(reports()).toHaveLength(0);
      showTime(true);
      focus();
      focus();
      expect(reports()).toHaveLength(1);
      for (const handler of boot.listeners.message ?? []) handler({ data: { command: 'systemClock', windowsBias: bias } });
    });
    expect(rows[1].text).toBe(formatLocalInstant(CLOSED_AT, undefined, bias === 420 ? '-07:00' : '-08:00'));
  });

  it('shows an instant in local time with its zone, and keeps the UTC text on hover', () => {
    const rows = renderedRows();
    expect(rows.map((row) => row.label)).toEqual(['Elapsed', 'Closed', 'First dispatch']);
    const closed = rows[1];
    expect(closed.text).toBe(formatLocalInstant(CLOSED_AT));
    expect(closed.text).not.toBe('');
    // The stored UTC text is not what the row shows; it is what the hover says, marked as UTC.
    expect(closed.text).not.toContain('T08:12:33');
    expect(closed.title).toBe(`${CLOSED_AT} (UTC)`);
  });

  it('leaves a row that is not an instant exactly as the host wrote it', () => {
    const rows = renderedRows();
    expect(rows[0].text).toBe('25s');
    expect(rows[2].text).toBe('none accepted');
    expect(typeof rows[0].title).not.toBe('string');
    expect(typeof rows[2].title).not.toBe('string');
  });
});
