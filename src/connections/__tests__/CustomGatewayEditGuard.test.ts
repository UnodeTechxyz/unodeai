import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CustomGatewayProfileStore } from '../CustomGatewayProfileStore';
import { CUSTOM_GATEWAY_LOCK_FILE_NAME, CUSTOM_GATEWAY_REGISTRY_FILE_NAME } from '../CustomGatewayProfile';
import { completeUserInitiatedProviderKey } from '../../secrets/UserInitiatedProviderKeyStore';
import { customGatewayKeyFollowUpInput } from '../CustomGatewayKeyFollowUp';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { isCustomGatewayEditBlockedStatus, whenCustomGatewayTurnsEnd } from '../CustomGatewayEditGuard';
import { customGatewayEditWaitingMessage } from '../CustomGatewayHelp';
import type { SessionStatus } from '../../types';

describe('custom gateway edit guard', () => {
  it('allows idle, stopped, and failed sessions because they have no in-flight turn', () => {
    expect(isCustomGatewayEditBlockedStatus('idle')).toBe(false);
    expect(isCustomGatewayEditBlockedStatus('stopped')).toBe(false);
    expect(isCustomGatewayEditBlockedStatus('error')).toBe(false);
  });

  it('blocks every in-flight lifecycle state', () => {
    expect(isCustomGatewayEditBlockedStatus('starting')).toBe(true);
    expect(isCustomGatewayEditBlockedStatus('consent_required')).toBe(true);
    expect(isCustomGatewayEditBlockedStatus('running')).toBe(true);
    expect(isCustomGatewayEditBlockedStatus('stopping')).toBe(true);
  });
});

const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
function extensionFunction(name: string, host: object) {
  const found: ts.FunctionDeclaration[] = [];
  const visit = (node: ts.Node) => { if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node); ts.forEachChild(node, visit); };
  visit(source);
  expect(found).toHaveLength(1);
  const code = ts.transpileModule(found[0].getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function('host', `with (host) { ${code}; return ${name}; }`)(host);
}

/** A session list with status events, enough for the host's gateway edit wait. */
function sessions(initial: Array<{ id: string; name: string; connectionId: string; status: SessionStatus }>) {
  const listeners = new Map<string, Set<() => void>>();
  const list = initial.map((entry) => ({ id: entry.id, status: entry.status, config: { id: entry.id, name: entry.name, route: { connectionId: entry.connectionId }, provider: { providerId: entry.connectionId } } }));
  return {
    getAll: () => list,
    on: (event: string, listener: () => void) => { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event)!.add(listener); },
    off: (event: string, listener: () => void) => { listeners.get(event)?.delete(listener); },
    set: (id: string, status: SessionStatus) => {
      list.find((entry) => entry.id === id)!.status = status;
      for (const listener of [...(listeners.get('session.status') ?? [])]) listener();
    },
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

describe('v0.9.99 B22: a gateway edit during a turn is applied after it, never refused', () => {
  it('resolves at once when no agent on the gateway is mid-turn, without a notice', async () => {
    const waiting = vi.fn();
    await expect(whenCustomGatewayTurnsEnd({ busyAgentNames: () => [], onStatusChange: () => () => {} }, waiting)).resolves.toBeUndefined();
    expect(waiting).not.toHaveBeenCalled();
  });

  it('the real key replacement waits for the running turn, tells the person once, then saves', async () => {
    const team = sessions([
      { id: 'dev', name: 'Developer', connectionId: 'custom:lab', status: 'running' },
      { id: 'qa', name: 'Reviewer', connectionId: 'custom:other', status: 'running' },
    ]);
    const notices: string[] = [];
    const replaceApiKey = vi.fn(async () => ({ profiles: [{ connectionId: 'custom:lab', revision: 4, secretRef: 'new-ref' }] }));
    const host: Record<string, unknown> = {
      sessionManager: team,
      connectionIdForProviderId: (id: string) => id,
      effectiveConnectionRegistry: { revision: 7 },
      isCustomGatewayEditBlockedStatus, whenCustomGatewayTurnsEnd, customGatewayEditWaitingMessage,
      vscode: { window: { showInformationMessage: (message: string) => { notices.push(message); return new Promise(() => {}); } } },
      currentProviderCardProfile: () => ({ id: 'custom:lab', revision: 3, presentation: { displayName: 'Lab gateway' } }),
      savedProviderTest: (outcome: unknown) => outcome,
      promptCustomGatewayApiKey: async () => 'new-key',
      customGatewayProfileStore: { replaceApiKey },
      reloadCommittedCustomGatewayRegistry: vi.fn(async () => true),
    };
    host.customGatewayTurnsEnded = extensionFunction('customGatewayTurnsEnded', host);
    host.gatewayFollowUpResult = extensionFunction('gatewayFollowUpResult', host);
    const replace = extensionFunction('replaceCustomGatewayKey', host);
    const testKey = vi.fn(async () => ({ kind: 'ok', text: 'Works.' }));
    const editing = replace({ connectionId: 'custom:lab', hasApiKey: true }, testKey);
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    expect(notices[0]).toBe(customGatewayEditWaitingMessage('Lab gateway', ['Developer']));
    expect(replaceApiKey).not.toHaveBeenCalled();
    // Another gateway's agent finishing changes nothing.
    team.set('qa', 'idle');
    await Promise.resolve();
    expect(replaceApiKey).not.toHaveBeenCalled();
    team.set('dev', 'idle');
    await editing;
    expect(replaceApiKey).toHaveBeenCalledExactlyOnceWith({ expectedRegistryRevision: 7, expectedProfileRevision: 3, connectionId: 'custom:lab', apiKey: 'new-key' }, expect.any(Function));
    expect(notices).toHaveLength(1);
    expect(team.listenerCount()).toBe(0);
    expect(testKey).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 4, apiKeySecretName: 'new-ref' }));
  });
});

describe('committed gateway host follow-up', () => {
  for (const action of ['addCustomGateway', 'editCustomGateway', 'replaceCustomGatewayKey', 'clear', 'keep', 'coefficient failure', 'refresh failure', 'reload failure', 'archive']) {
    it(action + ': respects the transaction boundary', async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-host-'));
      try {
        const events: string[] = [];
        const warnings: string[] = [];
        const keys = new Map<string, string>();
        const secrets = {
          store: async (ref: string, value: string) => { events.push('store'); keys.set(ref, value); },
          delete: async (ref: string) => { keys.delete(ref); },
          has: async (ref: string) => keys.has(ref),
        };
        const store = new CustomGatewayProfileStore({ storageDir: directory, secrets, onUserInitiatedProviderKeyCommitted: async (identity) => {
          await expect(fs.stat(path.join(directory, CUSTOM_GATEWAY_LOCK_FILE_NAME))).rejects.toMatchObject({ code: 'ENOENT' });
          events.push('committed');
          return await host.completeCommittedCustomGatewayKey(identity);
        } });
        const seed = action === 'addCustomGateway' ? undefined : (await new CustomGatewayProfileStore({ storageDir: directory, secrets }).add({
          expectedRegistryRevision: 0, displayName: 'Lab', endpointBase: 'https://lab.example.test/v1', apiKey: 'old',
        })).profiles[0];
        events.length = 0;
        const ref = seed?.secretRef;
        const readRegistryProfile = async () => {
          const file = path.join(directory, CUSTOM_GATEWAY_REGISTRY_FILE_NAME);
          return JSON.parse(await fs.readFile(file, 'utf8')).profiles[0] as { connectionId: string };
        };
        const registry = { revision: seed ? 1 : 0, profiles: [] as Array<{id: string; apiKeySecretName?: string}> };
        const ReferenceError = class extends Error {};
        let checks = 0;
        // Real host functions with only the UI, cache, and refresh ports substituted.
        const host: Record<string, any> = {
          customGatewayProfileStore: store,
          effectiveConnectionRegistry: registry,
          currentProviderCardProfile: () => ({ id: seed!.connectionId, revision: 1, apiKeySecretName: ref, presentation: { displayName: 'Lab', endpointDefault: 'https://lab.example.test/v1' } }),
          confirmRemoveProviderKey: async () => true,
          savedProviderTest: (outcome: unknown) => outcome,
          CANCELLED_PROVIDER_ACTION: { kind: 'cancelled', text: 'Cancelled.' },
          promptCustomGatewayName: async () => action === 'editCustomGateway' ? 'Renamed Lab' : 'Lab',
          promptCustomGatewayEndpoint: async () => 'https://lab.example.test/v1',
          promptCustomGatewayApiKey: async () => 'new',
          customGatewayReferences: () => [],
          customGatewayTurnsEnded: async () => { events.push('turns ended'); },
          vscode: { window: {
            showInformationMessage: async () => 'Create gateway',
            showQuickPick: async () => ({ action: action === 'clear' || action === 'keep' ? action : 'replace' }),
            showWarningMessage: async () => action === 'archive' ? 'Remove gateway' : 'Save changes',
          } },
          reloadEffectiveConnectionRegistry: async () => {
            events.push('reload');
            if (action === 'reload failure') return false;
            const snapshot = await store.load();
            registry.revision = snapshot.registryRevision;
            registry.profiles = snapshot.profiles.map(p => ({ id: p.connectionId, apiKeySecretName: p.secretRef }));
            return true;
          },
          modelCatalog: { clearCache: () => { events.push('invalidate'); } },
          spendHost: { credentialChanged: (ids: string[]) => { expect(ids).toHaveLength(1); } },
          completeUserInitiatedProviderKey,
          customGatewayKeyFollowUpInput,
          showPriceCoefficientReset: () => {},
          dialogs: {
            writeKeyPriceMultiplier: async (id: string, multiplier: number) => {
              expect(readFileSync(path.join(directory, CUSTOM_GATEWAY_LOCK_FILE_NAME), 'utf8')).toBeTruthy();
              expect(multiplier).toBe(1);
              if (action === 'coefficient failure') throw new Error('config rejected');
              expect(id).toBe((await readRegistryProfile()).connectionId);
              events.push('write');
            },
          },
          dialogDeps: () => ({}),
          refreshPrices: async (input: { scope: string; trigger: string }) => {
            expect(input.scope).toBe(registry.profiles[0].id);
            expect(input.trigger).toBe('credential change');
            events.push('refresh');
            if (action === 'refresh failure') throw new Error('refresh rejected');
          },
          SettingsPanel: { refreshCurrent: () => { events.push('panel'); } },
          AgentBuilderPanel: { refreshCurrent: () => {} },
          SetupGuidePanel: { refreshCurrent: () => {} },
          outputChannel: { warn: (message: string) => { warnings.push(message); }, info: () => {} },
          CustomGatewayReferenceError: ReferenceError,
          assertCustomGatewayHasNoKnownReferences: () => {
            if (++checks === 2) {
              expect(readFileSync(path.join(directory, CUSTOM_GATEWAY_LOCK_FILE_NAME), 'utf8')).toBeTruthy();
              throw new ReferenceError('late reference');
            }
          },
          offerCustomGatewayRebind: async () => {
            await expect(fs.stat(path.join(directory, CUSTOM_GATEWAY_LOCK_FILE_NAME))).rejects.toMatchObject({ code: 'ENOENT' });
            events.push('rebind');
            return { kind: 'denied', text: 'Reassign this gateway before removing it.' };
          },
        };
        for (const name of ['invalidateCredentialDerivedData', 'handleCredentialChanged', 'writeConnectionPriceCoefficient', 'providerKeyFollowUpPorts', 'reportCommittedGatewayFollowUpFailure', 'reloadCommittedCustomGatewayRegistry', 'completeCommittedCustomGatewayKey', 'gatewayFollowUpResult']) host[name] = extensionFunction(name, host);
        const provider = { providerId: seed?.connectionId, connectionId: seed?.connectionId, revision: 1, hasApiKey: true };
        const functionName = action === 'archive' ? 'archiveCustomGateway'
          : action === 'clear' ? 'clearCustomGatewayKey'
          : action === 'editCustomGateway' || action === 'keep' ? 'editCustomGateway'
          : action === 'addCustomGateway' ? action : 'replaceCustomGatewayKey';
        const invoke = extensionFunction(functionName, host);
        if (action === 'archive') {
          await expect(invoke(provider)).resolves.toMatchObject({ kind: 'denied' });
          expect(events).toEqual(['rebind']);
          expect(await store.load()).toMatchObject({ registryRevision: 1, profiles: [seed] });
          expect(keys.has(ref!)).toBe(true);
          return;
        }
        const media = vi.fn(async () => ({ kind: 'cancelled', text: 'Cancelled.' }));
        const id = await (action === 'addCustomGateway' ? invoke() : invoke(provider, media));
        if (action === 'clear' || action === 'keep' || action === 'editCustomGateway') {
          expect(events).not.toContain('committed');
          if (action === 'clear') {
            expect(id).toMatchObject({ text: 'Key removed.' });
            expect(keys.has(ref!)).toBe(false);
            expect(media).not.toHaveBeenCalled();
          } else {
            expect(media).toHaveBeenCalledOnce();
            expect(id).toMatchObject({ text: action === 'keep' ? 'Cancelled.' : 'Gateway saved.' });
            expect(keys.get(ref!)).toBe('old');
          }
          return;
        }
        const snapshot = await store.load();
        expect(keys.get(snapshot.profiles[0].secretRef!)).toBe('new');
        if (!seed) expect(id).toBe(snapshot.profiles[0].connectionId);
        const order = [...(seed ? ['turns ended'] : []), 'store', 'committed', 'invalidate'];
        if (action !== 'coefficient failure') order.push('write');
        order.push('reload');
        if (action !== 'reload failure') order.push('invalidate', 'refresh');
        if (action !== 'reload failure' && action !== 'refresh failure') order.push('panel');
        if (action === 'addCustomGateway') order.push('reload');
        expect(events).toEqual(order);
        if (action.endsWith('failure')) {
          expect(warnings[0]).toContain('Gateway key saved;');
          expect(id).toMatchObject({ kind: 'error', text: expect.stringContaining('Could not finish') });
        }
        else expect(warnings).toEqual([]);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });
  }
});
