/*---------------------------------------------------------------------------------------------
 *  UnodeAi - SettingsPanel (P1#4b)
 *  A single webview panel that surfaces what VS Code's native Settings can't: API-key VISIBILITY
 *  (masked effective provider credentials — never full values), the MCP server registry, and a jump to the
 *  native settings for single-value options (we don't re-implement those — see Settings_Panel_Design v2).
 *
 *  SECURITY: full API-key values never reach the webview; it receives host-masked display metadata. Setting
 *  a key uses a masked InputBox (SecretsManager), and the value goes straight to SecretStorage.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { RESULT_RECOVERY_UNAVAILABLE, type ResultRecoveryStatus } from '../state/ResultBodyRecovery';
import { SettingsBridge, ProviderStatus, McpServerStatus } from '../settings/SettingsBridge';
import { AgentBackendKind, AgentModelParams, ModelTier } from '../types';
import { sanitizeParams, sanitizeContextWindow } from '../params/sanitizeModelParams';
import {
  DEFAULT_MODEL_PARAM_DEFAULT_LABELS,
  formatModelParamDefaultLabel,
  REASONING_EFFORT_CHOICES,
  ModelParamDefaultLabels,
  PROVIDER_DEFAULT_MODEL_PARAM_LABEL,
} from '../params/ModelParamResolver';
import { csp, esc, escAttr, nonce } from './webviewSecurity';
import { isModelTier, parseModelTierCellPatch } from './settingsSmartValidation';
import { roleTierOverride, templateTierForRole } from '../workflow/SmartMode';
import { BalanceInfo } from '../models/BalanceService';
import { CUSTOM_GATEWAY_EDIT_HELP, CUSTOM_GATEWAY_REMOVE_HELP } from '../connections/CustomGatewayHelp';
import { stableProviderSort } from '../routes/stableProviderSort';
import type { CapabilityEvidence, CapabilityFact, CapabilityProfile } from '../capabilities/CapabilityProfile';
import { showResultNotice, type ResultNoticeStyle } from '../resultNotice';
import type { CompletionVerificationSettingsView } from '../host/CompletionVerificationSettings';
import type { CredentialDisplayRow } from '../host/RequestCredential';

/** Live Roam balance + the low-balance threshold, as handed to the panel (0.9.7). Numbers only — no key. */
export type BalanceView = BalanceInfo & { thresholdUsd: number };

export type SettingsPanelTab = 'providers' | 'account' | 'tuning' | 'smart' | 'team' | 'mcp' | 'spend' | 'more';

/** VS Code's Settings editor filtered to this extension's id (`<publisher>.<name>` in package.json). */
export const NATIVE_SETTINGS_QUERY = '@ext:unode.unodeai';

const PERMISSION_SETTINGS = [
  { key: 'commandApproval', label: 'Commands' },
  { key: 'writeApproval', label: 'File writes' },
  { key: 'webAccess', label: 'Network access' },
  { key: 'autonomy', label: 'Autonomy' },
] as const;

const SETTINGS_PANEL_TABS = new Set<SettingsPanelTab>(['providers', 'account', 'tuning', 'smart', 'team', 'mcp', 'spend', 'more']);

/**
 * v0.9.89 Settings → Spend. Host-built and free of secrets: no key, account id or credential fingerprint ever
 * enters this view model. Target values are the validated User Settings object.
 */
export interface SpendSettingsView {
  targets: {
    request?: { tokens?: number; usd?: string };
    project?: { tokens?: number; usd?: string; period: 'day' | 'month'; timeZone: string };
    agents: Record<string, { tokens?: number; usd?: string }>;
  };
  diagnostics: string[];
  referenceMode: 'unselected' | 'unode' | 'roam' | 'token-only';
  catalogs: Array<{ provider: 'unode' | 'roam'; capturedAt: string; stale: boolean; models: number }>;
  repository: { state: 'none' | 'invalid' | 'proposed' | 'accepted' | 'ignored'; detail?: string };
  suggestedTimeZone: string;
  agents: Array<{ id: string; name: string }>;
  priceSources: string[];
  /** Design §6.1: which active routes a dollar target covers, and on what basis. */
  dollarCoverage: Array<{ agentName: string; connectionName: string; detail: string }>;
}

export type SpendSettingsAction = 'updateUnode' | 'updateRoam' | 'repair' | 'reviewProposal' | 'enableReview' | 'openSpend';

/** Smart Mode state the panel renders (F3). */
export interface SmartModeView {
  enabled: boolean;
  defaultTier: ModelTier;
  /** role → tier override. */
  roleTiers: Record<string, ModelTier>;
  /** message type → tier hint. */
  taskTierHints: Record<string, ModelTier>;
  /** Resolved tier → provider → model table (defaults merged with the user override). */
  modelTiers: Record<ModelTier, Record<string, string>>;
  /** Provider columns to show in the tier matrix. */
  providerIds: string[];
}

/** A single Smart Mode edit from the webview. */
export type SmartModePatch =
  | { kind: 'enabled'; value: boolean }
  | { kind: 'defaultTier'; value: ModelTier }
  | { kind: 'roleTier'; role: string; value?: ModelTier }
  | { kind: 'modelTierCell'; tier: ModelTier; provider: string; value: string }
  | { kind: 'taskTierHints'; value: Record<string, ModelTier> };

/** One agent's tunable model settings, surfaced in the Model Tuning tab (F1/F1b). */
export interface AgentTuning {
  id: string;
  name: string;
  role: string;
  /** The agent's provider (roam / openai / anthropic / openrouter / custom). Agents can each use a
   *  different provider — Smart Mode resolves each agent's tier → model via ITS provider, so you can put
   *  model A on the provider that's cheapest for it and model B on another. Shown for transparency. */
  providerId: string;
  /** Resolved backend kind ('claude' | 'openai-compat') — drives which params are applicable. */
  backend: AgentBackendKind;
  model: string;
  modelParams?: AgentModelParams;
  /** Registry-derived allowlist. Omitted only for old embedders/tests, where the legacy UI remains broad. */
  allowedModelParamKeys?: readonly string[];
  /** Per-agent context window for the 70%/80% gate (F1b). Empty = default context window. */
  contextWindowTokens?: number;
  /** Connection × model profile, including declared/user/session provenance. */
  capabilityProfile?: CapabilityProfile;
}

/** v0.9.96: the CLI program UnodeAi starts, as the host found it without starting it. */
export interface CliRuntimeStatusView {
  program?: string;
  origin: 'configured' | 'legacy' | 'none';
  source?: string;
  problem?: string;
  version?: string;
  checkedAt?: string;
  /** The program file changed since its last check, so that check's version no longer counts. */
  changedSinceCheck?: boolean;
  /** The latest published version, as last looked up on npm, with its time. */
  latest?: string;
  latestCheckedAt?: string;
  /** The measured version is older than the latest published one. */
  behindLatest?: boolean;
}

/** v0.9.97: what the person can do about managed Codex. The host acts only on these names. */
export const MANAGED_CODEX_ACTIONS = [
  'set-up', 'use-external', 'use-external-suspend', 'use-managed', 'use-managed-again', 'reset', 'update-now',
  'auto-on', 'auto-off', 'roll-back', 'review', 'check-again', 'try-again', 'use-for-new-sessions', 'review-settings',
  'repair-store', 'details', 'forget-adoptions',
] as const;
export type ManagedCodexAction = typeof MANAGED_CODEX_ACTIONS[number];

export function isManagedCodexAction(value: unknown): value is ManagedCodexAction {
  return typeof value === 'string' && (MANAGED_CODEX_ACTIONS as readonly string[]).includes(value);
}

/** v0.9.97: the managed Codex part of the Codex CLI card: facts only, and the actions offered in this state. */
export interface ManagedCodexCardView {
  state?: string;
  /** The state in a few words, e.g. "Not set up" or "Paused in every window". */
  title: string;
  lines: string[];
  /** `key`: the version an action is about, as the host rendered it; the host accepts only what it rendered. */
  actions: Array<{ action: ManagedCodexAction; label: string; key?: string; primary?: boolean }>;
}

function managedCodexBlock(view: ManagedCodexCardView | undefined, generation?: number, disabled = false): string {
  if (!view) return '';
  const lines = view.lines.map((line) => esc(line)).join('<br>');
  const actions = view.actions
    .filter((item) => isManagedCodexAction(item.action))
    .map((item) => `<button class="btn${item.primary ? ' primary' : ''}" data-command="managedCodexAction"${generation !== undefined ? ` data-cli-generation="${generation}"` : ''}${disabled ? ' disabled' : ''} data-managed-action="${escAttr(item.action)}"${item.key ? ` data-managed-key="${escAttr(item.key)}"` : ''}>${esc(item.label)}</button>`)
    .join('');
  return `<p class="meta"><strong>Managed Codex:</strong> ${esc(view.title)}${lines ? `<br>${lines}` : ''}</p>${actions ? `<div class="actions">${actions}</div>` : ''}`;
}

/** Program, version and status lines of a CLI card. A version is shown only as measured, with its time. */
function cliRuntimeLines(status: CliRuntimeStatusView | undefined): string {
  if (!status) return '';
  const origin = status.origin === 'configured' ? 'your setting'
    : status.origin === 'legacy' ? 'found on PATH, as before 0.9.96' : 'not set';
  const program = status.program
    ? `<strong>Program:</strong> <code>${esc(status.program)}</code> (${esc(origin)}${status.source ? `, ${esc(status.source)}` : ''})`
    : `<strong>Program:</strong> none (${esc(origin)})`;
  const version = status.version
    ? `<strong>Version:</strong> ${esc(status.version)} · checked ${esc(status.checkedAt?.slice(0, 16).replace('T', ' ') ?? '')} UTC`
    : status.changedSinceCheck
      ? '<strong>Version:</strong> the program file changed since its last check; check it again'
      : '<strong>Version:</strong> not checked yet';
  const latest = status.latest
    ? `<strong>Latest published:</strong> ${esc(status.latest)} on npm · looked up ${esc(status.latestCheckedAt?.slice(0, 16).replace('T', ' ') ?? '')} UTC`
    : '<strong>Latest published:</strong> not looked up yet. Check / choose CLI looks it up on npm if you allow it.';
  const state = status.problem
    ? `<strong>Status:</strong> ${esc(status.problem)}`
    : status.behindLatest
      ? '<strong>Status:</strong> older than the latest published version. Update instructions can type the update command in a terminal for you to run.'
      : status.version
        ? '<strong>Status:</strong> version checked; whether your account can use a model is known only after a turn.'
        : '<strong>Status:</strong> Check / choose CLI starts the program to read its version (for Codex, also its login status).';
  return `<p class="meta">${program}<br>${version}<br>${latest}<br>${state}</p>`;
}

function cliGeneration(value: unknown): number | undefined {
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

function cliUpdateRowLines(row: import('../host/CliUpdateSettings').CliUpdateRow): string {
  const observation = (label: string, value: import('../host/CliUpdateSettings').VersionObservation | undefined) =>
    `<strong>${label}:</strong> ${esc(value?.version ?? 'Unknown')} · ${esc(value?.source ?? 'Unknown source')} · ${esc(value?.at ?? 'Unknown time')}`;
  return `<p class="meta"><strong>Selected program:</strong> <code>${esc(row.program ?? 'Unknown')}</code> (${esc(row.managementSource ?? (row.managed ? 'Managed Codex' : row.source ?? 'Unknown source'))}${row.managed ? '' : row.origin === 'configured' ? '; your setting' : row.origin === 'legacy' ? '; PATH' : ''})<br>
    ${observation('Checked version', row.checked)}<br>${observation('Installed version', row.installed)}<br>
    ${row.running.length ? row.running.map(item => observation(`Running (${esc(item.name)})`, item)).join('<br>') : '<strong>Running version:</strong> No running agents'}<br>
    ${observation('Latest official', row.latestOfficial)}<br>${observation('Latest supported', row.latestSupported)}<br>
    <strong>Policy:</strong> ${esc(row.policy)}<br><strong>Status:</strong> ${esc(row.state)}${row.problem ? ` — ${esc(row.problem)}` : ''}<br>${esc(row.instructions ?? '')}</p>`;
}

export interface SettingsPanelDeps {
  getCredentialDisplays?: (provider: ProviderStatus) => Promise<CredentialDisplayRow[]>;
  bridge: SettingsBridge;
  getImageConnection?: () => string | undefined;
  getImageModel?: () => string | undefined;
  supportsImageConnection?: (connectionId: string) => boolean;
  imageModelForConnection?: (connectionId: string) => string | undefined;
  setImageConnection?: (connectionId: string | undefined) => Promise<void>;
  mediaDefaultsLabel?: (configuredConnections: ReadonlySet<string>) => { image: string; transcription: string };
  prepareMediaDefault?: (capability: 'image-generation' | 'audio-transcription') => Promise<void>;
  clearTranscriptionDefault?: () => Promise<void>;
  /** v0.9.110: the reply suggestion model as set in User Settings now: None, or the connection and exact model. */
  replySuggestionModel?: () => { configured: boolean; label: string; problem?: string; keyAction?: { secretName: string } };
  chooseReplySuggestionModel?: () => Promise<void>;
  turnOffReplySuggestions?: () => Promise<void>;
  /** The existing key-setting route, for the key the host names for the chosen connection. */
  setReplySuggestionKey?: () => Promise<void>;
  getLocalApplications?: () => import('../office/LocalApplicationCatalog').LocalApplicationSnapshot | undefined;
  refreshLocalApplications?: () => Promise<void>;
  /** v0.9.108 (D11) "My signature": display status, choose a PNG, delete. The image itself never reaches the webview. */
  getSignatureStatus?: () => import('../office/pdf/PdfSignatureStore').PdfSignatureStatus | null | undefined;
  chooseSignature?: () => Promise<void>;
  deleteSignature?: () => Promise<void>;
  getOfficeRendererPreference?: () => import('../office/OfficeRendererSelection').OfficeRendererPreference;
  setOfficeRendererPreference?: (preference: import('../office/OfficeRendererSelection').OfficeRendererPreference) => Promise<void>;
  /** v0.9.108: true only where Word/PowerPoint rendering exists (Windows). Absent or false hides that choice. */
  wordPowerPointRendering?: boolean;
  /** Prompt (masked) for a secret and store it; returns true if stored. */
  promptAndStoreSecret: (secretName: string) => Promise<boolean>;
  /** Open the .unode/team.json file (where MCP servers are configured). */
  openTeamFile: () => void;
  /** Display-only effective completion policy. Reading it never prepares or runs the command. */
  getCompletionVerification?: () => Promise<CompletionVerificationSettingsView> | CompletionVerificationSettingsView;
  getResultRecoveryStatus?: () => ResultRecoveryStatus | undefined;
  saveCompletionVerification?: (token: string, policy: unknown) => Promise<void>;
  /** Fixed host action: opens User Settings at unode.verifyCommand and accepts no webview-supplied target. */
  openLegacyVerificationUserSettings?: () => Promise<void>;
  /** Wipe this workspace's Roam state (roster/chat/messages/snapshots/workflows). Optional. */
  resetWorkspace?: () => void;
  /** `unode.allowCrossProviderDispatchWithoutApproval` (user-level). Optional — the More-tab toggle is omitted if absent. */
  getAllowCrossProviderDispatch?: () => boolean;
  /** Persist the toggle to user settings. The webview supplies only a boolean; anything else is ignored. */
  setAllowCrossProviderDispatch?: (allowWithoutApproval: boolean) => Promise<void>;
  /** Itemless result-notice presentation. Optional for embedders that do not expose the More-tab control. */
  getResultNoticeStyle?: () => ResultNoticeStyle;
  /** Persist only a host-validated result-notice style to User Settings. */
  setResultNoticeStyle?: (style: ResultNoticeStyle) => Promise<void>;
  /** User-owned daily price-refresh choice. Undefined means this provider has no scheduled request. */
  getProviderAutomaticRefresh?: (providerId: string) => boolean | undefined;
  setProviderAutomaticRefresh?: (providerId: string, enabled: boolean) => Promise<void>;
  /** User-owned choice for unbound `unode.pricingSources` entries. */
  getGlobalPricingSourcesAutomaticRefresh?: () => boolean;
  setGlobalPricingSourcesAutomaticRefresh?: (enabled: boolean) => Promise<void>;
  /** List current agents and their tunable params (F1). Optional — tab hidden if absent. */
  listAgentTunings?: () => AgentTuning[];
  /** Persist an agent's model params + context window, applying live where possible (F1). */
  setAgentTuning?: (id: string, modelParams: AgentModelParams, contextWindowTokens?: number, temperatureEdited?: true) => Promise<void>;
  /** Current Smart Mode state for the tab (F3). Optional — tab hidden if absent. */
  getSmartMode?: () => SmartModeView;
  /** Persist one Smart Mode edit (F3). */
  updateSmartMode?: (patch: SmartModePatch) => Promise<void>;
  /** Host-resolved labels for blank model-param options. The option value still stays empty/unset. */
  modelParamDefaultLabels?: () => ModelParamDefaultLabels;
  /** List a provider's live models (for the tier-matrix model-id pickers). Same source the Agent Builder
   *  uses, so each provider column suggests that provider's REAL ids (naming differs across providers). */
  listModels?: (providerId: string, baseUrl?: string) => Promise<SettingsModelOption[]> | SettingsModelOption[];
  /** Live account balance for a provider's Providers-tab card (0.9.8: any gateway, not just Roam). Resolved
   *  host-side from that provider's stored key; returns undefined when no key, the endpoint is absent, or it
   *  can't be read (the card shows nothing) — so non-new-api providers (OpenAI/Anthropic) just stay blank. */
  getProviderBalance?: (providerId: string) => Promise<BalanceView | undefined>;
  /** Registry-routed user-initiated CLI setup. The connection id was rendered from the same registry. */
  openConnectionSetup?: (connectionId: string) => void;
  /**
   * Pick and persist a CLI executable without requiring a hand edit of settings.json. v0.9.106: the host's chooser also
   * tells whether the program changed (the setup guide reads it); Settings does not.
   */
  chooseCliExecutable?: (connectionId: string, generation?: number) => Promise<unknown>;
  /** v0.9.96: how to update the CLI installation UnodeAi starts. Copyable text; nothing is run. */
  showCliUpdateInstructions?: (connectionId: string, generation?: number) => Promise<void>;
  /** v0.9.96: the CLI program UnodeAi starts and what was measured about it, found without starting anything. */
  cliUpdateRow?: (connectionId: string) => import('../host/CliUpdateSettings').CliUpdateRow | undefined;
  cliCheck?: (connectionId: string, generation: number) => Promise<void>;
  cliRuntimeStatus?: (connectionId: string) => CliRuntimeStatusView | undefined;
  /** v0.9.97: the managed Codex part of the Codex CLI card, read from the shared store without changing it. */
  managedCodexCard?: () => ManagedCodexCardView | undefined;
  /** v0.9.97: one of the person's managed Codex actions; the host asks before anything that changes the store. */
  managedCodexAction?: (action: ManagedCodexAction, key?: string, generation?: number) => Promise<void>;
  /** `unode.defaultProvider` — the provider new agents are created with. */
  getDefaultProvider?: () => string;
  /** Persist a new default provider. Must work for key-less, CLI-authenticated providers (Anthropic /
   *  Claude Headless) — that is the only post-setup path to switch to it. */
  setDefaultProvider?: (providerId: string) => Promise<void>;
  /** Registry-owned presentation label. The webview keeps raw provider ids only for action identifiers. */
  displayNameForProviderId?: (providerId: string) => string;
  /** Host-mediated custom gateway actions. The panel never receives or posts an API-key value. */
  addCustomGateway?: () => Promise<void>;
  /** Native host flow: Name → Endpoint → optional key action. */
  editCustomGateway?: (connectionId: string) => Promise<void>;
  /** v0.9.111 (design §5.3): Providers → Media capabilities for one custom connection; host-driven prompts. */
  manageMediaCapabilities?: (connectionId: string) => Promise<void>;
  renameCustomGateway?: (connectionId: string) => Promise<void>;
  updateCustomGatewayEndpoint?: (connectionId: string) => Promise<void>;
  replaceCustomGatewayKey?: (connectionId: string) => Promise<void>;
  clearCustomGatewayKey?: (connectionId: string) => Promise<void>;
  /** Metadata-only `/models` test for registered API-key/OpenAI-models connections. */
  testConnection?: (connectionId: string) => Promise<void>;
  archiveCustomGateway?: (connectionId: string) => Promise<void>;
  /** v0.9.89 Settings → Spend. Optional — the tab explains it is unavailable if absent. */
  getSpendSettings?: () => SpendSettingsView;
  /** Validate and write the whole targets object to User Settings; returns what was ignored and why. */
  saveSpendTargets?: (raw: unknown) => Promise<string[]>;
  setReferencePriceMode?: (mode: SpendSettingsView['referenceMode']) => Promise<void>;
  spendAction?: (action: SpendSettingsAction) => Promise<void>;
}

export interface SettingsModelOption {
  id: string;
  name: string;
  price?: string;
}

export class SettingsPanel {
  public static current: SettingsPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private allowedSecretNames = new Set<string>();
  private knownProviderIds = new Set<string>();
  private lastProviders = new Map<string, ProviderStatus>();
  private renderGeneration = 0;
  private credentialGeneration = 0;
  private disposed = false;

  static createOrShow(extensionUri: vscode.Uri, deps: SettingsPanelDeps, initialTab: SettingsPanelTab = 'providers'): void {
    if (SettingsPanel.current) {
      SettingsPanel.current.showTab(initialTab);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'unodeSettings',
      'UnodeAi Settings',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [extensionUri] }
    );
    SettingsPanel.current = new SettingsPanel(panel, deps, initialTab);
  }

  static refreshCurrent(): void {
    if (SettingsPanel.current) {
      void SettingsPanel.current.render();
    }
  }

  static refreshProvidersCurrent(): void {
    if (SettingsPanel.current?.activeTab === 'providers') void SettingsPanel.current.refreshCredentialDisplays();
  }

  /** A roster/config change should not wipe edits on unrelated tabs. */
  static refreshTeamCurrent(): void {
    if (SettingsPanel.current?.activeTab === 'team') {
      void SettingsPanel.current.render();
    }
  }

  private activeTab: SettingsPanelTab;

  private constructor(panel: vscode.WebviewPanel, private deps: SettingsPanelDeps, initialTab: SettingsPanelTab) {
    this.panel = panel;
    this.activeTab = initialTab;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
    void this.render();
  }

  private showTab(tab: SettingsPanelTab): void {
    if (!SETTINGS_PANEL_TABS.has(tab)) {
      return;
    }
    this.activeTab = tab;
    this.panel.reveal();
    void this.panel.webview.postMessage({ command: 'selectTab', tab });
    if (tab === 'providers') void this.refreshCredentialDisplays();
  }

  private providerDisplayName(providerId: string): string {
    return this.deps.displayNameForProviderId?.(providerId) ?? providerId;
  }

  private async onMessage(msg: {
    command?: unknown;
    secretName?: unknown;
    key?: string;
    value?: unknown;
    agentId?: unknown;
    params?: unknown;
    contextWindowTokens?: unknown;
    temperatureEdited?: unknown;
    patch?: unknown;
    linkKey?: unknown;
    providerId?: unknown;
    baseUrl?: unknown;
    managedAction?: unknown;
    managedKey?: unknown;
    cliGeneration?: unknown;
    rendererPreference?: unknown;
    permissionSetting?: unknown;
  }): Promise<void> {
    if (!msg || typeof msg.command !== 'string') {
      return;
    }
    try {
      switch (msg.command) {
        case 'credentialDisplayReady':
          if (this.activeTab === 'providers') void this.refreshCredentialDisplays();
          return;
        case 'selectSettingsTab': {
          const tab = msg.value;
          if (
            typeof tab === 'string'
            && SETTINGS_PANEL_TABS.has(tab as SettingsPanelTab)
          ) {
            // Webview tab clicks are local DOM changes. Mirror only the validated
            // selection so targeted host refreshes know which tab is truly visible.
            this.activeTab = tab as SettingsPanelTab;
            if (tab === 'providers') void this.refreshCredentialDisplays();
            else this.credentialGeneration++;
          }
          return;
        }
        case 'saveSpendTargets': {
          if (!this.deps.saveSpendTargets) break;
          const ignored = await this.deps.saveSpendTargets(msg.value);
          void this.panel.webview.postMessage({ command: 'spendSaved', diagnostics: ignored });
          void this.render();
          break;
        }
        case 'setReferencePriceMode': {
          const mode = msg.value;
          if (mode === 'unselected' || mode === 'unode' || mode === 'roam' || mode === 'token-only') {
            await this.deps.setReferencePriceMode?.(mode);
            void this.render();
          }
          break;
        }
        case 'spendAction': {
          const action = msg.value;
          if (action === 'updateUnode' || action === 'updateRoam' || action === 'repair' || action === 'reviewProposal'
            || action === 'enableReview' || action === 'openSpend') {
            await this.deps.spendAction?.(action);
            void this.render();
          }
          break;
        }
        case 'refresh':
          break;
        case 'refreshLocalApplications':
          await this.deps.refreshLocalApplications?.();
          break;
        case 'chooseSignature':
          await this.deps.chooseSignature?.();
          break;
        case 'deleteSignature':
          await this.deps.deleteSignature?.();
          break;
        case 'setOfficeRendererPreference':
          if (msg.rendererPreference === 'automatic' || msg.rendererPreference === 'word-powerpoint' || msg.rendererPreference === 'libreoffice') await this.deps.setOfficeRendererPreference?.(msg.rendererPreference);
          break;
        case 'saveTuning':
          await this.saveTuning(msg.agentId, msg.params, msg.contextWindowTokens, msg.temperatureEdited);
          return;
        case 'saveSmart':
          // Persist the tier edit WITHOUT a full re-render: each smart-mode control already holds its own
          // value client-side, so re-rendering would just reset the active tab back to Providers — that's
          // the "jumps back to the Provider page after every tier pick" bug. Keep the user on Smart Mode.
          await this.saveSmart(msg.patch);
          return;
        case 'setAllowCrossProviderDispatch':
          // The checkbox holds its own state, so no re-render — that would jump tabs, as saveSmart notes.
          if (typeof msg.value === 'boolean' && this.deps.setAllowCrossProviderDispatch) {
            await this.deps.setAllowCrossProviderDispatch(msg.value);
          }
          return;
        case 'setResultNoticeStyle':
          // The host accepts only the two manifest values; a forged webview message cannot write another.
          if ((msg.value === 'dialog' || msg.value === 'quiet') && this.deps.setResultNoticeStyle) {
            await this.deps.setResultNoticeStyle(msg.value);
          }
          return;
        case 'setProviderAutomaticRefresh': {
          const providerId = typeof msg.providerId === 'string' ? msg.providerId : '';
          if (
            typeof msg.value === 'boolean'
            && this.isKnownProviderId(providerId)
            && this.deps.getProviderAutomaticRefresh?.(providerId) !== undefined
            && this.deps.setProviderAutomaticRefresh
          ) {
            await this.deps.setProviderAutomaticRefresh(providerId, msg.value);
          }
          return;
        }
        case 'setGlobalPricingSourcesAutomaticRefresh':
          if (typeof msg.value === 'boolean' && this.deps.setGlobalPricingSourcesAutomaticRefresh) {
            await this.deps.setGlobalPricingSourcesAutomaticRefresh(msg.value);
          }
          return;
        case 'listModels': {
          // Feed a provider's live models to the tier-matrix datalists (no re-render — just postMessage).
          const providerId = typeof msg.providerId === 'string' ? msg.providerId : '';
          const baseUrl = typeof msg.baseUrl === 'string' ? msg.baseUrl : undefined;
          const known = new Set(this.deps.getSmartMode?.()?.providerIds ?? []);
          if (this.deps.listModels && known.has(providerId)) {
            const models = await this.deps.listModels(providerId, baseUrl);
            void this.panel.webview.postMessage({ command: 'models', providerId, models });
          }
          return;
        }
        case 'closePanel':
          this.panel.dispose();
          return;
        case 'setKey':
          if (this.isAllowedSecretName(msg.secretName)) {
            await this.deps.promptAndStoreSecret(msg.secretName);
          }
          break;
        case 'deleteKey':
          if (this.isAllowedSecretName(msg.secretName)) {
            const ok = await vscode.window.showWarningMessage(
              `Delete stored key ${msg.secretName}?`, 'Delete', 'Cancel'
            );
            if (ok === 'Delete') {
              await this.deps.bridge.deleteApiKey(msg.secretName);
            }
          }
          break;
        case 'setDefaultProvider':
          // Host validates the id against the providers it rendered, so a compromised webview can't write an
          // arbitrary value into `unode.defaultProvider`.
          if (this.deps.setDefaultProvider && this.isKnownProviderId(msg.providerId)) {
            await this.deps.setDefaultProvider(msg.providerId);
            showResultNotice('information', `New agents will use the ${msg.providerId} provider.`);
          }
          break;
        case 'addCustomGateway':
          await this.deps.addCustomGateway?.();
          break;
        case 'selectImageConnection': {
          const provider = this.providerForMessage(msg.providerId);
          const id = provider?.connectionId ?? provider?.providerId;
          if (id && this.deps.supportsImageConnection?.(id)) await this.deps.setImageConnection?.(id);
          break;
        }
        case 'disableImageGeneration':
          await this.deps.setImageConnection?.(undefined);
          break;
        case 'chooseImageDefault':
          await this.deps.prepareMediaDefault?.('image-generation');
          break;
        case 'chooseTranscriptionDefault':
          await this.deps.prepareMediaDefault?.('audio-transcription');
          break;
        case 'clearTranscriptionDefault':
          await this.deps.clearTranscriptionDefault?.();
          break;
        case 'chooseReplySuggestionModel':
          await this.deps.chooseReplySuggestionModel?.();
          break;
        case 'turnOffReplySuggestions':
          await this.deps.turnOffReplySuggestions?.();
          break;
        case 'setReplySuggestionKey':
          await this.deps.setReplySuggestionKey?.();
          break;
        case 'editCustomGateway': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) {
            await this.deps.editCustomGateway?.(provider.connectionId!);
          }
          break;
        }
        case 'manageMediaCapabilities': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) await this.deps.manageMediaCapabilities?.(provider.connectionId!);
          break;
        }
        case 'renameCustomGateway': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) {
            await this.deps.renameCustomGateway?.(provider.connectionId!);
          }
          break;
        }
        case 'updateCustomGatewayEndpoint': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) {
            await this.deps.updateCustomGatewayEndpoint?.(provider.connectionId!);
          }
          break;
        }
        case 'replaceCustomGatewayKey': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) {
            await this.deps.replaceCustomGatewayKey?.(provider.connectionId!);
          }
          break;
        }
        case 'clearCustomGatewayKey': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) {
            await this.deps.clearCustomGatewayKey?.(provider.connectionId!);
          }
          break;
        }
        case 'testConnection': {
          const provider = typeof msg.providerId === 'string' ? this.lastProviders.get(msg.providerId) : undefined;
          if (
            provider?.authKind === 'api-key'
            && provider.catalogKind === 'openai-models'
            && this.deps.testConnection
          ) {
            await this.deps.testConnection(provider.connectionId ?? provider.providerId);
          }
          break;
        }
        case 'archiveCustomGateway': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider) {
            await this.deps.archiveCustomGateway?.(provider.connectionId!);
          }
          break;
        }
        case 'listCustomGatewayModels': {
          const provider = this.customProviderForMessage(msg.providerId);
          if (provider && this.deps.listModels) {
            const models = await this.deps.listModels(provider.connectionId!);
            void this.panel.webview.postMessage({ command: 'customGatewayModels', providerId: provider.providerId, models });
          }
          return;
        }
        // Navigation / external actions below change NOTHING the panel displays, so they must NOT fall
        // through to the trailing render() — re-rendering rebuilds the webview HTML and wipes any unsaved
        // edits (e.g. in-progress model-tuning fields). Same class of bug as the Agent Builder form wipe.
        case 'openSignup': {
          // The current host snapshot owns URLs; a webview can name an id but cannot supply a URL.
          const url = this.providerForMessage(msg.linkKey)?.presentation.signupUrl;
          if (url) {
            await vscode.env.openExternal(vscode.Uri.parse(url));
          }
          return;
        }
        case 'openPricing': {
          // The current host snapshot owns URLs; a webview can name an id but cannot supply a URL.
          const url = this.providerForMessage(msg.linkKey)?.presentation.pricingUrl;
          if (url) {
            await vscode.env.openExternal(vscode.Uri.parse(url));
          }
          return;
        }
        case 'openConnectionSetup': {
          const connectionId = typeof msg.providerId === 'string' ? msg.providerId : '';
          if (this.isKnownProviderId(connectionId)) {
            this.deps.openConnectionSetup?.(connectionId);
          }
          return;
        }
        case 'chooseCliExecutable': {
          const connectionId = typeof msg.providerId === 'string' ? msg.providerId : '';
          if (this.isKnownProviderId(connectionId)) {
            await this.deps.chooseCliExecutable?.(connectionId, ...(this.deps.cliUpdateRow ? [cliGeneration(msg.cliGeneration)] as const : [] as const));
          }
          return;
        }
        case 'managedCodexAction': {
          if (isManagedCodexAction(msg.managedAction)) {
            const key = typeof msg.managedKey === 'string' && msg.managedKey.length <= 64 ? msg.managedKey : undefined;
            await this.deps.managedCodexAction?.(msg.managedAction, key, ...(this.deps.cliUpdateRow ? [cliGeneration(msg.cliGeneration)] as const : [] as const));
          }
          return;
        }
        case 'cliCheck': {
          const id = typeof msg.providerId === 'string' ? msg.providerId : '';
          const generation = cliGeneration(msg.cliGeneration);
          if (this.isKnownProviderId(id) && generation !== undefined) await this.deps.cliCheck?.(id, generation);
          return;
        }
        case 'cliUpdateInstructions': {
          const connectionId = typeof msg.providerId === 'string' ? msg.providerId : '';
          if (this.isKnownProviderId(connectionId)) {
            await this.deps.showCliUpdateInstructions?.(connectionId, ...(this.deps.cliUpdateRow ? [cliGeneration(msg.cliGeneration)] as const : [] as const));
          }
          return;
        }
        case 'requestBalance': {
          // 0.9.8: resolve a provider's live balance host-side (key never crosses to the webview) and post
          // back just the numbers. MUST return — re-rendering would wipe in-progress edits (bug class above).
          const providerId = typeof msg.providerId === 'string' ? msg.providerId : '';
          const balance = providerId && this.isKnownProviderId(providerId) && this.deps.getProviderBalance
            ? await this.deps.getProviderBalance(providerId)
            : undefined;
          void this.panel.webview.postMessage({ command: 'balance', providerId, balance });
          return;
        }
        case 'openSetupWizard':
          // v0.9.106 (first use): the setup wizard was removed. This entry runs Get Started, which opens the Workbench
          // (the Owner, 2026-11-18); with no agent it is the first-task screen (write a goal, then choose how to start).
          // The panel shows nothing new, so do NOT fall through to render().
          await vscode.commands.executeCommand('unode.onboarding');
          return;
        case 'openSetupGuide':
          // v0.9.106 (setup guide, design §2): its own button beside the first-task one, which stays. It only opens the
          // guide; the panel shows nothing new, so do NOT fall through to render().
          await vscode.commands.executeCommand('unode.setupGuide');
          return;
        case 'openMcpMarketplace':
          await vscode.commands.executeCommand('unode.openMarketplace', 'mcp');
          return;
        // v0.9.106: the two native links at the top of every tab. Both only open an editor surface; neither writes a
        // setting, and the JSON file is opened by the editor's own command, never rewritten here.
        case 'openNativeSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', NATIVE_SETTINGS_QUERY);
          return;
        case 'openPermissionSettings': {
          const setting = PERMISSION_SETTINGS.find(item => item.key === msg.permissionSetting);
          if (setting) await vscode.commands.executeCommand('workbench.action.openSettings', `@id:unode.${setting.key}`);
          return;
        }
        case 'openSettingsJson':
          await vscode.commands.executeCommand('workbench.action.openSettingsJson');
          return;
        case 'openTeamFile':
          this.deps.openTeamFile();
          return;
        case 'openLegacyVerificationUserSettings':
          await this.deps.openLegacyVerificationUserSettings?.();
          return;
        case 'saveCompletionVerification':
          if (typeof msg.key !== 'string' || msg.key.length > 100 || !this.deps.saveCompletionVerification) return;
          await this.deps.saveCompletionVerification(msg.key, msg.patch);
          break;
        case 'resetWorkspace':
          this.deps.resetWorkspace?.();
          return;
      }
    } catch (err) {
      showResultNotice('error', `UnodeAi Settings: ${err instanceof Error ? err.message : String(err)}`);
    }
    await this.render();
  }

  /** Validate + persist a Model Tuning save from the (untrusted) webview. */
  private async saveTuning(agentId: unknown, rawParams: unknown, rawCtx: unknown, temperatureEdited: unknown): Promise<void> {
    if (!this.deps.setAgentTuning || typeof agentId !== 'string') {
      return;
    }
    const tuning = (this.deps.listAgentTunings?.() ?? []).find((a) => a.id === agentId);
    if (!tuning) {
      return;
    }
    const params = sanitizeParams(rawParams);
    const ctx = sanitizeContextWindow(rawCtx);
    if (temperatureEdited === true) await this.deps.setAgentTuning(agentId, params, ctx, true);
    else await this.deps.setAgentTuning(agentId, params, ctx);
  }

  /** More tab: whether a coordinator brief may cross to another model provider without a per-dispatch pop-up. */
  private crossProviderDispatchCard(): string {
    if (!this.deps.getAllowCrossProviderDispatch) {
      return '';
    }
    const allow = this.deps.getAllowCrossProviderDispatch();
    return `<div class="card">
      <div class="name">Cross-provider dispatch</div>
      <label class="hint" style="flex-direction:row"><input type="checkbox" data-setting="allowCrossProviderDispatch" ${allow ? 'checked' : ''}> Allow cross-provider dispatch without approval</label>
      <p class="meta">When a coordinator hands work to a teammate on a different model provider, its brief &mdash; which can paraphrase your documents &mdash; goes to that provider. <b>On</b> (default): sent without asking, and the destination is recorded in the UnodeAi output channel. <b>Off</b>: a pop-up asks before every such dispatch. Same-provider dispatch never asks, and an unresolvable destination is always refused. Saved to your user settings, so a workspace cannot change it.</p>
    </div>`;
  }

  private resultNoticeCard(): string {
    if (!this.deps.getResultNoticeStyle) {
      return '';
    }
    const quiet = this.deps.getResultNoticeStyle() === 'quiet';
    return `<div class="card">
      <div class="name">Result notices</div>
      <label class="hint" style="flex-direction:row"><input type="checkbox" data-setting="quietResultNotices" ${quiet ? 'checked' : ''}> Show results as quiet corner notifications</label>
      <p class="meta">Changes itemless results between centered single-OK dialogs and quiet corner notices. It never changes approvals, consent prompts, or dialogs with action buttons. Saved to your User Settings, so a workspace cannot silence notices.</p>
    </div>`;
  }

  private globalPricingSourcesAutomaticRefreshCard(): string {
    if (!this.deps.getGlobalPricingSourcesAutomaticRefresh) return '';
    const enabled = this.deps.getGlobalPricingSourcesAutomaticRefresh();
    return `<div class="card">
      <div class="name">Global pricing sources</div>
      <label class="hint" style="flex-direction:row"><input type="checkbox" data-setting="globalPricingSourcesAutomaticRefresh" ${enabled ? 'checked' : ''}> Automatic daily price refresh</label>
      <p class="meta">Applies only to user-configured <code>unode.pricingSources</code> entries that are not owned by a provider. A scheduled refresh contacts only hosts you already approved, never prompts, and never runs at activation. Saved in user storage, so a repository cannot enable it.</p>
    </div>`;
  }

  private completionVerificationCard(view: CompletionVerificationSettingsView | undefined): string {
    if (!view) {
      return '<div class="empty">Completion checks are unavailable in this host.</div>';
    }
    if (view.kind === 'unavailable') {
      return `<div class="card"><div class="name">Completion checks</div><p class="meta">${esc(view.detail)}</p></div>`;
    }

    const source = `<p class="meta"><strong>Source:</strong> ${esc(view.sourceLabel)}<br>`
      + `<strong>Team:</strong> ${esc(view.teamKind)}<br><strong>Working folder:</strong> <code>${esc(view.cwd)}</code></p>`;
    if (view.kind === 'configuration-invalid') {
      const action = view.repair === 'legacy-user-settings'
        ? '<button class="btn primary" data-command="openLegacyVerificationUserSettings">Edit User Settings</button>'
        : '<button class="btn primary" data-command="openTeamFile">Open .unode/team.json</button>';
      return `<div class="card">
        <div class="row"><div class="name">Completion checks</div><span class="pill unset">Invalid — not run</span></div>
        ${source}
        <p class="meta approval">${esc(view.detail)}</p>
        <p class="meta">Fix this source or explicitly set <code>completionVerification</code> in the team file. Configuration never grants command permission.</p>
        <div class="actions" style="margin-top:10px">${action}</div>
      </div>`;
    }

    const mode = view.mode === 'disabled' ? 'Off'
      : view.mode === 'auto' ? 'Automatic selection'
      : 'Specified command';
    const command = view.mode === 'command'
      ? `<p class="meta"><strong>Command:</strong> <code>${esc(view.command ?? '')}</code></p>`
      : '';
    const legacyAction = view.source === 'legacy-global'
      ? '<button class="btn" data-command="openLegacyVerificationUserSettings">Edit User Settings</button>'
      : '';
    const editor = this.deps.saveCompletionVerification && view.editToken
      ? `<div data-verification-editor data-edit-token="${escAttr(view.editToken)}">
        <label>Completion checks <select data-verification-mode>
          <option value="disabled" ${view.mode === 'disabled' ? 'selected' : ''}>Off</option>
          <option value="auto" ${view.mode === 'auto' ? 'selected' : ''}>Automatic selection</option>
          <option value="command" ${view.mode === 'command' ? 'selected' : ''}>Specified command</option>
        </select></label>
        <label data-verification-command-row ${view.mode === 'command' ? '' : 'hidden'}>Command
          <input data-verification-command type="text" value="${escAttr(view.command ?? '')}" placeholder="npm test">
        </label>
        <div class="actions"><button class="btn primary" data-save-verification>${view.source === 'legacy-global' ? 'Save command for this team' : 'Save completion checks'}</button>
          ${view.source === 'legacy-global' ? '<button class="btn" data-auto-verification>Stop using legacy command</button>' : ''}</div>
        <p class="meta">Saves this team only; no command is run or approved. Off keeps the command as a draft until this page is refreshed.</p>
      </div>` : '';
    return `<div class="card">
      <div class="row"><div class="name">Completion checks</div><span class="pill info">${esc(mode)}</span></div>
      ${source}${command}${editor}
      <p class="meta">This selects what to check; it does not approve execution. Workspace Trust, command policy and any required approval are checked separately when a check is requested.</p>
      <div class="actions" style="margin-top:10px">
        <button class="btn" data-command="openTeamFile">Open team configuration</button>${legacyAction}
      </div>
    </div>`;
  }

  private providerAutomaticRefreshControl(providerId: string): string {
    const enabled = this.deps.getProviderAutomaticRefresh?.(providerId);
    if (enabled === undefined) return '';
    return `<label class="hint" style="display:flex;flex-direction:row;align-items:center;gap:6px;margin-top:10px">
      <input type="checkbox" data-provider-automatic-refresh data-provider-id="${escAttr(providerId)}" ${enabled ? 'checked' : ''}>
      Automatic daily price refresh
    </label>
    <p class="meta">Runs only after this destination already has metadata consent. It never prompts and never runs at activation.</p>`;
  }

  /** Validate + persist one Smart Mode edit from the (untrusted) webview. */
  private async saveSmart(raw: unknown): Promise<void> {
    if (!this.deps.updateSmartMode || !raw || typeof raw !== 'object') {
      return;
    }
    const p = raw as Record<string, unknown>;
    const smart = this.deps.getSmartMode?.();
    const knownRoles = new Set((this.deps.listAgentTunings?.() ?? []).map((a) => a.role));
    const knownProviders = new Set(smart?.providerIds ?? []);
    switch (p.kind) {
      case 'enabled':
        await this.deps.updateSmartMode({ kind: 'enabled', value: !!p.value });
        break;
      case 'defaultTier':
        if (isModelTier(p.value)) {
          await this.deps.updateSmartMode({ kind: 'defaultTier', value: p.value });
        }
        break;
      case 'roleTier':
        if (typeof p.role === 'string' && knownRoles.has(p.role)) {
          // empty/“(default)” clears the override
          await this.deps.updateSmartMode({ kind: 'roleTier', role: p.role, value: isModelTier(p.value) ? p.value : undefined });
        }
        break;
      case 'modelTierCell': {
        const patch = parseModelTierCellPatch(p, knownProviders);
        if (patch) {
          await this.deps.updateSmartMode(patch);
        }
        break;
      }
      case 'taskTierHints': {
        if (!p.value || typeof p.value !== 'object' || Array.isArray(p.value)) {
          break;
        }
        const out: Record<string, ModelTier> = {};
        for (const [msgType, tier] of Object.entries(p.value as Record<string, unknown>)) {
          const cleanType = msgType.trim();
          if (cleanType && isModelTier(tier)) {
            out[cleanType] = tier;
          }
        }
        await this.deps.updateSmartMode({ kind: 'taskTierHints', value: out });
        break;
      }
    }
  }

  private async render(): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.renderGeneration;
    this.credentialGeneration++;
    const snapshot = await this.deps.bridge.getSnapshot();
    if (this.disposed || generation !== this.renderGeneration) return;
    this.allowedSecretNames = new Set(
      snapshot.providers
        .filter((p) => p.authKind === 'api-key' && p.canManageApiKey)
        .map((p) => p.apiKeySecretName)
        .filter((name): name is string => !!name)
    );
    // Includes CLI-auth providers (Anthropic), but never a retained Coming Soon route.
    // The host still validates availability independently before it persists or starts anything.
    this.knownProviderIds = new Set(snapshot.providers
      .filter((p) => (p.availability ?? 'available') === 'available')
      .map((p) => p.providerId));
    this.lastProviders = new Map(snapshot.providers.map((provider) => [provider.providerId, provider]));
    let completionVerification: CompletionVerificationSettingsView | undefined;
    if (this.deps.getCompletionVerification) {
      try {
        completionVerification = await this.deps.getCompletionVerification();
      } catch {
        // The optional policy projection must not take down otherwise usable settings.
        completionVerification = {
          kind: 'unavailable',
          detail: 'Completion-check settings could not be read. Other settings remain available.',
        };
      }
    }
    const agents = this.deps.listAgentTunings?.() ?? [];
    const smart = this.deps.getSmartMode?.();
    if (this.disposed || generation !== this.renderGeneration) return;
    this.panel.webview.html = this.html(snapshot.providers, snapshot.mcpServers, agents, smart, completionVerification);
    if (this.activeTab === 'providers') void this.refreshCredentialDisplays();
  }

  private referenceTitle(providerId: 'unode' | 'roam'): string {
    const catalog = this.deps.getSpendSettings?.().catalogs.find((entry) => entry.provider === providerId);
    return catalog
      ? `Spend estimates use a dated ${providerId === 'unode' ? 'Unode' : 'Roam'} reference captured ${catalog.capturedAt.slice(0, 10)}${catalog.stale ? ' (stale)' : ''}. Take a fresh anonymous snapshot of the public price list.`
      : 'Take a fresh anonymous snapshot of the public price list for spend estimates.';
  }

  /** v0.9.89 Settings → Spend: reminder targets only; nothing here can stop work. */
  private spendSection(): string {
    const view = this.deps.getSpendSettings?.();
    if (!view) {
      return '<div class="empty">Spend settings are unavailable in this window.</div>';
    }
    const t = view.targets;
    const num = (value?: number) => value === undefined ? '' : String(value);
    const text = (value?: string) => value ?? '';
    const agentRows = view.agents.length === 0
      ? '<p class="meta">Agent shares apply inside a project target; add agents to set them.</p>'
      : view.agents.map((agent) => {
        const share = t.agents[agent.id] ?? {};
        return `<div class="row spend-agent" data-agent-id="${escAttr(agent.id)}">
          <span class="spend-label">${esc(agent.name)}</span>
          <input class="spend-agent-tokens" type="number" min="1" step="1" placeholder="tokens" value="${escAttr(num(share.tokens))}">
          <input class="spend-agent-usd" type="text" placeholder="USD, e.g. 2.50" value="${escAttr(text(share.usd))}">
        </div>`;
      }).join('');
    const mode = (value: SpendSettingsView['referenceMode'], label: string, detail: string) =>
      `<label class="spend-mode"><input type="radio" name="spend-mode" value="${value}"${view.referenceMode === value ? ' checked' : ''}> <strong>${esc(label)}</strong> — <span class="meta">${esc(detail)}</span></label>`;
    const catalogs = view.catalogs.map((catalog) =>
      `<li>${catalog.provider === 'unode' ? 'Unode' : 'Roam'} reference: ${catalog.models} models, captured ${esc(catalog.capturedAt.slice(0, 10))}${catalog.stale ? ' — <strong>stale</strong>' : ''}</li>`).join('');
    const repo = view.repository;
    const repoLine = repo.state === 'none' ? 'This project has no <code>.unode/budget.json</code> proposal.'
      : repo.state === 'invalid' ? `This project's <code>.unode/budget.json</code> was not used: ${esc(repo.detail ?? 'invalid')}.`
      : repo.state === 'proposed' ? 'This project proposes lower reminder targets. They have no effect until you accept this exact version.'
      : repo.state === 'accepted' ? 'You accepted this project\'s proposal; it lowers only reminders you enabled.'
      : 'You chose to ignore this project\'s proposals.';
    return /* html */`
    <div class="card">
      <div class="name">Spend reminders</div>
      <p class="meta">Reminders only. Crossing a target never stops, pauses or shortens work: at 80% UnodeAi adds a quiet note; at 100%, 150%, 200% and every further whole multiple it shows a prominent reminder with a chime, and you decide whether to stop. Leave a field empty to keep that reminder off.</p>
      ${view.diagnostics.map((line) => `<p class="meta spend-diag">${esc(line)}</p>`).join('')}
      <div class="spend-grid">
        <div class="name">Per request</div>
        <div class="row"><input id="spend-request-tokens" type="number" min="1" step="1" placeholder="tokens" value="${escAttr(num(t.request?.tokens))}">
          <input id="spend-request-usd" type="text" placeholder="USD, e.g. 5.00" value="${escAttr(text(t.request?.usd))}"></div>
        <div class="name">Project total</div>
        <div class="row"><input id="spend-project-tokens" type="number" min="1" step="1" placeholder="tokens" value="${escAttr(num(t.project?.tokens))}">
          <input id="spend-project-usd" type="text" placeholder="USD, e.g. 50" value="${escAttr(text(t.project?.usd))}">
          <select id="spend-project-period"><option value="day"${t.project?.period !== 'month' ? ' selected' : ''}>per day</option><option value="month"${t.project?.period === 'month' ? ' selected' : ''}>per month</option></select>
          <input id="spend-project-zone" type="text" title="IANA time zone that decides where a day or month starts" value="${escAttr(t.project?.timeZone ?? view.suggestedTimeZone)}"></div>
        <div class="name">Agent shares (inside the project total)</div>
        ${agentRows}
      </div>
      <div class="actions" style="margin-top:10px"><button class="btn primary" id="spend-save">Save targets</button> <span class="meta" id="spend-save-status"></span></div>
    </div>
    <div class="card">
      <div class="name">Reference price for dollar reminders</div>
      <p class="meta">Billed amounts and an exact account price (your key's coefficient or group) are always used first, automatically. A reference is only for routes that report neither.</p>
      ${mode('unselected', 'Not chosen', 'the dated Unode estimate is shown but never used for a dollar reminder')}
      ${mode('unode', 'Unode estimate', 'dollar reminders may use the dated Unode reference')}
      ${mode('roam', 'Roam estimate', 'dollar reminders may use the dated Roam reference')}
      ${mode('token-only', 'Token reminders only', 'reference dollars are shown, never used for a reminder')}
      <ul class="meta">${catalogs}</ul>
      <div class="actions"><button class="btn" data-spend-action="updateUnode">Update Unode reference prices</button>
        <button class="btn" data-spend-action="updateRoam">Update Roam reference prices</button></div>
      ${view.priceSources.length ? `<ul class="meta">${view.priceSources.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` : ''}
      ${view.dollarCoverage.length ? `<div class="name" style="margin-top:8px">What a dollar target covers now</div><ul class="meta">${view.dollarCoverage.map((row) => `<li>${esc(row.agentName)} (${esc(row.connectionName)}): ${esc(row.detail)}</li>`).join('')}</ul>` : ''}
    </div>
    <div class="card">
      <div class="name">Project proposal</div>
      <p class="meta">${repoLine}</p>
      <div class="actions">
        ${repo.state === 'proposed' || repo.state === 'accepted' ? '<button class="btn" data-spend-action="reviewProposal">Review proposal</button>' : ''}
        ${repo.state === 'ignored' ? '<button class="btn" data-spend-action="enableReview">Review this project\'s proposals again</button>' : ''}
      </div>
    </div>
    <div class="card">
      <div class="name">Tracking</div>
      <p class="meta">Usage is recorded per project on this machine. History is never deleted; a reset starts a counter again from zero.</p>
      <div class="actions"><button class="btn" data-spend-action="openSpend">Open Spend</button>
        <button class="btn" data-spend-action="repair">Repair spend tracking…</button></div>
    </div>`;
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.renderGeneration++;
    SettingsPanel.current = undefined;
    this.panel.dispose();
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
  }

  private html(
    providers: ProviderStatus[],
    mcp: McpServerStatus[],
    agents: AgentTuning[],
    smart?: SmartModeView,
    completionVerification?: CompletionVerificationSettingsView,
  ): string {
    const scriptNonce = nonce();
    const inUseProviders = new Set(agents.map((a) => a.providerId).filter(Boolean));
    const sortedProviders = stableProviderSort(providers, (p) => p.providerId);
    const sortedSmart = smart
      ? { ...smart, providerIds: stableProviderSort(smart.providerIds, (id) => id) }
      : undefined;
    const signupProviderIds = sortedProviders
      .filter((provider) => !!provider.presentation.signupUrl)
      .map((provider) => provider.providerId);
    const providerCards = sortedProviders.map((p) => this.providerCard(p, inUseProviders.has(p.providerId))).join('');
    const mediaDefaults = this.deps.mediaDefaultsLabel?.(new Set(sortedProviders.filter(p => p.hasApiKey)
      .map(p => p.connectionId ?? p.providerId)));
    const accountSection = this.accountSection(sortedProviders.find((provider) => provider.providerId === 'unode'));
    const mcpRows = mcp.length === 0
      ? '<div class="empty">No MCP servers registered. Configure them in .unode/team.json.</div>'
      : mcp.map((m) => this.mcpRow(m)).join('');
    const smartSection = sortedSmart ? this.smartModeSection(sortedSmart, agents) : '<div class="empty">Smart Mode unavailable.</div>';
    const defaultLabels = this.deps.modelParamDefaultLabels?.() ?? DEFAULT_MODEL_PARAM_DEFAULT_LABELS;
    const tuningCards = agents.length === 0
      ? '<div class="empty">No agents yet. Add an agent, then tune its model parameters here.</div>'
      : agents.map((a) => this.agentTuningCard(a, defaultLabels)).join('');
    const isActive = (tab: SettingsPanelTab) => this.activeTab === tab ? ' active' : '';
    const teamTab = `<div class="tab${isActive('team')}" data-tab="team">Team</div>`;
    const teamSection = `<div class="section${isActive('team')}" id="team">
          <p class="meta">Settings for the current workspace team. Team-file values are configuration, not command authorization.</p>
          <div class="card" id="permissions">
            <div class="name">Permissions</div>
            <p class="meta">Open a permission to review or change it in VS Code User Settings. These choices apply to all profiles. Opening a control does not change its value.</p>
            <div class="actions">${PERMISSION_SETTINGS.map(setting => `<button class="btn" data-command="openPermissionSettings" data-permission-setting="${setting.key}">${setting.label}</button>`).join(' ')}</div>
            <p class="meta">Commands: <code>none</code> is Off, <code>ask</code> asks each time, <code>allowlist</code> uses your allowed prefixes, and <code>all</code> is Automatic.</p>
          </div>
          ${this.completionVerificationCard(completionVerification)}
          ${this.deps.getResultRecoveryStatus?.()?.kind === 'conversation-only'
            ? `<p class="meta">${esc(RESULT_RECOVERY_UNAVAILABLE)} Work continues with results in the conversation and memory.</p>` : ''}
        </div>`;

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp(this.panel.webview, scriptNonce)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>UnodeAi Settings</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: var(--vscode-font-family, sans-serif); font-size: 13px; color: var(--vscode-foreground); padding: 20px; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .subtitle { color: var(--vscode-descriptionForeground); margin-bottom: 20px; }
    .topbar .subtitle { margin-bottom: 0; }
    .topbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
    .topbar-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .native-links { display: flex; gap: 12px; flex-wrap: wrap; }
    .link-btn { background: none; border: none; padding: 2px 0; font-size: 12px; color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: underline; }
    .link-btn:hover { color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); }
    .link-btn:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--vscode-panel-border); margin-bottom: 16px; }
    .tab { padding: 8px 14px; cursor: pointer; border-bottom: 2px solid transparent; color: var(--vscode-descriptionForeground); }
    .tab.active { color: var(--vscode-foreground); border-bottom-color: #7c4dff; }
    .section { display: none; }
    .section.active { display: block; }
    .spend-grid .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 4px 0 10px; }
    .spend-grid input, .spend-grid select { min-width: 120px; }
    .spend-label { min-width: 140px; }
    .spend-mode { display: block; margin: 4px 0; }
    .spend-diag { color: var(--vscode-inputValidation-warningForeground, var(--vscode-foreground)); }
    .card { background: var(--vscode-input-background); border: 1px solid var(--vscode-panel-border); border-radius: 8px; padding: 14px; margin-bottom: 12px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .name { font-weight: 600; }
    .meta { color: var(--vscode-descriptionForeground); font-size: 12px; margin-top: 4px; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 10px; font-weight: 600; }
    .pill.set { background: #28a74522; color: #28a745; }
    .pill.unset { background: #ffc10722; color: #ffc107; }
    .tuning-summary { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
    .grid.tuning-quick { margin-top: 10px; }
    details.tuning-advanced { margin-top: 10px; }
    details.tuning-advanced > summary {
      cursor: pointer; font-size: 12px; font-weight: 600; padding: 4px 0;
      color: var(--vscode-textLink-foreground); user-select: none;
    }
    .pill.info { background: #6c757d22; color: var(--vscode-descriptionForeground); }
    .balance { margin-top: 8px; font-size: 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .balance .bal-label { color: var(--vscode-descriptionForeground); }
    .balance.low { color: #ffc107; }
    .balance .bal-warn { color: #ffc107; font-weight: 600; }
    .balance .bal-topup { padding: 2px 10px; font-size: 11px; }
    .pill.inuse { background: #2ea04322; color: #2ea043; }
    .card.inuse { border-left: 3px solid #2ea043; }
    .card.coming-soon { opacity: 0.62; border-style: dashed; }
    .btn { font-size: 12px; padding: 4px 12px; border-radius: 4px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); cursor: pointer; }
    .btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; }
    .btn.danger { background: var(--vscode-errorForeground); color: var(--vscode-button-foreground, #ffffff); border: none; font-weight: 600; }
    .btn.danger:hover { background: var(--vscode-errorForeground); opacity: 0.85; }
    .actions { display: flex; gap: 6px; }
    .signup-banner { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; background: var(--vscode-textBlockQuote-background, #7c4dff14); border: 1px solid #7c4dff66; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
    .signup-banner .actions { flex-shrink: 0; flex-wrap: wrap; }
    .empty { color: var(--vscode-descriptionForeground); padding: 12px 0; }
    .approval { color: #ffc107; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; margin-top: 12px; }
    .field { display: flex; flex-direction: column; gap: 3px; }
    .field label { font-size: 12px; color: var(--vscode-descriptionForeground); display: flex; align-items: center; gap: 4px; }
    .field input, .field select, .field textarea { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; padding: 4px 6px; font-size: 12px; }
    /* Dropdowns use the dropdown theme tokens so the option popup stays legible in dark themes (Cursor). */
    .field select { background: var(--vscode-dropdown-background, var(--vscode-input-background)); color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground)); }
    select option { background: var(--vscode-dropdown-background, var(--vscode-input-background)); color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground)); }
    .field textarea { resize: vertical; font-family: var(--vscode-editor-font-family, monospace); }
    .field input:disabled, .field select:disabled, .field textarea:disabled { opacity: 0.45; }
    .hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
    details.ref { display: inline; }
    details.ref > summary { cursor: pointer; list-style: none; display: inline-flex; width: 15px; height: 15px; align-items: center; justify-content: center; border-radius: 50%; background: #6c757d33; color: var(--vscode-foreground); font-size: 10px; font-weight: 700; user-select: none; }
    details.ref > summary::-webkit-details-marker { display: none; }
    /* The badge above is sized for ONE character — it is the "i" reference marker. The capability profile
       reuses details.ref for its body styling but its summary is a sentence, and a sentence laid out inside a
       15x15 circle spills out of it: the Owner saw a bare fragment of a connection id floating above
       Temperature with no label (2026-08-19). A summary that is text gets text layout. */
    details.capability-profile { display: block; }
    details.capability-profile > summary {
      width: auto; height: auto; border-radius: 4px; justify-content: flex-start;
      display: block; padding: 2px 6px; font-size: 11px; font-weight: 600;
      color: var(--vscode-descriptionForeground); overflow-wrap: anywhere;
    }
    details.ref[open] > .refbody { display: block; }
    .refbody { margin-top: 8px; padding: 10px; border-left: 2px solid #7c4dff; background: var(--vscode-textBlockQuote-background, #6c757d11); font-size: 12px; line-height: 1.5; }
    .refbody ul { margin: 6px 0 0; padding-left: 18px; }
    table.matrix { border-collapse: collapse; margin-top: 10px; width: 100%; }
    table.matrix th, table.matrix td { border: 1px solid var(--vscode-panel-border); padding: 5px 8px; text-align: left; font-size: 12px; }
    table.matrix th { color: var(--vscode-descriptionForeground); font-weight: 600; }
    table.matrix input { width: 100%; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; padding: 3px 5px; font-size: 12px; }
  </style>
</head>
<body>
  <div class="topbar">
    <div>
      <h1>UnodeAi Settings</h1>
      <p class="subtitle">API keys never leave SecretStorage; this panel only shows whether each is set.</p>
    </div>
    <div class="topbar-actions">
      <nav class="native-links" aria-label="VS Code settings">
        <button class="link-btn" data-command="openNativeSettings" title="Open VS Code Settings filtered to UnodeAi: every UnodeAi setting, in the UnodeAi and UnodeAi › Advanced sections">All settings</button>
        <button class="link-btn" data-command="openSettingsJson" title="Open your User settings.json in the editor. Nothing is changed until you edit and save it.">Open settings file (JSON)</button>
      </nav>
      <button class="btn" data-command="closePanel">Close</button>
    </div>
  </div>
  <div class="tabs">
    <div class="tab${isActive('providers')}" data-tab="providers">Providers</div>
    <div class="tab${isActive('account')}" data-tab="account">Unode Account</div>
    <div class="tab${isActive('tuning')}" data-tab="tuning">Model Tuning</div>
    <div class="tab${isActive('smart')}" data-tab="smart">Smart Mode</div>
    ${teamTab}
    <div class="tab${isActive('mcp')}" data-tab="mcp">MCP Servers</div>
    <div class="tab${isActive('spend')}" data-tab="spend">Spend</div>
    <div class="tab${isActive('more')}" data-tab="more">More</div>
  </div>

  <div class="section${isActive('providers')}" id="providers">
    <div class="row" style="justify-content: space-between; align-items: center; margin-bottom: 10px;">
      <span class="meta">Keys stored here use VS Code SecretStorage. The credential display also accounts for the effective request environment.
        Active and next-start credentials are shown separately; matching masks do not prove the keys are identical.
        Claude CLI and Codex CLI use their own sign-in.</span>
      <div class="actions">
        ${this.deps.addCustomGateway ? '<button class="btn primary" data-command="addCustomGateway">Add custom gateway</button>' : ''}
        <button class="btn" data-command="openSetupWizard"
          title="Opens the Workbench, the Chat in the editor area. With no agents yet, it shows the first-task screen: write your goal, then choose how to start. Connections and keys stay here, in Providers.">Start a task</button>
        <button class="btn" data-command="openSetupGuide"
          title="Opens the setup guide: connections, team, permissions, folders, skills and MCP, each with what is set now and where to change it. It sends nothing and changes no permission.">Setup guide</button>
      </div>
    </div>
    ${providerCards}
    ${this.deps.prepareMediaDefault ? `<div class="card">
      <h3>Media defaults</h3>
      <p class="meta">Image generation · ${esc(mediaDefaults?.image ?? 'None')}
        <button class="btn" data-command="chooseImageDefault">Choose image model…</button></p>
      <p class="meta">Audio transcription · ${esc(mediaDefaults?.transcription ?? 'None')}
        <button class="btn" data-command="chooseTranscriptionDefault">Choose transcription model…</button>
        <button class="btn" data-command="clearTranscriptionDefault">Clear transcription default</button></p>
    </div>` : ''}
    ${this.replySuggestionCard()}
    ${this.deps.setImageConnection ? '<p class="meta">Image generation uses the selected API connection independently of chat. <button class="btn" data-command="disableImageGeneration">Turn image generation Off</button></p>' : ''}
  </div>

  <div class="section${isActive('account')}" id="account">
    ${accountSection}
  </div>

  <div class="section${isActive('tuning')}" id="tuning">
    <p class="meta">Per-agent model &amp; sampling parameters. Saved to <code>.unode/team.json</code>. Sampling
    params apply on the agent's next turn (OpenAI-compatible backends); context window applies on next start.</p>
    ${tuningCards}
  </div>

  <div class="section${isActive('smart')}" id="smart">
    ${smartSection}
  </div>

  ${teamSection}

  <div class="section${isActive('mcp')}" id="mcp">
    <div class="signup-banner">
      <div>
        <div class="name">Add MCP servers from the Marketplace</div>
        <p class="meta">Browse curated MCP servers and install them in one click — they appear here, ready to grant to an agent. You can still hand-edit <code>.unode/team.json</code> for custom servers.</p>
      </div>
      <div class="actions">
        <button class="btn primary" data-command="openMcpMarketplace">Browse MCP Marketplace</button>
      </div>
    </div>
    ${mcpRows}
    <div style="margin-top:12px"><button class="btn" data-command="openTeamFile">Open .unode/team.json</button></div>
  </div>

  <div class="section${isActive('spend')}" id="spend">
    ${this.spendSection()}
  </div>

  <div class="section${isActive('more')}" id="more">
    ${this.documentsImagesCard()}
    ${this.signatureCard()}
    ${this.crossProviderDispatchCard()}
    ${this.resultNoticeCard()}
    ${this.globalPricingSourcesAutomaticRefreshCard()}
    <div class="card">
      <div class="name">Single-value settings</div>
      <p class="meta">Concurrency, security, logging and provider defaults are managed by VS Code's native settings (with validation), so they have one source of truth. Use <b>All settings</b> or <b>Open settings file (JSON)</b> at the top of this panel: everyday keys are in the <b>UnodeAi</b> section, the rest in <b>UnodeAi › Advanced</b>.</p>
    </div>
    <div class="card">
      <div class="name">Reset workspace</div>
      <p class="meta">Permanently clears this workspace's team roster, chat history, message log, saved conversations, workflows, and approved MCP servers, then reloads. Use this if an old team or old chats carried over. Cannot be undone.</p>
      <div style="margin-top:10px"><button class="btn danger" data-command="resetWorkspace">Reset workspace state…</button></div>
    </div>
  </div>

  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    const settingsTabs = new Set(['providers', 'account', 'tuning', 'smart', 'team', 'mcp', 'spend', 'more']);
    document.addEventListener('click', (event) => {
      const button = event.target.closest('[data-spend-action]');
      if (button) vscode.postMessage({ command: 'spendAction', value: button.dataset.spendAction });
    });
    document.querySelectorAll('input[name="spend-mode"]').forEach((input) => {
      input.addEventListener('change', () => { if (input.checked) vscode.postMessage({ command: 'setReferencePriceMode', value: input.value }); });
    });
    const spendSave = document.getElementById('spend-save');
    if (spendSave) spendSave.addEventListener('click', () => {
      const value = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
      const amounts = (tokens, usd) => {
        const out = {};
        if (tokens) out.tokens = Number(tokens);
        if (usd) out.usd = usd;
        return Object.keys(out).length ? out : undefined;
      };
      const raw = { schemaVersion: 1 };
      const request = amounts(value('spend-request-tokens'), value('spend-request-usd'));
      if (request) raw.request = request;
      const project = amounts(value('spend-project-tokens'), value('spend-project-usd'));
      if (project) raw.project = Object.assign(project, { period: value('spend-project-period') || 'day', timeZone: value('spend-project-zone') });
      const agents = {};
      document.querySelectorAll('.spend-agent').forEach((row) => {
        const share = amounts(row.querySelector('.spend-agent-tokens').value.trim(), row.querySelector('.spend-agent-usd').value.trim());
        if (share) agents[row.dataset.agentId] = share;
      });
      if (Object.keys(agents).length) raw.agents = agents;
      vscode.postMessage({ command: 'saveSpendTargets', value: raw });
    });
    window.addEventListener('message', (event) => {
      if (event.data && event.data.command === 'spendSaved') {
        const status = document.getElementById('spend-save-status');
        if (status) status.textContent = event.data.diagnostics && event.data.diagnostics.length ? 'Saved; ignored: ' + event.data.diagnostics.join(' ') : 'Saved.';
      }
    });
    function requestBalances() {
      document.querySelectorAll('[data-balance]').forEach(function (el) {
        vscode.postMessage({ command: 'requestBalance', providerId: el.getAttribute('data-provider') });
      });
    }
    function activateTab(tab) {
      if (!settingsTabs.has(tab)) return;
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
      document.querySelectorAll('.section').forEach((x) => x.classList.toggle('active', x.id === tab));
      if (tab === 'providers') requestBalances();
    }
    document.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-command]');
      if (!button) return;
      vscode.postMessage({ command: button.dataset.command, secretName: button.dataset.secretName, linkKey: button.dataset.linkKey, providerId: button.dataset.providerId, managedAction: button.dataset.managedAction, managedKey: button.dataset.managedKey, cliGeneration: button.dataset.cliGeneration, rendererPreference: button.dataset.rendererPreference, permissionSetting: button.dataset.permissionSetting });
    });
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
      const tab = t.dataset.tab;
      activateTab(tab);
      vscode.postMessage({ command: 'selectSettingsTab', value: tab });
    }));
    document.addEventListener('change', (event) => {
      if (!event.target.matches('[data-verification-mode]')) return;
      const editor = event.target.closest('[data-verification-editor]');
      editor.querySelector('[data-verification-command-row]').hidden = event.target.value !== 'command';
    });
    document.addEventListener('click', (event) => {
      const button = event.target.closest('[data-save-verification],[data-auto-verification]');
      if (!button) return;
      const editor = button.closest('[data-verification-editor]');
      const mode = button.hasAttribute('data-auto-verification') ? 'auto' : editor.querySelector('[data-verification-mode]').value;
      const patch = mode === 'command' ? { mode, command: editor.querySelector('[data-verification-command]').value } : { mode };
      vscode.postMessage({ command: 'saveCompletionVerification', key: editor.dataset.editToken, patch });
    });
    // Model Tuning: collect a card's fields and save.
    document.querySelectorAll('[data-field="temperature"]').forEach((el) => {
      const trackEdit = () => { el.dataset.edited = 'true'; };
      el.addEventListener('input', trackEdit);
      el.closest('[data-field-wrap]')?.querySelector('[data-use-default]')?.addEventListener('change', trackEdit);
    });
    document.addEventListener('click', (event) => {
      const save = event.target.closest('button[data-save]');
      if (!save) return;
      const card = save.closest('[data-agent]');
      if (!card) return;
      const params = {};
      let contextWindowTokens;
      card.querySelectorAll('[data-field]').forEach((el) => {
        if (el.closest('[hidden]')) return;
        const wrap = el.closest('[data-field-wrap]');
        if (wrap?.querySelector('[data-use-default]')?.checked) return;
        const f = el.dataset.field;
        const raw = el.value;
        if (raw === '' || raw === undefined) return;
        if (f === 'contextWindowTokens') { contextWindowTokens = Number(raw); return; }
        if (f === 'thinking_budget_tokens') return;
        if (f === 'thinking_type') {
          params.thinking = raw === 'enabled'
            ? { type: 'enabled' }
            : { type: 'disabled' };
          const budget = card.querySelector('[data-field="thinking_budget_tokens"]')?.value;
          if (raw === 'enabled' && budget !== '' && budget !== undefined) params.thinking.budget_tokens = Number(budget);
          return;
        }
        if (f === 'stop') { params.stop = raw.split('\\n').map((s) => s.trim()).filter(Boolean); return; }
        if (f === 'stream') { params.stream = raw === 'true'; return; }
        if (f === 'response_format' || f === 'reasoning_effort') { params[f] = raw; return; }
        if (f === 'tool_choice') { params[f] = raw; return; }
        params[f] = Number(raw);
      });
      vscode.postMessage({
        command: 'saveTuning',
        agentId: card.dataset.agent,
        params,
        contextWindowTokens,
        temperatureEdited: card.querySelector('[data-field="temperature"]')?.dataset.edited === 'true',
      });
    });
    document.querySelectorAll('[data-use-default]').forEach((box) => {
      const sync = () => {
        const wrap = box.closest('[data-field-wrap]');
        wrap?.querySelectorAll('[data-field]').forEach((el) => { if (el.dataset.field !== 'contextWindowTokens') el.disabled = box.checked || el.dataset.forceDisabled === 'true'; });
      };
      box.addEventListener('change', sync);
      sync();
    });
    // More: the cross-provider dispatch toggle saves on change; the host accepts only a boolean.
    document.addEventListener('change', (event) => {
      const el = event.target.closest('[data-setting="allowCrossProviderDispatch"]');
      if (!el) return;
      vscode.postMessage({ command: 'setAllowCrossProviderDispatch', value: el.checked });
    });
    document.addEventListener('change', (event) => {
      const el = event.target.closest('[data-setting="quietResultNotices"]');
      if (!el) return;
      vscode.postMessage({ command: 'setResultNoticeStyle', value: el.checked ? 'quiet' : 'dialog' });
    });
    document.addEventListener('change', (event) => {
      const el = event.target.closest('[data-provider-automatic-refresh]');
      if (!el) return;
      vscode.postMessage({ command: 'setProviderAutomaticRefresh', providerId: el.dataset.providerId, value: el.checked });
    });
    document.addEventListener('change', (event) => {
      const el = event.target.closest('[data-setting="globalPricingSourcesAutomaticRefresh"]');
      if (!el) return;
      vscode.postMessage({ command: 'setGlobalPricingSourcesAutomaticRefresh', value: el.checked });
    });
    // Smart Mode: each control saves on change.
    document.addEventListener('change', (event) => {
      const el = event.target.closest('[data-smart]');
      if (!el) return;
      const kind = el.dataset.smart;
      let patch;
      if (kind === 'enabled') patch = { kind, value: el.checked };
      else if (kind === 'defaultTier') patch = { kind, value: el.value };
      else if (kind === 'roleTier') patch = { kind, role: el.dataset.role, value: el.value || undefined };
      else if (kind === 'modelTierCell') patch = { kind, tier: el.dataset.tier, provider: el.dataset.provider, value: el.value };
      if (patch) vscode.postMessage({ command: 'saveSmart', patch });
      recomputeSmartRows(); // keep the per-agent "→ model / ⚠ warning" labels fresh without a re-render
    });

    // Recompute each agent's resolved-model / warning label from the LIVE DOM (role-tier selects + matrix
    // cells), since saveSmart doesn't re-render. Mirrors the server-side exact-provider-match logic.
    function recomputeSmartRows() {
      const defTier = document.querySelector('[data-smart="defaultTier"]')?.value || 'standard';
      document.querySelectorAll('[data-smart-row]').forEach((row) => {
        const role = row.dataset.smartRole;
        const provider = row.dataset.smartProvider;
        const providerName = smartProviderNames[provider] || provider;
        const roleSel = document.querySelector('[data-smart="roleTier"][data-role="' + (window.CSS && CSS.escape ? CSS.escape(role) : role) + '"]');
        const tier = (roleSel && roleSel.value) ? roleSel.value : defTier;
        const cell = document.querySelector('[data-smart="modelTierCell"][data-tier="' + tier + '"][data-provider="' + (window.CSS && CSS.escape ? CSS.escape(provider) : provider) + '"]');
        const model = cell ? cell.value.trim() : '';
        const target = row.querySelector('[data-smart-model]');
        if (!target) return;
        if (model) {
          target.textContent = ' → ' + model;
          target.style.color = '';
        } else {
          target.textContent = ' → ⚠ no ' + providerName + ' model for “' + tier + '” — set it in the tier matrix below';
          target.style.color = 'var(--vscode-errorForeground)';
        }
      });
    }
    document.addEventListener('click', (event) => {
      const saveHints = event.target.closest('button[data-save-task-hints]');
      if (!saveHints) return;
      const raw = document.querySelector('[data-task-tier-hints]')?.value || '{}';
      try {
        vscode.postMessage({ command: 'saveSmart', patch: { kind: 'taskTierHints', value: JSON.parse(raw) } });
      } catch {
        vscode.postMessage({ command: 'saveSmart', patch: { kind: 'taskTierHints', value: {} } });
      }
    });
    // Tier-matrix model pickers: pull each provider's live models into its <datalist> so users pick the
    // provider's EXACT id (model ids differ across providers) instead of typing — same source as the Agent Builder.
    const smartProviders = ${JSON.stringify((sortedSmart?.providerIds ?? []).map((id) => ({ id, name: this.providerDisplayName(id), baseUrl: sortedProviders.find((p) => p.providerId === id)?.baseUrl ?? '' }))).replace(/</g, '\\u003c')};
    const smartProviderNames = Object.fromEntries(smartProviders.map((provider) => [provider.id, provider.name]));
    const requestedSmartModels = new Set();
    function requestSmartModels(providerId) {
      if (!providerId || requestedSmartModels.has(providerId)) return;
      const provider = smartProviders.find((candidate) => candidate.id === providerId);
      if (!provider) return;
      requestedSmartModels.add(providerId);
      vscode.postMessage({ command: 'listModels', providerId: provider.id, baseUrl: provider.baseUrl });
    }
    document.addEventListener('focusin', (event) => {
      const input = event.target.closest && event.target.closest('[data-smart="modelTierCell"]');
      if (input) requestSmartModels(input.dataset.provider);
    });
    function populateModelList(providerId, models) {
      const dl = document.getElementById('models-' + providerId);
      if (!dl) return;
      dl.replaceChildren();
      for (const m of (models || [])) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.label = (m.name && m.name !== m.id ? m.name + ' / ' + m.id : m.id) + (m.price ? ' - ' + m.price : '');
        dl.appendChild(opt);
      }
    }
    // 0.9.8: fill a PROVIDER's balance slot from the host's 'balance' reply. Numbers only (no key). Hidden
    // until resolved; stays hidden if that provider's balance can't be read (degrades silently).
    function renderBalance(providerId, balance) {
      const el = document.querySelector('[data-balance][data-provider="' + providerId + '"]');
      renderAccountBalance(providerId, balance);
      if (!el) return;
      if (!balance) { el.hidden = true; return; }
      if (balance.unlimited) {
        el.hidden = false;
        el.className = 'balance';
        el.innerHTML = '<span class="bal-label">Balance:</span> <strong>Unlimited</strong>';
        return;
      }
      const remaining = typeof balance.remainingUsd === 'number' ? balance.remainingUsd : null;
      if (remaining === null) { el.hidden = true; return; }
      const low = typeof balance.thresholdUsd === 'number' && balance.thresholdUsd > 0 && remaining < balance.thresholdUsd;
      el.hidden = false;
      el.className = low ? 'balance low' : 'balance';
      const used = typeof balance.usedUsd === 'number' ? ' · $' + balance.usedUsd.toFixed(2) + ' used' : '';
      // Shown as an APPROXIMATE figure — gateway limit/quota semantics for finite accounts are still being
      // validated, so don't present it as an authoritative remaining-credit number.
      let html = '<span class="bal-label" title="Approximate — read from the gateway billing endpoint; treat as an estimate, not an exact remaining-credit figure.">Balance (approx.):</span> <strong>$' + remaining.toFixed(2) + '</strong>' + used;
      if (low) {
        html += ' <span class="bal-warn">⚠ Low balance</span>';
        // Top-up only for providers we promote a sign-up link for.
        if (${JSON.stringify(signupProviderIds).replace(/</g, '\\u003c')}.includes(providerId)) {
          html += ' <button class="btn primary bal-topup" data-command="openSignup" data-link-key="' + providerId + '">Top up</button>';
        }
      }
      el.innerHTML = html;
    }
    function renderAccountBalance(providerId, balance) {
      if (providerId !== 'unode') return;
      const el = document.querySelector('[data-account-balance]');
      if (!el) return;
      if (!balance || (balance.unlimited !== true && typeof balance.remainingUsd !== 'number')) {
        el.className = 'balance low';
        el.textContent = 'Balance unavailable — no approved metadata response was available from Unode.';
        return;
      }
      if (balance.unlimited) {
        el.className = 'balance';
        el.textContent = 'Balance: Unlimited';
        return;
      }
      const low = typeof balance.thresholdUsd === 'number' && balance.thresholdUsd > 0 && balance.remainingUsd < balance.thresholdUsd;
      el.className = low ? 'balance low' : 'balance';
      el.textContent = (low ? 'Low balance: ' : 'Balance (approx.): ') + '$' + balance.remainingUsd.toFixed(2);
    }
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.command === 'selectTab' && typeof msg.tab === 'string') activateTab(msg.tab);
      if (msg && msg.command === 'models' && typeof msg.providerId === 'string') populateModelList(msg.providerId, msg.models);
      if (msg && msg.command === 'credentialDisplays') {
        const label = d => d.kind === 'masked' ? d.label : d.kind === 'not-configured' ? 'Not configured'
          : d.kind === 'cli-managed-sign-in' ? 'CLI-managed sign-in' : 'Credential identity unavailable';
        for (const provider of msg.providers) {
          const slot = Array.from(document.querySelectorAll('[data-credential-display]'))
            .find(el => el.dataset.credentialDisplay === provider.providerId);
          if (!slot) continue;
          slot.replaceChildren();
          for (const row of provider.rows) {
            const line = document.createElement('p');
            line.textContent = (row.agentName ? row.agentName + ' · ' : '')
              + (row.active ? 'Active now: ' + label(row.active.credential) + ' · ' : '')
              + 'Next start: ' + label(row.nextStart);
            slot.appendChild(line);
          }
        }
      }
      if (msg && msg.command === 'balance' && typeof msg.providerId === 'string') renderBalance(msg.providerId, msg.balance);
      if (msg && msg.command === 'customGatewayModels' && typeof msg.providerId === 'string') {
        const target = Array.from(document.querySelectorAll('[data-custom-gateway-models]'))
          .find((el) => el.getAttribute('data-custom-gateway-models') === msg.providerId);
        if (target) {
          const ids = (msg.models || []).slice(0, 12).map((model) => model.name || model.id).join(', ');
          target.textContent = ids ? 'Models: ' + ids : 'No models returned by this gateway.';
        }
      }
    });
    // Opening the Account tab is local-only. Provider balances are requested only when the Providers tab
    // is active or when the user explicitly clicks "Check available balance" in the Account tab.
    if (document.querySelector('.tab.active')?.dataset.tab === 'providers') {
      requestBalances();
      vscode.postMessage({ command: 'credentialDisplayReady' });
    }
  </script>
</body>
</html>`;
  }

  /**
   * v0.9.110: the UnodeAI Reply Suggestion Model. It says what leaves and that it is billed before anything is chosen,
   * and names a connection that cannot be used instead of switching to another one.
   */
  private replySuggestionCard(): string {
    const view = this.deps.replySuggestionModel?.();
    if (!view || !this.deps.chooseReplySuggestionModel) return '';
    const problem = view.problem ? ` · <strong>${esc(view.problem)}</strong>` : '';
    return `<div class="card" id="replySuggestionCard">
      <h3>UnodeAI Reply Suggestion Model</h3>
      <p class="meta">${esc(view.label)}${problem}
        <button class="btn" data-command="chooseReplySuggestionModel">Choose model…</button>
        ${view.keyAction && this.deps.setReplySuggestionKey ? '<button class="btn" data-command="setReplySuggestionKey">Set API key…</button>' : ''}
        ${view.configured ? '<button class="btn" data-command="turnOffReplySuggestions">Turn off</button>' : ''}</p>
      <p class="meta">After an answer, the visible text of the chat, which can include code and file content you or a member
        quoted, is sent to this model to suggest one reply. Each suggestion is billed to the chosen connection and shown in
        Spend as Reply suggestion. Tab only fills the composer: nothing is sent until you press Send.</p>
    </div>`;
  }

  private accountSection(unode: ProviderStatus | undefined): string {
    if (!unode) {
      return /* html */`
        <div class="card" data-account-state="unavailable">
          <div class="name">Unode account is unavailable</div>
          <p class="meta">The built-in Unode connection is not registered in this extension host. Other providers remain usable.</p>
        </div>`;
    }

    const accountActions = [
      unode.presentation.signupUrl
        ? '<button class="btn primary" data-command="openSignup" data-link-key="unode">Create account / sign in</button>'
        : '',
      unode.presentation.signupUrl
        ? '<button class="btn" data-command="openSignup" data-link-key="unode">Manage account, credits &amp; usage</button>'
        : '',
      unode.presentation.pricingUrl
        ? '<button class="btn" data-command="openPricing" data-link-key="unode">Models &amp; pricing</button>'
        : '',
    ].filter(Boolean).join('');
    const keyAction = unode.canManageApiKey && unode.apiKeySecretName
      ? `<button class="btn primary" data-command="setKey" data-secret-name="${escAttr(unode.apiKeySecretName)}">Connect an API key</button>`
      : '';

    if (!unode.hasApiKey) {
      return /* html */`
        <div class="card" data-account-state="no-key">
          <div class="name">No Unode API key configured</div>
          <p class="meta">You can create an account, top up, or connect a key here. UnodeAi does not store a password or payment detail, and every other provider remains usable without a Unode account.</p>
          <div class="actions" style="margin-top:10px">${keyAction}${accountActions}</div>
        </div>`;
    }

    return /* html */`
      <div class="card" data-account-state="api-key">
        <div class="row"><span class="name">Connected via API key</span><span class="pill set">Key configured</span></div>
        <p class="meta">Connected via API key — not signed in. This local extension has no account identity, password, payment detail, or cloud session.</p>
        <div class="balance" data-account-balance>Balance has not been checked in this view.</div>
        <div class="actions" style="margin-top:10px">
          <button class="btn" data-command="requestBalance" data-provider-id="unode">Check available balance</button>
          ${accountActions}
        </div>
      </div>`;
  }

  private async refreshCredentialDisplays(): Promise<void> {
    if (this.disposed || !this.deps.getCredentialDisplays) return;
    const generation = ++this.credentialGeneration;
    const providers = await Promise.all([...this.lastProviders.values()]
      .filter(p => p.availability === 'available' && p.authKind === 'api-key').map(async p => {
        let rows: CredentialDisplayRow[];
        try { rows = await this.deps.getCredentialDisplays!(p); }
        catch { rows = [{ nextStart: { kind: 'identity-unavailable' } }]; }
        return { providerId: p.providerId, rows };
      }));
    if (this.disposed || generation !== this.credentialGeneration || this.activeTab !== 'providers') return;
    void this.panel.webview.postMessage({ command: 'credentialDisplays', generation, providers });
  }

  private credentialLines(p: ProviderStatus): string {
    return `<div class="meta" data-credential-display="${escAttr(p.providerId)}">Checking credential\u2026</div>`;
  }

  private providerCard(p: ProviderStatus, inUse = false): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const availability = p.availability ?? 'available';
    // Mark the provider(s) actually assigned to an agent, so it's obvious which are live (green accent + pill).
    const inUsePill = inUse ? '<span class="pill inuse">● in use</span>' : '';
    const cardCls = `${inUse ? 'card inuse' : 'card'}${availability === 'coming-soon' ? ' coming-soon' : ''}`;
    // Which provider new agents are created with. Settable from every card — including CLI-auth ones, which
    // have no key to set and were previously unselectable (no post-setup path to Claude Headless).
    const isDefault = availability === 'available' && this.deps.getDefaultProvider?.() === p.providerId;
    const defaultPill = isDefault ? '<span class="pill set">★ Default for new agents</span>' : '';
    const defaultAction = this.deps.setDefaultProvider && !isDefault
      ? `<button class="btn" data-command="setDefaultProvider" data-provider-id="${escAttr(p.providerId)}">Set as default</button>`
      : '';
    const isCustomGateway = (p.connectionId ?? p.providerId).startsWith('custom:');
    const providerId = escAttr(p.providerId);
    const automaticRefreshControl = this.providerAutomaticRefreshControl(p.providerId);
    const imageControl = this.imageConnectionControl(p);
    if (availability === 'coming-soon') {
      const retained = inUse
        ? '<p class="meta">Existing agent configuration is preserved. Choose an available connection before starting it.</p>'
        : '';
      return /* html */`
        <div class="${cardCls}">
          <div class="row"><span class="name">${esc(p.name)}</span><span>${inUsePill}<span class="pill info">Coming soon</span></span></div>
          <p class="meta">${esc(p.availabilityMessage ?? 'This connection is not available in this release.')}</p>
          ${retained}
        </div>`;
    }
    if (p.authKind === 'claude-cli' || p.authKind === 'codex-cli') {
      const setup = p.presentation.setup;
      const setupAction = this.deps.openConnectionSetup
        ? `<button class="btn primary" data-command="openConnectionSetup" data-provider-id="${escAttr(p.providerId)}">${esc(setup.actionLabel)}</button>`
        : '';
      const row = this.deps.cliUpdateRow?.(p.providerId);
      const binding = row ? ` data-cli-generation="${row.generation}"${row.editing ? ' disabled' : ''}` : '';
      const executableAction = this.deps.chooseCliExecutable && !row?.managed
        ? `<button class="btn" data-command="chooseCliExecutable"${binding} data-provider-id="${escAttr(p.providerId)}" title="Lists installed programs without starting them; checks only the one you choose.">Check / choose CLI…</button>`
        : '';
      const updateAction = this.deps.showCliUpdateInstructions && (!row || row.canUpdate)
        ? `<button class="btn" data-command="cliUpdateInstructions"${binding} data-provider-id="${escAttr(p.providerId)}">Update instructions</button>`
        : '';
      const checkAction = row && this.deps.cliCheck ? `<button class="btn" data-command="cliCheck"${binding} data-provider-id="${providerId}">Check</button>` : '';
      const runtime = row ? cliUpdateRowLines(row) + managedCodexBlock(row.managedCard, row.generation, row.editing) : cliRuntimeLines(this.deps.cliRuntimeStatus?.(p.providerId))
        + (p.authKind === 'codex-cli' ? managedCodexBlock(this.deps.managedCodexCard?.()) : '');
      const install = setup.installCommand && (!row || row.origin === 'none' && !row.managed) ? ` Install it with <code>${esc(setup.installCommand)}</code>, then run <code>${esc(setup.loginCommand ?? '')}</code>.` : '';
      const requiredSetting = setup.requiredSetting && (!row || row.origin === 'none' && !row.managed) ? ` Set <code>${esc(setup.requiredSetting)}</code> to the exact executable.` : '';
      const meta = /* html */`<p class="meta"><strong>Runtime:</strong> ${esc(p.presentation.runtimeLabel)}. <strong>Billing:</strong> ${esc(p.presentation.billingLabel)}. <strong>Egress:</strong> ${esc(p.presentation.privacySummary ?? '')} CLI-managed sign-in. No API key is stored here.${install}${requiredSetting}</p>`;
      return /* html */`
        <div class="${cardCls}">
          <div class="row"><span class="name">${esc(p.name)}</span><span>${inUsePill}${defaultPill}<span class="pill info">CLI auth</span></span></div>
          ${meta}
          ${runtime}
          <div class="actions">${setupAction}${checkAction}${executableAction}${updateAction}${defaultAction}</div>
      </div>`;
    }
    const pill = p.hasApiKey ? '<span class="pill set">✓ Key set</span>' : '<span class="pill unset">⚠ Not set</span>';
    const testAction = this.deps.testConnection && p.authKind === 'api-key' && p.catalogKind === 'openai-models'
      ? `<button class="btn primary" data-command="testConnection" data-provider-id="${providerId}">Test connection</button>`
      : '';
    if (isCustomGateway) {
      const actions = [
        testAction,
        this.deps.editCustomGateway ? `<button class="btn" data-command="editCustomGateway" data-provider-id="${providerId}" title="${escAttr(CUSTOM_GATEWAY_EDIT_HELP)}">Edit</button>` : '',
        defaultAction,
        this.deps.listModels ? `<button class="btn" data-command="listCustomGatewayModels" data-provider-id="${providerId}" title="Models are loaded only on request.">Load models</button>` : '',
        this.deps.manageMediaCapabilities ? `<button class="btn" data-command="manageMediaCapabilities" data-provider-id="${providerId}" title="Set a custom endpoint, request limits or response format for an image or audio model.">Media capabilities…</button>` : '',
        this.deps.archiveCustomGateway ? `<button class="btn danger" data-command="archiveCustomGateway" data-provider-id="${providerId}" title="${escAttr(CUSTOM_GATEWAY_REMOVE_HELP)}">Remove</button>` : '',
      ].filter(Boolean).join('');
      return /* html */`
        <div class="${cardCls}">
          <div class="row"><span class="name">${esc(p.name)}</span><span>${inUsePill}${defaultPill}${pill}</span></div>
          <p class="meta"><strong>Runtime:</strong> ${esc(p.presentation.runtimeLabel)}. <strong>Billing:</strong> ${esc(p.presentation.billingLabel)}. <strong>Egress:</strong> ${esc(p.presentation.privacySummary ?? '')}</p>
          ${this.credentialLines(p)}
          <p class="meta">Key: managed by UnodeAi · Endpoint: ${esc(p.baseUrl ?? '')}</p>
          ${automaticRefreshControl}
          ${imageControl}
          <div class="meta" data-custom-gateway-models="${providerId}"></div>
          <div class="actions" style="margin-top:10px">${actions}</div>
        </div>`;
    }
    const secret = escAttr(p.apiKeySecretName ?? '');
    const hasSignup = !!p.presentation.signupUrl;
    const hasPricing = !!p.presentation.pricingUrl;
    const actions = !p.canManageApiKey
      ? '<span class="meta">Manage this gateway key from Settings &gt; Providers.</span>'
      : p.hasApiKey
      ? `<button class="btn" data-command="setKey" data-secret-name="${secret}">Edit</button>
         <button class="btn" data-command="deleteKey" data-secret-name="${secret}">Clear key</button>`
      : `<button class="btn primary" data-command="setKey" data-secret-name="${secret}">Set key</button>`;
    // Gateways let you top up a balance; a direct provider just issues you a key. Don't call OpenAI a gateway.
    const isGateway = p.billingKind === 'gateway-balance';
    const signupLabel = isGateway ? `${esc(p.name)} Gateway — Sign up / Top up` : `Get a ${esc(p.name)} API key`;
    const gatewayActions = [
      hasSignup ? `<button class="btn primary" data-command="openSignup" data-link-key="${providerId}">${signupLabel}</button>` : '',
      hasPricing ? `<button class="btn" data-command="openPricing" data-link-key="${providerId}">Check pricing</button>` : '',
      // v0.9.89: snapshot this gateway's public list as the dated reference used for spend estimates.
      this.deps.spendAction && (p.providerId === 'unode' || p.providerId === 'roam')
        ? `<button class="btn" data-spend-action="${p.providerId === 'unode' ? 'updateUnode' : 'updateRoam'}" title="${escAttr(this.referenceTitle(p.providerId))}">Update reference prices</button>`
        : '',
    ].filter(Boolean).join('');
    // 0.9.8: live balance slot, only for providers that actually expose a readable account balance (Roam,
    // Unode). Filled async via the 'balance' message; hidden until it resolves, and stays hidden if the
    // endpoint can't be read — so we don't render a slot that could never resolve (e.g. custom/OpenAI).
    const balanceSlot = p.hasApiKey && p.presentation.balanceAvailable
      ? `<div class="balance" data-balance data-provider="${escAttr(p.providerId)}" hidden></div>`
      : '';
    return /* html */`
      <div class="${cardCls}">
        <div class="row"><span class="name">${esc(p.name)}</span><span>${inUsePill}${defaultPill}${pill}</span></div>
        <p class="meta"><strong>Runtime:</strong> ${esc(p.presentation.runtimeLabel)}. <strong>Billing:</strong> ${esc(p.presentation.billingLabel)}. <strong>Egress:</strong> ${esc(p.presentation.privacySummary ?? '')}</p>
        ${this.credentialLines(p)}
        <p class="meta">Key name: <code>${esc(p.apiKeySecretName ?? '')}</code>${p.baseUrl ? ' · Endpoint: ' + esc(p.baseUrl) : ''}</p>
        ${automaticRefreshControl}
        ${imageControl}
        ${balanceSlot}
        <div class="actions" style="margin-top:10px">${testAction}${actions}${defaultAction}${gatewayActions}</div>
      </div>`;
  }

  private documentsImagesCard(): string {
    if (!this.deps.refreshLocalApplications) return '';
    const snapshot = this.deps.getLocalApplications?.();
    const registration = { registered: 'automation registration found', 'file-only': 'automation registration not verified', 'not-required': 'installation found', 'not-found': '' };
    const operationName: Record<string, string> = { 'render-docx-pages': 'Word page rendering', 'render-pptx-pages': 'PowerPoint page rendering',
      'export-docx-pdf': 'Word document PDF export', 'export-pptx-pdf': 'presentation PDF export', 'convert-pdf-docx': 'PDF to Word conversion (after the user turns off Word’s PDF notice)' };
    const rows = snapshot?.applications.map(app => `<li>${escAttr(app.name)}: ${app.installed ? 'detected' : 'not detected'}${registration[app.registration] ? ' · ' + registration[app.registration] : ''}
      ${app.candidate_operations.length ? ' · ' + app.candidate_operations.map(name => escAttr(operationName[name] ?? name)).join(', ') : ''} · operation not yet verified</li>`).join('') ?? '';
    return `<div class="card"><div class="name">Documents &amp; images</div>
      <p class="meta">${snapshot ? 'Detection snapshot: ' + escAttr(snapshot.detected_at) : 'Local applications have not been checked.'}
      Detection reads installed files and registration; it starts no Office or LibreOffice application and installs nothing.
      A detected app is not proof that a render succeeded. Built-in document generation remains available without it.</p>
      ${this.deps.setOfficeRendererPreference ? `<p class="meta">Preferred renderer for automatic selection (this workspace):
        ${(this.deps.wordPowerPointRendering
    ? [['automatic', 'Automatic'], ['word-powerpoint', 'Prefer Word/PowerPoint'], ['libreoffice', 'Prefer LibreOffice (Word/PowerPoint when LibreOffice is not available)']] as const
    : [['automatic', 'Automatic'], ['libreoffice', 'Prefer LibreOffice']] as const).map(([id, label]) => `<button class="btn" data-command="setOfficeRendererPreference" data-renderer-preference="${id}" aria-pressed="${(this.deps.getOfficeRendererPreference?.() ?? 'automatic') === id}">${label}</button>`).join(' ')}
        Preferences change application order, not Commands, network or file permissions. Nothing starts when you choose a preference.</p>` : ''}
      ${rows ? '<ul>' + rows + '</ul>' : ''}
      <button class="btn" data-command="refreshLocalApplications">Refresh application detection</button></div>`;
  }

  private signatureCard(): string {
    if (!this.deps.chooseSignature) return '';
    const status = this.deps.getSignatureStatus?.();
    return `<div class="card"><div class="name">My signature</div>
      <p class="meta">A visible signature image (PNG with a transparent background, up to 2 MB) that agents can place on a PDF with edit_pdf.
      You confirm every placement; the image is kept on this computer in UnodeAi storage and is not sent to a model. A PDF it is placed on is a file like any other: an agent that reads that PDF with its own file reading or a command can see the signature. UnodeAi’s page images of a signed PDF hide it. It is not a digital (certificate) signature.</p>
      <p class="meta">${status ? `Saved: ${status.width} x ${status.height} px, ${status.bytes} bytes, SHA-256 ${escAttr(status.sha256.slice(0, 16))}..., saved ${escAttr(status.saved_at)}.` : 'No signature saved.'}</p>
      <button class="btn" data-command="chooseSignature">${status ? 'Replace signature...' : 'Choose signature PNG...'}</button>
      ${status ? '<button class="btn" data-command="deleteSignature">Delete signature</button>' : ''}</div>`;
  }

  private imageConnectionControl(p: ProviderStatus): string {
    if (!this.deps.setImageConnection || p.authKind !== 'api-key') return '';
    const id = p.connectionId ?? p.providerId;
    const selected = this.deps.getImageConnection?.() === id;
    const supported = this.deps.supportsImageConnection?.(id) === true;
    const preset = this.deps.imageModelForConnection?.(id);
    const model = selected ? this.deps.getImageModel?.() : preset;
    const modelLabel = model ? esc(model) : 'Choose an image model';
    return `<div class="meta"><strong>Image generation:</strong> ${supported
      ? `${modelLabel}${model ? ' · medium PNG requested · separately billed to this connection' : ''}`
      : 'Connection unavailable'}
      ${selected && !p.hasApiKey ? '<span>API key required</span>' : ''}
      ${selected ? '<span class="pill set">Selected</span><button class="btn" data-command="disableImageGeneration">Turn image generation Off</button>'
        : supported && (preset || p.hasApiKey) ? `<button class="btn" data-command="selectImageConnection" data-provider-id="${escAttr(p.providerId)}">${preset ? 'Use for image generation' : 'Choose image model…'}</button>` : ''}
      ${!this.deps.getImageConnection?.() ? '<span>Off — no image connection selected.</span>' : ''}</div>`;
  }

  private agentTuningCard(a: AgentTuning, defaultLabels: ModelParamDefaultLabels): string {
    const p = a.modelParams ?? {};
    // A card that opens on fourteen advanced knobs, every one already at a sensible default, spends a first
    // user's attention on decisions they do not have to make. So the card opens on a state line plus the two
    // controls that are genuinely reached for: reasoning effort (Owner, 2026-08-20 — "常用") and the context
    // window, the one value here whose being wrong produces a visible failure rather than a subtle one.
    // Everything else is a disclosure away. Note the save handler collects `[data-field]` from the whole
    // card, so promoting a control out of the grid changes where it sits and nothing else.
    const tunedCount = Object.keys(p).filter((key) => p[key as keyof typeof p] !== undefined).length;
    const v = (x: number | undefined): string => (x === undefined || x === null ? '' : String(x));
    const ph = (label: string): string => escAttr(formatModelParamDefaultLabel(label));
    const checkedDefault = (isUnset: boolean) => isUnset ? 'checked' : '';
    const defaultToggle = (isUnset: boolean) =>
      `<label class="hint" style="flex-direction:row"><input type="checkbox" data-use-default ${checkedDefault(isUnset)}> Use global default</label>`;
    const effortValues = ['', ...REASONING_EFFORT_CHOICES.map(([effort]) => effort)];
    const effortOpts = effortValues
      .map((o) => `<option value="${escAttr(o)}" ${p.reasoning_effort === o || (o === '' && !p.reasoning_effort) ? 'selected' : ''}>${o ? esc(o) : esc(formatModelParamDefaultLabel(defaultLabels.reasoningEffort))}</option>`)
      .join('');
    const rf = p.response_format?.type ?? '';
    const rfOpts = ['', 'text', 'json_object']
      .map((o) => `<option value="${escAttr(o)}" ${rf === o ? 'selected' : ''}>${o ? esc(o) : esc(formatModelParamDefaultLabel(defaultLabels.responseFormat))}</option>`)
      .join('');
    const stream = p.stream === undefined ? '' : String(p.stream);
    const streamOpts = ['', 'true', 'false']
      .map((o) => `<option value="${escAttr(o)}" ${stream === o ? 'selected' : ''}>${o ? esc(o) : esc(formatModelParamDefaultLabel(defaultLabels.stream))}</option>`)
      .join('');
    const thinkingType = p.thinking?.type ?? '';
    const thinkingOpts = ['', 'enabled', 'disabled']
      .map((o) => `<option value="${escAttr(o)}" ${thinkingType === o ? 'selected' : ''}>${o ? esc(o) : esc(formatModelParamDefaultLabel(defaultLabels.thinking))}</option>`)
      .join('');
    const thinkingBudget = p.thinking?.type === 'enabled' ? p.thinking.budget_tokens : undefined;
    const stopValue = Array.isArray(p.stop) ? p.stop.join('\n') : (p.stop ?? '');
    const capabilityHint = a.backend === 'claude' || a.backend === 'codex'
      ? '<p class="hint">This CLI can carry Reasoning Effort. Other model parameters are saved for API connections.</p>'
      : '';
    const profile = this.capabilityProfileCard(a.capabilityProfile);
    const contextSummary = a.contextWindowTokens
      ? `context window ${a.contextWindowTokens.toLocaleString()}`
      : 'context window: default';
    const tuningSummary = tunedCount > 0
      ? `<span class="pill set">${tunedCount} parameter${tunedCount === 1 ? '' : 's'} tuned</span> <span class="hint">${esc(contextSummary)}</span>`
      : `<span class="pill unset">All defaults</span> <span class="hint">${esc(contextSummary)} — nothing here needs changing to start</span>`;
    const ref = /* html */`<details class="ref"><summary>i</summary><div class="refbody">
      <b>Context window</b> = max tokens a model considers at once. It <b>varies by model</b> — there is no universal default.
      <ul>
        <li><b>Find yours</b>: check your provider's model docs/spec page. Rough ranges (verify for your exact model — they change often): many GPT/Claude 128K–200K; Gemini up to 1M+; some open models 32K–64K.</li>
        <li><b>Why set it</b>: UnodeAi uses this number to plan compaction before a turn. Set it to the model's real window.</li>
        <li><b>Bigger isn't free</b>: a larger window holds more context but costs more tokens/latency per call and asks the model to reason over more — set the model's actual limit, don't inflate it.</li>
      </ul></div></details>`;
    return /* html */`
      <div class="card" data-agent="${escAttr(a.id)}">
        <div class="row">
          <span class="name">${esc(a.name)} <span class="meta">${esc(a.role)} · <span title="${escAttr(a.providerId)}">${esc(this.providerDisplayName(a.providerId))}</span> · ${esc(a.backend)} · ${esc(a.model)}</span></span>
          <button class="btn primary" data-save="${escAttr(a.id)}">Save</button>
        </div>
        <div class="tuning-summary">${tuningSummary}</div>
        <div class="grid tuning-quick">
          <div class="field" data-field-wrap><label title="Reasoning effort (model-dependent).">Reasoning Effort</label><select data-field="reasoning_effort">${effortOpts}</select>${defaultToggle(p.reasoning_effort === undefined)}</div>
          <div class="field"><label>Context Window (tokens) ${ref}</label><input type="number" data-field="contextWindowTokens" min="1" step="1000" placeholder="${escAttr(defaultLabels.contextWindow)}" value="${v(a.contextWindowTokens)}"></div>
        </div>
        <details class="tuning-advanced">
          <summary>Advanced model parameters</summary>
        ${capabilityHint}
        ${profile}
        <div class="grid">
          <div class="field" data-field-wrap><label title="Sampling randomness, 0-2.">Temperature</label><input type="number" data-field="temperature" min="0" max="2" step="0.1" value="${v(p.temperature)}" placeholder="${ph(defaultLabels.temperature)}">${defaultToggle(p.temperature === undefined)}</div>
          <div class="field" data-field-wrap><label title="Nucleus sampling, 0-1.">Top P</label><input type="number" data-field="top_p" min="0" max="1" step="0.05" value="${v(p.top_p)}" placeholder="${ph(defaultLabels.topP)}">${defaultToggle(p.top_p === undefined)}</div>
          <div class="field" data-field-wrap><label title="Maximum output tokens.">Max Tokens</label><input type="number" data-field="max_tokens" min="1" step="1" value="${v(p.max_tokens)}" placeholder="${ph(defaultLabels.maxTokens)}">${defaultToggle(p.max_tokens === undefined)}</div>
          <div class="field" data-field-wrap><label title="Encourage/discourage new topics.">Presence Penalty</label><input type="number" data-field="presence_penalty" min="-2" max="2" step="0.1" value="${v(p.presence_penalty)}" placeholder="${ph(defaultLabels.presencePenalty)}">${defaultToggle(p.presence_penalty === undefined)}</div>
          <div class="field" data-field-wrap><label title="Discourage repeated tokens.">Frequency Penalty</label><input type="number" data-field="frequency_penalty" min="-2" max="2" step="0.1" value="${v(p.frequency_penalty)}" placeholder="${ph(defaultLabels.frequencyPenalty)}">${defaultToggle(p.frequency_penalty === undefined)}</div>
          <div class="field" data-field-wrap><label title="Text or JSON object output.">Response Format</label><select data-field="response_format">${rfOpts}</select>${defaultToggle(p.response_format === undefined)}</div>
          <div class="field" data-field-wrap><label title="Streaming request preference where supported.">Stream</label><select data-field="stream">${streamOpts}</select>${defaultToggle(p.stream === undefined)}</div>
          <div class="field" data-field-wrap><label title="Provider thinking mode where supported.">Thinking</label><select data-field="thinking_type">${thinkingOpts}</select>${defaultToggle(p.thinking === undefined)}</div>
          <div class="field"><label title="Optional thinking budget tokens.">Thinking Budget</label><input type="number" data-field="thinking_budget_tokens" min="1" step="1" value="${v(thinkingBudget)}" placeholder="${formatModelParamDefaultLabel(PROVIDER_DEFAULT_MODEL_PARAM_LABEL)}"></div>
          <div class="field" data-field-wrap><label title="Tool-choice preference: auto, none, or provider-specific value.">Tool Choice</label><input type="text" data-field="tool_choice" value="${escAttr(p.tool_choice ?? '')}" placeholder="${ph(defaultLabels.toolChoice)}">${defaultToggle(p.tool_choice === undefined)}</div>
          <div class="field" data-field-wrap><label title="One stop sequence per line, max 4.">Stop Sequences</label><textarea data-field="stop" rows="3" placeholder="${ph(defaultLabels.stop)}">${esc(stopValue)}</textarea>${defaultToggle(p.stop === undefined)}</div>
        </div>
        </details>
      </div>`;
  }

  private capabilityProfileCard(profile: CapabilityProfile | undefined): string {
    if (!profile) return '';
    const rows = [
      this.capabilityFactRow('Tool protocol', profile.protocol, (value) => {
        const protocol = value as CapabilityProfile['protocol']['effective']['value'];
        return `${protocol.initial}; text-leak fallback: ${protocol.fallbackAfterTextLeak}${protocol.knownNativeToolLeakRisk ? '; declared leak risk' : ''}`;
      }),
      this.capabilityFactRow('Sampling parameters', profile.samplingParameters, (value) => String(value)),
      this.capabilityFactRow('Context window', profile.contextWindow, (value) => {
        const context = value as CapabilityProfile['contextWindow']['effective']['value'];
        return `${context.tokens ? `${context.tokens} tokens; ` : ''}compact at ${context.compactionThreshold * 100}%`;
      }),
      this.capabilityFactRow('Recovery', profile.recovery, (value) => {
        const recovery = value as CapabilityProfile['recovery']['effective']['value'];
        return `${recovery.samplingParameter400}; ${recovery.textToolCall}; ${recovery.requestShape}`;
      }),
    ].join('');
    return /* html */`
      <details class="ref capability-profile" data-capability-profile="${escAttr(profile.key)}">
        <summary>Capability profile — ${esc(this.providerDisplayName(profile.connectionId))} × ${esc(profile.modelId)}</summary>
        <div class="refbody"><p class="hint">Effective facts use <b>user override → observed this session → declared</b>. Observations are not saved automatically.</p><ul>${rows}</ul></div>
      </details>`;
  }

  private capabilityFactRow<T>(label: string, fact: CapabilityFact<T>, format: (value: T) => string): string {
    const evidence = [fact.userOverride, fact.observed, fact.declared].filter((item): item is CapabilityEvidence<T> => !!item);
    const facts = evidence.map((item) => {
      const at = item.observedAt ? ` (${item.observedAt})` : '';
      return `<li><b>${esc(item.source)}</b>: ${esc(format(item.value))}${esc(at)} — ${esc(item.detail)}</li>`;
    }).join('');
    return `<li><b>${esc(label)}</b> <span class="pill info">effective: ${esc(fact.effective.source)}</span><ul>${facts}</ul></li>`;
  }

  private smartModeSection(s: SmartModeView, agents: AgentTuning[]): string {
    const tiers: ModelTier[] = ['premium', 'standard', 'economy'];
    const tierSelect = (current: string, dataAttrs: string, withDefault: boolean, roleDefault?: ModelTier): string => {
      const opts = [...(withDefault ? [''] : []), ...tiers]
        .map((t) => `<option value="${t}" ${current === t ? 'selected' : ''}>${t || `${roleDefault ?? s.defaultTier} (role default)`}</option>`)
        .join('');
      return `<select ${dataAttrs}>${opts}</select>`;
    };

    // Editable tier → provider → model matrix.
    const header = `<tr><th>Tier</th>${s.providerIds.map((p) => `<th title="${escAttr(p)}">${esc(this.providerDisplayName(p))}</th>`).join('')}</tr>`;
    const rows = tiers.map((t) => {
      const cells = s.providerIds
        .map((prov) => {
          const model = s.modelTiers[t]?.[prov] ?? '';
          return `<td><input type="text" value="${escAttr(model)}" data-smart="modelTierCell" data-tier="${t}" data-provider="${escAttr(prov)}" list="models-${escAttr(prov)}" autocomplete="off" placeholder="model id"></td>`;
        })
        .join('');
      return `<tr><td class="name">${t}</td>${cells}</tr>`;
    }).join('');

    const roleRows = agents.length === 0
      ? '<div class="meta">Add agents to set per-role tiers.</div>'
      : agents
          .map((a) => {
            // Show which provider this agent uses + the model its tier resolves to ON that provider, so the
            // per-agent / per-provider cost arbitrage is visible (each agent's tier → its provider's model).
            // A typed role can be any name (`constructor`, `__proto__`): own override entries only.
            const override = roleTierOverride(s.roleTiers, a.role);
            const tier = override ?? s.defaultTier;
            const roleDefault = templateTierForRole(a.role) ?? s.defaultTier;
            // Model ids are PROVIDER-SPECIFIC (e.g. claude-opus-4-8 vs anthropic/claude-opus-4). Only an
            // EXACT provider+tier entry is correct; modelForTier's cross-provider fallback would 400 here,
            // so flag it as "not set for this provider" rather than showing a wrong id as if it'll work.
            const exact = s.modelTiers[tier]?.[a.providerId];
            const providerName = this.providerDisplayName(a.providerId);
            // The model/warning text lives in a data-smart-model span so the webview can recompute it in
            // place after a tier/matrix edit (saveSmart doesn't re-render, to avoid the tab jump).
            const modelText = exact
              ? ` → ${esc(exact)}`
              : ` → ⚠ no ${esc(providerName)} model for “${esc(tier)}” — set it in the tier matrix below`;
            const warnStyle = exact ? '' : ' style="color:var(--vscode-errorForeground)"';
            return `<div class="row" data-smart-row data-smart-role="${escAttr(a.role)}" data-smart-provider="${escAttr(a.providerId)}" style="margin:6px 0">
            <span>${esc(a.name)} <span class="meta">${esc(a.role)} · <span title="${escAttr(a.providerId)}">${esc(providerName)}</span><span data-smart-model${warnStyle}>${modelText}</span></span></span>
            ${tierSelect(override ?? '', `data-smart="roleTier" data-role="${escAttr(a.role)}"`, true, roleDefault)}
          </div>`;
          })
          .join('');
    const hintsJson = esc(JSON.stringify(s.taskTierHints ?? {}, null, 2));

    return /* html */`
      <div class="card">
        <div class="row">
          <span class="name">Smart Mode</span>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer">
            <input type="checkbox" data-smart="enabled" ${s.enabled ? 'checked' : ''}> Enabled
          </label>
        </div>
        <p class="meta">Auto-pick a model tier per task instead of a fixed model per agent. Precedence:
        explicit task tier → task-type hint → role override → role template → default tier. Applies on the
        agent's next turn (OpenAI-compatible backends). Saved to VS Code settings (<code>unode.smartMode.*</code>).</p>
        <div class="field" style="max-width:220px;margin-top:8px">
          <label>Default tier</label>
          ${tierSelect(s.defaultTier, 'data-smart="defaultTier"', false)}
        </div>
      </div>

      <div class="card">
        <div class="name">Tier → model matrix</div>
        <p class="meta">Each tier's model per provider (the "2–3 models" each role can run). Edits save to
        <code>unode.modelTiers</code>; blanks fall back to the built-in defaults.</p>
        <p class="meta" style="color:var(--vscode-errorForeground)">⚠ Use each provider's <b>exact</b> model id — the
        same model is named differently per provider (e.g. <code>claude-opus-4-8</code> on Roam/Anthropic vs
        <code>anthropic/claude-opus-4</code> on OpenRouter). A blank cell falls back to another provider's id, which
        won't resolve there — fill the column for every provider your agents use.</p>
        <table class="matrix"><thead>${header}</thead><tbody>${rows}</tbody></table>
        ${s.providerIds.map((p) => `<datalist id="models-${escAttr(p)}"></datalist>`).join('')}
      </div>

      <div class="card">
        <div class="name">Per-role tier</div>
        <p class="meta">Override the tier for an agent's role (blank = use the role's template tier).</p>
        ${roleRows}
      </div>

      <div class="card">
        <div class="name">Task tier hints</div>
        <p class="meta">Map message types to tiers, for example <code>{ "review.request": "economy" }</code>.</p>
        <textarea data-task-tier-hints rows="5" style="width:100%;font-family:var(--vscode-editor-font-family, monospace)">${hintsJson}</textarea>
        <div style="margin-top:8px"><button class="btn" data-save-task-hints="1">Save hints</button></div>
      </div>`;
  }

  private mcpRow(m: McpServerStatus): string {
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const conn = m.connected ? `<span class="pill set">connected · ${m.toolCount} tools</span>` : '<span class="pill info">not connected</span>';
    const approval = m.requiresApproval ? '<span class="pill unset approval">requires approval</span>' : '';
    const granted = m.grantedTo.length > 0 ? `granted to: ${m.grantedTo.map(esc).join(', ')}` : 'not granted to any agent';
    return /* html */`
      <div class="card">
        <div class="row"><span class="name">${esc(m.name)} <span class="meta">${esc(m.transport)}</span></span><span>${conn} ${approval}</span></div>
        <p class="meta">${granted}</p>
      </div>`;
  }

  private isAllowedSecretName(secretName: unknown): secretName is string {
    return typeof secretName === 'string' && this.allowedSecretNames.has(secretName);
  }

  private isKnownProviderId(providerId: unknown): providerId is string {
    return typeof providerId === 'string' && this.knownProviderIds.has(providerId);
  }

  private providerForMessage(providerId: unknown): ProviderStatus | undefined {
    return typeof providerId === 'string' ? this.lastProviders.get(providerId) : undefined;
  }

  private customProviderForMessage(providerId: unknown): ProviderStatus | undefined {
    const provider = this.providerForMessage(providerId);
    return provider?.connectionId?.startsWith('custom:') ? provider : undefined;
  }
}
