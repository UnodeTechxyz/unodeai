import { expect, it, vi } from 'vitest';
import { CLAUDE_RESUME_FAILURE } from '../../backend/AgentBackend';
import { MessageBus } from '../../bus/MessageBus';
import { RunLedger } from '../../observability/RunLedger';
import { NativeCommandReissue } from '../../backend/NativeCommandReissue';
import { compileTaskContract } from '../../backend/TaskContract';
import type { RequestLimitsPort, SessionManagerDeps } from '../SessionManager';
import { deferred, fixture, marker, reviewRef, scheduledReview, type Harness } from './deliveryOrdersFixture';

const stopWait = 30_000;
const retuneFailure = CLAUDE_RESUME_FAILURE + ' request was not sent.';
type Step = readonly [description: string, action: () => unknown];

async function checkMessageOrder(body: (h: Harness) => Promise<void>, kind?: Parameters<typeof fixture>[0],
  deps?: Partial<SessionManagerDeps>) {
  vi.useFakeTimers();
  const h = fixture(kind, deps);
  try {
    await body(h);
  } finally {
    h.manager.dispose();
    h.bus.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

it.each(['pm', 'dev'] as const)('admits personal messages in order ahead of five waiting notes on %s', to =>
  checkMessageOrder(async h => {
    await h.start(to);
    h.input('running', to);
    const sender = to === 'pm' ? 'dev' : 'pm';
    const notes = ['one', 'two', 'three', 'four', 'five'];
    for (const note of notes) h.input(note, to, sender);
    h.input('person-one', to);
    h.input('person-two', to);
    expect(h.sends[to].map(packet => packet.items)).toEqual([['running']]);
    for (let i = 0; i < 3; i++) {
      h.process(to).done();
      await h.drain();
    }
    const personal = [['running'], ['person-one'], ['person-two']];
    if (to === 'pm') {
      expect(h.sends.pm.map(packet => packet.items)).toEqual([...personal, notes]);
      h.process().done();
      await h.drain();
      const replies = h.bus.query({ from: 'pm', to: 'dev', type: 'task.complete' });
      for (const id of notes) {
        expect(replies.filter(reply => reply.correlationId === id).map(reply => reply.payload.instruction)).toEqual(['Done.']);
        expect(h.manager['deliveries'].outcome('pm', h.offered.get(id)!.id)).toBe('delivered');
      }
    } else {
      for (let i = 1; i < notes.length; i++) {
        h.process(to).done();
        await h.drain();
      }
      expect(h.sends[to].map(packet => packet.items)).toEqual([...personal, ...notes.map(note => [note])]);
    }
  }));

it.each(['before turn end', 'after turn end'] as const)(
  'reissues an approved PM command alone and replies to all three senders with approval %s', approval =>
    checkMessageOrder(async h => {
      await h.start();
      h.input('running');
      const requestId = h.manager.currentRequestId('pm')!;
      const sendNote = (sender: string) => {
        h.manager['correlationRequests'].set(sender, requestId);
        h.bus.send(sender, 'pm', 'agent.message', { message: marker(sender) }, 'normal', sender);
      };
      sendNote('member-a');
      sendNote('member-b');
      const backend = h.process();
      backend.done();
      await h.drain();
      expect(backend.packets[1]?.items).toEqual(['member-a', 'member-b']);

      let live = true;
      const request = backend.packets[1]!.input!.nativeCommandRequest!;
      const claim = (await NativeCommandReissue.capture({ owner: backend, turn: {}, itemId: 'command',
        command: 'echo fixture', shell: 'bash', cwd: process.cwd(), authority: () => 'fixture',
        live: () => live, request }, Date.now() + 60_000))!;
      expect(claim).toBeDefined();
      const paused = vi.fn();
      expect(h.manager.trackNativeCommandApproval('pm', claim, paused)).toBe(true);
      if (approval === 'after turn end') h.input('intervening-person');
      sendNote('member-c');
      if (approval === 'before turn end') expect(h.manager.answerNativeCommandApproval(claim, true)).toBe(true);
      live = false;
      backend.done();
      await h.drain();
      expect(paused).toHaveBeenCalledOnce();

      const reissueIndex = approval === 'after turn end' ? 3 : 2;
      if (approval === 'after turn end') {
        expect(backend.packets[2]?.items).toEqual(['intervening-person']);
        expect(h.manager.answerNativeCommandApproval(claim, true)).toBe(false);
        backend.done();
        await h.drain();
      }
      const reissue = backend.packets[reissueIndex];
      expect(reissue?.input?.nativeCommandReissue).toBe(claim);
      expect(reissue?.text).toContain('Reissue the exact native shell command');
      expect(reissue?.text).not.toContain('Message from member-a:');
      expect(reissue?.items).toEqual([]);
      expect(backend.packets).toHaveLength(reissueIndex + 1);

      backend.done();
      await h.drain();
      expect(backend.packets[reissueIndex + 1]?.items).toEqual(['member-c']);
      expect(backend.packets[reissueIndex + 1]?.text).toContain(`Message from member-c: ${marker('member-c')}`);
      backend.done();
      await h.drain();
      expect(backend.packets).toHaveLength(reissueIndex + 2);
      for (const sender of ['member-a', 'member-b', 'member-c']) {
        const replies = h.bus.query({ from: 'pm', to: sender }).filter(reply =>
          reply.correlationId === sender && (reply.type === 'task.complete' || reply.type === 'task.partial' || reply.type === 'system.error'));
        expect(replies.map(reply => [reply.type, reply.payload.instruction])).toEqual([['task.complete', 'Done.']]);
      }
    }, 'claude'));

it('keeps the original Restart outcome for five waiting ordinary PM notes', () =>
  checkMessageOrder(async h => {
    await h.start();
    h.input('running');
    const notes = ['one', 'two', 'three', 'four', 'five'];
    for (const note of notes) h.input(note, 'pm', 'dev');
    expect(h.manager.deliverySnapshot('pm').queuedIds).toHaveLength(5);
    await h.manager.restart('pm');
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running']]);
    expect(h.manager.deliverySnapshot('pm').queuedIds).toEqual([]);
    for (const id of notes) {
      expect(h.manager['deliveries'].outcome('pm', h.offered.get(id)!.id)).toBe('cancelled');
      expect(h.bus.query({ from: 'pm', to: 'dev' }).some(reply => reply.correlationId === id)).toBe(false);
    }
  }));

it('groups A, B, A by request and keeps ordinary notes through a waiting request stop', () =>
  checkMessageOrder(async h => {
    await h.start();
    h.input('running');
    const requests = h.manager['correlationRequests'];
    requests.set('a-one', 'request-A');
    requests.set('b-one', 'request-B');
    requests.set('a-two', 'request-A');
    for (const note of ['a-one', 'b-one', 'a-two']) h.input(note, 'pm', 'dev');
    expect(h.manager.stopRequest('request-A')).toBe(0);
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => [packet.items, packet.request]).slice(1)).toEqual([[['a-one', 'a-two'], 'request-A']]);
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => [packet.items, packet.request]).slice(1))
      .toEqual([[['a-one', 'a-two'], 'request-A'], [['b-one'], 'request-B']]);
  }));

it('starts a stopped PM on an ordinary teammate note', () =>
  checkMessageOrder(async h => {
    h.input('note', 'pm', 'dev');
    await h.drain();
    expect(h.launches.pm).toHaveLength(1);
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['note']]);
  }));

it('leaves a carried note in its old place when a person arrives during replacement', () =>
  checkMessageOrder(async h => {
    await h.start();
    h.manager.publishEditedConfig('pm', { ...h.manager.get('pm')!.config, model: 'm2' });
    await h.manager.configEdited('pm', { backendKindChanged: false, executionChanged: true, modelOnly: true });
    const stopping = deferred<boolean>();
    h.process().stopGate = stopping.promise;
    h.input('carried', 'pm', 'dev');
    expect(h.manager.deliverySnapshot('pm').replacing).toBe(true);
    h.input('waiting', 'pm', 'dev');
    h.input('person');
    stopping.resolve(true);
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['person']]);
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['person'], ['carried', 'waiting']]);
  }, 'claude'));

it('sends an oversized head alone and batches the remainder', () =>
  checkMessageOrder(async h => {
    await h.start();
    Object.defineProperty(h.process(), 'contextControl', { value: {
      projectNextTurn: (text: string) => ({ tokens: text.includes(marker('oversized')) ? 101 : 1, window: 100, basis: 'host-estimated' }),
    } });
    h.input('running');
    for (const note of ['oversized', 'small-one', 'small-two']) h.input(note, 'pm', 'dev');
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['oversized']]);
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['oversized'], ['small-one', 'small-two']]);
  }));

it('does not replay a packet after importing the same chat history in a new host', () =>
  checkMessageOrder(async h => {
    await h.start();
    h.input('running');
    for (const note of ['one', 'two', 'three']) h.input(note, 'pm', 'dev');
    h.process().holdReceipts = true;
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['one', 'two', 'three']]);
    const restarted = fixture();
    try {
      restarted.bus.importMessages(h.bus.query());
      await restarted.start();
      await restarted.drain();
      expect(restarted.sends.pm).toEqual([]);
    } finally {
      restarted.manager.dispose();
      restarted.bus.dispose();
    }
  }));

it('settles each handed-over note once when Stop overtakes its receipt', () =>
  checkMessageOrder(async h => {
    await h.start();
    h.input('running');
    const notes = ['one', 'two', 'three'];
    for (const note of notes) h.input(note, 'pm', 'dev');
    const backend = h.process();
    backend.holdReceipts = true;
    backend.done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], notes]);
    h.manager.interrupt('pm');
    backend.receipt();
    await h.drain();
    for (const note of notes) {
      expect(h.manager['deliveries'].outcome('pm', h.offered.get(note)!.id)).toBe('uncertain');
      expect(h.bus.query({ from: 'pm', to: 'dev', type: 'system.error' })
        .filter(reply => reply.correlationId === note)).toHaveLength(1);
    }
    await h.start();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], notes]);
  }));

it('keeps the admitted turn through context preparation and leaves later arrivals for the next turn', async () => {
  let gathering: ReturnType<typeof deferred<string>> | undefined;
  await checkMessageOrder(async h => {
    await h.start();
    h.input('running');
    await h.drain();
    h.input('one', 'pm', 'dev');
    h.input('two', 'pm', 'dev');
    gathering = deferred<string>();
    h.process().done();
    await h.drain();
    h.input('person');
    h.input('late', 'pm', 'dev');
    expect(h.manager.get('pm')?.status).toBe('running');
    expect(h.sends.pm).toHaveLength(1);
    gathering.resolve('');
    gathering = undefined;
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['one', 'two']]);
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['one', 'two'], ['person']]);
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['one', 'two'], ['person'], ['late']]);
  }, undefined, { getWorkspaceContext: () => gathering?.promise ?? '' });
});

it('keeps a task question with its own exchange when it rides with an ordinary note', () =>
  checkMessageOrder(async h => {
    await h.start();
    await h.start('dev');
    h.input('running');
    const contract = compileTaskContract({ version: 1, objective: 'Format the draft', inputs: [],
      effects: { read_files: [], expected_file_effect: 'none' }, required_capabilities: { version: 1, capabilities: ['read'] },
      execution_strategy: 'delegate-required' }, 'pm').contract!;
    const taskAttempt = { attemptId: 'attempt-note', contractId: contract.contractId, agentId: 'dev', contract, grants: [],
      baselineWorkspaceAuthority: 'independent-agent-authority' as const };
    h.bind('draft');
    h.bus.send('pm', 'dev', 'task.assign', { instruction: 'Format it.', taskAttempt }, 'normal', 'draft');
    h.bus.send('dev', 'pm', 'agent.message', { message: marker('question'), metadata: { taskMessage: {
      attemptId: taskAttempt.attemptId, handle: 'draft', kind: 'question', eventId: 'task-note' } } }, 'normal', 'draft');
    h.input('note', 'pm', 'dev');
    h.process().done();
    await h.drain();
    expect(h.sends.pm.map(packet => packet.items)).toEqual([['running'], ['question', 'note']]);
    h.process().done();
    await h.drain();
    const exchange = h.manager.taskExchangeFacts('draft')!.owed[0].exchangeId;
    expect(h.manager.replyToTask('pm', 'draft', exchange, 'Use Markdown.').status).toBe('queued');
    h.process('dev').done();
    await h.drain();
    expect(h.sends.dev.at(-1)?.text).toContain('Use Markdown.');
    expect(h.sends.dev.at(-1)?.input?.taskAttempt?.attemptId).toBe(taskAttempt.attemptId);
  }));

async function run(label: string, h: Harness, body: (event: (...steps: Step[]) => Promise<void>) => Promise<void>,
  countClaims = () => 0, expectedStranded?: () => ReturnType<Harness['stranded']>) {
  const lane = h.manager as unknown as { deliveryWorkReady: (id: string) => void | Promise<void> };
  const pass = lane.deliveryWorkReady.bind(h.manager);
  let passes = 0;
  const maxPasses = 16;
  const observed = vi.spyOn(lane, 'deliveryWorkReady').mockImplementation(id => {
    if (++passes <= maxPasses) return pass(id);
  });
  const saves = vi.spyOn(h.manager as unknown as { consumeReviewDurably: () => Promise<void> }, 'consumeReviewDurably');
  try {
    await body(async (...steps) => {
      passes = 0;
      saves.mockClear();
      const claimsBefore = countClaims();
      h.log.push(steps.map(([name]) => name).join(' + '));
      for (const [, action] of steps) {
        const result = action();
        if (result instanceof Promise) await result;
      }
      await h.drain();
      expect(passes, 'deferred delivery passes per event').toBeLessThanOrEqual(maxPasses);
      expect(saves.mock.calls.length, 'review saves per event').toBeLessThanOrEqual(maxPasses);
      expect(countClaims() - claimsBefore, 'result claims per event').toBeLessThanOrEqual(maxPasses);
      h.check(expectedStranded?.());
    });
  } catch (cause) {
    const order = `${label}\n${h.log.map((line, i) => `${i + 1}. ${line}`).join('\n')}`;
    if (!(cause instanceof Error)) throw new Error(order, { cause });
    cause.message += `\n${order}`;
    throw cause;
  } finally {
    observed.mockRestore();
    saves.mockRestore();
    h.manager.dispose();
    h.bus.dispose();
    vi.clearAllTimers();
  }
}

function orders<T>(list: readonly T[]): T[][] {
  if (!list.length) return [[]];
  return list.flatMap((value, i) => orders(list.filter((_, j) => i !== j)).map(rest => [value, ...rest]));
}

function random(seed: number) {
  let state = Math.imul(seed, 0x9e3779b9) >>> 0;
  return (size: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
}

it.each(['at ingress', 'after manual-lane release', 'after a pool grant'])('restarts on a message after a dead backend reports an error %s', async boundary => {
  vi.useFakeTimers();
  const h = fixture();
  try {
    await run(boundary, h, async event => {
      await event(['start pm/1', () => h.start()]);
      const old = h.process();
      await event(['pm/1 reports an error without exit', () => {
        old.alive = false;
        old.emit({ kind: 'error', message: 'Process is gone.' });
      }]);
      expect(h.manager.get('pm')?.status).toBe('error');
      expect(h.manager.getBackend('pm')).toBe(old);
      const gate = deferred<void>();
      const work = boundary === 'after manual-lane release' ? h.manager.withIdleLaneWork('pm', () => gate.promise) : undefined;
      if (boundary === 'after a pool grant') {
        h.manager.setMaxConcurrent(1);
        await event(['dev takes the only pool slot', () => h.start('dev')]);
      }
      await event(['person sends to pm', () => h.input('person')]);
      if (work) {
        expect(h.launches.pm).toHaveLength(1);
        await event(['manual lane releases', () => { gate.resolve(); return work; }]);
      }
      if (boundary === 'after a pool grant') {
        expect(h.manager.get('pm')?.pendingStart).toBe(true);
        await event(['dev releases the pool slot', () => h.manager.stop('dev')]);
      }
      expect(h.launches.pm).toHaveLength(2);
      expect(h.ids()).toEqual(['person']);
      await event(['old pm/1 reports exit', () => old.exit(true)]);
      expect(h.manager.getBackend('pm')).toBe(h.launches.pm[1]);
      await h.finish();
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it.each(['message', 'assignment'])('sends a carried %s before an owed grant after a team-file replacement', async kind => {
  vi.useFakeTimers();
  const h = fixture('codex', { replyEndsContinuation: () => true });
  try {
    await run(kind, h, async event => {
      await event(['start pm/1', () => h.start()], ['start dev/1', () => h.start('dev')]);
      await event(['pm and dev work', () => {
        // The grant continues root's thread and produces a second receipt on it.
        h.bus.send('user', 'pm', 'ask.question', { instruction: marker('root') }, 'normal', 'root');
        h.input('dev-root', 'dev');
      }]);
      const request = h.bind('R')!;
      const report = vi.fn();
      let ready = true;
      await event(['grant and compatible result are owed', () => {
        h.manager.tellFileAccessGrant('pm', request, 'owed grant', report);
        h.result('R', 1, () => ready);
      }]);
      const stopping = deferred<boolean>();
      h.process().stopGate = stopping.promise;
      await event(['queue directed work, change team file, complete pm/1', () => {
        h.input('carried', 'pm', 'dev', kind === 'assignment');
        h.manager.publishTeamFileLimits('pm', { ...h.manager.get('pm')!.config, disableNativeSubagents: true });
        h.process().done();
      }]);
      expect(h.manager.deliverySnapshot('pm').replacing).toBe(true);
      expect(report).toHaveBeenLastCalledWith({ kind: 'continues' });
      await event(['result is collected while pm/1 stops', () => { ready = false; stopping.resolve(true); }]);
      expect(h.launches.pm).toHaveLength(2);
      expect(h.process().packets.map(packet => packet.items)).toEqual([['carried']]);
      await h.finish();
      expect(h.process().packets[1]?.text).toContain('owed grant');
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it('drains a queued teammate message after a deferred standalone grant is refused', async () => {
  vi.useFakeTimers();
  const h = fixture('codex', { refreshImportedTeamAuthority: async () => { throw new Error('Team file is unavailable.'); } });
  try {
    await run('deferred grant refusal', h, async event => {
      await event(['start PM', () => h.start()], ['user starts root', () => h.input('root')]);
      const report = vi.fn();
      const request = h.manager.currentRequestId('pm')!;
      const config = h.manager.get('pm')!.config;
      const unsubscribe = h.bus.subscribe({ from: 'pm', to: 'unode', type: 'system.error' }, () => { h.options.deny = false; });
      try {
        await event(['the ordinary flush waits for the imported team file', async () => {
          h.manager.tellFileAccessGrant('pm', request, marker('grant'), report);
          h.input('queued', 'pm', 'dev');
          h.manager.publishEditedConfig('pm', { ...config, importedTeamMember: { source: 'team', generation: '1' } });
          h.process().done();
          await h.drain();
          expect(report).toHaveBeenCalledWith({ kind: 'continues' });
          expect(h.notices).toContain('Team file is unavailable.');
          expect(h.manager.deliverySnapshot('pm').queuedIds).toEqual([h.offered.get('queued')!.id]);
          expect(h.ids()).toEqual(['root']);
          expect(h.bus.query({ from: 'unode', to: 'pm' })).toEqual([]);
        }], ['unlink the import and run a deferred result pass with no ready result', async () => {
          h.manager.publishEditedConfig('pm', config);
          h.options.deny = true;
          expect(h.result('R', 1, () => false)).toBe(true);
          await h.drain();
          const grant = h.bus.query({ from: 'unode', to: 'pm' }).filter(message => message.payload.metadata?.autoWake === 'scope-update');
          expect(grant).toHaveLength(1);
          expect(h.bus.query({ from: 'pm', to: 'unode', type: 'system.error' }).map(message => message.correlationId))
            .toEqual([grant[0].correlationId]);
          expect(h.ids()).toEqual(['root', 'queued']);
        }]);
        await h.finish();
        h.end();
      } finally { unsubscribe(); }
    });
  } finally { vi.useRealTimers(); }
});

it('keeps saved results held after Stop when a person’s start is refused', async () => {
  vi.useFakeTimers();
  const h = fixture('codex');
  try {
    await run('Stop and refused start', h, async event => {
      await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
      h.bind('saved');
      await event(['pm/1 exits', () => h.process().exit(true, true)]);
      await event(['person stops the PM', () => h.manager.stop('pm', undefined, 'user')]);
      await event(['start is refused for this message', () => {
        h.options.deny = true;
        h.input('refused');
      }]);
      expect(h.returned('refused')).toHaveLength(1);
      await event(['workspace available again and saved result arrives', () => {
        h.options.deny = false;
        expect(h.result('saved', 1)).toBe(true);
      }]);
      expect(h.launches.pm).toHaveLength(1);
      expect(h.manager.deliverySnapshot('pm').stoppedWake).toBe(true);
      expect(h.consumed).toEqual([]);
      await event(['a new personal turn is admitted', () => h.input('person')]);
      await h.finish();
      expect(h.ids()).toEqual(['root', 'person', 'saved.1']);
      expect(h.consumed).toEqual(['saved.1']);
      expect(h.manager.deliverySnapshot('pm').stoppedWake).toBe(false);
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it('keeps a published result on the queue when admission refuses it inside the drain', async () => {
  vi.useFakeTimers();
  const h = fixture('codex');
  let refusedWake: string | undefined;
  try {
    await run('reentrant result publication', h, async event => {
      await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
      h.bind('R');
      await event(['pm/1 completes root', () => h.process().done()]);
      const lane = h.manager['deliveries'];
      const transition = lane.transition.bind(lane);
      const admit = vi.spyOn(lane, 'transition').mockImplementation((id, change) => {
        if (id === 'pm' && change.kind === 'admit' && change.message.payload.metadata?.autoWake === 'async-delegation-result') {
          refusedWake = change.message.id;
          return false;
        }
        return transition(id, change);
      });
      await event(['offer R.1 and refuse scheduler admission', () => {
        expect(h.result('R', 1)).toBe(true);
      }]);
      const wake = h.bus.query({ from: 'unode', to: 'pm' })
        .find(message => message.payload.metadata?.autoWake === 'async-delegation-result')!;
      expect(h.manager.deliverySnapshot('pm').queuedIds).toEqual([wake.id]);
      expect(h.consumed).toEqual([]);
      expect(h.ids()).toEqual(['root']);
      admit.mockRestore();
      refusedWake = undefined;
      await event(['an ordinary turn opens another delivery boundary', () => h.input('person')]);
      await h.finish();
      expect(h.ids()).toEqual(['root', 'person', 'R.1']);
      expect(h.consumed).toEqual(['R.1']);
      expect(h.manager.deliverySnapshot('pm').liveIds).toEqual([]);
      h.end();
    }, undefined, () => refusedWake ? [
      { id: '["result","R",1]', action: 'select result or review', scheduled: false, launch: h.manager['backendLaunchIds'].get(h.process()) },
      { id: refusedWake, action: 'admit queued input', scheduled: false, launch: h.manager['backendLaunchIds'].get(h.process()) },
    ] : []);
  } finally { vi.useRealTimers(); }
});

it('reports deliberately unscheduled access work on a ready idle agent', async () => {
  vi.useFakeTimers();
  const h = fixture();
  try {
    await h.start();
    await h.drain();
    expect(h.manager.get('pm')?.status).toBe('idle');
    const source = { coordinatorId: 'pm', correlationId: 'idle', requestId: 'request',
      open: vi.fn(), delivered: vi.fn(), notDelivered: vi.fn(), live: () => true };
    const work = { kind: 'access' as const, id: 'unscheduled-access', requestId: source.requestId,
      correlationId: source.correlationId, source };
    expect(h.manager['deliveries'].transition('pm', { kind: 'offer-work', id: work.id, work })).toBe(true);
    expect(h.stranded('pm')).toEqual([expect.objectContaining({ id: work.id, action: 'select access', scheduled: false })]);
  } finally {
    h.manager.dispose();
    h.bus.dispose();
    vi.useRealTimers();
  }
});

it('admits a person arriving during result publication before the wake', async () => {
  vi.useFakeTimers();
  const h = fixture();
  try { await run('reentrant personal ingress', h, async event => {
    await event(['start PM', () => h.start()], ['person root', () => h.input('root')]);
    h.bind('R');
    const dispose = h.bus.onType('ask.question', message => {
      if (message.payload.metadata?.autoWake === 'async-delegation-result') h.input('person');
    });
    try {
      await event(['offer the result during root', () => h.result('R', 1)], ['end root', () => h.process().done()]);
      await h.finish();
      expect(h.ids()).toEqual(['root', 'person', 'R.1']);
      h.end();
    } finally { dispose(); }
  }); } finally { vi.useRealTimers(); }
});

type Arrival = 'person' | 'direct' | 'assign' | 'ready' | 'result';
const arrivalOrders = orders<Arrival>(['person', 'direct', 'assign', 'ready', 'result']);
const seeds = Array.from({ length: 48 }, (_, i) => 1010 + i);

it.each(['false', 'throw'])('keeps a selected non-person message when admission returns %s', async failure => {
  vi.useFakeTimers();
  const h = fixture();
  const lane = h.manager['deliveries'];
  const transition = lane.transition.bind(lane);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await run('admission retry', h, async event => {
      await event(['start pm', () => h.start()], ['start dev', () => h.start('dev')]);
      h.input('root');
      h.input('busy', 'dev');
      h.input('retry', 'dev', 'pm');
      h.input('sibling', 'dev', 'pm');
      let refused = false;
      vi.spyOn(lane, 'transition').mockImplementation((id, change) => {
        if (!refused && change.kind === 'admit' && change.message === h.offered.get('retry')) {
          expect(h.manager.deliverySnapshot('dev').queuedIds).not.toContain(change.message.id);
          refused = true;
          if (failure === 'throw') throw new Error('admission failed');
          return false;
        }
        return transition(id, change);
      });
      await event(['dev completes first turn', () => h.process('dev').done()]);
      expect(h.manager.deliverySnapshot('dev').queuedIds).toEqual([h.offered.get('retry')!.id]);
      await h.finish();
      expect(h.ids('dev')).toEqual(['busy', 'sibling', 'retry']);
      h.end();
    });
  } finally { log.mockRestore(); vi.useRealTimers(); }
});

it('delivers the queued directed message on a successor started by a saved result', async () => {
  vi.useFakeTimers();
  const h = fixture('codex');
  try {
    await run('exit with a result and directed work', h, async event => {
      await event(['start pm', () => h.start()], ['start dev', () => h.start('dev')]);
      await event(['pm and dev work', () => { h.input('root'); h.input('dev-root', 'dev'); }]);
      h.bind('saved');
      await event(['result and directed message arrive', () => { h.result('saved', 1); h.input('directed', 'pm', 'dev'); }]);
      await event(['pm/1 exits', () => h.process().exit(false, true)]);
      await h.finish();
      expect(h.launches.pm).toHaveLength(2);
      expect(h.launches.pm[1].packets.flatMap(packet => packet.items)).toEqual(['directed', 'saved.1']);
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it('preserves FIFO, result boundaries, exact request binding and slots across enumerated and seeded orders', async () => {
  vi.useFakeTimers();
  try {
    for (const [index, order] of arrivalOrders.entries()) await arrivals(`order ${index + 1}`, order, 0, false, false);
    for (const seed of seeds) {
      const pick = random(seed);
      const order = arrivalOrders[pick(arrivalOrders.length)];
      await arrivals(`seed ${seed}`, order, pick(3), !!pick(2), !!pick(2));
    }
  } finally { vi.useRealTimers(); }
}, 60_000);

async function arrivals(label: string, order: Arrival[], variant: number, steering: boolean, sameTick: boolean) {
  const h = fixture('codex');
  await run(label, h, async event => {
    await event(['start pm/1', () => h.start()], ['start dev/1', () => h.start('dev')]);
    await event(['pm/1 root', () => h.input('root')], ['dev/1 work', () => h.input('work', 'dev')]);
    const root = h.bind('R');
    const devRoot = h.manager.currentRequestId('dev');
    expect(root).toBeTruthy();
    expect(devRoot).toBeTruthy();
    h.process('dev').steer = steering;
    const actions: Record<Arrival, () => unknown> = {
      person: () => h.input('person'), direct: () => h.input('direct', 'dev', 'pm'),
      assign: () => h.input('assign', 'pm', 'dev', true), ready: () => h.process().emit({ kind: 'ready' }),
      result: () => h.result('R', 1),
    };
    const steps = order.map((name): Step => [`${name === 'direct' ? 'dev' : 'pm'}/1 ${name === 'result' ? 'offer R.1' : name}`, actions[name]]);
    if (sameTick) await event(...steps);
    else for (const step of steps) await event(step);
    expect(h.ids()).toEqual(['root']); // Codex ready during a turn cannot open this lane.
    expect(h.ids('dev')).toEqual(['work']);
    if (variant === 1) await event(['dev/1 steer', () => h.manager.interjectAgent('dev', marker('steer'))]);
    if (variant === 2) {
      const report = vi.fn();
      await event(['pm/1 grant decision G with person queued', () => h.manager.tellFileAccessGrant('pm', root!, 'grant text', report)]);
      await h.finish();
      expect(report).toHaveBeenLastCalledWith({ kind: 'not-told', reason: 'queued-message' });
    }
    await h.finish();
    expect(h.ids()).toEqual(['root', 'person', 'assign', 'R.1']);
    expect(h.ids('dev')).toEqual(variant !== 1 ? ['work', 'direct'] : ['work', 'steer', 'direct']);
    expect(h.sends.pm.find(p => p.items.includes('assign'))?.request).toBe(devRoot);
    expect(h.sends.dev.find(p => p.items.includes('direct'))?.request).toBe(root);
    expect(h.sends.pm.find(p => p.items.includes('R.1'))).toMatchObject({ request: root, thread: 'run' });
    expect(h.consumed).toEqual(['R.1']);
    h.end();
  });
}

function audit<T extends readonly string[]>(name: string, cases: T,
  body: (mode: T[number]) => Promise<void>) {
  it.each([...cases])(`${name} [%s]`, async mode => {
    vi.useFakeTimers();
    try { await body(mode); } finally { vi.useRealTimers(); }
  });
}

audit('offers the saved result across coordinator exit', ['confirmed exit', 'late result', 'role change', 'removed PM'] as const, async mode => {
  const h = fixture('codex');
  await run(mode, h, async event => {
    await event(['start PM', () => h.start()], ['start original turn', () => h.input('root')]);
    h.bind('saved');
    const beforeExit = mode !== 'late result';
    let routeOpen = true;
    if (beforeExit) await event(['result waits on the bridge', () => h.result('saved', 1, () => routeOpen)],
      ['person queues a message', () => h.input('person')]);
    let removal: Promise<void> | undefined;
    h.manager.on('session.stopped', stopped => {
      if (stopped.sessionId !== 'pm' || stopped.data.resultScope !== 'reoffer') return;
      if (beforeExit) expect(h.result('saved', 1)).toBe(true);
      if (mode === 'role change') {
        h.manager.publishEditedConfig('dev', { ...h.manager.get('dev')!.config, role: 'pm' });
        h.manager.publishEditedConfig('pm', { ...h.manager.get('pm')!.config, role: 'senior-dev' });
      }
      if (mode === 'removed PM') removal = h.manager.remove('pm');
    });
    await event(['the bridge closes and the PM exits', () => {
      routeOpen = false;
      h.process().exit(mode === 'confirmed exit');
      return removal;
    }]);
    if (mode === 'late result') {
      expect(h.launches.pm).toHaveLength(1);
      h.options.preReady = true;
      await event(['the saved result is offered after exit', () => h.result('saved', 1)]);
      expect(h.launches.pm).toHaveLength(2);
      await event(['person sends while the replacement starts', () => h.input('person')]);
      expect(h.process().packets).toEqual([]);
      await event(['replacement becomes ready', () => h.process().emit({ kind: 'ready' })]);
    }
    await h.finish();
    if (mode === 'role change' || mode === 'removed PM') {
      expect(h.launches.pm).toHaveLength(1);
      expect(h.ids()).toEqual(['root']);
      expect(h.returned('person')).toHaveLength(mode === 'role change' ? 1 : 0);
      expect(h.consumed).toEqual([]);
      if (mode === 'removed PM') {
        expect(h.manager.get('pm')).toBeUndefined();
        expect(h.manager.deliverySnapshot('pm').queuedIds).toEqual([]);
        expect(h.live()).toEqual([]);
        expect(h.pending()).toEqual([]);
        return;
      }
    } else {
      expect(h.launches.pm).toHaveLength(2);
      expect(h.launches.pm[1].packets.map(packet => packet.items)).toEqual([['person'], ['saved.1']]);
      expect(h.consumed).toEqual(['saved.1']);
      expect(h.returned('person')).toEqual([]);
    }
    h.end();
  });
});

audit('a result cannot keep starting ready coordinators that exit before taking it', ['Restart', 'person'] as const, async retry => {
  const h = fixture('codex');
  const preparing = Promise.withResolvers<boolean>();
  await run('exit twice before the result is sent', h, async event => {
    await event(['start PM', () => h.start()], ['start original turn', () => h.input('root')]);
    h.bind('saved');
    await event(['the result waits', () => h.result('saved', 1, undefined, () => preparing.promise)]);
    await event(['the first PM exits', () => h.process().exit(false)]);
    expect(h.launches.pm).toHaveLength(2);
    expect(h.process().ready).toBe(true);
    expect(h.process().packets).toEqual([]);
    await event(['the replacement exits while preparing', () => h.process().exit(false)]);
    expect(h.launches.pm).toHaveLength(2);
    expect(h.consumed).toEqual([]);
    await event(['the person starts the PM again', () => retry === 'Restart' ? h.manager.restart('pm') : h.input('person')],
      ['the result is ready to send', () => preparing.resolve(true)]);
    await h.finish();
    expect(h.launches.pm).toHaveLength(3);
    expect(h.ids()).toEqual(retry === 'Restart' ? ['root', 'saved.1'] : ['root', 'person', 'saved.1']);
    expect(h.consumed).toEqual(['saved.1']);
    h.end();
  });
});

audit('a waiting result can start the coordinator again after', ['a finished turn', 'a person’s message'] as const, async mode => {
  const h = fixture('codex');
  const preparing = Promise.withResolvers<boolean>();
  await run(mode, h, async event => {
    await event(['start PM', () => h.start()], ['start original turn', () => h.input('root')]);
    h.bind('saved');
    const finished = mode === 'a finished turn';
    await event(['the result waits', () => h.result('saved', 1, undefined, finished ? undefined : () => preparing.promise)]);
    await event(['the first PM exits', () => h.process().exit(false)]);
    expect(h.launches.pm).toHaveLength(2);
    if (finished) {
      expect(h.ids()).toEqual(['root', 'saved.1']);
      await event(['the result turn ends', () => h.process().done()]);
      await event(['the person starts another turn', () => h.input('next')]);
      h.bind('later');
      await event(['a later result waits', () => h.result('later', 1)]);
    } else {
      await event(['the replacement exits before taking the result', () => h.process().exit(false)]);
      expect(h.launches.pm).toHaveLength(2);
      await event(['the person’s message starts the PM', () => h.input('next')], ['the result is ready to send', () => preparing.resolve(true)]);
      expect(h.launches.pm).toHaveLength(3);
      expect(h.ids()).toEqual(['root', 'next']);
    }
    const launches = h.launches.pm.length;
    await event(['the PM exits during that turn', () => h.process().exit(false)]);
    expect(h.launches.pm).toHaveLength(launches + 1);
    await h.finish();
    expect(h.ids()).toEqual(finished ? ['root', 'saved.1', 'next', 'later.1'] : ['root', 'next', 'saved.1']);
    expect(h.consumed).toEqual(finished ? ['saved.1', 'later.1'] : ['saved.1']);
    h.end();
  });
});

audit('queued person during PM exit and result preparation', ['prepared', 'hung', 'start-refused'] as const, async mode => {
  const h = fixture();
  const prepare = deferred<boolean>();
  await run(`PM exit ${mode}`, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    h.bind('R');
    await event(['pm/1 complete root', () => h.process().done()]);
    const preparing = vi.fn(() => prepare.promise);
    await event(['pm/1 offer R.1, begin prepare', () => h.result('R', 1, undefined, preparing)]);
    expect(preparing).toHaveBeenCalledOnce();
    await event(['pm/1 busy', () => h.input('busy')]);
    await event(['pm/1 waiting', () => h.input('waiting')]);
    h.options.deny = mode === 'start-refused';
    await event(['pm/1 exit unconfirmed', () => h.process().exit(false)]);
    await event(mode === 'hung'
      ? ['advance past R.1 prepare budget', () => vi.advanceTimersByTimeAsync(501)]
      : ['pm/1 finish R.1 prepare', () => prepare.resolve(true)]);
    await h.finish();
    expect(h.launches.pm).toHaveLength(mode === 'start-refused' ? 1 : 2);
    expect(h.terminal('waiting')).toBe(1);
    expect(h.manager.pendingAsyncDelegationWakeCount('pm')).toBe(mode === 'prepared' ? 0 : 1);
    expect(h.manager.get('pm')?.status).toBe(mode === 'start-refused' ? 'stopped' : 'idle');
    h.end();
  });
});

audit('exit after the prepare releases its drain, with permitted and refused replacement',
  ['admit', 'refuse'] as const, async mode => {
    const h = fixture();
    const prepare = deferred<boolean>();
    await run(mode, h, async event => {
      await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
      h.bind('R');
      await event(['pm/1 complete root', () => h.process().done()]);
      await event(['pm/1 offer R.1', () => h.result('R', 1, undefined, () => prepare.promise)]);
      await event(['pm/1 busy', () => h.input('busy')], ['pm/1 waiting', () => h.input('waiting')]);
      await event(['pm/1 finish R.1 prep while busy', () => prepare.resolve(true)]);
      h.options.deny = mode === 'refuse';
      await event(['pm/1 exit unconfirmed', () => h.process().exit(false)]);
      await h.finish();
      expect(h.ids()).toEqual(mode === 'admit' ? ['root', 'busy', 'waiting', 'R.1'] : ['root', 'busy']);
      expect(h.returned('waiting')).toHaveLength(mode === 'refuse' ? 1 : 0);
      h.end();
    });
  });

audit('failed old preparation leaves the successor’s result intact', ['not ready', 'error'] as const, async mode => {
  const h = fixture('codex');
  const old = Promise.withResolvers<boolean>();
  const successor = Promise.withResolvers<boolean>();
  const prepare = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(successor.promise);
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    h.bind('R');
    await event(['pm/1 completes', () => h.process().done()], ['offer R.1', () => h.result('R', 1, undefined, prepare)]);
    expect(prepare).toHaveBeenCalledOnce();
    await event(['pm/1 exits', () => h.process().exit(false)]);
    expect(h.launches.pm).toHaveLength(2);
    expect(prepare).toHaveBeenCalledTimes(2);
    await event(['pm/1 preparation fails', () => mode === 'error' ? old.reject(new Error('old prepare')) : old.resolve(false)]);
    expect(h.manager.resultWakeQueued('pm', 'R', 1)).toBe(true);
    expect(h.consumed).toEqual([]);
    await event(['pm/2 preparation succeeds', () => successor.resolve(true)]);
    await h.finish();
    expect(h.ids()).toEqual(['root', 'R.1']);
    expect(h.consumed).toEqual(['R.1']);
    h.end();
  });
});

audit('native resume leaves approved command, grant, access and background work owed', ['resume'] as const, async mode => {
  const h = fixture('claude');
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => {
      h.bus.send('user', 'pm', 'ask.question', { instruction: marker('root') }, 'normal', 'root');
    }]);
    const process = h.process();
    const requestId = h.manager.currentRequestId('pm')!;
    let originalLive = true;
    const claim = await NativeCommandReissue.capture({ owner: {}, turn: {}, itemId: 'command', command: 'echo fixture',
      shell: 'bash', cwd: globalThis.process.cwd(), authority: () => 'fixture', live: () => originalLive,
      request: { sessionId: 'pm', taskId: requestId, requestId, mode: 'act', available: () => true } }, Date.now() + 60_000);
    expect(claim).toBeDefined();
    const opened = vi.fn(() => marker('access'));
    const delivered = vi.fn();
    await event(['background command starts', () => process.emit({ kind: 'claude_background_command', phase: 'started', taskId: 'job',
      allowManualContinue() {}, attributeToRequest() {} })], ['command waits for approval', () => {
      expect(h.manager.trackNativeCommandApproval('pm', claim!, () => {})).toBe(true);
    }], ['grant is reported', () => h.manager.tellFileAccessGrant('pm', requestId, marker('grant'), () => {})]);
    await event(['original turn ends in native resume', () => { originalLive = false; process.resumePending = true; process.done(); }]);
    await event(['access becomes ready', () => h.manager.queueAccessWake('pm', { coordinatorId: 'pm', requestId, correlationId: 'root',
      open: opened, delivered, notDelivered: vi.fn(), live: () => true })],
    ['approve command', () => h.manager.answerNativeCommandApproval(claim!, true)],
    ['background command finishes', () => process.emit({ kind: 'claude_background_command', phase: 'finished', taskId: 'job' })]);
    expect(h.ids()).toEqual(['root']);
    expect(opened).not.toHaveBeenCalled();
    await event(['personal input resumes native lane', () => h.input('resume')]);
    await event(['native resume turn ends', () => { process.resumePending = false; process.done(); }]);
    expect(process.packets[2]?.text).toContain('Reissue the exact native shell command');
    await event(['command completes', () => process.done()]);
    expect(process.packets[3]?.items).toEqual(['grant', 'access']);
    expect(delivered).toHaveBeenCalledOnce();
    await event(['grant and access turn completes', () => process.done()]);
    expect(process.packets[4]?.text).toContain('background commands for the original request finished (job)');
    expect(process.packets.slice(2).map(packet => packet.request)).toEqual([requestId, requestId, requestId]);
    await h.finish();
    h.end();
  });
});

audit('an answer queued at a checkpoint continues the attempt ahead of ordinary input', ['answer'] as const, async mode => {
  const h = fixture('codex', {}, 'codex');
  const contract = compileTaskContract({ version: 1, objective: 'Format the draft', inputs: [],
    effects: { read_files: [], expected_file_effect: 'none' }, required_capabilities: { version: 1, capabilities: ['read'] },
    execution_strategy: 'delegate-required' }, 'pm').contract!;
  const taskAttempt = { attemptId: 'attempt-a', contractId: contract.contractId, agentId: 'dev', contract, grants: [],
    baselineWorkspaceAuthority: 'independent-agent-authority' as const };
  await run(mode, h, async event => {
    await event(['start agents', () => h.start()], ['start dev/1', () => h.start('dev')], ['PM root', () => h.input('root')]);
    await event(['PM assigns dev', () => h.bus.send('pm', 'dev', 'task.assign', { instruction: 'Format it.', taskAttempt }, 'normal', 'draft')]);
    await event(['dev asks a question', () => h.bus.send('dev', 'pm', 'agent.message', { message: 'Which format?', metadata: { taskMessage: {
      attemptId: taskAttempt.attemptId, handle: 'draft', kind: 'question', eventId: 'task-message-draft' } } }, 'normal', 'draft')]);
    await event(['dev checkpoints without an answer', () => h.process('dev').done()]);
    const exchange = h.manager.taskExchangeFacts('draft')!.owed[0].exchangeId;
    await event(['native resume holds waiting work', () => { h.process('dev').resumePending = true; }],
      ['PM answers', () => expect(h.manager.replyToTask('pm', 'draft', exchange, 'Use Markdown.').status).toBe('queued')]);
    expect(h.process('dev').packets).toHaveLength(1);
    await event(['an ordinary message resumes dev', () => h.input('resume', 'dev')]);
    await event(['another ordinary message waits', () => h.input('later', 'dev')],
      ['dev completes resume', () => { h.process('dev').resumePending = false; h.process('dev').done(); }]);
    const answer = h.process('dev').packets[2];
    expect(answer?.text).toContain('Use Markdown.');
    expect(answer?.thread).toBe('draft');
    expect(answer?.input?.taskAttempt?.attemptId).toBe(taskAttempt.attemptId);
    await h.finish();
    expect(h.ids('dev')).toEqual(['resume', 'later']);
    h.end();
  });
});

audit('refused access leaves the next wake runnable', ['with background', 'without background'] as const, async mode => {
  const h = fixture('claude');
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () =>
      h.bus.send('user', 'pm', 'ask.question', { instruction: marker('root') }, 'normal', 'root')]);
    const requestId = h.manager.currentRequestId('pm')!;
    const backend = h.process();
    const refused = vi.fn(() => { h.options.deny = false; });
    const delivered = vi.fn();
    const open = vi.fn((name: string) => { h.options.deny = name === 'refused'; return marker(name); });
    if (mode === 'with background') await event(['background command starts', () => backend.emit({ kind: 'claude_background_command', phase: 'started', taskId: 'job',
      attributeToRequest() {}, allowManualContinue() {} })],
    ['background command finishes', () => backend.emit({ kind: 'claude_background_command', phase: 'finished', taskId: 'job' })]);
    await event(['two access wakes arrive', () => {
      for (const name of ['refused', 'access']) h.manager.queueAccessWake('pm', { coordinatorId: 'pm', requestId, correlationId: name,
        open: () => open(name), delivered, notDelivered: refused, live: () => true });
    }]);
    await event(['pm/1 completes', () => backend.done()]);
    expect(refused).toHaveBeenCalledOnce();
    if (mode === 'with background') {
      expect(backend.packets[1]?.text).toContain('background commands for the original request finished (job)');
      await event(['background turn completes', () => backend.done()]);
    }
    expect(delivered).toHaveBeenCalledOnce();
    expect(open.mock.calls).toEqual([['refused'], ['access']]);
    expect(h.ids()).toEqual(['root', 'access']);
    await h.finish();
    h.end();
  });
});

audit('an approved command respects the imported team read', ['fail then flush', 'stop during read'] as const, async mode => {
  let read: () => Promise<void> = async () => {};
  const h = fixture('claude', { refreshImportedTeamAuthority: () => read() });
  await run(mode, h, async event => {
    h.manager.get('pm')!.config.importedTeamMember = true;
    await event(['start PM', () => h.start()], ['start root', () =>
      h.bus.send('user', 'pm', 'ask.question', { instruction: marker('root') }, 'normal', 'root')]);
    const backend = h.process();
    const requestId = h.manager.currentRequestId('pm')!;
    let live = true;
    const claim = (await NativeCommandReissue.capture({ owner: {}, turn: {}, itemId: 'command', command: 'echo fixture',
      shell: 'bash', cwd: process.cwd(), authority: () => 'fixture', live: () => live,
      request: { sessionId: 'pm', taskId: requestId, requestId, mode: 'act', available: () => true } }, Date.now() + 60_000))!;
    expect(h.manager.trackNativeCommandApproval('pm', claim, () => {})).toBe(true);
    await event(['park the command', () => { live = false; backend.done(); }]);
    const gate = deferred<void>();
    read = mode === 'fail then flush' ? async () => { throw Error('team file unreadable'); } : () => gate.promise;
    await event(['approve command during team-file check', () => h.manager.answerNativeCommandApproval(claim, true)]);
    expect(backend.packets).toHaveLength(1);
    expect(h.manager.deliverySnapshot('pm').queuedIds).toHaveLength(1);
    if (mode === 'stop during read') await event(['stop PM', () => h.manager.interrupt('pm')]);
    read = async () => {};
    gate.resolve();
    await event(['reach the next flush', () => h.manager['flushInbox']('pm')]);
    expect(backend.packets).toHaveLength(mode === 'stop during read' ? 1 : 2);
    if (mode === 'fail then flush') expect(backend.packets[1].text).toContain('Reissue the exact native shell command');
    await h.finish();
    h.end();
  });
});

audit('a late older result cannot replace the queued newer revision', ['older offer'] as const, async mode => {
  const h = fixture();
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    h.bind('R');
    await event(['offer R.2', () => expect(h.result('R', 2)).toBe(true)]);
    await event(['offer R.1', () => expect(h.result('R', 1)).toBe(false)]);
    await event(['pm/1 completes', () => h.process().done()]);
    await h.finish();
    expect(h.ids()).toEqual(['root', 'R.2']);
    expect(h.consumed).toEqual(['R.2']);
    h.end();
  });
});

audit('receipt identity, bridge detach and exact revision reoffer', ['acknowledged', 'uncertain'] as const, async mode => {
  const h = fixture('codex');
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    h.bind('R');
    await event(['pm/1 complete root', () => h.process().done()]);
    const old = h.process();
    old.holdReceipts = true;
    let routeOpen = true;
    await event(['pm/1 offer R.1', () => h.result('R', 1, () => routeOpen)]);
    const packet = old.packets.at(-1)!;
    expect(packet.items).toEqual(['R.1']);
    await event(['pm/1 wrong receipt for R.1', () => old.receipt({ ...packet, input: { ...packet.input } })]);
    expect(h.consumed).toEqual([]);
    if (mode === 'acknowledged') {
      await event(['pm/1 exact and duplicate receipts for R.1', () => { old.receipt(); old.receipt(); }]);
      expect(h.consumed).toEqual(['R.1']);
    }
    h.manager.on('session.stopped', event => {
      if (event.sessionId === 'pm' && event.data.resultScope === 'reoffer') expect(h.result('R', 1)).toBe(true);
    });
    await event(['pm/1 close bridge and exit unconfirmed', () => { routeOpen = false; old.exit(false); }]);
    expect(h.launches.pm).toHaveLength(1);
    await event(['start pm/2', () => h.start()]);
    await event(['pm/1 late receipt for R.1', () => old.receipt(packet)]);
    expect(h.consumed).toEqual(mode === 'acknowledged' ? ['R.1'] : []);
    await event(['pm/2 reoffer R.1', () => h.result('R', 1)]);
    await event(['person sends to pm/2', () => h.input('person')]);
    await h.finish();
    if (mode === 'uncertain') {
      expect(h.notices.filter(text => text.includes('may have been sent'))).toHaveLength(1);
    }
    expect(h.ids()).toEqual(['root', 'R.1', 'person']);
    await event(['pm/2 offer R.2', () => h.result('R', 2)]);
    await h.finish();
    expect(h.consumed).toEqual(mode === 'acknowledged' ? ['R.1', 'R.2'] : ['R.2']);
    h.end();
  });
});

it.each([1, 2])('retries a positively unsent result only after a later ordinary turn, leaving revision %s independent', async revision => {
  vi.useFakeTimers();
  const h = fixture('codex');
  try {
    await run('known no-send', h, async event => {
      await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
      h.bind('R');
      await event(['pm/1 complete root', () => h.process().done()]);
      const backend = h.process();
      backend.holdReceipts = true;
      await event(['pm/1 offer R.1', () => h.result('R', 1)]);
      const input = backend.packets.at(-1)!.input;
      expect(input).toBeDefined();
      await event(['pm/1 proves R.1 was unsent', () => {
        backend.inTurn = false;
        backend.emit({ kind: 'error', message: 'Input was refused before submission.', inputNotSent: input });
      }]);
      if (revision === 2) {
        expect(backend.packets.at(-1)?.items).toEqual(['R.1']);
        backend.holdReceipts = false;
        await event(['pm/1 offers R.2 under the same handle', () => h.result('R', 2)]);
        expect(h.ids()).toEqual(['root', 'R.1', 'R.2']);
        expect(h.consumed).toEqual(['R.2']);
        await h.finish();
        h.end();
        return;
      }
      await event(['pm/1 reoffer R.1', () => h.result('R', 1)]);
      expect(h.ids()).toEqual(['root', 'R.1']);
      expect(h.consumed).toEqual([]);
      backend.holdReceipts = false;
      await event(['pm/1 person', () => h.input('person')]);
      await h.finish();
      expect(h.ids()).toEqual(['root', 'R.1', 'person', 'R.1']);
      expect(h.consumed).toEqual(['R.1']);
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

audit('Claude retune with a carried person and directed work', ['confirmed', 'unconfirmed', 'person only'] as const, async mode => {
  const h = fixture('claude');
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['start dev/1', () => h.start('dev')]);
    await event(['dev/1 root', () => h.input('root', 'dev')]);
    const stopping = deferred<boolean>();
    h.process().stopGate = stopping.promise;
    await event(['pm/1 settings edit m2', async () => {
      h.manager.publishEditedConfig('pm', { ...h.manager.get('pm')!.config, model: 'm2' });
      await h.manager.configEdited('pm', { backendKindChanged: false, executionChanged: true, modelOnly: true });
    }]);
    await event(['pm/1 person with attachment', () => h.input('person', 'pm', 'user', false, true)]);
    expect(h.manager.get('pm')?.status).toBe('stopped');
    if (mode !== 'person only') await event(['dev/1 directed to stopped pm/1', () => h.input('direct', 'pm', 'dev')]);
    expect(h.pending()).toHaveLength(mode === 'person only' ? 0 : 1);
    await event([`pm/1 stop ${mode}`, async () => {
      stopping.resolve(mode === 'confirmed');
      if (mode !== 'confirmed') await vi.advanceTimersByTimeAsync(stopWait);
    }]);
    await h.finish();
    if (mode === 'confirmed') {
      expect(h.ids()).toEqual(['person', 'direct']);
      expect(h.sends.pm[0].input?.userAttachments?.[0]?.name).toBe('notes.txt');
      h.end();
    } else {
      const returnText = `Your queued message was not sent. ${retuneFailure}\n\n${marker('person')}\n\nAttachments: notes.txt`;
      const visible = [...h.notices.filter(text => text === retuneFailure),
        ...h.returned('person').map(m => m.payload.metadata?.queuedMessageReturnText)];
      expect(visible).toEqual([returnText]);
      expect(h.ids()).toEqual([]);
      expect(h.returned('direct')).toHaveLength(mode === 'person only' ? 0 : 1);
      expect(h.returned('person').map(m => m.payload.metadata?.queuedMessageReturnText)).toEqual([returnText]);
      expect(h.launches.pm).toHaveLength(1);
      h.end();
    }
  });
});

audit('worker exit with mixed queued work', ['confirmed', 'unconfirmed', 'pre-ready'] as const, async mode => {
  const h = fixture();
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    h.options.preReady = mode === 'pre-ready';
    await event(['start dev/1', () => h.start('dev')]);
    h.options.preReady = false;
    if (mode !== 'pre-ready') await event(['dev/1 current', () => h.input('current', 'dev', 'pm', true)]);
    await event(['dev/1 queued assignment', () => h.input('assignment', 'dev', 'pm', true)]);
    await event(['dev/1 queued person', () => h.input('person', 'dev')]);
    await event([`dev/1 exit ${mode}`, () => h.process('dev').exit(mode === 'confirmed')]);
    await h.finish();
    if (mode === 'confirmed') {
      expect(h.sends.pm.some(p => p.text.includes('Returned as not started: assignment.'))).toBe(true);
      expect(h.ids('dev')).toEqual(['current', 'person']);
      expect(h.returned('assignment')).toHaveLength(1);
      expect(h.launches.dev).toHaveLength(2);
    } else {
      expect(h.returned('assignment')).toHaveLength(1);
      expect(h.returned('person')).toHaveLength(1);
    }
    h.end();
  });
});

audit('result collection around preparation', ['before', 'after'] as const, async mode => {
  const h = fixture();
  await run(`collection ${mode} prepare`, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    h.bind('A'); h.bind('B');
    const prepare = deferred<boolean>();
    let collected = false;
    const preparing = vi.fn(() => prepare.promise);
    const collect = () => { collected = !h.consumed.includes('A.1'); };
    await event(['pm/1 offer A.1 with prepare', () => h.result('A', 1, () => !collected, preparing)],
      ['pm/1 offer B.1', () => h.result('B', 1)]);
    if (mode === 'before') await event(['collect A.1 before prepare', collect]);
    await event(['pm/1 complete root', () => h.process().done()]);
    expect(preparing).toHaveBeenCalledTimes(mode === 'before' ? 0 : 1);
    await event(['pm/1 finish A.1 prepare', () => prepare.resolve(true)]);
    if (mode === 'after') await event(['collect A.1 after receipt', collect]);
    await h.finish();
    expect(collected).toBe(mode !== 'after');
    expect(h.consumed).toEqual(mode === 'before' ? ['B.1'] : ['A.1', 'B.1']);
    h.end();
  });
});

audit('held result at the request limit', ['continue', 'Stop this request'] as const, async mode => {
  const answer = deferred<'proceed' | 'stopped'>();
  let heldRequest: string | undefined;
  let signal: AbortSignal | undefined;
  const boundary: RequestLimitsPort['boundary'] = async (id, _kind, current) => {
    if (id !== heldRequest) return 'proceed';
    signal = current;
    return answer.promise;
  };
  const h = fixture('openai-compat', { requestLimits: {
    begin() {}, release() {}, markObservedOnly() {}, facts: () => undefined, governs: () => true,
    wouldHold: id => id === heldRequest, boundary,
  } });
  await run(mode, h, async event => {
    await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
    heldRequest = h.bind('R');
    await event(['pm/1 offer R.1', () => h.result('R', 1)]);
    await event(['pm/1 complete root, hold R.1 admission', () => h.process().done()]);
    expect(signal).toBeDefined();
    expect(h.ids()).toEqual(['root']);
    await event(['pm/1 unrelated', () => h.input('unrelated')]);
    await event([`pm/1 limit answer: ${mode}`, () => {
      if (mode === 'Stop this request') h.manager.stopRequest(heldRequest!);
      answer.resolve(mode === 'continue' ? 'proceed' : 'stopped');
    }]);
    await h.finish();
    expect(h.launches.pm).toHaveLength(1);
    expect(h.ids()).toEqual(mode === 'continue' ? ['root', 'R.1', 'unrelated'] : ['root', 'unrelated']);
    expect(h.consumed).toEqual(mode === 'continue' ? ['R.1'] : []);
    if (mode !== 'continue') expect(h.sends.pm.at(-1)?.text).toContain('available on their original tasks: "R"');
    h.end();
  });
});

it('runs an ordinary turn before a queued wake on native resume, then carries a compatible grant', async () => {
  vi.useFakeTimers();
  const h = fixture('claude', { replyEndsContinuation: () => true });
  try {
    await run('native resume and grant', h, async event => {
      h.options.nativeResume = true;
      await event(['start pm/1 awaiting native resume', () => h.start()]);
      await event(['pm/1 begin native resume with ordinary input', () => h.input('person')]);
      const request = h.bind('R')!;
      const report = vi.fn();
      await event(['pm/1 grant notice G', () => h.manager.tellFileAccessGrant('pm', request, 'grant G', report)],
        ['pm/1 offer R.1', () => h.result('R', 1)]);
      expect(h.ids()).toEqual(['person']);
      await event(['pm/1 resume confirmed then complete', () => { h.process().resumePending = false; h.process().done(); }]);
      await h.finish();
      expect(h.ids()).toEqual(['person', 'R.1']);
      expect(h.sends.pm[1].text).toContain('grant G');
      expect(report).toHaveBeenLastCalledWith({ kind: 'continues' });
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it('returns queued personal work when the Project Manager changes during preparation', async () => {
  vi.useFakeTimers();
  const h = fixture();
  try {
    await run('PM change', h, async event => {
      await event(['start pm/1', () => h.start()], ['pm/1 root', () => h.input('root')]);
      h.bind('R');
      await event(['pm/1 complete root', () => h.process().done()]);
      const prepare = deferred<boolean>();
      let inScope = true;
      await event(['pm/1 offer R.1', () => h.result('R', 1, () => inScope, () => prepare.promise)]);
      await event(['pm/1 busy', () => h.input('busy')], ['pm/1 waiting', () => h.input('waiting')]);
      await event(['dev becomes Project Manager', () => {
        h.manager.publishEditedConfig('dev', { ...h.manager.get('dev')!.config, role: 'pm' });
        h.manager.publishEditedConfig('pm', { ...h.manager.get('pm')!.config, role: 'developer' });
      }]);
      await event(['pm/1 close R.1 scope and finish preparation', () => { inScope = false; prepare.resolve(true); }]);
      await h.finish();
      expect(h.ids()).toEqual(['root', 'busy']);
      expect(h.returned('waiting')[0]?.payload.instruction).toContain('Another agent is now the Project Manager');
      expect(h.consumed).toEqual([]);
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it.each(['receipt', 'uncertain exit'] as const)('settles a submitted result after the Project Manager changes [%s]', async outcome => {
  vi.useFakeTimers();
  const h = fixture('codex');
  try {
    await run(outcome, h, async event => {
      await event(['start the old PM', () => h.start()], ['user starts root', () => h.input('root')]);
      h.bind('R');
      await event(['finish root', () => h.process().done()]);
      const old = h.process();
      old.holdReceipts = true;
      await event(['submit R.1 to the old PM', () => h.result('R', 1)]);
      expect(h.ids()).toEqual(['root', 'R.1']);
      const oldConfig = h.manager.get('pm')!.config;
      const newConfig = h.manager.get('dev')!.config;
      await event(['dev takes over as PM before the receipt', () => {
        h.manager.publishEditedConfig('dev', { ...newConfig, role: 'pm' });
        h.manager.publishEditedConfig('pm', { ...oldConfig, role: 'developer' });
      }]);
      expect(h.manager.coordinatorId()).toBe('dev');
      expect(h.manager.resultWakeSettled('pm', 'R', 1)).toBe(false);
      expect(h.consumed).toEqual([]);
      await event([outcome, () => outcome === 'receipt' ? old.receipt() : old.exit(true)]);
      expect(h.manager.resultWakeSettled('pm', 'R', 1)).toBe(true);
      expect(h.manager.resultWakeQueued('pm', 'R', 1)).toBe(false);
      expect(h.consumed).toEqual(outcome === 'receipt' ? ['R.1'] : []);
      await h.finish();
      await event(['restore the old PM role', () => {
        h.manager.publishEditedConfig('pm', oldConfig);
        h.manager.publishEditedConfig('dev', newConfig);
      }]);
      if (outcome === 'uncertain exit') await event(['restart the old PM', () => h.start()]);
      h.process().holdReceipts = false;
      const ready = vi.fn(() => true);
      const consume = vi.fn(() => true);
      await event(['offer the same exact revision again', () => {
        expect(h.manager.queueAsyncDelegationWake('pm', { handle: 'R', resultRevision: 1, ref: 'dev', text: marker('R.1') }, ready, consume)).toBe(true);
      }]);
      expect(ready).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(h.ids()).toEqual(['root', 'R.1']);
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

it('handles a no-submission receipt after the exact result was collected', async () => {
  vi.useFakeTimers();
  const h = fixture('codex');
  try {
    await run('collection before no-submission receipt', h, async event => {
      await event(['start PM', () => h.start()], ['user starts root', () => h.input('root')]);
      h.bind('R');
      await event(['finish root', () => h.process().done()]);
      const backend = h.process();
      backend.holdReceipts = true;
      await event(['submit R.1', () => h.result('R', 1)]);
      const input = backend.packets.at(-1)!.input;
      expect(input).toBeDefined();
      await event(['the old input was unsent after R.1 was collected', () => {
        h.manager.resultCollected('pm', 'R', 1);
        backend.inTurn = false;
        backend.emit({ kind: 'error', message: 'Input was refused before submission.', inputNotSent: input });
      }]);
      expect(h.manager.resultWakeSettled('pm', 'R', 1)).toBe(true);
      expect(h.consumed).toEqual([]);
      h.end();
    });
  } finally { vi.useRealTimers(); }
});

type ReviewAction = 'person' | 'save' | 'ready';
it.each([[false, false], [true, false], [true, true]])(
  'a result can proceed during native resume (queued steer: %s, review held during save: %s)', async (queued, holdDuringSave) => {
  vi.useFakeTimers();
  const ledger = scheduledReview();
  let showReview = false;
  let held = false;
  const save = vi.fn<NonNullable<SessionManagerDeps['consumeReviewContinuationDurably']>>(async (id, refs) => {
    if (holdDuringSave && save.mock.calls.length === 1) held = true;
    return { consumed: refs.filter(ref => ledger.recordReviewContinuation(id, ref, 'consumed')), saved: true };
  });
  const h = fixture('claude', {
    coordinatorTaskStatus: (id, keep) => showReview ? ledger.inspectTaskStatusWhere(id, keep) : [],
    coordinatorReviewStatus: (id, handle) => ledger.inspectTaskStatus(id, [handle])[0],
    coordinatorHeld: () => held,
    consumeReviewContinuationDurably: save,
    recordReviewContinuation: (id, ref, state) => ledger.recordReviewContinuation(id, ref, state),
    releaseReviewContinuation: (id, ref) => { ledger.releaseReviewContinuation(id, ref); },
  });
  try {
    await run('native resume with a saved review', h, async event => {
      await event(['start PM', () => h.start()], ['start teammate', () => h.start('dev')],
        ['person asks', () => h.input('root')]);
      h.bind('R');
      h.bind(reviewRef.handle);
      if (queued) await event(['teammate steer queues', () => h.bus.send('dev', 'pm', 'agent.message',
        { instruction: marker('steer'), metadata: { steer: true } })]);
      await event(['resume pending; result and its review are owed', () => {
        showReview = true;
        h.process().resumePending = true;
        h.result('R', 1);
        h.process().done();
      }]);
      expect(save).toHaveBeenCalledTimes(1);
      expect(h.ids()).toEqual(['root', 'R.1']);
      expect(h.sends.pm.filter(packet => packet.text.includes('automatic review turn'))).toHaveLength(holdDuringSave ? 0 : 1);
      await event(['provider confirms native resume and completes the result turn', () => {
        held = false;
        h.process().resumePending = false;
        h.process().done();
      }]);
      expect(h.ids()).toEqual(queued ? ['root', 'R.1', 'steer'] : ['root', 'R.1']);
      await h.finish();
      expect(h.sends.pm.filter(packet => packet.text.includes('automatic review turn'))).toHaveLength(1);
      h.end();
    });
  } finally { vi.useRealTimers(); }
  });

it('a refused claim waits while a compatible sibling is delivered', async () => {
  vi.useFakeTimers();
  const h = fixture();
  const refused = vi.fn(() => undefined);
  const sent = vi.fn(() => true);
  const claim = vi.fn(() => sent);
  try {
    await run('refused result claim', h, async event => {
      await event(['start PM and ask', () => h.start()], ['person asks', () => h.input('root')]);
      for (const [handle, take] of [['R', refused], ['S', claim]] as const) {
        h.bind(handle);
        h.manager.queueAsyncDelegationWake('pm', { handle, ref: 'dev', text: marker(handle + '.1'), resultRevision: 1 },
          () => true, () => true, undefined, take);
      }
      await event(['the PM is idle', () => h.process().done()]);
      expect(refused).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(sent).toHaveBeenCalledExactlyOnceWith('sent');
      expect(h.ids()).toEqual(['root', 'S.1']);
      await h.finish();
      expect(refused).toHaveBeenCalledTimes(1);
      expect(h.manager.resultWakeQueued('pm', 'R', 1)).toBe(true);
    }, () => refused.mock.calls.length + claim.mock.calls.length);
  } finally { vi.useRealTimers(); }
});

const reviewOrders = orders<ReviewAction>(['person', 'save', 'ready']);
it.each(reviewOrders.map(order => [order.join(', '), order] as const))(
  'restores an owed review and checks save preemption in order %s', async (label, order) => {
    vi.useFakeTimers();
    const previousBus = new MessageBus();
    previousBus.send('user', 'pm', 'ask.question', { instruction: marker('historical') });
    const ledger = new RunLedger(JSON.parse(JSON.stringify(scheduledReview().snapshot())));
    const gate = deferred<void>();
    const save = vi.fn<NonNullable<SessionManagerDeps['consumeReviewContinuationDurably']>>(async (id, refs) => {
      const consumed = refs.filter(ref => ledger.recordReviewContinuation(id, ref, 'consumed'));
      await gate.promise;
      return { consumed, saved: true };
    });
    const h = fixture('openai-compat', {
      coordinatorTaskStatus: (id, keep) => ledger.inspectTaskStatusWhere(id, keep),
      consumeReviewContinuationDurably: save,
      releaseReviewContinuation: (id, ref) => { ledger.releaseReviewContinuation(id, ref); },
    });
    const reviews = (box: Harness) => box.sends.pm.filter(p => p.text.includes('automatic review turn'));
    try {
      await run(label, h, async event => {
        await event(['restore scheduled review-A.1 and import old chat', () => h.bus.importMessages(previousBus.exportMessages())]);
        await event(['start pm/1 and begin review save', () => h.start()]);
        expect(h.sends.pm).toHaveLength(0);
        const actions = { person: () => h.input('person'), save: () => gate.resolve(),
          ready: () => h.process().emit({ kind: 'ready' }) };
        for (const action of order) await event([`pm/1 ${action} (review-A.1)`, actions[action]]);
        await h.finish();
        expect(h.sends.pm).toEqual(order.indexOf('person') < order.indexOf('save')
          ? [h.sends.pm.find(p => p.items.includes('person')), reviews(h)[0]]
          : [reviews(h)[0], h.sends.pm.find(p => p.items.includes('person'))]);
        expect(reviews(h)).toHaveLength(1);
        expect(h.ids()).toEqual(['person']);
        h.end();
      });
      const restored = new RunLedger(JSON.parse(JSON.stringify(ledger.snapshot())));
      const next = fixture('openai-compat', { coordinatorTaskStatus: (id, keep) => restored.inspectTaskStatusWhere(id, keep) });
      await run('reload consumed review-A.1', next, async event => {
        await event(['reload consumed review-A.1; start pm/1', () => next.start()]);
        expect(next.sends.pm).toEqual([]);
        next.end();
      });
    } finally { previousBus.dispose(); vi.useRealTimers(); }
  },
);
