import { describe, expect, it, vi } from 'vitest';
import { applyUnodeDefaults, DEFAULT_ROWS, planUnodeDefaults, rowUnchanged, searchStatus } from '../unodeDefaults';
import { readAuthorityDefaultSnapshot, type InspectableConfiguration } from '../../settings/AuthoritySettings';

const models = { image: { connectionId: 'unode', modelId: 'image-fixture' },
  transcription: { connectionId: 'unode', modelId: 'audio-fixture', method: 'chat-audio' as const } };
const keys = Object.values(DEFAULT_ROWS).flat();
function snapshot(values: Record<string, unknown> = {}, chatDefault = 'unode') {
  const configuration = {
    get: () => 'ignored',
    inspect: (key: string) => ({ globalValue: values[key] ?? undefined, defaultValue: key === 'defaultProvider' ? chatDefault : null,
      workspaceValue: 'ignored', workspaceFolderValue: 'ignored' }),
  } as InspectableConfiguration;
  return readAuthorityDefaultSnapshot(configuration, keys);
}

describe('Unode defaults confirmation', () => {
  it('offers only genuinely unset media; chat already Unode is a no-op and search is status', () => {
    expect(planUnodeDefaults(snapshot(), models).map(row => row.state)).toEqual(['already Unode', 'eligible', 'eligible']);
    expect(searchStatus('off')).toContain('network access is off');
    expect(searchStatus('ask')).toContain('each agent can turn it off');
    expect(searchStatus('allow')).toContain('uses this Unode key');
  });
  it.each([
    ['defaultProvider', 'unode', 'chat'], ['defaultProvider', 'other', 'chat'], ['defaultProvider', '', 'chat'],
    ['imageGenerationConnection', '', 'image'], ['imageGenerationModel', 'image-fixture', 'image'],
    ['transcriptionDefault', '', 'transcription'], ['transcriptionDefaultChatAudio', models.transcription, 'transcription'],
  ])('keeps explicit %s, including partial rows', (key, value, choice) => {
    expect(planUnodeDefaults(snapshot({ [key]: value }), models).find(row => row.choice === choice)?.state).toBe('kept');
  });
  it('shows unavailable models, never invents a model', () => {
    expect(planUnodeDefaults(snapshot()).map(row => row.state)).toEqual(['already Unode', 'unavailable', 'unavailable']);
  });
  it.each(['chat', 'image', 'transcription'])('honors deselection of %s independently', async deselected => {
    const rows = planUnodeDefaults(snapshot({}, 'other'), models);
    const write = vi.fn(async (_choice: string) => {});
    const selections = rows.map(row => row.choice).filter(choice => choice !== deselected);
    expect(write).not.toHaveBeenCalled();
    expect(await applyUnodeDefaults(rows, selections, write)).toHaveLength(3);
    expect(write.mock.calls.flat()).toEqual(selections);
  });
  it('cancel, no selections, and an unfamiliar or noneligible choice do not write', async () => {
    const rows = planUnodeDefaults(snapshot(), models);
    const write = vi.fn(async () => {});
    for (const selected of [undefined, [], ['public-search'], ['chat', 'image'], [{ choice: 'image' }]]) {
      expect(await applyUnodeDefaults(rows, selected, write)).toEqual([]);
    }
    expect(write).not.toHaveBeenCalled();
  });
  it('compares source before write, even when effective values match', () => {
    expect(rowUnchanged('chat', snapshot(), snapshot({ defaultProvider: 'unode' }))).toBe(false);
    expect(rowUnchanged('transcription', snapshot(), snapshot({ transcriptionDefault: '' }))).toBe(false);
    expect(rowUnchanged('transcription', snapshot(), snapshot({ transcriptionDefault: null }))).toBe(true);
    expect(rowUnchanged('image', snapshot(), snapshot({ transcriptionDefault: '' }))).toBe(true);
  });
  it('continues other rows after a failure and reports outcomes', async () => {
    const rows = planUnodeDefaults(snapshot({}, 'other'), models);
    const write = vi.fn(async (choice: string) => { if (choice === 'image') throw Error('fixture failure'); });
    expect(await applyUnodeDefaults(rows, ['chat', 'image', 'transcription'], write)).toEqual([
      'Chat (new agents): applied', 'Image generation: failed; check Settings', 'File transcription: applied',
    ]);
  });
});
