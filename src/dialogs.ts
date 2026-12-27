import { ROAM_DISPLAY_NAME } from './routes/connectionNames';
import { UNODE_BUILD_ORIGIN } from './routes/BuiltinUnodeEndpoint';
/*---------------------------------------------------------------------------------------------
 *  UnodeAi - Dialogs (extracted from extension.ts, P1#8)
 *  All the QuickPick/InputBox flows (add agent, default team, send message, run workflow, set key)
 *  plus the model picker. Pulled out of extension.ts to keep the entry point a thin orchestrator.
 *  Dependencies are passed in via DialogDeps rather than reaching for module globals.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { environmentValue } from './host/mergeEnvironment';
import { memberInstructionsLabel, openMemberInstructions, showMemberAddedNotice } from './views/MemberInstructionsAction';
import { AgentConfig, AgentBackendKind, ContextWindowMeasurement, Message, ProviderRef } from './types';
import { SessionManager } from './session/SessionManager';
import { MessageBus } from './bus/MessageBus';
import { WorkflowEngine, WorkflowLaunchError, offeredBranchLabels, type WorkflowTemplate } from './workflow/WorkflowEngine';
import type { WorkflowInstance } from './types';
import { SecretsManager } from './secrets/SecretsManager';
import { MetadataRedirectSlots, type MetadataRedirectReporter } from './models/MetadataRedirectNotice';
import { ModelCatalog, ModelInfo } from './models/ModelCatalog';
import { intentionallyUnknownPriceLabel, ModelPricing } from './models/ModelPricing';
import { readPriceMultiplierSetting } from './models/LivePriceService';
import { resolveModelCatalogBaseUrl } from './models/modelCatalogBaseUrl';
import { CommandPolicy } from './backend/CommandPolicy';
import { ProjectCommandApprovalWriter, promptCommandApproval } from './backend/CommandApprovalPrompter';
import { readUnodeSetting } from './settings/AuthoritySettings';
import { apiKeySecretNameForProvider } from './backend/backendKind';
import {
  BUILTIN_CONNECTION_REGISTRY,
  ConnectionResolver,
  agentRouteFromLegacyConfig,
  apiKeySecretNameForRoute,
  connectionIdForProviderId,
  connectionProfile,
  legacyProviderIdForConnectionId,
  providerRefForConnectionId,
  routeForConnectionId,
} from './routes/ConnectionRegistry';
import {
  canCoordinateTeam,
  capabilityViolations,
  connectionProfileForAgent,
  supportedAllowedTools,
} from './routes/CapabilityGuard';
import {
  AgentConfigBuilder,
  ROLE_TEMPLATES,
  TEAM_PRESETS,
  TeamPreset,
  modelForRole,
} from './roles/RoleConfig';
import { distinctAgentIcon } from './roles/agentIconPalette';
import { stableProviderSort } from './routes/stableProviderSort';
import { byDisplayName } from './views/displayOrder';
import { showResultNotice } from './resultNotice';
import { describeTeamEntry, type TeamLibraryEntry, type TeamLibraryRef } from './state/TeamLibrary';
import { smartCompactionChoiceLabel } from './compaction/SmartCompactionPreview';
import type { TeamFileDocument } from './state/TeamFileSchema';
import { parseTeamRoleConnections, type TeamRoleConnectionChoice, type TeamConnectionPlan, type TeamConnectionForm } from './roles/TeamConnectionPlan';

/** Icons the roster is already wearing. Read fresh at each creation, because a crew preset creates
 *  its agents one at a time and each must see the ones before it. */
function rosterIcons(d: DialogDeps): string[] {
  return d.sessionManager.getAll().map((s) => s.config.icon).filter((icon): icon is string => !!icon);
}

export interface DialogDeps {
  sessionManager: SessionManager;
  messageBus: MessageBus;
  workflowEngine: WorkflowEngine;
  secrets: SecretsManager;
  modelCatalog: ModelCatalog;
  /** Select a newer text model from already available metadata on the same connection. */
  freshDefaultModel?: (connectionId: string, model: string) => Promise<string>;
  defaultModelChanged?: (connectionId: string, previous: string, model: string) => void;
  cliCatalogModels?: (connectionId: string) => readonly Pick<ModelInfo, 'id' | 'name'>[];
  pricing: ModelPricing;
  commandPolicy: CommandPolicy;
  projectCommandApprovals: ProjectCommandApprovalWriter;
  /** Reload the live command policy from BOTH sources: the user's settings and the project's grants. */
  reloadCommandPolicy: () => void;
  output: vscode.LogOutputChannel;
  /** `scope` narrows the refresh to one provider's own price source — picker paths must pass it. */
  refreshPrices: (opts?: { scope?: string; trigger?: 'Add Agent model picker'; onRedirect?: MetadataRedirectReporter }) => Promise<void> | void;
  /**
   * The one host-owned write boundary for a credential the user just supplied.  It stores the
   * secret, asks for a connection's price coefficient, then invalidates credential-derived data.
   */
  storeUserInitiatedProviderKey: (secretName: string, value: string, connectionId?: string) => Promise<void>;
  removedProviderKeyNotice?: (secretName: string) => string | undefined;
  /** Ask (once per host, user-initiated only) for the metadata hosts THIS provider's picker will contact. */
  ensureModelPickerConsent: (providerId: string, baseUrl?: string) => Promise<void>;
  defaultBackendKind: (c: AgentConfig) => AgentBackendKind;
  /** `unode.defaultProvider` — the provider new agents are created with (set by the setup wizard and the
   *  Settings → Providers "set as default" action). Must be READ here: it was previously written-only,
   *  so picking Claude Headless silently still produced Unode agents. */
  defaultProvider: () => string;
  /** The current host-owned registry snapshot. Dynamic connections must never use a module-global map. */
  connectionResolver?: ConnectionResolver;
  currentConnectionResolver?: () => ConnectionResolver;
  /** Shared role-row editor replaces the old single connection picker for interactive team creation. */
  chooseTeamConnections?: (roles: (keyof typeof ROLE_TEMPLATES)[], defaultProviderKey: string) => Promise<TeamConnectionPlan | undefined>;
  /** The one user-initiated Connection / Pay through chooser used by every creation path. */
  chooseConnection?: (items: readonly ConnectionPick[], title: string) => PromiseLike<ConnectionPick | undefined>;
  /** Persist the roster + refresh the team view after an in-place edit (P2#14). */
  onRosterChanged?: () => void;
  /** Real extension-host fixtures have no human to answer post-create modals. Never enabled in production. */
  suppressInteractivePostCreatePrompts?: boolean;
  /** Fixtures clear the roster explicitly and must not wait for the confirmation modal if it rehydrates. */
  skipExistingTeamWarning?: boolean;
  /** Fixtures use the supplied default connection without opening a picker. */
  useDefaultConnection?: boolean;
  /**
   * v0.9.106 (first use, design §3.2): the connection of this one call, chosen for the person's first goal. No
   * connection picker is shown and the global default is not read; a custom gateway uses `model` when it is given.
   */
  explicitConnection?: { providerKey: string; model?: string };
  /** Whole candidate's explicit role rows. Unspecified positions inherit the existing single connection. */
  roleConnections?: readonly TeamRoleConnectionChoice[];
  /** Capture the current host target before any connection/model/confirmation waits. */
  captureRosterTarget?: () => () => boolean;
  /** Host owns the saved-team transaction, stop evidence and admission fence. Never remove here. */
  replacePresetTeam?: (document: TeamFileDocument, isCurrent: () => boolean) => Promise<boolean>;
  /** Saved-team rows shown in the unified Create or Load picker. */
  listSavedTeams?: () => Promise<readonly TeamLibraryEntry[]>;
  /** Reuse the host's guarded saved-team open path for one selected document. */
  openSavedTeam?: (ref: TeamLibraryRef) => Promise<AgentConfig[]>;
  /** Reuse the host's existing save flow from the unified picker. */
  saveCurrentTeam?: () => Promise<void>;
  /** The coloured icon of the Save row in the team picker. */
  teamSaveIcon?: vscode.Uri;
  /** Open the automatic-snapshot browser without exposing every snapshot in the main picker. */
  restorePreviousTeam?: () => Promise<AgentConfig[]>;
}

/** A team-unique agent name: returns `base`, or `base 2`, `base 3`… if already taken. */
export function uniqueAgentName(d: DialogDeps, base: string): string {
  return unoccupiedAgentName(d.sessionManager.getAll().map(s => s.config.name), base);
}

function unoccupiedAgentName(names: string[], base: string): string {
  const existing = new Set(names);
  if (!existing.has(base)) { return base; }
  for (let i = 2; ; i++) {
    const candidate = `${base} ${i}`;
    if (!existing.has(candidate)) { return candidate; }
  }
}

export type ConnectionPick = vscode.QuickPickItem & { providerKey: string; connectionId: string };

/** The registry is the only source for Agent Builder/Add Agent connection presentation and billing copy. */
function connectionPickItems(defaultProviderId: string, resolver: ConnectionResolver): ConnectionPick[] {
  const defaultRank = (providerId: string) => providerId === defaultProviderId ? -1 : 0;
  return resolver.profiles
    .flatMap((profile) => {
      if (profile.availability !== 'available') { return []; }
      // Resolve against the SAME registry the picker was built from. Defaulting to the built-in
      // registry (as the missing argument did) drops every custom:<id> profile, so named gateways
      // never appeared in Add Agent / Solo / team-preset pickers.
      const providerKey = legacyProviderIdForConnectionId(profile.id, resolver);
      if (!providerKey) { return []; }
      return [{
        label: `${providerKey === defaultProviderId ? '$(check) ' : ''}${profile.presentation.displayName}`,
        description: `${profile.presentation.runtimeLabel} · ${profile.presentation.billingLabel}`,
        detail: profile.presentation.privacySummary,
        providerKey,
        connectionId: profile.id,
      }];
    })
    .sort((a, b) => defaultRank(a.providerKey) - defaultRank(b.providerKey) || a.label.localeCompare(b.label));
}

/**
 * v0.9.106 (first use): the same connection rows as every creation picker, with `markedProviderId` checked (the
 * connection the first goal uses now). Choosing one changes that goal's connection only, never the global default.
 */
export function connectionChoiceItems(markedProviderId: string, resolver: ConnectionResolver): ConnectionPick[] {
  return connectionPickItems(markedProviderId, resolver);
}

/** Offline defaults from the same registry and role mapping used to build the candidate. No CLI or HTTP discovery. */
export function teamConnectionForm(roleKeys: (keyof typeof ROLE_TEMPLATES)[], providerKey: string, resolver: ConnectionResolver, initial?: TeamConnectionPlan): TeamConnectionForm {
  const roster = roleKeys.includes('solo') ? roleKeys : [...roleKeys, 'solo' as const];
  return { roles: roster.map(roleKey => ({ roleKey, label: ROLE_TEMPLATES[roleKey].name })),
    connections: connectionPickItems(providerKey, resolver).map(item => {
      const selection = selectedConnection({ connectionResolver: resolver } as DialogDeps, item.providerKey);
      return { id: item.connectionId, label: selection.profile.presentation.displayName,
        models: roster.map(roleKey => isDynamicCustomConnection(item.connectionId)
          ? selection.profile.catalogModels[0]?.id ?? '' : initialModelForConnection(ROLE_TEMPLATES[roleKey], item.providerKey, selection)) };
    }), initial: initial ?? { connectionId: connectionIdForProviderId(providerKey, resolver) ?? providerKey } };
}

async function chooseConnectionForNewAgent(d: DialogDeps, title: string): Promise<string> {
  const defaultProviderId = d.defaultProvider();
  const resolver = d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
  if (!d.chooseConnection) {
    return defaultProviderId;
  }
  const picked = await d.chooseConnection(connectionPickItems(defaultProviderId, resolver), title);
  return picked?.providerKey ?? defaultProviderId;
}

function selectedConnection(d: DialogDeps, providerKey: string): { connectionId: string; profile: NonNullable<ReturnType<ConnectionResolver['connectionProfile']>>; provider: ProviderRef } {
  const resolver = d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
  const connectionId = connectionIdForProviderId(providerKey, resolver);
  const profile = connectionId ? connectionProfile(connectionId, resolver) : undefined;
  const provider = connectionId ? providerRefForConnectionId(connectionId, resolver) : undefined;
  if (!connectionId || !profile || !provider) {
    throw new Error(`Unknown connection "${providerKey}".`);
  }
  return { connectionId, profile, provider };
}

function applySelectedConnection(config: AgentConfig, selection: ReturnType<typeof selectedConnection>, d: DialogDeps): AgentConfig {
  const resolver = d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
  config.provider = selection.provider;
  config.backend = selection.profile.backendKind;
  config.route = routeForConnectionId(selection.connectionId, config.model, resolver);
  if (selection.profile.kind === 'openai-compatible') {
    config.baseUrl = selection.profile.presentation.endpointDefault;
  } else {
    delete config.baseUrl;
  }
  return config;
}

function initialModelForConnection(
  template: Parameters<typeof modelForRole>[0],
  providerKey: string,
  selection: ReturnType<typeof selectedConnection>,
): string {
  const tierModel = modelForRole(template, providerKey);
  // The static role tier table intentionally has no entries for custom:<opaque-id>; never let its
  // legacy Roam fallback route a new gateway selection to an unrelated model list.
  return selection.connectionId.startsWith('custom:')
    ? selection.profile.catalogModels[0]?.id ?? ''
    : tierModel;
}

function isDynamicCustomConnection(connectionId: string): boolean {
  return connectionId.startsWith('custom:');
}

/**
 * v0.9.105 (S3): the connection a new agent of `template` gets on `providerKey`, and its first model there, resolved as
 * Add Agent resolves them. For the Marketplace install, which then applies the selection with
 * `applyNewAgentConnection`.
 */
export function newAgentConnection(
  d: DialogDeps,
  providerKey: string,
  template: Parameters<typeof modelForRole>[0],
): { selection: ReturnType<typeof selectedConnection>; model: string } {
  const selection = selectedConnection(d, providerKey);
  return { selection, model: initialModelForConnection(template, providerKey, selection) };
}

/** v0.9.105 (S3): give a new agent its selected connection's backend, route and endpoint, as Add Agent does. */
export function applyNewAgentConnection(config: AgentConfig, selection: ReturnType<typeof selectedConnection>, d: DialogDeps): AgentConfig {
  return applySelectedConnection(config, selection, d);
}

/**
 * Templates may ask for write/command tools, while a user can deliberately choose a read-only
 * connection. This is an explicit creation-time adaptation (and is reported to the user), not a
 * persistence bypass: hand-edited or webview configurations still fail the host assertion.
 */
export function adaptGeneratedConfigToConnection(d: DialogDeps, config: AgentConfig): string[] {
  const profile = connectionProfileForAgent(config, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);
  if (!profile) {
    throw new Error(`Unknown connection "${config.provider.providerId}".`);
  }
  const beforeTools = config.allowedTools;
  const compatibleTools = beforeTools === undefined
    ? undefined
    : supportedAllowedTools(profile.capabilities, beforeTools);
  const removedTools = beforeTools?.filter((tool) => !compatibleTools?.includes(tool)) ?? [];
  // Undefined means "no per-agent ceiling". Persisting [] here turned an unrestricted generated route into
  // an explicit no-tools roster entry, so preserve absence while still narrowing a ceiling the user supplied.
  config.allowedTools = compatibleTools;
  if (profile.backendKind === 'codex') {
    config.toolCeiling = !compatibleTools || compatibleTools.length === 0 ? 'native-default' : 'bounded';
  } else {
    delete config.toolCeiling;
  }
  const removed: string[] = [];
  if (!profile.capabilities.skills && (config.skills?.length ?? 0) > 0) {
    config.skills = [];
    removed.push('capability Skill grants');
  }
  if (!profile.capabilities.playbooks && (config.playbooks?.length ?? 0) > 0) {
    config.playbooks = [];
    removed.push('Playbook grants');
  }
  if (!profile.capabilities.folderAccess && (config.folderAccess?.length ?? 0) > 0) {
    config.folderAccess = undefined;
    removed.push('Folder Access grants');
  }
  return [
    ...removedTools.map((tool) => `${tool} tool`),
    ...removed,
  ];
}

function assertCreatableConfig(d: DialogDeps, config: AgentConfig): string | undefined {
  const violations = capabilityViolations(config, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);
  return violations.length > 0 ? violations.map((violation) => violation.message).join(' ') : undefined;
}

function modelCatalogBaseUrl(providerKey: string, resolver: ConnectionResolver): string | undefined {
  return resolveModelCatalogBaseUrl(providerKey, resolver);
}

function priceProviderLabel(providerId?: string): string {
  const id = providerId?.trim().toLowerCase();
  const known: Record<string, string> = { roam: ROAM_DISPLAY_NAME, unode: 'Unode', openai: 'OpenAI', openrouter: 'OpenRouter', anthropic: 'Anthropic' };
  return (id && known[id]) || (providerId?.trim() || 'Default');
}

/**
 * Model picker for the add-agent dialog. Opens immediately with the static list, then asynchronously
 * fills in the live catalog (gateway /v1/models + optional Roam-hosted catalog) via ModelCatalog.
 * Always accepts a free-typed model id too, so an empty/slow catalog never blocks the user.
 */
export interface PickedModel {
  id: string;
  measuredContextWindow?: ContextWindowMeasurement;
}

/** Apply a picker observation without ever overwriting a number the user explicitly configured. */
function applyPickedContextWindow(config: AgentConfig, picked: PickedModel, providerName: string): void {
  const measurement = picked.measuredContextWindow;
  if (config.contextWindowTokens !== undefined) {
    if (measurement && measurement.tokens !== config.contextWindowTokens) {
      void showResultNotice('warning', `Kept your explicit ${config.contextWindowTokens.toLocaleString()}-token context window; `
        + `${providerName} reported ${measurement.tokens.toLocaleString()} via ${measurement.field}.`);
    }
    return;
  }
  if (measurement?.model === config.model) {
    config.measuredContextWindow = measurement;
    void showResultNotice('information', `Using the ${measurement.tokens.toLocaleString()}-token context window advertised by ${providerName} via ${measurement.field}.`);
    return;
  }
  void showResultNotice('information', `${providerName} did not advertise a context window for ${config.model}; using the assumed 1,048,576-token default.`);
}

export async function pickModel(
  d: DialogDeps,
  providerKey: string,
  defaultModel: string,
  baseUrl?: string,
  apiKey?: string
): Promise<PickedModel | undefined> {
  // The Add-Agent picker is user-initiated, so offer metadata consent before asking either the model
  // endpoint/catalog or this provider's live price source. A decline leaves the consent gate closed;
  // the non-blocking calls below then fall straight back to the built-in static model/price data.
  const resolvedBaseUrl = modelCatalogBaseUrl(providerKey, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);
  await d.ensureModelPickerConsent(providerKey, resolvedBaseUrl);
  // Scoped: selecting a model for ONE provider refreshes only that provider's own price source. Approved but
  // unrelated gateways are not contacted by this action.

  const priceLabel = (id: string): string => {
    const resolved = d.pricing?.priceInfoFor(id, providerKey);
    if (!resolved) { return intentionallyUnknownPriceLabel(id) ?? ''; }
    const p = resolved.price;
    return `$${p.input}/$${p.output} per 1M · ${priceProviderLabel(providerKey)} (${resolved.sourceLabel ?? resolved.source})`;
  };
  const toItem = (m: ModelInfo): vscode.QuickPickItem => ({
    label: m.id,
    description: [
      m.name,
      m.id === defaultModel ? 'recommended' : '',
      m.vision ? 'vision' : '',
      m.source === 'endpoint' ? 'live' : '',
      priceLabel(m.id),
    ].filter(Boolean).join(' · '),
  });

  return new Promise<PickedModel | undefined>((resolve) => {
    const qp = vscode.window.createQuickPick();
    qp.title = 'Choose a model · Pricing: ' + UNODE_BUILD_ORIGIN + '/pricing?lang=en';
    qp.placeholder = 'Choose a model or enter its ID, such as deepseek-v4-flash.';
    qp.ignoreFocusOut = true;
    qp.matchOnDescription = true;

    let catalogItems: vscode.QuickPickItem[] = [];
    const modelById = new Map<string, ModelInfo>();
    let done = false;

    const rebuild = (): void => {
      const typed = qp.value.trim();
      const exists = catalogItems.some((i) => i.label === typed);
      qp.items = typed && !exists ? [{ label: typed, description: 'custom model id' }, ...catalogItems] : catalogItems;
    };
    const finish = (val: string | undefined): void => {
      if (done) { return; }
      done = true;
      const model = val ? modelById.get(val) : undefined;
      resolve(val ? { id: val, measuredContextWindow: model?.measuredContextWindow } : undefined);
      qp.hide();
    };

    qp.onDidChangeValue(rebuild);
    qp.onDidAccept(() => finish(qp.selectedItems[0]?.label ?? (qp.value.trim() || undefined)));
    qp.onDidHide(() => {
      if (!done) { done = true; resolve(undefined); }
      qp.dispose();
    });

    const redirects = new MetadataRedirectSlots();
    const onRedirect: MetadataRedirectReporter = (id, notice) => {
      if (!done && redirects.update(id, notice)) qp.title = redirects.get(id);
    };
    qp.busy = true;
    qp.show();
    void d.refreshPrices({ scope: providerKey, trigger: 'Add Agent model picker', onRedirect });

    d.modelCatalog
      .list(providerKey, resolvedBaseUrl, apiKey, { onRedirect })
      .then((models) => {
        if (done) { return; }
        for (const model of models) {
          modelById.set(model.id, model);
        }
        // If nothing came from a live source (curated catalog or the gateway /models endpoint), the
        // list is the built-in static fallback — surface that non-blockingly instead of silently
        // showing only a handful of models (looks like a regression; usually a missing key/base URL).
        const liveOk = models.some((m) => m.source !== 'static');
        const notice: vscode.QuickPickItem[] = liveOk ? [] : [{
          label: 'Live model list unavailable — showing built-in defaults (check API key / base URL)',
          kind: vscode.QuickPickItemKind.Separator,
        }];
        catalogItems = [...notice, ...models.map(toItem)];
        rebuild();
        const recommended = catalogItems.find((i) => i.label === defaultModel);
        if (recommended) {
          qp.activeItems = [recommended];
        } else if (defaultModel && !qp.value) {
          qp.value = defaultModel;
          rebuild();
        }
      })
      .catch((err) => d.output.warn(`Model catalog fetch failed: ${String(err)}`))
      .finally(() => {
        if (!done) { qp.busy = false; }
      });
  });
}

/**
 * One-click onboarding: stand up a ready-to-run PM + Architect + Senior Developer + Reviewer team
 * on Roam, so a new user sees the core "PM orchestrates a crew" value in seconds.
 */
/** Shared: instantiate a team of the given roles on Roam, then prompt for API key + command enablement. */
export async function instantiateTeam(
  d: DialogDeps,
  roleKeys: (keyof typeof ROLE_TEMPLATES)[],
  label: string,
  offerCurrent = () => true,
  includeStandaloneSolo = true,
): Promise<AgentConfig[]> {
  const rosterCurrent = d.captureRosterTarget?.() ?? (() => true);
  const isCurrent = () => rosterCurrent() && offerCurrent();
  const prepared = await prepareTeam(d, roleKeys, isCurrent, false, includeStandaloneSolo);
  if (!prepared || !isCurrent()) return [];
  for (const config of prepared.members) d.sessionManager.create(config);
  for (const { connectionId, before, after } of prepared.defaultsChanged) d.defaultModelChanged?.(connectionId, before, after);
  await finishTeamCreation(d, prepared.providerKey, label, d.captureRosterTarget?.() ?? (() => true));
  return prepared.members;
}

/** Prepare the entire candidate before changing the live roster. Cancelling either picker is inert. */
async function prepareTeam(d: DialogDeps, roleKeys: (keyof typeof ROLE_TEMPLATES)[],
  isCurrent: () => boolean, replacing: boolean, includeStandaloneSolo = true): Promise<{
  members: AgentConfig[]; providerKey: string; defaultsChanged: { connectionId: string; before: string; after: string }[];
} | undefined> {
  // Teams add a standalone Solo for one-off tasks. First use leaves it out when its connection no longer exists.
  // TeamTools excludes Solo from the PM's delegation roster.
  const roster = includeStandaloneSolo && !roleKeys.includes('solo') ? [...roleKeys, 'solo'] : roleKeys;
  // Honor the configured default provider (set by the setup wizard / Settings → Providers). Previously
  // hardcoded to 'unode', which silently discarded a Claude Headless choice.
  const configured = !d.explicitConnection && d.chooseTeamConnections ? await d.chooseTeamConnections(roster, d.defaultProvider()) : undefined;
  if (!d.explicitConnection && d.chooseTeamConnections && !configured) return undefined;
  if (!isCurrent()) return undefined;
  if (d.currentConnectionResolver) d = { ...d, connectionResolver: d.currentConnectionResolver() };
  const configuredProvider = configured ? legacyProviderIdForConnectionId(configured.connectionId, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY) : undefined;
  if (configured && !configuredProvider) throw new Error('The selected connection is no longer available. Reopen Team connections & models and choose its current connection.');
  const explicit = configured ? { providerKey: configuredProvider!, ...(configured.model ? { model: configured.model } : {}) } : d.explicitConnection;
  const pickedConnection = !explicit && d.chooseConnection
    ? await d.chooseConnection(connectionPickItems(d.defaultProvider(), d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY), 'UnodeAi — Connection / Pay through')
    : undefined;
  if ((!explicit && d.chooseConnection && !pickedConnection) || !isCurrent()) return undefined;
  const providerKey = explicit?.providerKey ?? pickedConnection?.providerKey ?? d.defaultProvider();
  const selection = selectedConnection(d, providerKey);
  const resolver = d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
  const choices = parseTeamRoleConnections(configured?.roleConnections ?? d.roleConnections, roster);
  if (roster.some((roleKey, index) => roleKey === 'pm' && !choices.has(index)) && !canCoordinateTeam(providerKey, resolver)) {
    await showResultNotice('warning', 'The selected connection cannot run a Project Manager or delegate tasks. Choose a coordinator-capable connection to create this team.');
    return undefined;
  }
  const selections = roster.map((roleKey, index) => {
    const choice = choices.get(index);
    const key = choice ? legacyProviderIdForConnectionId(choice.connectionId, resolver) : providerKey;
    if (!key) throw new Error(`The connection for ${ROLE_TEMPLATES[roleKey].name} is unavailable. Review that role before creating the team.`);
    const connection = choice ? selectedConnection(d, key) : selection;
    if (roleKey === 'pm' && !canCoordinateTeam(key, resolver)) throw new Error('The Project Manager’s selected connection cannot delegate tasks. Choose a coordinator-capable connection for that role before creating the team.');
    if (choice && isDynamicCustomConnection(connection.connectionId) && !choice.model
      && !(choice.connectionId === selection.connectionId && explicit?.model) && !connection.profile.catalogModels.length) {
      throw new Error(`Choose a model for ${ROLE_TEMPLATES[roleKey].name} on ${connection.profile.presentation.displayName} before creating the team.`);
    }
    return { key, connection };
  });
  if (!isCurrent()) return undefined;
  const usesDefault = roster.some((_roleKey, index) => !choices.has(index));
  // Custom gateways ship no built-in model catalog, so every preset role would otherwise fall back to the
  // template's Claude-tier id and 404 on the first turn. Ask once for a model (the same consent-gated
  // picker the single-agent flow uses) and apply it to the whole crew; if the user cancels, create nothing
  // rather than a broken team. Built-in gateways keep their per-role tier resolution below, unchanged.
  let crewModelOverride: string | undefined = explicit?.model;
  let crewMeasuredContextWindow: ContextWindowMeasurement | undefined;
  if (usesDefault && isDynamicCustomConnection(selection.connectionId) && explicit?.model) {
    // v0.9.106: the model was chosen with the first goal's connection; it is not asked again.
    crewModelOverride = explicit.model;
  } else if (usesDefault && isDynamicCustomConnection(selection.connectionId)) {
    const secretName = selection.profile.apiKeySecretName;
    const apiKey = secretName ? await d.secrets.get(secretName) : undefined;
    const picked = await pickModel(d, providerKey, '', selection.profile.presentation.endpointDefault, apiKey);
    if (!picked) {
      d.output.info(`Team creation cancelled: no model chosen for ${selection.profile.presentation.displayName}.`);
      return undefined;
    }
    crewModelOverride = picked.id;
    crewMeasuredContextWindow = picked.measuredContextWindow;
  }
  if (!isCurrent()) return undefined;
  const created: AgentConfig[] = [];
  const defaultsChanged: Array<{ connectionId: string; before: string; after: string }> = [];
  const occupied = replacing ? [] : d.sessionManager.getAll().map(session => session.config);
  for (const [index, roleKey] of roster.entries()) {
    const template = ROLE_TEMPLATES[roleKey];
    const roleChoice = choices.get(index); const roleSelection = selections[index];
    const connectionId = roleSelection.connection.connectionId;
    const seed = initialModelForConnection(template, roleSelection.key, roleSelection.connection);
    const chosen = roleChoice?.model ?? (connectionId === selection.connectionId ? crewModelOverride : undefined);
    const model = chosen ?? (await d.freshDefaultModel?.(connectionId, seed) ?? seed);
    if (!isCurrent()) return undefined;
    if (!chosen && model !== seed) defaultsChanged.push({ connectionId, before: seed, after: model });
    // No setWorkingDirectory: the runtime resolves the root per session (SessionInfo.runtimeWorkingDirectory).
    const config = new AgentConfigBuilder(template.role)
      .fromTemplate(roleKey)
      .setName(unoccupiedAgentName([...occupied, ...created].map(config => config.name), template.name))
      .setIcon(distinctAgentIcon(template.icon, [...occupied, ...created].flatMap(config => config.icon ? [config.icon] : [])))
      .setProviderRef(roleSelection.connection.provider)
      // Provider-aware: for 'anthropic' this resolves the role's tier to a Claude model. For a custom
      // gateway, crewModelOverride is the one model the user chose above (applied to every role).
      .setModel(model)
      .setAutoApprove(false)
      .build();
    config.modelOrigin = chosen ? 'chosen' : 'default';
    if (!roleChoice && crewMeasuredContextWindow?.model === config.model) {
      config.measuredContextWindow = crewMeasuredContextWindow;
    }
    applySelectedConnection(config, roleSelection.connection, d);
    const removed = adaptGeneratedConfigToConnection(d, config);
    const rejected = assertCreatableConfig(d, config);
    if (rejected) {
      throw new Error(rejected);
    }
    created.push(config);
    if (removed.length > 0) {
      d.output.info(`${config.name}: ${removed.join(', ')} omitted because this connection is read-only.`);
    }
  }
  const primary = roster.indexOf('pm');
  return { members: created, providerKey: selections[primary >= 0 ? primary : 0]?.key ?? providerKey, defaultsChanged };
}

async function finishTeamCreation(d: DialogDeps, providerKey: string, label: string, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return;
  d.output.info(`Created team: ${label} (provider: ${providerKey}).`);

  // Claude Headless authenticates through the user's own `claude` CLI login. It DOES have an
  // ANTHROPIC_API_KEY entry, but prompting for one here would make the CLI bill per-token instead of
  // drawing on the user's Pro/Max plan — so never prompt for a CLI-auth provider.
  if (!d.suppressInteractivePostCreatePrompts) {
    const secretName = apiKeySecretNameForProvider(providerKey, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);
    const needsKey = secretName && !(await hasProviderKey(d, secretName));
    if (!isCurrent()) return;
    if (needsKey) {
      const choice = await vscode.window.showInformationMessage(
        `Team created (${label}). Set your provider API key to start working.`, 'Set API Key'
      );
      if (!isCurrent()) return;
      if (choice === 'Set API Key') {
        await promptAndStoreProviderKey(d, secretName);
      }
    } else {
      showResultNotice('information', `Team created: ${label}. Send the PM a task to begin.`);
    }
    if (!isCurrent()) return;
    // F2: after creating a team, proactively suggest enabling commands.
    const accepted = await promptCommandApproval(d.commandPolicy.approvalMode, d.projectCommandApprovals);
    if (accepted) {
      // The guided enablement just wrote project grants; reloading from user settings alone would drop them.
      d.reloadCommandPolicy();
    }
  }
}

export async function createDefaultTeam(d: DialogDeps): Promise<AgentConfig[]> {
  if (!d.skipExistingTeamWarning && d.sessionManager.getAll().length > 0) {
    const choice = await vscode.window.showWarningMessage(
      'You already have agents. Add the default PM + Architect + Developer + Reviewer team anyway?', 'Add', 'Cancel'
    );
    if (choice !== 'Add') { return []; }
  }
  return instantiateTeam(d, ['pm', 'architect', 'senior-dev', 'reviewer'], 'PM + Architect + Developer + Reviewer');
}

/**
 * D1 UI: create a new team from a preset, or switch by replacing the current one.
 * Persistence model note: UnodeAi currently stores ONE active roster in workspaceState,
 * optionally mirrored/seeded by one `.unode/team.json`; there is no multi-team profile store.
 */
export type TeamPresetItem = vscode.QuickPickItem & {
  roles: (keyof typeof ROLE_TEMPLATES)[];
  teamLabel: string;
  presetKind: NonNullable<TeamPreset['kind']>;
  verifyCommand?: string;
};

function isTeamPresetItem(item: vscode.QuickPickItem): item is TeamPresetItem {
  return Array.isArray((item as TeamPresetItem).roles);
}

export function teamPresetItems(): vscode.QuickPickItem[] {
  const specialists = (roles: (keyof typeof ROLE_TEMPLATES)[]) =>
    roles.filter((r) => r !== 'pm').map((r) => ROLE_TEMPLATES[r]?.name ?? r).join(', ');
  const software: TeamPresetItem = {
    label: '$(organization) Software Team',
    description: 'PM + Architect + Developer + Reviewer',
    detail: 'Coding team with independent review.',
    roles: ['pm', 'architect', 'senior-dev', 'reviewer'],
    teamLabel: 'Software Team (PM + Architect + Developer + Reviewer)',
    presetKind: 'software',
  };
  const fromPreset = (p: TeamPreset): TeamPresetItem => ({
    label: `${p.kind === 'pack' ? '$(tools)' : '$(briefcase)'} ${p.label}`,
    description: p.description ?? `PM + ${specialists(p.roles)}`,
    detail: `Roles: PM + ${specialists(p.roles)}${p.verifyCommand ? ` | Verify: ${p.verifyCommand}` : ''}`,
    roles: p.roles,
    teamLabel: p.label,
    presetKind: p.kind ?? 'knowledge',
    verifyCommand: p.verifyCommand,
  });
  const presets = Object.values(TEAM_PRESETS);
  const sortedPresets = (kind: NonNullable<TeamPreset['kind']>) => presets
    .filter((preset) => (preset.kind ?? 'knowledge') === kind)
    .sort((left, right) => byDisplayName(left.label, right.label))
    .map(fromPreset);
  return [
    { label: 'Software', kind: vscode.QuickPickItemKind.Separator },
    software,
    // Software-kind presets from the catalog render here; without this filter they exist in
    // TEAM_PRESETS but never appear in the picker at all.
    ...sortedPresets('software'),
    { label: 'Task Packs', kind: vscode.QuickPickItemKind.Separator },
    ...sortedPresets('pack'),
    { label: 'Knowledge Work', kind: vscode.QuickPickItemKind.Separator },
    ...sortedPresets('knowledge'),
  ];
}

export type TeamActionItem = vscode.QuickPickItem & (
  { action: 'preset'; preset: TeamPresetItem }
  | { action: 'saved'; ref: TeamLibraryRef }
  | { action: 'save' }
  | { action: 'restore' }
);

/**
 * v0.9.100 (the Owner): a group heading on its own line, left-aligned. A labelled quick pick separator shows on the far
 * right of the group's first row, and an extension cannot change that, so the heading is an ordinary row under a bare
 * rule. It has no action: choosing it does nothing and the menu stays open.
 */
function teamMenuHeading(label: string): vscode.QuickPickItem[] {
  return [{ label: '', kind: vscode.QuickPickItemKind.Separator }, { label }];
}

/** Only manually saved teams can be deleted from the unified picker; defaults and recovery snapshots cannot. */
export function teamActionHasDeleteControl(item: TeamActionItem): boolean {
  return item.action === 'saved';
}

export function teamActionItems(
  currentCount: number,
  savedTeams: readonly TeamLibraryEntry[] = [],
  saveIcon?: vscode.Uri,
): (TeamActionItem | vscode.QuickPickItem)[] {
  const presets = teamPresetItems()
    .filter(isTeamPresetItem)
    .sort((left, right) => byDisplayName(left.teamLabel, right.teamLabel));
  const manual = savedTeams
    .filter((entry) => !entry.automatic)
    .sort((left, right) => byDisplayName(left.label, right.label) || left.scope.localeCompare(right.scope));
  // v0.9.100 (the Owner): the actions on this team first, then the teams to load. A quick pick cannot colour text or a
  // row, so the coloured icon is what sets Save apart.
  const items: (TeamActionItem | vscode.QuickPickItem)[] = [
    {
      label: 'Save current team...',
      ...(saveIcon ? { iconPath: saveIcon } : {}),
      description: 'Save the current team under a name',
      detail: currentCount > 0 ? `Save the current ${currentCount}-agent team.` : 'Create a team first, then save it here.',
      action: 'save',
    },
    ...(savedTeams.some((entry) => entry.automatic) ? [{
      label: '$(history) Restore a previous team...',
      description: 'Browse automatic snapshots',
      detail: 'Teams saved before switching.',
      action: 'restore' as const,
    }] : []),
    ...teamMenuHeading('Load system defaults'),
    ...presets.map((preset): TeamActionItem => ({
      ...preset,
      description: currentCount > 0 ? `Replace ${currentCount} current agent(s)` : 'Create this team',
      detail: currentCount > 0 ? `Replace the current team with ${preset.teamLabel}.` : `Create ${preset.teamLabel}.`,
      action: 'preset',
      preset,
    })),
  ];
  // The primary team picker is the one place a person needs to remember for saving, loading, and deleting a team.
  if (manual.length > 0) {
    items.push(...teamMenuHeading('Load saved teams'));
    items.push(...manual.map((entry): TeamActionItem => ({
      label: `$(organization) ${entry.label}`,
      description: entry.scope === 'workspace' ? 'This project (in the repository)' : 'All projects',
      detail: describeTeamEntry(entry),
      action: 'saved',
      ref: { scope: entry.scope, slug: entry.slug },
    })));
  }
  return items;
}

export async function createTeamFromPreset(d: DialogDeps, selectedAction?: TeamActionItem): Promise<AgentConfig[]> {
  const isCurrent = d.captureRosterTarget?.() ?? (() => true);
  const currentCount = d.sessionManager.getAll().length;
  const isTeamAction = (item: TeamActionItem | vscode.QuickPickItem): item is TeamActionItem => 'action' in item;
  const action = selectedAction ?? await (async (): Promise<TeamActionItem | undefined> => {
    const savedTeams = await d.listSavedTeams?.() ?? [];
    const actions = teamActionItems(currentCount, savedTeams, d.teamSaveIcon);
    const selected = await vscode.window.showQuickPick<TeamActionItem | vscode.QuickPickItem>(actions, {
      title: 'Create, Save or Open Team',
      placeHolder: 'Choose a system default or one of your saved teams',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    return selected && isTeamAction(selected) ? selected : undefined;
  })();
  if (!action || !isCurrent()) { return []; }

  if (action.action === 'saved') {
    return d.openSavedTeam?.(action.ref) ?? [];
  }
  if (action.action === 'save') {
    await d.saveCurrentTeam?.();
    return [];
  }
  if (action.action === 'restore') {
    return d.restorePreviousTeam?.() ?? [];
  }

  let replacing = currentCount === 0;
  if (currentCount > 0) {
    const choice = await vscode.window.showWarningMessage(
      `This replaces your current ${currentCount} agent(s) only if you choose Replace. How should "${action.preset.teamLabel}" be applied?`,
      { modal: true },
      'Keep current team',
      'Add to current team',
      'Replace current team',
    );
    if (!isCurrent() || (choice !== 'Add to current team' && choice !== 'Replace current team')) return [];
    replacing = choice === 'Replace current team';
  }
  // A missing host transaction is not permission to fall back to deleting sessions one by one.
  if (replacing && !d.replacePresetTeam) throw new Error('The team replacement service is unavailable. Your current team was not changed.');
  const prepared = await prepareTeam(d, action.preset.roles, isCurrent, replacing);
  if (!prepared || !isCurrent()) return [];
  if (replacing) {
    const document: TeamFileDocument = { members: prepared.members, workflows: [], mcpServers: [] };
    // This choice is policy, not execution permission. Absence stays absent when declined. Add never
    // changes the existing team's policy, and presets never rewrite the legacy global setting.
    if (action.preset.verifyCommand && !d.suppressInteractivePostCreatePrompts) {
      const choice = await vscode.window.showInformationMessage(
        `${action.preset.teamLabel}: save its recommended completion check (${action.preset.verifyCommand}) to this team's settings? This does not grant permission to run it.`,
        { modal: true }, 'Skip', 'Use Verify Command');
      if (!isCurrent()) return [];
      if (choice === 'Use Verify Command') document.completionVerification = { mode: 'command', command: action.preset.verifyCommand };
    }
    if (!await d.replacePresetTeam!(document, isCurrent)) return [];
  } else {
    for (const config of prepared.members) d.sessionManager.create(config);
  }
  for (const { connectionId, before, after } of prepared.defaultsChanged) d.defaultModelChanged?.(connectionId, before, after);
  await finishTeamCreation(d, prepared.providerKey, action.preset.teamLabel, d.captureRosterTarget?.() ?? (() => true));
  return prepared.members;
}
/**
 * Solo / Fast mode (v0.3.0): create the single generalist "Solo" agent on Roam. One agent that does
 * the whole task itself (no delegation, no review gate) — the fast path for simple/everyday work.
 * Returns the existing solo agent if there already is one (idempotent).
 */
/**
 * Pick the folder a Solo agent will read/write/run inside (G-003c). Defaults to the open workspace
 * folder(s) but lets the user choose any folder on disk — so you can point the agent at a project
 * without having to open it as the VS Code workspace. Returns undefined if the user cancels.
 */
export async function resolveSoloWorkingDirectory(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const CHOOSE = 'choose';
  const items: (vscode.QuickPickItem & { value: string })[] = folders.map((f) => ({
    label: `$(folder) ${f.name}`,
    description: f.uri.fsPath,
    value: f.uri.fsPath,
  }));
  items.push({
    label: '$(folder-opened) Choose another folder…',
    description: 'Pick any folder on disk for this agent to work in',
    value: CHOOSE,
  });

  let chosen: string;
  if (folders.length === 0) {
    chosen = CHOOSE; // no workspace open → go straight to the folder picker
  } else {
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Solo agent — working folder',
      placeHolder: 'Where should this agent read, write, and run commands?',
    });
    if (!pick) { return undefined; }
    chosen = pick.value;
  }

  if (chosen === CHOOSE) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      title: "Choose the Solo agent's working folder",
      openLabel: 'Work here',
      defaultUri: folders[0]?.uri,
    });
    if (!picked || picked.length === 0) { return undefined; }
    return picked[0].fsPath;
  }
  return chosen;
}

export async function createSoloAgent(d: DialogDeps, isCurrent = () => true): Promise<AgentConfig | undefined> {
  const existing = d.sessionManager.getAll().find((s) => s.config.role === 'solo');
  if (existing) { return existing.config; }

  // No working dir is pinned: the runtime resolves the root per session (the agent works in the open
  // workspace, or its worktree). If a task references a file outside that root, the out-of-root handler in
  // extension.ts asks the user (in context) to switch.
  const template = ROLE_TEMPLATES['solo'];
  const providerKey = d.explicitConnection?.providerKey ?? await chooseConnectionForNewAgent(d, 'UnodeAi Solo — Connection / Pay through');
  const selection = selectedConnection(d, providerKey);
  // Custom gateways have no built-in catalog, so initialModelForConnection would pin the solo template's
  // fixed id and 404. Ask for a model (same picker the Add-Agent flow uses); abort on cancel. Built-in
  // gateways keep their tier-resolved model with no extra prompt.
  const seed = initialModelForConnection(template, providerKey, selection);
  let soloModel = d.explicitConnection?.model ?? seed;
  let soloPickedModel: PickedModel | undefined;
  if (isDynamicCustomConnection(selection.connectionId) && !d.explicitConnection?.model) {
    const secretName = selection.profile.apiKeySecretName;
    const apiKey = secretName ? await d.secrets.get(secretName) : undefined;
    const picked = await pickModel(d, providerKey, '', selection.profile.presentation.endpointDefault, apiKey);
    if (!picked) { return undefined; }
    soloModel = picked.id;
    soloPickedModel = picked;
  }
  const chosenModel = !!(d.explicitConnection?.model || soloPickedModel);
  if (!chosenModel) soloModel = await d.freshDefaultModel?.(selection.connectionId, seed) ?? seed;
  const config = new AgentConfigBuilder(template.role)
    .fromTemplate('solo')
    .setName(uniqueAgentName(d, template.name))
    .setIcon(distinctAgentIcon(template.icon, rosterIcons(d)))
    .setProviderRef(selection.provider)
    .setModel(soloModel)
    .setAutoApprove(false)
    .build();
  if (soloPickedModel) { applyPickedContextWindow(config, soloPickedModel, config.name); }
  config.modelOrigin = chosenModel ? 'chosen' : 'default';
  applySelectedConnection(config, selection, d);
  const removed = adaptGeneratedConfigToConnection(d, config);
  const rejected = assertCreatableConfig(d, config);
  if (rejected) {
    await showResultNotice('warning', rejected);
    return undefined;
  }
  if (!isCurrent()) return undefined;
  d.sessionManager.create(config);
  if (!chosenModel && soloModel !== seed) d.defaultModelChanged?.(selection.connectionId, seed, soloModel);
  d.output.info(`Solo agent created: ${config.name} (model ${config.model}).`);
  if (removed.length > 0) {
    void showResultNotice('information', `${config.name} uses a read-only connection. ${removed.join(', ')} will not be available.`);
  }

  const secretName = apiKeySecretNameForProvider(providerKey, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);
  // v0.9.106: the first-use path checked the connection before creating; it asks nothing after.
  if (!d.suppressInteractivePostCreatePrompts && secretName && !(await hasProviderKey(d, secretName))) {
    const choice = await vscode.window.showInformationMessage(
      'Solo agent created. Set your provider API key to start working.', 'Set API Key'
    );
    if (choice === 'Set API Key') {
      await promptAndStoreProviderKey(d, secretName);
    }
  }
  return config;
}

export type AddAgentRoleItem = vscode.QuickPickItem & { roleKey: keyof typeof ROLE_TEMPLATES };

export function addAgentRoleItems(): AddAgentRoleItem[] {
  const roleKeys = (Object.keys(ROLE_TEMPLATES) as (keyof typeof ROLE_TEMPLATES)[])
    .sort((left, right) => byDisplayName(ROLE_TEMPLATES[left].name, ROLE_TEMPLATES[right].name));
  return roleKeys.map((key) => ({
    label: `${ROLE_TEMPLATES[key].icon ?? '🤖'} ${ROLE_TEMPLATES[key].name}`,
    description: ROLE_TEMPLATES[key].description ?? '',
    detail: `Skills: ${ROLE_TEMPLATES[key].skills.map((s) => s.name).join(', ')}`,
    roleKey: key,
  }));
}

export async function showAddAgentDialog(d: DialogDeps): Promise<AgentConfig | undefined> {
  const rolePick = await vscode.window.showQuickPick(
    addAgentRoleItems(),
    { placeHolder: 'Select agent role', title: 'Add UnodeAi Agent — Choose Role' }
  );
  if (!rolePick) { return undefined; }

  // The configured default connection sorts first. All labels/billing/privacy facts come from the registry.
  const providerKey = await chooseConnectionForNewAgent(d, 'UnodeAi — Connection / Pay through');
  const selection = selectedConnection(d, providerKey);

  const template = ROLE_TEMPLATES[rolePick.roleKey];

  const nameInput = await vscode.window.showInputBox({
    title: 'UnodeAi — Agent Name',
    prompt: 'Name for this agent (shown in the team panel and message log).',
    value: uniqueAgentName(d, template.name),
    ignoreFocusOut: true,
  });
  if (nameInput === undefined) { return undefined; }
  const agentName = uniqueAgentName(d, nameInput.trim() || template.name);

  // No setWorkingDirectory: the runtime resolves the root per session (SessionInfo.runtimeWorkingDirectory).
  const builder = new AgentConfigBuilder(template.role)
    .fromTemplate(rolePick.roleKey)
    .setName(agentName)
    .setProviderRef(selection.provider)
    .setAutoApprove(false);

  // Provider-aware in every case: for 'anthropic' this resolves the role's tier to the CURRENT Claude model
  // (e.g. claude-sonnet-5-5) rather than leaving the template's stale hardcoded `model`.
  const seed = initialModelForConnection(template, providerKey, selection);
  builder.setModel(await d.freshDefaultModel?.(selection.connectionId, seed) ?? seed);

  const config = builder.build();
  applySelectedConnection(config, selection, d);
  const removed = adaptGeneratedConfigToConnection(d, config);
  const rejected = assertCreatableConfig(d, config);
  if (rejected) {
    await showResultNotice('warning', rejected);
    return undefined;
  }

  if (config.backend === 'openai-compat') {
    if (template.modelRationale) {
      d.output.info(`Recommended model for ${template.role}: ${config.model} — ${template.modelRationale}`);
    }
    const secretName = selection.profile.apiKeySecretName;
    const apiKey = secretName ? await d.secrets.get(secretName) : undefined;
    const model = await pickModel(d, providerKey, config.model, selection.profile.presentation.endpointDefault, apiKey);
    if (!model) { return undefined; }
    config.model = model.id;
    applyPickedContextWindow(config, model, selection.profile.presentation.displayName);
  } else {
    const models = d.cliCatalogModels?.(selection.connectionId) ?? selection.profile.catalogModels;
    const modelPick = await vscode.window.showQuickPick(
      [...models].sort((a, b) => Number(b.id === config.model) - Number(a.id === config.model))
        .map((model) => ({ label: model.id, description: model.name })),
      {
        title: `UnodeAi — Model available on ${selection.profile.presentation.displayName}`,
        placeHolder: `${selection.profile.presentation.runtimeLabel} · ${selection.profile.presentation.billingLabel}`,
      }
    );
    if (!modelPick) { return undefined; }
    config.model = modelPick.label;
  }
  config.modelOrigin = 'chosen';
  config.route = routeForConnectionId(selection.connectionId, config.model, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);

  d.sessionManager.create(config);
  d.output.info(`Agent added: ${config.name} (${config.role})`);
  if (removed.length > 0) {
    void showResultNotice('information', `${config.name} uses a read-only connection. ${removed.join(', ')} will not be available.`);
  }

  const secretName = apiKeySecretNameForProvider(providerKey, d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY);
  if (secretName && !(await hasProviderKey(d, secretName))) {
    const choice = await vscode.window.showInformationMessage(
      `Agent "${config.name}" added. No API key stored for ${secretName}.`,
      'Set API Key', memberInstructionsLabel({ agentId: config.id, name: config.name })
    );
    if (choice === 'Set API Key') {
      await promptAndStoreProviderKey(d, secretName);
    } else if (choice === memberInstructionsLabel({ agentId: config.id, name: config.name })) {
      await openMemberInstructions({ agentId: config.id, name: config.name });
    }
  } else {
    showMemberAddedNotice(`Agent "${config.name}" added to your team`, { agentId: config.id, name: config.name });
  }
  return config;
}

async function hasProviderKey(d: DialogDeps, secretName: string): Promise<boolean> {
  return !!environmentValue(process.env, secretName, process.platform) || await d.secrets.has(secretName);
}

/**
 * Edit an existing agent in place (P2#14) — previously you had to delete & re-create. Lets the user
 * rename, change the model (takes effect next turn for in-process agents), or set a fallback model.
 */
export async function showEditAgentDialog(d: DialogDeps, agentId: string): Promise<void> {
  const info = d.sessionManager.get(agentId);
  if (!info) {
    showResultNotice('warning', 'Agent not found.');
    return;
  }
  const cfg = info.config;

  const field = await vscode.window.showQuickPick(
    [
      { label: '✏ Rename', detail: `Current: ${cfg.name}`, key: 'name' },
      { label: '🤖 Change model', detail: `Current: ${cfg.model}`, key: 'model' },
      { label: '↪ Set fallback model', detail: cfg.fallbackModel ? `Current: ${cfg.fallbackModel}` : 'none', key: 'fallback' },
      { label: '🔧 Tool calling', detail: `Current: ${cfg.toolProtocol ?? 'native'} (OpenAI-compatible agents)`, key: 'toolProtocol' },
      { label: '🗜 Smart compaction…', detail: `Current: ${smartCompactionChoiceLabel(cfg)}`, key: 'smartCompaction' },
    ],
    { title: `Edit ${cfg.name}`, placeHolder: 'What do you want to change?' }
  );
  if (!field) { return; }
  if (field.key === 'smartCompaction') {
    // One editor for this choice: the agent's settings, opened on its Smart compaction group.
    await vscode.commands.executeCommand('unode.openAgentBuilder', { agentId, focus: 'smart-compaction' });
    return;
  }

  if (field.key === 'name') {
    const name = await vscode.window.showInputBox({
      title: 'UnodeAi — Rename Agent', value: cfg.name, ignoreFocusOut: true,
    });
    if (name === undefined) { return; }
    cfg.name = uniqueAgentName(d, name.trim() || cfg.name);
  } else if (field.key === 'toolProtocol') {
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Native function calling', detail: 'Standard tool calling. Default for most models.', value: 'native' as const },
        { label: 'XML tool calling', detail: 'Use XML if standard tool calling fails with your model.', value: 'xml' as const },
      ],
      { title: 'Tool calling protocol', placeHolder: 'How should this OpenAI-compatible agent call tools?' }
    );
    if (!pick) { return; }
    cfg.toolProtocol = pick.value;
  } else {
    // The model picker uses one registry revision for the selected connection and its key.
    const picker = d.currentConnectionResolver ? { ...d, connectionResolver: d.currentConnectionResolver() } : d;
    const resolver = picker.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
    let providerKey = cfg.route?.connectionId ?? cfg.provider.providerId;
    let secretName: string | undefined;
    try {
      const route = agentRouteFromLegacyConfig(cfg, resolver);
      providerKey = legacyProviderIdForConnectionId(route.connectionId, resolver) ?? route.connectionId;
      secretName = apiKeySecretNameForRoute(route, resolver);
    } catch {
      // An unresolved route can still use manual model entry without sending a credential.
    }
    const profile = connectionProfileForAgent(cfg, resolver);
    const apiKey = secretName ? await d.secrets.get(secretName) : undefined;
    const picked = await pickModel(picker, providerKey, cfg.model, profile?.presentation.endpointDefault, apiKey);
    if (!picked) { return; }
    if (field.key === 'model') {
      // setModel updates the live config so the change applies on the next turn (in-process).
      if (!d.sessionManager.setModel(agentId, picked.id)) { cfg.model = picked.id; }
      applyPickedContextWindow(d.sessionManager.get(agentId)?.config ?? cfg, picked, profile?.presentation.displayName ?? providerKey);
    } else {
      cfg.fallbackModel = picked.id;
    }
  }

  d.onRosterChanged?.();
  d.output.info(`Edited agent ${cfg.name} (${field.key}).`);
  showResultNotice('information', `Updated ${cfg.name}.`);
}

export async function showSendMessageDialog(
  d: DialogDeps,
  targets: AgentConfig[],
  request?: unknown,
  submitUserTask?: (agentId: string, instruction: string, files: string[]) => Message,
): Promise<Message | undefined> {
  const direct = parseDirectSendRequest(request, targets);
  if (direct) {
    const message = d.messageBus.send(
      'user',
      direct.targetId,
      'task.assign',
      { instruction: direct.instruction, files: direct.files },
      'normal'
    );
    d.output.info(`Message sent to ${direct.targetId}: ${direct.instruction.slice(0, 80)}`);
    return message;
  }

  const targetPick = await vscode.window.showQuickPick(
    [
      { label: 'Broadcast to All', description: 'Send to every agent', targetId: '*' },
      ...targets.map((a) => ({ label: a.name, description: a.role, detail: `Model: ${a.model}`, targetId: a.id })),
    ],
    { placeHolder: 'Select target agent', title: 'Send Message to Agent' }
  );
  if (!targetPick) { return undefined; }

  const message = await vscode.window.showInputBox({
    prompt: 'Enter your task instruction',
    placeHolder: 'e.g., Implement the authentication middleware for Express',
  });
  if (!message) { return undefined; }

  const files = vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri.fsPath] : [];
  const sent = submitUserTask
    ? submitUserTask(targetPick.targetId, message, files)
    : d.messageBus.send('user', targetPick.targetId, 'task.assign', { instruction: message, files }, 'normal');
  d.output.info(`Message sent to ${targetPick.targetId}: ${message.slice(0, 80)}`);
  return sent;
}

function parseDirectSendRequest(
  request: unknown,
  targets: AgentConfig[]
): { targetId: string | '*'; instruction: string; files: string[] } | undefined {
  if (!request || typeof request !== 'object') {
    return undefined;
  }
  const raw = request as { targetId?: unknown; instruction?: unknown; files?: unknown };
  if (typeof raw.targetId !== 'string' || typeof raw.instruction !== 'string' || !raw.instruction.trim()) {
    return undefined;
  }
  const targetIds = new Set(['*', ...targets.map((a) => a.id)]);
  if (!targetIds.has(raw.targetId)) {
    return undefined;
  }
  const files = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string') : [];
  return { targetId: raw.targetId, instruction: raw.instruction, files };
}

let workflowInspectionSequence = 0;

/** Virtual documents are read-only; release their snapshot/provider when the tab closes. */
async function openWorkflowRunRecord(content: string): Promise<void> {
  const scheme = `unode-workflow-run-${++workflowInspectionSequence}`;
  const uri = vscode.Uri.parse(`${scheme}:/workflow-run.md`);
  const provider = vscode.workspace.registerTextDocumentContentProvider(scheme, { provideTextDocumentContent: () => content });
  const closed = vscode.workspace.onDidCloseTextDocument(document => {
    if (document.uri.toString() === uri.toString()) { provider.dispose(); closed.dispose(); }
  });
  try {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
  } catch (error) {
    provider.dispose(); closed.dispose();
    throw error;
  }
}

type RunPick = vscode.QuickPickItem & { workflow?: WorkflowTemplate; run?: WorkflowInstance; boundary?: string };

function workflowRecordReason(run: WorkflowInstance, boundary?: string): string {
  const step = run.currentStep ?? 'None';
  if (boundary) return vscode.l10n.t('Auto Transition is off at step ‘{0}’. Continue runs this step using the workflow as it was when this run started.', step);
  if (run.continueIssue?.kind === 'missing-recipient') {
    return vscode.l10n.t('Step ‘{0}’ needs recipient ‘{1}’. Add the member to your team to run this workflow again.',
      step, run.continueIssue.recipient);
  }
  if (run.continueIssue?.kind === 'interrupted') {
    return vscode.l10n.t('The editor reloaded while continuing step ‘{0}’. Its outcome is unproven. Open Run Workflow to inspect the record.', step);
  }
  return run.heldReason ?? 'This run is paused.';
}

async function workflowRecordIssueNotice(run: WorkflowInstance, inspect = false): Promise<void> {
  const kind = run.continueIssue?.kind;
  const edit = vscode.l10n.t('Edit Workflow');
  const label = kind === 'missing-recipient' ? vscode.l10n.t('Add agent')
    : kind === 'incompatible-route' ? edit : vscode.l10n.t('Run Workflow');
  const actions = inspect && run.origin === 'saved' && label !== edit ? [label, edit] : [label];
  const action = await vscode.window.showWarningMessage(workflowRecordReason(run), ...actions);
  if (action === edit) await vscode.commands.executeCommand('unode.editWorkflow');
  else if (action === label) await vscode.commands.executeCommand(kind === 'missing-recipient' ? 'unode.addAgent' : 'unode.runWorkflow');
}

export function showInterruptedWorkflowContinue(run: WorkflowInstance): void {
  void workflowRecordIssueNotice(run);
}

async function continueWorkflowRecord(engine: WorkflowEngine, id: string, boundary: string): Promise<boolean> {
  const result = await engine.continueRun(id, boundary);
  if (result === 'save-failed') {
    void showResultNotice('warning', vscode.l10n.t('Continue could not be saved. This step was not sent.'));
  } else if (result?.continueIssue) {
    void workflowRecordIssueNotice(result);
  }
  return result !== undefined;
}

export async function showWorkflowCleanupSaveFailure(): Promise<void> {
  const retry = vscode.l10n.t('Run Workflow');
  const action = await vscode.window.showWarningMessage(vscode.l10n.t(
    'Run record cleanup could not be saved. The records are still available. Open Run Workflow to try again.',
  ), retry);
  if (action === retry) await vscode.commands.executeCommand('unode.runWorkflow');
}

async function showRunRecordCleanup(engine: WorkflowEngine): Promise<void> {
  const { enabled, excess, lastAutomaticCleanup } = engine.getRunRecordCleanup();
  const immediate = excess === 0 ? vscode.l10n.t('No records are removed now.')
    : excess === 1 ? vscode.l10n.t('Choosing this now removes 1 older record in this workspace.')
      : vscode.l10n.t('Choosing this now removes {0} older records in this workspace.', excess);
  const current = vscode.l10n.t('Current choice');
  const pick = await vscode.window.showQuickPick([
    { label: vscode.l10n.t('Off (keep all records)'), description: enabled ? undefined : current, enabled: false },
    {
      label: vscode.l10n.t('Keep the most recent 100 records'),
      description: enabled ? current : undefined,
      detail: [immediate, vscode.l10n.t('Only interrupted and paused records that cannot resume count toward 100. Running and resumable runs are kept. Newest means latest start time; records without a valid time are oldest. Removing records keeps conversations, Activity results, files and saved workflows. Removed records cannot be restored.')].join(' '),
      enabled: true,
    },
  ], {
    title: vscode.l10n.t('Run record cleanup'),
    placeHolder: lastAutomaticCleanup
      ? vscode.l10n.t('This workspace · Last cleanup kept {0} eligible records and removed {1}.',
        lastAutomaticCleanup.remaining, lastAutomaticCleanup.removed)
      : vscode.l10n.t('Applies to this workspace'),
  });
  if (!pick) return;
  try {
    const { remaining, removed } = await engine.setRunRecordCleanup(pick.enabled);
    showResultNotice('information', pick.enabled
      ? vscode.l10n.t('Automatic cleanup is on for this workspace. Kept {0} eligible records; removed {1}.', remaining, removed)
      : vscode.l10n.t('Automatic cleanup is off for this workspace. Removed records are not restored.'));
  } catch {
    void showWorkflowCleanupSaveFailure();
  }
}

function pickRunWorkflow(engine: WorkflowEngine, workflows: WorkflowTemplate[]): Promise<RunPick | 'cleanup' | undefined> {
  const items: RunPick[] = [];
  for (const builtin of [true, false]) {
    items.push({ label: builtin ? 'Built-in' : 'Saved', kind: vscode.QuickPickItemKind.Separator });
    items.push(...workflows.filter(w => w.builtin === builtin).map(workflow => ({
      label: workflow.name, description: workflow.description,
      detail: `${workflow.steps.length} steps`, workflow,
    })));
  }
  const remove = { iconPath: new vscode.ThemeIcon('trash'), tooltip: vscode.l10n.t('Remove record') };
  const resume = { iconPath: new vscode.ThemeIcon('play'), tooltip: vscode.l10n.t('Continue') };
  const cleanup = { iconPath: new vscode.ThemeIcon('settings-gear'), tooltip: vscode.l10n.t('Run record cleanup') };
  return new Promise(resolve => {
    const picker = vscode.window.createQuickPick<RunPick>();
    picker.placeholder = 'Select workflow to run';
    picker.title = vscode.l10n.t('Run Workflow');
    picker.buttons = [cleanup];
    const refresh = () => {
      const retained = engine.getRetainedRunRecords();
      picker.items = retained.length ? [...items,
        { label: 'Interrupted and paused runs', kind: vscode.QuickPickItemKind.Separator },
        ...retained.map(run => {
          const boundary = engine.getContinueBoundary(run.id);
          const steps = `Next step: ${run.currentStep ?? 'None'}. Last verified step: ${run.lastVerifiedStep ?? 'None'}.`;
          return {
            label: run.config.name, description: run.startedAt,
            detail: boundary ? `${workflowRecordReason(run, boundary)} ${steps}` : steps,
            buttons: [...(engine.canRemoveRunRecord(run.id) ? [remove] : []), ...(boundary ? [resume] : [])],
            run, boundary,
          };
        }),
      ] : items;
    };
    let hidden = false;
    const records = engine.onRunRecordsChanged(refresh);
    picker.onDidHide(() => { hidden = true; records.dispose(); picker.dispose(); resolve(undefined); });
    picker.onDidAccept(() => {
      if (!picker.enabled || !picker.selectedItems[0]) return;
      resolve(picker.selectedItems[0]);
      picker.hide();
    });
    picker.onDidTriggerButton(button => {
      if (!picker.enabled || button !== cleanup) return;
      resolve('cleanup');
      picker.hide();
    });
    picker.onDidTriggerItemButton(async ({ button, item }) => {
      if (!picker.enabled || !item.run) return;
      if (button === resume && item.boundary) {
        await continueWorkflowRecord(engine, item.run.id, item.boundary);
        if (!hidden) refresh();
        return;
      }
      if (button !== remove) return;
      picker.busy = true;
      picker.enabled = false;
      try {
        const result = await engine.removeRunRecord(item.run.id);
        if (result === 'removed') showResultNotice('information', vscode.l10n.t('Run record removed.'));
        if (result === 'protected') showResultNotice('warning', vscode.l10n.t('This run is running or can resume. Its record was kept.'));
      } catch {
        void showWorkflowCleanupSaveFailure();
      } finally {
        if (!hidden) {
          refresh();
          picker.busy = false;
          picker.enabled = true;
        }
      }
    });
    refresh();
    picker.show();
  });
}

export async function showRunWorkflowDialog(d: DialogDeps): Promise<void> {
  const workflows = await d.workflowEngine.listWorkflows();
  let pick = await pickRunWorkflow(d.workflowEngine, workflows);
  while (pick === 'cleanup') {
    await showRunRecordCleanup(d.workflowEngine);
    pick = await pickRunWorkflow(d.workflowEngine, workflows);
  }
  if (!pick) { return; }
  if (pick.run) {
    const run = d.workflowEngine.getWorkflow(pick.run.id);
    if (!run) return;
    const boundary = d.workflowEngine.getContinueBoundary(run.id);
    const reason = workflowRecordReason(run, boundary);
    const detail = [reason,
      `Next step: ${run.currentStep ?? 'None'}. Last verified step: ${run.lastVerifiedStep ?? 'None'}.`,
      run.lastResult ? `Last result (${run.lastResult.step}): ${run.lastResult.output}` : '',
      run.context.__unverifiedGates ? 'Unverified checks.' : '',
      run.origin === 'saved' ? 'Rerunning may repeat completed work and stop again. Use UnodeAi: Edit Workflow to change the transition for a new run.' : '',
    ].filter(Boolean).join('\n\n');
    await openWorkflowRunRecord(`${run.config.name}\n\n${detail}`);
    if (run.continueIssue) {
      await workflowRecordIssueNotice(run, true);
    } else if (boundary || run.origin === 'saved') {
      const resume = vscode.l10n.t('Continue');
      const edit = vscode.l10n.t('Edit Workflow');
      const actions = [...(boundary ? [resume] : []), ...(run.origin === 'saved' ? [edit] : [])];
      const action = await vscode.window.showInformationMessage(boundary ? reason : 'Paused workflow record opened.', ...actions);
      if (action === edit) await vscode.commands.executeCommand('unode.editWorkflow');
      if (action === resume && boundary && !await continueWorkflowRecord(d.workflowEngine, run.id, boundary)) {
        await vscode.commands.executeCommand('unode.runWorkflow');
      }
    }
    return;
  }
  const workflow = pick.workflow;
  if (!workflow) return;
  if (!workflow.builtin) {
    const notices: string[] = [];
    if (workflow.savedDefinition?.triggers?.length) notices.push('Run Workflow is a manual launch. Configured triggers do not run.');
    for (let i = 1; i < workflow.steps.length; i++) {
      const step = workflow.steps[i];
      // A branch/default on the preceding step takes an immediate jump instead of a linear transition.
      const branches = workflow.steps[i - 1].branches ?? [];
      if (!step.autoTransition && !branches.some(b => !offeredBranchLabels([b])?.length)) {
        const bypass = workflow.steps.slice(0, i).some(s => s.branches?.some(b => workflow.steps.findIndex(t => t.id === b.goto) >= i));
        notices.push(`Auto Transition is off at step "${step.id}"${bypass ? ' if reached linearly' : ''}. Rerunning may repeat completed work and stop here again. Use UnodeAi: Edit Workflow to change it for a new run.`);
      }
    }
    if (notices.length) showResultNotice('information', notices.join('\n'));
  }

  const seed = await vscode.window.showInputBox({
    prompt: 'Describe the task to seed this workflow',
    placeHolder: 'e.g., Add rate limiting to the public API',
  });
  if (seed === undefined) { return; }

  let run: WorkflowInstance;
  try {
    run = await d.workflowEngine.runSelection(workflow, { request: seed }, seed);
  } catch (error) {
    if (!(error instanceof WorkflowLaunchError)) throw error;
    const label = error.repair === 'picker' ? 'Run Workflow' : error.repair === 'add-agent' ? 'Add agent' : 'Edit Workflow';
    const action = await vscode.window.showWarningMessage(error.message, label);
    if (action === label) await vscode.commands.executeCommand(error.repair === 'picker' ? 'unode.runWorkflow'
      : error.repair === 'add-agent' ? 'unode.addAgent' : 'unode.editWorkflow');
    return;
  }
  if (run.status === 'cancelled' || run.status === 'failed') return;
  if (run.status === 'paused') {
    const action = await vscode.window.showWarningMessage(workflowRecordReason(run, d.workflowEngine.getContinueBoundary(run.id)), 'Run Workflow');
    if (action === 'Run Workflow') await vscode.commands.executeCommand('unode.runWorkflow');
    return;
  }
  d.output.info(`Workflow "${pick.label}" started`);
  showResultNotice('information', `Workflow "${pick.label}" is running`);
}

type SecretPick = vscode.QuickPickItem & { custom?: boolean; secretName?: string };

function connectionIdForSecret(d: DialogDeps, secretName: string): string | undefined {
  const resolver = d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
  return resolver.profiles.find((profile) => profile.apiKeySecretName === secretName)?.id;
}

/** Prompt for a built-in provider key, then cross the one user-initiated storage boundary. */
export async function promptAndStoreProviderKey(d: DialogDeps, secretName: string, displayName?: string, firstUse = false): Promise<boolean> {
  const name = displayName ?? (d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY).profiles
    .find(profile => profile.apiKeySecretName === secretName)?.presentation.displayName;
  const value = await vscode.window.showInputBox({
    title: name ? `UnodeAi – Set key for ${name}` : 'UnodeAi – Set API key',
    prompt: firstUse && name ? `Paste your ${name} API key. Press Enter to save it.` : 'Paste the API key. VS Code stores it encrypted.',
    password: true,
    ignoreFocusOut: true,
    validateInput: (input) => input.trim() ? undefined : firstUse ? 'Enter an API key.' : 'Paste a non-empty value, or press Esc to cancel.',
  });
  if (!value || !value.trim()) {
    return false;
  }
  await d.storeUserInitiatedProviderKey(secretName, value.trim(), connectionIdForSecret(d, secretName));
  return true;
}

export async function showSetApiKeyDialog(d: DialogDeps, localOnly = false): Promise<string | undefined> {
  const resolver = d.connectionResolver ?? BUILTIN_CONNECTION_REGISTRY;
  // Same order as every other connection picker, with the secret name available for search.
  const providers = stableProviderSort(
    resolver.profiles.filter((profile) => profile.authKind === 'api-key' && !isDynamicCustomConnection(profile.id)),
    (profile) => profile.id,
  );
  // QuickPickItem objects with an explicit `custom` flag — more robust than comparing the returned
  // label against an emoji string constant (that equality silently failed for some users, skipping the
  // name step and dropping them straight into the value box).
  const items: SecretPick[] = [
    ...providers.flatMap((profile) => profile.apiKeySecretName ? [{
      label: profile.presentation.displayName,
      description: profile.apiKeySecretName,
      secretName: profile.apiKeySecretName,
    }] : []),
    ...(localOnly ? [] : [{ label: '➕ Custom secret name…', detail: 'e.g. GITHUB_TOKEN for an MCP server', custom: true }]),
  ];
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: 'Which key/secret do you want to set?',
    title: 'UnodeAi — Set Provider API Key',
    matchOnDescription: true,
  });
  if (!pick) { return; }

  // Custom path: store an arbitrary-named secret (e.g. GITHUB_TOKEN), not just the built-in provider
  // keys. Resolved by name from SecretStorage (incl. MCP ${VAR}).
  let secretName: string;
  if (pick.custom) {
    const name = await vscode.window.showInputBox({
      title: 'UnodeAi — Set Provider API Key (Step 1 of 2: secret NAME)',
      prompt: 'Name this secret, for example GITHUB_TOKEN. Use that name in your MCP server settings.',
      placeHolder: 'GITHUB_TOKEN',
      ignoreFocusOut: true,
      validateInput: (v) => (/^\w+$/.test(v.trim()) ? undefined : 'Use letters, digits, and underscores only.'),
    });
    if (!name) { return; }
    secretName = name.trim();
    // The name box and the value box open back-to-back; a short gap lets the Enter that confirmed the
    // name fully dismiss the first box so it doesn't "bleed" through and auto-accept the value box.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } else {
    secretName = pick.secretName!;
  }

  // A stored key could only be removed by the workspace reset, which also deletes the team file and
  // reloads the window — so "take my key off this machine" cost a user their roster. Custom gateways
  // already had keep/replace/clear; built-in providers now offer the same choice, and only when there is
  // something to clear, so the common path stays one step.
  const providerName = resolver.profiles.find(profile => profile.apiKeySecretName === secretName)?.presentation.displayName;
  if (await d.secrets.has(secretName)) {
    const REPLACE = 'Replace the stored value';
    const CLEAR = 'Clear the stored value';
    const action = await vscode.window.showQuickPick([REPLACE, CLEAR], {
      title: providerName ? `UnodeAi — A key is stored for ${providerName}` : 'UnodeAi — Secret already stored',
      placeHolder: 'This secret already has a value on this machine',
    });
    if (!action) { return; }
    if (action === CLEAR) {
      await d.secrets.delete(secretName);
      showResultNotice('information', d.removedProviderKeyNotice?.(secretName)
        ?? `${secretName} removed from this machine. Agents on that connection will ask for it again.`);
      return;
    }
  }

  const value = await vscode.window.showInputBox({
    title: providerName ? `UnodeAi — Set key for ${providerName}` : 'UnodeAi — Set secret value',
    prompt: `Paste the value for ${secretName}. VS Code stores it encrypted.`,
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Paste a non-empty value, or press Esc to cancel.'),
  });
  if (!value || !value.trim()) { return; }
  const connectionId = connectionIdForSecret(d, secretName);
  await d.storeUserInitiatedProviderKey(
    secretName,
    value.trim(),
    connectionId,
  );
  showResultNotice('information', connectionId && !localOnly
    ? `Stored ${secretName} in SecretStorage. Prices and the model list were refreshed for this connection.`
    : `Stored ${secretName} in SecretStorage.`);
  return secretName;
}

/**
 * Ask for the coefficient the gateway will not tell us.
 *
 * A gateway's pricing endpoint publishes what a model costs. What the holder of a particular key is charged
 * is a coefficient settled internally, and it is frequently not reported at all — so UnodeAi shows list
 * price and is wrong for anyone on a discount. Field report, 2026-08-21: a key swapped into another price
 * group changed the model range immediately and the prices not at all, because there was no number to
 * change them by.
 *
 * Asked here because this is the one moment the user is holding the fact. A setting nobody is prompted for
 * is a setting nobody knows exists, and the cost display would stay quietly wrong.
 *
 * **Every key ends up with a stated value.** Dismissing the prompt stores 1 rather than leaving the setting
 * absent: "this key pays list price" is a fact, "nobody has said" is not, and only one of the two can be
 * read back later. Most keys really are at list price, so the default costs nothing to accept.
 */
/**
 * The one rule for what a typed price coefficient means.
 *
 * It is exported and shared because the box had two copies of it — `validateInput` decided what to accept
 * and the line after the await decided what to store — and they disagreed. Both called
 * `Number(input.trim())`, and `Number('')` is `0`, so clearing the pre-filled `1` and pressing Enter passed
 * validation and stored "this key is free". Every model then displayed a cost of zero. Codex review,
 * 2026-08-21.
 *
 * Blank explicitly means list price. This preserves the blank initial value that prevents an Enter
 * bleed-through from the preceding key prompt, while `0` remains the explicit way to say the key is free.
 */
export type PriceCoefficientInput =
  | { ok: true; value: number }
  | { ok: false; reason: string };

export function parsePriceCoefficient(input: string): PriceCoefficientInput {
  const trimmed = input.trim();
  if (trimmed === '') {
    return { ok: true, value: 1 };
  }
  const n = Number(trimmed);
  // 0 is legitimate: a free or internally-settled key costs nothing, and refusing it would force the
  // user to state a price they do not pay.
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, reason: 'Enter a number between 0 and 1, e.g. 1 for full price, 0.33 for a third, or 0 if the key is free.' };
  }
  if (n > 1) {
    return { ok: false, reason: 'This key cannot pay more than the full published price, so the number cannot be above 1.' };
  }
  return { ok: true, value: n };
}

/** Store one connection's price coefficient in the map form of `unode.priceMultiplier` (user settings). */
let keyPriceMultiplierWrites = Promise.resolve();

export function writeKeyPriceMultiplier(ownerId: string, multiplier: number, connectionIds: readonly string[] = []): Promise<boolean> {
  return withKeyPriceMultiplierUpdate(() => updateKeyPriceMultiplier(ownerId, multiplier, connectionIds));
}

export function withKeyPriceMultiplierUpdate<T>(update: () => Promise<T>): Promise<T> {
  const write = keyPriceMultiplierWrites.then(update);
  keyPriceMultiplierWrites = write.then(() => undefined, () => undefined);
  return write;
}

async function updateKeyPriceMultiplier(ownerId: string, multiplier: number, connectionIds: readonly string[]): Promise<boolean> {
  const cfg = vscode.workspace.getConfiguration('unode');
  const current = readUnodeSetting(cfg, 'priceMultiplier', {} as unknown);
  const previous = readPriceMultiplierSetting(current)(ownerId);
  // Always store the map form: a coefficient belongs to the key, and writing a bare number here would
  // silently reprice every other connection the user has.
  const next: Record<string, number> = typeof current === 'object' && current
    ? { ...(current as Record<string, number>) }
    : {};
  // A legacy scalar applied to every configured connection. Preserve that rate for the other connections
  // when writing this key's first per-connection value.
  if (typeof current === 'number' && Number.isFinite(current) && current >= 0) {
    for (const id of connectionIds) next[id] = current;
  }
  next[ownerId] = multiplier;
  await cfg.update('priceMultiplier', next, vscode.ConfigurationTarget.Global);
  return multiplier === 1 && previous !== undefined && previous !== 1;
}
