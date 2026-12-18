import { bundledReferenceCatalog } from '../models/spend/BundledCatalogs';
import { formatUsd, parseNanoUsd, scaleNano } from '../models/spend/Money';

import type { LiveTranscriptionRoute } from './DeclaredTranscriptionRoute';
import { UNODE_PRODUCTION_BASE } from '../routes/BuiltinUnodeEndpoint';
import type { GatewayPriceSnapshot, ReferenceCatalogs, StoredReferencePriceMode } from '../models/spend/PriceResolver';
import type { LiveTranscriptionUsage } from './LiveTranscriptionUsage';
import type { UsageReceipt } from '../models/spend/SpendTypes';
import { DEFAULT_METADATA_TTL_MS } from '../models/ScopedMetadataCache';
import { REFERENCE_STALE_AFTER_MS, validatePriceCatalog } from '../models/spend/PriceCatalog';

export interface LiveDurationQuote {
  readonly nanoUsdPerSecond: string;
  readonly sourceId: string;
  readonly sourceDate: string;
  readonly basis: 'gateway-published' | 'authenticated-account' | 'account-group' | 'account-coefficient' | 'unode-reference';
  readonly selectedReference: boolean;
  readonly stale?: true;
}

export function liveDurationQuote(route: LiveTranscriptionRoute, input: {
  snapshot?: GatewayPriceSnapshot; catalogs?: ReferenceCatalogs; referenceMode?: StoredReferencePriceMode;
  coefficient?: number; group?: string; now?: number;
} = {}): LiveDurationQuote | undefined {
  if (route.connectionId !== 'unode' || route.model !== 'gpt-live-transcribe' || route.method !== 'realtime') return;
  const snapshot = input.snapshot;
  const now = input.now ?? Date.now();
  const production = route.endpointBase === UNODE_PRODUCTION_BASE && route.revision === 1;
  const test = route.endpointBase === ['https://test', 'unodetech.xyz/v1'].join('.') && route.revision === 2;
  if (!production && !test) return;
  if (snapshot?.fresh && snapshot.authenticated && snapshot.connectionId === route.connectionId
      && snapshot.profileRevision === route.revision && snapshot.pricingUrl === new URL('/api/pricing', route.endpointBase).href
      && now < (snapshot.expiresAt ?? Date.parse(snapshot.capturedAt) + DEFAULT_METADATA_TTL_MS) && now >= Date.parse(snapshot.capturedAt)) {
    const base = parseNanoUsd(snapshot.liveNanoUsdPerSecond);
    if (base !== undefined) {
      let rate = scaleNano(base, snapshot.groupRatios.default ?? '1');
      let basis: LiveDurationQuote['basis'] = 'gateway-published';
      if (input.coefficient !== undefined && rate !== undefined) {
        const adjusted = scaleNano(rate, input.coefficient);
        if (adjusted !== undefined) { rate = adjusted; basis = 'account-coefficient'; }
      } else {
        const group = input.group || snapshot.credentialBoundGroup;
        if (group && Object.prototype.hasOwnProperty.call(snapshot.groupRatios, group)) {
          const adjusted = scaleNano(base, snapshot.groupRatios[group]);
          if (adjusted !== undefined) { rate = adjusted; basis = input.group ? 'account-group' : 'authenticated-account'; }
        }
      }
      if (rate !== undefined && rate <= 1_000_000_000_000_000n) return Object.freeze({ nanoUsdPerSecond: rate.toString(),
        sourceId: snapshot.sourceId, sourceDate: snapshot.capturedAt, basis, selectedReference: false });
    }
  }
  if (!production) return;
  const preferred = input.catalogs?.unode;
  const catalog = preferred?.liveAudioTranscription && validatePriceCatalog(preferred).ok ? preferred : bundledReferenceCatalog('unode');
  if (!catalog || !catalog.liveAudioTranscription) return;
  const row = catalog.liveAudioTranscription;
  return Object.freeze({ nanoUsdPerSecond: row.nanoUsdPerSecond, sourceId: catalog.catalogId, sourceDate: row.observedAt,
    basis: 'unode-reference', selectedReference: input.referenceMode === 'unode',
    ...(now - Date.parse(row.observedAt) >= REFERENCE_STALE_AFTER_MS ? { stale: true as const } : {}) });
}

export function formatLiveUsd(nano: bigint): string {
  const formatted = formatUsd(nano);
  return nano > 0n && Number(formatted.slice(1)) === 0 ? '$0.' + nano.toString().padStart(9, '0') : formatted;
}

export function liveDurationCost(quote: LiveDurationQuote, seconds: number): bigint {
  return BigInt(quote.nanoUsdPerSecond) * BigInt(Math.ceil(seconds));
}

export function liveSettlement(usage: LiveTranscriptionUsage, bytes: number, quote?: LiveDurationQuote):
  Pick<UsageReceipt, 'audio_seconds' | 'audio_seconds_basis' | 'live_upstream_seconds' | 'live_gateway_seconds' |
    'live_price_nano_usd_per_second' | 'live_price_source_id' | 'live_price_source_date' | 'live_price_basis' | 'live_seconds_discrepancy' | 'displayCost' | 'reminderValue'> {
  const seconds = usage.gatewaySeconds ?? usage.upstreamSeconds ?? bytes / 48000;
  const reported = usage.reportedCostNanoUsd;
  const estimate = quote && liveDurationCost(quote, seconds).toString();
  return {
    audio_seconds: seconds,
    audio_seconds_basis: usage.gatewaySeconds !== undefined ? 'gateway-reported' : usage.upstreamSeconds !== undefined ? 'upstream-reported' : 'local-estimate',
    ...(usage.upstreamSeconds === undefined ? {} : { live_upstream_seconds: usage.upstreamSeconds }),
    ...(usage.gatewaySeconds === undefined ? {} : { live_gateway_seconds: usage.gatewaySeconds }),
    ...(quote ? { live_price_nano_usd_per_second: quote.nanoUsdPerSecond, live_price_source_id: quote.sourceId, live_price_source_date: quote.sourceDate, live_price_basis: quote.basis } : {}),
    ...(usage.secondsDiscrepancy ? { live_seconds_discrepancy: true as const } : {}),
    displayCost: reported !== undefined ? { basis: 'billed', nanoUsd: reported, sourceId: 'unode-live-gateway' }
      : quote && estimate !== undefined ? { basis: quote.basis, nanoUsd: estimate, sourceId: quote.sourceId, sourceDate: quote.sourceDate,
        ...(quote.stale ? { stale: true as const } : {}) } : { basis: 'unavailable' },
    reminderValue: reported !== undefined ? { basis: 'billed', nanoUsd: reported }
      : quote?.selectedReference && estimate !== undefined ? { basis: 'selected-reference', nanoUsd: estimate } : { basis: 'not-eligible' },
  };
}

export function unodeTranscriptionCost(model: string, seconds: number | undefined) {
  const catalog = bundledReferenceCatalog('unode');
  const rate = catalog?.audioTranscription;
  if (!catalog || !rate || rate.modelId !== model || seconds === undefined) return undefined;
  const nanoUsd = scaleNano(BigInt(rate.nanoUsdPerSecond), seconds);
  if (nanoUsd === undefined) return undefined;
  return { nanoUsd, sourceId: catalog.catalogId, sourceDate: rate.observedAt, sourceName: rate.source };
}
