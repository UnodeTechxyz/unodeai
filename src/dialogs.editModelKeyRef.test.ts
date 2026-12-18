import { beforeEach, describe, expect, it, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => {
  const quickPick = () => {
    const hide: Array<() => void> = [];
    return {
      onDidChangeValue: () => ({ dispose() {} }), onDidAccept: () => ({ dispose() {} }),
      onDidHide: (listener: () => void) => { hide.push(listener); return { dispose() {} }; },
      show: () => {}, hide: () => { for (const listener of hide) listener(); }, dispose: () => {},
      items: [] as unknown[], selectedItems: [] as unknown[], value: '', busy: false,
    };
  };
  return {
    QuickPickItemKind: { Separator: -1 },
    ConfigurationTarget: { Workspace: 2 },
    workspace: { getConfiguration: () => ({ get: () => '', update: vi.fn() }), workspaceFolders: [] },
    commands: { executeCommand: vi.fn(async () => undefined) },
    window: {
      showInformationMessage: vi.fn(), showWarningMessage: vi.fn(), showQuickPick: vi.fn(), showInputBox: vi.fn(),
      createQuickPick: vi.fn(quickPick),
    },
  };
});
vi.mock('vscode', () => vscodeMock);
vi.mock('./backend/CommandApprovalPrompter', () => ({ promptCommandApproval: vi.fn().mockResolvedValue(false) }));

import { showEditAgentDialog } from './dialogs';
import { migrateAgentConfigOrRepair } from './routes/RouteMigration';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from './routes/__tests__/customGatewayFixture';
import type { AgentConfig } from './types';

// v0.9.114 KEYREF: the Edit model / fallback picker of an existing member used the member's stored key reference,
// which names an earlier generation after a custom gateway key replace.
const G2 = `custom-gateway:${CUSTOM_GATEWAY_ID.slice('custom:'.length)}:22222222222222222222222222222222`;
const loaded = customGatewayResolver();
const current = customGatewayResolver({ secretRef: G2, revision: 2, endpoint: 'https://gateway.example/v2' });
const cfg = migrateAgentConfigOrRepair({
  id: 'a1', name: 'Gateway member', role: 'solo', skill: '', systemPrompt: '', autoApprove: false, allowedTools: [],
  provider: { providerId: CUSTOM_GATEWAY_ID, apiKeySecretName: '' }, model: 'fixture-model', backend: 'openai-compat',
  route: { routeVersion: 1, kind: 'openai-compatible', connectionId: CUSTOM_GATEWAY_ID, modelId: 'fixture-model' },
} as AgentConfig, loaded).config;

beforeEach(() => vi.clearAllMocks());

async function openPicker(member: AgentConfig, now: ReturnType<typeof customGatewayResolver>) {
  vscodeMock.window.showQuickPick.mockImplementationOnce(async (items: Array<{ key: string }>) => items.find(i => i.key === 'model'));
  const secretsRead: string[] = [];
  const listed: Array<[string, string | undefined, string | undefined]> = [];
  const consent = vi.fn(async () => undefined);
  let picker: { hide(): void } | undefined;
  vscodeMock.window.createQuickPick.mockImplementationOnce(() => {
    const qp = (vscodeMock.window.createQuickPick.getMockImplementation() as () => { hide(): void })();
    picker = qp;
    return qp as never;
  });
  const d = {
    sessionManager: { get: () => ({ config: member }), setModel: vi.fn() },
    secrets: { get: async (name: string) => { secretsRead.push(name); return name === G2 ? 'current-invented-key' : 'other-invented-key'; } },
    connectionResolver: loaded,
    currentConnectionResolver: () => now,
    ensureModelPickerConsent: consent,
    refreshPrices: vi.fn(),
    modelCatalog: { list: async (provider: string, baseUrl?: string, apiKey?: string) => {
      listed.push([provider, baseUrl, apiKey]); queueMicrotask(() => picker?.hide()); return []; } },
    onRosterChanged: vi.fn(),
    output: { info: vi.fn() },
  } as any;
  await showEditAgentDialog(d, 'a1');
  return { secretsRead, listed, consent, d };
}

describe('Edit agent > Change model on a custom gateway member after a key replace', () => {
  it('reads the current key reference and endpoint from one current registry snapshot', async () => {
    expect(cfg.provider.apiKeySecretName).toBe(CUSTOM_GATEWAY_SECRET_REF);
    const r = await openPicker(cfg, current);
    expect(r.secretsRead).toEqual([G2]);
    expect(r.listed).toEqual([[CUSTOM_GATEWAY_ID, 'https://gateway.example/v2', 'current-invented-key']]);
    expect(r.consent).toHaveBeenCalledWith(CUSTOM_GATEWAY_ID, 'https://gateway.example/v2');
    expect(r.d.onRosterChanged).not.toHaveBeenCalled();
  });

  it('after Clear key it reads no key at all (not the member\'s obsolete reference); the picker still opens', async () => {
    const r = await openPicker(cfg, customGatewayResolver({ includeSecret: false, revision: 3, endpoint: 'https://gateway.example/v3' }));
    expect(r.secretsRead).toEqual([]);
    expect(r.listed).toEqual([[CUSTOM_GATEWAY_ID, 'https://gateway.example/v3', undefined]]);
    expect(r.consent).toHaveBeenCalledWith(CUSTOM_GATEWAY_ID, 'https://gateway.example/v3');
  });

  it('uses the route for both the model catalog and the key when the saved provider copy disagrees', async () => {
    const foreign = { ...cfg, provider: { ...cfg.provider,
      providerId: 'roam',
      apiKeySecretName: 'custom-gateway:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:22222222222222222222222222222222' } };
    const r = await openPicker(foreign, current);
    expect(r.secretsRead).toEqual([G2]);
    expect(r.listed).toEqual([[CUSTOM_GATEWAY_ID, 'https://gateway.example/v2', 'current-invented-key']]);
    expect(r.consent).toHaveBeenCalledWith(CUSTOM_GATEWAY_ID, 'https://gateway.example/v2');
  });

  it('the model picker reads no credential for an unresolved route', async () => {
    const missingId = 'custom:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const missing = { ...cfg, route: { ...cfg.route!, connectionId: missingId } };
    const r = await openPicker(missing, current);
    expect(r.secretsRead).toEqual([]);
    expect(r.listed).toEqual([[missingId, undefined, undefined]]);
  });
});
