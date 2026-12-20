import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { environmentValue, mergeEnvironment } from '../mergeEnvironment';
import { requestCredential, resolveRequestEnvironment } from '../RequestCredential';
import { BUILTIN_CONNECTION_REGISTRY, apiKeySecretNameForRoute, routeForConnectionId } from '../../routes/ConnectionRegistry';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from '../../routes/__tests__/customGatewayFixture';

// Compile the actual desktop entry point against stand-ins for module state, as the
// CLI wiring tests do; no VS Code host, workspace secret access or external calls.
const source = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');
const environmentFunctions = ['async function readStoredModelCredential(', 'async function resolveEnv('];
function compiled(signatures: string[], names: string[], state: Record<string, unknown>): Record<string, any> {
  const js = signatures.map(signature => {
    const start = source.indexOf(signature);
    expect(start).toBeGreaterThanOrEqual(0);
    const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
    return ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  }).join('\n');
  return new Function('state', 'with (state) { ' + js + '; return { ' + names.join(', ') + ' }; }')({
    storedModelCredentials: new Map(), resolvedModelCredentials: new Map(), summaryRouteRefusals: new WeakMap(),
    apiKeySecretNameForRoute, environmentValue, spendHost: undefined, ...state,
  });
}

describe('A1 desktop environment', () => {
  it.each(['win32', 'linux', 'darwin'] as const)('resolves desktop layers on %s', async platform => {
    const inherited = Object.freeze({ Path: 'host', Roam_Api_Key: 'inherited', ROAM_AGENT_ID: 'old', Remove: 'old', Other: 'keep' });
    const configured = Object.freeze({ PATH: 'agent', roam_api_key: 'agent', roam_agent_id: 'bad', Remove: undefined, EMPTY: '' });
    const { resolveEnv } = compiled(environmentFunctions, ['resolveEnv'], {
      process: { env: inherited, platform }, mergeEnvironment,
      resolveRequestEnvironment, secrets: { get: async () => 'fixture-secret' },
      effectiveConnectionRegistry: BUILTIN_CONNECTION_REGISTRY,
    });
    const result = await resolveEnv({ route: routeForConnectionId('roam', 'fixture'), env: configured, id: 'member', role: 'worker' });
    expect(result).toEqual(platform === 'win32'
      ? { Path: 'agent', Roam_Api_Key: 'fixture-secret', ROAM_AGENT_ID: 'member', ROAM_AGENT_ROLE: 'worker', Remove: undefined, EMPTY: '', Other: 'keep' }
      : { Path: 'host', PATH: 'agent', Roam_Api_Key: 'inherited', roam_api_key: 'agent', ROAM_API_KEY: 'fixture-secret', ROAM_AGENT_ID: 'member', roam_agent_id: 'bad', ROAM_AGENT_ROLE: 'worker', Remove: undefined, EMPTY: '', Other: 'keep' });
    expect(Object.hasOwn(result, 'Remove')).toBe(true);
    expect(inherited.Path).toBe('host');
    expect(configured.PATH).toBe('agent');
  });

  it('reads only the supplied launch revision for a saved gateway member', async () => {
    const currentRef = `custom-gateway:${CUSTOM_GATEWAY_ID.slice('custom:'.length)}:22222222222222222222222222222222`;
    const captured = customGatewayResolver({ secretRef: currentRef, revision: 2 });
    const latest = customGatewayResolver({ secretRef: 'newer-ref', revision: 3 });
    const reads: string[] = [];
    const { resolveEnv } = compiled(environmentFunctions, ['resolveEnv'], {
      process: { env: {}, platform: 'linux' }, mergeEnvironment, resolveRequestEnvironment,
      secrets: { get: async (name: string) => { reads.push(name); return 'fixture-secret'; } },
      effectiveConnectionRegistry: latest,
    });
    const config = {
      id: 'member',
      role: 'worker',
      route: routeForConnectionId(CUSTOM_GATEWAY_ID, 'fixture', captured),
      provider: { providerId: CUSTOM_GATEWAY_ID, apiKeySecretName: CUSTOM_GATEWAY_SECRET_REF },
    };
    const saved = JSON.stringify(config);
    expect(await resolveEnv(config, captured)).toEqual({
      [currentRef]: 'fixture-secret', ROAM_AGENT_ID: 'member', ROAM_AGENT_ROLE: 'worker',
    });
    expect(reads).toEqual([currentRef]);
    expect(JSON.stringify(config)).toBe(saved);
  });

  it.each(['unode', 'roam', 'openrouter', 'openai', CUSTOM_GATEWAY_ID])(
    'prefers current storage for %s and falls back to the environment after deletion', async connectionId => {
      const registry = connectionId === CUSTOM_GATEWAY_ID ? customGatewayResolver() : BUILTIN_CONNECTION_REGISTRY;
      const route = routeForConnectionId(connectionId, 'fixture', registry);
      const reference = apiKeySecretNameForRoute(route, registry)!;
      const keys = new Map<string, string>();
      const env = { [reference]: 'invented-env-only' };
      const credentialChanged = vi.fn();
      const { resolveEnv } = compiled(environmentFunctions, ['resolveEnv'], {
        process: { env, platform: 'linux' },
        mergeEnvironment, resolveRequestEnvironment, effectiveConnectionRegistry: registry,
        secrets: { get: async (name: string) => keys.get(name) },
        spendHost: { credentialChanged },
      });
      const read = async () => requestCredential(route, registry,
        await resolveEnv({ route, id: 'member', role: 'worker' }, registry), 'linux');
      expect(await read()).toBe('invented-env-only');
      keys.set(reference, 'invented-stored');
      expect(await read()).toBe('invented-stored');
      keys.set(reference, 'invented-replacement');
      expect(await read()).toBe('invented-replacement');
      keys.delete(reference);
      expect(await read()).toBe('invented-env-only');
      expect(credentialChanged.mock.calls).toEqual([[[connectionId]], [[connectionId]], [[connectionId]]]);
      delete env[reference];
      expect(await read()).toBe('');
      expect(credentialChanged).toHaveBeenCalledTimes(3);
      keys.set(reference, 'invented-restored');
      expect(await read()).toBe('invented-restored');
    },
  );
});
