import { billedUsdToNano, parseNanoUsd } from '../models/spend/Money';

export interface LiveTranscriptionUsage {
  upstreamSeconds?: number;
  gatewaySeconds?: number;
  reportedCostNanoUsd?: string;
  secondsDiscrepancy?: true;
}

export function liveRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function boundedNumber(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}

/** Only called on the accepted terminal event; no raw usage or inferred tariff survives. */
export function validateLiveTranscriptionUsage(event: unknown): LiveTranscriptionUsage {
  const record = liveRecord(event);
  const upstream = boundedNumber(liveRecord(record?.usage)?.seconds, 60);
  const gateway = liveRecord(record?.unode_usage);
  const seconds = boundedNumber(gateway?.seconds, 60);
  const cost = boundedNumber(gateway?.cost_usd, 1_000_000);
  const nano = cost === undefined ? undefined : billedUsdToNano(cost)?.toString();
  return {
    ...(upstream !== undefined ? { upstreamSeconds: upstream } : {}),
    ...(seconds !== undefined ? { gatewaySeconds: seconds } : {}),
    ...(nano !== undefined && parseNanoUsd(nano) !== undefined ? { reportedCostNanoUsd: nano } : {}),
    ...(upstream !== undefined && seconds !== undefined && seconds !== upstream && seconds !== Math.ceil(upstream)
      ? { secondsDiscrepancy: true as const } : {}),
  };
}
