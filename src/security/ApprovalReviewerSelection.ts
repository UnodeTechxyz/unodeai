import type { CliRuntimeProvider } from '../backend/cliRuntime';
import type { ModelInfo } from '../models/ModelCatalog';
import type { MediaModel } from '../models/MediaModelSelection';
import { qualifyLatestReviewerModel, QUALIFIED_APPROVAL_REVIEWER_MODELS } from './ApprovalReviewerModels';

type ModelBinding = Readonly<Pick<MediaModel, 'connectionId' | 'modelId'>>;
export type ApprovalReviewerChoice = 'automatic' | 'off' | ModelBinding;

type OfferedModel = Readonly<Pick<ModelInfo, 'id' | 'name' | 'writesText'>>;
type CliModel = OfferedModel & { readonly isDefault?: boolean; readonly resolvedModel?: string };

export interface ApprovalReviewerFacts {
  readonly savedChoice?: ApprovalReviewerChoice;
  readonly projectOverride?: ApprovalReviewerChoice;
  readonly clis: Readonly<Partial<Record<CliRuntimeProvider, {
    readonly signedIn: boolean;
    /** The current CLI's inventory. Undefined means its models have not been confirmed. */
    readonly models?: readonly CliModel[];
  }>>>;
  /** Configured and usable connections, in the person's preference order for otherwise equal candidates. */
  readonly apiConnections: readonly {
    readonly connectionId: string;
    readonly provider: string;
    /** Undefined means the inventory has not loaded. An empty list means no models were offered. */
    readonly models?: readonly OfferedModel[];
    readonly midTierModelId?: string;
    /** Grants for the current connection, credential and model, resolved by the host. */
    readonly consentedModelIds: ReadonlySet<string>;
  }[];
  /** Active declines or revocations, already resolved for the current destinations by the host. */
  readonly declinedConnectionIds: ReadonlySet<string>;
  readonly shownNoticeKeys?: ReadonlySet<string>;
  readonly qualifiedModelIds?: readonly string[];
}

type ModelReason = 'explicit' | 'sonnet' | 'codex-mid-tier' | 'explicit-cli-default' | 'deepseek-flash' | 'api-mid-tier';
type ModelSelection = { readonly modelId: string; readonly modelLabel: string; readonly modelReason: ModelReason };
type ApiConnection = ApprovalReviewerFacts['apiConnections'][number];
type ApiReviewer = ModelSelection & {
  readonly route: 'api';
  readonly provider: string;
  readonly connectionId: string;
  readonly reason: 'explicit' | 'automatic-api';
};
type CliReviewer = ModelSelection & {
  readonly route: 'cli';
  readonly provider: CliRuntimeProvider;
  readonly connectionId: CliRuntimeProvider;
  readonly reason: 'explicit' | 'automatic-cli';
};

export type ApprovalReviewerSelection =
  | ((CliReviewer | ApiReviewer) & { readonly kind: 'reviewer' })
  | { readonly kind: 'ordinary-card'; readonly reason: 'off' | 'declined' | 'no-reviewer' }
  | { readonly kind: 'ordinary-card'; readonly reason: 'no-suitable-model'; readonly noticeKey?: string }
  | { readonly kind: 'ordinary-card'; readonly reason: 'api-consent-required'; readonly candidate: ApiReviewer }
  | { readonly kind: 'ordinary-card'; readonly reason: 'explicit-unavailable'; readonly choice: ModelBinding;
      /** After posting, the host records this key in the project's shownNoticeKeys. */
      readonly noticeKey?: string };

const CODEX_DEFAULT = 'codex-cli-default'; // Existing saved choice for the CLI's own default.

/** Resolve one selection from current facts. The caller owns discovery, persistence and sending consent. */
export function selectApprovalReviewer(facts: ApprovalReviewerFacts): ApprovalReviewerSelection {
  const choice = facts.projectOverride ?? facts.savedChoice ?? 'automatic';
  if (choice === 'off') return { kind: 'ordinary-card', reason: 'off' };
  if (choice !== 'automatic') return selectExplicitReviewer(facts, choice);

  const qualified = facts.qualifiedModelIds ?? QUALIFIED_APPROVAL_REVIEWER_MODELS;
  const signedIn = (['claude-cli', 'codex-cli'] as const)
    .some(provider => facts.clis[provider]?.signedIn && !facts.declinedConnectionIds.has(provider));
  const pickCli = (provider: CliRuntimeProvider) => {
    if (!facts.clis[provider]?.signedIn || facts.declinedConnectionIds.has(provider)) return undefined;
    const model = automaticCliModel(provider, facts.clis[provider]?.models ?? [], qualified);
    return model && cliReviewer(provider, 'automatic-cli', model);
  };
  const claude = pickCli('claude-cli');
  if (claude) return claude;

  const eligible = facts.apiConnections.filter(connection => !facts.declinedConnectionIds.has(connection.connectionId));
  const flash = eligible.flatMap(connection => {
    const models = (connection.models ?? [])
      .filter(model => !signedIn || connection.consentedModelIds.has(model.id));
    const { selected } = qualifyLatestReviewerModel({ kind: 'deepseek-flash', models }, qualified);
    const candidate = selected && models.find(model => model.id === selected.modelId);
    const ranked = candidate && newestModel([candidate], DEEPSEEK_FLASH);
    return ranked ? [{ connection, ...ranked }] : [];
  }).sort((a, b) => compareVersions(b.version, a.version))[0];
  if (flash) return apiReviewer(flash.connection, selectModel(flash.model, 'deepseek-flash'), 'automatic-api');

  if (signedIn) return pickCli('codex-cli') ?? noSuitableModel(facts);

  for (const connection of eligible) {
    const model = apiMidTier({ ...connection, models: connection.models?.filter(row => qualified.includes(row.id)) });
    if (model) return apiReviewer(connection, selectModel(model, 'api-mid-tier'), 'automatic-api');
  }
  if (eligible.length) return noSuitableModel(facts);
  return { kind: 'ordinary-card', reason: facts.apiConnections.length ? 'declined' : 'no-reviewer' };
}

function noSuitableModel(facts: ApprovalReviewerFacts): ApprovalReviewerSelection {
  const noticeKey = 'approval-reviewer:no-suitable-model';
  return { kind: 'ordinary-card', reason: 'no-suitable-model',
    ...(facts.shownNoticeKeys?.has(noticeKey) ? {} : { noticeKey }) };
}

function selectExplicitReviewer(facts: ApprovalReviewerFacts, choice: ModelBinding): ApprovalReviewerSelection {
  const { connectionId, modelId } = choice;
  if (facts.declinedConnectionIds.has(connectionId)) return { kind: 'ordinary-card', reason: 'declined' };
  if (connectionId === 'codex-cli' || connectionId === 'claude-cli') {
    const cli = facts.clis[connectionId];
    if (!cli?.signedIn) return unavailableExplicit(facts, choice);
    if (connectionId === 'codex-cli' && modelId === CODEX_DEFAULT) {
      const model = cli.models?.find(entry => entry.isDefault && entry.id !== CODEX_DEFAULT && entry.writesText !== false);
      return model ? cliReviewer(connectionId, 'explicit', selectModel(model, 'explicit-cli-default'))
        : unavailableExplicit(facts, choice);
    }
    if (connectionId === 'claude-cli' && ['opus', 'sonnet', 'haiku', 'fable'].includes(modelId)) {
      const model = cli.models?.find(entry => entry.id === modelId && entry.writesText !== false);
      return model?.resolvedModel ? cliReviewer(connectionId, 'explicit', selectModel({ ...model, id: model.resolvedModel }, 'explicit'))
        : unavailableExplicit(facts, choice);
    }
    const model = explicitlyChosenModel(cli.models, modelId)
      ?? cli.models?.find(entry => entry.resolvedModel === modelId && entry.writesText !== false);
    if (model) return cliReviewer(connectionId, 'explicit', selectModel({ ...model, id: modelId }, 'explicit'));
  } else {
    const connection = facts.apiConnections.find(candidate => candidate.connectionId === connectionId);
    if (connection) {
      const model = explicitlyChosenModel(connection.models, modelId);
      if (model) return apiReviewer(connection, selectModel(model, 'explicit'), 'explicit');
    }
  }
  return unavailableExplicit(facts, choice);
}

function unavailableExplicit(facts: ApprovalReviewerFacts, choice: ModelBinding): ApprovalReviewerSelection {
  const noticeKey = `approval-reviewer:unavailable:${JSON.stringify([choice.connectionId, choice.modelId])}`;
  return { kind: 'ordinary-card', reason: 'explicit-unavailable', choice,
    ...(facts.shownNoticeKeys?.has(noticeKey) ? {} : { noticeKey }) };
}

function cliReviewer(provider: CliRuntimeProvider, reason: CliReviewer['reason'],
  model: ModelSelection): ApprovalReviewerSelection {
  return { kind: 'reviewer', route: 'cli', provider, connectionId: provider, reason, ...model };
}

function apiReviewer(connection: ApiConnection, model: ModelSelection, reason: ApiReviewer['reason']): ApprovalReviewerSelection {
  const candidate: ApiReviewer = { route: 'api', provider: connection.provider, connectionId: connection.connectionId, reason, ...model };
  return connection.consentedModelIds.has(model.modelId)
    ? { kind: 'reviewer', ...candidate }
    : { kind: 'ordinary-card', reason: 'api-consent-required', candidate };
}

function listedModel(models: readonly OfferedModel[], id: string): OfferedModel | undefined {
  return models.find(model => model.id === id && model.writesText !== false);
}

function explicitlyChosenModel(models: readonly OfferedModel[] | undefined, id: string): OfferedModel | undefined {
  return models === undefined ? { id } : listedModel(models, id);
}

function selectModel(model: OfferedModel, modelReason: ModelReason): ModelSelection {
  return { modelId: model.id, modelLabel: model.name?.trim() || model.id, modelReason };
}

function automaticCliModel(provider: CliRuntimeProvider, models: readonly CliModel[],
  qualified: readonly string[]): ModelSelection | undefined {
  if (provider === 'claude-cli') {
    const { selected } = qualifyLatestReviewerModel({ kind: 'claude-cli', signedIn: true,
      models: models.filter(model => model.writesText !== false).map(model => ({ ...model, name: model.name ?? model.id })) }, qualified);
    if (selected) return selectModel({ id: selected.modelId, name: selected.label }, 'sonnet');
    return undefined;
  }
  const available = models.filter(model => qualified.includes(model.id));
  const midTier = newestModel(available, GPT_TERRA)?.model ?? newestModel(available, CODEX_LEGACY_MID_TIER)?.model;
  return midTier && selectModel(midTier, 'codex-mid-tier');
}

// Recognize family spellings for ranking. Dispatch and consent always use the original ID.
const GPT_TERRA = /^(?:openai\/)?gpt[- ](\d+(?:[.-]\d+)*)[- ]terra$/i;
const CODEX_LEGACY_MID_TIER = /^(?:openai\/)?gpt[- ](5(?:[.-][01245])?)$/i;
const DEEPSEEK_FLASH = /^(?:(?:deepseek|deepseek-ai)\/)?deepseek[- ]v?(\d+(?:[.-]\d+)*)[- ]flash$/i;
const DEEPSEEK_PRO = /^(?:(?:deepseek|deepseek-ai)\/)?deepseek[- ]v?(\d+(?:[.-]\d+)*)[- ]pro$/i;
const CLAUDE_SONNET = /^(?:anthropic\/)?claude[- ]sonnet[- ](\d+(?:[.-]\d+)*)$/i;

function apiMidTier(connection: ApiConnection): OfferedModel | undefined {
  const models = connection.models ?? [];
  const configured = connection.midTierModelId && listedModel(models, connection.midTierModelId);
  if (configured) return configured;
  switch (connection.provider) {
    case 'unode':
    case 'roam':
      return newestModel(models, DEEPSEEK_PRO)?.model;
    case 'openai':
    case 'openrouter':
      return newestModel(models, GPT_TERRA)?.model;
    default:
      // A compatible gateway can advertise Sonnet, or supply its own standard-tier ID above.
      return newestModel(models, CLAUDE_SONNET)?.model;
  }
}

function newestModel(models: readonly OfferedModel[], family: RegExp, alternate?: RegExp) {
  return models.flatMap(model => {
    const version = (family.exec(model.id) ?? alternate?.exec(model.id))?.[1];
    return version && model.writesText !== false ? [{ model, version: version.split(/[.-]/).map(Number) }] : [];
  }).sort((a, b) => compareVersions(b.version, a.version))[0];
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
