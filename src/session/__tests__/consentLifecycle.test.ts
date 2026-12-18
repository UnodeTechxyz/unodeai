import { describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { AgentBackend, BackendEvent, BackendEventHandler } from '../../backend/AgentBackend';
import { AgentConfig } from '../../types';

function config(id: string): AgentConfig {
  return {
    id,
    name: id,
    role: 'pm',
    skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'ANTHROPIC_API_KEY' },
    model: 'claude-sonnet-4-5',
    systemPrompt: '',
    autoApprove: true,
    allowedTools: [],
    backend: 'claude',
  };
}

class ConsentBackend implements AgentBackend {
  readonly agentId: string;
  pid = 42;
  private handler: BackendEventHandler | undefined;
  private resolveDecision: (() => void) | undefined;
  private rejectDecision: ((error: Error) => void) | undefined;
  private alive = false;

  constructor(agentId: string) {
    this.agentId = agentId;
  }

  onEvent(handler: BackendEventHandler): () => void {
    this.handler = handler;
    return () => { this.handler = undefined; };
  }

  async start(): Promise<void> {
    // This acknowledgement is sent at the moment the host-owned modal is open, before the human
    // has answered.  It deliberately keeps this promise pending until allow/deny below.
    this.emit({
      kind: 'consent_required',
      message: 'Consent required to contact api.anthropic.com. Respond to the open UnodeAi network-consent dialog to continue this agent.',
    });
    await new Promise<void>((resolve, reject) => {
      this.resolveDecision = resolve;
      this.rejectDecision = reject;
    });
    this.alive = true;
    this.emit({ kind: 'ready' });
  }

  allow(): void { this.resolveDecision?.(); }
  deny(): void { this.rejectDecision?.(new Error('Network egress to api.anthropic.com was declined — no prompt or code was sent.')); }
  exitBeforeReady(): void {
    this.rejectDecision?.(new Error('The process exited.'));
    this.emit({ kind: 'exit', code: 1 });
  }
  sendUserTurn = vi.fn<AgentBackend['sendUserTurn']>();
  async stop(): Promise<void> { this.alive = false; this.emit({ kind: 'exit', code: 0 }); }
  isAlive(): boolean { return this.alive; }

  private emit(event: BackendEvent): void { this.handler?.(event); }
}

class ReadyBackend implements AgentBackend {
  readonly agentId: string;
  private handler: BackendEventHandler | undefined;

  constructor(agentId: string) { this.agentId = agentId; }
  onEvent(handler: BackendEventHandler): () => void { this.handler = handler; return () => { this.handler = undefined; }; }
  async start(): Promise<void> { this.handler?.({ kind: 'ready' }); }
  sendUserTurn(): void {}
  async stop(): Promise<void> { this.handler?.({ kind: 'exit', code: 0 }); }
  isAlive(): boolean { return true; }
}

function setup() {
  const backends = new Map<string, ConsentBackend | ReadyBackend>();
  const manager = new SessionManager(5, new MessageBus(), {
    createBackend: (agent) => {
      const backend = agent.id === 'consent' ? new ConsentBackend(agent.id) : new ReadyBackend(agent.id);
      backends.set(agent.id, backend);
      return backend;
    },
    resolveEnv: async () => ({}),
  });
  return { manager, backends };
}

describe('SessionManager egress-consent start lifecycle (B6)', () => {
  it('returns an actionable consent_required state instead of leaving an unanswered modal in starting', async () => {
    const { manager, backends } = setup();
    manager.create(config('consent'));

    const started = await manager.start('consent', { pin: 'take' });

    expect(started.status).toBe('consent_required');
    expect(started.consentMessage).toContain('Respond to the open UnodeAi network-consent dialog');
    expect(manager.isRunning('consent')).toBe(true); // retains its concurrency slot while the decision is open
    expect(manager.getRunningCount()).toBe(1);
    expect(backends.get('consent')).toBeInstanceOf(ConsentBackend);
  });

  it('keeps the established rejected-consent outcome: terminal error, never a silent pending session', async () => {
    const { manager, backends } = setup();
    manager.create(config('consent'));
    await manager.start('consent', { pin: 'take' });

    (backends.get('consent') as ConsentBackend).deny();

    await vi.waitFor(() => {
      expect(manager.get('consent')).toMatchObject({
        status: 'error',
        errorMessage: expect.stringContaining('declined'),
      });
    });
  });

  it('terminates the queued chat turn with the refusal reason and starts the next message as a fresh turn', async () => {
    const bus = new MessageBus();
    const backends: ConsentBackend[] = [];
    const manager = new SessionManager(5, bus, {
      createBackend: (agent) => {
        const backend = new ConsentBackend(agent.id);
        backends.push(backend);
        return backend;
      },
      resolveEnv: async () => ({}),
    });
    manager.create(config('consent'));
    await manager.start('consent', { pin: 'take' });
    const first = bus.send('user', 'consent', 'ask.question', { instruction: 'first request' });
    const backendsAtRefusal: Array<AgentBackend | undefined> = [];
    bus.onType('system.error', () => { backendsAtRefusal.push(manager.getBackend('consent')); });

    backends[0].deny();
    await vi.waitFor(() => expect(manager.get('consent')?.status).toBe('error'));
    const refusal = bus.query({ type: 'system.error' }).find((message) => message.correlationId === first.id);
    expect(refusal?.payload).toMatchObject({
      instruction: expect.stringContaining('declined'),
      metadata: { isError: true, startRefused: true },
    });
    expect(backendsAtRefusal).toEqual([backends[0]]);

    bus.send('user', 'consent', 'ask.question', { instruction: 'second request' });
    await vi.waitFor(() => expect(backends).toHaveLength(2));
    expect(manager.get('consent')?.status).toBe('consent_required');
  });

  it('settles each queued correlation once when the consent-pending backend exits', async () => {
    const bus = new MessageBus();
    const backends: ConsentBackend[] = [];
    const manager = new SessionManager(5, bus, {
      createBackend: (agent) => {
        const backend = new ConsentBackend(agent.id);
        backends.push(backend);
        return backend;
      },
      resolveEnv: async () => ({}),
    });
    manager.create(config('consent'));
    expect((await manager.start('consent', { pin: 'take' })).status).toBe('consent_required');
    const first = bus.send('user', 'consent', 'ask.question', { instruction: 'first request' });
    const second = bus.send('user', 'consent', 'ask.question', { instruction: 'second request' }, 'normal', 'second-correlation');
    const observations: Array<{ backend: AgentBackend | undefined; stop: string | undefined }> = [];
    bus.onType('system.error', () => {
      observations.push({ backend: manager.getBackend('consent'), stop: manager.get('consent')?.stopEvidence?.state });
    });

    backends[0].exitBeforeReady();
    await Promise.resolve();
    const refusals = bus.query({ from: 'consent', type: 'system.error' });
    expect(refusals.map(reply => reply.correlationId)).toEqual([first.id, second.correlationId]);
    for (const reply of refusals) expect(reply.payload.metadata).toMatchObject({ isError: true, startRefused: true });
    expect(observations).toEqual([
      { backend: backends[0], stop: 'unconfirmed' },
      { backend: backends[0], stop: 'unconfirmed' },
    ]);
    expect(manager.get('consent')).toMatchObject({ status: 'stopped', consentMessage: undefined });
    expect(manager.getBackend('consent')).toBeUndefined();
    expect(backends[0].sendUserTurn).not.toHaveBeenCalled();

    bus.send('user', 'consent', 'ask.question', { instruction: 'retry request' });
    await vi.waitFor(() => expect(manager.get('consent')?.status).toBe('consent_required'));
    expect(backends).toHaveLength(2);
    backends[1].allow();
    await vi.waitFor(() => expect(backends[1].sendUserTurn).toHaveBeenCalledOnce());
    expect(backends[1].sendUserTurn.mock.calls[0][0]).toContain('retry request');
    expect(bus.query({ from: 'consent', type: 'system.error' })).toEqual(refusals);
    await manager.stop('consent');
    bus.dispose();
  });

  it('Stop finishes immediately while consent is pending', async () => {
    const { manager } = setup();
    manager.create(config('consent'));
    await manager.start('consent', { pin: 'take' });

    await manager.stop('consent');

    expect(manager.get('consent')?.status).toBe('stopped');
    expect(manager.isRunning('consent')).toBe(false);
  });

  it('allows a slow-reading user to approve later and complete the same start', async () => {
    vi.useFakeTimers();
    try {
      const { manager, backends } = setup();
      manager.create(config('consent'));
      await manager.start('consent', { pin: 'take' });

      // No human-decision timer exists.  Advancing a long time cannot turn a still-open consent into an error.
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(manager.get('consent')?.status).toBe('consent_required');

      (backends.get('consent') as ConsentBackend).allow();
      await Promise.resolve();
      await Promise.resolve();

      expect(manager.get('consent')).toMatchObject({ status: 'idle' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets startAll continue to the rest of the crew while the first agent awaits consent', async () => {
    const { manager } = setup();
    manager.create(config('consent'));
    manager.create(config('ready'));

    await manager.startAll();

    expect(manager.get('consent')?.status).toBe('consent_required');
    expect(manager.get('ready')?.status).toBe('idle');
  });

  it('waits for managed-integration preparation before constructing the backend', async () => {
    let release!: () => void;
    const preparing = new Promise<void>((resolve) => { release = resolve; });
    const createBackend = vi.fn((agent: AgentConfig) => new ReadyBackend(agent.id));
    const manager = new SessionManager(5, new MessageBus(), {
      createBackend,
      resolveEnv: async () => ({}),
      prepareBackendStart: () => preparing,
    });
    manager.create(config('ready'));

    const start = manager.start('ready', { pin: 'take' });
    await Promise.resolve();
    expect(manager.get('ready')?.status).toBe('starting');
    expect(createBackend).not.toHaveBeenCalled();

    release();
    await start;
    expect(createBackend).toHaveBeenCalledOnce();
    expect(manager.get('ready')?.status).toBe('idle');
  });
});
