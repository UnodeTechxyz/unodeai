import { ROAM_DISPLAY_NAME, referenceProviderDisplayName } from '../routes/connectionNames';
import { LONG_CONTEXT_CACHE_NOTE } from '../models/spend/PriceCatalog';
import { formatLocalInstant } from './localInstant';
import { UNODE_BUILD_ORIGIN } from '../routes/BuiltinUnodeEndpoint';
import { TEXT_MODEL_PROMPT } from '../suggestions/CuratedTextModels';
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
import { CANCELLED_PROVIDER_ACTION, STALE_PROVIDER_ACTION, SettingsBridge, ProviderStatus, McpServerStatus, type ProviderActionOutcome } from '../settings/SettingsBridge';
import { AgentBackendKind, AgentModelParams, ModelTier } from '../types';
import { sanitizeParams, sanitizeContextWindow } from '../params/sanitizeModelParams';
import {
  DEFAULT_MODEL_PARAM_DEFAULT_LABELS,
  formatModelParamDefaultLabel,
  REASONING_EFFORT_CHOICES,
  ModelParamDefaultLabels,
  PROVIDER_DEFAULT_MODEL_PARAM_LABEL,
} from '../params/ModelParamResolver';
import { managedPolicyLines, type ManagedPolicyPresentation } from '../settings/ManagedPolicyPresentation';
import { csp, esc, escAttr, nonce } from './webviewSecurity';
import { isModelTier, parseModelTierCellPatch } from './settingsSmartValidation';
import { roleTierOverride, templateTierForRole } from '../workflow/SmartMode';
import { createHash } from 'node:crypto';
import type { BalanceInfo } from '../models/BalanceService';
import { CUSTOM_GATEWAY_REMOVE_HELP } from '../connections/CustomGatewayHelp';
import { stableProviderSort } from '../routes/stableProviderSort';
import type { CapabilityEvidence, CapabilityFact, CapabilityProfile } from '../capabilities/CapabilityProfile';
import { showResultNotice, type ResultNoticeStyle } from '../resultNotice';
import type { CompletionVerificationSettingsView } from '../host/CompletionVerificationSettings';
import type { CredentialDisplayRow } from '../host/RequestCredential';

/** Quota status and presentation preference, never the API key. */
export type BalanceView = BalanceInfo & { thresholdUsd: number };

function balanceKeyDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export type SettingsPanelTab = 'providers' | 'account' | 'tuning' | 'smart' | 'team' | 'mcp' | 'spend' | 'more';

export const PRICE_COEFFICIENT_HELP = 'Estimate multiplier: 1 full, 0.5 half, 0 free.';

/** VS Code's Settings editor filtered to this extension's id (`<publisher>.<name>` in package.json). */
export const NATIVE_SETTINGS_QUERY = '@ext:unode.unodeai';

const PERMISSION_SETTINGS = [
  { key: 'commandApproval', label: 'Commands' },
  { key: 'writeApproval', label: 'File writes' },
  { key: 'webAccess', label: 'Network access' },
  { key: 'autonomy', label: 'Autonomy' },
] as const;

const SETTINGS_PANEL_TABS = new Set<SettingsPanelTab>(['providers', 'account', 'tuning', 'smart', 'team', 'mcp', 'spend', 'more']);
const SELECTED_CHOICE_MARK = '<span aria-hidden="true">✓ </span>';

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
  catalogs: Array<{ provider: 'unode' | 'roam'; capturedAt: string; stale: boolean; models: number;
    estimatedLongContextCache?: boolean }>;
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

/** v0.9.97: what the person can do about managed Codex. The host acts only on these names. */
export const MANAGED_CODEX_ACTIONS = [
  'use-external', 'use-external-suspend', 'use-managed', 'use-managed-again', 'reset', 'update-now',
  'roll-back', 'check-again', 'try-again', 'review-settings',
  'repair-store',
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
  actions: Array<{ action: ManagedCodexAction; label: string; key?: string }>;
  selection?: 'external' | 'managed';
}

function managedCodexBlock(view: ManagedCodexCardView | undefined, revision: number, generation?: number, disabled = false) {
  if (!view) return { main: '', details: '' };
  const lines = view.lines.map(line => esc(line)).join('<br>');
  const actions = view.actions.filter(item => isManagedCodexAction(item.action));
  const attrs = (item: typeof actions[number]) => `data-command="managedCodexAction" data-provider-action data-provider-revision="${revision}" data-cli-generation="${generation ?? ''}" data-managed-action="${item.action}"${item.key ? ` data-managed-key="${escAttr(item.key)}"` : ''} data-busy-label="${item.action === 'update-now' ? 'Updating…' : 'Working…'}"`;
  const button = (item: typeof actions[number]) => `<button class="btn" ${attrs(item)}${disabled ? ' disabled' : ''}>${esc(item.label)}</button>`;
  const radio = (selection: 'external' | 'managed', label: string, help: string) => {
    const checked = view.selection === selection;
    const item = actions.find(action => action.action === (selection === 'managed' ? 'use-managed' : 'use-external'));
    return `<label title="${escAttr(help)}"><input type="radio" name="codex-program" value="${selection}"${checked ? ' checked' : ''}${item && !checked ? ' ' + attrs(item) : ''}${disabled || (!checked && !item) ? ' disabled' : ''}> ${label}</label>`;
  };
  const choice = view.selection
    ? `<div role="group" aria-label="Codex program">Codex program: ${radio('external', 'My installed Codex', 'Use the Codex you installed.')} ${radio('managed', 'Managed copy (UnodeAi downloads and checks it)', 'UnodeAi installs and updates Codex for you.')}</div>`
    : '';
  const update = actions.find(item => item.action === 'update-now');
  const upkeep = update ? button(update) : '';
  const recovery = actions.filter(item => item !== update && item.action !== 'reset' &&
    (!view.selection || (item.action !== 'use-external' && item.action !== 'use-managed'))).map(button).join('');
  const reset = actions.find(item => item.action === 'reset');
  const status = `<p class="meta"><strong>Managed Codex:</strong> ${esc(view.title)}${lines ? `<br>${lines}` : ''}</p>`;
  const mainActions = recovery + (view.selection === 'external' ? '' : upkeep);
  const details = (view.selection === 'external' ? upkeep : '') + (reset ? button(reset) : '');
  return { main: choice + status + (mainActions ? `<div class="actions">${mainActions}</div>` : ''),
    details: details ? `<div class="actions">${details}</div>` : '' };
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
    <strong>Policy:</strong> ${esc(row.policy)}${row.managed ? `<br><strong>Status:</strong> ${esc(row.state)}${row.problem ? ` — ${esc(row.problem)}` : ''}` : ''}<br>${esc(row.instructions ?? (row.managed ? '' : row.problem ?? ''))}</p>`;
}

function externalCliSummary(row: import('../host/CliUpdateSettings').CliUpdateRow | undefined): string {
  const program = row?.program
    ? `<code>${esc(row.program)}</code>${row.installed?.version ? ` (${esc(row.installed.version)})` : ''}`
    : 'not found';
  const status = !row?.program ? 'Not found'
    : row.checkProblem ? `Can't check: ${row.checkProblem}`
      : row.state === 'available' ? 'Update available'
        : row.state === 'current' ? 'Up to date'
          : `Can't check: ${!row.installed?.version ? 'program version unknown' : !row.latestOfficial.version ? 'latest version unknown' : 'versions cannot be compared'}`;
  return `<p class="meta"><strong>Program:</strong> ${program}<br><strong>Latest:</strong> ${esc(row?.latestOfficial.version ?? 'Unknown')}<br><strong>Status:</strong> ${esc(status)}</p>`;
}

export interface SettingsPanelDeps {
  openTaskTemporaryFolders?: () => void;
  reportProblem?: () => void;
  showProviderFailure?: (text: string, report: () => void) => Promise<void>;
  getManagedPolicy?: () => ManagedPolicyPresentation;
  getCredentialDisplays?: (provider: ProviderStatus) => Promise<CredentialDisplayRow[]>;
  bridge: SettingsBridge;
  getLocalApplications?: () => import('../office/LocalApplicationCatalog').LocalApplicationSnapshot | undefined;
  refreshLocalApplications?: () => Promise<void>;
  getNewWorkDefaults?: (providers: readonly ProviderStatus[]) => Promise<{ rows: readonly NewWorkDefaultRow[]; canUseUnode: boolean }>;
  saveNewWorkDefault?: (id: NewWorkDefaultId, value: string) => Promise<ProviderActionOutcome>;
  useUnodeDefaults?: () => Promise<ProviderActionOutcome>;
  /** v0.9.108 (D11) "My signature": display status, choose a PNG, delete. The image itself never reaches the webview. */
  getSignatureStatus?: () => import('../office/pdf/PdfSignatureStore').PdfSignatureStatus | null | undefined;
  chooseSignature?: () => Promise<void>;
  deleteSignature?: () => Promise<void>;
  getOfficeRendererPreference?: () => import('../office/OfficeRendererSelection').OfficeRendererPreference;
  setOfficeRendererPreference?: (preference: import('../office/OfficeRendererSelection').OfficeRendererPreference) => Promise<void>;
  /** v0.9.108: true only where Word/PowerPoint rendering exists (Windows). Absent or false hides that choice. */
  wordPowerPointRendering?: boolean;
  /** Prompt (masked) for a secret and store it; returns true if stored. */
  promptAndStoreSecret: (secretName: string, displayName: string) => Promise<boolean>;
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
  /** Live quota resolved host-side from that provider's stored key. No result for providers without these
   *  billing endpoints, missing credentials or unapproved metadata; failed lookups carry typed status. */
  getMetadataRedirect?: (connectionId: string) => string | undefined;
  getBalanceKey?: (providerId: string) => Promise<string | undefined>;
  getProviderBalance?: (providerId: string, key?: string) => Promise<BalanceView | undefined>;
  /** v0.9.115 (A1a): the guided "Get a Unode key" steps, ending in the existing masked key prompt. */
  getUnodeKey?: () => Promise<unknown>;
  /** Registry-routed user-initiated CLI setup. The connection id was rendered from the same registry. */
  openConnectionSetup?: (connectionId: string) => void | Promise<ProviderActionOutcome>;
  externalCliAction?: (connectionId: string, action: ExternalCliAction, generation: number) => Promise<ProviderActionOutcome>;
  /** v0.9.96: the CLI program UnodeAi starts and what was measured about it, found without starting anything. */
  cliUpdateRow?: (connectionId: string) => import('../host/CliUpdateSettings').CliUpdateRow | undefined;
  cliCheck?: (connectionId: string, generation: number) => Promise<ProviderActionOutcome>;
  /** v0.9.97: the managed Codex part of the Codex CLI card, read from the shared store without changing it. */
  managedCodexCard?: () => ManagedCodexCardView | undefined;
  /** v0.9.97: one of the person's managed Codex actions; the host asks before anything that changes the store. */
  managedCodexAction?: (action: ManagedCodexAction, key: string | undefined, generation: number, progress: (text: string) => void) => Promise<ProviderActionOutcome>;
  cliUpdateNoticesEnabled?: () => boolean;
  saveCliUpdateNotices?: (enabled: boolean) => Promise<ProviderActionOutcome>;
  /** `unode.defaultProvider` — the provider new agents are created with. */
  getDefaultProvider?: () => string | undefined;
  environmentKeyAvailable?: (providerId: string) => boolean;
  /** Persist a new default provider. Must work for key-less, CLI-authenticated providers (Anthropic /
   *  Claude Headless) — that is the only post-setup path to switch to it. */
  setDefaultProvider?: (providerId: string, expected: { connectionId: string; revision?: number }) => Promise<void | 'no-change' | 'stale'>;
  logProviderActionError?: (error: unknown) => void;
  /** Registry-owned presentation label. The webview keeps raw provider ids only for action identifiers. */
  displayNameForProviderId?: (providerId: string) => string;
  /** Host-mediated custom gateway actions. The panel never receives or posts an API-key value. */
  addCustomGateway?: () => Promise<ProviderActionOutcome>;
  getProviderKey?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  saveProviderKey?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  removeProviderKey?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  editCustomGateway?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  archiveCustomGateway?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  testConnection?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  getPriceCoefficient?: (connectionId: string) => number | undefined;
  editPriceCoefficient?: (provider: ProviderStatus) => Promise<ProviderActionOutcome>;
  /** v0.9.89 Settings → Spend. Optional — the tab explains it is unavailable if absent. */
  getSpendSettings?: () => SpendSettingsView;
  /** Validate and write the whole targets object to User Settings; returns what was ignored and why. */
  saveSpendTargets?: (raw: unknown) => Promise<string[]>;
  setReferencePriceMode?: (mode: SpendSettingsView['referenceMode']) => Promise<void>;
  spendAction?: (action: SpendSettingsAction) => Promise<void>;
}

export type NewWorkDefaultId = 'agents' | 'image' | 'transcription' | 'replies' | 'voice';
export interface NewWorkDefaultRow {
  id: NewWorkDefaultId;
  label: string;
  selected: string;
  options: readonly { value: string; label: string; disabled?: boolean; revision?: number; help?: string }[];
  hint?: string;
  note?: string;
  keySettingsProvider?: string;
}

const DEFAULT_ROW_HELP: Partial<Record<NewWorkDefaultId, string>> = {
  agents: 'Service new agents start with.',
  image: 'Model for making images.',
  transcription: 'Turns audio files into text.',
  replies: TEXT_MODEL_PROMPT,
};

export interface SettingsModelOption {
  id: string;
  name: string;
  price?: string;
}

export { CANCELLED_PROVIDER_ACTION, STALE_PROVIDER_ACTION, type ProviderActionOutcome } from '../settings/SettingsBridge';

const EXTERNAL_CLI_ACTIONS = ['checkExternalCli', 'chooseExternalCli', 'updateExternalCli', 'signInExternalCli', 'openCliInstallHelp'] as const;
export type ExternalCliAction = typeof EXTERNAL_CLI_ACTIONS[number];

function isExternalCliAction(value: unknown): value is ExternalCliAction {
  return typeof value === 'string' && (EXTERNAL_CLI_ACTIONS as readonly string[]).includes(value);
}

const PROVIDER_UNAVAILABLE: ProviderActionOutcome = { kind: 'denied', text: 'This action is unavailable.' };
const PROVIDER_REPLAY_LIMIT = 128;

type ProviderActionResult = Omit<ProviderActionOutcome, 'report' | 'refresh'> & { command: 'providerActionResult'; cardId: string; clickId: string };
type ProviderSection = { key: string; html: string; version: number };

export class SettingsPanel {
  public static current: SettingsPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private allowedSecretNames = new Set<string>();
  private knownProviderIds = new Set<string>();
  private lastProviders = new Map<string, ProviderStatus>();
  private renderGeneration = 0;
  private tabRevision = 0;
  private credentialGeneration = 0;
  private providerSections: ProviderSection[] = [];
  private balanceKeys = new Map<string, { digest: string; version: number }>();
  private providerRenderGeneration = 0;
  private otherTabsDirty = false;
  private fullRenderPending = false;
  private readonly providerClicks = new Map<string, { result: ProviderActionResult; report?: () => void }>();
  private readonly pendingProviderClicks = new Map<string, string>();
  private disposed = false;

  static createOrShow(extensionUri: vscode.Uri, deps: SettingsPanelDeps, initialTab: SettingsPanelTab = 'providers', focusVoice = false, focusProvider?: string): void {
    if (SettingsPanel.current) {
      SettingsPanel.current.showTab(initialTab);
      if (focusVoice) void SettingsPanel.current.panel.webview.postMessage({ command: 'focusVoiceInput' });
      if (focusProvider) void SettingsPanel.current.panel.webview.postMessage({ command: 'focusProvider', providerId: focusProvider });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'unodeSettings',
      'UnodeAi Settings',
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [extensionUri] }
    );
    SettingsPanel.current = new SettingsPanel(panel, deps, initialTab, focusVoice, focusProvider);
  }

  static refreshCurrent(): void {
    if (SettingsPanel.current) {
      void SettingsPanel.current.render(SettingsPanel.current.activeTab === 'providers');
    }
  }

  static updateMetadataRedirect(connectionId: string, text: string | undefined): void {
    void SettingsPanel.current?.panel.webview.postMessage({ command: 'metadataRedirect', connectionId, text });
  }

  static refreshProvidersCurrent(refreshCards = false): void {
    const open = SettingsPanel.current;
    if (refreshCards) {
      if (open) void open.render(true);
    } else if (open?.activeTab === 'providers') {
      void open.refreshCredentialDisplays();
    }
  }

  /** Policy changes patch only this display; never wipe unrelated settings edits. */
  static refreshManagedPolicyCurrent(): void {
    const open = SettingsPanel.current;
    if (open) void open.panel.webview.postMessage({ command: 'managedPolicyStatus', lines: managedPolicyLines(open.deps.getManagedPolicy?.()) });
  }

  /** A roster/config change should not wipe edits on unrelated tabs. */
  static refreshTeamCurrent(): void {
    if (SettingsPanel.current?.activeTab === 'team') {
      void SettingsPanel.current.render();
    }
  }

  private activeTab: SettingsPanelTab;
  private newWorkDefaults: readonly NewWorkDefaultRow[] = [];
  private offersUnodeDefaults = false;

  private constructor(panel: vscode.WebviewPanel, private deps: SettingsPanelDeps, initialTab: SettingsPanelTab, private focusVoice = false, private focusProvider?: string) {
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
    void this.panel.webview.postMessage({ command: 'selectTab', tab, tabRevision: ++this.tabRevision });
    if (tab === 'providers') void this.refreshCredentialDisplays();
    else if (this.otherTabsDirty) void this.render();
  }

  private providerDisplayName(providerId: string): string {
    return this.deps.displayNameForProviderId?.(providerId) ?? providerId;
  }

  private async dispatchProviderAction(msg: { action?: unknown; cardId?: unknown; clickId?: unknown; revision?: unknown; cliGeneration?: unknown; managedAction?: unknown; managedKey?: unknown; value?: unknown }): Promise<void> {
    const { cardId, clickId } = msg;
    if (typeof cardId !== 'string' || typeof clickId !== 'string' || !/^[\w-]{1,80}$/.test(clickId)) return;
    if (this.providerClicks.has(clickId) || this.pendingProviderClicks.has(clickId)
      || [...this.pendingProviderClicks.values()].includes(cardId)) return;
    this.pendingProviderClicks.set(clickId, cardId);

    let outcome: ProviderActionOutcome;
    try {
      outcome = await this.runProviderAction(msg.action, cardId, msg.revision, msg.cliGeneration, msg.managedAction, msg.managedKey, msg.value, text => {
        if (this.disposed) return;
        try { void Promise.resolve(this.panel.webview.postMessage({ command: 'providerActionProgress', cardId, clickId, text })).catch(() => {}); }
        catch { /* Progress never affects the host action. */ }
      });
    } catch (error) {
      this.logProviderError(error);
      outcome = { kind: 'error', text: msg.action === 'saveNewWorkDefault' ? 'Could not save this setting.' : 'Could not complete this action.' };
    }
    const report = outcome.report ?? (isExternalCliAction(msg.action) && outcome.kind === 'error' ? this.deps.reportProblem : undefined);
    this.pendingProviderClicks.delete(clickId);
    const result: ProviderActionResult = {
      command: 'providerActionResult', cardId, clickId, kind: outcome.kind,
      text: isExternalCliAction(msg.action) || msg.action === 'managedCodexAction' ? outcome.text.replace(/[\r\n]+/g, ' ') : outcome.text,
    };
    this.providerClicks.set(clickId, { result, report });
    if (this.providerClicks.size > PROVIDER_REPLAY_LIMIT) {
      const oldest = this.providerClicks.keys().next().value;
      if (oldest !== undefined) this.providerClicks.delete(oldest);
    }
    let posted = false;
    if (!this.disposed) {
      try { posted = await this.panel.webview.postMessage(result); }
      catch { /* A reloaded document can request the result on ready. */ }
    }
    if (!posted && this.disposed) {
      if (outcome.kind === 'error' && report && this.deps.showProviderFailure) {
        void this.deps.showProviderFailure(outcome.text, report);
      } else if (outcome.kind === 'error') void showResultNotice('error', outcome.text);
      else void showResultNotice('information', outcome.text);
    }
    if (!this.disposed && (outcome.refresh || outcome.kind === 'stale')) {
      try { await this.render(true); }
      catch (error) { this.logProviderError(error); }
    }
  }

  private logProviderError(error: unknown): void {
    try { this.deps.logProviderActionError?.(error); }
    catch { /* Logging can be unavailable during shutdown. */ }
  }

  private async runProviderAction(action: unknown, cardId: string, revision: unknown, cliToken?: unknown,
    managedAction?: unknown, managedKey?: unknown, value?: unknown, progress: (text: string) => void = () => {}): Promise<ProviderActionOutcome> {
    if (cardId === 'add-gateway' && action === 'addCustomGateway' && revision === 0) {
      return this.deps.addCustomGateway?.() ?? PROVIDER_UNAVAILABLE;
    }
    if (action === 'reportProviderProblem') {
      const entry = typeof value === 'string' ? this.providerClicks.get(value) : undefined;
      const report = entry?.report ?? this.deps.reportProblem;
      if ((!entry || cardId !== 'fallback' && entry.result.cardId !== cardId) || entry.result.kind !== 'error' || !report) return PROVIDER_UNAVAILABLE;
      await report();
      return { kind: 'ok', text: 'Opened the problem report.' };
    }
    const section = this.providerSections.find(item => item.key === cardId);
    if (action === 'openSetupGuide' && cardId === 'header' && revision === 0) {
      await vscode.commands.executeCommand('unode.setupGuide');
      return { kind: 'ok', text: 'Opened Setup Guide.' };
    }
    if (action === 'useUnodeDefaults' && cardId === 'defaults-unode') {
      return section && section.version === revision && this.offersUnodeDefaults
        ? this.deps.useUnodeDefaults?.() ?? PROVIDER_UNAVAILABLE : STALE_PROVIDER_ACTION;
    }
    if (action === 'saveNewWorkDefault') {
      const row = this.newWorkDefaults.find(item => cardId === 'default:' + item.id);
      const option = row?.options.find(item => item.value === value && !item.disabled);
      if (!section || !row || !option || section.version !== revision) return STALE_PROVIDER_ACTION;
      if (row.id !== 'agents') return this.deps.saveNewWorkDefault?.(row.id, option.value) ?? PROVIDER_UNAVAILABLE;
      const provider = this.providerForMessage(option.value);
      if (!provider || provider.revision !== option.revision) return STALE_PROVIDER_ACTION;
      if (!this.deps.setDefaultProvider) return PROVIDER_UNAVAILABLE;
      const saved = await this.deps.setDefaultProvider(provider.providerId, {
        connectionId: provider.connectionId ?? provider.providerId, revision: provider.revision,
      });
      if (saved === 'stale') return STALE_PROVIDER_ACTION;
      return { kind: saved === 'no-change' ? 'no-change' : 'ok', refresh: true,
        text: provider.authKind === 'api-key' && !provider.hasApiKey && !this.deps.environmentKeyAvailable?.(provider.providerId)
          ? 'No key yet - add one above.' : 'Saved.' };
    }
    const providerId = cardId.startsWith('provider:') ? cardId.slice('provider:'.length) : undefined;
    const provider = this.isKnownProviderId(providerId) ? this.providerForMessage(providerId) : undefined;
    if (!provider || revision !== (provider.revision ?? 0)) return STALE_PROVIDER_ACTION;

    if (action === 'saveCliUpdateNotices' && (provider.authKind === 'claude-cli' || provider.authKind === 'codex-cli')) {
      if (typeof value !== 'boolean') return PROVIDER_UNAVAILABLE;
      return this.deps.saveCliUpdateNotices?.(value) ?? PROVIDER_UNAVAILABLE;
    }

    if (action === 'cliCheck' && provider.authKind === 'codex-cli') {
      const generation = cliGeneration(cliToken);
      const row = this.deps.cliUpdateRow?.(provider.providerId);
      if (generation === undefined || row?.generation !== generation || row.managedCard?.selection !== 'managed' || row.editing) return STALE_PROVIDER_ACTION;
      return this.deps.cliCheck?.(provider.providerId, generation) ?? PROVIDER_UNAVAILABLE;
    }
    if (action === 'managedCodexAction' && provider.authKind === 'codex-cli') {
      if (!isManagedCodexAction(managedAction) || (managedKey !== undefined &&
          (typeof managedKey !== 'string' || managedKey.length === 0 || managedKey.length > 64))) return PROVIDER_UNAVAILABLE;
      const generation = cliGeneration(cliToken);
      if (generation === undefined) return STALE_PROVIDER_ACTION;
      return this.deps.managedCodexAction?.(managedAction, managedKey, generation, progress) ?? PROVIDER_UNAVAILABLE;
    }
    if (isExternalCliAction(action) && (provider.authKind === 'claude-cli' || provider.authKind === 'codex-cli')) {
      const generation = cliGeneration(cliToken);
      const row = this.deps.cliUpdateRow?.(provider.providerId);
      if (generation === undefined || row?.generation !== generation || row.managed) return STALE_PROVIDER_ACTION;
      if (action === 'signInExternalCli' && !provider.presentation.setup.loginCommand) return PROVIDER_UNAVAILABLE;
      return this.deps.externalCliAction?.(provider.providerId, action, generation) ?? PROVIDER_UNAVAILABLE;
    }
    if (provider.authKind !== 'api-key') return PROVIDER_UNAVAILABLE;
    const custom = (provider.connectionId ?? provider.providerId).startsWith('custom:');
    switch (action) {
      case 'openProviderPrices':
        return this.openProviderLink(provider.presentation.pricingUrl, 'Opened prices.');
      case 'getProviderKey':
        if (provider.hasApiKey) return STALE_PROVIDER_ACTION;
        return provider.providerId === 'unode' && this.deps.getProviderKey
          ? this.deps.getProviderKey(provider)
          : this.openProviderLink(provider.presentation.signupUrl, 'Opened the key page.');
      case 'testConnection':
        if (provider.catalogKind !== 'openai-models') return PROVIDER_UNAVAILABLE;
        if (!provider.hasApiKey) return { kind: 'no-change', text: 'No key set.' };
        return this.deps.testConnection?.(provider) ?? PROVIDER_UNAVAILABLE;
      case 'saveProviderKey':
        return (custom || provider.canManageApiKey) && this.deps.saveProviderKey
          ? this.deps.saveProviderKey(provider) : PROVIDER_UNAVAILABLE;
      case 'removeProviderKey':
        if (!provider.hasApiKey) return { kind: 'no-change', text: 'No key set.' };
        return (custom || provider.canManageApiKey) && this.deps.removeProviderKey
          ? this.deps.removeProviderKey(provider) : PROVIDER_UNAVAILABLE;
      case 'editCustomGateway':
        return custom && this.deps.editCustomGateway ? this.deps.editCustomGateway(provider) : PROVIDER_UNAVAILABLE;
      case 'archiveCustomGateway':
        return custom && this.deps.archiveCustomGateway ? this.deps.archiveCustomGateway(provider) : PROVIDER_UNAVAILABLE;
      default:
        return PROVIDER_UNAVAILABLE;
    }
  }

  private async openProviderLink(url: string | undefined, text: string): Promise<ProviderActionOutcome> {
    if (!url) return PROVIDER_UNAVAILABLE;
    return await vscode.env.openExternal(vscode.Uri.parse(url))
      ? { kind: 'ok', text } : { kind: 'error', text: 'Could not open the page.' };
  }

  private postProviderSections(): void {
    void this.panel.webview.postMessage({
      command: 'providerSections', generation: this.providerRenderGeneration, sections: this.providerSections,
    });
  }

  private async onMessage(msg: {
    command?: unknown;
    action?: unknown;
    cardId?: unknown;
    clickId?: unknown;
    revision?: unknown;
    generation?: unknown;
    pending?: unknown;
    section?: unknown;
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
    version?: unknown;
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
        case 'providerAction':
          await this.dispatchProviderAction(msg);
          return;
        case 'providersReady':
          if (msg.generation !== this.providerRenderGeneration) this.postProviderSections();
          if (Array.isArray(msg.pending)) {
            for (const clickId of new Set(msg.pending)) {
              const result = typeof clickId === 'string' ? this.providerClicks.get(clickId)?.result : undefined;
              if (result) void this.panel.webview.postMessage(result);
            }
          }
          return;
        case 'refreshReplySuggestionChoices':
          if (this.activeTab === 'providers') await this.render(true);
          return;
        case 'credentialDisplayReady':
          if (this.activeTab === 'providers') void this.refreshCredentialDisplays();
          if (this.focusVoice) { this.focusVoice = false; void this.panel.webview.postMessage({ command: 'focusVoiceInput' }); }
          if (this.focusProvider) {
            void this.panel.webview.postMessage({ command: 'focusProvider', providerId: this.focusProvider });
            this.focusProvider = undefined;
          }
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
            else {
              this.credentialGeneration++;
              if (this.otherTabsDirty) await this.render();
            }
          }
          return;
        }
        case 'editPriceCoefficient': {
          const provider = this.providerForMessage(msg.providerId);
          if (!provider || provider.authKind !== 'api-key' || !provider.hasApiKey || !this.deps.editPriceCoefficient
            || msg.revision !== (provider.revision ?? 0)) {
            await this.panel.webview.postMessage({ command: 'priceCoefficientResult', providerId: msg.providerId, text: 'The key or gateway changed before the coefficient could be saved.' });
            return;
          }
          let outcome: ProviderActionOutcome;
          try { outcome = await this.deps.editPriceCoefficient(provider); }
          catch (error) {
            this.logProviderError(error);
            outcome = { kind: 'error', text: 'Could not save the price coefficient.' };
          }
          await this.panel.webview.postMessage({
            command: 'priceCoefficientResult', providerId: provider.providerId,
            text: outcome.kind === 'stale' ? 'The key or gateway changed before the coefficient could be saved.' : outcome.text,
            coefficient: this.deps.getPriceCoefficient?.(provider.connectionId ?? provider.providerId),
          });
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
            const provider = [...this.lastProviders.values()].find(p => p.apiKeySecretName === msg.secretName);
            if (provider) await this.deps.promptAndStoreSecret(msg.secretName, provider.name);
          }
          break;
        case 'getUnodeKey':
          // v0.9.115 (A1a): the host-owned guided steps; the webview names no URL and no secret.
          if (this.providerForMessage('unode') && this.deps.getUnodeKey) {
            await this.deps.getUnodeKey();
          }
          break;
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
        case 'openUnodeKeys': {
          if (this.providerForMessage('unode')) {
            await vscode.env.openExternal(vscode.Uri.parse(UNODE_BUILD_ORIGIN + "/console/token"));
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
          if (this.isKnownProviderId(connectionId) && this.deps.cliUpdateRow?.(connectionId)?.managed) {
            await this.deps.openConnectionSetup?.(connectionId);
          }
          return;
        }
        case 'requestBalance': {
          // 0.9.8: resolve a provider's live balance host-side (key never crosses to the webview) and post
          // back just the typed quota status and numbers. MUST return — re-rendering would wipe in-progress edits (bug class above).
          const providerId = typeof msg.providerId === 'string' ? msg.providerId : '';
          const known = this.isKnownProviderId(providerId);
          const version = this.balanceKeys.get(providerId)?.version;
          if (msg.version !== undefined && msg.version !== version) return;
          const readKey = known ? this.deps.getBalanceKey : undefined;
          const key = await readKey?.(providerId);
          if (msg.version !== undefined && (!key || this.balanceKeys.get(providerId)?.digest !== balanceKeyDigest(key))) return;
          const balance = known && (!readKey || key)
            ? await (key ? this.deps.getProviderBalance?.(providerId, key) : this.deps.getProviderBalance?.(providerId)) : undefined;
          if (readKey && (key !== await readKey(providerId) || version !== this.balanceKeys.get(providerId)?.version)) return;
          if (this.disposed) return;
          void this.panel.webview.postMessage({ command: 'balance', providerId, balance,
            ...(msg.version === undefined ? {} : { version }) });
          return;
        }
        case 'openMcpMarketplace':
          await vscode.commands.executeCommand('unode.openMarketplace', 'mcp');
          return;
        // v0.9.106: the two native links at the top of every tab. Both only open an editor surface; neither writes a
        // setting, and the JSON file is opened by the editor's own command, never rewritten here.
        case 'openTaskTemporaryFolders':
          this.deps.openTaskTemporaryFolders?.();
          return;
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
        case 'reportProblem':
          this.deps.reportProblem?.();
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
        default:
          return;
      }
    } catch (err) {
      showResultNotice('error', `UnodeAi Settings: ${err instanceof Error ? err.message : String(err)}`);
    }
    await this.render(msg.section === 'providers' || (msg.command === 'refresh' && this.activeTab === 'providers'));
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
      <p class="meta">A teammate on another provider may get a brief drawn from your documents.<br>On sends it. Off asks each time.</p>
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
      <p class="meta">Show results that need no choice in a corner notice or an OK dialog.</p>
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

  private providerAutomaticRefreshControl(providerId: 'unode' | 'roam'): string {
    const enabled = this.deps.getProviderAutomaticRefresh?.(providerId);
    if (enabled === undefined) return '';
    return `<label class="hint" style="display:flex;flex-direction:row;align-items:center;gap:6px;margin-top:10px">
      <input type="checkbox" data-provider-automatic-refresh data-provider-id="${escAttr(providerId)}" ${enabled ? 'checked' : ''}>
      ${referenceProviderDisplayName(providerId)} automatic daily price refresh
    </label>`;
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

  private async render(providersOnly = false): Promise<void> {
    if (this.disposed) return;
    this.fullRenderPending ||= !providersOnly;
    const generation = ++this.renderGeneration;
    this.credentialGeneration++;
    const snapshot = await this.deps.bridge.getSnapshot();
    if (this.disposed || generation !== this.renderGeneration) return;
    const agents = this.deps.listAgentTunings?.() ?? [];
    const patch = !this.fullRenderPending && this.providerRenderGeneration > 0;
    let completionVerification: CompletionVerificationSettingsView | undefined;
    if (!patch && this.deps.getCompletionVerification) {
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
    const defaults = await this.deps.getNewWorkDefaults?.(snapshot.providers);
    const balanceKeys = await Promise.all(snapshot.providers.filter(p => p.hasApiKey && p.presentation.balanceAvailable).map(async p => {
      const key = await this.deps.getBalanceKey?.(p.providerId);
      return [p.providerId, key ? balanceKeyDigest(key) : undefined] as const;
    }));
    if (this.disposed || generation !== this.renderGeneration) return;
    this.balanceKeys = new Map(balanceKeys.flatMap(([id, digest]) => {
      if (!digest) return [];
      const previous = this.balanceKeys.get(id);
      return [[id, previous?.digest === digest ? previous : { digest, version: generation }]];
    }));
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
    this.newWorkDefaults = defaults?.rows ?? [];
    this.offersUnodeDefaults = defaults?.canUseUnode === true && !!this.deps.useUnodeDefaults;
    this.providerSections = this.collectProviderSections(snapshot.providers, agents, generation);
    this.providerRenderGeneration = generation;
    this.otherTabsDirty = patch;
    if (patch) this.postProviderSections();
    else {
      this.panel.webview.html = this.html(snapshot.providers, snapshot.mcpServers, agents, this.deps.getSmartMode?.(), completionVerification);
      this.fullRenderPending = false;
    }
    if (this.activeTab === 'providers') void this.refreshCredentialDisplays();
  }

  private providerFeedback(): string {
    return `<p class="meta" data-provider-result role="status"></p>${this.deps.reportProblem
      ? '<button class="link-btn" data-command="reportProviderProblem" data-provider-action data-provider-report data-busy-label="Opening…" hidden>Report a problem</button>' : ''}`;
  }

  private providerSectionHtml(section: ProviderSection): string {
    return `<div data-provider-section="${escAttr(section.key)}" data-provider-version="${section.version}" tabindex="-1">
      <div data-provider-content>${section.html}</div>${this.providerFeedback()}</div>`;
  }

  private collectProviderSections(providers: ProviderStatus[], agents: AgentTuning[], generation: number): ProviderSection[] {
    const inUseProviders = new Set(agents.map(a => a.providerId));
    const sortedProviders = stableProviderSort(providers, p => p.providerId);
    const previous = new Map(this.providerSections.map(section => [section.key, section]));
    const sections = [
      { key: 'header', html: `
    <div class="row" style="justify-content: space-between; align-items: center; margin-bottom: 10px;">
      <a href="#" data-command="openSetupGuide" data-provider-action data-provider-revision="0" data-busy-label="Opening…">Setup guide</a>
      ${this.deps.getCredentialDisplays && sortedProviders.some(p => p.authKind === 'api-key')
        ? '<span class="meta">Matching key masks can hide different keys.</span>' : ''}
    </div>` },
      { key: 'model-services', html: '<h3 title="Services you use with your own key.">Model services (API key)</h3>' },
      ...sortedProviders.filter(p => p.authKind === 'api-key').map(p => this.providerSection(p, inUseProviders)),
      { key: 'add-gateway', html: this.deps.addCustomGateway
        ? this.providerActionButton('addCustomGateway', 'Add custom gateway', 0, 'primary', undefined, 'Add an OpenAI-compatible service by URL and key.') : '' },
      { key: 'coding-agents', html: sortedProviders.some(p => p.authKind === 'claude-cli' || p.authKind === 'codex-cli')
        ? '<h3 title="Claude or Codex programs on this computer.">Command-line tools</h3>' : '' },
      ...sortedProviders.filter(p => p.authKind !== 'api-key').map(p => this.providerSection(p, inUseProviders)),
      ...this.defaultsSections(sortedProviders),
    ];
    return sections.filter(section => section.html).map(section => {
      const old = previous.get(section.key);
      return old?.html === section.html ? old : { ...section, version: generation };
    });
  }

  private defaultsSections(providers: readonly ProviderStatus[]): Array<{ key: string; html: string }> {
    const rows: NewWorkDefaultRow[] = [...this.newWorkDefaults];
    if (this.deps.setDefaultProvider) {
      const selected = this.deps.getDefaultProvider?.() ?? '';
      const options = providers.filter(p => (p.availability ?? 'available') === 'available')
        .map(p => ({ value: p.providerId, label: p.name, revision: p.revision }));
      if (options.length) {
        const keyless = providers.some(p => p.providerId === selected && p.authKind === 'api-key' && !p.hasApiKey)
          && !this.deps.environmentKeyAvailable?.(selected);
        rows.unshift({ id: 'agents', label: 'New agents use', selected,
          options: options.some(p => p.value === selected) ? options : [{ value: selected,
            label: selected ? `${providers.find(p => p.providerId === selected)?.name ?? selected} (unavailable)` : 'Choose a service', disabled: true }, ...options],
          hint: keyless ? 'No key yet - add one above.' : undefined });
      }
    }
    this.newWorkDefaults = rows;
    if (rows.length === 0 && !this.offersUnodeDefaults) return [];
    return [
      { key: 'defaults-heading', html: '<form id="new-work-defaults" aria-labelledby="new-work-heading"><h3 id="new-work-heading">Defaults</h3></form>' },
      ...rows.map(row => {
        const id = row.id === 'voice' ? 'voiceInputSettings' : 'new-work-' + row.id;
        const help = DEFAULT_ROW_HELP[row.id] ?? '';
        const hint = row.hint ?? row.options.find(option => option.value === row.selected)?.help ?? help;
        return { key: 'default:' + row.id, html: `<div class="field default-row">
          <label for="${id}"${help ? ` title="${escAttr(help)}"` : ''}>${esc(row.label)}</label>
          <select id="${id}" form="new-work-defaults" data-command="saveNewWorkDefault" data-provider-action data-saved-value="${escAttr(row.selected)}"
            data-default-help="${escAttr(help)}"${row.hint ? ` data-default-problem="${escAttr(row.hint)}"` : ''}
            title="${escAttr(hint)}" aria-describedby="${id}-hint${row.note ? ' ' + id + '-note' : ''}">
            ${row.options.map(option => `<option value="${escAttr(option.value)}"${option.value === row.selected ? ' selected' : ''}${option.disabled ? ' disabled' : ''}${option.revision === undefined ? '' : ` data-choice-revision="${option.revision}"`}${option.help ? ` data-help="${escAttr(option.help)}"` : ''}${row.id === 'replies' && option.value !== 'off' && option.help ? ` title="${escAttr(option.help)}"` : ''}>${esc(option.label)}</option>`).join('')}
          </select>
          <p class="meta" id="${id}-hint" data-default-hint${hint ? '' : ' hidden'}>${esc(hint)}</p>
          ${row.note ? `<p class="meta" id="${id}-note">${esc(row.note)}</p>` : ''}
          ${row.keySettingsProvider ? `<button type="button" class="btn" data-key-settings-provider="${escAttr(row.keySettingsProvider)}" title="Open this provider to save a key.">Open Settings</button>` : ''}
        </div>` };
      }),
      { key: 'defaults-unode', html: this.offersUnodeDefaults
        ? this.providerActionButton('useUnodeDefaults', 'Use Unode where nothing is chosen', 0, undefined, undefined, 'Fills unset agent/media choices.')
          + '<p class="meta">Fills unset choices for new agents, images and transcription.</p>' : '' },
    ];
  }

  private providerSection(provider: ProviderStatus, inUse: ReadonlySet<string>): { key: string; html: string } {
    return { key: 'provider:' + provider.providerId, html: this.providerCard(provider, inUse.has(provider.providerId)) };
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
    const estimatedCache = view.catalogs.some(catalog => catalog.provider === 'unode' && catalog.estimatedLongContextCache);
    const catalogs = view.catalogs.map((catalog) =>
      `<li>${referenceProviderDisplayName(catalog.provider)} reference: ${catalog.models} models, captured ${esc(catalog.capturedAt.slice(0, 10))}${catalog.provider === 'unode' && estimatedCache ? '*' : ''}${catalog.stale ? ' — <strong>stale</strong>' : ''}</li>`).join('');
    const repo = view.repository;
    const repoLine = repo.state === 'none' ? 'This project has no <code>.unode/budget.json</code> proposal.'
      : repo.state === 'invalid' ? `This project's <code>.unode/budget.json</code> was not used: ${esc(repo.detail ?? 'invalid')}.`
      : repo.state === 'proposed' ? 'This project proposes lower reminder targets. They have no effect until you accept this exact version.'
      : repo.state === 'accepted' ? 'You accepted this project\'s proposal; it lowers only reminders you enabled.'
      : 'You chose to ignore this project\'s proposals.';
    return /* html */`
    <div class="card">
      <div class="name">Spend reminders</div>
      <p class="meta">At 80% you get a quiet note. At 100%, 150%, 200% and higher whole multiples, you decide whether to stop.<br>Leave a field blank to turn off its reminder.</p>
      ${view.diagnostics.map((line) => `<p class="meta spend-diag">${esc(line)}</p>`).join('')}
      <div class="spend-grid">
        <div class="name">Per request</div>
        <div class="row"><input id="spend-request-tokens" type="number" min="1" step="1" placeholder="tokens" value="${escAttr(num(t.request?.tokens))}">
          <input id="spend-request-usd" type="text" placeholder="USD, e.g. 5.00" value="${escAttr(text(t.request?.usd))}"></div>
        <div class="name">Project total</div>
        <div class="row"><input id="spend-project-tokens" type="number" min="1" step="1" placeholder="tokens" value="${escAttr(num(t.project?.tokens))}">
          <input id="spend-project-usd" type="text" placeholder="USD, e.g. 50" value="${escAttr(text(t.project?.usd))}">
          <select id="spend-project-period"><option value="day"${t.project?.period !== 'month' ? ' selected' : ''}>per day</option><option value="month"${t.project?.period === 'month' ? ' selected' : ''}>per month</option></select>
          <input id="spend-project-zone" type="text" title="Your time zone, e.g. America/Vancouver." value="${escAttr(t.project?.timeZone ?? view.suggestedTimeZone)}"></div>
        <div class="name" title="Per-agent share for spend reminders.">Agent shares (inside the project total)</div>
        ${agentRows}
      </div>
      <div class="actions" style="margin-top:10px"><button class="btn primary" id="spend-save">Save targets</button> <span class="meta" id="spend-save-status"></span></div>
    </div>
    <div class="card">
      <div class="name" title="Used only when the real price is unknown.">Reference price for dollar reminders</div>
      <p class="meta">Dollar reminders use billed amounts or your account price when known.<br>A reference price is used only when neither is known.</p>
      ${mode('unselected', 'Not chosen', 'the dated Unode estimate is shown but never used for a dollar reminder')}
      ${mode('unode', 'Use Unode prices', 'dollar reminders may use the dated Unode reference')}
      ${mode('roam', `Use ${ROAM_DISPLAY_NAME} prices`, `dollar reminders may use the dated ${ROAM_DISPLAY_NAME} reference`)}
      ${mode('token-only', 'Count tokens only', 'reference dollars are shown, never used for a reminder')}
      <ul class="meta">${catalogs}</ul>
      ${estimatedCache ? `<p class="meta">${LONG_CONTEXT_CACHE_NOTE}</p>` : ''}
      <div class="actions"><button class="btn" data-spend-action="updateUnode">Update Unode reference prices</button>
        <button class="btn" data-spend-action="updateRoam">Update ${ROAM_DISPLAY_NAME} reference prices</button></div>
      ${view.priceSources.length ? `<ul class="meta">${view.priceSources.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` : ''}
      ${view.dollarCoverage.length ? `<div class="name" style="margin-top:8px">What a dollar target covers now</div><ul class="meta">${view.dollarCoverage.map((row) => `<li>${esc(row.agentName)} (${esc(row.connectionName)}): ${esc(row.detail)}</li>`).join('')}</ul>` : ''}
    </div>
    <div class="card">
      <div class="name">Automatic price refresh</div>
      ${this.providerAutomaticRefreshControl('unode')}
      ${this.providerAutomaticRefreshControl('roam')}
      <p class="meta">Daily refresh uses existing metadata consent.</p>
    </div>
    ${this.priceCoefficientSection()}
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
    const sortedSmart = smart
      ? { ...smart, providerIds: stableProviderSort(smart.providerIds, (id) => id) }
      : undefined;
    const accountSection = this.accountSection(providers.find((provider) => provider.providerId === 'unode'));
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
    const managedLines = managedPolicyLines(this.deps.getManagedPolicy?.());
    const teamSection = `<div class="section${isActive('team')}" id="team">
          <p class="meta">Settings for the current workspace team. Team-file values are configuration, not command authorization.</p>
          <div class="card" id="permissions">
            <div class="name">Permissions</div>
            <p class="meta">Open a permission to review or change it in VS Code User Settings. These choices apply to all profiles. Opening a control does not change its value.</p>
            <p class="meta" id="managedPolicyHelp"${managedLines.length ? '' : ' hidden'}>User Settings edits change your saved preferences only; the organization limit remains in effect.</p>
            <p class="meta" id="managedPolicyStatus" role="status"${managedLines.length ? '' : ' hidden'}>${esc(managedLines.join(' '))}</p>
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
    .provider-key-set { color: var(--vscode-terminal-ansiBrightGreen, #4ade80); font-weight: 600; }
    .vscode-light .provider-key-set, .vscode-high-contrast-light .provider-key-set {
      color: var(--vscode-terminal-ansiGreen, #166534);
    }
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
    .balance.low { color: #ffc107; }
    .pill.inuse { background: #2ea04322; color: #2ea043; }
    .card.inuse { border-left: 3px solid #2ea043; }
    .card.coming-soon { opacity: 0.62; border-style: dashed; }
    .btn { font-size: 12px; padding: 4px 12px; border-radius: 4px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); cursor: pointer; }
    .btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .btn[aria-pressed="true"] {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: var(--vscode-contrastActiveBorder, var(--vscode-button-border, var(--vscode-panel-border)));
    }
    .btn[aria-pressed="true"]:hover { background: var(--vscode-button-hoverBackground, var(--vscode-button-background)); }
    .btn.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; }
    .btn.danger { background: var(--vscode-errorForeground); color: var(--vscode-button-foreground, #ffffff); border: none; font-weight: 600; }
    .btn.danger:hover { background: var(--vscode-errorForeground); opacity: 0.85; }
    .actions { display: flex; gap: 6px; }
    .signup-banner { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; background: var(--vscode-textBlockQuote-background, #7c4dff14); border: 1px solid #7c4dff66; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
    .signup-banner .actions { flex-shrink: 0; flex-wrap: wrap; }
    .empty { color: var(--vscode-descriptionForeground); padding: 12px 0; }
    .approval { color: #ffc107; }
    [data-provider-result]:empty { margin: 0; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 16px; margin-top: 12px; }
    .field { display: flex; flex-direction: column; gap: 3px; }
    .field label { font-size: 12px; color: var(--vscode-descriptionForeground); display: flex; align-items: center; gap: 4px; }
    .field input, .field select, .field textarea { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; padding: 4px 6px; font-size: 12px; }
    /* Dropdowns use the dropdown theme tokens so the option popup stays legible in dark themes (Cursor). */
    .field select { background: var(--vscode-dropdown-background, var(--vscode-input-background)); color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground)); }
    select option { background: var(--vscode-dropdown-background, var(--vscode-input-background)); color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground)); }
    .default-row { max-width: 460px; margin-bottom: 8px; }
    .default-row select { max-width: 100%; }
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
        <button class="link-btn" data-command="openNativeSettings" title="Open VS Code Settings for UnodeAi.">All settings</button>
        <button class="link-btn" data-command="openTaskTemporaryFolders">Temporary folders</button>
        <button class="link-btn" data-command="openSettingsJson" title="Open your User Settings JSON.">Open settings file (JSON)</button>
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
    <div id="providers-fallback" tabindex="-1">${this.providerFeedback()}</div>
    ${this.providerSections.map(section => this.providerSectionHtml(section)).join('')}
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
    ${this.deps.reportProblem ? '<div class="card"><button class="btn" data-command="reportProblem">Report a problem</button></div>' : ''}
    ${this.documentsImagesCard()}
    ${this.signatureCard()}
    ${this.crossProviderDispatchCard()}
    ${this.resultNoticeCard()}
    ${this.globalPricingSourcesAutomaticRefreshCard()}
    <div class="card">
      <div class="name">Single-value settings</div>
      <p class="meta">Use VS Code Settings for concurrency, security, logging and provider defaults.<br>Choose All settings or Open settings file (JSON).</p>
    </div>
    <div class="card">
      <div class="name">Reset workspace</div>
      <p class="meta">Deletes .unode/team.json and clears this workspace’s team, chats, logs, workflows, approved MCP servers and unsent first goal.<br>The window then reloads.</p>
      <div style="margin-top:10px"><button class="btn danger" data-command="resetWorkspace">Reset workspace state…</button></div>
    </div>
  </div>

  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    function focusProviderCard(providerId) {
      const card = Array.from(document.querySelectorAll('[data-provider-section]'))
        .find(node => node.dataset.providerSection === 'provider:' + providerId);
      if (card) { card.focus(); card.scrollIntoView({ block: 'nearest' }); }
    }
    document.addEventListener('click', event => {
      const providerId = event.target.closest?.('[data-key-settings-provider]')?.dataset.keySettingsProvider;
      if (providerId) focusProviderCard(providerId);
    });
    const settingsTabs = new Set(['providers', 'account', 'tuning', 'smart', 'team', 'mcp', 'spend', 'more']);
    const savedProviders = vscode.getState()?.providers;
    const pendingProviderActions = new Map(savedProviders?.pending ?? []);
    const providerResults = new Map(savedProviders?.results ?? []);
    let providerGeneration = ${this.providerRenderGeneration};
    let settingsTab = ${JSON.stringify(this.activeTab)};
    let tabRevision = ${this.tabRevision};
    const sectionSelector = '#providers > [data-provider-section]';
    const focusSelector = 'button, a[href], input, select, textarea, summary, [tabindex]';
    const providerSections = () => Array.from(document.querySelectorAll(sectionSelector));
    const sectionFor = key => providerSections().find(section => section.dataset.providerSection === key);
    const focusKey = el => JSON.stringify([
      el.tagName, el.id, el.getAttribute('name'), el.getAttribute('value'),
      el.tagName === 'SUMMARY' ? el.textContent : '',
      el.getAttribute('name') === 'codex-program' ? [] : Object.entries(el.dataset).filter(([key]) => !['cliGeneration', 'providerRevision', 'providerIdleLabel', 'savedValue'].includes(key)),
    ]);
    const detailKey = (el, index) => el.id || el.querySelector('summary')?.textContent || String(index);
    function captureSettingsView() {
      const sections = providerSections();
      const anchor = settingsTab === 'providers' && sections.find(section => section.getBoundingClientRect().bottom > 0);
      const active = document.activeElement;
      const focusedSection = active?.closest('#providers > [data-provider-section], #providers-fallback');
      return {
        tab: settingsTab, y: window.scrollY,
        anchor: anchor && { key: anchor.dataset.providerSection, top: anchor.getBoundingClientRect().top },
        focus: focusedSection && {
          key: focusedSection.dataset.providerSection, control: active === focusedSection ? undefined : focusKey(active),
        },
        details: sections.map(section => [section.dataset.providerSection,
          Array.from(section.querySelectorAll('details')).map((el, index) => el.open ? detailKey(el, index) : null).filter(Boolean)]),
      };
    }
    function restoreSettingsView(view) {
      const details = new Map(view.details);
      for (const section of providerSections()) {
        const open = details.get(section.dataset.providerSection);
        if (!open) continue;
        section.querySelectorAll('details').forEach((el, index) => { el.open = open.includes(detailKey(el, index)); });
      }
      if (view.tab !== settingsTab) return;
      if (view.focus) {
        const section = sectionFor(view.focus.key) ?? document.getElementById('providers-fallback');
        const control = view.focus.control && Array.from(section.querySelectorAll(focusSelector))
          .find(el => !el.disabled && !el.hidden && focusKey(el) === view.focus.control);
        const target = control || section;
        if (target !== document.activeElement) target.focus({ preventScroll: true });
      }
      const anchor = view.anchor && sectionFor(view.anchor.key);
      const y = anchor ? window.scrollY + anchor.getBoundingClientRect().top - view.anchor.top : view.y;
      if (typeof y === 'number' && y !== window.scrollY) window.scrollTo(0, y);
    }
    function persistSettingsView() {
      vscode.setState({ providers: {
        view: captureSettingsView(), tabRevision, pending: [...pendingProviderActions], results: [...providerResults],
      } });
    }
    function setProviderBusy(section, action, busy, managedAction, managedKey) {
      const button = Array.from(section?.querySelectorAll('[data-provider-action]') ?? [])
        .find(el => el.dataset.command === action && el.dataset.managedAction === managedAction && el.dataset.managedKey === managedKey);
      if (!button) return;
      if (busy && !button.disabled && button.dataset.providerIdleLabel === undefined) {
        const focused = document.activeElement === button;
        button.dataset.providerIdleLabel = button.textContent;
        button.disabled = true;
        if (button.tagName === 'BUTTON' || button.tagName === 'A') button.textContent = button.dataset.busyLabel || 'Saving…';
        if (button.tagName === 'A') button.setAttribute('aria-disabled', 'true');
        if (focused) section.focus({ preventScroll: true });
      } else if (!busy && button.dataset.providerIdleLabel !== undefined) {
        if (button.tagName === 'BUTTON' || button.tagName === 'A') button.textContent = button.dataset.providerIdleLabel;
        delete button.dataset.providerIdleLabel;
        button.disabled = false;
        if (button.tagName === 'A') button.removeAttribute('aria-disabled');
        if (document.activeElement === section) button.focus({ preventScroll: true });
      }
    }
    function paintProviderResults() {
      const sections = providerSections();
      const fallback = document.getElementById('providers-fallback');
      const missing = [...providerResults.values()].reverse().find(result => !sectionFor(result.cardId));
      for (const section of [...sections, fallback]) {
        const result = section === fallback ? missing : providerResults.get(section.dataset.providerSection);
        const line = section?.querySelector('[data-provider-result]');
        const pending = pendingProviderActions.get(section === fallback ? 'fallback' : section.dataset.providerSection);
        const text = pending ? pending.progress ?? pending.busyLabel ?? 'Saving…' : result?.text ?? '';
        if (line && line.textContent !== text) line.textContent = text;
        const hint = section?.querySelector('[data-default-hint]');
        if (hint) {
          const select = section.querySelector('select[data-default-help]');
          const description = select.dataset.defaultProblem ?? select.selectedOptions[0]?.dataset.help ?? select.dataset.defaultHelp;
          select.title = description;
          if (hint.textContent !== description) hint.textContent = description;
          hint.hidden = !description || description === text;
        }
        const report = section?.querySelector('[data-provider-report]');
        if (report) {
          report.hidden = !!pending?.managedAction || result?.kind !== 'error';
          report.dataset.clickId = result?.clickId || '';
        }
      }
    }
    function startProviderAction(button, value) {
      const card = button.closest(sectionSelector) || button.closest('#providers-fallback');
      if (!card) return;
      const cardId = card.dataset.providerSection || 'fallback';
      if (button.disabled || pendingProviderActions.has(cardId)) return;
      const action = button.dataset.command;
      const clickId = window.crypto.randomUUID();
      const { managedAction, managedKey } = button.dataset;
      const focus = button.tagName === 'INPUT' && button === document.activeElement ? focusKey(button) : undefined;
      pendingProviderActions.set(cardId, { action, clickId, managedAction, managedKey, focus,
        busyLabel: managedAction && managedAction !== 'update-now' ? 'Working…' : button.dataset.busyLabel });
      setProviderBusy(card, action, true, managedAction, managedKey);
      paintProviderResults();
      persistSettingsView();
      vscode.postMessage({ command: 'providerAction', action, cardId, clickId, revision: Number(action === 'saveNewWorkDefault' || action === 'useUnodeDefaults' ? card.dataset.providerVersion : button.dataset.providerRevision),
        ...(value === undefined ? {} : { value }),
        ...(button.dataset.cliGeneration === undefined ? {} : { cliGeneration: button.dataset.cliGeneration }),
        ...(managedAction ? { managedAction, managedKey } : {}) });
    }
    function finishProviderAction(result) {
      const pending = pendingProviderActions.get(result.cardId);
      if (!pending || pending.clickId !== result.clickId) return;
      pendingProviderActions.delete(result.cardId);
      providerResults.delete(result.cardId);
      providerResults.set(result.cardId, result);
      const section = result.cardId === 'fallback' ? document.getElementById('providers-fallback') : sectionFor(result.cardId);
      setProviderBusy(section, pending.action, false, pending.managedAction, pending.managedKey);
      if (pending.focus && section && document.activeElement === section) {
        Array.from(section.querySelectorAll('input')).find(el => !el.disabled && focusKey(el) === pending.focus)?.focus({ preventScroll: true });
      }
      paintProviderResults();
      persistSettingsView();
    }
    function patchProviderSections(msg) {
      if (msg.generation <= providerGeneration) return;
      const view = captureSettingsView();
      const parent = document.getElementById('providers');
      const old = new Map(providerSections().map(el => [el.dataset.providerSection, el]));
      const current = new Set(msg.sections.map(section => section.key));
      for (const [key, el] of old) if (!current.has(key)) el.remove();
      let cursor = document.getElementById('providers-fallback').nextElementSibling;
      const changed = [];
      for (const section of msg.sections) {
        let el = old.get(section.key);
        if (!el) {
          el = document.createElement('div');
          el.dataset.providerSection = section.key;
          el.tabIndex = -1;
          el.innerHTML = '<div data-provider-content></div>' + ${JSON.stringify(this.providerFeedback())};
        }
        if (el.dataset.providerVersion !== String(section.version)) {
          const content = el.querySelector('[data-provider-content]');
          const previousBalance = content.querySelector('[data-balance]');
          content.innerHTML = section.html;
          const nextBalance = content.querySelector('[data-balance]');
          if (previousBalance && nextBalance && previousBalance.dataset.balanceVersion === nextBalance.dataset.balanceVersion) {
            nextBalance.replaceWith(previousBalance);
          } else {
            if (section.key === 'provider:unode') renderAccountBalance('unode', undefined);
            if (nextBalance) changed.push(el);
          }
          el.dataset.providerVersion = String(section.version);
          const pending = pendingProviderActions.get(section.key);
          if (pending) setProviderBusy(el, pending.action, true, pending.managedAction, pending.managedKey);
        }
        if (el !== cursor) parent.insertBefore(el, cursor);
        cursor = el.nextElementSibling;
      }
      providerGeneration = msg.generation;
      paintProviderResults();
      restoreSettingsView(view);
      persistSettingsView();
      if (settingsTab === 'providers') changed.forEach(requestBalances);
    }
    window.addEventListener('scroll', persistSettingsView);
    document.addEventListener('focusin', (event) => {
      persistSettingsView();
      if (event.target?.id === 'new-work-replies') vscode.postMessage({ command: 'refreshReplySuggestionChoices' });
    });
    document.addEventListener('toggle', event => {
      if (event.target.closest(sectionSelector)) persistSettingsView();
    }, true);
    document.addEventListener('click', (event) => {
      const button = event.target.closest('[data-spend-action]');
      if (button) vscode.postMessage({ command: 'spendAction', value: button.dataset.spendAction, section: button.closest('#providers') ? 'providers' : undefined });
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
    function requestBalances(root = document) {
      root.querySelectorAll('[data-balance]').forEach(function (el) {
        const version = el.dataset.balanceVersion;
        vscode.postMessage({ command: 'requestBalance', providerId: el.getAttribute('data-provider'),
          ...(version ? { version: Number(version) } : {}) });
      });
    }
    function activateTab(tab, remember = true) {
      if (!settingsTabs.has(tab)) return;
      settingsTab = tab;
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
      document.querySelectorAll('.section').forEach((x) => x.classList.toggle('active', x.id === tab));
      if (remember) {
        if (tab === 'providers') requestBalances();
        persistSettingsView();
      }
    }
    document.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-command]') || event.target.closest('a[data-provider-action]') || event.target.closest('input[data-managed-action]');
      if (!button) return;
      if (button.dataset.providerAction !== undefined) {
        if (button.tagName === 'A' || button.tagName === 'INPUT') event.preventDefault();
        startProviderAction(button, button.dataset.providerReport === undefined ? undefined : button.dataset.clickId);
        return;
      }
      if (button.dataset.command === 'editPriceCoefficient') {
        if (button.disabled) return;
        button.disabled = true;
        button.textContent = 'Editing…';
        vscode.postMessage({ command: 'editPriceCoefficient', providerId: button.dataset.providerId,
          revision: Number(button.dataset.providerRevision) });
        return;
      }
      const section = event.target.closest('#providers') ? 'providers' : undefined;
      vscode.postMessage({ command: button.dataset.command, secretName: button.dataset.secretName, linkKey: button.dataset.linkKey, providerId: button.dataset.providerId, managedAction: button.dataset.managedAction, managedKey: button.dataset.managedKey, cliGeneration: button.dataset.cliGeneration, rendererPreference: button.dataset.rendererPreference, permissionSetting: button.dataset.permissionSetting, value: button.dataset.value, ...(section ? { section } : {}) });
    });
    document.addEventListener('change', (event) => {
      const checkbox = event.target.closest('input[data-command="saveCliUpdateNotices"]');
      if (checkbox) {
        const value = checkbox.checked;
        checkbox.checked = !value;
        startProviderAction(checkbox, value);
        return;
      }
      const select = event.target.closest('select[data-provider-action]');
      if (!select) return;
      const value = select.value;
      // Keep showing the saved choice until the host returns the updated row.
      select.value = select.dataset.savedValue;
      startProviderAction(select, value);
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
    const smartProviders = ${JSON.stringify((sortedSmart?.providerIds ?? []).map((id) => ({ id, name: this.providerDisplayName(id), baseUrl: providers.find((p) => p.providerId === id)?.baseUrl ?? '' }))).replace(/</g, '\\u003c')};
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
    // Both surfaces use the same status and warning rules; only current finite values can warn.
    const formatBalanceInstant = ${formatLocalInstant.toString()};
    function accountBalanceText(balance) {
      return 'Account balance: $' + balance.accountUsd.toFixed(2)
        + ' · Key remaining: ' + (balance.keyRemainingUsd === null ? 'Unlimited' : '$' + balance.keyRemainingUsd.toFixed(2))
        + ' · Usable balance: $' + balance.usableUsd.toFixed(2)
        + ' · Key ' + (balance.expired ? 'expired: ' : 'expires: ') + (balance.expiresAt === 0 ? 'Never' : formatBalanceInstant(new Date(balance.expiresAt).toISOString()));
    }
    function quotaPresentation(balance) {
      if (balance.status === 'account') {
        const low = !balance.expired && balance.thresholdUsd > 0 && balance.usableUsd < balance.thresholdUsd;
        return { text: accountBalanceText(balance) + (low ? ' · Low usable balance' : ''), low };
      }
      if (balance.status === 'rejected' && balance.guidance) return { text: balance.guidance, low: false };
      if (balance.status === 'unavailable' && (balance.temporary || balance.modern || balance.lastKnown?.status === 'account')) {
        const previous = balance.lastKnown;
        let text = balance.temporary ? 'Balance temporarily unavailable. Try again later.' : 'Balance unavailable.';
        if (previous?.status === 'account') text += ' · Last-known: ' + accountBalanceText(previous) + ' (observed ' + new Date(previous.observedAt).toISOString() + ')';
        else if (previous) text += ' · Last-known: ' + (previous.status === 'unlimited' ? 'Unlimited' : '$' + previous.remainingUsd.toFixed(2)) + ' (observed ' + new Date(previous.observedAt).toISOString() + ')';
        return { text, low: false };
      }
      const keyQuota = balance.quotaKind === 'key';
      const label = keyQuota ? 'Key quota' : 'Remaining quota';
      let text;
      let low = false;
      if (balance.status === 'rejected') {
        text = 'Key invalid, expired or exhausted - check your key';
      } else if (balance.status === 'unlimited') {
        text = label + ': Unlimited';
      } else if (balance.status === 'finite') {
        text = label + ': $' + balance.remainingUsd.toFixed(2);
        low = typeof balance.thresholdUsd === 'number' && balance.thresholdUsd > 0 && balance.remainingUsd < balance.thresholdUsd;
        if (low) text += ' · ' + (keyQuota ? 'Low key quota' : 'Low remaining quota');
      } else {
        text = label + ' unavailable';
        if (balance.lastKnown) {
          const previous = balance.lastKnown;
          const value = previous.status === 'unlimited' ? 'Unlimited' : '$' + previous.remainingUsd.toFixed(2);
          text += ' · Last-known: ' + value + ' (observed ' + new Date(previous.observedAt).toISOString() + ')';
        }
      }
      if (keyQuota) text += ' · Account balance not available here; API use also requires account funds.';
      return { text, low };
    }
    function applyQuota(el, balance) {
      const presentation = quotaPresentation(balance);
      el.hidden = false;
      el.className = presentation.low ? 'balance low' : 'balance';
      el.textContent = presentation.text;
    }
    function renderBalance(providerId, balance, version) {
      const el = document.querySelector('[data-balance][data-provider="' + providerId + '"]');
      if (version !== undefined && el?.dataset.balanceVersion !== String(version)) return;
      renderAccountBalance(providerId, balance);
      if (!el) return;
      if (!balance) { el.hidden = true; return; }
      applyQuota(el, balance);
    }
    function renderAccountBalance(providerId, balance) {
      if (providerId !== 'unode') return;
      const el = document.querySelector('[data-account-balance]');
      if (!el) return;
      if (!balance) {
        el.className = 'balance';
        el.textContent = 'Quota unavailable - no approved metadata response was available from Unode.';
        return;
      }
      applyQuota(el, balance);
    }
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg?.command === 'providerSections') patchProviderSections(msg);
      if (msg?.command === 'providerActionResult') finishProviderAction(msg);
      if (msg?.command === 'providerActionProgress') {
        const pending = pendingProviderActions.get(msg.cardId);
        if (pending?.managedAction && pending.clickId === msg.clickId) {
          pending.progress = msg.text;
          paintProviderResults();
          persistSettingsView();
        }
      }
      if (msg && msg.command === 'focusVoiceInput') document.getElementById('voiceInputSettings')?.focus();
      if (msg && msg.command === 'focusProvider') focusProviderCard(msg.providerId);
      if (msg?.command === 'selectTab' && msg.tabRevision >= tabRevision) {
        tabRevision = msg.tabRevision;
        activateTab(msg.tab);
      }
      if (msg && msg.command === 'managedPolicyStatus' && Array.isArray(msg.lines)) {
        const status = document.getElementById('managedPolicyStatus');
        const help = document.getElementById('managedPolicyHelp');
        if (status) { status.textContent = msg.lines.join(' '); status.hidden = !status.textContent; }
        if (help) help.hidden = msg.lines.length === 0;
      }
      if (msg && msg.command === 'models' && typeof msg.providerId === 'string') populateModelList(msg.providerId, msg.models);
      if (msg && msg.command === 'credentialDisplays') {
        const label = d => d.kind === 'masked' ? d.label : d.kind === 'not-configured' ? 'Not configured'
          : d.kind === 'cli-managed-sign-in' ? 'CLI-managed sign-in' : 'Credential identity unavailable';
        for (const provider of msg.providers) {
          const status = Array.from(document.querySelectorAll('[data-provider-key-status]'))
            .find(el => el.dataset.providerKeyStatus === provider.providerId);
          if (status && provider.keyStatus !== undefined) status.textContent = provider.keyStatus;
          const slot = Array.from(document.querySelectorAll('[data-credential-display]'))
            .find(el => el.dataset.credentialDisplay === provider.providerId);
          if (!slot) continue;
          slot.replaceChildren();
          for (const row of provider.rows) {
            const line = document.createElement('p');
            line.textContent = (row.agentName ? row.agentName + ' · ' : '')
              + (row.active ? 'Active now: ' + label(row.active.credential) + ' · ' : '')
              + 'Next message: ' + label(row.nextStart);
            slot.appendChild(line);
          }
        }
      }
      if (msg && msg.command === 'metadataRedirect') {
        for (const slot of document.querySelectorAll('[data-metadata-redirect]')) {
          if (slot.getAttribute('data-metadata-redirect') === msg.connectionId) slot.textContent = msg.text || '';
        }
      }
      if (msg && msg.command === 'balance' && typeof msg.providerId === 'string') renderBalance(msg.providerId, msg.balance, msg.version);
      if (msg?.command === 'priceCoefficientResult') {
        const row = Array.from(document.querySelectorAll('[data-price-coefficient]'))
          .find(el => el.dataset.priceCoefficient === msg.providerId);
        if (row) {
          const edit = row.querySelector('button');
          edit.disabled = false;
          edit.textContent = 'Edit…';
          row.querySelector('[data-coefficient-result]').textContent = msg.text;
          if ('coefficient' in msg) row.querySelector('[data-coefficient-value]').textContent =
            msg.coefficient === undefined || msg.coefficient === 1 ? '1 (list price)' : String(msg.coefficient);
        }
      }
    });
    // Opening the Account tab is local-only. Provider balances are requested only when the Providers tab
    // is active or when the user explicitly clicks "Check balance" in the Account tab.
    for (const [key, pending] of pendingProviderActions) setProviderBusy(sectionFor(key), pending.action, true, pending.managedAction, pending.managedKey);
    if (providerResults.size || pendingProviderActions.size) paintProviderResults();
    if (savedProviders?.view) {
      const savedTab = savedProviders.view.tab;
      if (savedProviders.tabRevision === tabRevision && savedTab !== settingsTab && settingsTabs.has(savedTab)) {
        activateTab(savedTab, false);
        vscode.postMessage({ command: 'selectSettingsTab', value: savedTab });
      }
      restoreSettingsView(savedProviders.view);
    }
    vscode.postMessage({ command: 'providersReady', generation: providerGeneration, pending: Array.from(pendingProviderActions.values(), value => value.clickId) });
    if (document.querySelector('.tab.active')?.dataset.tab === 'providers') {
      requestBalances();
      vscode.postMessage({ command: 'credentialDisplayReady' });
    }
  </script>
</body>
</html>`;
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
    const getKeyAction = unode.canManageApiKey && this.deps.getUnodeKey
      ? '<button class="btn primary" data-command="getUnodeKey">Get a Unode key</button>'
      : '';
    const keyAction = unode.canManageApiKey && unode.apiKeySecretName
      ? `<button class="btn${getKeyAction ? '' : ' primary'}" data-command="setKey" data-secret-name="${escAttr(unode.apiKeySecretName)}">Connect an API key</button>`
      : '';

    if (!unode.hasApiKey) {
      const environmentKey = this.deps.environmentKeyAvailable?.(unode.providerId);
      return /* html */`
        <div class="card" data-account-state="${environmentKey ? 'environment-key' : 'no-key'}">
          <div class="name">${environmentKey ? 'Unode API key found in your environment' : 'No Unode API key saved'}</div>
          <p class="meta">${environmentKey ? 'Balance checks here use a key saved in secure storage.'
            : 'Choose Get a Unode key to sign up and create a key. API use needs account funds.<br>Already have a key? Choose Connect an API key.'}</p>
          <div class="actions" style="margin-top:10px">${environmentKey ? '' : getKeyAction}${keyAction}${accountActions}</div>
        </div>`;
    }

    return /* html */`
      <div class="card" data-account-state="api-key">
        <div class="row"><span class="name">Connected via API key</span><span class="pill set">Key configured</span></div>
        <p class="meta">Connected with an API key.</p>
        <div class="balance" data-account-balance>Quota has not been checked in this view.</div>
        <div class="meta" data-metadata-redirect="unode">${esc(this.deps.getMetadataRedirect?.('unode') ?? '')}</div>
        <div class="actions" style="margin-top:10px">
          <button class="btn" data-command="requestBalance" data-provider-id="unode">Check balance</button>
          <button class="btn" data-command="openUnodeKeys">Manage keys</button>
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
        let keyStatus: string | undefined;
        if (!p.hasApiKey && !this.deps.environmentKeyAvailable?.(p.providerId)) {
          const members = rows.filter(row => row.agentName && row.nextStart.kind === 'masked');
          keyStatus = rows.some(row => row.nextStart.kind === 'identity-unavailable') ? 'Could not check keys.'
            : members.length === 1 ? `Set for ${members[0].agentName} only.`
            : members.length > 1 ? 'Set for some team members only.'
            : 'Key: not set';
        }
        return { providerId: p.providerId, rows, keyStatus };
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
    // Show which provider the new-agent default currently uses.
    const isDefault = availability === 'available' && this.deps.getDefaultProvider?.() === p.providerId;
    const defaultPill = isDefault ? '<span class="pill set">★ Default for new agents</span>' : '';
    const redirectSlot = `<div class="meta" data-metadata-redirect="${escAttr(p.connectionId ?? p.providerId)}">${esc(this.deps.getMetadataRedirect?.(p.connectionId ?? p.providerId) ?? '')}</div>`;
    const isCustomGateway = (p.connectionId ?? p.providerId).startsWith('custom:');
    const providerId = escAttr(p.providerId);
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
      const row = this.deps.cliUpdateRow?.(p.providerId);
      const install = setup.installCommand && !row?.program && !row?.managed ? ` Install it with <code>${esc(setup.installCommand)}</code>, then run <code>${esc(setup.loginCommand ?? '')}</code>.` : '';
      const requiredSetting = setup.requiredSetting && !row?.program && !row?.managed ? ` Set <code>${esc(setup.requiredSetting)}</code> to the exact executable.` : '';
      const meta = /* html */`<p class="meta"><strong>Runtime:</strong> ${esc(p.presentation.runtimeLabel)}. <strong>Billing:</strong> ${esc(p.presentation.billingLabel)}. <strong>Egress:</strong> ${esc(p.presentation.privacySummary ?? '')} CLI-managed sign-in. No API key is stored here.${install}${requiredSetting}</p>`;
      const managed = managedCodexBlock(p.authKind === 'codex-cli' ? row?.managedCard ?? this.deps.managedCodexCard?.() : undefined,
        p.revision ?? 0, row?.generation, row?.editing);
      const title = `<div class="row"><span class="name">${esc(p.name)}</span><span>${inUsePill}${defaultPill}<span class="pill info">CLI auth</span></span></div>`;
      const updateNotices = this.deps.saveCliUpdateNotices
        ? `<label title="Looks up the latest version at most once a day, when an agent starts. Nothing is installed until you choose Update."><input type="checkbox" data-command="saveCliUpdateNotices" data-provider-action data-provider-revision="${p.revision ?? 0}" ${this.deps.cliUpdateNoticesEnabled?.() !== false ? 'checked' : ''}> Tell me about updates</label>`
        : '';
      if (row?.managed) {
        const check = this.deps.cliCheck && row.managedCard?.selection === 'managed' && !row.editing
          ? this.providerActionButton('cliCheck', 'Check latest version', p.revision ?? 0, '', 'Checking…', undefined, row.generation) : '';
        return `<div class="${cardCls}">${title}${managed.main}${updateNotices}
          <details><summary>Details</summary>${meta}${cliUpdateRowLines(row)}${check}${managed.details}</details></div>`;
      }
      const button = (action: ExternalCliAction, label: string, busy: string, title?: string) => row && this.deps.externalCliAction
        ? this.providerActionButton(action, label, p.revision ?? 0, '', busy, title, row.generation) : '';
      const updateAvailable = row?.state === 'available' && !row.checkProblem;
      const update = row?.canUpdate && (updateAvailable || row.state !== 'current' || row.checkProblem)
        ? button('updateExternalCli', updateAvailable ? 'Update…' : 'How to update…', 'Opening…') : '';
      const detailsAction = !row?.program ? button('openCliInstallHelp', 'Install help…', 'Opening…') : !updateAvailable ? update : '';
      const billing = p.authKind === 'codex-cli' ? 'Uses your Codex sign-in. OpenAI bills your account.'
        : 'Uses your Claude sign-in. Anthropic bills your account.';
      return /* html */`
        <div class="${cardCls}">
          ${title}
          ${externalCliSummary(row)}
          ${updateNotices}
          <p class="meta">${billing}</p>
          <div class="actions">${button('checkExternalCli', 'Check', 'Checking…')}${button('chooseExternalCli', 'Choose program…', 'Choosing…', 'Choose from the programs on this computer.')}${updateAvailable ? update : ''}${setup.loginCommand ? button('signInExternalCli', 'Sign in…', 'Opening…') : ''}</div>
          ${managed.main}
          <details><summary>Details</summary>${meta}${row ? cliUpdateRowLines(row) : ''}${detailsAction}${managed.details}</details>
      </div>`;
    }
    const revision = p.revision ?? 0;
    const canManageKey = isCustomGateway || p.canManageApiKey && !!p.apiKeySecretName;
    const connectionActions = p.hasApiKey ? [
      this.deps.testConnection && p.catalogKind === 'openai-models' ? this.providerActionButton('testConnection', 'Test', revision, 'primary', 'Testing…', 'Checks the key by loading the model list.') : '',
      canManageKey && this.deps.saveProviderKey ? this.providerActionButton('saveProviderKey', 'Replace key…', revision) : '',
      canManageKey && this.deps.removeProviderKey ? this.providerActionButton('removeProviderKey', 'Remove key', revision, 'danger', 'Removing…') : '',
    ] : [
      p.presentation.signupUrl || p.providerId === 'unode' && this.deps.getProviderKey
        ? this.providerActionButton('getProviderKey', 'Get key', revision, 'primary', 'Opening…') : '',
      canManageKey && this.deps.saveProviderKey ? this.providerActionButton('saveProviderKey', 'Paste key…', revision) : '',
    ];
    const gatewayActions = isCustomGateway ? [
      this.deps.editCustomGateway ? this.providerActionButton('editCustomGateway', 'Edit…', revision, '', 'Editing…') : '',
      this.deps.archiveCustomGateway
        ? this.providerActionButton('archiveCustomGateway', 'Remove gateway', revision, 'danger', 'Removing…', CUSTOM_GATEWAY_REMOVE_HELP) : '',
    ] : [];
    const prices = p.presentation.pricingUrl
      ? ` · <a href="#" data-command="openProviderPrices" data-provider-action data-provider-revision="${revision}" data-busy-label="Opening…">Prices</a>` : '';
    const balanceSlot = p.hasApiKey && p.presentation.balanceAvailable
      ? `<div class="balance" data-balance data-provider="${escAttr(p.providerId)}" data-balance-version="${this.balanceKeys.get(p.providerId)?.version ?? ''}" hidden></div>`
      : '';
    const keyStatus = p.hasApiKey ? '<span class="provider-key-set">set</span>'
      : this.deps.environmentKeyAvailable?.(p.providerId) ? 'from your environment' : 'not set';
    return `
      <div class="${cardCls}">
        <div class="row"><span class="name">${esc(p.name)}</span>${inUsePill}</div>
        <p class="meta"><span data-provider-key-status="${escAttr(p.providerId)}">Key: ${keyStatus}</span>${isDefault ? ' · ★ Default for new agents' : ''}${prices}</p>
        ${balanceSlot}
        ${redirectSlot}
        <details data-settings-detail="credentials"><summary>Details</summary>
          <p class="meta"><strong>Runtime:</strong> ${esc(p.presentation.runtimeLabel)}. <strong>Billing:</strong> ${esc(p.presentation.billingLabel)}. <strong>Egress:</strong> ${esc(p.presentation.privacySummary ?? '')}</p>
          ${this.credentialLines(p)}
          ${p.baseUrl ? '<p class="meta">Endpoint: ' + esc(p.baseUrl) + '</p>' : ''}
        </details>
        <div class="actions" style="margin-top:10px">${connectionActions.join('')}${gatewayActions.join('')}</div>
      </div>`;
  }

  private providerActionButton(action: string, label: string, rev: number, style = '', busy = 'Saving…', title?: string, generation?: number): string {
    return `<button class="btn${style ? ' ' + style : ''}" data-command="${action}" data-provider-action data-provider-revision="${rev}"
      data-busy-label="${busy}"${title ? ' title="' + escAttr(title) + '"' : ''}${generation === undefined ? '' : ` data-cli-generation="${generation}"`}>${label}</button>`;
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
    : [['automatic', 'Automatic'], ['libreoffice', 'Prefer LibreOffice']] as const).map(([id, label]) => {
      const pressed = (this.deps.getOfficeRendererPreference?.() ?? 'automatic') === id;
      return `<button class="btn" data-command="setOfficeRendererPreference" data-renderer-preference="${id}" aria-pressed="${pressed}">${pressed ? SELECTED_CHOICE_MARK : ''}${label}</button>`;
    }).join(' ')}
        Preferences change application order, not Commands, network or file permissions. Nothing starts when you choose a preference.</p>` : ''}
      ${rows ? '<ul>' + rows + '</ul>' : ''}
      <button class="btn" data-command="refreshLocalApplications">Refresh application detection</button></div>`;
  }

  private signatureCard(): string {
    if (!this.deps.chooseSignature) return '';
    const status = this.deps.getSignatureStatus?.();
    return `<div class="card"><div class="name">My signature</div>
      <p class="meta">Add a transparent PNG up to 2 MB. The image stays on this computer and is not sent to a model.<br>Approve each placement as a visible image, with no digital (certificate) signature. An agent that reads the signed PDF can see the signature.</p>
      <p class="meta">${status ? `Saved: ${status.width} x ${status.height} px, ${status.bytes} bytes, SHA-256 ${escAttr(status.sha256.slice(0, 16))}..., saved ${escAttr(status.saved_at)}.` : 'No signature saved.'}</p>
      <button class="btn" data-command="chooseSignature">${status ? 'Replace signature...' : 'Choose signature PNG...'}</button>
      ${status ? '<button class="btn" data-command="deleteSignature">Delete signature</button>' : ''}</div>`;
  }

  private priceCoefficientSection(): string {
    if (!this.deps.getPriceCoefficient || !this.deps.editPriceCoefficient) return '';
    const providers = stableProviderSort(
      [...this.lastProviders.values()].filter(p => p.authKind === 'api-key' && p.hasApiKey && this.isKnownProviderId(p.providerId)),
      p => p.providerId,
    );
    return `<div class="card"><div class="name" title="${escAttr(PRICE_COEFFICIENT_HELP)}">Price coefficients</div>
      <p class="meta">Use 1 for list price, 0.33 for a third, or 0 for a free key.</p>
      ${providers.map(p => {
        const coefficient = this.deps.getPriceCoefficient?.(p.connectionId ?? p.providerId) ?? 1;
        return `<div class="row" data-price-coefficient="${escAttr(p.providerId)}">
          <span>${esc(p.name)} · <span data-coefficient-value>${coefficient === 1 ? '1 (list price)' : coefficient}</span></span>
          <button class="btn" data-command="editPriceCoefficient" data-provider-id="${escAttr(p.providerId)}"
            data-provider-revision="${p.revision ?? 0}" aria-label="Edit price coefficient for ${escAttr(p.name)}">Edit…</button>
          <span class="meta" data-coefficient-result role="status"></span></div>`;
      }).join('')}
    </div>`;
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
    const header = `<tr><th>Tier</th>${s.providerIds.map((p) => `<th title="${escAttr(p)}">${esc(this.providerDisplayName(p))}<div class="meta" data-metadata-redirect="${escAttr(p)}">${esc(this.deps.getMetadataRedirect?.(p) ?? '')}</div></th>`).join('')}</tr>`;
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
        same model is named differently per provider (e.g. <code>claude-opus-4-8</code> on ${ROAM_DISPLAY_NAME}/Anthropic vs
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
