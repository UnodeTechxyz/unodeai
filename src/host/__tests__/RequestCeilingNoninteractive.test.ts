import { describe, expect, it } from 'vitest';
import { RequestCeilingGate, type RequestCeilingDecision, type RequestLimits } from '../RequestCeiling';
import { agentRequestBoundary } from '../RequestLimitBinding';
import { reservePaidRequest } from '../../backend/requestBoundary';

/*
 * v0.9.111 (design R7 §5.2 C; Codex's audit of 1146f459, F1): a native image call cannot wait for the person, so its
 * request is reserved at once or refused. The real gate and the real agent boundary are used, as the host wires them;
 * the person's decision port only counts how often it would have been asked.
 */

function harness(limits: RequestLimits) {
  let asked = 0;
  let personWaits = 0;
  const reachable = new Set<string>();
  const gate = new RequestCeilingGate({
    readLimits: () => limits,
    decide: () => { asked += 1; return new Promise<RequestCeilingDecision>(() => {}); },
    stopRequest: () => undefined,
    reachableRequests: () => reachable,
    timers: { set: () => 0, clear: () => undefined },
  });
  const boundary = agentRequestBoundary('dev', { gate: () => gate, currentRequestId: () => 'r1',
    personWait: (_agentId, wait) => { personWaits += 1; return wait(); } });
  return { gate, boundary, asked: () => asked, personWaits: () => personWaits };
}

describe('RequestCeilingGate.tryReserveProviderRequest', () => {
  it('reserves inside the limit, so a second caller at the same moment sees it, and refuses at the limit', () => {
    const h = harness({ providerTurns: 2 });
    h.gate.begin('r1');
    h.gate.noteProviderRequest('r1', 'pm', 'request');
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('reserved');
    // The one remaining request is taken: a competing reservation is refused, not doubled.
    expect(h.gate.tryReserveProviderRequest('r1', 'other')).toBe('refused');
    // The reservation becomes the count once, not twice.
    h.gate.noteProviderRequest('r1', 'dev', 'request');
    expect(h.gate.facts('r1')).toMatchObject({ providerTurns: { observed: 2 }, decision: 'none' });
    expect(h.asked()).toBe(0);
  });

  it('gives a released reservation back', () => {
    const h = harness({ providerTurns: 1 });
    h.gate.begin('r1');
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('reserved');
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('refused');
    h.gate.releaseOne('r1', 'dev');
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('reserved');
  });

  it('refuses a stopped or disposed request and proceeds for one with no tracked limit', () => {
    const h = harness({ providerTurns: 5 });
    expect(h.gate.tryReserveProviderRequest('untracked', 'dev')).toBe('reserved');
    h.gate.begin('r1');
    h.gate.dispose();
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('refused');
  });
});

describe('a noninteractive provider request at the agent boundary', () => {
  it('is refused at a reached limit without asking the person, holding, or waiting', async () => {
    const h = harness({ providerTurns: 1 });
    h.gate.begin('r1');
    h.gate.noteProviderRequest('r1', 'dev', 'request');
    const outcome = await reservePaidRequest(h.boundary, { tool: 'image_gen', noninteractive: true });
    expect(outcome).toEqual({ status: 'request-limit' });
    expect(h.asked()).toBe(0);
    expect(h.personWaits()).toBe(0);
    expect(h.gate.facts('r1')).toMatchObject({ decision: 'none', crossings: 0 });
    // The ordinary boundary at the same limit still asks the person, as before.
    void reservePaidRequest(h.boundary, { tool: 'other' });
    await Promise.resolve(); await Promise.resolve();
    expect(h.personWaits()).toBe(1);
    expect(h.asked()).toBe(1);
  });

  it('is refused while a decision is open, without joining it', async () => {
    const h = harness({ providerTurns: 1 });
    h.gate.begin('r1');
    h.gate.noteProviderRequest('r1', 'dev', 'request');
    void h.boundary('provider-request', {});
    await Promise.resolve(); await Promise.resolve();
    expect(h.asked()).toBe(1);
    expect(await reservePaidRequest(h.boundary, { tool: 'image_gen', noninteractive: true })).toEqual({ status: 'request-limit' });
    expect(h.asked()).toBe(1);
  });

  it('reserves inside the limit and can release it', async () => {
    const h = harness({ providerTurns: 1 });
    h.gate.begin('r1');
    const outcome = await reservePaidRequest(h.boundary, { tool: 'image_gen', noninteractive: true });
    expect(outcome.status).toBe('reserved');
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('refused');
    if (outcome.status === 'reserved') outcome.release();
    expect(h.gate.tryReserveProviderRequest('r1', 'dev')).toBe('reserved');
  });

  it('is refused by a gate that cannot reserve without asking', async () => {
    const boundary = agentRequestBoundary('dev', { currentRequestId: () => 'r1', personWait: (_a, wait) => wait(),
      gate: () => ({ governs: () => true, wouldHold: () => false, boundary: async () => 'proceed' as const }) });
    expect(await reservePaidRequest(boundary, { tool: 'image_gen', noninteractive: true })).toEqual({ status: 'request-limit' });
  });
});

/*
 * v0.9.111 (presence-only design of 2026-11-28 §3.3): a native image attempt is observed, not reserved. It is counted
 * once whatever the limits say, never given back, and the answer only says whether the request had room for it.
 */
describe('an observed provider request', () => {
  it('is counted with room, and counted above the allowance without it, never asking the person', () => {
    const h = harness({ providerTurns: 2 });
    h.gate.begin('r1');
    h.gate.noteProviderRequest('r1', 'dev', 'turn');
    expect(h.gate.hasRoomForObservedRequest('r1')).toBe(true);
    expect(h.gate.noteObservedProviderRequest('r1')).toBe('admitted');
    expect(h.gate.hasRoomForObservedRequest('r1')).toBe(false);
    expect(h.gate.noteObservedProviderRequest('r1')).toBe('over-limit');
    expect(h.gate.noteObservedProviderRequest('r1')).toBe('over-limit');
    expect(h.gate.facts('r1')).toMatchObject({ providerTurns: { observed: 4 }, crossings: 0, decision: 'none' });
    expect(h.asked()).toBe(0);
    // Nothing was reserved, so ending the agent's turn gives nothing back.
    h.gate.release('r1', 'dev');
    expect(h.gate.facts('r1')).toMatchObject({ providerTurns: { observed: 4 } });
  });

  it('is over the limit while a decision is open, and still counted', async () => {
    let answer!: (decision: RequestCeilingDecision) => void;
    const gate = new RequestCeilingGate({ readLimits: () => ({ providerTurns: 1 }), stopRequest: () => undefined, reachableRequests: () => new Set(),
      decide: () => new Promise<RequestCeilingDecision>(resolve => { answer = resolve; }), timers: { set: () => 0, clear: () => undefined } });
    gate.begin('r1');
    expect(gate.noteObservedProviderRequest('r1')).toBe('admitted');
    const held = gate.boundary('r1', 'turn-start');
    expect(gate.hasRoomForObservedRequest('r1')).toBe(false);
    expect(gate.noteObservedProviderRequest('r1')).toBe('over-limit');
    answer('continue');
    expect(await held).toBe('proceed');
    // Both attempts stay counted: two observed against the new allowance of two, so still no room.
    expect(gate.facts('r1')).toMatchObject({ providerTurns: { observed: 2 }, allowances: 1 });
    expect(gate.hasRoomForObservedRequest('r1')).toBe(false);
  });

  it('is admitted for a request with no limit, and over the limit once the host is shutting down', () => {
    const h = harness({ providerTurns: 5 });
    expect(h.gate.noteObservedProviderRequest('untracked')).toBe('admitted');
    expect(h.gate.hasRoomForObservedRequest('untracked')).toBe(true);
    h.gate.begin('r1');
    h.gate.dispose();
    expect(h.gate.noteObservedProviderRequest('r1')).toBe('over-limit');
    expect(h.gate.hasRoomForObservedRequest('r1')).toBe(false);
    expect(h.gate.noteObservedProviderRequest('untracked')).toBe('over-limit');
  });

  it('reaches the gate through the agent boundary: record counts, check counts nothing, and neither holds or waits', async () => {
    const h = harness({ providerTurns: 2 });
    h.gate.begin('r1');
    expect(await h.boundary('provider-request', { observedAttempt: 'check' })).toBe('proceed');
    expect(await h.boundary('provider-request', { observedAttempt: 'record' })).toBe('proceed');
    expect(await h.boundary('provider-request', { observedAttempt: 'record' })).toBe('proceed');
    expect(h.gate.facts('r1')).toMatchObject({ providerTurns: { observed: 2 } });
    expect(await h.boundary('provider-request', { observedAttempt: 'check' })).toBe('stopped');
    expect(await h.boundary('provider-request', { observedAttempt: 'record' })).toBe('stopped');
    expect(h.gate.facts('r1')).toMatchObject({ providerTurns: { observed: 3 }, decision: 'none' });
    expect(await h.boundary('effect', { observedAttempt: 'record' })).toBe('stopped');
    expect(h.gate.facts('r1')).toMatchObject({ providerTurns: { observed: 3 } });
    expect(h.asked()).toBe(0);
    expect(h.personWaits()).toBe(0);
  });

  it('is refused by a gate that cannot count an observed request', async () => {
    const boundary = agentRequestBoundary('dev', { currentRequestId: () => 'r1', personWait: (_a, wait) => wait(),
      gate: () => ({ governs: () => true, wouldHold: () => false, boundary: async () => 'proceed' as const }) });
    expect(await boundary('provider-request', { observedAttempt: 'record' })).toBe('stopped');
    expect(await boundary('provider-request', { observedAttempt: 'check' })).toBe('stopped');
  });
});
