import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { agent, context, installActivatedExtension, pumpWhile, replies, scripts, type chatScreen } from './support/activatedHarness';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import { deserializeChatHistory, chatHistoryKey } from '../views/chatHistory';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const gateway = new AgentConfigBuilder().fromTemplate('senior-dev').setProviderById('unode')
  .setId('dev').setName('Dev').setModel('fixture-unpriced-model').build();
gateway.backend = 'openai-compat';
gateway.autoApprove = true;
await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }, { host: 'answer.example.test' }]);
let screen: ReturnType<typeof chatScreen>;
let chatProvider: any;
installActivatedExtension(host, ready => { screen = ready.screen; chatProvider = ready.chatProvider; }, {
  agents: [agent('senior-dev', 'other', 'Other', 'other-model'), gateway],
});

it('routes the actual post-turn price response to the initiating conversation only', async () => {
  const fallback = globalThis.fetch;
  let priceRequests = 0;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (String(input).endsWith('/api/pricing')) {
      priceRequests++;
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: 'https://answer.example.test/pricing?fixture-private' } });
    }
    if (input === 'https://answer.example.test/pricing?fixture-private') {
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return new Response(JSON.stringify({ data: [{ model_name: 'fixture-unpriced-model', model_ratio: 1, completion_ratio: 2 }] }));
    }
    return fallback(input, init);
  });
  try {
    scripts.set('fixture-unpriced-model', () => ({ text: 'Fixture turn finished.' }));
    await screen.select('dev');
    await screen.send('Fixture request');
    await pumpWhile(() => !replies('dev').includes('Fixture turn finished.'), screen.pump);
    await screen.select('other');
    const rows = () => deserializeChatHistory(chatProvider.deps.state.get(chatHistoryKey('dev')));
    await pumpWhile(() => !rows().some(item => item.text.includes('Metadata request redirected:')), screen.pump);
    const notes = rows().filter(item => item.text.includes('Metadata request redirected:'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ runtimeNotice: true, text: 'Metadata request redirected: configured host www.unodetech.xyz; answering host answer.example.test.' });
    expect(deserializeChatHistory(chatProvider.deps.state.get(chatHistoryKey('other'))).some(item => item.text.includes('Metadata request redirected:'))).toBe(false);
    expect(priceRequests).toBe(1);
  } finally { vi.stubGlobal('fetch', fallback); }
});
