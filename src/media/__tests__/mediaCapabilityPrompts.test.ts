/**
 * v0.9.111 (slice C2c, design §5.3): Providers → Media capabilities, through the real accessor and an in-memory host
 * store. A person declares, edits and removes an image model for a custom connection; cancelling writes nothing; a
 * built-in model is not changed here; the endpoint stays on the connection's own origin.
 */
import { describe, expect, it, vi } from 'vitest';
import { MEDIA_CAPABILITIES_KEY, MediaCapabilityAuthority, readStoredMediaCapabilities } from '../MediaCapabilityAuthority';
import { describeMediaCapability, manageMediaCapabilities, pickMediaModelId, type MediaCapabilityPromptUi } from '../mediaCapabilityPrompts';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { UNODE_DEFAULT_BASE_URL } from '../../backend/openAICompatBaseUrl';

function setup() {
  const values = new Map<string, unknown>();
  const store = { get: (key: string) => values.get(key), update: vi.fn(async (key: string, value: unknown) => { values.set(key, structuredClone(value)); }) };
  const registry = new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [
    { connectionId: 'custom:images', revision: 1, displayName: 'Images', endpointBase: 'https://images.example.test/api', secretRef: 'images-key' } as never,
    { connectionId: 'custom:official', revision: 1, displayName: 'OpenAI', endpointBase: 'https://api.openai.com/v1', secretRef: 'openai-key' } as never,
  ] });
  const authority = new MediaCapabilityAuthority(store, () => registry, UNODE_DEFAULT_BASE_URL);
  const stored = () => readStoredMediaCapabilities(values.get(MEDIA_CAPABILITIES_KEY));
  return { authority, store, stored };
}

/** A UI that answers each prompt in order: a pick by label, a set of labels, or typed text. */
function scripted(answers: Array<string | string[] | undefined>) {
  const notices: string[] = [];
  const validations: Array<(value: string) => string | undefined> = [];
  const next = () => answers.shift();
  const ui: MediaCapabilityPromptUi = {
    pick: async items => { const want = next(); return want === undefined ? undefined : items.find(item => item.label.startsWith(String(want))); },
    pickMany: async items => { const want = next(); return Array.isArray(want) ? items.filter(item => want.includes(item.label)) : undefined; },
    input: async options => { validations.push(options.validate); const value = next(); return typeof value === 'string' && !options.validate(value) ? value : undefined; },
    notice: text => { notices.push(text); },
  };
  return { ui, notices, validations };
}

describe('Providers → Media capabilities', () => {
  it('offers discovered endpoint metadata as hints and does not save a choice from a stale picker', async () => {
    let current = true;
    const options = { title: 'Image generation model', capability: 'image-generation' as const, connectionName: 'Images',
      knownModels: new Map([['declared', 'Declared in Providers → Media capabilities']]),
      discover: async () => [
        { id: 'listed', source: 'endpoint' as const, supportedEndpointTypes: ['audio-transcription' as const] },
        { id: 'advertised', source: 'endpoint' as const, supportedEndpointTypes: ['image-generation' as const] },
      ], current: () => current };
    expect(await pickMediaModelId(options, scripted(['listed']).ui)).toEqual({ modelId: 'listed' });
    expect(await pickMediaModelId({ ...options, discover: async () => [] }, scripted(['declared']).ui)).toEqual({ modelId: 'declared' });
    expect(await pickMediaModelId(options, {
      pick: async items => {
        expect(items).toContainEqual(expect.objectContaining({ label: 'advertised', description: 'advertised · Listed for this task' }));
        return items[0];
      },
      input: async () => { current = false; return 'stale-model'; },
    })).toBeUndefined();
  });

  it('groups transcription endpoints and the single chat audio preset on Unode', async () => {
    const choice = await pickMediaModelId({
      title: 'Audio transcription model', connectionName: 'Unode', capability: 'audio-transcription', unodeChatAudioPreset: true,
      knownModels: new Map([['gpt-transcribe', 'Built-in preset'], ['whisper-1', 'Built-in preset']]), current: () => true,
      discover: async () => [
        { id: 'gemini-4-neon', source: 'endpoint' },
        { id: 'gemini-3.8-flash', source: 'endpoint' },
        { id: 'grok-4.6', source: 'endpoint', supportedEndpointTypes: ['audio-transcription'] },
      ],
    }, {
      pick: async items => {
        expect(items).toEqual([
          { label: 'Enter model ID…' },
          { label: 'Transcription models', kind: -1 },
          { label: 'gpt-transcribe', description: 'Built-in preset', modelId: 'gpt-transcribe' },
          { label: 'whisper-1', description: 'Built-in preset', modelId: 'whisper-1' },
          { label: 'gemini-3.8-flash', description: 'gemini-3.8-flash', modelId: 'gemini-3.8-flash' },
          { label: 'grok-4.6', description: 'grok-4.6 · Listed for this task', modelId: 'grok-4.6' },
          { label: 'Chat models that accept audio', kind: -1 },
          { label: 'gemini-4-neon', description: 'Unode chat model that hears audio', modelId: 'gemini-4-neon', method: 'chat-audio' },
        ]);
        return items.at(-1);
      },
      input: vi.fn(),
    });
    expect(choice).toEqual({ modelId: 'gemini-4-neon', method: 'chat-audio' });
  });

  it.each([
    ['Whisper-Custom', 'Transcription endpoint', 'transcription-endpoint'],
    ['gpt-transcribe', 'Transcription endpoint', 'transcription-endpoint'],
    ['grok-4.6', 'As audio input to a chat model', 'chat-audio'],
  ] as const)('defaults the method question for %s while allowing either choice', async (modelId, label, method) => {
    const choice = await pickMediaModelId({
      title: 'Audio transcription model', connectionName: 'Custom', capability: 'audio-transcription',
      knownModels: new Map(), discover: async () => [], current: () => true,
    }, {
      pick: async (items, options) => {
        if (items[0].label === 'Enter model ID…') return items[0];
        expect(options.placeHolder).toBe('How should UnodeAi send the recording? Not sure? Keep Default.');
        const help = method === 'chat-audio' ? 'Chat models that accept audio' : 'Speech-to-text models, e.g. Whisper';
        const otherHelp = method === 'chat-audio' ? 'Speech-to-text models, e.g. Whisper' : 'Chat models that accept audio';
        expect(items[0]).toMatchObject({ label, method, description: 'Default · ' + help });
        expect(items[1].description).toBe(otherHelp);
        expect(items).toHaveLength(2);
        return items[1];
      },
      input: async () => modelId,
    });
    expect(choice).toStrictEqual(method === 'chat-audio' ? { modelId } : { modelId, method: 'chat-audio' });
  });

  it('declares an image model with its endpoint and sizes, edits it, and removes it', async () => {
    const { authority, stored } = setup();
    const changed = vi.fn();
    const declare = scripted(['Declare an image generation model', 'house-image-1', '/v2/images/create', ['1024x1024', '1536x1024'], '1536x1024']);
    await manageMediaCapabilities(authority, 'custom:images', 'Images', declare.ui, changed);
    expect(stored()).toEqual([expect.objectContaining({ connectionId: 'custom:images', modelId: 'house-image-1', contractRevision: 1,
      contract: { apiStyle: 'openai-image-json', relativeEndpoint: '/v2/images/create', sizes: ['1024x1024', '1536x1024'], defaultSize: '1536x1024' } })]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(declare.notices.at(-1)).toContain('It is your declaration, not verified by UnodeAi');
    const listed = describeMediaCapability(authority.resolve('custom:images', 'house-image-1', 'imageGeneration')!);
    expect(listed).toBe('Image generation · house-image-1 · /v2/images/create · sizes 1024x1024, 1536x1024 (default 1536x1024) · declared by you, not verified by UnodeAi');

    const edit = scripted([listed, 'Edit this declaration', '/images/generations', ['1024x1024']]);
    await manageMediaCapabilities(authority, 'custom:images', 'Images', edit.ui, changed);
    expect(stored()).toEqual([expect.objectContaining({ modelId: 'house-image-1', contractRevision: 2,
      contract: expect.objectContaining({ relativeEndpoint: '/images/generations', sizes: ['1024x1024'], defaultSize: '1024x1024' }) })]);

    const remove = scripted([describeMediaCapability(authority.resolve('custom:images', 'house-image-1', 'imageGeneration')!), 'Remove this declaration']);
    await manageMediaCapabilities(authority, 'custom:images', 'Images', remove.ui, changed);
    expect(stored()).toEqual([]);
    expect(remove.notices).toEqual(['Removed the media declaration for house-image-1 on Images. That selection now uses the standard request format.']);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('writes nothing when cancelled at any step, and refuses an endpoint on another host', async () => {
    const steps = ['Declare an image generation model', 'house-image-1', '/v2/images/create', ['1024x1024', '1536x1024'], '1536x1024'];
    for (let cut = 0; cut < steps.length; cut++) {
      const { authority, store } = setup();
      const flow = scripted([...steps.slice(0, cut), undefined]);
      await manageMediaCapabilities(authority, 'custom:images', 'Images', flow.ui, vi.fn());
      expect(store.update, `cancelled at step ${cut}`).not.toHaveBeenCalled();
    }
    const { authority, store } = setup();
    const flow = scripted(['Declare an image generation model', 'house-image-1', 'https://other.test/images']);
    await manageMediaCapabilities(authority, 'custom:images', 'Images', flow.ui, vi.fn());
    expect(store.update).not.toHaveBeenCalled();
    expect(flow.validations[1]('https://other.test/images')).toMatch(/Another host cannot be named here/);
    expect(flow.validations[1]('/images/generations')).toBeUndefined();
    expect(flow.validations[0]('house image')).toMatch(/without spaces/);
  });

  it('lists a built-in model and does not change it here', async () => {
    const { authority, store } = setup();
    const builtIn = describeMediaCapability(authority.resolve('custom:official', 'gpt-image-2.6-flare', 'imageGeneration')!);
    expect(builtIn).toContain('· built in');
    const flow = scripted([builtIn]);
    await manageMediaCapabilities(authority, 'custom:official', 'OpenAI', flow.ui, vi.fn());
    expect(flow.notices).toEqual(['gpt-image-2.6-flare is built in for this connection and cannot be changed here.']);
    expect(store.update).not.toHaveBeenCalled();
  });
});

it('defaults selection offers presets and advertised image models only, and reports no candidate without a picker', async () => {
  const options = { title: 'Image model', connectionName: 'Unode', capability: 'image-generation' as const,
    defaultsOnly: true, knownModels: new Map<string, string>(),
    current: () => true, discover: async () => [{ id: 'unqualified', source: 'endpoint' as const }] };
  const pick = vi.fn(async () => undefined);
  const input = vi.fn(async () => undefined);
  expect(await pickMediaModelId(options, { pick, input })).toBeUndefined();
  expect(pick).not.toHaveBeenCalled();
  expect(input).not.toHaveBeenCalled();
  expect(await pickMediaModelId({ ...options, knownModels: new Map([['preset', 'Built-in preset']]) },
    scripted(['preset']).ui)).toEqual({ modelId: 'preset' });
});
