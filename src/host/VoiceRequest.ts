import { randomUUID } from 'node:crypto';
import type { RequestBoundary } from '../backend/requestBoundary';
import type { RequestCeilingGate } from './RequestCeiling';

/** Hold the standalone ceiling record until the transport settles. */
export function beginVoiceRequest(gate: RequestCeilingGate, agentId: string, signal: AbortSignal) {
  const requestId = 'voice-' + randomUUID();
  gate.begin(requestId);
  const pin = gate.pinAuxiliaryParent(requestId);
  let finished = false;
  const boundary: RequestBoundary = async (kind, detail) => {
    if (finished || signal.aborted || detail?.signal?.aborted || pin.state === 'unavailable') return 'stopped';
    if (kind === 'effect') return gate.hasRoomForObservedRequest(requestId) ? 'proceed' : 'stopped';
    if (gate.tryReserveProviderRequest(requestId, agentId) !== 'reserved') return 'stopped';
    detail?.onReservation?.(() => gate.releaseOne(requestId, agentId));
    return 'proceed';
  };
  return { requestId, boundary, finish: () => {
    finished = true;
    gate.release(requestId, agentId);
    pin.release();
  } };
}
