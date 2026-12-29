import { offlineWorkspaceFixture } from '../../../__tests__/support/offlineWorkspaceFixture';
import { asProvider } from '../../../backend/__tests__/shellFixtures';
import { readFileSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ContentAssetStore } from '../../../content/ContentAssetStore';
import { MessageBus } from '../../../bus/MessageBus';
import { AgentCommandPolicy } from '../../../backend/AgentCommandPolicy';
import { CommandPolicy } from '../../../backend/CommandPolicy';
import { WorkspaceTools } from '../../../backend/WorkspaceTools';
import { TaskClaimRegistry } from '../../../backend/TaskClaimRegistry';
import type { AgentConfig } from '../../../types';
import { ENDED_ATTEMPT_REFUSAL, taskScopeForBackend, TeamTools, type TeamRosterEntry } from '../../../backend/TeamTools';
import type { AgentBackend, BackendEvent, BackendEventHandler } from '../../../backend/AgentBackend';
import { SessionManager } from '../../../session/SessionManager';
import type { FirstActionEvidence } from '../../../session/FirstActionGuard';
import { OpenAICompatBackend } from '../../../backend/OpenAICompatBackend';
import { ClaudeHeadlessBackend } from '../../../backend/ClaudeHeadlessBackend';
import { CodexBackend } from '../../../backend/CodexBackend';
import { TeamMcpBridge } from '../../../mcp/TeamMcpBridge';
import { PM_TASK_CLOSURE_TOOL } from '../../../observability/PmTaskClosure';
import { RunLedger } from '../../../observability/RunLedger';
import { connectPmLive } from '../../pmLiveView';
import type { PmLiveStrip } from '../../../session/PmLiveStrip';
import { legacyTaskContract } from '../../../backend/TaskContract';
import {
  CoordinatorRuntimePort,
  OrchestrationEvidencePort,
  OrchestrationHostAdapter,
  userTurnSources,
} from '../OrchestrationHostAdapter';

const offline = offlineWorkspaceFixture('unode-orchestration-');
afterAll(offline.dispose);

const stores: ContentAssetStore[] = [];

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.dispose()));
});

function agent(id: string, role = 'developer'): AgentConfig {
  return {
    id,
    name: id,
    role,
    provider: { providerId: 'openai' },
    model: 'test-model',
  } as AgentConfig;
}

class FakeBackend implements AgentBackend {
  pid = 1234;
  private handler?: BackendEventHandler;
  constructor(readonly agentId: string) {}
  onEvent(handler: BackendEventHandler): () => void {
    this.handler = handler;
    return () => (this.handler = undefined);
  }
  async start(): Promise<void> { /* a process the test drives by hand */ }
  sendUserTurn(): void { /* the test emits the provider's events itself */ }
  async stop(): Promise<void> { this.emit({ kind: 'exit', code: 0 }); }
  abort(): void { /* nothing to abort */ }
  isAlive(): boolean { return true; }
  emit(event: BackendEvent): void { this.handler?.(event); }
}

function runtimeFor(configs: AgentConfig[]): CoordinatorRuntimePort {
  const byId = new Map(configs.map((config) => [config.id, config]));
  const roster: TeamRosterEntry[] = configs.map((config) => ({
    id: config.id,
    name: config.name,
    role: config.role,
    status: 'idle',
    capabilities: { read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'] },
  }));
  return {
    workspace: () => ({
      root: () => offline.workspace,
      roots: () => [offline.workspace],
      isTrusted: () => true,
      fileNavigationLocation: () => 'local', additionalReadRoots: () => [],
    }),
    messageBus: () => new MessageBus(),
    teamEntries: () => roster,
    resolveTeam: (ref) => byId.has(ref) ? { id: ref } : undefined,
    configForAgent: (id) => byId.get(id),
    backendKindFor: (config) => config.backend ?? 'openai-compat',
    commandPolicyFor: () => ({}) as AgentCommandPolicy,
    verifyCommandFor: () => '',
    workingDirectoryFor: () => offline.workspace,
    requestCommandApproval: async () => ({ allow: false }),
    routeNotice: () => undefined,
    verifyCommandOutsideRoot: () => undefined,
    taskClaims: () => new TaskClaimRegistry(),
    escalateToFallback: () => ({ switched: false, reason: 'unknown-agent' }),
    cancelDelegatedWorker: () => false,
    stopTeammate: () => false,
    queueAsyncDelegationWake: () => true,
    recoveredAsyncResults: () => [],
    retainAsyncResult: () => undefined,
    consumeAsyncResult: () => undefined,
    warnUser: () => undefined,
    openRecordedFile: async () => undefined,
  };
}

const evidence: OrchestrationEvidencePort = {
  recordDispatched: () => undefined,
  recordRefused: () => undefined,
  recordEvidence: () => undefined,
  recordDisposition: () => undefined,
  recordLateReworkReply: () => undefined,
  recordCancelled: () => undefined,
  recordDeliveryPending: () => undefined,
  recordDeliveryDelivered: () => undefined,
  inspectTaskStatus: (_coordinatorId, handles) => (handles ?? []).map((handle) => ({ handle, lifecycle: 'unknown' })),
  recordEmptyOutcome: () => undefined,
  runIdForDelegation: () => undefined,
  openHumanReview: () => undefined,
  refreshAfterAsyncResult: () => undefined,
};

describe('OrchestrationHostAdapter', () => {
  it.each(['openai-compat', 'claude-headless', 'codex'] as const)(
    '%s uses the owning launch for cancellation and keeps it private from the model',
    async (kind) => {
      const coordinator = { ...agent('pm', 'pm'), workingDirectory: offline.workspace };
      const worker = { ...agent('worker'), workingDirectory: offline.workspace };
      const bus = new MessageBus();
      const ledger = new RunLedger();
      const runtime = runtimeFor([coordinator, worker]);
      runtime.messageBus = () => bus;
      const persist = vi.fn(async () => undefined);
      let team!: TeamTools;
      let backend!: OpenAICompatBackend | ClaudeHeadlessBackend | CodexBackend;
      let bridge: TeamMcpBridge | undefined;
      const neverFetch = vi.fn(async () => { throw Error('unexpected network'); });
      const workerBackend = new FakeBackend('worker');
      const stopWorker = vi.spyOn(workerBackend, 'stop');
      const sessions = new SessionManager(5, bus, {
        createBackend: (config, launchId) => {
          if (config.id === 'worker') return workerBackend;
          team = adapter.createCoordinatorTeamTools(config, { launchId });
          bridge = kind === 'openai-compat' ? undefined : new TeamMcpBridge(team);
          backend = kind === 'openai-compat' ? new OpenAICompatBackend(config, neverFetch, team)
            : kind === 'codex' ? new CodexBackend(config, undefined, { teamMcpBridge: bridge })
              : new ClaudeHeadlessBackend(config, undefined, undefined, { teamMcpBridge: bridge });
          // Keep all transport I/O offline. SessionManager attaches the actual backend and uses its host action.
          vi.spyOn(backend, 'start').mockResolvedValue();
          vi.spyOn(backend, 'stop').mockResolvedValue();
          vi.spyOn(backend, 'sendUserTurn').mockImplementation(() => undefined);
          return backend;
        },
        resolveEnv: async () => ({}),
        admitTaskExecution: () => ({ allowed: true, code: 'allowed-author-unknown', policyId: 'test', reason: 'Fixture admission' }),
        coordinatorTaskStatus: (id, keep) => ledger.inspectTaskStatusWhere(id, keep),
        coordinatorStripFacts: (id, handles) => ledger.pmStripFactsOf(id, handles),
        pmTaskClosure: (id, handle) => ledger.pmTaskClosure(id, handle),
      });
      runtime.pmTaskClosure = { ledger, persist, stop: async ({ agentId, handle, reason }) => {
        expect(ledger.pmTaskClosure('pm', handle)?.state).toBe('requested');
        expect(persist).toHaveBeenCalledTimes(1);
        return sessions.stopPmDelegation(agentId, handle, reason);
      } };
      runtime.delegationExecution = (id, handle) => sessions.delegationExecution(id, handle);
      const adapter = new OrchestrationHostAdapter(runtime, {
        ...evidence,
        recordDispatched: (event) => ledger.recordDelegationDispatched(event),
        recordCancelled: (event) => ledger.recordDelegationCancelled(event),
        inspectTaskStatus: (id, handles) => ledger.inspectTaskStatus(id, handles),
      });
      const store = new ContentAssetStore();
      stores.push(store);
      adapter.createTaskInputResolver(store);
      let strip: PmLiveStrip | undefined;
      const live = connectPmLive({
        sessionManager: sessions, runLedger: ledger, taskLedger: ledger,
        accessTable: { waitingNeedsOf: () => [], onChange: () => () => undefined },
        publish: (strips) => { strip = strips.get('pm'); },
      });
      try {
        sessions.create(coordinator);
        sessions.create(worker);
        await sessions.start('pm', { pin: 'take' });
        (backend as any).emit({ kind: 'ready' });
        await sessions.start('worker', { pin: 'take' });
        workerBackend.emit({ kind: 'ready' });
        const assignment = await team.run('dispatch_task', {
          agent: 'worker', instruction: 'The selected task',
          contract: { version: 1, objective: 'The selected task', expected_deliverable: 'A note',
            effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
            required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required' },
        });
        const handle = assignment.match(/Handle: ([^\s.]+)/)?.[1];
        expect(handle, assignment).toBeTruthy();
        await vi.waitFor(() => expect(sessions.delegationExecution('worker', handle!)).toEqual({ state: 'running' }));
        expect(ledger.pmTaskTarget('pm', handle!), JSON.stringify(bus.query({ type: 'task.admitted' }))).toBeDefined();
        const args = { handle, coordinatorId: 'pm' };
        if (backend instanceof OpenAICompatBackend) {
          expect((backend as any).turnToolSpecs().map((s: any) => s.function.name)).not.toContain(PM_TASK_CLOSURE_TOOL);
          await expect((backend as any).routeToolCall(PM_TASK_CLOSURE_TOOL, args)).resolves.toMatchObject({ ok: false });
        } else if (backend instanceof CodexBackend) {
          expect((await (backend as any).dynamicToolSpecs()).map((s: any) => s.name)).not.toContain(PM_TASK_CLOSURE_TOOL);
          Object.assign(backend, { threadId: 'thread', turnId: 'turn' });
          await expect((backend as any).dynamicToolCall({
            threadId: 'thread', turnId: 'turn', callId: 'call', tool: PM_TASK_CLOSURE_TOOL, arguments: args,
          })).resolves.toMatchObject({ success: false });
        } else {
          expect((await bridge!.listTools()).map((s) => s.name)).not.toContain(PM_TASK_CLOSURE_TOOL);
          await expect(bridge!.callToolOutcome(PM_TASK_CLOSURE_TOOL, args)).resolves.toMatchObject({ status: 'failed' });
        }
        expect(ledger.pmTaskClosure('pm', handle!)).toBeUndefined();
        expect(stopWorker).not.toHaveBeenCalled();
        const runningLine = () => strip?.lines.find((line) => line.kind === 'running');
        const actionOf = () => runningLine()?.taskControl?.action;
        await vi.waitFor(() => expect(actionOf(), JSON.stringify(strip)).toMatchObject({ label: 'Cancel' }));
        expect(runningLine()?.taskControl).toMatchObject({ label: expect.stringContaining('The selected task'), prompt: expect.any(String) });
        expect(strip?.lines.map((line) => line.kind)).toEqual(['running', 'promise']);
        const ref = actionOf()!.ref;
        expect(ref).not.toContain(handle!);
        expect(await live.act('worker', ref)).toBeUndefined();
        const results = await Promise.all([live.act('pm', ref), live.act('pm', ref)]);
        expect(results[0]).toMatchObject({ state: 'confirmed', stop: 'stopped', followUpClosed: true });
        expect(results[0]?.actionId).toBe(results[1]?.actionId);
        expect(stopWorker).toHaveBeenCalledTimes(1);
        expect(new RunLedger(ledger.snapshot()).pmTaskClosure('pm', handle!)).toMatchObject({ state: 'confirmed' });
        expect(backend.sendUserTurn).not.toHaveBeenCalled();
        expect(neverFetch).not.toHaveBeenCalled();

        if (kind === 'openai-compat') {
          for (const handle of ['result-one', 'result-two']) {
            ledger.recordPmPendingTask({ coordinatorId: 'pm', handle, agentId: 'worker', stage: 'queued',
              instruction: handle, contract: legacyTaskContract(handle, 'pm') });
            ledger.beginResultRework('pm', handle);
          }
          const resultAction = (handle: string) => strip?.taskItems?.find((item) => item.label.includes(handle))?.action;
          await vi.waitFor(() => expect(resultAction('result-two'), JSON.stringify(strip)).toBeDefined());
          const initialSecondRef = resultAction('result-two')!.ref;
          const activeRef = resultAction('result-one')!.ref;
          // The displayed attempt settles before the click. A result-bound reference for its peer goes stale on rework.
          ledger.recordResultSettlement(ledger.resultIdentity('pm', 'result-one')!, 'ready');
          ledger.recordResultSettlement(ledger.resultIdentity('pm', 'result-two')!, 'ready');
          await vi.waitFor(() => {
            expect(resultAction('result-two')?.ref).toEqual(expect.any(String));
            expect(resultAction('result-two')?.ref).not.toBe(initialSecondRef);
          });
          const seenResultRef = resultAction('result-two')!.ref;
          ledger.beginResultRework('pm', 'result-two');
          ledger.recordResultSettlement(ledger.resultIdentity('pm', 'result-two')!, 'ready');
          const closeOwner = vi.spyOn(backend, 'closePmTask');
          expect(await live.act('pm', seenResultRef)).toBeUndefined();
          expect(closeOwner).not.toHaveBeenCalled();
          expect(ledger.pmTaskClosure('pm', 'result-two')).toBeUndefined();

          // Force the grouped admission boundary to wait while result-one is closed by the previously rendered action.
          const prepared = vi.fn();
          let release!: () => void;
          const wait = new Promise<void>((resolve) => { release = resolve; });
          const prepare = async () => { prepared(); await wait; };
          const consumeFirst = vi.fn(() => true);
          const consumeSecond = vi.fn(() => true);
          sessions.queueAsyncDelegationWake('pm', { handle: 'result-one', ref: 'worker', text: 'First output' },
            () => true, consumeFirst, prepare);
          sessions.queueAsyncDelegationWake('pm', { handle: 'result-two', ref: 'worker', text: 'Second output' },
            () => true, consumeSecond, prepare);
          await vi.waitFor(() => expect(prepared).toHaveBeenCalledTimes(2));
          try {
            expect(await live.act('pm', activeRef)).toMatchObject({ state: 'confirmed', stop: 'settled' });
          } finally {
            release();
          }
          await vi.waitFor(() => expect(backend.sendUserTurn).toHaveBeenCalledOnce());
          expect(consumeSecond).not.toHaveBeenCalled();
          const input = vi.mocked(backend.sendUserTurn).mock.calls[0][1]!;
          (backend as any).emit({ kind: 'turn_input_delivered', input, userAttachments: [] });
          await vi.waitFor(() => expect(consumeSecond).toHaveBeenCalledTimes(1));
          expect(consumeFirst).not.toHaveBeenCalled();
          const wakes = bus.query({ type: 'ask.question' }).filter((message) => message.from === 'unode');
          expect(wakes).toHaveLength(1);
          expect(wakes[0].payload.instruction).toContain('Second output');
          expect(wakes[0].payload.instruction).not.toContain('First output');
          expect(ledger.inspectTaskStatus('pm', ['result-one'])[0].recordedState).toBe('settled');
        }
      } finally {
        live.dispose();
        sessions.dispose();
        bus.dispose();
      }
    },
  );

  it('offers recovered results to the normal wake lane, rechecking revision eligibility at the actual handoff', () => {
    const runtime = runtimeFor([agent('pm', 'pm')]);
    const result = { handle: 'recovered', ref: 'dev', text: 'persisted answer', resultRevision: 2 };
    runtime.recoveredAsyncResults = () => [result];
    runtime.queueAsyncDelegationWake = vi.fn(() => true);
    let eligible = true; runtime.resultEligible = vi.fn(() => eligible); runtime.resultDelivered = vi.fn();
    const delivered = vi.fn(); const adapter = new OrchestrationHostAdapter(runtime, { ...evidence, recordDeliveryDelivered: delivered });
    adapter.offerRecoveredResults('pm');
    const [, queued, ready, consume] = vi.mocked(runtime.queueAsyncDelegationWake).mock.calls[0];
    expect(queued).toEqual(result); expect(ready()).toBe(true);
    eligible = false; expect(consume()).toBe(false); expect(delivered).not.toHaveBeenCalled();
    eligible = true; expect(consume()).toBe(true);
    expect(runtime.resultDelivered).toHaveBeenCalledWith('pm', 'recovered', 'auto-wake', 2);
    expect(delivered).toHaveBeenCalledWith('recovered', 'auto-wake');
    vi.mocked(runtime.queueAsyncDelegationWake).mockClear();
    adapter.offerRecoveredResults('pm', []); expect(runtime.queueAsyncDelegationWake).not.toHaveBeenCalled();
  });

  it('run_checks asks the live host for the calling coordinator, never the selected worker', async () => {
    const coordinator = agent('pm', 'pm');
    const runtime = runtimeFor([coordinator, agent('worker')]);
    runtime.runVerification = vi.fn(async () => ({ kind: 'not-run', reason: 'disabled', detail: 'Team disabled checks.', source: 'team-document' }));
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const store = new ContentAssetStore(); stores.push(store); adapter.createTaskInputResolver(store);
    const output = await adapter.createCoordinatorTeamTools(coordinator, { launchId: 'launch-A' }).run('run_checks', {});
    expect(runtime.runVerification).toHaveBeenCalledWith(coordinator, 'launch-A');
    expect(output).toContain('not run (disabled)');
  });
  it('constructs and drives the coordinator surface through test ports without extension activation', async () => {
    const coordinator = agent('pm', 'pm');
    const worker = agent('worker');
    const adapter = new OrchestrationHostAdapter(runtimeFor([coordinator, worker]), evidence);
    const store = new ContentAssetStore();
    stores.push(store);
    adapter.createTaskInputResolver(store);

    const result = await adapter.createCoordinatorTeamTools(coordinator, 'host').run('list_agents', {});

    expect(result).toContain('worker');
    expect(result).not.toContain('vscode');
  });

  // v0.9.99 P4: the PM status reads the outcome of the coordinator's own close_assignment.
  it('tells the host the outcome of each recorded close_assignment', async () => {
    const coordinator = agent('pm', 'pm');
    const runtime = runtimeFor([coordinator, agent('worker')]);
    const closes: string[] = [];
    runtime.assignmentClosed = (coordinatorId, outcome) => { closes.push(`${coordinatorId}:${outcome}`); };
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const store = new ContentAssetStore();
    stores.push(store);
    adapter.createTaskInputResolver(store);
    const tools = adapter.createCoordinatorTeamTools(coordinator, 'host');
    await tools.runOutcome('close_assignment', { outcome: 'complete', summary: 'Delivered.' });
    await tools.runOutcome('close_assignment', { outcome: 'partial', summary: 'Half.', incomplete: [{ item: 'B', reason: 'blocked by access' }] });
    await tools.runOutcome('close_assignment', { outcome: 'bogus', summary: 'x' });
    expect(closes).toEqual(['pm:complete', 'pm:partial']);
  });

  // v0.9.97 L0: a handle's execution is the host's to report, bound to the handle; the team view carries it unchanged.
  it('gives the team tools the host\'s per-handle execution view, and none when the host has none', () => {
    const runtime = runtimeFor([agent('pm', 'pm'), agent('worker')]);
    expect(new OrchestrationHostAdapter(runtime, evidence).makeTeamView().execution).toBeUndefined();
    const asked: string[] = [];
    runtime.delegationExecution = (agentId, handle) => {
      asked.push(`${agentId}:${handle}`);
      return { state: 'stop-unconfirmed', detail: 'process 7 was still running' };
    };
    const view = new OrchestrationHostAdapter(runtime, evidence).makeTeamView();
    expect(view.execution!('worker', 'h-old')).toEqual({ state: 'stop-unconfirmed', detail: 'process 7 was still running' });
    expect(asked).toEqual(['worker:h-old']);
  });

  it('builds the coordinator\'s candidate snapshot from the roster as it is, and asks the first-action gate with the launch the tools serve', async () => {
    const coordinator = agent('pm', 'pm');
    const worker = agent('worker');
    const members = [coordinator, worker];
    const runtime = runtimeFor(members);
    const gate: string[] = [];
    let open = true;
    runtime.firstActionCallArrived = (coordinatorId, launchId, tool) => {
      gate.push(`arrived:${coordinatorId}:${launchId}:${tool}`);
      return open;
    };
    runtime.firstActionCallAnswered = (coordinatorId, launchId, tool, accepted) => {
      gate.push(`answered:${coordinatorId}:${launchId}:${tool}:${accepted}`);
    };
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const store = new ContentAssetStore();
    stores.push(store);
    adapter.createTaskInputResolver(store);

    expect(adapter.candidateSnapshot(coordinator)).toMatch(/^\[Team candidates for this request, supplied by UnodeAi\]\n[\s\S]*\n- worker — /);
    // Built when asked: a teammate added since is in the next one.
    const roster = runtime.teamEntries();
    runtime.teamEntries = () => [...roster, { id: 'second', name: 'second', role: 'developer', status: 'idle' }];
    expect(adapter.candidateSnapshot(coordinator)).toMatch(/\n- worker — [^\n]*\n- second — /);

    // Two sets of tools for the same coordinator, as two starts of its backend build them. Each names its own launch.
    const tools = adapter.createCoordinatorTeamTools(coordinator, { launchId: 'launch-1' });
    const later = adapter.createCoordinatorTeamTools(coordinator, { launchId: 'launch-2' });
    await expect(tools.runOutcome('close_assignment', { outcome: 'complete', summary: 'Delivered.' }))
      .resolves.toMatchObject({ status: 'success' });
    await expect(later.runOutcome('close_assignment', { outcome: 'complete', summary: 'Delivered again.' }))
      .resolves.toMatchObject({ status: 'success' });
    open = false;
    await expect(tools.runOutcome('close_assignment', { outcome: 'complete', summary: 'Late.' }))
      .resolves.toMatchObject({ status: 'refused', reason: 'safety-limit' });
    expect(gate).toEqual([
      'arrived:pm:launch-1:close_assignment', 'answered:pm:launch-1:close_assignment:true',
      'arrived:pm:launch-2:close_assignment', 'answered:pm:launch-2:close_assignment:true',
      'arrived:pm:launch-1:close_assignment',
    ]);

    // Tools the host builds for an action of its own are no provider's attempt: the gate is not asked.
    gate.length = 0;
    await expect(adapter.createCoordinatorTeamTools(coordinator, 'host')
      .runOutcome('close_assignment', { outcome: 'complete', summary: 'Host.' }))
      .resolves.toMatchObject({ status: 'success' });
    expect(gate).toEqual([]);
  });

  it('keeps quiet turns running, but refuses old launch calls after the user stops and retries', async () => {
    vi.useFakeTimers();
    let manager: SessionManager | undefined;
    try {
      const coordinator = { ...agent('pm', 'pm'), systemPrompt: '', skill: '', autoApprove: true, allowedTools: [] } as AgentConfig;
      const worker = { ...agent('worker'), systemPrompt: '', skill: '', autoApprove: true, allowedTools: [] } as AgentConfig;
      const bus = new MessageBus();
      const runtime = runtimeFor([coordinator, worker]);
      runtime.messageBus = () => bus;
      const dispatched: string[] = [];
      const adapter = new OrchestrationHostAdapter(runtime, {
        ...evidence,
        recordDispatched: (event) => { dispatched.push(event.handle); },
      });
      const store = new ContentAssetStore();
      stores.push(store);
      adapter.createTaskInputResolver(store);

      // Each start of the coordinator's backend gets team tools that name that launch, as the extension builds them.
      const backends: FakeBackend[] = [];
      const toolsOfLaunch: TeamTools[] = [];
      const sessions = new SessionManager(5, bus, {
        createBackend: (config, launchId) => {
          const backend = new FakeBackend(config.id);
          if (config.id === 'pm') {
            backends.push(backend);
            toolsOfLaunch.push(adapter.createCoordinatorTeamTools(config, { launchId }));
          }
          return backend;
        },
        resolveEnv: async () => ({}),
      });
      manager = sessions;
      runtime.firstActionCallArrived = (id, launchId) => sessions.firstActionCallArrived(id, launchId);
      runtime.firstActionCallAnswered = (id, launchId, tool, accepted) =>
        sessions.firstActionCallAnswered(id, launchId, tool, accepted);
      const firstActions: Array<{ turnId: string; evidence: FirstActionEvidence }> = [];
      sessions.on('session.firstAction', (event) => firstActions.push(event.data));
      for (const config of [coordinator, worker]) sessions.create(config);
      await sessions.start('pm', { pin: 'take' });
      backends[0].emit({ kind: 'ready' });

      // Silence produces progress, never a stop. Only the person ends attempt A.
      bus.send('user', 'pm', 'ask.question', { instruction: 'ship the change', mode: 'act' });
      backends[0].emit({ kind: 'model_request' });
      vi.advanceTimersByTime(60_000);
      expect(sessions.get('pm')?.status).toBe('running');
      expect(sessions.getTurnPhase('pm')?.progressSummary).toContain('This task is still running.');
      sessions.interrupt('pm');
      expect(sessions.get('pm')?.status).toBe('stopped');

      // The person retries. Turn B is armed on a new launch while A's process is still closing.
      await sessions.start('pm', { pin: 'take' });
      backends[1].emit({ kind: 'ready' });
      const retry = bus.send('user', 'pm', 'ask.question', { instruction: 'ship the change', mode: 'act' });
      backends[1].emit({ kind: 'model_request' });
      expect(toolsOfLaunch).toHaveLength(2);
      vi.advanceTimersByTime(10_000);

      // A's dispatch and A's close arrive now, through the tools of A's launch. Both are refused and run nothing.
      const refusal = { source: 'host', status: 'refused', reason: 'safety-limit', output: ENDED_ATTEMPT_REFUSAL };
      await expect(toolsOfLaunch[0].runOutcome('dispatch_task', { agent: 'worker', instruction: 'Take it.' }))
        .resolves.toMatchObject(refusal);
      await expect(toolsOfLaunch[0].runOutcome('close_assignment', { outcome: 'complete', summary: 'Late.' }))
        .resolves.toMatchObject(refusal);
      expect(bus.query({ type: 'task.assign' })).toHaveLength(0);
      expect(dispatched).toEqual([]);
      expect(firstActions).toEqual([]);

      // B keeps running through a long quiet period; stale A calls neither satisfy nor stop it.
      vi.advanceTimersByTime(600_000);
      expect(sessions.get('pm')?.status).toBe('running');
      // B's own close, through the tools of B's launch, is let in and is B's first action.
      await expect(toolsOfLaunch[1].runOutcome('close_assignment', { outcome: 'complete', summary: 'Delivered.' }))
        .resolves.toMatchObject({ status: 'success' });
      expect(firstActions.map((entry) => [entry.turnId, entry.evidence.source, entry.evidence.kind])).toEqual([
        [retry.id, 'provider', 'assignment-closed'],
      ]);
      vi.advanceTimersByTime(600_000);
      expect(sessions.get('pm')?.status).toBe('running');
    } finally {
      manager?.dispose();
      vi.useRealTimers();
    }
  });

  it('routes a late rework reply through the existing async-result wake', async () => {
    const coordinator = agent('pm', 'pm');
    const worker = agent('worker');
    const bus = new MessageBus();
    const runtime = runtimeFor([coordinator, worker]);
    runtime.messageBus = () => bus;
    const wakes: Array<{ handle: string; ref: string; text: string; isReady: () => boolean; consume: () => boolean }> = [];
    runtime.queueAsyncDelegationWake = (_coordinatorId, result, isReady, consume) => {
      wakes.push({ ...result, isReady, consume });
      return true;
    };
    const published: string[] = [];
    runtime.publishCoordinatorNotice = (_id, text) => published.push(text);
    const lateReplies: Array<{ handle: string; agentId: string }> = [];
    const adapterEvidence: OrchestrationEvidencePort = {
      ...evidence,
      recordLateReworkReply: (event) => {
        lateReplies.push(event);
        return `UnodeAi: ${event.agentId} replied to the PM's rework request. Ask the PM to review it.`;
      },
    };
    const adapter = new OrchestrationHostAdapter(runtime, adapterEvidence);
    const store = new ContentAssetStore();
    stores.push(store);
    adapter.createTaskInputResolver(store);
    const tools = adapter.createCoordinatorTeamTools(coordinator, { launchId: 'launch-1' });
    bus.onType('task.assign', (message) => {
      bus.send('worker', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', message.correlationId);
      bus.send('worker', 'pm', 'task.complete', { instruction: 'Initial result.' }, 'normal', message.correlationId);
    });

    const result = await tools.run('assign_task', { agent: 'worker', instruction: 'Draft the release note.' });
    const handle = /Handle: ([^\s.]+)/.exec(result)?.[1]!;
    await tools.run('record_task_disposition', {
      handle, disposition: 'needs-rework', reason: 'Explain the upgrade path.',
    });
    bus.send('worker', 'pm', 'task.complete', { instruction: 'Reworked result.' }, 'normal', handle);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ handle, ref: 'worker', reason: 'rework-reply' });
    expect(wakes[0].text).toContain('Reworked result.');
    expect(wakes[0].isReady()).toBe(true);
    expect(wakes[0].consume()).toBe(true);
    expect(lateReplies).toEqual([]);
    expect(published).toEqual([]);
  });

  // v0.9.99 (B14): a rework held at the automatic cap reaches the host by the worker's name, with a Continue that
  // sends the held request through these exact tools.
  it('tells the host about a rework held at the cap, and its Continue sends the held request', async () => {
    const coordinator = agent('pm', 'pm');
    const worker = { ...agent('worker'), name: 'Frontend Engineer' };
    const bus = new MessageBus();
    const runtime = runtimeFor([coordinator, worker]);
    runtime.messageBus = () => bus;
    runtime.queueAsyncDelegationWake = () => true;
    const holds: Array<{ coordinatorId: string; agentName: string; rounds: number; continueRework: () => string }> = [];
    runtime.reworkHeld = (coordinatorId, held, continueRework) => { holds.push({ coordinatorId, ...held, continueRework }); };
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const store = new ContentAssetStore();
    stores.push(store);
    adapter.createTaskInputResolver(store);
    const tools = adapter.createCoordinatorTeamTools(coordinator, { launchId: 'launch-1' });
    bus.onType('task.assign', (message) => {
      bus.send('worker', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', message.correlationId);
      bus.send('worker', 'pm', 'task.complete', { instruction: 'Initial result.' }, 'normal', message.correlationId);
    });
    const sent: string[] = [];
    bus.onType('agent.message', (message) => {
      if (message.from === 'pm' && message.to === 'worker') sent.push(String(message.payload.instruction));
    });

    const result = await tools.run('assign_task', { agent: 'worker', instruction: 'Draft the release note.' });
    const handle = /Handle: ([^\s.]+)/.exec(result)?.[1]!;
    for (let round = 1; round <= 3; round += 1) {
      await tools.run('record_task_disposition', { handle, disposition: 'needs-rework', reason: `Fix gap ${round}.` });
      bus.send('worker', 'pm', 'task.complete', { instruction: 'Reworked result.' }, 'normal', handle);
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      await new Promise<void>((resolve) => queueMicrotask(resolve));
    }

    expect(sent).toHaveLength(2);
    expect(holds.map(({ coordinatorId, agentName, rounds }) => ({ coordinatorId, agentName, rounds })))
      .toEqual([{ coordinatorId: 'pm', agentName: 'Frontend Engineer', rounds: 3 }]);
    expect(holds[0].continueRework()).toBe('sent');
    expect(sent).toHaveLength(3);
    expect(sent[2]).toContain('Reason: Fix gap 3.');
    expect(holds[0].continueRework()).toBe('decided');
  });

  it('does not resolve a workspace target while the host is activating without a folder', async () => {
    const coordinator = agent('pm', 'pm');
    const runtime = runtimeFor([coordinator]);
    runtime.workspace = () => ({
      root: () => { throw new Error('no workspace folder'); },
      roots: () => [],
      isTrusted: () => true,
      fileNavigationLocation: () => 'local', additionalReadRoots: () => [],
    });
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const store = new ContentAssetStore();
    stores.push(store);

    const resolver = adapter.createTaskInputResolver(store);

    await expect(resolver.beginAttempt({
      contractId: 'no-workspace',
      version: 1,
      proposedBy: 'pm',
      compiledAt: new Date().toISOString(),
      objective: 'do not write outside a workspace',
      expectedDeliverable: 'a refusal',
      effects: { readFiles: [], expectedFileEffect: 'none' },
      inputs: [],
      constraints: [],
      dependencies: [],
      requiredCapabilities: { version: 1, capabilities: [] },
      executionStrategy: 'delegate-preferred',
    }, {
      agentId: 'worker',
      authorizedContentAssetIds: [],
      liveContentAssetIds: [],
      readyArtifacts: [],
    }, 'pm')).resolves.toEqual({
      error: 'task-scope: no workspace folder is bound; the assignment was not started',
    });
  });

  it.each(['claude', 'codex', 'openai-compat'] as const)('keeps route %s scope description consistent with host admission', async (backend) => {
    const member = { ...agent('member'), backend };
    const runtime = runtimeFor([member]);
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const entry = runtime.teamEntries()[0];
    entry.capabilities!.taskScope = taskScopeForBackend(backend);
    const bus = new MessageBus();
    const tools = new TeamTools('pm', { list: () => [entry], resolve: () => ({ id: member.id }) }, bus);
    const dispatch = tools.specs().find((s) => s.function.name === 'dispatch_task')!.function;
    const admitted = adapter.resolveTaskWorkspaceAccess(member, {
      folderAccess: [{ path: offline.workspace, permission: 'read' }],
    }, undefined);
    const supports = backend === 'openai-compat';
    expect(!!admitted.access).toBe(supports);
    expect(dispatch.description.includes('Current members without per-turn scope: ["member"].')).toBe(!supports);
    expect(await tools.run('list_agents', {})).toContain(supports ? 'CAN be enforced' : 'CANNOT be enforced');
    if (supports) expect(admitted.reason).toBeUndefined();
    else {
      expect(admitted.reason).toContain('Assignment not started: member uses a native CLI backend');
      expect(admitted.reason).toContain('remove only contract.effects.write_scope');
      expect(admitted.reason).toContain('If required, select a member with task scope: per-turn');
      expect(admitted.reason).toContain('Existing permissions and Folder Access still apply');
    }
    bus.dispose();
  });

  it.each(['claude', 'codex'] as const)('dispatches %s using unchanged read-only Folder Access, without asking for a scope grant', async backend => {
    const member = { ...agent('member'), backend, folderAccess: [{ path: offline.workspace, permission: 'read' as const }] };
    const before = structuredClone(member);
    const runtime = runtimeFor([member]);
    runtime.teamEntries()[0].capabilities!.taskScope = taskScopeForBackend(backend);
    const originalWorkspace = runtime.workspace;
    runtime.workspace = () => ({ ...originalWorkspace(), isTrusted: () => false });
    runtime.offerPathAccess = vi.fn();
    const refused = vi.fn();
    const dispatched = vi.fn();
    const adapter = new OrchestrationHostAdapter(runtime, evidence);
    const store = new ContentAssetStore();
    stores.push(store);
    const bus = new MessageBus();
    const assigned = vi.fn();
    bus.onType('task.assign', assigned);
    const tools = new TeamTools('pm', adapter.makeTeamView(), bus, {
      cwd: offline.workspace, taskInputResolver: adapter.createTaskInputResolver(store), onDelegationRefused: refused, onDelegationDispatched: dispatched,
    });
    const scope = { folderAccess: [{ path: offline.workspace, permission: 'readwrite' as const }] };
    // The direct enforcement API still cannot apply the boundary, even before sending the contract.
    expect(adapter.resolveTaskWorkspaceAccess(member, scope, undefined).access).toBeUndefined();
    const result = await tools.runOutcome('dispatch_task', { agent: 'member', instruction: 'Inspect and report.', contract: {
      version: 1, objective: 'Inspect and report.', expected_deliverable: 'Report',
      effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: '.', permission: 'read' }] } },
      inputs: [], constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required',
    } });
    expect(result).toMatchObject({ status: 'success', output: expect.stringContaining('requested task scope not enforced') });
    expect(assigned).toHaveBeenCalledTimes(1);
    expect(assigned.mock.calls[0][0].payload.taskScope).toBeUndefined();
    expect(assigned.mock.calls[0][0].payload.taskAttempt.baselineWorkspaceAuthority).toBe('independent-agent-authority');
    expect(member).toEqual(before);
    expect(runtime.offerPathAccess).not.toHaveBeenCalled();
    expect(dispatched).toHaveBeenCalledTimes(1);
    expect(refused).not.toHaveBeenCalled();
    const outside = path.join(offline.outside, 'unode-fixed-scope-fixture-source.txt');
    const denied = await tools.run('dispatch_task', { agent: 'member', instruction: 'Inspect the required source.', contract: {
      version: 1, objective: 'Inspect the required source.', expected_deliverable: 'Report',
      effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: outside, permission: 'read' }] } },
      inputs: [{ input_id: 'source', kind: 'workspacePath', path: outside, purpose: 'Required source', required: true,
        freshness: 'current', provenance: { kind: 'workspace', source_refs: [] } }],
      constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required',
    } });
    expect(denied).toMatch(/no-executor.*explicit-limit.*Folder Access/is);
    expect(assigned).toHaveBeenCalledTimes(1);
    expect(runtime.offerPathAccess).not.toHaveBeenCalled();
    expect(member).toEqual(before);
    tools.cancelPending('fixture cleanup');
    bus.dispose();
  });

  describe('a task scope that names a file', () => {
    async function scopedWorkspace(trusted = true): Promise<{
      root: string; notes: string; adapter: OrchestrationHostAdapter; coordinator: AgentConfig; worker: AgentConfig;
      runtime: CoordinatorRuntimePort;
    }> {
      const root = await fs.realpath(await fs.mkdtemp(path.join(offline.outside, 'unode-host-file-scope-')));
      await fs.mkdir(path.join(root, 'docs'));
      const notes = path.join(root, 'docs', 'notes.md');
      await fs.writeFile(notes, 'first line\n', 'utf8');
      await fs.writeFile(path.join(root, 'docs', 'sibling.md'), 'SIBLING\n', 'utf8');
      const coordinator = agent('pm', 'pm');
      const worker = agent('worker');
      const runtime = runtimeFor([coordinator, worker]);
      runtime.workspace = () => ({
        root: () => root,
        roots: () => [root],
        isTrusted: () => trusted,
        fileNavigationLocation: () => 'local', additionalReadRoots: () => [],
      });
      return { root, notes, adapter: new OrchestrationHostAdapter(runtime, evidence), coordinator, worker, runtime };
    }

    it('admits it as that exact file with no command directory, for a worker and for the coordinator itself', async () => {
      const { root, notes, adapter, coordinator, worker } = await scopedWorkspace();
      const scope = { folderAccess: [{ path: 'docs/notes.md', permission: 'readwrite' as const }] };
      try {
        const grant = {
          kind: 'file', permission: 'readwrite',
          lexicalPath: path.resolve(notes), realPath: path.resolve(notes), realParent: path.resolve(root, 'docs'),
        };
        for (const config of [worker, coordinator]) {
          const admitted = adapter.resolveTaskWorkspaceAccess(config, scope);
          expect(admitted.reason, config.id).toBeUndefined();
          expect(admitted.access, config.id).toEqual({
            pathBase: path.resolve(root), readRoots: [], writeRoots: [], readFiles: [grant], writeFiles: [grant],
          });
          expect(admitted.access).not.toHaveProperty('commandCwd');
          // The same admission is what a dispatch is preflighted with, for a teammate and for the coordinator's own work.
          expect(adapter.makeTeamView().preflightTaskScope!(config.id, scope)).toBeUndefined();
        }

        // What was admitted is what the worker's tools enforce.
        let executed = 0;
        const tools = new WorkspaceTools(
          root, new Set(['read', 'write', 'execute']), 'worker', undefined, new CommandPolicy('all'),
          undefined, undefined, undefined, undefined, asProvider(async () => { executed += 1; return { code: 0, output: 'ran' }; }),
        );
        tools.setTurnWorkspaceAccess(adapter.resolveTaskWorkspaceAccess(worker, scope).access);
        expect(await tools.runText('read_file', { path: 'docs/notes.md' })).toBe('first line\n');
        expect(await tools.run('write_file', { path: 'docs/notes.md', content: 'written\n' })).toMatchObject({ status: 'success' });
        expect(await fs.readFile(notes, 'utf8')).toBe('written\n');
        expect(await tools.run('write_file', { path: 'docs/sibling.md', content: 'no' })).toMatchObject({ status: 'refused', reason: 'task-scope' });
        // v0.9.100 (the Owner): a scope narrows the file tools; a command runs in the agent's own folder.
        expect(await tools.run('run_command', { command: 'echo hi' })).toMatchObject({ status: 'success' });
        expect(executed).toBe(1);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('dispatches an outside scope it cannot reach yet and offers the grant for it, and offers nothing once the grant admits it', async () => {
      // Field, 4c06a304 T2: the refusal said to choose Grant access and nothing on screen offered it for this folder.
      // v0.9.101 (H1, the Owner 2026-11-07): the task is no longer refused for a grant it lacks. It is dispatched with
      // the folder still needed, the grant is offered, and the coordinator is told the teammate can use it once granted.
      const { root, adapter, coordinator, runtime } = await scopedWorkspace();
      const outside = await fs.realpath(await fs.mkdtemp(path.join(offline.outside, 'unode-host-outside-')));
      const roster = runtime.teamEntries();
      runtime.teamEntries = () => roster.map((entry) => ({
        ...entry,
        capabilities: { ...entry.capabilities!, verificationSensors: [], taskScope: 'per-turn' as const },
      }));
      runtime.effectiveExecutionIdentity = () => undefined;
      const bus = new MessageBus();
      runtime.messageBus = () => bus;
      const offers: Array<[string, string]> = [];
      runtime.offerPathAccess = (agentId, target) => { offers.push([agentId, target]); };
      const store = new ContentAssetStore();
      stores.push(store);
      adapter.createTaskInputResolver(store);
      const team = adapter.createCoordinatorTeamTools(coordinator, 'host');
      const contract = {
        version: 1,
        objective: 'Write the summary.',
        expected_deliverable: 'The summary file.',
        effects: {
          read_files: [],
          write_scope: { folder_access: [{ path: outside, permission: 'readwrite' }] },
          expected_file_effect: 'modify',
        },
        inputs: [],
        constraints: [],
        dependencies: [],
        required_capabilities: { version: 1, capabilities: ['write'] },
        execution_strategy: 'delegate-required',
      };
      try {
        const scopes: Array<[string, string]> = [];
        runtime.noteAdmittedTaskScope = (handle, scope) => { scopes.push([handle, scope]); };
        bus.onType('task.assign', (message) => { bus.send('worker', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', message.correlationId); });
        const waiting = await team.run('dispatch_task', { agent: 'worker', instruction: 'Write the summary.', contract });
        expect(waiting).toContain('Dispatched contract');
        expect(waiting).not.toContain('no-executor');
        expect(waiting).toContain(`Not granted yet for this task: ${outside}.`);
        expect(waiting).toContain('as soon as it is granted while the task runs');
        expect(offers).toEqual([['pm', outside]]);
        // Activity names what was admitted: nothing outside yet, since the folder is only needed, not held.
        expect(scopes.map(([, scope]) => scope).join(' | ')).not.toContain(outside);

        // Once the grant exists the task's need is met: nothing is left out and nothing is offered again.
        offers.length = 0;
        const grant = { id: 'g', permission: 'readwrite', lifetime: 'session', current: () => true,
          target: { kind: 'directory', permission: 'readwrite', lexicalPath: outside, realPath: outside, realParent: path.dirname(outside) } };
        runtime.pathGrantsFor = () => [grant as never];
        const view = adapter.makeTeamView();
        const compiledScope = { folderAccess: [{ path: outside, permission: 'readwrite' as const }] };
        expect(view.taskScopeShortfall!('worker', compiledScope, 'pm')).toEqual([]);
        view.offerTaskScopeAccess!('worker', compiledScope, 'pm');
        expect(offers).toEqual([]);
        expect(adapter.resolveTaskWorkspaceAccess(runtime.configForAgent!('worker')!, compiledScope, 'r').access)
          .toMatchObject({ writeRoots: [outside] });

        // A real dispatch with the grant already held: what Activity is given is what was admitted, by physical path.
        // A fresh host, since this one's first task still holds the folder's file claim and a second would queue.
        const second = await scopedWorkspace();
        try {
          const secondRoster = second.runtime.teamEntries();
          second.runtime.teamEntries = () => secondRoster.map((entry) => ({
            ...entry,
            capabilities: { ...entry.capabilities!, verificationSensors: [], taskScope: 'per-turn' as const },
          }));
          second.runtime.effectiveExecutionIdentity = () => undefined;
          const secondBus = new MessageBus();
          second.runtime.messageBus = () => secondBus;
          const secondOffers: Array<[string, string]> = [];
          second.runtime.offerPathAccess = (agentId, target) => { secondOffers.push([agentId, target]); };
          second.runtime.pathGrantsFor = () => [grant as never];
          const secondStore = new ContentAssetStore();
          stores.push(secondStore);
          second.adapter.createTaskInputResolver(secondStore);
          const admittedScopes: Array<[string, string]> = [];
          second.runtime.noteAdmittedTaskScope = (handle, scope) => { admittedScopes.push([handle, scope]); };
          secondBus.onType('task.assign', (message) => { secondBus.send('worker', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', message.correlationId); });
          const admitted = await second.adapter.createCoordinatorTeamTools(second.coordinator, 'host')
            .run('dispatch_task', { agent: 'worker', instruction: 'Write the summary.', contract });
          expect(admitted).toContain('Dispatched contract');
          expect(admitted).not.toContain('Not granted yet');
          expect(secondOffers).toEqual([]);
          expect(admittedScopes).toEqual([[expect.any(String), `read/write ${outside}`]]);
        } finally {
          await fs.rm(second.root, { recursive: true, force: true });
        }
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(outside, { recursive: true, force: true });
      }
    });

    it('admits a narrowed outside scope by name: the coordinator is told what was left out, and each part is offered', async () => {
      // Field, 7fc21c4b T2: the summary's folder could be read but not written, the agreement not read at all. The
      // dispatch was admitted with no word of either, and the coordinator told the user the teammate had both.
      const { root, adapter, coordinator, runtime } = await scopedWorkspace();
      const out = await fs.realpath(await fs.mkdtemp(path.join(offline.outside, 'unode-host-narrowed-out-')));
      const source = await fs.realpath(await fs.mkdtemp(path.join(offline.outside, 'unode-host-narrowed-src-')));
      const agreement = path.join(source, 'agreement.docx');
      await fs.writeFile(agreement, 'agreement', 'utf8');
      const roster = runtime.teamEntries();
      runtime.teamEntries = () => roster.map((entry) => ({
        ...entry,
        capabilities: { ...entry.capabilities!, verificationSensors: [], taskScope: 'per-turn' as const },
      }));
      runtime.effectiveExecutionIdentity = () => undefined;
      const bus = new MessageBus();
      runtime.messageBus = () => bus;
      const offers: Array<[string, string]> = [];
      runtime.offerPathAccess = (agentId, target) => { offers.push([agentId, target]); };
      // The folder can be read already, as through a read root beside the workspace; nothing else outside can.
      const readGrant = { id: 'g', permission: 'read', lifetime: 'session', current: () => true,
        target: { kind: 'directory', permission: 'read', lexicalPath: out, realPath: out, realParent: path.dirname(out) } };
      runtime.pathGrantsFor = () => [readGrant as never];
      const notices: string[] = [];
      runtime.noteAdmittedTaskScope = (_handle, scope) => { notices.push(scope); };
      const store = new ContentAssetStore();
      stores.push(store);
      adapter.createTaskInputResolver(store);
      const team = adapter.createCoordinatorTeamTools(coordinator, 'host');
      bus.onType('task.assign', (message) => { bus.send('worker', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', message.correlationId); });
      const contract = {
        version: 1, objective: 'Summarise the agreement.', expected_deliverable: 'The summary file.',
        effects: { read_files: [agreement], write_scope: { folder_access: [{ path: out, permission: 'readwrite' }] }, expected_file_effect: 'create' },
        inputs: [], constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read', 'write'] },
        execution_strategy: 'delegate-required',
      };
      try {
        const dispatched = await team.run('dispatch_task', { agent: 'worker', instruction: 'Summarise the agreement.', contract });
        expect(dispatched).toContain('Dispatched contract');
        expect(dispatched).toContain(`Not granted yet for this task: ${out}, ${agreement}.`);
        expect(dispatched).toContain('Do not tell the user the teammate has this access before it is granted.');
        expect(offers).toEqual([['pm', out], ['pm', agreement]]);
        // What was admitted is what Activity is given: the folder, read-only.
        expect(notices).toEqual([`read-only ${out}`]);

        // Once both are granted, nothing is left out and nothing is offered.
        offers.length = 0;
        runtime.pathGrantsFor = () => [
          { ...readGrant, id: 'w', permission: 'readwrite', target: { ...readGrant.target, permission: 'readwrite' } } as never,
          { id: 'a', permission: 'read', lifetime: 'session', current: () => true,
            target: { kind: 'file', permission: 'read', lexicalPath: agreement, realPath: agreement, realParent: source } } as never,
        ];
        const view = adapter.makeTeamView();
        const compiledScope = { folderAccess: [{ path: out, permission: 'readwrite' as const }, { path: agreement, permission: 'read' as const }] };
        expect(view.taskScopeShortfall!('worker', compiledScope, 'pm')).toEqual([]);
        view.offerTaskScopeAccess!('worker', compiledScope, 'pm');
        expect(offers).toEqual([]);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(out, { recursive: true, force: true });
        await fs.rm(source, { recursive: true, force: true });
      }
    });

    it('a task handed to a person asks with a notification, never a dialog over the request', () => {
      // Field, 4c06a304 T2 and S7a: the modal covered the file access choice the same request was waiting for.
      const source = readFileSync('src/extension.ts', 'utf8');
      const wiring = source.slice(source.indexOf('openHumanReview: (runId) =>'), source.indexOf('refreshAfterAsyncResult:'));
      expect(wiring).toContain("showInformationMessage('A task needs your decision.");
      expect(wiring).toContain("if (choice === 'Review') void vscode.commands.executeCommand('unode.reviewRun', runId);");
      expect(wiring).not.toContain('modal');
    });

    it('carries the coordinator\'s own file scope from its contract through admission to its file tools', async () => {
      const { root, notes, adapter, coordinator, runtime } = await scopedWorkspace();
      const roster = runtime.teamEntries();
      runtime.teamEntries = () => roster.map((entry) => ({
        ...entry,
        capabilities: { ...entry.capabilities!, verificationSensors: [], taskScope: 'per-turn' as const },
      }));
      runtime.effectiveExecutionIdentity = () => undefined;
      runtime.admitCoordinatorAttempt = () => ({ allowed: true });
      const store = new ContentAssetStore();
      stores.push(store);
      adapter.createTaskInputResolver(store);
      const team = adapter.createCoordinatorTeamTools(coordinator, 'host');
      const contract = (file: string) => ({
        version: 1,
        objective: 'Correct the notes.',
        expected_deliverable: 'The corrected notes file.',
        effects: {
          read_files: [],
          write_scope: { folder_access: [{ path: file, permission: 'readwrite' }] },
          expected_file_effect: 'modify',
        },
        inputs: [],
        constraints: [],
        dependencies: [],
        required_capabilities: { version: 1, capabilities: ['write'] },
        execution_strategy: 'coordinator-only',
      });
      try {
        // A file that is not there is refused when the contract is submitted, in the words the host uses for a path.
        const missing = await team.run('dispatch_task', {
          agent: 'pm', instruction: 'Correct the notes yourself.', contract: contract('docs/missing.md'),
        });
        expect(missing).toContain('Path does not exist: docs/missing.md');
        expect(missing).not.toMatch(/folder does not exist/i);
        expect(team.currentCoordinatorTaskAttempt()).toBeUndefined();

        const admitted = await team.run('dispatch_task', {
          agent: 'pm', instruction: 'Correct the notes yourself.', contract: contract('docs/notes.md'),
        });
        expect(admitted).toContain('Coordinator execution is authorised');
        const attempt = team.currentCoordinatorTaskAttempt();
        expect(attempt?.contract.effects.writeScope).toEqual({ folderAccess: [{ path: 'docs/notes.md', permission: 'readwrite' }] });

        // The backend applies the admitted contract's scope to the coordinator's own tools when the attempt starts.
        let executed = 0;
        const tools = new WorkspaceTools(
          root, new Set(['read', 'write', 'execute']), 'pm', undefined, new CommandPolicy('all'),
          undefined, undefined, undefined, undefined, asProvider(async () => { executed += 1; return { code: 0, output: 'ran' }; }),
        );
        tools.setTaskAttempt(attempt);
        expect(tools.setContractTaskScope(attempt!.contract.effects.writeScope)).toBe(true);
        expect(await tools.runText('read_file', { path: 'docs/notes.md' })).toBe('first line\n');
        expect(await tools.run('apply_edit', { path: 'docs/notes.md', old_string: 'first', new_string: 'corrected' }))
          .toMatchObject({ status: 'success' });
        expect(await fs.readFile(notes, 'utf8')).toBe('corrected line\n');
        expect(await tools.run('write_file', { path: 'docs/sibling.md', content: 'no' })).toMatchObject({ status: 'refused', reason: 'task-scope' });
        expect(await tools.run('write_file', { path: 'docs/created.md', content: 'no' })).toMatchObject({ status: 'refused', reason: 'task-scope' });
        expect(await tools.run('run_command', { command: 'echo hi' })).toMatchObject({ status: 'success' });
        expect(executed).toBe(1);
        expect((await fs.readdir(path.join(root, 'docs'))).sort()).toEqual(['notes.md', 'sibling.md']);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('refuses a missing path when the task is dispatched, and does not call it a folder', async () => {
      const { root, adapter, coordinator, worker } = await scopedWorkspace();
      const scope = { folderAccess: [{ path: 'docs/missing.md', permission: 'readwrite' as const }] };
      try {
        for (const config of [worker, coordinator]) {
          const refused = adapter.resolveTaskWorkspaceAccess(config, scope);
          expect(refused.access, config.id).toBeUndefined();
          expect(refused.reason, config.id).toBe('Task-scoped folder access was rejected: Path does not exist: docs/missing.md');
          expect(refused.reason).not.toMatch(/folder does not exist/i);
          expect(adapter.makeTeamView().preflightTaskScope!(config.id, scope)).toBe(refused.reason);
        }
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('takes its write authority away in an untrusted workspace', async () => {
      const { root, notes, adapter, worker } = await scopedWorkspace(false);
      try {
        const admitted = adapter.resolveTaskWorkspaceAccess(worker, {
          folderAccess: [{ path: 'docs/notes.md', permission: 'readwrite' }],
        });
        expect(admitted.access?.writeFiles).toEqual([]);
        expect(admitted.access?.writeRoots).toEqual([]);
        expect(admitted.access?.readFiles?.map((file) => [file.realPath, file.permission])).toEqual([[path.resolve(notes), 'read']]);
        expect(admitted.access).not.toHaveProperty('commandCwd');
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it('shares nothing with an agent whose Folder Access names another file', async () => {
      const { root, adapter, worker } = await scopedWorkspace();
      try {
        const confined = { ...worker, folderAccess: [{ path: 'docs/sibling.md', permission: 'readwrite' as const }] };
        const refused = adapter.resolveTaskWorkspaceAccess(confined, {
          folderAccess: [{ path: 'docs/notes.md', permission: 'readwrite' }],
        });
        expect(refused.access).toBeUndefined();
        expect(refused.reason).toBe(
          'Task-scoped folder access shares no readable folder or file with what this agent can reach, so the assignment was not started. For a path outside the workspace, the user can choose Grant access for this session or set the agent to Full access.',
        );
        // A request for the folder around that agent's file narrows to the file, and is admitted.
        expect(adapter.resolveTaskWorkspaceAccess(confined, {
          folderAccess: [{ path: 'docs', permission: 'readwrite' }],
        }).access?.writeFiles?.map((file) => path.basename(file.realPath))).toEqual(['sibling.md']);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  });
});

// v0.9.97 ATTACH-CODEX. CHANGELOG [Unreleased]: "Attached context lists an attachment only after the agent's route sent
// it." A chat turn's dispatch manifest names the request and its @ context, never an attachment; the coordinator's
// forwarding copies are kept as before.
describe('userTurnSources (v0.9.97)', () => {
  it('lists no attachment at dispatch, and keeps the forwarding copies of text, PDF and image', async () => {
    const store = new ContentAssetStore();
    stores.push(store);
    const text = 'Read @notes.md and the attachments.';
    const expanded = `${text}\n\n--- @notes.md ---\nfrom the mention`;
    const userAttachments = [
      { name: 'brief.md', mime: 'text/markdown', kind: 'file' as const, dataBase64: Buffer.from('# Brief').toString('base64'), size: 7 },
      { name: 'shot.png', mime: 'image/png', kind: 'image' as const, dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64'), size: 9 },
      { name: 'pack.pdf', mime: 'application/pdf', kind: 'pdf' as const, dataBase64: Buffer.from('%PDF-1.7\nx').toString('base64'), size: 10 },
    ];

    const sources = await userTurnSources(store, { text, expanded, mentions: ['notes.md'], userAttachments });

    expect(sources.contextManifestSources.map((source) => source.kind)).toEqual(['user-request', 'context-mention']);
    expect(sources.contextManifestSources[1]).toMatchObject({ text: '\n\n--- @notes.md ---\nfrom the mention' });
    expect(sources.delegationContentSources.map((source) => [source.kind, source.label, source.mediaKind])).toEqual([
      ['user-request', 'Current task', 'text'],
      ['context-mention', 'Explicit @ context (1)', 'text'],
      ['user-attachment', 'brief.md', 'text'],
      ['user-attachment', 'pack.pdf', 'pdf'],
      ['user-attachment', 'shot.png', 'image'],
    ]);
  });
});
