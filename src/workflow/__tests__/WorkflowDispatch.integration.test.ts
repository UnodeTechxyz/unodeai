import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { WorkflowEngine, type WorkflowCheckRequest, type WorkflowTemplate } from '../WorkflowEngine';
import { TierController } from '../TierController';
import { SessionManager } from '../../session/SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { OpenAICompatBackend, type FetchFn } from '../../backend/OpenAICompatBackend';
import type { AgentBackend, BackendEvent, BackendEventHandler, TurnAttachments } from '../../backend/AgentBackend';
import { WorkspaceTools } from '../../backend/WorkspaceTools';
import { CommandPolicy } from '../../backend/CommandPolicy';
import { runHostVerificationCheck } from '../../host/HostCompletionVerification';
import { directPreparer, NEUTRAL_SHELL } from '../../backend/__tests__/shellFixtures';
import type { AgentConfig, Message } from '../../types';

// Module integration only: production bus/manager/backends/tools/engine/check kernel, scripted provider JSON.
// No HTTP, signed-in process or VS Code host. The artifact and verifier below really read/write files.
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
// Scheduling is not under test: the observation window exceeds the entire 30 s test budget.
const SETTLED = { timeout: 60_000, interval: 10 };
const config = (id: string, cwd: string): AgentConfig => ({
  id, name: id, role: id as AgentConfig['role'], skill: '',
  provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, model: 'deepseek-chat',
  systemPrompt: 'Work.', autoApprove: true, allowedTools: ['read', 'write'], workingDirectory: cwd,
});
const answer = (text: string) => ({ choices: [{ message: { role: 'assistant', content: text } }] });
const calls = (...tools: Array<[string, Record<string, unknown>]>) => ({ choices: [{ message: {
  role: 'assistant', content: null, tool_calls: tools.map(([name, args], i) => ({
    id: `call-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })),
} }] });

class ScriptedWorker implements AgentBackend {
  readonly agentId: string;
  private handler?: BackendEventHandler;
  private alive = false;
  turns: Array<TurnAttachments | undefined> = [];
  constructor(agent: AgentConfig) { this.agentId = agent.id; }
  onEvent(handler: BackendEventHandler) { this.handler = handler; return () => { this.handler = undefined; }; }
  async start() { this.alive = true; this.emit({ kind: 'ready' }); }
  async stop() { this.alive = false; }
  isAlive() { return this.alive; }
  abort() {}
  setModel() {}
  sendUserTurn(_text: string, attachments?: TurnAttachments) { this.turns.push(attachments); }
  emit(event: BackendEvent) { this.handler?.(event); }
  end(text: string, more: Record<string, unknown> = {}) {
    this.emit({ kind: 'turn_complete', result: {
      text, isError: false, responseOutcome: { kind: 'reply' },
      workflowDispatch: this.turns.at(-1)?.workflowDispatch, ...more,
    } } as BackendEvent);
  }
}

async function scripted(deps: ConstructorParameters<typeof SessionManager>[2] = {}) {
  const bus = new MessageBus(); const workers = new Map<string, ScriptedWorker>();
  const manager = new SessionManager(5, bus, {
    createBackend: agent => { const worker = new ScriptedWorker(agent); workers.set(agent.id, worker); return worker; },
    resolveEnv: async () => ({}),
    ...deps,
  });
  cleanup.push(async () => { await manager.stopAll(); manager.dispose(); });
  for (const id of ['architect', 'senior-dev', 'tester']) { manager.create(config(id, process.cwd())); await manager.start(id, { pin: 'take' }); }
  return { bus, manager, workers };
}

describe('v0.9.112 W1 dispatch production paths', () => {
  it('carries only the words typed for a workflow into the reviewer task', async () => {
    const { manager, bus } = await scripted();
    const engine = new WorkflowEngine(manager, bus);
    const template = engine.getWorkflowTemplates().find(candidate => candidate.id === 'bug-fix')!;
    const person = 'Fix the fixture parser.';
    await engine.runSelection(template, { request: person }, person);
    const assignment = bus.query({ type: 'task.assign' })[0];
    expect(assignment.payload.instruction).not.toBe(person);
    const task = manager.approvalTaskContext(assignment.to);
    expect(task?.taskMessages).toEqual([{ requestId: task?.requestId, at: expect.any(Number), text: person }]);
  });

  it('carries an unverified gate mark into the next assignment and actual model request', async () => {
    const bus = new MessageBus(); const qaRequests: unknown[] = [];
    const manager = new SessionManager(5, bus, {
      createBackend: agent => new OpenAICompatBackend(agent, async (_url, init) => {
        if (agent.id === 'tester') qaRequests.push(JSON.parse(init.body));
        return { ok: true, status: 200, text: async () => JSON.stringify(answer(`${agent.id} finished`)) };
      }, undefined, undefined, undefined, { retryBaseMs: 0 }),
      resolveEnv: async () => ({ ROAM_API_KEY: 'synthetic-not-a-key' }),
    });
    cleanup.push(async () => { await manager.stopAll(); manager.dispose(); bus.dispose(); });
    for (const id of ['architect', 'senior-dev', 'tester']) {
      manager.create(config(id, process.cwd())); await manager.start(id, { pin: 'take' });
    }
    const prepare = directPreparer(async () => { throw new Error('Disabled check must not execute'); }, NEUTRAL_SHELL);
    const notices = vi.fn();
    const engine = new WorkflowEngine(manager, bus, () => {}, {
      workspaceRoot: () => process.cwd(), notifyUser: notices,
      runChecks: async request => {
        const check = await runHostVerificationCheck({
          workspaceRoot: () => process.cwd(), agentSkills: () => [],
          readTeam: async () => ({ completionVerification: { mode: 'disabled' } }),
          configuration: () => ({ inspect: () => undefined } as any),
        }, {
          cwd: process.cwd(), roots: [process.cwd()],
          request: { kind: 'workflow', runId: request.runId, workflowDispatchId: request.workflowDispatchId },
          signal: request.signal, isCurrentRequest: () => request.isCurrent(),
          isTrusted: () => true, directoryAllowed: () => true, commandPolicy: () => new CommandPolicy('all'), prepare,
        });
        expect(check).toMatchObject({ kind: 'not-run', reason: 'disabled' });
        return { ok: false, check, required: false };
      },
    });
    cleanup.push(async () => engine.dispose());
    const run = await engine.run('feature-gated');
    await vi.waitFor(() => expect(run.status).toBe('completed'), SETTLED);
    const qa = bus.query({ type: 'task.assign' }).at(-1)!;
    const mark = run.context.__unverifiedGates as Array<{ after: string; reason: string }>;
    expect(mark).toEqual([{ after: 'code', reason: expect.any(String) }]);
    expect(qa.payload.context?.__unverifiedGates).toEqual(mark);
    expect(qaRequests).toHaveLength(1);
    expect(JSON.stringify(qaRequests[0])).toContain('__unverifiedGates');
    expect(JSON.stringify(qaRequests[0])).toContain(mark[0].reason);
    for (const input of [JSON.stringify(qaRequests[0]), JSON.stringify(qa.payload)]) {
      expect(input).not.toMatch(/lastGateReceipt|ignoredWorkflowResults|pinnedGates|__gates|__blockedReason|workflowPhase|heldReason/);
    }
    expect(run.context.qa_output).toBe('tester finished');
    expect(run.lastGateReceipt).toMatchObject({ ok: false, blocked: true, unverified: true });
    expect(run.context.__attempts).toBeUndefined();
    expect(notices).toHaveBeenCalledTimes(1); expect(prepare.runs).toHaveLength(0);
  });

  it('writes an artifact, fails its real check, retries with a fresh ID and no inherited selector, then checks and completes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-w1-'));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'verify.cjs'), `const fs=require('node:fs');
      const value=fs.readFileSync('artifact.txt','utf8');
      if(value!=='verified artifact'){ console.log('draft rejected'); process.exitCode=1; }
      else { fs.writeFileSync('checked.txt',value); console.log('artifact verified'); }`);
    const bus = new MessageBus(); const requests: unknown[] = []; const backendEvents: BackendEvent[] = [];
    const qaRequests: unknown[] = [];
    const bodies: Record<string, unknown[]> = {
      architect: [answer('design')],
      'senior-dev': [
        calls(['write_file', { path: 'artifact.txt', content: 'draft' }], ['select_workflow_branch', { label: 'rework' }]),
        answer('draft implementation'),
        calls(['write_file', { path: 'artifact.txt', content: 'verified artifact' }]), answer('fixed implementation'),
      ],
      tester: [answer('QA finished')],
    };
    const manager = new SessionManager(5, bus, {
      createBackend: agent => {
        const fetch: FetchFn = async (_url, init) => {
          requests.push(JSON.parse(init.body));
          if (agent.id === 'tester') qaRequests.push(JSON.parse(init.body));
          const body = bodies[agent.id].shift(); if (!body) throw new Error('Unexpected fixture request');
          return { ok: true, status: 200, text: async () => JSON.stringify(body) };
        };
        const backend = new OpenAICompatBackend(agent, fetch, undefined, undefined, undefined, { retryBaseMs: 0 });
        backend.onEvent(event => backendEvents.push(event)); return backend;
      },
      resolveEnv: async () => ({ ROAM_API_KEY: 'synthetic-not-a-key' }),
    });
    cleanup.push(async () => { await manager.stopAll(); manager.dispose(); });
    for (const id of Object.keys(bodies)) { manager.create(config(id, dir)); await manager.start(id, { pin: 'take' }); }
    const gateRequests: WorkflowCheckRequest[] = [];
    const prepare = directPreparer(async (command, opts) => {
      expect(command).toBe('node verify.cjs');
      return await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(dir, 'verify.cjs')], { cwd: opts.cwd, shell: false });
        let output = ''; child.stdout.on('data', part => { output += part; }); child.stderr.on('data', part => { output += part; });
        child.on('error', reject); child.on('exit', code => resolve({ code, output }));
      });
    }, NEUTRAL_SHELL);
    const tiers = new TierController({
      listAgents: () => manager.getAll().map(s => ({ id: s.id, role: s.config.role, providerId: 'roam' })),
      setModel: (id, model) => manager.setModel(id, model),
    });
    const snapshots: unknown[] = [];
    const engine: WorkflowEngine = new WorkflowEngine(manager, bus, () => { snapshots.push(structuredClone(engine.exportState())); }, {
      workspaceRoot: () => dir, tierController: tiers,
      runChecks: async request => {
        gateRequests.push(request);
        bus.send('senior-dev', 'workflow', 'task.complete', {
          instruction: 'ignored-report-marker', metadata: { workflowDispatchId: 'ignored-dispatch-marker' },
        }, 'normal', request.runId);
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
      },
    });
    const template = engine.getWorkflowTemplates().find(t => t.id === 'feature-gated')!;
    template.steps[1].branches = [{ label: 'rework', goto: 'code' }, { label: 'default', fallback: true, goto: 'qa' }];
    const run = await engine.run(template, {
      __gates: 'legacy gate definition marker', __lastGateReceipt: 'legacy command output marker',
      __ignoredWorkflowResults: 'legacy ignored results marker', __blockedReason: 'legacy recovery marker',
    });
    await vi.waitFor(() => expect(run.status).toBe('completed'), SETTLED);
    const assignments = bus.query({ type: 'task.assign' });
    // Both diagnostics exist before QA dispatch, but neither travels through the assignment or real model request.
    expect(qaRequests).toHaveLength(1);
    for (const modelInput of [JSON.stringify(qaRequests[0]), JSON.stringify(assignments.at(-1)?.payload)]) {
      for (const privateText of ['artifact verified', 'ignored-dispatch-marker', 'ignored-report-marker',
        '__lastGateReceipt', '__ignoredWorkflowResults', 'lastGateReceipt', 'ignoredWorkflowResults',
        'pinnedGates', '__gates', '__blockedReason', 'workflowPhase', 'heldReason', 'legacy command output marker',
        'legacy gate definition marker', 'legacy ignored results marker', 'legacy recovery marker', '__unverifiedGates']) {
        expect(modelInput).not.toContain(privateText);
      }
    }
    const codes = assignments.filter(m => m.payload.metadata?.step === 'code');
    expect(assignments.map(m => m.payload.metadata?.step)).toEqual(['design', 'code', 'code', 'qa']);
    expect(new Set(assignments.map(m => m.payload.metadata?.workflowDispatchId)).size).toBe(4);
    const codeResults = bus.query({ type: 'task.complete' }).filter(m => m.from === 'senior-dev'
      && codes.some(code => code.payload.metadata?.workflowDispatchId === m.payload.metadata?.workflowDispatchId));
    expect(codeResults.map(m => m.payload.metadata?.workflowBranchLabel)).toEqual(['rework', undefined]);
    expect(codeResults.map(m => m.payload.metadata?.workflowDispatchId)).toEqual(codes.map(m => m.payload.metadata?.workflowDispatchId));
    expect(gateRequests.map(r => r.workflowDispatchId)).toEqual(codes.map(m => m.payload.metadata?.workflowDispatchId));
    expect(run.context).toMatchObject({ code_output: 'fixed implementation', qa_output: 'QA finished', __attempts: { code: 2 } });
    expect(run.lastGateReceipt).toMatchObject({ dispatchId: codes[1].payload.metadata?.workflowDispatchId, ok: true, output: 'artifact verified\n' });
    expect(run.ignoredWorkflowResults).toHaveLength(2);
    expect(await fs.readFile(path.join(dir, 'artifact.txt'), 'utf8')).toBe('verified artifact');
    expect(await fs.readFile(path.join(dir, 'checked.txt'), 'utf8')).toBe('verified artifact');
    expect(snapshots.some(snapshot => (snapshot as any[]).some(s => s.workflowPhase === 'gate-pending'
      && s.completedWorkflowDispatchId === codes[0].payload.metadata?.workflowDispatchId))).toBe(true);
    expect(prepare.runs).toHaveLength(2); expect(requests).toHaveLength(6);
    expect(backendEvents.filter(e => e.kind === 'turn_complete')).toHaveLength(4);
  });

  it.each(['complete', 'partial', 'error'] as const)('accepts only the original dispatch for a %s outcome through SessionManager', async kind => {
    const { manager, bus, workers } = await scripted(); const runChecks = vi.fn(); const notices = vi.fn();
    const engine = new WorkflowEngine(manager, bus, () => {}, { runChecks, notifyUser: notices });
    const run = await engine.run('feature-gated'); const worker = workers.get('architect')!;
    const original = worker.turns[0]!.workflowDispatch!;
    const result = { text: 'retained report', isError: kind === 'error', responseOutcome: { kind: 'reply' },
      ...(kind === 'partial' ? { stop: { state: 'stopped', reason: 'step-safety-limit', steps: 1, lastActivity: 'unfinished' } } : {}) };
    // Missing and unknown host IDs remain visible, but leave the real running task untouched.
    for (const workflowDispatch of [undefined, { runId: run.id, dispatchId: 'unknown' }]) {
      worker.emit({ kind: 'turn_complete', result: { ...result, workflowDispatch } } as BackendEvent);
      expect(run.status).toBe('running'); expect(manager.get('architect')!.status).toBe('running');
    }
    const unmatched = bus.query().filter(m => m.payload.metadata?.workflowOutcomeUnmatched);
    expect(unmatched).toHaveLength(2);
    expect(unmatched.map(m => m.type)).toEqual(Array(2).fill(kind === 'partial' ? 'task.partial' : kind === 'error' ? 'system.error' : 'task.complete'));
    expect(run.ignoredWorkflowResults).toHaveLength(2); expect(notices).toHaveBeenCalledTimes(2);
    worker.end('retained report', { ...result, workflowDispatch: original }); await tick();
    expect(run.status).toBe(kind === 'partial' ? 'paused' : kind === 'error' ? 'failed' : 'running');
    expect(bus.query({ type: 'task.assign' })).toHaveLength(kind === 'complete' ? 2 : 1);
    expect(runChecks).not.toHaveBeenCalled();
    if (kind !== 'error') expect(run.context.design_output).toBe('retained report');
    if (kind === 'complete') {
      // A late duplicate cannot terminate or complete the next assignment, even on the same backend instance.
      worker.end('duplicate A', { workflowDispatch: original }); await tick();
      expect(run.currentStep).toBe('code'); expect(run.context.code_output).toBeUndefined();
      expect(bus.query({ type: 'task.assign' })).toHaveLength(2);
    }
  });

  it('isolates a revisited step and a late selector closure; an unselected new dispatch takes its default immediately', async () => {
    const { manager, bus, workers } = await scripted(); const engine = new WorkflowEngine(manager, bus);
    const template: WorkflowTemplate = { id: 'visit', name: 'visit', description: '', steps: [
      { id: 'code', from: 'pm', to: 'senior-dev', action: 'code', autoTransition: true,
        branches: [{ label: 'again', goto: 'code' }, { label: 'default', fallback: true, goto: 'done' }] },
      { id: 'done', from: 'senior-dev', to: 'tester', action: 'done', autoTransition: false },
    ] };
    const run = await engine.run(template); const worker = workers.get('senior-dev')!;
    const first = worker.turns[0]!.workflowDispatch!;
    const tools = new WorkspaceTools(process.cwd(), new Set(), 'senior-dev');
    tools.setWorkflowBranchLabels(['again'], first.dispatchId); const lateA = tools.captureWorkflowBranchSelector();
    expect(lateA('again').status).toBe('success');
    worker.end('visit A', { workflowBranchLabel: tools.takeWorkflowBranchLabel(first.dispatchId) }); await tick();
    const second = worker.turns[1]!.workflowDispatch!; expect(second.dispatchId).not.toBe(first.dispatchId);
    tools.setWorkflowBranchLabels(['again'], second.dispatchId);
    expect(lateA('again').status).toBe('failed');
    expect(tools.takeWorkflowBranchLabel(first.dispatchId)).toBeUndefined();
    worker.end('stale A', { workflowDispatch: first, workflowBranchLabel: 'again' });
    expect(run.context.code_output).toBe('visit A'); expect(worker.turns).toHaveLength(2);
    worker.end('visit B', { workflowBranchLabel: tools.takeWorkflowBranchLabel(second.dispatchId) }); await tick();
    expect(run.currentStep).toBe('done'); expect(workers.get('tester')!.turns).toHaveLength(1);
    workers.get('tester')!.end('finished'); expect(run.status).toBe('completed');
    expect(bus.query({ type: 'task.assign' }).map(m => m.payload.metadata?.step)).toEqual(['code', 'code', 'done']);
  });

  it('a superseded pending check cannot retain a receipt, pause B, apply tiers, count retries or enqueue work', async () => {
    const { manager, workers, bus } = await scripted(); let finish!: (r: { ok: boolean; blocked: boolean; output: string }) => void;
    let request!: WorkflowCheckRequest; const tiers = vi.fn();
    const engine = new WorkflowEngine(manager, bus, () => {}, {
      workspaceRoot: () => process.cwd(), tierController: { applyTiers: tiers } as unknown as TierController,
      runChecks: r => { request = r; return new Promise(resolve => { finish = resolve; }); },
    });
    const run = await engine.run('feature-gated'); workers.get('architect')!.end('designed'); await tick();
    workers.get('senior-dev')!.end('A implemented'); await tick(); expect(request.isCurrent()).toBe(true);
    workers.get('senior-dev')!.end('duplicate A'); await tick();
    expect(run.context.code_output).toBe('A implemented'); expect(request.isCurrent()).toBe(true);
    expect(run.workflowPhase).toBe('gate-pending');
    // Inject a newer visit at the production dispatch boundary while the check promise remains pending.
    // There is no public supersede control in W1; W2 recovery will use this same boundary.
    (engine as any).dispatch(run, run.config.steps[1]);
    const newer = run.workflowDispatchId; expect(request.isCurrent()).toBe(false); expect(request.signal.aborted).toBe(true);
    finish({ ok: false, blocked: true, output: 'old check' }); await tick();
    expect(run.status).toBe('running'); expect(run.workflowDispatchId).toBe(newer); expect(run.workflowPhase).toBe('assignment');
    expect(run.context.__attempts).toBeUndefined(); expect(run.context.__blockedReason).toBeUndefined();
    expect(run.lastGateReceipt).toBeUndefined(); expect(tiers).not.toHaveBeenCalled();
    expect(bus.query({ type: 'task.assign' })).toHaveLength(3);
  });

  it.each(['workspace-blocked', 'stop', 'process-exit'] as const)('keeps assignment identity on the host %s error path', async mode => {
    let available = true;
    const { manager, workers, bus } = await scripted({ workspaceAvailable: () => available });
    const engine = new WorkflowEngine(manager, bus);
    available = mode !== 'workspace-blocked';
    const run = await engine.run('bug-fix');
    if (mode === 'stop') await manager.stop('senior-dev');
    if (mode === 'process-exit') workers.get('senior-dev')!.emit({ kind: 'exit', code: 1 });
    await vi.waitFor(() => expect(run.status).toBe('failed'), SETTLED);
    const outcome = bus.query({ type: 'system.error' }).find(m => m.correlationId === run.id)!;
    const assignment = bus.query({ type: 'task.assign' })[0];
    expect(outcome.payload.metadata?.workflowDispatchId).toBe(assignment.payload.metadata?.workflowDispatchId);
    expect(bus.query({ type: 'task.assign' })).toHaveLength(1);
  });

  it('keeps queued assignment identity when lazy start is refused', async () => {
    const bus = new MessageBus();
    const manager = new SessionManager(3, bus, {
      createBackend: agent => new ScriptedWorker(agent), resolveEnv: async () => { throw new Error('fixture missing environment'); },
    });
    cleanup.push(async () => { await manager.stopAll(); manager.dispose(); });
    for (const id of ['senior-dev', 'tester']) manager.create(config(id, process.cwd()));
    const engine = new WorkflowEngine(manager, bus); const run = await engine.run('bug-fix');
    await vi.waitFor(() => expect(run.status).toBe('failed'), SETTLED);
    const error = bus.query({ type: 'system.error' }).find(m => m.correlationId === run.id)!;
    expect(error.payload.metadata).toMatchObject({ startRefused: true, workflowDispatchId: run.workflowDispatchId });
  });

  it('carries the API assignment snapshot through a provider exception without advancing', async () => {
    const bus = new MessageBus();
    const manager = new SessionManager(3, bus, {
      createBackend: agent => new OpenAICompatBackend(agent, async () => { throw new Error('fixture provider failure'); },
        undefined, undefined, undefined, { maxRetries: 0, retryBaseMs: 0 }),
      resolveEnv: async () => ({ ROAM_API_KEY: 'synthetic-not-a-key' }),
    });
    cleanup.push(async () => { await manager.stopAll(); manager.dispose(); });
    for (const id of ['senior-dev', 'tester']) { manager.create(config(id, process.cwd())); await manager.start(id, { pin: 'take' }); }
    const engine = new WorkflowEngine(manager, bus); const run = await engine.run('bug-fix');
    await vi.waitFor(() => expect(run.status).toBe('failed'), SETTLED);
    const error = bus.query({ type: 'system.error' }).find(m => m.correlationId === run.id)!;
    expect(error.payload.metadata?.workflowDispatchId).toBe(run.workflowDispatchId);
    expect(bus.query({ type: 'task.assign' })).toHaveLength(1);
  });
});
