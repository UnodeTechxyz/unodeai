import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as fsp from 'node:fs/promises';
import { SessionLocalReadScopeConsent } from '../../backend/localReadScope';
import { NativeCommandReissue } from '../../backend/NativeCommandReissue';
import { CheckpointStore, deleteRestorePoint } from '../../backend/Checkpoints';
import { PreChangeCheckpoints } from '../../backend/PreChangeCheckpoints';
import { RawCheckpointStore } from '../../backend/RawCheckpointStore';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { delegatedSourceHandoff, runtimeSystemPrompt, SessionManager } from '../SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { captureApprovalWording } from '../../host/ApprovalTaskContext';
import { TeamTools, TeamView } from '../../backend/TeamTools';
import {
  AgentBackend,
  BackendEvent,
  BackendEventHandler,
  ConversationSnapshot,
  TurnAttachments,
} from '../../backend/AgentBackend';
import { AgentConfig, Message } from '../../types';
import { assertNoFolderAccessWorktreeConflict, folderAccessWorktreeConflictMessage } from '../folderAccessWorktreeConflict';
import { ROLE_TEMPLATES } from '../../roles/RoleConfig';
import { createTurnContextManifest, delegatedContentManifestSource, textContextSource } from '../TurnContextManifest';
import { createEffectiveExecutionIdentity } from '../EffectiveExecutionIdentity';
import { ARTIFACT_REVIEW_POLICY_ID } from '../../policy/TeamPolicy';
import * as path from 'path';
import { memoryFilePath, memoryRowDigest, SharedMemory } from '../SharedMemory';
import { MemoryAttestationStore } from '../MemoryAttestationStore';
import { compactionNotice } from '../../compaction/ContextCompactionCoordinator';

/** A backend that records the turns it receives and lets the test drive its events. */
class FakeBackend implements AgentBackend {
  readonly agentId: string;
  pid = 1234;
  turns: string[] = [];
  attachments: Array<TurnAttachments | undefined> = [];
  restored?: ConversationSnapshot;
  aborts = 0;
  stops = 0;
  private handler?: BackendEventHandler;
  private alive = false;

  constructor(readonly config: AgentConfig) {
    this.agentId = config.id;
  }
  onEvent(h: BackendEventHandler): () => void {
    this.handler = h;
    return () => (this.handler = undefined);
  }
  async start(): Promise<void> {
    this.alive = true;
  }
  sendUserTurn(instruction: string, attachments?: TurnAttachments): void {
    this.turns.push(instruction);
    this.attachments.push(attachments);
  }
  async stop(): Promise<void> {
    this.stops++;
    this.alive = false;
    this.emit({ kind: 'exit', code: 0 });
  }
  abort(): void {
    this.aborts++;
  }
  interjects: string[] = [];
  interject(text: string): void {
    this.interjects.push(text);
  }
  models: string[] = [];
  setModel(model: string): void {
    this.models.push(model);
  }
  isAlive(): boolean {
    return this.alive;
  }
  // A backend that keeps a conversation names the kind it keeps it as (v0.9.94).
  readonly snapshotKind: AgentBackend['snapshotKind'] = 'openai-compat';
  snapshot(): ConversationSnapshot {
    return { version: 1, messages: [`history of ${this.agentId}`] };
  }
  restore(snap: ConversationSnapshot): boolean {
    this.restored = snap;
    return true;
  }
  emit(e: BackendEvent): void {
    this.handler?.(e);
  }
}

class DeferredStartBackend extends FakeBackend {
  resolveStart!: () => void;
  rejectStart!: (err: Error) => void;

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
  }
}

/** A backend with the v0.9.90 context capability; the gate itself is a scripted fake coordinator. */
class ContextBackend extends FakeBackend {
  readonly contextControl = {
    projectNextTurn: () => ({ tokens: 1, basis: 'host-estimated' as const }),
    compact: async () => ({ kind: 'skipped' as const, reason: 'nothing-droppable' as const }),
  };
}

function makeConfig(id: string, role: string): AgentConfig {
  return {
    id,
    name: id,
    role: role as AgentConfig['role'],
    skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'ANTHROPIC_API_KEY' },
    model: 'claude-sonnet-4-20250514',
    systemPrompt: '',
    autoApprove: true,
    allowedTools: [],
  };
}

describe('delegated source handoff', () => {
  it('tells a delegate with no source receipt to report the missing user source before web search', () => {
    const handoff = delegatedSourceHandoff(undefined);
    expect(handoff).toContain('required user-supplied source is missing');
    expect(handoff).toContain('Do not web-search for a user-supplied fact before reporting it missing');
  });

  it('lets a delegate use what the user told it in its own conversation, and stops only for material outside it', () => {
    // Field run F4: a worker the user had told a code word directly refused to write it, because the rule treated
    // its own conversation as "prior conversation material" that had not been forwarded.
    const handoff = delegatedSourceHandoff(undefined);
    expect(handoff).toContain('What the user told you directly, earlier in your own conversation, is yours to use.');
    expect(handoff).toContain('conversation material that is not in your own conversation (for example, something the user gave the coordinator)');
    expect(handoff).not.toContain('or prior conversation material, say');
  });

  it('names only opaque receipts and their bounded reader for a forwarded source', () => {
    const handoff = delegatedSourceHandoff([{
      assetId: 'content-12', kind: 'user-attachment', label: 'brief.txt', location: 'user text attachment',
      textBytes: 321, mediaKind: 'text',
    }]);
    expect(handoff).toContain('content-12');
    expect(handoff).toContain('read_extracted_content');
    expect(handoff).toContain('Do not web-search for a user-supplied fact before noting the missing source');
  });
});

describe('SessionManager <-> MessageBus routing', () => {
  let bus: MessageBus;
  let mgr: SessionManager;
  let backends: Map<string, FakeBackend>;

  beforeEach(() => {
    bus = new MessageBus();
    backends = new Map();
    mgr = new SessionManager(5, bus, {
      createBackend: (config) => {
        const b = new FakeBackend(config);
        backends.set(config.id, b);
        return b;
      },
      resolveEnv: async () => ({}),
    });
  });

  it('delivers a task.assign addressed to an agent as a backend turn', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('user', 'dev', 'task.assign', { instruction: 'build X' });

    expect(backends.get('dev')!.turns).toEqual(['build X']);
    expect(mgr.get('dev')!.status).toBe('running');
  });

  it.each(['answer after turn end', 'answer races turn end', 'deny', 'stop'] as const)(
    'keeps one native item paused while its teammate works with %s', async scenario => {
      mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
      mgr.create(makeConfig('other', 'tester'));
      for (const name of ['dev', 'other']) {
        await mgr.start(name, { pin: 'take' });
        backends.get(name)!.emit({ kind: 'ready' });
      }
      const results: Message[] = [];
      bus.onType('task.complete', result => { results.push(result); });
      bus.send('user', 'dev', 'task.assign', { instruction: 'Produce a report.' });
      const backend = backends.get('dev')!;
      const original = backend.attachments[0]!.nativeCommandRequest!;
      let connected = true;
      const claim = await NativeCommandReissue.capture({ owner: backend, turn: {}, itemId: 'old',
        command: 'echo report', cwd: os.tmpdir(), shell: 'fixture shell', request: original,
        authority: () => 'fixture authority', live: () => connected }, Date.now() + 60_000);
      expect(claim).toBeDefined();
      const paused = vi.fn();
      expect(mgr.trackNativeCommandApproval('dev', claim!, paused)).toBe(true);
      if (scenario === 'answer races turn end') expect(mgr.answerNativeCommandApproval(claim!, true)).toBe(true);
      connected = false;
      backend.emit({ kind: 'turn_complete', result: { text: 'Waiting for a decision.', isError: false } });
      expect(paused).toHaveBeenCalledOnce();
      expect(results).toHaveLength(0);
      bus.send('user', 'other', 'task.assign', { instruction: 'Check the input.' });
      backends.get('other')!.emit({ kind: 'turn_complete', result: { text: 'Input checked.', isError: false } });
      expect(results.map(result => result.from)).toEqual(['other']);
      if (scenario === 'stop') await mgr.stop('dev');
      else if (scenario !== 'answer races turn end') {
        expect(mgr.answerNativeCommandApproval(claim!, scenario === 'answer after turn end')).toBe(false);
      }
      if (scenario === 'deny' || scenario === 'stop') {
        expect(mgr.answerNativeCommandApproval(claim!, true)).toBe(false);
        expect(backend.turns).toHaveLength(1);
        expect(claim!.waiting()).toBe(false);
        return;
      }
      expect(mgr.answerNativeCommandApproval(claim!, true)).toBe(false);
      expect(backend.turns).toHaveLength(2);
      expect(backend.attachments[1]?.nativeCommandReissue).toBe(claim);
      expect(backend.attachments[1]?.nativeCommandRequest).toMatchObject({ requestId: original.requestId, taskId: original.taskId });
      backend.emit({ kind: 'turn_complete', result: { text: 'Native report finished.', isError: false } });
      expect(results.map(result => result.payload.instruction)).toEqual(['Input checked.', 'Native report finished.']);
    });

  async function startTwoPausedCommands(secondDeadline = Date.now() + 60_000) {
    mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
    await mgr.start('dev', { pin: 'take' });
    const dev = backends.get('dev')!;
    dev.emit({ kind: 'ready' });
    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'Make the report.' });
    const handle = assignment.correlationId ?? assignment.id;
    let originalLive = true;
    let authority = 'original team';
    const invocation = { owner: dev, turn: {}, cwd: os.tmpdir(), shell: 'fixture shell', command: 'echo B',
      request: dev.attachments[0]!.nativeCommandRequest!, authority: () => authority, live: () => originalLive, itemId: 'old-B' };
    const capture = async (call: typeof invocation, deadline: number) => {
      const claim = await NativeCommandReissue.capture(call, deadline);
      expect(claim).toBeDefined();
      return claim!;
    };
    const a = await capture({ ...invocation, command: 'echo A', itemId: 'old-A' }, Date.now() + 60_000);
    const b = await capture(invocation, secondDeadline);
    const withdraw = vi.fn();
    expect(mgr.trackNativeCommandApproval('dev', a, () => undefined)).toBe(true);
    expect(mgr.trackNativeCommandApproval('dev', b, () => undefined, withdraw)).toBe(true);
    originalLive = false;
    dev.emit({ kind: 'turn_complete', result: { text: 'Waiting for two commands.', isError: false } });
    expect(mgr.answerNativeCommandApproval(a, true)).toBe(false);
    expect(dev.attachments[1]?.nativeCommandReissue).toBe(a);
    const retry = { ...invocation, request: dev.attachments[1]!.nativeCommandRequest!, turn: {}, itemId: 'retry-B', live: () => true };
    const resumedA = await a.prepare({ ...retry, command: 'echo A', itemId: 'retry-A' });
    expect(resumedA?.()).toBe(true);
    return { b, retry, capture, withdraw, dev, handle, changeTeam: () => { authority = 'replacement team'; } };
  }

  it.each([
    'approve old before lookup', 'click old between lookup and registration', 'approve retry then click old',
    'click old then approve retry', 'deny old then approve retry', 'deny withdrawn old then approve retry',
    'automatically allow retry then click old', 'refuse retry then click old',
  ] as const)('settles B and completes its task without replay when the events are: %s', async scenario => {
    const { b, retry, capture, withdraw, dev, handle } = await startTwoPausedCommands();
    const candidate = await capture(retry, Date.now() + 60_000);
    const settle = retry.request.settleMovedRetry!;
    const runs = vi.fn();
    const clickOld = (allow: boolean) => expect(mgr.answerNativeCommandApproval(b, allow)).toBe(false);
    if (scenario === 'approve old before lookup') clickOld(true);
    if (scenario === 'deny old then approve retry') clickOld(false);
    const reused = settle(candidate);
    if (scenario === 'approve old before lookup') {
      expect(reused).toBe(b);
      const commit = await reused!.prepare(retry);
      if (commit?.()) runs();
      expect(commit?.()).toBe(false);
      expect(settle(candidate)).toBeUndefined();
    } else if (scenario === 'automatically allow retry then click old' || scenario === 'refuse retry then click old') {
      expect(reused).toBeUndefined();
      if (scenario === 'automatically allow retry then click old') runs();
      clickOld(true);
    } else {
      expect(reused).toBeUndefined();
      if (scenario === 'click old between lookup and registration') clickOld(true);
      expect(mgr.trackNativeCommandApproval('dev', candidate, () => undefined)).toBe(true);
      if (scenario === 'click old then approve retry') clickOld(true);
      if (scenario === 'deny withdrawn old then approve retry') clickOld(false);
      expect(mgr.answerNativeCommandApproval(candidate, true)).toBe(true);
      if (candidate.prepareOriginal()()) runs();
      if (scenario === 'approve retry then click old') clickOld(true);
    }
    expect(runs).toHaveBeenCalledTimes(scenario === 'refuse retry then click old' ? 0 : 1);
    dev.emit({ kind: 'turn_complete', result: { text: 'The report is ready.', isError: false } });
    expect(dev.turns).toHaveLength(2);
    expect(mgr.answerNativeCommandApproval(b, true)).toBe(false);
    expect(withdraw).toHaveBeenCalledOnce();
    expect(bus.query({ type: 'task.complete' }).filter(message => message.correlationId === handle)).toHaveLength(1);
    expect(bus.query({ type: 'task.partial' })).toHaveLength(0);
  });

  it.each(['command', 'folder', 'team', 'task', 'attempt', 'late click', 'ended request'] as const)(
    'uses only a fresh decision when the moved approval is stale due to %s', async changed => {
      const { b, retry, capture, withdraw, dev, changeTeam } =
        await startTwoPausedCommands(changed === 'late click' ? Date.now() - 1 : undefined);
      expect(mgr.answerNativeCommandApproval(b, true)).toBe(false);
      if (changed === 'command') retry.command = 'echo different';
      if (changed === 'folder') retry.cwd = process.cwd();
      if (changed === 'team') changeTeam();
      if (changed === 'task') retry.request = { ...retry.request, taskId: 'another-task' };
      if (changed === 'attempt') retry.request = { ...retry.request, attemptId: 'another-attempt' };
      const candidate = await capture(retry, Date.now() + 60_000);
      if (changed === 'ended request') await mgr.stop('dev');
      expect(retry.request.settleMovedRetry?.(candidate)).toBeUndefined();
      expect(mgr.trackNativeCommandApproval('dev', candidate, () => undefined)).toBe(changed !== 'ended request');
      if (changed !== 'ended request') {
        expect(withdraw).toHaveBeenCalledTimes(changed === 'late click' ? 1 : 0);
        expect(b.waiting()).toBe(changed !== 'late click');
        expect(mgr.answerNativeCommandApproval(b, false)).toBe(false);
        expect(mgr.answerNativeCommandApproval(candidate, true)).toBe(true);
        expect(candidate.prepareOriginal()()).toBe(true);
        dev.emit({ kind: 'turn_complete', result: { text: 'Completed after a fresh decision.', isError: false } });
      }
    });

  it('honors a timely Run and continue while the same agent is busy past the deadline', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
      await mgr.start('dev', { pin: 'take' });
      const dev = backends.get('dev')!;
      dev.emit({ kind: 'ready' });
      bus.send('user', 'dev', 'task.assign', { instruction: 'Make the report.' });
      const invocation = { owner: dev, turn: {}, itemId: 'old', command: 'echo report', cwd: os.tmpdir(),
        shell: 'fixture shell', request: dev.attachments[0]!.nativeCommandRequest!, authority: () => 'fixture authority', live: () => connected };
      let connected = true;
      const claim = (await NativeCommandReissue.capture(invocation, now + 300))!;
      expect(mgr.trackNativeCommandApproval('dev', claim, () => undefined)).toBe(true);
      connected = false;
      dev.emit({ kind: 'turn_complete', result: { text: 'Waiting on approval.', isError: false } });
      bus.send('user', 'dev', 'task.assign', { instruction: 'Check the input in the meantime.' });
      expect(dev.turns).toHaveLength(2);
      now += 200;
      expect(mgr.answerNativeCommandApproval(claim, true)).toBe(false);
      expect(dev.turns).toHaveLength(2);
      now += 200;
      dev.emit({ kind: 'turn_complete', result: { text: 'Input checked.', isError: false } });
      expect(dev.turns).toHaveLength(3);
      const resumed = dev.attachments[2]!;
      expect(resumed.nativeCommandReissue).toBe(claim);
      const consume = await claim.prepare({ ...invocation, turn: {}, itemId: 'fresh', request: resumed.nativeCommandRequest!, live: () => true });
      expect(consume?.()).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('rejects Run and continue clicked at the approval deadline', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
      await mgr.start('dev', { pin: 'take' });
      const dev = backends.get('dev')!;
      dev.emit({ kind: 'ready' });
      bus.send('user', 'dev', 'task.assign', { instruction: 'Make the report.' });
      let connected = true;
      const deadline = now + 300;
      const claim = (await NativeCommandReissue.capture({ owner: dev, turn: {}, itemId: 'old', command: 'echo report',
        cwd: os.tmpdir(), shell: 'fixture shell', request: dev.attachments[0]!.nativeCommandRequest!,
        authority: () => 'fixture authority', live: () => connected }, deadline))!;
      const paused = vi.fn();
      const withdraw = vi.fn();
      expect(mgr.trackNativeCommandApproval('dev', claim, paused, withdraw)).toBe(true);
      connected = false;
      dev.emit({ kind: 'turn_complete', result: { text: 'Waiting for approval.', isError: false } });
      expect(paused).toHaveBeenCalledOnce();

      now = deadline;
      expect(mgr.answerNativeCommandApproval(claim, true)).toBe(false);
      expect(dev.turns).toHaveLength(1);
      expect(withdraw).toHaveBeenCalledOnce();
      expect(bus.query({ type: 'task.partial' }).map(message => message.payload.instruction))
        .toEqual(['This command approval no longer applies. The task stopped at that command.']);
    } finally { clock.mockRestore(); }
  });

  it('tracks each native command item and withdraws the previous card for a retried item', async () => {
    mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
    await mgr.start('dev', { pin: 'take' });
    const dev = backends.get('dev')!;
    dev.emit({ kind: 'ready' });
    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'Make the report.' });
    const invocation = { owner: dev, turn: {}, cwd: os.tmpdir(), shell: 'fixture shell',
      request: dev.attachments[0]!.nativeCommandRequest!, authority: () => 'fixture authority' };
    let originalLive = true;
    let currentLive = true;
    const track = async (itemId: string, live: () => boolean) => {
      const claim = (await NativeCommandReissue.capture({ ...invocation, itemId, command: `echo ${itemId}`, live }, Date.now() + 60_000))!;
      const paused = vi.fn();
      const withdraw = vi.fn();
      expect(mgr.trackNativeCommandApproval('dev', claim, paused, withdraw)).toBe(true);
      return { claim, paused, withdraw };
    };
    const old = await track('first', () => originalLive);
    const other = await track('second', () => currentLive);
    originalLive = false;
    const retry = await track('first', () => currentLive);
    expect(old.withdraw).toHaveBeenCalledOnce();
    expect(mgr.answerNativeCommandApproval(old.claim, true)).toBe(false);

    currentLive = false;
    dev.emit({ kind: 'turn_complete', result: { text: 'Waiting for two commands.', isError: false } });
    expect(other.paused).toHaveBeenCalledOnce();
    expect(retry.paused).toHaveBeenCalledOnce();
    mgr.answerNativeCommandApproval(retry.claim, true);
    expect(dev.attachments[1]?.nativeCommandReissue).toBe(retry.claim);
    mgr.answerNativeCommandApproval(other.claim, true);
    expect(dev.turns).toHaveLength(2);
    dev.emit({ kind: 'turn_complete', result: { text: 'First command returned.', isError: false } });
    expect(dev.attachments[2]?.nativeCommandReissue).toBe(other.claim);
    dev.emit({ kind: 'turn_complete', result: { text: 'Both commands returned.', isError: false } });
    expect(bus.query({ type: 'task.complete' }).filter(message => message.correlationId === (assignment.correlationId ?? assignment.id)))
      .toEqual([expect.objectContaining({ to: 'pm', payload: expect.objectContaining({ instruction: 'Both commands returned.' }) })]);
  });

  it.each(['stopped turn', 'backend exit'] as const)('withdraws the native card on %s', async ending => {
    mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
    await mgr.start('dev', { pin: 'take' });
    const dev = backends.get('dev')!;
    dev.emit({ kind: 'ready' });
    bus.send('user', 'dev', 'task.assign', { instruction: 'Make the report.' });
    let live = true;
    const claim = (await NativeCommandReissue.capture({ owner: dev, turn: {}, itemId: 'old', command: 'echo report',
      cwd: os.tmpdir(), shell: 'fixture shell', request: dev.attachments[0]!.nativeCommandRequest!,
      authority: () => 'fixture authority', live: () => live }, Date.now() + 60_000))!;
    const withdraw = vi.fn();
    expect(mgr.trackNativeCommandApproval('dev', claim, () => undefined, withdraw)).toBe(true);
    live = false;
    if (ending === 'backend exit') dev.emit({ kind: 'exit', code: 1 });
    else dev.emit({ kind: 'turn_complete', result: { text: 'Stopped.', isError: false, responseOutcome: { kind: 'stopped' } } });
    expect(withdraw).toHaveBeenCalledOnce();
    expect(mgr.answerNativeCommandApproval(claim, true)).toBe(false);
    expect(dev.turns).toHaveLength(1);
  });

  it.each(['PM stop tool', 'PM cancel tool', 'person stops PM'] as const)(
    'closes a paused native command, including its card and held task slot, on %s', async action => {
      mgr.create(makeConfig('pm', 'pm'));
      mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
      for (const id of ['pm', 'dev']) {
        await mgr.start(id, { pin: 'take' });
        backends.get(id)!.emit({ kind: 'ready' });
      }
      bus.send('user', 'pm', 'ask.question', { instruction: 'Get the fixture report.' });
      const requestId = mgr.currentRequestId('pm');
      const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'Make the report.' });
      const handle = assignment.correlationId ?? assignment.id;
      const dev = backends.get('dev')!;
      let connected = true;
      const claim = (await NativeCommandReissue.capture({ owner: dev, turn: {}, itemId: 'old',
        command: 'echo report', cwd: os.tmpdir(), shell: 'fixture shell', request: dev.attachments[0]!.nativeCommandRequest!,
        authority: () => 'fixture authority', live: () => connected }, Date.now() + 60_000))!;
      const withdraw = vi.fn();
      expect(mgr.trackNativeCommandApproval('dev', claim, () => undefined, withdraw)).toBe(true);
      connected = false;
      dev.emit({ kind: 'turn_complete', result: { text: 'Waiting for approval.', isError: false, usage: { inputTokens: 2, outputTokens: 1 } } });
      backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'The report is underway.', isError: false } });
      expect(mgr.getRecentTaskTokens()).toEqual([]);

      if (action === 'PM stop tool') expect(await mgr.stopPmDelegation('dev', handle, 'PM stopped the report.')).toBe('stopped');
      else if (action === 'PM cancel tool') expect(mgr.cancelDelegation('dev', handle, 'PM cancelled the report.')).toBe(true);
      else await mgr.stop('pm');

      expect(withdraw).toHaveBeenCalledOnce();
      expect(claim.waiting()).toBe(false);
      expect(mgr.answerNativeCommandApproval(claim, true)).toBe(false);
      expect(dev.turns).toHaveLength(1);
      expect(mgr.getRecentTaskTokens()).toEqual([expect.objectContaining({ id: requestId, totalTokens: 3 })]);
    });

  it.each(['denying one card', 'the PM cancels'] as const)('accounts for the task slot with two paused commands when %s', async action => {
    mgr.create(makeConfig('pm', 'pm'));
    mgr.create({ ...makeConfig('dev', 'senior-dev'), backend: 'claude' });
    for (const id of ['pm', 'dev']) {
      await mgr.start(id, { pin: 'take' });
      backends.get(id)!.emit({ kind: 'ready' });
    }
    bus.send('user', 'pm', 'ask.question', { instruction: 'Get the fixture report.' });
    const requestId = mgr.currentRequestId('pm');
    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'Make the report.' });
    const handle = assignment.correlationId ?? assignment.id;
    const dev = backends.get('dev')!;
    let connected = true;
    const invocation = { owner: dev, turn: {}, cwd: os.tmpdir(), shell: 'fixture shell',
      request: dev.attachments[0]!.nativeCommandRequest!, authority: () => 'fixture authority', live: () => connected };
    const track = async (itemId: string) => {
      const claim = (await NativeCommandReissue.capture({ ...invocation, itemId, command: `echo ${itemId}` }, Date.now() + 60_000))!;
      const withdraw = vi.fn();
      expect(mgr.trackNativeCommandApproval('dev', claim, () => undefined, withdraw)).toBe(true);
      return { claim, withdraw };
    };
    const first = await track('first');
    const second = await track('second');
    connected = false;
    dev.emit({ kind: 'turn_complete', result: { text: 'Waiting for two commands.', isError: false, usage: { inputTokens: 2, outputTokens: 1 } } });
    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'The report is underway.', isError: false } });
    const partials = () => bus.query({ type: 'task.partial' }).filter(message => message.correlationId === handle && message.from === 'dev');
    const releases = vi.fn();
    mgr.on('session.taskTokens', releases);
    expect(mgr.getRecentTaskTokens()).toEqual([]);

    if (action === 'denying one card') {
      expect(mgr.answerNativeCommandApproval(first.claim, false)).toBe(false);
      expect(first.withdraw).toHaveBeenCalledOnce();
      expect(second.withdraw).not.toHaveBeenCalled();
      expect(second.claim.waiting()).toBe(true);
      expect(partials()).toHaveLength(0);
      expect(releases).not.toHaveBeenCalled();
      expect(mgr.getRecentTaskTokens()).toEqual([]);

      expect(mgr.answerNativeCommandApproval(second.claim, true)).toBe(false);
      expect(dev.turns).toHaveLength(2);
      expect(dev.attachments[1]?.nativeCommandReissue).toBe(second.claim);
      dev.emit({ kind: 'turn_complete', result: { text: 'The second command returned.', isError: false } });
      expect(bus.query({ type: 'task.complete' }).filter(message => message.correlationId === handle)
        .map(message => message.payload.instruction)).toEqual(['The second command returned.']);
      expect(partials()).toHaveLength(0);
    } else {
      expect(mgr.cancelDelegation('dev', handle, 'PM cancelled the report.')).toBe(true);
      expect(first.withdraw).toHaveBeenCalledOnce();
      expect(second.withdraw).toHaveBeenCalledOnce();
      expect(mgr.answerNativeCommandApproval(first.claim, true)).toBe(false);
      expect(mgr.answerNativeCommandApproval(second.claim, true)).toBe(false);
      expect(dev.turns).toHaveLength(1);
      expect(partials()).toEqual([expect.objectContaining({ to: 'pm' })]);
    }
    expect(releases).toHaveBeenCalledOnce();
    expect(mgr.getRecentTaskTokens()).toEqual([expect.objectContaining({ id: requestId, totalTokens: 3 })]);
  });

  // v0.9.88 (§5.10): Stop withdraws the session's open approvals before anything releases its tool.
  it('withdraws a stopped session\'s approvals before its backend is aborted, and when its process dies', async () => {
    const localBus = new MessageBus();
    const order: string[] = [];
    const localBackends = new Map<string, FakeBackend>();
    const local = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        const abort = backend.abort.bind(backend);
        backend.abort = () => { order.push(`abort:${config.id}`); abort(); };
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      leaveApprovals: (sessionId) => order.push(`leave:${sessionId}`),
    });
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });
    localBus.send('user', 'dev', 'task.assign', { instruction: 'Run the tests.' });

    local.interrupt('dev');
    expect(order.slice(0, 2)).toEqual(['leave:dev', 'abort:dev']);

    local.create(makeConfig('qa', 'qa'));
    await local.start('qa', { pin: 'take' });
    localBackends.get('qa')!.emit({ kind: 'ready' });
    localBackends.get('qa')!.emit({ kind: 'exit', code: 1 });
    expect(order).toContain('leave:qa');
  });

  // v0.9.96: every restart and removal resets the command lane, from whichever surface it came; a stop does not.
  it('resets the command lane after the session stopped, on every restart and removal and never on a plain stop', async () => {
    const localBus = new MessageBus();
    const order: string[] = [];
    const localBackends = new Map<string, FakeBackend>();
    const local = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      leaveApprovals: (sessionId) => order.push(`leave:${sessionId}`),
      resetCommandLane: async (sessionId) => { order.push(`reset:${sessionId}`); },
    });
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    await local.stop('dev');
    expect(order).toEqual(['leave:dev']);

    await local.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });
    order.length = 0;
    await local.restart('dev');
    expect(order).toEqual(['leave:dev', 'reset:dev']);

    localBackends.get('dev')!.emit({ kind: 'ready' });
    order.length = 0;
    await local.configEdited('dev', { backendKindChanged: false, executionChanged: false });
    expect(order).toEqual(['leave:dev', 'reset:dev']);

    localBackends.get('dev')!.emit({ kind: 'ready' });
    order.length = 0;
    await local.remove('dev');
    expect(order).toEqual(['leave:dev', 'reset:dev']);
  });

  it.each([false, true])('delivers queued personal messages in order after a role edit (model also changed: %s)', async (modelChanged) => {
    mgr.create(makeConfig('dev', 'pm'));
    await mgr.start('dev', { pin: 'take' });
    const original = backends.get('dev')!;
    original.emit({ kind: 'ready' });
    bus.send('user', 'dev', 'ask.question', { instruction: 'Current question' });
    bus.send('user', 'dev', 'ask.question', { instruction: 'First queued question' });
    bus.send('user', 'dev', 'ask.question', { instruction: 'Second queued question' });
    expect(original.turns).toEqual(['Current question']);

    const config = mgr.get('dev')!.config;
    mgr.publishEditedConfig('dev', { ...config, role: 'senior-dev', model: modelChanged ? 'new-model' : config.model });
    await mgr.configEdited('dev', { backendKindChanged: false, executionChanged: modelChanged });
    const replacement = backends.get('dev')!;
    expect(replacement).not.toBe(original);
    replacement.emit({ kind: 'ready' });
    expect(replacement.turns).toEqual(['First queued question']);
    replacement.emit({ kind: 'turn_complete', result: { text: 'Answered first.', isError: false } });
    await vi.waitFor(() => expect(replacement.turns).toEqual(['First queued question', 'Second queued question']));
  });

  it.each([
    ['stopped', true], ['error', true], ['starting', true],
    ['stopped', false], ['error', false], ['starting', false],
  ] as const)('settles a waiting PM’s queued question when %s and PM identity changes: %s', async (status, changesPm) => {
    mgr.create(makeConfig('pm', 'pm'));
    mgr.create(makeConfig('other', 'senior-dev'));
    const notices: string[] = [];
    bus.onType('system.error', event => {
      if (event.from === 'pm' && event.to === 'user') notices.push(String(event.payload.metadata?.queuedMessageReturnText ?? ''));
    });
    await mgr.start('pm', { pin: 'take' });
    const original = backends.get('pm')!;
    original.emit({ kind: 'ready' });
    original.emit({ kind: 'pm_enforcement_stop' });
    const question = 'Keep this personal question';
    bus.send('user', 'pm', 'ask.question', { instruction: question });
    expect(original.turns).toEqual([]);
    if (status === 'error') {
      vi.spyOn(original, 'isAlive').mockReturnValue(false);
      original.emit({ kind: 'error', message: 'The process is closing.' });
    } else {
      original.emit({ kind: 'exit', code: 1, ...(status === 'starting' ? { stopReason: 'pm-enforcement' as const } : {}) });
    }
    expect(mgr.get('pm')!.status).toBe(status);

    const roleEdit = (id: string, role: AgentConfig['role']) => mgr.publishEditedConfig(id, { ...mgr.get(id)!.config, role });
    if (changesPm) roleEdit('pm', 'senior-dev');
    roleEdit('other', 'pm');
    expect(mgr.coordinatorId()).toBe(changesPm ? 'other' : 'pm');
    await mgr.configEdited(changesPm ? 'pm' : 'other', { backendKindChanged: false, executionChanged: false });

    const containsQuestion = () => notices.filter(text => text.includes(question));
    if (changesPm) {
      expect(containsQuestion()).toEqual([expect.stringMatching(/was not sent.*\nKeep this personal question$/s)]);
      if (status === 'error') original.emit({ kind: 'exit', code: 1 });
      await mgr.start('pm', { pin: 'take' });
    } else {
      if (status === 'error') original.emit({ kind: 'exit', code: 1, stopReason: 'pm-enforcement' });
      expect(containsQuestion()).toEqual([]);
    }
    await vi.waitFor(() => expect(backends.get('pm')).not.toBe(original));
    const replacement = backends.get('pm')!;
    replacement.emit({ kind: 'ready' });
    expect(replacement.turns).toEqual(changesPm ? [] : [question]);
    if (!changesPm) {
      replacement.emit({ kind: 'turn_complete', result: { text: 'Answered.', isError: false } });
      await vi.waitFor(() => expect(mgr.get('pm')!.status).toBe('idle'));
    }
    expect(replacement.turns).toEqual(changesPm ? [] : [question]);
    expect(containsQuestion()).toHaveLength(changesPm ? 1 : 0);
  });

  it.each([
    ['pm', true, false], ['senior-dev', true, false], ['pm', false, true], ['senior-dev', false, true],
  ] as const)('keeps queued messages through command revocation for %s (busy: %s, role edit: %s)', async (role, busy, roleEdit) => {
    mgr.create({ ...makeConfig('dev', role), allowedTools: ['execute'], executePreference: 'allow' });
    await mgr.start('dev', { pin: 'take' });
    const original = backends.get('dev')!;
    if (busy) {
      original.emit({ kind: 'ready' });
      bus.send('user', 'dev', 'ask.question', { instruction: 'Running' });
    }
    for (const instruction of ['First queued', 'Second queued']) {
      bus.send('user', 'dev', 'ask.question', { instruction });
    }
    await mgr.prepareToolRevocation('dev');
    expect(original.turns).toEqual(busy ? ['Running'] : []);
    const nextRole = roleEdit ? 'reviewer' : role;
    mgr.publishEditedConfig('dev', { ...mgr.get('dev')!.config, role: nextRole, allowedTools: [], executePreference: 'deny' });
    await mgr.configEdited('dev', { backendKindChanged: false, executionChanged: false });
    const replacement = backends.get('dev')!;
    expect(replacement).not.toBe(original);
    expect(replacement.config.allowedTools).not.toContain('execute');
    expect(replacement.config.executePreference).toBe('deny');
    expect(replacement.config.role).toBe(nextRole);
    replacement.emit({ kind: 'ready' });
    expect(replacement.turns).toEqual(['First queued']);
    replacement.emit({ kind: 'turn_complete', result: { text: 'Answered.', isError: false } });
    await vi.waitFor(() => expect(replacement.turns).toEqual(['First queued', 'Second queued']));
  });

  const queuedStopActions = [
    ['Restart', 'deliver'],
    ['prompt and tools', 'deliver'],
    ['native subagents', 'deliver'],
    ['native subagents and role', 'deliver'],
    ['model only', 'deliver'],
    ['host stop', 'deliver'],
    ['confirmed process exit', 'deliver'],
    ['connection and model', 'return'],
    ['access withdrawn', 'return'],
    ['consent withdrawn', 'return'],
    ['team switch', 'return'],
    ['start fails', 'return'],
    ['unconfirmed process exit', 'return'],
    ['Stop', 'end'],
    ['Stop during Restart', 'end'],
    ['remove', 'end'],
    ['clear', 'end'],
    ['window closes', 'end'],
  ] as const;
  it.each(['pm', 'senior-dev'] as const)('keeps a queued message when the host stops an idle %s during review', async role => {
    mgr.create(makeConfig('dev', role));
    await mgr.start('dev', { pin: 'take' });
    const original = backends.get('dev')!;
    original.emit({ kind: 'ready' });
    const review = Promise.withResolvers<void>();
    const held = mgr.withIdleLaneWork('dev', () => review.promise);
    bus.send('user', 'dev', 'ask.question', { instruction: 'Wait for review' });
    expect(mgr.get('dev')?.status).toBe('idle');
    await mgr.stop('dev', undefined, 'host');
    expect(backends.get('dev')).toBe(original);
    expect(original.turns).toEqual([]);
    review.resolve();
    await held;
    await vi.waitFor(() => expect(backends.get('dev')).not.toBe(original));
    const replacement = backends.get('dev')!;
    replacement.emit({ kind: 'ready' });
    expect(replacement.turns).toEqual(['Wait for review']);
  });

  it('gives queue and slot changes one delivery transition owner', () => {
    const source = readFileSync(new URL('../SessionManager.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/this\.(?:inbox|pendingMsgTask|pendingMsgRequest)\b/);
    expect(source).toContain("this.deliveries.transition(sessionId, { kind: 'queue', message, first })");
    expect(source).toContain("this.deliveries.transition(sessionId, { kind: 'settle', message, outcome })");
    expect(source).toContain("this.deliveries.transition(sessionId, { kind: 'admit', message: msg })");
  });
  it.each(queuedStopActions.flatMap(([action, expected]) => (['pm', 'senior-dev'] as const).map(role => ({ action, expected, role }))))(
    'queued personal messages after $action for $role go to $expected exactly once', async ({ action, expected, role }) => {
      const id = 'dev';
      const config = { ...makeConfig(id, role), backend: 'claude' as const };
      mgr.create(config);
      await mgr.start(id, { pin: 'take' });
      const original = backends.get(id)!;
      original.emit({ kind: 'ready' });
      const replies: Message[] = [];
      bus.onType('system.error', message => { if (message.to === 'user') replies.push(message); });
      const ask = (instruction: string) => bus.send('user', id, 'ask.question', { instruction });
      ask('Running'); const first = ask('Queued one'); const second = ask('Queued two');
      const publish = (change: Partial<AgentConfig>, backendKindChanged = false, modelOnly = false) => {
        mgr.publishEditedConfig(id, { ...mgr.get(id)!.config, ...change });
        return mgr.configEdited(id, { backendKindChanged, executionChanged: backendKindChanged || modelOnly, modelOnly });
      };
      switch (action) {
        case 'Restart': await mgr.restart(id); break;
        case 'prompt and tools': await publish({ systemPrompt: 'Updated prompt', allowedTools: [] }); break;
        case 'native subagents': case 'native subagents and role':
          mgr.publishEditedConfig(id, { ...mgr.get(id)!.config,
            role: action === 'native subagents and role' ? 'reviewer' : role, disableNativeSubagents: true });
          await mgr.stop(id, undefined, 'host', undefined, { queued: 'hold' });
          expect(backends.get(id)).toBe(original);
          await mgr.configEdited(id, { backendKindChanged: false, executionChanged: false });
          expect(backends.get(id)?.config.disableNativeSubagents).toBe(true);
          break;
        case 'model only':
          await publish({ model: 'updated-model' }, false, true);
          expect(original.models).toEqual(['updated-model']);
          original.emit({ kind: 'turn_complete', result: { text: 'Finished.' } });
          break;
        case 'host stop': await mgr.stop(id, undefined, 'host'); break;
        case 'confirmed process exit': original.emit({ kind: 'exit', code: 1, treeSeenStopped: true }); break;
        case 'connection and model': await publish({ backend: 'codex', model: 'updated-model' }, true); break;
        case 'access withdrawn': case 'consent withdrawn':
          await mgr.stop(id, undefined, 'host', undefined, { queued: { return: action } });
          break;
        case 'team switch': await mgr.prepareRosterReplacement(); break;
        case 'start fails':
          vi.spyOn(FakeBackend.prototype, 'start').mockRejectedValueOnce(new Error('Start unavailable'));
          await mgr.stop(id, undefined, 'host');
          vi.restoreAllMocks();
          break;
        case 'unconfirmed process exit': original.emit({ kind: 'exit', code: 1, treeSeenStopped: false }); break;
        case 'Stop': await mgr.stop(id); break;
        case 'Stop during Restart': {
          let release!: () => void;
          vi.spyOn(original, 'stop').mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
          const restarting = mgr.restart(id);
          mgr.interrupt(id);
          release();
          await restarting;
          expect(backends.get(id)).toBe(original);
          break;
        }
        case 'remove': await mgr.remove(id); break;
        case 'clear': await mgr.newModelConversation(id); break;
        case 'window closes': mgr.dispose(); break;
      }
      if (expected === 'deliver') {
        if (action !== 'model only') {
          await vi.waitFor(() => expect(backends.get(id)).not.toBe(original));
          backends.get(id)!.emit({ kind: 'ready' });
        }
        const active = backends.get(id)!;
        await vi.waitFor(() => expect(active.turns.at(-1)).toBe('Queued one'));
        active.emit({ kind: 'turn_complete', result: { text: 'Answered one.' } });
        await vi.waitFor(() => expect(active.turns.at(-1)).toBe('Queued two'));
        active.emit({ kind: 'turn_complete', result: { text: 'Answered two.' } });
      } else if (mgr.get(id)) {
        await mgr.start(id, { pin: 'take' });
        backends.get(id)!.emit({ kind: 'ready' });
      }
      const turns = backends.get(id) === original ? original.turns : [...original.turns, ...backends.get(id)!.turns];
      expect(turns).toEqual(expected === 'deliver' ? ['Running', 'Queued one', 'Queued two'] : ['Running']);
      const returned = replies.filter(reply => typeof reply.payload.metadata?.queuedMessageReturnText === 'string');
      expect(returned.map(reply => reply.correlationId)).toEqual(expected === 'return' ? [first.id, second.id] : []);
    },
  );

  it('returns typed wording and attachment names for queued requests without exposing prepared content', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    const returned: string[] = [];
    bus.onType('system.error', event => { returned.push(String(event.payload.metadata?.queuedMessageReturnText ?? '')); });
    const attachment = { name: 'diagram.png', kind: 'image' as const, mime: 'image/png', dataBase64: 'attachment-bytes' };
    const ask = (wording: string) => bus.send('user', 'dev', 'ask.question', {
      instruction: 'private expanded text', userAttachments: [attachment],
    }, 'normal', undefined, undefined, undefined, message => captureApprovalWording(message, wording));
    ask('Read @brief.txt'); ask('');
    await mgr.stop('dev', undefined, 'host', undefined, { queued: { return: 'Consent was withdrawn.' } });
    expect(returned).toEqual([
      'Your queued message was not sent. Consent was withdrawn.\n\nRead @brief.txt\n\nAttachments: diagram.png',
      'Your queued message was not sent. Consent was withdrawn.\n\nAttachments: diagram.png',
    ]);
  });

  it.each(['backend edit', 'Restart'] as const)('settles queued personal text on %s', async (action) => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    const original = backends.get('dev')!;
    original.emit({ kind: 'ready' });
    bus.send('user', 'dev', 'ask.question', { instruction: 'First question' });
    bus.send('user', 'dev', 'ask.question', { instruction: 'The queued question' });
    expect(original.turns).toEqual(['First question']);
    const notices: string[] = [];
    bus.onType('system.error', event => {
      if (event.from === 'dev' && event.to === 'user') notices.push(String(event.payload.metadata?.queuedMessageReturnText ?? ''));
    });
    if (action === 'backend edit') {
      mgr.publishEditedConfig('dev', { ...mgr.get('dev')!.config, backend: 'codex' });
      await mgr.configEdited('dev', { backendKindChanged: true, executionChanged: true });
    } else {
      await mgr.restart('dev');
    }
    const replacement = backends.get('dev')!;
    expect(replacement).not.toBe(original);
    replacement.emit({ kind: 'ready' });
    expect(replacement.turns).toEqual(action === 'Restart' ? ['The queued question'] : []);
    expect(notices.filter(text => text.includes('The queued question'))).toHaveLength(action === 'Restart' ? 0 : 1);
    if (action === 'backend edit') {
      expect(notices).toContain('Your queued message was not sent. This agent now uses a different connection type. Send the message again if you still need it.\n\nThe queued question');
    }
  });

  it('reports a broker approval wait as host-wait progress on a delegated turn', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Run the tests.' }, 'normal', 'handle-wait');

    mgr.noteApprovalWait('dev', true);
    mgr.noteApprovalWait('dev', false);

    const phases = bus.query({ type: 'task.status' })
      .map((message) => (message.payload.metadata as { phase?: string; activity?: string }))
      .filter((metadata) => metadata.phase === 'host-wait' || metadata.phase === 'host-wait-ended')
      .map((metadata) => [metadata.phase, metadata.activity]);
    expect(phases).toEqual([
      ['host-wait', 'Waiting on your approval.'],
      ['host-wait-ended', 'Approval wait ended.'],
    ]);
  });

  // v0.9.88: the receipt is a footer fact of the reply it belongs to, not a second chat item, and the reply
  // text stays byte-exact.
  it('attaches the delegation receipt and the turn id to the terminal reply without changing its text', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    const origin = bus.send('user', 'pm', 'task.assign', { instruction: 'Coordinate this work.' });

    backends.get('pm')!.emit({
      kind: 'delegation_receipt',
      text: 'Delegations this turn: 0 accepted · 2 refused.',
      receipt: { turn: 4, accepted: 0, refused: 2, pending: 0 },
    });
    backends.get('pm')!.emit({
      kind: 'turn_complete',
      result: { text: 'Both agents were dispatched.', isError: false },
    });

    const reply = bus.query({ type: 'task.complete' }).at(-1);
    expect(reply?.payload.instruction).toBe('Both agents were dispatched.');
    expect(reply?.payload.metadata).toMatchObject({
      turnId: origin.id,
      delegationReceipt: { accepted: 0, refused: 2, pending: 0 },
    });
    expect(bus.query({ type: 'ask.answer' })).toEqual([]);
    // A late change to TeamTools turn 4 finds the reply it belongs to.
    expect(mgr.turnIdForDelegationReceipt('pm', 4)).toBe(origin.id);
    expect(mgr.turnIdForDelegationReceipt('pm', 5)).toBeUndefined();
  });

  // v0.9.88 §5.5: the exact-content span travels with the reply it describes; one outside the text is dropped.
  it('carries a published span in the terminal metadata and drops one outside the reply text', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    bus.send('user', 'pm', 'task.assign', { instruction: 'Show the file.' });
    backends.get('pm')!.emit({
      kind: 'turn_complete',
      result: { text: 'Here:\n\nfirst version\nrework ok', isError: false, verbatim: { start: 7, length: 23 } },
    });
    const shown = bus.query({ type: 'task.complete' }).at(-1);
    expect(shown?.payload.instruction).toBe('Here:\n\nfirst version\nrework ok');
    expect(shown?.payload.metadata).toMatchObject({ verbatim: { start: 7, length: 23 } });

    bus.send('user', 'pm', 'task.assign', { instruction: 'Again.' });
    backends.get('pm')!.emit({
      kind: 'turn_complete',
      result: { text: 'short', isError: false, verbatim: { start: 2, length: 10 } },
    });
    const bad = bus.query({ type: 'task.complete' }).at(-1);
    expect((bad?.payload.metadata as { verbatim?: unknown }).verbatim).toBeUndefined();
  });

  // v0.9.90 §7: consumers read the backend's typed outcome from the terminal message, never the blank text.
  it('carries the backend\'s typed response outcome in the terminal metadata', async () => {
    mgr.create(makeConfig('dev', 'dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Write the file.' });
    const responseOutcome = { kind: 'empty-reply' as const, attempts: [{ attempt: 1, gateway: 'openrouter', inputBasis: 'reported' as const, inputTokens: 246_668 }] };
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: '', isError: false, responseOutcome } });
    expect(bus.query({ type: 'task.complete' }).at(-1)?.payload.metadata).toMatchObject({ responseOutcome });
  });

  it('never hands a stopped turn\'s receipt to the next turn', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    bus.send('user', 'pm', 'task.assign', { instruction: 'First.' });
    backends.get('pm')!.emit({
      kind: 'delegation_receipt',
      text: 'Delegations this turn: 1 accepted · 0 refused.',
      receipt: { turn: 1, accepted: 1, refused: 0, pending: 0 },
    });
    mgr.interrupt('pm');
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    const second = bus.send('user', 'pm', 'task.assign', { instruction: 'Second.' });
    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'No delegation this time.', isError: false } });

    const reply = bus.query({ type: 'task.complete' }).at(-1);
    expect(reply?.payload.metadata).toMatchObject({ turnId: second.id });
    expect((reply?.payload.metadata as { delegationReceipt?: unknown }).delegationReceipt).toBeUndefined();
  });

  it('retains the host-selected memory tier for the active turn and ignores message metadata', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const local = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      resolveTaskTier: () => 'economy',
    });
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('user', 'dev', 'task.assign', {
      instruction: 'Record a memory note.',
      metadata: { tier: 'premium' },
    });

    expect(local.currentTurnTier('dev')).toBe('economy');
  });

  it('keeps author model evidence bound to the exact admitted turn instead of a newer turn', async () => {
    let selectedModel: string | undefined = 'first-model';
    const local = new SessionManager(5, bus, {
      createBackend: config => { const backend = new FakeBackend(config); backends.set(config.id, backend); return backend; },
      resolveEnv: async () => ({}),
      resolveEffectiveExecutionIdentity: () => selectedModel ? createEffectiveExecutionIdentity(selectedModel, 'private-route', 1) : undefined,
    });
    try {
      local.create(makeConfig('dev', 'senior-dev'));
      await local.start('dev', { pin: 'take' });
      const backend = backends.get('dev')!;
      backend.emit({ kind: 'ready' });
      const first = bus.send('user', 'dev', 'task.assign', { instruction: 'First.' });
      expect(local.reportedModelForTurn('dev', first.id)).toBe('first-model');
      backend.emit({ kind: 'turn.complete', result: { text: 'Done.', isError: false } });
      selectedModel = undefined;
      const second = bus.send('user', 'dev', 'task.assign', { instruction: 'Second.' });
      expect(local.reportedModelForTurn('dev', second.id)).toBeUndefined();
      expect(local.reportedModelForTurn('dev', first.id)).toBe('first-model');
      expect(local.reportedModelForTurn('another-agent', first.id)).toBeUndefined();
      expect(local.reportedModelForTurn('dev', 'unknown-turn')).toBeUndefined();
    } finally { local.dispose(); }
  });

  it('runs final task policy against the Smart Mode identity before backend/progress side effects', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const observedModels: string[] = [];
    const local = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      resolveTaskModel: () => 'smart-selected-model',
      resolveEffectiveExecutionIdentity: (_config, reportedModelId) => {
        observedModels.push(reportedModelId);
        return createEffectiveExecutionIdentity(reportedModelId, 'route-a', 1);
      },
      admitTaskExecution: (_attempt, identity) => ({
        allowed: false,
        applied: true,
        policyId: ARTIFACT_REVIEW_POLICY_ID,
        code: 'refused-same-reported-model',
        reason: `refused ${identity?.reportedModelId}`,
      }),
    });
    local.create(makeConfig('reviewer', 'reviewer'));
    await local.start('reviewer', { pin: 'take' });
    localBackends.get('reviewer')!.emit({ kind: 'ready' });

    localBus.send('pm', 'reviewer', 'task.assign', {
      instruction: '审核这份文档',
      taskAttempt: {
        attemptId: 'attempt-review', contractId: 'contract-review', agentId: 'reviewer', grants: [],
        baselineWorkspaceAuthority: 'independent-agent-authority',
        contract: { review: { inputId: 'artifact' } },
      } as any,
    }, 'high', 'review-handle');

    expect(observedModels).toEqual(['smart-selected-model']);
    expect(localBackends.get('reviewer')!.turns).toEqual([]);
    expect(localBus.query({ type: 'task.admitted' })).toEqual([]);
    expect(localBus.query({ type: 'system.error' }).at(-1)?.payload).toMatchObject({
      instruction: 'refused smart-selected-model',
      metadata: { policyRefused: true, policyId: ARTIFACT_REVIEW_POLICY_ID },
    });
    expect(local.get('reviewer')?.status).toBe('idle');
  });

  it('emits task.admitted only after the exact attempt passes the final evaluator', async () => {
    const admitted: Message[] = [];
    const local = new SessionManager(5, bus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        backends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      resolveEffectiveExecutionIdentity: (_config, model) => createEffectiveExecutionIdentity(model, 'route-a', 1),
      admitTaskExecution: () => ({
        allowed: true, applied: false, policyId: ARTIFACT_REVIEW_POLICY_ID,
        code: 'not-marked', reason: 'not marked',
      }),
    });
    bus.onType('task.admitted', (message) => admitted.push(message));
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', {
      instruction: 'work',
      taskAttempt: { attemptId: 'a', contractId: 'c', agentId: 'dev', grants: [], contract: {}, baselineWorkspaceAuthority: 'independent-agent-authority' } as any,
    }, 'high', 'h');
    expect(admitted).toHaveLength(1);
    expect(backends.get('dev')!.turns).toEqual(['work']);
  });

  it('publishes host-observed timing beside the terminal reply', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('user', 'dev', 'task.assign', { instruction: 'inspect timing' });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'inspected', isError: false } });

    const terminal = bus.query({ type: 'task.complete' }).at(-1);
    expect(terminal?.payload.metadata?.turnTiming).toMatchObject({
      startedAt: expect.any(String),
      settledAt: expect.any(String),
      durationMs: expect.any(Number),
      approvalWaitMs: 0,
    });
  });

  it('carries declared task files as worker attachments without turning them into a scope grant', async () => {
    const scopedBus = new MessageBus();
    const scopedBackends = new Map<string, FakeBackend>();
    const readOnlyScope = {
      pathBase: '/workspace',
      commandCwd: '/workspace/src',
      readRoots: ['/workspace/src'],
      writeRoots: [],
    };
    const scopedManager = new SessionManager(5, scopedBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        scopedBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      resolveTaskWorkspaceAccess: () => ({ access: readOnlyScope }),
    });
    scopedManager.create(makeConfig('dev', 'senior-dev'));
    await scopedManager.start('dev', { pin: 'take' });
    scopedBackends.get('dev')!.emit({ kind: 'ready' });

    scopedBus.send('pm', 'dev', 'task.assign', {
      instruction: 'Inspect the owned file.',
      files: ['src/owned.ts', 'outside/never-writable.ts'],
      taskScope: { folderAccess: [{ path: 'src', permission: 'read' }] },
    });

    expect(scopedBackends.get('dev')!.attachments[0]).toMatchObject({
      files: ['src/owned.ts', 'outside/never-writable.ts'],
      taskWorkspaceAccess: readOnlyScope,
    });
    expect(scopedManager.currentTurnMode('dev')).toBe('act');
    const observed = scopedManager.currentTurnWorkspaceAccess('dev')!;
    expect(observed).toEqual(readOnlyScope);
    observed.readRoots.push('/not-admitted');
    expect(scopedManager.currentTurnWorkspaceAccess('dev')!.readRoots).toEqual(['/workspace/src']);
    scopedBackends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'inspected', isError: false } });
    expect(scopedManager.currentTurnWorkspaceAccess('dev')).toBeUndefined();
    expect(scopedManager.currentTurnMode('dev')).toBeUndefined();
    scopedManager.dispose();
    scopedBus.dispose();
  });

  it('emits one Phase A progress record for a correlated worker task without changing completion routing', async () => {
    const progress: Array<{ correlationId: string; toolCalls: number; modelRequests: number; outcome: string }> = [];
    mgr.on('session.taskProgress', (event) => progress.push({
      correlationId: event.data.correlationId,
      toolCalls: event.data.progress.toolCalls,
      modelRequests: event.data.progress.modelRequests,
      outcome: event.data.progress.outcome,
    }));
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'Inspect src/app.ts' }, 'normal', 'handle-progress');
    backends.get('dev')!.emit({ kind: 'model_request' });
    backends.get('dev')!.emit({ kind: 'tool_use', name: 'read_file', input: { path: 'src/app.ts' } });
    backends.get('dev')!.emit({
      kind: 'turn_complete',
      result: {
        text: 'Inspected.',
        isError: false,
        delegationEvidence: { hadToolActions: true, changedFiles: [], verification: { ran: false, passed: false } },
      },
    });

    expect(assignment.correlationId).toBe('handle-progress');
    expect(progress).toEqual([{ correlationId: 'handle-progress', toolCalls: 1, modelRequests: 1, outcome: 'framework-evidenced-output' }]);
    expect(bus.query({ type: 'task.complete' }).at(-1)?.correlationId).toBe('handle-progress');
  });

  it('shows Codex-native MCP activity but never counts it as UnodeAi-observed evidence', async () => {
    const progress: Array<{ toolCalls: number; outcome: string }> = [];
    const tools: any[] = [];
    mgr.on('session.taskProgress', (event) => progress.push({
      toolCalls: event.data.progress.toolCalls,
      outcome: event.data.progress.outcome,
    }));
    mgr.on('session.tool', (event) => tools.push(event.data));
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Use native docs.' }, 'normal', 'native-mcp-progress');

    backends.get('dev')!.emit({
      kind: 'native_mcp_activity', server: 'native-docs', tool: 'lookup', status: 'inProgress',
    });
    backends.get('dev')!.emit({
      kind: 'native_mcp_activity', server: 'native-docs', tool: 'lookup', status: 'completed',
    });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'Done.', isError: false } });

    expect(tools).toHaveLength(2);
    expect(tools[0].name).toContain('Codex-native MCP');
    // v0.9.105: the notice says the call is Codex's own, and that Codex's own permission questions still reach the
    // person (the Computer Use per-app card), without implying UnodeAi approved the call.
    expect(tools[1].summary).toContain('UnodeAi does not approve or check this call');
    expect(tools[1].summary).toContain('Computer Use asking to use an app, is shown to you as a card');
    expect(tools[1].summary).not.toContain('approved by UnodeAi');
    expect(tools[0].input.notice).toBe(tools[1].detail);
    expect(progress).toEqual([{ toolCalls: 0, outcome: 'no-framework-evidence' }]);
  });

  it('attaches only host-resolved task workspace access and fail-closes a rejected scope', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const access = {
      pathBase: '/workspace', commandCwd: '/workspace/src',
      readRoots: ['/workspace/src'], writeRoots: [],
    };
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      resolveTaskWorkspaceAccess: (_config, msg) =>
        msg.payload.instruction === 'deny scope'
          ? { reason: 'Task scope is outside this agent\'s configured Folder Access.' }
          : { access },
    });
    localMgr.create(makeConfig('dev', 'senior-dev'));
    await localMgr.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('pm', 'dev', 'task.assign', {
      instruction: 'audit scope',
      taskScope: { folderAccess: [{ path: 'src', permission: 'read' }] },
    });
    expect(localBackends.get('dev')!.attachments[0]?.taskWorkspaceAccess).toEqual(access);

    localBackends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    localBus.send('pm', 'dev', 'task.assign', {
      instruction: 'deny scope',
      taskScope: { folderAccess: [{ path: 'outside', permission: 'read' }] },
    });
    expect(localBackends.get('dev')!.turns).toEqual(['audit scope']);
    expect(localBus.query({ type: 'system.error' }).at(-1)?.payload.instruction).toMatch(/outside this agent/i);
    localMgr.dispose();
    localBus.dispose();
  });

  it('lets a coordinator run three read-only audits without changing write-capable agent configuration (R2)', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const agentIds = ['audit-a', 'audit-b', 'audit-c'];
    const readOnlyAccess = {
      pathBase: '/workspace', commandCwd: '/workspace',
      readRoots: ['/workspace'], writeRoots: [],
    };
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      resolveTaskWorkspaceAccess: () => ({ access: readOnlyAccess }),
    });
    for (const id of agentIds) {
      const config = makeConfig(id, 'reviewer');
      // These agents retain their normal write capability. No Agent Builder config is edited for the audit.
      config.allowedTools = ['read', 'write', 'execute'];
      localMgr.create(config);
      await localMgr.start(id, { pin: 'take' });
      localBackends.get(id)!.emit({ kind: 'ready' });
    }
    const view: TeamView = {
      list: () => [
        { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
        ...agentIds.map((id) => ({
          id, role: 'reviewer', name: id, status: 'idle',
          // TeamTools now enforces the same per-turn capability that the SessionManager test
          // resolver supplies below; model the real OpenAI-compatible recipients explicitly.
          capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], backend: 'openai-compat', taskScope: 'per-turn' as const },
        })),
      ],
      resolve: (ref) => agentIds.includes(ref) ? { id: ref } : undefined,
    };
    const team = new TeamTools('pm', view, localBus, { timeoutMs: 1_000, maxParallelDelegations: 3 });
    const scope = { folderAccess: [{ path: '.', permission: 'read' as const }] };
    for (const id of agentIds) {
      expect(await team.run('assign_task_async', {
        agent: id,
        instruction: 'Audit the assigned files; do not edit.',
        scope,
      })).toMatch(/Dispatched/);
    }
    for (const id of agentIds) {
      expect(localBackends.get(id)!.attachments[0]?.taskWorkspaceAccess).toEqual(readOnlyAccess);
      localBackends.get(id)!.emit({ kind: 'turn_complete', result: { text: `${id} complete`, isError: false } });
    }
    await expect(team.run('await_tasks', {})).resolves.toContain('audit-a complete');
    localMgr.dispose();
    localBus.dispose();
  });

  it('reports delegated progress without emitting task.complete before the worker finishes (R5 mutation gate)', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'Implement the requested change' });
    backends.get('dev')!.emit({ kind: 'tool_use', name: 'read_file', input: { path: 'src/app.ts' } });

    const statuses = bus.query({ type: 'task.status' });
    expect(statuses.map((message) => message.payload.instruction)).toEqual([
      'read_file · src/app.ts',
    ]);
    expect(statuses.map((message) => (message.payload.metadata as any)?.phase)).toEqual([
      'tool-running',
    ]);
    expect(statuses.at(-1)?.payload.metadata).toMatchObject({ progress: { source: 'tool', observed: true } });
    // Mutation: changing either progress send above back to task.complete makes this assertion fail.
    expect(bus.query({ type: 'task.complete' })).toEqual([]);

    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    expect(bus.query({ type: 'task.complete' })).toHaveLength(1);
    expect(assignment.type).toBe('task.assign');
  });

  it('emits a periodic delegated heartbeat only after host-observed tool work', async () => {
    vi.useFakeTimers();
    try {
      const localBus = new MessageBus();
      const localBackends = new Map<string, FakeBackend>();
      const localMgr = new SessionManager(5, localBus, {
        createBackend: (config) => {
          const backend = new FakeBackend(config);
          localBackends.set(config.id, backend);
          return backend;
        },
        resolveEnv: async () => ({}),
        delegationProgressHeartbeatMs: 1_000,
      });
      localMgr.create(makeConfig('dev', 'senior-dev'));
      await localMgr.start('dev', { pin: 'take' });
      localBackends.get('dev')!.emit({ kind: 'ready' });

      localBus.send('pm', 'dev', 'task.assign', { instruction: 'Inspect the project' });
      localBackends.get('dev')!.emit({ kind: 'tool_use', name: 'read_file', input: { path: 'src/app.ts' } });
      await vi.advanceTimersByTimeAsync(1_000);

      const heartbeat = localBus.query({ type: 'task.status' }).find((message) =>
        (message.payload.metadata as any)?.progress?.source === 'heartbeat'
      );
      expect(heartbeat?.payload.instruction).toBe('Still working: read_file · src/app.ts');
      expect(heartbeat?.payload.metadata).toMatchObject({ progress: { source: 'heartbeat', observed: false } });

      localBackends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(localBus.query({ type: 'task.status' }).filter((message) =>
        (message.payload.metadata as any)?.progress?.source === 'heartbeat'
      )).toHaveLength(1);
      localMgr.dispose();
      localBus.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports one safe Activity action while retaining a failed tool result in the session transcript (C3/C4)', async () => {
    const config = makeConfig('dev', 'senior-dev');
    config.workingDirectory = 'C:\\workspace';
    const toolEvents: Array<{ phase: 'use' | 'result'; name: string; ok?: boolean; summary?: string }> = [];
    mgr.on('session.tool', (event) => toolEvents.push(event.data));
    mgr.create(config);
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('pm', 'dev', 'task.assign', { instruction: 'Inspect the contract' }, 'normal', 'contract-task');
    backends.get('dev')!.emit({
      kind: 'tool_use',
      name: 'mcp__unode_files_00112233445566778899aabbccddeeff__read_file',
      input: { path: 'C:\\workspace\\WorkingDocuments\\contract.docx' },
    });
    backends.get('dev')!.emit({
      kind: 'tool_result',
      callId: 'call-1',
      name: 'mcp__unode_files_00112233445566778899aabbccddeeff__read_file',
      outcome: { status: 'failed', observedBy: 'host', failureKind: 'error' },
      summary: 'document parser failed',
      detail: 'invalid central directory',
    });

    const statuses = bus.query({ type: 'task.status' });
    expect(statuses.map((message) => message.payload.instruction)).toEqual([
      'read_file · WorkingDocuments/contract.docx',
    ]);
    expect(statuses.at(-1)?.payload.metadata).toMatchObject({
      activityIdentity: 'read_file\u0000path\u0000WorkingDocuments/contract.docx',
      progress: { source: 'tool', observed: true },
    });
    expect(toolEvents).toEqual([
      expect.objectContaining({ phase: 'use', name: 'mcp__unode_files_00112233445566778899aabbccddeeff__read_file' }),
      expect.objectContaining({
        phase: 'result', name: 'mcp__unode_files_00112233445566778899aabbccddeeff__read_file',
        outcome: { status: 'failed', observedBy: 'host', failureKind: 'error' }, summary: 'document parser failed',
      }),
    ]);
    // A failed result remains visible in session.tool, but cannot create a second action or renew a timeout.
    expect(statuses.filter((message) => (message.payload.metadata as any)?.progress?.observed === true)).toHaveLength(1);
  });

  // v0.9.101 T101-13: on a case-sensitive disk `/home/u/Proj` is another folder than the workspace `/home/u/proj`.
  // Windows path rules ignore case, and a POSIX path took them because path.win32 also counts `/home/...` as absolute.
  it('labels a POSIX path by POSIX rules, so a folder differing only in case is not shown as inside the workspace', async () => {
    const config = makeConfig('dev', 'senior-dev');
    config.workingDirectory = '/home/u/proj';
    mgr.create(config);
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Read the files' }, 'normal', 'case-task');
    backends.get('dev')!.emit({ kind: 'tool_use', name: 'read_file', input: { path: '/home/u/Proj/a.ts' } });
    backends.get('dev')!.emit({ kind: 'tool_use', name: 'read_file', input: { path: '/home/u/proj/src/b.ts' } });

    expect(bus.query({ type: 'task.status' }).map((message) => message.payload.instruction)).toEqual([
      'read_file',
      'read_file · src/b.ts',
    ]);
  });

  it('shows only reviewed structural targets and never persists command arguments or arbitrary MCP input (C3/C4j)', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Run the checks' }, 'normal', 'safe-feed');

    backends.get('dev')!.emit({
      kind: 'tool_use',
      name: 'run_command',
      input: { command: 'TOKEN=top-secret "C:\\Program Files\\node.exe" script.js --token hidden' },
    });
    backends.get('dev')!.emit({
      kind: 'tool_use',
      name: 'mcp__github__read_file',
      input: { path: 'token-from-an-external-server' },
    });
    backends.get('dev')!.emit({
      kind: 'tool_use',
      name: 'mcp__new_server__brand_new_action',
      input: { secret: 'never-render-this' },
    });
    backends.get('dev')!.emit({
      kind: 'tool_use',
      name: 'read_file',
      input: { path: '/outside/machine/private.txt' },
    });

    const activity = bus.query({ type: 'task.status' });
    expect(activity.map((message) => message.payload.instruction)).toEqual([
      'run_command · node.exe',
      'read_file',
      'brand_new_action',
      'read_file',
    ]);
    const persisted = JSON.stringify(activity);
    expect(persisted).not.toContain('top-secret');
    expect(persisted).not.toContain('Program Files');
    expect(persisted).not.toContain('script.js');
    expect(persisted).not.toContain('token-from-an-external-server');
    expect(persisted).not.toContain('never-render-this');
    expect(persisted).not.toContain('/outside/machine');
    expect(persisted).not.toContain('mcp__');
  });

  it('truncates only the middle of a long relative target and keeps the file name (C4e)', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Read the long path' });
    const target = `${'nested-folder/'.repeat(14)}Hosting_Agreement_v3_5.docx`;
    backends.get('dev')!.emit({ kind: 'tool_use', name: 'read_file', input: { path: target } });

    const status = bus.query({ type: 'task.status' }).at(-1)!;
    expect(status.payload.instruction).toContain('…/Hosting_Agreement_v3_5.docx');
    expect(status.payload.instruction).not.toContain(target);
    expect(status.payload.metadata?.activityIdentity).toBe(`read_file\u0000path\u0000${target}`);
  });

  it('never routes task.status into a coordinator turn (C4d)', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });

    bus.send('dev', 'pm', 'task.status', {
      instruction: 'read_file · src/app.ts',
      metadata: { progress: { source: 'tool', observed: true } },
    });

    expect(backends.get('pm')!.turns).toEqual([]);
  });

  it('settles an unfinished delegated turn as a structured partial result (R5 completion mutation gate)', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('pm', 'dev', 'task.assign', { instruction: 'Implement and verify the change' });
    backends.get('dev')!.emit({
      kind: 'tool_use',
      name: 'update_todos',
      input: { todos: [{ content: 'Run the verification suite', status: 'in_progress' }] },
    });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'partial notes', isError: false } });

    // Mutation: replacing the task.partial branch in SessionManager with task.complete turns this red.
    expect(bus.query({ type: 'task.complete' })).toEqual([]);
    const partial = bus.query({ type: 'task.partial' }).at(-1);
    expect(partial?.payload.instruction).toBe('partial notes');
    expect(partial?.payload.metadata).toMatchObject({
      completionState: 'partial',
      unfinishedActivity: 'Still working on Run the verification suite.',
      midPlan: true,
    });
  });

  it('routes a safety stop as typed partial work, never task.complete or worker failure', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('pm', 'dev', 'task.assign', { instruction: 'Review the full specification.' }, 'normal', 'stopped-handle');
    backends.get('dev')!.emit({
      kind: 'turn_complete',
      result: {
        text: 'Stopped: step safety limit after 100 steps.\n\nFAIL — two checks remain.',
        isError: false,
        stop: { state: 'stopped', reason: 'step-safety-limit', steps: 100, lastActivity: 'tool search_files completed' },
      },
    });

    expect(bus.query({ type: 'task.complete', correlationId: 'stopped-handle' })).toEqual([]);
    expect(bus.query({ type: 'system.error', correlationId: 'stopped-handle' })).toEqual([]);
    expect(bus.query({ type: 'task.partial', correlationId: 'stopped-handle' }).at(-1)?.payload.metadata).toMatchObject({
      completionState: 'partial',
      stopped: true,
      stopReason: 'step-safety-limit',
      stop: { state: 'stopped', steps: 100 },
      midPlan: true,
    });
  });

  it('notifies the task-attempt observer before publishing the partial terminal message', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const order: string[] = [];
    const local = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      onTaskAttemptTerminal: (attemptId) => order.push(`attempt:${attemptId}`),
    });
    localBus.onType('task.partial', () => order.push('message:partial'));
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('pm', 'dev', 'task.assign', {
      instruction: 'Implement and verify the change.',
      taskAttempt: {
        attemptId: 'attempt-partial', contractId: 'contract-partial', agentId: 'dev', grants: [],
        contract: {}, baselineWorkspaceAuthority: 'independent-agent-authority',
      } as any,
    }, 'normal', 'partial-handle');
    localBackends.get('dev')!.emit({
      kind: 'tool_use', name: 'update_todos',
      input: { todos: [{ content: 'Finish verification', status: 'in_progress' }] },
    });
    localBackends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'Partial report.', isError: false } });

    expect(order).toEqual(['attempt:attempt-partial', 'message:partial']);
  });

  it.each([
    ['task.assign', 'pm'],
    ['ask.question', 'unode'],
    ['agent.message', 'peer'],
    ['handoff', 'peer'],
    ['review.request', 'reviewer'],
    ['review.feedback', 'reviewer'],
  ] as const)('uses task.partial for unfinished directed non-user %s turns', async (type, from) => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    const origin = bus.send(from, 'dev', type, { instruction: 'Do the directed work.' });
    backends.get('dev')!.emit({
      kind: 'tool_use', name: 'update_todos',
      input: { todos: [{ content: 'Finish the evidence table', status: 'in_progress' }] },
    });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: `report from ${type}`, isError: false } });

    const partial = bus.query({ type: 'task.partial' }).at(-1);
    expect(partial).toMatchObject({ from: 'dev', to: from, correlationId: origin.id });
    expect(partial?.payload).toMatchObject({
      instruction: `report from ${type}`,
      metadata: { completionState: 'partial', unfinishedActivity: 'Still working on Finish the evidence table.' },
    });
  });

  it('keeps unfinished direct-user turns on the existing complete path', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    const origin = bus.send('user', 'dev', 'ask.question', { instruction: 'Do the work.' });
    backends.get('dev')!.emit({
      kind: 'tool_use', name: 'update_todos',
      input: { todos: [{ content: 'Finish later', status: 'in_progress' }] },
    });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'direct report', isError: false } });

    expect(bus.query({ type: 'task.partial' })).toEqual([]);
    expect(bus.query({ type: 'task.complete' }).at(-1)).toMatchObject({
      to: 'user', correlationId: origin.id, payload: { instruction: 'direct report' },
    });
  });

  it('emits a read-only context manifest beside the delivered turn', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const manifests: unknown[] = [];
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      getTurnContextManifest: (_config, msg) => createTurnContextManifest([
        textContextSource('user-request', 'Current task', 'chat', msg.payload.instruction, 'message routed to this agent'),
      ]),
    });
    localMgr.on('session.contextManifest', (event) => manifests.push(event.data));
    localMgr.create(makeConfig('dev', 'senior-dev'));
    await localMgr.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    const turn = localBus.send('user', 'dev', 'ask.question', { instruction: 'Inspect src/app.ts', metadata: { turnEpoch: 7 } });

    expect(manifests).toHaveLength(1);
    expect(manifests[0]).toMatchObject({ epoch: 7, manifest: { sourceCount: 1, estimatedTextTokens: expect.any(Number) } });
    expect((manifests[0] as { correlationId?: string }).correlationId).toBe(turn.id);
    expect(localBackends.get('dev')!.attachments[0]?.contextManifest?.entries[0]?.label).toBe('Current task');
    localBus.dispose();
  });

  it('uses one atomic context bundle so mutable memory cannot diverge from its receipt mid-turn', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    let bundleCalls = 0;
    let memoryVersion = 1;
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      getProjectContext: () => { throw new Error('atomic bundle must win'); },
      getTurnContextManifest: () => { throw new Error('atomic bundle must win'); },
      getTurnContextBundle: () => {
        bundleCalls += 1;
        const memoryBlock = `<shared_memory><note>snapshot-${memoryVersion}</note></shared_memory>`;
        const contextManifest = createTurnContextManifest([{
          kind: 'shared-memory', label: 'Shared team memory', location: '.unode/memory/notes.md',
          text: memoryBlock, reason: 'same snapshot',
          memoryTrustCounts: { untrusted: 1, humanAttested: 0 },
        }]);
        memoryVersion += 1; // models a memory_note write or watcher reload after selection
        return { projectContext: memoryBlock, contextManifest };
      },
    });
    localMgr.create(makeConfig('dev', 'senior-dev'));
    await localMgr.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('user', 'dev', 'ask.question', { instruction: 'Use the supplied memory.' });

    const attachments = localBackends.get('dev')!.attachments[0];
    expect(bundleCalls).toBe(1);
    expect(attachments?.projectContext).toContain('snapshot-1');
    expect(attachments?.projectContext).not.toContain('snapshot-2');
    expect(attachments?.contextManifest?.entries[0]).toMatchObject({
      bytes: Buffer.byteLength(attachments?.projectContext ?? '', 'utf8'),
      memoryTrustCounts: { untrusted: 1, humanAttested: 0 },
    });
    localMgr.dispose();
    localBus.dispose();
  });

  it('propagates agent A memory to agent B as untrusted, then exact-row attested, revoked, and edit-invalidated', async () => {
    let content = '';
    const memory = new SharedMemory(
      memoryFilePath('/ws'),
      async () => content,
      async (_file, appended) => { content += appended; },
      async () => undefined,
      async (root, relative) => path.resolve(root, relative)
    );
    const stateValues = new Map<string, unknown>();
    const attestations = new MemoryAttestationStore({
      get: <T>(key: string) => stateValues.get(key) as T | undefined,
      update: async (key: string, value: unknown) => { stateValues.set(key, value); },
    }, '/ws');
    await memory.append('agent-a', 'Shared boundary A', 'standard', 'contract');
    await memory.load();
    const exactRow = content.trimEnd();
    const digest = memoryRowDigest(exactRow);

    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      getTurnContextBundle: () => {
        const snapshot = memory.promptSnapshot(attestations.attestedDigests());
        return {
          projectContext: snapshot.block,
          contextManifest: createTurnContextManifest([{
            kind: 'shared-memory', label: 'Shared team memory', location: '.unode/memory/notes.md',
            text: snapshot.block, reason: 'same selected snapshot', memoryTrustCounts: snapshot.trustCounts,
          }]),
        };
      },
    });
    localMgr.create(makeConfig('agent-b', 'senior-dev'));
    const authorityBefore = {
      allowedTools: [...localMgr.get('agent-b')!.config.allowedTools],
      autoApprove: localMgr.get('agent-b')!.config.autoApprove,
      folderAccess: localMgr.get('agent-b')!.config.folderAccess,
    };
    await localMgr.start('agent-b', { pin: 'take' });
    const backend = localBackends.get('agent-b')!;
    backend.emit({ kind: 'ready' });

    const takeTurn = (instruction: string) => {
      localBus.send('user', 'agent-b', 'ask.question', { instruction });
      const attachments = backend.attachments.at(-1)!;
      backend.emit({ kind: 'turn_complete', result: { text: 'observed', isError: false } });
      return attachments;
    };

    const initial = takeTurn('Read team context.');
    expect(initial.projectContext).toContain('trust="untrusted"');
    expect(initial.contextManifest?.entries[0].memoryTrustCounts).toEqual({ untrusted: 1, humanAttested: 0 });

    await attestations.attest(digest);
    const attested = takeTurn('Read it again.');
    expect(attested.projectContext).toContain('trust="human-attested"');
    expect(attested.contextManifest?.entries[0].memoryTrustCounts).toEqual({ untrusted: 0, humanAttested: 1 });

    await attestations.revoke(digest);
    expect(takeTurn('After revocation.').projectContext).toContain('trust="untrusted"');
    await attestations.attest(digest);
    content = content.replace('Shared boundary A', 'Shared boundary B');
    await memory.load();
    expect(takeTurn('After edit.').projectContext).toContain('trust="untrusted"');
    expect({
      allowedTools: localMgr.get('agent-b')!.config.allowedTools,
      autoApprove: localMgr.get('agent-b')!.config.autoApprove,
      folderAccess: localMgr.get('agent-b')!.config.folderAccess,
    }).toEqual(authorityBefore);

    localMgr.dispose();
    localBus.dispose();
  });

  it('delivers opaque user-source receipts into a delegated turn manifest without duplicating standing context', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        localBackends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      getTurnContextManifest: (_config, message) => createTurnContextManifest([
        textContextSource('user-request', 'Current task', 'task.assign', message.payload.instruction, 'message routed to this agent'),
        ...(message.payload.delegationContentSources ?? []).map(delegatedContentManifestSource),
        textContextSource('project-conventions', 'Project conventions', 'workspace metadata', 'Use npm test.', 'fixed project-conventions path'),
      ]),
    });
    localMgr.create(makeConfig('dev', 'senior-dev'));
    await localMgr.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('pm', 'dev', 'task.assign', {
      instruction: 'Verify the customer title.',
      delegationContentSources: [{
        assetId: 'content-3', kind: 'context-mention', label: 'Customer brief', location: '@brief.md',
        textBytes: 88, mediaKind: 'text',
      }],
    });

    expect(localBackends.get('dev')!.turns[0]).toContain('content-3');
    const entries = localBackends.get('dev')!.attachments[0]?.contextManifest?.entries ?? [];
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Delegated user source: Customer brief', kind: 'context-mention', bytes: 88 }),
    ]));
    expect(entries.filter((entry) => entry.kind === 'project-conventions')).toHaveLength(1);
    localMgr.dispose();
    localBus.dispose();
  });

  // v0.9.102 R2 (design 2.1): what the backend is built with is the one assembled text, for the lead and for a worker;
  // the stored configuration keeps the agent's own prompt.
  it('builds each backend with the assembled role prompt, runtime rules and one shared contract (design 2.1)', async () => {
    const seen = new Map<string, AgentConfig>();
    const local = new SessionManager(5, new MessageBus(), {
      createBackend: (config) => { seen.set(config.id, config); return new FakeBackend(config); },
      resolveEnv: async () => ({}),
    });
    const lead = makeConfig('pm', 'pm');
    lead.systemPrompt = 'LEAD-ROLE-TEXT';
    lead.allowedTools = ['read', 'delegate'];
    const dev = makeConfig('dev', 'senior-dev');
    dev.systemPrompt = 'DEV-ROLE-TEXT';
    local.create(lead);
    local.create(dev);
    await local.start('pm', { pin: 'take' });
    await local.start('dev', { pin: 'take' });

    expect(seen.get('pm')!.systemPrompt).toBe(runtimeSystemPrompt(local.get('pm')!.config, 'pm'));
    expect(seen.get('dev')!.systemPrompt).toBe(runtimeSystemPrompt(local.get('dev')!.config, 'pm'));
    expect(seen.get('pm')!.systemPrompt).toContain('As the lead: do a small task yourself');
    expect(seen.get('dev')!.systemPrompt).toContain('Doing the work: focus on the deliverable');
    for (const id of ['pm', 'dev']) {
      expect(seen.get(id)!.systemPrompt.split('## How to work (shared by every agent)')).toHaveLength(2);
    }
    expect(local.get('pm')!.config.systemPrompt).toBe('LEAD-ROLE-TEXT');
    expect(local.get('dev')!.config.systemPrompt).toBe('DEV-ROLE-TEXT');
  });

  it('starts a pre-existing template-managed agent with the current template prompt and its playbooks', async () => {
    let backendConfig: AgentConfig | undefined;
    const local = new SessionManager(5, new MessageBus(), {
      createBackend: (config) => {
        backendConfig = config;
        return new FakeBackend(config);
      },
      resolveEnv: async () => ({}),
    });
    const oldTemplate = ROLE_TEMPLATES.pm.systemPrompt;
    ROLE_TEMPLATES.pm.systemPrompt = `${oldTemplate}\n\nA current shipped PM rule.`;
    try {
      // This is a known shipped default, not merely a stale `source: template` label. It is safe
      // to refresh at runtime; an unrecognized text value must instead remain user-owned.
      const config = makeConfig('pm', 'pm');
      config.systemPrompt = oldTemplate;
      config.systemPromptSource = 'template';
      config.roleTemplateKey = 'pm';
      config.playbooks = ['quality-gate-95'];
      local.create(config);

      await local.start('pm', { pin: 'take' });

      expect(backendConfig!.systemPrompt).toContain('A current shipped PM rule.');
      expect(backendConfig!.playbooks).toEqual(['quality-gate-95']);
    } finally {
      ROLE_TEMPLATES.pm.systemPrompt = oldTemplate;
    }
  });

  it('delivers a DIRECTED agent.message (send_message) as a backend turn, framed by sender', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('architect', 'dev', 'agent.message', { message: 'heads up: API shape changed' });

    expect(backends.get('dev')!.turns).toEqual(['Message from architect: heads up: API shape changed']);
  });

  it('does NOT start a turn for a broadcast agent.message (to *) — informational only', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.broadcast('architect', 'agent.message', { message: 'standup in 5' });

    expect(backends.get('dev')!.turns).toEqual([]);
    expect(mgr.get('dev')!.status).toBe('idle');
  });

  it('orders handoff intent before the actual wake and rechecks Stop while intent is saving', async () => {
    mgr.create(makeConfig('pm', 'pm')); await mgr.start('pm', { pin: 'take' }); backends.get('pm')!.emit({ kind: 'ready' });
    const backend = backends.get('pm')!; const consume = vi.fn(() => true);
    let release!: () => void; let began!: () => void;
    const saving = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { began = resolve; });
    mgr.queueAsyncDelegationWake('pm', { handle: 'h', ref: 'dev', text: 'ready' }, () => true, consume,
      async () => { began(); await saving; });
    await reached; expect(backend.turns).toEqual([]); expect(consume).not.toHaveBeenCalled();
    await mgr.stop('pm'); release(); await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(backend.turns).toEqual([]); expect(consume).not.toHaveBeenCalled();
  });

  it('delivers Claude wakes on the current launch and holds owed wakes during native resume', async () => {
    class ClaudeBackendFixture extends FakeBackend {
      override readonly snapshotKind = 'claude' as const;
      awaitingResume = false;
      ownsDelegation = false;
      nativeResumePending(): boolean { return this.awaitingResume; }
      hasPendingDelegationWork(): boolean { return this.ownsDelegation; }
    }
    const localBus = new MessageBus();
    const launches: ClaudeBackendFixture[] = [];
    let trusted = false;
    const local = new SessionManager(5, localBus, {
      createBackend: (cfg) => {
        const backend = new ClaudeBackendFixture(cfg);
        backend.awaitingResume = launches.length > 0;
        launches.push(backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      workspaceTrusted: () => trusted,
    });
    const config = { ...makeConfig('pm', 'pm'), backend: 'claude' as const };
    const notices: string[] = [];
    local.on('session.runtimeNotice', (event) => notices.push(event.data.text));
    local.create(config);
    await local.start('pm', { pin: 'take' });
    const restricted = launches[0];
    restricted.emit({ kind: 'ready' });
    restricted.ownsDelegation = true;
    trusted = true;
    local.workspaceTrustGranted();
    expect(restricted.stops).toBe(0);
    const consumeBefore = vi.fn(() => true);
    local.queueAsyncDelegationWake('pm', { handle: 'before', ref: 'dev', text: 'Result before resume.' }, () => true, consumeBefore);
    await vi.waitFor(() => expect(consumeBefore).toHaveBeenCalledTimes(1));
    expect(restricted.turns).toEqual([expect.stringContaining('Result before resume.')]);
    expect(launches).toHaveLength(1);
    restricted.emit({ kind: 'turn_complete', result: { text: 'Read the first result.', isError: false } });
    localBus.send('user', 'pm', 'ask.question', { instruction: 'Check the assignment status.' });
    expect(restricted.turns).toHaveLength(2);
    expect(launches).toHaveLength(1);
    expect(notices).toEqual(["pm will use the trusted folder on its next request after its team's work finishes."]);

    await local.stop('pm');
    await local.start('pm', { pin: 'reuse' });
    const resumed = launches[1];
    resumed.emit({ kind: 'ready' });
    const consumeAfter = vi.fn(() => true);
    local.queueAsyncDelegationWake('pm', { handle: 'after', ref: 'dev', text: 'Result after resume.' }, () => true, consumeAfter);
    await Promise.resolve();
    expect(consumeAfter).not.toHaveBeenCalled();
    expect(resumed.turns).toEqual([]);
    localBus.send('user', 'pm', 'ask.question', { instruction: 'Continue the conversation.' });
    expect(resumed.turns).toEqual(['Continue the conversation.']);
    resumed.awaitingResume = false;
    resumed.emit({ kind: 'turn_complete', result: { text: 'Resumed.', isError: false } });
    await vi.waitFor(() => expect(consumeAfter).toHaveBeenCalledTimes(1));
    expect(resumed.turns).toEqual(['Continue the conversation.', expect.stringContaining('Result after resume.')]);
  });

  it.each([
    { route: 'active nested assignment', snapshotKind: 'claude', assignment: 'active' },
    { route: 'queued nested assignment', snapshotKind: 'claude', assignment: 'queued' },
    { route: 'other backend', snapshotKind: undefined, assignment: undefined },
  ] as const)('keeps the trust restart notice for $route', async ({ snapshotKind, assignment }) => {
    class BackendFixture extends FakeBackend {
      override readonly snapshotKind = snapshotKind;
    }
    const localBus = new MessageBus();
    let trusted = false;
    const createBackend = vi.fn((config: AgentConfig) => new BackendFixture(config));
    const local = new SessionManager(5, localBus, {
      createBackend, resolveEnv: async () => ({}), workspaceTrusted: () => trusted,
    });
    const notices: string[] = [];
    local.on('session.runtimeNotice', (event) => notices.push(event.data.text));
    local.create(makeConfig('pm', 'pm'));
    local.create(makeConfig('nested', 'pm'));
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    createBackend.mock.results[0].value.emit({ kind: 'ready' });
    if (assignment === 'queued') localBus.send('user', 'dev', 'ask.question', { instruction: 'Read the fixture.' });
    if (assignment) localBus.send('nested', 'dev', 'task.assign', {
      instruction: 'Read the nested assignment.', delegationContentSources: [],
    }, 'normal', 'nested-assignment');

    trusted = true;
    local.workspaceTrustGranted();
    expect(notices).toEqual(['dev still runs without the trusted folder. Stop and restart it to use it.']);
  });

  it('runs queued work on the attached launch when a Workspace Trust refresh cannot save', async () => {
    const localBus = new MessageBus();
    const notices: string[] = [];
    const launches: FakeBackend[] = [];
    const save = Promise.withResolvers<void>();
    const saveSnapshot = vi.fn<() => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(save.promise);
    let trusted = false;
    const local = new SessionManager(5, localBus, {
      createBackend: (cfg) => {
        const backend = new FakeBackend(cfg);
        launches.push(backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      workspaceTrusted: () => trusted,
      saveSnapshot,
    });
    local.on('session.runtimeNotice', (event) => notices.push(event.data.text));
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    const restricted = launches[0];
    restricted.emit({ kind: 'ready' });
    trusted = true;
    local.workspaceTrustGranted();
    await vi.waitFor(() => expect(saveSnapshot).toHaveBeenCalledTimes(1));
    localBus.send('user', 'dev', 'ask.question', { instruction: 'First queued turn.' });
    localBus.send('user', 'dev', 'ask.question', { instruction: 'Second queued turn.' });
    expect(restricted.turns).toEqual([]);

    save.reject(new Error('Snapshot storage is unavailable.'));
    await vi.waitFor(() => expect(restricted.turns).toEqual(['First queued turn.']));
    restricted.emit({ kind: 'turn_complete', result: { text: 'First done.', isError: false } });
    await vi.waitFor(() => expect(restricted.turns).toEqual(['First queued turn.', 'Second queued turn.']));
    expect(launches).toHaveLength(1);
    expect(restricted.stops).toBe(0);
    expect(notices).toEqual(['dev still runs without the trusted folder. Stop and restart it to use it.']);
  });

  it('suppresses the Workspace Trust refresh failure notice when Stop owns the session', async () => {
    const notices: string[] = [];
    const createBackend = vi.fn((cfg: AgentConfig) => new FakeBackend(cfg));
    const prepare = Promise.withResolvers<void>();
    const prepareBackendStart = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockReturnValue(prepare.promise);
    let trusted = false;
    const local = new SessionManager(5, new MessageBus(), {
      createBackend, prepareBackendStart, resolveEnv: async () => ({}), workspaceTrusted: () => trusted,
    });
    local.on('session.runtimeNotice', (event) => notices.push(event.data.text));
    local.on('session.error', () => { void local.stop('dev'); });
    local.create(makeConfig('dev', 'senior-dev'));
    await local.start('dev', { pin: 'take' });
    createBackend.mock.results[0].value.emit({ kind: 'ready' });
    trusted = true;
    local.workspaceTrustGranted();
    await vi.waitFor(() => expect(prepareBackendStart).toHaveBeenCalledTimes(2));
    prepare.reject(new Error('Could not prepare the replacement.'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(local.get('dev')!.status).toBe('stopped');
    expect(notices).toEqual([]);
    expect(createBackend).toHaveBeenCalledTimes(1);
  });

  it('auto-wakes an idle PM once with all same-tick evidence-framed async results', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    const consumed: string[] = [];

    expect(mgr.queueAsyncDelegationWake(
      'pm',
      { handle: 'async_1', ref: 'dev', text: '[delegation: replied-not-verified]\nchanged files (recorded): src/a.ts\nDo not mark this step done.' },
      () => true,
      () => { consumed.push('async_1'); return true; }
    )).toBe(true);
    expect(mgr.queueAsyncDelegationWake(
      'pm',
      { handle: 'async_2', ref: 'tester', text: '[delegation: verified]\nchanged files (recorded): (none recorded)' },
      () => true,
      () => { consumed.push('async_2'); return true; }
    )).toBe(true);

    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(backends.get('pm')!.turns).toHaveLength(1);
    expect(backends.get('pm')!.turns[0]).toContain('Async delegation results arrived');
    expect(backends.get('pm')!.turns[0]).toContain('=== dev (async_1) ===');
    expect(backends.get('pm')!.turns[0]).toContain('[delegation: replied-not-verified]');
    expect(backends.get('pm')!.turns[0]).toContain('=== tester (async_2) ===');
    expect(consumed).toEqual(['async_1', 'async_2']);
    expect(mgr.get('pm')!.status).toBe('running');
  });

  it('keeps different run ids out of the same async wake turn', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    const consumed: string[] = [];
    const wakes: Message[] = [];
    bus.onType('ask.question', (message) => {
      if (message.from === 'unode') { wakes.push(message); }
    });

    mgr.queueAsyncDelegationWake(
      'pm', { handle: 'a-1', ref: 'dev', text: 'A result', runId: 'run-a' }, () => true,
      () => { consumed.push('a-1'); return true; }
    );
    mgr.queueAsyncDelegationWake(
      'pm', { handle: 'b-1', ref: 'tester', text: 'B result', runId: 'run-b' }, () => true,
      () => { consumed.push('b-1'); return true; }
    );

    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(backends.get('pm')!.turns).toEqual([expect.stringContaining('=== dev (a-1) ===')]);
    expect(backends.get('pm')!.turns[0]).not.toContain('=== tester (b-1) ===');
    expect(wakes).toHaveLength(1);
    expect(wakes[0].correlationId).toBe('run-a');
    expect(consumed).toEqual(['a-1']);

    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'A complete', isError: false } });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(backends.get('pm')!.turns[1]).toContain('=== tester (b-1) ===');
    expect(wakes[1].correlationId).toBe('run-b');
    expect(consumed).toEqual(['a-1', 'b-1']);
  });

  it('offers only marked results in a mixed wake and re-offers a slow result once', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    const backend = backends.get('pm')!;
    backend.emit({ kind: 'ready' });
    const slow = Promise.withResolvers<boolean>();
    const prepareSlow = vi.fn(() => slow.promise);
    const consumeSlow = vi.fn(() => true);
    const consumeReady = vi.fn(() => true);
    const consumeFailed = vi.fn(() => true);
    vi.useFakeTimers();
    try {
      mgr.queueAsyncDelegationWake('pm', { handle: 'slow', ref: 'dev', text: 'Slow result' }, () => true, consumeSlow, prepareSlow);
      mgr.queueAsyncDelegationWake('pm', { handle: 'failed', ref: 'dev', text: 'Failed result' }, () => true, consumeFailed, async () => false);
      mgr.queueAsyncDelegationWake('pm', { handle: 'ready', ref: 'dev', text: 'Ready result' }, () => true, consumeReady, async () => true);
      await vi.advanceTimersByTimeAsync(499);
      expect(backend.turns).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(backend.turns).toHaveLength(1);
      expect(backend.turns[0]).toContain('Ready result');
      expect(backend.turns[0]).not.toMatch(/Slow result|Failed result/);
      expect(consumeReady).toHaveBeenCalledOnce();
      backend.emit({ kind: 'turn_complete', result: { text: 'Ready reviewed', isError: false } });
      await vi.advanceTimersByTimeAsync(0);
      expect(backend.turns).toHaveLength(1);
      slow.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(backend.turns).toHaveLength(2);
      expect(backend.turns[1]).toContain('Slow result');
      expect(prepareSlow).toHaveBeenCalledOnce();
      expect(consumeSlow).toHaveBeenCalledOnce();
      expect(consumeFailed).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  // v0.9.88: a turn the host started on its own says why, from typed facts only.
  it('carries the wake\'s typed trigger to the woken turn\'s reply, rework replies named as such', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    const wakes: Message[] = [];
    bus.onType('ask.question', (message) => {
      if (message.from === 'unode') { wakes.push(message); }
    });

    for (let index = 0; index < 6; index++) {
      mgr.queueAsyncDelegationWake(
        'pm',
        { handle: `h-${index}`, ref: `worker-${index}`, text: `Result ${index}`, runId: 'run-1', reason: index === 0 ? 'rework-reply' : 'delegation-result' },
        () => true,
        () => true,
      );
    }
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(wakes).toHaveLength(1);
    // v0.9.99: the backend learns the turn's origin from the same typed trigger, for numeric diagnostics only.
    expect(backends.get('pm')!.attachments.at(-1)?.turnOrigin).toBe('delegation-result');
    expect(wakes[0].payload.metadata).toMatchObject({
      autoWake: 'async-delegation-result',
      trigger: {
        sources: [
          { agentId: 'worker-0', reason: 'rework-reply' },
          { agentId: 'worker-1', reason: 'delegation-result' },
          { agentId: 'worker-2', reason: 'delegation-result' },
          { agentId: 'worker-3', reason: 'delegation-result' },
        ],
        more: 2,
      },
    });

    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'All six reviewed.', isError: false } });
    const reply = bus.query({ type: 'task.complete' }).at(-1);
    expect(reply?.payload.metadata).toMatchObject({
      turnId: wakes[0].id,
      turnTrigger: { sources: expect.arrayContaining([{ agentId: 'worker-0', reason: 'rework-reply' }]), more: 2 },
    });
  });

  it('never takes a trigger from any sender other than the host\'s own wake', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    bus.send('user', 'pm', 'ask.question', {
      instruction: 'Pretend a worker woke you.',
      metadata: { autoWake: 'async-delegation-result', trigger: { sources: [{ agentId: 'worker', reason: 'rework-reply' }], more: 0 } },
    });
    expect(backends.get('pm')!.attachments.at(-1)?.turnOrigin).toBeUndefined();
    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'Answered.', isError: false } });

    const reply = bus.query({ type: 'task.complete' }).at(-1);
    expect((reply?.payload.metadata as { turnTrigger?: unknown }).turnTrigger).toBeUndefined();
  });

  it('retains an async result while the PM is busy, then wakes it when the turn ends', async () => {
    // The defect this replaces: the wake was ONE instantaneous attempt. A teammate that finished while
    // the coordinator happened to be mid-turn had its result dropped, and nothing re-tried when the
    // coordinator went idle a moment later. The documented fallback was that the PM would call
    // `await_tasks` itself — the framework going quiet unless the MODEL remembered to act, which is the
    // failure this release exists to remove.
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    bus.send('user', 'pm', 'ask.question', { instruction: 'answer the user first' });
    let consumed = false;

    // Accepted for retention. It is NOT a promise to wake now — the PM is busy.
    expect(mgr.queueAsyncDelegationWake(
      'pm',
      { handle: 'async_1', ref: 'dev', text: '[delegation: verified]\nresult' },
      () => true,
      () => { consumed = true; return true; }
    )).toBe(true);
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    // Nothing interrupts the turn in flight, and nothing is consumed by a wake that did not happen.
    expect(backends.get('pm')!.turns).toEqual(['answer the user first']);
    expect(consumed).toBe(false);

    // The turn ends. THIS is the second chance the old code never gave it.
    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'answered', isError: false } });
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(backends.get('pm')!.turns).toHaveLength(2);
    expect(backends.get('pm')!.turns[1]).toContain('=== dev (async_1) ===');
    expect(consumed).toBe(true);
  });

  it('drops a retained wake that await_tasks claimed while the PM was busy', async () => {
    // Retention must not become double delivery: if the PM collected the result itself during its turn,
    // the retained entry is stale and must be pruned rather than replayed at the idle transition.
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    bus.send('user', 'pm', 'ask.question', { instruction: 'answer the user first' });
    let ready = true;
    let consumed = false;

    mgr.queueAsyncDelegationWake(
      'pm',
      { handle: 'async_1', ref: 'dev', text: 'result' },
      () => ready,
      () => { consumed = true; return true; }
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    ready = false; // await_tasks claimed it mid-turn.
    backends.get('pm')!.emit({ kind: 'turn_complete', result: { text: 'answered', isError: false } });
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(backends.get('pm')!.turns).toEqual(['answer the user first']);
    expect(consumed).toBe(false);
  });

  it('does not consume an auto-wake result when the PM becomes busy before the queued wake starts', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    let consumed = false;

    expect(mgr.queueAsyncDelegationWake(
      'pm',
      { handle: 'async_1', ref: 'dev', text: '[delegation: verified]\nresult' },
      () => true,
      () => { consumed = true; return true; }
    )).toBe(true);
    bus.send('user', 'pm', 'ask.question', { instruction: 'user message won the race' });
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(backends.get('pm')!.turns).toEqual(['user message won the race']);
    expect(consumed).toBe(false);
  });

  it('does not wake the PM when a queued delegation was cancelled before injection', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });
    let consumed = false;

    expect(mgr.queueAsyncDelegationWake(
      'pm',
      { handle: 'async_cancelled', ref: 'dev', text: '[delegation: no-evidence]\ncancelled' },
      () => false, // TeamTools.cancelPending removed it before the scheduled wake ran.
      () => { consumed = true; return true; }
    )).toBe(true);
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(backends.get('pm')!.turns).toEqual([]);
    expect(consumed).toBe(false);
    expect(mgr.get('pm')!.status).toBe('idle');
  });

  it('republishes a turn_complete as task.complete back to the original sender', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const completions: Message[] = [];
    bus.onType('task.complete', (m) => { completions.push(m); });

    const assign = bus.send('architect', 'dev', 'task.assign', { instruction: 'do it' });
    backends.get('dev')!.emit({
      kind: 'turn_complete',
      result: { text: 'done', isError: false, usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } },
    });

    expect(completions).toHaveLength(1);
    expect(completions[0].from).toBe('dev');
    expect(completions[0].to).toBe('architect');
    expect(completions[0].correlationId).toBe(assign.id);
    expect(completions[0].payload.metadata?.turnEpoch).toBe(1);
    expect(mgr.get('dev')!.status).toBe('idle');
    expect(mgr.get('dev')!.usage!.costUsd).toBeCloseTo(0.01);
  });

  it('does not emit task.complete when a coordinator still has a timed-out delegation', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });

    const completions: Message[] = [];
    const errors: Message[] = [];
    bus.onType('task.complete', (message) => completions.push(message));
    bus.onType('system.error', (message) => errors.push(message));

    const assign = bus.send('user', 'pm', 'task.assign', { instruction: 'coordinate the work' });
    backends.get('pm')!.emit({
      kind: 'turn_complete',
      result: { text: 'The developer did not answer before the wait expired.', isError: false, unresolvedReason: 'delegation-timeout' },
    });

    expect(completions).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ from: 'pm', to: 'user', correlationId: assign.id });
    expect(errors[0].payload.metadata).toMatchObject({ isError: true, unresolvedReason: 'delegation-timeout' });
  });

  it('forwards assistant deltas as session.stream events', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const deltas: Array<{ delta: string; epoch: number }> = [];
    mgr.on('session.stream', (e) => deltas.push(e.data));

    bus.send('user', 'dev', 'task.assign', { instruction: 'stream' });
    backends.get('dev')!.emit({ kind: 'assistant_delta', delta: 'hel' });
    backends.get('dev')!.emit({ kind: 'assistant_delta', delta: 'lo' });

    expect(deltas).toEqual([{ delta: 'hel', epoch: 1 }, { delta: 'lo', epoch: 1 }]);
  });

  it('keeps the same epoch across interject because Steer is not cancel', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const epochs: number[] = [];
    mgr.on('session.stream', (e) => epochs.push(e.data.epoch));

    bus.send('user', 'dev', 'task.assign', { instruction: 'stream', metadata: { turnEpoch: 7 } });
    backends.get('dev')!.emit({ kind: 'assistant_delta', delta: 'before steer' });
    mgr.interjectAgent('dev', 'adjust course');
    backends.get('dev')!.emit({ kind: 'assistant_delta', delta: 'after steer' });

    expect(backends.get('dev')!.interjects).toEqual(['adjust course']);
    expect(epochs).toEqual([7, 7]);
  });

  it('forwards tool activity to session events', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const tools: unknown[] = [];
    mgr.on('session.tool', (e) => tools.push(e.data));

    backends.get('dev')!.emit({ kind: 'tool_use', callId: 'call-1', name: 'read_file', input: { path: 'a.ts' } });
    backends.get('dev')!.emit({
      kind: 'tool_result', callId: 'call-1', name: 'read_file',
      outcome: { status: 'success', observedBy: 'provider-protocol' }, summary: 'read_file a.ts', detail: 'content',
    });

    expect(tools).toEqual([
      { phase: 'use', callId: 'call-1', name: 'read_file', input: { path: 'a.ts' }, epoch: 0 },
      {
        phase: 'result', callId: 'call-1', name: 'read_file',
        outcome: { status: 'success', observedBy: 'provider-protocol' },
        summary: 'read_file a.ts', detail: 'content', diff: undefined, epoch: 0,
      },
    ]);
  });

  it('v0.9.91: forwards only the typed outcome, with no label beside it and nothing read from the text', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    const tools: any[] = [];
    mgr.on('session.tool', (e) => tools.push(e.data));

    backends.get('dev')!.emit({
      kind: 'tool_result', callId: 'call-1', name: 'Read',
      outcome: { status: 'failed', observedBy: 'provider-protocol', failureKind: 'error' },
      // Wording the retired phrase table would have read as not_found or blocked.
      summary: 'File does not exist', detail: 'user denied: not found',
    });
    backends.get('dev')!.emit({
      kind: 'tool_result', callId: 'call-2', name: 'Bash',
      outcome: { status: 'refused', observedBy: 'host', reason: 'consent' }, summary: 'all good', detail: 'ok',
    });

    expect(tools.map((tool) => [tool.callId, tool.outcome])).toEqual([
      ['call-1', { status: 'failed', observedBy: 'provider-protocol', failureKind: 'error' }],
      ['call-2', { status: 'refused', observedBy: 'host', reason: 'consent' }],
    ]);
    // No competing truth: a card's success or failure label is projected where the card is shown.
    expect(tools.some((tool) => 'ok' in tool || 'failureKind' in tool)).toBe(false);
  });

  // "No number" had two unrelated causes and one rendering: a blank pill. Reported on 2026-08-11 as the
  // feature being absent. The meter must distinguish a runtime that cannot report from one that has not
  // started, because the user's next action is different in each case.
  it('separates a runtime that cannot report context from one that has not started', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    mgr.create({
      ...makeConfig('http', 'senior-dev'),
      provider: { providerId: 'unode', apiKeySecretName: 'UNODE_API_KEY' },
      model: 'deepseek-v3',
      backend: 'openai-compat',
    });

    // Neither is started. Since v0.9.90 every shipped runtime reports its size, so both are waiting to fill in.
    expect(mgr.contextMeter('http')).toEqual({ kind: 'not-started' });
    expect(mgr.contextMeter('dev')).toEqual({ kind: 'not-started' });
    expect(mgr.contextMeter('nobody')).toBeUndefined();

    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    // Started, but this fake backend has no measure at all — the genuinely unsupported case.
    expect(mgr.contextMeter('dev')).toEqual({ kind: 'unsupported' });

    // A native runtime before its first report says so, and once it reports, the meter shows that report.
    let projection: unknown = { basis: 'unavailable', window: 200_000, windowSource: 'measured' };
    (backends.get('dev') as any).contextControl = { projectNextTurn: () => projection, compact: async () => ({ kind: 'skipped', reason: 'nothing-droppable' }) };
    expect(mgr.contextMeter('dev')).toEqual({ kind: 'awaiting-report' });
    projection = { tokens: 50_000, basis: 'reported-plus-delta', window: 200_000, windowSource: 'measured' };
    expect(mgr.contextMeter('dev')).toEqual({ kind: 'usage', usage: { tokens: 50_000, window: 200_000, ratio: 0.25, source: 'measured' } });

    // A backend that measures its own held history still wins.
    (backends.get('dev') as any).contextUsage = () => ({ tokens: 10, window: 100, ratio: 0.1, source: 'assumed' });
    expect(mgr.contextMeter('dev')).toEqual({
      kind: 'usage',
      usage: { tokens: 10, window: 100, ratio: 0.1, source: 'assumed' },
    });
  });

  // The action must agree with the meter. Codex audit, 2026-08-11: compactSession returned a bare
  // supported:false for an unstarted agent, so the command answered "this backend manages its own context"
  // while the composer beside it said "start the agent" — about the same agent, at the same moment.
  it('tells an unstarted agent apart from a runtime that owns its own context', async () => {
    mgr.create({
      ...makeConfig('http', 'senior-dev'),
      provider: { providerId: 'unode', apiKeySecretName: 'UNODE_API_KEY' },
      model: 'deepseek-v3',
      backend: 'openai-compat',
    });
    mgr.create(makeConfig('cli', 'senior-dev'));

    expect(await mgr.compactSession('http')).toMatchObject({ supported: false, reason: 'not-started' });
    // v0.9.90: an unstarted Claude agent is not started, not unsupported — it compacts once it runs.
    expect(await mgr.compactSession('cli')).toMatchObject({ supported: false, reason: 'not-started' });
    expect(await mgr.compactSession('nobody')).toMatchObject({ supported: false, reason: 'unknown-session' });

    // Started, but this fake backend cannot summarize — the genuine unsupported case, not a startup gap.
    await mgr.start('http', { pin: 'take' });
    backends.get('http')!.emit({ kind: 'ready' });
    expect(await mgr.compactSession('http')).toMatchObject({ supported: false, reason: 'unsupported' });
  });

  it('reports an observed context window without saving it to the roster', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const observed: unknown[] = [];
    mgr.on('session.contextWindowObserved', (e) => observed.push(e.data));

    backends.get('dev')!.emit({
      kind: 'context_overflow',
      model: 'gateway-model',
      tokens: 96_000,
      observedAt: '2026-08-10T00:00:00.000Z',
    });

    expect(observed).toEqual([{ model: 'gateway-model', tokens: 96_000 }]);
    expect(mgr.get('dev')!.config.observedContextWindow).toBeUndefined();
  });

  it('forwards turn context after completion', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const contexts: unknown[] = [];
    mgr.on('session.context', (e) => contexts.push(e.data));

    bus.send('user', 'dev', 'task.assign', { instruction: 'measure' });
    backends.get('dev')!.emit({
      kind: 'turn_complete',
      result: {
        text: 'done',
        isError: false,
        context: { tokens: 50, window: 100, ratio: 0.5 },
      },
    });

    expect(contexts).toEqual([{ tokens: 50, window: 100, ratio: 0.5 }]);
  });

  it('interrupts the backend for the selected agent', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('user', 'dev', 'task.assign', { instruction: 'long turn' });
    mgr.interrupt('dev');

    expect(backends.get('dev')!.aborts).toBe(1);
  });

  it('cancels a stuck turn immediately and ignores stale backend completions', async () => {
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    backends.get('pm')!.emit({ kind: 'ready' });

    const completions: Message[] = [];
    const errors: Message[] = [];
    bus.onType('task.complete', (m) => completions.push(m));
    bus.onType('system.error', (m) => errors.push(m));

    const first = backends.get('pm')!;
    bus.send('user', 'pm', 'ask.question', { instruction: 'long orchestration' });

    mgr.interrupt('pm');

    expect(first.aborts).toBe(1);
    expect(first.stops).toBe(1);
    expect(mgr.get('pm')!.status).toBe('stopped');
    expect(errors).toHaveLength(1);
    expect(errors[0].from).toBe('pm');
    expect(errors[0].to).toBe('user');
    expect(errors[0].payload.instruction).toBe('Stopped by user.');
    expect(errors[0].payload.metadata?.turnEpoch).toBe(2);

    first.emit({ kind: 'turn_complete', result: { text: 'late stale answer', isError: false } });
    expect(completions).toHaveLength(0);

    bus.send('user', 'pm', 'ask.question', { instruction: 'try again' });
    await new Promise((r) => setTimeout(r, 0));
    const replacement = backends.get('pm')!;
    expect(replacement).not.toBe(first);
    replacement.emit({ kind: 'ready' });

    expect(replacement.turns).toEqual(['try again']);
  });

  it('cancels only the delegation identified by its correlation handle and publishes a cancellation receipt', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    const errors: Message[] = [];
    bus.onType('system.error', (message) => errors.push(message));

    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'long delegated work' }, 'high', 'delegation-a');
    expect(mgr.cancelDelegation('dev', assignment.correlationId!, 'Coordinator cancelled delegation-a.')).toBe(true);

    expect(backends.get('dev')!.aborts).toBe(1);
    expect(backends.get('dev')!.stops).toBe(1);
    expect(errors).toEqual([expect.objectContaining({
      from: 'dev', to: 'pm', correlationId: 'delegation-a',
      payload: expect.objectContaining({
        instruction: 'Coordinator cancelled delegation-a.', metadata: expect.objectContaining({ cancelled: true }),
      }),
    })]);
    expect(bus.query({ type: 'task.status', correlationId: 'delegation-a' }).at(-1)?.payload.metadata).toMatchObject({
      phase: 'cancellation-requested',
    });

    // The old backend can still emit, but it no longer owns this turn and cannot publish a completion.
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'late work', isError: false } });
    expect(bus.query({ type: 'task.complete', correlationId: 'delegation-a' })).toEqual([]);
  });

  it('keeps silent delegated work running after a Claude idle observation, until the user stops it', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    const assignment = bus.send('pm', 'dev', 'task.assign', { instruction: 'silent delegated work' }, 'high', 'delegation-watchdog');

    backends.get('dev')!.emit({ kind: 'watchdog_idle', idleMs: 900_000 });

    expect(bus.query({ type: 'system.error', correlationId: assignment.correlationId })).toEqual([]);
    expect(mgr.get('dev')?.status).toBe('running');
    expect(backends.get('dev')!.aborts).toBe(0);
    expect(backends.get('dev')!.stops).toBe(0);
    mgr.interrupt('dev');
    const error = bus.query({ type: 'system.error', correlationId: assignment.correlationId }).at(-1);
    expect(error?.payload.metadata).toMatchObject({ cancelled: true });
    expect(backends.get('dev')!.aborts).toBe(1);
    expect(backends.get('dev')!.stops).toBe(1);
  });

  it('interjectAgent steers a BUSY agent mid-turn (G-001)', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('user', 'dev', 'task.assign', { instruction: 'work' }); // now running

    mgr.interjectAgent('dev', 'use read_file instead');

    expect(backends.get('dev')!.interjects).toEqual(['use read_file instead']);
  });

  describe('the request a delegated task belongs to', () => {
    it('a delegated task is admitted under the request it belongs to', async () => {
      const seen: Array<string | undefined> = [];
      const localBus = new MessageBus();
      const localBackends = new Map<string, FakeBackend>();
      const localMgr = new SessionManager(5, localBus, { createBackend: (config) => { const made = new FakeBackend(config); localBackends.set(config.id, made); return made; },
        resolveEnv: async () => ({}),
        resolveTaskWorkspaceAccess: (_config, _msg, requestId) => { seen.push(requestId); return { access: { pathBase: '/ws', readRoots: ['/ws'], writeRoots: [] } }; } });
      for (const [id, role] of [['pm', 'project-manager'], ['dev', 'senior-dev']]) {
        localMgr.create(makeConfig(id, role));
        await localMgr.start(id, { pin: 'take' });
        localBackends.get(id)!.emit({ kind: 'ready' });
      }
      localBus.send('user', 'pm', 'task.assign', { instruction: 'plan' });
      const request = localMgr.currentRequestId('pm')!;
      localBus.send('pm', 'dev', 'task.assign', { instruction: 'do', taskScope: { folderAccess: [{ path: 'src', permission: 'read' }] } });
      expect(seen).toEqual([request]);
      expect(localMgr.currentRequestId('dev')).toBe(request);
      localMgr.dispose();
      localBus.dispose();
    });
  });

  it('interjectAgent to an IDLE agent runs it as a normal turn, never as a dropped interjection', async () => {
    // The real OpenAICompatBackend.interject() bails with "interject ignored: agent is idle" — so the old
    // path silently discarded a message sent to an idle agent. It is a normal turn; deliver it.
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    mgr.interjectAgent('dev', 'use read_file instead');

    expect(backends.get('dev')!.turns).toEqual(['use read_file instead']);
    expect(backends.get('dev')!.interjects).toEqual([]);
  });

  it('serializes two tasks to a busy agent and routes each completion to its own sender', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' }); // -> idle

    const completes: Message[] = [];
    bus.onType('task.complete', (m) => completes.push(m));

    // A from alice; while it runs, B from bob arrives — B must queue, not overwrite A's origin.
    const a = bus.send('alice', 'dev', 'task.assign', { instruction: 'A' });
    const b = bus.send('bob', 'dev', 'task.assign', { instruction: 'B' });
    expect(backends.get('dev')!.turns).toEqual(['A']); // one at a time

    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'doneA', isError: false } });
    expect(backends.get('dev')!.turns).toEqual(['A', 'B']); // B delivered after A completes

    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'doneB', isError: false } });

    // Each completion goes to the right original sender — no cross-talk, no broadcast.
    expect(completes.map((m) => [m.to, m.payload.instruction])).toEqual([
      ['alice', 'doneA'],
      ['bob', 'doneB'],
    ]);
    expect(completes.map((m) => m.correlationId)).toEqual([a.id, b.id]);
  });

  it('lazily starts a stopped agent when a message is routed to it', async () => {
    mgr.create(makeConfig('rev', 'reviewer'));
    expect(mgr.get('rev')!.status).toBe('stopped');

    bus.send('user', 'rev', 'review.request', { instruction: 'review this' });
    // start() is async; give the microtask queue a tick.
    await new Promise((r) => setTimeout(r, 0));
    backends.get('rev')!.emit({ kind: 'ready' });

    expect(backends.get('rev')!.turns).toEqual(['review this']);
  });

  it('ignores an agent reacting to its own outgoing messages', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('dev', 'dev', 'task.assign', { instruction: 'self' });
    expect(backends.get('dev')!.turns).toEqual([]);
  });

  it('passes resolveTaskModel as a per-turn Smart Mode model without mutating configured model', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveTaskModel: (_config, msg) =>
        (msg.payload?.metadata as { tier?: string } | undefined)?.tier === 'premium' ? 'opus-x' : 'flash-y',
    });
    localMgr.create(makeConfig('rev', 'reviewer'));
    await localMgr.start('rev', { pin: 'take' });
    localBackends.get('rev')!.emit({ kind: 'ready' });

    localBus.send('user', 'rev', 'review.request', { instruction: 'r1' });
    expect(localBackends.get('rev')!.attachments[0]?.model).toBe('flash-y');
    expect(localMgr.get('rev')!.config.model).toBe('claude-sonnet-4-20250514');

    // Complete the first turn so the agent is idle before the next task is delivered (turns serialize).
    localBackends.get('rev')!.emit({ kind: 'turn_complete', result: { text: 'ok', isError: false } });
    localBus.send('user', 'rev', 'task.assign', { instruction: 'big', metadata: { tier: 'premium' } });
    expect(localBackends.get('rev')!.attachments[1]?.model).toBe('opus-x');
    expect(localMgr.get('rev')!.config.model).toBe('claude-sonnet-4-20250514');
  });

  it('freezes Smart Mode identity from the selected tier model rather than config.model', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveTaskModel: () => 'tier-model',
      resolveEffectiveExecutionIdentity: (_config, model) => createEffectiveExecutionIdentity(model, 'unode', 3),
    });
    localMgr.create(makeConfig('rev', 'reviewer'));
    await localMgr.start('rev', { pin: 'take' });
    localBackends.get('rev')!.emit({ kind: 'ready' });

    localBus.send('user', 'rev', 'review.request', { instruction: 'review' });
    expect(localMgr.effectiveExecutionIdentity('rev')).toEqual(createEffectiveExecutionIdentity('tier-model', 'unode', 3));
    expect(localMgr.get('rev')!.config.model).toBe('claude-sonnet-4-20250514');
    localBackends.get('rev')!.emit({ kind: 'turn_complete', result: { text: 'ok', isError: false } });
    expect(localMgr.effectiveExecutionIdentity('rev')).toEqual(createEffectiveExecutionIdentity('tier-model', 'unode', 3));
  });

  it('passes selected Smart Mode tier params through the model-param resolver', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveTaskModelParams: (_config, msg) =>
        (msg.payload?.metadata as { tier?: string } | undefined)?.tier === 'premium'
          ? { reasoning_effort: 'high', temperature: 0.9 }
          : undefined,
      resolveModelParams: (config, tierParams) => ({
        ...tierParams,
        ...config.modelParams,
      }),
    });
    const cfg = makeConfig('rev', 'reviewer');
    cfg.modelParams = { temperature: 0.2 };
    localMgr.create(cfg);
    await localMgr.start('rev', { pin: 'take' });
    localBackends.get('rev')!.emit({ kind: 'ready' });

    localBus.send('user', 'rev', 'task.assign', { instruction: 'big', metadata: { tier: 'premium' } });

    expect(localBackends.get('rev')!.attachments[0]?.modelParams).toEqual({
      reasoning_effort: 'high',
      temperature: 0.2,
    });
  });

  it('estimates Smart Mode turn cost against the per-turn model, not the configured model', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const pricedModels: string[] = [];
    const localMgr = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveTaskModel: () => 'smart-priced-model',
      estimateCost: (model, input, output) => {
        pricedModels.push(model);
        return model === 'smart-priced-model' ? input + output : 0;
      },
    });
    localMgr.create(makeConfig('rev', 'reviewer'));
    await localMgr.start('rev', { pin: 'take' });
    localBackends.get('rev')!.emit({ kind: 'ready' });

    localBus.send('user', 'rev', 'task.assign', { instruction: 'priced' });
    localBackends.get('rev')!.emit({
      kind: 'turn_complete',
      result: { text: 'ok', isError: false, usage: { inputTokens: 2, outputTokens: 3 } },
    });

    expect(pricedModels).toEqual(['smart-priced-model']);
    expect(localMgr.get('rev')!.config.model).toBe('claude-sonnet-4-20250514');
    expect(localMgr.get('rev')!.usage?.costUsd).toBe(5);
  });

  it('passes chat mode to backend attachments and normalizes invalid values to act', async () => {
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    bus.send('user', 'dev', 'ask.question', { instruction: 'plan this', mode: 'plan' });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'planned', isError: false } });
    bus.send('user', 'dev', 'ask.question', { instruction: 'act fallback', mode: 'oops' as any });

    expect(backends.get('dev')!.attachments.map((a) => a?.mode)).toEqual(['plan', 'act']);
  });

  it('keeps .unode/rules.md project context off the startup system prompt, without mutating config (P1)', async () => {
    const localBus = new MessageBus();
    let seenPrompt = '';
    const mgr2 = new SessionManager(5, localBus, {
      createBackend: (c) => { seenPrompt = c.systemPrompt; return new FakeBackend(c); },
      resolveEnv: async () => ({}),
      getProjectContext: () => 'Use strict TypeScript',
    });
    const cfg = makeConfig('dev', 'senior-dev');
    cfg.systemPrompt = 'You are a dev.';
    mgr2.create(cfg);
    await mgr2.start('dev', { pin: 'take' });

    expect(seenPrompt).toContain('You are a dev.');
    expect(seenPrompt).not.toContain('<project_context>');
    // The stored config remains clean; current rules are attached at the tail of every delivered turn.
    expect(mgr2.get('dev')!.config.systemPrompt).toBe('You are a dev.');
  });

  it('passes the latest project context to every delivered turn (F4)', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    let projectContext = 'v1';
    const mgr2 = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      getProjectContext: () => projectContext,
    });
    mgr2.create(makeConfig('dev', 'senior-dev'));
    await mgr2.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('user', 'dev', 'task.assign', { instruction: 'one' });
    projectContext = 'v2';
    localBackends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    localBus.send('user', 'dev', 'task.assign', { instruction: 'two' });

    expect(localBackends.get('dev')!.attachments.map((a) => a?.projectContext)).toEqual(['v1', 'v2']);
  });

  it('does not attach workspaceContext when the host gatherer returns nothing', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const mgr2 = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      getWorkspaceContext: () => undefined,
    });
    mgr2.create(makeConfig('dev', 'senior-dev'));
    await mgr2.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('user', 'dev', 'task.assign', { instruction: 'one' });
    await new Promise((r) => setTimeout(r, 0));

    expect(localBackends.get('dev')!.attachments[0]?.workspaceContext).toBeUndefined();
  });

  it('attaches formatted workspaceContext returned by the host gatherer', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    const workspaceContext = [
      'Active file: src/app.ts',
      '--- Active editor snippet ---',
      'export const value = 1;',
      '(truncated - use read_file for the rest)',
      '--- Diagnostics ---',
      'src/app.ts:2:5 [error] Cannot find name value',
    ].join('\n');
    const mgr2 = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      getWorkspaceContext: () => workspaceContext,
    });
    mgr2.create(makeConfig('dev', 'senior-dev'));
    await mgr2.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('user', 'dev', 'task.assign', { instruction: 'one' });
    await new Promise((r) => setTimeout(r, 0));

    expect(localBackends.get('dev')!.attachments[0]?.workspaceContext).toBe(workspaceContext);
  });

  it('gathers workspaceContext fresh for each turn', async () => {
    const localBus = new MessageBus();
    const localBackends = new Map<string, FakeBackend>();
    let workspaceContext: string | undefined = 'Active file: src/one.ts';
    const mgr2 = new SessionManager(5, localBus, {
      createBackend: (c) => { const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      getWorkspaceContext: () => workspaceContext,
    });
    mgr2.create(makeConfig('dev', 'senior-dev'));
    await mgr2.start('dev', { pin: 'take' });
    localBackends.get('dev')!.emit({ kind: 'ready' });

    localBus.send('user', 'dev', 'task.assign', { instruction: 'one' });
    await new Promise((r) => setTimeout(r, 0));
    workspaceContext = undefined;
    localBackends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    localBus.send('user', 'dev', 'task.assign', { instruction: 'two' });
    await new Promise((r) => setTimeout(r, 0));

    expect(localBackends.get('dev')!.attachments.map((a) => a?.workspaceContext)).toEqual(['Active file: src/one.ts', undefined]);
  });

  it('resolves workflow refs by role or id', async () => {
    mgr.create(makeConfig('uuid-1', 'tester'));
    expect(mgr.resolveByRoleOrId('tester')!.id).toBe('uuid-1');
    expect(mgr.resolveByRoleOrId('uuid-1')!.config.role).toBe('tester');
    expect(mgr.resolveByRoleOrId('nope')).toBeUndefined();
  });
});

describe('SessionManager workspace invalidation', () => {
  it('refuses both a new start and a later turn after the first-folder binding becomes unavailable', async () => {
    let available = false;
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const manager = new SessionManager(5, bus, {
      createBackend: (config) => {
        const backend = new FakeBackend(config);
        backends.set(config.id, backend);
        return backend;
      },
      resolveEnv: async () => ({}),
      workspaceAvailable: () => available,
      workspaceUnavailableReason: () => 'The first workspace folder changed; reload this window.',
    });
    manager.create(makeConfig('dev', 'senior-dev'));

    await expect(manager.start('dev', { pin: 'take' })).rejects.toThrow('first workspace folder changed');
    expect(backends.size).toBe(0);

    available = true;
    await manager.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    available = false;
    bus.send('user', 'dev', 'task.assign', { instruction: 'write in the old folder' });

    expect(backends.get('dev')!.turns).toEqual([]);
    expect(bus.query({ type: 'system.error' }).at(-1)?.payload.instruction).toContain('first workspace folder changed');
  });
});

// v0.9.99 (A14): an agent whose connection cannot be migrated is created in the repair state instead of throwing, so
// a roster (or a team switch) with it still publishes every other agent. The held agent itself is never started.
describe('SessionManager with an agent held for connection repair (v0.9.99)', () => {
  it('creates the held agent in the error state, refuses only its start, and starts the others', async () => {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const manager = new SessionManager(5, bus, {
      createBackend: (config) => { const backend = new FakeBackend(config); backends.set(config.id, backend); return backend; },
      resolveEnv: async () => ({}),
    });
    const held = { ...makeConfig('dev', 'senior-dev'), provider: { providerId: 'missing-provider', apiKeySecretName: '' } };
    await manager.publishStoppedRoster([held, makeConfig('qa', 'tester')]);
    expect(manager.get('dev')).toMatchObject({ status: 'error', errorMessage: expect.stringMatching(/^This agent's connection is not available on this machine/) });
    await expect(manager.start('dev', { pin: 'take' })).rejects.toThrow(/not available on this machine/);
    expect(backends.has('dev')).toBe(false);
    await manager.start('qa', { pin: 'take' });
    expect(backends.has('qa')).toBe(true);
  });
});

describe('SessionManager cost estimation', () => {
  it('estimates costUsd from tokens when the backend reports none, and prefers a real cost', async () => {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => { const b = new FakeBackend(config); backends.set(config.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveEffectiveExecutionIdentity: (_config, model) => createEffectiveExecutionIdentity(model, 'unode', 1),
      estimateCost: (_model, i, o) => i * 1e-6 + o * 2e-6,
    });

    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    // Turn 1: tokens only, no costUsd -> estimated (1M*1e-6 + 1M*2e-6 = 3.0).
    bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    backends.get('dev')!.emit({
      kind: 'turn_complete',
      result: { text: '', isError: false, usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } },
    });
    expect(mgr.get('dev')!.usage!.costUsd).toBeCloseTo(3.0, 6);

    // Turn 2: backend reports a real cost -> used verbatim, not estimated (3.0 + 0.5).
    bus.send('user', 'dev', 'task.assign', { instruction: 'go2' });
    backends.get('dev')!.emit({
      kind: 'turn_complete',
      result: { text: '', isError: false, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0.5 } },
    });
    expect(mgr.get('dev')!.usage!.costUsd).toBeCloseTo(3.5, 6);
  });
});

describe('SessionManager v0.9.90 compaction gate', () => {
  function setup(run: (input: any) => Promise<any>, options: {
    spend?: any; admit?: boolean; workspaceContext?: () => Promise<string>; saveSnapshot?: (id: string, snapshot: unknown) => void;
  } = {}) {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const calls: any[] = [];
    const order: string[] = [];
    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => {
        const b = config.id.startsWith('plain') ? new FakeBackend(config) : new ContextBackend(config);
        const send = b.sendUserTurn.bind(b);
        b.sendUserTurn = (instruction: string, attachments?: TurnAttachments) => { order.push('send'); send(instruction, attachments); };
        backends.set(config.id, b);
        return b;
      },
      resolveEnv: async () => ({}),
      compaction: { run: async (input) => { calls.push(input); order.push('gate'); return run(input); } },
      ...(options.admit ? { admitTaskExecution: () => ({ allowed: true, policyId: 'p', code: 'allow' }) } : {}),
      ...(options.spend ? { spend: options.spend } : {}),
      ...(options.workspaceContext ? { getWorkspaceContext: options.workspaceContext } : {}),
      ...(options.saveSnapshot ? { saveSnapshot: options.saveSnapshot } : {}),
    } as any);
    bus.subscribe({}, (msg) => { if (msg.type === 'task.admitted') order.push('admitted'); });
    return { bus, backends, calls, order, mgr };
  }

  async function started(env: ReturnType<typeof setup>, id = 'dev') {
    env.mgr.create(makeConfig(id, 'senior-dev'));
    await env.mgr.start(id, { pin: 'take' });
    env.backends.get(id)!.emit({ kind: 'ready' });
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const fullReceipt = (id: string, replacedMessages: number) => ({
    version: 1, id, agentId: 'dev',
    policy: { mode: 'smart', policyRevision: 'abc', windowPercent: 70, ceilingTokens: 250000, recentTailTokens: 48000,
      postCompactTargetTokens: 80000, activeTriggerTokens: 250000, winningTerm: 'practical-ceiling' },
    trigger: 'practical-ceiling', mechanism: 'host-history',
    before: { tokens: 260000, basis: 'host-estimated' }, after: { tokens: 70000, basis: 'host-estimated' },
    replacedMessages, summaryVisibility: 'included', summary: 'Remembered.',
    usage: { usageUnitIds: ['compact:op:1'], coverage: 'reported' }, createdAt: '2026-09-28T00:00:00.000Z',
  });

  it('runs the gate on the pending task before admission and the provider request', async () => {
    const env = setup(async () => ({ kind: 'not-needed', reason: 'below-trigger' }), { admit: true });
    await started(env);
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'write the file', taskAttempt: { attemptId: 'a1' } as any });
    await tick();
    expect(env.order).toEqual(['gate', 'admitted', 'send']);
    expect(env.calls[0]).toMatchObject({ agentId: 'dev', cause: 'automatic', pendingTurn: { instruction: 'write the file' } });
    expect(env.backends.get('dev')!.turns).toEqual(['write the file']);
  });

  it('publishes a receipt from the host and still sends the task', async () => {
    const receipt = fullReceipt('op9', 40);
    const env = setup(async () => ({ kind: 'compacted', receipt }));
    await started(env);
    const posted: any[] = [];
    env.bus.subscribe({}, (msg) => { if (msg.type === 'system.compaction') posted.push(msg); });
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ from: 'unode', to: 'dev', payload: { metadata: { compactionReceipt: receipt } } });
    expect(env.backends.get('dev')!.turns).toEqual(['go']);
  });

  it('explains a failure in the chat and sends the task unchanged', async () => {
    const failure = { kind: 'failed', reason: 'summarizer-failed', detail: 'HTTP 500.' } as const;
    const env = setup(async () => failure);
    await started(env);
    const notices: string[] = [];
    env.mgr.on('session.compactionNotice', (e) => notices.push((e.data as { text: string }).text));
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    expect(notices).toEqual([compactionNotice(failure)]);
    expect(env.backends.get('dev')!.turns).toEqual(['go']);
  });

  it('admits and sends nothing when the user stops the turn while compaction runs', async () => {
    let release!: () => void;
    let signal: AbortSignal | undefined;
    const env = setup(async (input) => {
      signal = input.signal;
      await new Promise<void>((resolve) => { release = resolve; });
      return { kind: 'failed', reason: 'stopped', detail: 'stopped' };
    }, { admit: true });
    await started(env);
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go', taskAttempt: { attemptId: 'a1' } as any });
    await tick();
    const backend = env.backends.get('dev')!;
    env.mgr.interrupt('dev');
    expect(signal?.aborted).toBe(true);
    release();
    await tick();
    expect(backend.turns).toEqual([]);
    expect(env.order).toEqual(['gate']);
  });

  it('starts no compaction and sends nothing when the user stops while workspace context is still being gathered', async () => {
    let gathered!: (text: string) => void;
    const env = setup(async () => ({ kind: 'not-needed', reason: 'below-trigger' }), {
      admit: true,
      workspaceContext: () => new Promise<string>((resolve) => { gathered = resolve; }),
    });
    await started(env);
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go', taskAttempt: { attemptId: 'a1' } as any });
    await tick();
    env.mgr.interrupt('dev');
    gathered('workspace facts');
    await tick();
    await tick();
    // No summary request could be paid for, and the stopped task never reaches the provider.
    expect(env.calls).toEqual([]);
    expect(env.backends.get('dev')!.turns).toEqual([]);
  });

  it('saves the compacted context as soon as a compaction lands, before the task\'s turn ends', async () => {
    const saved: unknown[] = [];
    const env = setup(async () => ({ kind: 'compacted', receipt: fullReceipt('op-save', 30) }), { saveSnapshot: (_id, snapshot) => saved.push(snapshot) });
    await started(env);
    (env.backends.get('dev') as any).snapshot = () => ({ version: 2, messages: [], providerHistory: ['compacted'] });
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    // The task is sent but has not completed: only the compaction could have saved it.
    expect(env.backends.get('dev')!.turns).toEqual(['go']);
    // v0.9.95: each record carries the host's turn marker. The compaction was saved while no request was with the
    // backend; the second record is the one written as the task was handed over.
    expect(saved).toEqual([
      { version: 4, backend: 'openai-compat', conversationIdentity: expect.any(Object), messages: [], providerHistory: ['compacted'], hostTurnState: 'complete' },
      { version: 4, backend: 'openai-compat', conversationIdentity: expect.any(Object), messages: [], providerHistory: ['compacted'], hostTurnState: 'incomplete' },
    ]);
  });

  it('shows the receipt only after the compacted context is saved, and says so when the save fails', async () => {
    let saved!: () => void;
    const posted: unknown[] = [];
    const notices: string[] = [];
    const env = setup(async () => ({ kind: 'compacted', receipt: fullReceipt('op-durable', 30) }), {
      saveSnapshot: () => new Promise<void>((resolve) => { saved = resolve; }),
    });
    await started(env);
    (env.backends.get('dev') as any).snapshot = () => ({ version: 2, messages: [] });
    env.bus.subscribe({}, (msg) => { if (msg.type === 'system.compaction') posted.push(msg); });
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    // Neither the receipt nor the task goes out before the write completes.
    expect(posted).toEqual([]);
    expect(env.backends.get('dev')!.turns).toEqual([]);
    saved();
    await tick();
    expect(posted).toHaveLength(1);
    // v0.9.95: the task is handed over once the record that it is with the backend is stored too.
    expect(env.backends.get('dev')!.turns).toEqual([]);
    saved();
    await tick();
    expect(env.backends.get('dev')!.turns).toEqual(['go']);

    const failing = setup(async () => ({ kind: 'compacted', receipt: fullReceipt('op-unsaved', 30) }), {
      saveSnapshot: () => Promise.reject(new Error('disk full')),
    });
    await started(failing);
    (failing.backends.get('dev') as any).snapshot = () => ({ version: 2, messages: [] });
    failing.mgr.on('session.compactionNotice', (event: any) => notices.push(event.data.text));
    failing.bus.send('pm', 'dev', 'task.assign', { instruction: 'go' });
    await tick(); await tick();
    expect(notices).toEqual(['UnodeAi: The compaction happened, but saving it failed (disk full); reloading the window may '
      + 'restore the earlier, uncompacted conversation.']);
  });

  it('holds a task that arrives during a manual Compact until the compacted context is saved, not only compacted', async () => {
    let saved!: () => void;
    const posted: unknown[] = [];
    const env = setup(async (input) => (input.cause === 'manual'
      ? { kind: 'compacted', receipt: fullReceipt('manual-durable', 12) }
      : { kind: 'not-needed', reason: 'below-trigger' }), {
      saveSnapshot: () => new Promise<void>((resolve) => { saved = resolve; }),
    });
    await started(env);
    (env.backends.get('dev') as any).snapshot = () => ({ version: 2, messages: [], providerHistory: ['compacted'] });
    env.bus.subscribe({}, (msg) => { if (msg.type === 'system.compaction') posted.push(msg); });
    const manual = env.mgr.compactSession('dev');
    await tick();
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'next task' });
    await tick(); await tick();
    // The compaction is done but its save is not: no receipt, no gate for the task, no provider turn.
    expect(posted).toEqual([]);
    expect(env.calls.map((call) => call.cause)).toEqual(['manual']);
    expect(env.backends.get('dev')!.turns).toEqual([]);
    saved();
    await manual;
    await tick(); await tick();
    expect(posted).toHaveLength(1);
    expect(env.calls.map((call) => call.cause)).toEqual(['manual', 'automatic']);
    // v0.9.95: the task is handed over once the record that it is with the backend is stored too.
    expect(env.backends.get('dev')!.turns).toEqual([]);
    saved();
    await tick();
    expect(env.backends.get('dev')!.turns).toEqual(['next task']);
  });

  it('keeps the receipt and the saved context of a compaction that finished before a Stop, and sends nothing', async () => {
    let finish!: (outcome: unknown) => void;
    const saved: unknown[] = [];
    const posted: unknown[] = [];
    const env = setup(() => new Promise((resolve) => { finish = resolve; }), { saveSnapshot: (_id, snapshot) => saved.push(snapshot) });
    await started(env);
    (env.backends.get('dev') as any).snapshot = () => ({ version: 2, messages: [], providerHistory: ['compacted'] });
    env.bus.subscribe({}, (msg) => { if (msg.type === 'system.compaction') posted.push(msg); });
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    env.mgr.interrupt('dev');
    finish({ kind: 'compacted', receipt: fullReceipt('op-before-stop', 30) });
    await tick(); await tick();
    expect(posted).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(env.backends.get('dev')!.turns).toEqual([]);
  });

  it('saves nothing from a compaction that finishes after its backend was replaced', async () => {
    // v0.9.94: the agent was stopped and started again while its earlier backend was still compacting. That backend's
    // snapshot would overwrite the one the present backend keeps; after a change of kind the present backend
    // could not take it at its next start.
    let finish!: (outcome: unknown) => void;
    const saved: unknown[] = [];
    const env = setup(() => new Promise((resolve) => { finish = resolve; }), { saveSnapshot: (_id, snapshot) => saved.push(snapshot) });
    await started(env);
    const replaced = env.backends.get('dev')!;
    (replaced as any).snapshot = () => ({ version: 2, backend: 'codex', messages: ['state of the replaced backend'] });
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    env.mgr.interrupt('dev');
    await env.mgr.start('dev', { pin: 'take' });
    expect(env.backends.get('dev')).not.toBe(replaced);
    finish({ kind: 'compacted', receipt: fullReceipt('op-after-replace', 30) });
    await tick(); await tick();
    expect(saved).toEqual([]);
  });

  it('saves nothing from a stopped agent\'s compaction that finishes after its stored conversation was discarded', async () => {
    // v0.9.94: the agent was stopped while compacting, and then moved to another backend kind in Agent Builder. A
    // stopped agent is not restarted, so no later backend stands in the way of the earlier one's save; that save
    // would put the discarded conversation back.
    let finish!: (outcome: unknown) => void;
    const saved: unknown[] = [];
    const env = setup(() => new Promise((resolve) => { finish = resolve; }), { saveSnapshot: (_id, snapshot) => saved.push(snapshot) });
    await started(env);
    (env.backends.get('dev') as any).snapshot = () => ({ version: 2, backend: 'openai-compat', messages: ['compacted'] });
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    env.mgr.interrupt('dev');
    expect(env.mgr.get('dev')!.status).toBe('stopped');
    await env.mgr.configEdited('dev', { backendKindChanged: true, executionChanged: true });
    expect(env.backends.size).toBe(1);
    finish({ kind: 'compacted', receipt: fullReceipt('op-after-discard', 30) });
    await tick(); await tick();
    expect(saved).toEqual([]);
  });

  it('sends nothing when the user stops a route without compaction while its workspace context is gathered', async () => {
    let gathered!: (text: string) => void;
    const env = setup(async () => ({ kind: 'not-needed', reason: 'below-trigger' }), {
      workspaceContext: () => new Promise<string>((resolve) => { gathered = resolve; }),
    });
    await started(env, 'plain-dev');
    env.bus.send('pm', 'plain-dev', 'task.assign', { instruction: 'go' });
    await tick();
    env.mgr.interrupt('plain-dev');
    gathered('workspace facts');
    await tick();
    await tick();
    expect(env.backends.get('plain-dev')!.turns).toEqual([]);
  });

  it('holds a task that arrives during a manual Compact until it finishes, then gates the task on its own request', async () => {
    let release!: () => void;
    const env = setup(async (input) => {
      if (input.cause === 'manual') {
        await new Promise<void>((resolve) => { release = resolve; });
        return { kind: 'compacted', receipt: fullReceipt('manual-op', 12) };
      }
      return { kind: 'not-needed', reason: 'below-trigger' };
    });
    await started(env);
    const manual = env.mgr.compactSession('dev');
    await tick();
    // The agent is still idle, so only the running Compact refuses a second one. Raced, so a second compaction
    // that is not refused fails here at once instead of hanging the test.
    const second = await Promise.race([env.mgr.compactSession('dev'), new Promise((resolve) => setTimeout(() => resolve('pending'), 100))]);
    expect(second).toMatchObject({ compacted: false, reason: 'busy' });
    env.bus.send('pm', 'dev', 'task.assign', { instruction: 'next task' });
    await tick();
    await tick();
    // Nothing is sent into a running compaction, and the task's own gate has not started yet.
    expect(env.backends.get('dev')!.turns).toEqual([]);
    expect(env.calls.map((call) => call.cause)).toEqual(['manual']);
    release();
    await manual;
    await tick();
    await tick();
    expect(env.calls.map((call) => call.cause)).toEqual(['manual', 'automatic']);
    expect(env.calls[1].requestId).not.toBe(env.calls[0].requestId);
    expect(env.backends.get('dev')!.turns).toEqual(['next task']);
  });

  it('turns a compaction the runtime ran inside a turn into a receipt that points at that turn usage unit', async () => {
    const units: string[] = [];
    const env = setup(async () => ({ kind: 'not-needed', reason: 'below-trigger' }), {
      spend: { beginRequest() {}, beginUsageUnit: (u: { usageUnitId: string }) => units.push(u.usageUnitId), noteModelRequest() {}, noteUsageProgress() {}, settleUsageUnit() { return undefined; }, closeUsageUnit() {} },
    });
    await started(env);
    const posted: any[] = [];
    env.bus.subscribe({}, (msg) => { if (msg.type === 'system.compaction') posted.push(msg); });
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'long work' });
    await tick();
    const policy = fullReceipt('x', 0).policy;
    env.backends.get('dev')!.emit({
      kind: 'native_compaction', operationId: 'claude-auto-1', trigger: 'auto',
      before: { tokens: 82939, basis: 'reported-plus-delta' }, after: { basis: 'unavailable' }, summary: 'Kept.',
      policy: { ...policy, revision: policy.policyRevision } as any,
    });
    // The receipt follows the saved snapshot.
    await tick();
    expect(posted).toHaveLength(1);
    expect(posted[0].payload.metadata.compactionReceipt).toMatchObject({
      id: 'claude-auto-1', mechanism: 'native-runtime', summaryVisibility: 'included', summary: 'Kept.',
      usage: { usageUnitIds: [], coverage: 'parent-turn', parentUsageUnitId: units[0] },
    });
    expect(posted[0].payload.instruction).toBe("UnodeAi: Compacted this agent's earlier conversation (about 82,939 tokens before; "
      + 'the runtime does not report the size after) because it reached its own compaction threshold inside a turn. The runtime '
      + 'replaced the conversation with its own summary. Its cost is part of that turn.');
  });

  it('does not gate a backend without the context capability', async () => {
    const env = setup(async () => ({ kind: 'not-needed', reason: 'below-trigger' }));
    await started(env, 'plain-dev');
    env.bus.send('user', 'plain-dev', 'task.assign', { instruction: 'go' });
    expect(env.backends.get('plain-dev')!.turns).toEqual(['go']);
    expect(env.calls).toEqual([]);
  });

  it('runs a manual Compact under its own request, and refuses one during a turn', async () => {
    const begun: string[] = [];
    const env = setup(async () => ({ kind: 'compacted', receipt: fullReceipt('op1', 12) }), {
      spend: { beginRequest: (id: string) => begun.push(id), beginUsageUnit() {}, noteModelRequest() {}, noteUsageProgress() {}, settleUsageUnit() { return undefined; }, closeUsageUnit() {} },
    });
    await started(env);
    await expect(env.mgr.compactSession('dev')).resolves.toEqual({ supported: true, compacted: true, dropped: 12 });
    expect(env.calls[0]).toMatchObject({ cause: 'manual', requestId: begun[0] });
    expect(env.calls[0].pendingTurn).toBeUndefined();
    (env.mgr.get('dev') as any).status = 'running';
    await expect(env.mgr.compactSession('dev')).resolves.toMatchObject({ supported: true, compacted: false, reason: 'busy' });
  });
});

describe('SessionManager model fallback (P1#6)', () => {
  function setup() {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => { const b = new FakeBackend(config); backends.set(config.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveEffectiveExecutionIdentity: (_config, model) => createEffectiveExecutionIdentity(model, 'unode', 1),
    });
    return { bus, backends, mgr };
  }

  it('switches to fallbackModel after consecutive failures and emits session.modelSwitched', async () => {
    const { bus, backends, mgr } = setup();
    const cfg = makeConfig('dev', 'senior-dev');
    cfg.model = 'primary-x';
    cfg.fallbackModel = 'backup-y';
    mgr.create(cfg);
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const switches: Array<{ from: string; to: string }> = [];
    mgr.on('session.modelSwitched', (e) => switches.push({ from: e.data.from, to: e.data.to }));

    const fail = () => {
      bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
      backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'boom', isError: true } });
    };

    fail(); // 1st failure — still on primary
    expect(mgr.get('dev')!.config.model).toBe('primary-x');
    fail(); // 2nd failure — switch to fallback
    expect(mgr.get('dev')!.config.model).toBe('backup-y');
    expect(mgr.effectiveExecutionIdentity('dev')).toEqual(createEffectiveExecutionIdentity('primary-x', 'unode', 1));
    expect(switches).toEqual([{ from: 'primary-x', to: 'backup-y' }]);
  });

  it('resets the failure counter on a successful turn', async () => {
    const { bus, backends, mgr } = setup();
    const cfg = makeConfig('dev', 'senior-dev');
    cfg.model = 'primary-x';
    cfg.fallbackModel = 'backup-y';
    mgr.create(cfg);
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const turn = (isError: boolean) => {
      bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
      backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: '', isError } });
    };
    turn(true);   // fail 1
    turn(false);  // success resets
    turn(true);   // fail 1 again — not enough to switch
    expect(mgr.get('dev')!.config.model).toBe('primary-x');
  });

  it('leaves the fallback failure counter unchanged for a typed stopped turn', async () => {
    const { bus, backends, mgr } = setup();
    const cfg = makeConfig('dev', 'senior-dev');
    cfg.model = 'primary-x';
    cfg.fallbackModel = 'backup-y';
    mgr.create(cfg);
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    const turn = (result: { isError: boolean; stop?: { state: 'stopped'; reason: 'anti-spin'; steps: number; lastActivity: string } }) => {
      bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
      backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: '', ...result } });
    };
    turn({ isError: true }); // failure streak = 1
    turn({ isError: false, stop: { state: 'stopped', reason: 'anti-spin', steps: 4, lastActivity: 'checking' } });
    expect(mgr.get('dev')!.config.model).toBe('primary-x'); // stop did not increment to 2
    turn({ isError: true });
    expect(mgr.get('dev')!.config.model).toBe('backup-y'); // stop also did not reset the existing streak
  });

  it('leaves the fallback failure counter unchanged for a gateway redirect refusal', async () => {
    const { bus, backends, mgr } = setup();
    const cfg = makeConfig('dev', 'senior-dev');
    cfg.model = 'primary-x';
    cfg.fallbackModel = 'backup-y';
    mgr.create(cfg);
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    const fail = (redirect = false) => {
      bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
      backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: '', isError: true,
        ...(redirect ? { gatewayRedirectRefused: true } : {}) } });
    };
    fail();
    fail(true);
    fail(true);
    expect(mgr.get('dev')!.config.model).toBe('primary-x');
    fail();
    expect(mgr.get('dev')!.config.model).toBe('backup-y');
  });

  it('setModel changes the model and records a cost timeline sample per turn', async () => {
    const { bus, backends, mgr } = setup();
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    expect(mgr.setModel('dev', 'new-model')).toBe(true);
    expect(mgr.setModel('dev', 'new-model')).toBe(false); // no-op when unchanged
    expect(mgr.get('dev')!.config.model).toBe('new-model');

    bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: '', isError: false, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.5 } } });
    const timeline = mgr.getCostTimeline();
    expect(timeline.length).toBe(1);
    expect(timeline[0].cost).toBeCloseTo(0.5, 6);
  });
});

describe('SessionManager concurrency cap (B1)', () => {
  function setup(maxConcurrent: number) {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const mgr = new SessionManager(maxConcurrent, bus, {
      createBackend: (config) => { const b = new FakeBackend(config); backends.set(config.id, b); return b; },
      resolveEnv: async () => ({}),
    });
    return { bus, backends, mgr };
  }

  it('queues a start beyond the cap and auto-starts it when a slot frees', async () => {
    const { backends, mgr } = setup(1);
    mgr.create(makeConfig('a1', 'developer'));
    mgr.create(makeConfig('a2', 'reviewer'));

    const queued: string[] = [];
    mgr.on('session.queued', (e) => queued.push(e.sessionId));

    await mgr.start('a1', { pin: 'take' }); // takes the only slot
    backends.get('a1')!.emit({ kind: 'ready' });
    expect(mgr.getRunningCount()).toBe(1);

    await mgr.start('a2', { pin: 'take' }); // over cap -> queued, not started (no backend, no throw)
    expect(queued).toEqual(['a2']);
    expect(backends.has('a2')).toBe(false);
    expect(mgr.get('a2')!.status).toBe('stopped');

    await mgr.stop('a1'); // frees the slot -> a2 drains and starts
    expect(backends.has('a2')).toBe(true);
    expect(mgr.get('a2')!.status).toBe('starting');
  });

  it('startAll does not throw when more agents than slots are configured', async () => {
    const { backends, mgr } = setup(1);
    mgr.create(makeConfig('a1', 'developer'));
    mgr.create(makeConfig('a2', 'reviewer'));

    await expect(mgr.startAll()).resolves.toBeDefined();
    expect(backends.has('a1')).toBe(true);
    expect(mgr.get('a2')!.status).toBe('stopped'); // queued, not failed
  });

  it('a turn-level error (backend still alive) does NOT free a slot for a queued agent', async () => {
    const { bus, backends, mgr } = setup(1);
    mgr.create(makeConfig('a1', 'developer'));
    mgr.create(makeConfig('a2', 'reviewer'));
    await mgr.start('a1', { pin: 'take' });
    backends.get('a1')!.emit({ kind: 'ready' }); // a1 takes the only slot

    await mgr.start('a2', { pin: 'take' }); // queued (over cap)
    expect(backends.has('a2')).toBe(false);

    // a1 hits a turn error but stays alive (error then turn_complete) — must not start a2.
    bus.send('user', 'a1', 'task.assign', { instruction: 'go' });
    backends.get('a1')!.emit({ kind: 'error', message: 'transient boom' });
    expect(backends.has('a2')).toBe(false); // slot NOT freed
    expect(mgr.getRunningCount()).toBe(1);

    backends.get('a1')!.emit({ kind: 'turn_complete', result: { text: 'recovered', isError: true } });
    expect(mgr.get('a1')!.status).toBe('idle'); // restored, not stuck in error
    expect(backends.has('a2')).toBe(false); // still queued — cap respected
  });

  it('stopAll cancels queued starts instead of starting them when a slot frees', async () => {
    const { backends, mgr } = setup(1);
    mgr.create(makeConfig('a1', 'developer'));
    mgr.create(makeConfig('a2', 'reviewer'));

    await mgr.start('a1', { pin: 'take' });
    backends.get('a1')!.emit({ kind: 'ready' });
    await mgr.start('a2', { pin: 'take' });
    expect(backends.has('a2')).toBe(false);

    await mgr.stopAll();
    expect(backends.has('a2')).toBe(false);
    expect(mgr.get('a2')!.status).toBe('stopped');
  });

  it('drains a queued start when backend.start fails after consuming a slot', async () => {
    const bus = new MessageBus();
    const backends = new Map<string, DeferredStartBackend | FakeBackend>();
    const mgr = new SessionManager(1, bus, {
      createBackend: (config) => {
        const b = config.id === 'a1' ? new DeferredStartBackend(config) : new FakeBackend(config);
        backends.set(config.id, b);
        return b;
      },
      resolveEnv: async () => ({}),
    });
    mgr.create(makeConfig('a1', 'developer'));
    mgr.create(makeConfig('a2', 'reviewer'));

    const startA1 = mgr.start('a1', { pin: 'take' });
    await new Promise((r) => setTimeout(r, 0));
    await mgr.start('a2', { pin: 'take' });
    expect(backends.has('a2')).toBe(false);

    (backends.get('a1') as DeferredStartBackend).rejectStart(new Error('spawn failed'));
    await expect(startA1).rejects.toThrow('spawn failed');

    expect(backends.has('a2')).toBe(true);
    expect(mgr.get('a2')!.status).toBe('starting');
  });
});

describe('SessionManager conversation persistence (L2 recovery)', () => {
  it('saves a snapshot after each turn, restores it on restart, and clears it on remove', async () => {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const store = new Map<string, ConversationSnapshot>();

    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => {
        const b = new FakeBackend(config);
        backends.set(config.id, b);
        return b;
      },
      resolveEnv: async () => ({}),
      loadSnapshot: (id) => store.get(id),
      saveSnapshot: (id, snap) => { store.set(id, snap); },
      clearSnapshot: (id) => { store.delete(id); },
    });

    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });

    // A completed turn persists the backend's snapshot.
    bus.send('user', 'dev', 'task.assign', { instruction: 'do work' });
    backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    // v0.9.95: stored under the host's turn marker, which says here that the turn was seen to its end.
    expect(store.get('dev')).toEqual({ version: 4, backend: 'openai-compat', conversationIdentity: expect.any(Object), messages: ['history of dev'], hostTurnState: 'complete' });

    // Restarting creates a NEW backend; SessionManager must restore the saved snapshot into it.
    await mgr.stop('dev');
    backends.get('dev')!.emit({ kind: 'exit', code: 0 });
    await mgr.start('dev', { pin: 'take' });
    expect(backends.get('dev')!.restored).toEqual(store.get('dev'));

    // Removing the agent clears its persisted snapshot.
    await mgr.remove('dev');
    expect(store.has('dev')).toBe(false);
  });
});

describe('SessionManager resolveWorkingDirectory (worktree fan-out)', () => {
  it('roots the agent at the resolved worktree path before building the backend', async () => {
    const bus = new MessageBus();
    let captured: AgentConfig | undefined;
    const mgr = new SessionManager(5, bus, {
      createBackend: (c) => { captured = c; return new FakeBackend(c); },
      resolveEnv: async () => ({}),
      resolveWorkingDirectory: async (c) => `/wt/${c.id}`,
    });
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    expect(captured?.workingDirectory).toBe('/wt/dev');
    // The resolved root is also recorded as the session's runtime truth (not just on the backend) so
    // grounding/preflight read a consistent value — and it is NOT written back to the persisted config.
    const info = mgr.getAll().find((s) => s.config.id === 'dev');
    expect(info?.runtimeWorkingDirectory).toBe('/wt/dev');
    expect(info?.config.workingDirectory).toBeUndefined(); // persisted config stays clean (no worktree path)
  });

  // Runtime invariant (Codex): Smart Mode's per-turn setModel only swaps the model — it must NOT restart the
  // session, recreate the backend, or touch the working directory (root/session state stays put).
  it('setModel swaps the model in place — no restart/recreate, no working-dir mutation', async () => {
    let creates = 0;
    const localBackends = new Map<string, FakeBackend>();
    const mgr = new SessionManager(5, new MessageBus(), {
      createBackend: (c) => { creates++; const b = new FakeBackend(c); localBackends.set(c.id, b); return b; },
      resolveEnv: async () => ({}),
      resolveWorkingDirectory: async () => '/runtime/root',
    });
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    expect(creates).toBe(1);
    const info = mgr.getAll().find((s) => s.config.id === 'dev')!;

    mgr.setModel('dev', 'tier-model-x'); // exactly what Smart Mode does per turn

    expect(creates).toBe(1);                                    // no restart / recreate
    expect(localBackends.get('dev')!.models).toEqual(['tier-model-x']); // applied in place
    expect(info.runtimeWorkingDirectory).toBe('/runtime/root'); // root unchanged
    expect(info.config.workingDirectory).toBeUndefined();       // persisted config untouched
  });

  it('falls back to the normal root when resolveWorkingDirectory returns undefined or throws', async () => {
    const bus = new MessageBus();
    let captured: AgentConfig | undefined;
    const mgr = new SessionManager(5, bus, {
      createBackend: (c) => { captured = c; return new FakeBackend(c); },
      resolveEnv: async () => ({}),
      resolveWorkingDirectory: async () => { throw new Error('no git'); },
    });
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    expect(captured?.workingDirectory).toBeUndefined(); // unchanged; backend uses its default root
  });

  it('blocks folderAccess in worktree mode with an actionable error state', async () => {
    const config = {
      ...makeConfig('dev', 'senior-dev'),
      name: 'Dev Agent',
      folderAccess: [{ path: 'src', permission: 'readwrite' as const }],
    };
    const message = folderAccessWorktreeConflictMessage(config);
    expect(message).toContain('Dev Agent');
    expect(message).toContain('Switch unode.concurrencyStrategy off worktree mode');
    expect(message).toContain("clear this agent's Folder Access");
    expect(() => assertNoFolderAccessWorktreeConflict(config, true)).toThrow(message);
    expect(() => assertNoFolderAccessWorktreeConflict(config, false)).not.toThrow();

    let backendCreated = false;
    const mgr = new SessionManager(5, new MessageBus(), {
      createBackend: (c) => { backendCreated = true; return new FakeBackend(c); },
      resolveEnv: async () => ({}),
      resolveWorkingDirectory: async (c) => {
        assertNoFolderAccessWorktreeConflict(c, true);
        return '/should-not-run';
      },
    });
    mgr.create(config);

    await expect(mgr.start('dev', { pin: 'take' })).rejects.toThrow(message);

    const info = mgr.get('dev')!;
    expect(backendCreated).toBe(false);
    expect(info.status).toBe('error');
    expect(info.errorMessage).toBe(message);
  });
});

describe('a user message ALWAYS goes on the bus (steering is only a delivery strategy)', () => {
  // Field report: a message sent while the PM was mid-delegation never appeared in the message
  // history and was never answered. Root cause: the steering path bypassed the bus entirely.
  //  - Claude has no interject() -> `?.interject?.()` was a NO-OP: the message was SILENTLY DISCARDED.
  //  - OpenAICompat has interject(), but it only pushed onto a private array INSIDE the backend, so the
  //    message still never reached the bus and never appeared in history.
  // Both are the same design bug. Every user message must be recorded on the bus; how it is delivered
  // (steer mid-turn vs. queue for the next turn) is a separate decision.
  class NoInterjectBackend extends FakeBackend {
    interject: undefined = undefined as never; // models ClaudeHeadlessBackend
  }

  const setup = <T extends FakeBackend>(make: (c: AgentConfig) => T) => {
    const bus = new MessageBus();
    const backends = new Map<string, T>();
    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => {
        const b = make(config);
        backends.set(config.id, b);
        return b;
      },
      resolveEnv: async () => ({}),
    });
    return { bus, mgr, backends };
  };

  it('records the message on the bus even when the backend steers it mid-turn', async () => {
    const { bus, mgr, backends } = setup((c) => new FakeBackend(c)); // steerable
    const seen: string[] = [];
    bus.onType('ask.question', (m) => { if (m.to === 'dev') { seen.push(String(m.payload.instruction)); } });
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    backends.get('dev')!.emit({ kind: 'ready' });
    bus.send('user', 'dev', 'task.assign', { instruction: 'work' });

    mgr.interjectAgent('dev', 'also do X');

    expect(seen).toContain('also do X');                          // visible in history — the old bug
    expect(backends.get('dev')!.interjects).toEqual(['also do X']); // still steered mid-turn
  });

  it('holds it for the next turn when the backend cannot steer, and never drops it', async () => {
    const { bus, mgr, backends } = setup((c) => new NoInterjectBackend(c)); // Claude-like
    const seen: string[] = [];
    bus.onType('ask.question', (m) => { if (m.to === 'pm') { seen.push(String(m.payload.instruction)); } });
    mgr.create(makeConfig('pm', 'pm'));
    await mgr.start('pm', { pin: 'take' });
    const backend = backends.get('pm')!;
    backend.emit({ kind: 'ready' });
    bus.send('user', 'pm', 'task.assign', { instruction: 'delegate the work' });
    expect(mgr.get('pm')!.status).toBe('running');

    mgr.interjectAgent('pm', 'what files are here?');

    expect(seen).toContain('what files are here?');    // on the bus / in history, not discarded
    expect(backend.turns).toEqual(['delegate the work']); // does not jump the running turn

    backend.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    expect(backend.turns).toContain('what files are here?'); // delivered as a normal turn on idle
  });
});

describe('a steerable backend that REFUSES the steer must not lose the message', () => {
  // Race: the session still reads 'running' but the backend's turn just ended, so its interject() returns
  // false. The old OpenAICompatBackend simply logged "interject ignored: agent is idle" and dropped the text.
  class RefusingBackend extends FakeBackend {
    interject(_text: string): boolean {
      return false; // "I'm not actually mid-turn — you deliver it"
    }
  }

  it('falls back to the inbox and delivers it on the next idle', async () => {
    const bus = new MessageBus();
    const backends = new Map<string, RefusingBackend>();
    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => {
        const b = new RefusingBackend(config);
        backends.set(config.id, b);
        return b;
      },
      resolveEnv: async () => ({}),
    });
    mgr.create(makeConfig('dev', 'senior-dev'));
    await mgr.start('dev', { pin: 'take' });
    const backend = backends.get('dev')!;
    backend.emit({ kind: 'ready' });
    bus.send('user', 'dev', 'task.assign', { instruction: 'work' });

    mgr.interjectAgent('dev', 'and also this');
    expect(backend.turns).toEqual(['work']); // refused the steer; not lost

    backend.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    expect(backend.turns).toContain('and also this'); // delivered as a normal turn
  });
});

describe('SessionManager v0.9.99 background compaction', () => {
  function setup(gate: (input: any) => Promise<any>) {
    const bus = new MessageBus();
    const backends = new Map<string, FakeBackend>();
    const cancels: string[] = [];
    const runs: any[] = [];
    const mgr = new SessionManager(5, bus, {
      createBackend: (config) => { const b = new ContextBackend(config); backends.set(config.id, b); return b; },
      resolveEnv: async () => ({}),
      compaction: {
        run: async (input: any) => { runs.push(input); return { kind: 'skipped', reason: 'nothing-droppable' }; },
        gate,
        cancelBackground: async (agentId: string) => { cancels.push(agentId); },
      },
    } as any);
    return { bus, backends, cancels, runs, mgr };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function started(env: ReturnType<typeof setup>) {
    env.mgr.create(makeConfig('dev', 'senior-dev'));
    await env.mgr.start('dev', { pin: 'take' });
    env.backends.get('dev')!.emit({ kind: 'ready' });
  }

  it('sends the turn first and starts the summary only once its provider transport has been invoked', async () => {
    const start = vi.fn();
    const env = setup(async () => ({ outcomes: [], startBackground: start }));
    await started(env);
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    expect(env.backends.get('dev')!.turns).toEqual(['go']);
    // The composition is measured before the transport is invoked: not yet.
    env.backends.get('dev')!.emit({ kind: 'request_composition', attempt: 1 });
    expect(start).not.toHaveBeenCalled();
    env.backends.get('dev')!.emit({ kind: 'provider_request_started', attempt: 1 });
    env.backends.get('dev')!.emit({ kind: 'provider_request_started', attempt: 2 });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('starts it at the end of a turn that sent no request', async () => {
    const start = vi.fn();
    const env = setup(async () => ({ outcomes: [], startBackground: start }));
    await started(env);
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    env.backends.get('dev')!.emit({ kind: 'turn_complete', result: { text: 'done', isError: false } });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('cancels it, and never starts it, when the turn is stopped', async () => {
    const start = vi.fn();
    const env = setup(async () => ({ outcomes: [], startBackground: start }));
    await started(env);
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    const backend = env.backends.get('dev')!;
    await env.mgr.stop('dev');
    expect(env.cancels).toContain('dev');
    backend.emit({ kind: 'provider_request_started', attempt: 1 });
    expect(start).not.toHaveBeenCalled();
  });

  it('reports an applied background compaction before the turn it was applied for', async () => {
    const receipt = { version: 1, id: 'op1', agentId: 'dev', policy: { mode: 'smart', policyRevision: 'r', windowPercent: 70, ceilingTokens: 250000,
      recentTailTokens: 48000, postCompactTargetTokens: 80000 }, trigger: 'practical-ceiling', mechanism: 'host-history',
      before: { tokens: 300000, basis: 'host-estimated' }, after: { tokens: 60000, basis: 'host-estimated' },
      summaryVisibility: 'included', summary: 's', usage: { usageUnitIds: [], coverage: 'reported' }, createdAt: '2026-10-27T00:00:00.000Z' };
    const env = setup(async () => ({ outcomes: [{ kind: 'compacted', receipt }] }));
    await started(env);
    const posted: any[] = [];
    env.bus.subscribe({}, (msg) => { if (msg.type === 'system.compaction') posted.push(msg); });
    env.bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
    await tick();
    expect(posted).toHaveLength(1);
    expect(env.backends.get('dev')!.turns).toEqual(['go']);
  });

  it('cancels and settles a background summary before a manual Compact runs', async () => {
    const env = setup(async () => ({ outcomes: [{ kind: 'not-needed', reason: 'below-trigger' }] }));
    await started(env);
    const order: string[] = [];
    (env.mgr as any).deps.compaction.cancelBackground = async (agentId: string) => { order.push(`cancel ${agentId}`); };
    (env.mgr as any).deps.compaction.run = async () => { order.push('run'); return { kind: 'skipped', reason: 'nothing-droppable' }; };
    await env.mgr.compactSession('dev');
    expect(order).toEqual(['cancel dev', 'run']);
  });

  it('reports a background failure as a notice, and other progress as a content-free line', async () => {
    const env = setup(async () => ({ outcomes: [] }));
    await started(env);
    const notices: string[] = [];
    const lines: string[] = [];
    env.mgr.on('session.compactionNotice', (e) => notices.push((e.data as { text: string }).text));
    env.mgr.on('session.output', (e) => lines.push((e.data as { content: string }).content));
    const failure = { kind: 'failed', reason: 'summarizer-failed', detail: 'HTTP 500.' } as const;
    const numbers = { estimatedInputTokens: 40_000, summaryRequests: 2, reportedInputTokens: 38_000, reportedOutputTokens: 900,
      usageCoverage: 'reported' as const, firstTokenMs: 'unavailable' as const };
    env.mgr.noteBackgroundCompaction({ agentId: 'dev', operationId: 'op1', state: 'failed', elapsedMs: 5, ...numbers, failureReason: 'summarizer-failed', outcome: failure });
    env.mgr.noteBackgroundCompaction({ agentId: 'dev', operationId: 'op2', state: 'stale', elapsedMs: 7, ...numbers, reportedInputTokens: 'unavailable', failureReason: 'stale' });
    env.mgr.noteBackgroundCompaction({ agentId: 'gone', operationId: 'op3', state: 'stale', elapsedMs: 1, ...numbers });
    await tick();
    expect(notices).toEqual([compactionNotice(failure)]);
    expect(lines).toEqual([
      '[compaction] {"operation":"op1","state":"failed","elapsed_ms":5,"estimated_input_tokens":40000,"summary_requests":2,'
        + '"reported_input_tokens":38000,"reported_output_tokens":900,"usage_coverage":"reported","first_token_ms":"unavailable","failure_reason":"summarizer-failed"}',
      '[compaction] {"operation":"op2","state":"stale","elapsed_ms":7,"estimated_input_tokens":40000,"summary_requests":2,'
        + '"reported_input_tokens":"unavailable","reported_output_tokens":900,"usage_coverage":"reported","first_token_ms":"unavailable","failure_reason":"stale"}',
    ]);
  });
});
