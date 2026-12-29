import { expect, it, vi } from 'vitest';
import { MessageBus } from '../../bus/MessageBus';
import type { TurnAttachments } from '../../backend/AgentBackend';
import { captureApprovalWording } from '../../host/ApprovalTaskContext';
import { SessionManager } from '../SessionManager';

const native = { sessionId: '11111111-1111-4111-8111-111111111111', confirmedModel: 'm1' };
const waitFor = (fn: () => unknown) => vi.waitFor(() => expect(fn()).toBeTruthy(), { interval: 5 });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function fixture(configure?: { workers: number }) {
  const bus = new MessageBus();
  const snapshots = new Map();
  const state = { denyWorkspace: false, limit: false, refuseSend: undefined as 'known' | 'uncertain' | undefined, claimed: false };
  const begin = vi.fn();
  const boundary = vi.fn(async () => state.limit ? 'stopped' : 'proceed');
  const abandoned = vi.fn();
  const spendBegin = vi.fn();
  const spendUnit = vi.fn();
  const notices: string[] = [];
  const stopGate = Promise.withResolvers<boolean | Error>();
  const sends: { kind: string; id?: string; text: string; input: TurnAttachments }[] = [];
  const launches: any[] = [];
  const manager: any = new SessionManager(configure?.workers ?? 1, bus, {
    requestLimits: { begin, governs: () => true, wouldHold: () => false, boundary, release: vi.fn(), markObservedOnly: vi.fn(), facts: () => undefined },
    continuationAbandoned: abandoned,
    spend: { beginRequest: spendBegin, beginUsageUnit: spendUnit, noteModelRequest: vi.fn(),
      noteUsageProgress: vi.fn(), settleUsageUnit: vi.fn(), closeUsageUnit: vi.fn() },
    loadSnapshot: id => snapshots.get(id),
    saveSnapshot: (id, record) => { snapshots.set(id, structuredClone(record)); },
    workspaceAvailable: config => config.id !== 'pm' || !state.denyWorkspace,
    resolveEnv: async () => ({}),
    createBackend(config) {
      const index = launches.length;
      let alive = false;
      let notify: ((event: any) => void) | undefined;
      const backend = {
        reportsTurnInputDelivery: true, agentId: config.id, pid: 100 + index, snapshotKind: 'claude', model: config.model,
        onEvent(fn: any) { notify = fn; return () => { notify = undefined; }; },
        async start() {
          alive = true;
          notify?.({ kind: 'ready' });
        },
        async stop() {
          let confirmed = true;
          if (!index && alive) {
            const outcome = await stopGate.promise;
            if (typeof outcome !== 'boolean') throw outcome;
            confirmed = outcome;
          }
          alive = false;
          return { stopped: confirmed, detail: 'old stop unconfirmed' };
        },
        abort() {}, isAlive: () => alive, restore: () => true,
        snapshot() { return { version: 3, backend: 'claude', messages: [], claudeNative: native }; },
        setModel(m: string) { this.model = m; },
        needsNativeRetune() { return this.model !== config.model; },
        sendUserTurn(text: string, input: TurnAttachments) {
          const kind = text.includes('RESULT-A') ? 'result' : text.includes('SECOND') ? 'second' : text.includes('FIRST') ? 'first' : 'human';
          if (state.refuseSend && kind === 'result') {
            notify?.({ kind: 'error', message: 'Fixture backend error.', inputNotSent: state.refuseSend === 'known' ? input : undefined });
            return;
          }
          notify?.({ kind: 'turn_input_delivered', input, userAttachments: [] });
          if (config.id === 'pm') sends.push({ kind, id: manager.currentRequestId('pm'), text, input });
        },
        done: () => notify?.({ kind: 'turn_complete', result: { text: 'ok', isError: false } }),
        exit() {
          alive = false;
          notify?.({ kind: 'exit', code: 1 });
        },
      };
      launches.push(backend);
      return backend as any;
    },
  });
  manager.on('session.runtimeNotice', (e: any) => notices.push(e.data.text));
  bus.onType('system.error', e => { if (e.payload.metadata?.queuedMessageReturnText) notices.push(String(e.payload.metadata.queuedMessageReturnText)); });
  manager.create({ id: 'pm', name: 'PM', role: 'pm', skill: '', backend: 'claude', model: 'm1',
    provider: { providerId: 'anthropic', apiKeySecretName: 'fixture' }, autoApprove: false, allowedTools: [], systemPrompt: '' });
  const ask = (instruction: string, name?: string) => bus.send('user', 'pm', 'ask.question', { instruction,
    ...(name ? { userAttachments: [{ kind: 'text', name, text: 'fixture' }] } : {}) },
    'normal', undefined, undefined, undefined, message => captureApprovalWording(message, instruction));
  const last = () => launches.at(-1);
  await manager.start('pm', { pin: 'take' });
  ask('open original request');
  await waitFor(() => sends.length === 1);
  const original = sends[0].id!;
  manager.rememberCorrelationRequest('A', original);
  const reserve = vi.spyOn(manager.taskTokens, 'markPending');
  const take = vi.spyOn(manager.taskTokens, 'startInheritedByTask');
  const release = vi.spyOn(manager.taskTokens, 'cancelPending');
  let consumed = 0;
  const queue = (prepare?: () => Promise<void>) => manager.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'RESULT-A' },
    () => consumed === 0 && !state.claimed, () => { consumed++; return true; }, prepare);
  const change = async (edit = false) => {
    if (edit) {
      const config = { ...manager.get('pm').config, model: 'm2' };
      manager.publishEditedConfig('pm', config);
      await manager.configEdited('pm', { backendKindChanged: false, executionChanged: true, modelOnly: true });
    } else manager.setModel('pm', 'm2');
  };
  const idle = async () => { last().done(); await waitFor(() => manager.get('pm').status === 'idle'); await tick(); };
  const queued = () => manager.deliverySnapshot('pm').queuedIds;
  const wakes = () => manager.pendingAsyncDelegationWakeCount('pm');
  const kinds = () => sends.slice(1).map(s => s.kind);
  const retune = async () => { await waitFor(() => manager.get('pm').status === 'stopped' && manager.deliverySnapshot('pm').replacing); };
  const retained = () => {
    expect(wakes()).toBe(1);
    expect(consumed).toBe(0);
    expect(manager.deliverySnapshot('pm').refusedWakeIds).toHaveLength(1);
  };
  return { state, manager, bus, original, stopGate, sends, launches, notices, ask, queue, change, idle, queued, wakes,
    retune, retained, kinds, spendBegin, spendUnit, begin, boundary, abandoned, reserve, take, release, consumed: () => consumed,
    close: () => { stopGate.resolve(true); manager.dispose(); bus.dispose(); } };
}
type H = Awaited<ReturnType<typeof fixture>>;
async function run(fn: (h: H) => Promise<void>, configure?: Parameters<typeof fixture>[0]) {
  const h = await fixture(configure);
  try { await fn(h); } finally { h.close(); }
}
async function wakeRetune(h: H, withGrant = false) {
  if (withGrant) h.manager.oweGrantContinuation('pm', h.original, 'notice', ['GRANT FIXTURE']);
  else await h.idle();
  await h.change();
  h.queue();
  if (withGrant) h.launches.at(-1).done();
  await h.retune();
}
function expectSent(h: H) {
  expect(h.sends.filter(s => s.kind === 'result').map(s => s.id)).toEqual([h.original]);
  expect(h.consumed()).toBe(1);
  expect(h.wakes()).toBe(0);
}
it.each([false, true])('carries the original spend, limit and grant through Claude retune (settings edit: %s)', edit => run(async h => {
  h.manager.oweGrantContinuation('pm', h.original, 'notice', ['GRANT FIXTURE']);
  await h.change(edit);
  h.queue();
  await h.idle();
  await h.retune();
  h.stopGate.resolve(true);
  await waitFor(() => h.kinds().length);
  await h.idle();
  expectSent(h);
  expect(h.begin.mock.calls).toEqual([[h.original]]);
  expect(h.spendBegin.mock.calls).toEqual([[h.original, 'pm']]);
  expect(h.spendUnit.mock.calls.map(([unit]) => unit.requestId)).toEqual([h.original, h.original]);
  expect(h.boundary.mock.calls.at(-1)?.[0]).toBe(h.original);
  expect(h.sends[1].text).toContain('GRANT FIXTURE');
  expect(h.take.mock.calls).toEqual([['pm', h.original]]);
  expect(h.reserve.mock.calls).toEqual([[h.original]]);
  expect(h.release).not.toHaveBeenCalled();
  expect(h.manager.owedGrant('pm')).toBeUndefined();
  expect(h.manager.taskTokens.open.has(h.original)).toBe(false);
}));

it('checks the result again after admission has begun and just before submission', () => run(async h => {
  await wakeRetune(h);
  const decision = Promise.withResolvers<string>();
  h.boundary.mockImplementationOnce(() => decision.promise);
  h.stopGate.resolve(true);
  await waitFor(() => h.boundary.mock.calls.length > 1);
  h.state.claimed = true;
  decision.resolve('proceed');
  await waitFor(() => h.manager.get('pm').status === 'idle');
  expect(h.kinds()).toEqual([]);
  expect(h.consumed()).toBe(0);
}));

it('releases a deferred-start refusal and offers the same saved result once after a later turn', () => run(async h => {
  await wakeRetune(h);
  h.manager.create({ ...h.manager.get('pm').config, id: 'other', name: 'Other', role: 'developer' });
  await h.manager.start('other', { pin: 'take' });
  h.stopGate.resolve(true);
  await vi.waitFor(() => expect(h.manager.get('pm').pendingStart, 'waiting for the pool grant').toBe(true));
  h.state.denyWorkspace = true;
  await h.manager.stop('other');
  await vi.waitFor(() => expect(h.queued(), 'turns after the granted start was refused').toEqual([]));
  h.retained();
  expect(h.kinds()).toEqual([]);
  h.state.denyWorkspace = false;
  h.ask('human');
  await vi.waitFor(() => expect(h.kinds(), 'turns after a fresh person request').toContain('human'));
  await h.idle();
  await vi.waitFor(() => expect(h.kinds(), 'turns after the person’s request finished').toContain('result'));
  await h.idle();
  expectSent(h);
}));

it('returns the second message and attachment once if the old process cannot confirm stopping', () => run(async h => {
  await wakeRetune(h, true);
  h.ask('SECOND', 'notes.txt');
  h.stopGate.resolve(false);
  await waitFor(() => h.notices.some(x => x.includes('SECOND')));
  expect(h.notices.filter(x => x.includes('SECOND'))).toEqual([
    expect.stringMatching(/queued message was not sent[\s\S]*SECOND[\s\S]*notes.txt/),
  ]);
  expect(h.queued()).toEqual([]);
  h.retained();
  expect(h.reserve.mock.calls).toEqual([[h.original]]);
  expect(h.release.mock.calls).toEqual([[h.original]]);
  expect(h.take).not.toHaveBeenCalled();
}));

it.each([true, false])('settles a person after an exit during result preparation (restart succeeds: %s)', succeeds => run(async h => {
  await h.idle();
  const preparation = Promise.withResolvers<void>();
  const prepare = vi.fn(() => preparation.promise);
  h.queue(prepare);
  await waitFor(() => prepare.mock.calls.length);
  h.ask('FIRST');
  await waitFor(() => h.kinds().includes('first'));
  h.ask('SECOND', 'notes.txt');
  expect(h.queued()).toHaveLength(1);
  h.state.denyWorkspace = !succeeds;
  h.launches[0].exit();
  preparation.resolve();
  await tick();
  if (succeeds) {
    expect(h.kinds()).toEqual(['first', 'second']);
    expect(h.notices.filter(text => text.includes('SECOND'))).toEqual([]);
    h.launches[1].done();
    await waitFor(() => h.consumed() === 1);
    expect(h.kinds()).toEqual(['first', 'second', 'result']);
  } else {
    expect(h.notices.filter(text => text.includes('SECOND'))).toEqual([
      expect.stringMatching(/queued message was not sent[\s\S]*SECOND[\s\S]*notes.txt/),
    ]);
    expect(h.kinds()).toEqual(['first']);
    expect(h.consumed()).toBe(0);
  }
  expect(h.launches).toHaveLength(succeeds ? 2 : 1);
  expect(h.queued()).toEqual([]);
}));

it('settles a directed message and its reserved slot when the carried personal retune fails', () => run(async h => {
  await h.idle();
  h.manager.create({ ...h.manager.get('pm').config, id: 'other', name: 'Other', role: 'developer' });
  await h.manager.start('other', { pin: 'take' });
  h.bus.send('user', 'other', 'ask.question', { instruction: 'Start the directed work.' });
  await waitFor(() => h.manager.taskTokens.taskIdOf('other'));
  const taskId = h.manager.taskTokens.taskIdOf('other');
  await h.change();
  h.ask('FIRST');
  await h.retune();
  const refusals: string[] = [];
  h.bus.onType('system.error', e => {
    if (e.to === 'other' && e.correlationId === 'directed') refusals.push(String(e.payload.instruction));
  });
  h.bus.send('other', 'pm', 'agent.message', { message: 'Directed work.' }, 'normal', 'directed');
  expect(h.queued()).toHaveLength(2);
  expect(h.reserve).toHaveBeenCalledExactlyOnceWith(taskId);
  h.stopGate.resolve(false);
  await waitFor(() => !h.manager.deliverySnapshot('pm').replacing);
  expect(refusals).toEqual([expect.stringContaining('request was not sent')]);
  expect(h.release).toHaveBeenCalledExactlyOnceWith(taskId);
  expect(h.queued()).toEqual([]);
  expect(h.notices.filter(text => text.includes('request was not sent'))).toEqual([
    expect.stringMatching(/queued message was not sent[\s\S]*FIRST/),
  ]);
}, { workers: 2 }));

it.each([true, false])('shows one retune failure notice with a personal request present: %s', person => run(async h => {
  if (person) {
    await h.idle();
    await h.change();
    h.ask('SECOND', 'notes.txt');
    await h.retune();
  } else {
    await wakeRetune(h);
  }
  h.stopGate.resolve(false);
  await waitFor(() => !h.manager.deliverySnapshot('pm').replacing);
  expect(h.notices.filter(text => text.includes('request was not sent'))).toEqual([
    person ? expect.stringMatching(/queued message was not sent[\s\S]*SECOND[\s\S]*notes.txt/) : expect.any(String),
  ]);
}));

it('shows only the returned message when the retuned launch is refused after a confirmed stop', () => run(async h => {
  await h.idle();
  await h.change();
  h.ask('SECOND', 'notes.txt');
  await h.retune();
  h.state.denyWorkspace = true;
  h.stopGate.resolve(true);
  await waitFor(() => h.notices.some(text => text.includes('SECOND')));
  await tick();
  expect(h.notices.filter(text => text.includes('request was not sent') || text.includes('SECOND'))).toEqual([
    expect.stringMatching(/queued message was not sent[\s\S]*Workspace access is unavailable[\s\S]*SECOND[\s\S]*notes.txt/),
  ]);
}));

it.each(['known', 'uncertain'] as const)('settles a %s submission error without automatic replay', kind => run(async h => {
  await wakeRetune(h);
  h.state.refuseSend = kind;
  h.stopGate.resolve(true);
  if (kind === 'uncertain') {
    await waitFor(() => h.notices.some(x => x.includes('may have been sent')));
    h.launches.at(-1).done();
  }
  await waitFor(() => h.launches.length === 2 && h.manager.get('pm').status === 'idle');
  expect(h.consumed()).toBe(0);
  expect(h.notices.some(x => x.includes('may have been sent'))).toBe(kind === 'uncertain');
  if (kind === 'known') h.retained();
  h.state.refuseSend = undefined;
  h.queue(); // Even a repeated offer cannot repeat an uncertain submission.
  h.ask('human');
  await waitFor(() => h.kinds().includes('human'));
  await h.idle();
  if (kind === 'known') await waitFor(() => h.kinds().includes('result'));
  expect(h.kinds()).toEqual(kind === 'known' ? ['human', 'result'] : ['human']);
}));

it.each(['stop', 'request stop', 'limit', 'remove', 'restart'] as const)('settles the waiting wake on %s', action => run(async h => {
  await wakeRetune(h);
  if (action === 'limit') h.state.limit = true;
  const change = action === 'stop' ? h.manager.stop('pm') : action === 'request stop' ? h.manager.stopRequest(h.original)
    : action === 'remove' ? h.manager.remove('pm') : action === 'restart' ? h.manager.restart('pm') : undefined;
  h.stopGate.resolve(true);
  await change;
  await waitFor(() => !h.queued().length && !h.manager.deliverySnapshot('pm').replacing);
  expect(h.kinds()).toEqual([]);
  expect(h.consumed()).toBe(0);
}));

it('sends first and second human messages in order with their attachments', () => run(async h => {
  await h.idle();
  await h.change();
  h.ask('FIRST', 'one.txt');
  await h.retune();
  h.ask('SECOND', 'two.txt');
  h.stopGate.resolve(true);
  await waitFor(() => h.kinds().length);
  expect(h.kinds()).toEqual(['first']);
  h.launches.at(-1).done();
  await waitFor(() => h.kinds().length === 2);
  await h.idle();
  expect(h.kinds()).toEqual(['first', 'second']);
  expect(h.sends.slice(1).map(send => send.input.userAttachments?.[0]?.name)).toEqual(['one.txt', 'two.txt']);
}));
