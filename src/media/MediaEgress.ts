/* A compact, content-free description of a proposed remote media upload. */

import { parseNanoUsd } from '../models/spend/Money';
import { formatLiveUsd, type LiveDurationQuote } from './UnodeTranscriptionPricing';
import type { MediaClass } from './MediaCapability';

export type MediaEgressKind = 'vision' | 'transcription';
export type MediaEgressOutcome = 'sent' | 'refused' | 'omitted';

export interface MediaEgressRequest {
  host: string;
  provider: string;
  kind: MediaEgressKind;
  mediaClass: MediaClass;
  byteCount: number;
  quantityBasis?: 'maximum' | 'exact';
  liveRate?: Pick<LiveDurationQuote, 'nanoUsdPerSecond' | 'sourceDate' | 'basis' | 'stale'>;
  /** Frame count is relevant when video has already been decomposed. */
  frameCount?: number;
  /** Optional because token-equivalent image/audio pricing is route-specific and often unavailable. */
  estimatedInputCostUsd?: number;
}

export function describeMediaEgress(request: MediaEgressRequest): string {
  const boundedBytes = `${Math.max(0, Math.floor(request.byteCount)).toLocaleString()} bytes`;
  const frames = request.frameCount === undefined ? '' : `, ${Math.max(0, Math.floor(request.frameCount))} frame(s)`;
  const estimate = request.estimatedInputCostUsd === undefined
    ? 'Estimated input cost: unavailable for this route.'
    : `Estimated input cost: US$${Math.max(0, request.estimatedInputCostUsd).toFixed(4)}.`;
  if (request.quantityBasis === 'maximum') {
    const rate = request.liveRate && parseNanoUsd(request.liveRate.nanoUsdPerSecond);
    const exact = rate !== undefined ? formatLiveUsd(rate) : undefined;
    const price = request.liveRate && exact ? `Rate ${exact}/second (${request.liveRate.basis}, ${request.liveRate.sourceDate.slice(0, 10)}${request.liveRate.stale ? ', stale' : ''}); billed seconds round up. ` : '';
    return `${request.provider} (${request.host}) will receive streaming microphone audio while you speak: up to ${boundedBytes} raw PCM (60 seconds; base64/JSON overhead separate). ${price}${rate === undefined ? 'Price estimate unavailable; charges may occur.' : 'Estimated up to ' + formatLiveUsd(rate * 60n) + ' for 60 seconds; charges may occur.'}`;
  }
  return `${request.provider} (${request.host}) will receive ${request.mediaClass} media: ${boundedBytes}${frames}. ${estimate}`;
}

/** Only a preflight-safe, content-free shape may reach a consent presenter. */
export function validateMediaEgressRequest(value: MediaEgressRequest): MediaEgressRequest {
  if (!value.host.trim() || !value.provider.trim() || (value.kind !== 'vision' && value.kind !== 'transcription') ||
      (value.mediaClass !== 'image' && value.mediaClass !== 'audio') || !Number.isFinite(value.byteCount) || value.byteCount < 0 ||
      (value.quantityBasis !== undefined && value.quantityBasis !== 'exact' && (value.quantityBasis !== 'maximum' || value.kind !== 'transcription' || value.mediaClass !== 'audio' || !Number.isSafeInteger(value.byteCount) || value.byteCount !== 2_880_000 || value.frameCount !== undefined)) ||
      (value.frameCount !== undefined && (!Number.isFinite(value.frameCount) || value.frameCount < 0)) ||
      (value.estimatedInputCostUsd !== undefined && (!Number.isFinite(value.estimatedInputCostUsd) || value.estimatedInputCostUsd < 0))) {
    throw new Error('Invalid media egress request.');
  }
  const rate = value.liveRate;
  if (rate !== undefined && (!rate || value.quantityBasis !== 'maximum' || parseNanoUsd(rate.nanoUsdPerSecond) === undefined || BigInt(rate.nanoUsdPerSecond) > 1_000_000_000_000_000n
    || !['gateway-published', 'authenticated-account', 'account-group', 'account-coefficient', 'unode-reference'].includes(rate.basis)
    || typeof rate.sourceDate !== 'string' || !Number.isFinite(Date.parse(rate.sourceDate)) || (rate.stale !== undefined && rate.stale !== true))) throw new Error('Invalid media egress request.');
  return Object.freeze({
    host: value.host.trim(),
    provider: value.provider.trim(),
    kind: value.kind,
    mediaClass: value.mediaClass,
    byteCount: Math.floor(value.byteCount),
    ...(value.quantityBasis === undefined ? {} : { quantityBasis: value.quantityBasis }),
    ...(rate === undefined ? {} : { liveRate: Object.freeze({ nanoUsdPerSecond: rate.nanoUsdPerSecond, sourceDate: rate.sourceDate, basis: rate.basis, ...(rate.stale ? { stale: true as const } : {}) }) }),
    ...(value.frameCount === undefined ? {} : { frameCount: Math.floor(value.frameCount) }),
    ...(value.estimatedInputCostUsd === undefined ? {} : { estimatedInputCostUsd: value.estimatedInputCostUsd }),
  });
}
