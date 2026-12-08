import type { AgentRoute } from '../routes/RouteContracts';
import { apiKeySecretNameForRoute, type ConnectionResolver } from '../routes/ConnectionRegistry';
import { environmentValue, mergeEnvironment } from './mergeEnvironment';

/** The only environment merge used for a request and its next-start credential display. */
export async function resolveRequestEnvironment(route: AgentRoute, registry: ConnectionResolver,
  platform: NodeJS.Platform, inherited: NodeJS.ProcessEnv, configured: NodeJS.ProcessEnv | undefined,
  readSecret: (name: string) => Promise<string | undefined>): Promise<NodeJS.ProcessEnv> {
  let env = mergeEnvironment(platform, inherited, configured);
  const reference = apiKeySecretNameForRoute(route, registry);
  if (reference) {
    const key = await readSecret(reference);
    if (key) env = mergeEnvironment<string | undefined>(platform, env, { [reference]: key });
  }
  return env;
}

export function requestCredential(route: AgentRoute, registry: ConnectionResolver,
  env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const reference = apiKeySecretNameForRoute(route, registry);
  return reference ? environmentValue(env, reference, platform) ?? '' : '';
}

export type CredentialDisplay =
  | { kind: 'masked'; label: string }
  | { kind: 'not-configured' | 'identity-unavailable' | 'cli-managed-sign-in' };

/** No original length, hash, or raw identity leaves this projection. Array.from counts Unicode code points. */
export function maskCredential(value: unknown): CredentialDisplay {
  if (value === undefined || value === '') return { kind: 'not-configured' };
  if (typeof value !== 'string' || /[\p{Cc}\p{Cs}]/u.test(value)) return { kind: 'identity-unavailable' };
  const chars = Array.from(value);
  if (chars.length < 20) return { kind: 'masked', label: 'Configured; too short to show safely' };
  const prefix = chars.length >= 40 ? chars.slice(0, 4).join('') : '';
  return { kind: 'masked', label: prefix + '••••' + chars.slice(-4).join('') };
}

export interface ActiveCredentialDisplay {
  connectionId: string;
  profileRevision: number;
  generation: number;
  credential: CredentialDisplay;
}

export interface CredentialDisplayRow {
  agentName?: string;
  active?: ActiveCredentialDisplay;
  nextStart: CredentialDisplay;
}

export async function configuredCredentialDisplay(route: AgentRoute, registry: ConnectionResolver,
  platform: NodeJS.Platform, inherited: NodeJS.ProcessEnv, configured: NodeJS.ProcessEnv | undefined,
  readSecret: (name: string) => Promise<string | undefined>): Promise<CredentialDisplay> {
  try {
    if (route.kind === 'claude-headless' || route.kind === 'codex-headless') return { kind: 'cli-managed-sign-in' };
    const env = await resolveRequestEnvironment(route, registry, platform, inherited, configured, readSecret);
    return maskCredential(requestCredential(route, registry, env, platform));
  } catch {
    // A failed lookup is not evidence that a key is absent. Never surface the exception (may contain secrets).
    return { kind: 'identity-unavailable' };
  }
}

export function credentialDisplayRow(connectionId: string, nextStart: CredentialDisplay,
  active?: ActiveCredentialDisplay, agentName?: string): CredentialDisplayRow {
  return { agentName, nextStart, active: active?.connectionId === connectionId ? active : undefined };
}
