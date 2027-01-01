import { expect, it } from 'vitest';
import { drainAgent, nextAgentAction, type AgentSchedule, type SchedulerFacts } from '../AgentScheduler';

const idle: SchedulerFacts<string> = {
  closed: false, idle: true, mayStart: false, pool: false, replacing: false,
  enforcement: false, nativeResume: false, resultReady: false, orphanedDirected: false, refreshTrust: false, deferred: false,
  carried: 'carried', person: 'person', ordinary: 'ordinary',
};
const native = { kind: 'native command' } as const;
const choose = (facts: Partial<SchedulerFacts<string>>) => nextAgentAction({ ...idle,
  continuation: kind => kind === native.kind ? native : undefined, ...facts });

it('keeps recovery, carried work, enforcement and native resume ahead of ordinary flush', () => {
  expect(choose({ recovery: 'ready' })).toEqual({ kind: 'send recovery' });
  expect(choose({ continuing: 'approved' })).toEqual({ kind: 'send', message: 'approved' });
  expect(choose({})).toEqual({ kind: 'continuation', work: native });
  expect(choose({ continuation: undefined })).toEqual({ kind: 'send', message: 'person' });
  expect(choose({ person: undefined })).toEqual({ kind: 'send', message: 'carried' });
  expect(choose({ carried: undefined, enforcement: true })).toEqual({ kind: 'send', message: 'person' });
  expect(choose({ carried: undefined, nativeResume: true })).toEqual({ kind: 'send', message: 'person' });
  expect(choose({ carried: undefined })).toEqual({ kind: 'continuation', work: native });
  expect(choose({ person: undefined, carried: undefined, continuation: undefined })).toEqual({ kind: 'send', message: 'ordinary' });
});

it('waits for the pool and requires an eligible result to start an unconfirmed exit', () => {
  const exit = { idle: false, mayStart: true, startReason: 'unconfirmed exit' } as const;
  expect(choose({ ...exit, pool: true })).toEqual({ kind: 'wait', event: 'pool grant' });
  expect(choose(exit)).toEqual({ kind: 'return person' });
  expect(choose({ ...exit, resultReady: true })).toEqual({ kind: 'start', reason: 'result' });
  expect(choose({ ...exit, replacing: true })).toEqual({ kind: 'wait', event: 'replacement ready or failed' });
});

it('processes a reentrant event after the current action returns', () => {
  const lane: AgentSchedule<string> = { control: [], flush: true };
  let next = 'first';
  const events: string[] = [];
  const run = () => drainAgent(lane, flush => ({ ...idle, person: undefined, carried: next, idle: flush }), action => {
    if (action.kind !== 'send') throw new Error(action.kind);
    events.push(action.message);
    if (action.message === 'first') {
      lane.flush = true;
      next = 'second';
      run();
      events.push('first finished');
    }
    return false;
  });
  run();
  expect(events).toEqual(['first', 'first finished', 'second']);
});
