import { CODEX_NATIVE_IMAGE_BINDING, isCodexNativeImageBinding, parseAgentMediaModels, TRANSCRIPTION_METHOD_LABELS, type AgentMediaModels, type MediaCapability, type MediaModel, type MediaSelection } from '../models/MediaModelSelection';

/*---------------------------------------------------------------------------------------------
 *  UnodeAi - AgentBuilderPanel
 *  Form webview for composing a custom agent: identity, model, instructions, capability tools,
 *  skill playbooks, and MCP grants. Host-side save wiring lives in extension.ts.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { memberInstructionsLabel, openMemberInstructions, type AddedMember, type MemberAddResult } from './MemberInstructionsAction';
import {
  SkillCategory, AgentModelParams, ModelTier, FolderGrant, AgentBackendKind,
  AgentCommandNarrowing, CommandApprovalMode,
} from '../types';
import { MarketplaceCatalog, SkillCatalogEntry } from '../marketplace/catalog';
import { MetadataRedirectSlots, type MetadataRedirectReporter } from '../models/MetadataRedirectNotice';
import type { ModelInfo } from '../models/ModelCatalog';
import { stripPlaybooks } from '../marketplace/install';
import { csp, esc, escAttr, nonce } from './webviewSecurity';
import { byDisplayName } from './displayOrder';
import { AGENT_ICON_PALETTE } from '../roles/agentIconPalette';
import { MAX_AGENT_ICON_DATA_URI_LENGTH, sanitizeAgentIcon } from './agentIcon';
import { sanitizeParams, sanitizeContextWindow } from '../params/sanitizeModelParams';
import {
  capabilityProfile,
  DECLARED_PROTOCOL_LEAK_MODEL_HINTS,
} from '../capabilities/CapabilityProfile';
import {
  DEFAULT_MODEL_PARAM_DEFAULT_LABELS,
  formatModelParamDefaultLabel,
  isRoleTemperatureDefault,
  REASONING_EFFORT_CHOICES,
  ModelParamDefaultLabels,
  PROVIDER_DEFAULT_MODEL_PARAM_LABEL,
} from '../params/ModelParamResolver';
import { AgentBuilderFormRefreshGate } from './PanelRefreshControl';
import type { CommandPolicy } from '../backend/CommandPolicy';
import { grammarDisplayName } from '../backend/CommandShell';
import { stableProviderSort } from '../routes/stableProviderSort';
import { showResultNotice } from '../resultNotice';
import type { CompactionWorkProfile, SmartCompactionMode } from '../types';
import {
  isCompactionWorkProfile,
  isSmartCompactionMode,
  profileValueProblem,
  TOKEN_VALUE_RANGE,
  WINDOW_PERCENT_RANGE,
} from '../compaction/SmartCompactionPolicy';
import { SMART_COMPACTION_HELP, type SmartCompactionPreview } from '../compaction/SmartCompactionPreview';
import { isExecutePreference, type ExecutePreference } from '../roles/BuiltinToolDefaults';
import { cleanCustomRole } from '../state/customRole';

export interface AgentBuilderRoleOption {
  id: string;
  name: string;
  role: string;
  description?: string;
  icon?: string;
  color?: string;
  systemPrompt: string;
  skillIds: string[];
  playbookIds: string[];
  model: string;
  providerId: string;
  tier?: ModelTier;
  /** Host-owned shipped defaults, not authored by the webview. */
  commandToolDefaults?: { deniedTools: readonly string[] };
}

export interface AgentBuilderProviderOption {
  id: string;
  /** Canonical registry id; id remains the legacy persistence adapter until E3 migration. */
  connectionId?: string;
  claudeSubagentsAvailable?: boolean;
  name: string;
  baseUrl?: string;
  models: AgentBuilderModelOption[];
  runtimeLabel?: string;
  billingLabel?: string;
  privacySummary?: string;
  /** A retained legacy route can be shown, but cannot be selected or fetched. */
  availability?: 'available' | 'coming-soon';
  availabilityMessage?: string;
  /** Registry capability map, copied into the webview only for visibility filtering. */
  allowedModelParamKeys?: readonly string[];
  /** Context-window overrides are a route capability, not a model sampling parameter. */
  contextWindowAvailable?: boolean;
  supportedToolKeys?: readonly string[];
  skillsAvailable?: boolean;
  playbooksAvailable?: boolean;
  folderAccessAvailable?: boolean;
  toolProtocolAvailable?: boolean;
  smartModeAvailable?: boolean;
  mcpAvailable?: boolean;
  coordinatorAvailable?: boolean;
  capabilitySummary?: string;
  /** CLI discovery runs only on the host. */
  modelLoadAction?: 'codex-cli' | 'claude-cli';
}

export interface AgentBuilderModelOption {
  id: string;
  name: string;
  price?: string;
  /** Display copy only. */
  source?: string;
  /** v0.9.96: where the model came from. The page decides by this, never by the display copy. */
  sourceKind?: ModelInfo['source'];
}

const MODEL_SOURCE_LABELS: Readonly<Record<ModelInfo['source'], string>> = {
  account: 'Codex account (cached for this program; refresh to check)',
  endpoint: 'Provider endpoint',
  catalog: 'Curated catalog',
  user: 'User setting',
  static: 'Bundled catalog',
};

/** One model as the Agent Builder lists it: its display copy and, separately, its source. */
export function agentBuilderModelOption(model: Pick<ModelInfo, 'id' | 'name' | 'source'>, price?: string, sourceLabel?: string): AgentBuilderModelOption {
  return {
    id: model.id,
    name: model.name ?? model.id,
    ...(price !== undefined ? { price } : {}),
    source: sourceLabel ?? MODEL_SOURCE_LABELS[model.source],
    sourceKind: model.source,
  };
}

/**
 * v0.9.96: the last explicit Load or Refresh of one connection's models. The panel keeps it for its life and sends it
 * with the rendered page, with the load's own answer and with every ordinary list response. So a page rebuilt during
 * a load, or a list response that arrives after it, never loses or replaces the outcome; only the next load does.
 */
export interface AgentBuilderModelLoadState {
  loading: boolean;
  /** The last load's message (a count and the Codex version, or why nothing was loaded). */
  outcome?: string;
}

export interface AgentBuilderCapabilityOption {
  id: string;
  name: string;
  description: string;
  category: string;
  /** High-level tool tokens this skill would grant; host-derived, never browser-authored. */
  requiredTools?: readonly string[];
}

export interface AgentBuilderMcpOption {
  id: string;
  name: string;
  transport: string;
  connected: boolean;
  requiresApproval: boolean;
  paused?: boolean;
}

export interface AgentBuilderInitialAgent {
  id: string;
  name: string;
  role: string;
  /** Stable shipped-template identity; differs from `role` for knowledge-work templates. */
  roleKey?: string;
  roleLabel: string;
  icon?: string;
  color?: string;
  providerId: string;
  model: string;
  fallbackModel?: string;
  toolProtocol?: 'auto' | 'native' | 'xml';
  systemPrompt: string;
  skillIds: string[];
  playbooks: string[];
  mcpServers: string[];
  mediaModels?: AgentMediaModels;
  publicSearch?: 'inherit' | 'off';
  disableNativeSubagents?: boolean;
  subagentsForcedOff?: boolean;
  /**
   * The tools the saved agent holds now, when it holds a list of its own. Since v0.9.102 a save keeps that list
   * through the skill change and adds only the tools of a capability ticked in this save, so the form names those.
   * Absent: the save derives the tools from the ticked capabilities (a new agent, or one with no list).
   */
  savedTools?: string[];
  executePreference?: ExecutePreference;
  /** Per-agent model fine-tuning (sampling/effort), pre-filled into the editable section. */
  modelParams?: AgentModelParams;
  temperatureExplicit?: true;
  /** Per-agent context-window override (tokens); 0/undefined = the default context window. */
  contextWindowTokens?: number;
  /** Per-agent Smart Mode tier override ('' = follow the role/default tier). */
  tier?: ModelTier | '';
  /** Whether Smart Mode is enabled globally (read-only context for the tier section). */
  smartModeEnabled?: boolean;
  /** Runtime backend used for backend-specific access warnings. */
  backend?: AgentBackendKind;
  /** Per-agent filesystem access grants. Absent/empty = workspace default. */
  folderAccess?: FolderGrant[];
  /** Host-resolved folder access issues for the saved grants. */
  folderAccessIssues?: Array<{ kind: string; path: string; message: string }>;
  /** Optional per-agent ceiling over the workspace command policy. */
  commandNarrowing?: AgentCommandNarrowing;
  /** Template provenance and any available default-to-default update diff. */
  promptTemplate?: {
    state: 'template-current' | 'custom-current' | 'custom-outdated' | 'custom-origin-unknown' | 'custom-no-template';
    label: string;
    detail: string;
    showUpdateNotice: boolean;
    diff?: string;
    canReset: boolean;
    canUndo: boolean;
  };
}

/** v0.9.90 Smart compaction group: the saved choice, the choices offered, and a host-computed preview. */
export interface AgentBuilderSmartCompactionView {
  /** The agent's saved choice; a new agent starts on Smart with the Auto work profile. */
  mode: SmartCompactionMode;
  /** '' is Auto. */
  profile: CompactionWorkProfile | '';
  windowPercent?: number;
  ceilingTokens?: number;
  /** Custom's starting values, read from the policy file. Absent when Custom is unavailable. */
  customDefaults?: { windowPercent: number; ceilingTokens: number };
  customUnavailable?: string;
  profiles: Array<{ id: CompactionWorkProfile; label: string; typicalWork: string }>;
  preview: SmartCompactionPreview;
}

/** What the webview sends to have the host recalculate the preview for unsaved form values. */
export interface AgentBuilderSmartCompactionForm {
  roleKey: string;
  skillIds: string[];
  providerId: string;
  model: string;
  contextWindowTokens?: number;
  mode: SmartCompactionMode;
  profile?: CompactionWorkProfile;
  windowPercent?: number;
  ceilingTokens?: number;
}

import { managedPolicyLines, type ManagedPolicyPresentation } from '../settings/ManagedPolicyPresentation';

export interface AgentBuilderViewModel {
  managedPolicy?: ManagedPolicyPresentation;
  askApproval?: string;
  mediaModelsAvailable?: boolean;
  publicSearchAvailable?: boolean;
  unavailableMediaModels?: readonly (keyof AgentMediaModels)[];
  /** v0.9.111: why Codex native image generation is not offered now; undefined when it is. Host-computed. */
  nativeImageUnavailable?: string;
  /** v0.9.111 (the Owner, 2026-11-28): the person's on/off switch for native image generation on this machine. */
  nativeImageSwitchOn?: boolean;
  mode: 'new' | 'edit';
  importedTeam?: boolean;
  importedCommandsLocked?: boolean;
  /** File-blocked tools with their display notice, or null for tools without a notice. */
  importedToolBlocks?: Readonly<Partial<Record<string, string | null>>>;
  importedFolderLimit?: boolean;
  importedReviewTools?: readonly ('execute' | 'write' | 'delegate')[];
  agent?: AgentBuilderInitialAgent;
  smartCompaction?: AgentBuilderSmartCompactionView;
  /** Open this group and bring it into view when the panel renders (the roster gear's Smart compaction row). */
  focus?: 'smart-compaction' | 'instructions' | 'tools';
  addedMemberResult?: { message: string; member: AddedMember };
  /**
   * `unode.defaultProvider` — the provider the user picked in Setup Guide or Providers. A new agent must open
   * on it. Without this the builder fell back to whichever provider happened to be first in the list, so
   * setting up with Roam or Claude Headless and then building an agent silently handed you a different one.
   */
  defaultProviderId?: string;
  defaultModel?: string;
  roles: AgentBuilderRoleOption[];
  providers: AgentBuilderProviderOption[];
  capabilities: AgentBuilderCapabilityOption[];
  mcpServers: AgentBuilderMcpOption[];
  catalog: MarketplaceCatalog;
  skillLibraryUrl: string;
  /**
   * The only command templates an agent may be offered to select: the configured ones and the project approvals.
   * `templateShells` names the shells each is allowed in; a selection applies only there.
   */
  globalCommandPolicy?: { approvalMode: CommandApprovalMode; allowedCommands: string[]; templateShells?: Record<string, string[]> };
  /** v0.9.96: filled by the panel as it renders the page; see AgentBuilderModelLoadState. */
  modelLoadStates?: Record<string, AgentBuilderModelLoadState>;
  metadataRedirects?: Record<string, string>;
}

export interface AgentBuilderSavePayload {
  /** Direct grants displayed by the host when it rendered the form. Never read from a webview message. */
  mcpGrantBaseline?: readonly string[];
  id?: string;
  name: string;
  roleKey: string;
  /** True only when the USER set the icon — a preset click, an upload, or typing in the field. The panel
   *  fills the field with the role's default on every role switch, so `icon` alone cannot distinguish a
   *  choice from a default, and de-duplication has to know which it is. */
  iconExplicit?: boolean;
  /** The user confirmed replacing their existing instructions while switching templates. */
  roleTemplateAdopted?: boolean;
  /** Explicit three-state intent only; omitted when the user did not touch this control. */
  executePreference?: ExecutePreference;
  /**
   * Instructions text a role switch replaced and the user did not restore in-panel. It must travel with the
   * save: it used to live only in webview memory, so a NEW agent's hand-written prompt died with the panel.
   */
  roleSwitchStashedPrompt?: string;
  customRole?: string;
  icon?: string;
  color?: string;
  providerId: string;
  model: string;
  modelEdited?: true;
  fallbackModel?: string;
  toolProtocol?: 'auto' | 'native' | 'xml';
  systemPrompt: string;
  skillIds: string[];
  /** Optional host-side narrowing used by reviewed saved-team restores; it can never add a tool. */
  allowedToolCeiling?: string[];
  /**
   * Host-only saved-team recovery. It changes confirmed capability grants while leaving every other
   * existing agent setting alone, including legacy model parameters a route no longer accepts.
   */
  permissionRestoreOnly?: boolean;
  playbooks: string[];
  mcpServers: string[];
  mediaModels?: AgentMediaModels;
  publicSearch?: 'inherit' | 'off';
  disableNativeSubagents?: boolean;
  /** Per-agent model fine-tuning, parsed from the editable section. */
  modelParams?: AgentModelParams;
  temperatureEdited?: true;
  /** Per-agent context-window override (tokens); undefined = the default context window. */
  contextWindowTokens?: number;
  /** Per-agent Smart Mode tier override (undefined = follow the role/default tier). */
  tier?: ModelTier;
  /** Per-agent filesystem access grants. Undefined/empty = workspace default. */
  folderAccess?: FolderGrant[];
  /** Per-agent command ceiling. Undefined = inherit the global command policy. */
  commandNarrowing?: AgentCommandNarrowing;
  /** v0.9.90 Smart compaction choice. Undefined leaves the agent's saved choice unchanged. */
  smartCompaction?: {
    mode: SmartCompactionMode;
    profile?: CompactionWorkProfile;
    windowPercent?: number;
    ceilingTokens?: number;
  };
}

export interface AgentBuilderPanelDeps {
  getViewModel: (agentId?: string) => Promise<AgentBuilderViewModel> | AgentBuilderViewModel;
  listModels: (providerId: string, baseUrl?: string, discovery?: { allowRemote: boolean; isCurrent(): boolean; onRedirect?: MetadataRedirectReporter }) => Promise<AgentBuilderModelOption[]> | AgentBuilderModelOption[];
  loadModels?: (providerId: string) => Promise<{ models: AgentBuilderModelOption[]; message: string }>;
  defaultModelForRole?: (providerId: string, roleKey: string) => Promise<string | undefined>;
  save: (payload: AgentBuilderSavePayload) => Promise<MemberAddResult>;
  pickIcon: () => Promise<string | undefined> | string | undefined;
  pickFolderAccessFolder: () => Promise<string | undefined> | string | undefined;
  resolveFolderAccessIssues: (grants: FolderGrant[]) => Promise<Array<{ kind: string; path: string; message: string }>> | Array<{ kind: string; path: string; message: string }>;
  /** Host-resolved labels for blank model-param options. The option value still stays empty/unset. */
  modelParamDefaultLabels?: () => ModelParamDefaultLabels;
  openSkillLibrary: () => Promise<void> | void;
  addMcpServer: () => Promise<void> | void;
  chooseMediaModel?: (capability: MediaCapability, isCurrent: () => boolean) => Promise<MediaModel | undefined>;
  /** Explicit choices for a customized prompt whose role template has changed. */
  promptTemplateAction?: (
    agentId: string,
    action: 'dismiss' | 'adopt' | 'undo'
  ) => Promise<{ ok: boolean; message: string }> | { ok: boolean; message: string };
  /** Recalculate the Smart compaction preview for unsaved form values, with the same resolver the runtime uses. */
  previewSmartCompaction?: (
    form: AgentBuilderSmartCompactionForm,
    agentId?: string,
  ) => Promise<SmartCompactionPreview> | SmartCompactionPreview;
  /** Open the one shared editor for this team's work-profile table. */
  openCompactionProfileTable?: () => Promise<void> | void;
  /** v0.9.111 (the Owner, 2026-11-28): turn native image generation on or off on this machine. */
  setNativeImageSwitch?: (on: boolean) => Promise<void> | void;
}

export class AgentBuilderPanel {
  public static current: AgentBuilderPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private viewModel: AgentBuilderViewModel | undefined;
  private readonly formRefreshGate = new AgentBuilderFormRefreshGate();
  private readonly metadataRedirects = new MetadataRedirectSlots();
  /** v0.9.96: per connection; see AgentBuilderModelLoadState. */
  private readonly modelLoadStates = new Map<string, AgentBuilderModelLoadState>();
  /** A one-shot request to open a group on the next render; later refreshes never re-focus it. */
  private focus: AgentBuilderViewModel['focus'];
  private addedMemberResult?: AgentBuilderViewModel['addedMemberResult'];
  private modelRequest?: object;
  private mediaRequest?: object;

  static createOrShow(
    extensionUri: vscode.Uri,
    deps: AgentBuilderPanelDeps,
    agentId?: string,
    focus?: AgentBuilderViewModel['focus'],
  ): void {
    if (AgentBuilderPanel.current) {
      if (focus === 'instructions' && agentId && AgentBuilderPanel.current.agentId === agentId && AgentBuilderPanel.current.viewModel?.agent?.id === agentId) {
        const current = AgentBuilderPanel.current;
        current.deps = deps;
        current.panel.reveal();
        void current.reopenInstructions(agentId);
        return;
      }
      AgentBuilderPanel.current.deps = deps;
      AgentBuilderPanel.current.agentId = agentId;
      AgentBuilderPanel.current.addedMemberResult = undefined;
      AgentBuilderPanel.current.focus = focus;
      AgentBuilderPanel.current.panel.reveal();
      AgentBuilderPanel.current.renderInBackground();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'unodeAgentBuilder',
      agentId ? 'Edit Agent' : 'Build an Agent',
      vscode.ViewColumn.One,
      // Narrowed to the single command the panel links to (the "Manage in Settings →" link), rather than
      // enabling ALL command URIs in a webview that renders dynamic catalog/agent content.
      { enableScripts: true, enableCommandUris: ['unode.openSettings'], retainContextWhenHidden: true, localResourceRoots: [extensionUri] }
    );
    AgentBuilderPanel.current = new AgentBuilderPanel(panel, deps, agentId, focus);
  }

  /** The team profile table changed: have the open form recalculate its preview without losing unsaved edits. */
  static refreshSmartCompactionPreview(): void {
    void AgentBuilderPanel.current?.panel.webview.postMessage({ command: 'refreshSmartCompactionPreview' });
  }

  static refreshCurrent(): void {
    const current = AgentBuilderPanel.current;
    if (current) void current.refreshForRegistryChange().catch(error => current.logRenderError(error));
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private deps: AgentBuilderPanelDeps,
    private agentId?: string,
    focus?: AgentBuilderViewModel['focus'],
  ) {
    this.panel = panel;
    this.focus = focus;
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
    // When the builder regains focus (e.g. after installing a server in the MCP Marketplace), refresh just
    // the MCP grant list so the new server appears — WITHOUT re-rendering the form (preserves unsaved edits).
    this.panel.onDidChangeViewState(() => { if (this.panel.visible) { void this.refreshMcpServers(); } }, null, this.disposables);
    this.renderInBackground();
  }

  /** Re-fetch the registered MCP servers and push them to the webview, preserving current selections. */
  private async refreshMcpServers(): Promise<void> {
    if (!this.viewModel) {
      return;
    }
    try {
      const agentId = this.agentId;
      const token = this.formToken;
      const vm = await this.deps.getViewModel(agentId);
      if (AgentBuilderPanel.current !== this || this.agentId !== agentId || this.formToken !== token) return;
      this.viewModel = vm; // keep validation sets (mcpIds) in sync so a newly-installed server saves
      void this.panel.webview.postMessage({ command: 'mcpServers', servers: vm.mcpServers });
      void this.panel.webview.postMessage({ command: 'managedPolicyStatus', lines: managedPolicyLines(vm.managedPolicy), commands: vm.managedPolicy?.commands });
    } catch (error) {
      this.logRenderError(error);
    }
  }

  private renderedMcpServers?: readonly string[];
  private formToken = '';

  private async reopenInstructions(agentId: string): Promise<void> {
    const token = this.formToken;
    try {
      const view = await this.deps.getViewModel(agentId);
      if (AgentBuilderPanel.current !== this || this.agentId !== agentId || this.formToken !== token) return;
      const baseline = this.renderedMcpServers;
      const grants = view.agent?.mcpServers;
      if (!baseline || !grants || baseline.length !== grants.length || grants.some(id => !baseline.includes(id))) {
        this.addedMemberResult = undefined;
        if (this.formRefreshGate.isDirty) {
          if (!baseline || !grants) {
            void showResultNotice('warning', 'This member could not be refreshed. Your unsaved edits are still in Agent Builder.');
            return;
          }
          const refreshedToken = nonce();
          this.viewModel = view;
          this.renderedMcpServers = [...grants];
          this.formToken = refreshedToken;
          const posted = await Promise.resolve(this.panel.webview.postMessage({
            command: 'mcpServers', servers: view.mcpServers,
            grantRefresh: { previous: baseline, current: grants, previousToken: token, token: refreshedToken },
          })).catch(() => false);
          if (!posted && this.formToken === refreshedToken) {
            this.renderedMcpServers = baseline;
            this.formToken = token;
          }
        } else {
          this.renderView({ ...view, focus: 'instructions' });
        }
        return;
      }
      void this.panel.webview.postMessage({ command: 'focusInstructions' });
    } catch (error) {
      this.logRenderError(error);
    }
  }

  private async onMessage(msg: { command?: unknown; payload?: unknown; rowId?: unknown; action?: unknown; formToken?: unknown }): Promise<void> {
    if (!msg || typeof msg.command !== 'string') {
      return;
    }
    try {
      if (msg.command === 'formDirty') {
        this.formRefreshGate.markDirty();
        return;
      }
      if (msg.command === 'cancel') {
        this.panel.dispose();
        return;
      }
      if (msg.command === 'editAddedMemberInstructions' && this.addedMemberResult) {
        await openMemberInstructions(this.addedMemberResult.member); return;
      }
      if (msg.command === 'browseSkillLibrary') {
        await this.deps.openSkillLibrary();
        return;
      }
      if (msg.command === 'addMcpServer') {
        // Open the MCP Marketplace (non-blocking — returns as soon as it opens). Do NOT re-render here: the
        // builder's webview is kept alive (retainContextWhenHidden) so the in-progress form survives the
        // round-trip; when the user returns, onDidChangeViewState refreshes just the MCP grant list.
        await this.deps.addMcpServer();
        return;
      }
      if (msg.command === 'setNativeImageSwitch' && this.deps.setNativeImageSwitch) {
        if (msg.payload !== 'on' && msg.payload !== 'off') return;
        // Codex's audit of a1f90731, F1: the switch is stored and its line updated in place. The form, with any unsaved
        // edits, is never rebuilt for it. The line shows what the host reads back after the write, even if it failed.
        try { await this.deps.setNativeImageSwitch(msg.payload === 'on'); } finally { await this.postNativeImageSwitchState(); }
        return;
      }
      if (msg.command === 'chooseMediaModel' && this.deps.chooseMediaModel) {
        const capability = msg.payload;
        if (capability !== 'image-generation' && capability !== 'audio-transcription') return;
        const agentId = this.agentId;
        const request = {};
        this.mediaRequest = request;
        const current = () => AgentBuilderPanel.current === this && this.agentId === agentId && this.mediaRequest === request;
        const model = await this.deps.chooseMediaModel(capability, current);
        if (model && current()) void this.panel.webview.postMessage({ command: 'mediaModelPicked', capability, model });
        return;
      }
      if (msg.command === 'agentBuilderPickIcon') {
        const icon = await this.deps.pickIcon();
        if (icon && AgentBuilderPanel.current === this) {
          void this.panel.webview.postMessage({ command: 'iconPicked', icon });
        }
        return;
      }
      if (msg.command === 'pickFolderAccessFolder') {
        const rowId = typeof msg.rowId === 'string' ? msg.rowId : '';
        const folderPath = await this.deps.pickFolderAccessFolder();
        if (folderPath && rowId && AgentBuilderPanel.current === this) {
          void this.panel.webview.postMessage({ command: 'folderAccessFolderPicked', rowId, path: folderPath });
        }
        return;
      }
      if (msg.command === 'validateFolderAccess') {
        const grants = parseFolderAccess(msg.payload);
        const seq = typeof (msg as { seq?: unknown }).seq === 'number' ? (msg as { seq: number }).seq : 0;
        const issues = grants ? await this.deps.resolveFolderAccessIssues(grants) : [];
        if (AgentBuilderPanel.current !== this) return;
        void this.panel.webview.postMessage({ command: 'folderAccessIssues', seq, issues });
        return;
      }
      if (msg.command === 'listModels' && this.viewModel) {
        const providerId = typeof (msg as { providerId?: unknown }).providerId === 'string'
          ? (msg as { providerId: string }).providerId
          : '';
        const baseUrl = typeof (msg as { baseUrl?: unknown }).baseUrl === 'string'
          ? (msg as { baseUrl: string }).baseUrl
          : undefined;
        if (!this.viewModel.providers.some((p) => p.id === providerId)) {
          return;
        }
        const request = {}; this.modelRequest = request;
        const agentId = this.agentId;
        const { roleKey: role } = msg as { roleKey?: unknown };
        const roleKey = typeof role === 'string' ? role : '';
        const isCurrent = () => this.modelRequest === request && AgentBuilderPanel.current === this && this.agentId === agentId;
        const models = await this.deps.listModels(providerId, baseUrl, {
          allowRemote: (msg as { allowRemote?: unknown }).allowRemote === true, isCurrent,
          onRedirect: (id, notice) => {
            if (!isCurrent() || !this.metadataRedirects.update(id, notice)) return;
            void this.panel.webview.postMessage({ command: 'metadataRedirect', providerId: id, text: this.metadataRedirects.get(id) });
          },
        });
        const recommended = !agentId && isCurrent() ? await this.deps.defaultModelForRole?.(providerId, roleKey) : undefined;
        if (!isCurrent()) return;
        // Read as the answer is sent: a page rebuilt while a load ran learns from it how the load stands.
        const loadState = this.modelLoadStates.get(providerId);
        void this.panel.webview.postMessage({ command: 'models', providerId, models, roleKey, recommended, ...(loadState ? { loadState } : {}) });
        return;
      }
      if (msg.command === 'loadModels' && this.viewModel && this.deps.loadModels) {
        const providerId = typeof (msg as { providerId?: unknown }).providerId === 'string'
          ? (msg as { providerId: string }).providerId
          : '';
        const provider = this.viewModel.providers.find((candidate) => candidate.id === providerId);
        if (!provider || provider.availability === 'coming-soon' || !provider.modelLoadAction) return;
        const earlier = this.modelLoadStates.get(providerId)?.outcome;
        this.modelLoadStates.set(providerId, { loading: true, ...(earlier !== undefined ? { outcome: earlier } : {}) });
        try {
          const result = await this.deps.loadModels(providerId);
          if (AgentBuilderPanel.current !== this) return;
          const { roleKey: role } = msg as { roleKey?: unknown };
          const roleKey = typeof role === 'string' ? role : '';
          const recommended = !this.agentId ? await this.deps.defaultModelForRole?.(providerId, roleKey) : undefined;
          if (AgentBuilderPanel.current !== this) return;
          const loadState: AgentBuilderModelLoadState = { loading: false, outcome: result.message };
          this.modelLoadStates.set(providerId, loadState);
          void this.panel.webview.postMessage({
            command: 'modelsLoaded', providerId, models: result.models, message: result.message, loadState, roleKey, recommended,
          });
        } catch (error) {
          if (AgentBuilderPanel.current !== this) return;
          const message = error instanceof Error ? error.message : String(error);
          const loadState: AgentBuilderModelLoadState = { loading: false, outcome: message };
          this.modelLoadStates.set(providerId, loadState);
          void this.panel.webview.postMessage({ command: 'modelLoadFailed', providerId, message, loadState });
        }
        return;
      }
      if (msg.command === 'promptTemplateAction' && this.agentId && this.deps.promptTemplateAction) {
        const action = msg.action === 'dismiss' || msg.action === 'adopt' || msg.action === 'undo'
          ? msg.action
          : undefined;
        if (!action) {
          return;
        }
        const result = await this.deps.promptTemplateAction(this.agentId, action);
        if (result.ok) {
          void showResultNotice('information', `UnodeAi Agent Builder: ${result.message}`);
        } else {
          void showResultNotice('warning', `UnodeAi Agent Builder: ${result.message}`);
        }
        if (result.ok && AgentBuilderPanel.current === this) {
          await this.render().catch(error => { this.logRenderError(error); throw error; });
        }
        return;
      }
      if (msg.command === 'smartCompactionPreview' && this.viewModel && this.deps.previewSmartCompaction) {
        const seq = typeof (msg as { seq?: unknown }).seq === 'number' ? (msg as { seq: number }).seq : 0;
        const form = parseSmartCompactionForm((msg as { form?: unknown }).form, this.viewModel);
        if (!form) return;
        const preview = await this.deps.previewSmartCompaction(form, this.agentId);
        if (AgentBuilderPanel.current !== this) return;
        void this.panel.webview.postMessage({ command: 'smartCompactionPreview', seq, preview });
        return;
      }
      if (msg.command === 'editCompactionProfileTable' && this.deps.openCompactionProfileTable) {
        await this.deps.openCompactionProfileTable();
        return;
      }
      if (msg.command === 'save' && this.viewModel) {
        if (msg.formToken !== this.formToken) {
          void this.panel.webview.postMessage({ command: 'saveProblem', text: 'UnodeAi Agent Builder changed while saving. Review the current form and save again.' });
          return;
        }
        const payload = parseAgentBuilderSavePayload(msg.payload, this.viewModel);
        if (!payload) {
          const problem = agentBuilderSaveProblem(msg.payload, this.viewModel);
          void this.panel.webview.postMessage({ command: 'saveProblem',
            text: `UnodeAi Agent Builder: ${problem?.message ?? 'some fields are missing or invalid.'}`, field: problem?.field });
          return;
        }
        const result = await this.deps.save({ ...payload, mcpGrantBaseline: this.renderedMcpServers });
        if (result.ok && result.addedMember && AgentBuilderPanel.current === this) {
          this.agentId = result.addedMember.agentId;
          this.addedMemberResult = { message: result.message, member: result.addedMember };
          await this.render().catch(error => {
            if (AgentBuilderPanel.current === this) {
              this.logRenderError(error);
              throw error;
            }
          });
          if (AgentBuilderPanel.current === this) return;
        }
        if (!result.ok) {
          if (AgentBuilderPanel.current === this) {
            void this.panel.webview.postMessage({ command: 'saveProblem', text: result.message });
          } else {
            void showResultNotice('warning', `UnodeAi Agent Builder: ${result.message}`);
          }
          return;
        }
        void showResultNotice('information', `UnodeAi Agent Builder: ${result.message}`);
        if (AgentBuilderPanel.current === this) this.panel.dispose();
      }
    } catch (err) {
      const text = `UnodeAi Agent Builder: ${err instanceof Error ? err.message : String(err)}`;
      if (msg.command === 'save' && AgentBuilderPanel.current === this) {
        void this.panel.webview.postMessage({ command: 'saveProblem', text });
        return;
      }
      if (AgentBuilderPanel.current === this || msg.command === 'save' || msg.command === 'promptTemplateAction') {
        void showResultNotice('error', text);
      }
    }
  }

  /** A registry refresh must preserve uncommitted webview state; only its MCP list is safe to patch. */
  private async refreshForRegistryChange(): Promise<void> {
    if (this.formRefreshGate.isDirty) {
      await this.refreshMcpServers();
      return;
    }
    await this.render(true);
  }

  /** The native image switch's state, read back from the host and sent to the open form, which updates only its line. */
  private async postNativeImageSwitchState(): Promise<void> {
    const agentId = this.agentId;
    const fresh = await this.deps.getViewModel(agentId);
    if (AgentBuilderPanel.current !== this || this.agentId !== agentId) return;
    const on = fresh.nativeImageSwitchOn === true;
    void this.panel.webview.postMessage({ command: 'nativeImageSwitchState', on, text: nativeImageSwitchText(on),
      codexStatus: nativeImageStatusText(true, fresh.nativeImageUnavailable) });
  }

  private async render(preserveUnsaved = false): Promise<void> {
    const revision = this.formRefreshGate.currentRevision;
    const viewModel = await this.deps.getViewModel(this.agentId);
    if (AgentBuilderPanel.current !== this) return;
    if (preserveUnsaved && !this.formRefreshGate.canReplaceHtml(revision)) {
      this.viewModel = viewModel;
      return;
    }
    this.renderView(viewModel);
  }

  private renderInBackground(): void {
    void this.render().catch(error => this.logRenderError(error));
  }

  private logRenderError(error: unknown): void {
    if (AgentBuilderPanel.current === this) console.error('[Agent Builder] Could not render the panel.', error);
  }

  private renderView(viewModel: AgentBuilderViewModel): void {
    this.modelRequest = undefined;
    this.viewModel = this.focus ? { ...viewModel, focus: this.focus } : viewModel;
    this.focus = undefined;
    this.panel.title = this.viewModel.mode === 'edit' ? `Edit ${this.viewModel.agent?.name ?? 'Agent'}` : 'Build an Agent';
    // Read as the page is built, so a page rebuilt during a load starts from where the load stands.
    this.metadataRedirects.retain(new Set(this.viewModel.providers.map(p => p.id)));
    const view = { ...this.viewModel, modelLoadStates: Object.fromEntries(this.modelLoadStates),
      metadataRedirects: Object.fromEntries(this.viewModel.providers.flatMap(p => {
        const text = this.metadataRedirects.get(p.id);
        return text ? [[p.id, text]] : [];
      })), addedMemberResult: this.addedMemberResult };
    this.formToken = nonce();
    this.panel.webview.html = renderAgentBuilderHtml(this.panel.webview, view, this.deps.modelParamDefaultLabels?.() ?? DEFAULT_MODEL_PARAM_DEFAULT_LABELS, this.formToken);
    this.renderedMcpServers = view.agent ? [...view.agent.mcpServers] : undefined;
    this.formRefreshGate.markRendered();
  }

  private dispose(): void {
    if (AgentBuilderPanel.current === this) AgentBuilderPanel.current = undefined;
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
  }
}

export function renderAgentBuilderHtml(
  webview: vscode.Webview,
  view: AgentBuilderViewModel,
  defaultLabels: ModelParamDefaultLabels = DEFAULT_MODEL_PARAM_DEFAULT_LABELS,
  formToken = '',
): string {
  const scriptNonce = nonce();
  const initial = initialFormState(view);
  const title = (view.mode === 'edit' ? 'Edit Agent' : 'Build an Agent') + (initial.name ? ' — ' + initial.name : '');
  const initialTemperatureSeeded = isRoleTemperatureDefault({
    roleTemplateKey: view.agent?.roleKey,
    temperatureExplicit: view.agent?.temperatureExplicit,
  }, initial.modelParams.temperature);
  const orderedRoles = [...view.roles].sort((left, right) => byDisplayName(left.name, right.name));
  const selectedMcpServers = view.mcpServers.filter((server) => initial.mcpServers.includes(server.id));
  const unselectedMcpServers = view.mcpServers.filter((server) => !initial.mcpServers.includes(server.id));
  const initialProvider = view.providers.find((provider) => provider.id === initial.providerId);
  const initialToolProtocolNotice = toolProtocolCapabilityNotice(
    initial.model,
    initialProvider?.toolProtocolAvailable !== false,
  );
  const categories = uniqueCategories(view.catalog.skills);
  const roleOptions = orderedRoles.map((r) =>
    `<option value="${escAttr(r.id)}" ${initial.roleKey === r.id ? 'selected' : ''}>${esc(r.name)}</option>`
  ).join('');
  const sortedProviders = stableProviderSort(view.providers, (p) => p.id);
  const providerOptions = sortedProviders.map((p) =>
    `<option value="${escAttr(p.id)}"${initial.providerId === p.id ? ' selected' : ''}${p.availability === 'coming-soon' ? ' disabled' : ''}>${esc(p.name)}${p.availability === 'coming-soon' ? ' — Coming soon' : ''}</option>`
  ).join('');
  const categoryOptions = categories.map((c) => `<option value="${escAttr(c)}">${esc(labelForCategory(c))}</option>`).join('');
  const initialRoleDefaultTier = orderedRoles.find((r) => r.id === initial.roleKey)?.tier ?? 'standard';
  const responseFormat = initial.modelParams.response_format?.type ?? '';
  const responseFormatOptions: Array<[string, string]> = [
    ['', 'Text (provider default)'],
    ['text', 'Text'],
    ['json_object', 'JSON object (structured output)'],
  ];
  // The whole palette, not a sample of it: picking an icon is how you stop two agents looking alike,
  // and you cannot pick from glyphs you were never shown. Codicons stay at the front as the neutral
  // option for anyone who does not want an emoji.
  const iconPresets = ['$(robot)', '$(beaker)', '$(shield)', ...AGENT_ICON_PALETTE];
  const promptTemplate = promptTemplateStatusCard(initial.promptTemplate);

  return withAgentBuilderDefaultLabels(/* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp(webview, scriptNonce)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${view.mode === 'edit' ? 'Edit Agent' : 'Build an Agent'}</title>
  <style>
    * { box-sizing: border-box; }
    html { scroll-padding-top: calc(var(--save-bar-height, 3rem) + 8px); }
    body {
      margin: 0;
      padding: 0 clamp(8px, 3vw, 18px) 18px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: var(--vscode-font-size, 13px);
    }
    h1 { margin: 0; font-size: 20px; line-height: 1.2; }
    h2 { margin: 0 0 10px; font-size: 14px; }
    .topbar {
      position: sticky; top: 0; z-index: 30;
      background: var(--vscode-editor-background);
      border-bottom: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
      padding: 8px 0; margin-bottom: 12px;
    }
    .topbar-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
    .topbar h1 { flex: 1 1 145px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .topbar .actions { margin: 0 0 0 auto; gap: 6px; flex-wrap: wrap; }
    .topbar p { margin: 4px 0 0; max-height: 17vh; overflow: auto; overflow-wrap: anywhere; }
    #saveProblem { color: var(--vscode-errorForeground); font-size: 12px; white-space: pre-wrap; }
    #saveProblem:empty { margin: 0; }
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 14px; align-items: start; }
    .main { display: flex; flex-direction: column; gap: 12px; }
    /* Every section owns its less-common choices. A closed disclosure is informative by itself and its
       state always remains the user's choice. */
    .section-advanced { margin-top: 12px; }
    .section-advanced > summary {
      cursor: pointer; list-style: none; user-select: none;
      display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap;
      padding: 10px 12px; border: 1px solid var(--vscode-panel-border); border-radius: 6px;
      font-weight: 600;
    }
    .section-advanced > summary::-webkit-details-marker { display: none; }
    .section-advanced > summary::before { content: '\\25B8'; font-weight: 400; }
    .section-advanced[open] > summary::before { content: '\\25BE'; }
    .section-advanced > summary:hover { background: var(--vscode-list-hoverBackground); }
    .section-advanced > summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .advanced-hint { font-weight: 400; font-size: 11px; color: var(--vscode-descriptionForeground); }
    .advanced-notice { color: var(--vscode-inputValidation-warningForeground, #b58100); font-size: 12px; }
    #toolWidening { white-space: pre-line; }
    .section-advanced[open] > summary { margin-bottom: 8px; }
    .selection-heading { margin: 12px 0 6px; font-size: 12px; color: var(--vscode-descriptionForeground); }

    .panel {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-input-background);
      padding: 14px;
    }
    .command-narrowing { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--vscode-panel-border); }
    .command-narrowing h3 { margin: 0 0 6px; font-size: 13px; }
    .command-narrowing-options { display: flex; flex-wrap: wrap; gap: 12px; margin: 8px 0; }
    .command-narrowing-options label { display: inline-flex; align-items: center; gap: 5px; }
    .command-narrowing-options input { width: auto; min-height: 0; }
    .command-narrowing-list { display: grid; gap: 5px; max-height: 180px; overflow-y: auto; padding: 8px; border: 1px solid var(--vscode-panel-border); border-radius: 5px; }
    .command-narrowing-list label { display: flex; align-items: center; gap: 7px; }
    .command-narrowing-list input { width: auto; min-height: 0; }
    .command-narrowing-list .command-shells { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
    .icon-picker { display: flex; flex-direction: column; gap: 6px; }
    .icon-row { display: grid; grid-template-columns: 42px minmax(0, 1fr); gap: 8px; align-items: start; }
    .icon-preview {
      width: 42px;
      height: 42px;
      display: flex;
      align-items: center;
      justify-content: center;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
      overflow: hidden;
      font-size: 20px;
      line-height: 1;
    }
    .icon-preview img { width: 100%; height: 100%; object-fit: cover; }
    .icon-controls { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
    .icon-input-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
    /* 60+ choices: wrap them and bound the height, so the palette cannot push the rest of the form
       off the screen. */
    .icon-presets { display: flex; flex-wrap: wrap; gap: 4px; max-height: 132px; overflow-y: auto; padding-right: 2px; }
    .icon-choice {
      width: 28px;
      height: 28px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      cursor: pointer;
      font: inherit;
    }
    .icon-choice:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .icon-choice.codicon { width: auto; min-width: 56px; padding: 0 6px; font-size: 11px; }
    label { color: var(--vscode-descriptionForeground); font-size: 12px; }
    input, select, textarea {
      width: 100%;
      min-height: 28px;
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      border-radius: 4px;
      padding: 5px 7px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      font: inherit;
    }
    /* Dropdowns must use the dedicated dropdown theme tokens, not the generic input ones — otherwise the
       option popup renders unreadable (white background / grey text) in Cursor and other dark themes. */
    select { color: var(--vscode-dropdown-foreground, var(--vscode-foreground)); background: var(--vscode-dropdown-background, var(--vscode-input-background)); }
    select option { color: var(--vscode-dropdown-foreground, var(--vscode-foreground)); background: var(--vscode-dropdown-background, var(--vscode-input-background)); }
    .model-combobox { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) 30px; }
    .model-combobox > input { border-radius: 4px 0 0 4px; }
    .model-picker-button {
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-left: 0;
      border-radius: 0 4px 4px 0; color: var(--vscode-foreground);
      background: var(--vscode-button-secondaryBackground); cursor: pointer;
    }
    .model-picker-button:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .model-options {
      position: absolute; z-index: 20; top: calc(100% + 2px); left: 0; right: 0;
      max-height: 260px; overflow-y: auto; padding: 3px;
      border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 4px;
      background: var(--vscode-dropdown-background, var(--vscode-editor-background));
      box-shadow: 0 4px 12px var(--vscode-widget-shadow, rgba(0, 0, 0, .25));
    }
    .model-option { display: block; width: 100%; padding: 6px 8px; border: 0; text-align: left;
      color: var(--vscode-dropdown-foreground, var(--vscode-foreground)); background: transparent; cursor: pointer; }
    .model-option:hover, .model-option.active { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
    .model-option-source { display: block; margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 11px; }
    textarea { min-height: 180px; resize: vertical; font-family: var(--vscode-editor-font-family, monospace); line-height: 1.45; }
    .help { color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.4; }
    .prompt-template-status { margin: 0 0 10px; padding: 9px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.4; }
    .prompt-template-status[data-prompt-template-state="custom-outdated"] { border-color: var(--vscode-inputValidation-warningBorder, #b58100); }
    .prompt-template-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .prompt-template-diff { margin-top: 8px; }
    .prompt-template-diff summary { color: var(--vscode-textLink-foreground); cursor: pointer; }
    .prompt-template-diff pre { max-height: 260px; overflow: auto; margin: 7px 0 0; padding: 8px; white-space: pre-wrap; background: var(--vscode-textCodeBlock-background, var(--vscode-editor-background)); }
    .toolbar { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(110px, .8fr) minmax(110px, .8fr) minmax(110px, .8fr); gap: 8px; margin-bottom: 10px; }
    .skill-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr)); gap: 8px; }
    .skill-card {
      min-height: 118px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      padding: 10px;
      background: var(--vscode-editor-background);
    }
    .skill-card.selected { border-color: var(--vscode-focusBorder); }
    .skill-head { display: flex; gap: 8px; align-items: flex-start; }
    .skill-title { font-weight: 700; line-height: 1.25; }
    .summary { margin: 0; color: var(--vscode-descriptionForeground); line-height: 1.35; }
    .meta { color: var(--vscode-descriptionForeground); font-size: 12px; }
    .tagline { display: flex; flex-wrap: wrap; gap: 5px; margin-top: auto; }
    .tag { border: 1px solid var(--vscode-panel-border); border-radius: 999px; padding: 1px 7px; font-size: 11px; color: var(--vscode-descriptionForeground); }
    .checks { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(180px, 100%), 1fr)); gap: 6px; }
    .check { display: flex; align-items: flex-start; gap: 7px; padding: 6px; border-radius: 6px; }
    .check:hover { background: var(--vscode-list-hoverBackground); }
    .check input { width: auto; min-height: auto; margin-top: 2px; }
    .folder-access-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
    .folder-access-row { display: grid; grid-template-columns: minmax(0, 1fr) 130px auto auto; gap: 6px; align-items: end; }
    .folder-access-row .btn { min-width: 0; white-space: nowrap; }
    .folder-issues { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
    .folder-issue { color: var(--vscode-editorWarning-foreground); font-size: 12px; line-height: 1.35; }
    .side { position: sticky; top: calc(var(--save-bar-height, 3rem) + 12px); display: flex; flex-direction: column; gap: 12px; }
    .selected-list { display: flex; flex-direction: column; gap: 6px; }
    .selected-item { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 7px; }
    .empty { color: var(--vscode-descriptionForeground); padding: 8px 0; }
    .status-line { min-height: 17px; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
    .btn {
      min-height: 28px;
      padding: 5px 11px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      cursor: pointer;
    }
    .btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .btn:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .btn:active { transform: translateY(1px); }
    .btn.primary { border-color: var(--vscode-contrastBorder, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    .btn.primary:hover { background: var(--vscode-button-hoverBackground); }
    .btn.link { width: 100%; text-align: left; color: var(--vscode-textLink-foreground); background: transparent; }
    .count { font-weight: 700; }
    [hidden] { display: none !important; }
    @media (max-width: 860px) {
      .layout { grid-template-columns: minmax(0, 1fr); }
      .side { position: static; }
      .toolbar, .grid, .folder-access-row { grid-template-columns: 1fr; }
    }
    @media (max-width: 300px) {
      body { overflow-wrap: anywhere; }
      .topbar h1 { font-size: 16px; }
      .topbar .btn { padding-inline: 8px; }
      .icon-row { grid-template-columns: minmax(0, 1fr); }
    }
  </style>
</head>
<body>
  ${view.addedMemberResult ? `<section class="panel" role="status" id="memberAddedResult"><p>${esc(view.addedMemberResult.message)}</p><button class="btn" type="button" data-command="editAddedMemberInstructions">${esc(memberInstructionsLabel(view.addedMemberResult.member))}</button></section>` : ''}
  <header class="topbar" id="saveBar">
    <div class="topbar-row">
      <h1><span id="agentTitle" title="${escAttr(title)}">${esc(title)}</span></h1>
      <span class="meta" id="unsavedChanges" role="status" hidden>Unsaved changes</span>
      <div class="actions">
        <button class="btn" type="button" data-command="cancel">Cancel</button>
        <button class="btn primary" type="button" id="saveButton" title="${view.importedTeam ? 'Save changes on this computer. The team file stays as it is.' : 'Save your changes.'}">Save</button>
      </div>
    </div>
    <p class="advanced-notice" id="toolWidening" role="status" hidden></p>
    <p id="saveProblem" role="alert"></p>
  </header>

  <div class="layout">
    <main class="main">
      <section class="panel">
        <h2>Identity</h2>
        <div class="grid">
          <div class="field"><label for="name">Name</label><input id="name" value="${escAttr(initial.name)}"></div>
          <div class="field"><label for="role">Role</label><select id="role">${initial.roleKey ? '' : '<option value="" selected>Select a role…</option>'}${roleOptions}<option value="custom" ${initial.roleKey === 'custom' ? 'selected' : ''}>Custom role</option></select></div>
          <div class="field" id="customRoleWrap"><label for="customRole">Custom Role</label><input id="customRole" value="${escAttr(initial.customRole)}" placeholder="CEO"></div>
        </div>
        <details class="section-advanced" id="identityAdvanced">
          <summary><span>Appearance</span><span class="advanced-hint">Icon and colour — usually left at the role default</span></summary>
          <div class="grid">
          <div class="field icon-picker">
            <label for="icon">Icon</label>
            <div class="icon-row">
              <div class="icon-preview" id="iconPreview" aria-hidden="true"></div>
              <div class="icon-controls">
                <div class="icon-presets">${iconPresets.map((icon) => `<button class="icon-choice ${icon.startsWith('$(') ? 'codicon' : ''}" type="button" data-icon="${escAttr(icon)}">${esc(icon)}</button>`).join('')}</div>
                <div class="icon-input-row">
                  <input id="icon" value="${escAttr(initial.icon)}" maxlength="${MAX_AGENT_ICON_DATA_URI_LENGTH}" placeholder="A or $(robot)">
                  <button class="btn" type="button" data-command="agentBuilderPickIcon">Upload image...</button>
                </div>
              </div>
            </div>
          </div>
          <div class="field"><label for="color">Color</label><input id="color" type="color" value="${escAttr(initial.color)}"></div>
          </div>
        </details>
      </section>

      <section class="panel">
        <h2>Model</h2>
        <div class="grid">
          <div class="field"><label for="provider" title="Where requests go and who bills you.">Connection / Pay through</label><select id="provider">${providerOptions}</select><p class="help" id="connectionDetails"></p></div>
          <div class="field" id="toolProtocolField"><label for="toolProtocol" title="Leave on Auto.">Tool calling method</label><select id="toolProtocol"><option value="auto" ${!initial.toolProtocol || initial.toolProtocol === 'auto' ? 'selected' : ''}>${esc(toolProtocolAutoLabel(initial.model))}</option><option value="native" ${initial.toolProtocol === 'native' ? 'selected' : ''}>Native</option><option value="xml" ${initial.toolProtocol === 'xml' ? 'selected' : ''}>XML</option></select><p class="help" id="toolProtocolCapabilityNotice" role="status">${esc(initialToolProtocolNotice)}</p></div>
          <div class="field">
            <label for="model">Model</label>
            <div class="model-combobox" data-model-combobox="model">
              <input id="model" autocomplete="off" spellcheck="false" placeholder="Type to filter models…" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="modelOptions">
              <button class="model-picker-button" type="button" data-open-model-picker="model" aria-label="Show all models">⌄</button>
              <div id="modelOptions" class="model-options" role="listbox" hidden></div>
            </div>
            <!-- Directly under the dropdown it explains (field feedback: below Context window it went unnoticed). -->
            <div class="status-line" id="modelStatus" role="status"></div>
            <div class="status-line" id="metadataRedirect" role="status"></div>
            <button class="btn" id="loadCodexModels" type="button" hidden>Load models from Codex</button>
          </div>
          <div class="field">
            <label for="fallbackModel" title="After two failed turns in a row.">Backup model</label>
            <div class="model-combobox" data-model-combobox="fallbackModel">
              <input id="fallbackModel" autocomplete="off" spellcheck="false" placeholder="Optional — type to filter…" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="fallbackModelOptions">
              <button class="model-picker-button" type="button" data-open-model-picker="fallbackModel" aria-label="Show all backup models">⌄</button>
              <div id="fallbackModelOptions" class="model-options" role="listbox" hidden></div>
            </div>
          </div>
          <div class="field" data-model-connection="context-window"><label for="mp_context_window" title="How much chat the model holds. Blank = model default.">Context window (tokens)</label><input id="mp_context_window" type="number" step="1000" min="1" value="${initial.contextWindowTokens || ''}" placeholder="${escAttr(defaultLabels.contextWindow)}"><p class="help" id="contextWindowCapabilityNotice" role="status"></p></div>
          <div class="field" data-model-param="reasoning_effort"><label for="mp_reasoning_effort" title="Higher = more reasoning.">Reasoning effort</label><select id="mp_reasoning_effort">${reasoningEffortOptions(initial.modelParams.reasoning_effort, defaultLabels.reasoningEffort)}</select></div>
        </div>
      </section>

      ${view.mediaModelsAvailable ? `<details class="panel">
        <summary>Media models</summary>
        ${mediaModelControl('imageGeneration', 'Image generation', 'image-generation', initial.mediaModels.imageGeneration, view.unavailableMediaModels?.includes('imageGeneration'),
          { codex: initial.backend === 'codex', unavailable: view.nativeImageUnavailable, switchOn: view.nativeImageSwitchOn === true })}
        ${mediaModelControl('transcription', 'Audio transcription', 'audio-transcription', initial.mediaModels.transcription, view.unavailableMediaModels?.includes('transcription'))}
      </details>` : ''}
      <p class="help" id="managedPolicyStatus" role="status"${managedPolicyLines(view.managedPolicy).length ? '' : ' hidden'}>${esc(managedPolicyLines(view.managedPolicy).join(' '))}</p>
      ${view.askApproval ? `<p class="help">Ask for approval. ${esc(view.askApproval)}</p>` : ''}
      ${view.publicSearchAvailable ? `<div class="field">
        <label for="publicSearch">Public search</label>
        <select id="publicSearch">
          <option value="inherit"${initial.publicSearch !== 'off' ? ' selected' : ''}>Inherit</option>
          <option value="off"${initial.publicSearch === 'off' ? ' selected' : ''}>Off</option>
        </select>
        ${initial.backend === 'claude' ? '<p class="help">Turning off Claude’s native search can bring up more command approvals.</p>' : ''}
      </div>` : ''}
      <div class="field" id="claudeSubagentsField"${view.providers.find(p => p.id === initial.providerId)?.claudeSubagentsAvailable ? '' : ' hidden'}>
        <label for="claudeSubagents">Claude subagents</label>
        <select id="claudeSubagents"${initial.subagentsForcedOff ? ' disabled' : ''}>
          <option value="on"${!initial.disableNativeSubagents ? ' selected' : ''}>On</option>
          <option value="off"${initial.disableNativeSubagents ? ' selected' : ''}>Off</option>
        </select>
        <p class="help">${initial.subagentsForcedOff ? 'Off is required by the team file.' : 'Changing this setting stops the running agent when you save. It takes effect on the next run. On permits native subagents only where the agent’s permissions allow them; read-only or no-write scopes keep them unavailable.'}</p>
      </div>
      <section class="panel" id="instructionsSection">
        <h2>Instructions <span id="instructionsReq" style="color: var(--vscode-errorForeground); font-size: 12px; font-weight: 600;" ${initial.roleKey === 'custom' ? '' : 'hidden'}>— required for a custom role: describe what this agent does, or it can't be created</span></h2>
        ${promptTemplate}
        <p class="advanced-notice" id="mcpGrantRefreshNotice" role="status" hidden></p>
        <div class="prompt-template-status" id="roleSwitchNotice" data-prompt-template-state="custom-outdated" hidden>
          <div id="roleSwitchNoticeText"></div>
          <div class="prompt-template-actions">
            <button class="btn" type="button" id="roleSwitchRestore">Restore my previous Instructions</button>
          </div>
        </div>
        <textarea id="systemPrompt">${esc(stripPlaybooks(initial.systemPrompt))}</textarea>
        <p class="help">Playbooks are mounted from the picker on save; this editor stays focused on your base instructions.</p>
      </section>

      <section class="panel" id="skillPlaybooksSection">
        <h2 title="How-to guides the agent can follow.">Skill Playbooks</h2>
        <p class="help">Claude CLI and Codex CLI both load assigned Playbooks through their native Skill systems. A Playbook never grants tools. Bundled Playbooks can include source scripts and licensed resources; loading them does not run those scripts. Helpers use existing command permissions. An executable action can select only a handler compiled into the installed UnodeAi extension; remote catalogs cannot register executable handlers. An action requires Workspace Trust and a new exact-content approval for that one run. Executable actions are trusted local code with your user account's authority, not an OS sandbox.</p>
        <p class="help" id="skillCapabilityNotice" role="status"></p>
        <div class="toolbar">
          <input id="skillSearch" type="search" placeholder="Search playbooks" aria-label="Search playbooks">
          <select id="categoryFilter" aria-label="Filter by category"><option value="">All categories</option>${categoryOptions}</select>
          <select id="roleFilter" aria-label="Filter by role"><option value="">All roles</option>${orderedRoles.map((r) => `<option value="${escAttr(r.id)}">${esc(r.name)}</option>`).join('')}</select>
          <select id="sortMode" aria-label="Sort playbooks"><option value="relevant">Relevant</option><option value="newest">Newest</option><option value="most-used">Most used</option></select>
        </div>
        <p class="selection-heading" id="selectedPlaybooksHeading">Selected playbooks</p>
        <div class="skill-grid" id="selectedSkillGrid"></div>
        <div class="empty" id="selectedPlaybooksEmpty">No playbooks selected yet. Open All playbooks to add one.</div>
        <div class="skill-grid" id="skillSearchMatches" hidden></div>
        <details class="section-advanced" id="skillFullList">
          <summary><span>All playbooks</span><span class="advanced-hint" id="skillFullListHint">${Math.max(0, view.catalog.skills.length - initial.playbooks.length)} unselected; usually left unselected</span></summary>
          <div class="skill-grid" id="skillGrid">${skillCards(view.catalog.skills, orderedRoles, initial.playbooks)}</div>
        </details>
      </section>

      <section class="panel">
        <h2>Tools</h2>
        <div class="field" id="executePreferenceWrap" hidden>
          <label for="executePreference">Run commands</label>
          <select id="executePreference"${view.importedCommandsLocked ? ' disabled' : ''}>
            ${view.importedTeam ? '' : '<option value="">Keep current tools; not yet chosen</option><option value="template">Follow role template</option>'}
            <option value="allow">On</option>
            <option value="deny">Off</option>
          </select>
          <p class="help" id="executePreferenceHelp">A capability, not permission to run any command. Commands approval, workspace trust and task limits still apply.</p>
        </div>
        <p class="help" id="capabilityNotice" role="status"></p>
        <p class="selection-heading" id="selectedToolsHeading">Selected tools</p>
        <div class="checks" id="selectedCapabilityChecks"></div>
        <div class="empty" id="selectedToolsEmpty">No tools selected yet. Open All tools to add one.</div>
        <details class="section-advanced" id="toolFullList"${view.focus === 'tools' && view.importedReviewTools?.some(tool => tool !== 'execute') ? ' open' : ''}>
          <summary><span>All tools</span><span class="advanced-hint" id="toolFullListHint">${Math.max(0, view.capabilities.length - initial.skillIds.length)} unselected; usually left unselected</span></summary>
          <div class="checks" id="capabilityChecks">${capabilityChecks(view.capabilities, initial.skillIds, view.importedToolBlocks)}</div>
        </details>
      </section>

      <details class="section-advanced" id="modelAdvanced">
        <summary>
          <span>More model controls</span>
          <span class="advanced-hint">Routing, sampling and tier — usually left at connection defaults</span>
          <span class="advanced-notice" id="modelAdvancedSummary" role="status" hidden></span>
        </summary>
        <section class="panel">
          <h2>Model fine-tuning</h2>
          <p class="help">Per-agent sampling &amp; reasoning settings. This connection shows only parameters it accepts. Leave a field blank to use the global default.</p>
          <p class="help" id="modelParamCapabilityNotice" role="status"></p>
          <div class="grid" id="modelRoutingFields"></div>
          <div class="grid">
            <div class="field" data-model-param="temperature"><label for="mp_temperature">Temperature (0–2)</label><input id="mp_temperature" type="number" step="0.1" min="0" max="2" value="${mpVal(initial.modelParams.temperature)}" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.temperature))}"></div>
            <div class="field" data-model-param="top_p"><label for="mp_top_p">Top P (0–1)</label><input id="mp_top_p" type="number" step="0.05" min="0" max="1" value="${mpVal(initial.modelParams.top_p)}" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.topP))}"></div>
            <div class="field" data-model-param="max_tokens"><label for="mp_max_tokens">Max output tokens</label><input id="mp_max_tokens" type="number" step="1" min="1" value="${mpVal(initial.modelParams.max_tokens)}" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.maxTokens))}"></div>
            <div class="field" data-model-param="presence_penalty"><label for="mp_presence_penalty">Presence penalty (-2–2)</label><input id="mp_presence_penalty" type="number" step="0.1" min="-2" max="2" value="${mpVal(initial.modelParams.presence_penalty)}" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.presencePenalty))}"></div>
            <div class="field" data-model-param="frequency_penalty"><label for="mp_frequency_penalty">Frequency penalty (-2–2)</label><input id="mp_frequency_penalty" type="number" step="0.1" min="-2" max="2" value="${mpVal(initial.modelParams.frequency_penalty)}" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.frequencyPenalty))}"></div>
            <div class="field" data-model-param="response_format"><label for="mp_response_format">Response format</label><select id="mp_response_format">${mpSelect(responseFormatOptions, responseFormat)}</select><p class="help">JSON object is for a downstream program consumer and may not combine with tools.</p></div>
            <div class="field" data-model-param="thinking"><label for="mp_thinking">Thinking</label><select id="mp_thinking">${mpSelect([['', formatModelParamDefaultLabel(defaultLabels.thinking)], ['enabled', 'Enabled'], ['disabled', 'Disabled']], initial.modelParams.thinking?.type ?? '')}</select></div>
            <div class="field" data-model-param="thinking"><label for="mp_thinking_budget">Thinking budget (tokens)</label><input id="mp_thinking_budget" type="number" step="1" min="1" value="${mpVal(initial.modelParams.thinking?.type === 'enabled' ? initial.modelParams.thinking.budget_tokens : undefined)}" placeholder="${formatModelParamDefaultLabel(PROVIDER_DEFAULT_MODEL_PARAM_LABEL)}"></div>
            <div class="field" data-model-param="tool_choice"><label for="mp_tool_choice">Tool choice</label><input id="mp_tool_choice" type="text" value="${escAttr(initial.modelParams.tool_choice ?? '')}" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.toolChoice))}"></div>
            <div class="field" data-model-param="stream"><label for="mp_stream">Stream</label><select id="mp_stream">${mpSelect([['', formatModelParamDefaultLabel(defaultLabels.stream)], ['enabled', 'Enabled'], ['disabled', 'Disabled']], initial.modelParams.stream === true ? 'enabled' : initial.modelParams.stream === false ? 'disabled' : '')}</select></div>
            <div class="field" data-model-param="stop"><label for="mp_stop">Stop sequences (one per line, max 4)</label><textarea id="mp_stop" rows="2" placeholder="${escAttr(formatModelParamDefaultLabel(defaultLabels.stop))}">${esc(Array.isArray(initial.modelParams.stop) ? initial.modelParams.stop.join('\n') : (initial.modelParams.stop ?? ''))}</textarea></div>
          </div>
        </section>

        <section class="panel" id="smartModeSection">
          <h2 title="Model tier when Smart Mode is on.">Smart Mode tier</h2>
          <p class="help">Smart Mode is currently <b>${initial.smartModeEnabled ? 'On' : 'Off'}</b> (global). When on, this agent runs on the model mapped to its tier. Pick a tier for <b>this agent</b> — it overrides the role tier, so two same-role agents can differ.</p>
          <p class="help" id="smartModeCapabilityNotice" role="status"></p>
          <div class="grid">
            <div class="field"><label for="mp_tier">Tier for this agent</label><select id="mp_tier">${tierOptions(initial.tier)}</select></div>
          </div>
          <p class="help">The tier → model mapping (and global defaults) live in <a href="command:unode.openSettings">Settings → Smart Mode →</a></p>
        </section>

      </details>

${smartCompactionGroup(view.smartCompaction, view.focus === 'smart-compaction')}

      <details class="section-advanced" id="folderAccessAdvanced">
        <summary>
          <span title="Folders. Read = view; Read+Write = edit.">Folder Access</span>
          <span class="advanced-hint" id="folderAccessSummary">${view.importedFolderLimit ? 'Limited by the team file' : 'Inherit workspace default (full access)'}</span>
          <span class="advanced-notice" id="folderAccessAdvancedSummary" role="status" hidden></span>
        </summary>
        <section class="panel" id="folderAccessSection">
          <h2 title="Folders. Read = view; Read+Write = edit.">Folder Access</h2>
          ${view.importedFolderLimit ? '<p class="help">This agent can use only folders allowed by the team file. Changes here can narrow that access.</p>' : ''}
          <div class="folder-access-list" id="folderAccessRows"></div>
          <div class="actions" style="justify-content:flex-start; margin-top: 8px;">
            <button class="btn" type="button" data-folder-add>Add folder</button>
          </div>
          <div class="folder-issues" id="folderAccessIssues" role="status"></div>
        </section>
      </details>

      <details class="section-advanced" id="commandAccessAdvanced">
        <summary>
          <span>Command Access</span>
          <span class="advanced-hint" id="commandAccessAdvancedHint">Usually inherits the global policy</span>
        </summary>
        <section class="panel">
          <div class="command-narrowing" id="commandNarrowingSection">
            <h3>Command Access</h3>
            <p class="help" id="managedCommandStatus" role="status"${view.managedPolicy?.commands ? '' : ' hidden'}>${esc(view.managedPolicy?.commands ?? '')}</p>
            <p class="help" id="commandNarrowingSummary"></p>
            <div class="command-narrowing-options" role="radiogroup" aria-label="Command access scope">
              <label><input type="radio" name="commandNarrowing" value="inherit" id="commandAccessInherit"> Inherit global</label>
              <label><input type="radio" name="commandNarrowing" value="restrict"> Restrict to selected</label>
            </div>
            <div class="command-narrowing-list" id="commandNarrowingList"></div>
          </div>
        </section>
      </details>

      <section class="panel" id="mcpGrantsSection">
        <h2 title="Extra tools this agent may use.">MCP Grants</h2>
        <p class="help" id="mcpCapabilityNotice" role="status"></p>
        <p class="selection-heading" id="selectedMcpHeading">${selectedMcpServers.length ? `Selected MCP servers (${selectedMcpServers.length})` : 'Selected MCP servers (none)'}</p>
        <div class="checks" id="selectedMcpChecks">${mcpChecks(selectedMcpServers, initial.mcpServers, '')}</div>
        <div class="empty" id="selectedMcpEmpty"${selectedMcpServers.length ? ' hidden' : ''}>No MCP servers granted yet. Open All MCP servers to add one.</div>
      </section>

      <details class="section-advanced" id="mcpAdvanced">
        <summary>
          <span>All MCP servers</span>
          <span class="advanced-hint" id="mcpAdvancedHint">${unselectedMcpServers.length} available; grants are explicit</span>
          <span class="advanced-notice" id="mcpAdvancedSummary" role="status" hidden></span>
        </summary>
        <section class="panel">
          <h2>All MCP servers</h2>
          <div class="checks" id="mcpChecks">${mcpChecks(unselectedMcpServers, initial.mcpServers, view.mcpServers.length ? '' : 'No MCP servers registered yet.')}</div>
          <button class="btn link" type="button" data-command="addMcpServer">Browse MCP Marketplace...</button>
        </section>
      </details>

    </main>

    <aside class="side">
      <section class="panel">
        <h2>Attached Playbooks <span class="count" id="playbookCount">0</span></h2>
        <div class="selected-list" id="selectedPlaybooks"></div>
      </section>
      <section class="panel">
        <h2>Includes Preview</h2>
        <div class="selected-list" id="includesPreview"></div>
        <button class="btn link" type="button" data-command="browseSkillLibrary">Need more? Browse the full skill library...</button>
      </section>
    </aside>
  </div>

  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    let formDirtySent = false;
    function markFormDirty() {
      if (!formDirtySent) {
        formDirtySent = true;
        byId('unsavedChanges').hidden = false;
        vscode.postMessage({ command: 'formDirty' });
      }
    }
    const providers = ${jsonForScript(view.providers)};
    const roles = ${jsonForScript(orderedRoles)};
    const initialModel = ${jsonForScript(initial.model)};
    const initialFallbackModel = ${jsonForScript(initial.fallbackModel)};
    const initialFolderAccess = ${jsonForScript(initial.folderAccess)};
    const initialFolderAccessIssues = ${jsonForScript(initial.folderAccessIssues)};
    const globalCommandPolicy = ${jsonForScript(view.globalCommandPolicy ?? { approvalMode: 'ask', allowedCommands: [] })};
    const initialCommandNarrowing = ${jsonForScript(initial.commandNarrowing)};
    const smartCompactionView = ${jsonForScript(view.smartCompaction ? { customDefaults: view.smartCompaction.customDefaults } : undefined)};
    const focusSection = ${jsonForScript(view.focus)};
    // Mutable so a provider switch can drop a stale cross-provider selection (otherwise an OpenAI agent
    // could keep a Roam/DeepSeek model as a "custom" option). Updated on manual change; reset on switch.
    let selectedModel = initialModel;
    let modelEdited = false;
    const editingMember = ${jsonForScript(view.mode === 'edit')};
    let selectedFallback = initialFallbackModel;
    let roleTemplateAdopted = false;
    let executePreferenceTouched = false;
    let temperatureEdited = false;
    const initialTemperatureSeeded = ${initialTemperatureSeeded};
    const initialExecutePreference = ${jsonForScript(initial.executePreference)};
    // Editing starts true: the stored icon was already settled, and an unrelated edit must not re-pick it.
    let iconChosenByUser = ${initial.id ? 'true' : 'false'};
    // Text a role switch overwrote, held so the user can take it back. null = nothing to restore.
    let stashedPrompt = null;

    const byId = (id) => document.getElementById(id);
    const saveBar = byId('saveBar');
    const saveButton = byId('saveButton');
    // The webview knows the keyboard platform even when the extension host is remote.
    const keyboardPlatform = window.navigator?.platform;
    const isMac = typeof keyboardPlatform === 'string' && keyboardPlatform.startsWith('Mac');
    if (typeof keyboardPlatform === 'string' && keyboardPlatform) saveButton.title = isMac ? 'Save (Cmd+S)' : 'Save (Ctrl+S)';

    function syncSaveBarHeight() {
      document.documentElement?.style?.setProperty('--save-bar-height', saveBar.getBoundingClientRect().height + 'px');
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(syncSaveBarHeight).observe(saveBar);

    function showSaveProblem(text, field) {
      const notice = byId('saveProblem');
      notice.textContent = text;
      notice.scrollTop = 0;
      if (!field) return;
      for (let details = field.closest('details'); details; details = details.parentElement?.closest('details')) {
        details.open = true;
      }
      syncSaveBarHeight();
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: 'start' });
    }

    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || event.key?.toLowerCase() !== 's') return;
      if (isMac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) saveButton.click();
    });
    let formToken = ${jsonForScript(formToken)};
    const mediaModels = ${jsonForScript(initial.mediaModels)};
    const transcriptionMethodLabels = ${jsonForScript(TRANSCRIPTION_METHOD_LABELS)};
    const mediaChoiceHelp = ${jsonForScript(MEDIA_CHOICE_HELP)};
    const codexNativeImage = ${jsonForScript(CODEX_NATIVE_IMAGE_BINDING)};
    const nativeImageStatus = ${jsonForScript({ codex: nativeImageStatusText(true, view.nativeImageUnavailable), other: nativeImageStatusText(false, undefined) })};
    // v0.9.111: the Codex native image choice is offered on a Codex agent; on another one a stored choice stays, and
    // says it does not apply.
    function syncNativeImageChoice() {
      const select = byId('media_imageGeneration');
      if (!select) return;
      const codex = byId('provider')?.value === 'codex';
      let option = select.querySelector('option[value="codex-native"]');
      if (!option && codex) {
        option = document.createElement('option');
        option.value = 'codex-native';
        option.textContent = 'Codex native (uses your ChatGPT plan; the dollar cost of each image is unknown)';
        select.appendChild(option);
      }
      if (option) option.hidden = !codex && select.value !== 'codex-native';
      // Codex's audit of a1f90731, N2: the switch is shown while the form's connection is Codex, whatever it opened with.
      const nativeSwitch = byId('native_image_switch');
      if (nativeSwitch) nativeSwitch.hidden = !codex;
      // Codex's audit of 89c8a5e3, N1: the status line always describes the choice now selected.
      const status = byId('media_imageGeneration_status');
      const chosen = mediaModels.imageGeneration;
      const chosenModel = chosen && typeof chosen === 'object' && !isNativeImageBinding(chosen) ? chosen : undefined;
      status.textContent = select.value === 'codex-native' ? (codex ? nativeImageStatus.codex : nativeImageStatus.other)
        : select.value === 'specified' && chosenModel ? chosenModel.connectionId + ' · ' + chosenModel.modelId : '';
    }
    function isNativeImageBinding(model) {
      return !!model && typeof model === 'object' && model.connectionId === codexNativeImage.connectionId && model.modelId === codexNativeImage.modelId;
    }
    const mediaFeatures = ${jsonForScript(view.mediaModelsAvailable ? ['imageGeneration', 'transcription'] : [])};
    byId('executePreference').value = initialExecutePreference || (${jsonForScript(!!initial.id)} ? '' : 'template');
    // MUST come after byId is defined. It used to sit above it, and because a const declaration sits in the
    // Temporal Dead Zone this threw "Cannot access byId before initialization" at script top level — which
    // killed the ENTIRE webview script, so no event handler was ever registered: Save did nothing and the Role
    // dropdown did nothing. The panel looked fine (the textarea is native) but was completely inert.
    let lastRoleKey = byId('role').value;
    const selectedPlaybooks = new Set(${jsonForScript(initial.playbooks)});
    const selectedSkills = new Set(${jsonForScript(initial.skillIds)});
    // null for a new agent, and for a saved one that holds no tool list of its own.
    const savedTools = ${jsonForScript(initial.id && initial.savedTools ? initial.savedTools : null)};
    // v0.9.102: the capabilities the saved agent had. Only a capability ticked beyond these adds its tools.
    const initialSkillIds = new Set(${jsonForScript(initial.skillIds)});
    const selectedMcp = new Set(${jsonForScript(initial.mcpServers)});
    const modelCatalog = new Map(providers.map((provider) => [provider.id, provider.models || []]));
    const loadedProviders = new Set();
    const loadingProviders = new Set();
    // v0.9.96: the last Load or Refresh per connection, as the host keeps it; only the next load replaces it.
    const modelLoadStates = new Map(Object.entries(${jsonForScript(view.modelLoadStates ?? {})}));
    const metadataRedirects = new Map(Object.entries(${jsonForScript(view.metadataRedirects ?? {})}));
    // Connections this page has asked to load. The page receives the answer to each of its own loads, so from then on
    // an ordinary list response, which may have been sent before the host saw a request, never changes their state.
    const requestedModelLoads = new Set();
    function applyModelLoadState(providerId, loadState) {
      if (!loadState || typeof loadState !== 'object') return;
      modelLoadStates.set(providerId, {
        loading: loadState.loading === true,
        outcome: typeof loadState.outcome === 'string' ? loadState.outcome : undefined,
      });
    }
    const dataImagePattern = /^data:image\\/(?:png|jpeg|webp|svg\\+xml);base64,/;
    const declaredProtocolProfileSeed = ${jsonForScript(DECLARED_PROTOCOL_LEAK_MODEL_HINTS)};
    let folderGrantSeq = 0;
    let folderAccessDirty = false;
    let folderValidationSeq = 0;
    let folderValidationTimer = 0;
    let hostFolderAccessIssues = Array.isArray(initialFolderAccessIssues) ? initialFolderAccessIssues : [];
    const folderGrants = (Array.isArray(initialFolderAccess) ? initialFolderAccess : [])
      .filter((grant) => grant && typeof grant.path === 'string' && (grant.permission === 'read' || grant.permission === 'readwrite'))
      .map((grant) => ({ id: 'folderGrant_' + (++folderGrantSeq), path: grant.path, permission: grant.permission }));
    let restrictCommands = !!initialCommandNarrowing;
    const globalCommandTemplates = [...new Set((Array.isArray(globalCommandPolicy.allowedCommands) ? globalCommandPolicy.allowedCommands : [])
      .filter((entry) => typeof entry === 'string' && entry.trim())
      .map((entry) => entry.trim().toLowerCase()))];
    const selectedCommandTemplates = new Set((initialCommandNarrowing?.allowedCommands || [])
      .filter((entry) => globalCommandTemplates.includes(String(entry).trim().toLowerCase()))
      .map((entry) => String(entry).trim().toLowerCase()));

    function declaredProtocolProfileForModel(model) {
      const m = String(model || '').toLowerCase();
      const knownNativeToolLeakRisk = !!m && declaredProtocolProfileSeed.some((hint) => m.includes(String(hint).toLowerCase()));
      return { protocol: { effective: { source: 'declared', value: { initial: 'native', fallbackAfterTextLeak: 'xml', knownNativeToolLeakRisk } } } };
    }

    function toolProtocolCapabilityNotice(model, available) {
      if (!available) return "This connection does not use UnodeAi's Native/XML tool-calling setting.";
      if (!declaredProtocolProfileForModel(model).protocol.effective.value.knownNativeToolLeakRisk) return '';
      return 'This model starts with native tool calling. If it emits a tool call as text, UnodeAi switches to XML once for this session; the first tool use may visibly retry, and tool following may be weaker.';
    }

    function syncToolProtocolAutoLabel() {
      const opt = byId('toolProtocol').querySelector('option[value="auto"]');
      if (!opt) return;
      const model = byId('model').value.trim();
      const target = model || 'this model';
      opt.textContent = 'Auto — native for ' + target;
    }

    function syncTierDefaultLabel() {
      const opt = byId('mp_tier').querySelector('option[value=""]');
      if (!opt) return;
      const role = roles.find((r) => r.id === byId('role').value);
      opt.textContent = 'Use role default — ' + (role?.tier || 'standard');
    }

    function syncIconPreview() {
      const preview = byId('iconPreview');
      const icon = byId('icon').value.trim();
      preview.replaceChildren();
      if (dataImagePattern.test(icon)) {
        const img = document.createElement('img');
        img.src = icon;
        img.alt = '';
        preview.appendChild(img);
        return;
      }
      const text = document.createElement('span');
      text.textContent = icon || 'A';
      preview.appendChild(text);
    }

    // A user-initiated role pick updates role defaults. Instructions are intentionally handled
    // separately: the change handler obtains confirmation before replacing user text.
    function syncRoleDefaults(userInitiated, adoptTemplatePrompt) {
      const roleKey = byId('role').value;
      const isCustom = roleKey === 'custom';
      byId('customRoleWrap').hidden = !isCustom;
      const reqHint = document.getElementById('instructionsReq');
      if (reqHint) { reqHint.hidden = !isCustom; } // a custom role has no default prompt → make it clearly required
      const role = roles.find((r) => r.id === roleKey);
      byId('executePreferenceWrap').hidden = !role?.commandToolDefaults;
      if (userInitiated && role?.commandToolDefaults && !${jsonForScript(view.importedTeam === true)} && !initialExecutePreference && lastRoleKey === 'custom' && adoptTemplatePrompt) {
        byId('executePreference').value = 'template'; executePreferenceTouched = true;
      }
      if (!role) {
        // Selecting Custom does not erase existing instructions; they remain user-owned text.
        roleTemplateAdopted = false;
        syncIconPreview();
        return;
      }
      if (userInitiated) {
        // Explicit role pick = adopt the role's template. Preserve a user-typed custom NAME (only replace an
        // empty or auto-filled role name) and a user-uploaded image ICON; everything else follows the role.
        const roleNames = new Set(roles.map((r) => r.name));
        const curName = byId('name').value.trim();
        if (!curName || roleNames.has(curName)) { byId('name').value = role.name; }
        if (!dataImagePattern.test(byId('icon').value.trim()) && role.icon) { byId('icon').value = role.icon; }
        if (role.color) { byId('color').value = role.color; }
        if (adoptTemplatePrompt) {
          byId('systemPrompt').value = role.systemPrompt || '';
          roleTemplateAdopted = true;
        } else {
          roleTemplateAdopted = false;
        }
        if (role.providerId && !editingMember && !modelEdited) {
          selectedModel = role.model || (byId('provider').value === role.providerId ? selectedModel : '');
          byId('provider').value = role.providerId;
          byId('model').value = selectedModel;
        }
        // Tools: check exactly this role's capability skills.
        const want = new Set(role.skillIds || []);
        selectedSkills.clear();
        want.forEach((id) => selectedSkills.add(id));
        document.querySelectorAll('[data-capability-id]').forEach((box) => { box.checked = want.has(box.dataset.capabilityId); });
        const wantPlaybooks = new Set(role.playbookIds || []);
        selectedPlaybooks.clear();
        wantPlaybooks.forEach((id) => selectedPlaybooks.add(id));
        syncCapabilityCards();
        syncSkillCards();
        requestModels(); // refresh the model datalist/prices for the (possibly new) provider
      } else {
        if (!byId('name').value.trim()) { byId('name').value = role.name; }
        if (!byId('icon').value.trim() && role.icon) { byId('icon').value = role.icon; }
        if (role.color && (!byId('color').value || byId('color').value === '#000000')) { byId('color').value = role.color; }
      }
      syncIconPreview();
      syncAgentTitle();
    }

    function modelOptionText(model) {
      const label = model.name && model.name !== model.id ? model.name + ' / ' + model.id : model.id;
      return model.price ? label + ' - ' + model.price : label;
    }

    let openModelPickerId = null;
    let activeModelOptionIndex = -1;

    function modelSourceSummary(models) {
      const sources = [...new Set(models.map((model) => model.source).filter(Boolean))];
      return sources.length ? sources.join(', ') : 'connection catalog';
    }

    function closeModelPicker() {
      if (!openModelPickerId) return;
      const input = byId(openModelPickerId);
      const menu = byId(openModelPickerId === 'model' ? 'modelOptions' : 'fallbackModelOptions');
      menu.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      openModelPickerId = null;
      activeModelOptionIndex = -1;
    }

    function chooseModel(inputId, id) {
      const input = byId(inputId);
      input.value = id;
      if (inputId === 'model') {
        modelEdited = true;
        selectedModel = id;
        syncToolProtocolAutoLabel();
        const provider = providers.find((candidate) => candidate.id === byId('provider').value);
        syncToolProtocolControl(provider);
        syncModelParamControls(provider);
      } else {
        selectedFallback = id;
      }
      markFormDirty();
      // A picked model is set without an input event; the compaction preview depends on its window and route.
      if (inputId === 'model') requestSmartCompactionPreview();
      closeModelPicker();
      input.focus();
    }

    // A native datalist filters against the input's current saved value before it opens, so a saved
    // codex-cli-default hides every gpt-* row. This explicit listbox opens unfiltered, then filters only
    // after the user types. The input remains free-form for custom model ids.
    function renderModelPicker(inputId, showAll) {
      const provider = providers.find((candidate) => candidate.id === byId('provider').value) || providers[0];
      const models = modelCatalog.get(provider?.id) || [];
      const input = byId(inputId);
      const menu = byId(inputId === 'model' ? 'modelOptions' : 'fallbackModelOptions');
      const query = showAll ? '' : input.value.trim().toLowerCase();
      const filtered = query
        ? models.filter((model) => (model.id + ' ' + (model.name || '')).toLowerCase().includes(query))
        : models;
      menu.replaceChildren();
      for (const model of filtered) {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'model-option';
        option.setAttribute('role', 'option');
        option.dataset.modelId = model.id;
        option.textContent = modelOptionText(model);
        if (model.source) {
          const source = document.createElement('span');
          source.className = 'model-option-source';
          source.textContent = model.source;
          option.appendChild(source);
        }
        option.addEventListener('mousedown', (event) => event.preventDefault());
        option.addEventListener('click', () => chooseModel(inputId, model.id));
        menu.appendChild(option);
      }
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = models.length ? 'No matching models. You can still use the typed model id.' : 'No models are available yet.';
        menu.appendChild(empty);
      }
      openModelPickerId = inputId;
      activeModelOptionIndex = -1;
      menu.hidden = false;
      input.setAttribute('aria-expanded', 'true');
    }

    function syncModels() {
      const providerId = byId('provider').value;
      const provider = providers.find((p) => p.id === providerId) || providers[0];
      const models = modelCatalog.get(provider?.id) || [];
      if (openModelPickerId) renderModelPicker(openModelPickerId, false);
      // Keep the chosen ids across re-renders (provider switch / live-price refresh).
      if (byId('model').value !== selectedModel) { byId('model').value = selectedModel || ''; }
      if (byId('fallbackModel').value !== selectedFallback) { byId('fallbackModel').value = selectedFallback || ''; }
      const details = byId('connectionDetails');
      if (details) {
        details.textContent = provider
          ? (provider.availability === 'coming-soon'
            ? (provider.availabilityMessage || (provider.name + ' is coming soon and is not available in this release.'))
            : 'Runtime: ' + (provider.runtimeLabel || 'Unknown') + '. Billing: ' +
              (provider.billingLabel || 'Unknown') + '. ' + (provider.privacySummary || '') + ' ' +
              (provider.capabilitySummary || ''))
          : '';
      }
      byId('claudeSubagentsField').hidden = provider?.claudeSubagentsAvailable !== true;
      syncModelParamControls(provider);
      syncCapabilityControls(provider);
      syncSkillPlaybookControls(provider);
      syncFolderAccessControls(provider);
      syncToolProtocolControl(provider);
      syncSmartModeControl(provider);
      syncMcpControls(provider);
      syncPmRoleControl(provider);
      syncToolProtocolAutoLabel();
      byId('metadataRedirect').textContent = metadataRedirects.get(providerId) || '';
      const loadButton = byId('loadCodexModels');
      // By the host's source kind, never by the display copy.
      const hasCodexAccountModels = models.some((model) => model.sourceKind === 'account');
      const canLoadCodexModels = provider?.modelLoadAction === 'codex-cli';
      const canLoadClaudeModels = provider?.modelLoadAction === 'claude-cli';
      const needsCodexLoad = canLoadCodexModels && !hasCodexAccountModels;
      const loadState = canLoadCodexModels || canLoadClaudeModels ? modelLoadStates.get(providerId) : undefined;
      loadButton.hidden = !canLoadCodexModels && !canLoadClaudeModels;
      loadButton.textContent = canLoadClaudeModels ? 'Refresh models from Claude' : hasCodexAccountModels ? 'Refresh models from Codex' : 'Load models from Codex';
      loadButton.disabled = loadState?.loading === true || loadingProviders.has(providerId);
      if (loadState?.loading) {
        byId('modelStatus').textContent = canLoadClaudeModels ? 'Checking Claude and loading models...' : 'Checking Codex and loading account models...';
      } else if (loadState?.outcome) {
        // The last load's outcome stays until the next load; an ordinary list request or response does not replace it.
        byId('modelStatus').textContent = loadState.outcome;
      } else if (loadingProviders.has(providerId)) {
        byId('modelStatus').textContent = 'Loading live models and prices...';
      } else if (needsCodexLoad) {
        byId('modelStatus').textContent = models.length + ' bundled model' + (models.length === 1 ? '' : 's') + '. Account models load from Codex.';
      } else if (loadedProviders.has(providerId)) {
        byId('modelStatus').textContent = models.length
          ? models.length + ' models · ' + modelSourceSummary(models) + '.'
          : 'No live models returned.';
      } else {
        byId('modelStatus').textContent = models.length
          ? models.length + ' models · ' + modelSourceSummary(models) + '.'
          : 'No models are available for this connection.';
      }
    }

    function syncModelParamControls(provider) {
      const contextWindowAvailable = provider?.contextWindowAvailable !== false;
      document.querySelectorAll('[data-model-connection="context-window"]').forEach((field) => {
        field.hidden = !contextWindowAvailable;
        field.querySelectorAll('input').forEach((control) => { control.disabled = !contextWindowAvailable; });
      });
      const contextNotice = byId('contextWindowCapabilityNotice');
      if (contextNotice) {
        contextNotice.textContent = contextWindowAvailable
          ? ''
          : 'This connection does not accept an explicit context-window override.';
      }
      const notice = byId('modelParamCapabilityNotice');
      const cli = provider?.toolProtocolAvailable === false;
      if (notice) notice.textContent = cli
        ? 'This CLI can carry Reasoning Effort. Other model parameters are saved for API connections.'
        : '';
      syncModelAdvancedBadge(provider);
    }

    function moveModelRoutingControls() {
      const target = byId('modelRoutingFields');
      const fallback = byId('fallbackModel').closest('.field');
      [byId('toolProtocolField'), fallback].filter(Boolean).forEach((field) => target.appendChild(field));
    }

    // Model fine-tuning belongs immediately after Model. The server template keeps its large advanced
    // subtree near the other disclosures; relocate that existing node once before the user can focus it.
    // This is a move, not a re-render, so controls and their listeners remain the same elements.
    let smartCompactionPreviewSeq = 0;
    let smartCompactionPreviewTimer = undefined;
    function syncSmartCompactionControls() {
      if (!smartCompactionView) return;
      const mode = byId('sc_mode').value;
      byId('sc_profile_field').hidden = mode !== 'smart';
      byId('sc_percent_field').hidden = mode !== 'custom';
      byId('sc_ceiling_field').hidden = mode !== 'custom';
      byId('sc_reset_custom').hidden = mode !== 'custom';
    }
    function fillCustomCompactionDefaults() {
      const defaults = smartCompactionView && smartCompactionView.customDefaults;
      if (!defaults) return;
      byId('sc_window_percent').value = String(defaults.windowPercent);
      byId('sc_ceiling_tokens').value = String(defaults.ceilingTokens);
    }
    function smartCompactionInputChanged(target) {
      if (!smartCompactionView || !target) return false;
      if (['role', 'provider', 'model', 'mp_context_window'].includes(target.id)) return true;
      return Boolean(target.closest && (target.closest('[data-smart-compaction-input]') || target.closest('[data-capability-id]')));
    }
    function requestSmartCompactionPreview() {
      if (!smartCompactionView) return;
      clearTimeout(smartCompactionPreviewTimer);
      smartCompactionPreviewTimer = setTimeout(() => {
        smartCompactionPreviewSeq += 1;
        vscode.postMessage({
          command: 'smartCompactionPreview',
          seq: smartCompactionPreviewSeq,
          form: {
            roleKey: byId('role').value,
            skillIds: [...document.querySelectorAll('[data-capability-id]:checked')].map((el) => el.dataset.capabilityId),
            providerId: byId('provider').value,
            model: byId('model').value,
            contextWindowTokens: byId('mp_context_window').value,
            mode: byId('sc_mode').value,
            profile: byId('sc_profile').value,
            windowPercent: byId('sc_window_percent').value,
            ceilingTokens: byId('sc_ceiling_tokens').value,
          },
        });
      }, 150);
    }
    function applySmartCompactionPreview(preview) {
      byId('smartCompactionSummary').textContent = preview.summary || '';
      byId('sc_rule').textContent = preview.rule || '';
      byId('sc_sizing').textContent = preview.sizing || '';
      byId('sc_sizing').hidden = !preview.sizing;
      byId('sc_warning').textContent = preview.warning || '';
      byId('sc_warning').hidden = !preview.warning;
      const auto = byId('sc_profile').querySelector('option[value=""]');
      if (auto && preview.autoLabel) auto.textContent = preview.autoLabel;
    }
    function focusRequestedSection() {
      if (focusSection === 'instructions') {
        focusInstructions(); return;
      }
      if (focusSection === 'tools') {
        const reviewTools = ${jsonForScript(view.importedReviewTools ?? [])};
        const control = reviewTools[0] && reviewTools[0] !== 'execute'
          ? Array.from(byId('capabilityChecks').querySelectorAll('[data-capability-tools]')).find(box =>
              box.dataset.capabilityTools.split(',').includes(reviewTools[0])) ?? byId('toolFullList').querySelector('summary')
          : byId('executePreference');
        control.scrollIntoView({ block: 'center' });
        control.focus();
        return;
      }
      if (focusSection !== 'smart-compaction') return;
      // The host rendered this group open because the user asked for it; the script only brings it into view.
      const group = byId('smartCompactionAdvanced');
      if (!group) return;
      group.scrollIntoView({ block: 'start' });
      byId('sc_mode').focus();
    }
    function focusInstructions() {
      byId('instructionsSection').scrollIntoView({ block: 'start' }); byId('systemPrompt').focus();
    }

    function positionModelAdvancedSection() {
      const modelAdvanced = byId('modelAdvanced');
      const instructions = byId('instructionsSection');
      const parent = instructions.parentElement;
      if (parent && typeof parent.insertBefore === 'function') {
        parent.insertBefore(modelAdvanced, instructions);
      }
    }

    function syncCapabilityControls(provider) {
      const supported = new Set(Array.isArray(provider?.supportedToolKeys) ? provider.supportedToolKeys : []);
      const skillsAvailable = provider?.skillsAvailable !== false;
      let unavailable = 0;
      document.querySelectorAll('[data-capability-id]').forEach((box) => {
        const required = String(box.dataset.capabilityTools || '').split(',').filter(Boolean);
        const available = skillsAvailable && required.every((tool) => supported.has(tool));
        box.disabled = !available;
        const limit = box.closest('label')?.querySelector('[data-capability-limit]');
        if (limit) limit.hidden = available;
        if (!available) {
          unavailable += 1;
        }
      });
      const notice = byId('capabilityNotice');
      if (notice) {
        notice.textContent = unavailable
          ? unavailable === 1
            ? 'One skill capability needs a different connection. Choose a supported connection to keep it.'
            : unavailable + ' skill capabilities need a different connection. Choose a supported connection to keep them.'
          : 'All listed skill capabilities are available on this connection.';
      }
      syncCapabilityCards();
    }

    function syncSkillPlaybookControls(provider) {
      const available = provider?.playbooksAvailable !== false;
      document.querySelectorAll('[data-playbook-id]').forEach((box) => { box.disabled = !available; });
      const notice = byId('skillCapabilityNotice');
      if (notice) {
        notice.textContent = available
          ? ''
          : 'This connection does not load UnodeAi Playbooks. Choose a connection that supports them to keep these selections.';
      }
      syncSkillCards();
    }

    function syncFolderAccessControls(provider) {
      const available = provider?.folderAccessAvailable !== false;
      document.querySelectorAll('[data-folder-add], [data-folder-browse], [data-folder-remove], [data-folder-path], [data-folder-permission]')
        .forEach((control) => { control.disabled = !available; });
      const summary = byId('folderAccessSummary');
      if (!available && summary) {
        summary.textContent = ${jsonForScript(view.importedFolderLimit === true)}
          ? 'This connection cannot start with the team file’s folder limits.'
          : 'Folder Access can’t limit what this connection reads. Your entries are kept.';
      }
      syncFolderAccessBadge(provider);
    }

    function syncToolProtocolControl(provider) {
      const available = provider?.toolProtocolAvailable !== false;
      byId('toolProtocol').disabled = !available;
      const notice = byId('toolProtocolCapabilityNotice');
      if (notice) {
        const model = byId('model').value.trim();
        notice.textContent = toolProtocolCapabilityNotice(model, available);
      }
    }

    function syncSmartModeControl(provider) {
      const available = provider?.smartModeAvailable !== false;
      byId('mp_tier').disabled = !available;
      const notice = byId('smartModeCapabilityNotice');
      if (notice) {
        notice.textContent = available ? '' : 'This connection does not use UnodeAi Smart Mode tiers.';
      }
    }

    function syncMcpControls(provider) {
      const available = provider?.mcpAvailable === true;
      document.querySelectorAll('[data-mcp-id]').forEach((box) => {
        box.disabled = !available || box.dataset.mcpPaused !== undefined;
      });
      document.querySelectorAll('button[data-command="addMcpServer"]').forEach((button) => { button.disabled = !available; });
      const notice = byId('mcpCapabilityNotice');
      if (notice) {
        notice.textContent = available
          ? 'MCP grants are available on this connection.'
          : 'MCP grants are unavailable on this connection. Choose a connection that supports them to keep these selections.';
      }
      syncMcpCards();
    }

    function syncMcpCards() {
      const fullList = byId('mcpChecks');
      const selectedList = byId('selectedMcpChecks');
      const boxes = [...document.querySelectorAll('[data-mcp-id]')];
      let selectedCount = 0;
      boxes.forEach((box) => {
        const row = box.closest('label');
        if (!row) return;
        if (box.checked) {
          selectedCount += 1;
          selectedList.appendChild(row);
        } else {
          fullList.appendChild(row);
        }
      });
      byId('selectedMcpHeading').textContent = selectedCount
        ? 'Selected MCP servers (' + selectedCount + ')'
        : 'Selected MCP servers (none)';
      byId('selectedMcpEmpty').hidden = selectedCount > 0;
      byId('mcpAdvancedHint').textContent = boxes.length - selectedCount + ' available; grants are explicit';
      const provider = providers.find((p) => p.id === byId('provider').value);
      setAdvancedBadge('mcpAdvancedSummary', provider?.mcpAvailable !== true && boxes.some((box) => box.checked)
        ? ['MCP servers'] : []);
    }

    function syncPmRoleControl(provider) {
      const pm = byId('role').querySelector('option[value="pm"]');
      if (pm) pm.disabled = provider?.coordinatorAvailable !== true;
    }

    function requestModels(allowRemote = false) {
      const providerId = byId('provider').value;
      const provider = providers.find((p) => p.id === providerId);
      if (!provider) return;
      if (provider.availability === 'coming-soon') {
        syncModels();
        byId('modelStatus').textContent = provider.availabilityMessage || 'This connection is coming soon and cannot be used yet.';
        return;
      }
      loadingProviders.add(providerId);
      syncModels();
      vscode.postMessage({ command: 'listModels', providerId, baseUrl: provider.baseUrl, allowRemote, roleKey: byId('role').value });
    }

    function syncFolderGrantStateFromDom() {
      document.querySelectorAll('[data-folder-row]').forEach((row) => {
        const grant = folderGrants.find((g) => g.id === row.dataset.folderRow);
        if (!grant) return;
        grant.path = row.querySelector('[data-folder-path]')?.value || '';
        grant.permission = row.querySelector('[data-folder-permission]')?.value === 'readwrite' ? 'readwrite' : 'read';
      });
    }

    // Only settings the user has chosen (or actual validation problems) warrant a badge.
    // Capability notices remain inside the sections; the disclosure state belongs to the user.
    function setAdvancedBadge(id, unused, validationMessage = '') {
      const summary = byId(id);
      if (!summary) return;
      const names = unused.join(', ');
      const unusedText = unused.length
        ? (names.length <= 30 ? names : unused.length + ' settings') + ' not used by this connection'
        : '';
      const message = [validationMessage, unusedText].filter(Boolean).join('; ');
      summary.hidden = !message;
      summary.textContent = message ? '⚠ ' + message : '';
    }

    const modelBadgeFields = [
      ['mp_temperature', 'Temperature'], ['mp_top_p', 'Top P'],
      ['mp_max_tokens', 'Max output tokens'], ['mp_presence_penalty', 'Presence penalty'],
      ['mp_frequency_penalty', 'Frequency penalty'], ['mp_response_format', 'Response format'],
      ['mp_thinking', 'Thinking'], ['mp_thinking_budget', 'Thinking budget'],
      ['mp_tool_choice', 'Tool choice'], ['mp_stream', 'Stream'], ['mp_stop', 'Stop sequences'],
    ];
    function syncModelAdvancedBadge(provider) {
      const unused = provider?.toolProtocolAvailable === false
        ? modelBadgeFields.filter(([id]) => byId(id).value.trim() !== ''
          && (id !== 'mp_temperature' || temperatureEdited || !initialTemperatureSeeded)).map(([, label]) => label)
        : [];
      if (provider?.smartModeAvailable === false && byId('mp_tier').value !== '') unused.push('Smart Mode tier');
      setAdvancedBadge('modelAdvancedSummary', unused);
    }

    let folderAccessHasValidationIssue = false;
    function syncFolderAccessBadge(provider) {
      const unavailable = provider?.folderAccessAvailable === false;
      const hasPath = [...document.querySelectorAll('[data-folder-path]')].some((input) => input.value.trim() !== '');
      setAdvancedBadge('folderAccessAdvancedSummary', unavailable && hasPath ? ['Folder grants'] : [],
        folderAccessHasValidationIssue ? 'Check Folder Access' : '');
    }

    function collectFolderAccess() {
      syncFolderGrantStateFromDom();
      return folderGrants
        .map((grant) => ({ path: String(grant.path || '').trim(), permission: grant.permission === 'readwrite' ? 'readwrite' : 'read' }))
        .filter((grant) => grant.path);
    }

    function requestFolderAccessValidation() {
      clearTimeout(folderValidationTimer);
      folderValidationTimer = setTimeout(() => {
        const seq = ++folderValidationSeq;
        vscode.postMessage({ command: 'validateFolderAccess', seq, payload: collectFolderAccess() });
      }, 180);
    }

    function addFolderGrant(path, permission) {
      folderGrants.push({
        id: 'folderGrant_' + (++folderGrantSeq),
        path: path || '',
        permission: permission === 'readwrite' ? 'readwrite' : 'read',
      });
      folderAccessDirty = true;
      markFormDirty();
      renderFolderAccess();
      requestFolderAccessValidation();
    }

    function renderFolderAccess() {
      const rows = byId('folderAccessRows');
      rows.replaceChildren();
      byId('folderAccessSummary').textContent = folderGrants.length
        ? folderGrants.length + ' folder grant' + (folderGrants.length === 1 ? '' : 's')
        : ${jsonForScript(view.importedFolderLimit === true)} ? 'Limited by the team file' : 'Inherit workspace default (full access)';
      for (const grant of folderGrants) {
        const row = document.createElement('div');
        row.className = 'folder-access-row';
        row.dataset.folderRow = grant.id;

        const pathField = document.createElement('div');
        pathField.className = 'field';
        const pathLabel = document.createElement('label');
        pathLabel.textContent = 'Folder path';
        const pathInput = document.createElement('input');
        pathInput.value = grant.path || '';
        pathInput.placeholder = 'src or C:\\\\path\\\\to\\\\folder';
        pathInput.dataset.folderPath = '1';
        pathField.append(pathLabel, pathInput);

        const permField = document.createElement('div');
        permField.className = 'field';
        const permLabel = document.createElement('label');
        permLabel.textContent = 'Permission';
        const perm = document.createElement('select');
        perm.dataset.folderPermission = '1';
        for (const option of [['read', 'Read'], ['readwrite', 'Read+Write']]) {
          const node = document.createElement('option');
          node.value = option[0];
          node.textContent = option[1];
          if (grant.permission === option[0]) node.selected = true;
          perm.appendChild(node);
        }
        permField.append(permLabel, perm);

        const browse = document.createElement('button');
        browse.className = 'btn';
        browse.type = 'button';
        browse.textContent = 'Browse...';
        browse.dataset.folderBrowse = grant.id;

        const remove = document.createElement('button');
        remove.className = 'btn';
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.dataset.folderRemove = grant.id;

        row.append(pathField, permField, browse, remove);
        rows.appendChild(row);
      }
      syncFolderAccessIssues();
    }

    function renderCommandNarrowing() {
      const inherited = !restrictCommands;
      document.querySelector('input[name="commandNarrowing"][value="inherit"]').checked = inherited;
      document.querySelector('input[name="commandNarrowing"][value="restrict"]').checked = !inherited;
      const summary = byId('commandNarrowingSummary');
      summary.textContent = inherited
        ? 'Inherit global command policy (' + (globalCommandPolicy.approvalMode || 'ask') + ').'
        : 'Restrict this agent to ' + selectedCommandTemplates.size + ' of ' + globalCommandTemplates.length + ' command template' + (globalCommandTemplates.length === 1 ? '' : 's') + ' allowed in this workspace. A selected command applies only in the shells named beside it.';
      byId('commandAccessAdvancedHint').textContent = inherited
        ? 'Inherits the global policy'
        : 'Restricts to ' + selectedCommandTemplates.size + ' selected command template' + (selectedCommandTemplates.size === 1 ? '' : 's');
      const list = byId('commandNarrowingList');
      list.replaceChildren();
      if (globalCommandTemplates.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'help';
        empty.textContent = 'No command templates are allowed in this workspace yet. Add them to unode.allowedCommands, or approve a command for the project, before selecting a narrower command set.';
        list.appendChild(empty);
      }
      for (const template of globalCommandTemplates) {
        const label = document.createElement('label');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.dataset.commandAllow = template;
        check.checked = selectedCommandTemplates.has(template);
        check.disabled = inherited;
        const text = document.createElement('code');
        text.textContent = template;
        const shells = document.createElement('span');
        shells.className = 'command-shells';
        const shellNames = globalCommandPolicy.templateShells && Array.isArray(globalCommandPolicy.templateShells[template])
          ? globalCommandPolicy.templateShells[template]
          : [];
        shells.textContent = shellNames.length ? shellNames.join(' · ') : '';
        label.append(check, text, shells);
        list.appendChild(label);
      }
    }

    function syncFolderAccessIssues() {
      syncFolderGrantStateFromDom();
      const out = [];
      const grants = folderGrants.map((grant) => ({
        path: String(grant.path || '').trim(),
        permission: grant.permission === 'readwrite' ? 'readwrite' : 'read',
      }));
      grants.forEach((grant, index) => {
        if (!grant.path) out.push('Folder row ' + (index + 1) + ' needs a path.');
      });
      const seen = new Map();
      for (const grant of grants) {
        if (!grant.path) continue;
        const key = grant.path.replace(/[\\\\/]+$/, '').toLowerCase();
        const prior = seen.get(key);
        if (prior && prior !== grant.permission) {
          out.push('Duplicate folder has conflicting permissions: ' + grant.path);
        }
        seen.set(key, grant.permission);
      }
      const readwrite = grants.filter((grant) => grant.permission === 'readwrite' && grant.path);
      const readOnly = grants.filter((grant) => grant.permission === 'read' && grant.path);
      for (const readGrant of readOnly) {
        const child = readGrant.path.replace(/[\\\\/]+$/, '').toLowerCase();
        const parent = readwrite.find((grant) => {
          const root = grant.path.replace(/[\\\\/]+$/, '').toLowerCase();
          return child !== root && (child.startsWith(root + '/') || child.startsWith(root + '\\\\'));
        });
        if (parent) {
          out.push('Read-only folder is inside a Read+Write folder: ' + readGrant.path);
        }
      }
      if (byId('provider').value === 'anthropic' && readwrite.length > 1) {
        out.push('Claude CLI can use at most one Read+Write folder. Keep one writable folder or switch extra rows to Read.');
      }
      const codexFolderNotice = 'Codex read-only sandbox does not confine reads to these folders: it can read any file your user account can read, and context may be sent to OpenAI.';
      if (byId('provider').value === 'codex' && grants.length) {
        out.push(codexFolderNotice);
      }
      if (!folderAccessDirty && Array.isArray(initialFolderAccessIssues)) {
        hostFolderAccessIssues.forEach((issue) => {
          if (issue && typeof issue.message === 'string') out.push(issue.message);
        });
      } else if (folderAccessDirty && Array.isArray(hostFolderAccessIssues)) {
        hostFolderAccessIssues.forEach((issue) => {
          if (issue && typeof issue.message === 'string') out.push(issue.message);
        });
      }
      const target = byId('folderAccessIssues');
      target.replaceChildren();
      [...new Set(out)].forEach((message) => {
        const item = document.createElement('div');
        item.className = 'folder-issue';
        item.textContent = message;
        target.appendChild(item);
      });
      folderAccessHasValidationIssue = out.length > 0;
      syncFolderAccessBadge(providers.find((p) => p.id === byId('provider').value));
    }

    function skillMatches(card) {
      const q = byId('skillSearch').value.trim().toLowerCase();
      const category = byId('categoryFilter').value;
      const role = byId('roleFilter').value;
      if (q && !card.dataset.search.includes(q)) return false;
      if (category && card.dataset.category !== category) return false;
      if (role && !card.dataset.roles.split(',').includes(role)) return false;
      return true;
    }

    function syncSkillCards() {
      const cards = [...document.querySelectorAll('[data-skill-id]')];
      const sort = byId('sortMode').value;
      cards.sort((a, b) => {
        const aSel = selectedPlaybooks.has(a.dataset.skillId) ? 1 : 0;
        const bSel = selectedPlaybooks.has(b.dataset.skillId) ? 1 : 0;
        if (sort === 'relevant' && aSel !== bSel) return bSel - aSel;
        if (sort === 'newest') return Number(b.dataset.index) - Number(a.dataset.index);
        if (sort === 'most-used') {
          const caps = Number(b.dataset.capabilities) - Number(a.dataset.capabilities);
          if (caps) return caps;
          const body = Number(b.dataset.hasBody) - Number(a.dataset.hasBody);
          if (body) return body;
        }
        return a.dataset.name.localeCompare(b.dataset.name);
      });
      const selectedGrid = byId('selectedSkillGrid');
      const searchMatches = byId('skillSearchMatches');
      const grid = byId('skillGrid');
      const hasFilter = Boolean(byId('skillSearch').value.trim() || byId('categoryFilter').value || byId('roleFilter').value);
      let selectedCount = 0;
      let matchingUnselectedCount = 0;
      cards.forEach((card) => {
        const selected = selectedPlaybooks.has(card.dataset.skillId);
        const matches = skillMatches(card);
        card.classList.toggle('selected', selected);
        const box = card.querySelector('input[type="checkbox"]');
        box.checked = selected;
        box.disabled = providers.find((provider) => provider.id === byId('provider').value)?.skillsAvailable === false;
        if (selected) {
          selectedCount += 1;
          card.hidden = false;
          selectedGrid.appendChild(card);
        } else if (hasFilter && matches) {
          matchingUnselectedCount += 1;
          card.hidden = false;
          searchMatches.appendChild(card);
        } else {
          card.hidden = hasFilter && !matches;
          grid.appendChild(card);
        }
      });
      searchMatches.hidden = !hasFilter || matchingUnselectedCount === 0;
      byId('selectedPlaybooksHeading').textContent = selectedCount
        ? 'Selected playbooks (' + selectedCount + ')'
        : 'Selected playbooks (none)';
      byId('selectedPlaybooksEmpty').hidden = selectedCount > 0;
      byId('skillFullListHint').textContent = cards.length - selectedCount + ' available; usually left unselected';
      syncPreview();
    }

    function syncCapabilityCards() {
      const fullList = byId('capabilityChecks');
      const selectedList = byId('selectedCapabilityChecks');
      const boxes = [...document.querySelectorAll('[data-capability-id]')];
      let selectedCount = 0;
      boxes.forEach((box) => {
        const row = box.closest('label');
        if (!row) return;
        if (box.checked) {
          selectedCount += 1;
          selectedList.appendChild(row);
        } else {
          fullList.appendChild(row);
        }
      });
      byId('selectedToolsHeading').textContent = selectedCount
        ? 'Selected tools (' + selectedCount + ')'
        : 'Selected tools (none)';
      byId('selectedToolsEmpty').hidden = selectedCount > 0;
      byId('toolFullListHint').textContent = boxes.length - selectedCount + ' available; usually left unselected';
      syncToolWidening(boxes);
    }

    // A saved agent keeps its tools through a save here (v0.9.102): a capability ticked in this save adds its
    // tools, an unticked one takes away only what nothing kept still gives. The form says what the save adds
    // before the person presses Save.
    function syncToolWidening(boxes) {
      const notice = byId('toolWidening');
      const labels = { read: 'read files', write: 'write files', execute: 'run commands',
        delegate: 'assign work to other agents', search: 'search files', message: 'send messages' };
      const granted = new Map();
      boxes.filter((box) => box.checked && !(savedTools && initialSkillIds.has(box.dataset.capabilityId))).forEach((box) => {
        String(box.dataset.capabilityTools || '').split(',').filter(Boolean).forEach((tool) => {
          const names = granted.get(tool) || [];
          names.push(box.dataset.capabilityName);
          granted.set(tool, names);
        });
      });
      const role = roles.find((entry) => entry.id === byId('role').value);
      const preference = byId('executePreference').value;
      const provider = providers.find((entry) => entry.id === byId('provider').value);
      const fileBlocks = ${jsonForScript(view.importedToolBlocks ?? {})};
      const capabilityTools = [...granted.keys()];
      byId('executePreferenceHelp').textContent = preference === 'deny' && provider?.connectionId === 'codex-cli'
        ? ${jsonForScript(view.importedTeam === true)} ? 'Choose another connection to keep Run commands off.'
          : 'Run commands can’t be saved as Off on this connection.\\nChoose another connection to use Off.'
        : ${jsonForScript(view.importedCommandsLocked === true)} ? 'The team file keeps Run commands off for this agent.'
        : 'A capability, not permission to run any command. Commands approval, workspace trust and task limits still apply. Off stops the current agent; it does not replay its task.';
      if (role?.commandToolDefaults) {
        for (const tool of role.commandToolDefaults.deniedTools) if (tool !== 'execute') granted.delete(tool);
        granted.delete('execute');
        if (preference === 'template' || preference === 'allow' || !preference && savedTools?.includes('execute')) granted.set('execute', []);
      }
      const toolLabel = (tool) => labels[tool] || tool;
      const added = savedTools ? [...granted.keys()].filter((tool) => !savedTools.includes(tool)) : [];
      const order = Object.keys(labels);
      added.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      const effective = added.filter((tool) => !Object.hasOwn(fileBlocks, tool));
      const keepOff = [...new Set([...capabilityTools, ...added])].map((tool) => fileBlocks[tool]).filter(Boolean);
      const join = (items) => items.length < 3 ? items.join(' and ') : items.slice(0, -1).join(', ') + ', and ' + items.at(-1);
      const names = [...new Set(effective.flatMap((tool) => granted.get(tool)))].sort().map((name) => '“' + name + '”');
      const advice = join([...(names.length ? ['untick ' + join(names)] : []),
        ...(effective.includes('execute') && role?.commandToolDefaults ? ['set Run commands to Off'] : [])]);
      const widening = effective.length ? 'Saving also lets this agent ' + join(effective.map(toolLabel))
        + '. To prevent this, ' + advice + '.' : '';
      notice.textContent = [widening, ...keepOff].filter(Boolean).join('\\n');
      notice.hidden = !notice.textContent;
    }

    function syncPreview() {
      byId('playbookCount').textContent = String(selectedPlaybooks.size);
      const selected = [...document.querySelectorAll('[data-skill-id]')].filter((card) => selectedPlaybooks.has(card.dataset.skillId));
      const renderInto = (target, emptyText, withSummary) => {
        const node = byId(target);
        node.replaceChildren();
        if (!selected.length) {
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = emptyText;
          node.appendChild(empty);
          return;
        }
        selected.forEach((card) => {
          const item = document.createElement('div');
          item.className = 'selected-item';
          const title = document.createElement('div');
          title.className = 'skill-title';
          title.textContent = card.dataset.label;
          item.appendChild(title);
          if (withSummary) {
            const summary = document.createElement('div');
            summary.className = 'meta';
            summary.textContent = card.dataset.summary;
            item.appendChild(summary);
          }
          node.appendChild(item);
        });
      };
      renderInto('selectedPlaybooks', 'No playbooks attached yet.', false);
      renderInto('includesPreview', 'Includes: no playbooks yet.', true);
    }

    document.addEventListener('click', (event) => {
      if (event.target.closest('#loadCodexModels')) {
        const providerId = byId('provider').value;
        const provider = providers.find((candidate) => candidate.id === providerId);
        if (!provider?.modelLoadAction) return;
        requestedModelLoads.add(providerId);
        applyModelLoadState(providerId, { loading: true, outcome: modelLoadStates.get(providerId)?.outcome });
        byId('modelStatus').textContent = provider.modelLoadAction === 'claude-cli'
          ? 'Checking Claude and loading models...' : 'Checking Codex and loading account models...';
        byId('loadCodexModels').disabled = true;
        vscode.postMessage({ command: 'loadModels', providerId, roleKey: byId('role').value });
        return;
      }
      if (event.target.closest('#roleSwitchRestore')) {
        if (stashedPrompt !== null) {
          byId('systemPrompt').value = stashedPrompt;
          roleTemplateAdopted = false; // it is the user's text again, not the role template
          stashedPrompt = null;
        }
        byId('roleSwitchNotice').hidden = true;
        return;
      }
      if (event.target.closest('#sc_reset_custom')) {
        fillCustomCompactionDefaults();
        markFormDirty();
        requestSmartCompactionPreview();
        return;
      }
      const commandButton = event.target.closest('button[data-command]');
      if (commandButton) {
        vscode.postMessage({ command: commandButton.dataset.command });
        return;
      }
      const promptTemplateAction = event.target.closest('button[data-prompt-template-action]');
      if (promptTemplateAction) {
        vscode.postMessage({ command: 'promptTemplateAction', action: promptTemplateAction.dataset.promptTemplateAction });
        return;
      }
      const folderBrowse = event.target.closest('button[data-folder-browse]');
      if (folderBrowse) {
        vscode.postMessage({ command: 'pickFolderAccessFolder', rowId: folderBrowse.dataset.folderBrowse });
        return;
      }
      const folderRemove = event.target.closest('button[data-folder-remove]');
      if (folderRemove) {
        const id = folderRemove.dataset.folderRemove;
        const index = folderGrants.findIndex((grant) => grant.id === id);
        if (index >= 0) folderGrants.splice(index, 1);
        folderAccessDirty = true;
        markFormDirty();
        renderFolderAccess();
        requestFolderAccessValidation();
        return;
      }
      if (event.target.closest('button[data-folder-add]')) {
        addFolderGrant('', 'read');
        return;
      }
      const nativeSwitch = event.target.closest('button[data-native-image-switch]');
      if (nativeSwitch) {
        vscode.postMessage({ command: 'setNativeImageSwitch', payload: nativeSwitch.dataset.nativeImageSwitch });
        return;
      }
      const mediaPicker = event.target.closest('button[data-media-capability]');
      if (mediaPicker) {
        vscode.postMessage({ command: 'chooseMediaModel', payload: mediaPicker.dataset.mediaCapability });
        return;
      }
      const iconButton = event.target.closest('button[data-icon]');
      if (iconButton) {
        byId('icon').value = iconButton.dataset.icon || '';
        iconChosenByUser = true;
        markFormDirty();
        syncIconPreview();
        return;
      }
      if (event.target.closest('#saveButton')) {
        byId('saveProblem').textContent = '';
        const subagents = byId('claudeSubagents');
        const selectedProvider = providers.find(p => p.id === byId('provider').value);
        const disableNativeSubagents = selectedProvider?.claudeSubagentsAvailable === true && !${jsonForScript(initial.subagentsForcedOff)}
          ? subagents.value === 'off' : undefined;
        const publicSearch = ${jsonForScript(view.publicSearchAvailable === true)} ? byId('publicSearch').value : undefined;
        const media = {};
        for (const feature of mediaFeatures) {
          const select = byId('media_' + feature);
          if (!select) continue;
          if (select.value === 'specified' && (typeof mediaModels[feature] !== 'object' || isNativeImageBinding(mediaModels[feature]))) {
            const problem = 'Choose a connection and model.';
            byId('media_' + feature + '_status').textContent = problem;
            showSaveProblem(problem, select);
            return;
          }
          media[feature] = select.value === 'specified' ? mediaModels[feature]
            : select.value === 'codex-native' ? { ...codexNativeImage } : select.value;
        }
        const modelParamValue = (id) => byId(id).value;
        const payload = {
          id: ${jsonForScript(initial.id)},
          name: byId('name').value,
          roleKey: byId('role').value,
          roleTemplateAdopted,
          ...(executePreferenceTouched && roles.find((role) => role.id === byId('role').value)?.commandToolDefaults
            ? { executePreference: byId('executePreference').value } : {}),
          // Send the text a role switch replaced, so the host can retain it as Undo. Holding it only here
          // meant it died with the panel — for a new agent that was the ONLY copy of the user's prompt.
          roleSwitchStashedPrompt: stashedPrompt || undefined,
          customRole: byId('customRole').value,
          icon: byId('icon').value,
          // Whether the value above is a CHOICE or just what this panel typed in on the user's behalf.
          // A role switch fills the field with the role's default, so the value alone cannot tell the
          // host which it is — and without that, a new agent silently keeps a duplicate icon.
          iconExplicit: iconChosenByUser,
          color: byId('color').value,
          providerId: byId('provider').value,
          model: byId('model').value,
          modelEdited,
          ...(Object.keys(media).length ? { mediaModels: media } : {}),
          ...(publicSearch ? { publicSearch } : {}),
          ...(disableNativeSubagents !== undefined ? { disableNativeSubagents } : {}),
          fallbackModel: byId('fallbackModel').value || undefined,
          toolProtocol: byId('toolProtocol').value,
          systemPrompt: byId('systemPrompt').value,
          temperatureEdited,
          modelParams: {
            temperature: modelParamValue('mp_temperature'),
            top_p: modelParamValue('mp_top_p'),
            max_tokens: modelParamValue('mp_max_tokens'),
            reasoning_effort: modelParamValue('mp_reasoning_effort'),
            presence_penalty: modelParamValue('mp_presence_penalty'),
            frequency_penalty: modelParamValue('mp_frequency_penalty'),
            response_format: modelParamValue('mp_response_format'),
            thinking_type: modelParamValue('mp_thinking'),
            thinking_budget_tokens: modelParamValue('mp_thinking_budget'),
            tool_choice: modelParamValue('mp_tool_choice'),
            stream: modelParamValue('mp_stream'),
            stop: modelParamValue('mp_stop'),
          },
          contextWindowTokens: byId('mp_context_window').value,
          tier: byId('mp_tier').value,
          folderAccess: collectFolderAccess(),
          commandNarrowing: restrictCommands ? {
            approvalMode: 'allowlist',
            allowedCommands: [...selectedCommandTemplates],
          } : undefined,
          smartCompaction: smartCompactionView ? {
            mode: byId('sc_mode').value,
            profile: byId('sc_profile').value,
            windowPercent: byId('sc_window_percent').value,
            ceilingTokens: byId('sc_ceiling_tokens').value,
          } : undefined,
          skillIds: [...document.querySelectorAll('[data-capability-id]:checked')].map((el) => el.dataset.capabilityId),
          playbooks: [...selectedPlaybooks],
          mcpServers: [...document.querySelectorAll('[data-mcp-id]:checked')].map((el) => el.dataset.mcpId),
        };
        vscode.postMessage({ command: 'save', payload, formToken });
      }
    });

    document.addEventListener('change', (event) => {
      if (event.target.id === 'executePreference') {
        executePreferenceTouched = !!event.target.value; syncCapabilityCards(); return;
      }
      const playbook = event.target.closest('[data-playbook-id]');
      if (playbook) {
        if (playbook.checked) selectedPlaybooks.add(playbook.dataset.playbookId);
        else selectedPlaybooks.delete(playbook.dataset.playbookId);
        syncSkillCards();
        return;
      }
      const capability = event.target.closest('[data-capability-id]');
      if (capability) {
        syncCapabilityCards();
        return;
      }
      const mcp = event.target.closest('[data-mcp-id]');
      if (mcp) {
        if (mcp.checked) selectedMcp.add(mcp.dataset.mcpId);
        else selectedMcp.delete(mcp.dataset.mcpId);
        syncMcpCards();
        return;
      }
      if (event.target.id === 'role') {
        // Do NOT gate this on window.confirm(). A VS Code webview stubs out confirm/alert/prompt, so it
        // returns undefined — which read as "the user cancelled" and snapped the dropdown straight back to
        // the previous role. The role could never be changed at all. Instead the switch always applies (that
        // is what picking a role means) and any text we replaced is offered back with one click.
        const nextRole = roles.find((r) => r.id === byId('role').value);
        const previousPrompt = byId('systemPrompt').value;
        const previousRole = roles.find((r) => r.id === lastRoleKey);
        // Worth rescuing only if it is text the user actually owns: non-empty and not simply the outgoing
        // role's own untouched template.
        const wasEdited = previousPrompt.trim() !== ''
          && previousPrompt !== (previousRole ? (previousRole.systemPrompt || '') : '');
        syncRoleDefaults(true, Boolean(nextRole));
        if (nextRole && wasEdited && byId('systemPrompt').value !== previousPrompt) {
          stashedPrompt = previousPrompt;
          byId('roleSwitchNoticeText').textContent =
            'Instructions were replaced with the ' + nextRole.name + ' template. Your previous text is one click away.';
          byId('roleSwitchNotice').hidden = false;
        }
        lastRoleKey = byId('role').value;
        syncTierDefaultLabel();
        syncToolProtocolAutoLabel();
      }
      if (event.target.id === 'provider') {
        // New provider → drop the previous provider's model so it can't be saved against this one.
        selectedModel = '';
        modelEdited = false;
        byId('model').value = '';
        requestModels(true);
        syncToolProtocolAutoLabel();
        syncFolderAccessIssues();
        syncNativeImageChoice();
      }
      if (event.target.id === 'media_imageGeneration') syncNativeImageChoice();
      if (event.target.id === 'media_imageGeneration' || event.target.id === 'media_transcription') {
        const select = event.target;
        const hint = byId(select.id + '_hint');
        const help = mediaChoiceHelp[select.value] || '';
        select.title = help;
        hint.textContent = help;
        hint.hidden = !help;
      }
      if (event.target.closest('[data-folder-row]')) {
        folderAccessDirty = true;
        syncFolderAccessIssues();
        requestFolderAccessValidation();
      }
      if (event.target.matches('input[name="commandNarrowing"]')) {
        restrictCommands = event.target.value === 'restrict';
        renderCommandNarrowing();
      }
      if (event.target.matches('[data-command-allow]')) {
        const template = event.target.dataset.commandAllow;
        if (template) {
          if (event.target.checked) selectedCommandTemplates.add(template);
          else selectedCommandTemplates.delete(template);
          renderCommandNarrowing();
        }
      }
      // Remember a manual model choice so re-renders (search/price refresh) keep it.
      if (event.target.id === 'model') {
        selectedModel = byId('model').value;
        syncToolProtocolAutoLabel();
        syncToolProtocolControl(providers.find((provider) => provider.id === byId('provider').value));
        syncModelParamControls(providers.find((provider) => provider.id === byId('provider').value));
      }
      if (event.target.id === 'fallbackModel') selectedFallback = byId('fallbackModel').value;
      if (event.target.id === 'sc_mode') {
        // First choice of Custom copies the policy file's starting values; they are then this agent's own.
        if (byId('sc_mode').value === 'custom' && !byId('sc_window_percent').value && !byId('sc_ceiling_tokens').value) {
          fillCustomCompactionDefaults();
        }
        syncSmartCompactionControls();
      }
      if (event.target.id === 'mp_tier' || modelBadgeFields.some(([id]) => id === event.target.id)) {
        syncModelAdvancedBadge(providers.find((p) => p.id === byId('provider').value));
      }
      if (smartCompactionInputChanged(event.target)) requestSmartCompactionPreview();
    });
    document.addEventListener('input', (event) => {
      if (event.target.id === 'name') syncAgentTitle();
      if (event.target.id === 'mp_tier' || modelBadgeFields.some(([id]) => id === event.target.id)) {
        syncModelAdvancedBadge(providers.find((p) => p.id === byId('provider').value));
      }
      if (event.target.dataset?.folderPath !== undefined) {
        syncFolderAccessBadge(providers.find((p) => p.id === byId('provider').value));
      }
      if (smartCompactionInputChanged(event.target)) requestSmartCompactionPreview();
    });
    ['skillSearch', 'categoryFilter', 'roleFilter', 'sortMode'].forEach((id) => byId(id).addEventListener('input', syncSkillCards));
    ['categoryFilter', 'roleFilter', 'sortMode'].forEach((id) => byId(id).addEventListener('change', syncSkillCards));
    byId('skillFullList').addEventListener('toggle', () => {
      if (!byId('skillFullList').open) return;
      ['skillSearch', 'categoryFilter', 'roleFilter'].forEach((id) => { byId(id).value = ''; });
      syncSkillCards();
    });
    // Track the chosen ids as the user types/picks in the model comboboxes (so re-renders keep them).
    byId('model').addEventListener('input', () => {
      modelEdited = true;
      selectedModel = byId('model').value;
      if (openModelPickerId === 'model') renderModelPicker('model', false);
      syncToolProtocolAutoLabel();
      syncToolProtocolControl(providers.find((provider) => provider.id === byId('provider').value));
      syncModelParamControls(providers.find((provider) => provider.id === byId('provider').value));
    });
    byId('fallbackModel').addEventListener('input', () => {
      selectedFallback = byId('fallbackModel').value;
      if (openModelPickerId === 'fallbackModel') renderModelPicker('fallbackModel', false);
    });
    for (const inputId of ['model', 'fallbackModel']) {
      const input = byId(inputId);
      input.addEventListener('focus', () => renderModelPicker(inputId, true));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { closeModelPicker(); return; }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return;
        const menu = byId(inputId === 'model' ? 'modelOptions' : 'fallbackModelOptions');
        if (menu.hidden) renderModelPicker(inputId, true);
        const options = [...menu.querySelectorAll('.model-option')];
        if (options.length === 0) return;
        if (event.key === 'Enter' && activeModelOptionIndex >= 0) {
          event.preventDefault();
          chooseModel(inputId, options[activeModelOptionIndex].dataset.modelId || '');
          return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          activeModelOptionIndex = event.key === 'ArrowDown'
            ? (activeModelOptionIndex + 1) % options.length
            : (activeModelOptionIndex - 1 + options.length) % options.length;
          options.forEach((option, index) => option.classList.toggle('active', index === activeModelOptionIndex));
          options[activeModelOptionIndex].scrollIntoView({ block: 'nearest' });
        }
      });
    }
    document.querySelectorAll('[data-open-model-picker]').forEach((button) => button.addEventListener('click', () => {
      const inputId = button.dataset.openModelPicker;
      if (inputId) {
        byId(inputId).focus();
        renderModelPicker(inputId, true);
      }
    }));
    document.addEventListener('pointerdown', (event) => {
      if (openModelPickerId && !event.target.closest('[data-model-combobox]')) closeModelPicker();
    });
    window.addEventListener('message', (event) => {
      if (event.data?.command === 'focusInstructions') { focusInstructions(); return; }
      const msg = event.data;
      if (!msg) {
        return;
      }
      if (msg.command === 'saveProblem') {
        const field = msg.field === 'folderAccessRows'
          ? byId('folderAccessRows').querySelector('[data-folder-path]') : msg.field && byId(msg.field);
        showSaveProblem(msg.text, field);
        return;
      }
      // Codex's audit of a1f90731, F1: the native image switch's new state changes only its own line and the status
      // of the Codex native choice; nothing else in the form is touched.
      if (msg.command === 'nativeImageSwitchState' && typeof msg.on === 'boolean' && typeof msg.text === 'string' && typeof msg.codexStatus === 'string') {
        const text = byId('native_image_switch_text');
        const button = byId('native_image_switch_button');
        if (text) text.textContent = msg.text;
        if (button) {
          button.dataset.nativeImageSwitch = msg.on ? 'off' : 'on';
          button.textContent = msg.on ? 'Turn off' : 'Turn on';
        }
        nativeImageStatus.codex = msg.codexStatus;
        syncNativeImageChoice();
        return;
      }
      if (msg.command === 'mediaModelPicked') {
        const feature = msg.capability === 'image-generation' ? 'imageGeneration' : 'transcription';
        const select = byId('media_' + feature);
        if (!select || !msg.model) return;
        mediaModels[feature] = msg.model;
        select.value = 'specified';
        byId('media_' + feature + '_status').textContent = msg.model.connectionId + ' · ' + msg.model.modelId
          + (feature === 'transcription' ? ' · ' + transcriptionMethodLabels[msg.model.method || 'transcription-endpoint'] : '');
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
      if (msg.command === 'iconPicked' && typeof msg.icon === 'string') {
        byId('icon').value = msg.icon;
        iconChosenByUser = true;
        markFormDirty();
        syncIconPreview();
        return;
      }
      if (msg.command === 'folderAccessFolderPicked' && typeof msg.rowId === 'string' && typeof msg.path === 'string') {
        const grant = folderGrants.find((g) => g.id === msg.rowId);
        if (grant) {
          grant.path = msg.path;
          folderAccessDirty = true;
          markFormDirty();
          renderFolderAccess();
          requestFolderAccessValidation();
        }
        return;
      }
      if (msg.command === 'refreshSmartCompactionPreview') {
        requestSmartCompactionPreview();
        return;
      }
      if (msg.command === 'smartCompactionPreview' && typeof msg.seq === 'number' && msg.preview) {
        if (msg.seq === smartCompactionPreviewSeq) applySmartCompactionPreview(msg.preview);
        return;
      }
      if (msg.command === 'folderAccessIssues' && typeof msg.seq === 'number' && Array.isArray(msg.issues)) {
        if (msg.seq === folderValidationSeq) {
          hostFolderAccessIssues = msg.issues;
          syncFolderAccessIssues();
        }
        return;
      }
      if (msg.command === 'managedPolicyStatus' && Array.isArray(msg.lines)) {
        const status = byId('managedPolicyStatus');
        if (status) { status.textContent = msg.lines.join(' '); status.hidden = !status.textContent; }
        const commands = byId('managedCommandStatus');
        if (commands) { commands.textContent = msg.commands || ''; commands.hidden = !commands.textContent; }
      }
      if (msg.command === 'mcpServers' && Array.isArray(msg.servers)) {
        const container = document.getElementById('mcpChecks');
        const selectedContainer = document.getElementById('selectedMcpChecks');
        if (!container || !selectedContainer) { return; }
        const refresh = msg.grantRefresh;
        if (refresh && refresh.previousToken !== formToken) return;
        const checked = new Set([...document.querySelectorAll('[data-mcp-id]:checked')].map((el) => el.dataset.mcpId));
        if (refresh) {
          // Adopt external grant changes and retain any independent checkbox edits.
          const current = new Set(refresh.current);
          const previous = new Set(refresh.previous);
          for (const id of previous) if (!current.has(id)) checked.delete(id);
          for (const id of current) if (!previous.has(id)) checked.add(id);
        }
        container.replaceChildren();
        selectedContainer.replaceChildren();
        if (msg.servers.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = 'No MCP servers registered yet.';
          container.appendChild(empty);
        }
        for (const s of msg.servers) {
          const label = document.createElement('label');
          label.className = 'check';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.dataset.mcpId = s.id;
          cb.checked = !s.paused && checked.has(s.id);
          if (s.paused) cb.dataset.mcpPaused = '';
          const span = document.createElement('span');
          const title = document.createElement('span');
          title.className = 'skill-title';
          title.textContent = s.name;
          const meta = document.createElement('span');
          meta.className = 'meta';
          meta.textContent = ' ' + (s.transport || '') + (s.connected ? ' / connected' : '') + (s.requiresApproval ? ' / approval' : '') + (s.paused ? ' / paused: review with Grant to… in Marketplace' : '');
          span.append(title, meta);
          label.append(cb, span);
          container.appendChild(label);
        }
        syncMcpControls(providers.find(p => p.id === byId('provider').value));
        if (refresh) {
          formToken = refresh.token;
          const banner = byId('memberAddedResult');
          if (banner) banner.hidden = true;
          const notice = byId('mcpGrantRefreshNotice');
          notice.textContent = 'Integration access changed. Your other edits are still here.';
          notice.hidden = false;
          focusInstructions();
        }
        return;
      }
      if (msg.command === 'metadataRedirect' && typeof msg.providerId === 'string') {
        metadataRedirects.set(msg.providerId, msg.text);
        if (msg.providerId === byId('provider').value) byId('metadataRedirect').textContent = msg.text || '';
        return;
      }
      if ((msg.command === 'modelsLoaded' || msg.command === 'modelLoadFailed') && typeof msg.providerId === 'string') {
        if (msg.command === 'modelsLoaded' && Array.isArray(msg.models)) {
          loadedProviders.add(msg.providerId);
          modelCatalog.set(msg.providerId, msg.models.filter((model) => model && typeof model.id === 'string'));
        }
        applyModelLoadState(msg.providerId, msg.loadState);
        if (msg.providerId === byId('provider').value) {
          acceptRecommendedModel(msg);
          syncModels();
          if (msg.command === 'modelsLoaded') renderModelPicker('model', true);
        }
        return;
      }
      if (msg.command !== 'models' || typeof msg.providerId !== 'string' || !Array.isArray(msg.models)) {
        return;
      }
      const activeProvider = byId('provider').value;
      loadingProviders.delete(msg.providerId);
      loadedProviders.add(msg.providerId);
      modelCatalog.set(msg.providerId, msg.models.filter((model) => model && typeof model.id === 'string'));
      if (!requestedModelLoads.has(msg.providerId)) applyModelLoadState(msg.providerId, msg.loadState);
      if (msg.providerId === activeProvider) {
        acceptRecommendedModel(msg);
        syncModels();
      }
    });

    function acceptRecommendedModel(msg) {
      if (!editingMember && !modelEdited && msg.roleKey === byId('role').value && typeof msg.recommended === 'string') {
        selectedModel = msg.recommended;
      }
    }

    function syncAgentTitle() {
      const name = byId('name').value.trim();
      const heading = ${jsonForScript(view.mode === 'edit' ? 'Edit Agent' : 'Build an Agent')};
      const title = byId('agentTitle');
      title.title = title.textContent = heading + (name ? ' — ' + name : '');
    }

    moveModelRoutingControls();
    positionModelAdvancedSection();
    syncRoleDefaults();
    syncTierDefaultLabel();
    requestModels();
    syncSkillCards();
    syncMcpCards();
    renderFolderAccess();
    renderCommandNarrowing();
    byId('icon').addEventListener('input', () => { iconChosenByUser = true; syncIconPreview(); });
    byId('mp_temperature').addEventListener('input', () => { temperatureEdited = true; });
    document.addEventListener('input', markFormDirty);
    document.addEventListener('change', markFormDirty);
    syncToolProtocolAutoLabel();
    syncIconPreview();
    syncSmartCompactionControls();
    requestSmartCompactionPreview();
    syncSaveBarHeight();
    focusRequestedSection();
  </script>
</body>
</html>`, defaultLabels, initialRoleDefaultTier, initial.model);
}

function withAgentBuilderDefaultLabels(
  html: string,
  defaults: ModelParamDefaultLabels,
  roleDefaultTier: string,
  model: string
): string {
  let out = html;
  out = replaceBlankOption(out, 'mp_reasoning_effort', formatModelParamDefaultLabel(defaults.reasoningEffort));
  out = replaceBlankOption(out, 'mp_thinking', formatModelParamDefaultLabel(defaults.thinking));
  out = replaceBlankOption(out, 'mp_stream', formatModelParamDefaultLabel(defaults.stream));
  out = replaceBlankOption(out, 'mp_tier', `Use role default — ${roleDefaultTier}`);
  out = replaceOption(out, 'toolProtocol', 'auto', toolProtocolAutoLabel(model));
  out = replacePlaceholder(out, 'mp_temperature', formatModelParamDefaultLabel(defaults.temperature));
  out = replacePlaceholder(out, 'mp_top_p', formatModelParamDefaultLabel(defaults.topP));
  out = replacePlaceholder(out, 'mp_max_tokens', formatModelParamDefaultLabel(defaults.maxTokens));
  out = replacePlaceholder(out, 'mp_presence_penalty', formatModelParamDefaultLabel(defaults.presencePenalty));
  out = replacePlaceholder(out, 'mp_frequency_penalty', formatModelParamDefaultLabel(defaults.frequencyPenalty));
  out = replacePlaceholder(out, 'mp_thinking_budget', formatModelParamDefaultLabel(PROVIDER_DEFAULT_MODEL_PARAM_LABEL));
  out = replacePlaceholder(out, 'mp_tool_choice', formatModelParamDefaultLabel(defaults.toolChoice));
  out = replacePlaceholder(out, 'mp_context_window', defaults.contextWindow);
  out = replacePlaceholder(out, 'mp_stop', formatModelParamDefaultLabel(defaults.stop));
  return out;
}

function replaceBlankOption(html: string, selectId: string, label: string): string {
  return replaceOption(html, selectId, '', label);
}

function replaceOption(html: string, selectId: string, value: string, label: string): string {
  const re = new RegExp(`(<select id="${escapeRegExp(selectId)}"[\\s\\S]*?<option value="${escapeRegExp(value)}"[^>]*>)[^<]*(</option>)`);
  return html.replace(re, `$1${esc(label)}$2`);
}

function replacePlaceholder(html: string, id: string, placeholder: string): string {
  const re = new RegExp(`(<(?:input|textarea) id="${escapeRegExp(id)}"[^>]*placeholder=")[^"]*(")`);
  return html.replace(re, `$1${escAttr(placeholder)}$2`);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function toolProtocolAutoLabel(model: string | undefined): string {
  const target = model && model.trim() ? model.trim() : 'this model';
  return `Auto — native for ${target}`;
}

export function toolProtocolCapabilityNotice(model: string | undefined, available = true): string {
  if (!available) {
    return "This connection does not use UnodeAi's Native/XML tool-calling setting.";
  }
  if (capabilityProfile({ connectionId: 'builder-preview', modelId: model ?? '' }).protocol.effective.value.knownNativeToolLeakRisk) {
    return 'This model starts with native tool calling. If it emits a tool call as text, UnodeAi switches to XML once for this session; the first tool use may visibly retry, and tool following may be weaker.';
  }
  return '';
}

/**
 * What a per-agent command narrowing may select: the configured templates and the project approvals, each with the
 * shells it is allowed in. A selected template applies only in those shells (AgentCommandPolicy checks per grammar).
 */
export function commandNarrowingCeiling(
  policy: Pick<CommandPolicy, 'approvalMode' | 'narrowingTemplates'>,
): NonNullable<AgentBuilderViewModel['globalCommandPolicy']> {
  const templates = policy.narrowingTemplates();
  return {
    approvalMode: policy.approvalMode,
    allowedCommands: templates.map((entry) => entry.template),
    templateShells: Object.fromEntries(templates.map((entry) => [entry.template, entry.grammars.map(grammarDisplayName)])),
  };
}

export function parseAgentBuilderSavePayload(raw: unknown, view: AgentBuilderViewModel): AgentBuilderSavePayload | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && view.mode === 'edit' && r.id === view.agent?.id ? r.id : undefined;
  const name = cleanText(r.name, 80);
  const roleKey = cleanText(r.roleKey, 80);
  const providerId = cleanText(r.providerId, 80);
  const model = cleanText(r.model, 180);
  const fallbackModel = cleanText(r.fallbackModel, 180);
  const toolProtocol = r.toolProtocol === 'xml' ? 'xml' : r.toolProtocol === 'native' ? 'native' : 'auto';
  const systemPrompt = typeof r.systemPrompt === 'string' ? r.systemPrompt.slice(0, 60_000) : '';
  if (!name || !roleKey || !providerId || !model || !systemPrompt.trim()) {
    return undefined;
  }
  const roleIds = new Set([...view.roles.map((role) => role.id), 'custom']);
  const provider = view.providers.find((p) => p.id === providerId);
  if (!roleIds.has(roleKey) || !provider) {
    return undefined;
  }
  const capabilityIds = new Set(view.capabilities.map((s) => s.id));
  // v0.9.104 (B1): a playbook the host itself handed the form is never dropped by a save: the catalog's, every role
  // template's (a role switch selects its playbooks) and the edited agent's own. Before, only catalog ids survived,
  // so an unchanged Contract Analyst lost 4 of its 7 playbooks. Ids the host never offered are still refused.
  const playbookIds = new Set([
    ...view.catalog.skills.map((s) => s.id),
    ...view.roles.flatMap((role) => role.playbookIds),
    ...(view.mode === 'edit' && view.agent ? view.agent.playbooks : []),
  ]);
  const mcpIds = new Set(view.mcpServers.map((s) => s.id));
  const skillIds = cleanStringArray(r.skillIds, capabilityIds, 12);
  const playbooks = cleanStringArray(r.playbooks, playbookIds, playbookIds.size);
  const mcpServers = cleanStringArray(r.mcpServers, mcpIds, 20);
  const mediaModels = r.mediaModels === undefined ? undefined : parseAgentMediaModels(r.mediaModels);
  if (r.mediaModels !== undefined && (!view.mediaModelsAvailable || !mediaModels)) return undefined;
  if (r.publicSearch !== undefined && (!view.publicSearchAvailable || (r.publicSearch !== 'inherit' && r.publicSearch !== 'off'))) return undefined;
  if (r.disableNativeSubagents !== undefined && (typeof r.disableNativeSubagents !== 'boolean'
    || !provider.claudeSubagentsAvailable || view.agent?.subagentsForcedOff)) return undefined;
  // v0.9.100: the team-file reader's own rule, so Builder never stores a role the file would change on load.
  const customRole = cleanCustomRole(r.customRole);
  const roleTemplateAdopted = r.roleTemplateAdopted === true;
  if (r.executePreference !== undefined && (!isExecutePreference(r.executePreference)
    || !view.roles.find(role => role.id === roleKey)?.commandToolDefaults)) return undefined;
  const stashed = typeof r.roleSwitchStashedPrompt === 'string' ? r.roleSwitchStashedPrompt.slice(0, 60_000) : '';
  const roleSwitchStashedPrompt = stashed.trim() && stashed !== systemPrompt ? stashed : undefined;
  if (roleKey === 'custom' && !customRole) {
    return undefined;
  }
  const parsedParams = parseModelParams(r.modelParams);
  const modelParams = id || (parsedParams && Object.keys(parsedParams).length > 0) ? parsedParams : undefined;
  const contextWindowTokens = sanitizeContextWindow(r.contextWindowTokens);
  const tier = r.tier === 'premium' || r.tier === 'standard' || r.tier === 'economy' ? r.tier : undefined;
  const folderAccess = parseFolderAccess(r.folderAccess);
  if (!folderAccess) {
    return undefined;
  }
  const commandNarrowing = parseCommandNarrowing(r.commandNarrowing, view.globalCommandPolicy);
  if (r.commandNarrowing !== undefined && commandNarrowing === undefined) {
    return undefined;
  }
  const smartCompaction = parseSmartCompactionChoice(r.smartCompaction);
  if (r.smartCompaction !== undefined && smartCompaction === undefined) {
    return undefined;
  }
  return {
    id,
    name,
    roleKey,
    roleTemplateAdopted,
    ...(isExecutePreference(r.executePreference) ? { executePreference: r.executePreference } : {}),
    roleSwitchStashedPrompt,
    customRole: customRole || undefined,
    icon: sanitizeAgentIcon(r.icon),
    color: /^#[0-9a-fA-F]{6}$/.test(String(r.color ?? '')) ? String(r.color) : undefined,
    providerId,
    model,
    ...(r.modelEdited === true ? { modelEdited: true } : {}),
    fallbackModel: fallbackModel || undefined,
    toolProtocol,
    systemPrompt,
    modelParams,
    ...(r.temperatureEdited === true ? { temperatureEdited: true } : {}),
    contextWindowTokens,
    tier,
    folderAccess: folderAccess.length ? folderAccess : undefined,
    commandNarrowing,
    ...(smartCompaction ? { smartCompaction } : {}),
    skillIds,
    playbooks,
    mcpServers,
    ...(mediaModels ? { mediaModels } : {}),
    ...(r.publicSearch === 'inherit' || r.publicSearch === 'off' ? { publicSearch: r.publicSearch } : {}),
    ...(typeof r.disableNativeSubagents === 'boolean' ? { disableNativeSubagents: r.disableNativeSubagents } : {}),
  };
}

/** v0.9.111: what the Codex native choice says when it cannot run, on its own line under the select. */
export function nativeImageStatusText(codex: boolean, unavailable: string | undefined): string {
  if (!codex) return 'Only Codex agents can use Codex native. Image generation is off for this choice.';
  return unavailable ? `${unavailable} No images are generated while it’s off.` : '';
}

const MEDIA_CHOICE_HELP: Readonly<Record<string, string>> = {
  inherit: 'Use Settings > Providers > Defaults.',
  off: "This agent can't use it.",
};

function mediaModelControl(
  feature: keyof AgentMediaModels, label: string, capability: MediaCapability, value: MediaSelection | undefined, unavailable?: boolean,
  native?: { codex: boolean; unavailable?: string; switchOn?: boolean },
): string {
  const nativeChosen = !!native && isCodexNativeImageBinding(value);
  const specified = typeof value === 'object' && !nativeChosen;
  // v0.9.111 (design §5.1): Codex native image generation is its own choice, offered on a Codex agent, kept (and said
  // not to apply) on another one. It is never an API model and never falls back to one.
  const nativeOption = native && (native.codex || nativeChosen)
    ? `\n      <option value="codex-native"${nativeChosen ? ' selected' : ''}>Codex native (uses your ChatGPT plan; the dollar cost of each image is unknown)</option>` : '';
  const status = nativeChosen ? nativeImageStatusText(native!.codex, native!.unavailable)
    : specified ? `${value.connectionId} · ${value.modelId}`
      + (feature === 'transcription' ? ` · ${TRANSCRIPTION_METHOD_LABELS[value.method ?? 'transcription-endpoint']}` : '')
      + `${unavailable ? ' · Unavailable. Check the API key in Providers and use Edit… on a custom gateway to check its media capabilities, or choose another model here.' : ''}` : '';
  const help = MEDIA_CHOICE_HELP[nativeChosen ? 'codex-native' : specified ? 'specified' : value === 'off' ? 'off' : 'inherit'] ?? '';
  return `<div class="field">
    <label for="media_${feature}">${label}</label>
    <select id="media_${feature}" title="${escAttr(help)}" aria-describedby="media_${feature}_hint">
      <option value="inherit"${!value || value === 'inherit' ? ' selected' : ''}>Inherit</option>
      <option value="off"${value === 'off' ? ' selected' : ''}>Off</option>
      <option value="specified"${specified ? ' selected' : ''}>Specific model</option>${nativeOption}
    </select>
    <p class="help" id="media_${feature}_hint"${help ? '' : ' hidden'}>${esc(help)}</p>
    <button class="btn" type="button" data-media-capability="${capability}">Choose model…</button>
    <div class="status-line" role="status" id="media_${feature}_status">${esc(status)}</div>${native ? nativeImageSwitchControl(native.switchOn === true, native.codex) : ''}
  </div>`;
}

/**
 * v0.9.111 (the Owner, 2026-11-28): the machine-wide switch for Codex native image generation, shown on a Codex agent.
 * Each member still chooses native image generation itself; this switch decides whether a Codex version UnodeAi has
 * not verified may run it.
 */
export function nativeImageSwitchControl(on: boolean, shown = true): string {
  return `
    <div class="status-line" id="native_image_switch"${shown ? '' : ' hidden'}><span id="native_image_switch_text">${esc(nativeImageSwitchText(on))}</span>
      <button class="btn" type="button" id="native_image_switch_button" data-native-image-switch="${on ? 'off' : 'on'}">${on ? 'Turn off' : 'Turn on'}</button></div>`;
}

/** The switch's line, rendered with the form and sent again when the switch changes. */
export function nativeImageSwitchText(on: boolean): string {
  return `Native image generation: ${on ? 'On' : 'Off'} (this computer, every Codex agent that chooses Codex native). `
    + (on ? 'Codex versions UnodeAi has not verified are used. Each image uses your ChatGPT plan.'
      : 'Off uses only Codex versions UnodeAi has verified; there are none yet.')
    + ' Agents set to Inherit or an API image model are not affected; they use Settings → Providers → Defaults or their own model.';
}

/**
 * The Smart compaction choice from the form. Custom must carry both of its numbers; other modes ignore them.
 * Undefined means the value is unusable (or was never sent).
 */
export function parseSmartCompactionChoice(raw: unknown): AgentBuilderSavePayload['smartCompaction'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isSmartCompactionMode(r.mode)) return undefined;
  const profile = r.profile === '' || r.profile === undefined ? undefined : r.profile;
  if (profile !== undefined && !isCompactionWorkProfile(profile)) return undefined;
  if (r.mode !== 'custom') {
    return { mode: r.mode, ...(r.mode === 'smart' && profile ? { profile } : {}) };
  }
  const windowPercent = wholeNumber(r.windowPercent);
  const ceilingTokens = wholeNumber(r.ceilingTokens);
  if (profileValueProblem('windowPercent', windowPercent) || profileValueProblem('ceilingTokens', ceilingTokens)) {
    return undefined;
  }
  return { mode: 'custom', windowPercent: windowPercent as number, ceilingTokens: ceilingTokens as number };
}

/** The unsaved form values the preview is recalculated for. Invalid Custom numbers still preview (as unavailable). */
export function parseSmartCompactionForm(
  raw: unknown,
  view: AgentBuilderViewModel,
): AgentBuilderSmartCompactionForm | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isSmartCompactionMode(r.mode)) return undefined;
  const providerId = cleanText(r.providerId, 80);
  if (!view.providers.some((provider) => provider.id === providerId)) return undefined;
  const capabilityIds = new Set(view.capabilities.map((capability) => capability.id));
  const profile = isCompactionWorkProfile(r.profile) ? r.profile : undefined;
  return {
    roleKey: cleanText(r.roleKey, 80),
    skillIds: cleanStringArray(r.skillIds, capabilityIds, 12),
    providerId,
    model: cleanText(r.model, 180),
    contextWindowTokens: sanitizeContextWindow(r.contextWindowTokens),
    mode: r.mode,
    ...(profile ? { profile } : {}),
    ...(wholeNumber(r.windowPercent) !== undefined ? { windowPercent: wholeNumber(r.windowPercent) } : {}),
    ...(wholeNumber(r.ceilingTokens) !== undefined ? { ceilingTokens: wholeNumber(r.ceilingTokens) } : {}),
  };
}

function wholeNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function smartCompactionGroup(view: AgentBuilderSmartCompactionView | undefined, open: boolean): string {
  if (!view) return '';
  const modeOption = (value: SmartCompactionMode, label: string, disabledReason?: string) =>
    `<option value="${value}"${view.mode === value ? ' selected' : ''}${disabledReason ? ` disabled title="${escAttr(disabledReason)}"` : ''}>${esc(label)}</option>`;
  const profileOptions = view.profiles.map((profile) =>
    `<option value="${escAttr(profile.id)}" title="${escAttr(profile.typicalWork)}"${view.profile === profile.id ? ' selected' : ''}>${esc(profile.label)}</option>`
  ).join('');
  const custom = view.mode === 'custom';
  return /* html */`<details class="section-advanced" id="smartCompactionAdvanced"${open ? ' open' : ''}>
        <summary>
          <span>Smart compaction</span>
          <span class="advanced-hint" id="smartCompactionSummary">${esc(view.preview.summary)}</span>
        </summary>
        <section class="panel" id="smartCompactionSection">
          <h2>Smart compaction</h2>
          <p class="help">Before this agent's next request grows too long, UnodeAi compacts its earlier conversation. ${esc(SMART_COMPACTION_HELP)}</p>
          <div class="grid">
            <div class="field"><label for="sc_mode">Mode</label><select id="sc_mode" data-smart-compaction-input>${modeOption('smart', 'Smart — by work profile')}${modeOption('custom', 'Custom — your own numbers', view.customUnavailable)}${modeOption('off', 'Off — compact only by hand')}</select></div>
            <div class="field" id="sc_profile_field"${view.mode === 'smart' ? '' : ' hidden'}><label for="sc_profile">Work profile</label><select id="sc_profile" data-smart-compaction-input><option value=""${view.profile === '' ? ' selected' : ''}>${esc(view.preview.autoLabel)}</option>${profileOptions}</select></div>
            <div class="field" id="sc_percent_field"${custom ? '' : ' hidden'}><label for="sc_window_percent">Window share (%)</label><input id="sc_window_percent" data-smart-compaction-input type="number" step="1" min="${WINDOW_PERCENT_RANGE.min}" max="${WINDOW_PERCENT_RANGE.max}" value="${view.windowPercent ?? ''}"></div>
            <div class="field" id="sc_ceiling_field"${custom ? '' : ' hidden'}><label for="sc_ceiling_tokens">Practical ceiling (tokens)</label><input id="sc_ceiling_tokens" data-smart-compaction-input type="number" step="1000" min="${TOKEN_VALUE_RANGE.min}" max="${TOKEN_VALUE_RANGE.max}" value="${view.ceilingTokens ?? ''}"></div>
          </div>
          <p class="help" id="sc_rule" role="status">${esc(view.preview.rule)}</p>
          <p class="help" id="sc_sizing"${view.preview.sizing ? '' : ' hidden'}>${esc(view.preview.sizing ?? '')}</p>
          <p class="advanced-notice" id="sc_warning" role="status"${view.preview.warning ? '' : ' hidden'}>${esc(view.preview.warning ?? '')}</p>
          <div class="actions" style="justify-content:flex-start;">
            <button class="btn" type="button" id="sc_reset_custom"${custom ? '' : ' hidden'}>Reset Custom</button>
            <button class="btn" type="button" data-command="editCompactionProfileTable">Edit team profile table…</button>
          </div>
        </section>
      </details>`;
}

/**
 * Human-readable reason a save payload is rejected — so the Agent Builder tells the user exactly what to
 * fix (e.g. "Please fill in: System prompt") instead of a generic "invalid save payload". Mirrors the
 * required-field checks in parseAgentBuilderSavePayload. Returns undefined when nothing obvious is wrong.
 */
export function describeAgentBuilderSaveProblem(raw: unknown, view: AgentBuilderViewModel): string | undefined {
  return agentBuilderSaveProblem(raw, view)?.message;
}

function agentBuilderSaveProblem(raw: unknown, view: AgentBuilderViewModel): { message: string; field?: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { message: 'the form could not be read — reopen the Agent Builder and try again.' };
  }
  const r = raw as Record<string, unknown>;
  const roleKey = cleanText(r.roleKey, 80);
  const providerId = cleanText(r.providerId, 80);
  const required: Array<[field: string, label: string, invalid: boolean]> = [
    ['name', 'Name', !cleanText(r.name, 80)],
    ['role', 'Role', !roleKey],
    ['customRole', 'Custom role name', roleKey === 'custom' && !cleanCustomRole(r.customRole)],
    ['provider', 'Provider', !providerId],
    ['model', 'Model', !cleanText(r.model, 180)],
    ['systemPrompt', 'System prompt', !(typeof r.systemPrompt === 'string' && r.systemPrompt.slice(0, 60_000).trim())],
  ];
  const missing = required.filter(([, , invalid]) => invalid);
  if (missing.length > 0) {
    return { message: `please fill in: ${missing.map(([, label]) => label).join(', ')}.`, field: missing[0][0] };
  }
  // Structural mismatches (shouldn't happen via the UI, but be specific if they do).
  const roleIds = new Set([...view.roles.map((role) => role.id), 'custom']);
  if (roleKey && !roleIds.has(roleKey)) { return { message: `unknown role "${roleKey}".`, field: 'role' }; }
  if (providerId && !view.providers.some((p) => p.id === providerId)) {
    return { message: `unknown provider "${providerId}" — pick one from the list.`, field: 'provider' };
  }
  if (parseFolderAccess(r.folderAccess) === undefined) {
    return { message: 'folder access rows need a folder path and either Read or Read+Write permission.', field: 'folderAccessRows' };
  }
  if (r.commandNarrowing !== undefined && parseCommandNarrowing(r.commandNarrowing, view.globalCommandPolicy) === undefined) {
    return { message: 'command access must select only command templates configured in the global policy.', field: 'commandAccessInherit' };
  }
  if (r.smartCompaction !== undefined && parseSmartCompactionChoice(r.smartCompaction) === undefined) {
    const choice = r.smartCompaction as Record<string, unknown> | null;
    let field = 'sc_mode';
    if (choice && isSmartCompactionMode(choice.mode)) {
      if (choice.mode === 'smart') field = 'sc_profile';
      if (choice.mode === 'custom') {
        field = profileValueProblem('windowPercent', wholeNumber(choice.windowPercent)) ? 'sc_window_percent' : 'sc_ceiling_tokens';
      }
    }
    return {
      message: `Custom compaction needs a whole window share from ${WINDOW_PERCENT_RANGE.min} to ${WINDOW_PERCENT_RANGE.max}% `
        + `and a practical ceiling from ${TOKEN_VALUE_RANGE.min.toLocaleString('en-US')} to `
        + `${TOKEN_VALUE_RANGE.max.toLocaleString('en-US')} tokens.`,
      field,
    };
  }
  return undefined;
}

export function canSelectPlaybook(_currentIds: string[], _id: string): boolean {
  return true;
}

export function selectVisibleSkills(
  skills: SkillCatalogEntry[],
  controls: { query?: string; category?: string; role?: string; sort?: 'relevant' | 'newest' | 'most-used'; selected?: string[] },
  roles: AgentBuilderRoleOption[] = []
): SkillCatalogEntry[] {
  const q = (controls.query ?? '').trim().toLowerCase();
  const selected = new Set(controls.selected ?? []);
  const visible = skills.filter((skill) => {
    const haystack = `${skill.name} ${skill.summary} ${skill.category}`.toLowerCase();
    if (q && !haystack.includes(q)) {
      return false;
    }
    if (controls.category && skill.category !== controls.category) {
      return false;
    }
    if (controls.role) {
      const role = roles.find((r) => r.id === controls.role);
      if (role && !role.playbookIds.includes(skill.id) && !role.skillIds.includes(skill.id) && !role.skillIds.some((id) => id.includes(skill.category))) {
        return false;
      }
    }
    return true;
  });
  return visible.sort((a, b) => {
    if ((controls.sort ?? 'relevant') === 'newest') {
      return skills.indexOf(b) - skills.indexOf(a);
    }
    if (controls.sort === 'most-used') {
      const caps = b.capabilities.length - a.capabilities.length;
      if (caps) { return caps; }
      const body = Number(!!b.body) - Number(!!a.body);
      if (body) { return body; }
    }
    const selectedDelta = Number(selected.has(b.id)) - Number(selected.has(a.id));
    return selectedDelta || a.name.localeCompare(b.name);
  });
}

function initialFormState(view: AgentBuilderViewModel): Omit<Required<AgentBuilderInitialAgent>, 'commandNarrowing' | 'executePreference' | 'savedTools' | 'temperatureExplicit'> & {
  savedTools?: string[];
  commandNarrowing?: AgentCommandNarrowing;
  executePreference?: ExecutePreference;
  roleKey: string;
  customRole: string;
} {
  const firstRole = view.roles[0];
  const firstProvider = view.providers.find((provider) => provider.availability !== 'coming-soon') ?? view.providers[0];
  const agent = view.agent;
  const roleMatch = agent
    ? (agent.roleKey ? view.roles.find((r) => r.id === agent.roleKey) : undefined)
      // Legacy custom configs are ambiguous by design; never guess the first custom template.
      ?? (agent.role === 'custom' ? undefined : view.roles.find((r) => r.role === agent.role || r.id === agent.role))
    : firstRole;
  // A NEW agent starts with no role picked: blank Name, blank Instructions, a "Select a role…" placeholder.
  // Picking a role is what populates the form. Pre-selecting the first role made the panel look configured
  // when it was not, and it meant every role switch had to overwrite text that was already sitting there.
  const roleKey = agent ? (roleMatch?.id ?? 'custom') : '';
  // Provider/model still get a working default — picking a role overrides them. Only the three fields the
  // role owns (Name, Role, Instructions) start blank.
  // The default provider is the one the user chose in Setup, NOT whichever happens to sit first in the list.
  const defaultProvider = view.providers.find((p) => p.id === view.defaultProviderId) ?? firstProvider;
  const providerId = agent?.providerId ?? defaultProvider?.id ?? 'roam';
  const model = agent?.model ?? view.defaultModel ?? defaultProvider?.models[0]?.id ?? '';
  return {
    id: agent?.id ?? '',
    name: agent?.name ?? '',
    role: agent?.role ?? 'custom',
    roleLabel: agent?.roleLabel ?? '',
    roleKey,
    customRole: roleKey === 'custom' ? agent?.roleLabel ?? agent?.role ?? '' : '',
    icon: agent?.icon ?? 'A',
    color: agent?.color ?? '#4f7cac',
    providerId,
    model,
    fallbackModel: agent?.fallbackModel ?? '',
    toolProtocol: agent?.toolProtocol ?? 'auto',
    systemPrompt: agent?.systemPrompt ?? '',
    skillIds: agent?.skillIds ?? [],
    playbooks: agent?.playbooks ?? [],
    mcpServers: agent?.mcpServers ?? [],
    mediaModels: agent?.mediaModels ?? {},
    publicSearch: agent?.publicSearch ?? 'inherit',
    disableNativeSubagents: agent?.subagentsForcedOff === true || agent?.disableNativeSubagents === true,
    subagentsForcedOff: agent?.subagentsForcedOff === true,
    savedTools: agent?.savedTools,
    executePreference: agent?.executePreference,
    modelParams: agent?.modelParams ?? {},
    contextWindowTokens: agent?.contextWindowTokens ?? 0, // 0 = unset → rendered blank
    tier: agent?.tier ?? '',
    smartModeEnabled: agent?.smartModeEnabled ?? false,
    backend: agent?.backend ?? (providerId === 'anthropic' ? 'claude' : providerId === 'codex' ? 'codex' : 'openai-compat'),
    folderAccess: agent?.folderAccess ?? [],
    folderAccessIssues: agent?.folderAccessIssues ?? [],
    commandNarrowing: agent?.commandNarrowing,
    promptTemplate: agent?.promptTemplate ?? {
      state: 'template-current',
      label: 'Current role template',
      detail: 'This agent follows the latest default guidance for its role.',
      showUpdateNotice: false,
      canReset: false,
      canUndo: false,
    },
  };
}

/** Browser-originated command choices are a subset only; no text field can mint a new template. */
function parseCommandNarrowing(
  value: unknown,
  global: AgentBuilderViewModel['globalCommandPolicy'],
): AgentCommandNarrowing | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (raw.approvalMode !== 'allowlist' || !Array.isArray(raw.allowedCommands)) {
    return undefined;
  }
  const available = new Set((global?.allowedCommands ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean));
  const selected = raw.allowedCommands
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().toLowerCase());
  if (selected.length > 100 || selected.some((entry) => !entry || !available.has(entry))) {
    return undefined;
  }
  return { approvalMode: 'allowlist', allowedCommands: [...new Set(selected)] };
}

function promptTemplateStatusCard(prompt: NonNullable<AgentBuilderInitialAgent['promptTemplate']>): string {
  const update = prompt.showUpdateNotice
    ? '<strong>Updated default available.</strong> '
    : '';
  const diff = prompt.diff
    ? `<details class="prompt-template-diff"><summary>Show default guidance diff</summary><pre>${esc(prompt.diff)}</pre></details>`
    : '';
  const actions = [
    prompt.showUpdateNotice
      ? '<button class="btn" type="button" data-prompt-template-action="dismiss">Keep mine</button>'
      : '',
    prompt.canReset
      ? '<button class="btn" type="button" data-prompt-template-action="adopt">Reset to current template…</button>'
      : '',
    prompt.canUndo
      ? '<button class="btn" type="button" data-prompt-template-action="undo">Undo template reset</button>'
      : '',
  ].join('');
  return /* html */`
    <div class="prompt-template-status" data-prompt-template-state="${escAttr(prompt.state)}">
      <div>${update}<strong>${esc(prompt.label)}</strong> — ${esc(prompt.detail)}</div>
      ${diff}
      ${actions ? `<div class="prompt-template-actions">${actions}</div>` : ''}
    </div>`;
}

function skillCards(skills: SkillCatalogEntry[], roles: AgentBuilderRoleOption[], selected: string[]): string {
  if (skills.length === 0) {
    return '<div class="empty">No playbooks in the active catalog yet.</div>';
  }
  const selectedSet = new Set(selected);
  // Alphabetical by name so a long unselected list can be scanned. `data-index` deliberately stays the
  // catalogue position: the "Newest" sort reads it, and re-basing it here would silently turn that option
  // into reverse-alphabetical.
  const ordered = skills
    .map((skill, index) => ({ skill, index }))
    .sort((a, b) => byDisplayName(a.skill.name, b.skill.name));
  return ordered.map(({ skill, index }) => {
    const roleIds = rolesForSkill(skill, roles).join(',');
    const checked = selectedSet.has(skill.id) ? 'checked' : '';
    return /* html */`
      <article class="skill-card ${checked ? 'selected' : ''}"
        data-skill-id="${escAttr(skill.id)}"
        data-index="${index}"
        data-name="${escAttr(skill.name.toLowerCase())}"
        data-label="${escAttr(skill.name)}"
        data-summary="${escAttr(skill.summary)}"
        data-search="${escAttr(`${skill.name} ${skill.summary} ${skill.category}`.toLowerCase())}"
        data-category="${escAttr(skill.category)}"
        data-roles="${escAttr(roleIds)}"
        data-has-body="${skill.body ? '1' : '0'}"
        data-capabilities="${skill.capabilities.length}">
        <label class="skill-head">
          <input type="checkbox" data-playbook-id="${escAttr(skill.id)}" ${checked}>
          <span>
            <span class="skill-title">${esc(skill.name)}</span>
            <span class="meta">${esc(labelForCategory(skill.category))}</span>
          </span>
        </label>
        <p class="summary">${esc(skill.summary)}</p>
        <div class="tagline">${skill.capabilities.slice(0, 4).map((cap) => `<span class="tag">${esc(cap)}</span>`).join('')}</div>
      </article>`;
  }).join('');
}

function capabilityChecks(capabilities: AgentBuilderCapabilityOption[], selected: string[],
  fileBlocks: AgentBuilderViewModel['importedToolBlocks'] = {}): string {
  if (capabilities.length === 0) {
    return '<div class="empty">No tool capabilities available.</div>';
  }
  const selectedSet = new Set(selected);
  // Alphabetical for the same reason as the playbook grid. Selected/unselected partitioning in
  // syncCapabilityCards preserves relative order, so sorting once here orders both lists.
  const ordered = [...capabilities].sort((a, b) => byDisplayName(a.name, b.name));
  return ordered.map((cap) => {
    const required = cap.requiredTools ?? [];
    const effective = required.filter(tool => !Object.hasOwn(fileBlocks, tool));
    const keepOff = required.map(tool => fileBlocks[tool]).filter((notice): notice is string => !!notice)
      .map(notice => `<br><span class="meta">${esc(notice)}</span>`).join('');
    return /* html */`
    <label class="check">
      <input type="checkbox" data-capability-id="${escAttr(cap.id)}" data-capability-name="${escAttr(cap.name)}" data-capability-tools="${escAttr(required.join(','))}" ${selectedSet.has(cap.id) ? 'checked' : ''}>
      <span><span class="skill-title">${esc(cap.name)}</span><span class="meta"> ${esc(cap.category)}</span><br><span class="meta">${esc(cap.description)}</span><br><span class="meta">Resulting permissions: ${esc(effective.map(permissionToolLabel).join(', ') || 'read-only')}</span>${keepOff}<br><span class="meta" data-capability-limit hidden>Unavailable on this connection.</span></span>
    </label>`;
  }).join('');
}

function permissionToolLabel(tool: string): string {
  switch (tool) {
    case 'write': return 'write files';
    case 'execute': return 'run commands';
    case 'delegate': return 'delegate';
    case 'read': return 'read files';
    default: return tool;
  }
}

function mcpChecks(servers: AgentBuilderMcpOption[], selected: string[], emptyMessage = 'No MCP servers registered yet.'): string {
  if (servers.length === 0) {
    return emptyMessage ? `<div class="empty">${esc(emptyMessage)}</div>` : '';
  }
  const selectedSet = new Set(selected);
  return servers.map((server) => /* html */`
    <label class="check">
      <input type="checkbox" data-mcp-id="${escAttr(server.id)}" ${server.paused ? 'data-mcp-paused disabled' : selectedSet.has(server.id) ? 'checked' : ''}>
      <span><span class="skill-title">${esc(server.name)}</span><span class="meta"> ${esc(server.transport)}${server.connected ? ' / connected' : ''}${server.requiresApproval ? ' / approval' : ''}${server.paused ? ' / paused: review with Grant to… in Marketplace' : ''}</span></span>
    </label>`
  ).join('');
}

function rolesForSkill(skill: SkillCatalogEntry, roles: AgentBuilderRoleOption[]): string[] {
  return roles
    .filter((role) => role.playbookIds.includes(skill.id) || role.skillIds.includes(skill.id) || role.skillIds.some((id) => id.includes(skill.category)))
    .map((role) => role.id);
}

function uniqueCategories(skills: SkillCatalogEntry[]): SkillCategory[] {
  return [...new Set(skills.map((s) => s.category))].sort();
}

function labelForCategory(category: string): string {
  return category.replace(/-/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** Render a model-fine-tuning number input's value (blank when unset, so the placeholder shows). */
function mpVal(v: number | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
}

/** <option>s for the reasoning-effort select, with the current value selected. */
function reasoningEffortOptions(current: string | undefined, defaultLabel = 'medium'): string {
  const opts: Array<readonly [string, string]> = [['', formatModelParamDefaultLabel(defaultLabel)], ...REASONING_EFFORT_CHOICES];
  return opts.map(([v, label]) => `<option value="${v}" ${current === v || (!current && v === '') ? 'selected' : ''}>${label}</option>`).join('');
}

/** Generic <option>s helper for the model-tuning selects, with the current value selected. */
function mpSelect(opts: Array<[string, string]>, current: string): string {
  return opts.map(([v, label]) => `<option value="${v}" ${current === v ? 'selected' : ''}>${label}</option>`).join('');
}

/** <option>s for the per-agent tier select ('' = follow the role/default tier). */
function tierOptions(current: ModelTier | '', roleDefault = 'standard'): string {
  const opts: Array<[string, string]> = [
    ['', `Use role default — ${roleDefault}`], ['premium', 'Premium'], ['standard', 'Standard'], ['economy', 'Economy'],
  ];
  return opts.map(([v, label]) => `<option value="${v}" ${current === v ? 'selected' : ''}>${label}</option>`).join('');
}

/** Parse the model fine-tuning fields from the (untrusted) webview into AgentModelParams. Reuses the SAME
 *  `sanitizeParams` the Settings panel uses, so both entry points produce IDENTICAL params (the fields stay
 *  in sync). Blank fields are omitted so the agent falls back to global defaults; undefined when nothing set. */
function parseModelParams(raw: unknown): AgentModelParams | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return undefined; }
  const r = raw as Record<string, unknown>;
  const assembled: Record<string, unknown> = {
    temperature: r.temperature,
    top_p: r.top_p,
    max_tokens: r.max_tokens,
    reasoning_effort: r.reasoning_effort,
    presence_penalty: r.presence_penalty,
    frequency_penalty: r.frequency_penalty,
    response_format: r.response_format,
    tool_choice: r.tool_choice,
    stop: typeof r.stop === 'string' ? r.stop.split(/\r?\n/) : r.stop, // one stop sequence per line
    stream: r.stream === 'enabled' ? true : r.stream === 'disabled' ? false : undefined,
  };
  if (r.thinking_type === 'enabled') {
    assembled.thinking = { type: 'enabled', budget_tokens: r.thinking_budget_tokens };
  } else if (r.thinking_type === 'disabled') {
    assembled.thinking = { type: 'disabled' };
  }
  const out = sanitizeParams(assembled);
  return out;
}

function parseFolderAccess(raw: unknown): FolderGrant[] | undefined {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: FolderGrant[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return undefined;
    }
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string') {
      return undefined;
    }
    const folderPath = r.path.trim().slice(0, 1000);
    if (!folderPath || (r.permission !== 'read' && r.permission !== 'readwrite')) {
      return undefined;
    }
    out.push({ path: folderPath, permission: r.permission });
    if (out.length >= 40) {
      break;
    }
  }
  return out;
}

function cleanStringArray(value: unknown, known: Set<string>, max: number): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw === 'string' && known.has(raw) && !out.includes(raw)) {
      out.push(raw);
      if (out.length >= max) {
        break;
      }
    }
  }
  return out;
}

function jsonForScript(value: unknown): string {
  return (JSON.stringify(value) ?? 'undefined').replace(/</g, '\\u003c');
}
