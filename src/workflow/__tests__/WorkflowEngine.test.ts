import { describe, it, expect, vi } from 'vitest';
import { WorkflowEngine, type WorkflowCheckRequest } from '../WorkflowEngine';
import type { VerificationCheckOutcome } from '../../backend/CompletionVerificationCheck';
import { LEGACY_FALLBACK_BRANCH_LABEL } from '../GatedWorkflow';
import { MessageBus } from '../../bus/MessageBus';
import { SessionManager } from '../../session/SessionManager';
import { TierController } from '../TierController';
import { Message, SessionInfo, WorkflowConfig } from '../../types';

/** Minimal SessionManager stub: every role/id resolves to an agent whose id == the ref. */
function stubSessionManager(): SessionManager {
  return {
    resolveByRoleOrId: (ref: string) => ({ id: ref, config: { role: ref, backend: 'openai-compat' } } as unknown as SessionInfo),
  } as unknown as SessionManager;
}

/** Scripted worker replies copy the dispatched host metadata, as SessionManager does in production. */
function reply(bus: MessageBus, ...args: Parameters<MessageBus['send']>): Message {
  const [from, to, type, payload, priority, correlationId] = args;
  const assignment = bus.query({ type: 'task.assign' }).filter(m => m.correlationId === correlationId).at(-1);
  return bus.send(from, to, type, { ...payload, metadata: {
    ...payload.metadata, ...(assignment ? { workflowDispatchId: assignment.payload.metadata?.workflowDispatchId } : {}),
  } }, priority, correlationId);
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function authoringStore(initial: WorkflowConfig[] = []) {
  let workflows = [...initial];
  return {
    store: {
      loadTeamConfig: async () => ({ workflows }),
      saveCustomWorkflows: async (next: WorkflowConfig[]) => { workflows = [...next]; },
    },
    workflows: () => workflows,
  };
}

describe('WorkflowEngine L3 recovery (P1#5)', () => {
  it('runs a template, advances on task.complete, and notifies onChange', async () => {
    const bus = new MessageBus();
    const changes: number[] = [];
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => changes.push(1));

    const assigns: Message[] = [];
    bus.onType('task.assign', (m) => assigns.push(m));

    const instance = await engine.run('bug-fix', { request: 'fix it' });
    expect(instance.status).toBe('running');
    expect(assigns).toHaveLength(1); // first step dispatched

    // Complete step 1 for THIS instance (correlationId = instance.id) -> step 2 dispatched.
    reply(bus, 'senior-dev', 'pm', 'task.complete', { instruction: 'fixed' }, 'normal', instance.id);
    expect(assigns).toHaveLength(2);
    expect(changes.length).toBeGreaterThan(0);
  });

  it('retains a partial step report, pauses, and dispatches no gate or next step', async () => {
    const bus = new MessageBus();
    let gateCalls = 0;
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, {
      runChecks: async () => { gateCalls++; return { ok: true }; },
    });
    const assigns: Message[] = [];
    bus.onType('task.assign', (message) => assigns.push(message));

    const instance = await engine.run('feature-gated', { request: 'feature' });
    reply(bus, 'architect', 'pm', 'task.partial', {
      instruction: 'Architecture findings so far.',
      metadata: { completionState: 'partial', unfinishedActivity: 'Finish the risk table.' },
    }, 'normal', instance.id);

    expect(engine.getWorkflow(instance.id)).toMatchObject({
      status: 'paused',
      context: {
        design_output: 'Architecture findings so far.',
        design_unfinishedActivity: 'Finish the risk table.',
      },
    });
    expect(assigns).toHaveLength(1);
    expect(gateCalls).toBe(0);
  });

  it('exportState returns only running instances and restore re-issues the current step', async () => {
    const busA = new MessageBus();
    const engineA = new WorkflowEngine(stubSessionManager(), busA);
    const instance = await engineA.run('feature-implement', { request: 'feature' });

    const persisted = engineA.exportState();
    expect(persisted).toHaveLength(1);
    expect(persisted[0].status).toBe('running');
    expect(persisted[0].id).toBe(instance.id);

    // Simulate a reload: a fresh engine restores the persisted instance and resumes its step.
    const busB = new MessageBus();
    const engineB = new WorkflowEngine(stubSessionManager(), busB);
    const reissued: Message[] = [];
    busB.onType('task.assign', (m) => reissued.push(m));

    engineB.restore(persisted);
    expect(reissued).toHaveLength(1);
    expect(reissued[0].correlationId).toBe(instance.id);
    // And it can still advance to completion on the restored engine.
    reply(busB, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', instance.id);
    expect(reissued.length).toBe(2);
  });

  it('does not restore finished or already-active instances', async () => {
    const bus = new MessageBus();
    const engine = new WorkflowEngine(stubSessionManager(), bus);
    const reissued: Message[] = [];
    bus.onType('task.assign', (m) => reissued.push(m));

    engine.restore([
      { id: 'done', status: 'completed', config: { id: 'x', name: 'x', steps: [] }, startedAt: '', context: {} },
    ]);
    expect(reissued).toHaveLength(0);
  });
});

describe('WorkflowEngine gated workflow (P2)', () => {
  const binding = { workspaceId: 'workspace-A', policyDigest: 'digest', source: 'team-document' as const, teamKind: 'software' as const };
  const verificationContext = { binding, source: 'team-document' as const };

  it.each(['disabled', 'configuration-invalid', 'not-applicable', 'policy-stale', 'approval-required', 'policy-blocked', 'spawn-failed', 'outcome-unknown'] as const)(
    'typed %s pauses without spending implementation attempts or changing tiers', async reason => {
      const check: VerificationCheckOutcome = reason === 'outcome-unknown'
        ? { ...verificationContext, kind: 'outcome-unknown', command: 'npm test', output: 'unconfirmed stop' }
        : { ...verificationContext, kind: 'not-run', reason, detail: `obstacle: ${reason}` };
      const bus = new MessageBus();
      const tiers = vi.fn();
      const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, {
        tierController: { applyTiers: tiers } as unknown as TierController,
        runChecks: async () => ({ ok: true, check }), // Contradictory legacy boolean must not win.
      });
      const assigns: Message[] = [];
      bus.onType('task.assign', message => assigns.push(message));
      const run = await engine.run('feature-gated');
      reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', run.id);
      reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'implemented' }, 'normal', run.id);
      await flush();
      expect(run.status).toBe('paused'); expect(run.context.__attempts).toBeUndefined();
      expect(run.context.__blockedReason).toContain(reason === 'outcome-unknown' ? 'unconfirmed stop' : reason);
      expect(tiers).not.toHaveBeenCalled(); expect(assigns).toHaveLength(2);
    },
  );

  it('captures the original run and workspace, coalesces duplicate completions and aborts on cancellation', async () => {
    const bus = new MessageBus(); let request: WorkflowCheckRequest | undefined;
    let finish!: (result: { ok: boolean }) => void;
    const pending = new Promise<{ ok: boolean }>(resolve => { finish = resolve; });
    const runChecks = vi.fn((context: WorkflowCheckRequest) => { request = context; return pending; });
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, { workspaceRoot: () => '/workspace', runChecks });
    const run = await engine.run('feature-gated');
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', run.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'implemented' }, 'normal', run.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'duplicate' }, 'normal', run.id);
    expect(runChecks).toHaveBeenCalledTimes(1);
    expect(request).toMatchObject({ runId: run.id, workspaceRoot: '/workspace' });
    expect(request!.isCurrent()).toBe(true);
    engine.cancel(run.id);
    expect(request!.signal.aborted).toBe(true); expect(request!.isCurrent()).toBe(false);
    finish({ ok: true }); await flush();
    expect(run.status).toBe('cancelled'); expect(run.context.__attempts).toBeUndefined();
  });

  it('a workspace switch during a pending gate cannot advance the old workflow', async () => {
    const bus = new MessageBus(); let root = '/A'; let finish!: (result: { ok: boolean }) => void;
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, {
      workspaceRoot: () => root, runChecks: () => new Promise(resolve => { finish = resolve; }),
    });
    const run = await engine.run('feature-gated');
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', run.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'implemented' }, 'normal', run.id);
    root = '/B'; finish({ ok: true }); await flush();
    expect(run.status).toBe('paused'); expect(run.context.__attempts).toBeUndefined();
    expect(run.context.__blockedReason).toContain('workspace changed');
  });

  it('an exception from the host check is an unobserved outcome, not an implementation failure', async () => {
    const bus = new MessageBus();
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, {
      runChecks: async () => { throw new Error('private host failure'); },
    });
    const run = await engine.run('feature-gated');
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', run.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'implemented' }, 'normal', run.id);
    await flush();
    expect(run.status).toBe('paused'); expect(run.context.__attempts).toBeUndefined();
    expect(run.context.__blockedReason).not.toContain('private host failure');
  });
  it('does not dispatch after cancellation while an asynchronous gate is pending', async () => {
    const bus = new MessageBus();
    let settleGate: ((result: { ok: boolean }) => void) | undefined;
    const gatePending = new Promise<{ ok: boolean }>((resolve) => { settleGate = resolve; });
    const engine = new WorkflowEngine(
      stubSessionManager(),
      bus,
      () => {},
      { runChecks: () => gatePending },
    );
    const assigns: Message[] = [];
    bus.onType('task.assign', (message) => assigns.push(message));

    const instance = await engine.run('feature-gated', {});
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', instance.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'implemented' }, 'normal', instance.id);
    expect(assigns).toHaveLength(2);

    engine.cancel(instance.id);
    settleGate?.({ ok: false });
    await flush();

    expect(engine.getWorkflow(instance.id)?.status).toBe('cancelled');
    expect(assigns).toHaveLength(2);
  });

  it('on gate fail escalates the dev tier and retries; on pass drops to economy and advances', async () => {
    const bus = new MessageBus();
    const models = new Map<string, string>([['senior-dev', 'deepseek-v4-pro']]);
    const tier = new TierController(
      {
        listAgents: () => [{ id: 'senior-dev', role: 'senior-dev', providerId: 'roam' }],
        setModel: (id, m) => { if (models.get(id) === m) { return false; } models.set(id, m); return true; },
      }
    );

    let checkCalls = 0;
    const runChecks = async () => ({ ok: ++checkCalls >= 2 }); // fail first, pass second

    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, { tierController: tier, runChecks });

    const assigns: Message[] = [];
    bus.onType('task.assign', (m) => assigns.push(m));

    const inst = await engine.run('feature-gated', { request: 'feature' });
    // design dispatched
    expect(assigns.at(-1)!.to).toBe('architect');
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', inst.id);
    // code dispatched
    expect(assigns.at(-1)!.to).toBe('senior-dev');

    // complete code -> gate runs runChecks (#1 fail) -> escalate to premium + retry code
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'v1' }, 'normal', inst.id);
    await flush();
    expect(models.get('senior-dev')).toBe('claude-opus-5-5'); // escalated
    expect(assigns.at(-1)!.to).toBe('senior-dev'); // retried the code step

    // complete code again -> runChecks (#2 pass) -> drop to economy + advance to qa
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'v2' }, 'normal', inst.id);
    await flush();
    expect(models.get('senior-dev')).toBe('claude-haiku-5-5'); // onPass economy
    expect(assigns.at(-1)!.to).toBe('tester'); // advanced to qa step

    // finish qa
    reply(bus, 'tester', 'senior-dev', 'task.complete', { instruction: 'qa ok' }, 'normal', inst.id);
    await flush();
    expect(engine.getWorkflow(inst.id)!.status).toBe('completed');
  });

  it('routes via a matching branch (loop) then exits via the else branch', async () => {
    const bus = new MessageBus();
    const engine = new WorkflowEngine(stubSessionManager(), bus);
    const assigns: Message[] = [];
    bus.onType('task.assign', (m) => assigns.push(m));

    // code -> review; review loops back to code while result says "fail", else proceeds to done.
    const template = {
      id: 'loop-demo', name: 'Loop', description: '',
      steps: [
        { id: 'code', from: 'pm', to: 'senior-dev', action: 'implement', autoTransition: true },
        {
          id: 'review', from: 'senior-dev', to: 'reviewer', action: 'review', autoTransition: true,
          branches: [{ label: 'fail', goto: 'code' }, { label: 'pass', goto: 'done' }],
        },
        { id: 'done', from: 'reviewer', to: 'tester', action: 'ship', autoTransition: true },
      ],
    };

    const inst = await engine.run(template, {});
    reply(bus, 'senior-dev', 'pm', 'task.complete', { instruction: 'v1' }, 'normal', inst.id); // code done -> review
    expect(assigns.at(-1)!.to).toBe('reviewer');
    reply(bus, 'reviewer', 'senior-dev', 'task.complete', { instruction: 'not approved', metadata: { workflowBranchLabel: 'fail' } }, 'normal', inst.id); // loop back to code
    expect(assigns.at(-1)!.to).toBe('senior-dev');
    reply(bus, 'senior-dev', 'pm', 'task.complete', { instruction: 'v2' }, 'normal', inst.id); // code -> review again
    expect(assigns.at(-1)!.to).toBe('reviewer');
    reply(bus, 'reviewer', 'senior-dev', 'task.complete', { instruction: 'looks good', metadata: { workflowBranchLabel: 'pass' } }, 'normal', inst.id); // selected label -> done
    expect(assigns.at(-1)!.to).toBe('tester');
    reply(bus, 'tester', 'reviewer', 'task.complete', { instruction: 'shipped' }, 'normal', inst.id);
    expect(engine.getWorkflow(inst.id)!.status).toBe('completed');
  });

  // A pre-0.9.70 team file's unconditional branch survives as a fallback. It must route, but it must never
  // appear in the vocabulary the agent is offered, or the agent could select the host's own reserved token.
  it('routes a migrated unconditional branch without ever offering it to the agent', async () => {
    const bus = new MessageBus();
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {});
    const assigns: Message[] = [];
    bus.onType('task.assign', (m) => assigns.push(m));

    const template = {
      id: 'legacy-demo', name: 'Legacy', description: '',
      steps: [
        { id: 'code', from: 'pm', to: 'senior-dev', action: 'implement', autoTransition: true },
        {
          id: 'review', from: 'senior-dev', to: 'reviewer', action: 'review', autoTransition: true,
          // Exactly what the pre-0.9.70 editor wrote: one labelled branch and one unconditional branch.
          branches: [{ label: 'pass', goto: 'done' }, { goto: 'code' }],
        },
        { id: 'done', from: 'reviewer', to: 'tester', action: 'ship', autoTransition: true },
      ],
    } as unknown as WorkflowConfig;

    const inst = await engine.run(template, {});
    reply(bus, 'senior-dev', 'pm', 'task.complete', { instruction: 'v1' }, 'normal', inst.id);
    expect(assigns.at(-1)!.to).toBe('reviewer');

    const offered = assigns.at(-1)!.payload.workflowBranchLabels;
    expect(offered).toEqual(['pass']);
    expect(offered).not.toContain(LEGACY_FALLBACK_BRANCH_LABEL);

    // No label selected: the old "always" branch still routes back to code.
    reply(bus, 'reviewer', 'senior-dev', 'task.complete', { instruction: 'needs work' }, 'normal', inst.id);
    expect(assigns.at(-1)!.to).toBe('senior-dev');

    // The declared label still wins over it.
    reply(bus, 'senior-dev', 'pm', 'task.complete', { instruction: 'v2' }, 'normal', inst.id);
    reply(bus, 'reviewer', 'senior-dev', 'task.complete', { instruction: 'ok', metadata: { workflowBranchLabel: 'pass' } }, 'normal', inst.id);
    expect(assigns.at(-1)!.to).toBe('tester');
  });

  it('pauses with guidance (no tier escalation/retry) when the gate check is blocked by policy', async () => {
    const bus = new MessageBus();
    const models = new Map<string, string>([['senior-dev', 'deepseek-v4-pro']]);
    const tier = new TierController({
      listAgents: () => [{ id: 'senior-dev', role: 'senior-dev', providerId: 'roam' }],
      setModel: (id, m) => { if (models.get(id) === m) { return false; } models.set(id, m); return true; },
    });
    // run_checks can't run (e.g. command execution disabled) -> blocked, not a quality failure.
    const runChecks = async () => ({ ok: false, blocked: true });
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, { tierController: tier, runChecks });

    const inst = await engine.run('feature-gated', {});
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'd' }, 'normal', inst.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'v1' }, 'normal', inst.id);
    await flush();

    const wf = engine.getWorkflow(inst.id)!;
    expect(wf.status).toBe('paused');
    expect(String(wf.context.__blockedReason)).toContain('unode.commandApproval');
    expect(models.get('senior-dev')).toBe('deepseek-v4-pro'); // no escalation — it wasn't a failure
  });

  it('pauses for a human once gate retries are exhausted', async () => {
    const bus = new MessageBus();
    const runChecks = async () => ({ ok: false }); // always fails
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, { runChecks });

    const inst = await engine.run('feature-gated', { request: 'x' });
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'd' }, 'normal', inst.id);
    // code fails maxRetries(2)+1 times -> paused
    for (let i = 0; i < 3; i++) {
      reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: `v${i}` }, 'normal', inst.id);
      await flush();
    }
    expect(engine.getWorkflow(inst.id)!.status).toBe('paused');
  });
});

describe('WorkflowEngine authoring API (E4)', () => {
  const custom: WorkflowConfig = {
    id: 'custom-branch',
    name: 'Custom Branch',
    description: 'Custom workflow',
    steps: [
      { id: 'code', from: 'pm', to: 'senior-dev', action: 'Code', autoTransition: true },
      {
        id: 'review',
        from: 'senior-dev',
        to: 'reviewer',
        action: 'Review',
        autoTransition: true,
        branches: [{ label: 'fail', goto: 'code' }, { label: 'pass', goto: 'done' }],
      },
      { id: 'done', from: 'reviewer', to: 'tester', action: 'Done', autoTransition: true },
    ],
  };

  it('rejects workflows with branch gotos outside the same workflow', async () => {
    const fake = authoringStore();
    const engine = new WorkflowEngine(stubSessionManager(), new MessageBus(), () => {}, {}, fake.store);

    const result = await engine.saveWorkflow({
      ...custom,
      id: 'bad-goto',
      steps: [{ id: 'only', from: 'pm', to: 'dev', action: 'x', autoTransition: true, branches: [{ label: 'missing', goto: 'missing' }] }],
    });

    expect(result).toEqual({ ok: false, error: 'Branch on step "only" points to unknown step "missing".' });
    expect(fake.workflows()).toEqual([]);
  });

  it('persists valid branch workflows and returns them from listWorkflows', async () => {
    const fake = authoringStore();
    const engine = new WorkflowEngine(stubSessionManager(), new MessageBus(), () => {}, {}, fake.store);

    await expect(engine.saveWorkflow(custom)).resolves.toEqual({ ok: true });

    expect(fake.workflows()).toEqual([custom]);
    const listed = await engine.listWorkflows();
    expect(listed.find((w) => w.id === 'custom-branch')).toMatchObject({
      name: 'Custom Branch',
      builtin: false,
    });
    expect(listed.find((w) => w.id === 'feature-implement')).toMatchObject({ builtin: true });
  });

  it('deletes custom workflows from the authored list', async () => {
    const fake = authoringStore([custom]);
    const engine = new WorkflowEngine(stubSessionManager(), new MessageBus(), () => {}, {}, fake.store);

    await engine.deleteWorkflow('custom-branch');

    expect(fake.workflows()).toEqual([]);
  });

  it('refuses to overwrite built-in workflow ids', async () => {
    const fake = authoringStore();
    const engine = new WorkflowEngine(stubSessionManager(), new MessageBus(), () => {}, {}, fake.store);

    const result = await engine.saveWorkflow({ ...custom, id: 'feature-implement' });

    expect(result.ok).toBe(false);
    expect((result as any).error).toContain('built-in');
    expect(fake.workflows()).toEqual([]);
  });

  it('returns defensive copies of built-in templates, steps, and gates', () => {
    const engine = new WorkflowEngine(stubSessionManager(), new MessageBus());
    const returned = engine.getWorkflowTemplates();
    const gated = returned.find((workflow) => workflow.id === 'feature-gated')!;

    gated.name = 'mutated';
    gated.steps[0].action = 'mutated';
    gated.gates![0].after = 'mutated';
    gated.gates![0].onPass!['senior-dev'] = 'premium';
    gated.gates![0].onFail!.setTier!['senior-dev'] = 'economy';

    const fresh = engine.getWorkflowTemplates().find((workflow) => workflow.id === 'feature-gated')!;
    expect(fresh.name).toBe('Feature (Gated, cost-optimized)');
    expect(fresh.steps[0].action).toBe('Design the feature + public contracts');
    expect(fresh.gates![0]).toMatchObject({
      after: 'code',
      onPass: { 'senior-dev': 'economy' },
      onFail: { setTier: { 'senior-dev': 'premium' } },
    });
  });
});

// v0.9.99 (B20): an objective gate whose check could not run, or whose outcome is unknown, no longer pauses the
// workflow when the policy does not require the check. The workflow continues, the gate is recorded as unverified
// (never a pass: no pass tiers, no attempt), and the user is told. Failed, required, stale and invalid still hold.
describe('WorkflowEngine unverified gate continuation (v0.9.99)', () => {
  const binding = { workspaceId: 'workspace-A', policyDigest: 'digest', source: 'team-document' as const, teamKind: 'software' as const };
  const context = { binding, source: 'team-document' as const };
  type Reason = 'disabled' | 'configuration-invalid' | 'not-applicable' | 'policy-stale' | 'approval-required' | 'policy-blocked' | 'spawn-failed' | 'outcome-unknown';
  const outcome = (reason: Reason): VerificationCheckOutcome => reason === 'outcome-unknown'
    ? { ...context, kind: 'outcome-unknown', command: 'npm test', output: 'unconfirmed stop' }
    : { ...context, kind: 'not-run', reason, detail: `The check did not run: ${reason}.` };

  async function gated(check: VerificationCheckOutcome, required: boolean | undefined) {
    const bus = new MessageBus();
    const tiers = vi.fn();
    const notifyUser = vi.fn();
    const engine = new WorkflowEngine(stubSessionManager(), bus, () => {}, {
      tierController: { applyTiers: tiers } as unknown as TierController,
      runChecks: async () => ({ ok: false, check, ...(required === undefined ? {} : { required }) }),
      notifyUser,
    });
    const assigns: Message[] = [];
    bus.onType('task.assign', message => assigns.push(message));
    const run = await engine.run('feature-gated');
    reply(bus, 'architect', 'pm', 'task.complete', { instruction: 'designed' }, 'normal', run.id);
    reply(bus, 'senior-dev', 'architect', 'task.complete', { instruction: 'implemented' }, 'normal', run.id);
    await flush();
    return { run, assigns, tiers, notifyUser };
  }

  it.each(['disabled', 'not-applicable', 'approval-required', 'policy-blocked', 'spawn-failed', 'outcome-unknown'] as const)(
    'a %s check under a policy that does not require it continues to the next step, marked unverified', async reason => {
      const { run, assigns, tiers, notifyUser } = await gated(outcome(reason), false);
      expect(run.status).toBe('running');
      expect(assigns.map(message => message.payload.metadata?.step)).toEqual(['design', 'code', 'qa']);
      expect(run.context.__unverifiedGates).toEqual([{ after: 'code', reason: reason === 'outcome-unknown' ? 'unconfirmed stop' : `The check did not run: ${reason}.` }]);
      expect(assigns.at(-1)?.payload.context?.__unverifiedGates).toEqual(run.context.__unverifiedGates);
      expect(run.context.__blockedReason).toBeUndefined();
      expect(run.context.__attempts).toBeUndefined();
      expect(tiers).not.toHaveBeenCalled();
      expect(notifyUser).toHaveBeenCalledTimes(1);
      expect(notifyUser.mock.calls[0][0]).toMatch(/^Workflow "Feature \(Gated, cost-optimized\)" continued after step "code" without a verified check: .*Run the project's checks yourself before you rely on the result\.$/);
    });

  it.each([true, undefined])('a check the policy requires (required=%s) still pauses', async required => {
    const { run, assigns, notifyUser } = await gated(outcome('spawn-failed'), required);
    expect(run.status).toBe('paused');
    expect(assigns).toHaveLength(2);
    expect(run.context.__unverifiedGates).toBeUndefined();
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it.each(['policy-stale', 'configuration-invalid'] as const)('a %s check is not "could not run": it pauses', async reason => {
    const { run, assigns } = await gated(outcome(reason), false);
    expect(run.status).toBe('paused');
    expect(assigns).toHaveLength(2);
  });

  it('a failed check is not unverified: it takes the retry path with the escalation tiers', async () => {
    const failed: VerificationCheckOutcome = { ...context, kind: 'failed', command: 'npm test', reason: 'exit-nonzero', output: 'FAIL' };
    const { run, assigns, tiers, notifyUser } = await gated(failed, false);
    expect(run.status).toBe('running');
    expect(assigns.map(message => message.payload.metadata?.step)).toEqual(['design', 'code', 'code']);
    expect(run.context.__attempts).toEqual({ code: 1 });
    expect(tiers).toHaveBeenCalledWith({ 'senior-dev': 'premium' });
    expect(run.context.__unverifiedGates).toBeUndefined();
    expect(notifyUser).not.toHaveBeenCalled();
  });
});
