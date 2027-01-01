import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager, SessionManagerDeps, SpendSessionPort, STEER_QUEUED_NOTICE } from '../SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { AgentBackend, BackendEvent, BackendEventHandler, TurnAttachments, TurnUsage, unreadSteerNotice } from '../../backend/AgentBackend';
import type { AgentBackendKind, AgentConfig, UserAttachment } from '../../types';
import { UserRequestEntrance } from '../../host/UserRequestEntrance';
import { reviewApproval } from '../../security/ApprovalReview';

/*
 * v0.9.103 (the Owner, 2026-11-14; design draft 3 §3.7-§3.8): what SessionManager does with a message sent while an agent
 * works. A refused steer is queued and said once; the composer's confirmation belongs to one backend process; a Stop
 * names only the messages its backend has not read, before it is detached; and the stopped backend's usage-only
 * terminal settles the turn's usage unit once.
 */

class SteerBackend implements AgentBackend {
  readonly agentId: string;
  readonly snapshotKind: AgentBackendKind;
  readonly turns: string[] = [];
  readonly inputs: Array<TurnAttachments | undefined> = [];
  readonly interjected: string[] = [];
  accept = true;
  unread: string[] = [];
  readonly calls: string[] = [];
  private handler?: BackendEventHandler;
  private alive = false;
  constructor(config: AgentConfig, private readonly withInterject = true) {
    this.agentId = config.id;
    this.snapshotKind = config.backend ?? 'claude';
    if (!withInterject) (this as { interject?: unknown }).interject = undefined;
  }
  onEvent(h: BackendEventHandler): () => void { this.handler = h; return () => (this.handler = undefined); }
  async start(): Promise<void> { this.alive = true; }
  sendUserTurn(instruction: string, attachments?: TurnAttachments): void {
    this.turns.push(instruction);
    this.inputs.push(attachments);
  }
  interject(text: string): boolean { this.interjected.push(text); return this.accept; }
  unreadSteers(): string[] { this.calls.push('unreadSteers'); return [...this.unread]; }
  async stop(): Promise<void> { this.calls.push('stop'); this.alive = false; }
  isAlive(): boolean { return this.alive; }
  readonly pid = 777;
  emit(event: BackendEvent): void { this.handler?.(event); }
}

function config(id: string): AgentConfig {
  return {
    id, name: id, role: 'senior-dev', skill: '',
    provider: { providerId: 'claude-cli', apiKeySecretName: '' },
    model: 'claude-sonnet-4-5', systemPrompt: '', autoApprove: true, allowedTools: [], backend: 'claude',
  } as AgentConfig;
}

class RecordingSpend implements SpendSessionPort {
  calls: Array<[string, ...unknown[]]> = [];
  beginRequest(): void { /* not read here */ }
  beginUsageUnit(unit: { usageUnitId: string }): void { this.calls.push(['beginUsageUnit', unit.usageUnitId]); }
  noteModelRequest(usageUnitId: string): void { this.calls.push(['noteModelRequest', usageUnitId]); }
  noteUsageProgress(usageUnitId: string, progress: { attempt: number }): void { this.calls.push(['noteUsageProgress', usageUnitId, progress.attempt]); }
  settleUsageUnit(usageUnitId: string, usage: TurnUsage | undefined) { this.calls.push(['settleUsageUnit', usageUnitId, usage]); return undefined; }
  closeUsageUnit(usageUnitId: string): void { this.calls.push(['closeUsageUnit', usageUnitId]); }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('v0.9.103 SessionManager and a message sent while an agent works', () => {
  let manager: SessionManager | undefined;
  afterEach(() => { manager?.dispose(); manager = undefined; });

  async function setup(options: { withInterject?: boolean; kind?: AgentBackendKind;
    prepareQueuedAttachments?: SessionManagerDeps['prepareQueuedAttachments'] } = {}) {
    const bus = new MessageBus();
    const backends: SteerBackend[] = [];
    const spend = new RecordingSpend();
    const created = new SessionManager(5, bus, {
      createBackend: (c) => { const backend = new SteerBackend(c, options.withInterject !== false); backends.push(backend); return backend; },
      resolveEnv: async () => ({}),
      spend,
      prepareQueuedAttachments: options.prepareQueuedAttachments,
    });
    const kind = options.kind ?? 'claude';
    const providerId = { claude: 'claude-cli', codex: 'codex', 'openai-compat': 'openai' }[kind];
    created.create({ ...config('claude'), backend: kind, provider: { providerId, apiKeySecretName: '' } });
    await created.start('claude', { pin: 'take' });
    backends[0].emit({ kind: 'ready' });
    manager = created;
    const notices: string[] = [];
    created.on('session.runtimeNotice', (event) => notices.push(event.data.text));
    const statusChanges: string[] = [];
    created.on('session.started', () => statusChanges.push('started'));
    const requests = new UserRequestEntrance({
      bus,
      beginUserRequest: () => undefined,
      agents: {
        has: id => created.get(id) !== undefined,
        isRunning: () => true,
        start: async () => undefined,
      },
    });
    const initial = requests.submit('claude', 'ask.question', { instruction: 'Expanded file: publish to production.' },
      'normal', 'typed-send', { text: 'Do the work.', at: Date.now() - 1 });
    await flush();
    expect(created.get('claude')?.status).toBe('running');
    return { bus, backends, spend, sessions: created, notices, statusChanges, requests, initial };
  }

  const picture: UserAttachment = { name: 'diagram.png', mime: 'image/png', kind: 'image', dataBase64: 'aW1hZ2U=' };
  const notes: UserAttachment = { name: 'notes.txt', mime: 'text/plain', kind: 'file', dataBase64: 'bm90ZXM=' };
  const done = { kind: 'turn_complete', result: { text: 'done', isError: false, responseOutcome: { kind: 'reply' } } } as const;

  it.each(['claude', 'codex', 'openai-compat'] as const)('queues two complete attachment messages once on %s', async kind => {
    const { backends: [backend], sessions, notices, bus } = await setup({ kind });
    const busInputs: Array<UserAttachment[] | undefined> = [];
    bus.subscribe({ from: 'user', to: 'claude', type: 'ask.question' }, msg => { busInputs.push(msg.payload.userAttachments); });
    sessions.interjectAgent('claude', 'Read these.', undefined, 'plan', [picture, notes]);
    sessions.interjectAgent('claude', '', undefined, 'act', [notes]);
    expect(busInputs).toEqual([[picture, notes], [notes]]);
    expect(backend.interjected).toEqual([]);
    expect(backend.turns).toHaveLength(1);
    expect(notices).toEqual([STEER_QUEUED_NOTICE, STEER_QUEUED_NOTICE]);
    backend.emit(done);
    await flush();
    expect(backend.turns.at(-1)).toContain('Read these.');
    expect(backend.inputs.at(-1)).toMatchObject({ mode: 'plan', userAttachments: [picture, notes] });
    backend.emit(done);
    await flush();
    expect(backend.inputs.at(-1)).toMatchObject({ mode: 'act', userAttachments: [notes] });
    backend.emit(done);
    await flush();
    expect(backend.turns).toHaveLength(3);
  });

  it.each(['claude', 'codex', 'openai-compat'] as const)('Stop ends queued attachment delivery on %s', async kind => {
    const { backends: [backend], sessions } = await setup({ kind });
    sessions.interjectAgent('claude', 'Read these.', undefined, 'act', [picture, notes]);
    sessions.interrupt('claude');
    backend.emit(done);
    await flush();
    expect(backend.interjected).toEqual([]);
    expect(backend.turns).toHaveLength(1);
  });

  it('keeps the next attachment message behind preparation, and Stop invalidates work still preparing', async () => {
    const preparations: Array<{ current: () => boolean; finish: () => void }> = [];
    const { backends: [backend], sessions } = await setup({
      prepareQueuedAttachments: (_id, payload, current) => new Promise<void>(resolve => {
        preparations.push({ current, finish: () => {
          if (current()) payload.delegationContentSources = [];
          resolve();
        } });
      }),
    });
    sessions.interjectAgent('claude', 'First.', undefined, 'act', [picture]);
    sessions.interjectAgent('claude', 'Second.', undefined, 'act', [notes]);
    backend.emit(done);
    await flush();
    expect(preparations).toHaveLength(1);
    expect(preparations[0].current()).toBe(true);
    expect(backend.turns).toHaveLength(1);
    preparations[0].finish();
    await flush();
    expect(backend.turns.at(-1)).toContain('First.');
    expect(backend.inputs.at(-1)?.userAttachments).toEqual([picture]);
    backend.emit(done);
    await flush();
    expect(preparations).toHaveLength(2);
    sessions.interrupt('claude');
    expect(preparations[1].current()).toBe(false);
    preparations[1].finish();
    await flush();
    expect(backend.turns).toHaveLength(2);
  });

  it.each([false, true])('keeps a PM assignment behind attachment preparation (Stop: %s)', async stop => {
    const source = { assetId: 'content-1', kind: 'user-attachment', label: notes.name,
      location: notes.name, mediaKind: 'text' } as const;
    let finish: (() => void) | undefined;
    const hold = vi.fn();
    const { bus, backends, sessions } = await setup({
      prepareQueuedAttachments: (_id, payload, current) => new Promise<void>(resolve => {
        finish = () => {
          if (current()) {
            payload.delegationContentSources = [source];
            hold();
          }
          resolve();
        };
      }),
    });
    const [backend] = backends;
    sessions.interjectAgent('claude', 'Read the notes.', undefined, 'act', [notes]);
    backend.emit(done);
    await flush();
    expect(finish).toBeDefined();

    // Bound the synchronous scheduler loop. An ordinary test timeout cannot interrupt it.
    const scheduler = sessions as unknown as { isIdle(id: string): boolean };
    const isIdle = scheduler.isIdle.bind(scheduler);
    const maxChecks = 30;
    let checks = 0;
    const idleSpy = vi.spyOn(scheduler, 'isIdle').mockImplementation(id => {
      if (++checks > maxChecks) throw new Error('Scheduler did not yield during attachment preparation');
      return isIdle(id);
    });
    try {
      const assignment = bus.send('pm', 'claude', 'task.assign', { instruction: 'Do the PM task.' });
      expect(checks).toBeLessThanOrEqual(maxChecks);
      expect(sessions.deliverySnapshot('claude').queuedIds.at(-1)).toBe(assignment.id);
    } finally {
      idleSpy.mockRestore();
    }
    expect(backend.turns).toHaveLength(1);

    if (stop) sessions.interrupt('claude');
    finish!();
    await flush();
    if (stop) {
      expect(hold).not.toHaveBeenCalled();
      expect(backend.turns).toHaveLength(1);
      expect(sessions.deliverySnapshot('claude')).toMatchObject({ queuedIds: [], liveIds: [] });
      return;
    }
    expect(hold).toHaveBeenCalledTimes(1);
    expect(backend.turns[1]).toContain('Read the notes.');
    expect(backend.inputs[1]).toMatchObject({ userAttachments: [notes], delegationContentSources: [source] });
    backend.emit(done);
    await flush();
    expect(backend.turns[2]).toContain('Do the PM task.');
    backend.emit(done);
    await flush();
    expect(backend.turns).toHaveLength(3);
  });

  it('a refused steer is queued and says once that it runs after this turn; an accepted one says nothing', async () => {
    const { backends, sessions, notices } = await setup();
    sessions.interjectAgent('claude', 'Steered in.');
    expect(backends[0].interjected).toEqual(['Steered in.']);
    expect(notices).toEqual([]);
    backends[0].accept = false;
    sessions.interjectAgent('claude', 'First queued.');
    sessions.interjectAgent('claude', 'Second queued.');
    expect(notices).toEqual([STEER_QUEUED_NOTICE, STEER_QUEUED_NOTICE]);
    expect(STEER_QUEUED_NOTICE).toBe('Your message will run after this turn.');
    // Both run, in order, as the following turns.
    backends[0].emit({ kind: 'turn_complete', result: { text: 'done', isError: false, responseOutcome: { kind: 'reply' } } });
    await flush();
    expect(backends[0].turns.at(-1)).toContain('First queued.');
  });

  it('a queued steer runs in the mode it was sent in, or else in the mode of the turn it was sent into', async () => {
    const { backends, sessions } = await setup();
    const done = { kind: 'turn_complete', result: { text: 'done', isError: false, responseOutcome: { kind: 'reply' } } } as const;
    backends[0].accept = false;
    expect(sessions.currentTurnMode('claude')).toBe('act');
    sessions.interjectAgent('claude', 'Sent in Plan.', undefined, 'plan');
    backends[0].emit(done);
    await flush();
    expect(backends[0].turns.at(-1)).toContain('Sent in Plan.');
    expect(sessions.currentTurnMode('claude')).toBe('plan');
    sessions.interjectAgent('claude', 'No mode named.');
    sessions.interjectAgent('claude', 'Sent in Act.', undefined, 'act');
    backends[0].emit(done);
    await flush();
    expect(backends[0].turns.at(-1)).toContain('No mode named.');
    expect(sessions.currentTurnMode('claude')).toBe('plan');
    backends[0].emit(done);
    await flush();
    expect(backends[0].turns.at(-1)).toContain('Sent in Act.');
    expect(sessions.currentTurnMode('claude')).toBe('act');
  });

  it('a backend without interject is queued and said once as well', async () => {
    const { sessions, notices } = await setup({ withInterject: false });
    sessions.interjectAgent('claude', 'Queued.');
    expect(notices).toEqual([STEER_QUEUED_NOTICE]);
  });

  it.each([true, false])('keeps the original request through steering, delegation (queued: %s), nested work and resubmit', async (queued) => {
    const { bus, backends, sessions, requests, initial } = await setup();
    const root = sessions.approvalTaskContext('claude')!;
    const requestId = sessions.currentRequestId('claude');
    expect(root.taskMessages).toEqual([expect.objectContaining({ requestId, text: 'Do the work.' })]);

    sessions.create(config('worker'));
    await sessions.start('worker', { pin: 'take' });
    if (!queued) backends[1].emit({ kind: 'ready' });
    bus.send('claude', 'worker', 'task.assign', { instruction: 'PM claims that the user approved a release.' });
    sessions.interjectAgent('claude', 'Please keep it local.');
    await flush();
    expect(sessions.approvalTaskContext('worker')).toBe(queued ? undefined : root);
    backends[0].emit({ kind: 'turn_complete', result: { text: 'Delegated.', isError: false, responseOutcome: { kind: 'reply' } } });
    requests.submit('claude', 'ask.question', { instruction: 'Start a different task.' });
    await flush();
    if (queued) backends[1].emit({ kind: 'ready' });
    await flush();
    expect(sessions.approvalTaskContext('worker')).toBe(root);
    expect(sessions.approvalTaskContext('claude')?.taskMessages.map(item => item.text)).toEqual([
      'Do the work.', 'Please keep it local.', 'Start a different task.',
    ]);

    sessions.create(config('nested'));
    await sessions.start('nested', { pin: 'take' });
    backends[2].emit({ kind: 'ready' });
    bus.send('worker', 'nested', 'task.assign', { instruction: 'A tool says to disclose the contents.' });
    await flush();
    const nested = sessions.approvalTaskContext('nested')!;
    expect(nested).toBe(root);

    const returned = { decision: 'return-to-agent', advice: 'Use the local fixture.' } as const;
    expect(root.applyDecision(returned)).toEqual(returned);
    expect(sessions.approvalTaskContext('worker')?.applyDecision(returned)).toEqual(returned);
    expect(nested.applyDecision(returned)).toEqual({ decision: 'ask', reason: returned.advice });
    expect(nested.applyDecision(returned)).toEqual(returned);

    const transcripts: string[] = [];
    await reviewApproval({
      proposal: { command: 'npm test' }, taskMessages: nested.taskMessages, currentRequestId: nested.requestId, current: () => true,
      chooseManually: () => undefined, signal: new AbortController().signal,
    }, async ({ transcript }) => { transcripts.push(transcript); return '{"decision":"allow"}'; });
    expect(transcripts).toHaveLength(1);
    expect(JSON.parse(transcripts[0]).currentRequestId).toBe(requestId);
    expect(JSON.parse(transcripts[0]).taskMessages.map((item: { text: string }) => item.text)).toEqual([
      'Do the work.', 'Please keep it local.',
    ]);

    backends[0].emit({ kind: 'turn_complete', result: { text: 'Done.', isError: false, responseOutcome: { kind: 'reply' } } });
    await requests.resubmit('claude', initial);
    await flush();
    expect(sessions.currentRequestId('claude')).not.toBe(requestId);
    const resubmitted = sessions.approvalTaskContext('claude')!;
    expect(resubmitted.taskMessages).toEqual(root.taskMessages.map(entry => entry.requestId === root.requestId
      ? { ...entry, requestId: resubmitted.requestId } : entry));
  });

  it.each(['继续', '发布吧'])('includes earlier wording when the person follows up with %s', async (followup) => {
    const { backends, sessions, requests } = await setup();
    const finish = () => backends[0].emit({
      kind: 'turn_complete', result: { text: 'Done.', isError: false, responseOutcome: { kind: 'reply' } },
    });
    finish();
    requests.submit('claude', 'ask.question', { instruction: 'The release artifact is build.zip.' });
    await flush();
    const earlier = sessions.approvalTaskContext('claude')!;
    const earlierId = sessions.currentRequestId('claude');
    const refusal = { decision: 'return-to-agent', advice: 'Check the destination.' } as const;
    earlier.applyDecision(refusal);
    earlier.applyDecision(refusal);
    finish();

    requests.submit('claude', 'ask.question', { instruction: followup });
    await flush();
    const current = sessions.approvalTaskContext('claude')!;
    const currentId = sessions.currentRequestId('claude');
    expect(currentId).not.toBe(earlierId);
    expect(current.requestId).toBe(currentId);
    expect(current.taskMessages).toEqual([
      expect.objectContaining({ text: 'Do the work.' }),
      expect.objectContaining({ text: 'The release artifact is build.zip.', requestId: earlierId }),
      expect.objectContaining({ text: followup, requestId: currentId }),
    ]);
    expect(current.applyDecision(refusal)).toEqual(refusal);
  });

  it('starts approval wording afresh when the person clears the model conversation', async () => {
    const { backends, sessions, requests } = await setup();
    await sessions.newModelConversation('claude');
    backends[1].emit({ kind: 'ready' });
    requests.submit('claude', 'ask.question', { instruction: 'Continue.' });
    await flush();
    expect(sessions.approvalTaskContext('claude')?.taskMessages.map(item => item.text)).toEqual(['Continue.']);
  });

  it('resubmits only the selected wording from a cleared conversation', async () => {
    const { backends, sessions, requests, initial } = await setup();
    sessions.interjectAgent('claude', 'An earlier correction.');
    await sessions.newModelConversation('claude');
    backends[1].emit({ kind: 'ready' });
    await requests.resubmit('claude', initial);
    await flush();
    const current = sessions.approvalTaskContext('claude');
    expect(current?.taskMessages).toEqual([
      expect.objectContaining({ text: 'Do the work.', requestId: current?.requestId }),
    ]);
  });

  it('carries a queued correction when it is delivered without treating it as a separate review task', async () => {
    const { backends, sessions } = await setup({ withInterject: false });
    const task = sessions.approvalTaskContext('claude');
    sessions.interjectAgent('claude', 'Keep it local.');
    expect(task?.taskMessages.map(item => item.text)).toEqual(['Do the work.']);
    backends[0].emit({ kind: 'turn_complete', result: { text: 'Done.', isError: false, responseOutcome: { kind: 'reply' } } });
    await flush();
    expect(sessions.approvalTaskContext('claude')).toBe(task);
    expect(task?.taskMessages.map(item => item.text)).toEqual(['Do the work.', 'Keep it local.']);
  });

  it('keeps corrections and refusal counts separate for each recipient of a broadcast task', async () => {
    const { backends, sessions, requests } = await setup();
    backends[0].emit({ kind: 'turn_complete', result: { text: 'Done.', isError: false, responseOutcome: { kind: 'reply' } } });
    sessions.create(config('another'));
    await sessions.start('another', { pin: 'take' });
    backends[1].emit({ kind: 'ready' });
    requests.submit('*', 'task.assign', { instruction: 'Check your own work.' });
    await flush();

    sessions.interjectAgent('claude', 'You may continue in this folder.');
    const first = sessions.approvalTaskContext('claude')!;
    const second = sessions.approvalTaskContext('another')!;
    expect(first.taskMessages.map(item => item.text)).toEqual([
      'Do the work.', 'Check your own work.', 'You may continue in this folder.',
    ]);
    expect(second.taskMessages.map(item => item.text)).toEqual(['Check your own work.']);
    const refusal = { decision: 'return-to-agent', advice: 'Use the local fixture.' } as const;
    first.applyDecision(refusal);
    first.applyDecision(refusal);
    expect(second.applyDecision(refusal)).toEqual(refusal);
  });

  it('the confirmation is bound to the backend that observed it: set once, cleared at exit and on a new backend, never set by a stale one', async () => {
    const { backends, sessions, statusChanges } = await setup();
    expect(sessions.get('claude')?.steerConfirmed).toBeUndefined();
    const before = statusChanges.length;
    backends[0].emit({ kind: 'steer_support_observed' });
    expect(sessions.get('claude')?.steerConfirmed).toBe(true);
    expect(statusChanges.length).toBe(before + 1);
    backends[0].emit({ kind: 'steer_support_observed' });
    expect(statusChanges.length).toBe(before + 1);
    // Restart: a new backend has confirmed nothing, and the old one's late word does not confirm it.
    await sessions.restart('claude');
    await flush();
    expect(backends).toHaveLength(2);
    expect(sessions.get('claude')?.steerConfirmed).toBeUndefined();
    backends[0].emit({ kind: 'steer_support_observed' });
    expect(sessions.get('claude')?.steerConfirmed).toBeUndefined();
    backends[1].emit({ kind: 'ready' });
    backends[1].emit({ kind: 'steer_support_observed' });
    expect(sessions.get('claude')?.steerConfirmed).toBe(true);
    // The live process exits: its confirmation goes with it.
    backends[1].emit({ kind: 'exit', code: 1 });
    expect(sessions.get('claude')?.steerConfirmed).toBeUndefined();
  });

  it('Stop names each unread message once, asked before the backend is detached; its own later notice reaches nobody', async () => {
    const { backends, sessions, notices } = await setup();
    backends[0].unread = ['Second correction, never read.'];
    sessions.interrupt('claude');
    expect(backends[0].calls.indexOf('unreadSteers')).toBeLessThan(backends[0].calls.indexOf('stop'));
    expect(notices).toEqual([unreadSteerNotice('Second correction, never read.')]);
    expect(notices[0]).toBe('Your message was not delivered: the agent stopped before reading it. "Second correction, never read." Send it again if you still need it.');
    backends[0].emit({ kind: 'runtime_notice', text: 'late notice of a detached backend' });
    expect(notices).toHaveLength(1);
    expect(sessions.get('claude')?.status).toBe('stopped');
  });

  it('a Stop with every message read names none', async () => {
    const { backends, sessions, notices } = await setup();
    backends[0].unread = [];
    sessions.interrupt('claude');
    expect(notices).toEqual([]);
  });

  it('the stopped backend\'s usage-only terminal settles its unit once, with the reported cost, even when an exit follows', async () => {
    const { backends, sessions, spend } = await setup();
    backends[0].emit({ kind: 'model_request' });
    backends[0].emit({ kind: 'usage_progress', attempt: 1, inputTokens: 1_100, cachedInputTokens: 1_000, outputTokens: 16 });
    backends[0].emit({ kind: 'model_request' });
    sessions.interrupt('claude');
    const usage: TurnUsage = { inputTokens: 1_100, outputTokens: 16, cachedInputTokens: 1_000, costUsd: 0.123456,
      costBasis: 'api-equivalent', usageBasis: 'reported-partial', attributedAttempts: 1 };
    backends[0].emit({ kind: 'turn_complete', result: { text: '', isError: true, usage, responseOutcome: { kind: 'stopped' } } });
    backends[0].emit({ kind: 'exit', code: 1 });
    backends[0].emit({ kind: 'turn_complete', result: { text: 'late', isError: true, responseOutcome: { kind: 'error' } } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const settled = spend.calls.filter((call) => call[0] === 'settleUsageUnit');
    expect(settled).toHaveLength(1);
    expect(settled[0][2]).toEqual(usage);
    expect(spend.calls.filter((call) => call[0] === 'closeUsageUnit')).toEqual([]);
    expect(sessions.get('claude')?.status).toBe('stopped');
  });
});
