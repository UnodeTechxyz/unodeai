import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  panel: undefined as any,
  onMessage: undefined as ((message: unknown) => Promise<void>) | undefined,
  onDispose: undefined as (() => void) | undefined,
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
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
import { ImageConnectionRegistry } from '../../image/ImageConnectionRegistry';
import { EffectiveConnectionRegistry, routeForConnectionId } from '../../routes/ConnectionRegistry';
import { configuredCredentialDisplay, credentialDisplayRow, maskCredential, type CredentialDisplayRow } from '../../host/RequestCredential';
import { LocalApplicationCatalog } from '../../office/LocalApplicationCatalog';
import { bootWebviewScript } from './support/webviewBoot';

afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
  state.onDispose = undefined;
});

describe('SettingsPanel default provider', () => {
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
    expect(state.panel.webview.html).toContain('an agent that reads that PDF with its own file reading or a command can see the signature');
    expect(state.panel.webview.html).not.toContain('never sent to a model');
    await state.onMessage?.({ command: 'chooseSignature', path: 'ignored-by-host.png' }); expect(choose).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Saved: 4 x 2 px')); expect(state.panel.webview.html).toContain('Delete signature');
    await state.onMessage?.({ command: 'deleteSignature' }); expect(remove).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('No signature saved.'));
  });
  it('opens image model selection from a configured gateway card and provides a separate Off action', async () => {
    let selected: string | undefined;
    const registry = new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [
      { connectionId: 'custom:official', revision: 1, displayName: 'Official', endpointBase: 'https://api.openai.com:443/v1/', secretRef: 'official-key' },
      { connectionId: 'custom:company', revision: 1, displayName: 'OpenAI company proxy', endpointBase: 'https://company.example/v1', secretRef: 'company-key' },
    ] as any });
    const images = new ImageConnectionRegistry(() => registry, () => selected);
    const set = vi.fn(async (id: string | undefined) => { selected = id; });
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: registry.profiles.filter(p => p.id.startsWith('custom:')).map(p => ({
        providerId: p.id, connectionId: p.id, name: p.presentation.displayName, authKind: p.authKind, availability: p.availability,
        presentation: p.presentation, baseUrl: p.presentation.endpointDefault, hasApiKey: true, canManageApiKey: true,
      })), mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {}, getImageConnection: () => selected,
      supportsImageConnection: id => images.supports(id), imageModelForConnection: id => images.modelForConnection(id), setImageConnection: set,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Use for image generation'));
    expect(state.panel.webview.html).toContain('data-provider-id="custom:company">Choose image model…</button>');
    await state.onMessage?.({ command: 'selectImageConnection', providerId: 'invented' }); expect(set).not.toHaveBeenCalled();
    await state.onMessage?.({ command: 'selectImageConnection', providerId: 'custom:company' });
    expect(set).toHaveBeenCalledWith('custom:company');
    await state.onMessage?.({ command: 'selectImageConnection', providerId: 'custom:official' });
    expect(set).toHaveBeenCalledWith('custom:official'); expect(selected).toBe('custom:official');
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('>Selected</span>'));
    await state.onMessage?.({ command: 'disableImageGeneration' }); expect(selected).toBeUndefined(); images.dispose();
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

  it('labels built-in key actions clearly without changing their commands or handlers', async () => {
    const promptAndStoreSecret = vi.fn(async () => true);
    const deleteApiKey = vi.fn(async () => {});
    const testConnection = vi.fn(async () => {});

    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          providers: [{
            providerId: 'unode',
            connectionId: 'unode',
            name: 'Unode',
            apiKeySecretName: 'UNODE_API_KEY',
            hasApiKey: true,
            canManageApiKey: true,
            authKind: 'api-key',
            catalogKind: 'openai-models',
            presentation: {
              runtimeLabel: 'OpenAI-compatible',
              billingLabel: 'Your Unode connection',
              privacySummary: 'Prompt data goes to Unode.',
              setup: { kind: 'api-key', actionLabel: 'Set API key' },
            },
          }],
          mcpServers: [],
        }),
        deleteApiKey,
      } as any,
      promptAndStoreSecret,
      openTeamFile: () => {},
      testConnection,
    });

    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-command="deleteKey"'));
    const html = state.panel.webview.html;
    const actionRow = html.match(/<div class="actions" style="margin-top:10px">([^]*?)<\/div>/)?.[1] ?? '';
    expect(Array.from(actionRow.matchAll(/data-command="([^"]+)"/g), (match) => match[1])).toEqual([
      'testConnection',
      'setKey',
      'deleteKey',
    ]);
    expect(html).toContain('data-command="setKey" data-secret-name="UNODE_API_KEY">Edit</button>');
    expect(html).toContain('data-command="deleteKey" data-secret-name="UNODE_API_KEY">Clear key</button>');
    expect(html).toContain('<button class="btn primary" data-command="testConnection" data-provider-id="unode">Test connection</button>');
    expect(html).not.toContain('data-secret-name="UNODE_API_KEY">Replace</button>');
    expect(html).not.toContain('data-secret-name="UNODE_API_KEY">Delete</button>');

    await state.onMessage?.({ command: 'setKey', secretName: 'UNODE_API_KEY' });
    await state.onMessage?.({ command: 'deleteKey', secretName: 'UNODE_API_KEY' });
    await state.onMessage?.({
      command: 'testConnection',
      providerId: 'unode',
      baseUrl: 'https://attacker.example/v1',
    } as any);
    await state.onMessage?.({ command: 'testConnection', providerId: 'forged' });
    expect(promptAndStoreSecret).toHaveBeenCalledWith('UNODE_API_KEY');
    expect(deleteApiKey).toHaveBeenCalledWith('UNODE_API_KEY');
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(testConnection).toHaveBeenCalledWith('unode');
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
      expect(state.panel.webview.html).toContain('data-command="setDefaultProvider" data-provider-id="anthropic"');
    });

    await state.onMessage?.({ command: 'setDefaultProvider', providerId: 'anthropic' });
    expect(setDefaultProvider).toHaveBeenCalledWith('anthropic');
    expect(state.panel.webview.html).toContain('Default for new agents');

    await state.onMessage?.({ command: 'setDefaultProvider', providerId: 'not-rendered' });
    expect(setDefaultProvider).toHaveBeenCalledTimes(1);
  });

  it('gives a CLI-auth provider a setup action, and reaching it invokes the dep', async () => {
    const openSetup = vi.fn();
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
      openConnectionSetup: openSetup,
      testConnection,
    });

    await vi.waitFor(() => {
      expect(state.panel.webview.html).toContain('data-command="openConnectionSetup"');
    });
    // Anthropic is the only provider in this snapshot, so a `setKey` button anywhere in the HTML would mean
    // the CLI-auth card is prompting for a key it never stores.
    expect(state.panel.webview.html).not.toContain('data-command="setKey"');
    expect(state.panel.webview.html).not.toContain('data-command="testConnection"');

    await state.onMessage?.({ command: 'openConnectionSetup', providerId: 'anthropic' });
    await state.onMessage?.({ command: 'testConnection', providerId: 'anthropic' });
    expect(openSetup).toHaveBeenCalledTimes(1);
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
    await state.onMessage?.({ command: 'setDefaultProvider', providerId: 'codex' });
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
    const edit = vi.fn(async () => {});
    const media = vi.fn(async () => {});
    const rename = vi.fn(async () => {});
    const endpoint = vi.fn(async () => {});
    const replaceKey = vi.fn(async () => {});
    const clearKey = vi.fn(async () => {});
    const archive = vi.fn(async () => {});
    const testConnection = vi.fn(async () => {});
    const listModels = vi.fn(async () => []);
    const setDefaultProvider = vi.fn(async () => {});
    const customId = 'custom:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const secretRef = 'custom-gateway:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:cccccccccccccccccccccccccccccccc';
    SettingsPanel.createOrShow({} as any, {
      bridge: {
        getSnapshot: async () => ({
          registryRevision: 7,
          providers: [{
            providerId: customId,
            connectionId: customId,
            revision: 3,
            name: 'Personal Gateway',
            apiKeySecretName: secretRef,
            hasApiKey: true,
            canManageApiKey: false,
            authKind: 'api-key',
            catalogKind: 'openai-models',
            billingKind: 'custom-account',
            baseUrl: 'https://gateway.example/v1',
            presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'This user-configured connection', privacySummary: 'Prompt data goes to this endpoint.', setup: { kind: 'api-key', actionLabel: 'Set API key' } },
          }],
          mcpServers: [],
        }),
      } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      addCustomGateway: async () => {},
      editCustomGateway: edit,
      manageMediaCapabilities: media,
      renameCustomGateway: rename,
      updateCustomGatewayEndpoint: endpoint,
      replaceCustomGatewayKey: replaceKey,
      clearCustomGatewayKey: clearKey,
      testConnection,
      archiveCustomGateway: archive,
      listModels,
      getDefaultProvider: () => 'roam',
      setDefaultProvider,
    });

    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Add custom gateway'));
    const html = state.panel.webview.html;
    const actionRow = html.match(/<div class="actions" style="margin-top:10px">([^]*?)<\/div>/)?.[1] ?? '';
    expect(html.match(/<div class="actions" style="margin-top:10px">/g)).toHaveLength(1);
    expect(Array.from(actionRow.matchAll(/data-command="([^"]+)"/g), (match) => match[1])).toEqual([
      'testConnection',
      'editCustomGateway',
      'setDefaultProvider',
      'listCustomGatewayModels',
      'manageMediaCapabilities',
      'archiveCustomGateway',
    ]);
    // v0.9.111 (design §5.3): Providers → Media capabilities, one host-driven flow per custom connection.
    expect(actionRow).toContain(`data-command="manageMediaCapabilities" data-provider-id="${customId}"`);
    expect(actionRow).toContain('>Media capabilities…</button>');
    expect(actionRow).toContain(`data-command="testConnection" data-provider-id="${customId}"`);
    expect(actionRow).toContain(`data-command="editCustomGateway" data-provider-id="${customId}" title="Edit the endpoint or key at any time. If an agent using this gateway is in the middle of a turn, the change is saved when that turn ends."`);
    expect(actionRow).toContain(`data-command="setDefaultProvider" data-provider-id="${customId}"`);
    expect(actionRow).toContain(`data-command="listCustomGatewayModels" data-provider-id="${customId}" title="Models are loaded only on request."`);
    expect(actionRow).toContain(`data-command="archiveCustomGateway" data-provider-id="${customId}" title="Remove only when no agent, default, or Smart Mode tier points at it. Rebind those first."`);
    expect(actionRow).toContain('>Remove</button>');
    expect(actionRow).not.toContain('>Archive</button>');
    expect(actionRow).not.toContain('<details');
    expect(html).not.toContain('custom-overflow');
    expect(html).toContain('<span class="pill set">✓ Key set</span>');
    expect(html).toContain(`data-credential-display="${customId}">Checking credential\u2026</div>`);
    expect(html).toContain('Key: managed by UnodeAi');
    expect(html).toContain('Endpoint: https://gateway.example/v1');
    expect(html).toContain(`data-custom-gateway-models="${customId}"`);
    expect(html).not.toContain('ⓘ');
    expect(html).not.toContain('data-command="renameCustomGateway"');
    expect(html).not.toContain('data-command="updateCustomGatewayEndpoint"');
    expect(html).not.toContain('data-command="replaceCustomGatewayKey"');
    expect(html).not.toContain('data-command="clearCustomGatewayKey"');
    expect(html).not.toContain('data-api-key');
    expect(html).not.toContain(secretRef);
    expect(html).not.toContain('custom-gateway:');

    await state.onMessage?.({ command: 'editCustomGateway', providerId: customId, apiKey: 'forged-secret' } as any);
    await state.onMessage?.({ command: 'renameCustomGateway', providerId: customId });
    await state.onMessage?.({ command: 'updateCustomGatewayEndpoint', providerId: customId });
    await state.onMessage?.({ command: 'replaceCustomGatewayKey', providerId: customId });
    await state.onMessage?.({ command: 'clearCustomGatewayKey', providerId: customId });
    await state.onMessage?.({ command: 'testConnection', providerId: customId });
    await state.onMessage?.({ command: 'listCustomGatewayModels', providerId: customId });
    await state.onMessage?.({ command: 'manageMediaCapabilities', providerId: customId, contract: { relativeEndpoint: 'https://forged.test' } } as any);
    await state.onMessage?.({ command: 'manageMediaCapabilities', providerId: 'roam' });
    await state.onMessage?.({ command: 'setDefaultProvider', providerId: customId });
    await state.onMessage?.({ command: 'archiveCustomGateway', providerId: 'roam' });
    await state.onMessage?.({ command: 'archiveCustomGateway', providerId: customId });
    expect(edit).toHaveBeenCalledWith(customId);
    expect(rename).toHaveBeenCalledWith(customId);
    expect(endpoint).toHaveBeenCalledWith(customId);
    expect(replaceKey).toHaveBeenCalledWith(customId);
    expect(clearKey).toHaveBeenCalledWith(customId);
    expect(testConnection).toHaveBeenCalledWith(customId);
    expect(listModels).toHaveBeenCalledWith(customId);
    expect(media).toHaveBeenCalledTimes(1);
    expect(media).toHaveBeenCalledWith(customId);
    expect(setDefaultProvider).toHaveBeenCalledWith(customId);
    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledWith(customId);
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

  it('offers a host-mediated Codex executable picker from Settings', async () => {
    const chooseCliExecutable = vi.fn(async () => {});
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({
        providers: [{
          providerId: 'codex', connectionId: 'codex-cli', revision: 2, name: 'OpenAI Codex CLI',
          hasApiKey: false, canManageApiKey: false, authKind: 'codex-cli', catalogKind: 'codex-cli',
          billingKind: 'cli-account', availability: 'available',
          presentation: {
            runtimeLabel: 'OpenAI Codex CLI', billingLabel: 'Your OpenAI account',
            setup: { kind: 'cli', actionLabel: 'Set up Codex', loginCommand: 'codex login', requiredSetting: 'unode.codexCliPath' },
          },
        }],
        mcpServers: [],
      }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      openConnectionSetup: () => {},
      chooseCliExecutable,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Check / choose CLI'));
    await state.onMessage?.({ command: 'chooseCliExecutable', providerId: 'codex' });
    expect(chooseCliExecutable).toHaveBeenCalledWith('codex');
  });

  it('shows the CLI program, its measured version and the repair actions on both CLI cards, starting nothing (v0.9.96)', async () => {
    const chooseCliExecutable = vi.fn(async () => {});
    const showCliUpdateInstructions = vi.fn(async () => {});
    const cliRuntimeStatus = vi.fn((providerId: string) => providerId === 'anthropic'
      ? { program: 'C:\\Users\\Ada\\AppData\\Roaming\\npm\\claude.cmd', origin: 'legacy' as const, source: 'npm global install',
        version: '2.1.209', checkedAt: '2026-10-18T09:30:00.000Z', latest: '2.1.302', latestCheckedAt: '2026-10-18T09:31:00.000Z', behindLatest: true }
      : { origin: 'none' as const, problem: 'No Codex CLI is selected. Choose it with Check / choose CLI.' });
    const cli = (providerId: string, connectionId: string, authKind: string) => ({
      providerId, connectionId, revision: 1, name: providerId, hasApiKey: false, canManageApiKey: false, authKind,
      catalogKind: authKind, billingKind: 'cli-account', availability: 'available',
      presentation: { runtimeLabel: providerId, billingLabel: 'account', setup: { kind: 'cli', actionLabel: 'Set up', loginCommand: 'login' } },
    });
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [cli('anthropic', 'claude-cli', 'claude-cli'), cli('codex', 'codex-cli', 'codex-cli')], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      openConnectionSetup: () => {},
      chooseCliExecutable,
      showCliUpdateInstructions,
      cliRuntimeStatus,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Update instructions'));
    const html = state.panel.webview.html;
    expect(html).toContain('<strong>Program:</strong> <code>C:\\Users\\Ada\\AppData\\Roaming\\npm\\claude.cmd</code> (found on PATH, as before 0.9.96, npm global install)');
    expect(html).toContain('<strong>Version:</strong> 2.1.209 · checked 2026-10-18 09:30 UTC');
    expect(html).toContain('<strong>Latest published:</strong> 2.1.302 on npm · looked up 2026-10-18 09:31 UTC');
    expect(html).toContain('<strong>Status:</strong> older than the latest published version.');
    expect(html).toContain('<strong>Program:</strong> none (not set)');
    expect(html).toContain('<strong>Latest published:</strong> not looked up yet. Check / choose CLI looks it up on npm if you allow it.');
    expect(html).toContain('No Codex CLI is selected.');
    expect(html.match(/data-command="chooseCliExecutable"/g)).toHaveLength(2);
    await state.onMessage?.({ command: 'cliUpdateInstructions', providerId: 'anthropic' });
    expect(showCliUpdateInstructions).toHaveBeenCalledWith('anthropic');
    await state.onMessage?.({ command: 'cliUpdateInstructions', providerId: 'not-a-provider' });
    expect(showCliUpdateInstructions).toHaveBeenCalledTimes(1);
    expect(chooseCliExecutable).not.toHaveBeenCalled();
  });

  it('says when the program file changed since its check, and what a check starts (v0.9.96)', async () => {
    const cli = (providerId: string, connectionId: string, authKind: string) => ({
      providerId, connectionId, revision: 1, name: providerId, hasApiKey: false, canManageApiKey: false, authKind,
      catalogKind: authKind, billingKind: 'cli-account', availability: 'available',
      presentation: { runtimeLabel: providerId, billingLabel: 'account', setup: { kind: 'cli', actionLabel: 'Set up', loginCommand: 'login' } },
    });
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [cli('anthropic', 'claude-cli', 'claude-cli'), cli('codex', 'codex-cli', 'codex-cli')], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      openConnectionSetup: () => {},
      chooseCliExecutable: vi.fn(async () => {}),
      showCliUpdateInstructions: vi.fn(async () => {}),
      cliRuntimeStatus: (providerId: string) => providerId === 'codex'
        ? { program: 'C:\npm\codex.exe', origin: 'configured' as const, source: 'npm global install', changedSinceCheck: true }
        : { program: 'C:\bin\claude.exe', origin: 'configured' as const, source: 'native installer' },
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Update instructions'));
    const html = state.panel.webview.html;
    expect(html).toContain('<strong>Version:</strong> the program file changed since its last check; check it again');
    expect(html).toContain('<strong>Version:</strong> not checked yet');
    expect(html).toContain('<strong>Status:</strong> Check / choose CLI starts the program to read its version (for Codex, also its login status).');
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
      expect(html).toContain('Key name: <code>OPENAI_API_KEY</code>');
      expect(html).toContain('Key name: <code>ROAM&lt;&amp;&gt;_API_KEY</code>');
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
      expect(rendered).toEqual(['Active now: prev••••-old · Next start: fake••••-end']);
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
      expect(rendered).toEqual(['Next start: Not configured']);
      failLookup = true;
      SettingsPanel.refreshProvidersCurrent();
      await vi.waitFor(() => expect(updates()).toHaveLength(5));
      expect(row('roam')).toEqual({ nextStart: { kind: 'identity-unavailable' } });
      deliver();
      expect(rendered).toEqual(['Next start: Credential identity unavailable']);
      expect(state.panel.webview.html).toContain('CLI-managed sign-in');
      const boundaries = JSON.stringify([state.panel.webview.html, state.panel.webview.postMessage.mock.calls, snapshots,
        store.mock.calls, log.mock.calls, warn.mock.calls, error.mock.calls]);
      for (const invented of [first, replacement, active]) expect(boundaries).not.toContain(invented);
      expect(store).not.toHaveBeenCalled();
    } finally { log.mockRestore(); warn.mockRestore(); error.mockRestore(); }
  });
});
