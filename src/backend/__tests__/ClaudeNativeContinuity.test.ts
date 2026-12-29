import { handoffFixture } from './handoffFixture';
import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { TranscriptClaudeBackend as ClaudeHeadlessBackend } from './TranscriptClaudeBackend';
import { SessionManager } from '../../session/SessionManager';
import { conversationNotRestoredNotice, LEGACY_CLAUDE_NOTICE } from '../../session/ConversationNotRestored';
import { MessageBus } from '../../bus/MessageBus';
import type { AgentConfig } from '../../types';
import type { BackendEvent, ConversationSnapshot, AgentBackend } from '../AgentBackend';

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'claude-1',
    name: 'Claude Dev',
    role: 'developer',
    skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'ANTHROPIC_API_KEY' },
    model: 'claude-sonnet-4-5',
    systemPrompt: 'Follow the role.\n\n<project_context>\nold rules\n</project_context>',
    autoApprove: true,
    allowedTools: [],
    backend: 'claude',
    workingDirectory: process.cwd(),
    ...overrides,
  };
}

function fakeSpawn() {
  const calls: Array<{ cmd: string; args: string[]; options?: Record<string, any> }> = [];
  const fn = (cmd: string, args: string[], options?: Record<string, any>) => {
    calls.push({ cmd, args, options });
    const proc = new EventEmitter() as any;
    proc.pid = 1234;
    proc.exitCode = null;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdout.setEncoding = () => undefined;
    proc.stderr.setEncoding = () => undefined;
    proc.stdin = { write: () => true, end: () => undefined };
    proc.kill = () => {
      proc.exitCode = 0;
      proc.emit('exit', 0);
      return true;
    };
    setTimeout(() => proc.emit('spawn'), 0);
    return proc;
  };
  return { fn, calls };
}

describe('S1a native continuity', () => {
  const nativeId = '74db4531-fd99-4cc2-b426-52b8a4bf5c61';
  const otherId = '74db4531-fd99-4cc2-b426-52b8a4bf5c62';
  const firstModel = 'claude-sonnet-5-5';
  const nextModel = 'claude-opus-5-5';
  const init = (sessionId = nativeId, model = firstModel) => ({ type: 'system', subtype: 'init', session_id: sessionId, model });
  const terminal = { type: 'result', subtype: 'success', result: 'done' };
  const make = (model = firstModel, early = false, unconfirmedStop = false) => {
    let child: any;
    const transport = fakeSpawn();
    const packets: Array<{ uuid: string }> = [];
    const backend = new ClaudeHeadlessBackend(makeConfig({ model }), undefined, undefined, {
      resolveClaudeLaunch: async () => ({ executable: process.execPath, shell: false }),
      spawn: (...args) => {
        const proc = transport.fn(...args);
        child = proc;
        if (early) queueMicrotask(() => proc.stdout.emit('data', JSON.stringify(init(nativeId, model)) + '\n'));
        proc.stdin.write = (text: string) => { packets.push(JSON.parse(text)); return true; };
        return proc;
      },
      terminateProcessTree: async proc => { proc.kill(); return unconfirmedStop ? { status: 'unknown', detail: 'fixture could not observe tree stop' } : { status: 'confirmed-stopped' }; },
    });
    const events: BackendEvent[] = [];
    backend.onEvent(event => events.push(event));
    return { backend, transport, packets, events, exit: (code: number) => { child.exitCode = code; child.emit('exit', code); }, receive: (event: unknown) => (backend as any).handleEvent(event) as Promise<void> };
  };
  const restored = (): ConversationSnapshot => ({
    version: 4, backend: 'claude', messages: [], hostTurnState: 'complete',
    claudeNative: { sessionId: nativeId, confirmedModel: firstModel },
  });

  it.each([true, false])('S1b Claude requires matching read and valid init: read-first=%s', async readFirst => {
    const h = make();
    const f = handoffFixture('claude');
    await h.backend.start({}, { pin: 'take' });
    try {
      h.backend.sendUserTurn('new instruction', { handoff: f.handoff, inlineHandoffRecovery: 'recovery' });
      expect(JSON.stringify(h.packets[0])).toContain(JSON.stringify('recovery\n\n' + f.handoff.preview + '\n\nnew instruction').slice(1,-1));
      expect(f.receipt).not.toHaveBeenCalled();
      await h.receive({ type: 'command_lifecycle', state: 'started', command_uuid: 'unrelated' });
      expect(f.receipt).not.toHaveBeenCalled();
      const read = { type: 'command_lifecycle', state: 'started', command_uuid: h.packets[0].uuid };
      await h.receive(readFirst ? read : init());
      expect(f.receipt).not.toHaveBeenCalled();
      await h.receive(readFirst ? init() : read);
      expect(f.receipt).toHaveBeenCalledExactlyOnceWith(f.expected);
      await h.receive({ type: 'result', subtype: 'success', result: '' });
      expect(h.packets).toHaveLength(1);
    } finally { await h.backend.stop(); }
  });

  it('S1b Claude missing read is uncertain, never a blank retry', async () => {
    const h = make();
    const f = handoffFixture('claude');
    await h.backend.start({}, { pin: 'take' });
    try {
      h.backend.sendUserTurn('new instruction', { handoff: f.handoff });
      await h.receive(init());
      await h.receive({ type: 'result', subtype: 'success', result: '' });
      expect(f.receipt).toHaveBeenCalledExactlyOnceWith({ ...f.expected, disposition: 'uncertain' });
      expect(h.packets).toHaveLength(1);
    } finally { await h.backend.stop(); }
  });

  it('S1b Claude rechecks at packet write and preserves the next first-turn prompt', async () => {
    const h = make();
    const f = handoffFixture('claude', () => false);
    await h.backend.start({}, { pin: 'take' });
    try {
      h.backend.sendUserTurn('refused', { handoff: f.handoff });
      expect(h.packets).toHaveLength(0);
      expect(f.receipt).toHaveBeenCalledExactlyOnceWith({ ...f.expected, disposition: 'not-handed' });
      h.backend.sendUserTurn('separate send');
      expect(h.packets).toHaveLength(1);
      expect(JSON.stringify(h.packets[0])).toContain('Follow the role.');
      expect(JSON.stringify(h.packets[0])).not.toContain('Previous dialogue.');
      await h.receive(init());
      await h.receive(terminal);
    } finally { await h.backend.stop(); }
  });

  it('captures a valid late init once independently of ready, never a malformed ID', async () => {
    const h = make();
    await h.backend.start({}, { pin: 'take' });
    try {
      expect(h.events.some(event => event.kind === 'ready')).toBe(true);
      await h.receive(init('invalid'));
      expect(h.backend.snapshot()?.claudeNative).toBeUndefined();
      h.backend.sendUserTurn('first');
      await h.receive(init());
      await h.receive(init());
      expect(h.events.filter(event => event.kind === 'nativeIdentity')).toEqual([
        { kind: 'nativeIdentity', native: { sessionId: nativeId, confirmedModel: firstModel } },
      ]);
      expect(h.events.filter(event => event.kind === 'log' && event.line.startsWith('[claude-native]'))).toEqual([
        { kind: 'log', stream: 'stdout', line: `[claude-native] sessionId=${nativeId} model=${firstModel} requested=${firstModel}` },
      ]);
      await h.receive(terminal);
      expect(h.backend.snapshot()?.claudeNative).toEqual(restored().claudeNative);
    } finally { await h.backend.stop(); }
  });

  it('captures init even before readiness and never repeats confirmation', async () => {
    const h = make(firstModel, true);
    await h.backend.start({}, { pin: 'take' });
    try {
      const kinds = h.events.map(event => event.kind);
      expect(kinds.indexOf('nativeIdentity')).toBeGreaterThanOrEqual(0);
      expect(kinds.indexOf('nativeIdentity')).toBeLessThan(kinds.indexOf('ready'));
      await h.receive(init());
      expect(h.events.filter(event => event.kind === 'nativeIdentity')).toHaveLength(1);
    } finally { await h.backend.stop(); }
  });

  it('an exited replacement cannot claim native continuity or retry its packet', async () => {
    const h = make(nextModel);
    expect(h.backend.restore(restored())).toBe(true);
    await h.backend.start({}, { pin: 'take' });
    h.backend.sendUserTurn('explicit');
    h.exit(17);
    await vi.waitFor(() => expect(h.events.some(event => event.kind === 'nativeResumeFailed')).toBe(true));
    expect(h.packets).toHaveLength(1);
    expect(h.transport.calls).toHaveLength(1);
    expect(h.backend.snapshot()?.claudeNative).toEqual(restored().claudeNative);
  });

  it('checks exact resume argv, model and gates and permits only one packet before confirmation', async () => {
    const h = make(nextModel);
    expect(h.backend.restore(restored())).toBe(true);
    await h.backend.start({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' }, { pin: 'take' });
    try {
      expect(h.transport.calls[0].options?.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
      const args = h.transport.calls[0].args;
      expect(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2)).toEqual(['--resume', nativeId]);
      expect(args.filter(arg => arg === '--model')).toHaveLength(1);
      expect(args[args.indexOf('--model') + 1]).toBe(nextModel);
      expect(args).toEqual(expect.arrayContaining(['-p', '--input-format', '--output-format', 'stream-json', '--replay-user-messages', '--settings']));
      expect(args).not.toEqual(expect.arrayContaining(['--continue']));
      expect(args).not.toContain('--fork-session');
      expect(args).not.toContain('--session-id');
      expect(args).not.toContain('--no-session-persistence');
      h.backend.sendUserTurn('explicit');
      h.backend.sendUserTurn('not yet');
      expect(h.packets).toHaveLength(1);
      expect(h.packets[0].uuid).toMatch(/^[0-9a-f-]{36}$/);
      expect(h.backend.nativeResumePending()).toBe(true);
      await h.receive(init(nativeId, nextModel));
      expect(h.backend.nativeResumePending()).toBe(false);
      expect(h.backend.snapshot()?.claudeNative).toEqual({ sessionId: nativeId, confirmedModel: nextModel });
      await h.receive(terminal);
    } finally { await h.backend.stop(); }
  });

  it.each(['wrong ID', 'wrong model', 'missing init', 'rejected model'] as const)('fails a resumed turn with %s without falling back or sending again', async kind => {
    const h = make(nextModel);
    h.backend.restore(restored());
    await h.backend.start({}, { pin: 'take' });
    try {
      h.backend.sendUserTurn('explicit');
      if (kind === 'wrong ID') await h.receive(init(otherId, nextModel));
      else if (kind === 'wrong model') await h.receive(init(nativeId, firstModel));
      else if (kind === 'rejected model') await h.receive({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['fixture model rejected'] });
      else await h.receive(terminal);
      expect(h.events).toContainEqual({ kind: 'nativeResumeFailed',
        message: expect.stringContaining('Claude could not confirm resuming the previous conversation with the selected model. Previous chat retained; request may have reached Claude.') });
      expect(h.backend.snapshot()?.claudeNative).toEqual(restored().claudeNative);
      h.backend.sendUserTurn('never submitted');
      expect(h.packets).toHaveLength(1);
      expect(h.transport.calls).toHaveLength(1);
    } finally { await h.backend.stop(); }
  });

  it('holds an unverified legacy or foreign native record and never offers it to Claude', async () => {
    const cfg = makeConfig({ model: firstModel });
    for (const saved of [
      { version: 4, backend: 'claude', messages: [] },
      { ...restored(), conversationIdentity: { conversation: nativeId, identity: { backend: 'claude', connectionId: 'other', destination: 'a'.repeat(64), account: 'native-unobservable' } } },
      { ...restored(), claudeNative: { sessionId: 'malformed', confirmedModel: firstModel } },
    ] as ConversationSnapshot[]) {
      const h = make();
      const manager = new SessionManager(2, new MessageBus(), { createBackend: () => h.backend, resolveEnv: async () => ({}), loadSnapshot: () => saved });
      manager.create(cfg);
      try {
        await expect(manager.start(cfg.id, { pin: 'take' })).rejects.toThrow('request was not sent');
        expect(h.transport.calls).toHaveLength(0);
      } finally { await manager.shutdown(); }
    }
  });

  it('accepts alias echo and canonical resolved family but refuses other families and forms', async () => {
    for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) {
      for (const [observed, accepted] of [
        [alias, true], [`claude-${alias}-5-5`, true],
        [alias === 'opus' ? 'claude-sonnet-5-5' : 'claude-opus-5-5', false],
        [`claude-${alias}-`, false], [`claude-${alias}-5/5`, false],
      ] as const) {
        const h = make(alias);
        h.backend.restore(restored());
        await h.backend.start({}, { pin: 'take' });
        try {
          h.backend.sendUserTurn('first');
          await h.receive(init(nativeId, observed));
          expect(h.events.some(event => event.kind === 'nativeResumeFailed')).toBe(!accepted);
          if (accepted) {
            expect(h.backend.nativeResumePending()).toBe(false);
            expect(h.backend.snapshot()?.claudeNative).toEqual({ sessionId: nativeId, confirmedModel: observed });
            expect(h.events).toContainEqual({ kind: 'log', stream: 'stdout', line: `[claude-native] sessionId=${nativeId} model=${observed} requested=${alias}` });
          }
        } finally { await h.backend.stop(); }
      }
    }
  });

  it('starts legacy chat fresh with one notice and refuses a lost confirmed ID', async () => {
    for (const legacyRecord of [false, true]) {
      const h = sessionFixture(false, false, true);
      const notices: string[] = [];
      h.manager.on('session.conversationNotRestored', event => {
        const notice = conversationNotRestoredNotice(event.data);
        if (notice) notices.push(notice);
      });
      if (legacyRecord) h.store.set(h.config.id, { version: 3, backend: 'claude', messages: [] });
      try {
        await h.first();
        expect(h.launches[0].transport.calls[0].args).not.toContain('--resume');
        expect(h.launches[0].packets).toHaveLength(1);
        expect(notices).toEqual([LEGACY_CLAUDE_NOTICE]);
        await h.manager.stop(h.config.id);
        await h.manager.start(h.config.id, { pin: 'take' });
        expect(h.launches[1].transport.calls[0].args).toEqual(expect.arrayContaining(['--resume', nativeId]));
        expect(notices).toEqual([LEGACY_CLAUDE_NOTICE]);
        await h.manager.stop(h.config.id);
        h.store.delete(h.config.id);
        await expect(h.manager.start(h.config.id, { pin: 'take' })).rejects.toThrow('request was not sent');
        expect(h.launches[2].transport.calls).toHaveLength(0);
        expect(notices).toEqual([LEGACY_CLAUDE_NOTICE]);
      } finally { await h.manager.shutdown(); }
    }
  });

  it('retains a confirmed incomplete native ID across a host reload', async () => {
    const cfg = makeConfig({ model: firstModel });
    const store = new Map<string, ConversationSnapshot>();
    const launches: ReturnType<typeof make>[] = [];
    const open = () => {
      const bus = new MessageBus();
      const manager = new SessionManager(2, bus, {
        createBackend: config => { const h = make(config.model); launches.push(h); return h.backend; },
        resolveEnv: async () => ({}),
        loadSnapshot: id => store.get(id),
        saveSnapshot: (id, saved) => { store.set(id, structuredClone(saved)); },
        clearSnapshot: id => { store.delete(id); },
      });
      manager.create(cfg);
      return { bus, manager };
    };
    const first = open();
    await first.manager.start(cfg.id, { pin: 'take' });
    first.bus.send('user', cfg.id, 'ask.question', { instruction: 'interrupted', mode: 'act' });
    await launches[0].receive(init());
    const before = structuredClone(store.get(cfg.id));
    first.manager.hostExiting();
    await first.manager.shutdown();
    expect(store.get(cfg.id)).toEqual(before);
    const second = open();
    try {
      await second.manager.start(cfg.id, { pin: 'take' });
      expect(launches[1].transport.calls[0].args).toEqual(expect.arrayContaining(['--resume', nativeId, '--model', firstModel]));
      expect(launches[1].packets).toEqual([]);
      second.bus.send('coordinator', cfg.id, 'task.assign', { instruction: 'delegated first packet', mode: 'act' });
      second.bus.send('coordinator', cfg.id, 'agent.message', { message: 'second packet' });
      expect(launches[1].packets).toHaveLength(1);
      expect(JSON.stringify(launches[1].packets[0])).toContain('delegated first packet');
      expect(launches[1].packets).toHaveLength(1);
      await launches[1].receive(init());
      await launches[1].receive(terminal);
      await vi.waitFor(() => expect(launches[1].packets).toHaveLength(2));
      expect(JSON.stringify(launches[1].packets[1])).toContain('second packet');
      await launches[1].receive(terminal);
      expect(store.get(cfg.id)).toMatchObject({ hostTurnState: 'complete', claudeNative: restored().claudeNative });
    } finally { await second.manager.shutdown(); }
  });

  it('reports the immediate native identity write failure without claiming durability', async () => {
    const cfg = makeConfig({ model: firstModel });
    const h = make();
    const bus = new MessageBus();
    const notices: string[] = [];
    const manager = new SessionManager(2, bus, {
      createBackend: () => h.backend, resolveEnv: async () => ({}),
      saveSnapshot: (_id, snapshot) => { if (snapshot.claudeNative) throw new Error('fixture disk failure'); },
    });
    manager.on('session.runtimeNotice', event => notices.push(event.data.text));
    manager.create(cfg);
    try {
      await manager.start(cfg.id, { pin: 'take' });
      bus.send('user', cfg.id, 'ask.question', { instruction: 'first', mode: 'act' });
      await h.receive(init());
      await vi.waitFor(() => expect(notices).toContain('Claude native conversation identity could not be saved. Its future resume is not durable.'));
      expect(h.packets).toHaveLength(1);
    } finally { await manager.shutdown(); }
  });

  it.each(['codex', 'openai-compat'] as const)('pure Builder model edit retains the live %s backend and request-scoped override', async kind => {
    const bus = new MessageBus();
    const selected: string[] = [];
    const taskModels: Array<string | undefined> = [];
    let created = 0, stopped = 0, gone = 0;
    const manager = new SessionManager(2, bus, {
      createBackend: config => {
        created++;
        let handler: ((event: BackendEvent) => void) | undefined;
        const probe: AgentBackend = {
          agentId: config.id, pid: 123, snapshotKind: kind,
          onEvent: next => { handler = next; return () => { handler = undefined; }; },
          start: async () => { handler?.({ kind: 'ready' }); },
          isAlive: () => true, stop: async () => { stopped++; }, abort: () => undefined,
          setModel: model => selected.push(model),
          sendUserTurn: (_text, input) => { taskModels.push(input?.model); handler?.({ kind: 'turn_complete', result: { text: 'done', isError: false } }); },
        };
        return probe;
      },
      resolveEnv: async () => ({}), coordinatorGone: () => { gone++; }, resolveTaskModel: () => 'request-scoped',
    });
    const cfg = makeConfig({ model: firstModel, backend: kind, provider: kind === 'codex' ? { providerId: 'codex', apiKeySecretName: 'CODEX_CLI_AUTH' } : { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' } });
    manager.create(cfg);
    try {
      await manager.start(cfg.id, { pin: 'take' });
      manager.get(cfg.id)!.config = { ...manager.get(cfg.id)!.config, model: nextModel };
      await manager.configEdited(cfg.id, { backendKindChanged: false, executionChanged: true, modelOnly: true });
      expect([created, stopped, gone]).toEqual([1, 0, 0]);
      expect(selected).toEqual([nextModel]);
      bus.send('user', cfg.id, 'ask.question', { instruction: 'scoped', mode: 'act' });
      expect(taskModels).toEqual(['request-scoped']);
      expect(manager.get(cfg.id)!.config.model).toBe(nextModel);
    } finally { await manager.shutdown(); }
  });

  function sessionFixture(unconfirmedStop = false, workingDirectoryChanges = false, legacy = false) {
    let directoryResolutions = 0;
    const store = new Map<string, ConversationSnapshot>();
    const launches: ReturnType<typeof make>[] = [];
    const bus = new MessageBus();
    const manager = new SessionManager(2, bus, {
      createBackend: config => { const h = make(config.model, false, unconfirmedStop); launches.push(h); return h.backend; },
      resolveEnv: async () => ({}),
      resolveWorkingDirectory: () => Promise.resolve(workingDirectoryChanges && directoryResolutions++ > 0 ? process.cwd() + '/different-fixture-cwd' : process.cwd()),
      loadSnapshot: id => store.get(id),
      saveSnapshot: (id, saved) => { store.set(id, structuredClone(saved)); },
      clearSnapshot: id => { store.delete(id); },
      hasLegacyClaudeConversation: () => legacy,
    });
    const config = makeConfig({ model: firstModel });
    manager.create(config);
    const send = (instruction: string) => bus.send('user', config.id, 'ask.question', { instruction, mode: 'act' });
    const first = async () => {
      await manager.start(config.id, { pin: 'take' });
      send('first');
      await launches[0].receive(init());
      await launches[0].receive(terminal);
    };
    return { config, store, launches, manager, bus, send, first };
  }

  it('an idle model selection launches nothing until the next human Send', async () => {
    const h = sessionFixture();
    try {
      await h.first();
      const restart = vi.spyOn(h.manager, 'restart');
      const stop = vi.spyOn(h.launches[0].backend, 'stop');
      expect(h.manager.setModel(h.config.id, nextModel)).toBe(true);
      expect(restart).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(h.launches).toHaveLength(1);
      h.send('next');
      await vi.waitFor(() => expect(h.launches[1]?.packets).toHaveLength(1));
    } finally { await h.manager.shutdown(); }
  });

  it('a delegated task triggers model-only retune and a wake waits for confirmation', async () => {
    const h = sessionFixture();
    try {
      await h.first();
      h.manager.get(h.config.id)!.config = { ...h.manager.get(h.config.id)!.config, model: nextModel };
      await h.manager.configEdited(h.config.id, { backendKindChanged: false, executionChanged: true, modelOnly: true });
      expect(h.launches).toHaveLength(1);
      h.bus.send('coordinator', h.config.id, 'task.assign', { instruction: 'delegated retune', mode: 'act' });
      await vi.waitFor(() => expect(h.launches[1]?.packets).toHaveLength(1));
      expect(h.launches[1].transport.calls[0].args).toEqual(expect.arrayContaining(['--resume', nativeId, '--model', nextModel]));
      expect(JSON.stringify(h.launches[1].packets[0])).toContain('delegated retune');
      await h.launches[1].receive(init(nativeId, nextModel));
      await h.launches[1].receive(terminal);
      await h.manager.stop(h.config.id);
      await h.manager.start(h.config.id, { pin: 'take' });
      const resumed = h.launches[2];
      h.bus.send('unode', h.config.id, 'ask.question', { instruction: 'wake must wait', metadata: { autoWake: 'access-ready' } });
      expect(resumed.packets).toHaveLength(0);
      h.bus.send('coordinator', h.config.id, 'agent.message', { message: 'ordinary first' });
      expect(resumed.packets).toHaveLength(1);
      expect(JSON.stringify(resumed.packets[0])).toContain('ordinary first');
      await resumed.receive(init(nativeId, nextModel));
      await resumed.receive(terminal);
      await vi.waitFor(() => expect(resumed.packets).toHaveLength(2));
      expect(JSON.stringify(resumed.packets[1])).toContain('wake must wait');
      await resumed.receive(terminal);
    } finally { await h.manager.shutdown(); }
  });

  it('resumes the same native conversation when a waiting access turn needs the new team-file limits', async () => {
    const h = sessionFixture();
    const id = h.config.id;
    try {
      await h.first();
      const previous = h.manager.get(id)!.config;
      h.manager.publishTeamFileLimits(id, { ...previous, executePreference: 'deny' });
      expect(h.launches).toHaveLength(1);
      const delivered = vi.fn();
      const notDelivered = vi.fn();
      h.manager.queueAccessWake(id, {
        coordinatorId: id, requestId: 'existing-request', correlationId: 'existing-task',
        open: () => 'Continue after the access decision', delivered, notDelivered, live: () => true,
      });
      await vi.waitFor(() => expect(h.launches[1]?.packets).toHaveLength(1));
      const replacement = h.launches[1];
      expect(replacement.transport.calls[0].args).toEqual(expect.arrayContaining(['--resume', nativeId]));
      expect(JSON.stringify(replacement.packets[0])).toContain('Continue after the access decision');
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(notDelivered).not.toHaveBeenCalled();
      await replacement.receive(init());
      await replacement.receive(terminal);
      expect(h.store.get(id)?.claudeNative).toEqual(restored().claudeNative);
    } finally { await h.manager.shutdown(); }
  });

  it('does not start a replacement when the controlled idle stop was unconfirmed', async () => {
    const h = sessionFixture(true);
    const notices: string[] = [];
    h.manager.on('session.runtimeNotice', event => notices.push(event.data.text));
    h.bus.onType('system.error', message => { if (message.payload.metadata?.queuedMessageReturnText) notices.push(String(message.payload.metadata.queuedMessageReturnText)); });
    try {
      await h.first();
      h.manager.setModel(h.config.id, nextModel);
      h.send('next');
      await vi.waitFor(() => expect(notices).toContainEqual(expect.stringContaining('request was not sent')));
      expect(notices.filter(text => text.includes('request was not sent'))).toEqual([expect.stringContaining('next')]);
      expect(h.launches).toHaveLength(1);
      expect(h.store.get(h.config.id)?.claudeNative).toEqual(restored().claudeNative);
    } finally { await h.manager.shutdown(); }
  });

  it('refuses native replacement when the effective working directory changes', async () => {
    const h = sessionFixture(false, true);
    const notices: string[] = [];
    h.manager.on('session.runtimeNotice', event => notices.push(event.data.text));
    h.bus.onType('system.error', message => { if (message.payload.metadata?.queuedMessageReturnText) notices.push(String(message.payload.metadata.queuedMessageReturnText)); });
    try {
      await h.first();
      h.manager.setModel(h.config.id, nextModel);
      h.send('next');
      await vi.waitFor(() => expect(notices).toContainEqual(expect.stringContaining('request was not sent')));
      expect(notices.filter(text => text.includes('request was not sent'))).toEqual([expect.stringContaining('next')]);
      expect(h.launches).toHaveLength(1);
      expect(h.store.get(h.config.id)?.claudeNative).toEqual(restored().claudeNative);
    } finally { await h.manager.shutdown(); }
  });

  it('a rejected native resume retains the prior ID and never starts a fresh fallback', async () => {
    const h = sessionFixture();
    try {
      await h.first();
      h.manager.setModel(h.config.id, nextModel);
      h.send('next');
      await vi.waitFor(() => expect(h.launches[1]?.packets).toHaveLength(1));
      const fresh = vi.spyOn(h.manager, 'newModelConversation');
      await h.launches[1].receive(init(otherId, nextModel));
      expect(fresh).not.toHaveBeenCalled();
      expect(h.store.get(h.config.id)).toMatchObject({ hostTurnState: 'incomplete', claudeNative: restored().claudeNative });
      expect(h.launches).toHaveLength(2);
      expect(h.launches[1].packets).toHaveLength(1);
    } finally { await h.manager.shutdown(); }
  });

  it('persists the incomplete native ID immediately and retunes only on the next explicit Send', async () => {
    const store = new Map<string, ConversationSnapshot>();
    const writes: ConversationSnapshot[] = [];
    const launches: ReturnType<typeof make>[] = [];
    const bus = new MessageBus();
    const manager = new SessionManager(2, bus, {
      createBackend: config => { const h = make(config.model); launches.push(h); return h.backend; },
      resolveEnv: async () => ({}),
      loadSnapshot: id => store.get(id),
      saveSnapshot: (id, record) => { const captured = structuredClone(record); writes.push(captured); store.set(id, captured); },
      clearSnapshot: id => { store.delete(id); },
    });
    const cfg = makeConfig({ model: firstModel });
    const send = (instruction: string) => bus.send('user', cfg.id, 'ask.question', { instruction, mode: 'act' });
    manager.create(cfg);
    try {
      await manager.start(cfg.id, { pin: 'take' });
      send('first');
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ hostTurnState: 'incomplete' });
      expect(writes[0].claudeNative).toBeUndefined();
      await launches[0].receive(init());
      expect(writes).toHaveLength(2);
      await launches[0].receive(init());
      expect(writes).toHaveLength(2);
      expect(store.get(cfg.id)).toMatchObject({ version: 4, hostTurnState: 'incomplete', claudeNative: restored().claudeNative });
      const conversation = store.get(cfg.id)?.conversationIdentity;
      const oldStop = vi.spyOn(launches[0].backend, 'stop');
      manager.setModel(cfg.id, nextModel);
      expect(oldStop).not.toHaveBeenCalled();
      expect(manager.get(cfg.id)?.config.model).toBe(nextModel);
      expect(manager.get(cfg.id)?.observedModel).toBe(firstModel);
      expect(launches).toHaveLength(1);
      expect(manager.get(cfg.id)?.status).toBe('running');
      await launches[0].receive(terminal);
      expect(writes).toHaveLength(3);
      expect(store.get(cfg.id)).toMatchObject({ hostTurnState: 'complete', claudeNative: restored().claudeNative });
      expect(launches).toHaveLength(1);
      send('next explicit');
      await vi.waitFor(() => expect(launches[1]?.packets).toHaveLength(1));
      expect(writes).toHaveLength(5);
      expect(writes[3]).toMatchObject({ hostTurnState: 'complete', claudeNative: restored().claudeNative });
      expect(writes[4]).toMatchObject({ hostTurnState: 'incomplete', claudeNative: restored().claudeNative });
      expect(launches[1].transport.calls[0].args).toEqual(expect.arrayContaining(['--resume', nativeId, '--model', nextModel]));
      await launches[1].receive(init(nativeId, nextModel));
      await launches[1].receive(terminal);
      expect(writes).toHaveLength(7);
      expect(store.get(cfg.id)).toMatchObject({ conversationIdentity: conversation, hostTurnState: 'complete',
        claudeNative: { sessionId: nativeId, confirmedModel: nextModel } });
      await manager.stop(cfg.id);
      await manager.start(cfg.id, { pin: 'take' });
      const resumed = launches.at(-1)!;
      expect(resumed.transport.calls[0].args).toEqual(expect.arrayContaining(['--resume', nativeId, '--model', nextModel]));
      const saved = structuredClone(store.get(cfg.id));
      await launches[0].receive(init(otherId, firstModel));
      (manager as any).onBackendEvent(manager.get(cfg.id), launches[0].backend, { kind: 'nativeIdentity', native: { sessionId: nativeId, confirmedModel: firstModel } });
      expect(store.get(cfg.id)).toEqual(saved);
      await manager.newModelConversation(cfg.id);
      expect(store.has(cfg.id)).toBe(false);
      expect(launches.at(-1)?.transport.calls[0].args).not.toContain('--resume');
    } finally { await manager.shutdown(); }
  });
});
