import { describe, expect, it } from 'vitest';
import { liveDurationQuote, liveDurationCost, liveSettlement, unodeTranscriptionCost } from '../UnodeTranscriptionPricing';
import { liveDurationRate, catalogFromNewApiPricing, validatePriceCatalog } from '../../models/spend/PriceCatalog';
import { gatewaySnapshotFromPricing } from '../../models/spend/PriceResolver';
import bundled from '../../models/pricingCatalogs/unode.json';
import type { LiveTranscriptionRoute } from '../DeclaredTranscriptionRoute';
const route: LiveTranscriptionRoute = { connectionId: 'unode', connectionLabel: 'Unode', revision: 1, endpointBase: 'https://www.unodetech.xyz/v1',
  model: 'gpt-live-transcribe', secretName: 'UNODE_API_KEY', method: 'realtime', contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 };
const now = Date.parse('2026-12-10T12:00:00Z');
const row = { model_name: route.model, quota_type: 2, model_ratio: 0, model_price: 0, audio_input_price_per_second: 0.000283333,
  effective_discount: 10, discount_source: 'vendor', vendor_id: 1 };
const pricing = { data: [row], group_ratio: { default: 2, vip: 0.5 } };
describe('exact live duration pricing', () => {
  it('retains the dated production quote and never borrows it for the test profile', () => {
    const price = liveDurationQuote(route, { now })!;
    expect(price).toMatchObject({ nanoUsdPerSecond: '254999', sourceDate: '2026-12-10', basis: 'unode-reference' });
    expect(liveDurationCost(price, 1.00001)).toBe(509998n);
    expect(liveDurationQuote({ ...route, revision: 2, endpointBase: 'https://test.unodetech.xyz/v1' }, { now })).toBeUndefined();
    expect(unodeTranscriptionCost(route.model, 1)).toBeUndefined();
    expect(unodeTranscriptionCost('gpt-transcribe', 1)?.nanoUsd).toBe(75000n);
  });
  it('matches the bundled row to the recorded public pricing on 2026-12-10', () => {
    expect(liveDurationRate({ data: [row], vendors: [{ id: 1, name: 'OpenAI', discount: 10 }],
      group_ratio: { default: 1 } })).toBe(bundled.liveAudioTranscription.nanoUsdPerSecond);
  });
  it('normalizes only the explicit model/unit and applies group and discount once', () => {
    expect(liveDurationRate(pricing)).toBe('509999');
    for (const bad of [{ ...row, quota_type: 1 }, { ...row, model_name: 'gpt-transcribe' }, { ...row, audio_input_price_per_second: -1 },
      { ...row, audio_input_price_per_second: undefined }]) expect(liveDurationRate({ data: [bad] })).toBeUndefined();
    const catalog = catalogFromNewApiPricing(pricing, { provider: 'unode', capturedAt: new Date(now).toISOString(), sourceUrl: 'https://www.unodetech.xyz/api/pricing' });
    expect(validatePriceCatalog(catalog).ok).toBe(true);
    expect(catalog.liveAudioTranscription?.nanoUsdPerSecond).toBe('509999');
    const snapshot = { ...gatewaySnapshotFromPricing(pricing, { sourceId: 'fixture', connectionId: 'unode', capturedAt: new Date(now).toISOString(), authenticated: true }),
      pricingUrl: 'https://www.unodetech.xyz/api/pricing', profileRevision: 1 };
    expect(liveDurationQuote(route, { snapshot, group: 'vip', now })?.nanoUsdPerSecond).toBe('127499');
    expect(liveDurationQuote(route, { snapshot, now: now + 60_001 })?.basis).toBe('unode-reference');
    expect(liveDurationQuote(route, { snapshot: { ...snapshot, fresh: false }, now })?.basis).toBe('unode-reference');
    expect(liveDurationQuote(route, { snapshot: { ...snapshot, profileRevision: 2 }, now })?.basis).toBe('unode-reference');
    expect(liveDurationQuote(route, { snapshot: { ...snapshot, pricingUrl: 'https://other.invalid/api/pricing' }, now })?.basis).toBe('unode-reference');
  });
  it('uses reported cost including zero, then gateway/upstream/local seconds, then pinned estimate', () => {
    const price = liveDurationQuote(route, { now })!;
    expect(liveSettlement({ upstreamSeconds: 1.2, gatewaySeconds: 2, reportedCostNanoUsd: '0' }, 480, price)).toMatchObject({
      audio_seconds: 2, audio_seconds_basis: 'gateway-reported', displayCost: { basis: 'billed', nanoUsd: '0' }, reminderValue: { basis: 'billed', nanoUsd: '0' },
    });
    expect(liveSettlement({ upstreamSeconds: 1.2 }, 480, price)).toMatchObject({
      audio_seconds: 1.2, audio_seconds_basis: 'upstream-reported', displayCost: { nanoUsd: '509998' },
    });
    expect(liveSettlement({}, 480)).toMatchObject({ audio_seconds: 0.01, audio_seconds_basis: 'local-estimate',
      displayCost: { basis: 'unavailable' }, reminderValue: { basis: 'not-eligible' } });
  });
});
