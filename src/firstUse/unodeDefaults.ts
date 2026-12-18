import { isDeepStrictEqual } from 'node:util';
import { DefaultWriteError, type AuthoritySettingKey, type AuthoritySlot } from '../settings/AuthoritySettings';
import type { MediaModel } from '../models/MediaModelSelection';

export const DEFAULT_ROWS = {
  chat: ['defaultProvider'],
  image: ['imageGenerationConnection', 'imageGenerationModel'],
  transcription: ['transcriptionDefault', 'transcriptionDefaultChatAudio'],
} as const satisfies Record<string, readonly AuthoritySettingKey[]>;

export type DefaultChoice = keyof typeof DEFAULT_ROWS;
export type DefaultSnapshot = Readonly<Partial<Record<AuthoritySettingKey, AuthoritySlot>>>;
export type DefaultRow = {
  choice: DefaultChoice;
  label: string;
  state: 'eligible' | 'kept' | 'already Unode' | 'unavailable';
  detail: string;
};

const labels = { chat: 'Chat (new agents)', image: 'Image generation', transcription: 'File transcription' };
export const INHERIT_NOTE = 'Agents set to Inherit will use these defaults; agents with their own choice keep it.';

function display(value: unknown): string {
  if (value === undefined || value === null || value === '') return 'Off / unset';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && 'connectionId' in value && 'modelId' in value) {
    return [value.connectionId, value.modelId, 'method' in value ? value.method : undefined].filter(v => typeof v === 'string').join(' / ');
  }
  return 'Existing value';
}

export function planUnodeDefaults(snapshot: DefaultSnapshot, models: Partial<Record<'image' | 'transcription', MediaModel>> = {}): DefaultRow[] {
  return (Object.keys(DEFAULT_ROWS) as DefaultChoice[]).map(choice => {
    const slots = DEFAULT_ROWS[choice].map(key => snapshot[key]);
    const label = labels[choice];
    if (slots.some(slot => slot?.present)) {
      return { choice, label, state: 'kept', detail: slots.map(slot => display(slot?.present ? slot.value : slot?.defaultValue)).join(' / ') };
    }
    if (choice === 'chat') {
      return { choice, label, state: (slots[0]?.defaultValue ?? 'unode') === 'unode' ? 'already Unode' : 'eligible', detail: 'Unode connection default model' };
    }
    const model = models[choice];
    return model?.connectionId === 'unode'
      ? { choice, label, state: 'eligible', detail: ['Unode', model.modelId, choice === 'transcription' ? (model.method === 'chat-audio' ? 'chat audio' : 'transcription endpoint') : undefined].filter(Boolean).join(' / ') }
      : { choice, label, state: 'unavailable', detail: 'No model chosen' };
  });
}

export function searchStatus(webAccess: unknown): string {
  return webAccess === 'off'
    ? 'Public search: network access is off in Settings; public search will not run until it is turned on there.'
    : 'Public search: uses this Unode key (already on; each agent can turn it off in Agent Builder).';
}

export function rowUnchanged(choice: DefaultChoice, expected: DefaultSnapshot, current: DefaultSnapshot): boolean {
  return DEFAULT_ROWS[choice].every(key => isDeepStrictEqual(expected[key], current[key]));
}

/** Only host-owned rows can be applied; no values are accepted from the confirmation UI. */
export async function applyUnodeDefaults(
  rows: readonly DefaultRow[],
  selected: readonly unknown[] | undefined,
  write: (choice: DefaultChoice) => Promise<void>,
): Promise<string[]> {
  if (!selected?.length || selected.some(id => !rows.some(row => row.choice === id && row.state === 'eligible'))) return [];
  const outcomes: string[] = [];
  for (const row of rows) {
    if (row.state !== 'eligible' || !selected.includes(row.choice)) {
      outcomes.push(`${row.label}: ${row.state === 'eligible' ? 'kept (not selected)' : row.state}`);
      continue;
    }
    try {
      await write(row.choice);
      outcomes.push(`${row.label}: applied`);
    } catch (error) {
      outcomes.push(`${row.label}: ${error instanceof DefaultWriteError ? error.message : 'failed; check Settings'}`);
    }
  }
  return outcomes;
}
