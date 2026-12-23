import type { MediaModel } from '../models/MediaModelSelection';
import type { CliRuntimeProvider } from '../backend/cliRuntime';

// Exact, release-reviewed IDs, newest first within each family and in recommendation order across families.
const families: Readonly<Record<string, readonly (readonly string[])[]>> = {
  unode: [
    ['deepseek-v4.1-flash', 'deepseek-v4-flash'],
    ['claude-haiku-5-5', 'claude-haiku-4-5'],
    ['claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6'],
  ],
  roam: [['gpt-5.6-luna'], ['gemini-3.8-flash'], ['claude-sonnet-5-5', 'claude-sonnet-5']],
  openrouter: [
    ['google/gemini-3.5-flash', 'google/gemini-2.5-flash'],
    ['anthropic/claude-haiku-5.5'],
    ['anthropic/claude-sonnet-5.5', 'anthropic/claude-sonnet-4'],
  ],
  openai: [['gpt-5.6-luna'], ['gpt-5.6-terra']],
};

const customFamilies = [
  families.unode[0], [families.openai[0][0], 'openai/gpt-5.6-luna'],
  [...families.roam[1], ...families.openrouter[0]],
  [...families.unode[1], ...families.openrouter[1]],
  [...families.unode[2], ...families.openrouter[2]],
  [families.openai[1][0], 'openai/gpt-5.6-terra'],
];

const nonTextIds = new Set([
  'gpt-live-transcribe', 'gpt-transcribe', 'whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe',
  'tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-image-1', 'gpt-image-2', 'dall-e-2', 'dall-e-3',
  'text-embedding-ada-002', 'text-embedding-3-small', 'text-embedding-3-large',
]);

export interface TextModelEvidence {
  id: string;
  writesText?: boolean;
}

export interface TextModelCatalog {
  /** Reviewed static IDs for this exact endpoint, used before a successful opted-in refresh. */
  staticModels: readonly TextModelEvidence[];
  /** The authenticated endpoint list, including an authoritative empty result. */
  availableModels?: readonly TextModelEvidence[];
  knownNonText?: ReadonlySet<string>;
}

function modelFamilies(connectionId: string) {
  if (connectionId.startsWith('custom:')) return customFamilies;
  return Object.hasOwn(families, connectionId) ? families[connectionId] : [];
}

export function textModelProblem(model: MediaModel, catalog: TextModelCatalog): 'non-text' | 'unavailable' | undefined {
  const exact = catalog.availableModels?.find(entry => entry.id === model.modelId);
  const writesText = exact?.writesText ?? catalog.staticModels.find(entry => entry.id === model.modelId)?.writesText;
  const bare = model.modelId.startsWith('openai/') ? model.modelId.slice('openai/'.length) : model.modelId;
  if (model.method || nonTextIds.has(bare) || writesText === false
    || (writesText !== true && catalog.knownNonText?.has(model.modelId))) return 'non-text';
  // Manual IDs are allowed even when an endpoint's model list is incomplete.
  if (catalog.availableModels && !exact && modelFamilies(model.connectionId).some(family => family.includes(model.modelId))) {
    return 'unavailable';
  }
  return undefined;
}

export function curatedTextModels(connectionId: string, catalog: TextModelCatalog): MediaModel[] {
  const available = new Map((catalog.availableModels ?? catalog.staticModels).map(model => [model.id, model]));
  const choices: MediaModel[] = [];
  for (const family of modelFamilies(connectionId)) {
    const modelId = family.find(id => {
      const model = available.get(id);
      return model && (!connectionId.startsWith('custom:') || model.writesText === true)
        && !textModelProblem({ connectionId, modelId: id }, catalog);
    });
    if (modelId) choices.push({ connectionId, modelId });
    if (choices.length === 3) break;
  }
  return choices;
}

export const TEXT_MODEL_PROMPT = 'Choose a fast, low-cost chat model from your connections.';
export const TEXT_MODEL_REQUIRED = 'Choose a model that writes chat replies.';
export const TEXT_MODEL_UNAVAILABLE = 'This model is unavailable on this connection.';

export function savedTextModelProblem(model: MediaModel, catalog: TextModelCatalog): string | undefined {
  const problem = textModelProblem(model, catalog);
  if (!problem) return undefined;
  const replacement = curatedTextModels(model.connectionId, catalog)[0]?.modelId;
  if (problem === 'non-text') {
    return `Your saved model can’t write chat replies. Choose ${replacement ?? 'another model'} or Off.`;
  }
  return replacement ? `${TEXT_MODEL_UNAVAILABLE} Try ${replacement}.` : TEXT_MODEL_UNAVAILABLE;
}

export const CLI_TEXT_MODELS = {
  'claude-cli': { label: 'Claude CLI', modelId: 'haiku', help: 'Uses your Claude plan quota. Each suggestion is one CLI request.' },
  'codex-cli': { label: 'Codex CLI', modelId: 'codex-cli-default', help: "Uses your ChatGPT plan quota. Each suggestion is one CLI request that includes Codex's own instructions and your personal Codex instructions." },
} as const satisfies Record<CliRuntimeProvider, { label: string; modelId: string; help: string }>;

export function cliTextProvider(connectionId: string): CliRuntimeProvider | undefined {
  return connectionId === 'claude-cli' || connectionId === 'codex-cli' ? connectionId : undefined;
}

export function cliSuggestionFailure(provider: CliRuntimeProvider): string {
  return `Couldn't get suggestions from ${CLI_TEXT_MODELS[provider].label}. Try again or pick another model.`;
}
