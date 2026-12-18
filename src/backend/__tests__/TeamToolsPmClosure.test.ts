import { afterEach, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { TeamTools, type DelegationCancellationEvent, type TeamToolsOptions, type TeamView } from '../TeamTools';
import { MessageBus } from '../../bus/MessageBus';
import { RunLedger } from '../../observability/RunLedger';
import type { PmStopReceipt } from '../../observability/PmTaskClosure';
import { TaskInputResolver } from '../TaskContract';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { TaskClaimRegistry } from '../TaskClaimRegistry';
import { TaskResumeRefs } from '../../host/TaskResumeRefs';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const flush = async () => { for (let n = 0; n < 16; n++) await Promise.resolve(); };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
const contract = (objective = 'Draft a report.') => ({ version: 1, objective, expected_deliverable: 'Return the report.',
  effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
  required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required' });

const editContract = {
  ...contract('Edit src.'),
  effects: { read_files: [], expected_file_effect: 'modify',
    write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] } },
  required_capabilities: { version: 1, capabilities: ['write'] },
};

async function harness(options: TeamToolsOptions = {}, viewOptions: Partial<TeamView> = {},
  { ledger = new RunLedger(), defaultStop }: { ledger?: RunLedger; defaultStop?: 'echo' | 'silent' } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'unode-p1-'));
  const file = path.join(dir, 'ledger.json');
  const bus = new MessageBus();
  const bodies: Array<{ handle: string; text: string }> = [];
  const assignments: string[] = []; const woke = vi.fn(() => true);
  const stopped: DelegationCancellationEvent[] = [];
  const stopStarted = deferred<void>();
  const stoppedHandles = new Set<string>();
  let receipt: PmStopReceipt | Promise<PmStopReceipt> = 'stopped';
  let beforeSave: (() => Promise<void>) | undefined;
  const persist = async () => { await beforeSave?.(); await writeFile(file, JSON.stringify(ledger.snapshot()), 'utf8'); };
  const resolver = new TaskInputResolver(new ContentAssetStore(), dir);
  const tools = new TeamTools('pm', {
    list: () => [{ id: 'pm', name: 'PM', role: 'pm', status: 'running' },
      { id: 'writer', name: 'Writer', role: 'custom', status: 'idle',
        capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'per-turn' } }],
    resolve: ref => ref === 'writer' ? { id: ref } : undefined,
    execution: (_agent, handle) => ({ state: stoppedHandles.has(handle) ? 'stopped' : 'running' }),
    preflightTaskScope: () => undefined,
    ...viewOptions,
  }, bus, {
    cwd: dir, evidenceEnabled: true, taskInputResolver: resolver,
    onDelegationDispatched: event => ledger.recordDelegationDispatched({ ...event, originCorrelationId: 'request' }),
    onDelegationEvidence: event => ledger.recordDelegationEvidence(event),
    onDelegationDisposition: event => ledger.recordDisposition(event),
    onDelegationCancelled: event => ledger.recordDelegationCancelled(event),
    onDelegationInterrupted: event => { ledger.recordDelegationInterrupted(event); },
    onResultReworkStarted: handle => ledger.beginResultRework('pm', handle),
    onAsyncResultRetained: result => {
      bodies.push(result); const identity = ledger.resultIdentity('pm', result.handle);
      if (identity) ledger.recordResultSettlement(identity, 'ready');
    },
    resultRevisionFor: handle => ledger.resultIdentity('pm', handle)?.ref.revision,
    inspectTaskStatus: handles => ledger.inspectTaskStatus('pm', handles),
    onAsyncResultReady: woke,
    cancelDelegatedWorker: event => {
      stoppedHandles.add(event.handle);
      if (defaultStop === 'echo') {
        bus.send(event.agentId, 'pm', 'system.error', {
          instruction: 'Cancelled', metadata: { cancelled: true },
        }, 'normal', event.handle);
      }
      return true;
    },
    pmTaskClosure: { ledger, persist, ...(defaultStop ? {} : { stop: async event => {
      const saved = new RunLedger(JSON.parse(await readFile(file, 'utf8')));
      expect(saved.pmTaskClosure('pm', event.handle)?.state).toBe('unconfirmed');
      stopped.push(event);
      stopStarted.resolve();
      return receipt;
    } }) },
    ...options,
  });
  bus.onType('task.assign', m => { assignments.push(m.correlationId!); });
  cleanups.push(async () => { tools.cancelPending(); bus.dispose(); await rm(dir, { recursive: true, force: true }); });
  const send = async (objective?: string) => {
    const out = await tools.run('dispatch_task', { agent: 'writer', instruction: objective ?? 'Draft a report.', contract: contract(objective) });
    const handle = out.match(/Handle: ([\w-]+)/)?.[1];
    if (!handle) throw new Error(out);
    return handle;
  };
  const complete = async (handle: string, text = 'The usable report.') => {
    bus.send('writer', 'pm', 'task.complete', { instruction: text }, 'normal', handle); await flush();
  };
  const target = (handle: string) => { const t = ledger.pmTaskTarget('pm', handle); if (!t) throw new Error('No PM target'); return t; };
  const row = (handle: string) => ledger.snapshot().flatMap(r => r.delegations).find(d => d.handle === handle)!;
  const restore = async () => {
    await persist();
    return new RunLedger(JSON.parse(await readFile(file, 'utf8')));
  };
  return { tools, ledger, bus, bodies, assignments, woke, stopped, stopStarted: stopStarted.promise,
    persist, restore, file, dir, resolver, send, complete, target, row,
    receipt: (value: typeof receipt) => { receipt = value; }, beforeSave: (value?: () => Promise<void>) => { beforeSave = value; } };
}

async function queueEdit(h: Awaited<ReturnType<typeof harness>>, agent = 'writer'): Promise<string> {
  const out = await h.tools.run('dispatch_task', { agent, instruction: editContract.objective, contract: editContract });
  expect(out).toContain('Queued contract');
  return out.match(/Handle: ([\w-]+)/)![1];
}

async function accessPreparation() {
  let granted = false;
  const refs = new TaskResumeRefs({ openDelegationOf: () => undefined, grantsFor: () => [], predecessor: () => undefined,
    currentRequestOf: () => 'request', needMet: () => granted });
  const h = await harness({ taskResume: refs, turnOrigin: () => ({ correlationId: 'request' }) }, {
    // The host reports the resolved file, even when the contract spells the path through an 8.3 name.
    contractInputAccess: (_agent, target) => granted
      ? { status: 'readable', physical: realpathSync.native(target) }
      : { status: 'grant-needed' },
  });
  const outside = path.join(path.dirname(h.dir), path.basename(h.dir) + '-external.txt');
  cleanups.push(() => rm(outside, { force: true }));
  await writeFile(outside, 'Input for the worker.', 'utf8');
  const out = await h.tools.run('dispatch_task', { agent: 'writer', instruction: 'Read the supplied input.', contract: {
    ...contract('Read the supplied input.'), inputs: [{ input_id: 'source', kind: 'workspacePath', path: outside, required: true,
      purpose: 'Read the supplied source.', freshness: 'dispatch-snapshot', provenance: { kind: 'user-turn', source_refs: [] } }],
    required_capabilities: { version: 1, capabilities: ['read'] },
  } });
  const handle = out.match(/wait-[a-f0-9]+/)![0];
  const grant = () => {
    granted = true;
    return refs.readyWakes().flatMap(wake => {
      const text = wake.open();
      wake.delivered();
      return text?.match(/rr-[a-f0-9]+/g) ?? [];
    });
  };
  return { ...h, refs, handle, grant };
}

async function expectEndedPlaceholder(h: Awaited<ReturnType<typeof harness>>, handle: string): Promise<RunLedger> {
  expect(await h.tools.run('inspect_task_status', { handles: [handle] })).toContain('state: cancelled');
  const restored = await h.restore();
  for (const ledger of [h.ledger, restored]) {
    expect(ledger.inspectTaskStatus('pm', [handle])[0]).toMatchObject({ lifecycle: 'cancelled', recordedState: 'cancelled' });
    expect(ledger.pmTaskTarget('pm', handle)).toBeUndefined();
    expect(ledger.unresolvedInterruptions()).toEqual([]);
    expect(ledger.resultIdentity('pm', handle)).toBeUndefined();
  }
  return restored;
}

async function expectUnstartedInterruption(
  h: Awaited<ReturnType<typeof harness>>,
  handle: string,
  reason: 'host-stopped' | 'host-restarted',
): Promise<void> {
  const rows = h.ledger.snapshot().flatMap(run => run.delegations).filter(row => row.handle === handle);
  expect(rows).toMatchObject([{ state: 'interrupted', agentId: 'writer', interruption: { reason, notStarted: true } }]);
  expect(rows[0].cancelledAt).toBeUndefined();
  expect(h.ledger.hasActiveDelegations()).toBe(false);
  expect(h.ledger.resultIdentity('pm', handle)).toBeUndefined();
  expect(h.ledger.unresolvedInterruptions().map(row => row.handle)).toContain(handle);
  const status = await h.tools.run('inspect_task_status', { handles: [handle] });
  expect(status).toContain(`state: interrupted before it started (${reason}`);
  expect(status).toContain('execution state: never started');
  expect(status).toContain('dispatch a replacement task with replaces_handle');
}

async function replaceInterrupted(h: Awaited<ReturnType<typeof harness>>, handle: string): Promise<void> {
  const objective = 'Redo the interrupted work.';
  const output = await h.tools.run('dispatch_task', {
    agent: 'writer', instruction: objective, contract: contract(objective),
    replaces_handle: handle, replacement_reason: 'The host stopped before the work started.',
  });
  expect(output).toContain(' to writer. Handle:');
  const replacement = output.match(/Handle: ([\w-]+)/)![1];
  expect(replacement).not.toBe(handle);
  expect(h.assignments.at(-1)).toBe(replacement);
  h.bus.send('writer', 'pm', 'task.admitted', { instruction: '' }, 'normal', replacement);
  expect(h.ledger.inspectTaskStatus('pm', [handle])[0].disposition).toMatchObject({
    value: 'superseded', replacementHandle: replacement,
  });
  expect(h.ledger.unresolvedInterruptions()).toEqual([]);
  expect(await h.tools.run('inspect_task_status', { handles: [handle] })).toContain('terminal disposition already recorded');
}

describe('P1: owning TeamTools → durable ledger → exact-task closure', () => {
  it.each(['echo', 'silent'] as const)('retires a confirmed default stop (%s) before redispatch or Stop', async defaultStop => {
    const h = await harness({}, {}, { defaultStop });
    const first = await h.send();
    expect(await h.tools.closePmTask(h.target(first))).toMatchObject({ state: 'confirmed', stop: 'stopped' });
    expect(h.row(first).state).toBe('cancelled');
    const status = await h.tools.run('inspect_task_status', { handles: [first] });
    expect(status).toContain('state: cancelled');
    expect(status).not.toContain('still running');
    expect(h.tools.coordinatorCloseoutState().hasLiveDelegationWork).toBe(false);
    const second = await h.tools.run('dispatch_task', { agent: 'writer', instruction: contract().objective, contract: contract() });
    expect(second).toContain('Dispatched contract');
    expect(second).not.toContain(`Similar task ${first}`);
    await h.complete(first, 'Reply sent after the definitive stop.');
    expect(h.bodies).toEqual([]);
    expect(h.tools.cancelPending()).toBe(1);
  });

  it('offers a result without a ledger row once while the accepted wake stays queued', async () => {
    const h = await harness({ onDelegationDispatched: undefined });
    const first = await h.send();
    await h.complete(first);
    expect(h.row(first)).toBeUndefined();
    expect(h.tools.isAsyncResultReady(first)).toBe(true);
    expect(h.woke.mock.calls.map(([result]) => result.handle)).toEqual([first]);
    const second = await h.send('Draft a separate note.');
    await h.complete(second);
    expect(h.woke.mock.calls.map(([result]) => result.handle)).toEqual([first, second]);
  });

  it('reoffers a recovered result after a stale queued wake and retries a declined local offer', async () => {
    const original = await harness();
    const handle = await original.send();
    await original.complete(handle);
    expect(original.row(handle).pmWakes?.[0].state).toBe('queued');
    const ledger = await original.restore();
    let queueAvailable = false;
    const offers: string[] = [];
    const recovered = await harness({
      recoveredAsyncResults: [{ handle, ref: 'writer', text: original.bodies[0].text, resultRevision: 1 }],
      onAsyncResultReady: result => {
        offers.push(result.handle);
        return queueAvailable || result.handle !== handle;
      },
    }, {}, { ledger });
    expect(offers).toEqual([]);
    const first = await recovered.send('First new task.');
    await recovered.complete(first);
    expect(offers).toEqual([handle, first]);
    expect(recovered.row(handle).pmWakes?.[0].state).toBe('pending');
    queueAvailable = true;
    const second = await recovered.send('Second new task.');
    await recovered.complete(second);
    expect(offers).toEqual([handle, first, handle, second]);
    expect(recovered.row(handle).pmWakes?.[0].state).toBe('queued');
    const third = await recovered.send('Third new task.');
    await recovered.complete(third);
    expect(offers).toEqual([handle, first, handle, second, third]);
  });

  it.each(['cancel_task', 'Stop'] as const)('ends a queued placeholder through %s across reload', async action => {
    const claims = new TaskClaimRegistry();
    claims.claim('existing', 'another', ['src'], 'Other edit.');
    const h = await harness({ claims });
    const handle = await queueEdit(h);
    expect(await h.tools.run('inspect_task_status', { handles: [handle] })).toContain('queued');
    if (action === 'cancel_task') {
      expect(await h.tools.run('cancel_task', { handle })).toContain(`Cancelled ${handle} before it started`);
    } else {
      expect(h.tools.cancelPending()).toBe(1);
    }
    expect(h.ledger.hasActiveDelegations()).toBe(false);
    claims.release('existing');
    await flush();
    expect(h.assignments).toEqual([]);
    expect(h.tools.cancelPending()).toBe(0);
    expect(await h.tools.run('cancel_task', { handle })).toContain('already cancelled before it started');
    expect((await expectEndedPlaceholder(h, handle)).hasActiveDelegations()).toBe(false);
  });

  it.each(['queue', 'inbox', 'direct inbox'] as const)('keeps host-stopped work replaceable from the %s across reload', async stage => {
    const claims = new TaskClaimRegistry();
    claims.claim('existing', 'another', ['src'], 'Other edit.');
    const h = await harness({ claims, waitForTaskAdmission: true }, {}, { defaultStop: 'echo' });
    const handle = stage === 'direct inbox' ? await h.send() : await queueEdit(h, stage === 'inbox' ? 'custom' : 'writer');
    if (stage === 'inbox') {
      const sent = deferred<void>();
      h.bus.onType('task.assign', message => { if (message.correlationId === handle) sent.resolve(); });
      claims.release('existing');
      await sent.promise;
    }
    expect(h.assignments).toEqual(stage === 'queue' ? [] : [handle]);
    expect(h.row(handle)?.pmPending).toBe(stage === 'direct inbox' ? undefined : 'queued');
    expect(h.ledger.resultIdentity('pm', handle)).toBeUndefined();
    expect(h.tools.interruptPending()).toBe(1);
    claims.release('existing');
    if (stage !== 'queue') h.bus.send('writer', 'pm', 'task.admitted', { instruction: '' }, 'normal', handle);
    await flush();
    expect(h.assignments).toEqual(stage === 'queue' ? [] : [handle]);
    expect(h.bodies).toEqual([]);
    expect(h.tools.cancelPending()).toBe(0);
    if (stage === 'queue') expect(await h.tools.run('cancel_task', { handle })).toContain('Replace it with replaces_handle');
    await expectUnstartedInterruption(h, handle, 'host-stopped');
    const restored = await h.restore();
    expect(restored.reconcileRestoredActiveDelegations()).toEqual([]);
    const recovered = await harness({ waitForTaskAdmission: true }, {}, { ledger: restored });
    await expectUnstartedInterruption(recovered, handle, 'host-stopped');
    await replaceInterrupted(h, handle);
    await replaceInterrupted(recovered, handle);
  });

  it('promotes an admitted queue entry in its original run and keeps the dispatch after reload', async () => {
    const claims = new TaskClaimRegistry();
    claims.claim('existing', 'another', ['src'], 'Other edit.');
    const h = await harness({ claims });
    const handle = await queueEdit(h);
    const pending = h.ledger.snapshot();
    claims.release('existing');
    await vi.waitFor(() => expect(h.assignments).toEqual([handle]));
    expect(h.row(handle)).toMatchObject({ state: 'active', agentId: 'writer' });
    expect(h.row(handle).pmPending).toBeUndefined();
    expect(h.ledger.snapshot().map(run => run.id)).toEqual([pending[0].id]);
    const restored = new RunLedger(new RunLedger(pending).snapshotForPersistence(h.ledger.snapshot()));
    expect(restored.resultIdentity('pm', handle)?.ref.revision).toBe(1);
    await h.complete(handle);
    expect((await h.restore()).inspectTaskStatus('pm', [handle])[0].recordedState).toBe('settled');
  });

  it('ends the placeholder when a cleared queue cannot dispatch its selected worker', async () => {
    const claims = new TaskClaimRegistry();
    claims.claim('existing', 'another', ['src'], 'Other edit.');
    const h = await harness({ claims, waitForTaskAdmission: true });
    const handle = await queueEdit(h);
    h.bus.onType('task.assign', message => {
      h.bus.send(message.to, 'pm', 'system.error', {
        instruction: 'Worker start was refused.', metadata: { startRefused: true },
      }, 'normal', message.correlationId);
    });
    claims.release('existing');
    await vi.waitFor(() => expect(h.row(handle).state).toBe('cancelled'));
    await expectEndedPlaceholder(h, handle);
  });

  it.each(['cancel_task', 'request Stop', 'coordinator removal'] as const)(
    'ends an access preparation through %s without dispatching it after a grant', async action => {
      const h = await accessPreparation();
      expect(await h.tools.run('inspect_task_status', { handles: [h.handle] })).toContain('waiting for access (no worker started)');
      if (action === 'cancel_task') {
        expect(await h.tools.run('cancel_task', { handle: h.handle })).toContain(`Abandoned task "${h.handle}"`);
      } else {
        expect(h.refs.endCoordinator('pm', action === 'request Stop' ? 'stopped' : 'coordinator-gone')).toEqual(['request']);
      }
      expect(h.grant()).toEqual([]);
      expect(h.assignments).toEqual([]);
      await expectEndedPlaceholder(h, h.handle);
    },
  );

  it('links a spent access preparation to the admitted handle and persists both rows', async () => {
    const h = await accessPreparation();
    const [resume] = h.grant();
    expect(resume).toBeDefined();
    const output = await h.tools.run('dispatch_task', { agent: 'writer', resume_ref: resume });
    expect(output).toContain(`The task "${h.handle}" that waited for access is resumed by this task`);
    const [replacement] = h.assignments;
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(h.handle);
    const restored = await expectEndedPlaceholder(h, h.handle);
    expect(restored.snapshot()).toHaveLength(1);
    expect(restored.inspectTaskStatus('pm', [h.handle, replacement])).toMatchObject([
      { handle: h.handle, disposition: { value: 'superseded', replacementHandle: replacement } },
      { handle: replacement, recordedState: 'active' },
    ]);
  });

  it('reconciles orphaned queued and access placeholders as replaceable interruptions after reload', async () => {
    const claims = new TaskClaimRegistry();
    claims.claim('existing', 'another', ['src'], 'Other edit.');
    const queue = await harness({ claims });
    const queued = await queueEdit(queue);
    const access = await accessPreparation();
    for (const [owner, handle] of [[queue, queued], [access, access.handle]] as const) {
      expect(owner.row(handle).state).toBe('active');
      const restored = await owner.restore();
      expect(restored.reconcileRestoredActiveDelegations()).toMatchObject([{ handle, reason: 'host-restarted' }]);
      const ledger = new RunLedger(restored.snapshot());
      expect(ledger.reconcileRestoredActiveDelegations()).toEqual([]);
      const recovered = await harness({}, {}, { ledger });
      await expectUnstartedInterruption(recovered, handle, 'host-restarted');
      await replaceInterrupted(recovered, handle);
    }
  });

  it.each(['queued', 'starting'] as const)('withdraws %s work before it is dispatched and releases any attempt grants', async stage => {
    const claims = new TaskClaimRegistry();
    claims.claim('existing', 'another', ['src'], 'Other edit.');
    const h = await harness({ claims }); const gate = deferred<void>();
    const begin = h.resolver.beginAttempt.bind(h.resolver); const cards: string[] = [];
    if (stage === 'starting') vi.spyOn(h.resolver, 'beginAttempt').mockImplementation(async (...args) => {
      await gate.promise; const result = await begin(...args); if (result.card) cards.push(result.card.attemptId); return result;
    });
    const out = await h.tools.run('dispatch_task', { agent: 'writer', instruction: 'Edit src.', contract: {
      ...contract('Edit src.'), effects: { read_files: [], expected_file_effect: 'modify',
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] } },
      required_capabilities: { version: 1, capabilities: ['write'] },
    } });
    const handle = out.match(/Handle: ([\w-]+)/)?.[1]; if (!handle) throw new Error(out);
    if (stage === 'starting') { claims.release('existing'); await flush(); }
    expect(await h.tools.closePmTask(h.target(handle))).toMatchObject({ state: 'confirmed', stop: 'not-started' });
    gate.resolve(); claims.release('existing'); await flush();
    expect(h.assignments).toEqual([]); expect(h.stopped).toEqual([]); expect(claims.activeClaims()).toEqual([]);
    for (const id of cards) expect(h.resolver.isAttemptLive(id, 'writer')).toBe(false);
    expect(h.tools.coordinatorCloseoutState().hasLiveDelegationWork).toBe(false);
    await expectEndedPlaceholder(h, handle);
  });

  it('withdraws an access preparation through TaskResumeRefs so a later grant cannot send it', async () => {
    let granted = false;
    const refs = new TaskResumeRefs({ openDelegationOf: () => undefined, grantsFor: () => [], predecessor: () => undefined,
      currentRequestOf: () => 'request', needMet: () => granted });
    const h = await harness({ taskResume: refs, turnOrigin: () => ({ correlationId: 'request' }) }, {
      contractInputAccess: (_agent, target) => granted ? { status: 'readable', physical: target } : { status: 'grant-needed' },
    });
    const outside = path.join(os.tmpdir(), 'unode-p1-external-input.txt');
    const out = await h.tools.run('dispatch_task', { agent: 'writer', instruction: 'Read the supplied input.', contract: {
      ...contract(), inputs: [{ input_id: 'source', kind: 'workspacePath', path: outside, required: true,
        purpose: 'Read the supplied source.', freshness: 'current', provenance: { kind: 'user-turn', source_refs: [] } }],
      required_capabilities: { version: 1, capabilities: ['read'] },
    } });
    const handle = out.match(/handle ["']?([^\s"']+)/i)?.[1] ?? out.match(/task "([^"]+)"/)?.[1];
    if (!handle) throw new Error(out);
    expect(await h.tools.closePmTask(h.target(handle))).toMatchObject({ state: 'confirmed', stop: 'not-started' });
    granted = true;
    expect(refs.issueAtGrant('pm', 'request').refs).toEqual([]);
    expect(refs.waitingInThread('pm', 'request')).toBe(false);
    expect(h.assignments).toEqual([]); expect(h.stopped).toEqual([]);
    await expectEndedPlaceholder(h, handle);
  });

  it('closing an unconfirmed follow-up through the owner keeps its stop unverified and retains a later result', async () => {
    const h = await harness(); const handle = await h.send(); h.receipt('unconfirmed');
    const target = h.target(handle); const first = await h.tools.closePmTask(target);
    const closed = await h.tools.closePmTask(target, 'close-follow-up');
    expect(closed).toMatchObject({ actionId: first!.actionId, state: 'confirmed', kind: 'close-follow-up', stop: 'unconfirmed' });
    expect(h.stopped).toHaveLength(1);
    await h.complete(handle, 'Late output remains available.');
    expect(h.bodies[0].text).toContain('Late output remains available.'); expect(h.woke).not.toHaveBeenCalled();
    expect(h.ledger.resultCloseoutBlockers('pm')).toEqual([]);
  });

  it('settles the selected wait without storing the cancellation text as a worker result', async () => {
    const h = await harness(); const handle = await h.send();
    const waiting = h.tools.run('await_tasks', { handles: [handle] });
    h.receipt('unconfirmed');
    expect(await h.tools.closePmTask(h.target(handle))).toMatchObject({ state: 'unconfirmed' });
    expect(await waiting).toContain('user closed'); expect(h.bodies).toEqual([]);
    expect(h.row(handle).state).toBe('active');
    await h.complete(handle, 'Actual late worker result.');
    expect(h.bodies[0].text).toContain('Actual late worker result.');
    expect(h.ledger.pmTaskClosure('pm', handle)?.state).toBe('confirmed');
    expect(h.woke).not.toHaveBeenCalled();
  });

  it('persists intent before stop, shares repeated clicks, keeps another task and retains late output', async () => {
    const h = await harness(); const first = await h.send(); const second = await h.send('Make a second report.');
    const stop = deferred<PmStopReceipt>(); h.receipt(stop.promise);
    const target = h.target(first); const closing = h.tools.closePmTask(target);
    expect(h.tools.closePmTask(target)).toBe(closing);
    stop.resolve('unconfirmed'); expect(await closing).toMatchObject({ by: 'user', state: 'unconfirmed', stop: 'unconfirmed' });
    expect(h.stopped.map(e => e.handle)).toEqual([first]);
    expect(h.resolver.isAttemptLive(h.row(first).attemptId!, 'writer')).toBe(true);
    expect(h.resolver.isAttemptLive(h.row(second).attemptId!, 'writer')).toBe(true);
    await h.complete(first, 'Keep this late report.'); await h.complete(second, 'Second report.');
    expect(h.resolver.isAttemptLive(h.row(first).attemptId!, 'writer')).toBe(false);
    expect(h.bodies.find(b => b.handle === first)?.text).toContain('Keep this late report.');
    expect(h.woke.mock.calls.map(([result]) => result.handle)).toEqual([second]);
    expect(h.tools.isAsyncResultReady(first)).toBe(false); expect(h.tools.isAsyncResultReady(second)).toBe(true);
    expect(h.ledger.resultCloseoutBlockers('pm').map(r => r.handle)).toEqual([second]);
    expect(h.row(first).evidence?.completionState).toBe('complete');
    expect(h.row(first).pmClosures?.at(-1)?.stop).toBe('settled');
    expect(h.row(first).pmClosures?.at(-1)?.stopReceipt?.outcome).toBe('unconfirmed');
    expect(h.row(second).pmClosures).toBeUndefined();
  });

  it('retries a failed intent save before stopping the worker exactly once', async () => {
    const h = await harness(); const handle = await h.send(); const target = h.target(handle);
    h.beforeSave(async () => { throw new Error('intent save failed'); });
    await expect(h.tools.closePmTask(target)).rejects.toThrow('intent save failed');
    expect(h.stopped).toHaveLength(0);
    h.beforeSave();
    expect(await h.tools.closePmTask(target)).toMatchObject({ state: 'confirmed', stop: 'stopped' });
    expect(h.stopped.map(event => event.handle)).toEqual([handle]);
    expect(h.row(handle).state).toBe('cancelled');
  });

  it('keeps a still-running attempt’s file claims until real settlement after an unconfirmed stop', async () => {
    const claims = new TaskClaimRegistry(); const h = await harness({ claims });
    const out = await h.tools.run('dispatch_task', { agent: 'writer', instruction: 'Edit src.', contract: {
      ...contract('Edit src.'), effects: { read_files: [], expected_file_effect: 'modify',
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] } },
      required_capabilities: { version: 1, capabilities: ['write'] },
    } });
    const handle = out.match(/Handle: ([\w-]+)/)?.[1]; if (!handle) throw new Error(out);
    const target = h.target(handle); const attempt = h.row(handle).attemptId!;
    h.receipt('unconfirmed'); await h.tools.closePmTask(target); await h.tools.closePmTask(target, 'close-follow-up');
    expect(h.row(handle).state).toBe('active');
    expect(claims.activeClaims()).toHaveLength(1);
    expect(h.resolver.isAttemptLive(attempt, 'writer')).toBe(true);
    await h.complete(handle);
    expect(h.bodies.map(body => body.handle)).toEqual([handle]);
    expect(claims.activeClaims()).toEqual([]);
    expect(h.resolver.isAttemptLive(attempt, 'writer')).toBe(false);
  });

  it('uses a live binding to close a result that settles between render and click without stopping later work', async () => {
    const h = await harness(); const handle = await h.send(); const target = h.target(handle);
    await h.complete(handle); h.woke.mockClear();
    expect(await h.tools.closePmTask(target)).toMatchObject({ state: 'confirmed', stop: 'settled' });
    expect(h.stopped).toHaveLength(0); expect(h.bodies[0].text).toContain('usable report');
    expect(h.tools.coordinatorCloseoutState().settledButUndisposed).toBe(0);
    const restored = new RunLedger(h.ledger.snapshot());
    expect(restored.resultCloseoutBlockers('pm')).toEqual([]);
    expect(restored.inspectTaskStatus('pm', [handle])[0]).toMatchObject({ pmClosure: { by: 'user', followUpClosed: true } });
  });

  it('settlement while an async stop is outstanding wins over a failed stop and never requeues its wake', async () => {
    const h = await harness(); const handle = await h.send(); const stop = deferred<PmStopReceipt>(); h.receipt(stop.promise);
    const action = h.tools.closePmTask(h.target(handle));
    await h.stopStarted;
    await h.complete(handle); stop.resolve('failed');
    expect(await action).toMatchObject({ state: 'confirmed', stop: 'settled' });
    expect(h.woke).not.toHaveBeenCalled(); expect(h.row(handle).pmWakes?.[0].state).toBe('consumed');
  });

  it('reload during stop keeps the exact attempt unconfirmed; Close follow-up consumes only its held wake', async () => {
    const h = await harness(); const handle = await h.send(); const other = await h.send('Other work.');
    h.receipt('unconfirmed');
    expect(await h.tools.closePmTask(h.target(handle))).toMatchObject({ state: 'unconfirmed', stop: 'unconfirmed' });
    h.ledger.registerPmTaskWake('pm', handle, 'combined:result'); h.ledger.registerPmTaskWake('pm', other, 'combined:result');
    await h.persist();
    const restored = new RunLedger(JSON.parse(await readFile(h.file, 'utf8')));
    const c = restored.pmTaskClosure('pm', handle)!;
    expect(restored.requestPmTaskClosure(c.target, 'close-follow-up')).toMatchObject({ kind: 'close-follow-up', state: 'confirmed', stop: 'unconfirmed' });
    expect(restored.snapshot().flatMap(r => r.delegations).find(d => d.handle === handle)?.pmWakes?.[0].state).toBe('consumed');
    expect(restored.claimPmTaskWake('pm', handle, 'combined:result')).toBe(false);
    expect(restored.claimPmTaskWake('pm', other, 'combined:result')).toBe(true);
    expect(restored.pmTaskClosure('pm', handle)?.stop).toBe('unconfirmed');
    expect(restored.pmTaskFollowUpBlocked('pm', handle)).toBe(true);
    const reloaded = new RunLedger(restored.snapshot());
    expect(reloaded.pmTaskClosure('pm', handle)?.followUpClosed).toBe(true);
    expect(reloaded.claimPmTaskWake('pm', other, 'combined:result')).toBe(false);
  });

  it('reconciles a persisted requested action to unconfirmed, unless a definitive receipt is durable', async () => {
    const h = await harness(); const handle = await h.send(); const t = h.target(handle);
    h.ledger.requestPmTaskClosure(t); await h.persist();
    const restored = new RunLedger(JSON.parse(await readFile(h.file, 'utf8')));
    expect(restored.pmTaskClosure('pm', handle)).toMatchObject({ state: 'unconfirmed', followUpClosed: false });
    const records = h.ledger.snapshot();
    records[0].delegations[0].pmClosures![0].stopReceipt = { outcome: 'stopped', recordedAt: new Date().toISOString() };
    expect(new RunLedger(records).pmTaskClosure('pm', handle)).toMatchObject({ state: 'confirmed', stop: 'stopped' });
  });

  it('definitive failure releases the same held wake once, including after reload', async () => {
    const h = await harness(); const handle = await h.send();
    // A host task-message wake can already be queued while its attempt is running.
    const id = 'task-message:worker-question';
    h.ledger.registerPmTaskWake('pm', handle, id); expect(h.ledger.claimPmTaskWake('pm', handle, id)).toBe(true);
    const beforeClosure = h.ledger.snapshot();
    const stop = deferred<PmStopReceipt>(); h.receipt(stop.promise);
    const action = h.tools.closePmTask(h.target(handle));
    await h.stopStarted;
    expect(h.ledger.claimPmTaskWake('pm', handle, id)).toBe(false);
    stop.resolve('failed'); expect(await action).toMatchObject({ state: 'failed' });
    expect(h.row(handle).pmWakes?.find(w => w.id === id)?.state).toBe('pending');
    const staleWriter = new RunLedger(beforeClosure);
    const restored = new RunLedger(staleWriter.snapshotForPersistence(h.ledger.snapshot()));
    expect(restored.claimPmTaskWake('pm', handle, id)).toBe(true);
    expect(restored.claimPmTaskWake('pm', handle, id)).toBe(false);
    expect(new RunLedger(restored.snapshot()).claimPmTaskWake('pm', handle, id)).toBe(false);
  });

  it('a failed owning stop keeps the task deliverable, without cancelling another attempt', async () => {
    const h = await harness(); const handle = await h.send(); h.receipt('failed');
    expect(await h.tools.closePmTask(h.target(handle))).toMatchObject({ state: 'failed', followUpClosed: false });
    await h.complete(handle); expect(h.tools.isAsyncResultReady(handle)).toBe(true);
    expect(h.woke).toHaveBeenCalledTimes(1);
  });

  it('rejects a changed result revision and a new attempt under the same handle', async () => {
    const h = await harness(); const handle = await h.send(); const live = h.target(handle);
    await h.complete(handle); const settled = h.target(handle);
    h.ledger.beginResultRework('pm', handle);
    const newer = h.ledger.resultIdentity('pm', handle)!; h.ledger.recordResultSettlement(newer, 'ready');
    expect(await h.tools.closePmTask(settled)).toBeUndefined(); expect(await h.tools.closePmTask(live)).toBeUndefined();
    expect(h.ledger.pmTaskFollowUpBlocked('pm', handle)).toBe(false); expect(h.stopped).toHaveLength(0);
    expect(h.row(handle).pmClosures).toBeUndefined();
  });

  it('immutable legacy closeout checks the fingerprint and keeps ambiguous execution unverified', async () => {
    const h = await harness(); const handle = await h.send(); await h.complete(handle);
    const records = h.ledger.snapshot(); const d = records[0].delegations[0];
    delete d.resultHistory; delete d.currentResultRevision; delete d.resultReservation; delete d.attemptId;
    const ledger = new RunLedger(records); const target = ledger.pmTaskTarget('pm', handle)!;
    expect(target.binding).toBe('legacy');
    const altered = structuredClone(records); altered[0].delegations[0].settledAt = '2026-11-29T12:00:00Z';
    expect(new RunLedger(altered).requestPmTaskClosure(target)).toBeUndefined();
    const closure = ledger.requestPmTaskClosure(target)!;
    expect(ledger.settlePmTaskClosure(target, closure.actionId, 'settled')).toMatchObject({ followUpClosed: true });
    const ambiguous = structuredClone(records); ambiguous[0].delegations[0].state = 'active';
    const unknown = new RunLedger(ambiguous); const t = unknown.pmTaskTarget('pm', handle)!;
    const c = unknown.requestPmTaskClosure(t)!; unknown.settlePmTaskClosure(t, c.actionId, 'unconfirmed');
    expect(unknown.requestPmTaskClosure(t, 'close-follow-up')).toMatchObject({ stop: 'unconfirmed', followUpClosed: true });
  });

  it('an in-flight PM cannot recreate rework, continuation or a replacement after the user closes it', async () => {
    const h = await harness(); const handle = await h.send(); await h.complete(handle);
    await h.tools.closePmTask(h.target(handle));
    const rework = vi.fn(); h.bus.onType('agent.message', rework);
    expect(await h.tools.run('record_task_disposition', { handle, disposition: 'needs-rework', reason: 'Try again.' })).toContain('user closed');
    expect(await h.tools.run('continue_task', { handle })).toContain('user closed');
    expect(await h.tools.run('dispatch_task', { agent: 'writer', instruction: 'Redo.', contract: contract(),
      replaces_handle: handle, replacement_reason: 'Redo.' })).toContain('user closed');
    expect(h.assignments).toHaveLength(1); expect(rework).not.toHaveBeenCalled();
    expect(h.row(handle).dispositions).toEqual([]);
    expect(h.ledger.recordReviewContinuation('pm', { handle, revision: 1 }, 'scheduled')).toBe(false);
  });

  it('a stale shared snapshot cannot reopen a confirmed closure or its consumed wake', async () => {
    const h = await harness(); const handle = await h.send(); await h.complete(handle);
    const before = h.ledger.snapshot();
    await h.tools.closePmTask(h.target(handle));
    const merged = h.ledger.snapshotForPersistence(before);
    const reloaded = new RunLedger(merged);
    expect(reloaded.pmTaskClosure('pm', handle)?.followUpClosed).toBe(true);
    expect(reloaded.claimPmTaskWake('pm', handle, `result:${handle}#1`)).toBe(false);
    expect(reloaded.resultCloseoutBlockers('pm')).toEqual([]);
  });

  it('has no target for an unknown handle, another coordinator or a live other-window owner', async () => {
    const h = await harness(); const handle = await h.send();
    expect(h.ledger.pmTaskTarget('pm', 'workflow-only-handle')).toBeUndefined();
    expect(h.ledger.pmTaskTarget('another-pm', handle)).toBeUndefined();
    const records = h.ledger.snapshot(); records[0].delegations[0].owner = {
      hostInstanceId: 'other-window', epoch: 'other-lifetime', heartbeatAt: new Date().toISOString(),
    };
    const foreign = new RunLedger(records, { host: { hostInstanceId: 'this-window', epoch: 'this-lifetime' } });
    expect(foreign.pmTaskTarget('pm', handle)).toBeUndefined();
    expect(await h.tools.closePmTask({ ...h.target(handle), coordinatorId: 'another-pm' })).toBeUndefined();
    expect(h.stopped).toEqual([]);
  });

  it('is absent from specs and cannot be called through the model dispatcher', async () => {
    const h = await harness(); expect(h.tools.specs().some(s => s.name === 'closePmTask')).toBe(false);
    expect(await h.tools.run('closePmTask', {})).toContain('unknown team tool');
  });
});
