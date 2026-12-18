import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MessageBus } from '../../bus/MessageBus';
import { type FetchFn, OpenAICompatBackend } from '../../backend/OpenAICompatBackend';
import { resolveRequestEnvironment } from '../../host/RequestCredential';
import { SessionManager } from '../../session/SessionManager';
import type { AgentConfig } from '../../types';
import { agentRouteFromLegacyConfig, assertActiveConnectionProfile, captureActiveConnectionProfile, type ConnectionResolver, EffectiveConnectionRegistry } from '../ConnectionRegistry';
import { migrateAgentConfigOrRepair } from '../RouteMigration';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from './customGatewayFixture';

const OPAQUE = CUSTOM_GATEWAY_ID.slice('custom:'.length);
const G1 = CUSTOM_GATEWAY_SECRET_REF;
const G2 = `custom-gateway:${OPAQUE}:22222222222222222222222222222222`;
const G3 = `custom-gateway:${OPAQUE}:33333333333333333333333333333333`;
const OTHER_GATEWAY = 'custom:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FOREIGN = 'custom-gateway:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:22222222222222222222222222222222';
const keyed = (secretRef: string, revision = 1) => customGatewayResolver({ secretRef, revision });
const cleared = () => customGatewayResolver({ includeSecret: false, revision: 9 });

function member(resolver: ConnectionResolver, id = 'gw'): AgentConfig {
  const source: AgentConfig = {
    id, name: id, role: 'solo', skill: '', systemPrompt: '', autoApprove: false, allowedTools: [],
    provider: { providerId: CUSTOM_GATEWAY_ID, apiKeySecretName: '' }, model: 'fixture-model', backend: 'openai-compat',
    route: { routeVersion: 1, kind: 'openai-compatible', connectionId: CUSTOM_GATEWAY_ID, modelId: 'fixture-model' },
  } as AgentConfig;
  return migrateAgentConfigOrRepair(source, resolver).config;
}
const K1 = 'k1aa' + 'invented'.repeat(5) + 'k1zz';
const K2 = 'k2bb' + 'invented'.repeat(5) + 'k2yy';
const K3 = 'k3cc' + 'invented'.repeat(5) + 'k3xx';
const masked = (key: string) => ({ kind: 'masked', label: `${key.slice(0, 4)}••••${key.slice(-4)}` });

const folders: string[] = [];
afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });

function realSetup(initial: ConnectionResolver, store: Map<string, string>, options: {
  afterBuild?: () => void;
  prepare?: () => Promise<void>;
} = {}) {
  let resolver = initial;
  const folder = mkdtempSync(join(tmpdir(), 'unode-keyref-'));
  folders.push(folder);
  const envResolvers: ConnectionResolver[] = [];
  const envConfigs: AgentConfig[] = [];
  const built: ConnectionResolver[] = [];
  const reads: string[] = [];
  const noNetwork = (async () => { throw new Error('no network in this test'); }) as unknown as FetchFn;
  const manager = new SessionManager(5, new MessageBus(), {
    connectionResolver: () => resolver,
    prepareBackendStart: options.prepare,
    createBackend: (config, _launchId, captured) => {
      const route = agentRouteFromLegacyConfig(config, captured);
      const pin = captureActiveConnectionProfile(route, captured);
      built.push(captured);
      const backend = new OpenAICompatBackend({ ...config, workingDirectory: folder }, noNetwork, undefined, undefined, undefined, {
        connectionResolver: captured,
        assertResolvedRoute: () => assertActiveConnectionProfile(pin, route, resolver),
      });
      options.afterBuild?.();
      return backend;
    },
    resolveEnv: (config, captured) => {
      envResolvers.push(captured);
      envConfigs.push(config);
      return resolveRequestEnvironment(agentRouteFromLegacyConfig(config, captured), captured, process.platform, {}, config.env,
        async name => { reads.push(name); return store.get(name); });
    },
  });
  const active = (id: string) => (manager.getBackend(id) as OpenAICompatBackend | undefined)?.activeCredentialDisplay()?.credential;
  return { manager, envResolvers, envConfigs, built, reads, active, set: (next: ConnectionResolver) => { resolver = next; } };
}

describe('Start with a real backend: the key it actually runs on', () => {
  it('reads the current revision without projecting the saved reference into the launch config', async () => {
    const store = new Map([[G2, K2]]);
    const saved = JSON.stringify(member(keyed(G1)));
    const revision = Object.freeze(keyed(G2, 2));
    const t = realSetup(keyed(G1), store);
    const info = t.manager.create(JSON.parse(saved));
    const loadedBytes = JSON.stringify(info.config);
    t.set(revision);

    await t.manager.start(info.id, { pin: 'take' });

    expect(info.status).toBe('idle');
    expect(t.active(info.id)).toEqual(masked(K2));
    expect(t.envResolvers[0]).toBe(revision);
    expect(t.built[0]).toBe(revision);
    expect(t.reads).toEqual([G2]);
    expect(t.envConfigs[0].provider.apiKeySecretName).toBe(G1);
    expect(JSON.stringify(info.config)).toBe(loadedBytes);
  });

  it('captures the revision after preparation completes', async () => {
    const current = keyed(G3, 3);
    const t = realSetup(keyed(G1), new Map([[G3, K3]]), { prepare: async () => { t.set(current); } });
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    expect(t.built[0]).toBe(current);
    expect(t.reads).toEqual([G3]);
    expect(t.active(info.id)).toEqual(masked(K3));
  });

  it('replace: a member loaded on K1 restarts on K2; its stored copy is not rewritten', async () => {
    const store = new Map([[G1, K1]]);
    const t = realSetup(keyed(G1), store);
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    expect(t.active(info.id)).toEqual(masked(K1));
    store.delete(G1); store.set(G2, K2); t.set(keyed(G2, 2));
    expect(t.active(info.id)).toEqual(masked(K1));
    expect(t.reads).toEqual([G1]);
    await t.manager.stop(info.id);
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.active(info.id)).toEqual(masked(K2));
    expect(t.reads).toEqual([G1, G2]);
    expect(info.config.provider.apiKeySecretName).toBe(G1);
  });

  it('clear: Start directs the user to the gateway editor; Set key then Start runs on K3', async () => {
    const store = new Map([[G1, K1]]);
    const t = realSetup(keyed(G1), store);
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    await t.manager.stop(info.id);
    store.delete(G1); t.set(cleared());
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(/has no API key\. In UnodeAi Settings > Providers, choose Paste key… on its card\.$/);
    expect(info.status).toBe('error');
    store.set(G3, K3); t.set(keyed(G3, 10));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.active(info.id)).toEqual(masked(K3));
  });

  it('a loaded keyless gateway stops before preparation and starts after Set key', async () => {
    const store = new Map<string, string>();
    let preparations = 0;
    const t = realSetup(cleared(), store, { prepare: async () => { preparations++; } });
    const info = t.manager.create(member(cleared()));
    const loadedProvider = structuredClone(info.config.provider);
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(/has no API key\. In UnodeAi Settings > Providers, choose Paste key… on its card\.$/);
    expect(t.reads).toEqual([]);
    expect(t.built).toEqual([]);
    expect(preparations).toBe(0);
    store.set(G2, K2); t.set(keyed(G2, 10));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(preparations).toBe(1);
    expect(t.active(info.id)).toEqual(masked(K2));
    expect(info.config.routeRepair).toBeUndefined();
    expect(info.config.provider).toEqual(loadedProvider);
  });

  it('uses the selected connection at a shared origin even when the saved copy names the other gateway', async () => {
    const endpointBase = 'https://shared.example/v1';
    const registry = new EffectiveConnectionRegistry({ registryRevision: 2, profiles: [
      { schemaVersion: 1, state: 'active', billingKind: 'custom-account', endpointBase,
        connectionId: CUSTOM_GATEWAY_ID, displayName: 'First', revision: 2, secretRef: G2 },
      { schemaVersion: 1, state: 'active', billingKind: 'custom-account', endpointBase,
        connectionId: OTHER_GATEWAY, displayName: 'Second', revision: 1, secretRef: FOREIGN },
    ] });
    const t = realSetup(registry, new Map([[G2, K2], [FOREIGN, K3]]));
    const first = t.manager.create(member(registry, 'first'));
    const secondConfig = member(registry, 'second');
    const second = t.manager.create({ ...secondConfig, route: { ...secondConfig.route!, connectionId: OTHER_GATEWAY } });
    first.config.provider = { providerId: OTHER_GATEWAY, apiKeySecretName: FOREIGN };
    await t.manager.start(first.id, { pin: 'take' });
    await t.manager.start(second.id, { pin: 'take' });
    expect(t.reads).toEqual([G2, FOREIGN]);
    expect(t.active(first.id)).toEqual(masked(K2));
    expect(t.active(second.id)).toEqual(masked(K3));
    expect(first.config.provider.apiKeySecretName).toBe(FOREIGN);
  });

  it('keeps the existing repair for an unresolved route even when another gateway shares the endpoint', async () => {
    const other = new EffectiveConnectionRegistry({ registryRevision: 2, profiles: [
      { schemaVersion: 1, state: 'active', billingKind: 'custom-account', endpointBase: 'https://gateway.example/v1',
        connectionId: OTHER_GATEWAY, displayName: 'Other', revision: 1, secretRef: FOREIGN },
    ] });
    const t = realSetup(other, new Map([[FOREIGN, K3]]));
    const info = t.manager.create(member(keyed(G1)));
    const repair = info.config.routeRepair;
    expect(repair).toMatch(/unavailable on this machine. Repair or rebind/);
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(repair!);
    expect(info.config.routeRepair).toBe(repair);
    expect(t.built).toEqual([]);
    expect(t.reads).toEqual([]);
  });

  it('env and backend use the snapshot the backend was built from, even if a newer one is published right after', async () => {
    const store = new Map([[G2, K2], [G3, K3]]);
    let published = false;
    const t = realSetup(keyed(G2, 2), store, { afterBuild: () => {
      if (!published) { published = true; t.set(keyed(G3, 3)); }
    } });
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.envResolvers[0]).toBe(t.built[0]);
    expect(t.active(info.id)).toEqual(masked(K2));
  });
});
