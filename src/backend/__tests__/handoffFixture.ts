import type { AgentBackendKind } from '../../types';
import type { HandoffTransportInput } from '../AgentBackend';
import { vi } from 'vitest';

export function handoffFixture(backend: AgentBackendKind, mayHandOver = () => true) {
  const handoff: HandoffTransportInput = {
    preview: '[Historical context]\nPrevious dialogue.',
    claim: { intentId: 'intent', requestId: 'request', attemptRevision: 3, turnEpoch: 5, backend },
    mayHandOver,
    receive: vi.fn(),
  };
  return { handoff, receipt: handoff.receive, expected: { ...handoff.claim, disposition: 'accepted' } };
}
