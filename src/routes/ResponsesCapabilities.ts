import { UNODE_PRODUCTION_BASE } from './BuiltinUnodeEndpoint';
import type { AgentModelParams } from '../types';
import { BUILTIN_CONNECTION_REGISTRY } from './ConnectionRegistry';

const requiresResponses: Readonly<Record<string, readonly string[]>> = {
  unode: ['gpt-6.1-sol', 'gpt-6-astra'],
  openai: ['gpt-6.1-sol', 'gpt-6-astra'],
  openrouter: ['openai/gpt-6.1-sol', 'openai/gpt-6-astra'],
};

export function modelRequiresResponses(connectionId: string, model: string): boolean {
  // Gateway profiles can carry models from the same list under their original IDs.
  return requiresResponses[connectionId]?.includes(model)
    ?? Object.values(requiresResponses).some(models => models.includes(model));
}

export interface ResponsesRoute {
  connectionId: string;
  profileRevision: number;
  endpointBase: string;
  model: string;
}

export interface ResponsesShape {
  stream: boolean;
  maxOutputTokens: number;
  effort?: AgentModelParams['reasoning_effort'];
  temperature?: number;
  topP?: number;
  parallelToolCalls?: boolean;
  encryptedReasoningInclude?: true;
  textFormat?: NonNullable<AgentModelParams['response_format']>;
  toolChoice?: AgentModelParams['tool_choice'];
}

export interface VerifiedResponsesCapability extends ResponsesRoute {
  shape: ResponsesShape;
  images: boolean;
  /** The R1 continuation omits tools. Wire evidence with tools on replay is recorded separately. */
  offersToolsAfterCall?: true;
  requireEncryptedReasoning?: true;
  /** Evidence for a provider pin needs a matching host route selection before it can be used. */
  providerRoutePin?: string;
  evidence: string;
  date: string;
}

const measuredUnodeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const VERIFIED_RESPONSES_CAPABILITIES: readonly VerifiedResponsesCapability[] = Object.freeze(
  measuredUnodeEfforts.map(effort => ({
    connectionId: 'unode',
    profileRevision: 1,
    endpointBase: UNODE_PRODUCTION_BASE,
    model: 'gpt-6.1-sol',
    shape: { stream: true, maxOutputTokens: 32_768, effort },
    images: false,
    evidence: `Live Unode check at ${effort} effort. Two streamed requests completed. The first returned a tool call. The second accepted the tool result with no tools offered again.`,
    date: '2026-11-29',
  })),
);

export function responsesCapabilities(route: ResponsesRoute,
  verified: readonly VerifiedResponsesCapability[] = VERIFIED_RESPONSES_CAPABILITIES): readonly VerifiedResponsesCapability[] {
  const profile = BUILTIN_CONNECTION_REGISTRY.connectionProfile(route.connectionId);
  if (profile?.revision !== route.profileRevision || profile.presentation.endpointDefault !== route.endpointBase
    || !requiresResponses[route.connectionId]?.includes(route.model)) return [];
  return verified.filter(row => row.connectionId === route.connectionId
    && row.profileRevision === route.profileRevision && row.endpointBase === route.endpointBase
    && row.model === route.model && row.providerRoutePin === undefined);
}
