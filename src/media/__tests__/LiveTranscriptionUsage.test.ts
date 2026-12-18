import { describe, expect, it } from 'vitest';
import { validateLiveTranscriptionUsage } from '../LiveTranscriptionUsage';

describe('live terminal usage', () => {
  it('does not invent fields', () => expect(validateLiveTranscriptionUsage({})).toEqual({}));
  it('preserves separate provider duration and exact cost', () => expect(validateLiveTranscriptionUsage({
    usage: { seconds: 1.2 }, unode_usage: { seconds: 2, cost_usd: 0.0003 },
  })).toEqual({ upstreamSeconds: 1.2, gatewaySeconds: 2, reportedCostNanoUsd: '300000' }));
  it('notes a discrepancy rather than adjusting either value', () => expect(validateLiveTranscriptionUsage({
    usage: { seconds: 1 }, unode_usage: { seconds: 3, cost_usd: 0 },
  })).toEqual({ upstreamSeconds: 1, gatewaySeconds: 3, reportedCostNanoUsd: '0', secondsDiscrepancy: true }));
  it.each([undefined, null, '0', -1, Infinity, NaN, 61, {}, []])('rejects invalid seconds %s independently', seconds => {
    expect(validateLiveTranscriptionUsage({ usage: { seconds }, unode_usage: { seconds, cost_usd: 0 } }))
      .toEqual({ reportedCostNanoUsd: '0' });
  });
  it.each(['0', -1, Infinity, NaN, 1_000_001, {}, []])('rejects invalid cost %s independently', cost_usd => {
    expect(validateLiveTranscriptionUsage({ unode_usage: { seconds: 60, cost_usd } })).toEqual({ gatewaySeconds: 60 });
  });
});
