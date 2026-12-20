import { afterEach, describe, expect, it, vi } from 'vitest';
import { env as vscodeEnv, commands, window as vscodeWindow } from 'vscode';

const state = vi.hoisted(() => ({
  panel: undefined as any,
  onMessage: undefined as ((message: unknown) => Promise<void>) | undefined,
  onDispose: undefined as (() => void) | undefined,
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  Uri: { parse: (url: string) => url },
  env: { openExternal: vi.fn(async () => true) },
  commands: { executeCommand: vi.fn(async () => undefined) },
  window: {
    createWebviewPanel: vi.fn(() => {
      let disposed = false;
      const webview = {
        cspSource: 'vscode-webview:',
        html: '',
        onDidReceiveMessage: (callback: (message: unknown) => Promise<void>) => {
          state.onMessage = callback;
          return { dispose: () => {} };
        },
        postMessage: vi.fn(),
      };
      const panel = {
        webview,
        onDidDispose: (callback: () => void) => {
          state.onDispose = callback;
          return { dispose: () => {} };
        },
        dispose: () => {
          if (disposed) { return; }
          disposed = true;
          state.onDispose?.();
        },
        reveal: vi.fn(),
      };
      state.panel = panel;
      return panel;
    }),
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
    showWarningMessage: vi.fn().mockResolvedValue('Delete'),
    showErrorMessage: vi.fn().mockResolvedValue(undefined),
  },
}));

import { SettingsPanel } from '../SettingsPanel';
import { EffectiveConnectionRegistry, routeForConnectionId } from '../../routes/ConnectionRegistry';
import { configuredCredentialDisplay, credentialDisplayRow, maskCredential, type CredentialDisplayRow } from '../../host/RequestCredential';
import { LocalApplicationCatalog } from '../../office/LocalApplicationCatalog';
import { bootWebviewScript } from './support/webviewBoot';
import type { CliUpdateRow } from '../../host/CliUpdateSettings';
import type { ProviderActionOutcome, SettingsPanelDeps } from '../SettingsPanel';

const providerClick = (id: string, clickId = id.replace(':', '-'), revision = 0) => ({
  command: 'providerAction', action: 'checkExternalCli', cardId: 'provider:' + id, clickId, revision,
});
const defaultClick = (cardId: string, value: string, revision: number, clickId = value) => ({
  command: 'providerAction', action: 'saveNewWorkDefault', cardId: 'default:' + cardId, clickId, value, revision,
});
function cliRow(state = 'current', checkProblem?: string): CliUpdateRow {
  const program = state === 'missing' ? undefined : '/fixture/cli';
  return { identity: state, generation: 12, settingValue: program ?? '', origin: program ? 'configured' : 'none',
    program, state, policy: 'Manual', checkProblem, canUpdate: !!program, editing: false, running: [],
    installed: program ? { source: 'Measured', version: '1.2.3' } : undefined,
    latestOfficial: { source: 'npm', version: state === 'available' ? '1.3.0' : state === 'current' ? '1.2.3' : undefined },
    latestSupported: { source: 'Policy' } };
}

const providerResults = () => state.panel.webview.postMessage.mock.calls
  .map(([message]: [any]) => message).filter((message: any) => message.command === 'providerActionResult');

afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
  state.onDispose = undefined;
});

describe('SettingsPanel default provider', () => {
  it('colors just the positive key status and keeps the status in one text phrase', async () => {
    const registry = new EffectiveConnectionRegistry();
    const providers = ['roam', 'openai', 'unode'].map((id) => {
      const profile = registry.connectionProfile(id)!;
      return { providerId: id, name: profile.presentation.displayName, authKind: profile.authKind,
        presentation: profile.presentation, hasApiKey: id === 'roam' };
    });
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers, mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {},
      environmentKeyAvailable: providerId => providerId === 'unode',
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Key: <span'));
    const html = state.panel.webview.html;
    expect([...html.matchAll(/<span data-provider-key-status="[^"]+">(Key: .*?)<\/span>(?: · |<\/p>)/g)].map((match) => match[1])).toEqual([
      'Key: from your environment',
      'Key: <span class="provider-key-set">set</span>',
      'Key: not set',
    ]);
    expect(html).toContain('.provider-key-set { color: var(--vscode-terminal-ansiBrightGreen, #4ade80); font-weight: 600; }');
    expect(html).toMatch(/\.vscode-light \.provider-key-set, \.vscode-high-contrast-light \.provider-key-set \{\s+color: var\(--vscode-terminal-ansiGreen, #166534\);/);
  });

  it('refreshes actual application detection only through its Documents & images control, without app launch or supplied commands', async () => {
    const queried: string[] = [];
    const catalog = new LocalApplicationCatalog({ platform: 'win32', env: {}, resolveExecutable: () => { throw Error('not installed'); },
      registryValue: async key => { queried.push(key); return undefined; } });
    const refresh = vi.fn(async () => { await catalog.detect(true); });
    SettingsPanel.createOrShow({} as any, { bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {}, getLocalApplications: () => catalog.current(), refreshLocalApplications: refresh,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Refresh application detection'));
    expect(queried).toEqual([]); expect(state.panel.webview.html).toContain('Local applications have not been checked.');
    await state.onMessage?.({ command: 'refreshLocalApplications', executable: 'untrusted.exe', script: 'do not execute' });
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Microsoft Word: not detected'));
    expect(queried.every(key => /^HKCR\\(?:Word|PowerPoint|Excel)\.Application\\CLSID$/.test(key))).toBe(true);
    expect(state.panel.webview.html).toContain('operation not yet verified');
  });
  it('v0.9.108 My signature card chooses and deletes the saved signature through host actions only', async () => {
    let status: any = null; const choose = vi.fn(async () => { status = { sha256: 'a'.repeat(64), bytes: 120, width: 4, height: 2, saved_at: '2026-11-22T00:00:00.000Z' }; });
    const remove = vi.fn(async () => { status = null; });
    SettingsPanel.createOrShow({} as any, { bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {}, getSignatureStatus: () => status, chooseSignature: choose, deleteSignature: remove,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('My signature')); expect(state.panel.webview.html).toContain('No signature saved.');
    // Owner, 2026-11-22: the card says what is true; a signed PDF is a file an agent can read.
    expect(state.panel.webview.html).toContain('is not sent to a model');
    expect(state.panel.webview.html).toContain('An agent that reads the signed PDF can see the signature');
    expect(state.panel.webview.html).toContain('no digital (certificate) signature');
    expect(state.panel.webview.html).not.toContain('never sent to a model');
    await state.onMessage?.({ command: 'chooseSignature', path: 'ignored-by-host.png' }); expect(choose).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Saved: 4 x 2 px')); expect(state.panel.webview.html).toContain('Delete signature');
    await state.onMessage?.({ command: 'deleteSignature' }); expect(remove).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('No signature saved.'));
  });
  it('keeps image selection and Off outside the connection cards', async () => {
    const saveNewWorkDefault = vi.fn(async () => ({ kind: 'ok', text: 'Saved.' } as const));
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {}, saveNewWorkDefault,
      getNewWorkDefaults: async () => ({ canUseUnode: false, rows: [{ id: 'image', label: 'Image generation',
        selected: 'preset', options: [{ value: 'preset', label: 'Unode · model' }, { value: 'off', label: 'Off' }] }] }),
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('<h3 id="new-work-heading">Defaults</h3>'));
    expect(state.panel.webview.html).toContain('<option value="preset" selected>Unode · model</option>');
    expect(state.panel.webview.html).not.toContain('Media defaults');
    await state.onMessage?.(defaultClick('image', 'off', 1));
    expect(saveNewWorkDefault).toHaveBeenCalledExactlyOnceWith('image', 'off');
  });
  it('renders every capability fact with its provenance and keeps session observations non-persistent', async () => {
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      listAgentTunings: () => [{
        id: 'a1', name: 'Developer', role: 'senior-dev', providerId: 'gateway-a', backend: 'openai-compat' as const, model: 'kimi-k2',
        capabilityProfile: {
          key: 'gateway-a::kimi-k2', connectionId: 'gateway-a', modelId: 'kimi-k2',
          protocol: {
            declared: { source: 'declared', value: { initial: 'native', fallbackAfterTextLeak: 'xml', knownNativeToolLeakRisk: true }, detail: 'Cold-start hint.' },
            observed: { source: 'observed', value: { initial: 'xml', fallbackAfterTextLeak: 'xml', knownNativeToolLeakRisk: true }, detail: 'Gateway leaked a tool call.', observedAt: '2026-08-05T00:00:00.000Z' },
            effective: { source: 'observed', value: { initial: 'xml', fallbackAfterTextLeak: 'xml', knownNativeToolLeakRisk: true }, detail: 'Gateway leaked a tool call.', observedAt: '2026-08-05T00:00:00.000Z' },
          },
          samplingParameters: { declared: { source: 'declared', value: 'accepted', detail: 'Declared.' }, effective: { source: 'declared', value: 'accepted', detail: 'Declared.' } },
          contextWindow: { declared: { source: 'declared', value: { compactionThreshold: 0.7, toolStopThreshold: 0.8 }, detail: 'Declared.' }, effective: { source: 'declared', value: { compactionThreshold: 0.7, toolStopThreshold: 0.8 }, detail: 'Declared.' } },
          recovery: { declared: { source: 'declared', value: { samplingParameter400: 'retry-without-the-refused-value', textToolCall: 'latch-xml-for-session', requestShape: 'repair-explicit-refusals' }, detail: 'Declared.' }, effective: { source: 'declared', value: { samplingParameter400: 'retry-without-the-refused-value', textToolCall: 'latch-xml-for-session', requestShape: 'repair-explicit-refusals' }, detail: 'Declared.' } },
        },
      }],
    });

    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Capability profile — gateway-a × kimi-k2'));
    const html = state.panel.webview.html;
    expect(html).toContain('effective: observed');
    expect(html).toContain('2026-08-05T00:00:00.000Z');
    expect(html).toContain('Observations are not saved automatically.');
    expect(html).toContain('Sampling parameters');
    expect(html).toContain('Context window');
    expect(html).toContain('Recovery');
  });

  it('labels built-in key actions clearly and resolves their target on the host', async () => {
    const outcome = { kind: 'ok', text: 'Done.' } as const;
    const saveProviderKey = vi.fn(async () => outcome);
    const removeProviderKey = vi.fn(async () => outcome);
    const testConnection = vi.fn(async () => outcome);
    const provider = {
      providerId: 'unode', connectionId: 'unode', name: 'Unode', revision: 1,
      apiKeySecretName: 'UNODE_API_KEY', hasApiKey: true, canManageApiKey: true,
      authKind: 'api-key', catalogKind: 'openai-models',
      presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'Unode', setup: { kind: 'api-key', actionLabel: 'Set API key' } },
    };
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [provider], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {},
      saveProviderKey, removeProviderKey, testConnection,
    });

    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Remove key</button>'));
    const html = state.panel.webview.html;
    expect(html).toContain('>Test</button>');
    expect(html).toContain('>Replace key…</button>');
    expect(html).not.toContain('data-command="deleteKey"');
    expect(html).not.toContain('>Test connection</button>');
    for (const [action, handler] of Object.entries({ saveProviderKey, removeProviderKey, testConnection })) {
      await state.onMessage?.({ ...providerClick('unode', action, 1), action, baseUrl: 'https://irrelevant.example' });
      expect(handler).toHaveBeenCalledExactlyOnceWith(provider);
    }
    await state.onMessage?.({ ...providerClick('forged', 'forged3', 1), action: 'testConnection' });
    expect(testConnection).toHaveBeenCalledOnce();
  });

  it('renders Claude Headless as selectable and persists only rendered provider ids', async () => {
    let defaultProvider = 'unode';
    const setDefaultProvider = vi.fn(async (providerId: string) => { defaultProvider = providerId; });

    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          providers: [
            { providerId: 'unode', name: 'Unode', apiKeySecretName: 'UNODE_API_KEY', hasApiKey: true, authKind: 'api-key', presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'Your Unode connection', privacySummary: 'Prompt data goes to Unode.', setup: { kind: 'api-key', actionLabel: 'Set API key' } } },
            { providerId: 'anthropic', name: 'Claude Headless', hasApiKey: false, authKind: 'claude-cli', presentation: { runtimeLabel: 'Claude Headless', billingLabel: 'Your Claude account', setup: { kind: 'cli', actionLabel: 'Set up Claude Headless', installCommand: 'npm install -g @anthropic-ai/claude-code', loginCommand: 'claude auth login' } } },
          ],
          mcpServers: [],
        }),
      } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      getDefaultProvider: () => defaultProvider,
      setDefaultProvider,
    });

    await vi.waitFor(() => {
      expect(state.panel.webview.html).toContain('data-provider-section="provider:anthropic"');
      expect(state.panel.webview.html).toContain('data-command="saveNewWorkDefault" data-provider-action');
    });

    const initialHtml = state.panel.webview.html;
    await state.onMessage?.(defaultClick('agents', 'anthropic', 1));
    expect(setDefaultProvider).toHaveBeenCalledWith('anthropic', { connectionId: 'anthropic', revision: undefined });
    const patch = state.panel.webview.postMessage.mock.calls.find(([msg]: [any]) => msg.command === 'providerSections')[0];
    expect(patch.sections.find((section: any) => section.key === 'provider:anthropic').html).toContain('Default for new agents');
    expect(state.panel.webview.html).toBe(initialHtml);
    expect(providerResults()).toEqual([expect.objectContaining({ kind: 'ok', text: 'Saved.' })]);

    await state.onMessage?.(defaultClick('agents', 'not-rendered', patch.generation));
    expect(setDefaultProvider).toHaveBeenCalledTimes(1);
  });

  it('gives a CLI-auth provider a setup action, and reaching it invokes the dep', async () => {
    const openSetup = vi.fn(async () => ({ kind: 'ok' as const, text: 'Type Enter in the terminal to sign in.' }));
    const testConnection = vi.fn();

    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          providers: [
            { providerId: 'anthropic', name: 'Claude Headless', hasApiKey: false, authKind: 'claude-cli', catalogKind: 'claude-cli', presentation: { runtimeLabel: 'Claude Headless', billingLabel: 'Your Claude account', setup: { kind: 'cli', actionLabel: 'Set up Claude Headless', installCommand: 'npm install -g @anthropic-ai/claude-code', loginCommand: 'claude auth login' } } },
          ],
          mcpServers: [],
        }),
      } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      externalCliAction: openSetup,
      cliUpdateRow: () => cliRow(),
      testConnection,
    });

    await vi.waitFor(() => {
      expect(state.panel.webview.html).toContain('data-command="signInExternalCli"');
    });
    // Anthropic is the only provider in this snapshot, so a `setKey` button anywhere in the HTML would mean
    // the CLI-auth card is prompting for a key it never stores.
    expect(state.panel.webview.html).not.toContain('data-command="setKey"');
    expect(state.panel.webview.html).not.toContain('data-command="testConnection"');

    await state.onMessage?.({ ...providerClick('anthropic'), action: 'signInExternalCli', cliGeneration: '12' });
    await state.onMessage?.({ command: 'testConnection', providerId: 'anthropic' });
    expect(openSetup).toHaveBeenCalledExactlyOnceWith('anthropic', 'signInExternalCli', 12);
    expect(testConnection).not.toHaveBeenCalled();
  });

  it('renders Codex Headless as Coming soon and never offers setup or default selection', async () => {
    const openedConnections: string[] = [];

    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          providers: [
            { providerId: 'codex', name: 'Codex Headless', hasApiKey: false, authKind: 'codex-cli', availability: 'coming-soon', availabilityMessage: 'Codex Headless is coming soon and is not available in this release.', presentation: { runtimeLabel: 'Codex Headless', billingLabel: 'Your OpenAI account', setup: { kind: 'cli', actionLabel: 'Set up Codex Headless', installCommand: 'npm install -g @openai/codex', loginCommand: 'codex login', requiredSetting: 'unode.codexCliPath' } } },
          ],
          mcpServers: [],
        }),
      } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      openConnectionSetup: (id: string) => { openedConnections.push(id); },
    });

    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Coming soon'));
    const html = state.panel.webview.html;
    expect(html).toContain('Codex Headless is coming soon');
    expect(html).not.toContain('data-command="openConnectionSetup"');
    expect(html).not.toContain('data-command="setDefaultProvider"');
    expect(html).not.toContain('npm install -g @openai/codex');
    expect(html).not.toContain('codex login');

    await state.onMessage?.({ command: 'openConnectionSetup', providerId: 'codex' });
    await state.onMessage?.(providerClick('codex'));
    expect(providerResults()).toEqual([expect.objectContaining({ kind: 'stale' })]);
    expect(openedConnections).toEqual([]);
  });

  it('renders resolved model defaults and role-tier defaults without changing blank option values', async () => {
    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          providers: [
            { providerId: 'roam', name: 'Roam', apiKeySecretName: 'ROAM_API_KEY', hasApiKey: true, authKind: 'api-key', presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'Your Roam connection', privacySummary: 'Prompt data goes to Roam.', setup: { kind: 'api-key', actionLabel: 'Set API key' } } },
          ],
          mcpServers: [],
        }),
      } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      listAgentTunings: () => [{
        id: 'a1',
        name: 'Dev',
        role: 'senior-dev',
        providerId: 'roam',
        backend: 'openai-compat',
        model: 'deepseek-v4-pro',
      }],
      getSmartMode: () => ({
        enabled: true,
        defaultTier: 'economy',
        roleTiers: {},
        taskTierHints: {},
        modelTiers: {
          premium: { roam: 'claude-opus-4-8' },
          standard: { roam: 'deepseek-v4-pro' },
          economy: { roam: 'deepseek-v4-flash' },
        },
        providerIds: ['roam'],
      }),
      modelParamDefaultLabels: () => ({
        temperature: '0.2',
        topP: '0.9',
        maxTokens: '8192',
        presencePenalty: 'provider default',
        frequencyPenalty: 'provider default',
        reasoningEffort: 'high',
        responseFormat: 'json_object',
        stream: 'off',
        thinking: 'provider default',
        toolChoice: 'provider default',
        stop: 'provider default',
        contextWindow: '1048576',
      }),
    });

    await vi.waitFor(() => {
      expect(state.panel.webview.html).toContain('high (default)');
    });

    expect(state.panel.webview.html).toContain('<option value="" selected>high (default)</option>');
    expect(state.panel.webview.html).toContain('<option value="" selected>json_object (default)</option>');
    expect(state.panel.webview.html).toContain('<option value="" selected>off (default)</option>');
    expect(state.panel.webview.html).toContain('standard (role default)');
    expect(state.panel.webview.html).toContain('placeholder="0.2 (default)"');
    expect(state.panel.webview.html).toContain('placeholder="Provider default"');
    expect(state.panel.webview.html).toContain('placeholder="8192 (default)"');
    expect(state.panel.webview.html).toContain('placeholder="1048576"');
    expect(state.panel.webview.html).not.toContain('Default (medium)');
    expect(state.panel.webview.html).not.toContain('Default (text)');
    expect(state.panel.webview.html).not.toContain('provider default (default)');
  });

  it('keeps Codex tuning values editable and explains which fields reach the CLI', async () => {
    const setAgentTuning = vi.fn(async () => {});
    const tuning = {
      id: 'codex-agent', name: 'Codex reviewer', role: 'reviewer', providerId: 'codex', backend: 'codex' as const,
      model: 'codex-cli-default', modelParams: { temperature: 0.4, reasoning_effort: 'high' },
      allowedModelParamKeys: ['reasoning_effort'],
    };
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      listAgentTunings: () => [tuning],
      setAgentTuning,
    });

    await vi.waitFor(() => {
      expect(state.panel.webview.html).toContain('This CLI can carry Reasoning Effort. Other model parameters are saved for API connections.');
    });
    const html = state.panel.webview.html;
    expect(html).toContain('data-field-wrap><label title="Sampling randomness, 0-2.">Temperature');
    expect(html).toContain('data-field="reasoning_effort"');
    expect(html).toContain('data-field="temperature"');

    await state.onMessage?.({
      command: 'saveTuning', agentId: 'codex-agent', params: { temperature: 0.7 }, contextWindowTokens: 128000,
    });
    expect(setAgentTuning).toHaveBeenCalledExactlyOnceWith('codex-agent', { temperature: 0.7 }, 128000);
  });

  it('routes custom gateway actions only to a rendered opaque custom connection', async () => {
    const customId = 'custom:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const secretRef = 'custom-gateway:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:cccccccccccccccccccccccccccccccc';
    const provider = {
      providerId: customId, connectionId: customId, revision: 3, name: 'Personal Gateway',
      apiKeySecretName: secretRef, hasApiKey: true, canManageApiKey: false,
      authKind: 'api-key', catalogKind: 'openai-models', billingKind: 'custom-account',
      baseUrl: 'https://gateway.example/v1',
      presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'Custom account', setup: { kind: 'api-key', actionLabel: 'Set API key' } },
    };
    const actions = ['testConnection', 'saveProviderKey', 'removeProviderKey', 'editCustomGateway', 'archiveCustomGateway'];
    const handlers = Object.fromEntries(actions.map(action => [action, vi.fn(async () => ({ kind: 'ok', text: 'Done.' } as const))]));
    const setDefaultProvider = vi.fn(async () => {});
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [provider], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {},
      addCustomGateway: async () => ({ kind: 'ok', text: 'Gateway added.' }),
      ...handlers, setDefaultProvider,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Add custom gateway'));
    const html = state.panel.webview.html;
    const actionRow = html.match(/<div class="actions" style="margin-top:10px">([^]*?)<\/div>/)?.[1] ?? '';
    expect(Array.from(actionRow.matchAll(/data-command="([^"]+)"/g), match => match[1])).toEqual(actions);
    expect(html).toContain(`data-provider-section="provider:${customId}"`);
    expect(html).toContain('Key: <span class="provider-key-set">set</span>');
    expect(html).toContain(`data-credential-display="${customId}">Checking credential…</div>`);
    expect(html).toContain('Endpoint: https://gateway.example/v1');
    expect(html).not.toContain('Load models');
    expect(html).not.toContain('data-command="manageMediaCapabilities"');
    expect(html).not.toContain(secretRef);
    for (const action of actions) {
      await state.onMessage?.({ ...providerClick(customId, action, 3), action });
      expect(handlers[action]).toHaveBeenCalledExactlyOnceWith(provider);
    }
    await state.onMessage?.(defaultClick('agents', customId, 1, 'custom-default'));
    expect(setDefaultProvider).toHaveBeenCalledWith(customId, { connectionId: customId, revision: 3 });
  });

  it('does not load Smart models when a restored panel renders and requests only the focused provider', async () => {
    const listModels = vi.fn(async () => []);
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      listModels,
      getSmartMode: () => ({
        enabled: true,
        defaultTier: 'standard',
        roleTiers: {},
        taskTierHints: {},
        modelTiers: { premium: {}, standard: {}, economy: {} },
        providerIds: ['codex'],
      }),
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('requestedSmartModels'));
    expect(listModels).not.toHaveBeenCalled();
    expect(state.panel.webview.html).toContain("document.addEventListener('focusin'");
    expect(state.panel.webview.html).not.toContain('for (const p of smartProviders) vscode.postMessage');
  });

  it('uses a registry display name for custom agent and Smart Mode presentation', async () => {
    const customId = 'custom:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          providers: [{
            providerId: customId, connectionId: customId, name: 'Personal Gateway', hasApiKey: true,
            canManageApiKey: false, authKind: 'api-key', billingKind: 'custom-account',
            presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'Custom account', privacySummary: 'Prompt data goes to this endpoint.', setup: { kind: 'api-key', actionLabel: 'Set API key' } },
          }],
          mcpServers: [],
        }),
      } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      displayNameForProviderId: (providerId: string) => providerId === customId ? 'Personal Gateway' : providerId,
      listAgentTunings: () => [{ id: 'a1', name: 'Developer', role: 'developer', providerId: customId, backend: 'openai-compat' as const, model: 'model-a' }],
      getSmartMode: () => ({
        enabled: true, defaultTier: 'standard', roleTiers: {}, taskTierHints: {},
        modelTiers: { premium: {}, standard: {}, economy: {} }, providerIds: [customId],
      }),
    });

    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Personal Gateway'));
    expect(state.panel.webview.html).toContain(`title="${customId}"`);
    expect(state.panel.webview.html).toContain('no Personal Gateway model');
  });

  it('v0.9.100 R2: Smart Mode rows read a typed role\'s tier override by own entry only', async () => {
    const customId = 'custom:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const agentRow = (id: string, role: string) => ({ id, name: `Agent ${id}`, role, providerId: customId, backend: 'openai-compat' as const, model: 'model-a' });
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      displayNameForProviderId: () => 'Gateway',
      listAgentTunings: () => [agentRow('a', 'constructor'), agentRow('b', 'toString'), agentRow('c', '__proto__'), agentRow('d', 'System Integrator')],
      getSmartMode: () => ({
        // Settings JSON gives `__proto__` as an ordinary own key.
        enabled: true, defaultTier: 'standard', roleTiers: JSON.parse('{"__proto__":"premium","System Integrator":"economy"}'), taskTierHints: {},
        modelTiers: { premium: {}, standard: {}, economy: {} }, providerIds: [customId],
      }),
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-smart-role="System Integrator"'));
    const html = state.panel.webview.html;
    const row = (role: string) => html.slice(html.indexOf(`data-smart-role="${role}"`)).split('</select>')[0];
    for (const role of ['constructor', 'toString']) {
      expect(row(role)).toContain('no Gateway model for “standard”');
      expect(row(role)).toContain('<option value="" selected>');
    }
    expect(row('__proto__')).toContain('no Gateway model for “premium”');
    expect(row('__proto__')).toContain('<option value="premium" selected>');
    expect(row('System Integrator')).toContain('<option value="economy" selected>');
    expect(html).not.toContain('native code');
  });
});


describe('Providers result and refresh contract', () => {
  it.each(['current', 'available', 'missing', 'failed', 'declined'] as const)('settles both CLI cards in the %s state through the shipped script', async stateName => {
    const ids = ['codex-cli', 'claude-cli'] as const;
    const profiles = new EffectiveConnectionRegistry().profiles.filter(p => ids.some(id => id === p.id));
    const providers = profiles.map(p => ({
      providerId: p.id, connectionId: p.id, revision: p.revision, name: p.presentation.displayName,
      authKind: p.authKind, availability: p.availability, presentation: p.presentation, hasApiKey: false,
    }));
    const variants = {
      current: { status: 'Up to date', check: 'Up to date.', kind: 'ok' },
      available: { status: 'Update available', check: 'Latest 1.3.0 - update available.', kind: 'ok' },
      missing: { status: 'Not found', check: 'Program not found.', kind: 'no-change' },
      failed: { status: "Can't check: npm did not answer", check: "Couldn't look up the latest version: npm did not answer.", kind: 'error', reason: 'npm did not answer' },
      declined: { status: "Can't check: access was declined", check: "Couldn't look up the latest version: access was declined.", kind: 'denied', reason: 'access was declined' },
    } as const;
    const variant = variants[stateName];
    const cases = [
      { action: 'checkExternalCli', busy: 'Checking…', text: variant.check, kind: variant.kind },
      { action: 'chooseExternalCli', busy: 'Choosing…', text: 'Cancelled.', kind: 'cancelled' },
      { action: 'signInExternalCli', busy: 'Opening…', text: 'Type Enter in the terminal to sign in.', kind: 'ok' },
      ...(stateName === 'missing' ? [{ action: 'openCliInstallHelp', busy: 'Opening…', text: 'Opened the install instructions.', kind: 'ok' }]
        : stateName === 'current' ? [] : [{ action: 'updateExternalCli', busy: 'Opening…', text: 'Copied the update command.', kind: 'ok' }]),
    ];
    const externalCliAction = vi.fn<NonNullable<SettingsPanelDeps['externalCliAction']>>();
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers, mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {},
      externalCliAction, cliUpdateRow: () => cliRow(stateName, 'reason' in variant ? variant.reason : undefined),
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Command-line tools'));
    const html: string = state.panel.webview.html;
    expect(html.match(/<h3 title="Claude or Codex programs on this computer\.">Command-line tools<\/h3>/g)).toHaveLength(1);
    expect(html.match(/<button[^>]*data-command="chooseExternalCli"[^>]*title="Choose from the programs on this computer\."[^>]*>Choose program…<\/button>/g))
      .toHaveLength(2);
    expect(html).toContain('<strong>Status:</strong> ' + variant.status);
    expect(html).toContain(stateName === 'missing' ? '<strong>Program:</strong> not found' : '<code>/fixture/cli</code> (1.2.3)');
    expect(html).toContain('<details><summary>Details</summary>');
    const view = page(html);
    for (const id of ids) {
      const card = view.section(id);
      expect(card.button('updateExternalCli')?.textContent).toBe(stateName === 'available' ? 'Update…'
        : stateName === 'failed' || stateName === 'declined' ? 'How to update…' : undefined);
      for (const { action, busy, text, kind } of cases) {
        const button = card.button(action);
        const label = button.textContent;
        const before = providerResults().length;
        let finish!: (value: Awaited<ReturnType<NonNullable<SettingsPanelDeps['externalCliAction']>>>) => void;
        externalCliAction.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const click = view.click(button);
        expect(button).toMatchObject({ disabled: true, textContent: busy });
        const posted = view.posted.length;
        view.click(button);
        expect(view.posted).toHaveLength(posted);
        const pending = state.onMessage!(click);
        expect(externalCliAction).toHaveBeenLastCalledWith(id, action, 12);
        expect(providerResults()).toHaveLength(before);
        finish({ kind: kind as 'ok' | 'cancelled' | 'denied' | 'no-change' | 'error', text });
        await pending;
        const replies = providerResults().slice(before);
        expect(replies).toEqual([expect.objectContaining({ kind, text, cardId: 'provider:' + id })]);
        view.deliver(replies[0]);
        expect(button).toMatchObject({ disabled: false, textContent: label });
        expect(card.line.textContent).toBe(text);
      }
    }
    const click = view.click(view.section('codex-cli').button('checkExternalCli'));
    const before = externalCliAction.mock.calls.length;
    await state.onMessage!({ ...click, cliGeneration: '11' });
    expect(externalCliAction).toHaveBeenCalledTimes(before);
    expect(providerResults().at(-1)).toMatchObject({ kind: 'stale' });
  });

  function fixture(save: NonNullable<SettingsPanelDeps['setDefaultProvider']>, reportProblem = vi.fn()) {
    const registry = new EffectiveConnectionRegistry();
    let providers = registry.profiles.filter(p => ['unode', 'claude-cli', 'codex-cli'].includes(p.id)).map(p => ({
      providerId: p.id, connectionId: p.id, revision: p.revision, name: p.presentation.displayName,
      authKind: p.authKind, availability: p.availability, presentation: p.presentation, hasApiKey: false, canManageApiKey: false,
    }));
    const logProviderActionError = vi.fn();
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers, mcpServers: [], registryRevision: 0 }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {}, cliUpdateRow: () => cliRow(),
      externalCliAction: async (id) => {
        const result = await save(id, { connectionId: id, revision: 1 });
        return result === 'no-change' ? { kind: 'no-change', text: 'Up to date.' } : { kind: 'ok', text: 'Checked.' };
      },
      reportProblem, logProviderActionError,
    });
    return {
      reportProblem, logProviderActionError,
      revise(id: string, change: Partial<(typeof providers)[number]>) {
        providers = providers.map(p => p.providerId === id ? { ...p, ...change } : p);
      },
      remove(id: string) { providers = providers.filter(p => p.providerId !== id); },
    };
  }

  // Model only the DOM operations this test needs. Commands, results and patches all run the shipped script.
  function page(html: string, saved?: unknown) {
    let active: any;
    let scroll = 0;
    let clickId = 0;
    const sections: any[] = [];
    const fallback = feedback();
    const parent = { insertBefore(section: any, next: any) {
      if (sections.includes(section)) section.remove();
      sections.splice(next ? sections.indexOf(next) : sections.length, 0, section);
    } };
    function feedback() {
      const line = { textContent: '' };
      const report = { tagName: 'BUTTON', dataset: { command: 'reportProviderProblem', providerAction: '', providerReport: '' }, hidden: true,
        textContent: 'Report a problem', closest: () => section };
      const section = { line, report, dataset: {} as Record<string, string>, focus: () => { active = section; }, closest: () => section,
        get nextElementSibling() { return sections[0] ?? null; },
        querySelector: (selector: string) => selector === '[data-provider-result]' ? line : selector === '[data-provider-report]' ? report : null };
      return section;
    }
    function makeSection() {
      const result = feedback();
      let markup = '';
      let buttons: any[] = [];
      let hint: { textContent: string; hidden: boolean } | undefined;
      let detail = makeDetail();
      function makeDetail() {
        return { id: 'fixture-details', open: false };
      }
      const content = {
        querySelector: () => undefined,
        set innerHTML(value: string) {
          if (buttons.includes(active)) active = undefined;
          markup = value;
          const hintText = markup.match(/data-default-hint[^>]*>([^<]*)<\/p>/)?.[1];
          hint = hintText === undefined ? undefined : { textContent: hintText, hidden: false };
          const options = [...markup.matchAll(/<option value="([^"]*)"[^>]*data-help="([^"]*)"/g)];
          buttons = Array.from(markup.matchAll(/<(button|a|input|select)\b([^>]*\bdata-command="[^"]+"[^>]*)>(?:([^<]*)<\/\1>)?/g),
            ([, tag, attrs, label]) => {
              const dataset = Object.fromEntries([...attrs.matchAll(/data-([\w-]+)(?:="([^"]*)")?/g)]
                .map(([, key, value]) => [key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), value ?? '']));
              const button = {
                tagName: tag.toUpperCase(), id: attrs.match(/\bid="([^"]+)"/)?.[1] ?? '', textContent: label ?? '',
                disabled: /(^|\s)disabled(\s|$)/.test(attrs), value: dataset.savedValue, dataset,
                title: attrs.match(/\btitle="([^"]*)"/)?.[1] ?? '',
                get selectedOptions() { return options.filter(([, optionValue]) => optionValue === this.value)
                  .map(([, , help]) => ({ dataset: { help } })); },
                setAttribute: () => {}, removeAttribute: () => {},
                getAttribute: () => null, focus: () => { active = button; },
                closest: (selector: string) => selector === 'select[data-provider-action]' && tag !== 'select' ? null : section,
              };
              return button;
            });
          detail = makeDetail();
        },
      };
      const section = {
        ...result, content, focus: () => { active = section; }, closest: () => section,
        get detail() { return detail; },
        get nextElementSibling() { return sections[sections.indexOf(section) + 1] ?? null; },
        get height() { return markup.includes('Expanded Unode') ? 140 : 100; },
        getBoundingClientRect() {
          const top = sections.slice(0, sections.indexOf(section)).reduce((sum, el) => sum + el.height, 0) - scroll;
          return { top, bottom: top + section.height };
        },
        remove() {
          if (active === section || buttons.includes(active)) active = undefined;
          sections.splice(sections.indexOf(section), 1);
        },
        get controls() { return buttons; },
        button(command: string) { return buttons.find(button => button.dataset.command === command); },
        get hint() { return hint; },
        querySelector: (selector: string) => selector === '[data-provider-content]' ? content
          : selector === '[data-default-hint]' ? hint
          : selector === 'select[data-default-help]' ? buttons.find(button => button.tagName === 'SELECT') : result.querySelector(selector),
        querySelectorAll: (selector: string) => selector === 'details' ? [detail]
          : selector === '[data-provider-action]' ? [...buttons.filter(button => button.dataset.providerAction !== undefined), result.report]
          : selector.startsWith('button,') ? buttons : [],
      };
      result.report.closest = () => section as any;
      return section;
    }
    const parts = html.split(/<div data-provider-section="([^"]+)" data-provider-version="(\d+)" tabindex="-1">/);
    for (let index = 1; index < parts.length; index += 3) {
      const section = makeSection();
      section.dataset.providerSection = parts[index];
      section.dataset.providerVersion = parts[index + 1];
      section.content.innerHTML = parts[index + 2].split('</div><p class="meta" data-provider-result')[0];
      sections.push(section);
    }
    const fixtureHtml = html.replace(/<script nonce="[^"]+">/, '$&\nwindow.installProvidersFixture(document, window);');
    const browser = bootWebviewScript(fixtureHtml, {
      state: saved,
      window: {
        crypto: { randomUUID: () => 'click-' + ++clickId },
        scrollTo: (_x: number, y: number) => { scroll = y; },
        installProvidersFixture(document: Document, window: Window) {
          const getElement = document.getElementById;
          Object.defineProperty(document, 'getElementById', { value: (id: string) => id === 'providers' ? parent
            : id === 'providers-fallback' ? fallback : id === 'spend-save' ? null : getElement(id) });
          Object.defineProperty(document, 'activeElement', { get: () => active });
          Object.defineProperty(window, 'scrollY', { get: () => scroll });
        },
      },
      document: {
        createElement: makeSection,
        querySelectorAll: selector => selector === '#providers > [data-provider-section]' ? sections : [],
      },
    });
    return {
      sections,
      section: (id: string) => sections.find(section => section.dataset.providerSection === 'provider:' + id || section.dataset.providerSection === id),
      click(button: any, value?: string) {
        const selectors: Record<string, string> = { A: 'a[data-provider-action]', INPUT: 'input[data-managed-action]',
          SELECT: 'select[data-provider-action]', BUTTON: 'button[data-command]' };
        const event = button.tagName === 'SELECT' ? 'change' : 'click';
        if (event === 'change') button.value = value;
        for (const listener of browser.listeners[event] ?? []) {
          listener({ preventDefault: () => {}, target: {
            matches: () => false, closest: (selector: string) => selector === selectors[button.tagName] ? button : null,
          } });
        }
        return browser.postedMessages.at(-1);
      },
      deliver(message: any) { for (const listener of browser.listeners.message ?? []) listener({ data: message }); },
      get state() { return browser.savedStates.at(-1); },
      get posted() { return browser.postedMessages; },
      get active() { return active; },
      get scroll() { return scroll; },
      set scroll(value) { scroll = value; },
      fallback,
    };
  }

  it('updates the saved Defaults selection and both help surfaces, with a problem taking priority', async () => {
    let selected = 'off';
    let problem: string | undefined;
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {},
      getNewWorkDefaults: async () => ({ canUseUnode: false, rows: [{
        id: 'transcription', label: 'Transcription', selected, hint: problem,
        options: [{ value: 'off', label: 'None', help: 'No transcription.' },
          { value: 'chat', label: 'Unode · fixture · chat audio', help: 'Chat model that listens to audio.' }],
      }] }),
      saveNewWorkDefault: async (_id, value) => {
        selected = value;
        return { kind: 'ok', text: 'Saved.', refresh: true };
      },
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-provider-section="default:transcription"'));
    const view = page(state.panel.webview.html);
    const row = () => view.section('default:transcription');
    const expectHelp = (value: string, text: string) => {
      expect(row().controls[0]).toMatchObject({ value, title: text });
      expect(row().hint).toMatchObject({ textContent: text, hidden: false });
    };
    expectHelp('off', 'No transcription.');
    const click = view.click(row().controls[0], 'chat');
    expectHelp('off', 'No transcription.');
    await state.onMessage!(click);
    view.deliver(providerResults().at(-1));
    view.deliver(patches().at(-1));
    expectHelp('chat', 'Chat model that listens to audio.');
    problem = 'Key problem on Unode - fix it above.';
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(patches().at(-1)?.sections.find((section: any) => section.key === 'default:transcription')?.html).toContain(problem));
    view.deliver(patches().at(-1));
    expectHelp('chat', problem);
  });

  const patches = () => state.panel.webview.postMessage.mock.calls.map(([msg]: [any]) => msg)
    .filter((msg: any) => msg.command === 'providerSections');
  const mounted = async () => {
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-provider-section="provider:claude-cli"'));
    return state.panel.webview.html as string;
  };

  it.each([
    ['unode', false, 'getProviderKey', 'Opening…', 'Cancelled.', 'cancelled'],
    ['unode', false, 'saveProviderKey', 'Saving…', 'Saved. Works - 2 models.', 'ok'],
    ['roam', false, 'getProviderKey', 'Opening…', 'Opened the key page.', 'ok'],
    ['roam', true, 'openProviderPrices', 'Opening…', 'Opened prices.', 'ok'],
    ['roam', true, 'testConnection', 'Testing…', 'Works - 0 models.', 'ok'],
    ['roam', true, 'testConnection', 'Testing…', 'Not tested: you declined access to ai.weroam.xyz.', 'denied'],
    ['roam', true, 'testConnection', 'Testing…', 'Key rejected (401).', 'error'],
    ['roam', true, 'testConnection', 'Testing…', 'Server returned HTTP 503.', 'error'],
    ['roam', true, 'testConnection', 'Testing…', "Can't reach the server.", 'error'],
    ['roam', true, 'testConnection', 'Testing…', 'The server returned an invalid model list.', 'error'],
    ['roam', true, 'testConnection', 'Testing…', 'This card was out of date and has been refreshed. Click again.', 'stale'],
    ['roam', true, 'testConnection', 'Testing…', 'No key set.', 'no-change'],
    ['roam', true, 'saveProviderKey', 'Saving…', 'Saved. Key rejected (401).', 'error'],
    ['roam', true, 'removeProviderKey', 'Removing…', 'Cancelled.', 'cancelled'],
    ['roam', true, 'removeProviderKey', 'Removing…', 'Key removed.', 'ok'],
    ['custom:lab', false, 'saveProviderKey', 'Saving…', 'Saved. Works - 1 model.', 'ok'],
    ['custom:lab', false, 'editCustomGateway', 'Editing…', 'Gateway saved.', 'ok'],
    ['custom:lab', false, 'archiveCustomGateway', 'Removing…', 'Cancelled.', 'cancelled'],
    ['custom:lab', true, 'testConnection', 'Testing…', 'Works - 2 models.', 'ok'],
    ['custom:lab', true, 'saveProviderKey', 'Saving…', 'Saved. The connection changed before it could be tested.', 'stale'],
    ['custom:lab', true, 'removeProviderKey', 'Removing…', 'Key removed.', 'ok'],
    ['custom:lab', true, 'editCustomGateway', 'Editing…', 'Could not complete this action.', 'error'],
    ['custom:lab', true, 'archiveCustomGateway', 'Removing…', 'Gateway removed.', 'ok'],
    ['add-gateway', false, 'addCustomGateway', 'Saving…', 'Gateway added.', 'ok'],
  ] as const)('settles %s key=%s action=%s with %s then %s', async (id, hasApiKey, action, busy, message, kind) => {
    const builtin = new EffectiveConnectionRegistry().connectionProfile(id === 'unode' ? 'unode' : 'roam')!;
    const provider = {
      providerId: id, connectionId: id, revision: 1, name: id === 'custom:lab' ? 'Lab' : builtin.presentation.displayName,
      authKind: 'api-key', catalogKind: 'openai-models', availability: 'available',
      presentation: builtin.presentation, hasApiKey, canManageApiKey: true, apiKeySecretName: 'host-only-reference',
    };
    const handler = vi.fn(async () => {
      if (message === 'Could not complete this action.') throw new Error('synthetic error');
      return { kind, text: message };
    });
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: id === 'add-gateway' ? [] : [provider], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {},
      getProviderKey: handler, saveProviderKey: handler, removeProviderKey: handler, testConnection: handler,
      addCustomGateway: handler, editCustomGateway: handler, archiveCustomGateway: handler,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Model services (API key)'));
    const view = page(state.panel.webview.html);
    const card = view.section(id);
    const button = card.button(action);
    const label = button.textContent;
    const click = view.click(button);
    expect(button).toMatchObject({ disabled: true, textContent: busy });
    expect(handler).not.toHaveBeenCalled();
    await state.onMessage!(click);
    const [reply] = providerResults();
    expect(providerResults()).toHaveLength(1);
    expect(reply).toMatchObject({ kind, text: message });
    view.deliver(reply);
    expect(button).toMatchObject({ disabled: false, textContent: label });
    expect(card.line.textContent).toBe(message);
    const cardMarkup = state.panel.webview.html.split('data-provider-section="' + click.cardId + '"')[1]
      ?.split(/data-provider-section=|<\/section>/)[0] ?? '';
    expect(cardMarkup).not.toContain('host-only-reference');
  });

  it('dispatches and settles every rendered Providers action across API, CLI and default states', async () => {
    const registry = new EffectiveConnectionRegistry();
    const make = (id: string, hasApiKey: boolean, override: Record<string, unknown> = {}) => {
      const profile = registry.profiles.find(p => p.id === id)!;
      return { providerId: id, connectionId: id, revision: profile.revision, name: profile.presentation.displayName,
        apiKeySecretName: profile.apiKeySecretName, hasApiKey, availability: profile.availability, authKind: profile.authKind,
        catalogKind: profile.catalogKind, canManageApiKey: true, presentation: profile.presentation, ...override };
    };
    const done = { kind: 'ok', text: 'Answered.' } as const;
    const exits: Array<ProviderActionOutcome | Error> = [
      done, { kind: 'no-change', text: 'Already set.' }, { kind: 'stale', text: 'Refresh and try again.' },
      { kind: 'cancelled', text: 'Cancelled.' }, { kind: 'denied', text: 'Permission declined.' },
      { kind: 'error', text: 'Key saved; the price coefficient could not be saved.' }, new Error('Fixture error'),
    ];
    const cliStates = [cliRow(), cliRow('available'), cliRow('missing'), cliRow('never', 'Lookup declined')];
    for (const [index, row] of cliStates.entries()) {
      const apiKey = index % 2 === 1;
      const customId = 'custom:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const custom = make('unode', !apiKey, { providerId: customId, connectionId: customId, name: 'Custom gateway',
        presentation: { ...make('unode', true).presentation, pricingUrl: undefined, signupUrl: undefined } });
      const providers = [make('unode', apiKey), make('roam', !apiKey), custom, make('claude-cli', false), make('codex-cli', false)];
      let next: ProviderActionOutcome | Error = done;
      const run = vi.fn(async () => { if (next instanceof Error) throw next; return next; });
      const defaultAgent = vi.fn(async () => { if (next instanceof Error) throw next; return next.kind === 'stale' ? 'stale' as const : next.kind === 'no-change' ? 'no-change' as const : undefined; });
      const report = vi.fn();
      const rows = (['image', 'transcription', 'replies', 'voice'] as const).map(id => ({
        id, label: id, selected: '', options: [{ value: '', label: 'Not chosen', disabled: true },
          { value: 'off', label: 'Off' }, { value: 'fixture-model', label: 'Model' }],
      }));
      SettingsPanel.createOrShow({} as any, {
        bridge: { getSnapshot: async () => ({ providers, mcpServers: [] }) } as any,
        promptAndStoreSecret: async () => false, openTeamFile: () => {}, reportProblem: report,
        cliUpdateRow: () => row, externalCliAction: run,
        getProviderKey: run, saveProviderKey: run, removeProviderKey: run, testConnection: run,
        addCustomGateway: run, editCustomGateway: run, archiveCustomGateway: run,
        getDefaultProvider: () => 'unode', setDefaultProvider: defaultAgent,
        getNewWorkDefaults: async () => ({ canUseUnode: apiKey, rows }), saveNewWorkDefault: run, useUnodeDefaults: run,
      });
      const html = await mounted();
      const view = page(html);
      const controls = view.sections.flatMap(section => section.controls.map((control: any) => ({ section, control })));
      const rendered = html.split('id="providers"')[1].split(/<section |<div class="section/)[0];
      const visible = [...rendered.matchAll(/<(?:button|a|select|input)\b([^>]*data-command="([^"]+)"[^>]*)>/g)]
        .filter(([, attrs]) => !/\shidden(?:\s|$)/.test(attrs));
      expect(controls.map(({ control }) => control.dataset.command).sort()).toEqual(visible.map(([, , command]) => command).sort());
      expect(controls.every(({ control }) => control.dataset.providerAction !== undefined)).toBe(true);
      expect(view.section(customId).controls.map((control: any) => control.dataset.command)).toContain('editCustomGateway');
      expect(view.section('default:agents').controls).toHaveLength(1);
      expect(!!view.section('defaults-unode')).toBe(apiKey);

      for (const { section, control } of controls) {
        const name = control.dataset.command;
        const agents = section.dataset.providerSection === 'default:agents';
        const link = control.tagName === 'A';
        for (const outcome of link ? [done, new Error('Could not open')] : agents ? [done, exits[1], exits[2], exits[6]] : exits) {
          next = outcome;
          if (name === 'openSetupGuide' && outcome instanceof Error) vi.mocked(commands.executeCommand).mockRejectedValueOnce(outcome);
          if (['openProviderPrices', 'getProviderKey'].includes(name) && section.dataset.providerSection !== 'provider:unode') {
            vi.mocked(vscodeEnv.openExternal).mockResolvedValueOnce(!(outcome instanceof Error) && outcome.kind === 'ok');
          }
          const before = providerResults().length;
          const beforePosted = view.posted.length;
          const message = view.click(control, agents ? 'claude-cli' : 'fixture-model') as any;
          expect(message).toMatchObject({ command: 'providerAction', action: name, cardId: section.dataset.providerSection });
          expect(control.disabled).toBe(true);
          expect(section.line.textContent).toMatch(/…$/);
          view.click(control, 'off');
          expect(view.posted).toHaveLength(beforePosted + 1);
          await state.onMessage!(message);
          await state.onMessage!(message);
          const replies = providerResults().slice(before);
          expect(replies, name).toHaveLength(1);
          expect(replies[0]).toMatchObject({ clickId: message.clickId, cardId: message.cardId });
          expect(replies[0].text).not.toBe('This action is unavailable.');
          view.deliver(replies[0]);
          expect(control.disabled).toBe(false);
          expect(section.line.textContent).toBe(replies[0].text);
        }
      }
      // A dynamically offered report follows the same path and must carry the clicked error's identity.
      const failed = view.section('default:replies');
      expect(failed.report.hidden).toBe(false);
      const reportClick = view.click(failed.report);
      expect(failed.report.disabled).toBe(true);
      await state.onMessage!(reportClick);
      expect(report).toHaveBeenCalledOnce();
      view.deliver(providerResults().at(-1));
      expect(failed.line.textContent).toBe('Opened the problem report.');
      state.onDispose?.();
    }
  });

  it('shows busy immediately, rejects duplicate clicks and settles each click once by card and click id', async () => {
    let release!: () => void;
    const save = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    fixture(save);
    const view = page(await mounted());
    const card = view.section('claude-cli');
    const button = card.button('checkExternalCli');
    const before = view.posted.length;
    const message = view.click(button);
    expect(button).toMatchObject({ disabled: true, textContent: 'Checking…' });
    expect(save).not.toHaveBeenCalled();
    view.click(button);
    expect(view.posted).toHaveLength(before + 1);
    const first = state.onMessage!(message);
    await state.onMessage!(message);
    expect(save).toHaveBeenCalledTimes(1);
    expect(providerResults()).toHaveLength(0);
    release();
    await first;
    await state.onMessage!(message);
    expect(providerResults()).toHaveLength(1);
    const [reply] = providerResults();
    expect(reply).toMatchObject({ clickId: 'click-1', cardId: 'provider:claude-cli', kind: 'ok', text: 'Checked.' });
    view.deliver({ ...reply, clickId: 'other-click' });
    view.deliver({ ...reply, cardId: 'provider:codex-cli' });
    expect(button.disabled).toBe(true);
    expect(card.line.textContent).toBe('Checking…');
    view.deliver(reply);
    expect(button).toMatchObject({ disabled: false, textContent: 'Check' });
    expect(card.line.textContent).toBe(reply.text);

    const next = view.click(button);
    const second = state.onMessage!(next);
    view.deliver({ ...reply, kind: 'stale', text: 'Old reply.' });
    expect(button.disabled).toBe(true);
    expect(card.line.textContent).toBe('Checking…');
    release();
    await second;
    expect(providerResults()).toHaveLength(2);
    view.deliver(providerResults()[1]);
    expect(button.disabled).toBe(false);
  });

  it('shows stale replies for forged, changed and removed cards and keeps the report route for errors', async () => {
    const save = vi.fn<NonNullable<SettingsPanelDeps['setDefaultProvider']>>()
      .mockResolvedValueOnce('no-change').mockRejectedValueOnce(new Error('synthetic write failure'));
    const host = fixture(save);
    const view = page(await mounted());
    const card = view.section('claude-cli');
    const click = () => view.click(card.button('checkExternalCli'));
    const send = async (msg: any) => { await state.onMessage!(msg); view.deliver(providerResults().at(-1)); };
    host.revise('claude-cli', { revision: 29 });
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    await send(click());
    expect(save).not.toHaveBeenCalled();
    expect(card.line.textContent).toBe('This card was out of date and has been refreshed. Click again.');
    view.deliver(patches().at(-1));

    card.dataset.providerSection = 'provider:forged';
    await send(click());
    expect(save).not.toHaveBeenCalled();
    expect(card.line.textContent).toContain('This card was out of date');
    card.dataset.providerSection = 'provider:claude-cli';
    await send({ ...(click() as ReturnType<typeof providerClick>), action: 'archiveCustomGateway' });
    expect(providerResults().at(-1).kind).toBe('denied');
    expect(save).not.toHaveBeenCalled();
    await send(click());
    expect(providerResults().at(-1).kind).toBe('no-change');
    expect(card.line.textContent).toBe('Up to date.');
    await send(click());
    expect(providerResults().at(-1).kind).toBe('error');
    expect(card.line.textContent).toBe('Could not complete this action.');
    expect(host.logProviderActionError).toHaveBeenCalledTimes(1);
    expect(card.report.hidden).toBe(false);
    await send(view.click(card.report));
    expect(host.reportProblem).toHaveBeenCalledTimes(1);

    const removedClick = click();
    card.focus();
    host.remove('claude-cli');
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(patches().at(-1).sections.some((section: any) => section.key === 'provider:claude-cli')).toBe(false));
    view.deliver(patches().at(-1));
    await send(removedClick);
    expect(save).toHaveBeenCalledTimes(2);
    expect(view.active).toBe(view.fallback);
    expect(view.fallback.line.textContent).toBe('This card was out of date and has been refreshed. Click again.');
  });

  it('retains scroll, focus, open Details, busy state and the result across keyed patches and a full render', async () => {
    const save = vi.fn(async () => {});
    const host = fixture(save);
    const html = await mounted();
    const view = page(html);
    const card = view.section('claude-cli');
    const codex = view.section('codex-cli');
    view.scroll = card.getBoundingClientRect().top + 25;
    const top = card.getBoundingClientRect().top;
    const beforeScroll = view.scroll;
    card.detail.open = true;
    const pending = view.click(card.button('checkExternalCli'));
    card.button('signInExternalCli').focus();
    const previousSetup = card.button('signInExternalCli');
    const unchanged = codex.button('checkExternalCli');
    host.revise('unode', { name: 'Expanded Unode' });
    host.revise('claude-cli', { name: 'Claude CLI (new label)' });
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(patches()).toHaveLength(1));
    const patch = patches()[0];
    view.deliver(patch);
    expect(state.panel.webview.html).toBe(html);
    expect(card.getBoundingClientRect().top).toBe(top);
    expect(view.scroll).toBe(beforeScroll + 40);
    expect(view.active).toBe(card.button('signInExternalCli'));
    expect(view.active).not.toBe(previousSetup);
    expect(card.detail.open).toBe(true);
    expect(codex.button('checkExternalCli')).toBe(unchanged);
    expect(card.button('checkExternalCli')).toMatchObject({ disabled: true, textContent: 'Checking…' });
    view.deliver({ ...patch, generation: patch.generation - 1, sections: [] });
    expect(view.section('claude-cli')).toBe(card);

    // Simulate a full reload while the webview is waiting for the matching terminal reply.
    await state.onMessage!({ command: 'refreshLocalApplications' });
    await state.onMessage!(pending);
    const reloaded = page(state.panel.webview.html, view.state);
    const reloadedCard = reloaded.section('claude-cli');
    expect(reloadedCard.button('checkExternalCli').disabled).toBe(true);
    expect(reloadedCard.detail.open).toBe(true);
    expect(reloadedCard.getBoundingClientRect().top).toBe(top);
    expect(reloaded.active).toBe(reloadedCard.button('signInExternalCli'));
    state.panel.webview.postMessage.mockClear();
    await state.onMessage!(reloaded.posted.find((msg: any) => msg.command === 'providersReady'));
    const [replay] = providerResults();
    reloaded.deliver(replay);
    for (const newer of patches()) reloaded.deliver(newer);
    expect(reloadedCard.button('checkExternalCli').disabled).toBe(false);
    expect(reloadedCard.line.textContent).toBe('Checked.');
    const mountedAgain = page(state.panel.webview.html, reloaded.state);
    expect(mountedAgain.section('claude-cli').line.textContent).toBe(reloadedCard.line.textContent);
  });

  it('falls back to one result notice when the panel closes during the save', async () => {
    vi.mocked(vscodeWindow.showInformationMessage).mockClear();
    let release!: () => void;
    const save = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    fixture(save);
    const view = page(await mounted());
    const action = state.onMessage!(view.click(view.section('claude-cli').button('checkExternalCli')));
    state.panel.dispose();
    release();
    await action;
    expect(providerResults()).toHaveLength(0);
    expect(vscodeWindow.showInformationMessage).toHaveBeenCalledExactlyOnceWith('Checked.');
  });
});

describe('S5 credential display boundary', () => {
  it('rejects slow lookups and refreshes equal masks, clear and route selection without exposing invented keys', async () => {
    const registry = new EffectiveConnectionRegistry();
    const first = 'fake-' + 'invented-alpha'.repeat(5) + '-end';
    const replacement = 'fake-' + 'invented-beta'.repeat(5) + '-end';
    const active = 'prev-' + 'invented-active'.repeat(5) + '-old';
    let key: string | undefined = first;
    let route = routeForConnectionId('roam', 'fixture', registry);
    let resolveSlow!: (rows: CredentialDisplayRow[]) => void;
    const slow = new Promise<CredentialDisplayRow[]>(resolve => { resolveSlow = resolve; });
    let lookup = 0;
    let failLookup = false;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = vi.fn();
    const snapshots = registry.profiles.filter(p => ['roam', 'openai', 'claude-cli'].includes(p.id)).map(p => ({
      providerId: p.id, connectionId: p.id, name: p.presentation.displayName, authKind: p.authKind,
      availability: p.availability, presentation: p.presentation, hasApiKey: true, canManageApiKey: true,
      apiKeySecretName: p.id === 'roam' ? 'ROAM<&>_API_KEY' : p.apiKeySecretName,
    }));
    try {
      SettingsPanel.createOrShow({} as any, {
        bridge: { getSnapshot: async () => ({ providers: snapshots, mcpServers: [] }), setConfig: store } as any,
        promptAndStoreSecret: async () => false, openTeamFile: () => {},
        getCredentialDisplays: async p => {
          if (p.providerId === 'roam' && ++lookup === 1) return slow;
          if (p.providerId === 'roam' && failLookup) throw new Error('invented lookup failure');
          const selected = p.providerId === route.connectionId;
          const display = await configuredCredentialDisplay(routeForConnectionId(p.providerId, 'fixture', registry), registry, 'win32', {}, {}, async () => selected ? key : undefined);
          return [credentialDisplayRow(p.providerId, display, selected && p.providerId === 'roam'
            ? { connectionId: 'roam', profileRevision: 1, generation: 7, credential: maskCredential(active) } : undefined)];
        },
      });
      await vi.waitFor(() => expect(lookup).toBe(1));
      const updates = () => state.panel.webview.postMessage.mock.calls.map(([m]: any[]) => m).filter((m: any) => m.command === 'credentialDisplays');
      const row = (id: string) => updates().at(-1).providers.find((p: any) => p.providerId === id).rows[0];
      const html = state.panel.webview.html;
      expect(updates()).toHaveLength(0);
      expect(html).toContain('<div class="meta" data-credential-display="roam">Checking credential\u2026</div>');
      expect(html).toContain('<div class="meta" data-credential-display="openai">Checking credential\u2026</div>');
      expect(html).not.toContain('Key name:');
      expect(html).not.toContain('ROAM&lt;&amp;&gt;_API_KEY');
      expect(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')).not.toContain('Credential identity unavailable');
      const rendered = ['Checking credential\u2026'];
      const slot = { dataset: { credentialDisplay: 'roam' }, replaceChildren: () => { rendered.length = 0; },
        appendChild: (line: { textContent: string }) => rendered.push(line.textContent) };
      const page = bootWebviewScript(html, { document: { querySelectorAll: selector =>
        selector === '[data-credential-display]' ? [slot] : [] } });
      const deliver = () => { for (const listener of page.listeners.message ?? []) listener({ data: updates().at(-1) }); };
      expect(rendered).toEqual(['Checking credential\u2026']);
      SettingsPanel.refreshProvidersCurrent();
      await vi.waitFor(() => expect(updates()).toHaveLength(1));
      expect(row('roam').active.credential).toEqual(maskCredential(active));
      expect(row('roam').nextStart).toEqual(maskCredential(first));
      deliver();
      expect(rendered).toEqual(['Active now: prev••••-old · Next message: fake••••-end']);
      const prior = updates().at(-1).generation;
      resolveSlow([{ nextStart: maskCredential('stale-' + 'invented'.repeat(5) + 'BAD!') }]);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(updates()).toHaveLength(1);
      key = replacement;
      SettingsPanel.refreshProvidersCurrent();
      await vi.waitFor(() => expect(updates()).toHaveLength(2));
      expect(updates().at(-1).generation).toBeGreaterThan(prior);
      expect(row('roam').nextStart).toEqual(maskCredential(first));
      key = undefined;
      SettingsPanel.refreshProvidersCurrent();
      await vi.waitFor(() => expect(updates()).toHaveLength(3));
      expect(row('roam').nextStart).toEqual({ kind: 'not-configured' });
      expect(row('roam').active.credential).toEqual(maskCredential(active));
      key = replacement;
      route = routeForConnectionId('openai', 'fixture', registry);
      await state.onMessage?.({ command: 'selectSettingsTab', value: 'providers' });
      await vi.waitFor(() => expect(updates()).toHaveLength(4));
      expect(row('roam').active).toBeUndefined();
      expect(row('openai').nextStart).toEqual(maskCredential(replacement));
      deliver();
      expect(rendered).toEqual(['Next message: Not configured']);
      failLookup = true;
      SettingsPanel.refreshProvidersCurrent();
      await vi.waitFor(() => expect(updates()).toHaveLength(5));
      expect(row('roam')).toEqual({ nextStart: { kind: 'identity-unavailable' } });
      deliver();
      expect(rendered).toEqual(['Next message: Credential identity unavailable']);
      expect(state.panel.webview.html).toContain('CLI-managed sign-in');
      const boundaries = JSON.stringify([state.panel.webview.html, state.panel.webview.postMessage.mock.calls, snapshots,
        store.mock.calls, log.mock.calls, warn.mock.calls, error.mock.calls]);
      for (const invented of [first, replacement, active]) expect(boundaries).not.toContain(invented);
      expect(store).not.toHaveBeenCalled();
    } finally { log.mockRestore(); warn.mockRestore(); error.mockRestore(); }
  });
});
