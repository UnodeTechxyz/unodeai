import { describe, expect, it, vi } from 'vitest';
import { DeliveryRecords } from '../DeliveryRecords';
import { TaskTokenTracker } from '../TaskTokenTracker';

describe('DeliveryRecords', () => {
  it('keeps only the exact outcome after a result leaves the live queue', () => {
    type Work = { requestId: string; body: string };
    const deliveries = new DeliveryRecords<{ id: string }, object, Work>(new TaskTokenTracker(), vi.fn());
    const work = { requestId: 'request', body: 'saved answer' };
    expect(deliveries.transition('pm', { kind: 'offer-work', id: 'result.1', work })).toBe(true);
    expect(deliveries.reachableRequests()).toEqual(['request']);
    expect(deliveries.transition('pm', { kind: 'work-state', id: 'result.1', work, state: 'selected' })).toBe(true);
    expect(deliveries.transition('pm', { kind: 'settle-work', id: 'result.1', work, outcome: 'uncertain' })).toBe(true);
    expect(deliveries.work('pm')).toEqual([]);
    expect(deliveries.reachableRequests()).toEqual([]);
    expect(deliveries.outcome('pm', 'result.1')).toBe('uncertain');
    expect(deliveries.transition('pm', { kind: 'offer-work', id: 'result.1', work })).toBe(false);
    expect(deliveries.transition('pm', { kind: 'offer-work', id: 'result.2', work })).toBe(true);
  });

  it('rejects selection outside waiting and preserves the row', () => {
    const deliveries = new DeliveryRecords(new TaskTokenTracker(), vi.fn());
    const message = { id: 'message' };
    deliveries.transition('pm', { kind: 'offer', message });
    expect(() => deliveries.transition('pm', { kind: 'select', message })).toThrow('in state offered');
    deliveries.transition('pm', { kind: 'queue', message, first: false });
    expect(deliveries.transition('pm', { kind: 'select', message })).toBe(true);
    expect(() => deliveries.transition('pm', { kind: 'select', message })).toThrow('in state selected');
    expect(deliveries.snapshot('pm').liveIds).toEqual(['message']);
  });

  it('reserves each recipient slot once and transfers or releases it once', () => {
    const slots = new TaskTokenTracker();
    const finished = vi.fn();
    const deliveries = new DeliveryRecords<{ id: string }, object>(slots, finished);
    const reserve = vi.spyOn(slots, 'markPending');
    const release = vi.spyOn(slots, 'cancelPending');
    const end = vi.spyOn(slots, 'endTurn');
    const first = { id: 'shared' };
    const second = { id: 'second' };
    slots.startRoot('pm', 'coordinate', 'request');
    slots.attribute('pm', 'PM', 1, 0, 0);
    for (const [agent, message] of [['dev', first], ['dev', second], ['qa', first]] as const) {
      expect(deliveries.transition(agent, { kind: 'ingress', message, requestId: 'request', taskId: 'request' })).toBe(true);
      deliveries.transition(agent, { kind: 'queue', message, first: false });
    }
    expect(deliveries.transition('dev', { kind: 'ingress', message: { ...first }, taskId: 'request' })).toBe(false);
    expect(reserve).toHaveBeenCalledTimes(3);
    expect(deliveries.queued('dev')).toEqual([first, second]);
    expect(slots.endTurn('pm')).toBeUndefined();

    deliveries.transition('dev', { kind: 'select', message: first });
    deliveries.transition('dev', { kind: 'queue', message: first, first: true });
    expect(deliveries.queued('dev')).toEqual([first, second]);
    deliveries.transition('dev', { kind: 'admit', message: first });
    deliveries.transition('dev', { kind: 'inherit' });
    expect(slots.taskIdOf('dev')).toBe('request');
    expect(deliveries.queued('dev')).toEqual([second]);
    expect(deliveries.snapshot('dev').pendingSlots).toEqual([{ id: 'second', taskId: 'request' }]);

    for (let i = 0; i < 2; i++) {
      deliveries.transition('dev', { kind: 'settle', message: second, outcome: 'returned' });
      deliveries.transition('qa', { kind: 'settle', message: first, outcome: 'cancelled' });
      deliveries.transition('dev', { kind: 'end-slot' });
      deliveries.transition('dev', { kind: 'close' });
    }
    expect(release.mock.calls).toEqual([['request'], ['request']]);
    expect(end.mock.calls).toEqual([['pm'], ['dev']]);
    expect(finished).toHaveBeenCalledExactlyOnceWith('dev', expect.objectContaining({ id: 'request' }));
    expect(deliveries.transition('dev', { kind: 'offer', message: { ...second } })).toBe(false);
  });

  it.each([true, false])('keeps a retried packet in queue order (first: %s) without giving it a second live row', first => {
    const deliveries = new DeliveryRecords<{ id: string }, object>(new TaskTokenTracker(), vi.fn());
    const packet = { id: 'packet' }, message = { id: 'message' }, later = { id: 'later' };
    deliveries.transition('pm', { kind: 'ingress', message });
    deliveries.transition('pm', { kind: 'queue', message, first: false });
    deliveries.transition('pm', { kind: 'offer', message: packet, packet: {} });
    deliveries.transition('pm', { kind: 'queue', message: packet, first });
    deliveries.transition('pm', { kind: 'ingress', message: later });
    deliveries.transition('pm', { kind: 'queue', message: later, first: false });
    expect(deliveries.queued('pm')).toEqual(first ? [packet, message, later] : [message, packet, later]);
    expect(deliveries.snapshot('pm').liveIds).toEqual(['message', 'later']);
  });

  it.each(['receipt', 'no-submission', undefined] as const)('settles handover once with %s', evidence => {
    const deliveries = new DeliveryRecords<{ id: string }, { body: object }>(new TaskTokenTracker(), vi.fn());
    const message = { id: 'one' };
    const input = {};
    deliveries.transition('dev', { kind: 'offer', message, requestId: 'request', published: true });
    expect(deliveries.transition('dev', { kind: 'ingress', message })).toBe(true);
    expect(deliveries.row('dev', message)?.requestId).toBe('request');
    expect(() => deliveries.transition('dev', { kind: 'handover', message, input })).toThrow('Delivery is not selected');
    deliveries.transition('dev', { kind: 'admit', message });
    deliveries.transition('dev', { kind: 'bind', requestId: 'request' });
    deliveries.transition('dev', { kind: 'details', message, patch: { body: input } });
    deliveries.transition('dev', { kind: 'handover', message, input });
    expect(deliveries.transition('dev', { kind: 'receipt', message, input: {} })).toBe(false);
    expect(deliveries.transition('dev', { kind: 'no-submission', message, input: {} })).toBe(false);
    const row = deliveries.row('dev', message)!;
    if (evidence) {
      expect(deliveries.transition('dev', { kind: evidence, message, input })).toBe(true);
      expect(deliveries.transition('dev', { kind: evidence, message, input })).toBe(false);
    }
    deliveries.transition('dev', { kind: 'close' });
    expect(row.state).toBe(evidence === 'receipt' ? 'delivered' : evidence === 'no-submission' ? 'returned' : 'uncertain');
    expect(row.message).toBeUndefined();
    expect(row.details).toBeUndefined();
    expect(row.input).toBeUndefined();
    expect(deliveries.origin('dev')).toBeUndefined();
    expect(deliveries.request('dev')).toBe('request');
    expect(deliveries.transition('dev', { kind: 'receipt', message, input })).toBe(false);
  });
});
