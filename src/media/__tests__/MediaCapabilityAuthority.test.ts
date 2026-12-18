/**
 * v0.9.111 (slice C2a, design §5.3): the one media contract accessor and its host store. Built-in presets resolve as
 * before; a contract declared for another connection resolves only against that live connection and its profile
 * revision; an image generated through it goes to that connection's own origin, at the declared endpoint and size.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  MEDIA_CAPABILITIES_KEY, MediaCapabilityAuthority, isRelativeMediaEndpoint, readStoredMediaCapabilities,
} from '../MediaCapabilityAuthority';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { ImageConnectionRegistry } from '../../image/ImageConnectionRegistry';
import { ImageGenerationHost, mediaEndpointUrl } from '../../image/ImageGenerationHost';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { UNODE_DEFAULT_BASE_URL } from '../../backend/openAICompatBaseUrl';
import { solidScreenshotPng } from '../../backend/__tests__/presentationImageFixtures';

const IMAGE = { apiStyle: 'openai-image-json', relativeEndpoint: '/v2/images/create', sizes: ['1024x1024'], defaultSize: '1024x1024' };

function memoryStore(initial?: unknown) {
  const values = new Map<string, unknown>(initial === undefined ? [] : [[MEDIA_CAPABILITIES_KEY, initial]]);
  return { values, get: (key: string) => values.get(key), update: vi.fn(async (key: string, value: unknown) => { values.set(key, structuredClone(value)); }) };
}
function connections(revision = 1, endpoint = 'https://images.example.test/api') {
  return new EffectiveConnectionRegistry({ registryRevision: revision, profiles: [
    { connectionId: 'custom:images', revision, displayName: 'Images', endpointBase: endpoint, secretRef: 'images-key' } as never,
    { connectionId: 'custom:official', revision: 1, displayName: 'OpenAI', endpointBase: 'https://api.openai.com/v1', secretRef: 'openai-key' } as never,
  ] });
}

describe('the media contract accessor', () => {
  it('resolves the built-in official preset by its endpoint, and nothing for an undeclared model', () => {
    const authority = new MediaCapabilityAuthority(memoryStore(), () => connections(), UNODE_DEFAULT_BASE_URL);
    expect(authority.resolve('custom:official', 'gpt-image-2.6-flare', 'imageGeneration')).toMatchObject({ source: 'built-in',
      contract: { relativeEndpoint: '/images/generations', defaultSize: '1536x1024' } });
    expect(authority.presetModel('custom:official', 'imageGeneration')).toBe('gpt-image-2.6-flare');
    expect(authority.resolve('custom:images', 'house-image-1', 'imageGeneration')).toBeUndefined();
    expect(authority.resolveForRequest('custom:images', 'house-image-1', 'imageGeneration')).toMatchObject({ source: 'standard',
      endpointBase: 'https://images.example.test/api', contract: { relativeEndpoint: '/images/generations', defaultSize: '1024x1024' } });
  });

  it('declares a contract for a live connection, keeps its revision on a price-only change, and raises it otherwise', async () => {
    const store = memoryStore();
    const authority = new MediaCapabilityAuthority(store, () => connections(), UNODE_DEFAULT_BASE_URL);
    const first = await authority.declare({ connectionId: 'custom:images', modelId: 'house-image-1', operation: 'imageGeneration', contract: IMAGE });
    expect(first).toMatchObject({ source: 'user-declared', contractRevision: 1, endpointBase: 'https://images.example.test/api' });
    const priced = await authority.declare({ connectionId: 'custom:images', modelId: 'house-image-1', operation: 'imageGeneration', contract: IMAGE,
      price: { asOf: '2026-11-27', source: 'Vendor price page', note: 'USD 0.02 per image' } });
    expect(priced.contractRevision).toBe(1);
    const changed = await authority.declare({ connectionId: 'custom:images', modelId: 'house-image-1', operation: 'imageGeneration',
      contract: { ...IMAGE, sizes: ['1024x1024', '1536x1024'] } });
    expect(changed.contractRevision).toBe(2);
    expect(readStoredMediaCapabilities(store.values.get(MEDIA_CAPABILITIES_KEY))).toHaveLength(1);
    await expect(authority.declare({ connectionId: 'custom:official', modelId: 'gpt-image-2.6-flare', operation: 'imageGeneration', contract: IMAGE }))
      .rejects.toThrow('media-model-built-in');
    await expect(authority.declare({ connectionId: 'custom:gone', modelId: 'm', operation: 'imageGeneration', contract: IMAGE })).rejects.toThrow('media-connection-unavailable');
    expect(await authority.remove({ connectionId: 'custom:images', modelId: 'house-image-1', operation: 'imageGeneration' })).toBe(true);
    expect(authority.resolve('custom:images', 'house-image-1', 'imageGeneration')).toBeUndefined();
  });

  it('drops a declared contract when its connection changes revision or is removed; a reused name inherits nothing', async () => {
    const store = memoryStore();
    let registry = connections(1);
    const authority = new MediaCapabilityAuthority(store, () => registry, UNODE_DEFAULT_BASE_URL);
    await authority.declare({ connectionId: 'custom:images', modelId: 'house-image-1', operation: 'imageGeneration', contract: IMAGE });
    expect(authority.resolve('custom:images', 'house-image-1', 'imageGeneration')).toBeDefined();
    registry = connections(2);
    expect(authority.resolve('custom:images', 'house-image-1', 'imageGeneration')).toBeUndefined();
    expect(authority.resolveForRequest('custom:images', 'house-image-1', 'imageGeneration')).toBeUndefined();
    expect(authority.resolveForRequest('custom:images', 'next-model', 'imageGeneration')?.source).toBe('standard');
    registry = new EffectiveConnectionRegistry({ registryRevision: 3, profiles: [] });
    expect(authority.list('custom:images')).toEqual([]);
  });

  it('accepts only a relative endpoint on the connection origin, and reads a malformed store as no contracts at all', () => {
    for (const ok of ['/images/generations', '/v2/images/create', '/a-b_c.d~e']) expect(isRelativeMediaEndpoint(ok)).toBe(true);
    for (const bad of ['https://other.test/images', '//other.test/images', '/../images', '/a/./b', '/a?b=1', '/a#b', 'images', '/', '/a b']) {
      expect(isRelativeMediaEndpoint(bad), bad).toBe(false);
    }
    const good = { connectionId: 'custom:images', profileRevision: 1, modelId: 'm', operation: 'imageGeneration', contract: IMAGE, contractRevision: 1 };
    expect(readStoredMediaCapabilities({ schemaVersion: 1, entries: [good] })).toHaveLength(1);
    expect(readStoredMediaCapabilities({ schemaVersion: 2, entries: [good] })).toEqual([]);
    expect(readStoredMediaCapabilities({ schemaVersion: 1, entries: [good, { ...good, contract: { ...IMAGE, relativeEndpoint: 'https://x.test' } }] })).toEqual([]);
    expect(readStoredMediaCapabilities({ schemaVersion: 1, entries: [{ ...good, granted: true }] })).toEqual([]);
  });

  // Codex's audit of 0b69a5d6, F2: one slash between the base and the endpoint; a base path is kept.
  it('joins the connection base and the relative endpoint with exactly one slash', () => {
    expect(mediaEndpointUrl('https://root.example.test/', '/images/generations')).toBe('https://root.example.test/images/generations');
    expect(mediaEndpointUrl('https://root.example.test', '/images/generations')).toBe('https://root.example.test/images/generations');
    expect(mediaEndpointUrl('https://images.example.test/api', '/v2/images/create')).toBe('https://images.example.test/api/v2/images/create');
    expect(mediaEndpointUrl('https://images.example.test/api/', '/v2/images/create')).toBe('https://images.example.test/api/v2/images/create');
  });

  // Codex's audit of 0b69a5d6, F1 and F2, through the real host: a proxy that reuses the official model id has no bundled
  // price, and a root base sends to the declared path.
  it('prices nothing for a declared proxy that reuses the official model id, and sends a root base to the declared path', async () => {
    for (const base of ['https://proxy.example.test', 'https://proxy.example.test/']) {
      const store = memoryStore();
      const registry = new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [
        { connectionId: 'custom:proxy', revision: 1, displayName: 'Proxy', endpointBase: base, secretRef: 'proxy-key' } as never] });
      const authority = new MediaCapabilityAuthority(store, () => registry, UNODE_DEFAULT_BASE_URL);
      await authority.declare({ connectionId: 'custom:proxy', modelId: 'gpt-image-2.6-flare', operation: 'imageGeneration',
        contract: { apiStyle: 'openai-image-json', relativeEndpoint: '/images/generations', sizes: ['1024x1024'], defaultSize: '1024x1024' } });
      const imageConnections = new ImageConnectionRegistry(() => registry, () => 'custom:proxy', () => undefined, () => 'gpt-image-2.6-flare', authority);
      const png = solidScreenshotPng(1024, 1024);
      const urls: string[] = [];
      const transport = vi.fn<typeof fetch>(async url => {
        urls.push(String(url));
        return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from(png).toString('base64') }],
          usage: { input_tokens: 10, output_tokens: 20, input_tokens_details: { text_tokens: 10, image_tokens: 0, cached_tokens: 0 } } }));
      });
      const started: unknown[] = [];
      const assets = new ContentAssetStore();
      const host = new ImageGenerationHost(assets, { connections: imageConnections, secret: async () => 'fixture-key', egress: async () => {},
        egressCurrent: () => true, fetch: transport,
        usage: () => ({ started: receipt => { started.push(structuredClone(receipt.pricing)); }, settled: () => {} }) });
      try {
        const made = await host.generate({ prompt: 'a red square' }, 'dev', undefined, () => true, () => true);
        expect(made.state, JSON.stringify(made)).toBe('succeeded');
        expect(urls).toEqual(['https://proxy.example.test/images/generations']);
        expect(made.pricing).toMatchObject({ status: 'unavailable', source: 'Declared media capability (no price recorded)' });
        expect(made.pricing).not.toHaveProperty('estimate_usd');
        expect(started).toEqual([expect.objectContaining({ status: 'unavailable' })]);
      } finally { host.dispose(); imageConnections.dispose(); await assets.dispose(); }
    }
  });

  it('generates through a declared contract: the connection origin, the declared endpoint and size, and nothing else', async () => {
    const store = memoryStore();
    const registry = connections();
    const authority = new MediaCapabilityAuthority(store, () => registry, UNODE_DEFAULT_BASE_URL);
    await authority.declare({ connectionId: 'custom:images', modelId: 'house-image-1', operation: 'imageGeneration', contract: IMAGE });
    const imageConnections = new ImageConnectionRegistry(() => registry, () => 'custom:images', () => undefined, () => 'house-image-1', authority);
    expect(imageConnections.supportsModel('custom:images', 'house-image-1')).toBe(true);
    expect(imageConnections.modelsForConnection('custom:images')).toEqual(['house-image-1']);
    const png = solidScreenshotPng(1024, 1024);
    const sent: Array<{ url: string; body: unknown }> = [];
    const transport = vi.fn<typeof fetch>(async (url, init) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from(png).toString('base64') }] }));
    });
    const assets = new ContentAssetStore();
    const host = new ImageGenerationHost(assets, { connections: imageConnections, secret: async () => 'fixture-key', egress: async () => {},
      egressCurrent: () => true, fetch: transport });
    try {
      expect(host.routeFor('dev')).toMatchObject({ modelId: 'house-image-1', contract: { sizes: ['1024x1024'] } });
      const made = await host.generate({ prompt: 'a red square' }, 'dev', undefined, () => true, () => true);
      expect(made.state, JSON.stringify(made)).toBe('succeeded');
      expect(sent).toEqual([{ url: 'https://images.example.test/api/v2/images/create',
        body: expect.objectContaining({ model: 'house-image-1', size: '1024x1024', n: 1 }) }]);
      expect(made.sha256).toBe(createHash('sha256').update(Buffer.from(png)).digest('hex'));
      expect(made.pricing).toMatchObject({ status: 'unavailable' });
    } finally { host.dispose(); imageConnections.dispose(); await assets.dispose(); }
  });
});

it('never resolves the live-only model as a declared or inferred file contract', async () => {
  const store = memoryStore();
  const authority = new MediaCapabilityAuthority(store, () => connections(), UNODE_DEFAULT_BASE_URL);
  const key = { connectionId: 'unode', modelId: 'gpt-live-transcribe', operation: 'transcription' as const };
  const contract = { apiStyle: 'openai-multipart-transcription', relativeEndpoint: '/audio/transcriptions',
    maxInputBytes: 1000, maxInputSeconds: 60, responseFormat: 'json' };
  await expect(authority.declare({ ...key, contract })).rejects.toThrow('media-model-live-only');
  expect(authority.resolveForRequest(key.connectionId, key.modelId, key.operation)).toBeUndefined();
  store.values.set(MEDIA_CAPABILITIES_KEY, { schemaVersion: 1, entries: [{ ...key, profileRevision: 1, contractRevision: 1, contract }] });
  expect(authority.resolve(key.connectionId, key.modelId, key.operation)).toBeUndefined();
  expect(authority.list('unode').map(row => row.modelId)).not.toContain(key.modelId);
});
