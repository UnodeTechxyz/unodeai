import { expect, it, vi } from 'vitest';
import { HistoryStore } from '../history/HistoryStore';
import { recordPanels } from './support/setupGuidePage';
import { flush, installActivatedExtension, pumpWhile, replies, scripts, requests } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const panels = recordPanels(host);
const originalOpen = HistoryStore.open;
const openTimes: number[] = [];
vi.spyOn(HistoryStore, 'open').mockImplementation(async options => {
  const started = performance.now();
  try { return await originalOpen.call(HistoryStore, options); }
  finally { openTimes.push(performance.now() - started); }
});
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
installActivatedExtension(host, ready => { screen = ready.screen; });

it('displays the native destination caveat in the actual Builder modal, without launching a CLI', async () => {
  expect(openTimes.length).toBeGreaterThan(0);
  console.log('HistoryStore.open during activation (ms):', openTimes.map(time => time.toFixed(1)).join(', '));
  scripts.set('dev-model', () => ({ text: 'Source reply for native preview.' }));
  await screen.select('dev');
  await screen.send('Keep this visible goal.');
  await pumpWhile(() => !replies('dev').includes('Source reply for native preview.'), screen.pump);
  const count = requests.length;
  const question = 'Send the earlier conversation to Codex CLI?';
  const modal = vi.fn(async (_message: string, _options?: { detail?: string }) => undefined);
  host.overrides['vscode.window.showWarningMessage'] = modal;
  await host.commands.get('unode.openAgentBuilder')?.('dev');
  const panel = panels.filter(entry => entry.viewType === 'unodeAgentBuilder').at(-1)!;
  await pumpWhile(() => !panel.webview.html.includes('let formToken ='), flush);
  const formToken = panel.webview.html.match(/let formToken = "([^"]+)"/)?.[1];
  expect(formToken).toBeTruthy();
  panel.receive?.({ command: 'save', formToken, payload: {
    id: 'dev', name: 'Developer', roleKey: 'senior-dev', providerId: 'codex', model: 'gpt-5.4',
    systemPrompt: 'Developer instructions.', skillIds: [], playbooks: [], mcpServers: [],
  } });
  await pumpWhile(() => !modal.mock.calls.some(([message]) => message === question), flush);
  const options = modal.mock.calls.find(([message]) => message === question)?.[1];
  expect(options?.detail).toContain("the endpoint is set by that CLI's own configuration; UnodeAi cannot observe it.");
  expect(options?.detail).not.toContain('Keep this visible goal.');
  expect(options?.detail?.split('\n').length).toBeLessThanOrEqual(3);
  await flush();
  expect(requests).toHaveLength(count);
});
