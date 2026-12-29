import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentBackend, BackendEvent, BackendEventHandler, TurnAttachments, TurnResult } from '../../backend/AgentBackend';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { compileTaskContract, TaskInputResolver } from '../../backend/TaskContract';
import { MessageBus } from '../../bus/MessageBus';
import type { AgentConfig, Message } from '../../types';
import { PM_MEMBER_QUIET_NOTICE_MS, PM_MEMBER_TOOL_NOTICE_MS, SessionManager,
  type RequestLimitsPort, type SessionManagerDeps } from '../SessionManager';

class MemberProcess implements AgentBackend {
  readonly reportsTurnInputDelivery = true;
  readonly turns: string[] = [];
  readonly interject = vi.fn(() => true);
  acceptAutomatically = true;
  private input?: TurnAttachments;
  private handler?: BackendEventHandler;
  private alive = false;
  constructor(readonly agentId: string) {}
  onEvent(handler: BackendEventHandler): () => void {
    this.handler = handler;
    return () => { this.handler = undefined; };
  }
  async start(): Promise<void> {
    this.alive = true;
    this.emit({ kind: 'ready' });
  }
  sendUserTurn(text: string, input?: TurnAttachments): void {
    this.turns.push(text);
    this.input = input;
    if (this.acceptAutomatically) this.acceptInput();
  }
  acceptInput(): void {
    if (this.input) this.emit({ kind: 'turn_input_delivered', input: this.input, userAttachments: [] });
  }
  async stop(): Promise<void> { this.alive = false; }
  abort(): void {}
  isAlive(): boolean { return this.alive; }
  emit(event: BackendEvent): void { this.handler?.(event); }
  exit(treeSeenStopped = false, stopReason?: 'pm-enforcement'): void {
    this.alive = false;
    this.emit({ kind: 'exit', code: 2, treeSeenStopped, ...(stopReason ? { stopReason } : {}) });
  }
  reply(): void { this.emit({ kind: 'turn_complete', result: { isError: false, text: 'Done.' } }); }
  end(result: TurnResult): void { this.emit({ kind: 'turn_complete', result }); }
}

const failedTurn = { isError: true, text: 'The provider stopped before finishing.', responseOutcome: { kind: 'error' } } satisfies TurnResult;
const emptyTurn = { isError: false, text: '', responseOutcome: { kind: 'empty-reply' } } satisfies TurnResult;

function agent(id: string, role: AgentConfig['role']): AgentConfig {
  return {
    id, name: id, role, skill: '', backend: 'openai-compat', model: 'fixture',
    provider: { providerId: 'unode', apiKeySecretName: 'fixture' },
    autoApprove: false, allowedTools: [], systemPrompt: '',
  };
}

async function flush(): Promise<void> {
  for (let step = 0; step < 50; step++) await Promise.resolve();
}

describe('11B overnight work', () => {
  let manager: SessionManager | undefined;
  afterEach(() => {
    manager?.dispose();
    manager = undefined;
    vi.useRealTimers();
  });

  async function setup(memberAutoRestart = false, requestLimits?: RequestLimitsPort, memberFirst = false,
    pmTaskClosure?: SessionManagerDeps['pmTaskClosure']) {
    const bus = new MessageBus();
    const launches = new Map<string, MemberProcess[]>();
    const sessions = manager = new SessionManager(3, bus, {
      resolveEnv: async () => ({}),
      requestLimits,
      pmTaskClosure,
      admitTaskExecution: () => ({ allowed: true, policyId: 'fixture', code: 'allow' }),
      createBackend: (config) => {
        const started = launches.get(config.id) ?? [];
        const backend = new MemberProcess(config.id);
        started.push(backend);
        launches.set(config.id, started);
        return backend;
      },
    });
    const pmConfig = agent('pm', 'pm');
    const devConfig = { ...agent('dev', 'developer'), autoRestart: memberAutoRestart };
    for (const config of memberFirst ? [devConfig, pmConfig] : [pmConfig, devConfig]) sessions.create(config);
    await sessions.start('pm', { pin: 'take' });
    await sessions.start('dev', { pin: 'take' });
    const errors: Message[] = [];
    bus.onType('system.error', message => {
      errors.push(message);
      if (message.to === 'pm' && message.payload.metadata?.startRefused && message.correlationId) {
        sessions.queuePmWorkFact('pm', message.correlationId, message.from, message.payload.instruction ?? 'Task never started.');
      }
    });
    const pm = launches.get('pm')!;
    const dev = launches.get('dev')!;
    const assign = (handle: string) => bus.send('pm', 'dev', 'task.assign', { instruction: `Work on ${handle}` }, 'high', handle);
    const assignAttempt = async (handle: string) => {
      const resolver = new TaskInputResolver(new ContentAssetStore(), process.cwd());
      const contract = compileTaskContract({ version: 1, objective: `Work on ${handle}`,
        effects: { read_files: [], expected_file_effect: 'none' }, inputs: [],
        required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required' }, 'pm').contract!;
      const { card } = await resolver.beginAttempt(contract, { agentId: 'dev', capabilities: { read: true, write: false, shell: false },
        taskScope: 'per-turn', verificationSensors: [], authorizedContentAssetIds: [], liveContentAssetIds: [], readyArtifacts: [] }, 'pm');
      bus.send('pm', 'dev', 'task.assign', { instruction: `Work on ${handle}`, taskAttempt: card, delegationContentSources: [] }, 'high', handle);
      await flush();
      expect(dev[0].turns.at(-1)).toContain(`Work on ${handle}`);
    };
    bus.send('user', 'pm', 'ask.question', { instruction: 'Manage the tasks' });
    await flush();
    return { sessions, bus, pm, dev, assign, assignAttempt, errors };
  }

  function limitsFixture() {
    const stopped = new Set<string>();
    const limits = {
      begin: vi.fn(), governs: () => true, wouldHold: () => false, markObservedOnly: vi.fn(),
      boundary: vi.fn(async (requestId: string) => stopped.has(requestId) ? 'stopped' as const : 'proceed' as const),
      release: vi.fn(), facts: () => undefined,
    } satisfies RequestLimitsPort;
    return { stopped, limits };
  }

  it.each([
    { resultFirst: false, otherOpen: false },
    { resultFirst: true, otherOpen: false },
    { resultFirst: false, otherOpen: true },
    { resultFirst: true, otherOpen: true },
  ])('F5 preserves a stopped request result (given resultFirst=$resultFirst and otherOpen=$otherOpen)', async ({ resultFirst, otherOpen }) => {
    const { stopped, limits } = limitsFixture();
    const { sessions, bus, pm, assign } = await setup(false, limits);
    const stoppedRequest = sessions.currentRequestId('pm')!;
    assign('A');
    if (otherOpen) {
      pm[0].reply();
      await flush();
      bus.send('user', 'pm', 'ask.question', { instruction: 'Do the second request.' });
      await flush();
    }
    const current = sessions.currentRequestId('pm');
    const consume = vi.fn(() => true);
    let resultRouteReady = true;
    const queue = () => expect(sessions.queueAsyncDelegationWake('pm', {
      handle: 'A', ref: 'dev', text: 'Result of A contains original request data.',
    }, () => resultRouteReady && !consume.mock.calls.length, consume)).toBe(true);
    if (resultFirst) queue();
    stopped.add(stoppedRequest);
    sessions.stopRequest(stoppedRequest);
    if (!otherOpen) resultRouteReady = false; // The old native bridge can be closed or held after Stop.
    if (!resultFirst) queue();
    await flush();
    if (otherOpen) {
      expect(sessions.currentRequestId('pm')).toBe(current);
      pm[0].reply();
      await flush();
      expect(sessions.get('pm')?.status).toBe('idle');
    }
    expect(consume).not.toHaveBeenCalled();
    const beforeContinue = limits.boundary.mock.calls.filter(([id]) => id === stoppedRequest).length;
    const packets = pm.flatMap(process => process.turns);
    expect(packets.some(text => text.includes('original request data'))).toBe(false);

    bus.send('user', 'pm', 'ask.question', { instruction: 'Review saved task A in a new request.' });
    await flush();
    const resumed = pm.at(-1)!;
    const request = sessions.currentRequestId('pm')!;
    expect(request).not.toBe(stoppedRequest);
    expect(limits.begin).toHaveBeenCalledWith(request);
    expect(limits.boundary.mock.calls.filter(([id]) => id === stoppedRequest)).toHaveLength(beforeContinue);
    expect(resumed.turns.at(-1)).toContain('Review saved task A in a new request.');
    expect(resumed.turns.at(-1)).toContain('Saved teammate results for stopped requests are available on their original tasks: "A"');
    expect(resumed.turns.at(-1)).not.toContain('original request data');
    resumed.reply();
    await flush();

    bus.send('user', 'pm', 'ask.question', { instruction: 'One more question.' });
    await flush();
    expect(resumed.turns.at(-1)).toBe('One more question.');
    expect(consume).not.toHaveBeenCalled();
  });

  it('F5 a valid wake of another request carries a saved-result reference under its own allowance', async () => {
    const { stopped, limits } = limitsFixture();
    const { sessions, pm, bus, assign } = await setup(false, limits);
    const original = sessions.currentRequestId('pm')!;
    assign('A');
    pm[0].reply();
    await flush();
    bus.send('user', 'pm', 'ask.question', { instruction: 'Do the second request.' });
    await flush();
    const second = sessions.currentRequestId('pm');
    assign('B');
    const consumeA = vi.fn(() => true);
    const consumeB = vi.fn(() => true);
    sessions.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'Private body of A.' },
      () => !consumeA.mock.calls.length, consumeA);
    stopped.add(original);
    sessions.stopRequest(original);
    sessions.queueAsyncDelegationWake('pm', { handle: 'B', ref: 'dev', text: 'Result of B.' },
      () => !consumeB.mock.calls.length, consumeB);
    pm[0].reply();
    await flush();
    expect(sessions.currentRequestId('pm')).toBe(second);
    expect(pm[0].turns[2]).toContain('Result of B.');
    expect(pm[0].turns[2]).toContain('original tasks: "A"');
    expect(pm[0].turns[2]).not.toContain('Private body of A.');
    expect(consumeA).not.toHaveBeenCalled();
    expect(consumeB).toHaveBeenCalledOnce();
  });

  it('F5 consumes a wake once on its exact input receipt', async () => {
    const { limits } = limitsFixture();
    const { sessions, pm, assign } = await setup(false, limits);
    assign('A');
    const consume = vi.fn(() => true);
    sessions.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'Result already saved.' },
      () => !consume.mock.calls.length, consume);
    pm[0].acceptAutomatically = false;
    pm[0].reply();
    await flush();
    expect(pm[0].turns[1]).toContain('Result already saved.');
    expect(consume).not.toHaveBeenCalled();
    pm[0].acceptInput();
    pm[0].acceptInput();
    expect(consume).toHaveBeenCalledOnce();
  });

  it('F5 a limit refusal of a pending wake leaves the PM and unrelated inbox running', async () => {
    const { limits } = limitsFixture();
    const { bus, sessions, pm, assign } = await setup(false, limits);
    const request = sessions.currentRequestId('pm')!;
    let refuse: (decision: 'stopped') => void = () => { throw new Error('The wake did not reach the limit'); };
    assign('A');
    await flush();
    // Leave the worker's accepted turn alone. Hold the wake's own turn-start boundary.
    limits.boundary.mockImplementation(id => id === request
      ? new Promise(resolve => { refuse = resolve; }) : Promise.resolve('proceed'));
    const consume = vi.fn(() => true);
    sessions.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'Result saved before refusal.' },
      () => !consume.mock.calls.length, consume);
    pm[0].reply();
    await flush();
    bus.send('user', 'pm', 'ask.question', { instruction: 'An unrelated request.' });
    sessions.stopRequest(request);
    refuse('stopped');
    await flush();
    expect(pm).toHaveLength(1);
    expect(pm[0].turns).toHaveLength(2);
    expect(pm[0].turns[1]).toContain('An unrelated request.');
    expect(pm[0].turns[1]).toContain('original tasks: "A"');
    expect(consume).not.toHaveBeenCalled();
    const changelog = readFileSync(new URL('../../../CHANGELOG.md', import.meta.url), 'utf8');
    expect(changelog.split(/\r?\n/).find(line => line.includes('**Stop this request**')))
      .toContain('A message queued behind an unsent result still runs.');
  });

  it.each([false, true])('returns B as not started when A’s process ends (tree stop observed: %s)', async confirmed => {
    vi.useFakeTimers();
    const { pm, dev, assign, errors } = await setup(true);
    assign('A');
    assign('B');
    pm[0].reply();
    await flush();
    dev[0].exit(confirmed);
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(dev).toHaveLength(1);
    expect(dev[0].turns).toEqual(['Work on A']);
    expect(pm[0].turns).toHaveLength(2);
    expect(pm[0].turns[1]).toContain('Task A was interrupted');
    expect(pm[0].turns[1]).toContain('may still have had effects');
    expect(pm[0].turns[1]).toContain('before repeating');
    expect(pm[0].turns[1]).toContain('Returned as not started: B.');
    expect(pm[0].turns[1].includes('could not confirm that its commands stopped')).toBe(!confirmed);
    expect(errors.filter(message => message.correlationId === 'A')).toHaveLength(1);
    expect(errors.filter(message => message.correlationId === 'B')).toMatchObject([
      { payload: { metadata: { startRefused: true } } },
    ]);
  });

  it.each([
    { name: 'tool enforcement and exit', result: { ...failedTurn, text: 'UnodeAi could not confirm the tool call.' }, exits: true, reason: 'UnodeAi could not confirm the tool call.' },
    { name: 'provider failure with a live process', result: failedTurn, exits: false, reason: failedTurn.text },
    { name: 'an empty reply', result: emptyTurn, exits: false, reason: 'ended without a reply' },
  ])('reports $name to the idle PM once', async ({ result, exits, reason }) => {
    const { pm, dev, assignAttempt, errors } = await setup();
    await assignAttempt('A');
    pm[0].reply();
    await flush();
    dev[0].end(result);
    if (exits) dev[0].exit(true, 'pm-enforcement');
    await flush();
    expect(errors.filter(message => message.correlationId === 'A')).toMatchObject([
      { payload: { metadata: { interrupted: true, interruptionReason: 'worker-ended' } } },
    ]);
    expect(pm[0].turns).toHaveLength(2);
    expect(pm[0].turns[1]).toContain('Task A');
    expect(pm[0].turns[1]).toContain(reason);
    expect(pm[0].turns[1]).toContain('may still have had effects');
    expect(pm[0].turns[1]).toContain('before repeating');
    pm[0].reply();
    await flush();
    expect(pm[0].turns).toHaveLength(2);
  });

  it.each(['immediate exit', 'enforcement before exit'] as const)('reports a failed turn with %s once and returns the queued task as not started', async order => {
    const { pm, dev, assignAttempt, assign, errors } = await setup();
    await assignAttempt('A');
    assign('B');
    pm[0].reply();
    await flush();
    if (order === 'enforcement before exit') dev[0].emit({ kind: 'pm_enforcement_stop' });
    dev[0].end(failedTurn);
    if (order === 'enforcement before exit') await flush();
    dev[0].exit(true, 'pm-enforcement');
    await flush();
    expect(pm[0].turns[1]).toContain(failedTurn.text);
    expect(dev[0].turns).toEqual([expect.stringContaining('Work on A')]);
    expect(errors.filter(message => message.correlationId === 'B')).toMatchObject([
      { payload: { metadata: { startRefused: true } } },
    ]);
    pm[0].reply();
    await flush();
    expect(pm[0].turns.join('\n')).toContain('Returned as not started: B.');
    expect(pm[0].turns.flatMap(text => text.match(/Task A\b/g) ?? [])).toHaveLength(1);
  });

  it.each(['confirmed exit', 'unconfirmed exit', 'Stop', 'Restart'] as const)('returns assignments once after an unconfirmed enforcement stop, then recovers through %s', async recovery => {
    const { sessions, bus, pm, dev, assignAttempt, assign, errors } = await setup();
    await assignAttempt('A');
    assign('B');
    pm[0].reply();
    await flush();
    dev[0].emit({ kind: 'pm_enforcement_stop' });
    dev[0].end(failedTurn);
    sessions.interjectAgent('dev', 'Check the draft.');
    const person = bus.query({ from: 'user', to: 'dev', type: 'ask.question' })[0];
    expect(dev[0].interject).not.toHaveBeenCalled();
    expect(sessions.deliverySnapshot('dev').queuedIds).toContain(person.id);
    expect(errors.some(message => message.correlationId === 'B')).toBe(false);
    dev[0].emit({ kind: 'pm_recovery_unconfirmed' });
    assign('C');
    await sessions.start('dev', { pin: 'take' });
    await flush();

    const refused = () => errors.filter(message => message.payload.metadata?.startRefused);
    const reason = 'UnodeAi could not confirm that the previous process and its commands stopped';
    expect(refused().map(message => [message.correlationId, message.payload.instruction])).toEqual([
      ['B', expect.stringContaining(reason)], ['C', expect.stringContaining(reason)],
    ]);
    expect(sessions.get('dev')?.stopEvidence?.state).toBe('unconfirmed');
    expect(sessions.deliveryLiveness('dev').map(row => row.id)).toContain(person.id);
    expect(dev).toHaveLength(1);
    expect(dev[0].turns).toEqual([expect.stringContaining('Work on A')]);
    pm[0].reply();
    await flush();
    expect(pm[0].turns.join('\n')).toContain(reason);
    for (const handle of ['B', 'C']) {
      expect(pm[0].turns.filter(text => text.includes(`=== dev (${handle}) ===`))).toHaveLength(1);
    }
    const pmTurns = [...pm[0].turns];
    pm[0].reply();

    if (recovery === 'confirmed exit') dev[0].exit(true);
    if (recovery === 'unconfirmed exit') dev[0].exit(false);
    if (recovery === 'Restart') await sessions.restart('dev');
    if (recovery === 'Stop') {
      await sessions.stop('dev');
      expect(sessions.get('dev')?.status).toBe('stopped');
      await sessions.start('dev', { pin: 'take' });
    }
    await flush();
    expect(refused().filter(message => message.to === 'pm').map(message => message.correlationId)).toEqual(['B', 'C']);
    expect(pm[0].turns).toEqual(pmTurns);
    if (recovery === 'unconfirmed exit') {
      expect(dev).toHaveLength(1);
      expect(sessions.get('dev')?.stopEvidence).toMatchObject({ state: 'unconfirmed', processExited: true });
      expect(refused().filter(message => message.correlationId === person.id)).toHaveLength(1);
      assign('D');
      await flush();
      expect(dev[1].turns.at(-1)).toContain('Work on D');
      return;
    }
    expect(dev).toHaveLength(2);
    expect(sessions.get('dev')?.stopEvidence).toBeUndefined();
    expect(dev[1].turns).toEqual(recovery === 'Stop' ? [] : [expect.stringContaining('Check the draft.')]);
    if (recovery !== 'Stop') dev[1].reply();
    assign('D');
    await flush();
    expect(dev[1].turns.at(-1)).toContain('Work on D');
  });

  it('reports the host reason ahead of a long interim reply', async () => {
    const { pm, dev, assignAttempt } = await setup();
    await assignAttempt('A');
    pm[0].reply();
    await flush();
    const failureReason = 'UnodeAi could not confirm whether the command ran.';
    const result = { ...failedTurn, text: `${'The member claimed success. '.repeat(20)}\n\n${failureReason}`, failureReason };
    dev[0].end(result);
    await flush();
    expect(pm[0].turns[1]).toContain(failureReason);
    expect(pm[0].turns[1]).not.toContain('The member claimed success');
  });

  it('attributes a text-only member failure and keeps it brief', async () => {
    const { pm, dev, assignAttempt } = await setup();
    await assignAttempt('A');
    pm[0].reply();
    await flush();
    dev[0].end({ ...failedTurn, text: `${failedTurn.text} ${'detail '.repeat(60)}end marker` });
    await flush();
    expect(pm[0].turns[1]).toContain(`Member's words: ${failedTurn.text}`);
    expect(pm[0].turns[1]).not.toContain('end marker');
    expect(pm[0].turns[1]).toContain('before repeating');
  });

  it.each([false, true])('reports a turn that loses its process once (separate exit event: %s)', async exits => {
    const { pm, dev, assignAttempt } = await setup();
    await assignAttempt('A');
    pm[0].reply();
    await flush();
    dev[0].end({ ...failedTurn, interruption: { schemaVersion: 1, kind: 'process-exited', phase: 'native-turn', retry: 'native-unknown' } });
    if (exits) dev[0].exit(true);
    await flush();
    expect(pm[0].turns).toHaveLength(2);
    expect(pm[0].turns[1]).toContain('The agent program exited before this turn finished.');
    pm[0].reply();
    await flush();
    expect(pm[0].turns.flatMap(text => text.match(/Task A\b/g) ?? [])).toHaveLength(1);
  });

  it('reports a failure after the busy PM finishes its turn', async () => {
    const { pm, dev, assignAttempt } = await setup();
    await assignAttempt('A');
    dev[0].end(failedTurn);
    await flush();
    expect(pm[0].turns).toEqual(['Manage the tasks']);
    pm[0].reply();
    await flush();
    expect(pm[0].turns).toHaveLength(2);
    expect(pm[0].turns[1]).toContain(failedTurn.text);
    pm[0].reply();
    await flush();
    expect(pm[0].turns).toHaveLength(2);
  });

  it.each(['the person stops the worker', 'the PM cancels the task', 'the person stops the PM'])('starts no PM turn when %s', async action => {
    const { sessions, pm, dev, assignAttempt } = await setup();
    await assignAttempt('A');
    pm[0].reply();
    await flush();
    if (action === 'the person stops the worker') await sessions.stop('dev');
    if (action === 'the PM cancels the task') expect(sessions.cancelDelegation('dev', 'A', 'Cancelled by the PM.')).toBe(true);
    if (action === 'the person stops the PM') await sessions.stop('pm');
    dev[0].end(failedTurn);
    dev[0].exit(true);
    await flush();
    expect(pm.flatMap(process => process.turns)).toEqual(['Manage the tasks']);
  });

  it.each(['failed turn', 'exit with a queued task'] as const)('does not report the closed follow-up after %s', async boundary => {
    const { pm, dev, assign, assignAttempt } = await setup(false, undefined, false, (_id, handle) => handle === 'A' ? ({
      actionId: 'close', by: 'user', requestedAt: '', updatedAt: '', kind: 'close-follow-up', state: 'confirmed',
      target: { runId: 'run', coordinatorId: 'pm', handle: 'A', agentId: 'dev', dispatchedAt: '', attempt: 'attempt', binding: 'attempt' },
      stop: 'settled', followUpClosed: true,
    }) : undefined);
    await assignAttempt('A');
    if (boundary === 'exit with a queued task') assign('B');
    pm[0].reply();
    await flush();
    if (boundary === 'failed turn') {
      dev[0].end(failedTurn);
      await flush();
      expect(pm[0].turns).toEqual(['Manage the tasks']);
    } else {
      dev[0].exit(true);
      await flush();
      expect(pm[0].turns[1]).toContain('Returned as not started: B.');
      expect(pm[0].turns[1]).not.toContain('Task A');
    }
  });

  it('starts no task-end notice for a failed turn the host will recover', async () => {
    const { sessions, pm } = await setup();
    const facts = vi.spyOn(sessions, 'queuePmWorkFact');
    const claim = vi.fn();
    pm[0].emit({ kind: 'pm_enforcement_stop', recovery: { notices: [], repositoryMode: 'native', claim } });
    pm[0].end(failedTurn);
    await flush();
    expect(claim).toHaveBeenCalledOnce();
    expect(facts).not.toHaveBeenCalled();
  });

  it('returns the waiting assignment and runs the person’s message when the former PM’s confirmed stop arrives', async () => {
    const { sessions, bus, pm, dev, errors } = await setup(false, undefined, true);
    const claim = vi.fn();
    pm[0].emit({ kind: 'pm_enforcement_stop', recovery: { notices: [], repositoryMode: 'native', claim } });
    expect(claim).toHaveBeenCalledOnce();
    sessions.publishEditedConfig('dev', { ...sessions.get('dev')!.config, role: 'pm' });
    expect(sessions.coordinatorId()).toBe('dev');
    pm[0].reply();
    await flush();
    bus.send('user', 'dev', 'ask.question', { instruction: 'Manage the new task.' });
    await flush();
    bus.send('dev', 'pm', 'task.assign', { instruction: 'Work on B' }, 'high', 'B');
    const person = bus.send('user', 'pm', 'ask.question', { instruction: 'Check the original draft.' });
    pm[0].exit(true, 'pm-enforcement');
    await flush();
    dev[0].reply();
    await flush();
    expect(dev[0].turns.at(-1)).toContain('Returned as not started: B.');
    expect(errors.filter(message => message.correlationId === 'B')).toMatchObject([
      { payload: { metadata: { startRefused: true } } },
    ]);
    expect(errors.filter(message => message.correlationId === person.id)).toEqual([]);
    expect(pm).toHaveLength(2);
    expect(pm[1].turns).toHaveLength(1);
    expect(pm[1].turns[0]).toContain('Check the original draft.');
    expect(pm.flatMap(backend => backend.turns)).not.toContain('Work on B');
  });

  it('starts nothing after Stop', async () => {
    const { sessions, pm, dev, assign } = await setup();
    assign('A');
    assign('B');
    pm[0].reply();
    await flush();
    dev[0].exit(true);
    pm[0].exit();
    const memberStopped = sessions.stop('dev');
    const pmStopped = sessions.stop('pm');
    await Promise.all([memberStopped, pmStopped]);
    await flush();
    expect(dev).toHaveLength(1);
    expect(pm[0].turns).toHaveLength(1);
    sessions.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'Late' }, () => true, () => true);
    await flush();
    expect(pm).toHaveLength(1);
  });

  it('keeps the waiting result across a host relaunch', async () => {
    const { sessions, pm, assign } = await setup();
    assign('A');
    const consume = vi.fn(() => true);
    sessions.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'Waiting result' }, () => true, consume);
    await flush();
    expect(consume).not.toHaveBeenCalled();

    await sessions.stop('pm', undefined, 'host');
    await sessions.start('pm', { pin: 'reuse' });
    await flush();

    expect(consume).toHaveBeenCalledTimes(1);
    expect(pm[1].turns).toEqual([expect.stringContaining('Waiting result')]);
  });

  it('does not wake the PM for an interruption the coordinator already recorded', async () => {
    const { sessions, pm, assign } = await setup();
    assign('A');
    pm[0].reply();
    await flush();

    expect(sessions.cancelDelegation('dev', 'A', 'The coordinator session ended.', 'interrupt')).toBe(true);
    await flush();

    expect(pm[0].turns).toEqual(['Manage the tasks']);
  });

  it('wakes the PM when a host boundary stops the member', async () => {
    const { sessions, pm, assign } = await setup();
    assign('A');
    pm[0].reply();
    await flush();

    sessions.interrupt('dev', 'The member must review its conversation handoff.');
    await flush();

    expect(pm[0].turns).toHaveLength(2);
    expect(pm[0].turns[1]).toContain('The member must review its conversation handoff.');
  });

  it('starts an exited PM for the result with the queued person first', async () => {
    const { bus, sessions, pm, assign } = await setup();
    assign('A');
    pm[0].reply();
    await flush();
    pm[0].exit();
    const consumed = vi.fn(() => true);
    sessions.queueAsyncDelegationWake('pm', { handle: 'A', ref: 'dev', text: 'Result of A' }, () => true, consumed);
    bus.send('user', 'pm', 'ask.question', { instruction: 'New human message' });
    await flush();
    expect(pm).toHaveLength(2);
    expect(pm[1].turns).toEqual(['New human message']);
    expect(consumed).not.toHaveBeenCalled();
    pm[1].reply();
    await flush();
    expect(pm[1].turns[1]).toContain('Result of A');
    expect(consumed).toHaveBeenCalledTimes(1);
  });

  it('speaks once per quiet spell and once per long running tool call', async () => {
    vi.useFakeTimers();
    const { pm, dev, assign } = await setup();
    assign('A');
    pm[0].reply();
    await vi.advanceTimersByTimeAsync(PM_MEMBER_QUIET_NOTICE_MS - 1);
    dev[0].emit({ kind: 'watchdog_idle' });
    expect(pm[0].turns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pm[0].turns[1]).toContain('No progress observed');
    pm[0].reply();
    await vi.advanceTimersByTimeAsync(PM_MEMBER_QUIET_NOTICE_MS);
    expect(pm[0].turns).toHaveLength(2);
    dev[0].emit({ kind: 'tool_use', callId: 'tool-1', name: 'fixture_command', input: {} });
    await vi.advanceTimersByTimeAsync(PM_MEMBER_TOOL_NOTICE_MS);
    expect(pm[0].turns[2]).toContain('fixture_command has been running since');
    pm[0].reply();
    await vi.advanceTimersByTimeAsync(PM_MEMBER_TOOL_NOTICE_MS);
    expect(pm[0].turns).toHaveLength(3);
    expect(dev[0].isAlive()).toBe(true);
  });
});
