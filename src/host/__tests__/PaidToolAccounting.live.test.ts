import { describe, expect, it, vi } from 'vitest';
import { createPaidToolAccounting } from '../PaidToolAccounting';
import type { LiveOperation, LiveTask } from '../../media/TranscriptionHost';
describe('live paid accounting', () => {
  it('binds settlement to standalone request and leaves token coverage unavailable', () => {
    const settled = vi.fn(), usage = vi.fn(() => settled);
    const meter = { beginUsageUnit: vi.fn(), noteModelRequest: vi.fn(), settleUsageUnit: vi.fn() };
    const accounting = createPaidToolAccounting({ currentRequestId: () => 'later-chat', meter,
      spend: () => ({ transcriptionUsage: vi.fn(), publicSearchUsage: vi.fn(), liveTranscriptionUsage: usage }), onSpendError: vi.fn() });
    const task = { agentId: 'agent', requestId: 'voice-original' } as LiveTask;
    const op: LiveOperation = { operationId: 'live-op', route: { connectionId: 'unode', connectionLabel: 'Unode',
      endpointBase: 'https://www.unodetech.xyz/v1', revision: 1, model: 'gpt-live-transcribe', method: 'realtime',
      secretName: 'UNODE_API_KEY', contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 } };
    accounting.live.started(task, op);
    const outcome = { state: 'failed', submittedBytes: 0, mayHaveCost: true } as const;
    accounting.live.settled(op, outcome); accounting.live.settled(op, outcome);
    expect(usage).toHaveBeenCalledWith({ requestId: 'voice-original', agentId: 'agent' }, op);
    expect(meter.noteModelRequest).toHaveBeenCalledTimes(1);
    expect(meter.settleUsageUnit).toHaveBeenCalledExactlyOnceWith('live-op', undefined);
    expect(settled).toHaveBeenCalledExactlyOnceWith(outcome);
  });
});
