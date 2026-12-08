import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { mergeEnvironment } from '../mergeEnvironment';
import { resolveRequestEnvironment } from '../RequestCredential';
import { BUILTIN_CONNECTION_REGISTRY, routeForConnectionId } from '../../routes/ConnectionRegistry';

// Compile the actual desktop entry point against stand-ins for module state, as the
// CLI wiring tests do; no VS Code host, workspace secret access or external calls.
const source = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');
function compiled(signatures: string[], names: string[], state: Record<string, unknown>): Record<string, any> {
  const js = signatures.map(signature => {
    const start = source.indexOf(signature);
    expect(start).toBeGreaterThanOrEqual(0);
    const body = source.slice(start, source.indexOf('\n}\n', start) + 2);
    return ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  }).join('\n');
  return new Function('state', 'with (state) { ' + js + '; return { ' + names.join(', ') + ' }; }')(state);
}

describe('A1 desktop environment', () => {
  it.each(['win32', 'linux', 'darwin'] as const)('resolves desktop layers on %s', async platform => {
    const inherited = Object.freeze({ Path: 'host', Roam_Api_Key: 'inherited', ROAM_AGENT_ID: 'old', Remove: 'old', Other: 'keep' });
    const configured = Object.freeze({ PATH: 'agent', roam_api_key: 'agent', roam_agent_id: 'bad', Remove: undefined, EMPTY: '' });
    const { resolveEnv } = compiled(['async function resolveEnv('], ['resolveEnv'], {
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
});
