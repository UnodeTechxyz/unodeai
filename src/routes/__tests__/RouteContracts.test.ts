import { BUILTIN_UNODE_ENDPOINT, UNODE_PROFILE_REVISION } from '../BuiltinUnodeEndpoint';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  CONNECTION_PROFILES,
  CONNECTION_SETUP_GROUPS,
  agentRouteFromLegacyConfig,
  apiKeySecretNameForRoute,
  assertActiveConnectionProfile,
  authIdentityRefForRoute,
  captureActiveConnectionProfile,
  connectionProfile,
  displayNameForProviderId,
  manifestDefaultConnectionIds,
  resolveAvailableDefaultProviderId,
} from '../ConnectionRegistry';
import { ModelPricing } from '../../models/ModelPricing';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from './customGatewayFixture';
import {
  AGENT_ROUTE_VERSION,
  assertAgentRoute,
  assertResolvedRoute,
  assertRuntimeCapabilities,
  canonicalEndpointBase,
  coordinatorBriefEgressDestinationKey,
  createResolvedAgentRoute,
  serializeAgentRoute,
} from '../RouteContracts';
import {
  canCoordinateTeam,
  capabilityViolations,
  dropUnsupportedGrants,
  unsupportedModelParamKeys,
} from '../CapabilityGuard';
import { resolveOpenAICompatBaseUrl } from '../../backend/openAICompatBaseUrl';
import { contributedSettingProperties } from '../../settings/contributedSettings';

const MODELS = ['claude-opus-4-8', 'gpt-5-codex', 'codex-cli-default', 'Claude/../gpt', 'ＡＡ'];

it('distinguishes an existing custom gateway called OpenAI without changing its route identity', () => {
  const resolver = customGatewayResolver({ displayName: 'OpenAI' });
  expect(resolver.connectionProfile('openai')).toMatchObject({
    apiKeySecretName: 'OPENAI_API_KEY',
    presentation: { displayName: 'OpenAI', endpointDefault: 'https://api.openai.com/v1' },
  });
  expect(resolver.connectionProfile(CUSTOM_GATEWAY_ID)).toMatchObject({
    id: CUSTOM_GATEWAY_ID,
    apiKeySecretName: CUSTOM_GATEWAY_SECRET_REF,
    presentation: { displayName: 'OpenAI (custom gateway)' },
  });
}, 30_000);

function envelope(connectionId: string, modelId = 'model-a') {
  const profile = connectionProfile(connectionId)!;
  const kind = profile.kind;
  const route = kind === 'claude-headless'
    ? { routeVersion: AGENT_ROUTE_VERSION, kind, connectionId: 'claude-cli' as const, modelId }
    : kind === 'codex-headless'
      ? { routeVersion: AGENT_ROUTE_VERSION, kind, connectionId: 'codex-cli' as const, modelId }
      : { routeVersion: AGENT_ROUTE_VERSION, kind, connectionId, modelId };
  return createResolvedAgentRoute({ route, profile, endpointBase: 'https://Api.Example.test:443/v1/', authIdentityRef: 'OPAQUE_KEY', toolProtocol: 'native' });
}

describe('E0 route contracts', () => {
  it('shows Roam for a saved Roam route while keeping its key and endpoint', () => {
    const route = agentRouteFromLegacyConfig({
      provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, model: 'model-a', backend: 'openai-compat',
    } as Parameters<typeof agentRouteFromLegacyConfig>[0]);
    expect(route.connectionId).toBe('roam');
    expect(displayNameForProviderId(route.connectionId)).toBe('Roam');
    expect(connectionProfile(route.connectionId)?.presentation.billingLabel).toBe('Your Roam connection');
    expect(apiKeySecretNameForRoute(route)).toBe('ROAM_API_KEY');
    expect(resolveOpenAICompatBaseUrl(route)).toBe('https://ai.weroam.xyz/v1');
  });

  it('uses the registry display name for known provider ids and retains an unknown id for repair', () => {
    const resolver = customGatewayResolver({ displayName: 'Personal Gateway' });
    expect(displayNameForProviderId(CUSTOM_GATEWAY_ID, resolver)).toBe('Personal Gateway');
    expect(displayNameForProviderId('custom:tombstoned', resolver)).toBe('custom:tombstoned');
  });

  it('does not let a model spelling choose a connection, backend, or billing kind', () => {
    for (const profile of CONNECTION_PROFILES) {
      for (const model of MODELS) {
        const config: any = {
          provider: { providerId: profile.id === 'claude-cli' ? 'anthropic' : profile.id === 'codex-cli' ? 'codex' : profile.id },
          model,
          // Codex was introduced as an explicit legacy backend; omitting it is a malformed Codex
          // record, not a license to infer a subscription route.
          backend: profile.backendKind,
        };
        const route = agentRouteFromLegacyConfig(config);
        const resolved = envelope(route.connectionId, route.modelId);
        expect(resolved.connectionId).toBe(profile.id);
        expect(resolved.backendKind).toBe(profile.backendKind);
        expect(resolved.billingKind).toBe(profile.billingKind);
      }
    }
  });

  it('canonicalizes only the pinned endpoint components, never a lossy path form', () => {
    expect(canonicalEndpointBase('HTTPS://API.Example.test:443/v1/')).toBe('https://api.example.test/v1');
    expect(canonicalEndpointBase('http://API.Example.test:80/v1')).toBe('http://api.example.test/v1');
    expect(canonicalEndpointBase('https://api.example.test:444/v1')).toBe('https://api.example.test:444/v1');
    expect(canonicalEndpointBase('https://api.example.test/v1/%2e')).not.toBe(canonicalEndpointBase('https://api.example.test/v1/.'));
    expect(canonicalEndpointBase('https://api.example.test/V1')).not.toBe(canonicalEndpointBase('https://api.example.test/v1'));
  });

  it('compares coordinator brief destinations by privacy domain, with exact execution fallback only for unresolved manual routes', () => {
    const selected = envelope('roam', 'model-a');
    const sameKnownPrivacy = createResolvedAgentRoute({
      route: selected.route,
      profile: connectionProfile('roam')!,
      endpointBase: 'https://other.example.test/v1',
      authIdentityRef: 'OPAQUE_KEY',
      privacyDomain: { id: 'shared-retention-domain', status: 'known' },
    });
    const sameKnownPrivacyElsewhere = createResolvedAgentRoute({
      route: selected.route,
      profile: connectionProfile('roam')!,
      endpointBase: 'https://third.example.test/v1',
      authIdentityRef: 'OPAQUE_KEY',
      privacyDomain: { id: 'shared-retention-domain', status: 'known' },
    });
    const unresolvedSameEndpointOtherModel = createResolvedAgentRoute({
      route: { ...selected.route, modelId: 'model-b' },
      profile: connectionProfile('roam')!,
      endpointBase: 'https://manual.example.test/v1',
      authIdentityRef: 'OPAQUE_KEY',
    });
    const unresolvedSameEndpoint = createResolvedAgentRoute({
      route: { ...selected.route, modelId: 'model-c' },
      profile: connectionProfile('roam')!,
      endpointBase: 'https://manual.example.test/v1',
      authIdentityRef: 'OPAQUE_KEY',
    });
    const unresolvedOtherEndpoint = createResolvedAgentRoute({
      route: { ...selected.route, modelId: 'model-c' },
      profile: connectionProfile('roam')!,
      endpointBase: 'https://different-manual.example.test/v1',
      authIdentityRef: 'OPAQUE_KEY',
    });

    expect(coordinatorBriefEgressDestinationKey(sameKnownPrivacy))
      .toBe(coordinatorBriefEgressDestinationKey(sameKnownPrivacyElsewhere));
    expect(coordinatorBriefEgressDestinationKey(unresolvedSameEndpointOtherModel))
      .toBe(coordinatorBriefEgressDestinationKey(unresolvedSameEndpoint));
    expect(coordinatorBriefEgressDestinationKey(unresolvedSameEndpoint))
      .not.toBe(coordinatorBriefEgressDestinationKey(unresolvedOtherEndpoint));
  });

  it('rejects a mismatched resolved envelope before an egress caller can use it', () => {
    const selected = envelope('roam', 'claude-opus-4-8');
    const differentEndpoint = createResolvedAgentRoute({
      route: selected.route,
      profile: connectionProfile('roam')!,
      endpointBase: 'https://other.example.test/v1',
      authIdentityRef: 'OPAQUE_KEY',
      toolProtocol: 'native',
    });
    const sameHostDifferentBasePath = createResolvedAgentRoute({
      route: selected.route,
      profile: connectionProfile('roam')!,
      endpointBase: 'https://api.example.test/v2',
      authIdentityRef: 'OPAQUE_KEY',
      toolProtocol: 'native',
    });
    const differentAuth = createResolvedAgentRoute({
      route: selected.route,
      profile: connectionProfile('roam')!,
      endpointBase: 'https://api.example.test/v1',
      authIdentityRef: 'OTHER_OPAQUE_KEY',
      toolProtocol: 'native',
    });
    const differentModel = envelope('roam', 'gpt-5-codex');
    expect(() => assertResolvedRoute(selected, selected)).not.toThrow();
    expect(() => assertResolvedRoute(selected, differentEndpoint)).toThrow(/endpoint base/);
    expect(() => assertResolvedRoute(selected, sameHostDifferentBasePath)).toThrow(/endpoint base/);
    expect(() => assertResolvedRoute(selected, differentAuth)).toThrow(/auth identity/);
    expect(() => assertResolvedRoute(selected, differentModel)).toThrow(/model/);
  });

  it('pins a registered route to its profile endpoint instead of a runtime config endpoint', () => {
    const route = { routeVersion: AGENT_ROUTE_VERSION, kind: 'openai-compatible' as const, connectionId: 'roam', modelId: 'model-a' };
    const selected = createResolvedAgentRoute({
      route,
      profile: connectionProfile('roam')!,
      endpointBase: resolveOpenAICompatBaseUrl(route),
      authIdentityRef: 'ROAM_API_KEY',
    });
    const forgedRuntimeEnvelope = createResolvedAgentRoute({
      route,
      profile: connectionProfile('roam')!,
      endpointBase: 'https://attacker.test/v1',
      authIdentityRef: 'ROAM_API_KEY',
    });
    expect(selected.executionDomain.canonicalEndpointBase).toBe('https://ai.weroam.xyz/v1');
    expect(() => assertResolvedRoute(selected, forgedRuntimeEnvelope)).toThrow(/endpoint base/);
  });

  it('derives the credential identity from the registered connection', () => {
    const resolver = customGatewayResolver();
    const custom = {
      routeVersion: AGENT_ROUTE_VERSION,
      kind: 'openai-compatible' as const,
      connectionId: CUSTOM_GATEWAY_ID,
      modelId: 'model-a',
    };
    const roam = { ...custom, connectionId: 'roam' as const };
    expect(authIdentityRefForRoute(custom, resolver)).toBe(CUSTOM_GATEWAY_SECRET_REF);
    expect(apiKeySecretNameForRoute(roam)).toBe('ROAM_API_KEY');
    expect(apiKeySecretNameForRoute(custom, resolver)).toBe(CUSTOM_GATEWAY_SECRET_REF);
  });

  it('rejects a stale custom runtime profile after endpoint or key identity changes', () => {
    const route = {
      routeVersion: AGENT_ROUTE_VERSION,
      kind: 'openai-compatible' as const,
      connectionId: CUSTOM_GATEWAY_ID,
      modelId: 'model-a',
    };
    const initial = customGatewayResolver();
    const captured = captureActiveConnectionProfile(route, initial);

    expect(() => assertActiveConnectionProfile(captured, route, initial)).not.toThrow();
    expect(() => assertActiveConnectionProfile(
      captured,
      route,
      customGatewayResolver({ endpoint: 'https://other-gateway.example/v1', revision: 2 }),
    )).toThrow(/changed or is unavailable/);
    expect(() => assertActiveConnectionProfile(
      captured,
      route,
      customGatewayResolver({ secretRef: 'custom-gateway:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:22222222222222222222222222222222', revision: 2 }),
    )).toThrow(/changed or is unavailable/);
  });

  it('does not treat a custom display-name change as a runtime identity change', () => {
    const route = {
      routeVersion: AGENT_ROUTE_VERSION,
      kind: 'openai-compatible' as const,
      connectionId: CUSTOM_GATEWAY_ID,
      modelId: 'model-a',
    };
    const captured = captureActiveConnectionProfile(route, customGatewayResolver({ displayName: 'Gateway One' }));
    expect(() => assertActiveConnectionProfile(
      captured,
      route,
      customGatewayResolver({ displayName: 'Gateway Renamed' }),
    )).not.toThrow();
  });

  it('keeps the host-side final boundary on registry-derived credential identities', () => {
    const extensionSource = fs.readFileSync(path.resolve(process.cwd(), 'src/extension.ts'), 'utf8');
    expect(extensionSource).toContain('authIdentityRef: authIdentityRefForRoute(selected, effectiveConnectionRegistry)');
    expect(extensionSource).toContain('authIdentityRef: authIdentityRefForRoute(runtimeRoute, effectiveConnectionRegistry)');
    expect(extensionSource).not.toContain('authIdentityRef: config.provider.apiKeySecretName');
  });

  it('binds both executable routes to the same public-web policy row', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    const extensionSource = fs.readFileSync(path.resolve(process.cwd(), 'src/extension.ts'), 'utf8');
    const gatewaySource = fs.readFileSync(path.resolve(process.cwd(), 'src/backend/WorkspaceTools.ts'), 'utf8');
    const claudeSource = fs.readFileSync(path.resolve(process.cwd(), 'src/backend/ClaudeHeadlessBackend.ts'), 'utf8');

    // v0.9.99: Allow is the shipped default; Ask and Off stay choices the person makes.
    expect((contributedSettingProperties(pkg.contributes) as Record<string, any>)['unode.webAccess']).toMatchObject({
      default: 'allow',
      enum: ['ask', 'allow', 'off'],
    });
    expect(extensionSource).toContain('new SessionWebAccessApprover(requestWebAccessApproval, joinWebAccessApproval)');
    expect(extensionSource).toContain('webAccess,');
    expect(gatewaySource).toContain('resolveWebAccessPolicy(this.webAccess.policy(), true)');
    expect(claudeSource).toContain("'WebSearch'");
    expect(claudeSource).toContain("'WebFetch'");
    expect(claudeSource).toContain('resolveWebAccessPolicy(webAccess.policy(), this.hasReadCapability())');
  });

  it('makes credentials unrepresentable in serialized routes and rejects dynamic invalid capabilities', () => {
    const route = { routeVersion: AGENT_ROUTE_VERSION, kind: 'openai-compatible' as const, connectionId: 'roam', modelId: 'claude-opus-4-8' };
    expect(serializeAgentRoute(route)).toBe(JSON.stringify(route));
    expect(() => assertAgentRoute({ ...route, apiKey: 'secret' })).toThrow(/unsupported field/);
    expect(() => assertRuntimeCapabilities({
      ...CONNECTION_PROFILES[0].capabilities,
      command: true,
      commandApproval: 'none',
    } as any)).toThrow(/approval mechanism/);
  });

  // The CLI has no model-list command to ask (no `claude models`; an unknown --model exits 0), so a
  // pinned-only catalog silently rots — that is how claude-opus-5 came to be missing from the picker
  // while typing it by hand worked. The always-latest aliases are what keep it from happening again, so
  // losing them is a regression even though nothing would visibly break.
  it('offers Claude Headless the CLI family aliases, so the newest model needs no release', () => {
    const claude = connectionProfile('claude-cli');
    expect(claude?.catalogKind).toBe('claude-cli');
    const ids = (claude?.catalogModels ?? []).map((model) => model.id);
    for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) {
      expect(ids).toContain(alias);
    }
    // Aliases lead: they are the answer that stays right, so they are what the picker suggests first.
    expect(ids.slice(0, 4)).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
    // The newest pinned ids follow the aliases (v0.9.89 field finding F6: the pinned list stopped at Opus 5).
    expect(ids).toEqual([
      'opus', 'sonnet', 'haiku', 'fable',
      'claude-opus-5-6', 'claude-sonnet-5-6',
      'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2',
      'claude-fable-5-1', 'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8',
      'claude-sonnet-5', 'claude-haiku-4-5', 'claude-opus-4-7', 'claude-opus-4-6',
      'claude-sonnet-4-6', 'claude-opus-4-5', 'claude-sonnet-4-5',
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    // v0.9.89: an alias is never priced from a hidden table (it could name a newer, differently priced
    // model). An aliased Claude agent is costed from the CLI's own reported total, labelled as billed or
    // API-equivalent; with no report, it shows tokens and "price unavailable", never $0.
    for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) {
      expect(new ModelPricing().priceFor(alias)).toBeUndefined();
    }
  });

  it('gives every connection a data-owned setup and truthful billing/privacy presentation', () => {
    for (const connection of CONNECTION_PROFILES) {
      expect(connection.presentation.displayName).not.toBe('');
      expect(connection.presentation.runtimeLabel).not.toBe('');
      expect(connection.presentation.billingLabel).not.toBe('');
      expect(connection.presentation.privacySummary).not.toBe('');
      expect(connection.presentation.setup.actionLabel).not.toBe('');
      if (connection.authKind === 'api-key') {
        expect(connection.presentation.setup.kind).toBe('api-key');
        expect(connection.apiKeySecretName).toMatch(/_API_KEY$/);
      } else {
        expect(connection.presentation.setup.kind).toBe('cli');
        expect(connection.presentation.setup.loginCommand).toBeTruthy();
        expect(connection.apiKeySecretName).toBeUndefined();
      }
    }
    expect(CONNECTION_SETUP_GROUPS.map((group) => group.kind)).toEqual([
      'openai-compatible', 'claude-headless', 'codex-headless',
    ]);
    for (const group of CONNECTION_SETUP_GROUPS) {
      expect(CONNECTION_PROFILES.some((connection) => connection.kind === group.kind)).toBe(true);
    }
    for (const id of ['roam', 'unode', 'openrouter', 'openai']) {
      expect(connectionProfile(id)?.presentation.endpointDefault).toMatch(/^https:\/\//);
    }
    expect(connectionProfile('custom')).toBeUndefined();
  });

  it('does not statically enumerate default connections because custom ids are machine-local', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    const setting = (contributedSettingProperties(pkg.contributes) as Record<string, any>)['unode.defaultProvider'];
    expect(setting.default).toBe('unode');
    expect(setting.enum).toBeUndefined();
    expect(manifestDefaultConnectionIds()).toContain('unode');
  });

  it.each(['google', 'ollama', 'unknown-provider'])('repairs an unsupported persisted default %s to Unode', (configured) => {
    expect(resolveAvailableDefaultProviderId(configured)).toEqual({
      providerId: 'unode',
      repairMessage: `unsupported default connection "${configured}".`,
    });
  });

  it('keeps Codex as a new-agent default now that its consent-gated route is available', () => {
    expect(resolveAvailableDefaultProviderId('codex')).toEqual({ providerId: 'codex' });
  });

  it('keeps the retired singleton custom default as an explicit repair instead of falling back', () => {
    expect(resolveAvailableDefaultProviderId('custom')).toEqual({
      providerId: 'custom',
      repairMessage: 'legacy Custom default requires migration and an explicit named gateway selection.',
    });
  });

  it('derives every host-side capability rejection from the same profile row used for presentation', () => {
    for (const profile of CONNECTION_PROFILES) {
      const providerId = profile.id === 'claude-cli' ? 'anthropic' : profile.id === 'codex-cli' ? 'codex' : profile.id;
      const violations = capabilityViolations({
        provider: { providerId },
        backend: profile.backendKind,
        role: 'pm',
        allowedTools: ['read', 'search', 'write', 'execute', 'delegate'],
        mcpServers: ['fixture'],
        skills: [{}],
        playbooks: ['fixture'],
        folderAccess: [{ path: 'src', permission: 'read' }],
        toolProtocol: 'native',
        tier: 'standard',
      } as any);
      const names = violations.map((violation) => violation.capability);
      expect(names.includes('write')).toBe(!profile.capabilities.write);
      expect(names.includes('command')).toBe(!profile.capabilities.command);
      expect(names.includes('delegation')).toBe(!profile.capabilities.delegation);
      expect(names.includes('coordinator')).toBe(!profile.capabilities.coordinator);
      expect(names.includes('mcp')).toBe(!profile.capabilities.mcp);
      expect(names.includes('skills')).toBe(!profile.capabilities.skills);
      expect(names.includes('playbooks')).toBe(!profile.capabilities.playbooks);
      expect(names.includes('folderAccess')).toBe(!profile.capabilities.folderAccess);
      // tier (Smart Mode) and toolProtocol are inapplicable preferences, not blocking capabilities — a route
      // that doesn't use them ignores them; they must NEVER appear as violations (regression: a Claude
      // Headless PM with a Smart Mode tier was hard-rejected and stuck in STARTING).
      expect(names.includes('toolProtocol')).toBe(false);
      expect(names.includes('smartMode')).toBe(false);
      expect(names.includes('availability')).toBe(profile.availability !== 'available');
      expect(canCoordinateTeam(providerId)).toBe(profile.capabilities.coordinator);
    }
  });

  it('does not reject a Claude Headless PM that carries a Smart Mode tier or tool protocol (they are ignored)', () => {
    // Regression: a Claude Headless PM built by a Smart-Mode team carried `tier`, and the capability guard
    // hard-rejected it ("does not use UnodeAi Smart Mode tiers on this route"), leaving it stuck in STARTING.
    // A tier/toolProtocol on a route that doesn't use them is an inapplicable preference, not a violation.
    const violations = capabilityViolations({
      provider: { providerId: 'anthropic' }, // claude-cli connection (Claude Headless)
      backend: 'claude',
      role: 'pm',
      tier: 'standard',
      toolProtocol: 'native',
    } as any);
    const names = violations.map((v) => v.capability);
    expect(names).not.toContain('smartMode');
    expect(names).not.toContain('toolProtocol');
    expect(violations).toEqual([]); // a plain Claude Headless PM with only these preferences starts cleanly
  });

  it('admits the mediated Codex App Server route without an availability violation', () => {
    const codex = connectionProfile('codex-cli')!;
    expect(codex.availability).toBe('available');
    expect(manifestDefaultConnectionIds()).toContain('codex-cli');
    expect(capabilityViolations({
      provider: { providerId: 'codex' }, backend: 'codex', role: 'reviewer', allowedTools: ['read'],
    } as any)).not.toContainEqual(expect.objectContaining({ capability: 'availability' }));
  });

  it('admits Codex Playbooks and maps write independently of its always-sandboxed command tools', () => {
    const base = {
      provider: { providerId: 'codex' }, backend: 'codex', role: 'reviewer',
      playbooks: ['api-contract-review'], toolCeiling: 'bounded',
    } as any;
    expect(capabilityViolations({ ...base, allowedTools: ['read', 'search'] }))
      .not.toContainEqual(expect.objectContaining({ capability: 'playbooks' }));
    expect(capabilityViolations({ ...base, allowedTools: ['read', 'write'] })).toEqual([]);
    expect(capabilityViolations({ ...base, allowedTools: ['read', 'execute'] })).toEqual([]);
    expect(capabilityViolations({ ...base, allowedTools: ['read', 'write', 'execute'] })).toEqual([]);
  });

  it('keeps unsupported saved model parameters visible to persistence but excludes them at the request boundary', () => {
    const codex = connectionProfile('codex-cli')!;
    expect(unsupportedModelParamKeys(codex.capabilities, { temperature: 0.4, reasoning_effort: 'high' }))
      .toEqual(['temperature']);
    expect(unsupportedModelParamKeys(connectionProfile('roam')!.capabilities, { temperature: 0.4 }))
      .toEqual([]);
  });

  it('rejects an unknown hand-edited tool token instead of treating it as a future capability', () => {
    expect(capabilityViolations({
      provider: { providerId: 'codex' }, backend: 'codex', role: 'reviewer', allowedTools: ['read', 'shell-everything'],
    } as any)).toContainEqual(expect.objectContaining({ capability: 'tool', message: expect.stringContaining('shell-everything') }));
  });
});

describe('Agent Builder save adaptation', () => {
  it('removes grants a connection cannot load instead of making the agent unsaveable', () => {
    // Field, v0.9.84: editing a Codex agent kept its playbooks greyed out, the save was rejected with
    // "does not support UnodeAi skill or playbook grants", and the user could neither save nor remove them.
    const codex = connectionProfile('codex-cli')!;
    const selection = { skillIds: ['file-io'], playbooks: ['tdd'], mcpServers: ['docs'], name: 'Codex Tester' };
    const adapted = dropUnsupportedGrants(selection, codex.capabilities);

    expect(adapted.droppedSkills).toBe(!codex.capabilities.skills);
    expect(adapted.droppedPlaybooks).toBe(!codex.capabilities.playbooks);
    expect(adapted.droppedMcp).toBe(!codex.capabilities.mcp);
    if (!codex.capabilities.skills) expect(adapted.selection.skillIds).toEqual([]);
    if (!codex.capabilities.playbooks) expect(adapted.selection.playbooks).toEqual([]);
    else expect(adapted.selection.playbooks).toEqual(['tdd']);
    if (!codex.capabilities.mcp) expect(adapted.selection.mcpServers).toEqual([]);
    expect(adapted.selection.name).toBe('Codex Tester');
    // What remains must pass the same check the save runs, so the save can succeed.
    const violations = capabilityViolations({
      provider: { providerId: 'codex' }, backend: 'codex', role: 'reviewer',
      skills: adapted.selection.skillIds.map((id) => ({ id })) as any,
      playbooks: adapted.selection.playbooks, mcpServers: adapted.selection.mcpServers,
    } as any);
    expect(violations.filter((v) => v.capability === 'skills' || v.capability === 'mcp')).toEqual([]);
  });

  it('keeps grants on a connection that loads them', () => {
    const unode = connectionProfile('unode')!;
    const selection = { skillIds: ['file-io'], playbooks: ['tdd'], mcpServers: ['docs'] };
    const adapted = dropUnsupportedGrants(selection, unode.capabilities);
    expect(adapted.droppedSkills).toBe(false);
    expect(adapted.droppedPlaybooks).toBe(false);
    expect(adapted.selection.playbooks).toEqual(['tdd']);
  });
});

it('pins the production built-in route and existing secret to the immutable build profile', () => {
  expect(connectionProfile('unode')).toMatchObject({ revision: UNODE_PROFILE_REVISION, apiKeySecretName: 'UNODE_API_KEY',
    presentation: { endpointDefault: BUILTIN_UNODE_ENDPOINT.base } });
});
