import { describe, expect, it } from 'vitest';
import { awaitMediaCapability, isImageInputRefusal, MediaCapabilityCache, mediaCapabilityKey } from '../MediaCapability';

const route = { connectionId: 'Gateway-A', modelId: 'vision-1', endpointBase: 'https://gateway.example.test/v1' };

describe('isImageInputRefusal', () => {
  it.each(['unknown variant', 'unknown field', 'not supported', 'does not support', 'invalid type'])(
    'recognises image_url with %s in either order', phrase => {
      expect(isImageInputRefusal(`image_url: ${phrase}`)).toBe(true);
      expect(isImageInputRefusal(`${phrase}:\n${'gateway detail '.repeat(4)}IMAGE_URL`)).toBe(true);
    },
  );

  it.each(['image_input_not_supported', 'vision_not_supported'])('recognises the explicit code %s', code => {
    expect(isImageInputRefusal(JSON.stringify({ error: { code, message: 'Request rejected.' } }))).toBe(true);
  });

  it.each([
    'Image inputs are unsupported',
    'This route cannot accept image content',
    'image_url is unsupported',
    'image_url: expected `text`',
    '{"error":{"message":"image_url: invalid type"}}',
  ])('recognises an explicit refusal in %s', message => {
    expect(isImageInputRefusal(message)).toBe(true);
  });

  it.each([
    'Quota exceeded',
    'Billing required',
    'Authentication failed',
    'Permission denied',
    'Forbidden',
    'Rate limit reached',
    'Unsupported image format',
    'Unsupported image codec',
    'Unsupported image MIME',
    'Images of the type GIF',
    'Image too large',
    'Image too small',
  ])('gives the exclusion %s precedence over a refusal code and wording', reason => {
    const message = `${reason}. image_url: invalid type`;
    expect(isImageInputRefusal(JSON.stringify({ error: { code: 'vision_not_supported', message } }))).toBe(false);
  });

  it.each(['unknown field `parallel_tool_calls`', 'image_url is required'])('ignores a generic shape error in %s', message => {
    expect(isImageInputRefusal(message)).toBe(false);
  });
});

describe('MediaCapabilityCache', () => {
  it('scopes an observed image refusal to the exact profile revision, endpoint path and model ID', () => {
    const cache = new MediaCapabilityCache();
    const route = { connectionId: 'fixture', profileRevision: 3, endpointBase: 'https://fixture.invalid/Chat', modelId: 'Vision' };
    cache.record(route, 'image', { state: 'unsupported', detail: 'Explicit image input refusal' });
    expect(cache.resolve(route, 'image', true)).toMatchObject({ state: 'unsupported', source: 'observed' });
    for (const other of [{ ...route, profileRevision: 4 }, { ...route, endpointBase: 'https://fixture.invalid/chat' }, { ...route, modelId: 'vision' }]) {
      expect(cache.resolve(other, 'image', undefined)).toMatchObject({ state: 'unknown' });
    }
  });

  it('uses declared support but treats a missing declaration as unknown', () => {
    const cache = new MediaCapabilityCache();
    expect(cache.resolve(route, 'image', true)).toMatchObject({ state: 'supported', source: 'declared' });
    expect(cache.resolve(route, 'image', false)).toMatchObject({ state: 'unsupported', source: 'declared' });
    expect(cache.resolve(route, 'image', undefined)).toMatchObject({ state: 'unknown', source: 'declared' });
  });

  it('lets a scoped observed rejection override the declaration without poisoning another route or class', () => {
    const cache = new MediaCapabilityCache();
    cache.record(route, 'image', { state: 'unsupported', detail: 'Gateway rejected image_url.' });
    expect(cache.resolve(route, 'image', true)).toMatchObject({ state: 'unsupported', source: 'observed' });
    expect(cache.resolve({ ...route, modelId: 'vision-2' }, 'image', true)).toMatchObject({ state: 'supported', source: 'declared' });
    expect(cache.resolve(route, 'audio', true)).toMatchObject({ state: 'supported', source: 'declared' });
    expect(mediaCapabilityKey(route, 'image')).not.toBe(mediaCapabilityKey({ ...route, endpointBase: 'https://other.example.test/v1' }, 'image'));
  });

  it('shares a discovery while one cancelled waiter leaves the observation running for another', async () => {
    const cache = new MediaCapabilityCache();
    let resolveDiscovery!: (value: { state: 'supported'; detail: string }) => void;
    let calls = 0;
    const discover = () => {
      calls++;
      return new Promise<{ state: 'supported'; detail: string }>((resolve) => { resolveDiscovery = resolve; });
    };
    const controller = new AbortController();
    const shared = cache.observe(route, 'image', discover);
    const cancelled = awaitMediaCapability(shared, controller.signal);
    const survivor = cache.observe(route, 'image', discover);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    resolveDiscovery({ state: 'supported', detail: 'Probe accepted an image.' });
    await expect(survivor).resolves.toMatchObject({ state: 'supported', source: 'observed' });
    expect(calls).toBe(1);
    expect(cache.resolve(route, 'image', undefined)).toMatchObject({ state: 'supported', source: 'observed' });
  });
});
