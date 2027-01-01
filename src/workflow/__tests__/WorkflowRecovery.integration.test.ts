import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { MessageBus } from '../../bus/MessageBus';
import { SessionManager } from '../../session/SessionManager';
import type { AgentBackend, BackendEvent, BackendEventHandler, TurnAttachments } from '../../backend/AgentBackend';
import { PersistenceManager } from '../../state/PersistenceManager';
import { createPersistentWorkflowEngine } from '../WorkflowRecovery';
import type { GateDeps, WorkflowTemplate } from '../WorkflowEngine';
import type { AgentConfig, Message, WorkflowInstance } from '../../types';
import { runHostVerificationCheck } from '../../host/HostCompletionVerification';
import { CommandPolicy } from '../../backend/CommandPolicy';
import { directPreparer, NEUTRAL_SHELL } from '../../backend/__tests__/shellFixtures';

vi.mock('vscode', () => ({ workspace: {}, window: {} }));

// Deterministic activation modules, real persistence/roster/bus/manager/engine; no native VS Code or provider.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const observed = { timeout: 60_000, interval: 10 }; // Longer than the test budget; scheduling is not under test.
const agent = (id: string): AgentConfig => ({
  id, name: id, role: id as AgentConfig['role'], skill: '',
  provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, model: 'deepseek-chat',
  systemPrompt: 'Work.', autoApprove: true, allowedTools: [], workingDirectory: process.cwd(),
});
const savedTemplate = (): WorkflowTemplate => ({
  id: 'saved-fixture', name: 'Saved fixture', description: 'Pinned fixture', builtin: false,
  steps: [
    { id: 'write', from: 'architect', to: 'senior-dev', action: 'Write artifact', autoTransition: true },
    { id: 'read', from: 'senior-dev', to: 'tester', action: 'Read artifact', autoTransition: true },
  ],
});

class Worker implements AgentBackend {
  agentId: string;
  private handler?: BackendEventHandler;
  private alive = false;
  turns: Array<TurnAttachments | undefined> = [];
  constructor(config: AgentConfig, private admitted: (attachments?: TurnAttachments) => void) { this.agentId = config.id; }
  onEvent(handler: BackendEventHandler) { this.handler = handler; return () => { this.handler = undefined; }; }
  async start() { this.alive = true; this.handler?.({ kind: 'ready' }); }
  async stop() { this.alive = false; }
  isAlive() { return this.alive; }
  abort() {}
  setModel() {}
  sendUserTurn(_text: string, attachments?: TurnAttachments) { this.admitted(attachments); this.turns.push(attachments); }
  end(text: string) {
    this.handler?.({ kind: 'turn_complete', result: {
      text, isError: false, responseOutcome: { kind: 'reply' }, workflowDispatch: this.turns.at(-1)?.workflowDispatch,
    } } as BackendEvent);
  }
}

function storage() {
  const data = new Map<string, unknown>();
  const writes: Array<{ key: string; value: unknown }> = [];
  let beforeWrite: ((key: string, value: unknown) => Promise<void>) | undefined;
  let afterWrite: typeof beforeWrite;
  const context = { workspaceState: {
    get: (key: string, fallback: unknown) => structuredClone(data.has(key) ? data.get(key) : fallback),
    update: async (key: string, value: unknown) => {
      writes.push({ key, value: structuredClone(value) });
      await beforeWrite?.(key, value);
      data.set(key, structuredClone(value));
      await afterWrite?.(key, value);
    },
    keys: () => [...data.keys()],
  } };
  return { data, writes, context, before: (hook?: typeof beforeWrite) => { beforeWrite = hook; },
    after: (hook?: typeof afterWrite) => { afterWrite = hook; },
    persistence: () => new PersistenceManager(context as any, undefined, () => process.cwd()) };
}

async function activate(store: ReturnType<typeof storage>, deps: GateDeps = {}, history: Message[] = [], duringRoster?: (bus: MessageBus) => void) {
  const persistence = store.persistence();
  const bus = new MessageBus(); bus.importMessages(history);
  const workers = new Map<string, Worker>();
  const failures = vi.fn();
  const logs = vi.fn();
  const manager = new SessionManager(8, bus, {
    logRequestComposition: logs,
    createBackend: config => {
      const worker = new Worker(config, attachments => {
        // The real backend entry must see a committed matching dispatch intent.
        const origin = attachments?.workflowDispatch;
        if (origin) expect(persistence.loadWorkflows()).toContainEqual(expect.objectContaining({
          id: origin.runId, workflowDispatchId: origin.dispatchId, workflowPhase: 'assignment',
        }));
      });
      workers.set(config.id, worker); return worker;
    }, resolveEnv: async () => ({}),
  });
  const setAdmission = vi.spyOn(manager, 'setWorkflowAdmissionGuard');
  const engine = createPersistentWorkflowEngine(manager, bus, persistence, deps, failures);
  const [admitWorkflow] = setAdmission.mock.calls[0];
  setAdmission.mockRestore();
  // Same order as activate(): install workflow guard -> restore roster -> restore workflows.
  for (const config of persistence.loadAgents()) { manager.create(config); await manager.start(config.id, { pin: 'take' }); }
  duringRoster?.(bus);
  engine.restore(persistence.loadWorkflows());
  await tick();
  const close = async () => { engine.dispose(); await manager.stopAll(); manager.dispose(); bus.dispose(); };
  cleanups.push(close);
  return { persistence, bus, manager, engine, workers, failures, logs, close, admitWorkflow };
}

async function withRoster(ids = ['architect', 'senior-dev', 'tester']) {
  const store = storage(); await store.persistence().saveAgents(ids.map(agent)); return store;
}

function expectCheckpointDenied({ manager, logs }: Awaited<ReturnType<typeof activate>>, attemptId: string, assignment: Message) {
  const sessionId = assignment.to;
  const checkpoint = { kind: 'task answer' as const, id: `task-answer:${assignment.id}`, sessionId, attemptId,
    handle: assignment.correlationId!, since: assignment.timestamp, assignment,
    withheld: { type: 'task.complete' as const, payload: { instruction: 'Existing result' } } };
  manager['waitingCheckpoints'].set(attemptId, checkpoint);
  expect(manager['deliveries'].transition(sessionId, { kind: 'offer-work', id: checkpoint.id, work: checkpoint })).toBe(true);
  const logStart = logs.mock.calls.length;
  manager['flushInbox'](sessionId);
  expect(logs.mock.calls.slice(logStart)).toContainEqual(['[workflow] Dropped task.assign at delivery: workflow admission denied.']);
  expect(manager.deliverySnapshot(sessionId).liveIds).not.toContain(checkpoint.id);
}

describe('W5 Continue recovery and admission', () => {
  it('keeps the original hold when reload happens before an enqueued intent write starts', async () => {
    const store = await withRoster();
    const first = await activate(store);
    const template = savedTemplate();
    template.steps[1].autoTransition = false;
    const run = await first.engine.run(template);
    first.workers.get('senior-dev')!.end('Verified');
    await vi.waitFor(() => expect(first.persistence.loadWorkflows()[0]?.manualBoundary).toBeDefined(), observed);
    const [held] = first.persistence.loadWorkflows();
    const legacy = { ...held, id: 'legacy-with-text', manualBoundary: undefined,
      heldReason: 'Auto Transition is off at step ‘read’. Continue runs this step using the workflow as it was when this run started.' };
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { started = resolve; });
    store.after(async () => { started(); await waiting; });
    const older = first.persistence.saveWorkflows([held, legacy]);
    await writing;
    const boundary = first.engine.getContinueBoundary(run.id)!;
    const continueAttempt = first.engine.continueRun(run.id, boundary);
    expect(first.persistence.loadWorkflows()[0]).toEqual(held);
    await first.close();
    store.after();
    const reloaded = await activate(store);
    release(); await Promise.all([older, continueAttempt]);
    expect(reloaded.persistence.loadWorkflows()[0]).toEqual(held);
    expect(reloaded.engine.getContinueBoundary(run.id)).toBe(boundary);
    expect(reloaded.engine.getContinueBoundary(legacy.id)).toBeUndefined();
    expect(reloaded.workers.get('tester')!.turns).toHaveLength(0);
    await reloaded.engine.continueRun(run.id, boundary);
    expect(reloaded.workers.get('tester')!.turns).toHaveLength(1);
  });

  it.each([
    ['builtin', 'before enqueue'], ['saved', 'after enqueue'], ['builtin', 'during gate'], ['builtin', 'during retry'],
  ] as const)('does not replay a %s Continue reloaded %s', async (origin, reloadAt) => {
    const store = await withRoster();
    let finishGate!: (result: { ok: boolean }) => void;
    const gates = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finishGate = resolve; }));
    const tiers = vi.fn();
    const first = await activate(store, { runChecks: gates, tierController: { applyTiers: tiers } as any });
    const template = origin === 'builtin' ? first.engine.getWorkflowTemplates().find(t => t.id === 'feature-gated')! : savedTemplate();
    template.steps[1].autoTransition = false;
    const [preceding, continued] = template.steps;
    const run = await first.engine.run(template, { original: 'pinned context' });
    first.workers.get(preceding.to)!.end('Previously completed');
    await vi.waitFor(() => expect(first.persistence.loadWorkflows()[0]?.manualBoundary?.precedingStep).toBe(preceding.id), observed);
    const boundary = first.engine.getContinueBoundary(run.id)!;
    let unblock!: () => void;
    const pausedSave = new Promise<void>(resolve => { unblock = resolve; });
    if (reloadAt === 'before enqueue') {
      store.after(async (key, value) => {
        if (key === 'roam.workflows' && (value as WorkflowInstance[]).some(r => r.id === run.id && r.continuingStep)) await pausedSave;
      });
    }
    const continuing = first.engine.continueRun(run.id, boundary);
    if (reloadAt === 'before enqueue') {
      await vi.waitFor(() => expect(first.persistence.loadWorkflows()[0].continuingStep).toBe(continued.id), observed);
      expect(first.workers.get(continued.to)!.turns).toHaveLength(0);
    } else {
      await continuing;
      expect(first.workers.get(continued.to)!.turns).toHaveLength(1);
    }
    if (reloadAt === 'during gate' || reloadAt === 'during retry') {
      first.workers.get(continued.to)!.end('Continued result');
      await vi.waitFor(() => expect(gates).toHaveBeenCalledTimes(1), observed);
      expect(first.persistence.loadWorkflows()[0]).toMatchObject({ workflowPhase: 'gate-pending', continuingStep: continued.id });
      if (reloadAt === 'during retry') {
        finishGate({ ok: false });
        await vi.waitFor(() => expect(first.workers.get(continued.to)!.turns).toHaveLength(2), observed);
        expect(first.persistence.loadWorkflows()[0]).toMatchObject({ workflowPhase: 'assignment', continuingStep: continued.id });
      }
    }
    const intent = first.persistence.loadWorkflows()[0];
    expect(intent.workflowDispatchId).not.toBe(boundary);
    expect(intent.continuingStep).toBe(continued.id);
    const history = first.bus.exportMessages();
    await first.close();
    store.after(); unblock();
    await continuing;
    if (reloadAt === 'before enqueue') expect(first.workers.get(continued.to)!.turns).toHaveLength(0);

    const notifyInterruptedContinue = vi.fn();
    const lateTiers = vi.fn();
    const lateChecks = vi.fn(async () => ({ ok: true }));
    const latePayload = {
      instruction: 'Late continuation work',
      metadata: { workflowId: run.id, workflowDispatchId: intent.workflowDispatchId, step: continued.id },
    };
    const replay = (bus: MessageBus) => bus.send('workflow', continued.to, 'task.assign', latePayload, 'high', run.id);
    const reloaded = await activate(store, {
      runChecks: lateChecks, tierController: { applyTiers: lateTiers } as any, notifyInterruptedContinue,
    }, history, replay);
    expect(notifyInterruptedContinue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: run.id, currentStep: continued.id }));
    const row = reloaded.engine.getWorkflow(run.id)!;
    expect(row).toMatchObject({ status: 'paused', workflowPhase: 'held', continueIssue: { kind: 'interrupted' }, currentStep: continued.id });
    expect(row.continuingStep).toBeUndefined();
    expect(reloaded.engine.getContinueBoundary(run.id)).toBeUndefined();
    expect(reloaded.engine.canRemoveRunRecord(run.id)).toBe(true);
    reloaded.bus.send(continued.to, 'workflow', 'task.complete', latePayload, 'normal', run.id);
    reloaded.bus.send('workflow', continued.to, 'agent.message', { instruction: 'Correlation-only work' }, 'normal', run.id);
    replay(reloaded.bus);
    const late = (await reloaded.manager.withIdleLaneWork(continued.to, async () => {
      // Let this packet enter the queue, then restore the real guard before delivery.
      reloaded.manager.setWorkflowAdmissionGuard(message => message.payload === latePayload || reloaded.admitWorkflow(message));
      try {
        const message = replay(reloaded.bus);
        expect(reloaded.manager.deliverySnapshot(continued.to).queuedIds).toEqual([message.id]);
        return message;
      } finally {
        reloaded.manager.setWorkflowAdmissionGuard(reloaded.admitWorkflow);
      }
    }))!;
    expect(reloaded.manager.deliverySnapshot(continued.to).queuedIds).toEqual([]);
    expect(reloaded.logs).toHaveBeenCalledWith('[workflow] Dropped task.assign at delivery: workflow admission denied.');
    const attemptId = 'continued-before-reload';
    const exchanges = reloaded.manager['exchanges'];
    const checkpoint = exchanges.open({ coordinatorId: 'architect', teammateId: continued.to, handle: run.id, attemptId,
      kind: 'question', question: 'What next?', questionEventId: 'question' });
    exchanges.answer(checkpoint, 'Continue', 'answer');
    expectCheckpointDenied(reloaded, attemptId, late);
    expect(checkpoint.deliveredBy).toBeUndefined();
    if (reloadAt === 'during gate') finishGate({ ok: true });
    await tick();
    expect(reloaded.workers.get(continued.to)!.turns).toHaveLength(0);
    expect(reloaded.workers.get('tester')!.turns).toHaveLength(0);
    expect(lateChecks).not.toHaveBeenCalled();
    expect(lateTiers).not.toHaveBeenCalled();
    expect(tiers).toHaveBeenCalledTimes(reloadAt === 'during retry' ? 1 : 0);
    expect(reloaded.persistence.loadWorkflows()[0]).toEqual(row);
  });

  it.each(['passed', 'unverified', 'partial'] as const)('requires a verified predecessor at a built-in linear hold (%s)', async outcome => {
    const store = await withRoster();
    const runChecks = vi.fn(async () => outcome === 'passed' ? { ok: true } : {
      ok: false, required: false, check: { kind: 'not-run' as const, reason: 'disabled' as const, detail: 'No configured check' },
    });
    const first = await activate(store, { runChecks });
    const template = first.engine.getWorkflowTemplates().find(t => t.id === 'feature-gated')!;
    template.steps[2].autoTransition = false;
    const run = await first.engine.run(template);
    first.workers.get('architect')!.end('Design');
    await vi.waitFor(() => expect(first.workers.get('senior-dev')!.turns).toHaveLength(1), observed);
    if (outcome === 'partial') {
      first.bus.send('senior-dev', 'workflow', 'task.partial', { instruction: 'Only partial', metadata: {
        workflowDispatchId: run.workflowDispatchId, completionState: 'partial', unfinishedActivity: 'Still pending',
      } }, 'normal', run.id);
    } else {
      first.workers.get('senior-dev')!.end('Implementation');
    }
    await vi.waitFor(() => expect(first.persistence.loadWorkflows()[0]?.status).toBe('paused'), observed);
    expect(first.engine.getContinueBoundary(run.id)).toBe(outcome === 'passed' ? run.workflowDispatchId : undefined);
    expect(first.workers.get('tester')!.turns).toHaveLength(0);
    const reloaded = await activate(store);
    const boundary = reloaded.engine.getContinueBoundary(run.id);
    expect(boundary).toBe(outcome === 'passed' ? run.workflowDispatchId : undefined);
    expect(reloaded.workers.get('tester')!.turns).toHaveLength(0);
    if (boundary) {
      await reloaded.engine.continueRun(run.id, boundary);
      expect(reloaded.workers.get('tester')!.turns).toHaveLength(1);
    }
  });
});

describe('v0.9.112 W2 activation and durable recovery', () => {
  it('keeps paused, missing-recipient and unknown legacy records across reload, next save, and recipient return', async () => {
    const store = await withRoster();
    const first = await activate(store);
    const paused = await first.engine.run('bug-fix');
    first.bus.send('senior-dev', 'workflow', 'task.partial', {
      instruction: 'Progress retained', metadata: {
        workflowDispatchId: paused.workflowDispatchId, completionState: 'partial', unfinishedActivity: 'Verify next',
      },
    }, 'normal', paused.id);
    const missing: WorkflowInstance = {
      id: 'missing', config: { id: 'code-review', name: 'Pinned built-in', steps: [
        { id: 'review', from: 'architect', to: 'tester', action: 'Original action', autoTransition: true },
      ] }, status: 'running', currentStep: 'review', startedAt: '', context: {},
    };
    const unknown = { ...structuredClone(missing), id: 'unknown', config: { ...missing.config, id: 'removed-custom' } };
    await first.persistence.saveWorkflows([...first.engine.exportState(), missing, unknown]);
    await first.persistence.saveAgents(['architect', 'senior-dev'].map(agent));
    await first.close();
    const second = await activate(store);
    expect(second.engine.exportState()).toHaveLength(3);
    expect(second.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(second.engine.getWorkflow(paused.id)).toMatchObject({
      status: 'paused', workflowPhase: 'held', lastResult: { step: 'step1', output: 'Progress retained' },
    });
    expect(second.engine.getWorkflow('missing')).toMatchObject({ origin: 'builtin', heldReason: expect.stringContaining('tester') });
    expect(second.engine.getWorkflow('unknown')).toMatchObject({ origin: 'unknown', workflowPhase: 'held' });
    // A normal later workflow save must not drop these records.
    const later = await second.engine.run({ ...savedTemplate(), steps: [savedTemplate().steps[0]] }); second.engine.cancel(later.id);
    await second.persistence.saveAgents(['architect', 'senior-dev', 'tester'].map(agent));
    await tick(); await second.close();
    const third = await activate(store);
    expect(third.engine.exportState()).toHaveLength(3);
    expect(third.engine.exportState().every(run => run.workflowPhase === 'held')).toBe(true);
    expect(third.engine.getWorkflow('missing')?.config.steps[0].action).toBe('Original action');
    expect(third.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(third.workers.get('tester')!.turns).toHaveLength(0);
  });

  it.each(['assignment', 'gate-pending'] as const)('retains a saved %s after definition removal, without history replay, matching late-result advance or continuation', async phase => {
    const store = await withRoster(); let checkCalls = 0;
    const deps: GateDeps = { runChecks: () => { checkCalls++; return new Promise(() => {}); } };
    const first = await activate(store, deps);
    const definition = savedTemplate();
    if (phase === 'assignment') definition.id = 'bug-fix'; // Explicit saved origin wins a built-in ID collision.
    if (phase === 'gate-pending') definition.gates = [{ after: 'write', objective: true }];
    const run = await first.engine.run(definition, { userInput: 'Keep me' });
    definition.steps[0].action = 'Edited later';
    expect(run.config.steps[0].action).toBe('Write artifact');
    const assignment = first.bus.query({ type: 'task.assign' })[0];
    if (phase === 'gate-pending') {
      first.workers.get('senior-dev')!.end('Artifact result');
      await vi.waitFor(() => expect(checkCalls).toBe(1), observed);
    }
    await tick();
    expect(first.persistence.loadWorkflows()[0].workflowPhase).toBe(phase);
    const history = first.bus.exportMessages();
    await first.close();
    // The authoring store is empty: the run's own pinned definition is the recovery source.
    const second = await activate(store, deps, history, bus => {
      bus.send('unode', 'senior-dev', 'ask.question', { instruction: 'Early scope continuation' }, 'normal', run.id);
    });
    const held = second.engine.getWorkflow(run.id)!;
    expect(held).toMatchObject({ origin: 'saved', status: 'paused', workflowPhase: 'held', currentStep: 'write' });
    const before = second.engine.exportState();
    expect(second.bus.query({ type: 'task.assign' })).toHaveLength(1); // history, not execution
    second.bus.send('senior-dev', 'workflow', 'task.complete', {
      instruction: 'Late output still in Activity', metadata: { workflowDispatchId: run.workflowDispatchId },
    }, 'normal', run.id);
    // A host continuation or reconstructed assignment attributed to that exact saved dispatch is rejected at admission.
    second.bus.send('unode', 'senior-dev', 'task.assign', {
      ...assignment.payload, instruction: 'Continuation', metadata: { ...assignment.payload.metadata, taskContinuation: { attemptId: 'old', exchangeIds: [] } },
    }, 'normal', run.id);
    // Grant/review continuation paths may retain only the workflow correlation, not its dispatch metadata.
    second.bus.send('unode', 'senior-dev', 'ask.question', {
      instruction: 'Scope update continuation', metadata: { autoWake: 'scope-update' },
    }, 'normal', run.id);
    await tick();
    expect(second.engine.exportState()).toEqual(before);
    expect(second.workers.get('senior-dev')!.turns).toHaveLength(0);
    expect(second.workers.get('tester')!.turns).toHaveLength(0);
    expect(checkCalls).toBe(phase === 'gate-pending' ? 1 : 0);
    expect(second.bus.query({ type: 'task.complete' }).at(-1)?.payload.instruction).toBe('Late output still in Activity');
    await second.persistence.saveWorkflows(second.engine.exportState()); await second.close();
    const third = await activate(store, deps);
    expect(third.engine.getWorkflow(run.id)).toEqual(held);
    expect(third.workers.get('senior-dev')!.turns).toHaveLength(0);
  });

  it('supersedes a pending built-in gate on reload, rejects old results/tiers, then checks the new dispatch and artifact normally', async () => {
    const store = await withRoster();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-w2-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    const artifact = path.join(dir, 'artifact.txt'); await fs.writeFile(artifact, 'verified artifact');
    let release!: (value: { ok: boolean; output: string }) => void;
    let oldRequest!: Parameters<NonNullable<GateDeps['runChecks']>>[0];
    const oldTiers = vi.fn();
    const first = await activate(store, {
      tierController: { applyTiers: oldTiers } as any,
      runChecks: request => { oldRequest = request; return new Promise(resolve => { release = resolve; }); },
    });
    const run = await first.engine.run('feature-gated');
    first.workers.get('architect')!.end('Designed'); await tick();
    first.workers.get('senior-dev')!.end('Implemented');
    await vi.waitFor(() => expect(oldRequest?.isCurrent()).toBe(true), observed);
    expect(first.persistence.loadWorkflows()[0]).toMatchObject({
      workflowPhase: 'gate-pending', completedWorkflowDispatchId: run.workflowDispatchId,
      lastVerifiedStep: 'design', lastResult: { step: 'code', output: 'Implemented' },
    });
    const oldDispatch = run.workflowDispatchId;
    const legacy = first.persistence.loadWorkflows();
    delete legacy[0].origin; delete legacy[0].pinnedGates;
    legacy[0].context.__lastGateReceipt = 'legacy receipt marker';
    legacy[0].context.__ignoredWorkflowResults = 'legacy ignored marker';
    const legacyUnverified = [{ after: 'design', reason: 'The earlier check did not run.' }];
    legacy[0].context.__unverifiedGates = legacyUnverified;
    await first.persistence.saveWorkflows(legacy);
    await first.close(); expect(oldRequest.signal.aborted).toBe(true); expect(oldRequest.isCurrent()).toBe(false);
    await fs.writeFile(path.join(dir, 'verify.cjs'), `const fs=require('node:fs');
      const text=fs.readFileSync('artifact.txt','utf8');
      if(text!=='verified artifact') process.exitCode=1;
      else {fs.writeFileSync('checked.txt',text); console.log(text);}`);
    const prepare = directPreparer(async (_command, opts) => await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(dir, 'verify.cjs')], { cwd: opts.cwd, shell: false });
      let output = ''; child.stdout.on('data', part => { output += part; }); child.stderr.on('data', part => { output += part; });
      child.on('error', reject); child.on('exit', code => resolve({ code, output }));
    }), NEUTRAL_SHELL);
    const newTiers = vi.fn(); const checks = vi.fn(async (request: Parameters<NonNullable<GateDeps['runChecks']>>[0]) => {
      const check = await runHostVerificationCheck({
        workspaceRoot: () => dir, agentSkills: () => [],
        readTeam: async () => ({ completionVerification: { mode: 'command', command: 'node verify.cjs' } }),
        configuration: () => ({ inspect: () => undefined } as any),
      }, {
        cwd: dir, roots: [dir], request: { kind: 'workflow', runId: request.runId, workflowDispatchId: request.workflowDispatchId },
        signal: request.signal, isCurrentRequest: identity => identity.kind === 'workflow'
          && identity.workflowDispatchId === request.workflowDispatchId && request.isCurrent(),
        isTrusted: () => true, directoryAllowed: cwd => cwd === dir, commandPolicy: () => new CommandPolicy('all'), prepare,
      });
      return { ok: check.kind === 'passed', check };
    });
    const second = await activate(store, { workspaceRoot: () => dir, tierController: { applyTiers: newTiers } as any, runChecks: checks });
    const restored = second.engine.getWorkflow(run.id)!;
    expect(restored.workflowDispatchId).not.toBe(oldDispatch);
    expect(second.bus.query({ type: 'task.assign' }).map(m => m.payload.metadata?.step)).toEqual(['code']);
    release({ ok: true, output: 'stale gate marker' }); await tick();
    second.bus.send('senior-dev', 'workflow', 'task.complete', {
      instruction: 'stale completion', metadata: { workflowDispatchId: oldDispatch },
    }, 'normal', run.id);
    expect(restored.workflowPhase).toBe('assignment'); expect(restored.lastGateReceipt).toBeUndefined();
    expect(restored.context.__attempts).toBeUndefined();
    expect(oldTiers).not.toHaveBeenCalled(); expect(newTiers).not.toHaveBeenCalled(); expect(checks).not.toHaveBeenCalled();
    second.workers.get('senior-dev')!.end('Reissued implementation');
    await vi.waitFor(() => expect(second.workers.get('tester')!.turns).toHaveLength(1), observed);
    expect(restored.lastGateReceipt).toMatchObject({ dispatchId: restored.completedWorkflowDispatchId, ok: true, output: 'verified artifact\n' });
    expect(newTiers).toHaveBeenCalledTimes(1); expect(checks).toHaveBeenCalledTimes(1);
    const qa = second.bus.query({ type: 'task.assign' }).at(-1)!;
    expect(JSON.stringify(qa.payload)).not.toMatch(/stale gate marker|legacy .* marker|lastGateReceipt|ignoredWorkflowResults|pinnedGates|__gates/);
    expect(qa.payload.context?.__unverifiedGates).toEqual(legacyUnverified);
    expect(second.workers.get('tester')!.turns[0]?.context?.__unverifiedGates).toEqual(legacyUnverified);
    expect(qa.payload.context).toMatchObject({ design_output: 'Designed', code_output: 'Reissued implementation' });
    second.workers.get('tester')!.end('QA done'); await tick();
    expect(restored.status).toBe('completed'); expect(restored.lastVerifiedStep).toBe('qa');
    expect(second.persistence.loadWorkflows()).toEqual([]); // existing terminal retention policy
    expect(await fs.readFile(artifact, 'utf8')).toBe('verified artifact');
    expect(await fs.readFile(path.join(dir, 'checked.txt'), 'utf8')).toBe('verified artifact');
  });

  it('rejects an already queued saved assignment at turn delivery after that run becomes paused', async () => {
    const store = await withRoster(); const host = await activate(store);
    const run = await host.engine.run(savedTemplate());
    const assignment = host.bus.query({ type: 'task.assign' })[0];
    host.bus.send('architect', 'senior-dev', 'task.assign', assignment.payload, 'normal', run.id);
    host.bus.send('user', 'senior-dev', 'ask.question', { instruction: 'Unrelated personal work' });
    // The duplicate is admitted to the real inbox while the first turn is busy.
    host.bus.send('senior-dev', 'workflow', 'task.partial', {
      instruction: 'Retained progress', metadata: {
        workflowDispatchId: run.workflowDispatchId, completionState: 'partial', unfinishedActivity: 'Still pending',
      },
    }, 'normal', run.id);
    host.workers.get('senior-dev')!.end('Late end releases the queue'); await tick();
    expect(run.status).toBe('paused');
    expect(host.workers.get('senior-dev')!.turns).toHaveLength(2);
    expect(host.workers.get('senior-dev')!.turns[1]?.workflowDispatch).toBeUndefined();
    expect(host.workers.get('tester')!.turns).toHaveLength(0);
    expect(host.logs).not.toHaveBeenCalled();
    host.workers.get('senior-dev')!.end('Personal reply'); await tick();
    expect(host.workers.get('senior-dev')!.turns).toHaveLength(2);
    expect(host.logs).toHaveBeenCalledExactlyOnceWith('[workflow] Dropped task.assign at delivery: workflow admission denied.');
  });

  it('logs a late directed message for a finished run without its contents, and keeps results in history', async () => {
    const store = await withRoster(); const host = await activate(store);
    const run = await host.engine.run(savedTemplate());
    host.workers.get('senior-dev')!.end('Written');
    await vi.waitFor(() => expect(host.workers.get('tester')!.turns).toHaveLength(1), observed);
    host.workers.get('tester')!.end('Read'); await tick();
    expect(run.status).toBe('completed');
    host.bus.send('senior-dev', 'tester', 'agent.message', { instruction: 'Private late message' }, 'normal', run.id);
    host.bus.send('senior-dev', 'tester', 'task.complete', { instruction: 'Private late result' }, 'normal', run.id);
    await tick();
    expect(host.logs).toHaveBeenCalledExactlyOnceWith('[workflow] Dropped agent.message at inbound: workflow admission denied.');
    expect(host.workers.get('tester')!.turns).toHaveLength(1);
    expect(host.bus.query({ type: 'task.complete' }).at(-1)?.payload.instruction).toBe('Private late result');
  });

  it('serializes captured saves and awaits dispatch and consumed gate intent before execution', async () => {
    const store = await withRoster(); const gate = vi.fn(async () => ({ ok: true }));
    const host = await activate(store, { runChecks: gate });
    let unblock!: () => void;
    store.before(async key => { if (key === 'roam.workflows') await new Promise<void>(resolve => { unblock = resolve; }); });
    const starting = host.engine.run({ ...savedTemplate(), gates: [{ after: 'write', objective: true }] });
    await tick(); expect(host.bus.query({ type: 'task.assign' })).toHaveLength(0);
    const live = host.engine.getActiveWorkflows()[0];
    const snapshot = host.engine.exportState();
    snapshot[0].context.newerSnapshot = true;
    const secondSave = host.persistence.saveWorkflows(snapshot);
    snapshot[0].context.changedAfterCapture = true;
    live.context.changedAfterCapture = true;
    const writesBefore = store.writes.filter(w => w.key === 'roam.workflows').length;
    await tick(); expect(store.writes.filter(w => w.key === 'roam.workflows')).toHaveLength(writesBefore);
    store.before(); unblock(); await starting; await secondSave;
    expect(host.persistence.loadWorkflows()[0].context.changedAfterCapture).toBeUndefined();
    expect(host.persistence.loadWorkflows()[0].context.newerSnapshot).toBe(true);
    expect(host.workers.get('senior-dev')!.turns).toHaveLength(1);
    store.before(async key => { if (key === 'roam.workflows') await new Promise<void>(resolve => { unblock = resolve; }); });
    host.workers.get('senior-dev')!.end('Ready for verification');
    await tick(); expect(gate).not.toHaveBeenCalled();
    const pending = store.writes.filter(w => w.key === 'roam.workflows').at(-1)!.value as WorkflowInstance[];
    expect(pending[0]).toMatchObject({ workflowPhase: 'gate-pending', completedWorkflowDispatchId: live.workflowDispatchId });
    store.before(); unblock(); await vi.waitFor(() => expect(gate).toHaveBeenCalledTimes(1), observed);
    expect(host.persistence.loadWorkflows()[0].currentStep).toBe('read');
  });

  it('does not enqueue an unproven saved intent after a save failure; later saves recover the retained record', async () => {
    const store = await withRoster(); const host = await activate(store);
    store.before(async key => { if (key === 'roam.workflows') throw new Error('synthetic storage failure'); });
    const run = await host.engine.run(savedTemplate());
    expect(host.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(run).toMatchObject({ status: 'paused', workflowPhase: 'held', heldReason: expect.stringContaining('not sent') });
    expect(host.failures).toHaveBeenCalledTimes(1);
    store.before(); await host.persistence.saveWorkflows(host.engine.exportState());
    expect(host.persistence.loadWorkflows()[0]).toEqual(run);
  });

  it('keeps activation wiring ordered around the production recovery factory and roster', () => {
    const source = readFileSync(path.join(process.cwd(), 'src', 'extension.ts'), 'utf8');
    const factory = source.indexOf('workflowEngine = createPersistentWorkflowEngine(');
    const roster = source.indexOf('rosterRestored = await restoreRoster()', factory);
    const interaction = source.slice(source.indexOf('function handleTrustedInteraction()'), source.indexOf('async function repairMigratedWorktrees()'));
    expect(factory).toBeGreaterThan(0); expect(roster).toBeGreaterThan(factory);
    expect(interaction).toMatch(/await activationFinished;[\s\S]*workflowEngine\.restore\(persistence\.loadWorkflows\(\)\)/);
    expect(source).toContain('dispose: () => workflowEngine.dispose()');
  });
});

describe('W4 cleanup admission and callback ownership', () => {
  it('denies a removed correlation at inbound, queued delivery and internal continuation across reload', async () => {
    const store = await withRoster();
    const first = await activate(store);
    const run = await first.engine.run(savedTemplate());
    const assignment = first.bus.query({ type: 'task.assign' })[0];
    first.bus.send('architect', 'senior-dev', 'agent.message', { instruction: 'Queued by correlation' }, 'normal', run.id);
    first.bus.send('senior-dev', 'workflow', 'task.partial', {
      instruction: 'Retained progress', metadata: {
        workflowDispatchId: run.workflowDispatchId, completionState: 'partial', unfinishedActivity: 'Still pending',
      },
    }, 'normal', run.id);
    await expect(first.engine.removeRunRecord(run.id)).resolves.toBe('removed');

    const continueRemoved = (host: typeof first) => {
      // Seed a pre-existing waiting attempt. Its internal continuation uses the real delivery path.
      const attemptId = 'existing-attempt';
      const exchanges = host.manager['exchanges'];
      const exchange = exchanges.open({
        coordinatorId: 'architect', teammateId: 'senior-dev', handle: run.id, attemptId,
        kind: 'question', question: 'What next?', questionEventId: 'question',
      });
      exchanges.answer(exchange, 'Continue', 'answer');
      expectCheckpointDenied(host, attemptId, { ...assignment, payload: { instruction: 'Legacy correlation-only assignment' } });
      expect(exchange.deliveredBy).toBeUndefined();
    };
    const lateWork = (host: typeof first) => {
      host.bus.send('senior-dev', 'workflow', 'task.complete', {
        instruction: 'Late Activity result', metadata: { workflowId: run.id, workflowDispatchId: run.workflowDispatchId },
      }, 'normal', run.id);
      host.bus.send('architect', 'senior-dev', 'agent.message', { instruction: 'Late directed work' }, 'normal', run.id);
      host.bus.send('architect', 'senior-dev', 'agent.message', {
        instruction: 'Unknown explicit workflow', metadata: { workflowId: 'unknown-run' },
      });
    };
    lateWork(first);
    first.workers.get('senior-dev')!.end('Releases queued delivery');
    await tick();
    continueRemoved(first);
    expect(first.workers.get('senior-dev')!.turns).toHaveLength(1);
    expect(first.logs.mock.calls.map(([message]) => message)).toEqual(expect.arrayContaining([
      '[workflow] Dropped agent.message at inbound: workflow admission denied.',
      '[workflow] Dropped agent.message at delivery: workflow admission denied.',
      '[workflow] Dropped task.assign at delivery: workflow admission denied.',
    ]));
    const second = await activate(store, {}, first.bus.exportMessages());
    lateWork(second);
    continueRemoved(second);
    expect(second.engine.getWorkflow(run.id)).toBeUndefined();
    expect(second.workers.get('senior-dev')!.turns).toHaveLength(0);
    expect(second.bus.query({ type: 'task.complete' }).some(m => m.payload.instruction === 'Late Activity result')).toBe(true);
    const another = await second.engine.run(savedTemplate());
    second.workers.get('senior-dev')!.end('New result');
    await vi.waitFor(() => expect(second.workers.get('tester')!.turns).toHaveLength(1), observed);
    expect(another.lastVerifiedStep).toBe('write');
    expect(second.persistence.loadWorkflows().map(record => record.id)).toEqual([another.id]);
  });

  it('protects pending checks and enqueues, then invalidates their callbacks when held records are removed', async () => {
    const store = await withRoster();
    let releaseCheck!: (value: { ok: boolean }) => void;
    const check = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { releaseCheck = resolve; }));
    const tiers = vi.fn();
    const host = await activate(store, { runChecks: check, tierController: { applyTiers: tiers } as any });
    const run = await host.engine.run('feature-gated');
    host.workers.get('architect')!.end('Designed');
    await vi.waitFor(() => expect(host.workers.get('senior-dev')!.turns).toHaveLength(1), observed);
    host.workers.get('senior-dev')!.end('Implemented');
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1), observed);
    await expect(host.engine.removeRunRecord(run.id)).resolves.toBe('protected');

    // Force the held transition while the injected check has yet to report its old result.
    host.engine['hold'](run, 'Interrupted');
    await expect(host.engine.removeRunRecord(run.id)).resolves.toBe('removed');
    releaseCheck({ ok: true });
    await tick();
    expect(run.lastGateReceipt).toBeUndefined();
    expect(tiers).not.toHaveBeenCalled();
    expect(host.workers.get('tester')!.turns).toHaveLength(0);

    let releaseSelection!: () => void;
    const saved = { ...savedTemplate(), savedDefinition: {
      id: savedTemplate().id, name: savedTemplate().name, description: savedTemplate().description, steps: savedTemplate().steps,
    } };
    const team = { workflows: [saved.savedDefinition] } as Awaited<ReturnType<PersistenceManager['loadTeamConfig']>>;
    vi.spyOn(host.persistence, 'loadTeamConfig').mockResolvedValueOnce(team)
      .mockImplementationOnce(async () => { await new Promise<void>(resolve => { releaseSelection = resolve; }); return team; });
    const start = host.engine.runSelection(saved, {});
    await vi.waitFor(() => expect(releaseSelection).toBeTypeOf('function'), observed);
    const waiting = host.engine.getActiveWorkflows()[0];
    await expect(host.engine.removeRunRecord(waiting.id)).resolves.toBe('protected');
    host.engine['hold'](waiting, 'Interrupted');
    await expect(host.engine.removeRunRecord(waiting.id)).resolves.toBe('removed');
    // A stale assignment object still carries its original dispatch and cannot regain ownership.
    waiting.status = 'running';
    waiting.workflowPhase = 'assignment';
    releaseSelection();
    await start;
    expect(host.bus.query({ type: 'task.assign' }).map(message => message.correlationId)).toEqual([run.id, run.id]);
    expect(host.persistence.loadWorkflows()).toEqual([]);
  });
});
