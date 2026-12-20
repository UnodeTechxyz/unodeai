import { expect, it, vi } from 'vitest';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import type { ChatViewProvider } from '../views/ChatViewProvider';
import { bootWebviewScript, type WebviewElement } from '../views/__tests__/support/webviewBoot';
import { agent, fakeFetch, installActivatedExtension, pumpWhile, type chatScreen } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The flow reports two failed requests, restores chat history, and stops an in-flight request.
vi.setConfig({ testTimeout: 60_000 });

const panels = recordPanels(host);
let screen: ReturnType<typeof chatScreen>;
let chat: ChatViewProvider;
const gateway = new AgentConfigBuilder().fromTemplate('senior-dev').setProviderById('unode')
  .setId('gateway').setName('Private agent').setModel('fixture-model').build();
installActivatedExtension(host, ready => { screen = ready.screen; chat = ready.chatProvider; }, {
  agents: [gateway, agent('senior-dev', 'direct', 'Direct', 'fixture-model')],
});

function descendants(node: WebviewElement): WebviewElement[] {
  return (node.children as WebviewElement[]).flatMap(child => [child, ...descendants(child)]);
}

const buttons = (page: ReturnType<typeof bootWebviewScript>) => descendants(page.elements.get('transcript')!)
  .filter(node => node.type === 'button' && node.textContent === 'Report a problem');

it('opens a report from the live Chat notice with only safe facts about the failed request', async () => {
  const requestId = '20261214123456789012345Abc12345';
  let waitingForStop = false;
  const transport = vi.fn(async (input: unknown, init?: Parameters<typeof fakeFetch>[1]) => {
    if (!String(input).endsWith('/chat/completions')) return fakeFetch(input, init);
    if (String(init?.body).includes('Stop this request')) {
      waitingForStop = true;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      });
    }
    const response = new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: 'PRIVATE RESPONSE TEXT' } }), {
      status: 401, headers: { 'x-oneapi-request-id': requestId },
    });
    Object.defineProperty(response, 'url', { value: String(input) });
    return response;
  });
  vi.stubGlobal('fetch', transport);
  await screen.select('gateway');
  await screen.send('PRIVATE PROMPT');
  await pumpWhile(() => !screen.transcript().includes('Original error details'), screen.pump);
  const sidebar = screen.page();
  expect(buttons(sidebar)).toHaveLength(1);
  const open = async () => {
    const panel = panels.filter(item => item.viewType === 'unodeReportProblem').at(-1)!;
    const page = bootWebviewScript(panel.webview.html);
    panel.webview.connect((data: unknown) => page.listeners.message.forEach(listener => listener({ data })));
    await panel.receive!(page.postedMessages.shift());
    return { panel, page };
  };

  await host.commands.get('unode.openWorkbench')!();
  const workbench = panels.filter(item => item.viewType === 'unode.workbench').at(-1)!;
  const page = bootWebviewScript(workbench.webview.html);
  expect(buttons(page)).toHaveLength(1);
  page.dispatchElementEvent(buttons(page)[0], 'click');
  const action = page.postedMessages.at(-1)! as Record<string, unknown>;
  await workbench.receive!({ ...action, page: 'old page' });
  await workbench.receive!({ ...action, id: 'old id' });
  await workbench.receive!({ ...action, last_error: 'Forged prose' });
  expect(panels.some(item => item.viewType === 'unodeReportProblem')).toBe(false);
  await workbench.receive!(action);
  const { panel, page: draft } = await open();
  expect(draft.elements.get('connection_type')?.value).toBe('Gateway');
  expect(draft.elements.get('gateway_request_id')?.value).toBe(requestId);
  expect(draft.elements.get('last_error')?.value).toContain('HTTP 401');
  expect(draft.elements.get('last_error')?.value).toContain('The gateway rejected the API key.');
  expect(JSON.stringify(panel.posted)).not.toMatch(/PRIVATE RESPONSE TEXT|PRIVATE PROMPT|Private agent|fixture-model|unodetech.xyz/);
  panel.disposeListener?.();

  await screen.select('direct');
  await screen.send('Different route');
  await pumpWhile(() => !screen.transcript().includes('Original error details'), screen.pump);
  sidebar.dispatchElementEvent(buttons(sidebar)[0], 'click');
  await screen.pump();
  const direct = await open();
  expect(direct.page.elements.get('connection_type')?.value).toBe('OpenAI-compatible API');
  expect(direct.page.elements.get('gateway_request_id')?.value).toBe('');
  direct.panel.disposeListener?.();

  await screen.select('gateway');
  sidebar.dispatchElementEvent(buttons(sidebar)[0], 'click');
  await screen.pump();
  const earlier = await open();
  expect(earlier.page.elements.get('gateway_request_id')?.value).toBe(requestId);
  earlier.panel.disposeListener?.();

  const previousPanelCount = panels.length;
  const imported = chat.exportSelected()!.messages;
  expect(imported.some(message => message.interruption)).toBe(true);
  expect(JSON.stringify(imported)).not.toContain(requestId);
  for (const reason of ['import', 'archive-restore'] as const) {
    expect(chat.importToSelected(imported, false, reason)).toBe(true);
    await screen.pump();
    expect(screen.transcript()).toContain('No live error details are retained here.');
    expect(buttons(sidebar)).toHaveLength(0);
    await workbench.receive!(action);
    expect(panels).toHaveLength(previousPanelCount);
  }

  await screen.send('Stop this request');
  await pumpWhile(() => !waitingForStop, screen.pump);
  await screen.stop();
  await pumpWhile(() => !sidebar.elements.get('stop')?.hidden, screen.pump);
  expect(buttons(sidebar)).toHaveLength(0);

  await host.commands.get('unode.reportProblem')!();
  const latest = await open();
  expect(latest.page.elements.get('connection_type')?.value).toBe('OpenAI-compatible API');
  latest.panel.disposeListener?.();
});
