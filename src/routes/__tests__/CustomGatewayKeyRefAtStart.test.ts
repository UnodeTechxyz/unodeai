import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MessageBus } from '../../bus/MessageBus';
import type { AgentBackend, BackendEventHandler } from '../../backend/AgentBackend';
import { type FetchFn, OpenAICompatBackend } from '../../backend/OpenAICompatBackend';
import { resolveRequestEnvironment } from '../../host/RequestCredential';
import { SessionManager } from '../../session/SessionManager';
import type { AgentConfig } from '../../types';
import { assertAgentConfigApiKeyOwnership, type ConnectionResolver, EffectiveConnectionRegistry } from '../ConnectionRegistry';
import {
  customGatewayKeylessRepair,
  migrateAgentConfigOrRepair,
  withCurrentCustomGatewayKeyRef,
} from '../RouteMigration';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from './customGatewayFixture';

// v0.9.114 KEYREF: a custom gateway key replace makes a new SecretStorage reference; a member's provider copy must be
// derived again at Start (installed smoke run 11: Start of a member after a replace was Blocked until a reload).
const OPAQUE = CUSTOM_GATEWAY_ID.slice('custom:'.length);
const G1 = CUSTOM_GATEWAY_SECRET_REF;
const G2 = `custom-gateway:${OPAQUE}:22222222222222222222222222222222`;
const G3 = `custom-gateway:${OPAQUE}:33333333333333333333333333333333`;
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
const withRef = (config: AgentConfig, apiKeySecretName: string): AgentConfig =>
  ({ ...config, provider: { ...config.provider, apiKeySecretName } });

describe('withCurrentCustomGatewayKeyRef: ownership table', () => {
  const now = keyed(G2, 2);
  const stale = member(keyed(G1));

  it('an earlier generation of the same connection is refused today and projected to the current reference', () => {
    expect(stale.provider.apiKeySecretName).toBe(G1);
    expect(() => assertAgentConfigApiKeyOwnership(stale, now)).toThrow(/must use SecretStorage key/);
    const projected = withCurrentCustomGatewayKeyRef(stale, now);
    expect(projected.provider).toEqual({ ...stale.provider, apiKeySecretName: G2 });
    expect(projected.route).toEqual(stale.route);
    expect(() => assertAgentConfigApiKeyOwnership(projected, now)).not.toThrow();
    expect(stale.provider.apiKeySecretName).toBe(G1);
  });

  it('the current reference and an empty same-connection reference both run on the current reference', () => {
    expect(withCurrentCustomGatewayKeyRef(withRef(stale, G2), now).provider.apiKeySecretName).toBe(G2);
    expect(withCurrentCustomGatewayKeyRef(withRef(stale, ''), now).provider.apiKeySecretName).toBe(G2);
  });

  it.each([
    ['another connection\'s reference', FOREIGN],
    ['a built-in key name', 'OPENAI_API_KEY'],
    ['a malformed reference', `custom-gateway:${OPAQUE}:not-hex`],
    ['an uppercase look-alike', `custom-gateway:${OPAQUE.toUpperCase()}:22222222222222222222222222222222`],
  ])('%s is returned unchanged and the exact assertion still refuses it', (_label, ref) => {
    const tampered = withRef(stale, ref);
    expect(withCurrentCustomGatewayKeyRef(tampered, now)).toBe(tampered);
    expect(() => assertAgentConfigApiKeyOwnership(tampered, now)).toThrow(/must use SecretStorage key/);
  });

  it('a provider id that does not match the route is returned unchanged', () => {
    const mismatched = { ...stale, provider: { providerId: 'openai', apiKeySecretName: G1 } };
    expect(withCurrentCustomGatewayKeyRef(mismatched, now)).toBe(mismatched);
  });

  it('a cleared profile changes nothing, also with a foreign reference', () => {
    expect(withCurrentCustomGatewayKeyRef(stale, cleared())).toBe(stale);
    const tampered = withRef(stale, FOREIGN);
    expect(withCurrentCustomGatewayKeyRef(tampered, cleared())).toBe(tampered);
  });

  it('unregistered, built-in and route-less configs are returned unchanged', () => {
    const unregistered = { ...stale, route: { routeVersion: 1, kind: 'openai-compatible', connectionId: 'custom:cccccccccccccccccccccccccccccccc', modelId: 'm' } } as AgentConfig;
    expect(withCurrentCustomGatewayKeyRef(unregistered, now)).toBe(unregistered);
    const builtIn = { ...stale, provider: { providerId: 'openai', apiKeySecretName: 'OPENAI_API_KEY' },
      route: { routeVersion: 1, kind: 'openai-compatible', connectionId: 'openai', modelId: 'gpt' } } as AgentConfig;
    expect(withCurrentCustomGatewayKeyRef(builtIn, now)).toBe(builtIn);
    const { route: _route, ...routeless } = stale;
    expect(withCurrentCustomGatewayKeyRef(routeless as AgentConfig, now)).toBe(routeless);
  });
});

class ReadyBackend implements AgentBackend {
  private handler: BackendEventHandler | undefined;
  constructor(readonly agentId: string) {}
  onEvent(handler: BackendEventHandler): () => void { this.handler = handler; return () => { this.handler = undefined; }; }
  async start(): Promise<void> { this.handler?.({ kind: 'ready' }); }
  sendUserTurn(): void {}
  async stop(): Promise<void> { this.handler?.({ kind: 'exit', code: 0 }); }
  isAlive(): boolean { return true; }
}

/** The host factory's credential boundary, as in extension.ts createBackend, against the live resolver. */
function setup(initial: ConnectionResolver, prepare?: () => Promise<void>) {
  let resolver = initial;
  const built: AgentConfig[] = [];
  const envFor: AgentConfig[] = [];
  const manager = new SessionManager(5, new MessageBus(), {
    connectionResolver: () => resolver,
    createBackend: (config) => {
      assertAgentConfigApiKeyOwnership(config, resolver);
      built.push(config);
      return new ReadyBackend(config.id);
    },
    resolveEnv: async (config) => { envFor.push(config); return {}; },
    ...(prepare ? { prepareBackendStart: prepare } : {}),
  });
  return { manager, built, envFor, set: (next: ConnectionResolver) => { resolver = next; } };
}

describe('SessionManager.start: the key reference of a custom gateway member', () => {
  it('a member loaded on g1 starts on g2 after a replace, without a reload and without a roster write-back', async () => {
    const t = setup(keyed(G1));
    const info = t.manager.create(member(keyed(G1)));
    t.set(keyed(G2, 2));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.built.map(c => c.provider.apiKeySecretName)).toEqual([G2]);
    expect(info.config.provider.apiKeySecretName).toBe(G1);
    expect(t.envFor).toHaveLength(1);
  });

  it('the reference is taken after the preparation wait (a replace during it is used)', async () => {
    const t: ReturnType<typeof setup> = setup(keyed(G1), async () => { t.set(keyed(G3, 3)); });
    const info = t.manager.create(member(keyed(G1)));
    t.set(keyed(G2, 2));
    await t.manager.start(info.id, { pin: 'take' });
    expect(t.built.map(c => c.provider.apiKeySecretName)).toEqual([G3]);
  });

  it('restart after a replace uses the new generation', async () => {
    const t = setup(keyed(G1));
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    t.set(keyed(G2, 2));
    await t.manager.stop(info.id);
    await t.manager.start(info.id, { pin: 'take' });
    expect(t.built.map(c => c.provider.apiKeySecretName)).toEqual([G1, G2]);
  });

  it('a tampered foreign reference is still refused at backend creation and the member is Blocked', async () => {
    const t = setup(keyed(G1));
    const info = t.manager.create(member(keyed(G1)));
    // Creation normalizes the copy from the registry; an in-memory caller that changes it afterwards is the case the
    // host's exact ownership assertion exists for.
    info.config.provider = { ...info.config.provider, apiKeySecretName: FOREIGN };
    t.set(keyed(G2, 2));
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(/must use SecretStorage key/);
    expect(info.status).toBe('error');
    expect(t.built).toHaveLength(0);
  });

  it('a member loaded while the key was cleared starts after Set key; still cleared keeps the existing message', async () => {
    const t = setup(cleared());
    const info = t.manager.create(member(cleared()));
    const repair = customGatewayKeylessRepair(CUSTOM_GATEWAY_ID);
    expect(info.config.routeRepair).toBe(repair);
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(repair);
    expect(info.errorMessage).toBe(repair);
    t.set(keyed(G2, 10));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(info.config.routeRepair).toBeUndefined();
    expect(t.built.map(c => c.provider.apiKeySecretName)).toEqual([G2]);
  });

  it('an unrelated repair is never cleared by a keyed registry', async () => {
    const t = setup(new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [] }));
    const info = t.manager.create(member(keyed(G1)));
    expect(info.config.routeRepair).toMatch(/unavailable on this machine/);
    t.set(keyed(G2, 2));
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(/unavailable on this machine/);
    expect(t.built).toHaveLength(0);
  });
});

// Audit F3: the production Start with a real OpenAI-compatible backend, the host's env resolution and fake
// SecretStorage. The backend reads its key from the env at start (no network); its masked active credential shows
// which generation it actually runs on.
const K1 = 'k1aa' + 'invented'.repeat(5) + 'k1zz';
const K2 = 'k2bb' + 'invented'.repeat(5) + 'k2yy';
const K3 = 'k3cc' + 'invented'.repeat(5) + 'k3xx';
const masked = (key: string) => ({ kind: 'masked', label: `${key.slice(0, 4)}••••${key.slice(-4)}` });

const folders: string[] = [];
afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });

function realSetup(initial: ConnectionResolver, store: Map<string, string>, afterBuild?: () => void) {
  let resolver = initial;
  const folder = mkdtempSync(join(tmpdir(), 'unode-keyref-'));
  folders.push(folder);
  const envResolvers: ConnectionResolver[] = [];
  const built: ConnectionResolver[] = [];
  const noNetwork = (async () => { throw new Error('no network in this test'); }) as unknown as FetchFn;
  const manager = new SessionManager(5, new MessageBus(), {
    connectionResolver: () => resolver,
    createBackend: (config) => {
      assertAgentConfigApiKeyOwnership(config, resolver);
      built.push(resolver);
      const backend = new OpenAICompatBackend({ ...config, workingDirectory: folder }, noNetwork, undefined, undefined, undefined, { connectionResolver: resolver });
      afterBuild?.();
      return backend;
    },
    resolveEnv: (config, captured) => {
      envResolvers.push(captured!);
      return resolveRequestEnvironment(config.route!, captured ?? resolver, process.platform, {}, config.env,
        async name => store.get(name));
    },
  });
  const active = (id: string) => (manager.getBackend(id) as OpenAICompatBackend | undefined)?.activeCredentialDisplay()?.credential;
  return { manager, envResolvers, built, active, set: (next: ConnectionResolver) => { resolver = next; } };
}

describe('Start with a real backend: the key it actually runs on', () => {
  it('replace: a member loaded on K1 restarts on K2; its stored copy is not rewritten', async () => {
    const store = new Map([[G1, K1]]);
    const t = realSetup(keyed(G1), store);
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    expect(t.active(info.id)).toEqual(masked(K1));
    await t.manager.stop(info.id);
    store.delete(G1); store.set(G2, K2); t.set(keyed(G2, 2));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.active(info.id)).toEqual(masked(K2));
    expect(info.config.provider.apiKeySecretName).toBe(G1);
  });

  it('clear: Start fails with the existing missing-key message and runs nothing; Set key then Start runs on K3', async () => {
    const store = new Map([[G1, K1]]);
    const t = realSetup(keyed(G1), store);
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    await t.manager.stop(info.id);
    store.delete(G1); t.set(cleared());
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(`No API key for ${CUSTOM_GATEWAY_ID}`);
    expect(info.status).toBe('error');
    store.set(G3, K3); t.set(keyed(G3, 10));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.active(info.id)).toEqual(masked(K3));
  });

  it('loaded keyless: Set key then Start runs on the key; the stored provider copy is left exactly as loaded', async () => {
    const store = new Map<string, string>();
    const t = realSetup(cleared(), store);
    const info = t.manager.create(member(cleared()));
    const loadedProvider = structuredClone(info.config.provider);
    store.set(G2, K2); t.set(keyed(G2, 10));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.active(info.id)).toEqual(masked(K2));
    expect(info.config.routeRepair).toBeUndefined();
    expect(info.config.provider).toEqual(loadedProvider);
  });

  it('loaded keyless with a copy naming another connection: the keyless repair stays and nothing starts', async () => {
    const store = new Map([[G2, K2], [FOREIGN, 'foreign-invented-key-0000000000000000000000']]);
    const t = realSetup(cleared(), store);
    const info = t.manager.create(member(cleared()));
    info.config.provider = { ...info.config.provider, apiKeySecretName: FOREIGN };
    t.set(keyed(G2, 10));
    const repair = customGatewayKeylessRepair(CUSTOM_GATEWAY_ID);
    await expect(t.manager.start(info.id, { pin: 'take' })).rejects.toThrow(repair);
    expect(info.config.routeRepair).toBe(repair);
    expect(t.built).toHaveLength(0);
  });

  it('env and backend use the snapshot the backend was built from, even if a newer one is published right after', async () => {
    const store = new Map([[G2, K2], [G3, K3]]);
    let published = false;
    const t: ReturnType<typeof realSetup> = realSetup(keyed(G2, 2), store, () => { if (!published) { published = true; t.set(keyed(G3, 3)); } });
    const info = t.manager.create(member(keyed(G1)));
    await t.manager.start(info.id, { pin: 'take' });
    expect(info.status).toBe('idle');
    expect(t.envResolvers[0]).toBe(t.built[0]);
    expect(t.active(info.id)).toEqual(masked(K2));
  });
});
