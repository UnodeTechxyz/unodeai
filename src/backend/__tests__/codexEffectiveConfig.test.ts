import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { assertCodexEffectiveProcessConfig, codexEffectiveModelProvider, codexInitializeParams } from '../codexEffectiveConfig';
import { buildCodexAppServerArgs, codexLaunchTrustRoots, codexProjectTrustKeys, codexProtocolPermissionSettings } from '../CodexSpawnArgs';

// The design these tests realise: the assertions an agent start makes on App Server's own `config/read` answer, moved
// into one pure function that the start and the compatibility check share, unchanged in behaviour (CodexBackend.test.ts
// passes unchanged); and the `initialize` request both send.

function effective(profile: Parameters<typeof codexProtocolPermissionSettings>[0], overrides: Record<string, unknown> = {}, layers: unknown[] = []) {
  const settings = codexProtocolPermissionSettings(profile);
  return {
    config: {
      model_provider: 'openai',
      analytics: { enabled: false }, otel: { exporter: 'none' },
      approval_policy: settings.approvalPolicy, approvals_reviewer: settings.approvalsReviewer, sandbox_mode: settings.sandboxMode,
      sandbox_workspace_write: { network_access: settings.networkAccess },
      apps: { _default: { default_tools_approval_mode: settings.appApprovalMode, approvals_reviewer: settings.appApprovalsReviewer } },
      ...overrides,
    },
    layers,
  };
}

describe('the effective-config assertions', () => {
  it('uses CLI-validated feature names when disabling native apps and plugins', () => {
    const argv = buildCodexAppServerArgs(undefined, 'read-only', false, false, []);
    expect(argv.filter((_, index) => argv[index - 1] === '--disable')).toEqual(['apps', 'plugins']);
  });

  it('accept every profile when its host-owned values are in effect', () => {
    for (const profile of ['ask-for-approval', 'read-only', 'approve-for-me', 'full-access'] as const) {
      expect(() => assertCodexEffectiveProcessConfig(effective(profile), { profile })).not.toThrow();
    }
  });

  it.each([
    ['analytics', { analytics: { enabled: true } }, 'Codex refused to start: analytics remained enabled despite the privacy override.'],
    ['analytics missing', { analytics: {} }, 'Codex refused to start: analytics remained enabled despite the privacy override.'],
    ['OTel', { otel: { exporter: 'otlp-http' } }, 'Codex refused to start: OTel export remained enabled despite the privacy override.'],
    ['the approval policy', { approval_policy: 'never' }, 'Codex refused to start: the host-owned approval policy did not win over local configuration.'],
    ['the sandbox', { sandbox_mode: 'danger-full-access' }, 'Codex refused to start: the host-owned sandbox profile did not win over local configuration.'],
    ['the network', { sandbox_workspace_write: { network_access: true } }, 'Codex refused to start: the host-owned sandbox network setting did not win over local configuration.'],
    ['the reviewer', { approvals_reviewer: 'auto_review' }, 'Codex refused to start: the host-owned approval reviewer did not win over local configuration.'],
    ['the MCP approval mode', { apps: { _default: { default_tools_approval_mode: 'approve', approvals_reviewer: 'user' } } }, 'Codex refused to start: MCP tool approval did not match the host-owned permission profile.'],
    ['the MCP reviewer', { apps: { _default: { default_tools_approval_mode: 'prompt', approvals_reviewer: 'auto_review' } } }, 'Codex refused to start: MCP tool approval did not match the host-owned permission profile.'],
  ])('refuse when %s is not the host-owned value', (_name, overrides, message) => {
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', overrides), { profile: 'ask-for-approval', platform: 'linux' })).toThrow(message);
  });

  it('say how to fix a Windows downgrade of workspace-write to read-only, on Windows only', () => {
    const downgraded = effective('ask-for-approval', { sandbox_mode: 'read-only' });
    expect(() => assertCodexEffectiveProcessConfig(downgraded, { profile: 'ask-for-approval', platform: 'win32' })).toThrow(/Codex downgraded workspace-write to read-only/);
    expect(() => assertCodexEffectiveProcessConfig(downgraded, { profile: 'ask-for-approval', platform: 'linux' })).toThrow(/sandbox profile did not win/);
  });

  // v0.9.102 (R2): network the person allowed for this session must be reported in effect; omitted proves nothing.
  it('require network reported on when this session allows it, and refuse it on when it does not', () => {
    for (const profile of ['ask-for-approval', 'approve-for-me'] as const) {
      const on = codexProtocolPermissionSettings(profile, true);
      expect(on.networkAccess).toBe(true);
      expect(() => assertCodexEffectiveProcessConfig(effective(profile, { sandbox_workspace_write: { network_access: true } }),
        { profile, sessionNetwork: true })).not.toThrow();
      expect(() => assertCodexEffectiveProcessConfig(effective(profile, { sandbox_workspace_write: {} }),
        { profile, sessionNetwork: true })).toThrow(/network allowed for this session is not in effect/);
      expect(() => assertCodexEffectiveProcessConfig(effective(profile, { sandbox_workspace_write: { network_access: false } }),
        { profile, sessionNetwork: true })).toThrow(/network allowed for this session is not in effect/);
      expect(() => assertCodexEffectiveProcessConfig(effective(profile, { sandbox_workspace_write: { network_access: true } }),
        { profile })).toThrow(/network setting did not win/);
    }
    expect(codexProtocolPermissionSettings('read-only', true).networkAccess).toBe(false);
  });

  it('refuses when the sandbox network value is not reported', () => {
    for (const profile of ['ask-for-approval', 'read-only', 'full-access'] as const) {
      expect(() => assertCodexEffectiveProcessConfig(effective(profile, { sandbox_workspace_write: {} }), { profile }))
        .toThrow(/sandbox network setting did not win/);
    }
  });

  it('requires explicit disablement for every native MCP server named in the launch override', () => {
    const expectation = { profile: 'ask-for-approval', nativeMcp: 'disabled', disabledNativeMcpServers: ['docs'] } as const;
    const features = { apps: false, plugins: false };
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', { features, mcp_servers: {} }), expectation))
      .toThrow(/could not confirm native MCP is disabled/);
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', {
      features, mcp_servers: { docs: { enabled: false } },
    }), expectation)).not.toThrow();
  });

  it('rejects a newly reported enabled server after the targeted server is disabled', () => {
    const response = effective('ask-for-approval', {
      features: { apps: false, plugins: false },
      mcp_servers: { targeted: { enabled: false }, added: { enabled: true } },
    });
    expect(() => assertCodexEffectiveProcessConfig(response, {
      profile: 'ask-for-approval', nativeMcp: 'disabled', disabledNativeMcpServers: ['targeted'],
    })).toThrow(/could not confirm native MCP is disabled/);
  });

  it.each([
    ['apps', { features: { apps: true, plugins: false }, mcp_servers: {} }],
    ['plugins', { features: { apps: false, plugins: true }, mcp_servers: {} }],
    ['a native MCP server', { features: { apps: false, plugins: false }, mcp_servers: { docs: { enabled: true } } }],
  ])('refuses when %s remains enabled', (_name, overrides) => {
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', overrides),
      { profile: 'ask-for-approval', nativeMcp: 'disabled' })).toThrow(/could not confirm native MCP is disabled/);
  });

  it('refuses when the native search override is not in effect', () => {
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', { web_search: 'cached' }),
      { profile: 'ask-for-approval', nativeSearchDisabled: true })).toThrow(/native web search did not follow/);
  });

  it('require the project layer disabled for user-only and enabled for native', () => {
    const disabled = [{ name: { type: 'project' }, disabledReason: 'untrusted' }];
    const enabled = [{ name: { type: 'project' } }];
    const profile = 'ask-for-approval' as const;
    const projectRoot = path.resolve('project');
    const [key] = codexProjectTrustKeys([projectRoot]);
    const userOnly = { profile, repository: { projectRoot, mode: 'user-only' as const } };
    const native = { profile, repository: { projectRoot, mode: 'native' as const } };
    const untrusted = { projects: Object.fromEntries(
      codexProjectTrustKeys(codexLaunchTrustRoots(userOnly.repository)).map(name => [name, { trust_level: 'untrusted' }]),
    ) };
    const trusted = { projects: { [key]: { trust_level: 'trusted' } } };
    expect(() => assertCodexEffectiveProcessConfig(effective(profile, untrusted, disabled), userOnly)).not.toThrow();
    expect(() => assertCodexEffectiveProcessConfig(effective(profile, untrusted, enabled), userOnly))
      .toThrow('Codex refused to start: Continue without project automation did not disable the project configuration layer.');
    expect(() => assertCodexEffectiveProcessConfig(effective(profile, untrusted, [
      { name: { type: 'project' }, disabledReason: ' ' },
    ]), userOnly)).toThrow(/did not disable the project configuration layer/);
    expect(() => assertCodexEffectiveProcessConfig(effective(profile, trusted, enabled), native)).not.toThrow();
    expect(() => assertCodexEffectiveProcessConfig(effective(profile, trusted, disabled), native))
      .toThrow('Codex refused to start: Trust and load did not enable the project configuration layer.');
    // Without a trust override, the project layer is not judged.
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', {}, enabled), { profile: 'ask-for-approval' })).not.toThrow();
  });

  it('requires every effective trust key through the volume root even without a project layer', () => {
    const projectRoot = path.resolve('project');
    const cwd = path.join(projectRoot, 'agent');
    const repository = { projectRoot, cwd, mode: 'user-only' } as const;
    const expectation = { profile: 'ask-for-approval', repository } as const;
    const [rootKey, cwdKey, ancestorKey] = codexProjectTrustKeys([projectRoot, cwd, path.dirname(projectRoot)]);
    const projects = Object.fromEntries(codexProjectTrustKeys(codexLaunchTrustRoots(repository)).map(key => [
      key, { trust_level: 'untrusted' },
    ]));
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval'), expectation))
      .toThrow(/could not confirm the host-owned project trust/);
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', {
      projects: { [rootKey]: projects[rootKey] },
    }), expectation)).toThrow(/could not confirm the host-owned project trust/);
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', {
      projects: { ...projects, [cwdKey]: { trust_level: 'trusted' } },
    }), expectation)).toThrow(/could not confirm the host-owned project trust/);
    const { [ancestorKey]: omitted, ...withoutAncestor } = projects;
    expect(omitted).toEqual({ trust_level: 'untrusted' });
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', {
      projects: withoutAncestor,
    }), expectation)).toThrow(/could not confirm the host-owned project trust/);
    expect(() => assertCodexEffectiveProcessConfig(effective('ask-for-approval', { projects }), expectation)).not.toThrow();
  });

  it('accepts an absent or disabled ancestor only with valid project-layer metadata', () => {
    const projectRoot = path.resolve('fixture', 'project');
    const ancestor = path.join(path.dirname(projectRoot), '.codex');
    const repository = { projectRoot, cwd: path.join(projectRoot, 'nested'), mode: 'user-only' } as const;
    const expectation = { profile: 'ask-for-approval', repository, restrictedAncestorConfig: path.join(ancestor, 'config.toml') } as const;
    const projects = Object.fromEntries(codexProjectTrustKeys(codexLaunchTrustRoots(repository)).map(key => [
      key, { trust_level: 'untrusted' },
    ]));
    const reply = (layers: unknown[]) => effective('ask-for-approval', { projects }, layers);
    expect(() => assertCodexEffectiveProcessConfig(reply([]), expectation)).not.toThrow();
    expect(() => assertCodexEffectiveProcessConfig(reply([
      { name: { type: 'project', dotCodexFolder: ancestor }, disabledReason: 'untrusted' },
    ]), expectation)).not.toThrow();
    expect(() => assertCodexEffectiveProcessConfig(reply([
      { name: { type: 'project', dotCodexFolder: ancestor } },
    ]), expectation)).toThrow(/ancestor configuration as active/);
    expect(() => assertCodexEffectiveProcessConfig(reply([
      { name: { type: 'project' }, disabledReason: 'untrusted' },
    ]), expectation)).toThrow(/identify every project configuration folder/);
    expect(() => assertCodexEffectiveProcessConfig(reply([{}]), expectation)).toThrow(/valid configuration layer names/);
    expect(() => assertCodexEffectiveProcessConfig({ ...reply([]), layers: undefined }, expectation)).toThrow(/could not confirm/);
  });

  it('refuse an answer that is not an object at all', () => {
    expect(() => assertCodexEffectiveProcessConfig(undefined, { profile: 'ask-for-approval' })).toThrow(/analytics remained enabled/);
  });
});

describe('the initialize request and the model provider', () => {
  it('names UnodeAi and its version, and the capabilities an agent start uses', () => {
    expect(codexInitializeParams('0.9.97')).toEqual({
      clientInfo: { name: 'unodeai', title: 'UnodeAi', version: '0.9.97' },
      capabilities: { experimentalApi: true, requestAttestation: false, mcpServerOpenaiFormElicitation: false, extensions: {} },
    });
    expect(codexInitializeParams(undefined)).toMatchObject({ clientInfo: { version: 'dev' } });
  });

  it('reads the provider App Server names, and none for the account default', () => {
    expect(codexEffectiveModelProvider({ config: { model_provider: 'openai' } })).toBe('openai');
    expect(codexEffectiveModelProvider({ config: { model_provider: null } })).toBeUndefined();
    expect(codexEffectiveModelProvider({})).toBeUndefined();
  });
});
