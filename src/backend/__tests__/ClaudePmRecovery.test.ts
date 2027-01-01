import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, Message } from '../../types';
import { MessageBus } from '../../bus/MessageBus';
import { SessionManager, type RequestLimitsPort, type SpendSessionPort } from '../../session/SessionManager';
import { WorkflowEngine } from '../../workflow/WorkflowEngine';
import { CliStartRefused, NO_PROGRAM_TEXT } from '../../host/cliRuntimeResolver';
import { TeamMcpBridge } from '../../mcp/TeamMcpBridge';
import type { LocalJsonEndpoint, LocalMcpServer } from '../../mcp/LocalMcpServer';
import { ClaudeHeadlessBackend } from '../ClaudeHeadlessBackend';
import { CommandPolicy } from '../CommandPolicy';
import { TeamTools } from '../TeamTools';
import { TaskInputResolver } from '../TaskContract';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import type { AgentFileWrites, PreparedNativeChange } from '../fileWritePolicy';
import { unreadSteerNotice, type BackendEvent, type ConversationSnapshot } from '../AgentBackend';
import connectionFrames from './fixtures/claude-2.1.358-connection-failures.json';

const sessionId = '74db4531-fd99-4cc2-b426-52b8a4bf5c61';
const otherSession = '74db4531-fd99-4cc2-b426-52b8a4bf5c62';
const model = 'claude-sonnet-4-5';
const command = 'echo pm-recovery-command-fixture';
const toolId = 'toolu_pm_command';
const recoveryLine = 'UnodeAi could not confirm the last command. The PM is checking it and continuing.';
const legacy = 'Send another message when you are ready.';
const legacyPm = 'The PM stopped. Teammates can finish work already assigned.\nSend the PM a message to review saved results.';
const terminal = { type: 'result', subtype: 'success', result: 'Done.' };
type Packet = { message: { content: string }; uuid: string };

class FixtureChild extends EventEmitter {
  pid = 1234;
  exitCode: number | null = null;
  signalCode = null;
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  packets: Packet[] = [];
  stdin = {
    write: (packet: string) => { this.packets.push(JSON.parse(packet)); return true; },
    end: () => undefined,
  };

  receive(event: unknown): void { this.stdout.emit('data', JSON.stringify(event) + '\n'); }
  init(id = sessionId, selected = model): void { this.receive({ type: 'system', subtype: 'init', session_id: id, model: selected }); }
  kill(): boolean {
    if (this.exitCode !== null) return false;
    this.exitCode = 0;
    this.emit('exit', this.exitCode);
    return true;
  }
}

function fakeServer(register?: (endpoint: LocalJsonEndpoint) => void): LocalMcpServer {
  let bridge: TeamMcpBridge | undefined;
  return {
    port: 1, token: 'fixture', addJsonEndpoint: register, addLocalTool: () => undefined,
    async start(team?: TeamMcpBridge) { bridge = team; },
    async stop() { await bridge?.close(); },
    observeToolOutcomes: () => undefined,
    exportedToolNames: async () => (await bridge?.listTools() ?? []).map(tool => tool.name),
    exportedReadOnlyToolNames: async () => bridge?.readOnlyToolNames() ?? [],
  } as unknown as LocalMcpServer;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function fixture(options: {
  autoRestart?: boolean;
  confirmedNaturalExit?: boolean;
  holdResultDeliveryReceipt?: boolean;
  bridge?: boolean;
  pm?: boolean;
  delayExit?: boolean;
  delayRecoveryExit?: boolean;
  unconfirmed?: boolean;
  noExit?: boolean;
  wrongSessionStart?: boolean;
  refuseRecoveryEgress?: boolean;
  refuseRecoveryProgram?: boolean;
  failRecoveryChild?: boolean;
  holdSecondEnvironment?: boolean;
  refuseOrdinaryStart?: boolean;
  waitForCloseRecord?: boolean;
  programVersion?: string;
  fileWrites?: AgentFileWrites;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-enforcement-'));
  const cwd = path.join(root, 'workspace');
  const gateRoot = path.join(root, 'control');
  fs.mkdirSync(cwd);
  fs.mkdirSync(gateRoot);
  const agentId = options.pm === false ? 'worker' : 'pm';
  const config: AgentConfig = {
    id: agentId, name: agentId, role: options.pm === false ? 'developer' : 'pm', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'fixture' },
    backend: 'claude', model, workingDirectory: cwd, systemPrompt: 'Fixture',
    autoApprove: false, allowedTools: ['read', 'execute'], autoRestart: options.autoRestart ?? (options.pm !== false),
  };
  const bus = new MessageBus();
  const snapshots = new Map<string, ConversationSnapshot>();
  const notices: string[] = [];
  const stops: Array<{ at: string; reason: string }> = [];
  const errors: Array<{ error: string; programNotChosen?: true }> = [];
  const events: BackendEvent[] = [];
  const closeRecord = Promise.withResolvers<void>();
  const oldTerminal = Promise.withResolvers<void>();
  const recoveryTerminal = Promise.withResolvers<void>();
  const secondEnvironment = Promise.withResolvers<NodeJS.ProcessEnv>();
  const limits: RequestLimitsPort = {
    begin: vi.fn(), governs: () => true, wouldHold: () => false, markObservedOnly: vi.fn(),
    boundary: vi.fn(async () => 'proceed' as const), release: vi.fn(), facts: () => undefined,
  };
  const spend: SpendSessionPort = {
    beginRequest: vi.fn(), beginUsageUnit: vi.fn(), noteModelRequest: vi.fn(), noteUsageProgress: vi.fn(),
    settleUsageUnit: vi.fn(), closeUsageUnit: vi.fn(),
  };
  const launches: Array<{ backend: ClaudeHeadlessBackend; endpoints: LocalJsonEndpoint[];
    child?: FixtureChild; argv?: readonly string[]; bridge?: TeamMcpBridge; spawnSnapshot?: ConversationSnapshot }> = [];
  const team = new TeamTools(agentId, {
    list: () => [{ id: 'dev', name: 'Dev', role: 'developer', status: 'idle' }],
    resolve: (id: string) => id === 'dev' ? { id } : undefined,
    preflightTaskScope: () => undefined,
  }, bus, { cwd, taskInputResolver: new TaskInputResolver(new ContentAssetStore(), cwd) });
  const egress = vi.fn<NonNullable<import('../ClaudeHeadlessBackend').ClaudeHeadlessBackendDeps['onBeforeEgress']>>(
    async (_pending, existingOnly) => {
      if (existingOnly && options.refuseRecoveryEgress) throw new Error('Fixture egress grant was revoked.');
    },
  );
  const repository = vi.fn<NonNullable<import('../ClaudeHeadlessBackend').ClaudeHeadlessBackendDeps['onBeforeRepositoryConfig']>>(
    async () => ({ mode: 'native' as const, projectRoot: cwd, assertCurrent: () => undefined }),
  );
  const policy = new CommandPolicy('all');
  const requestToolApproval = vi.fn(async () => ({ allow: false, note: 'Fixture decision.' }));
  const programStarted = vi.fn();
  const resolveClaudeLaunch = vi.fn<NonNullable<import('../ClaudeHeadlessBackend').ClaudeHeadlessBackendDeps['resolveClaudeLaunch']>>(
    async ({ existingOnly }) => {
      if (existingOnly && options.refuseRecoveryProgram) {
        throw new CliStartRefused('program-not-chosen', NO_PROGRAM_TEXT['claude-cli']);
      }
      return { executable: process.execPath, shell: false, version: options.programVersion };
    },
  );
  let held = false;
  const resumeHeld = vi.fn(() => { held = false; team.resumeAfterEnforcement(); });
  let environmentCalls = 0;
  let originalStopAttempts = 0;
  let blockedClose = false;
  const manager = new SessionManager(2, bus, {
    requestLimits: limits,
    spend,
    resolveEnv: () => {
      environmentCalls++;
      if (environmentCalls === 2 && options.holdSecondEnvironment) return secondEnvironment.promise;
      if (environmentCalls > 1 && options.refuseOrdinaryStart) return Promise.reject(new Error('Fixture start refused.'));
      return Promise.resolve({});
    },
    loadSnapshot: id => snapshots.get(id),
    saveSnapshot: (id, snapshot) => {
      if (options.waitForCloseRecord && snapshot.hostTurnState === 'complete' && !blockedClose) {
        blockedClose = true;
        return closeRecord.promise.then(() => { snapshots.set(id, structuredClone(snapshot)); });
      }
      snapshots.set(id, structuredClone(snapshot));
    },
    resumePmAfterEnforcement: resumeHeld,
    coordinatorHeld: () => held,
    createBackend: cfg => {
      const endpoints: LocalJsonEndpoint[] = [];
      const bridge = (options.bridge ?? options.pm !== false) ? new TeamMcpBridge(team) : undefined;
      const index = launches.length;
      const backend = new ClaudeHeadlessBackend(cfg, undefined, undefined, {
        toolGateTempRoot: gateRoot,
        toolGateServerFactory: () => fakeServer(endpoint => endpoints.push(endpoint)),
        localMcpServerFactory: () => fakeServer(),
        toolBridgeServerFactory: () => fakeServer(),
        teamMcpBridge: bridge,
        commandPermission: { policy, createServer: () => fakeServer() },
        requestToolApproval,
        fileWrites: options.fileWrites,
        onBeforeEgress: egress,
        onBeforeRepositoryConfig: repository,
        resolveClaudeLaunch,
        onProgramStarted: programStarted,
        spawn: (_exe: string, args: readonly string[], _options: SpawnOptions) => {
          const child = new FixtureChild();
          Object.assign(launches[index], { child, argv: args, spawnSnapshot: snapshots.get(cfg.id) });
          queueMicrotask(() => {
            if (index === 1 && options.failRecoveryChild) {
              child.emit('error', new Error('Fixture recovery startup failed.'));
              return;
            }
            child.emit('spawn');
            void endpoints[0].handler({ hook_event_name: 'SessionStart',
              session_id: index === 1 && options.wrongSessionStart ? otherSession : sessionId });
          });
          return child as unknown as ChildProcess;
        },
        terminateProcessTree: async proc => {
          if (index === 0 && options.noExit && ++originalStopAttempts === 1) {
            return { status: 'unknown', detail: 'Fixture did not observe the stop.' };
          }
          if (index === 1 && options.failRecoveryChild) return { status: 'unknown', detail: 'Fixture did not observe the recovery process stop.' };
          if (index === 0 && options.delayExit) await oldTerminal.promise;
          if (index === 1 && options.delayRecoveryExit) await recoveryTerminal.promise;
          proc.kill();
          if (index === 0 && options.unconfirmed) return { status: 'unknown', detail: 'Fixture saw the launcher exit only.' };
          return { status: 'confirmed-stopped' };
        },
      });
      launches.push({ backend, endpoints, bridge });
      backend.onEvent(event => {
        events.push(event);
        if (event.kind === 'pm_enforcement_stop') held = true;
      });
      if (options.holdResultDeliveryReceipt || options.confirmedNaturalExit) {
        const onEvent = backend.onEvent.bind(backend);
        vi.spyOn(backend, 'onEvent').mockImplementation(listener => onEvent(event => {
          // Let process loss reach the manager before the submission receipt for this result packet.
          if (options.holdResultDeliveryReceipt && event.kind === 'turn_input_delivered' && event.input.wakeDeliveryReceipt) return;
          listener(options.confirmedNaturalExit && event.kind === 'exit' && !event.stopReason
            ? { ...event, treeSeenStopped: true } : event);
        }));
      }
      return backend;
    },
  });
  if (options.pm === false) manager.create({ ...config, id: 'pm', name: 'PM', role: 'pm' });
  manager.create(config);
  manager.on('session.runtimeNotice', event => {
    notices.push(event.data.text);
    if (event.data.pmStopped) stops.push(event.data.pmStopped);
  });
  manager.on('session.error', event => errors.push(event.data));
  cleanups.push(async () => {
    oldTerminal.resolve();
    recoveryTerminal.resolve();
    closeRecord.resolve();
    secondEnvironment.resolve({});
    for (const launch of launches) launch.child?.kill();
    await manager.shutdown();
    await nextTick();
    bus.dispose();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const child = (index = 0) => launches[index].child!;
  const send = (text: string, mode: 'plan' | 'act' = 'plan') => bus.send('user', agentId, 'ask.question', { instruction: text, mode });
  // Chat sends this way while the PM works.
  const steer = (text: string) => {
    manager.interjectAgent(agentId, text);
    const message = bus.query({ from: 'user', type: 'ask.question' }).find(item => item.payload.instruction === text)!;
    expect(message.payload.metadata?.steer).toBe(true);
    return message;
  };
  async function start(confirmed = true, mode: 'plan' | 'act' = 'plan') {
    await manager.start(agentId, { pin: 'take' });
    const user = send('Investigate fixture output.', mode);
    await vi.waitFor(() => expect(child().packets).toHaveLength(1));
    if (confirmed) {
      child().init();
      await vi.waitFor(() => expect(snapshots.get(agentId)?.claudeNative?.sessionId).toBe(sessionId));
    }
    return { user, requestId: manager.currentRequestId(agentId)! };
  }

  function toolUse(index = 0, text = command): void {
    child(index).receive({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: text }, caller: { type: 'direct' } }] } });
  }

  function unjoinedResult(index = 0): void {
    child(index).receive({ type: 'user', session_id: sessionId, parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content: 'Unverified command effect' }] } });
  }

  async function refusedCommand(index: number, text: string) {
    return launches[index].endpoints[0].handler({
      hook_event_name: 'PreToolUse', session_id: sessionId, tool_use_id: toolId, tool_name: 'Bash', tool_input: { command: text },
    });
  }

  async function recoveryPacket(index = 1): Promise<Packet> {
    await vi.waitFor(() => expect(launches[index]?.child?.packets).toHaveLength(1));
    return child(index).packets[0];
  }

  async function recovered(index = 1) {
    const packet = await recoveryPacket(index);
    child(index).init();
    await vi.waitFor(() => expect(notices.filter(line => line === recoveryLine)).toHaveLength(index === 1 ? 1 : 2));
    return packet;
  }

  return { agentId, manager, bus, snapshots, team, events, notices, stops, errors, launches, child, start, send, steer,
    toolUse, unjoinedResult, refusedCommand, recoveryPacket, recovered, limits, egress, repository, requestToolApproval,
    resumeHeld, oldTerminal, recoveryTerminal, closeRecord, secondEnvironment, spend, resolveClaudeLaunch, programStarted };
}

async function expectLegacy(h: ReturnType<typeof fixture>, pm = true): Promise<void> {
  await vi.waitFor(() => expect(h.notices.some(line => line.includes(legacy))).toBe(true));
  if (pm) expect(h.notices).toContain(legacyPm);
  else expect(h.notices).not.toContain(legacyPm);
}

describe('11B recovery on the Claude backend', () => {
  // From the offline Claude CLI probe. Reattach the fixture session to the captured frames.
  function replayFailure(child: FixtureChild, name: keyof typeof connectionFrames): void {
    for (const frame of connectionFrames[name]) child.receive({ ...frame, session_id: sessionId });
  }

  it('reports the first PM process loss in a result turn once', async () => {
    const h = fixture({ autoRestart: false, holdResultDeliveryReceipt: true });
    await h.start();
    h.child().receive(terminal);
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('idle'));
    const result = 'The teammate measured 173 units.';
    expect(h.manager.queueAsyncDelegationWake('pm', { handle: 'result', ref: 'dev', text: result },
      () => true, () => true)).toBe(true);
    await vi.waitFor(() => expect(h.child().packets[1]?.message.content).toContain(result));
    const stops = () => h.notices.filter(line => line.startsWith('The Project Manager stopped at '));
    h.child().exitCode = 17;
    h.child().emit('exit', 17);
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(1);
    expect(stops()).toEqual([expect.stringMatching(/The process ended and UnodeAi could not confirm that its commands stopped\.$/)]);
  });

  it('reports a confirmed natural exit once even when recovery succeeds', async () => {
    const h = fixture({ autoRestart: false, confirmedNaturalExit: true });
    await h.start(true, 'act');
    h.child().exitCode = 17;
    h.child().emit('exit', 17);
    await h.recovered();
    expect(h.stops).toEqual([
      { at: expect.any(String), reason: 'The process ended before its reply was complete.' },
    ]);
  });

  it('keeps one stop line if a confirmed unexpected exit is followed by a refused recovery launch', async () => {
    const h = fixture({ autoRestart: false, confirmedNaturalExit: true, refuseRecoveryProgram: true });
    await h.start(true, 'act');
    h.child().exitCode = 17;
    h.child().emit('exit', 17);
    await vi.waitFor(() => expect(h.notices.some(line => line.includes('could not resume the interrupted PM request.'))).toBe(true));
    expect(h.launches).toHaveLength(2);
    expect(h.launches[1].child).toBeUndefined();
    expect(h.notices.filter(line => line.startsWith('The Project Manager stopped at '))).toEqual([
      expect.stringMatching(/The process ended before its reply was complete\.$/),
    ]);
  });

  it.each(['exit', 'error then exit'] as const)(
    'reports the exit of the one recovery process during the same PM request without starting another (%s)', async order => {
    const member = fixture({ pm: false });
    await member.start();
    member.child().exitCode = 17;
    member.child().emit('exit', 17);
    await vi.waitFor(() => expect(member.manager.get(member.agentId)?.status).toBe('stopped'));
    expect(member.notices.some(line => line.startsWith('The Project Manager stopped at '))).toBe(false);

    const h = fixture({ autoRestart: false });
    const { requestId } = await h.start(true, 'act');
    replayFailure(h.child(), 'reset');
    await h.recovered();
    expect(h.manager.currentRequestId('pm')).toBe(requestId);
    const stops = () => h.notices.filter(line => line.startsWith('The Project Manager stopped at '));
    expect(stops()).toEqual([]);
    if (order === 'error then exit') {
      const errorCount = h.errors.length;
      h.child(1).emit('error', new Error('Fixture process error.'));
      expect(h.errors).toHaveLength(errorCount + 1);
      expect(stops()).toEqual([]);
    }
    h.child(1).exitCode = 17;
    h.child(1).emit('exit', 17);
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(2);
    expect(stops()).toEqual([expect.stringMatching(/The process ended and UnodeAi could not confirm that its commands stopped\.$/)]);
  });

  it('reports no stopped turn when the PM process ends while it is idle', async () => {
    const h = fixture({ autoRestart: false });
    await h.start();
    h.child().receive(terminal);
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('idle'));
    h.child().exitCode = 17;
    h.child().emit('exit', 17);
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('stopped'));
    await nextTick();
    expect(h.launches).toHaveLength(1);
    expect(h.notices.some(line => line.startsWith('The Project Manager stopped at '))).toBe(false);
  });

  it.each(['model selection', 'settings edit'])('sends one result packet on the original request after idle Claude %s', async change => {
    const h = fixture();
    const { user, requestId } = await h.start(true, 'act');
    h.child().receive({ ...terminal, session_id: sessionId });
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('idle'));
    const selected = 'claude-opus-4-5';
    if (change === 'model selection') h.manager.setModel('pm', selected);
    else {
      h.manager.publishEditedConfig('pm', { ...h.manager.get('pm')!.config, model: selected });
      await h.manager.configEdited('pm', { backendKindChanged: false, executionChanged: true, modelOnly: true });
    }
    (h.manager as unknown as { rememberCorrelationRequest(handle: string, requestId: string): void })
      .rememberCorrelationRequest(user.id, requestId);
    const consume = vi.fn(() => true);
    h.manager.queueAsyncDelegationWake('pm', { handle: user.id, ref: 'dev', text: 'Saved teammate result.' },
      () => !consume.mock.calls.length, consume);
    const packet = await h.recoveryPacket();
    expect(JSON.stringify(packet.message.content)).toContain('Saved teammate result.');
    expect(h.manager.currentRequestId('pm')).toBe(requestId);
    h.child(1).init(sessionId, selected);
    h.child(1).receive({ ...terminal, session_id: sessionId });
    await vi.waitFor(() => expect(h.manager.get('pm')?.status).toBe('idle'));
    expect(consume).toHaveBeenCalledOnce();
    expect(h.child(1).packets).toHaveLength(1);
  });

  it('starts once for waiting results after an unexpected unconfirmed PM exit', async () => {
    const h = fixture();
    const { user } = await h.start(true, 'act');
    const queueResult = (handle: string, text: string) => {
      const consume = vi.fn(() => true);
      expect(h.manager.queueAsyncDelegationWake(h.agentId, { handle, ref: 'dev', text },
        () => !consume.mock.calls.length, consume)).toBe(true);
      return consume;
    };
    const waiting = queueResult('first', 'First waiting result.');
    h.child().exitCode = 1;
    h.child().emit('exit', 1);
    const first = await h.recoveryPacket();
    expect(first.message.content).toContain('First waiting result.');
    expect(first.message.content).not.toContain(user.payload.instruction);
    expect(h.events).toContainEqual({ kind: 'exit', code: 1 });
    expect(h.notices.filter(line => line.includes('could not resume the interrupted PM request.'))).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);

    const later = queueResult('second', 'Second waiting result.');
    h.child(1).init();
    h.child(1).receive(terminal);
    await vi.waitFor(() => expect(h.child(1).packets).toHaveLength(2));
    expect(h.child(1).packets[1].message.content).toContain('Second waiting result.');
    expect(waiting).toHaveBeenCalledOnce();
    expect(later).toHaveBeenCalledOnce();
    expect(h.launches).toHaveLength(2);
  });

  it('keeps configured crash restart when no result is waiting', async () => {
    const h = fixture();
    await h.start();
    h.child().exitCode = 1;
    h.child().emit('exit', 1);
    await vi.waitFor(() => expect(h.launches[1]?.child).toBeDefined(), { timeout: 5000 });
    expect(h.launches).toHaveLength(2);
    expect(h.child(1).packets).toHaveLength(0);
  });

  it('delivers a message queued before the crash ahead of the waiting result', async () => {
    const h = fixture();
    await h.start();
    h.send('The next person message.');
    const consume = vi.fn(() => true);
    expect(h.manager.queueAsyncDelegationWake(h.agentId, { handle: 'first', ref: 'dev', text: 'First waiting result.' },
      () => !consume.mock.calls.length, consume)).toBe(true);
    h.child().exitCode = 1;
    h.child().emit('exit', 1);
    const first = await h.recoveryPacket();
    expect(first.message.content).toContain('The next person message.');
    expect(first.message.content).not.toContain('First waiting result.');
    expect(consume).not.toHaveBeenCalled();
    h.child(1).init();
    h.child(1).receive(terminal);
    await vi.waitFor(() => expect(h.child(1).packets).toHaveLength(2));
    expect(h.child(1).packets[1].message.content).toContain('First waiting result.');
    expect(consume).toHaveBeenCalledOnce();
    expect(h.launches).toHaveLength(2);
  });

  it.each(['dead-port', 'reset', 'mid-stream'] as const)('continues the same PM request once after recorded %s', async failure => {
    const h = fixture({ delayExit: true });
    const { user, requestId } = await h.start(true, 'act');
    replayFailure(h.child(), failure);
    await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
      kind: 'turn_complete', result: expect.objectContaining({ interruption: expect.objectContaining({ kind: 'connection-lost' }) }),
    })));
    expect(h.events.filter(event => event.kind === 'assistant')).toEqual([]);
    expect(h.bus.getThread(user.id).filter(message => message.type === 'task.complete')).toEqual([]);
    expect(h.launches).toHaveLength(1);
    h.oldTerminal.resolve();
    const packet = await h.recovered();
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'exit', treeSeenStopped: true }));
    expect(h.launches[1].argv).toContain('--resume');
    expect(h.manager.currentRequestId(h.agentId)).toBe(requestId);
    expect(packet.message.content).toContain('Check what effect it had');
    expect(packet.message.content).not.toContain(user.payload.instruction);

    replayFailure(h.child(1), failure);
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(h.events.filter(event => event.kind === 'turn_complete' && event.result.interruption?.kind === 'connection-lost')).toHaveLength(2);
    const replies = h.bus.getThread(user.id).filter(message => message.from === h.agentId
      && message.payload.metadata?.continuesInTurn !== true
      && (message.type === 'task.complete' || message.type === 'system.error'));
    expect(replies).toEqual([expect.objectContaining({
      type: 'system.error',
      payload: expect.objectContaining({
        instruction: expect.stringContaining('The connection to the model provider ended before a complete reply was received.'),
      }),
    })]);
    expect(h.events.filter(event => event.kind === 'assistant')).toEqual([]);
    expect(h.launches).toHaveLength(2);
    expect(h.child(1).packets).toHaveLength(1);
  });

  it.each(["You've hit your usage limit.", 'Please run /login.',
    'API Error: Connection error.'])('does not continue an untyped Claude provider failure %s', async result => {
    const h = fixture();
    await h.start();
    h.child().receive({ type: 'result', subtype: 'success', is_error: true, session_id: sessionId, result });
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(h.events).toContainEqual(expect.objectContaining({
      kind: 'turn_complete', result: expect.objectContaining({ interruption: expect.objectContaining({ kind: 'provider-error' }) }),
    }));
    expect(h.launches).toHaveLength(1);
  });

  it('does not continue the recorded 529 and keeps the synthetic assistant frame out of the answer', async () => {
    const h = fixture();
    await h.start();
    replayFailure(h.child(), 'overloaded');
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(h.events).toContainEqual(expect.objectContaining({
      kind: 'turn_complete', result: expect.objectContaining({ interruption: expect.objectContaining({ kind: 'provider-error' }) }),
    }));
    expect(h.events.filter(event => event.kind === 'assistant')).toEqual([]);
    expect(h.launches).toHaveLength(1);
  });

  it('does not continue a Claude connection failure when the old tree stop is unconfirmed', async () => {
    const h = fixture({ unconfirmed: true });
    await h.start();
    replayFailure(h.child(), 'reset');
    await vi.waitFor(() => expect(h.events).toContainEqual({ kind: 'exit', code: 0, stopReason: 'pm-enforcement' }));
    expect(h.manager.get(h.agentId)?.status).toBe('stopped');
    expect(h.launches).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);
    expect(h.notices.filter(line => line.includes('Automatic recovery ended.'))).toEqual([
      expect.stringMatching(/^The Project Manager stopped at .+could not confirm that Claude and its commands stopped\./),
    ]);
  });
});

describe('Claude Project Manager enforcement recovery', () => {
  const done = { type: 'result', subtype: 'success', result: 'Done.' };
  const replies = (h: ReturnType<typeof fixture>, message: Message) =>
    h.bus.getThread(message.id).filter(reply => reply.from === h.agentId && (reply.type === 'task.complete' || reply.type === 'system.error'));

  it.each([undefined, 'not-yet-checked'])('offers update handling on the first launch when Claude reports its version after Start (%s)', async programVersion => {
    const h = fixture({ programVersion });
    await h.start();
    expect(h.programStarted).toHaveBeenCalledWith(process.execPath, programVersion);
    for (let i = 0; i < 2; i++) {
      h.child().receive({ type: 'system', subtype: 'init', session_id: sessionId, model, claude_code_version: '2.1.359' });
    }
    await vi.waitFor(() => expect(h.programStarted.mock.calls)
      .toEqual([[process.execPath, programVersion], [process.execPath, '2.1.359']]));
    expect(h.launches).toHaveLength(1);
  });

  async function enforce(h: ReturnType<typeof fixture>, kind = 'unjoined', index = 0) {
    if (kind === 'contradictory') {
      const mutating = 'mkdir pm-recovery-fixture';
      h.toolUse(index, mutating);
      await expect(h.refusedCommand(index, mutating)).resolves.toMatchObject({ allow: false });
      h.unjoinedResult(index);
    } else if (kind === 'background') {
      h.toolUse(index);
      h.child(index).receive({ type: 'system', subtype: 'task_started', session_id: sessionId, task_type: 'local_bash',
        task_id: 'toolu_background_task', tool_use_id: toolId, is_backgrounded: true });
    } else {
      h.toolUse(index);
      h.unjoinedResult(index);
    }
  }

  async function finishWaitingMessages(h: ReturnType<typeof fixture>, index: number, messages: Message[]) {
    for (const [n, msg] of messages.entries()) {
      await vi.waitFor(() => expect(h.launches[index]?.child?.packets).toHaveLength(n + 1));
      expect(h.child(index).packets[n].message.content).toContain(msg.payload.instruction);
      expect(h.child(index).packets[n].message.content).not.toContain('may or may not have run');
      if (n === 0) h.child(index).init();
      h.child(index).receive(done);
      await vi.waitFor(() => expect(replies(h, msg)).toEqual([
        expect.objectContaining({ type: 'task.complete', payload: expect.objectContaining({ instruction: 'Done.' }) }),
      ]));
    }
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(h.child(index).packets).toHaveLength(messages.length);
    expect(h.launches).toHaveLength(index + 1);
  }

  it.each(['contradictory', 'background'])('F1 A answers messages queued before the exit after %s evidence', async kind => {
    const h = fixture({ delayExit: true });
    await h.start();
    await enforce(h, kind);
    await expectLegacy(h);
    const first = h.send('A first waiting request.');
    const second = h.send('A second waiting request.');
    await nextTick();
    expect(h.launches).toHaveLength(1);
    h.oldTerminal.resolve();
    await finishWaitingMessages(h, 1, [first, second]);
    expect(h.resolveClaudeLaunch.mock.calls[1][0]).toMatchObject({ pin: 'reuse' });
    expect(h.resolveClaudeLaunch.mock.calls[1][0].existingOnly).toBeUndefined();
    expect(h.limits.begin).toHaveBeenCalledTimes(3);
  });

  it('F1 B answers a waiting message after launcher exit even when tree stop was unconfirmed', async () => {
    const h = fixture({ delayExit: true, unconfirmed: true });
    await h.start();
    await enforce(h);
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    const waiting = h.send('B waiting request.');
    await nextTick();
    expect(h.launches).toHaveLength(1);
    h.oldTerminal.resolve();
    await finishWaitingMessages(h, 1, [waiting]);
  });

  it.each([['unjoined', 'Stop'], ['contradictory', 'Restart']] as const)(
    'F1 C keeps a process without exit running after %s evidence until %s', async (kind, action) => {
    const h = fixture({ noExit: true });
    await h.start();
    await enforce(h, kind);
    await expectLegacy(h);
    expect(h.manager.get(h.agentId)?.status).toBe('running');
    await vi.waitFor(() => expect(h.notices).toContain('Fixture did not observe the stop. Use Stop or Restart before sending more work.'));
    const waiting = h.send('C waiting request.');
    await nextTick();
    expect(h.launches).toHaveLength(1);
    expect(h.child().exitCode).toBeNull();
    if (action === 'Stop') {
      h.manager.interrupt(h.agentId);
      await vi.waitFor(() => expect(replies(h, waiting)).toEqual([expect.objectContaining({ type: 'system.error' })]));
      expect(h.launches).toHaveLength(1);
      expect(h.manager.get(h.agentId)?.status).toBe('stopped');
      await finishWaitingMessages(h, 1, [h.send('C new request after Stop.')]);
    } else {
      await h.manager.restart(h.agentId);
      await finishWaitingMessages(h, 1, [waiting, h.send('C new request after Restart.')]);
    }
    expect(h.child().exitCode).toBe(0);
  });

  it('F1 D drains messages from before the exit, during startup and during recovery in order', async () => {
    const h = fixture({ delayExit: true, holdSecondEnvironment: true });
    await h.start();
    await enforce(h);
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    const beforeExit = h.send('D waiting before exit.');
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.launches).toHaveLength(2));
    const duringStart = h.send('D waiting during start.');
    h.secondEnvironment.resolve({});
    await h.recovered();
    const duringRecovery = h.send('D waiting during recovery.');
    expect(h.child(1).packets).toHaveLength(1);
    h.child(1).receive(done);
    for (const [index, msg] of [beforeExit, duringStart, duringRecovery].entries()) {
      await vi.waitFor(() => expect(h.child(1).packets).toHaveLength(index + 2));
      expect(h.child(1).packets[index + 1].message.content).toContain(msg.payload.instruction);
      h.child(1).receive(done);
      await vi.waitFor(() => expect(replies(h, msg)).toEqual([expect.objectContaining({ type: 'task.complete' })]));
    }
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(h.child(1).packets).toHaveLength(4);
    expect(h.launches).toHaveLength(2);
  });

  it.each([[false, 'send'], [true, 'send'], [false, 'steer'], [true, 'steer']] as const)(
    'F1 F/I answers a message queued during the second stop (already waiting=%s, %s)', async (alreadyWaiting, how) => {
    const h = fixture({ delayRecoveryExit: true });
    const { requestId } = await h.start();
    await enforce(h);
    await h.recovered();
    const early = alreadyWaiting ? h[how]('I waiting request.') : undefined;
    await nextTick();
    await enforce(h, 'unjoined', 1);
    await expectLegacy(h);
    const waiting = early ?? h[how]('F waiting request.');
    await nextTick();
    expect(h.launches).toHaveLength(2);
    h.recoveryTerminal.resolve();
    await h.recoveryPacket(2);
    const waitingRequestId = h.manager.currentRequestId(h.agentId);
    expect(waitingRequestId).toBeTruthy();
    expect(waitingRequestId).not.toBe(requestId);
    await finishWaitingMessages(h, 2, [waiting]);
    expect(h.notices.filter(line => line === recoveryLine)).toHaveLength(1);
  });

  it.each(['send', 'steer', 'assign'] as const)('F1 G answers a message already queued when an excluded stop occurs (%s)', async how => {
    const h = fixture();
    await h.start();
    const waiting = how === 'assign'
      ? h.bus.send('user', h.agentId, 'task.assign', { instruction: 'G waiting task.', files: [] })
      : h[how]('G waiting request.');
    await nextTick();
    await enforce(h, 'contradictory');
    await finishWaitingMessages(h, 1, [waiting]);
  });

  it.each([['unjoined', true], ['background', false]] as const)(
    'names a message written into the stopped turn that Claude had not read, once (%s, recovers=%s)', async (kind, recovers) => {
    const h = fixture();
    await h.start();
    const started = (index: number) => h.child().receive({ type: 'command_lifecycle', state: 'started', session_id: sessionId,
      command_uuid: h.child().packets[index].uuid });
    started(0);
    await nextTick();
    for (const [index, text] of ['Claude read this one.', 'Claude reads this one just before the stop.', 'Do not touch the fixture folder.'].entries()) {
      h.steer(text);
      await vi.waitFor(() => expect(h.child().packets).toHaveLength(index + 2));
    }
    started(1);
    await nextTick();
    // This read is still queued when the unverified result stops the turn.
    started(2);
    await enforce(h, kind);
    if (recovers) {
      const packet = await h.recovered();
      expect(packet.message.content).not.toContain('Do not touch the fixture folder.');
      h.child(1).receive(done);
      await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    } else {
      await expectLegacy(h);
      await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
      expect(h.launches).toHaveLength(1);
    }
    expect(h.notices.filter(line => line.startsWith('Your message was not delivered')))
      .toEqual([unreadSteerNotice('Do not touch the fixture folder.')]);
  });

  it('F1 H gives the waiting message its ordinary start error if recovery has no saved session', async () => {
    const h = fixture();
    await h.start(false);
    const waiting = h.send('H waiting request.');
    await nextTick();
    await enforce(h);
    await vi.waitFor(() => expect(replies(h, waiting)).toEqual([
      expect.objectContaining({ type: 'system.error', payload: expect.objectContaining({ instruction: expect.stringMatching(/request was not sent/i) }) }),
    ]));
    expect(h.launches).toHaveLength(2);
    expect(h.launches[1].child).toBeUndefined();
    expect(h.notices.some(line => line.includes('could not resume the interrupted PM request.'))).toBe(true);
  });

  it.each(['send', 'steer'] as const)('F1 H starts the waiting message normally after recovery launch is refused before spawn (%s)', async how => {
    const h = fixture({ refuseRecoveryProgram: true });
    await h.start();
    const waiting = h[how]('H waiting request after launch refusal.');
    await nextTick();
    await enforce(h);
    await finishWaitingMessages(h, 2, [waiting]);
    expect(h.launches[1].child).toBeUndefined();
    expect(h.resolveClaudeLaunch.mock.calls.slice(1).map(([start]) => [start.pin, start.existingOnly])).toEqual([
      ['reuse', true], ['reuse', undefined],
    ]);
  });

  it('links a queued Chat message to its own request when it runs after the PM recovers', async () => {
    const h = fixture({ delayExit: true });
    const original = await h.start();
    const admitted = vi.fn();
    h.manager.on('session.requestAdmitted', event => admitted(event.data));
    h.toolUse();
    h.unjoinedResult();
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    h.manager.interjectAgent(h.agentId, 'Review the waiting notes.', { messageId: 'chat-waiting', ts: new Date().toISOString() });
    expect(admitted).not.toHaveBeenCalled();
    h.oldTerminal.resolve();
    await h.recovered();
    h.child(1).receive(terminal);
    await vi.waitFor(() => expect(h.child(1).packets[1]?.message.content).toContain('Review the waiting notes.'));
    const requestId = h.manager.currentRequestId(h.agentId);
    expect(requestId).toBeDefined();
    expect(requestId).not.toBe(original.requestId);
    expect(admitted).toHaveBeenCalledExactlyOnceWith({ requestId, messageId: 'chat-waiting' });
  });

  it('F1 gives the waiting message an error when recovery startup failed with a process still present', async () => {
    const h = fixture({ failRecoveryChild: true });
    await h.start();
    const waiting = h.send('Waiting request behind a failed child.');
    await nextTick();
    await enforce(h);
    await vi.waitFor(() => expect(replies(h, waiting)).toEqual([
      expect.objectContaining({ type: 'system.error', payload: expect.objectContaining({ instruction: expect.stringContaining('Fixture recovery startup failed.') }) }),
    ]));
    expect(h.launches).toHaveLength(2);
    expect(h.child(1).exitCode).toBeNull();
  });

  it('F1 settles a waiting message once when its ordinary start fails', async () => {
    const h = fixture({ refuseOrdinaryStart: true });
    await h.start();
    const waiting = h.send('Ordinary start will fail.');
    await nextTick();
    await enforce(h, 'contradictory');
    await vi.waitFor(() => expect(replies(h, waiting)).toEqual([
      expect.objectContaining({ type: 'system.error', payload: expect.objectContaining({ instruction: 'Fixture start refused.' }) }),
    ]));
    expect(h.launches).toHaveLength(2);
    expect(h.launches[1].child).toBeUndefined();
  });

  it('R1 settles the waiting message under its own correlation after a mismatched recovery resume', async () => {
    const h = fixture({ wrongSessionStart: true, delayExit: true });
    await h.start();
    await enforce(h);
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    const waiting = h.send('R1 waiting request.');
    await nextTick();
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(replies(h, waiting)).toEqual([
      expect.objectContaining({ type: 'system.error', payload: expect.objectContaining({ instruction: expect.stringMatching(/request was not sent/i) }) }),
    ]));
    expect(h.child(1).packets).toEqual([]);
    expect(h.launches).toHaveLength(2);
  });

  it('F1 keeps teammate results and other automatic work waiting for the person', async () => {
    const h = fixture({ delayExit: true });
    await h.start(true, 'act');
    const dispatch = await h.launches[0].bridge!.callToolOutcome('dispatch_task',
      { agent: 'dev', instruction: 'Read the fixture.', contract: {
        version: 1, objective: 'Read the fixture.', expected_deliverable: 'Report what was observed.',
        effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
        required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required',
      } });
    expect(dispatch.status, dispatch.output).toBe('success');
    const handle = dispatch.output.match(/Handle: ([0-9a-f-]+)/i)![1];
    await enforce(h, 'contradictory');
    await expectLegacy(h);
    h.bus.send('dev', h.agentId, 'task.complete', { instruction: 'Independent result held for the person.' }, 'normal', handle);
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    await nextTick();
    expect(h.launches).toHaveLength(1);
    h.bus.send('dev', h.agentId, 'agent.message', { instruction: 'Teammate update already waiting.' });
    const automatic = h.bus.send('user', h.agentId, 'ask.question', {
      instruction: 'Workflow step for later.', metadata: { workflowId: 'fixture-flow', workflowDispatchId: 'fixture-step' },
    }, 'normal', 'fixture-flow');
    const afterExit = h.bus.send('dev', h.agentId, 'agent.message', { instruction: 'Teammate update after exit.' });
    await nextTick();
    expect(h.launches).toHaveLength(1);
    expect(h.manager.get(h.agentId)?.status).toBe('stopped');
    const human = h.send('Review the saved work.');
    const packet = await h.recoveryPacket();
    expect(packet.message.content).toContain(human.payload.instruction);
    h.child(1).init();
    await vi.waitFor(() => expect(h.resumeHeld).toHaveBeenCalledOnce());
    const bridge = h.launches[1].bridge!;
    expect((await bridge.callToolOutcome('collect_ready_tasks', { handles: [handle] })).output).toContain('Independent result held for the person.');
    expect((await bridge.callToolOutcome('collect_ready_tasks', { handles: [handle] })).output).not.toContain('Independent result held for the person.');
    h.child(1).receive(done);
    await vi.waitFor(() => expect(h.child(1).packets).toHaveLength(2));
    const teammatePacket = h.child(1).packets[1].message.content;
    expect(teammatePacket).toContain('Teammate update already waiting.');
    expect(teammatePacket).toContain(afterExit.payload.instruction);
    expect(teammatePacket).not.toContain(automatic.payload.instruction);
    h.child(1).receive(done);
    await vi.waitFor(() => expect(h.child(1).packets).toHaveLength(3));
    expect(h.child(1).packets[2].message.content).toContain(automatic.payload.instruction);
    h.child(1).receive(done);
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(h.child(1).packets).toHaveLength(3);
  });

  it('refuses a command in a follow-up that waited for the end of a Plan turn', async () => {
    const h = fixture();
    await h.start(false);
    const followUp = h.steer('Plan follow-up.');
    h.child().init();
    h.child().receive(done);
    await vi.waitFor(() => expect(h.child().packets).toHaveLength(2));
    expect(h.child().packets[1].message.content).toContain(followUp.payload.instruction);
    expect(h.manager.currentTurnMode(h.agentId)).toBe('plan');
    const mutating = 'mkdir plan-follow-up-fixture';
    h.toolUse(0, mutating);
    await expect(h.refusedCommand(0, mutating)).resolves.toMatchObject({ allow: false, reason: expect.stringMatching(/Plan mode/i) });
    expect(h.requestToolApproval).not.toHaveBeenCalled();
  });

  it.each(['before exit', 'at exit', 'during ordinary start'] as const)('F1 honours Stop with a waiting message %s', async when => {
    const h = fixture({ delayExit: true, holdSecondEnvironment: when === 'during ordinary start' });
    await h.start();
    await enforce(h, 'contradictory');
    await expectLegacy(h);
    h.send('A waiting request when Stop is pressed.');
    if (when === 'before exit') await h.manager.stop(h.agentId);
    if (when === 'at exit') {
      const stopAtExit = () => {
        h.manager.off('session.stopped', stopAtExit);
        void h.manager.stop(h.agentId);
      };
      h.manager.on('session.stopped', stopAtExit);
    }
    h.oldTerminal.resolve();
    if (when === 'during ordinary start') {
      await vi.waitFor(() => expect(h.launches).toHaveLength(2));
      await h.manager.stop(h.agentId);
      h.secondEnvironment.resolve({});
    }
    await vi.waitFor(() => expect(h.child().exitCode).toBe(0));
    await nextTick();
    expect(h.launches).toHaveLength(when === 'during ordinary start' ? 2 : 1);
    expect(h.launches[1]?.child).toBeUndefined();
    expect(h.manager.get(h.agentId)?.status).toBe('stopped');
    const waiting = h.bus.query({ from: 'user' }).find(message => message.payload.instruction === 'A waiting request when Stop is pressed.')!;
    expect(h.bus.query({ from: h.agentId, type: 'system.error' }).filter(message => message.correlationId === waiting.id))
      .toEqual([expect.objectContaining({ payload: expect.objectContaining({ instruction: 'Stopped by user.' }) })]);
  });

  it('settles the queued message when Stop wins at the old exit before automatic recovery', async () => {
    const h = fixture({ delayExit: true });
    await h.start();
    await enforce(h, 'unjoined');
    const waiting = h.send('Do the next part when ready.');
    const stopAtExit = () => {
      h.manager.off('session.stopped', stopAtExit);
      h.manager.interrupt(h.agentId);
    };
    h.manager.on('session.stopped', stopAtExit);
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(1);
    expect(replies(h, waiting)).toEqual([expect.objectContaining({
      type: 'system.error', payload: expect.objectContaining({ instruction: 'Stopped by user.' }),
    })]);
  });

  it('names an unread correction once when the person presses Stop during enforcement cleanup', async () => {
    const h = fixture({ delayExit: true });
    await h.start();
    h.child().receive({ type: 'command_lifecycle', state: 'started', session_id: sessionId,
      command_uuid: h.child().packets[0].uuid });
    await nextTick();
    const text = 'Leave the fixture report as it is.';
    h.steer(text);
    await vi.waitFor(() => expect(h.child().packets).toHaveLength(2));
    await enforce(h, 'unjoined');
    const notice = unreadSteerNotice(text);
    await vi.waitFor(() => expect(h.notices).toContain(notice));
    await h.manager.stop(h.agentId);
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.child().exitCode).toBe(0));
    expect(h.notices.filter(line => line === notice)).toEqual([notice]);
  });
  it('closes the process, turn and snapshot before resuming once with the same request, permissions and Plan mode', async () => {
    const h = fixture({ delayExit: true, waitForCloseRecord: true });
    const { user, requestId } = await h.start();
    h.toolUse();
    h.unjoinedResult();
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    expect(h.launches).toHaveLength(1);
    expect(h.child().exitCode).toBeNull();
    expect(h.manager.liveRequestAgents(requestId)).toEqual([h.agentId]);
    expect(h.spend.settleUsageUnit).toHaveBeenCalledOnce();
    const exitTime = new Date();
    const confirmationTime = new Date(exitTime.getTime() + 1_000);
    let packet: Packet;
    vi.setSystemTime(exitTime);
    try {
      h.oldTerminal.resolve();
      await vi.waitFor(() => expect(h.child().exitCode).toBe(0));
      expect(h.launches).toHaveLength(1);
      expect(h.snapshots.get(h.agentId)?.hostTurnState).toBe('incomplete');
      h.closeRecord.resolve();
      await h.recoveryPacket();
      expect(h.stops).toEqual([]);
      vi.setSystemTime(confirmationTime);
      packet = await h.recovered();
    } finally {
      vi.useRealTimers();
    }
    expect(h.launches[1].spawnSnapshot?.hostTurnState).toBe('complete');
    expect(h.launches[1].argv).toEqual(expect.arrayContaining(['--resume', sessionId]));
    expect(packet.message.content).toContain('The last command may or may not have run.');
    expect(packet.message.content).toContain('Do not repeat it blindly.');
    expect(packet.message.content).not.toContain(command);
    expect(packet.message.content).not.toContain('Investigate fixture output.');
    expect(h.child().packets).toHaveLength(1);
    expect(h.manager.currentRequestId(h.agentId)).toBe(requestId);
    expect(h.manager.currentTurnCorrelationId(h.agentId)).toBe(user.id);
    expect(h.manager.currentTurnMode(h.agentId)).toBe('plan');
    expect(h.limits.begin).toHaveBeenCalledExactlyOnceWith(requestId);
    expect(h.limits.boundary).toHaveBeenCalledTimes(2);
    expect(vi.mocked(h.limits.boundary).mock.calls.map(call => call[0])).toEqual([requestId, requestId]);
    expect(h.bus.query({ from: 'user', type: 'ask.question' })).toEqual([user]);
    expect(h.notices).toEqual([recoveryLine]);
    expect(h.stops).toEqual([{ at: exitTime.toISOString(), reason: 'UnodeAi stopped the process and resumed the request.' }]);
    expect(h.egress.mock.calls[1]).toEqual([expect.any(Function), true]);
    expect(h.repository.mock.calls[1]).toEqual([expect.any(Object), true]);
    expect(h.resumeHeld).toHaveBeenCalledOnce();
    expect(h.requestToolApproval).not.toHaveBeenCalled();
    const mutating = 'mkdir pm-recovery-fixture';
    h.toolUse(1, mutating);
    await expect(h.refusedCommand(1, mutating)).resolves.toMatchObject({ allow: false, reason: expect.stringMatching(/Plan mode/i) });
    expect(h.requestToolApproval).not.toHaveBeenCalled();
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('[claude-unjoined]') }));
    h.child(1).receive(terminal);
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
  });

  it('waits after a second enforcement stop in the same request and gives a new request its own recovery', async () => {
    const h = fixture();
    const { requestId } = await h.start();
    h.toolUse();
    h.unjoinedResult();
    await h.recovered();
    h.toolUse(1);
    h.unjoinedResult(1);
    await expectLegacy(h);
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(2);
    expect(h.notices.filter(line => line === recoveryLine)).toHaveLength(1);
    h.send('A separate request.');
    await h.recoveryPacket(2);
    h.child(2).init();
    await vi.waitFor(() => expect(h.manager.currentRequestId(h.agentId)).not.toBe(requestId));
    h.toolUse(2);
    h.unjoinedResult(2);
    await h.recovered(3);
    expect(h.limits.begin).toHaveBeenCalledTimes(2);
    expect(h.bus.query({ type: 'ask.question', from: 'user' })).toHaveLength(2);
  });

  it('says that the PM waits for a message only when it does not recover by itself', async () => {
    const h = fixture();
    const waits = () => h.manager.coordinatorLiveFacts(h.agentId)?.held;
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await h.recoveryPacket();
    expect(h.resumeHeld).not.toHaveBeenCalled();
    expect(waits()).toBe(false);
    h.child(1).init();
    await vi.waitFor(() => expect(h.notices).toContain(recoveryLine));
    expect(waits()).toBe(false);
    h.toolUse(1);
    h.unjoinedResult(1);
    await expectLegacy(h);
    expect(waits()).toBe(true);
  });

  it('announces a recovery that ended after the PM waits for a message again', async () => {
    const h = fixture({ refuseRecoveryEgress: true });
    const waits: Array<boolean | undefined> = [];
    h.manager.on('session.runtimeNotice', () => waits.push(h.manager.coordinatorLiveFacts(h.agentId)?.held));
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h);
    expect(waits.at(-1)).toBe(true);
  });

  it('waits for an open native file capture to settle after the process exits', async () => {
    const writeRecord = Promise.withResolvers<void>();
    const settle = vi.fn(() => writeRecord.promise);
    const state = { exists: false as const };
    const fileWrites = {
      observe: vi.fn(async () => ({ state })), changedByOtherSince: () => false,
    } as unknown as AgentFileWrites;
    const h = fixture({ fileWrites });
    await h.start();
    try {
      // An earlier native write was allowed and its before-state was captured, but its result never arrived.
      const admitted = h.launches[0].backend as unknown as { allowedNativeChanges: Map<string, PreparedNativeChange[]> };
      admitted.allowedNativeChanges.set('toolu_open_native_write', [{
        display: 'fixture', physical: path.join(os.tmpdir(), 'fixture'),
        observed: state, operation: 'write', recovery: { settle },
      } as PreparedNativeChange]);
      h.toolUse();
      h.unjoinedResult();
      await vi.waitFor(() => expect(settle).toHaveBeenCalledExactlyOnceWith({ kind: 'not-committed' }));
      await nextTick();
      expect(h.child().exitCode).toBe(0);
      expect(h.launches).toHaveLength(1);
      expect(admitted.allowedNativeChanges.size).toBe(0);
      expect(h.notices).not.toContain(recoveryLine);
      writeRecord.resolve();
      await h.recovered();
      expect(settle).toHaveBeenCalledOnce();
    } finally {
      writeRecord.resolve();
    }
  });

  it('keeps the stop when a host refusal is contradicted by observed execution', async () => {
    const h = fixture();
    await h.start();
    const mutating = 'mkdir pm-recovery-fixture';
    h.toolUse(0, mutating);
    await expect(h.refusedCommand(0, mutating)).resolves.toMatchObject({ allow: false });
    h.unjoinedResult();
    await expectLegacy(h);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('reason=contradictory-evidence') }));
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);
  });

  it('keeps the stop for an unjoined background start', async () => {
    const h = fixture();
    await h.start();
    h.toolUse();
    h.child().receive({ type: 'system', subtype: 'task_started', session_id: sessionId, task_type: 'local_bash',
      task_id: 'toolu_background_task', tool_use_id: toolId, is_backgrounded: true });
    await expectLegacy(h);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('reason=background-start') }));
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);
  });

  it.each(['before exit', 'during start', 'during recovery turn'] as const)('honours Stop %s', async stage => {
    const h = fixture({ delayExit: stage === 'before exit', holdSecondEnvironment: stage === 'during start' });
    const { requestId } = await h.start();
    h.toolUse();
    h.unjoinedResult();
    if (stage === 'before exit') {
      await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    } else if (stage === 'during start') {
      await vi.waitFor(() => expect(h.launches).toHaveLength(2));
    } else {
      await h.recoveryPacket();
    }

    expect(h.manager.stopRequest(requestId, 'Stopped by user.')).toBe(1);
    h.oldTerminal.resolve();
    h.secondEnvironment.resolve({});
    await expectLegacy(h);
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    await nextTick();
    expect(h.launches).toHaveLength(stage === 'before exit' ? 1 : 2);
    if (stage === 'during start') expect(h.launches[1].child).toBeUndefined();
    if (stage === 'during recovery turn') expect(h.child(1).exitCode).toBe(0);
    expect(h.notices).not.toContain(recoveryLine);
    expect(h.resumeHeld).not.toHaveBeenCalled();
  });

  it('does not recover a late result received after the person stopped the original turn', async () => {
    const h = fixture({ delayExit: true });
    await h.start();
    h.manager.interrupt(h.agentId);
    h.toolUse();
    h.unjoinedResult();
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.child().exitCode).toBe(0));
    expect(h.launches).toHaveLength(1);
    expect(h.manager.get(h.agentId)?.status).toBe('stopped');
    expect(h.notices).not.toContain(recoveryLine);
  });

  it.each(['missing saved session', 'wrong SessionStart identity'] as const)('refuses to start a fresh conversation with %s', async cause => {
    const h = fixture({ wrongSessionStart: cause === 'wrong SessionStart identity' });
    await h.start(cause !== 'missing saved session');
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h);
    await vi.waitFor(() => expect(h.notices.some(line => /could not resume|could not confirm.*conversation/i.test(line))).toBe(true));
    expect(h.notices).not.toContain(recoveryLine);
    expect(h.launches[1]?.child?.packets ?? []).toEqual([]);
    if (cause === 'wrong SessionStart identity') expect(h.launches[1].argv).toEqual(expect.arrayContaining(['--resume', sessionId]));
    else expect(h.launches[1]?.argv).toBeUndefined();
    expect(h.resumeHeld).not.toHaveBeenCalled();
  });

  it('leaves the recovery stopped when its existing egress authority cannot be reused', async () => {
    const h = fixture({ refuseRecoveryEgress: true });
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h);
    expect(h.egress).toHaveBeenCalledTimes(2);
    expect(h.egress.mock.calls[1][1]).toBe(true);
    expect(h.launches[1].child).toBeUndefined();
    expect(h.notices).not.toContain(recoveryLine);
    expect(h.resumeHeld).not.toHaveBeenCalled();
  });

  it('reports an unselected recovery program without asking the person to choose one', async () => {
    const h = fixture({ refuseRecoveryProgram: true });
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h);
    expect(h.errors).toEqual([{ error: NO_PROGRAM_TEXT['claude-cli'] }]);
    expect(h.launches[1].child).toBeUndefined();
    expect(h.notices).not.toContain(recoveryLine);
  });

  it.each(['no process exit', 'unconfirmed tree stop'] as const)('does not recover after %s', async cause => {
    const h = fixture({ noExit: cause === 'no process exit', unconfirmed: cause === 'unconfirmed tree stop' });
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h);
    expect(h.launches).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);
    expect(h.child().exitCode).toBe(cause === 'no process exit' ? null : 0);
    expect(h.resumeHeld).not.toHaveBeenCalled();
  });

  it.each([
    { bridge: false, noExit: false },
    { bridge: true, noExit: false },
    { bridge: false, noExit: true },
  ])('reports a teammate enforcement stop (bridge=$bridge, noExit=$noExit)', async ({ bridge, noExit }) => {
    const h = fixture({ pm: false, bridge, noExit });
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h, bridge);
    expect(h.events.filter(event => event.kind === 'pm_enforcement_stop')).toEqual([
      expect.objectContaining({ kind: 'pm_enforcement_stop' }),
    ]);
    if (noExit) {
      await vi.waitFor(() => expect(h.events.filter(event => event.kind === 'pm_recovery_unconfirmed'))
        .toEqual([{ kind: 'pm_recovery_unconfirmed' }]));
      await vi.waitFor(() => expect(h.manager.get(h.agentId)?.stopEvidence).toEqual({ state: 'unconfirmed' }));
      expect(h.manager.get(h.agentId)?.status).toBe('running');
      expect(h.events.some(event => event.kind === 'exit')).toBe(false);
    } else {
      await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
      expect(h.events.some(event => event.kind === 'pm_recovery_unconfirmed')).toBe(false);
    }
    expect(h.launches).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);
    expect(h.bus.query({ type: 'system.error', from: h.agentId })[0]?.payload.metadata?.continuesInTurn).toBeUndefined();
  });

  it.each([{ pm: true }, { pm: false }])('holds Start until enforcement observes the process tree stop (pm=$pm)', async ({ pm }) => {
    const h = fixture({ pm, bridge: false, delayExit: true });
    const start = () => h.manager.start(h.agentId, { pin: 'take' });
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h, false);
    expect(h.child().exitCode).toBeNull();
    await start();
    expect(h.launches).toHaveLength(1);

    // The launcher can exit while its process tree is still being checked.
    h.child().kill();
    h.child().emit('error', new Error('Could not signal the exiting process.'));
    expect(h.manager.get(h.agentId)?.status).toBe('error');
    expect(h.events.some(event => event.kind === 'exit')).toBe(false);
    await start();
    expect(h.launches).toHaveLength(1);

    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.events).toContainEqual({ kind: 'exit', code: 0, treeSeenStopped: true }));
    await start();
    expect(h.launches).toHaveLength(2);
  });

  it('does not recover a configured PM without a team bridge', async () => {
    const h = fixture({ bridge: false });
    await h.start();
    h.toolUse();
    h.unjoinedResult();
    await expectLegacy(h, false);
    expect(h.launches).toHaveLength(1);
    expect(h.notices).not.toContain(recoveryLine);
  });

  it('leaves a result that arrives during the stop available exactly once on the recovered bridge', async () => {
    const h = fixture({ delayExit: true });
    await h.start(true, 'act');
    const dispatch = await h.launches[0].bridge!.callToolOutcome('dispatch_task',
      { agent: 'dev', instruction: 'Read the fixture.', contract: {
        version: 1, objective: 'Read the fixture.', expected_deliverable: 'Report what was observed.',
        effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
        required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required',
      } }, undefined, 'toolu_independent');
    expect(dispatch.status, dispatch.output).toBe('success');
    const handle = dispatch.output.match(/Handle: ([0-9a-f-]+)/i)![1];
    h.toolUse();
    h.unjoinedResult();
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    h.bus.send('dev', h.agentId, 'task.complete', { instruction: 'Independent result arrives during stop.' }, 'normal', handle);
    await nextTick();
    expect(h.launches).toHaveLength(1);
    h.oldTerminal.resolve();
    await h.recovered();
    const bridge = h.launches[1].bridge!;
    expect((await bridge.callToolOutcome('collect_ready_tasks', { handles: [handle] })).output).toContain('Independent result arrives during stop.');
    expect((await bridge.callToolOutcome('collect_ready_tasks', { handles: [handle] })).output).not.toContain('Independent result arrives during stop.');
    expect(h.child(1).packets).toHaveLength(1);
  });

  it('delivers a wake offered between the old exit and the new PM launch once, after recovery takes the first turn', async () => {
    const h = fixture();
    await h.start();
    let consumed = false;
    const consume = vi.fn(() => { consumed = true; return true; });
    const offered = 'Result offered between launches.';
    h.manager.on('session.stopped', () => {
      if (h.launches.length === 1) {
        h.manager.queueAsyncDelegationWake(h.agentId, { handle: 'result-in-gap', ref: 'dev', text: offered },
          () => !consumed, consume);
      }
    });
    h.toolUse();
    h.unjoinedResult();
    const packet = await h.recovered();
    expect(packet.message.content).not.toContain(offered);
    expect(consume).not.toHaveBeenCalled();
    h.child(1).receive(terminal);
    await vi.waitFor(() => expect(h.child(1).packets).toHaveLength(2));
    expect(h.child(1).packets[1].message.content).toContain(offered);
    h.child(1).receive(terminal);
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('idle'));
    expect(consume).toHaveBeenCalledOnce();
    expect(h.manager.pendingAsyncDelegationWakeCount(h.agentId)).toBe(0);
  });

  it.each([false, true])('settles the original workflow step only after the PM recovery resolves (refused=%s)', async refused => {
    const h = fixture({ delayExit: true, wrongSessionStart: refused });
    const engine = new WorkflowEngine(h.manager, h.bus);
    cleanups.push(async () => engine.dispose());
    h.manager.setWorkflowAdmissionGuard(message => engine.canDeliver(message));
    await h.manager.start(h.agentId, { pin: 'take' });
    const run = await engine.run({ id: 'pm-fixture', name: 'PM fixture', steps: [
      { id: 'check', from: 'user', to: h.agentId, action: 'Inspect the fixture.', autoTransition: true },
    ] });
    await h.recoveryPacket(0);
    h.child().init();
    await vi.waitFor(() => expect(h.snapshots.get(h.agentId)?.claudeNative?.sessionId).toBe(sessionId));
    const requestId = h.manager.currentRequestId(h.agentId);
    h.toolUse();
    h.unjoinedResult();
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    expect(run.status).toBe('running');
    h.oldTerminal.resolve();
    if (!refused) {
      await h.recovered();
      expect(h.manager.currentRequestId(h.agentId)).toBe(requestId);
      h.child(1).receive(terminal);
    }
    await vi.waitFor(() => expect(run.status).toBe(refused ? 'failed' : 'completed'));
    expect(h.bus.query({ type: 'task.assign' })).toHaveLength(1);
  });

  it.each(['unjoined', 'contradictory'] as const)('F1 does not start on window close after %s evidence with a waiting message', async kind => {
    const h = fixture({ delayExit: true });
    await h.start();
    await enforce(h, kind);
    await vi.waitFor(() => expect(h.bus.query({ type: 'system.error', from: h.agentId })).toHaveLength(1));
    h.send('Waiting message as the window closes.');
    const start = vi.spyOn(h.manager, 'start');
    h.manager.hostExiting();
    h.oldTerminal.resolve();
    await vi.waitFor(() => expect(h.manager.get(h.agentId)?.status).toBe('stopped'));
    expect(h.launches).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
    expect(h.notices).not.toContain(recoveryLine);
  });

  it('F1 does not spawn a queued ordinary PM start if the window closes during its preparation', async () => {
    const h = fixture({ holdSecondEnvironment: true });
    await h.start();
    h.send('Waiting message before the window closes during startup.');
    await nextTick();
    await enforce(h, 'contradictory');
    await vi.waitFor(() => expect(h.launches).toHaveLength(2));
    h.manager.hostExiting();
    h.secondEnvironment.resolve({});
    await nextTick();
    expect(h.launches[1].child).toBeUndefined();
  });
});
