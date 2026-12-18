import { expect, it, vi } from 'vitest';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import { agent, type chatScreen, installActivatedExtension, pumpWhile, replies, requests, scripts } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const warn = vi.fn();
host.overrides['vscode.window.createOutputChannel'] = () => ({
  warn, info: vi.fn(), debug: vi.fn(), error: vi.fn(), appendLine: vi.fn(), dispose: vi.fn(),
});

const cli = (id: string) => new AgentConfigBuilder().fromTemplate('senior-dev').setProviderById('anthropic')
  .setId(id).setName(id).build();
const fresh = { ...cli('Fresh'), modelParams: undefined };
const seeded = cli('Seeded');
const explicit = { ...cli('Explicit'), temperatureExplicit: true as const };
const api = { ...agent('senior-dev', 'api', 'API', 'gpt-4o-mini'), modelParams: { temperature: 0.2 } };
let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, ready => { screen = ready.screen; }, { agents: [fresh, seeded, explicit, api] });

it('warns on chosen CLI tuning and clears the warning dedupe when that choice is removed', async () => {
  const start = host.commands.get('unode.agentStart')!;
  const setting = host.overrides['vscode.workspace.getConfiguration']('unode');
  const tuningWarnings = () => warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes(' cannot send '));
  const freshWarning = 'Fresh: Claude CLI cannot send temperature. Saved values are kept.';
  const count = requests.length;
  await start('Fresh');
  await start('Seeded');
  await start('api');
  expect(tuningWarnings()).toEqual([]);
  await start('Explicit');
  expect(tuningWarnings()).toEqual(['Explicit: Claude CLI cannot send temperature. Saved values are kept.']);

  await setting.update('modelDefaults.temperature', 0.7);
  await start('Fresh');
  expect(tuningWarnings().filter(message => message === freshWarning)).toHaveLength(1);
  await start('Fresh');
  expect(tuningWarnings().filter(message => message === freshWarning)).toHaveLength(1);
  await setting.update('modelDefaults.temperature', undefined);
  await start('Fresh');
  expect(tuningWarnings().filter(message => message.startsWith('Fresh:'))).toEqual([freshWarning]);
  await setting.update('modelDefaults.temperature', 0.7);
  await start('Fresh');
  expect(tuningWarnings().filter(message => message === freshWarning)).toHaveLength(2);
  expect(requests).toHaveLength(count);

  scripts.set(api.model, () => ({ text: 'API tuning received.' }));
  await screen.select(api.id);
  await screen.send('Check model tuning.');
  await pumpWhile(() => !replies(api.id).includes('API tuning received.'), screen.pump);
  expect(requests.slice(count)).toContainEqual(expect.objectContaining({ model: api.model, temperature: 0.2 }));
  expect(tuningWarnings().some(message => message.startsWith('API:'))).toBe(false);
});
