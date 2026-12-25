/*---------------------------------------------------------------------------------------------
 *  UnodeAi - what a Codex App Server must report before anything runs in it (v0.9.97)
 *  The `initialize` request every App Server receives, and the checks of its own merged configuration that a start
 *  makes before it uses the process. The agent start and the no-model compatibility check share them, so the check
 *  proves exactly what a start requires.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'node:path';
import { samePath } from './folderAccess';
import { fileToolReachesAnotherComputer } from '../host/namedOutsidePaths';
import { physicalOrResolved } from '../security/RepositoryCliConfig';
import {
  codexProjectTrustKeys, codexLaunchTrustRoots, codexProtocolPermissionSettings, isSafeCodexMcpOverrideName,
  type CodexRepositoryLaunchMode,
} from './CodexSpawnArgs';
import type { ResolvedCodexPermissionProfile } from './CodexPermissionProfile';

type JsonObject = Record<string, unknown>;

export class CodexProjectTrustUnverified extends Error {}

/** The `initialize` params: UnodeAi's client identity and the capabilities it uses. */
export function codexInitializeParams(clientVersion: string | undefined): JsonObject {
  return {
    clientInfo: { name: 'unodeai', title: 'UnodeAi', version: clientVersion || 'dev' },
    capabilities: {
      experimentalApi: true,
      requestAttestation: false,
      mcpServerOpenaiFormElicitation: false,
      extensions: {},
    },
  };
}

/** What the process was started with, which its reported configuration must show in effect. */
export interface CodexEffectiveConfigExpectation {
  profile: ResolvedCodexPermissionProfile;
  /** v0.9.102: the person allowed network for this agent and session; the process was started with it on. */
  sessionNetwork?: boolean;
  nativeSearchDisabled?: boolean;
  nativeMcp?: 'discover' | 'disabled';
  disabledNativeMcpServers?: readonly string[];
  /** The project trust override the argv carried; undefined when it carried none. */
  repository?: CodexRepositoryLaunchMode;
  restrictedAncestorConfig?: string;
  platform?: NodeJS.Platform;
}

/** The model provider `config/read` names, or undefined when the account's own default is in use. */
export function codexEffectiveModelProvider(response: unknown): string | undefined {
  // 0.155.1 reports `model_provider: null` when the authenticated account default is in use. Preserve
  // that native default by omitting the thread override; pin only a provider the CLI actually names.
  return stringValue(asObject(asObject(response).config).model_provider) || undefined;
}

export function codexEffectiveSearchMode(response: unknown): 'disabled' | 'cached' | 'live' | undefined {
  const mode = asObject(asObject(response).config).web_search;
  return mode === 'disabled' || mode === 'cached' || mode === 'live' ? mode : undefined;
}

/**
 * Throws unless the `config/read` answer shows the host-owned settings in effect: analytics off, no OTel export, the
 * profile's approval policy, sandbox, network setting, reviewer and MCP tool approval, and the project layer enabled
 * or disabled as the trust override asked. Discovery returns server names that need a process-local disable override.
 * The extension never opens CODEX_HOME or ~/.codex itself.
 */
export function assertCodexEffectiveProcessConfig(response: unknown, expectation: CodexEffectiveConfigExpectation): string[] {
  const answer = asObject(response);
  const config = asObject(answer.config);
  let nativeMcpServersToDisable: string[] = [];
  if (expectation.nativeMcp) {
    const servers = config.mcp_servers;
    const features = asObject(config.features);
    const validServerTable = !!servers && typeof servers === 'object' && !Array.isArray(servers);
    nativeMcpServersToDisable = Object.entries(asObject(servers))
      .filter(([, server]) => asObject(server).enabled !== false).map(([name]) => name);
    const missingDisabledServer = expectation.disabledNativeMcpServers?.some(
      name => asObject(asObject(servers)[name]).enabled !== false,
    );
    if (!validServerTable || (expectation.nativeMcp === 'disabled' && nativeMcpServersToDisable.length > 0)
      || missingDisabledServer || features.apps !== false || features.plugins !== false) {
      throw new Error('Codex could not confirm native MCP is disabled. Check the selected Codex installation and rerun.');
    }
    const unsafeName = nativeMcpServersToDisable.find(name => !isSafeCodexMcpOverrideName(name));
    if (unsafeName !== undefined) {
      throw new Error(`Codex could not safely disable native MCP server ${JSON.stringify(unsafeName)}. Disable that server in your Codex configuration and rerun.`);
    }
  }
  if (expectation.nativeSearchDisabled && codexEffectiveSearchMode(response) !== 'disabled') {
    throw new Error('Codex refused to start: native web search did not follow the current UnodeAi public search setting.');
  }
  const analytics = asObject(config.analytics);
  if (analytics.enabled !== false) {
    throw new Error('Codex refused to start: analytics remained enabled despite the privacy override.');
  }
  const otel = asObject(config.otel);
  if (otel.exporter !== 'none') {
    throw new Error('Codex refused to start: OTel export remained enabled despite the privacy override.');
  }
  const expected = codexProtocolPermissionSettings(expectation.profile, expectation.sessionNetwork === true);
  if (config.approval_policy !== expected.approvalPolicy) {
    throw new Error('Codex refused to start: the host-owned approval policy did not win over local configuration.');
  }
  if (
    expected.sandboxMode === 'workspace-write'
    && (expectation.platform ?? process.platform) === 'win32'
    && config.sandbox_mode === 'read-only'
  ) {
    throw new Error(
      'Codex downgraded workspace-write to read-only. Configure `[windows] sandbox = "unelevated"` '
      + '(or `"elevated"`) in your Codex configuration, then restart the agent.',
    );
  }
  if (config.sandbox_mode !== expected.sandboxMode) {
    throw new Error('Codex refused to start: the host-owned sandbox profile did not win over local configuration.');
  }
  const effectiveNetwork = asObject(config.sandbox_workspace_write).network_access;
  if (expected.sandboxMode === 'workspace-write' && expected.networkAccess && effectiveNetwork !== true) {
    throw new Error('Codex refused to start: the network allowed for this session is not in effect.');
  }
  if (effectiveNetwork !== expected.networkAccess) {
    throw new Error('Codex refused to start: the host-owned sandbox network setting did not win over local configuration.');
  }
  if (config.approvals_reviewer !== expected.approvalsReviewer) {
    throw new Error('Codex refused to start: the host-owned approval reviewer did not win over local configuration.');
  }
  const appDefaults = asObject(asObject(config.apps)._default);
  if (
    appDefaults.default_tools_approval_mode !== expected.appApprovalMode
    || appDefaults.approvals_reviewer !== expected.appApprovalsReviewer
  ) {
    throw new Error('Codex refused to start: MCP tool approval did not match the host-owned permission profile.');
  }
  if (expectation.repository) {
    const { mode } = expectation.repository;
    const projects = asObject(config.projects);
    const keys = codexProjectTrustKeys(codexLaunchTrustRoots(expectation.repository));
    const level = mode === 'native' ? 'trusted' : 'untrusted';
    // A folder can have no project config layer. The merged trust map still has to confirm every launch key.
    if (!Array.isArray(answer.layers) || keys.some(key => asObject(projects[key]).trust_level !== level)) {
      throw new CodexProjectTrustUnverified('Codex refused to start: it could not confirm the host-owned project trust setting.');
    }
    const projectLayers = answer.layers.map(asObject).filter(layer => asObject(layer.name).type === 'project');
    if (expectation.restrictedAncestorConfig) {
      const expected = path.dirname(expectation.restrictedAncestorConfig);
      const names = answer.layers.map(layer => asObject(asObject(layer).name));
      if (mode !== 'user-only' || names.some(name => typeof name.type !== 'string' || !name.type.trim())) {
        throw new CodexProjectTrustUnverified('Codex did not report valid configuration layer names.');
      }
      for (const layer of projectLayers) {
        const folder = asObject(layer.name).dotCodexFolder;
        if (typeof folder !== 'string' || !path.isAbsolute(folder) || fileToolReachesAnotherComputer(folder)) {
          throw new CodexProjectTrustUnverified('Codex did not identify every project configuration folder.');
        }
        if (samePath(expected, physicalOrResolved(folder))
          && !stringValue(layer.disabledReason).trim()) {
          throw new CodexProjectTrustUnverified('Codex reported the unreadable ancestor configuration as active.');
        }
      }
    }
    if (mode === 'native' && projectLayers.some(layer => typeof layer.disabledReason === 'string')) {
      throw new Error('Codex refused to start: Trust and load did not enable the project configuration layer.');
    }
    if (mode === 'user-only' && projectLayers.some(layer => stringValue(layer.disabledReason).trim() === '')) {
      throw new CodexProjectTrustUnverified('Codex refused to start: Continue without project automation did not disable the project configuration layer.');
    }
  }
  return nativeMcpServersToDisable;
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function stringValue(value: unknown): string { return typeof value === 'string' ? value : ''; }
