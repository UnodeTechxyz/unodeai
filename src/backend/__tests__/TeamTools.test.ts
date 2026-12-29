import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  CANDIDATE_SNAPSHOT_HEADER, TeamTools, TeamToolsOptions, TeamView, TeamRosterEntry, aggregateDelegationFacts, candidateSnapshot,
  classifyDelegationEvidence, formatDelegationEvidence, undecidedFindingsRefusal, taskScopeForBackend,
} from '../TeamTools';
import { directPreparer } from './shellFixtures';
import { summarizeToolResult } from '../toolSummary';
import { MessageBus } from '../../bus/MessageBus';
import { Message } from '../../types';
import { CommandPolicy } from '../CommandPolicy';
import { TaskClaimRegistry } from '../TaskClaimRegistry';
import { resetShellCommandGateWarningsForTest } from '../ShellCommandGate';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { compileTaskContract, TaskInputResolver } from '../TaskContract';
import type { VerificationPlan } from '../VerificationPlan';
import { join } from 'path';
import { RunLedger } from '../../observability/RunLedger';
import { projectReviewLoop, reviewLoopSection } from '../../observability/ReviewLoopProjection';
import type { VerificationCheckOutcome } from '../CompletionVerificationCheck';

const commandExitPlan: VerificationPlan = {
  sensors: ['command-exit-zero'],
  noneApplies: 'report-no-applicable-sensor',
};

function taskContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    objective: 'Complete the declared task.',
    expected_deliverable: 'Return the concrete result.',
    effects: { read_files: [], expected_file_effect: 'none' },
    inputs: [],
    constraints: [],
    dependencies: [],
    required_capabilities: { version: 1, capabilities: [] },
    execution_strategy: 'delegate-required',
    ...overrides,
  };
}

function taskInputResolver(): TaskInputResolver {
  return new TaskInputResolver(new ContentAssetStore(), process.cwd());
}

const roster = [
  { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
  {
    id: 'dev', role: 'senior-dev', name: 'Dev', status: 'idle',
    capabilities: { read: true, write: true, shell: true, verificationSensors: ['command-exit-zero', 'run-checks'], toolFamilies: ['read', 'write', 'execute'], backend: 'openai-compat', taskScope: 'per-turn' as const },
  },
  { id: 'tester', role: 'tester', name: 'Tester', status: 'idle' },
];

const view: TeamView = {
  list: () => roster,
  preflightTaskScope: () => undefined,
  resolve: (ref) => {
    if (ref === 'dev' || ref === 'senior-dev') { return { id: 'dev' }; }
    if (ref === 'tester') { return { id: 'tester' }; }
    if (ref === 'pm') { return { id: 'pm' }; }
    return undefined;
  },
};

describe('TeamTools (PM coordinator)', () => {
  it('saves recovery intent before collect hands back a result; competing collectors do not both deliver it', async () => {
    let release!: () => void; let entered!: () => void;
    const saving = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const delivered = vi.fn();
    const team = new TeamTools('pm', view, new MessageBus(), {
      recoveredAsyncResults: [{ handle: 'recovered', ref: 'dev', text: 'exact answer' }],
      prepareAsyncResultDelivery: async () => { entered(); await saving; }, onAsyncResultDelivered: delivered,
    });
    let finished = false;
    const first = team.run('collect_ready_tasks', {}).then(value => { finished = true; return value; });
    await reached; expect(finished).toBe(false);
    const second = team.run('collect_ready_tasks', {}); release();
    expect(await first).toContain('exact answer'); expect(await second).not.toContain('exact answer');
    expect(delivered).toHaveBeenCalledExactlyOnceWith('recovered', 'collect-ready', undefined);
  });

  it.each(['rm -rf .', 'echo hello'])('run_checks shows one Disabled refusal for %s and never asks or executes', async verifyCommand => {
    const onCommandBlocked = vi.fn(); const requestApproval = vi.fn(); const execute = vi.fn();
    const t = new TeamTools('pm', view, new MessageBus(), { cwd: process.cwd(), verifyCommand,
      commandPolicy: new CommandPolicy('none'), onCommandBlocked, requestApproval,
      prepareCommand: directPreparer(execute) });
    await t.run('run_checks', {});
    expect(execute).not.toHaveBeenCalled(); expect(requestApproval).not.toHaveBeenCalled();
    expect(onCommandBlocked).toHaveBeenCalledTimes(1);
    expect(onCommandBlocked.mock.calls[0][0]).toContain(verifyCommand);
    expect(onCommandBlocked.mock.calls[0][0]).toContain('1. Run UnodeAi: Open Settings from the Command Palette.');
    expect(onCommandBlocked.mock.calls[0][0]).toContain('Team > Permissions > Commands.');
    expect(onCommandBlocked.mock.calls[0][0]).toContain('3. In User settings, choose all or ask.');
  });
  it.each(['passed', 'failed', 'not-run', 'outcome-unknown'] as const)('host-backed run_checks retains typed %s without using the legacy executor', async kind => {
    const context = { source: 'team-document' as const, binding: {
      workspaceId: 'workspace-A', policyDigest: 'digest', source: 'team-document' as const, teamKind: 'software' as const,
    } };
    const check: VerificationCheckOutcome = kind === 'not-run'
      ? { ...context, kind, reason: 'not-applicable', detail: 'manifest-missing' }
      : kind === 'passed' ? { ...context, kind, command: 'npm test', exitCode: 0, output: 'PASS' }
        : kind === 'failed' ? { ...context, kind, command: 'npm test', reason: 'exit-nonzero', output: 'FAIL' }
          : { ...context, kind, command: 'npm test', output: 'unknown' };
    const prepareCommand = vi.fn(() => { throw new Error('Legacy executor must not be used.'); });
    const tools = new TeamTools('pm', view, new MessageBus(), { runVerification: async () => check, prepareCommand });
    const outcome = await tools.runOutcome('run_checks', {});
    expect(prepareCommand).not.toHaveBeenCalled();
    expect(summarizeToolResult('run_checks', {}, outcome).ok).toBe(kind === 'passed');
    const output = await tools.run('run_checks', {});
    expect(output).toContain(kind === 'passed' ? '[checks passed]' : kind === 'failed' ? '[checks FAILED]'
      : kind === 'not-run' ? 'checks not run (not-applicable)' : '[checks outcome unknown]');
  });
  let bus: MessageBus;
  let team: TeamTools;

  it.each(['passed', 'failed', 'not-run', 'outcome-unknown'] as const)(
    'only a real passing host check covers an earlier accepted worker change (%s)', async kind => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-10-23T10:00:00Z'));
        const context = { source: 'team-document' as const, binding: {
          workspaceId: 'workspace-A', policyDigest: 'digest', source: 'team-document' as const, teamKind: 'software' as const,
        } };
        const check: VerificationCheckOutcome = kind === 'not-run'
          ? { ...context, kind, reason: 'approval-required', detail: 'Not approved.' }
          : kind === 'passed' ? { ...context, kind, command: 'npm test', exitCode: 0, output: 'PASS' }
            : kind === 'failed' ? { ...context, kind, command: 'npm test', reason: 'exit-nonzero', output: 'FAIL' }
              : { ...context, kind, command: 'npm test', output: 'unknown' };
        const runVerification = vi.fn(async () => check);
        const evidence = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true, runVerification });
        bus.onType('task.assign', (message: Message) => {
          bus.send('dev', message.from, 'task.complete', { instruction: 'Changed src/feature.ts.', metadata: {
            delegationEvidence: { hadToolActions: true, changedFiles: ['src/feature.ts'], verification: { ran: false, passed: false } },
          } }, 'normal', message.correlationId);
        });
        const result = await evidence.run('assign_task', { agent: 'dev', instruction: 'change the feature' });
        const handle = /Handle: ([^\s.]+)/.exec(result)?.[1];
        expect(handle).toBeDefined();
        await evidence.run('record_task_disposition', { handle, disposition: 'accepted' });
        expect(evidence.coordinatorCloseoutState().acceptedButUngated).toBe(1);
        expect(runVerification).not.toHaveBeenCalled();
        vi.setSystemTime(new Date('2026-10-23T10:01:00Z'));
        await evidence.run('run_checks', {});
        expect(runVerification).toHaveBeenCalledTimes(1);
        expect(evidence.coordinatorCloseoutState().acceptedButUngated).toBe(kind === 'passed' ? 0 : 1);
      } finally { vi.useRealTimers(); }
    },
  );

  beforeEach(() => {
    resetShellCommandGateWarningsForTest();
    bus = new MessageBus();
    team = new TeamTools('pm', view, bus, { timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver() });
  });

  it('publishes a turn-local delegation receipt for zero, refused, and accepted dispatches', async () => {
    team.beginTurnContentReceipts();
    expect(team.turnDelegationReceipt().text).toBe('Delegations this turn: 0 accepted · 0 refused.');

    await team.run('dispatch_task', {
      agent: 'missing-agent',
      instruction: 'Try the bounded handoff.',
      contract: taskContract(),
    });
    expect(team.turnDelegationReceipt().text).toBe('Delegations this turn: 0 accepted · 1 refused.');

    team.beginTurnContentReceipts();
    await team.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Take the bounded handoff.',
      contract: taskContract(),
    });
    expect(team.turnDelegationReceipt().text).toBe('Delegations this turn: 1 accepted · 0 refused.');
  });

  it('reports a busy worker as pending and publishes a host correction after late admission', async () => {
    const updates = vi.fn();
    const waiting = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      cwd: process.cwd(),
      taskInputResolver: taskInputResolver(),
      waitForTaskAdmission: true,
      onTurnDelegationReceiptChanged: updates,
    });
    let handle = '';
    bus.onType('task.assign', (message) => { handle = message.correlationId ?? ''; });
    waiting.beginTurnContentReceipts();

    await waiting.run('assign_task_async', { agent: 'dev', instruction: 'Wait until the worker is available.' });
    expect(waiting.turnDelegationReceipt().text).toBe('Delegations this turn: 0 accepted · 0 refused · 1 pending.');

    bus.send('dev', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', handle);
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({
      accepted: 1,
      refused: 0,
      pending: 0,
      text: 'Delegations this turn: 1 accepted · 0 refused.',
    }));
  });

  // v0.9.103 (G4): a dispatch that ends before its teammate takes it up is no longer pending in its turn's receipt, so the
  // turn's request does not read as still running for it. It was neither accepted nor refused.
  it('takes a dispatch cancelled before admission out of its turn\'s pending count, and counts nothing else', async () => {
    const updates = vi.fn();
    const waiting = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      cwd: process.cwd(),
      taskInputResolver: taskInputResolver(),
      waitForTaskAdmission: true,
      onTurnDelegationReceiptChanged: updates,
    });
    let handle = '';
    bus.onType('task.assign', (message) => { handle = message.correlationId ?? ''; });
    waiting.beginTurnContentReceipts();
    await waiting.run('assign_task_async', { agent: 'dev', instruction: 'Wait until the worker is available.' });
    expect(waiting.turnDelegationReceipt().text).toBe('Delegations this turn: 0 accepted · 0 refused · 1 pending.');

    expect(await waiting.run('cancel_task', { handle, reason: 'no longer needed' })).not.toMatch(/^Error: .*needs a handle/);
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ accepted: 0, refused: 0, pending: 0 }));
    // A late admission of the cancelled task changes nothing more.
    const calls = updates.mock.calls.length;
    bus.send('dev', 'pm', 'task.admitted', { instruction: 'started' }, 'normal', handle);
    expect(updates.mock.calls.length).toBe(calls);
  });

  it('does not offer a worker any dispatch or dispatch-status surface even when constructed with TeamTools', async () => {
    const worker = new TeamTools('dev', view, bus, { coordinatorId: 'pm', taskInputResolver: taskInputResolver() });
    const names = worker.specs().map((spec) => spec.function.name);

    for (const name of ['dispatch_task', 'continue_task', 'assign_task_async', 'collect_ready_tasks', 'inspect_task_status']) {
      expect(names).not.toContain(name);
    }
    await expect(worker.run('dispatch_task', { agent: 'tester', instruction: 'Do the work.', contract: taskContract() }))
      .resolves.toMatch(/dispatch belongs to the coordinator.*Ask the coordinator directly/i);
    await expect(worker.runOutcome('dispatch_task', { agent: 'tester', instruction: 'Do the work.', contract: taskContract() }))
      .resolves.toMatchObject({ source: 'host', status: 'refused', reason: 'capability' });
  });

  it('reports team-tool validation and success through the structured host boundary', async () => {
    await expect(team.runOutcome('close_assignment', { outcome: 'complete' }))
      .resolves.toMatchObject({ source: 'host', status: 'failed' });
    await expect(team.runOutcome('list_agents', {}))
      .resolves.toMatchObject({ source: 'host', status: 'success', contentSource: 'mixed-external' });
  });

  it('builds a compact candidate snapshot of everyone list_agents would name', async () => {
    const solo = { id: 'lone', role: 'solo', name: 'Solo', status: 'idle' };
    const snapshot = candidateSnapshot([...roster, solo], 'pm')!;
    const lines = snapshot.split('\n');
    expect(lines[0]).toBe(CANDIDATE_SNAPSHOT_HEADER);
    // The fast path, and the way out of it. Nothing forbids the live roster.
    const guidance = lines.slice(1, 8).join(' ');
    expect(guidance).toMatch(/Dispatch straight from this list; you do not need list_agents first/);
    expect(guidance).toMatch(/give its exact id, copied whole from its row/);
    expect(guidance).toMatch(/more than one teammate may share either, and the host then chooses among them/);
    expect(guidance).toMatch(/If dispatch_task answers that no teammate matches, .*call list_agents and dispatch again with the exact id it shows/);
    // A coordinator whose own instructions say to list the team once is told this lookup is the exception.
    expect(guidance).toMatch(/the exact id it shows\. That lookup is the exception to any instruction to list the team only once\.$/);
    expect(snapshot).not.toMatch(/do not call|complete set/i);
    expect(lines[8]).toContain('Current members without per-turn scope: ["tester"].');
    expect(lines.slice(9)).toEqual([
      '- dev — Dev (role: senior-dev; can: read, write, shell; task scope: per-turn; sensors: command-exit-zero, run-checks)',
      '- tester — Tester (role: tester)',
    ]);
    // The same teammates list_agents names: not the coordinator itself, and not a solo agent.
    const listed = await team.run('list_agents', {});
    for (const id of ['dev', 'tester']) expect(listed).toContain(`- ${id} — `);
    expect(snapshot).not.toMatch(/^- (pm|lone) /m);
    // Nobody to delegate to: no snapshot, rather than an empty one.
    expect(candidateSnapshot([roster[0]], 'pm')).toBeUndefined();
    expect(candidateSnapshot([roster[0], solo], 'pm')).toBeUndefined();
  });

  // The ids of the field case: the first two candidate rows were the System Architect and the Senior Developer,
  // and the coordinator dispatched to the head of one id joined to the tail of the other.
  const ARCHITECT = '6191b0d5-01b9-4528-833c-7876de3b652d';
  const DEVELOPER = '6521f56e-1110-4358-83e9-251ef955da1f';
  const SECOND_ARCHITECT = '9c2f7d14-55aa-4e0b-8a31-0d6f1b2c3e4f';
  const SOLO = '2efd6d3f-5352-48bc-b6cc-ed7091154a11';

  function architectTeam(extra: TeamRosterEntry[] = []) {
    const readOnly = { read: true, write: false, shell: false, toolFamilies: ['read', 'search'] };
    const members: TeamRosterEntry[] = [
      // The coordinator can read, write and run commands, so it could carry any contract below itself.
      {
        id: 'pm', role: 'pm', name: 'PM', status: 'running',
        capabilities: { read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'], taskScope: 'per-turn' },
      },
      { id: ARCHITECT, role: 'architect', name: 'System Architect', status: 'idle', capabilities: readOnly },
      { id: DEVELOPER, role: 'senior-dev', name: 'Senior Developer', status: 'idle' },
      { id: SECOND_ARCHITECT, role: 'architect', name: 'Platform Architect', status: 'idle', capabilities: readOnly },
      { id: SOLO, role: 'solo', name: 'Solo', status: 'idle' },
      ...extra,
    ];
    const teamView: TeamView = {
      list: () => members,
      preflightTaskScope: () => undefined,
      resolve: (ref) => members.some((member) => member.id === ref) ? { id: ref } : undefined,
    };
    const assigned: string[] = [];
    const routes: string[] = [];
    const refusals: string[] = [];
    bus.onType('task.assign', (message) => {
      assigned.push(message.to);
      // The work settles at once, so no dispatch of the test is held back by another still in flight.
      bus.send(message.to, message.from, 'task.complete', { instruction: 'Done.' }, 'normal', message.correlationId);
    });
    const tools = new TeamTools('pm', teamView, bus, {
      timeoutMs: 1_000,
      cwd: process.cwd(),
      taskInputResolver: taskInputResolver(),
      onRoute: (line) => routes.push(line),
      onDelegationRefused: (event) => { refusals.push(event.reason); },
    });
    return { tools, members, assigned, routes, refusals };
  }

  it('names one of two Architects only by its exact id; the role they share names both', async () => {
    const { tools, members, assigned, routes } = architectTeam();
    // Each row carries id, name and role. Between the two Architects the role says nothing.
    const snapshot = candidateSnapshot(members, 'pm')!;
    expect(snapshot).toContain(`- ${ARCHITECT} — System Architect (role: architect`);
    expect(snapshot).toContain(`- ${SECOND_ARCHITECT} — Platform Architect (role: architect`);

    // An exact id reaches that teammate, and only that one, every time.
    for (const instruction of ['Review the first boundary.', 'Review the second boundary.']) {
      await expect(tools.runOutcome('dispatch_task', { agent: SECOND_ARCHITECT, instruction, contract: taskContract() }))
        .resolves.toMatchObject({ status: 'success' });
    }
    expect(assigned).toEqual([SECOND_ARCHITECT, SECOND_ARCHITECT]);
    expect(routes).toHaveLength(2);
    for (const line of routes) expect(line).toContain('only candidate surviving every hard filter');

    // The role is not an identity. It names both Architects, and the host chooses among them.
    assigned.length = 0;
    routes.length = 0;
    for (const instruction of ['Review the third boundary.', 'Review the fourth boundary.']) {
      await expect(tools.runOutcome('dispatch_task', { agent: 'architect', instruction, contract: taskContract() }))
        .resolves.toMatchObject({ status: 'success' });
    }
    expect(assigned.slice().sort()).toEqual([ARCHITECT, SECOND_ARCHITECT].sort());
    for (const line of routes) expect(line).toContain('among 2 filtered candidates');
  });

  it('tells a dispatch that names nobody who can be named, lets it read the live roster, and admits the retry by the same rules', async () => {
    const { tools, assigned, refusals } = architectTeam();
    const spliced = `${ARCHITECT.slice(0, 13)}${DEVELOPER.slice(13)}`;
    expect(spliced).toBe('6191b0d5-01b9-4358-83e9-251ef955da1f');
    // What no lookup may change: a contract the Architect's connection cannot carry is refused for that reason.
    const beyond = {
      agent: ARCHITECT, instruction: 'Write the report into the repository.',
      contract: taskContract({ required_capabilities: { version: 1, capabilities: ['write'] } }),
    };
    const before = await tools.runOutcome('dispatch_task', beyond);
    expect(before).toMatchObject({ source: 'host', status: 'refused' });
    expect(before.output).toMatch(/exact-id target was not substituted/);
    expect(before.output).not.toMatch(/Current teammates/);

    // The malformed id: refused, nobody substituted, and the coordinator is shown who can be named.
    const refused = await tools.runOutcome('dispatch_task', {
      agent: spliced, instruction: 'Review the module boundaries.', contract: taskContract(),
    });
    expect(refused).toMatchObject({ source: 'host', status: 'refused' });
    expect(refused.output).toContain(`no teammate matches "${spliced}"`);
    expect(refused.output).toContain('Current teammates (all 3), each with its exact id:');
    expect(refused.output).toContain(`- ${ARCHITECT} — System Architect (role: architect)`);
    expect(refused.output).toContain(`- ${DEVELOPER} — Senior Developer (role: senior-dev)`);
    expect(refused.output).toContain(`- ${SECOND_ARCHITECT} — Platform Architect (role: architect)`);
    expect(refused.output).not.toContain(SOLO);
    expect(refused.output).not.toContain('- pm ');
    expect(refused.output).toMatch(/Nobody was substituted for the target you named\. Dispatch again with one exact id .* or call list_agents/);
    // Said to a coordinator whose own instructions forbid a second look at the team.
    expect(refused.output).toMatch(/That lookup is the exception to any instruction to list the team only once\.$/);
    expect(assigned).toEqual([]);
    // The host's own record of the refusal is the bare fact, without the roster.
    expect(refusals.at(-1)).toContain(`no teammate matches "${spliced}"`);
    expect(refusals.at(-1)).not.toMatch(/Current teammates|System Architect/);

    // The live roster, then the exact id from it.
    const listed = await tools.runOutcome('list_agents', {});
    expect(listed).toMatchObject({ source: 'host', status: 'success' });
    expect(listed.output).toContain(`- ${ARCHITECT} — System Architect (role: architect`);
    await expect(tools.runOutcome('dispatch_task', {
      agent: ARCHITECT, instruction: 'Review the module boundaries.', contract: taskContract(),
    })).resolves.toMatchObject({ status: 'success' });
    expect(assigned).toEqual([ARCHITECT]);

    // The lookup granted nothing. The same contract is refused in the same words, and Solo is still no target.
    const after = await tools.runOutcome('dispatch_task', beyond);
    expect(after).toMatchObject({ source: 'host', status: 'refused' });
    expect(after.output).toBe(before.output);
    await expect(tools.runOutcome('dispatch_task', { agent: SOLO, instruction: 'Take it.', contract: taskContract() }))
      .resolves.toMatchObject({ status: 'refused' });
    expect(assigned).toEqual([ARCHITECT]);
  });

  it('refuses a target that names nobody under delegate-preferred too, and keeps the fallback for teammates that fail a filter', async () => {
    const { tools, assigned, refusals } = architectTeam();
    const spliced = `${ARCHITECT.slice(0, 13)}${DEVELOPER.slice(13)}`;
    // A contract the coordinator could carry itself, under the strategy that lets it.
    const preferred = (overrides: Record<string, unknown> = {}) => taskContract({ execution_strategy: 'delegate-preferred', ...overrides });

    // The malformed id is invalid input, not a teammate that failed a filter: refused, and no coordinator attempt.
    const refused = await tools.runOutcome('dispatch_task', {
      agent: spliced, instruction: 'Review the module boundaries.', contract: preferred(),
    });
    expect(refused).toMatchObject({ source: 'host', status: 'refused' });
    expect(refused.output).toContain(`no teammate matches "${spliced}"`);
    expect(refused.output).toContain('Current teammates (all 3), each with its exact id:');
    expect(refused.output).toContain(`- ${ARCHITECT} — System Architect (role: architect)`);
    expect(refused.output).toMatch(/or call list_agents to read the live roster first/);
    expect(refused.output).not.toMatch(/Coordinator execution is authorised|delegate filters exhausted|coordinator-only/);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
    expect(tools.canCoordinatorExecute('write_file')).toBe(false);
    expect(assigned).toEqual([]);
    expect(refusals.at(-1)).toContain(`no teammate matches "${spliced}"`);

    // The live roster, then the exact id from it: a worker gets the task, and the coordinator still has none.
    const listed = await tools.runOutcome('list_agents', {});
    expect(listed.output).toContain(`- ${ARCHITECT} — System Architect (role: architect`);
    await expect(tools.runOutcome('dispatch_task', {
      agent: ARCHITECT, instruction: 'Review the module boundaries.', contract: preferred(),
    })).resolves.toMatchObject({ status: 'success' });
    expect(assigned).toEqual([ARCHITECT]);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();

    // What the strategy declares is still there: the role names both Architects, neither can write, and the
    // coordinator, which can, is authorised after the same filters.
    const fallback = await tools.run('dispatch_task', {
      agent: 'architect', instruction: 'Write the report into the repository.',
      contract: preferred({ required_capabilities: { version: 1, capabilities: ['write'] } }),
    });
    expect(fallback).toMatch(/delegate filters exhausted.*Coordinator execution is authorised/is);
    expect(fallback).toContain(`${ARCHITECT}: `);
    expect(fallback).toContain(`${SECOND_ARCHITECT}: `);
    expect(tools.currentCoordinatorTaskAttempt()?.agentId).toBe('pm');
    expect(assigned).toEqual([ARCHITECT]);
    tools.finishCoordinatorAttempt();
  });

  // No dispatchable teammate at all: the coordinator alone, and the coordinator with only a Solo agent beside it.
  for (const [shape, others] of [
    ['the coordinator is alone', [] as TeamRosterEntry[]],
    ['only a Solo agent is beside it', [{ id: SOLO, role: 'solo', name: 'Solo', status: 'idle' }] as TeamRosterEntry[]],
  ] as const) {
    it(`lets a delegate-preferred contract go straight to the coordinator when ${shape}, by the coordinator's own filters`, async () => {
      const members: TeamRosterEntry[] = [
        // The coordinator can read and write, and cannot run commands.
        {
          id: 'pm', role: 'pm', name: 'PM', status: 'running',
          capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write', 'delegate'], taskScope: 'per-turn' },
        },
        ...others,
      ];
      const assigned: string[] = [];
      bus.onType('task.assign', (message) => { assigned.push(message.to); });
      const alone = new TeamTools('pm', { list: () => members, resolve: (ref) => ({ id: ref }), preflightTaskScope: () => undefined }, bus, {
        timeoutMs: 1_000, cwd: process.cwd(), taskInputResolver: taskInputResolver(),
      });
      const writing = (strategy: string) => taskContract({
        effects: { read_files: [], expected_file_effect: 'modify' },
        required_capabilities: { version: 1, capabilities: ['write'] },
        execution_strategy: strategy,
      });

      // A contract that forbids the fallback is refused, and nothing is started. There is no list to offer.
      for (const agent of ['developer', SOLO]) {
        const required = await alone.runOutcome('dispatch_task', { agent, instruction: 'Make the edit.', contract: writing('delegate-required') });
        expect(required).toMatchObject({ source: 'host', status: 'refused' });
        expect(required.output).toMatch(/task state no-executor.*there is no teammate to dispatch to/is);
        expect(required.output).not.toMatch(/Current teammates|list_agents|Coordinator execution is authorised/);
        expect(alone.currentCoordinatorTaskAttempt()).toBeUndefined();
      }

      // The coordinator is still judged by every filter: this contract needs a shell it does not have.
      const beyond = await alone.runOutcome('dispatch_task', {
        agent: 'developer', instruction: 'Run the command.',
        contract: taskContract({ required_capabilities: { version: 1, capabilities: ['shell'] }, execution_strategy: 'delegate-preferred' }),
      });
      expect(beyond).toMatchObject({ source: 'host', status: 'refused' });
      expect(beyond.output).toMatch(/task state no-executor for "pm".*shell/is);
      expect(alone.currentCoordinatorTaskAttempt()).toBeUndefined();

      // One call, no refusal first: there was no target to correct. Naming the Solo agent changes nothing.
      const direct = await alone.runOutcome('dispatch_task', { agent: SOLO, instruction: 'Make the edit.', contract: writing('delegate-preferred') });
      expect(direct).toMatchObject({ source: 'host', status: 'success' });
      expect(direct.output).toMatch(/^\[no teammate to dispatch to\]\n\nCoordinator execution is authorised for this contract only\./);
      expect(direct.output).not.toMatch(/delegate filters exhausted/);
      expect(alone.currentCoordinatorTaskAttempt()?.agentId).toBe('pm');
      expect(alone.canCoordinatorExecute('write_file')).toBe(true);
      expect(alone.canCoordinatorExecute('run_command')).toBe(false);
      expect(assigned).toEqual([]);
      alone.finishCoordinatorAttempt();
    });
  }

  it('does not let an exact id forbid the declared fallback, and never picks another teammate for it', async () => {
    const { tools, assigned } = architectTeam();
    const writing = (strategy: string) => taskContract({
      required_capabilities: { version: 1, capabilities: ['write'] }, execution_strategy: strategy,
    });
    // The System Architect is read-only. The Senior Developer could take a write, and was not named.
    const required = await tools.runOutcome('dispatch_task', {
      agent: ARCHITECT, instruction: 'Write the report into the repository.', contract: writing('delegate-required'),
    });
    expect(required).toMatchObject({ source: 'host', status: 'refused' });
    expect(required.output).toMatch(/task state no-executor.*exact-id target was not substituted/is);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
    expect(assigned).toEqual([]);

    const preferred = await tools.runOutcome('dispatch_task', {
      agent: ARCHITECT, instruction: 'Write the report into the repository.', contract: writing('delegate-preferred'),
    });
    expect(preferred).toMatchObject({ source: 'host', status: 'success' });
    expect(preferred.output).toMatch(/^\[delegate filters exhausted\] .*; exact-id target was not substituted\n\nCoordinator execution is authorised/s);
    expect(preferred.output).not.toContain(DEVELOPER);
    expect(tools.currentCoordinatorTaskAttempt()?.agentId).toBe('pm');
    // Nobody else was given the work.
    expect(assigned).toEqual([]);
    tools.finishCoordinatorAttempt();
  });

  it('names at most eight teammates in a no-match refusal, and says how many there are', async () => {
    const extra = Array.from({ length: 9 }, (_, index) => ({
      id: `extra-${index}`, role: 'custom', name: `Extra ${index}`, status: 'idle',
    }));
    const { tools } = architectTeam(extra);
    const refused = await tools.runOutcome('dispatch_task', {
      agent: 'nobody', instruction: 'Review the module boundaries.', contract: taskContract(),
    });
    expect(refused.output).toContain('Current teammates (first 8 of 12), each with its exact id:');
    expect(refused.output.match(/^- /gm)).toHaveLength(8);
    expect(refused.output).not.toContain('extra-8');
    expect(refused.output).toContain('call list_agents to read the live roster');
  });

  it('asks the first-action gate before a dispatch or a close runs, and tells it the answer', async () => {
    const gate: string[] = [];
    const closeouts: string[] = [];
    let open = true;
    const gated = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      cwd: process.cwd(),
      taskInputResolver: taskInputResolver(),
      onAssignmentCloseout: (event) => { closeouts.push(event.summary); },
      firstAction: {
        arrived: (tool) => { gate.push(`arrived:${tool}`); return open; },
        answered: (tool, accepted) => { gate.push(`answered:${tool}:${accepted}`); },
      },
    });
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));

    // Accepted and refused calls of both kinds, and the legacy alias, which is a dispatch.
    await expect(gated.runOutcome('dispatch_task', { agent: 'dev', instruction: 'Take it.', contract: taskContract() }))
      .resolves.toMatchObject({ status: 'success' });
    await expect(gated.runOutcome('dispatch_task', { agent: 'missing-agent', instruction: 'Take it.', contract: taskContract() }))
      .resolves.not.toMatchObject({ status: 'success' });
    await expect(gated.runOutcome('close_assignment', { outcome: 'complete' }))
      .resolves.toMatchObject({ status: 'failed' });
    // The dispatched task is still running, so the accepted close is a partial one.
    await expect(gated.runOutcome('close_assignment', {
      outcome: 'partial', summary: 'Delivered.', incomplete: [{ item: 'the task', reason: 'it is still running' }],
    })).resolves.toMatchObject({ status: 'success' });
    await gated.runOutcome('assign_task_async', { agent: 'dev', instruction: 'Take this too.' });
    // No other team tool is a first action.
    await gated.runOutcome('list_agents', {});
    await gated.runOutcome('collect_ready_tasks', {});
    expect(gate).toEqual([
      'arrived:dispatch_task', 'answered:dispatch_task:true',
      'arrived:dispatch_task', 'answered:dispatch_task:false',
      'arrived:close_assignment', 'answered:close_assignment:false',
      'arrived:close_assignment', 'answered:close_assignment:true',
      'arrived:dispatch_task', 'answered:dispatch_task:true',
    ]);
    expect(assignments).toHaveLength(2);

    // The host ended the attempt: a call that still arrives runs nothing and is told so.
    open = false;
    gate.length = 0;
    await expect(gated.runOutcome('dispatch_task', { agent: 'dev', instruction: 'Too late.', contract: taskContract() }))
      .resolves.toMatchObject({
        source: 'host', status: 'refused', reason: 'safety-limit', output: expect.stringMatching(/already ended this attempt.*not run/i),
      });
    await expect(gated.runOutcome('close_assignment', { outcome: 'complete', summary: 'Too late.' }))
      .resolves.toMatchObject({ status: 'refused', reason: 'safety-limit' });
    expect(gate).toEqual(['arrived:dispatch_task', 'arrived:close_assignment']);
    expect(assignments).toHaveLength(2);
    expect(closeouts).toEqual(['Delivered.']);
  });

  it('refuses a declined coordinator-brief egress before creating an attempt or starting a worker', async () => {
    const resolver = taskInputResolver();
    const approveCoordinatorBriefEgress = vi.fn(async () => ({
      allowed: false,
      reason: 'The user declined this destination.',
    }));
    const consentTeam = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      taskInputResolver: resolver,
      approveCoordinatorBriefEgress,
    });
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));

    const result = await consentTeam.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Investigate the task.',
      contract: taskContract({ coordinator_brief: { text: 'Start with the known acceptance boundary.' } }),
    });

    expect(result).toMatch(/brief dispatch was not approved.*declined this destination/i);
    expect(approveCoordinatorBriefEgress).toHaveBeenCalledWith('pm', 'dev');
    expect(assignments).toEqual([]);
    await expect(consentTeam.runOutcome('dispatch_task', {
      agent: 'dev', instruction: 'again', contract: taskContract({ coordinator_brief: { text: 'again' } }),
    })).resolves.toMatchObject({ status: 'refused', reason: 'consent' });
  });

  it('uses one destination decision for selected Word text and a coordinator brief', async () => {
    const store = new ContentAssetStore();
    const approveCoordinatorBriefEgress = vi.fn(async () => ({ allowed: false, reason: 'The Word text was not sent.' }));
    const consentTeam = new TeamTools('pm', view, bus, {
      taskInputResolver: new TaskInputResolver(store, process.cwd()), approveCoordinatorBriefEgress,
    });
    const assignments: Message[] = [];
    bus.onType('task.assign', message => assignments.push(message));
    try {
      const { assetId } = await store.storeBinaryAttachment(Buffer.from('fixture'), undefined, 'review.docx');
      consentTeam.setDelegationContentSources([{ assetId, kind: 'user-attachment', label: 'review.docx',
        location: 'user binary attachment', mediaKind: 'binary', wordReviewViews: ['accepted'] }]);
      await expect(consentTeam.runOutcome('dispatch_task', {
        agent: 'dev', instruction: 'Review the Word attachment.',
        contract: taskContract({
          coordinator_brief: { text: 'Compare the opening clause.' },
          inputs: [{ kind: 'contentAsset', input_id: 'word', asset_id: assetId, purpose: 'Review the Word text',
            required: true, provenance: { kind: 'user-turn', source_refs: [] }, freshness: 'attempt-start', word_views: ['accepted'] }],
          required_capabilities: { version: 1, capabilities: ['read'] },
        }),
      })).resolves.toMatchObject({ status: 'refused', reason: 'consent' });
      expect(approveCoordinatorBriefEgress).toHaveBeenCalledExactlyOnceWith('pm', 'dev', true);
      expect(assignments).toEqual([]);
    } finally {
      await store.dispose();
    }
  });

  it('fails closed when a coordinator brief has no destination-consent surface', async () => {
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));

    await expect(team.runOutcome('dispatch_task', {
      agent: 'dev',
      instruction: 'Investigate the task.',
      contract: taskContract({ coordinator_brief: { text: 'Do not send this without a host consent decision.' } }),
    })).resolves.toMatchObject({ status: 'refused', reason: 'consent' });
    expect(assignments).toEqual([]);
  });

  it('rejects a declared but ungranted brief basis before the worker starts', async () => {
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const result = await team.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Use the source.',
      contract: taskContract({
        inputs: [{
          input_id: 'optional-source', kind: 'contentAsset', asset_id: 'content-404', purpose: 'Optional source',
          required: false, freshness: 'attempt-start', provenance: { kind: 'user-turn', source_refs: [] },
        }],
        required_capabilities: { version: 1, capabilities: ['read'] },
        coordinator_brief: { text: 'This rests on the optional source.', basis_refs: ['optional-source'] },
      }),
    });
    expect(result).toMatch(/coordinator brief cites input "optional-source".*not granted/i);
    expect(assignments).toEqual([]);
  });

  it('keeps a coordinator able to dispatch and inspect its own handles while a coordinator-only attempt is live', async () => {
    const resolver = taskInputResolver();
    const visibleHandles = new Set<string>();
    let assigned: Message | undefined;
    bus.onType('task.assign', (message) => { assigned = message; });
    const scopedView: TeamView = {
      list: () => [
        { id: 'pm', role: 'pm', name: 'PM', status: 'running', capabilities: { read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'], taskScope: 'per-turn' } },
        roster[1],
      ],
      resolve: (ref) => ref === 'dev' ? { id: 'dev' } : undefined,
      preflightTaskScope: () => undefined,
    };
    const coordinator = new TeamTools('pm', scopedView, bus, {
      coordinatorId: 'pm',
      taskInputResolver: resolver,
      onDelegationDispatched: (event) => visibleHandles.add(event.handle),
      inspectTaskStatus: (handles) => (handles ?? []).flatMap((handle) =>
        visibleHandles.has(handle) ? [{ handle, lifecycle: 'active' as const }] : []),
    });

    await expect(coordinator.run('dispatch_task', {
      agent: 'dev', instruction: 'Complete the coordinator-owned atomic step.',
      contract: taskContract({ execution_strategy: 'coordinator-only' }),
    })).resolves.toMatch(/Coordinator execution is authorised/);
    expect(coordinator.currentCoordinatorTaskAttempt()).toBeDefined();

    const dispatched = await coordinator.run('dispatch_task', {
      agent: 'dev', instruction: 'Investigate the independent follow-up.', contract: taskContract(),
    });
    const handle = dispatched.match(/Handle: ([0-9a-f-]+)/i)?.[1];
    expect(handle).toBeDefined();
    await expect(coordinator.run('inspect_task_status', { handles: [handle] }))
      .resolves.toMatch(new RegExp(`handle ${handle}[\\s\\S]*state: active`, 'i'));
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Follow-up complete.' }, 'normal', assigned?.correlationId);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  it('list_agents shows teammates but not self, and does NOT surface a status that reads as "unavailable"', async () => {
    const out = await team.run('list_agents', {});
    expect(out).toContain('dev');
    expect(out).not.toContain('pm (');
    // A coordinator reads "status: stopped" as "can't delegate" and loops; we omit it and tell it to
    // delegate now (teammates auto-start on assignment).
    expect(out).not.toMatch(/status:/i);
    expect(out).toMatch(/dispatch_task/);
    expect(out).toMatch(/starts automatically/i);
  });

  /**
   * Four specialists a coordinator could not tell apart.
   *
   * Content Strategist, Frontend Engineer, Product Designer and SEO Specialist all carry the runtime role
   * "custom" by design — the role is a capability class, not a job title. list_agents rendered the id and
   * the role and nothing else, so the whole Website team arrived as four identical lines and the choice of
   * specialist was a coin toss the coordinator had no way to win. A writing task landing on the frontend
   * engineer was not a judgement failure; it was the only information anyone had.
   *
   * resolveTarget has always accepted a display name, and its comment claimed the PM sees one here. It did
   * not.
   */
  /**
   * Skills are the field that names the work, and two role templates disagree about where to put them.
   *
   * The Content Strategist declares `skills` and no playbooks; the Frontend Engineer declares playbooks and
   * no `skills`. Sending one field would leave whichever specialist chose the other invisible for exactly
   * the task it exists for.
   */
  it('merges capability skills and playbooks so neither kind of specialist is invisible', async () => {
    const roster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'writer', role: 'custom', name: 'Content Strategist', status: 'idle', skills: ['Content marketing', 'Documentation'] },
      { id: 'fe', role: 'custom', name: 'Frontend Engineer', status: 'idle', skills: ['responsive-breakpoint-review', 'design-system-consistency'] },
    ];
    const view: TeamView = { list: () => roster, resolve: () => undefined };
    const out = await new TeamTools('pm', view, bus, { timeoutMs: 1000 }).run('list_agents', {});

    expect(out).toContain('skills: Content marketing, Documentation');
    expect(out).toContain('skills: responsive-breakpoint-review, design-system-consistency');
  });

  // A roster is re-read on every coordinator turn, so an unbounded list is a cost paid forever to say the
  // same thing. Six names identify a specialist; the rest is a count.
  it('bounds a long skill list rather than paying for it on every turn', async () => {
    const many = Array.from({ length: 9 }, (_, i) => `skill-${i + 1}`);
    const view: TeamView = {
      list: () => [
        { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
        { id: 'dev', role: 'custom', name: 'Dev', status: 'idle', skills: many },
      ],
      resolve: () => undefined,
    };
    const out = await new TeamTools('pm', view, bus, { timeoutMs: 1000 }).run('list_agents', {});

    expect(out).toContain('skill-6');
    expect(out).not.toContain('skill-7');
    expect(out).toContain('(+3 more)');
  });

  it('tells two custom-role specialists apart by name and specialty', async () => {
    const roster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'writer', role: 'custom', name: 'Content Strategist', status: 'idle', specialty: 'Writes and edits page copy against a factual brief.' },
      { id: 'fe', role: 'custom', name: 'Frontend Engineer', status: 'idle', specialty: 'Builds responsive, accessible pages from approved designs.' },
    ];
    const view: TeamView = { list: () => roster, resolve: () => undefined };
    const out = await new TeamTools('pm', view, bus, { timeoutMs: 1000 }).run('list_agents', {});

    expect(out).toContain('Content Strategist');
    expect(out).toContain('Frontend Engineer');
    expect(out).toContain('specialty: Writes and edits page copy against a factual brief.');
    // The two lines must differ by more than an opaque id.
    const custom = out.split('\n').filter((line) => line.includes('role: custom'));
    expect(custom).toHaveLength(2);
    expect(custom[0].replace('writer', '')).not.toBe(custom[1].replace('fe', ''));
    expect(out).toMatch(/Match the work to the specialty/);
  });

  /**
   * A task scope aimed at a native CLI is refused at dispatch, correctly and fail-closed — but until this
   * fact reached the roster the refusal arrived after the coordinator had already chosen. Failing closed at
   * the wrong end of a decision still wastes the assignment.
   */
  it('says which teammates can have a per-assignment folder scope enforced, before one is dispatched', async () => {
    const roster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'designer', role: 'custom', name: 'Product Designer', status: 'idle',
        capabilities: { read: true, write: true, shell: false, toolFamilies: ['read'], backend: 'claude', taskScope: 'fixed-session-only' as const },
      },
      {
        id: 'dev', role: 'custom', name: 'Frontend Engineer', status: 'idle',
        capabilities: { read: true, write: true, shell: false, toolFamilies: ['read'], backend: 'openai-compat', taskScope: 'per-turn' as const },
      },
    ];
    const view: TeamView = { list: () => roster, resolve: () => undefined };
    const out = await new TeamTools('pm', view, bus, { timeoutMs: 1000 }).run('list_agents', {});

    expect(out).toContain('backend: claude');
    expect(out).toContain('task scope: fixed-session-only');
    expect(out).toMatch(/CANNOT be enforced/);
    expect(out).toContain('task scope: per-turn');
    expect(out).toMatch(/CAN be enforced/);
  });

  it.each(['claude', 'codex', 'openai-compat', 'unknown', 'unavailable'] as const)('advertises and admits the same task scope for %s, without roster preflight', async (backend) => {
    expect(taskScopeForBackend('unknown')).toBe('unavailable');
    const taskScope = backend === 'unknown' ? undefined : backend === 'unavailable' ? 'unavailable' : taskScopeForBackend(backend);
    const entry: TeamRosterEntry = { id: 'member', role: 'custom', name: 'Member', status: 'idle',
      capabilities: { read: true, write: false, shell: false, toolFamilies: ['read'], backend, taskScope } };
    const preflightTaskScope = vi.fn(() => taskScope === 'per-turn' ? undefined : 'cannot enforce CLI scope');
    const taskScopeShortfall = vi.fn(() => ['not granted']);
    const offerTaskScopeAccess = vi.fn();
    const onDelegationDispatched = vi.fn();
    const onDelegationRefused = vi.fn();
    const tools = new TeamTools('pm', { list: () => [entry], resolve: () => ({ id: entry.id }), preflightTaskScope, taskScopeShortfall, offerTaskScopeAccess },
      bus, { taskInputResolver: taskInputResolver(), onDelegationDispatched, onDelegationRefused });
    const dispatch = tools.specs().find((s) => s.function.name === 'dispatch_task')!.function;
    const scopeHelp = (dispatch.parameters as any).properties.contract.properties.effects.properties.write_scope.description;
    const unsupported = 'Current members without per-turn scope: ["member"].';
    const supports = backend === 'openai-compat';
    const fixed = taskScope === 'fixed-session-only';
    for (const text of [dispatch.description, scopeHelp, candidateSnapshot([entry], 'pm')!]) {
      expect(text).toContain('If the task requires per-turn isolation, choose a member with task scope: per-turn.');
      expect(text.includes(unsupported)).toBe(!supports);
    }
    const assigns: Message[] = [];
    bus.onType('task.assign', (m: Message) => assigns.push(m));
    const effects = { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: '.', permission: 'read' }] } };
    const outcome = await tools.runOutcome('dispatch_task', { agent: entry.id, instruction: 'Read-only review', contract: taskContract({ effects, required_capabilities: { version: 1, capabilities: ['read'] } }) });
    const scoped = outcome.output;
    expect(assigns).toHaveLength(supports || fixed ? 1 : 0);
    if (supports) expect(assigns[0].payload.taskScope).toEqual({ folderAccess: [{ path: '.', permission: 'read' }] });
    else if (fixed) {
      expect(outcome.status).toBe('success');
      const note = 'Note: member — Fixed session permissions used — requested task scope not enforced. Their existing Folder Access applies.';
      expect(scoped).toContain(note);
      expect(scoped.split(note)).toHaveLength(2);
      expect(scoped).not.toContain('no-executor');
      expect(assigns[0].payload.taskScope).toBeUndefined();
      expect(assigns[0].payload).toMatchObject({ requestedScopeNotEnforced: true, taskAttempt: { requestedScopeNotEnforced: true, baselineWorkspaceAuthority: 'independent-agent-authority', contract: { effects: { writeScope: { folderAccess: [{ path: '.', permission: 'read' }] } } } } });
      expect(onDelegationDispatched).toHaveBeenCalledTimes(1);
      expect(onDelegationDispatched.mock.calls[0][0]).toMatchObject({ scopeMode: 'fixed-session-permissions', requestedScopeNotEnforced: true, contract: assigns[0].payload.taskAttempt!.contract, routing: { compatibilityFilters: expect.arrayContaining(['fixed-session-permissions-used', 'requested-task-scope-not-enforced']) } });
      expect(onDelegationDispatched.mock.calls[0][0].scope).toBeUndefined();
      expect(onDelegationDispatched.mock.calls[0][0].routing.compatibilityFilters).not.toContain('task-scope-per-turn-checked');
      expect(onDelegationRefused).not.toHaveBeenCalled();
      expect(preflightTaskScope).not.toHaveBeenCalled();
      expect(taskScopeShortfall).not.toHaveBeenCalled();
      expect(offerTaskScopeAccess).not.toHaveBeenCalled();
    } else {
      expect(scoped).toContain('no-executor');
      expect(scoped).toContain('remove only contract.effects.write_scope');
      expect(scoped).toContain('If required, select a member with task scope: per-turn');
    }
    const listed = await tools.run('list_agents', {});
    expect(listed).toContain(supports ? 'CAN be enforced' : 'CANNOT be enforced');
    if (!supports && !fixed) {
      await tools.run('dispatch_task', { agent: entry.id, instruction: 'Read-only review', contract: taskContract() });
      expect(assigns).toHaveLength(1);
      expect(assigns[0].payload.taskScope).toBeUndefined();
    }
  });

  it('surfaces each teammate\'s shell, write, and tool-family facts to the coordinator', async () => {
    const capabilityRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'reviewer', role: 'reviewer', name: 'Reviewer', status: 'idle',
        capabilities: { read: true, write: false, shell: false, toolFamilies: ['read', 'search'] },
      },
    ];
    const capabilityView: TeamView = { list: () => capabilityRoster, resolve: () => undefined };
    const capabilityTeam = new TeamTools('pm', capabilityView, bus, { timeoutMs: 1000 });

    const out = await capabilityTeam.run('list_agents', {});
    expect(out).toContain('shell no');
    expect(out).toContain('write no');
    expect(out).toContain('tool families: read, search');
  });

  it('refuses an explicit shell task for a teammate whose connection has no shell capability', async () => {
    const capabilityRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'reviewer', role: 'reviewer', name: 'Reviewer', status: 'idle',
        capabilities: { read: true, write: false, shell: false, toolFamilies: ['read', 'search'] },
      },
    ];
    const capabilityView: TeamView = {
      list: () => capabilityRoster,
      resolve: (ref) => ref === 'reviewer' ? { id: 'reviewer' } : undefined,
    };
    const routes: string[] = [];
    const capabilityTeam = new TeamTools('pm', capabilityView, bus, {
      timeoutMs: 1000, onRoute: (line) => routes.push(line), taskInputResolver: taskInputResolver(),
    });
    let dispatched = false;
    bus.onType('task.assign', () => { dispatched = true; });

    const out = await capabilityTeam.run('dispatch_task', {
      agent: 'reviewer', instruction: 'Run the configured check and report the result.',
      contract: taskContract({ required_capabilities: { version: 1, capabilities: ['shell'] } }),
    });
    expect(out).toMatch(/no-executor/i);
    expect(out).toMatch(/shell/i);
    const detail = (capabilityTeam as any).delegationCapabilityMismatch('reviewer', {
      requiredCapabilities: { capabilities: ['shell'] },
    });
    expect(detail).toContain('resulting permissions include Run commands');
    expect(detail).not.toContain('resulting permissions include Read files');
    expect(dispatched).toBe(false);
    expect(routes).toEqual([]);
  });

  it('does not infer a shell requirement from a read-only request that merely mentions a command', async () => {
    const capabilityRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'reviewer', role: 'reviewer', name: 'Reviewer', status: 'idle',
        capabilities: { read: true, write: false, shell: false, toolFamilies: ['read', 'search'] },
      },
    ];
    const capabilityView: TeamView = {
      list: () => capabilityRoster,
      resolve: (ref) => ref === 'reviewer' ? { id: 'reviewer' } : undefined,
    };
    const capabilityTeam = new TeamTools('pm', capabilityView, bus, { timeoutMs: 1000 });
    bus.onType('task.assign', (m: Message) => {
      bus.send('reviewer', m.from, 'task.complete', { instruction: 'Read-only audit: no command was attempted.' }, 'normal', m.correlationId);
    });

    const out = await capabilityTeam.run('assign_task', {
      agent: 'reviewer',
      instruction: 'Review the packet and report whether you attempted a command. Read/search only.',
    });
    expect(out).toContain('Read-only audit');
    expect(out).not.toMatch(/capability mismatch/i);
  });

  // v0.9.44: a PM read "write yes" on a read-capable teammate as "not in read-only Folder Access" and
  // refused to delegate a read-only audit. Extra capability is NOT a mismatch — these facts are the
  // connection's tool families, and list_agents does not report Folder Access at all.
  it('list_agents labels capabilities as connection tool families, notes extra is not a mismatch, and does not claim Folder Access', async () => {
    const capabilityRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'architect', role: 'architect', name: 'Architect', status: 'idle',
        capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write', 'search'] },
      },
    ];
    const capabilityView: TeamView = { list: () => capabilityRoster, resolve: () => undefined };
    const capabilityTeam = new TeamTools('pm', capabilityView, bus, { timeoutMs: 1000 });

    const out = await capabilityTeam.run('list_agents', {});
    expect(out).toContain('connection capabilities');
    expect(out).toContain('write yes');
    expect(out).toContain('read yes');
    expect(out).toMatch(/NOT Folder Access/i);
    expect(out).toMatch(/not a mismatch for a read-only task/i);
    expect(out).toMatch(/assignable to a read-only audit/i);
  });

  it('dispatches a read-only task to a teammate with extra write capability (extra is not a mismatch)', async () => {
    const capabilityRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'architect', role: 'architect', name: 'Architect', status: 'idle',
        capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write', 'search'] },
      },
    ];
    const capabilityView: TeamView = {
      list: () => capabilityRoster,
      resolve: (ref) => ref === 'architect' ? { id: 'architect' } : undefined,
    };
    const capabilityTeam = new TeamTools('pm', capabilityView, bus, { timeoutMs: 1000 });
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'architect') {
        bus.send('architect', m.from, 'task.complete', { instruction: 'audit findings' }, 'normal', m.correlationId);
      }
    });

    const out = await capabilityTeam.run('assign_task', { agent: 'architect', instruction: 'Review and audit src/ and report findings.' });
    expect(out).toBe('audit findings');
    expect(out).not.toMatch(/capability mismatch/i);
  });

  it('excludes the standalone Solo agent from delegation (not in list_agents, not resolvable by id)', async () => {
    const withSolo = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'dev', role: 'senior-dev', name: 'Dev', status: 'idle' },
      { id: 'solo', role: 'solo', name: 'Solo', status: 'idle' },
    ];
    // A resolver that WOULD happily hand back the solo by exact id — TeamTools must still refuse it.
    const v: TeamView = { list: () => withSolo, resolve: (ref) => (ref === 'solo' ? { id: 'solo' } : undefined) };
    const t = new TeamTools('pm', v, bus, { timeoutMs: 1000 });

    const listed = await t.run('list_agents', {});
    expect(listed).toContain('dev');
    expect(listed).not.toContain('solo'); // Solo is the user's direct option, never surfaced to the PM

    // Targeting solo explicitly must NOT route there; it refuses and reports back the delegatable
    // roster hint, which offers only real crew roles (solo is never listed as a delegation target).
    const out = await t.run('assign_task', { agent: 'solo', instruction: 'do it' });
    expect(out).not.toMatch(/done|dispatched/i);
    expect(out).toMatch(/no teammate/i);
    expect(out).not.toMatch(/one of:[^)]*solo/i); // solo not offered as a delegatable role
  });

  it('never makes Solo the only automatic contract-routing candidate', async () => {
    const soloOnly: TeamRosterEntry[] = [
      {
        id: 'pm', role: 'pm', name: 'PM', status: 'running',
        capabilities: { read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'], verificationSensors: [], taskScope: 'per-turn' },
      },
      {
        id: 'solo', role: 'solo', name: 'Solo', status: 'idle',
        capabilities: { read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute'], verificationSensors: [], taskScope: 'per-turn' },
      },
    ];
    const routed: Message[] = [];
    const localBus = new MessageBus();
    localBus.onType('task.assign', (message) => routed.push(message));
    const tools = new TeamTools('pm', { list: () => soloOnly, resolve: (ref) => ({ id: ref }) }, localBus, {
      timeoutMs: 1_000,
      taskInputResolver: taskInputResolver(),
    });

    await expect(tools.run('dispatch_task', {
      agent: 'solo', instruction: 'Do not route automatic contract work to Solo.', contract: taskContract(),
    })).resolves.toMatch(/no-executor.*Solo was not used as a fallback/i);
    expect(routed).toEqual([]);
  });

  it('assign_task dispatches to a teammate and returns their result', async () => {
    // Stand in for SessionManager+worker: reply to any task.assign with a task.complete
    // echoing the assign's correlationId (which is what SessionManager does for real).
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') {
        bus.send('dev', m.from, 'task.complete', { instruction: `done: ${m.payload.instruction}` }, 'normal', m.correlationId);
      }
    });

    const out = await team.run('assign_task', { agent: 'senior-dev', instruction: 'build login' });
    expect(out).toBe('done: build login');
  });

  it('carries only an explicit task scope on the assignment and rejects malformed scopes before dispatch', async () => {
    let assignment: Message | undefined;
    bus.onType('task.assign', (m: Message) => {
      assignment = m;
      bus.send('dev', m.from, 'task.complete', { instruction: 'audit complete' }, 'normal', m.correlationId);
    });

    await expect(team.run('assign_task', {
      agent: 'dev',
      instruction: 'Audit the implementation; do not edit.',
      scope: { folderAccess: [{ path: '.', permission: 'read' }] },
    })).resolves.toBe('audit complete');
    expect(assignment?.payload.taskScope).toEqual({ folderAccess: [{ path: '.', permission: 'read' }] });

    assignment = undefined;
    await expect(team.run('assign_task', {
      agent: 'dev',
      instruction: 'Audit the implementation.',
      scope: { folderAccess: [{ path: '', permission: 'write' }] },
    })).resolves.toMatch(/invalid task scope/i);
    expect(assignment).toBeUndefined();
  });

  it('dispatches the exact native CLI with requested scope as intent without consulting another candidate', async () => {
    const scopedRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'designer', role: 'custom', name: 'Product Designer', status: 'idle', capabilities: { read: true, write: true, shell: false, toolFamilies: ['read'], backend: 'claude', taskScope: 'fixed-session-only' as const } },
      { id: 'writer', role: 'custom', name: 'Content Strategist', status: 'idle', capabilities: { read: true, write: true, shell: false, toolFamilies: ['read'], backend: 'openai-compat', taskScope: 'per-turn' as const } },
    ];
    const scopedView: TeamView = { list: () => scopedRoster, resolve: () => undefined };
    const scopedTeam = new TeamTools('pm', scopedView, bus, { timeoutMs: 1000, taskInputResolver: taskInputResolver() });
    const assigns: Message[] = [];
    bus.onType('task.assign', (message: Message) => assigns.push(message));

    const out = await scopedTeam.run('dispatch_task', {
      agent: 'designer',
      instruction: 'Edit the page copy.',
      contract: taskContract({
        effects: {
          read_files: [],
          write_scope: { folder_access: [{ path: 'site', permission: 'readwrite' }] },
          expected_file_effect: 'modify',
        },
        required_capabilities: { version: 1, capabilities: ['write'] },
      }),
    });

    expect(out).toContain('Dispatched contract');
    expect(out).toContain('requested task scope not enforced');
    expect(assigns).toHaveLength(1);
    expect(assigns[0].to).toBe('designer');
    expect(assigns[0].payload.taskScope).toBeUndefined();
    const invalid = await scopedTeam.run('dispatch_task', { agent: 'designer', instruction: 'Save the required result.', contract: taskContract({
      version: 2, effects: { read_files: [], write_scope: { folder_access: [{ path: 'site', permission: 'readwrite' }] }, expected_file_effect: 'create' },
      outputs: [{ output_id: 'summary', path: 'other/summary.md', kind: 'file', required: true }],
      required_capabilities: { version: 1, capabilities: ['write'] },
    }) });
    expect(invalid).toContain('invalid-task-scope: required output');
    expect(assigns).toHaveLength(1);

  });

  it('retains legacy scope refusals and coordinator-only scope enforcement for a fixed session', async () => {
    const fixedRoster: TeamRosterEntry[] = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running', capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'fixed-session-only', backend: 'claude' } },
      { id: 'worker', role: 'custom', name: 'Worker', status: 'idle', capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'fixed-session-only', backend: 'codex' } },
    ];
    const v: TeamView = { list: () => fixedRoster, resolve: ref => ({ id: ref }), preflightTaskScope: () => 'direct enforcement unavailable' };
    const tools = new TeamTools('pm', v, bus, { taskInputResolver: taskInputResolver() });
    const assigns: Message[] = [];
    bus.onType('task.assign', m => assigns.push(m));
    for (const name of ['assign_task', 'assign_task_async']) {
      expect(await tools.run(name, { agent: 'worker', instruction: 'Read.', scope: { folderAccess: [{ path: 'site', permission: 'read' }] } })).toMatch(/task-scoped dispatch refused/i);
    }
    const contract = taskContract({ effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'site', permission: 'read' }] } }, required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'coordinator-only' });
    expect(await tools.run('dispatch_task', { agent: 'worker', instruction: 'Read.', contract })).toMatch(/task-scope/i);
    expect(assigns).toHaveLength(0);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
  });

  it.each(['per-turn', 'unavailable'] as const)('preserves consent and rechecks fixed-session capability after the consent wait (%s)', async capability => {
    const worker: TeamRosterEntry = { id: 'worker', role: 'custom', name: 'Worker', status: 'idle', capabilities: { read: true, write: false, shell: false, toolFamilies: ['read'], taskScope: 'fixed-session-only', backend: 'claude' } };
    const v: TeamView = { list: () => [structuredClone(worker)], resolve: ref => ({ id: ref }), preflightTaskScope: () => capability === 'per-turn' && worker.capabilities!.taskScope === 'per-turn' ? undefined : 'scope unavailable' };
    const assigns: Message[] = [];
    bus.onType('task.assign', m => assigns.push(m));
    const contract = taskContract({ effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'site', permission: 'read' }] } }, required_capabilities: { version: 1, capabilities: ['read'] }, coordinator_brief: { text: 'Review the result.' } });
    const refused = new TeamTools('pm', v, bus, { taskInputResolver: taskInputResolver(), approveCoordinatorBriefEgress: async () => ({ allowed: false }) });
    expect(await refused.runOutcome('dispatch_task', { agent: 'worker', instruction: 'Review.', contract })).toMatchObject({ status: 'refused', reason: 'consent' });
    const changed = new TeamTools('pm', v, bus, { taskInputResolver: taskInputResolver(), approveCoordinatorBriefEgress: async () => {
      worker.capabilities!.taskScope = capability;
      return { allowed: true };
    } });
    const result = await changed.run('dispatch_task', { agent: 'worker', instruction: 'Review.', contract });
    if (capability === 'unavailable') {
      expect(result).toMatch(/no-executor.*task-scope/is);
      expect(result).not.toContain('changed before assignment');
      expect(assigns).toHaveLength(0);
    } else {
      expect(result).toContain('Handle:');
      expect(assigns[0].payload.taskScope).toBeDefined();
    }
  });

  it('rechecks a fixed-session snapshot again at assignment after brief consent', async () => {
    const worker: TeamRosterEntry = { id: 'worker', role: 'custom', name: 'Worker', status: 'idle', capabilities: { read: true, write: false, shell: false, toolFamilies: ['read'], taskScope: 'fixed-session-only', backend: 'claude' } };
    const v: TeamView = { list: () => [structuredClone(worker)], resolve: ref => ({ id: ref }), preflightTaskScope: () => undefined };
    const resolver = taskInputResolver(); const begin = resolver.beginAttempt.bind(resolver);
    vi.spyOn(resolver, 'beginAttempt').mockImplementation(async (...args) => {
      const attempt = await begin(...args); worker.capabilities!.taskScope = 'per-turn'; return attempt;
    });
    const assigns: Message[] = []; bus.onType('task.assign', m => assigns.push(m));
    const tools = new TeamTools('pm', v, bus, { taskInputResolver: resolver, approveCoordinatorBriefEgress: async () => ({ allowed: true }) });
    const contract = taskContract({ effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'site', permission: 'read' }] } }, required_capabilities: { version: 1, capabilities: ['read'] }, coordinator_brief: { text: 'Review the result.' } });
    expect(await tools.run('dispatch_task', { agent: 'worker', instruction: 'Review.', contract })).toContain('changed before assignment');
    expect(assigns).toHaveLength(0);
  });

  it('records an omitted scope as fixed session permissions, never task-level isolation', async () => {
    const receipts: any[] = [];
    const receiptTeam = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      onDelegationDispatched: (event) => receipts.push(event),
    });
    bus.onType('task.assign', (message: Message) => {
      bus.send('dev', message.from, 'task.complete', { instruction: 'done' }, 'normal', message.correlationId);
    });

    expect(await receiptTeam.run('assign_task', { agent: 'dev', instruction: 'Review the page.' })).toBe('done');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      requestedAgent: 'dev', agentId: 'dev', scopeMode: 'fixed-session-permissions',
      routing: { taskClassification: 'general', requiredCapabilities: [] },
    });
    expect(receipts[0].routing.compatibilityFilters).toContain('fixed-session-permissions-used');
  });

  it('classifies delegated replies from framework evidence, not the teammate\'s Done text', async () => {
    const evidenceTeam = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      attempt += 1;
      const payload = attempt === 1
        ? {
            instruction: 'Done — tests passed.',
            metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/login.ts'] } },
          }
        : attempt === 2
          ? {
              instruction: 'Done.',
              metadata: { delegationEvidence: { hadToolActions: false, changedFiles: [] } },
            }
          : attempt === 3
            ? {
                instruction: 'Implemented the login flow.',
                metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/login.ts'], verification: { ran: true, passed: true, command: 'npm test', source: 'command-exit-zero' } } },
              }
            : {
                instruction: 'The market has three primary competitors and the cited sources support the comparison.',
                metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
              };
      bus.send('dev', m.from, 'task.complete', payload, 'normal', m.correlationId);
    });

    const unverified = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'implement login' });
    expect(unverified).toContain('[delegation: replied-not-verified]');
    expect(unverified).toContain('changed files (recorded): src/login.ts');
    expect(unverified).toContain('run_checks was NOT run (framework recorded)');
    expect(unverified).not.toContain('claimed verification passed');

    const noEvidence = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'do something' });
    expect(noEvidence).toContain('[delegation: no-evidence]');

    const verified = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'implement login with tests', verification_plan: { sensors: ['command-exit-zero'], none_applies: 'report-no-applicable-sensor' } });
    expect(verified).toContain('[delegation: verified]');
    // The declared sensor is a command's exit status. The evidence names that command as one, not as run_checks.
    expect(verified).toContain('verification: the last recorded run was a command (npm test), not run_checks; it exited 0 (framework recorded).');
    expect(verified).not.toContain('run_checks (npm test) passed');

    const informational = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'research the market' });
    expect(informational).toContain('[delegation: tool-activity-recorded]');
    expect(informational).toContain('(none recorded)');
  });

  // The evidence called the last command a teammate ran `run_checks`. After a refused `echo hi` a PM reported to the
  // person that "the run_checks gate didn't pass", though no check had run.
  it('names a command the teammate ran as a command, never as run_checks', async () => {
    const evidenceTeam = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    const verifications = [
      { ran: true, passed: true, command: 'echo hi', source: 'command-exit-zero' },
      { ran: true, passed: false, command: 'echo hi', source: 'command-exit-zero' },
      { ran: true, passed: false, source: 'run-checks' },
    ];
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      const verification = verifications[attempt++];
      bus.send('dev', m.from, 'task.complete', {
        instruction: 'Done.',
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/a.ts'], verification } },
      }, 'normal', m.correlationId);
    });

    const exitedZero = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'first' });
    expect(exitedZero).toContain('[delegation: replied-not-verified]');
    expect(exitedZero).toContain('verification: the last recorded run was a command (echo hi), not run_checks; it exited 0 (framework recorded).');
    expect(exitedZero).not.toContain('run_checks (echo hi) passed');

    const nonZero = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'second' });
    expect(nonZero).toContain('verification: the last recorded run was a command (echo hi), not run_checks; it did not exit 0 (framework recorded).');
    expect(nonZero).not.toContain('run_checks ran but did not pass');

    const checks = await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'third' });
    expect(checks).toContain('verification: run_checks ran but did not pass (framework recorded).');
  });

  it('captures an explicit coordinator rejection, forwards its reason, and keeps acceptance counters honest', async () => {
    const dispositions: Array<{ disposition: string; reason?: string }> = [];
    const evidence = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      evidenceEnabled: true,
      onDelegationDisposition: (event) => dispositions.push(event),
    });
    bus.onType('task.assign', (m: Message) => {
      bus.send('dev', m.from, 'task.complete', {
        instruction: 'Implemented and checked the feature.',
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/feature.ts'], verification: { ran: true, passed: true, command: 'npm test', source: 'command-exit-zero' } } },
      }, 'normal', m.correlationId);
    });

    const result = await evidence.run('assign_task', { agent: 'dev', instruction: 'implement the feature', verification_plan: { sensors: ['command-exit-zero'], none_applies: 'report-no-applicable-sensor' } });
    const handle = /Handle: ([^\s.]+)/.exec(result)?.[1];
    expect(handle).toBeTruthy();
    expect(result).toContain('[delegation: verified]');
    expect(await evidence.run('record_task_disposition', { handle, disposition: 'rejected' })).toMatch(/requires a concrete reason/i);

    const rejection = await evidence.run('record_task_disposition', {
      handle,
      disposition: 'rejected',
      reason: 'The acceptance table is missing from the report.',
    });
    expect(rejection).toContain('visibly amended');
    expect(dispositions).toHaveLength(1);
    expect(dispositions[0]).toMatchObject({
      disposition: 'rejected',
      reason: 'The acceptance table is missing from the report.',
      outcome: 'verified',
    });
    const forwarded = bus.query({ type: 'agent.message', from: 'pm', to: 'dev' });
    expect(forwarded).toHaveLength(1);
    expect(String(forwarded[0].payload.instruction)).toContain('acceptance table is missing');

    const metrics = await evidence.run('delegation_metrics', {});
    expect(metrics).toContain('delegated tasks settled: 1');
    expect(metrics).toContain('complete deliveries: 1');
    expect(metrics).toContain('coordinator-accepted: 0/1');
    expect(metrics).toContain('green framework verdict then coordinator-rejected: 1/1 (100.0%)');
    expect(metrics).toContain('NOT enterprise/customer acceptance');
    expect(metrics).toContain("A person's run verdict, when recorded, remains separate");
    expect(metrics).not.toContain('This release has no human acceptance layer');
  });

  it('keeps needs-rework on the same teammate and requires a real new dispatch to supersede a result', async () => {
    const replacementRoster = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'fe', role: 'custom', name: 'Frontend Engineer', status: 'idle', capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'per-turn' as const } },
      { id: 'writer', role: 'custom', name: 'Content Strategist', status: 'idle', capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'per-turn' as const } },
    ];
    const replacementView: TeamView = { list: () => replacementRoster, resolve: () => undefined };
    const replacementTeam = new TeamTools('pm', replacementView, bus, { timeoutMs: 1000, evidenceEnabled: true });
    const assignments: Message[] = [];
    bus.onType('task.assign', (message: Message) => {
      assignments.push(message);
      bus.send(String(message.to), message.from, 'task.complete', {
        instruction: `${message.to} completed the task.`,
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
      }, 'normal', message.correlationId);
    });

    const first = await replacementTeam.run('assign_task', { agent: 'fe', instruction: 'Write the biography paragraph.' });
    const firstHandle = /Handle: ([^\s.]+)/.exec(first)?.[1]!;
    expect(await replacementTeam.run('record_task_disposition', {
      handle: firstHandle, disposition: 'needs-rework', reason: 'The paragraph repeats the domain list.',
    })).toContain('sent to fe');
    expect(bus.query({ type: 'agent.message', from: 'pm', to: 'fe' })).toHaveLength(1);
    expect(assignments).toHaveLength(1); // rework is a message, never an implicit hand-off

    const second = await replacementTeam.run('assign_task', { agent: 'fe', instruction: 'Write the corrected biography paragraph.' });
    const secondHandle = /Handle: ([^\s.]+)/.exec(second)?.[1]!;
    expect(await replacementTeam.run('record_task_disposition', {
      handle: secondHandle, disposition: 'superseded', reason: 'This is copy work, not frontend work.',
    })).toMatch(/requires replacement_handle/i);

    const replacement = await replacementTeam.run('assign_task_async', { agent: 'writer', instruction: 'Write the corrected biography paragraph.' });
    const replacementHandle = /Handle: ([^\s.]+)/.exec(replacement)?.[1]!;
    expect(await replacementTeam.run('record_task_disposition', {
      handle: secondHandle,
      disposition: 'superseded',
      reason: 'This is copy work, not frontend work.',
      replacement_handle: replacementHandle,
    })).toContain(`Replacement ${replacementHandle} was host-dispatched to writer`);
    expect(assignments.map((message) => message.to)).toEqual(['fe', 'fe', 'writer']);
  });

  it('keeps a host-sent rework live until its teammate replies', async () => {
    const replies: Array<{ handle: string; agentId: string }> = [];
    const ready: Array<{ handle: string; ref: string; text: string }> = [];
    const reworkTeam = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      evidenceEnabled: true,
      onDelegationReworkReply: (event) => replies.push(event),
      onAsyncResultReady: (result) => { ready.push(result); return true; },
    });
    bus.onType('task.assign', (message: Message) => {
      bus.send('dev', 'pm', 'task.complete', {
        instruction: 'Initial result.',
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
      }, 'normal', message.correlationId);
    });

    const first = await reworkTeam.run('assign_task', { agent: 'dev', instruction: 'Draft the release note.' });
    const handle = /Handle: ([^\s.]+)/.exec(first)?.[1]!;
    await reworkTeam.run('record_task_disposition', {
      handle, disposition: 'needs-rework', reason: 'State the upgrade path explicitly.',
    });

    expect(reworkTeam.coordinatorCloseoutState()).toMatchObject({ hasLiveDelegationWork: true });
    expect(replies).toEqual([]);

    bus.send('dev', 'pm', 'task.complete', { instruction: 'Reworked result.' }, 'normal', handle);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(reworkTeam.coordinatorCloseoutState()).toMatchObject({ hasLiveDelegationWork: false });
    expect(ready).toEqual([expect.objectContaining({ handle, ref: 'dev', reason: 'rework-reply', text: expect.stringContaining('Reworked result.') })]);
    expect(reworkTeam.isAsyncResultReady(handle)).toBe(true);
    expect(replies).toEqual([]);
  });

  it('a rework turn records its own evidence, and the record covers both turns', async () => {
    // Field, 4c06a304 S7a: the first turn called no tools, the second wrote the file, and the record stayed no-evidence.
    const recorded: Array<{ outcome: string; evidence: { changedFiles: string[]; hadToolActions: boolean } }> = [];
    const ready: Array<{ text: string }> = [];
    const reworkTeam = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      evidenceEnabled: true,
      onDelegationEvidence: (event) => recorded.push(event),
      onAsyncResultReady: (event) => { ready.push(event); return true; },
    });
    bus.onType('task.assign', (message: Message) => {
      bus.send('dev', 'pm', 'task.complete', {
        instruction: 'I cannot reach those paths.',
        metadata: { delegationEvidence: { hadToolActions: false, changedFiles: [] } },
      }, 'normal', message.correlationId);
    });
    const first = await reworkTeam.run('assign_task', { agent: 'dev', instruction: 'Write done.txt.' });
    const handle = /Handle: ([^\s.]+)/.exec(first)?.[1]!;
    expect(recorded.at(-1)).toMatchObject({ outcome: 'no-evidence', evidence: { changedFiles: [], hadToolActions: false } });

    await reworkTeam.run('record_task_disposition', { handle, disposition: 'needs-rework', reason: 'Use your file tools.' });
    bus.send('dev', 'pm', 'task.complete', {
      instruction: 'Wrote done.txt.',
      metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['done.txt'] } },
    }, 'normal', handle);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(recorded.at(-1)).toMatchObject({ outcome: 'replied-not-verified', evidence: { changedFiles: ['done.txt'], hadToolActions: true } });
    // The coordinator reads what the record says, not only what the worker says.
    expect(ready.at(-1)?.text).toContain('changed files (recorded): done.txt');

    // A second rework that only replies keeps the file the turn before it changed.
    await reworkTeam.run('record_task_disposition', { handle, disposition: 'needs-rework', reason: 'State the file size.' });
    bus.send('dev', 'pm', 'task.complete', {
      instruction: 'It is empty.',
      metadata: { delegationEvidence: { hadToolActions: false, changedFiles: [] } },
    }, 'normal', handle);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(recorded.at(-1)).toMatchObject({ evidence: { changedFiles: ['done.txt'], hadToolActions: true } });
  });

  it('uses the rework-reply notice only when the async-result wake cannot be queued', async () => {
    const fallback: Array<{ handle: string; agentId: string }> = [];
    const reworkTeam = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      evidenceEnabled: true,
      onAsyncResultReady: () => false,
      onDelegationReworkReply: (event) => fallback.push(event),
    });
    bus.onType('task.assign', (message: Message) => {
      bus.send('dev', 'pm', 'task.complete', { instruction: 'Initial result.' }, 'normal', message.correlationId);
    });

    const first = await reworkTeam.run('assign_task', { agent: 'dev', instruction: 'Draft the release note.' });
    const handle = /Handle: ([^\s.]+)/.exec(first)?.[1]!;
    await reworkTeam.run('record_task_disposition', {
      handle, disposition: 'needs-rework', reason: 'State the upgrade path explicitly.',
    });
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Reworked result.' }, 'normal', handle);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(fallback).toEqual([expect.objectContaining({ handle, agentId: 'dev' })]);
  });

  it('reports the under-crediting direction and retains the expanded disposition vocabulary', async () => {
    const evidence = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    bus.onType('task.assign', (m: Message) => {
      bus.send('dev', m.from, 'task.complete', {
        instruction: 'The answer follows from the prior session context and is complete.',
        metadata: { delegationEvidence: { hadToolActions: false, changedFiles: [] } },
      }, 'normal', m.correlationId);
    });

    const result = await evidence.run('assign_task', { agent: 'dev', instruction: 'answer from already-returned context; do not reread' });
    const handle = /Handle: ([^\s.]+)/.exec(result)?.[1];
    expect(result).toContain('[delegation: no-evidence]');
    expect(evidence.coordinatorCloseoutState()).toMatchObject({ settledButUndisposed: 1, idleWithNoLiveWork: 1 });
    expect(await evidence.run('record_task_disposition', {
      handle,
      disposition: 'accepted-despite-framework-no-evidence',
    })).toMatch(/acceptance despite framework no-evidence/i);

    const metrics = await evidence.run('delegation_metrics', {});
    expect(metrics).toContain('framework no-evidence/timed-out/replied-not-verified then coordinator-accepted: 1/1 (100.0%)');
    expect(metrics).toContain('settled-but-undisposed:');
    expect(metrics).toContain('accepted-but-ungated:');
    expect(metrics).toContain('idle-with-no-live-work:');
    const disposition = evidence.specs().find((spec) => spec.function.name === 'record_task_disposition');
    expect(disposition?.function.parameters.properties.disposition.enum).toEqual(expect.arrayContaining([
      'needs-rework', 'deferred', 'accepted-with-caveat', 'accepted-after-rework',
      'accepted-despite-framework-no-evidence', 'superseded',
    ]));
  });

  it('keeps accepted partial delivery counts independent from evidence under-crediting', async () => {
    const evidence = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    let dispatch = 0;
    bus.onType('task.assign', (message: Message) => {
      dispatch += 1;
      bus.send('dev', message.from, 'task.partial', {
        instruction: dispatch === 1 ? 'Verified work remains incomplete.' : 'Incomplete report with no framework evidence.',
        metadata: {
          completionState: 'partial',
          unfinishedActivity: 'Finish the remaining step.',
          delegationEvidence: dispatch === 1
            ? {
                hadToolActions: true,
                changedFiles: ['src/feature.ts'],
                verification: { ran: true, passed: true, command: 'npm test', source: 'command-exit-zero' },
              }
            : { hadToolActions: false, changedFiles: [] },
        },
      }, 'normal', message.correlationId);
    });

    const verified = await evidence.run('assign_task', {
      agent: 'dev', instruction: 'Implement part one.',
      verification_plan: { sensors: ['command-exit-zero'], none_applies: 'report-no-applicable-sensor' },
    });
    const verifiedHandle = /Handle: ([^\s.]+)/.exec(verified)?.[1]!;
    await evidence.run('record_task_disposition', { handle: verifiedHandle, disposition: 'accepted' });
    let metrics = await evidence.run('delegation_metrics', {});
    expect(metrics).toContain('delegated tasks settled: 1.');
    expect(metrics).toContain('complete deliveries: 0.');
    expect(metrics).toContain('partial deliveries: 1.');
    expect(metrics).toContain('accepted partial deliveries: 1/1.');
    expect(metrics).toContain('framework no-evidence/timed-out/replied-not-verified then coordinator-accepted: 0/1 (0.0%).');

    const noEvidence = await evidence.run('assign_task', { agent: 'dev', instruction: 'Produce part two.' });
    const noEvidenceHandle = /Handle: ([^\s.]+)/.exec(noEvidence)?.[1]!;
    await evidence.run('record_task_disposition', {
      handle: noEvidenceHandle,
      disposition: 'accepted-despite-framework-no-evidence',
    });
    metrics = await evidence.run('delegation_metrics', {});
    expect(metrics).toContain('delegated tasks settled: 2.');
    expect(metrics).toContain('complete deliveries: 0.');
    expect(metrics).toContain('partial deliveries: 2.');
    expect(metrics).toContain('accepted partial deliveries: 2/2.');
    expect(metrics).toContain('framework no-evidence/timed-out/replied-not-verified then coordinator-accepted: 1/2 (50.0%).');
  });

  it.each([false, true])('continues a safety-stopped task on the same worker conversation with fresh attempt authority (fixed=%s)', async fixed => {
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const scopeView: TeamView = fixed ? { ...view, list: () => roster.map(entry => entry.id === 'dev' ? { ...entry, capabilities: { ...entry.capabilities!, backend: 'codex', taskScope: 'fixed-session-only' as const } } : entry), preflightTaskScope: () => 'cannot enforce native scope' } : view;
    const resumable = new TeamTools('pm', scopeView, bus, {
      timeoutMs: 1000,
      cwd: process.cwd(),
      taskInputResolver: taskInputResolver(),
      evidenceEnabled: true,
    });

    const dispatched = await resumable.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Read the long specification and return PASS or FAIL.',
      contract: fixed ? taskContract({ effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'docs', permission: 'read' }] } }, required_capabilities: { version: 1, capabilities: ['read'] } }) : taskContract(),
    });
    const stoppedHandle = /Handle: ([^\s.]+)/.exec(dispatched)![1];
    const first = assignments[0];
    bus.send('dev', 'pm', 'task.partial', {
      instruction: 'Stopped: step safety limit after 100 steps.\n\nFAIL — unchecked: final URL scan.',
      metadata: {
        completionState: 'partial',
        unfinishedActivity: 'Finish the URL scan.',
        stopped: true,
        stopReason: 'step-safety-limit',
        delegationEvidence: { hadToolActions: true, changedFiles: [] },
      },
    }, 'normal', stoppedHandle);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const continued = await resumable.run('continue_task', {
      handle: stoppedHandle,
      focus: 'Finish only the final URL scan and return PASS or FAIL.',
    });

    if (fixed) {
      expect(continued).toContain('requested task scope not enforced');
      expect(assignments[1].payload.taskScope).toBeUndefined();
      expect(assignments[1].payload.taskAttempt?.contract.effects.writeScope).toEqual(first.payload.taskAttempt?.contract.effects.writeScope);
      expect(assignments[1].payload.taskAttempt?.requestedScopeNotEnforced).toBe(true);
    }
    expect(continued).toMatch(/Continued stopped task .*same dev conversation/i);
    expect(assignments).toHaveLength(2);
    expect(assignments[1].to).toBe(first.to);
    expect(assignments[1].correlationId).not.toBe(first.correlationId);
    expect(assignments[1].payload.taskAttempt?.attemptId).not.toBe(first.payload.taskAttempt?.attemptId);
    expect(assignments[1].payload.instruction).toMatch(/HOST CONTINUATION[\s\S]*existing conversation[\s\S]*final URL scan/i);
    expect(await resumable.run('continue_task', { handle: stoppedHandle })).toMatch(/not a resumable stopped task/i);
    resumable.cancelPending('test cleanup');
  });

  it('reports accepted-but-ungated only for an accepted file-changing result without a passing check', async () => {
    const evidence = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    let dispatch = 0;
    bus.onType('task.assign', (m: Message) => {
      dispatch += 1;
      const fileChanging = dispatch === 1;
      bus.send('dev', m.from, 'task.complete', {
        instruction: fileChanging ? 'Changed src/feature.ts; the check failed.' : 'Read-only review complete.',
        metadata: {
          delegationEvidence: {
            hadToolActions: true,
            changedFiles: fileChanging ? ['src/feature.ts'] : [],
            verification: fileChanging ? { ran: true, passed: false, command: 'npm test' } : { ran: false, passed: false },
          },
        },
      }, 'normal', m.correlationId);
    });

    const changed = await evidence.run('assign_task', { agent: 'dev', instruction: 'change the feature' });
    const changedHandle = /Handle: ([^\s.]+)/.exec(changed)?.[1];
    await evidence.run('record_task_disposition', { handle: changedHandle, disposition: 'accepted' });
    expect(evidence.coordinatorCloseoutState()).toMatchObject({ settledButUndisposed: 0, acceptedButUngated: 1, idleWithNoLiveWork: 0 });

    const readOnly = await evidence.run('assign_task', { agent: 'dev', instruction: 'review the feature' });
    const readOnlyHandle = /Handle: ([^\s.]+)/.exec(readOnly)?.[1];
    await evidence.run('record_task_disposition', { handle: readOnlyHandle, disposition: 'accepted' });
    // A read-only acceptance is fully disposed and cannot arm the closeout nudge.
    expect(evidence.coordinatorCloseoutState()).toMatchObject({ settledButUndisposed: 0, acceptedButUngated: 1, idleWithNoLiveWork: 0 });
  });

  it('discharges only acceptances observed before a later passing coordinator check, without rewriting evidence', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-24T10:00:00.000Z'));
      const evidence = new TeamTools('pm', view, bus, {
        timeoutMs: 1000,
        cwd: process.cwd(),
        evidenceEnabled: true,
        verifyCommand: 'npm test',
        prepareCommand: directPreparer(async () => ({ code: 0, output: 'all green' })),
      });
      bus.onType('task.assign', (m: Message) => {
        bus.send('dev', m.from, 'task.complete', {
          instruction: 'Changed src/feature.ts.',
          metadata: {
            delegationEvidence: {
              hadToolActions: true,
              changedFiles: ['src/feature.ts'],
              verification: { ran: true, passed: false, command: 'npm test' },
            },
          },
        }, 'normal', m.correlationId);
      });

      const first = await evidence.run('assign_task', { agent: 'dev', instruction: 'change the feature' });
      const firstHandle = /Handle: ([^\s.]+)/.exec(first)?.[1]!;
      await evidence.run('record_task_disposition', { handle: firstHandle, disposition: 'accepted' });
      expect(evidence.coordinatorCloseoutState()).toMatchObject({ acceptedButUngated: 1 });
      const immutableReceipt = (evidence as any).settledDelegations.get(firstHandle).evidence;

      // A check in the following coordinator turn resolves that earlier acceptance, but does not alter its receipt.
      vi.setSystemTime(new Date('2026-08-24T10:01:00.000Z'));
      expect(await evidence.run('run_checks', {})).toMatch(/\[checks passed\]/);
      expect(evidence.coordinatorCloseoutState()).toMatchObject({ acceptedButUngated: 0 });
      expect((evidence as any).settledDelegations.get(firstHandle).evidence).toBe(immutableReceipt);
      expect(immutableReceipt.verification).toEqual({ ran: true, passed: false, command: 'npm test' });

      // A later acceptance is not retroactively covered by that prior check: this is the second-turn direction.
      vi.setSystemTime(new Date('2026-08-24T10:02:00.000Z'));
      const second = await evidence.run('assign_task', { agent: 'dev', instruction: 'change a second feature' });
      const secondHandle = /Handle: ([^\s.]+)/.exec(second)?.[1]!;
      await evidence.run('record_task_disposition', { handle: secondHandle, disposition: 'accepted' });
      expect(evidence.coordinatorCloseoutState()).toMatchObject({ acceptedButUngated: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  // The coordinator's turn loop reads these verdicts to decide whether anything is still owed. A read-only
  // task can be completed while remaining an explicit mechanism-only record, not a green delivery verdict.
  it('hands the coordinator the framework verdict of each settled delegation, then clears it', async () => {
    const evidenceTeam = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      attempt += 1;
      const payload = attempt === 1
        ? { // read-only research: tools used, nothing written — nothing left to verify
            instruction: 'Read the file; here are my conclusions.',
            metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
          }
        : { // a write nobody checked — the coordinator still owes verification
            instruction: 'Rewrote the module.',
            metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/login.ts'] } },
          };
      bus.send('dev', m.from, 'task.complete', payload, 'normal', m.correlationId);
    });

    expect(evidenceTeam.takeSettledOutcomes()).toEqual([]); // nothing delegated yet

    await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'read src/calculator.js' });
    expect(evidenceTeam.takeSettledOutcomes()).toEqual(['tool-activity-recorded']);
    expect(evidenceTeam.takeSettledOutcomes()).toEqual([]); // reading drains — a later turn must not re-see it

    await evidenceTeam.run('assign_task', { agent: 'dev', instruction: 'rewrite the module' });
    expect(evidenceTeam.takeSettledOutcomes()).toEqual(['replied-not-verified']);
  });

  it('records a timed-out delegation distinctly while still nudging the coordinator', async () => {
    const observations: Array<{ outcome: string; completionState: string }> = [];
    const silent = new TeamTools('pm', view, bus, {
      timeoutMs: 20,
      evidenceEnabled: true,
      onDelegationEvidence: ({ outcome, evidence }) => observations.push({ outcome, completionState: evidence.completionState }),
    });
    // No task.assign listener: the teammate never answers.
    const out = await silent.run('assign_task', { agent: 'dev', instruction: 'build it' });
    expect(out).toContain('timed out');
    expect(silent.takeSettledOutcomes()).toEqual(['timed-out']);
    expect(observations).toEqual([{ outcome: 'timed-out', completionState: 'not-observed' }]);
  });

  it.each([
    ['task.complete', 'complete'],
    ['task.partial', 'partial'],
    ['system.error', 'not-observed'],
  ] as const)('maps punctual %s through the production settlement path to %s', async (type, expected) => {
    const localBus = new MessageBus();
    const observed: string[] = [];
    const local = new TeamTools('pm', view, localBus, {
      timeoutMs: 1000,
      evidenceEnabled: true,
      onDelegationEvidence: ({ evidence: record }) => observed.push(record.completionState),
    });
    localBus.onType('task.assign', (message) => {
      if (type === 'task.partial') {
        localBus.send('dev', 'pm', type, {
          instruction: 'Partial report.',
          metadata: { completionState: 'partial', unfinishedActivity: 'Finish checks.' },
        }, 'normal', message.correlationId);
      } else {
        localBus.send('dev', 'pm', type, { instruction: type === 'system.error' ? 'Failed.' : 'Done.' }, 'normal', message.correlationId);
      }
    });

    await local.run('assign_task', { agent: 'dev', instruction: 'Do it.' });
    expect(observed.at(-1)).toBe(expected);
    localBus.dispose();
  });

  it.each([
    ['task.complete', 'complete'],
    ['task.partial', 'partial'],
  ] as const)('records the result outcome when late %s records %s completion', async (type, expected) => {
    const localBus = new MessageBus();
    const observed: Array<{ outcome: string; completionState: string }> = [];
    const ready: string[] = [];
    const local = new TeamTools('pm', view, localBus, {
      timeoutMs: 20,
      evidenceEnabled: true,
      onDelegationEvidence: ({ outcome, evidence: record }) => observed.push({ outcome, completionState: record.completionState }),
      onAsyncResultReady: (result) => ready.push(result.text),
    });
    let assignment: Message | undefined;
    localBus.onType('task.assign', (message) => { assignment = message; });
    await local.run('assign_task', { agent: 'dev', instruction: 'Do it.' });
    if (type === 'task.partial') {
      localBus.send('dev', 'pm', type, {
        instruction: 'Partial report.',
        metadata: { completionState: 'partial', unfinishedActivity: 'Finish checks.' },
      }, 'normal', assignment!.correlationId);
    } else {
      localBus.send('dev', 'pm', type, { instruction: 'Done.' }, 'normal', assignment!.correlationId);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(observed.at(-1)).toEqual({ outcome: 'no-evidence', completionState: expected });
    expect(ready).toHaveLength(1);
    local.consumeAsyncResult(assignment!.correlationId!);
    localBus.dispose();
  });

  it('forwards only opaque current-turn user-source receipts on task.assign', async () => {
    const source = {
      assetId: 'content-41', kind: 'context-mention' as const, label: 'Customer brief', location: '@brief.md',
      textBytes: 814, mediaKind: 'text' as const,
    };
    // This cannot occur through the typed descriptor, but protects the transport boundary if a future
    // caller hands it a richer object: task.assign must still carry ids/metadata only.
    const richerSource = { ...source, text: 'customer secret source body' };
    team.setDelegationContentSources([richerSource]);
    let assignment: Message | undefined;
    bus.onType('task.assign', (message) => { assignment = message; });

    await team.run('assign_task_async', { agent: 'dev', instruction: 'Extract the requested title.' });

    expect(assignment?.payload.delegationContentSources).toEqual([source]);
    expect(JSON.stringify(assignment?.payload)).not.toContain('customer secret source body');
    team.setDelegationContentSources(undefined);
    await team.run('assign_task_async', { agent: 'tester', instruction: 'Run the independent check.' });
    expect(bus.query({ type: 'task.assign' }).at(-1)?.payload.delegationContentSources).toEqual([]);
    team.cancelPending('test cleanup');
  });

  it('returns framework evidence when async work is collected with await_tasks', async () => {
    const evidenceTeam = new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true });
    bus.onType('task.assign', (m: Message) => {
      bus.send('dev', m.from, 'task.complete', {
        instruction: 'Changed the API.',
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/api.ts'] } },
      }, 'normal', m.correlationId);
    });

    await evidenceTeam.run('assign_task_async', { agent: 'dev', instruction: 'change API' });
    const out = await evidenceTeam.run('await_tasks', {});
    expect(out).toContain('[delegation: replied-not-verified]');
    expect(out).toContain('src/api.ts');
  });

  // A worktree-isolated worker has a different root, so a shared-root ABSOLUTE path would land outside its
  // sandbox. The PM's delegation must convert those to workspace-relative before sending.
  it('normalizes shared-root absolute paths in a delegated instruction to workspace-relative', async () => {
    const t = new TeamTools('pm', view, bus, { timeoutMs: 1000, cwd: 'C:\\proj' });
    let received = '';
    bus.onType('task.assign', (m: Message) => {
      received = String(m.payload.instruction);
      bus.send(m.to, m.from, 'task.complete', { instruction: 'ok' }, 'normal', m.correlationId);
    });
    await t.run('assign_task', { agent: 'senior-dev', instruction: 'Edit C:\\proj\\src\\app.js and C:/proj/src/x.ts now' });
    expect(received).toContain('src\\app.js');
    expect(received).toContain('src/x.ts');
    expect(received).not.toContain('C:\\proj\\');
    expect(received).not.toContain('C:/proj/');
  });

  it('Router v1: audits why a delegation went to a teammate (onRoute)', async () => {
    const routes: string[] = [];
    const t = new TeamTools('pm', view, bus, { timeoutMs: 1000, onRoute: (l) => routes.push(l) });
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') { bus.send('dev', m.from, 'task.complete', { instruction: 'ok' }, 'normal', m.correlationId); }
    });
    await t.run('assign_task', { agent: 'senior-dev', instruction: 'x' });
    expect(routes).toHaveLength(1);
    expect(routes[0]).toContain('Routed "senior-dev" → dev');
    expect(routes[0]).toMatch(/only 'senior-dev' on the team/);
  });

  it('Router: prefers a FREE teammate (idle or stopped) over a BUSY (running) one', async () => {
    const devs = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'dev-busy', role: 'senior-dev', name: 'DevA', status: 'running' }, // already working
      { id: 'dev-stopped', role: 'senior-dev', name: 'DevB', status: 'stopped' }, // free — auto-starts on assign
    ];
    const v: TeamView = { list: () => devs, resolve: () => undefined };
    const routes: string[] = [];
    const t = new TeamTools('pm', v, bus, { timeoutMs: 1000, onRoute: (l) => routes.push(l) });
    let routedTo = '';
    bus.onType('task.assign', (m: Message) => {
      routedTo = m.to;
      bus.send(m.to, m.from, 'task.complete', { instruction: 'ok' }, 'normal', m.correlationId);
    });
    await t.run('assign_task', { agent: 'senior-dev', instruction: 'x' });
    expect(routedTo).toBe('dev-stopped'); // a stopped teammate is FREE and beats a busy/running one
    expect(routes[0]).toContain('→ dev-stopped');
  });

  it('Router: only an ERRORED teammate is excluded when a usable one shares the role', async () => {
    const devs = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      { id: 'dev-err', role: 'senior-dev', name: 'DevA', status: 'error' },
      { id: 'dev-ok', role: 'senior-dev', name: 'DevB', status: 'idle' },
    ];
    const v: TeamView = { list: () => devs, resolve: () => undefined };
    let routedTo = '';
    const t = new TeamTools('pm', v, bus, { timeoutMs: 1000 });
    bus.onType('task.assign', (m: Message) => {
      routedTo = m.to;
      bus.send(m.to, m.from, 'task.complete', { instruction: 'ok' }, 'normal', m.correlationId);
    });
    await t.run('assign_task', { agent: 'senior-dev', instruction: 'x' });
    expect(routedTo).toBe('dev-ok'); // never the errored one
  });

  it('assign_task surfaces a teammate error', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') {
        bus.send('dev', m.from, 'system.error', { instruction: 'compile failed' }, 'normal', m.correlationId);
      }
    });
    const out = await team.run('assign_task', { agent: 'dev', instruction: 'x' });
    expect(out).toMatch(/Error from dev: compile failed/);
  });

  it('assign_task rejects unknown agent and self-assignment', async () => {
    expect(await team.run('assign_task', { agent: 'ghost', instruction: 'x' })).toMatch(/no teammate "ghost"/);
    expect(await team.run('assign_task', { agent: 'pm', instruction: 'x' })).toMatch(/cannot assign a task to yourself/);
  });

  it('assign_task times out if no teammate replies', async () => {
    const out = await team.run('assign_task', { agent: 'dev', instruction: 'silent' });
    expect(out).toMatch(/timed out after 1s waiting for dev/);
  });

  it('does not let a heartbeat without observed tool work renew a blocking deadline (D2 mutation gate)', async () => {
    vi.useFakeTimers();
    try {
      const guarded = new TeamTools('pm', view, bus, { timeoutMs: 100 });
      bus.onType('task.assign', (message: Message) => {
        for (const at of [25, 50, 75, 100, 125]) {
          setTimeout(() => {
            bus.send('dev', message.from, 'task.status', {
              instruction: 'Still working',
              metadata: { progress: { source: 'heartbeat', observed: false } },
            }, 'low', message.correlationId);
          }, at);
        }
        setTimeout(() => {
          bus.send('dev', message.from, 'task.complete', { instruction: 'too late' }, 'normal', message.correlationId);
        }, 140);
      });

      const pending = guarded.run('assign_task', { agent: 'dev', instruction: 'long task' });
      await vi.advanceTimersByTimeAsync(150);

      expect(await pending).toMatch(/timed out after 0s waiting for dev/);
      // Mutation: treating a bare heartbeat as observed progress lets the 140ms completion win.
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends a blocking deadline only for a host-observed tool action, under a hard ceiling', async () => {
    vi.useFakeTimers();
    try {
      const guarded = new TeamTools('pm', view, bus, { timeoutMs: 100 });
      bus.onType('task.assign', (message: Message) => {
        for (const at of [50, 150, 250]) {
          setTimeout(() => {
            bus.send('dev', message.from, 'task.status', {
              instruction: 'Reading project context.',
              metadata: { progress: { source: 'tool', observed: true } },
            }, 'low', message.correlationId);
          }, at);
        }
      });

      let settled = false;
      const pending = guarded.run('assign_task', { agent: 'dev', instruction: 'long task' }).then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatch(/timed out after 0s waiting for dev/);
      // Mutation: remove the absolute deadline and the 250ms observed action pushes this to 350ms.
    } finally {
      vi.useRealTimers();
    }
  });

  it('late result after a blocking timeout reaches the coordinator instead of vanishing', async () => {
    const ready: Array<{ handle: string; ref: string; text: string }> = [];
    const evidence = new TeamTools('pm', view, bus, {
      timeoutMs: 20,
      evidenceEnabled: true,
      onAsyncResultReady: (result) => ready.push(result),
    });
    let assignment: Message | undefined;
    bus.onType('task.assign', (m: Message) => { assignment = m; });

    const timedOut = await evidence.run('assign_task', { agent: 'dev', instruction: 'implement it', verification_plan: { sensors: ['command-exit-zero'], none_applies: 'report-no-applicable-sensor' } });
    expect(timedOut).toMatch(/timed out/);
    expect(evidence.takeSettledOutcomes()).toEqual(['timed-out']);

    bus.send('dev', assignment!.from, 'task.complete', {
      instruction: 'Implemented it and ran tests.',
      metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/feature.ts'], verification: { ran: true, passed: true, command: 'npm test', source: 'command-exit-zero' } } },
    }, 'normal', assignment!.correlationId);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(ready).toHaveLength(1);
    expect(ready[0].ref).toBe('dev');
    expect((ready[0] as { reason?: string }).reason).toBe('delegation-result');
    expect(ready[0].text).toContain('[late blocking result]');
    expect(ready[0].text).toContain('[delegation: verified]');
    expect(evidence.takeSettledOutcomes()).toEqual(['verified']);
    expect(evidence.consumeAsyncResult(ready[0].handle)).toBe(true);
  });

  it('a late blocking result keeps its evidence verdict', async () => {
    const ready: string[] = [];
    const evidence = new TeamTools('pm', view, bus, {
      timeoutMs: 20,
      evidenceEnabled: true,
      onAsyncResultReady: (result) => ready.push(result.text),
    });
    let assignment: Message | undefined;
    bus.onType('task.assign', (m: Message) => { assignment = m; });

    await evidence.run('assign_task', { agent: 'dev', instruction: 'implement it' });
    evidence.takeSettledOutcomes();
    bus.send('dev', assignment!.from, 'task.complete', {
      instruction: 'Done.',
      metadata: { delegationEvidence: { hadToolActions: false, changedFiles: [] } },
    }, 'normal', assignment!.correlationId);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(ready).toHaveLength(1);
    expect(ready[0]).toContain('[delegation: no-evidence]');
    expect(evidence.takeSettledOutcomes()).toEqual(['no-evidence']);
  });

  it('a cancelled blocking dispatch does not wake after its timeout', async () => {
    const ready: string[] = [];
    const late = new TeamTools('pm', view, bus, {
      timeoutMs: 20,
      onAsyncResultReady: (result) => ready.push(result.handle),
    });
    let assignment: Message | undefined;
    bus.onType('task.assign', (m: Message) => { assignment = m; });

    await late.run('assign_task', { agent: 'dev', instruction: 'implement it' });
    late.cancelPending('cancelled by test');
    bus.send('dev', assignment!.from, 'task.complete', { instruction: 'too late' }, 'normal', assignment!.correlationId);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(ready).toEqual([]);
  });

  it('a punctual completion still settles exactly once', async () => {
    const outcomes: string[] = [];
    const evidence = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      evidenceEnabled: true,
      onDelegationEvidence: (event) => outcomes.push(event.outcome),
    });
    bus.onType('task.assign', (m: Message) => {
      const payload = {
        instruction: 'Changed a file and verified it.',
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: ['src/feature.ts'], verification: { ran: true, passed: true, command: 'npm test', source: 'command-exit-zero' } } },
      };
      bus.send('dev', m.from, 'task.complete', payload, 'normal', m.correlationId);
      bus.send('dev', m.from, 'task.complete', payload, 'normal', m.correlationId);
    });

    const out = await evidence.run('assign_task', { agent: 'dev', instruction: 'implement it', verification_plan: { sensors: ['command-exit-zero'], none_applies: 'report-no-applicable-sensor' } });
    expect(out).toContain('[delegation: verified]');
    expect(outcomes).toEqual(['verified']);
    expect(evidence.takeSettledOutcomes()).toEqual(['verified']);
  });

  it('assign_task can be cancelled instead of waiting for timeout', async () => {
    const pending = team.run('assign_task', { agent: 'dev', instruction: 'silent' });

    const cancelled = team.cancelPending('delegation cancelled by test');
    const out = await pending;

    expect(cancelled).toBeGreaterThan(0);
    expect(out).toBe('Error: delegation cancelled by test.');
  });

  it('cancels the exact worker handle and records a terminal receipt outside completed results and dispositions', async () => {
    const workerCancels = vi.fn();
    const receipts: Array<{ handle: string; agentId: string }> = [];
    const cancellable = new TeamTools('pm', view, bus, {
      timeoutMs: 1_000,
      cancelDelegatedWorker: workerCancels,
      onDelegationCancelled: (event) => receipts.push(event),
    });
    let assignment: Message | undefined;
    bus.onType('task.assign', (message: Message) => { assignment = message; });

    const pending = cancellable.run('assign_task', { agent: 'dev', instruction: 'silent worker' });
    expect(cancellable.cancelPending('operator cancelled this delegation')).toBe(1);

    expect(await pending).toBe('Error: operator cancelled this delegation.');
    expect(workerCancels).toHaveBeenCalledWith(expect.objectContaining({
      handle: assignment!.correlationId,
      agentId: 'dev',
      reason: 'operator cancelled this delegation',
    }));
    expect(receipts).toEqual([expect.objectContaining({ handle: assignment!.correlationId, agentId: 'dev' })]);
    expect(await cancellable.run('record_task_disposition', {
      handle: assignment!.correlationId,
      disposition: 'rejected',
      reason: 'not a result',
    })).toMatch(/no framework-observed settled delegation/i);

    const metrics = await cancellable.run('delegation_metrics', {});
    expect(metrics).toContain('delegated tasks settled: 0.');
    expect(metrics).toContain('complete deliveries: 0.');
    expect(metrics).toContain('delegated tasks cancelled: 1.');
    expect(metrics).toContain('coordinator-accepted: 0/0.');

    // A delayed worker response cannot turn the cancellation receipt into a completed delegation.
    bus.send('dev', 'pm', 'task.complete', { instruction: 'too late' }, 'normal', assignment!.correlationId);
    expect(await cancellable.run('delegation_metrics', {})).toContain('delegated tasks settled: 0.');
  });

  it('assign_task forces one firm retry when the teammate returns nothing, then uses the real result', async () => {
    const instructions: string[] = [];
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      if (m.to !== 'dev') { return; }
      instructions.push(String(m.payload.instruction ?? ''));
      attempt += 1;
      // First turn: empty (refusal). Retry turn: real work.
      const text = attempt === 1 ? '' : 'done for real';
      bus.send('dev', m.from, 'task.complete', { instruction: text }, 'normal', m.correlationId);
    });

    const out = await team.run('assign_task', { agent: 'dev', instruction: 'build login' });
    expect(out).toBe('done for real');
    expect(instructions).toHaveLength(2);
    expect(instructions[1]).toMatch(/Your previous reply to this task was empty: no text and no tool call reached the host/);
    expect(instructions[1]).not.toMatch(/did not do|refus/i);
    expect(instructions[1]).toContain('build login');
  });

  it('reports no fallback configured when a teammate keeps returning nothing and no escalation is wired', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') {
        bus.send('dev', m.from, 'task.complete', { instruction: '' }, 'normal', m.correlationId);
      }
    });
    const out = await team.run('assign_task', { agent: 'dev', instruction: 'build login' });
    expect(out).toMatch(/BLOCKED/);
    expect(out).toMatch(/no fallback model is configured/i);
    expect(out).toMatch(/model returned empty replies to this task/i);
    expect(out).not.toMatch(/refus/i);
  });

  it('L3: escalates a stuck teammate to its fallback model and uses the result', async () => {
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      if (m.to !== 'dev') { return; }
      attempt += 1;
      // empty (first), empty (L2 retry), then real work after the L3 model switch.
      const text = attempt < 3 ? '' : 'done after escalation';
      bus.send('dev', m.from, 'task.complete', { instruction: text }, 'normal', m.correlationId);
    });
    const escalated: string[] = [];
    team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      escalate: (id) => { escalated.push(id); return { switched: true, reason: 'switched', from: 'cheap', to: 'strong' }; },
    });
    const out = await team.run('assign_task', { agent: 'dev', instruction: 'build login' });
    expect(escalated).toEqual(['dev']);
    expect(out).toContain('done after escalation');
    expect(out).toMatch(/fallback model strong/i);
  });

  it('L3: reports empty replies, never a refusal, when even the fallback reply is empty', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') { bus.send('dev', m.from, 'task.complete', { instruction: '' }, 'normal', m.correlationId); }
    });
    team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      escalate: () => ({ switched: true, reason: 'switched', from: 'cheap', to: 'strong' }),
    });
    const out = await team.run('assign_task', { agent: 'dev', instruction: 'x' });
    expect(out).toMatch(/even after switching to its fallback model \(strong\)/i);
    expect(out).toMatch(/models returned empty replies to this task/i);
    expect(out).not.toMatch(/refus/i);
  });

  it('async: an empty first reply is retried, and await_tasks collects the real result', async () => {
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      if (m.to !== 'dev') { return; }
      attempt += 1;
      bus.send('dev', m.from, 'task.complete', { instruction: attempt === 1 ? '' : 'async done' }, 'normal', m.correlationId);
    });
    const disp = await team.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    expect(disp).toMatch(/Handle:/);
    const collected = await team.run('await_tasks', {});
    expect(collected).toContain('async done');
    expect(attempt).toBe(2);
  });

  it('async: escalates to the fallback model when a teammate keeps returning nothing', async () => {
    let attempt = 0;
    bus.onType('task.assign', (m: Message) => {
      if (m.to !== 'dev') { return; }
      attempt += 1;
      bus.send('dev', m.from, 'task.complete', { instruction: attempt < 3 ? '' : 'async after escalation' }, 'normal', m.correlationId);
    });
    team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      escalate: () => ({ switched: true, reason: 'switched', from: 'cheap', to: 'strong' }),
    });
    await team.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    const collected = await team.run('await_tasks', {});
    expect(collected).toContain('async after escalation');
    expect(collected).toMatch(/fallback model strong/i);
  });

  it('async: await_tasks flags the step as failed when even the fallback stays empty', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') { bus.send('dev', m.from, 'task.complete', { instruction: '' }, 'normal', m.correlationId); }
    });
    team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      escalate: () => ({ switched: true, reason: 'switched', from: 'cheap', to: 'strong' }),
    });
    await team.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    const collected = await team.run('await_tasks', {});
    expect(collected).toMatch(/\[tasks FAILED\]/);
    expect(collected).toMatch(/even after switching to its fallback model/i);
  });

  it('reports a failed delegated task as a failed tool call, not merely as failed text', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') { bus.send('dev', m.from, 'task.complete', { instruction: '' }, 'normal', m.correlationId); }
    });
    team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      escalate: () => ({ switched: true, reason: 'switched', from: 'cheap', to: 'strong' }),
    });
    await team.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    const outcome = await team.runOutcome('await_tasks', {});
    expect(outcome.output).toMatch(/\[tasks FAILED\]/);
    // The sections are worker replies, so the failure is a host decision over content the host did not write.
    expect(outcome).toMatchObject({ source: 'host', status: 'failed', contentSource: 'mixed-external' });
    expect(summarizeToolResult('await_tasks', {}, outcome).ok).toBe(false);
  });

  // Deliberately a separate structured assertion, not a second reader of the same helper: a mutation
  // that unwires only this call site must fail here, and the await_tasks test above cannot see it.
  it('reports a failed delegated task as a failed tool call through collect_ready_tasks too', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') { bus.send('dev', m.from, 'task.complete', { instruction: '' }, 'normal', m.correlationId); }
    });
    team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      escalate: () => ({ switched: true, reason: 'switched', from: 'cheap', to: 'strong' }),
    });
    await team.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    const outcome = await vi.waitFor(async () => {
      const collected = await team.runOutcome('collect_ready_tasks', {});
      expect(collected.output).toMatch(/\[tasks FAILED\]/);
      return collected;
    }, { timeout: 4000 });
    expect(outcome).toMatchObject({ source: 'host', status: 'failed', contentSource: 'mixed-external' });
    expect(summarizeToolResult('collect_ready_tasks', {}, outcome).ok).toBe(false);
  });

  it('broadcast sends a broadcast.info to everyone', async () => {
    const seen: Message[] = [];
    bus.onType('broadcast.info', (m) => { seen.push(m); });
    const out = await team.run('broadcast', { message: 'standup at 3' });
    expect(out).toMatch(/Broadcast sent/);
    expect(seen[0].to).toBe('*');
    expect(seen[0].payload.instruction).toBe('standup at 3');
  });

  /**
   * A supervisor with no brake.
   *
   * `activeDispatches` has carried a `cancel` for every dispatch, and `cancelPending` has cancelled all of
   * them since the Stop button needed it. No tool exposed either. Field report, 2026-08-21: asked to stop
   * everything, a PM broadcast a message, reported it had "sent direct instructions", and then correctly
   * admitted it could not enforce them and the user should press Stop themselves.
   *
   * A broadcast is a message. A running teammate finishes its turn regardless.
   */
  /**
   * A coordinator that can start work and not stop it is not a coordinator.
   *
   * Field report, 2026-08-21: asked to stop everything, a PM broadcast a message, then correctly admitted it
   * had no way to enforce it and the user should press Stop in each Workbench themselves. The first fix gave
   * it `cancel_task` for dispatches and honestly reported that a turn begun from a message kept running.
   * Owner: **that limit is the thing to remove, not to document.** So the tool stops the teammate too — the
   * same act the status-bar brake performs, asked for by the supervisor instead of the person watching.
   */
  describe('cancel_task', () => {
    const stopped: Array<{ agentId: string; reason: string }> = [];
    let stoppable: Set<string>;
    let authority: TeamTools;

    beforeEach(() => {
      stopped.length = 0;
      stoppable = new Set(['dev', 'tester']);
      authority = new TeamTools('pm', view, bus, {
        timeoutMs: 1000,
        stopTeammate: (agentId, reason) => {
          if (!stoppable.has(agentId)) { return false; }
          stopped.push({ agentId, reason });
          stoppable.delete(agentId);
          return true;
        },
      });
    });

    it('refuses without a target rather than guessing that the user meant everything', async () => {
      expect(await authority.run('cancel_task', {})).toContain('needs a handle, an agent, or all=true');
      expect(stopped).toEqual([]);
    });

    it('stops a named teammate whatever started its turn — the gap the report was about', async () => {
      const out = await authority.run('cancel_task', { agent: 'dev', reason: 'user asked to stop' });
      expect(out).toContain('Stopped dev');
      // "Ended, not asked to end" is the distinction the broadcast failed to make.
      expect(out).toContain('not asked to end');
      expect(stopped).toEqual([{ agentId: 'dev', reason: 'user asked to stop' }]);
    });

    it('stops every teammate on all=true, including one holding no assignment', async () => {
      const out = await authority.run('cancel_task', { all: true, reason: 'stop everything' });
      expect(stopped.map((s) => s.agentId).sort()).toEqual(['dev', 'tester']);
      expect(out).toMatch(/Stopped 2 teammate/);
    });

    it('says nothing was running rather than claiming a stop it did not perform', async () => {
      stoppable.clear();
      expect(await authority.run('cancel_task', { all: true })).toContain('Nothing was running');
      expect(await authority.run('cancel_task', { agent: 'dev' })).toContain('was not running');
    });

    it('names an unknown teammate as unknown instead of silently doing nothing', async () => {
      const out = await authority.run('cancel_task', { agent: 'nobody' });
      expect(out).toContain('no teammate matches');
      expect(out).toContain('list_agents');
      expect(stopped).toEqual([]);
    });

    it('separates a settled handle from one that never existed', async () => {
      const out = await authority.run('cancel_task', { handle: 'not-a-handle' });
      expect(out).toContain('no assignment with handle');
      expect(out).toContain('collect_ready_tasks');
    });

    // A broadcast used to read as a way to stop people. Its own result now says it is not.
    it('makes broadcast say it is a message and not a stop', async () => {
      const out = await authority.run('broadcast', { message: 'please stop' });
      expect(out).toContain('not a stop');
      expect(out).toContain('cancel_task');
    });
  });

  it('exposes the coordinator tools', () => {
    const names = team.specs().map((s) => s.function.name);
    expect(names).toEqual([
      // v0.9.103 slice 2: the coordinator answers a teammate's question on its running task.
      'list_agents', 'dispatch_task', 'continue_task', 'reply_to_task', 'collect_ready_tasks', 'inspect_task_status',
      // v0.9.97: the coordinator reads its own handle's saved batches (USAGE: delivery in batches).
      'read_saved_batches', 'close_assignment',
      'publish_content_receipt',
      'record_task_disposition', 'delegation_metrics', 'cancel_task', 'broadcast', 'run_checks',
    ]);
    expect(team.has('run_checks')).toBe(true);
    expect(team.has('dispatch_task')).toBe(true);
    expect(team.has('collect_ready_tasks')).toBe(true);
    expect(team.has('inspect_task_status')).toBe(true);
    expect(names).not.toContain('assign_task');
    expect(names).not.toContain('await_tasks');
    // A coordinator needs a way to END work it cannot finish, not only to judge a result that came back.
    expect(team.has('close_assignment')).toBe(true);
    // …and a way to STOP work that is still running. The cancel machinery existed for the Stop button and
    // was reachable by nothing the coordinator could call.
    expect(team.has('cancel_task')).toBe(true);
    expect(team.has('read_file')).toBe(false);
  });

  // The model-facing pair must never keep a PM turn open.
  it('dispatch_task returns a handle immediately and collect_ready_tasks never waits', async () => {
    bus.onType('task.assign', (m: Message) => {
      setTimeout(() => bus.send(String(m.to), m.from, 'task.complete', { instruction: `done by ${m.to}: ${m.payload.instruction}` }, 'normal', m.correlationId), 20);
    });

    const a = await team.run('dispatch_task', { agent: 'dev', instruction: 'build api', contract: taskContract() });
    const b = await team.run('dispatch_task', { agent: 'tester', instruction: 'write tests', contract: taskContract() });
    expect(a).toMatch(/Dispatched contract .* to dev\. Handle:/);
    expect(b).toMatch(/Dispatched contract .* to tester\. Handle:/);
    expect(a).toMatch(/End this turn/i);

    const notReady = await team.run('collect_ready_tasks', {});
    expect(notReady).toMatch(/No requested task result is ready/i);

    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    const out = await team.run('collect_ready_tasks', {});
    expect(out).toMatch(/=== dev \(/);
    expect(out).toMatch(/done by dev: build api/);
    expect(out).toMatch(/=== tester \(/);
    expect(out).toMatch(/done by tester: write tests/);

    // Pending registry is drained — a second await finds nothing.
    expect(await team.run('collect_ready_tasks', {})).toBe(
      'No delegated result is ready for collection. This does not describe historical task status; use inspect_task_status to inspect a handle.',
    );
  });

  it('renders a durable status query without consuming, messaging or disclosing unknown owners (T2f/T2g/T2j/T2l)', async () => {
    const query = vi.fn((handles?: readonly string[]) => (handles ?? []).map((handle) => handle === 'known'
      ? {
        handle,
        runId: 'run-1',
        requestedAgent: 'GRC Analyst',
        lifecycle: 'settled' as const,
        delivery: { state: 'delivered' as const, via: 'auto-wake' as const, observedAt: '2026-08-29T01:00:00.000Z' },
        evidenceOutcome: 'tool-activity-recorded' as const,
        contextGaps: [],
        inputReceipts: [{ inputId: 'order_form', supplied: true, reachable: true, readReceipt: 'observed' as const }],
      }
      : { handle, lifecycle: 'unknown' as const }));
    const statusTools = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      taskInputResolver: taskInputResolver(),
      inspectTaskStatus: query,
    });
    const messagesBefore = bus.query().length;

    const first = await statusTools.run('inspect_task_status', { handles: ['known', 'foreign'] });
    const second = await statusTools.run('inspect_task_status', { handles: ['known', 'foreign'] });

    expect(first).toBe(second);
    expect(first).toContain('handle known');
    expect(first).toContain('state: settled');
    expect(first).toContain('delivery: delivered via auto-wake');
    expect(first).toContain('input order_form: supplied yes');
    expect(first).toContain('handle foreign');
    expect(first).toContain('state: unknown');
    expect(first).toMatch(/handle foreign[\s\S]*wait state: not-started[\s\S]*result state: none/);
    expect(first).not.toContain('other coordinator');
    expect(query).toHaveBeenCalledTimes(2);
    expect(bus.query()).toHaveLength(messagesBefore);
  });

  it('distinguishes pre-timeout cancellation and policy refusal from timed-out cancellation', async () => {
    let handle = '';
    bus.onType('task.assign', (message) => { handle = message.correlationId!; });
    const live = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      inspectTaskStatus: (handles) => (handles ?? []).map((candidate) => candidate === 'policy-h'
        ? { handle: candidate, lifecycle: 'policy-refused' as const, policyReason: 'Team policy refused it.' }
        : { handle: candidate, agentId: 'dev', lifecycle: 'cancelled' as const }),
      cancelDelegatedWorker: () => true,
    });
    await live.run('dispatch_task', { agent: 'dev', instruction: 'Do it.', contract: taskContract() });
    await live.run('cancel_task', { handle });

    const cancelled = await live.run('inspect_task_status', { handles: [handle] });
    expect(cancelled).toContain('wait state: cancelled-before-timeout');
    expect(cancelled).not.toContain('timed-out-cancelled');
    const policy = await live.run('inspect_task_status', { handles: ['policy-h'] });
    expect(policy).toContain('wait state: not-started');
    expect(policy).toContain('result state: none');
  });

  it('projects live pending, ready, and delivered result states with structured next actions', async () => {
    let assignment: Message | undefined;
    bus.onType('task.assign', (message) => { assignment = message; });
    const live = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      taskInputResolver: taskInputResolver(),
      inspectTaskStatus: (handles) => (handles ?? []).map((handle) => ({
        handle, agentId: 'dev', requestedAgent: 'dev', lifecycle: 'active' as const,
      })),
    });

    const dispatched = await live.run('dispatch_task', {
      agent: 'dev', instruction: 'Build it.', contract: taskContract(),
    });
    const handle = dispatched.match(/Handle: ([0-9a-f-]+)/i)![1];
    const pending = await live.run('inspect_task_status', { handles: [handle] });
    // v0.9.97: the teammate's agent-wide status is its own line, never this handle's execution.
    expect(pending).toMatch(/execution state: unknown[\s\S]*teammate activity: idle[\s\S]*wait state: within-deadline[\s\S]*result state: pending/);
    expect(pending).toContain('next action: end this turn');
    expect(pending).not.toContain('await_tasks');

    bus.send('dev', 'pm', 'task.complete', { instruction: 'Done.' }, 'normal', assignment!.correlationId);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const ready = await live.run('inspect_task_status', { handles: [handle] });
    expect(ready).toContain('wait state: settled-on-time');
    expect(ready).toContain('result state: ready');
    expect(ready).toContain(`next action: call collect_ready_tasks with handle "${handle}"`);
    expect(ready).not.toContain('await_tasks');

    await live.run('collect_ready_tasks', { handles: [handle] });
    const delivered = await live.run('inspect_task_status', { handles: [handle] });
    expect(delivered).toContain('result state: delivered');
    expect(delivered).not.toContain('next action:');
  });

  it('does not claim that an active durable row survived without a live host assignment', async () => {
    const stoppedRoster: TeamRosterEntry[] = roster.map((entry) => entry.id === 'dev'
      ? { ...entry, status: 'stopped' as const }
      : entry as TeamRosterEntry);
    const stoppedView: TeamView = {
      ...view,
      list: () => stoppedRoster,
    };
    const restored = new TeamTools('pm', stoppedView, bus, {
      inspectTaskStatus: () => [{
        handle: 'orphaned-handle',
        runId: 'restored-run',
        agentId: 'dev',
        requestedAgent: 'Content Strategist',
        lifecycle: 'active',
      }],
    });
    const messagesBefore = bus.query().length;

    const first = await restored.run('inspect_task_status', { handles: ['orphaned-handle'] });
    const second = await restored.run('inspect_task_status', { handles: ['orphaned-handle'] });

    expect(first).toBe(second);
    expect(first).toContain('state: interrupted (durable lifecycle: active; no live assignment in this host)');
    expect(first).toMatch(/execution state: unknown[\s\S]*teammate activity: stopped[\s\S]*wait state: live-state-unavailable[\s\S]*result state: none/);
    expect(first).toContain('next action: do not wait for this handle; dispatch a replacement task');
    expect(first).not.toContain('the host will wake the coordinator');
    expect(bus.query()).toHaveLength(messagesBefore);
  });

  it('lets a coordinator abandon an interrupted durable task and treats cancellation as idempotent', async () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'interrupted-handle', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Build it.', originCorrelationId: 'root-interrupted',
    });
    ledger.reconcileRestoredActiveDelegations('2026-09-11T12:00:00.000Z');
    const restored = new TeamTools('pm', view, bus, {
      inspectTaskStatus: (handles) => ledger.inspectTaskStatus('pm', handles),
      onDelegationDisposition: (event) => ledger.recordDisposition(event),
    });

    expect(await restored.run('cancel_task', { handle: 'interrupted-handle' }))
      .toMatch(/already terminal.*interrupted/i);
    expect(await restored.run('record_task_disposition', {
      handle: 'interrupted-handle',
      disposition: 'abandoned',
      reason: 'The worker continuity was lost and no replacement is needed.',
    })).toMatch(/recorded.*abandoned/i);
    expect(ledger.inspectTaskStatus('pm', ['interrupted-handle'])[0]).toMatchObject({
      lifecycle: 'interrupted', disposition: { value: 'abandoned' },
    });
  });

  it('keeps the first interrupted-task terminal disposition and reports it through inspect and cancel', async () => {
    const ledger = new RunLedger();
    for (const handle of ['first-superseded', 'first-abandoned']) {
      ledger.recordDelegationDispatched({
        coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
        instruction: 'Build it.', originCorrelationId: `root-${handle}`,
      });
    }
    ledger.reconcileRestoredActiveDelegations('2026-09-18T17:00:00.000Z');
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'replacement-handle', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Replace the interrupted work.', originCorrelationId: 'root-replacement',
    });
    const guarded = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      taskInputResolver: taskInputResolver(),
      inspectTaskStatus: (handles) => ledger.inspectTaskStatus('pm', handles),
      onDelegationDisposition: (event) => ledger.recordDisposition(event),
    });

    expect(await guarded.run('record_task_disposition', {
      handle: 'first-superseded',
      disposition: 'superseded',
      reason: 'A replacement was dispatched.',
      replacement_handle: 'replacement-handle',
    })).toContain('Replacement replacement-handle was host-dispatched');
    const afterSuperseded = ledger.snapshot();
    expect(await guarded.run('record_task_disposition', {
      handle: 'first-superseded',
      disposition: 'abandoned',
      reason: 'Try to contradict the replacement.',
    })).toMatch(/already superseded by replacement-handle[\s\S]*ledger was not changed/i);
    expect(ledger.snapshot()).toEqual(afterSuperseded);
    expect(await guarded.run('inspect_task_status', { handles: ['first-superseded'] }))
      .toMatch(/state: interrupted[\s\S]*disposition: superseded by replacement-handle[\s\S]*next action: none/i);
    expect(await guarded.run('cancel_task', { handle: 'first-superseded' }))
      .toMatch(/already terminal: interrupted[\s\S]*superseded by replacement-handle/i);

    expect(await guarded.run('record_task_disposition', {
      handle: 'first-abandoned',
      disposition: 'abandoned',
      reason: 'No replacement is needed.',
    })).toMatch(/recorded.*abandoned/i);
    const afterAbandoned = ledger.snapshot();
    expect(await guarded.run('record_task_disposition', {
      handle: 'first-abandoned',
      disposition: 'superseded',
      reason: 'Try to contradict abandonment.',
      replacement_handle: 'replacement-handle',
    })).toMatch(/already abandoned[\s\S]*ledger was not changed/i);
    expect(ledger.snapshot()).toEqual(afterAbandoned);
    expect(await guarded.run('inspect_task_status', { handles: ['first-abandoned'] }))
      .toMatch(/state: interrupted[\s\S]*disposition: abandoned[\s\S]*next action: none/i);
    expect(await guarded.run('cancel_task', { handle: 'first-abandoned' }))
      .toMatch(/already terminal: interrupted[\s\S]*abandoned/i);

    expect(await guarded.run('dispatch_task', {
      agent: 'dev', instruction: 'Do not dispatch this second replacement.',
      replaces_handle: 'first-superseded', replacement_reason: 'A replacement already exists.',
      contract: taskContract(),
    })).toMatch(/already superseded by replacement-handle/i);
    expect(await guarded.run('dispatch_task', {
      agent: 'dev', instruction: 'Do not revive abandoned work.',
      replaces_handle: 'first-abandoned', replacement_reason: 'Abandonment was final.',
      contract: taskContract(),
    })).toMatch(/already abandoned/i);
  });

  it('admits and durably links an atomic replacement for interrupted work', async () => {
    const ledger = new RunLedger();
    const runId = ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'original-interrupted', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Build it.', originCorrelationId: 'root-atomic-replacement',
    });
    ledger.reconcileRestoredActiveDelegations('2026-09-11T12:05:00.000Z');
    const replacing = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      taskInputResolver: taskInputResolver(),
      inspectTaskStatus: (handles) => ledger.inspectTaskStatus('pm', handles),
      onDelegationDispatched: (event) => ledger.recordDelegationDispatched({
        ...event, originCorrelationId: 'root-atomic-replacement',
      }),
    });

    const result = await replacing.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Resume from the durable inputs.',
      replaces_handle: 'original-interrupted',
      replacement_reason: 'The previous worker continuity was lost.',
      contract: taskContract(),
    });
    const replacementHandle = result.match(/Handle: ([0-9a-f-]+)/i)![1];
    const run = ledger.get(runId)!;
    expect(run.delegations.find((item) => item.handle === replacementHandle)?.state).toBe('active');
    expect(run.delegations.find((item) => item.handle === 'original-interrupted')).toMatchObject({
      state: 'interrupted',
      dispositions: [{ disposition: 'superseded', replacementHandle }],
    });
    replacing.cancelPending('test cleanup');
  });

  it('releases attempt grants and never queues an auto-wake after a worker interruption', async () => {
    const resolver = taskInputResolver();
    const interrupted = vi.fn();
    const woke = vi.fn();
    let assignment: Message | undefined;
    bus.onType('task.assign', (message) => { assignment = message; });
    const live = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      taskInputResolver: resolver,
      onDelegationInterrupted: interrupted,
      onAsyncResultReady: woke,
    });

    const dispatched = await live.run('dispatch_task', {
      agent: 'dev', instruction: 'Build it.', contract: taskContract(),
    });
    const handle = dispatched.match(/Handle: ([0-9a-f-]+)/i)![1];
    const attemptId = assignment!.payload.taskAttempt!.attemptId;
    expect(resolver.isAttemptLive(attemptId, 'dev')).toBe(true);

    bus.send('dev', 'pm', 'system.error', {
      instruction: 'Worker session stopped before a terminal result was observed.',
      metadata: {
        interrupted: true,
        interruptionReason: 'worker-lost',
        lastObservedAt: '2026-09-11T12:10:00.000Z',
        detectedAt: '2026-09-11T12:11:00.000Z',
      },
    }, 'normal', handle);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(resolver.isAttemptLive(attemptId, 'dev')).toBe(false);
    expect(interrupted).toHaveBeenCalledWith(expect.objectContaining({
      handle, attemptId, reason: 'worker-lost',
    }));
    expect(woke).not.toHaveBeenCalled();
  });

  it('keeps a stopped current-host dispatch pending when its live correlation exists', async () => {
    const stoppedRoster: TeamRosterEntry[] = roster.map((entry) => entry.id === 'dev'
      ? { ...entry, status: 'stopped' as const }
      : entry as TeamRosterEntry);
    const stoppedView: TeamView = {
      ...view,
      list: () => stoppedRoster,
    };
    const live = new TeamTools('pm', stoppedView, bus, {
      timeoutMs: 1000,
      taskInputResolver: taskInputResolver(),
      inspectTaskStatus: (handles) => (handles ?? []).map((handle) => ({
        handle, agentId: 'dev', requestedAgent: 'Content Strategist', lifecycle: 'active' as const,
      })),
    });

    const dispatched = await live.run('dispatch_task', {
      agent: 'dev', instruction: 'Build the company list.', contract: taskContract(),
    });
    const handle = dispatched.match(/Handle: ([0-9a-f-]+)/i)![1];
    const status = await live.run('inspect_task_status', { handles: [handle] });

    expect(status).toContain('state: active');
    expect(status).toMatch(/execution state: unknown[\s\S]*teammate activity: stopped[\s\S]*wait state: within-deadline[\s\S]*result state: pending/);
    expect(status).toContain('next action: end this turn');
    expect(status).not.toContain('live-state-unavailable');
    live.cancelPending('test cleanup');
  });

  it('keeps a timed-out result pending, then reports the retained partial result as ready', async () => {
    let assignment: Message | undefined;
    bus.onType('task.assign', (message) => { assignment = message; });
    const live = new TeamTools('pm', view, bus, {
      timeoutMs: 20,
      evidenceEnabled: true,
      taskInputResolver: taskInputResolver(),
      inspectTaskStatus: (handles) => (handles ?? []).map((handle) => ({
        handle, agentId: 'dev', requestedAgent: 'dev', lifecycle: 'timed-out' as const,
      })),
    });

    const timeout = await live.run('assign_task', { agent: 'dev', instruction: 'Build it.' });
    const handle = assignment!.correlationId!;
    expect(timeout).not.toContain('await_tasks');
    const open = await live.run('inspect_task_status', { handles: [handle] });
    expect(open).toContain('wait state: timed-out-result-pending');
    expect(open).toContain('result state: pending');
    expect(timeout).toContain('however long it takes');
    expect(`${timeout}\n${open}`).not.toMatch(/late[- ]result window|window closes/i);

    bus.send('dev', 'pm', 'task.partial', {
      instruction: 'Core report.',
      metadata: { completionState: 'partial', unfinishedActivity: 'Finish checks.' },
    }, 'normal', handle);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const ready = await live.run('inspect_task_status', { handles: [handle] });
    expect(ready).toContain('wait state: timed-out-result-arrived');
    expect(ready).toContain('result state: ready');
    expect(ready).toContain('collect_ready_tasks');
  });

  // v0.9.102 (the Owner's field report): no late window closes the result; long after the wait it is still to come.
  it('keeps a timed-out result pending long after the wait, without claiming a worker result exists', async () => {
    vi.useFakeTimers();
    try {
      let handle = '';
      bus.onType('task.assign', (message) => { handle = message.correlationId!; });
      const live = new TeamTools('pm', view, bus, {
        timeoutMs: 100,
        inspectTaskStatus: (handles) => (handles ?? []).map((candidate) => ({
          handle: candidate, agentId: 'dev', lifecycle: 'timed-out' as const,
        })),
      });
      const waiting = live.run('assign_task', { agent: 'dev', instruction: 'Wait.' });
      await vi.advanceTimersByTimeAsync(100);
      await waiting;
      await vi.advanceTimersByTimeAsync(100 * 20);

      const status = await live.run('inspect_task_status', { handles: [handle] });
      expect(status).toContain('wait state: timed-out-result-pending');
      expect(status).toContain('result state: pending');
      expect(status).not.toContain('collect_ready_tasks');
      live.cancelPending('test cleanup');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says a recorded timeout with no result in this host has none, without naming a closed window', async () => {
    const restored = new TeamTools('pm', view, bus, {
      inspectTaskStatus: () => [{ handle: 'old-h', agentId: 'dev', lifecycle: 'timed-out' }],
    });
    const status = await restored.run('inspect_task_status', { handles: ['old-h'] });
    expect(status).toContain('wait state: timed-out-no-result');
    expect(status).toContain('result state: none');
  });

  it('distinguishes cancellation after timeout from both expiry and pre-timeout cancellation', async () => {
    vi.useFakeTimers();
    try {
      let handle = '';
      bus.onType('task.assign', (message) => { handle = message.correlationId!; });
      const live = new TeamTools('pm', view, bus, {
        timeoutMs: 100,
        cancelDelegatedWorker: () => true,
        inspectTaskStatus: (handles) => (handles ?? []).map((candidate) => ({
          handle: candidate, agentId: 'dev', lifecycle: 'timed-out' as const,
        })),
      });
      const waiting = live.run('assign_task', { agent: 'dev', instruction: 'Wait.' });
      await vi.advanceTimersByTimeAsync(100);
      await waiting;
      await live.run('cancel_task', { handle });

      const status = await live.run('inspect_task_status', { handles: [handle] });
      expect(status).toContain('wait state: timed-out-cancelled');
      expect(status).toContain('result state: none');
      expect(status).not.toContain('timed-out-result-pending');
      expect(status).not.toContain('cancelled-before-timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a durable retained result as ready without claiming the worker or promise resumed', async () => {
    const restored = new TeamTools('pm', view, bus, {
      recoveredAsyncResults: [{ handle: 'recovered-h', ref: 'dev', text: 'Recovered report.' }],
      inspectTaskStatus: () => [{
        handle: 'recovered-h', agentId: 'dev', lifecycle: 'timed-out',
        delivery: { state: 'pending', observedAt: '2026-08-31T12:00:00.000Z' },
      }],
    });
    const status = await restored.run('inspect_task_status', { handles: ['recovered-h'] });
    expect(status).toContain('wait state: timed-out-result-arrived');
    expect(status).toContain('result state: ready');
    expect(status).toContain('collect_ready_tasks');
    expect(status).not.toContain('promise resumed');
  });

  it('marks a collected restored result as historical without modifying its retained body', async () => {
    const restored = new TeamTools('pm', view, bus, {
      recoveredAsyncResults: [{ handle: 'restored-h', ref: 'dev', text: 'old file fact', restoredProvenance: {
        source: 'result-mailbox', attemptId: 'old-attempt', observedAt: '2026-12-06T00:00:00.000Z',
      } }],
    });
    const result = await restored.run('collect_ready_tasks', { handles: ['restored-h'] });
    expect(result).toContain('Historical host result from result-mailbox, attempt old-attempt at 2026-12-06T00:00:00.000Z');
    expect(result).toContain('Current host receipts take precedence.');
    expect(result).toContain('old file fact');
  });

  it('projects current required-input receipts from the live resolver instead of the timeout snapshot', async () => {
    const resolver = taskInputResolver();
    let attemptId = '';
    const live = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      taskInputResolver: resolver,
      onDelegationDispatched: (event) => { attemptId = event.attemptId ?? ''; },
      inspectTaskStatus: (handles) => (handles ?? []).map((handle) => ({
        handle, agentId: 'dev', lifecycle: 'active' as const,
      })),
    });
    const dispatched = await live.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Read package.json.',
      contract: taskContract({
        effects: { read_files: ['package.json', 'tsconfig.json'], expected_file_effect: 'none' },
        inputs: [
          {
            input_id: 'manifest', kind: 'workspacePath', purpose: 'Inspect manifest', required: true,
            provenance: { kind: 'workspace', source_refs: ['package.json'] }, freshness: 'current', path: 'package.json',
          },
          {
            input_id: 'compiler', kind: 'workspacePath', purpose: 'Inspect compiler settings', required: true,
            provenance: { kind: 'workspace', source_refs: ['tsconfig.json'] }, freshness: 'current', path: 'tsconfig.json',
          },
        ],
        required_capabilities: { version: 1, capabilities: ['read'] },
      }),
    });
    const handle = dispatched.match(/Handle: ([0-9a-f-]+)/i)![1];
    const none = await live.run('inspect_task_status', { handles: [handle] });
    expect(none).toMatch(/read receipt state: none-observed[\s\S]*2 read receipt\(s\) not observed/);
    expect(none).toMatch(/input manifest:[\s\S]*read receipt not-observed/);
    expect(none).toMatch(/input compiler:[\s\S]*read receipt not-observed/);

    resolver.noteWorkspaceRead(attemptId, 'dev', 'package.json');
    expect(await live.run('inspect_task_status', { handles: [handle] })).toMatch(/read receipt state: partially-observed[\s\S]*1 read receipt\(s\) not observed/);
    resolver.noteWorkspaceRead(attemptId, 'dev', 'tsconfig.json');
    expect(await live.run('inspect_task_status', { handles: [handle] })).toMatch(/read receipt state: all-observed[\s\S]*0 read receipt\(s\) not observed/);
    live.cancelPending('cleanup');
  });

  it('notifies the host when an un-awaited async delegation settles, and consumes it only on confirmation', async () => {
    const ready: Array<{ handle: string; ref: string; text: string }> = [];
    const t = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      onAsyncResultReady: (result) => ready.push(result),
    });
    bus.onType('task.assign', (m: Message) => {
      bus.send(String(m.to), m.from, 'task.complete', { instruction: 'finished work' }, 'normal', m.correlationId);
    });

    await t.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(ready).toHaveLength(1);
    expect(ready[0].ref).toBe('dev');
    expect(ready[0].text).toBe('finished work');
    expect(t.consumeAsyncResult(ready[0].handle)).toBe(true);
    expect(await t.run('await_tasks', {})).toMatch(/No pending tasks to await/);
  });

  it('does not auto-notify a result already atomically claimed by await_tasks', async () => {
    const ready: string[] = [];
    const t = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      onAsyncResultReady: (result) => ready.push(result.handle),
    });
    let assignment: Message | undefined;
    bus.onType('task.assign', (m: Message) => { assignment = m; });

    await t.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    const collected = t.run('await_tasks', {}); // claims synchronously, before the teammate settles
    bus.send('dev', assignment!.from, 'task.complete', { instruction: 'collected work' }, 'normal', assignment!.correlationId);

    expect(await collected).toContain('collected work');
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(ready).toEqual([]);
  });

  it('keeps a notified result for await_tasks when the host does not start a wake turn', async () => {
    const ready: string[] = [];
    const t = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      onAsyncResultReady: (result) => ready.push(result.handle), // host is busy: deliberately do not consume
    });
    bus.onType('task.assign', (m: Message) => {
      bus.send(String(m.to), m.from, 'task.complete', { instruction: 'saved for await' }, 'normal', m.correlationId);
    });

    await t.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(ready).toHaveLength(1);
    expect(await t.run('await_tasks', {})).toContain('saved for await');
  });

  it('restores a settled uncollected result after a session resume and lets await_tasks collect it', async () => {
    const durable: Array<{ handle: string; ref: string; text: string }> = [];
    const firstBus = new MessageBus();
    const beforeResume = new TeamTools('pm', view, firstBus, {
      timeoutMs: 1000,
      onAsyncResultRetained: (result) => durable.push(result),
    });
    firstBus.onType('task.assign', (m: Message) => {
      firstBus.send('dev', m.from, 'task.complete', { instruction: 'settled before resume' }, 'normal', m.correlationId);
    });

    await beforeResume.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(durable).toHaveLength(1);

    const consumed: string[] = [];
    const afterResume = new TeamTools('pm', view, new MessageBus(), {
      timeoutMs: 1000,
      recoveredAsyncResults: durable,
      onAsyncResultConsumed: (handle) => consumed.push(handle),
    });
    const collected = await afterResume.run('await_tasks', {});

    expect(collected).toContain('settled before resume');
    expect(consumed).toEqual([durable[0].handle]);
    expect(await afterResume.run('await_tasks', {})).toMatch(/No pending tasks to await/);
  });

  it('never auto-notifies a cancelled async delegation', async () => {
    const ready: string[] = [];
    const t = new TeamTools('pm', view, bus, {
      timeoutMs: 60_000,
      onAsyncResultReady: (result) => ready.push(result.handle),
    });

    await t.run('assign_task_async', { agent: 'dev', instruction: 'work' });
    t.cancelPending('cancelled by test');
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(ready).toEqual([]);
  });

  it('await_tasks reports a partial failure without losing the other result', async () => {
    bus.onType('task.assign', (m: Message) => {
      if (m.to === 'dev') {
        bus.send('dev', m.from, 'task.complete', { instruction: 'ok' }, 'normal', m.correlationId);
      } else if (m.to === 'tester') {
        bus.send('tester', m.from, 'system.error', { instruction: 'tests crashed' }, 'normal', m.correlationId);
      }
    });
    await team.run('assign_task_async', { agent: 'dev', instruction: 'x' });
    await team.run('assign_task_async', { agent: 'tester', instruction: 'y' });
    const out = await team.run('await_tasks', {});
    expect(out).toMatch(/^\[tasks FAILED\]/); // so the tool card marks the step failed
    expect(out).toMatch(/ok/);
    expect(out).toMatch(/Error from tester: tests crashed/);
  });

  // Option B step 2: file-ownership claims push the name and handle of overlapping live work at the
  // conflicting dispatch itself; this must not depend on a later list_agents pull.
  it('pushes the named in-flight overlap at dispatch time, while preserving disjoint fan-out (T9)', async () => {
    const claims = new TaskClaimRegistry();
    const t = new TeamTools('pm', view, bus, { timeoutMs: 1000, claims });
    // No responder → tasks stay in flight, holding their claims.
    const first = await t.run('assign_task_async', { agent: 'dev', instruction: 'implement login', files: ['src/auth/**'] });
    expect(first).toMatch(/Dispatched/);
    const handle = first.match(/Handle: (\S+?)\./)![1];
    // tester wants a file inside dev's claimed subtree → rejected, named holder, not dispatched.
    const conflict = await t.run('assign_task_async', { agent: 'tester', instruction: 'b', files: ['src/auth/login.ts'] });
    expect(conflict).toMatch(/file conflict/);
    expect(conflict).toContain('in-flight task');
    expect(conflict).toContain(handle);
    expect(conflict).toContain('held by dev');
    expect(conflict).toContain('implement login');
    // disjoint files are fine.
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'c', files: ['tests/**'] })).toMatch(/Dispatched/);
  });

  it('carries framework evidence to the coordinator on async completion, including the no-trace direction (T8)', async () => {
    const evidence: Array<{ handle: string; agentId: string; outcome: string }> = [];
    const asyncTeam = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      evidenceEnabled: true,
      onDelegationEvidence: (event) => evidence.push(event),
    });
    const assignments: Message[] = [];
    bus.onType('task.assign', (m: Message) => assignments.push(m));

    const withTrace = await asyncTeam.run('assign_task_async', { agent: 'dev', instruction: 'inspect the catalogue' });
    const withoutTrace = await asyncTeam.run('assign_task_async', { agent: 'tester', instruction: 'inspect the second catalogue' });
    const tracedHandle = withTrace.match(/Handle: (\S+?)\./)![1];
    const untracedHandle = withoutTrace.match(/Handle: (\S+?)\./)![1];
    const traced = assignments.find((m) => m.correlationId === tracedHandle)!;
    const untraced = assignments.find((m) => m.correlationId === untracedHandle)!;

    bus.send('dev', traced.from, 'task.complete', {
      instruction: 'Searched the catalogue and found the requested entries.',
      metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
    }, 'normal', traced.correlationId);
    bus.send('tester', untraced.from, 'task.complete', {
      instruction: 'I did real work, but this completion carries no framework tool trace.',
    }, 'normal', untraced.correlationId);

    const collected = await asyncTeam.run('await_tasks', { handles: [tracedHandle, untracedHandle] });
    expect(collected).toContain('[delegation: tool-activity-recorded]');
    expect(collected).toContain('[delegation: no-evidence]');
    expect(evidence.map(({ handle, agentId, outcome }) => ({ handle, agentId, outcome }))).toEqual([
      { handle: tracedHandle, agentId: 'dev', outcome: 'tool-activity-recorded' },
      { handle: untracedHandle, agentId: 'tester', outcome: 'no-evidence' },
    ]);
  });

  it('releases a file claim once the task is collected via await_tasks', async () => {
    const claims = new TaskClaimRegistry();
    const t = new TeamTools('pm', view, bus, { timeoutMs: 1000, claims });
    bus.onType('task.assign', (m: Message) => {
      bus.send(String(m.to), m.from, 'task.complete', { instruction: 'done' }, 'normal', m.correlationId);
    });
    await t.run('assign_task_async', { agent: 'dev', instruction: 'a', files: ['src/auth/**'] });
    await t.run('await_tasks', {});
    // claim freed → a previously-conflicting path can now be claimed.
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'b', files: ['src/auth/x.ts'] })).toMatch(/Dispatched/);
  });

  it('Router v1: does NOT audit a route when the async task is rejected by a file conflict', async () => {
    const claims = new TaskClaimRegistry();
    const routes: string[] = [];
    const t = new TeamTools('pm', view, bus, { timeoutMs: 60_000, claims, onRoute: (l) => routes.push(l) });
    expect(await t.run('assign_task_async', { agent: 'dev', instruction: 'a', files: ['src/auth/**'] })).toMatch(/Dispatched/);
    // Overlaps the claim above → rejected before dispatch; must produce NO route audit line.
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'b', files: ['src/auth/x.ts'] })).toMatch(/file conflict/);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toContain('→ dev');
    expect(routes[0]).not.toContain('tester');
  });

  it('cancelPending settles an in-flight await_tasks and releases async claims', async () => {
    const claims = new TaskClaimRegistry();
    const t = new TeamTools('pm', view, bus, { timeoutMs: 60_000, claims });

    expect(await t.run('assign_task_async', { agent: 'dev', instruction: 'a', files: ['src/auth/**'] })).toMatch(/Dispatched/);
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'b', files: ['src/auth/x.ts'] })).toMatch(/file conflict/);

    const awaiting = t.run('await_tasks', {});
    const cancelled = t.cancelPending('delegation cancelled by user');
    const out = await awaiting;

    expect(cancelled).toBeGreaterThan(0);
    expect(out).toMatch(/^\[tasks FAILED\]/);
    expect(out).toMatch(/Error: delegation cancelled by user\./);
    expect(claims.activeClaims()).toEqual([]);
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'c', files: ['src/auth/x.ts'] })).toMatch(/Dispatched/);
  });

  it.each(['cancelled', 'interrupted'])('await_tasks returns the %s attempt text without claiming a result', async outcome => {
    const claimAsyncResult = vi.fn(() => false);
    const t = new TeamTools('pm', view, bus, { timeoutMs: 60_000, claimAsyncResult });
    expect(await t.run('assign_task_async', { agent: 'dev', instruction: 'work' })).toMatch(/Dispatched/);
    const assignment = bus.query({ type: 'task.assign', to: 'dev' }).at(-1)!;
    const awaiting = t.run('await_tasks', {});
    if (outcome === 'cancelled') t.cancelPending('delegation cancelled by user');
    else bus.send('dev', 'pm', 'system.error', { instruction: 'worker lost', metadata: { interrupted: true } },
      'normal', assignment.correlationId ?? assignment.id);
    expect(await awaiting).toContain(outcome === 'cancelled' ? 'Error: delegation cancelled by user.' : '[INTERRUPTED]');
    expect(claimAsyncResult).not.toHaveBeenCalled();
  });

  it('cancelPending releases async claims even when no await_tasks call is active', async () => {
    const claims = new TaskClaimRegistry();
    const t = new TeamTools('pm', view, bus, { timeoutMs: 60_000, claims });

    expect(await t.run('assign_task_async', { agent: 'dev', instruction: 'a', files: ['src/auth/**'] })).toMatch(/Dispatched/);
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'b', files: ['src/auth/x.ts'] })).toMatch(/file conflict/);

    t.cancelPending('delegation cancelled by user');

    expect(claims.activeClaims()).toEqual([]);
    expect(await t.run('assign_task_async', { agent: 'tester', instruction: 'c', files: ['src/auth/x.ts'] })).toMatch(/Dispatched/);
  });

  it('warns when an async dispatch omits files (conflict protection off), not when files are given', async () => {
    const claims = new TaskClaimRegistry();
    const t = new TeamTools('pm', view, bus, { timeoutMs: 1000, claims });
    const noFiles = await t.run('assign_task_async', { agent: 'dev', instruction: 'a' });
    expect(noFiles).toMatch(/WARNING: no files declared/);
    const withFiles = await t.run('assign_task_async', { agent: 'tester', instruction: 'b', files: ['tests/**'] });
    expect(withFiles).not.toMatch(/WARNING/);
  });

  it('caps parallel delegations and tells the PM to end the turn rather than wait', async () => {
    const capped = new TeamTools('pm', view, bus, { timeoutMs: 1000, maxParallelDelegations: 2 });
    // No responder → tasks stay pending, filling the cap.
    expect(await capped.run('assign_task_async', { agent: 'dev', instruction: 'a' })).toMatch(/Dispatched/);
    expect(await capped.run('assign_task_async', { agent: 'tester', instruction: 'b' })).toMatch(/Dispatched/);
    const third = await capped.run('assign_task_async', { agent: 'dev', instruction: 'c' });
    expect(third).toMatch(/too many parallel tasks in flight \(2\/2\)/);
    expect(third).toMatch(/End this turn/i);
  });

  it('releases a stopped async delegate from the concurrency cap before its retained result is collected (N4)', async () => {
    const capped = new TeamTools('pm', view, bus, { timeoutMs: 1000, maxParallelDelegations: 1 });
    let assignment: Message | undefined;
    bus.onType('task.assign', (m: Message) => { assignment = m; });

    const first = await capped.run('assign_task_async', { agent: 'dev', instruction: 'long-running packet' });
    expect(first).toMatch(/Dispatched/);
    expect(await capped.run('assign_task_async', { agent: 'tester', instruction: 'next packet' })).toMatch(/too many parallel tasks/i);

    // SessionManager emits this terminal error when the user stops the worker. The result remains
    // collectable, but it cannot keep a live-work slot occupied.
    bus.send('dev', assignment!.from, 'system.error', { instruction: 'Agent stopped by user.' }, 'normal', assignment!.correlationId);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(await capped.run('assign_task_async', { agent: 'tester', instruction: 'next packet' })).toMatch(/Dispatched/);
    capped.cancelPending();
  });

  it('lists a retained late delegation as still in flight so the coordinator does not re-dispatch it (N5)', async () => {
    const late = new TeamTools('pm', view, bus, { timeoutMs: 20 });
    await late.run('assign_task', { agent: 'dev', instruction: 'complete the full packet' });

    const roster = await late.run('list_agents', {});
    expect(roster).toMatch(/Still in flight/i);
    expect(roster).toMatch(/dev \(handle /i);
    expect(roster).toMatch(/do NOT re-dispatch/i);
    late.cancelPending();
  });

  it('assign_task_async rejects unknown agent and self without queueing a task', async () => {
    expect(await team.run('assign_task_async', { agent: 'ghost', instruction: 'x' })).toMatch(/no teammate "ghost"/);
    expect(await team.run('assign_task_async', { agent: 'pm', instruction: 'x' })).toMatch(/cannot assign a task to yourself/);
    expect(await team.run('await_tasks', {})).toMatch(/No pending tasks to await/);
  });

  it('await_tasks can collect a specific handle', async () => {
    bus.onType('task.assign', (m: Message) => {
      bus.send(String(m.to), m.from, 'task.complete', { instruction: `done ${m.payload.instruction}` }, 'normal', m.correlationId);
    });
    const a = await team.run('assign_task_async', { agent: 'dev', instruction: 'A' });
    await team.run('assign_task_async', { agent: 'tester', instruction: 'B' });
    const handle = a.match(/Handle: (\S+?)\./)![1];

    const out = await team.run('await_tasks', { handles: [handle] });
    expect(out).toMatch(/done A/);
    expect(out).not.toMatch(/done B/);
    // The other task is still pending.
    expect(await team.run('await_tasks', {})).toMatch(/done B/);
  });

  it('run_checks reports a passing verification', async () => {
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'tsc',
      prepareCommand: directPreparer(async () => ({ code: 0, output: 'no errors' })),
    });
    expect(await t.run('run_checks', {})).toMatch(/\[checks passed\]/);
  });

  it('run_checks runs a config verify command with an outside path but warns once', async () => {
    const root = process.platform === 'win32' ? 'C:\\repo' : '/repo';
    const outside = process.platform === 'win32' ? 'C:\\outside\\secret.txt' : '/outside/secret.txt';
    const command = `type ${outside}`;
    const runs: string[] = [];
    const warnings: string[] = [];
    const t = new TeamTools('pm', view, bus, {
      cwd: root,
      verifyCommand: command,
      commandPolicy: new CommandPolicy('all', []),
      onConfigOutsideRoot: (message) => warnings.push(message),
      prepareCommand: directPreparer(async (cmd) => { runs.push(cmd); return { code: 0, output: 'no errors' }; }),
    });

    expect(await t.run('run_checks', {})).toMatch(/\[checks passed\]/);
    expect(await t.run('run_checks', {})).toMatch(/\[checks passed\]/);

    expect(runs).toEqual([command, command]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(outside);
  });

  it('run_checks reports a failing verification with output for the fix loop', async () => {
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'tsc',
      prepareCommand: directPreparer(async () => ({ code: 2, output: "src/x.ts(3,1): error TS2554: Expected 2 args, got 1." })),
    });
    const outcome = await t.runOutcome('run_checks', {});
    expect(outcome.output).toMatch(/\[checks FAILED\]/);
    expect(outcome.output).toMatch(/error TS2554/);
    expect(outcome).toMatchObject({ source: 'host', status: 'failed', contentSource: 'mixed-external' });
    expect(summarizeToolResult('run_checks', {}, outcome).ok).toBe(false);
  });

  describe('the exit code run_checks shows', () => {
    // v0.9.95: Windows reports an exit status as an unsigned 32-bit number. A verification command that ended
    // with -4058 was shown as `exited 4294963238`.
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    /** Run with `process.platform` reading as the given platform, and put the real one back. */
    const onPlatform = async <T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> => {
      Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
      try { return await run(); } finally { Object.defineProperty(process, 'platform', realPlatform); }
    };
    const checksEnding = (code: number | null) => new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'npm test',
      prepareCommand: directPreparer(async () => ({ code, output: '3 tests failed' })),
    });

    it.each([
      [127, '/bin/sh: 1: missing-check: not found', 'not_found', 'Command not found.'],
      [126, '/bin/sh: 1: missing-check: Permission denied', 'error', 'Command not allowed to run.'],
    ] as const)('reports POSIX check launch failure %s without suggesting a code fix', async (code, output, kind, message) => {
      const t = new TeamTools('pm', view, bus, { cwd: process.cwd(), verifyCommand: 'missing-check',
        prepareCommand: directPreparer(async () => ({ code, output })) });
      const outcome = await onPlatform('linux', () => t.runOutcome('run_checks', {}));
      expect(outcome).toMatchObject({ status: 'failed', failureKind: kind });
      expect(outcome.output).toContain(message);
      expect(outcome.output).toContain('unode.verifyCommand');
      expect(outcome.output).toContain('Do NOT delegate a fix');
    });

    it('is the signed code on Windows, and the failure is still a failure', async () => {
      const outcome = await onPlatform('win32', () => checksEnding(0xfffff026).runOutcome('run_checks', {}));
      expect(outcome.output).toContain('[checks FAILED] `npm test` exited -4058. ');
      expect(outcome.output).not.toContain('4294963238');
      expect(outcome).toMatchObject({ source: 'host', status: 'failed', contentSource: 'mixed-external' });
      expect(summarizeToolResult('run_checks', {}, outcome).ok).toBe(false);
    });

    it('is the code as reported on another platform', async () => {
      const outcome = await onPlatform('linux', () => checksEnding(0xfffff026).runOutcome('run_checks', {}));
      expect(outcome.output).toContain('[checks FAILED] `npm test` exited 4294963238. ');
      expect(outcome.status).toBe('failed');
    });

    it('leaves an ordinary failure, a run with no code and a pass as they were, on either platform', async () => {
      for (const platform of ['win32', 'linux'] as const) {
        const failed = await onPlatform(platform, () => checksEnding(2).runOutcome('run_checks', {}));
        expect(failed.output).toContain('[checks FAILED] `npm test` exited 2. ');
        // A run that was cut at its time limit has no code.
        const cut = await onPlatform(platform, () => checksEnding(null).runOutcome('run_checks', {}));
        expect(cut.output).toContain('[checks FAILED] `npm test` exited null. ');
        expect(cut.status).toBe('failed');
        const passed = await onPlatform(platform, () => checksEnding(0).runOutcome('run_checks', {}));
        expect(passed.output).toMatch(/^\[checks passed\] `npm test` exited 0\./);
        expect(passed.status).toBe('success');
      }
    });

    it('passes on a zero only: a code that is shown as a negative number is not a pass', async () => {
      // 0xffffffff is shown as -1. The decision is made on the raw code, which is not zero.
      const outcome = await onPlatform('win32', () => checksEnding(0xffff_ffff).runOutcome('run_checks', {}));
      expect(outcome.output).toContain('[checks FAILED] `npm test` exited -1. ');
      expect(outcome.status).toBe('failed');
    });
  });

  it('run_checks marks a misconfigured command failure as carrying subprocess output', async () => {
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'missing-check',
      prepareCommand: directPreparer(async () => ({ code: 127, output: 'missing-check: command not found' })),
    });
    const outcome = await t.runOutcome('run_checks', {});
    expect(outcome.output).toMatch(/\[checks MISCONFIGURED\]/);
    expect(outcome).toMatchObject({ source: 'host', status: 'failed', contentSource: 'mixed-external' });
    expect(summarizeToolResult('run_checks', {}, outcome).ok).toBe(false);
  });

  it('run_checks tells the PM when no verify command is configured', async () => {
    const out = await team.run('run_checks', {});
    expect(out).toMatch(/No verification command configured/);
  });

  it('run_checks applies CommandPolicy before running verifyCommand', async () => {
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'node build.js',
      commandPolicy: new CommandPolicy('allowlist', ['npm test']),
      prepareCommand: directPreparer(async () => ({ code: 0, output: 'should not run' })),
    });
    const out = await t.run('run_checks', {});
    expect(out).toMatch(/blocked by unode.commandApproval/);
  });

  it('run_checks notifies onCommandBlocked when policy blocks (B2)', async () => {
    const blocked: string[] = [];
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'node build.js',
      commandPolicy: new CommandPolicy('none', []),
      onCommandBlocked: (reason) => blocked.push(reason),
    });
    await t.run('run_checks', {});
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatch(/disabled/);
  });

  // The PM-deadlock fix: in 'ask' mode (the DEFAULT), run_checks must PROMPT (like run_command), not
  // dead-end "awaiting user approval" — otherwise the PM can never verify (run_command is delegate-gated).
  it('run_checks prompts in ask mode and runs the verify command when approved', async () => {
    let ran = false;
    let prompted = '';
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'npm test',
      commandPolicy: new CommandPolicy('ask', []), // not allowlisted → { allowed:false, ask:true }
      requestApproval: async (cmd) => { prompted = cmd; return { allow: true }; },
      prepareCommand: directPreparer(async () => { ran = true; return { code: 0, output: 'ok' }; }),
    });
    const out = await t.run('run_checks', {});
    expect(prompted).toBe('npm test');           // the user was actually asked
    expect(ran).toBe(true);                       // and the command ran after approval
    expect(out).toMatch(/\[checks passed\]/);
  });

  it('run_checks reports denial (and does NOT run) when the user declines in ask mode', async () => {
    let ran = false;
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'npm test',
      commandPolicy: new CommandPolicy('ask', []),
      requestApproval: async () => ({ allow: false, note: 'use the dev instead' }),
      prepareCommand: directPreparer(async () => { ran = true; return { code: 0, output: 'ok' }; }),
    });
    const out = await t.run('run_checks', {});
    expect(ran).toBe(false);
    expect(out).toMatch(/not approved/i);
    expect(out).toMatch(/use the dev instead/);
  });

  it('run_checks still hard-blocks in ask mode when no approver is wired (test/headless)', async () => {
    const t = new TeamTools('pm', view, bus, {
      cwd: process.cwd(),
      verifyCommand: 'npm test',
      commandPolicy: new CommandPolicy('ask', []),
      prepareCommand: directPreparer(async () => ({ code: 0, output: 'should not run' })),
    });
    const out = await t.run('run_checks', {});
    expect(out).toMatch(/blocked by unode.commandApproval/);
  });
});

describe('v0.9.60 task verification contracts', () => {
  it('carries declared files on the first async dispatch and both L2/L3 firm retries', async () => {
    const bus = new MessageBus();
    const team = new TeamTools('pm', view, bus, {
      timeoutMs: 5_000,
      escalate: () => ({ switched: true }),
      taskInputResolver: taskInputResolver(),
    });
    const declared = ['src/contract.ts', 'src/contract.test.ts'];
    const received: Array<string[] | undefined> = [];
    let attempt = 0;
    bus.onType('task.assign', (message) => {
      if (message.to !== 'dev') { return; }
      received.push(message.payload.files);
      attempt++;
      bus.send('dev', 'pm', 'task.complete', { instruction: attempt < 3 ? '' : 'implemented' }, 'normal', message.correlationId);
    });

    await expect(team.run('dispatch_task', {
      agent: 'dev', instruction: 'Implement the contract.',
      contract: taskContract({
        effects: { read_files: declared, expected_file_effect: 'none' },
        required_capabilities: { version: 1, capabilities: ['read'] },
      }),
    })).resolves.toContain('Handle:');
    await expect(team.run('await_tasks', {})).resolves.toContain('implemented');

    expect(received).toEqual([declared, declared, declared]);
  });

  it('keeps the first dispatch payload\'s files and contract on the async L2 firm retry', async () => {
    const bus = new MessageBus();
    const assignments = new Map<string, Message>();
    const payloads: Array<{ files?: string[]; contract: unknown }> = [];
    const team = new TeamTools('pm', view, bus, {
      timeoutMs: 5_000,
      onDelegationDispatched: (event) => {
        const assignment = assignments.get(event.handle);
        payloads.push({ files: assignment?.payload.files, contract: event.contract });
      },
    });
    const declared = ['src/retry-contract.ts', 'src/retry-contract.test.ts'];
    let attempt = 0;
    bus.onType('task.assign', (message) => {
      if (message.to !== 'dev') { return; }
      assignments.set(message.correlationId!, message);
      attempt++;
      bus.send('dev', 'pm', 'task.complete', {
        instruction: attempt === 1 ? '' : 'implemented after firm retry',
      }, 'normal', message.correlationId);
    });

    await expect(team.run('assign_task_async', {
      agent: 'dev', instruction: 'Implement the retry contract.', files: declared,
    })).resolves.toContain('Handle:');
    await expect(team.run('await_tasks', {})).resolves.toContain('implemented after firm retry');

    expect(payloads).toHaveLength(2);
    const [firstDispatch, firmRetry] = payloads;
    expect(firmRetry).toEqual(firstDispatch);
  });

  it('records a host-owned empty-delegation receipt and retries it once through fresh contract admission', async () => {
    const bus = new MessageBus();
    const assignments: Message[] = [];
    const receipts: Array<{ outcomeId: string; correlationId: string; retry: () => Promise<boolean> }> = [];
    let dispatches = 0;
    bus.onType('task.assign', (message) => {
      if (message.to !== 'dev') return;
      assignments.push(message);
      dispatches += 1;
      bus.send('dev', 'pm', 'task.complete', {
        instruction: dispatches <= 2 ? '' : 'implemented after explicit repair',
      }, 'normal', message.correlationId);
    });
    const tools = new TeamTools('pm', view, bus, {
      timeoutMs: 5_000,
      taskInputResolver: taskInputResolver(),
      onDelegationEmptyOutcome: (event) => receipts.push(event),
    });
    const declared = ['src/retry-contract.ts', 'src/retry-contract.test.ts'];

    await expect(tools.run('dispatch_task', {
      agent: 'dev', instruction: 'Implement the retry contract.',
      contract: taskContract({
        effects: { read_files: declared, expected_file_effect: 'none' },
        required_capabilities: { version: 1, capabilities: ['read'] },
      }),
    })).resolves.toContain('Handle:');
    await vi.waitFor(() => expect(receipts).toHaveLength(1));

    const terminal = await tools.run('collect_ready_tasks', {});
    expect(terminal).toContain('[BLOCKED: dev returned an empty reply (no text and no tool call) again after a fresh attempt-bound retry, and no usable fallback execution exists.]');
    expect(assignments).toHaveLength(2);
    const [first, second] = assignments;
    expect(receipts[0].correlationId).toBe(first.correlationId);
    expect(first.payload.contract).toEqual(second.payload.contract);
    expect(first.payload.files).toEqual(declared);
    expect(second.payload.files).toEqual(declared);
    expect(first.payload.taskAttempt?.attemptId).not.toBe(second.payload.taskAttempt?.attemptId);

    // The same opaque receipt is idempotent under duplicate/concurrent UI delivery: it emits exactly
    // one new dispatch, while that dispatch owns a new handle, task attempt and input-grant card.
    await expect(Promise.all([receipts[0].retry(), receipts[0].retry()])).resolves.toEqual([true, true]);
    expect(assignments).toHaveLength(3);
    const repaired = assignments[2];
    expect(repaired.payload.contract).toEqual(first.payload.contract);
    expect(repaired.payload.files).toEqual(first.payload.files);
    expect(repaired.payload.taskAttempt?.attemptId).not.toBe(first.payload.taskAttempt?.attemptId);
    expect(repaired.payload.taskAttempt?.attemptId).not.toBe(second.payload.taskAttempt?.attemptId);
  });

  it.each([false, true])('settles the first contract attempt before a firm retry receives a fresh lease (fixed=%s)', async fixed => {
    const bus = new MessageBus();
    const assignments: Message[] = [];
    let dispatches = 0;
    bus.onType('task.assign', (message) => {
      if (message.to !== 'dev') return;
      assignments.push(message);
      dispatches += 1;
      bus.send('dev', 'pm', 'task.complete', {
        instruction: dispatches === 1 ? '' : 'implemented by the fresh firm retry',
      }, 'normal', message.correlationId);
    });
    const scopeView: TeamView = fixed ? { ...view, list: () => roster.map(entry => entry.id === 'dev' ? { ...entry, capabilities: { ...entry.capabilities!, backend: 'codex', taskScope: 'fixed-session-only' as const } } : entry), preflightTaskScope: () => 'cannot enforce native scope' } : view;
    const tools = new TeamTools('pm', scopeView, bus, {
      timeoutMs: 5_000,
      taskInputResolver: taskInputResolver(),
    });

    await expect(tools.run('dispatch_task', {
      agent: 'dev', instruction: 'Implement the retry lease.',
      contract: taskContract({
        effects: { read_files: ['src/retry-lease.ts'], expected_file_effect: 'none', ...(fixed ? { write_scope: { folder_access: [{ path: 'src', permission: 'read' }] } } : {}) },
        required_capabilities: { version: 1, capabilities: ['read'] },
      }),
    })).resolves.toContain('Handle:');
    await vi.waitFor(() => expect(assignments).toHaveLength(2));

    const collected = await tools.run('collect_ready_tasks', {});
    expect(collected).toContain('implemented by the fresh firm retry');
    if (fixed) {
      expect(collected).toContain('requested task scope not enforced');
      expect(assignments.map(m => m.payload.taskScope)).toEqual([undefined, undefined]);
      expect(assignments.map(m => m.payload.taskAttempt?.requestedScopeNotEnforced)).toEqual([true, true]);
      expect(assignments[1].payload.taskAttempt?.contract).toEqual(assignments[0].payload.taskAttempt?.contract);
    }
    expect(assignments[0].payload.taskAttempt?.attemptId).not.toBe(assignments[1].payload.taskAttempt?.attemptId);
  });

  it('counts a host retry as one task: the retried attempt owes no decision and does not block the close', async () => {
    const bus = new MessageBus();
    let dispatches = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-11T10:00:00.000Z'));
      let retryAssignment: Message | undefined;
      bus.onType('task.assign', (message) => {
        if (message.to !== 'dev') return;
        dispatches += 1;
        if (dispatches === 1) {
          bus.send('dev', 'pm', 'task.complete', {
            instruction: '',
            metadata: { responseOutcome: { kind: 'empty-reply', attempts: [{ attempt: 1, gateway: 'test', inputBasis: 'reported', inputTokens: 10 }] } },
          }, 'normal', message.correlationId);
          // The retry is handed over after its parent's turn: a link between two tasks of one instant has no order.
          vi.setSystemTime(Date.now() + 60_000);
        } else {
          retryAssignment = message;
        }
      });
      const tools = new TeamTools('pm', view, bus, { timeoutMs: 5_000, evidenceEnabled: true, taskInputResolver: taskInputResolver() });

      await expect(tools.run('dispatch_task', {
        agent: 'dev', instruction: 'Implement the retry lease.',
        contract: taskContract({
          effects: { read_files: ['src/retry-lease.ts'], expected_file_effect: 'none' },
          required_capabilities: { version: 1, capabilities: ['read'] },
        }),
      })).resolves.toContain('Handle:');
      await vi.waitFor(() => expect(dispatches).toBe(2));
      // The retry is running. Its hand-over already made the empty first attempt history: nothing is owed for
      // it while the coordinator waits, and nothing will be afterwards.
      expect(tools.coordinatorCloseoutState()).toMatchObject({ settledButUndisposed: 0, hasLiveDelegationWork: true });
      bus.send('dev', 'pm', 'task.complete', { instruction: 'implemented by the fresh firm retry' }, 'normal', retryAssignment!.correlationId);
      let collected = '';
      await vi.waitFor(async () => {
        collected += await tools.run('collect_ready_tasks', {});
        expect(collected).toMatch(/\[coordinator disposition\] Handle:/);
      });
      const retryHandle = /\[coordinator disposition\] Handle: ([^\s.]+)/.exec(collected)?.[1];
      expect(retryHandle).toBeTruthy();

      // Two attempts settled. One task stands, and it is the retry: the empty first attempt is history.
      expect(tools.coordinatorCloseoutState()).toMatchObject({ settledButUndisposed: 1, recordedDispositionCount: 0 });
      await expect(tools.run('close_assignment', { outcome: 'complete', summary: 'Done.' }))
        .resolves.toMatch(/^Error: 1 settled delegation\(s\) still have no disposition/);
      await expect(tools.run('record_task_disposition', { handle: retryHandle, disposition: 'accepted' }))
        .resolves.toMatch(/Recorded coordinator acceptance/);
      expect(tools.coordinatorCloseoutState()).toMatchObject({ settledButUndisposed: 0, recordedDispositionCount: 1 });

      const metrics = await tools.run('delegation_metrics', {});
      expect(metrics).toContain('delegated tasks settled: 1.');
      expect(metrics).toContain('superseded or retried attempts kept as history, not counted as tasks: 1.');
      expect(metrics).toContain('coordinator-accepted: 1/1.');
      await expect(tools.run('close_assignment', { outcome: 'complete', summary: 'Done.' })).resolves.not.toMatch(/^Error/);
    } finally {
      vi.useRealTimers();
      bus.dispose();
    }
  });

  it('refuses every declared sensor that the resolved target cannot reach before sending the task', async () => {
    const bus = new MessageBus();
    const roster: TeamRosterEntry[] = [
      { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
      {
        id: 'worker', role: 'senior-dev', name: 'Worker', status: 'idle',
        capabilities: {
          read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute'],
          verificationSensors: ['command-exit-zero', 'recorded-file-effect'],
        },
      },
      {
        id: 'coordinator', role: 'pm', name: 'Coordinator', status: 'idle',
        capabilities: {
          read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'],
          verificationSensors: ['command-exit-zero', 'recorded-file-effect', 'editor-diagnostics-clean', 'run-checks'],
        },
      },
    ];
    const routed: Message[] = [];
    bus.onType('task.assign', (message) => {
      routed.push(message);
      if (message.to === 'coordinator') {
        bus.send('coordinator', 'pm', 'task.complete', { instruction: 'checks ran' }, 'normal', message.correlationId);
      }
    });
    const team = new TeamTools('pm', { list: () => roster, resolve: (ref) => ({ id: ref }) }, bus, {
      timeoutMs: 5_000, taskInputResolver: taskInputResolver(),
    });
    const plan = { sensors: ['run-checks'], none_applies: 'report-no-applicable-sensor' };

    await expect(team.run('dispatch_task', {
      agent: 'worker', instruction: 'Implement and verify.',
      contract: taskContract({
        verification_plan: plan,
        required_capabilities: { version: 1, capabilities: ['shell'] },
      }),
    })).resolves.toMatch(/no-executor.*verification-sensor.*run-checks/i);
    expect(routed).toEqual([]);

    await expect(team.run('assign_task', {
      agent: 'coordinator', instruction: 'Run the configured checks.', verification_plan: plan,
    })).resolves.toBe('checks ran');
    expect(routed).toHaveLength(1);
    expect(routed[0].payload.verificationPlan).toEqual({ sensors: ['run-checks'], noneApplies: 'report-no-applicable-sensor' });
  });

  it('forwards a host-validated plan with the delegated task rather than reading one workspace-global command', async () => {
    const bus = new MessageBus();
    const team = new TeamTools('pm', view, bus, {
      timeoutMs: 5_000, evidenceEnabled: true, taskInputResolver: taskInputResolver(),
    });
    let assignment: Message | undefined;
    bus.onType('task.assign', (message) => { assignment = message; });

    const receipt = await team.run('dispatch_task', {
      agent: 'dev',
      instruction: 'Update the documentation.',
      contract: taskContract({
        verification_plan: { sensors: [], none_applies: 'report-no-applicable-sensor' },
      }),
    });

    expect(receipt).toContain('Handle:');
    expect(assignment?.payload.verificationPlan).toEqual({
      sensors: [], noneApplies: 'report-no-applicable-sensor',
    });
    bus.send('dev', 'pm', 'task.complete', {
      instruction: 'Updated the documentation.',
      metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
    }, 'normal', assignment?.correlationId);
  });
});

describe('v0.9.61 deterministic contract routing and execution strategy', () => {
  const routedRoster: TeamRosterEntry[] = [
    {
      id: 'pm', role: 'pm', name: 'PM', status: 'running',
      capabilities: {
        read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'],
        verificationSensors: ['command-exit-zero', 'recorded-file-effect', 'run-checks'], taskScope: 'per-turn',
      },
    },
    {
      id: 'weak', role: 'developer', name: 'Weak', status: 'idle',
      capabilities: { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], verificationSensors: ['recorded-file-effect'], taskScope: 'per-turn' },
    },
    {
      id: 'strong', role: 'developer', name: 'Strong', status: 'idle',
      capabilities: { read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute'], verificationSensors: ['command-exit-zero'], taskScope: 'per-turn' },
    },
    { id: 'solo', role: 'solo', name: 'Solo', status: 'idle' },
  ];
  const routedView: TeamView = { list: () => routedRoster, resolve: (ref) => ({ id: ref }), preflightTaskScope: () => undefined };

  it('rotates a mixed role between compatible fixed and per-turn members without conflating their modes', async () => {
    const entries = routedRoster.map(entry => entry.id === 'weak' ? { ...entry, capabilities: { ...entry.capabilities!, backend: 'claude', taskScope: 'fixed-session-only' as const } } : entry);
    const msgBus = new MessageBus();
    const assignments: Message[] = [];
    msgBus.onType('task.assign', m => assignments.push(m));
    const preflightTaskScope = vi.fn((id: string) => id === 'weak' ? 'native scope unavailable' : undefined);
    const tools = new TeamTools('pm', { list: () => entries, resolve: ref => ({ id: ref }), preflightTaskScope }, msgBus, { taskInputResolver: taskInputResolver() });
    const contract = taskContract({ effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'docs', permission: 'read' }] } }, required_capabilities: { version: 1, capabilities: ['read'] } });
    const first = await tools.run('dispatch_task', { agent: 'developer', instruction: 'Review first.', contract });
    const second = await tools.run('dispatch_task', { agent: 'developer', instruction: 'Review second.', contract });
    expect(assignments.map(m => m.to)).toEqual(['weak', 'strong']);
    expect(first).toContain('Note: weak');
    expect(second).not.toContain('requested task scope not enforced');
    expect(assignments[0].payload.taskScope).toBeUndefined();
    expect(assignments[1].payload.taskScope).toEqual({ folderAccess: [{ path: 'docs', permission: 'read' }] });
    expect(preflightTaskScope.mock.calls.every(([id]) => id === 'strong')).toBe(true);
    tools.cancelPending('fixture cleanup');
    msgBus.dispose();
  });


  it('keeps final policy refusal separate from dispatch, evidence, settlement, delivery, and no-executor', async () => {
    const bus = new MessageBus();
    const dispatched = vi.fn();
    const refused = vi.fn();
    const evidence = vi.fn();
    const retained = vi.fn();
    const tools = new TeamTools('pm', routedView, bus, {
      timeoutMs: 1_000,
      taskInputResolver: taskInputResolver(),
      waitForTaskAdmission: true,
      onDelegationDispatched: dispatched,
      onDelegationRefused: refused,
      onDelegationEvidence: evidence,
      onAsyncResultRetained: retained,
    });
    bus.onType('task.assign', (message) => {
      bus.send('strong', 'pm', 'system.error', {
        instruction: 'Same reported model identity.',
        metadata: { isError: true, policyRefused: true, policyId: 'artifact-review-different-reported-model-v1' },
      }, 'normal', message.correlationId);
    });

    const result = await tools.run('dispatch_task', {
      agent: 'strong', instruction: 'Review the declared artifact.', contract: taskContract(),
    });
    expect(result).toMatch(/task state policy-refused/i);
    expect(result).not.toMatch(/no-executor/i);
    expect(dispatched).not.toHaveBeenCalled();
    expect(evidence).not.toHaveBeenCalled();
    expect(retained).not.toHaveBeenCalled();
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({
      taskState: 'policy-refused',
      policyId: 'artifact-review-different-reported-model-v1',
      handle: expect.any(String),
    }));
  });

  // Field smoke, 2026-10-04: the worker admitted its task 47 s after the coordinator's dispatching turn had ended.
  it('names the coordinator turn a dispatch was issued in, when the receipt is published after that turn ended', async () => {
    const bus = new MessageBus();
    const dispatched = vi.fn();
    let running: { correlationId?: string; turnId?: string } | undefined = { correlationId: 'thread-request', turnId: 'turn-dispatch' };
    const tools = new TeamTools('pm', routedView, bus, {
      timeoutMs: 1_000,
      taskInputResolver: taskInputResolver(),
      waitForTaskAdmission: true,
      onDelegationDispatched: dispatched,
      turnOrigin: () => running,
    });
    let handle: string | undefined;
    bus.onType('task.assign', (message) => { handle = message.correlationId; });

    const result = await tools.run('dispatch_task', {
      agent: 'strong', instruction: 'Review the declared artifact.', contract: taskContract(),
    });
    expect(result).toMatch(/Dispatched contract/);
    expect(handle).toEqual(expect.any(String));
    // Not admitted yet: no dispatch receipt.
    expect(dispatched).not.toHaveBeenCalled();

    // The dispatching turn ends and the coordinator starts on another request. Then the worker admits the task.
    running = { correlationId: 'thread-another-request', turnId: 'turn-another' };
    bus.send('strong', 'pm', 'task.admitted', { metadata: { policyId: 'none', policyDecision: 'allowed' } }, 'normal', handle);
    expect(dispatched).toHaveBeenCalledTimes(1);
    expect(dispatched).toHaveBeenCalledWith(expect.objectContaining({
      handle, originCorrelationId: 'thread-request', originTurnId: 'turn-dispatch',
    }));
  });

  it('applies the same policy decision to coordinator-only execution', async () => {
    const refused = vi.fn();
    const tools = new TeamTools('pm', routedView, new MessageBus(), {
      timeoutMs: 1_000,
      taskInputResolver: taskInputResolver(),
      admitCoordinatorAttempt: () => ({
        allowed: false,
        applied: true,
        policyId: 'artifact-review-different-reported-model-v1',
        code: 'refused-same-reported-model',
        reason: 'Same reported model identity.',
      }),
      onDelegationRefused: refused,
    });
    const result = await tools.run('dispatch_task', {
      agent: 'pm', instruction: 'Review it.', contract: taskContract({ execution_strategy: 'coordinator-only' }),
    });
    expect(result).toMatch(/policy-refused/i);
    expect(result).not.toMatch(/no-executor/i);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ taskState: 'policy-refused' }));
  });

  it('filters a role before rotation and refuses an unfit exact id without substitution', async () => {
    const bus = new MessageBus();
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: taskInputResolver() });
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const contract = taskContract({ required_capabilities: { version: 1, capabilities: ['shell'] } });

    const roleResult = await tools.run('dispatch_task', { agent: 'developer', instruction: 'Run the declared command.', contract });
    expect(roleResult).toContain('to strong');
    expect(assignments[0].to).toBe('strong');
    tools.cancelPending('test cleanup');

    const exactResult = await tools.run('dispatch_task', { agent: 'weak', instruction: 'Run the declared command.', contract });
    expect(exactResult).toMatch(/no-executor.*shell.*not substituted/i);
    expect(assignments.filter((message) => message.to === 'weak')).toEqual([]);
  });

  it('does not skip the host task-scope dry run or the file-claim hard filter', async () => {
    const contract = taskContract({
      effects: {
        read_files: [],
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] },
        expected_file_effect: 'modify',
      },
      required_capabilities: { version: 1, capabilities: ['write'] },
    });

    const scopedBus = new MessageBus();
    const scopedAssignments: Message[] = [];
    scopedBus.onType('task.assign', (message) => scopedAssignments.push(message));
    const scopeTools = new TeamTools('pm', {
      list: () => routedRoster,
      resolve: (ref) => ({ id: ref }),
      preflightTaskScope: () => 'declared path is outside the target configured authority',
    }, scopedBus, { timeoutMs: 1_000, taskInputResolver: taskInputResolver() });
    expect(await scopeTools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract }))
      .toMatch(/no-executor.*task-scope.*outside the target configured authority/is);
    expect(scopedAssignments).toEqual([]);

    const claims = new TaskClaimRegistry();
    expect(claims.claim('existing-task', 'other-worker', ['src'], 'Existing edit').ok).toBe(true);
    const claimBus = new MessageBus();
    const claimAssignments: Message[] = [];
    claimBus.onType('task.assign', (message) => claimAssignments.push(message));
    const claimTools = new TeamTools('pm', routedView, claimBus, {
      timeoutMs: 1_000,
      claims,
      taskInputResolver: taskInputResolver(),
    });
    // v0.9.99 (B16): the file-claim filter still runs; an overlap now queues the dispatch instead of refusing it.
    expect(await claimTools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract }))
      .toMatch(/Queued contract.*file-claim.*existing-task.*other-worker/is);
    expect(claimAssignments).toEqual([]);
  });

  // v0.9.99 (B16): a dispatch whose files overlap work in flight waits for that work and then starts under the
  // handle the coordinator already has, through the same filters, claims and grants. It counts as live work, so a
  // closeout still waits for it, and if it then cannot start the coordinator receives that as the task's result.
  describe('a dispatch that overlaps work in flight is queued (v0.9.99)', () => {
    const editContract = () => taskContract({
      effects: {
        read_files: [],
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] },
        expected_file_effect: 'modify',
      },
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'delegate-required',
    });
    function queuedTeam(view: TeamView = routedView, extra: TeamToolsOptions = {}) {
      const claims = new TaskClaimRegistry();
      expect(claims.claim('existing-task', 'other-worker', ['src/app'], 'Existing edit').ok).toBe(true);
      const bus = new MessageBus();
      const assignments: Message[] = [];
      bus.onType('task.assign', (message) => assignments.push(message));
      const ready: Array<{ handle: string; text: string }> = [];
      const resolver = taskInputResolver();
      const tools = new TeamTools('pm', view, bus, {
        timeoutMs: 5_000, claims, taskInputResolver: resolver,
        onAsyncResultReady: (result) => { ready.push({ handle: result.handle, text: result.text }); return true; },
        // Nothing durable exists for a handle that has not started: the Run Ledger records a task when it is sent.
        inspectTaskStatus: () => [],
        ...extra,
      });
      return { claims, bus, assignments, ready, tools, resolver };
    }
    const handleOf = (text: string) => /Handle: ([^\s.]+)/.exec(text)?.[1] ?? '';
    const statusOf = async (tools: TeamTools, handle: string) => tools.run('inspect_task_status', { handles: [handle] });
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

    it('returns a handle at once, starts when the overlapping claim is released, and keeps that handle', async () => {
      const { claims, assignments, tools } = queuedTeam();
      const queued = await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() });
      expect(queued).toMatch(/^Queued contract .*It starts automatically when that work settles\. Handle: /s);
      const handle = /Handle: ([^\s.]+)/.exec(queued)?.[1];
      expect(handle).toBeTruthy();
      expect(assignments).toEqual([]);
      expect(tools.coordinatorCloseoutState()).toMatchObject({ hasLiveDelegationWork: true });
      // A release that leaves another overlapping claim in place does not start it.
      expect(claims.claim('second-task', 'third-worker', ['src/lib'], 'Second edit').ok).toBe(true);
      claims.release('existing-task');
      await settle();
      expect(assignments).toEqual([]);
      claims.release('second-task');
      await settle();
      expect(assignments.map((message) => message.to)).toEqual(['strong']);
      expect(assignments[0].correlationId).toBe(handle);
      expect(claims.activeClaims().map((claim) => claim.agentId)).toEqual(['strong']);
    });

    it('queues a fixed-session requested scope by its original file claim and reports the note after it starts', async () => {
      const entries = routedRoster.map(entry => entry.id === 'strong' ? { ...entry, capabilities: { ...entry.capabilities!, backend: 'codex', taskScope: 'fixed-session-only' as const } } : entry);
      const preflightTaskScope = vi.fn(() => 'cannot enforce scope');
      const { claims, assignments, ready, bus, tools } = queuedTeam({ list: () => entries, resolve: ref => ({ id: ref }), preflightTaskScope });
      const queued = await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() });
      expect(queued).toMatch(/^Queued contract/);
      expect(queued).not.toContain('requested task scope not enforced');
      expect(assignments).toHaveLength(0);
      const handle = handleOf(queued);
      claims.release('existing-task');
      await settle();
      expect(assignments).toHaveLength(1);
      expect(assignments[0].correlationId).toBe(handle);
      expect(assignments[0].payload.taskScope).toBeUndefined();
      expect(assignments[0].payload.taskAttempt?.contract.effects.writeScope).toEqual({ folderAccess: [{ path: 'src', permission: 'readwrite' }] });
      expect(claims.activeClaims().map(c => c.agentId)).toEqual(['strong']);
      expect(preflightTaskScope).not.toHaveBeenCalled();
      bus.send('strong', 'pm', 'task.complete', { instruction: 'Edited.' }, 'normal', handle);
      await settle();
      expect(ready).toEqual([{ handle, text: expect.stringContaining('requested task scope not enforced') }]);
    });

    it('a queued dispatch that can no longer start reports why as its result, and never falls back silently', async () => {
      let roster = routedRoster;
      const view: TeamView = { list: () => roster, resolve: (ref) => ({ id: ref }), preflightTaskScope: () => undefined };
      const { claims, assignments, ready, tools } = queuedTeam(view);
      const queued = await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() });
      const handle = /Handle: ([^\s.]+)/.exec(queued)?.[1];
      roster = routedRoster.map((entry) => entry.id === 'strong' ? { ...entry, status: 'error' as const } : entry);
      claims.release('existing-task');
      await settle();
      expect(assignments).toEqual([]);
      expect(ready).toEqual([{ handle, text: expect.stringMatching(/^Error: queued contract .* could not start\. Error: .*connection status is error/s) }]);
    });

    it('an overlap with a filter that also fails is still refused at once, as before', async () => {
      const { assignments, tools } = queuedTeam();
      const shell = taskContract({
        effects: { read_files: [], write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] }, expected_file_effect: 'modify' },
        required_capabilities: { version: 1, capabilities: ['write', 'shell'] },
        execution_strategy: 'delegate-required',
      });
      expect(await tools.run('dispatch_task', { agent: 'weak', instruction: 'Make the edit.', contract: shell }))
        .toMatch(/no-executor.*shell/is);
      expect(assignments).toEqual([]);
    });

    // v0.9.99: a queued dispatch is live work the coordinator can cancel by its handle, before it starts and while
    // it is being started, and Stop cancels it too. Its status says queued, then cancelled.
    it('cancelling a queued handle before the overlapping work settles removes it: the release starts nothing', async () => {
      const { claims, assignments, ready, tools } = queuedTeam();
      const stoppedListening = vi.fn();
      const subscribe = claims.onRelease.bind(claims);
      vi.spyOn(claims, 'onRelease').mockImplementation((listener) => {
        const off = subscribe(listener);
        return () => { stoppedListening(); off(); };
      });
      const handle = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() }));
      expect(await statusOf(tools, handle)).toMatch(/state: queued/);

      const cancelled = await tools.run('cancel_task', { handle });
      expect(cancelled).toMatch(new RegExp(`^Cancelled ${handle} before it started`));
      expect(cancelled).not.toMatch(/already settled|nothing running/);
      expect(tools.coordinatorCloseoutState()).toMatchObject({ hasLiveDelegationWork: false });
      // Its release listener is gone with it.
      expect(stoppedListening).toHaveBeenCalledTimes(1);

      claims.release('existing-task');
      await settle();
      expect(assignments).toEqual([]);
      expect(ready).toEqual([]);
      expect(claims.activeClaims()).toEqual([]);
      expect(await statusOf(tools, handle)).toMatch(/state: cancelled before it started/);
      expect(await tools.run('cancel_task', { handle })).toMatch(/already cancelled before it started/);
    });

    it('persists explicit cancellation for a queued task without treating it as an admitted delegation', async () => {
      const ledger = new RunLedger();
      const { tools, assignments, claims } = queuedTeam(routedView, {
        pmTaskClosure: { ledger, persist: async () => undefined },
        turnOrigin: () => ({ correlationId: 'queue-thread' }),
        inspectTaskStatus: (handles, thread) => ledger.inspectTaskStatus('pm', handles, undefined, thread),
      });
      const handle = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() }));
      expect(ledger.inspectTaskStatus('pm', [handle])[0]).toMatchObject({ pmPending: 'queued', recordedState: 'active' });
      await tools.run('cancel_task', { handle, reason: 'No longer needed' });
      expect(ledger.inspectTaskStatus('pm', [handle])[0]).toMatchObject({
        pmPending: 'queued', recordedState: 'cancelled', cancellationProvenance: { kind: 'coordinator-tool', actorId: 'pm' },
      });
      expect(tools.coordinatorCloseoutState().coordinatorCancellations).toBeUndefined();
      claims.release('existing-task'); await settle();
      expect(assignments).toEqual([]);
    });

    it('a cancellation while the queued dispatch waits for brief approval wins: nothing is claimed or sent', async () => {
      let approve!: (decision: { allowed: boolean }) => void;
      const approveCoordinatorBriefEgress = vi.fn(() => new Promise<{ allowed: boolean }>((resolve) => { approve = resolve; }));
      const { claims, assignments, ready, tools, resolver } = queuedTeam(routedView, { approveCoordinatorBriefEgress });
      const beginAttempt = vi.spyOn(resolver, 'beginAttempt');
      const contract = { ...editContract(), coordinator_brief: { text: 'Start with the known boundary.' } };
      const handle = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract }));
      claims.release('existing-task');
      await settle();
      expect(approveCoordinatorBriefEgress).toHaveBeenCalledTimes(1);

      expect(await tools.run('cancel_task', { handle })).toMatch(new RegExp(`^Cancelled ${handle} before it started`));
      approve({ allowed: true });
      await settle();
      // Not started at all after the approval: no grants were issued for it.
      expect(beginAttempt).not.toHaveBeenCalled();
      expect(assignments).toEqual([]);
      expect(ready).toEqual([]);
      expect(claims.activeClaims()).toEqual([]);
      expect(await statusOf(tools, handle)).toMatch(/state: cancelled before it started/);
    });

    it('a cancellation while the queued dispatch is issued its input grants wins: the attempt is ended and the claim released', async () => {
      const { claims, assignments, ready, tools, resolver } = queuedTeam();
      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => { proceed = resolve; });
      const begin = resolver.beginAttempt.bind(resolver);
      const cards: string[] = [];
      vi.spyOn(resolver, 'beginAttempt').mockImplementation(async (...args) => {
        await gate;
        const attempt = await begin(...args);
        if (attempt.card) cards.push(attempt.card.attemptId);
        return attempt;
      });
      const handle = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() }));
      claims.release('existing-task');
      await settle();
      // The queued dispatch has claimed its files and is waiting for its grants.
      expect(claims.activeClaims().map((claim) => claim.agentId)).toEqual(['strong']);

      expect(await tools.run('cancel_task', { handle })).toMatch(new RegExp(`^Cancelled ${handle} before it started`));
      proceed();
      await settle();
      expect(assignments).toEqual([]);
      expect(ready).toEqual([]);
      expect(claims.activeClaims()).toEqual([]);
      expect(cards).toHaveLength(1);
      expect(resolver.isAttemptLive(cards[0], 'strong')).toBe(false);
    });

    it('Stop cancels queued dispatches, also one being started, and nothing starts afterwards', async () => {
      let approve!: (decision: { allowed: boolean }) => void;
      const approveCoordinatorBriefEgress = vi.fn(() => new Promise<{ allowed: boolean }>((resolve) => { approve = resolve; }));
      const { claims, assignments, ready, tools } = queuedTeam(routedView, { approveCoordinatorBriefEgress });
      const waiting = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() }));
      expect(tools.cancelPending('delegation cancelled by user')).toBe(1);
      claims.release('existing-task');
      await settle();
      expect(assignments).toEqual([]);
      expect(await statusOf(tools, waiting)).toMatch(/state: cancelled before it started/);

      // A second queued dispatch, stopped while it waits for brief approval (the coordinator's teardown uses the same path).
      expect(claims.claim('again-task', 'other-worker', ['src/app'], 'Again').ok).toBe(true);
      const contract = { ...editContract(), coordinator_brief: { text: 'Start with the known boundary.' } };
      const starting = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract }));
      claims.release('again-task');
      await settle();
      expect(approveCoordinatorBriefEgress).toHaveBeenCalledTimes(1);
      expect(tools.cancelPending('delegation cancelled by user')).toBe(1);
      approve({ allowed: true });
      await settle();
      expect(assignments).toEqual([]);
      expect(ready).toEqual([]);
      expect(claims.activeClaims()).toEqual([]);
      expect(await statusOf(tools, starting)).toMatch(/state: cancelled before it started/);
    });

    // v0.9.103: the real Run Ledger answers a handle it has no record of with an 'unknown' row. That row hid the
    // queue, so a queued handle asked for by handle read "state: unknown" (the stub above returns nothing).
    it('a queued handle asked for by handle reads queued, then cancelled, through the real Run Ledger', async () => {
      const ledger = new RunLedger();
      const { tools } = queuedTeam(routedView, { inspectTaskStatus: (handles) => ledger.inspectTaskStatus('pm', handles) });
      const handle = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit.', contract: editContract() }));
      expect(ledger.inspectTaskStatus('pm', [handle])[0]).toEqual({ handle, lifecycle: 'unknown' });

      const queued = await statusOf(tools, handle);
      expect(queued).toMatch(/state: queued \(contract /);
      expect(queued).not.toMatch(/state: unknown/);
      expect(await tools.run('inspect_task_status', {})).toMatch(/state: queued \(contract /);
      // A handle neither recorded nor queued still reads unknown.
      expect(await statusOf(tools, 'invented-handle')).toMatch(/^handle invented-handle · state: unknown\nstate: unknown\n/);

      await tools.run('cancel_task', { handle });
      expect(await statusOf(tools, handle)).toMatch(/state: cancelled before it started/);
    });

    // v0.9.103: the same unseen queue refused a queued replacement as not host-observed.
    it('a queued dispatch can be the replacement_handle of a superseded task; one cancelled before it started cannot', async () => {
      const ledger = new RunLedger();
      for (const handle of ['lost-a', 'lost-b']) {
        ledger.recordDelegationDispatched({
          coordinatorId: 'pm', handle, requestedAgent: 'strong', agentId: 'strong', instruction: 'Make the edit.', originCorrelationId: `root-${handle}`,
        });
      }
      ledger.reconcileRestoredActiveDelegations('2026-11-14T12:00:00.000Z');
      const { tools } = queuedTeam(routedView, {
        inspectTaskStatus: (handles) => ledger.inspectTaskStatus('pm', handles),
        onDelegationDisposition: (event) => ledger.recordDisposition(event),
      });
      const replacement = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Make the edit again.', contract: editContract() }));
      expect(await statusOf(tools, replacement)).toMatch(/state: queued \(contract /);

      expect(await tools.run('record_task_disposition', {
        handle: 'lost-a', disposition: 'superseded', reason: 'Redone after the interruption.', replacement_handle: replacement,
      })).toMatch(new RegExp(`^Recorded lost-a as superseded: .*Replacement ${replacement} was host-dispatched to strong`));
      expect(ledger.inspectTaskStatus('pm', ['lost-a'])[0].disposition).toMatchObject({ value: 'superseded', replacementHandle: replacement });

      await tools.run('cancel_task', { handle: replacement });
      expect(await tools.run('record_task_disposition', {
        handle: 'lost-b', disposition: 'superseded', reason: 'Redone after the interruption.', replacement_handle: replacement,
      })).toMatch(/^Error: superseded replacement_handle must identify a different host-observed dispatch_task/);
      expect(ledger.inspectTaskStatus('pm', ['lost-b'])[0].disposition).toBeUndefined();
    });

    it('cancelling one queued handle leaves another queued handle to start as before', async () => {
      const { claims, assignments, tools } = queuedTeam();
      const contractFor = (path: string) => taskContract({
        effects: { read_files: [], write_scope: { folder_access: [{ path, permission: 'readwrite' }] }, expected_file_effect: 'modify' },
        required_capabilities: { version: 1, capabilities: ['write'] },
        execution_strategy: 'delegate-required',
      });
      const first = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Edit a.', contract: contractFor('src/app/a') }));
      const second = handleOf(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Edit b.', contract: contractFor('src/app/b') }));
      expect(first).not.toBe(second);

      expect(await tools.run('cancel_task', { handle: first })).toMatch(new RegExp(`^Cancelled ${first} before it started`));
      expect(await statusOf(tools, second)).toMatch(/state: queued/);
      claims.release('existing-task');
      await settle();
      expect(assignments.map((message) => message.correlationId)).toEqual([second]);
      expect(await statusOf(tools, first)).toMatch(/state: cancelled before it started/);
      expect(tools.coordinatorCloseoutState()).toMatchObject({ hasLiveDelegationWork: true });
    });
  });

  it('can explicitly grant coordinator-owned content without reopening shared-store reads', async () => {
    const store = new ContentAssetStore();
    const resolver = new TaskInputResolver(store, process.cwd());
    const owned = await store.storeText('PM-FETCHED-SOURCE', 'public-url', 'pm');
    const foreign = await store.storeText('OTHER-AGENT-SOURCE', 'public-url', 'other-agent');
    if ('error' in owned || 'error' in foreign) throw new Error('fixture storage failed');
    const bus = new MessageBus();
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: resolver });
    const contentContract = (assetId: string) => taskContract({
      inputs: [{
        input_id: 'source', kind: 'contentAsset', asset_id: assetId, purpose: 'Declared source',
        required: true, freshness: 'attempt-start', provenance: { kind: 'coordinator-declared', source_refs: [] },
      }],
      required_capabilities: { version: 1, capabilities: ['read'] },
    });

    expect(await tools.run('dispatch_task', {
      agent: 'strong', instruction: 'Use the declared source.', contract: contentContract(owned.assetId),
    })).toContain('Handle:');
    expect(assignments[0].payload.taskAttempt?.grants).toEqual([
      expect.objectContaining({ agentId: 'strong', sourceRef: owned.assetId }),
    ]);
    tools.cancelPending('test cleanup');

    expect(await tools.run('dispatch_task', {
      agent: 'strong', instruction: 'Use the undeclared foreign source.', contract: contentContract(foreign.assetId),
    })).toMatch(/no-executor.*not authorised for delegation/is);
    await store.dispose();
  });

  // v0.9.111 (slice B): a result reference the coordinator holds names its source in a contract input.
  it('resolves a held result_ref to its asset for a contentAsset input, and refuses one it does not hold', async () => {
    const store = new ContentAssetStore();
    const resolver = new TaskInputResolver(store, process.cwd());
    const owned = await store.storeText('PM-FETCHED-PAGE', 'public-url', 'pm');
    const foreign = await store.storeText('OTHER-AGENT-PAGE', 'public-url', 'other-agent');
    const ownedRef = store.mintTextResultRef(owned.assetId, 'PM-FETCHED-PAGE', { producer: 'fetch_url', representation: 'extracted-text', complete: true })!.ref;
    const foreignRef = store.mintTextResultRef(foreign.assetId, 'OTHER-AGENT-PAGE', { producer: 'fetch_url', representation: 'extracted-text', complete: true })!.ref;
    const bus = new MessageBus();
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: resolver });
    const referenced = (input: Record<string, unknown>) => taskContract({
      inputs: [{ input_id: 'page', kind: 'contentAsset', purpose: 'The fetched page', required: true, freshness: 'attempt-start',
        provenance: { kind: 'coordinator-declared', source_refs: [] }, ...input }],
      required_capabilities: { version: 1, capabilities: ['read'] },
    });

    expect(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Use the page.', contract: referenced({ result_ref: ownedRef }) })).toContain('Handle:');
    expect(assignments[0].payload.taskAttempt?.grants).toEqual([expect.objectContaining({ agentId: 'strong', sourceRef: owned.assetId })]);
    tools.cancelPending('test cleanup');

    for (const [input, refusal] of [
      [{ result_ref: foreignRef }, /result_ref is not a result reference you hold/],
      [{ result_ref: 'result-999' }, /result_ref is not a result reference you hold/],
      [{ result_ref: ownedRef, asset_id: owned.assetId }, /gives asset_id and result_ref; give one of them/],
    ] as const) {
      expect(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Use the page.', contract: referenced(input) })).toMatch(refusal);
    }
    expect(assignments).toHaveLength(1);
    await store.dispose();
  });

  it('does not re-delegate contract-managed content merely because the coordinator owns its bytes', async () => {
    const store = new ContentAssetStore();
    const resolver = new TaskInputResolver(store, process.cwd());
    const producer = compileTaskContract(taskContract({ objective: 'Produce a managed artifact.' }), 'pm').contract;
    if (!producer) throw new Error('fixture contract failed to compile');
    const attempt = await resolver.beginAttempt(producer, {
      agentId: 'pm', capabilities: { read: true, write: true, shell: true }, taskScope: 'per-turn',
      verificationSensors: [], authorizedContentAssetIds: [], liveContentAssetIds: [], readyArtifacts: [],
    }, 'pm');
    if (!attempt.card) throw new Error('fixture producer attempt was not admitted');
    const published = await resolver.publishArtifact(attempt.card.attemptId, 'pm', 'MANAGED COORDINATOR ARTIFACT');
    if (!published.artifact) throw new Error('fixture artifact was not published');
    expect(await store.isOwnedBy(published.artifact.contentAssetId, 'pm')).toBe(true);
    expect(resolver.isContractManagedContentAsset(published.artifact.contentAssetId)).toBe(true);

    const bus = new MessageBus();
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: resolver });
    const handoff = taskContract({
      objective: 'Hand the managed artifact to a teammate.',
      inputs: [{
        input_id: 'managed', kind: 'contentAsset', asset_id: published.artifact.contentAssetId,
        purpose: 'A contract-managed coordinator artifact', required: true, freshness: 'attempt-start',
        provenance: { kind: 'coordinator-declared', source_refs: [] },
      }],
      required_capabilities: { version: 1, capabilities: ['read'] },
    });

    await expect(tools.run('dispatch_task', { agent: 'strong', instruction: 'Use the managed artifact.', contract: handoff }))
      .resolves.toMatch(/no-executor.*not authorised for delegation/i);
    expect(assignments).toEqual([]);
    await store.dispose();
  });

  it('consults attempt liveness at both coordinator self-execution consumers', async () => {
    const resolver = taskInputResolver();
    const tools = new TeamTools('pm', routedView, new MessageBus(), { timeoutMs: 1_000, taskInputResolver: resolver });
    const first = taskContract({
      objective: 'Make the first coordinator-only change.',
      effects: { read_files: [], expected_file_effect: 'modify' },
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'coordinator-only',
    });
    const second = taskContract({
      objective: 'Make a distinct coordinator-only change.',
      effects: { read_files: [], expected_file_effect: 'modify' },
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'coordinator-only',
    });

    await expect(tools.run('dispatch_task', { agent: 'pm', instruction: 'Start the first change.', contract: first }))
      .resolves.toMatch(/Coordinator execution is authorised/);
    const live = tools.currentCoordinatorTaskAttempt();
    expect(live).toBeDefined();
    expect(tools.canCoordinatorExecute('write_file')).toBe(true);
    await expect(tools.run('dispatch_task', { agent: 'pm', instruction: 'Overlap with a second change.', contract: second }))
      .resolves.toMatch(/already has live contract/i);

    resolver.endAttempt(live!.attemptId, 'settled');
    expect(tools.canCoordinatorExecute('write_file')).toBe(false);
    await expect(tools.run('dispatch_task', { agent: 'pm', instruction: 'Start the second change after settlement.', contract: second }))
      .resolves.toMatch(/Coordinator execution is authorised/);
    tools.finishCoordinatorAttempt();
  });

  it('implements all three execution strategies without a bounce-count bypass or Solo fallback', async () => {
    const bus = new MessageBus();
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: taskInputResolver() });
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const impossibleDelegate = taskContract({
      required_capabilities: { version: 1, capabilities: ['shell'] },
      execution_strategy: 'delegate-required',
    });
    expect(await tools.run('dispatch_task', { agent: 'weak', instruction: 'Run it.', contract: impossibleDelegate }))
      .toMatch(/task state no-executor/i);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();

    // A role whose only teammates all fail a filter reaches the non-exact branch. The PM can satisfy this
    // contract, so replacing that branch's no-executor result with coordinator authorisation must fail.
    const beyondEveryDeveloper = { sensors: ['run-checks'], none_applies: 'report-no-applicable-sensor' };
    expect(await tools.run('dispatch_task', {
      agent: 'developer', instruction: 'Run it.',
      contract: taskContract({ verification_plan: beyondEveryDeveloper, execution_strategy: 'delegate-required' }),
    })).toMatch(/task state no-executor for "developer".*weak: .*strong: /is);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();

    // A target that names nobody is refused as that, with nothing started.
    expect(await tools.run('dispatch_task', { agent: 'missing-role', instruction: 'Run it.', contract: impossibleDelegate }))
      .toMatch(/task state no-executor.*no teammate matches "missing-role"/is);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();

    const coordinatorOnly = taskContract({
      required_capabilities: { version: 1, capabilities: ['write'] },
      effects: { read_files: [], expected_file_effect: 'modify' },
      execution_strategy: 'coordinator-only',
    });
    expect(await tools.run('dispatch_task', { agent: 'solo', instruction: 'Make the atomic edit.', contract: coordinatorOnly }))
      .toMatch(/Coordinator execution is authorised/);
    expect(assignments).toEqual([]);
    expect(tools.canCoordinatorExecute('write_file')).toBe(true);
    expect(tools.canCoordinatorExecute('run_command')).toBe(false);
    expect(await tools.run('dispatch_task', {
      agent: 'solo', instruction: 'Try to overlap coordinator work.', contract: coordinatorOnly,
    })).toMatch(/no-executor.*already has live contract/is);
    expect(tools.canCoordinatorExecute('write_file')).toBe(true);
    tools.finishCoordinatorAttempt();

    // delegate-preferred falls back after the teammates a target names have all failed a filter, and not
    // because the target names nobody: a mistyped target says nothing about what a teammate could do.
    const preferred = taskContract({ verification_plan: beyondEveryDeveloper, execution_strategy: 'delegate-preferred' });
    expect(await tools.run('dispatch_task', { agent: 'missing-role', instruction: 'Run it.', contract: preferred }))
      .toMatch(/task state no-executor.*no teammate matches "missing-role"/is);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
    expect(await tools.run('dispatch_task', { agent: 'developer', instruction: 'Run it.', contract: preferred }))
      .toMatch(/delegate filters exhausted.*weak: .*strong: .*Coordinator execution is authorised/is);
    expect(tools.currentCoordinatorTaskAttempt()?.agentId).toBe('pm');
    expect(assignments).toEqual([]);
  });

  it('does not authorise coordinator fallback when a delegate-required target disappears during dispatch', async () => {
    let rosterReads = 0;
    const rosterDuringAdmission: TeamRosterEntry[] = routedRoster;
    const team = new TeamTools('pm', {
      // Candidate selection and attempt admission see Strong. Its real dispatch resolves the roster again,
      // at which point Strong has gone away. That must still be no-executor for delegate-required work.
      list: () => ++rosterReads < 3 ? rosterDuringAdmission : [routedRoster[0]],
      resolve: (ref) => ({ id: ref }),
      preflightTaskScope: () => undefined,
    }, new MessageBus(), { timeoutMs: 1_000, taskInputResolver: taskInputResolver() });
    const contract = taskContract({
      required_capabilities: { version: 1, capabilities: ['shell'] },
      execution_strategy: 'delegate-required',
    });

    const result = await team.run('dispatch_task', {
      agent: 'strong', instruction: 'Run the declared command.', contract,
    });

    expect(result).toMatch(/task state no-executor.*delegation capability mismatch.*no capability facts/i);
    expect(result).not.toContain('Coordinator execution is authorised');
    expect(team.currentCoordinatorTaskAttempt()).toBeUndefined();
  });

  it('ends the teammate attempt and its claim before a delegate-preferred fallback when the exact-id target is gone at dispatch', async () => {
    let rosterReads = 0;
    const claims = new TaskClaimRegistry();
    const bus = new MessageBus();
    const assignments: Message[] = [];
    bus.onType('task.assign', (message) => assignments.push(message));
    const team = new TeamTools('pm', {
      // Selection and admission see Strong, so Strong is given the claim and an attempt. Its dispatch reads the
      // roster again, and Strong has gone.
      list: () => ++rosterReads < 3 ? routedRoster : [routedRoster[0]],
      resolve: (ref) => ({ id: ref }),
      preflightTaskScope: () => undefined,
    }, bus, { timeoutMs: 1_000, taskInputResolver: taskInputResolver(), claims });
    const contract = taskContract({
      effects: {
        read_files: [],
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] },
        expected_file_effect: 'modify',
      },
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'delegate-preferred',
    });

    const result = await team.run('dispatch_task', { agent: 'strong', instruction: 'Make the declared edit.', contract });

    // The coordinator's attempt on this contract could begin only because the teammate's had ended, and the
    // one claim on the path is now the coordinator's.
    expect(result).toMatch(/^\[delegate filters exhausted\] Error: task-scoped dispatch refused before assignment\..*The named teammate was not substituted.*\n\nCoordinator execution is authorised/s);
    expect(team.currentCoordinatorTaskAttempt()?.agentId).toBe('pm');
    expect(claims.activeClaims().map((claim) => claim.agentId)).toEqual(['pm']);
    // Weak has the same role and could have written. An exact id is never swapped for it.
    expect(assignments).toEqual([]);
    team.finishCoordinatorAttempt();
    expect(claims.activeClaims()).toEqual([]);
  });

  it('does not turn a team-policy refusal of the worker into coordinator execution under delegate-preferred', async () => {
    const bus = new MessageBus();
    const refused = vi.fn();
    const tools = new TeamTools('pm', routedView, bus, {
      timeoutMs: 1_000, taskInputResolver: taskInputResolver(), waitForTaskAdmission: true, onDelegationRefused: refused,
    });
    bus.onType('task.assign', (message) => {
      bus.send('strong', 'pm', 'system.error', {
        instruction: 'Same reported model identity.',
        metadata: { isError: true, policyRefused: true, policyId: 'artifact-review-different-reported-model-v1' },
      }, 'normal', message.correlationId);
    });

    const result = await tools.run('dispatch_task', {
      agent: 'strong', instruction: 'Review the declared artifact.',
      contract: taskContract({ execution_strategy: 'delegate-preferred' }),
    });

    expect(result).toMatch(/task state policy-refused/i);
    expect(result).not.toMatch(/Coordinator execution is authorised|no-executor/i);
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ taskState: 'policy-refused' }));
  });

  it('re-evaluates host task scope when delegate-preferred work falls back to the coordinator', async () => {
    const bus = new MessageBus();
    // No developer may write there, so the fallback is reached; the coordinator may not either.
    const fallbackView: TeamView = {
      list: () => routedRoster,
      resolve: (ref) => ({ id: ref }),
      preflightTaskScope: (agentId) => agentId === 'pm'
        ? 'declared path is outside the coordinator configured authority'
        : 'declared path is outside this teammate configured authority',
    };
    const tools = new TeamTools('pm', fallbackView, bus, {
      timeoutMs: 1_000,
      taskInputResolver: taskInputResolver(),
    });
    const contract = taskContract({
      effects: {
        read_files: [],
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] },
        expected_file_effect: 'modify',
      },
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'delegate-preferred',
    });

    const result = await tools.run('dispatch_task', {
      agent: 'developer',
      instruction: 'Make the declared edit.',
      contract,
    });

    expect(result).toMatch(/no-executor for "pm".*task-scope.*outside the coordinator configured authority/is);
    expect(result).not.toContain('Coordinator execution is authorised');
    expect(tools.currentCoordinatorTaskAttempt()).toBeUndefined();
    expect(tools.canCoordinatorExecute('write_file')).toBe(false);
  });

  it('re-evaluates capability, sensor, and claim filters when delegate-preferred work falls back to the coordinator', async () => {
    const fallback = async (
      coordinator: TeamRosterEntry,
      contract: Record<string, unknown>,
      options: { claims?: TaskClaimRegistry } = {},
    ) => {
      // The one teammate can only read, so every contract below is beyond it and the fallback is reached.
      const readOnly: TeamRosterEntry = {
        id: 'limited', role: 'developer', name: 'Limited', status: 'idle',
        capabilities: { read: true, write: false, shell: false, toolFamilies: ['read'], verificationSensors: [], taskScope: 'per-turn' },
      };
      const team = new TeamTools('pm', {
        list: () => [coordinator, readOnly],
        resolve: (ref) => ({ id: ref }),
        preflightTaskScope: () => undefined,
      }, new MessageBus(), { timeoutMs: 1_000, taskInputResolver: taskInputResolver(), ...options });
      const result = await team.run('dispatch_task', {
        agent: 'developer', instruction: 'Run the declared task.', contract,
      });
      expect(result).toMatch(/task state no-executor for "pm"/i);
      expect(team.currentCoordinatorTaskAttempt()).toBeUndefined();
      return result;
    };

    const withoutShell: TeamRosterEntry = {
      id: 'pm', role: 'pm', name: 'PM', status: 'running',
      capabilities: {
        read: true, write: true, shell: false, toolFamilies: ['read', 'write', 'delegate'],
        verificationSensors: ['command-exit-zero'], taskScope: 'per-turn',
      },
    };
    await expect(fallback(withoutShell, taskContract({
      required_capabilities: { version: 1, capabilities: ['shell'] },
      execution_strategy: 'delegate-preferred',
    }))).resolves.toMatch(/permissions.*shell/i);

    const withoutRunChecks: TeamRosterEntry = {
      id: 'pm', role: 'pm', name: 'PM', status: 'running',
      capabilities: {
        read: true, write: true, shell: true, toolFamilies: ['read', 'write', 'execute', 'delegate'],
        verificationSensors: ['command-exit-zero'], taskScope: 'per-turn',
      },
    };
    await expect(fallback(withoutRunChecks, taskContract({
      verification_plan: { sensors: ['run-checks'], none_applies: 'report-no-applicable-sensor' },
      execution_strategy: 'delegate-preferred',
    }))).resolves.toMatch(/verification-sensor.*run-checks/i);

    const claims = new TaskClaimRegistry();
    expect(claims.claim('existing-task', 'other-worker', ['src'], 'Existing edit').ok).toBe(true);
    await expect(fallback(routedRoster[0], taskContract({
      effects: {
        read_files: [],
        write_scope: { folder_access: [{ path: 'src', permission: 'readwrite' }] },
        expected_file_effect: 'modify',
      },
      required_capabilities: { version: 1, capabilities: ['write'] },
      execution_strategy: 'delegate-preferred',
    }), { claims })).resolves.toMatch(/file-claim.*existing-task.*other-worker/i);
  });

  it('requires a contract in the model-visible path and contains no prose capability inference fallback', async () => {
    const bus = new MessageBus();
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: taskInputResolver() });
    expect(await tools.run('dispatch_task', { agent: 'strong', instruction: 'Please run npm test.' }))
      .toMatch(/required.*object/i);
    const dispatchSchema = tools.specs().find((spec) => spec.function.name === 'dispatch_task')?.function.parameters as any;
    const contractRequired = dispatchSchema.properties.contract.required as string[];
    // Model-visible schema canary: the parser accepts these fields when absent, but that does not
    // prove that the advertised tool schema stopped requiring them. Re-adding any one must fail.
    for (const field of ['expected_deliverable', 'constraints', 'dependencies']) {
      expect(contractRequired).not.toContain(field);
    }
    const writeScopeProperties = dispatchSchema.properties.contract.properties.effects.properties.write_scope.properties;
    expect(writeScopeProperties).toHaveProperty('folder_access');
    expect(writeScopeProperties).not.toHaveProperty('folderAccess');
    const collectSchema = tools.specs().find((spec) => spec.function.name === 'collect_ready_tasks')?.function.parameters as any;
    expect(collectSchema.required).toEqual([]);
    expect(Object.keys(collectSchema.properties)).toEqual(['handles']);
    const source = await import('fs/promises').then(({ readFile }) => readFile(join(process.cwd(), 'src/backend/TeamTools.ts'), 'utf8'));
    expect(source).not.toContain('requestedDelegationCapabilities');
  });

  it('tells the coordinator which contract fields are normally empty, and accepts exactly the contract it describes', () => {
    const bus = new MessageBus();
    const tools = new TeamTools('pm', routedView, bus, { timeoutMs: 1_000, taskInputResolver: taskInputResolver() });
    const dispatch = tools.specs().find((spec) => spec.function.name === 'dispatch_task')!.function as any;
    const contract = dispatch.parameters.properties.contract;
    const effects = contract.properties.effects.properties;

    // What the tool tells a coordinator before it dispatches: filling the contract is not a reason to read code.
    expect(dispatch.description).toContain('read_files and inputs are normally empty');
    expect(dispatch.description).toContain('Do not read the code to fill a field; the worker reads what it needs.');
    // v0.9.99 P2: the user's own inputs are the worker's to read, and a mentioned path is no grant.
    expect(dispatch.description).toContain('A file the user attached or named goes in inputs for the worker to read; you need not read it first.');
    expect(dispatch.description).toContain('A path you only mention in the objective grants nothing.');
    expect(contract.description).toContain('Optional fields are normally left out.');
    expect(effects.read_files.description).toContain('Normally empty');
    expect(contract.properties.inputs.description).toContain('Normally empty');
    expect(effects.write_scope.description).toContain('Leave it out for an ordinary task');
    expect(contract.properties.coordinator_brief.description).toContain('established conclusions, inputs and the remaining action, not a request to rediscover them');
    expect(contract.properties.coordinator_brief.description).toContain('not a host fact');

    // And what it says is true: the required fields alone, with both lists empty, are a contract the host accepts.
    const required = contract.required as string[];
    expect(required).toEqual(['version', 'objective', 'effects', 'inputs', 'required_capabilities']);
    expect(contract.properties.effects.required).toEqual(['read_files', 'expected_file_effect']);
    const smallest = {
      version: 1,
      objective: 'Move the context meter label above the message box.',
      effects: { read_files: [], expected_file_effect: 'modify' },
      inputs: [],
      required_capabilities: { version: 1, capabilities: ['write'] },
    };
    expect(Object.keys(smallest).sort()).toEqual([...required].sort());
    const compiled = compileTaskContract(smallest, 'pm');
    expect(compiled.error).toBeUndefined();
    expect(compiled.contract).toMatchObject({ effects: { readFiles: [], expectedFileEffect: 'modify' }, inputs: [] });
    expect(compiled.contract!.effects).not.toHaveProperty('writeScope');
  });
});

describe('TeamTools required-input settlement receipts (W5)', () => {
  const sourceInput = (required: boolean) => taskContract({
    inputs: [{
      input_id: 'source',
      kind: 'workspacePath',
      path: 'src/backend/TeamTools.ts',
      purpose: 'Inspect the declared source.',
      required,
      provenance: { kind: 'workspace', source_refs: ['src/backend/TeamTools.ts'] },
      freshness: 'current',
    }],
    required_capabilities: { version: 1, capabilities: ['read'] },
  });

  it.each(['missing', 'expired', 'outside-task-scope'] as const)(
    'renders a %s context gap without inventing an Unreadable sentence',
    (reason) => {
      const text = formatDelegationEvidence('Partial report.', {
        outcome: 'tool-activity-recorded', completionState: 'partial', changedFiles: [], hadToolActions: true,
        verification: { ran: false, passed: false }, unrecordedWrites: false,
        contextGaps: [{
          attemptId: 'attempt', contractId: 'contract', inputId: 'source', reason,
          purpose: 'Inspect the source.', reportedAt: '2026-08-31T12:00:00.000Z',
        }],
      });
      expect(text).toContain(`input source; reason ${reason}`);
      expect(text).not.toContain('Unreadable');
      expect(text).not.toContain('host observed a read failure');
    },
  );

  async function settle(
    contract: Record<string, unknown>,
    beforeComplete?: (attemptId: string, resolver: TaskInputResolver) => void,
  ) {
    const bus = new MessageBus();
    const resolver = taskInputResolver();
    const evidence: Array<{ outcome: string; evidence: any }> = [];
    const tools = new TeamTools('pm', view, bus, {
      taskInputResolver: resolver,
      evidenceEnabled: true,
      onDelegationEvidence: (event) => evidence.push(event),
    });
    bus.onType('task.assign', (message: Message) => {
      const attemptId = (message.payload.taskAttempt as { attemptId: string }).attemptId;
      beforeComplete?.(attemptId, resolver);
      bus.send('dev', message.from, 'task.complete', {
        instruction: 'Completed the assigned review.',
        // This claims every receipt was read, but W5 must use the resolver instead.
        metadata: { delegationEvidence: {
          hadToolActions: true,
          inputGrants: [{
            attemptId: 'worker-forged', agentId: 'dev', inputId: 'source', kind: 'workspacePath',
            sourceRef: 'src/backend/TeamTools.ts', suppliedAt: '2026-08-30T00:00:00.000Z', readAt: '2026-08-30T00:00:01.000Z',
          }],
        } },
      }, 'normal', message.correlationId);
    });

    await tools.run('dispatch_task', { agent: 'dev', instruction: 'Inspect the declared source.', contract });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(evidence).toHaveLength(1);
    return evidence[0];
  }

  it('records an unread required-input state from host grants even when the worker forges read metadata', async () => {
    const settled = await settle(sourceInput(true));

    expect(settled.outcome).toBe('required-input-read-not-observed');
    expect(settled.evidence).toMatchObject({ requiredInputCount: 1, requiredInputReadNotObservedCount: 1 });
  });

  it('leaves a task with an observed required-input read on its ordinary evidence outcome', async () => {
    const settled = await settle(sourceInput(true), (attemptId, resolver) =>
      resolver.noteWorkspaceRead(attemptId, 'dev', 'src/backend/TeamTools.ts'));

    expect(settled.outcome).toBe('tool-activity-recorded');
    expect(settled.evidence).toMatchObject({ requiredInputCount: 1, requiredInputReadNotObservedCount: 0 });
  });

  it('does not classify optional or zero required inputs as unread-required-input work', async () => {
    const optional = await settle(sourceInput(false));
    const none = await settle(taskContract({ required_capabilities: { version: 1, capabilities: [] } }));

    expect(optional.outcome).toBe('tool-activity-recorded');
    expect(optional.evidence).toMatchObject({ requiredInputCount: 0, requiredInputReadNotObservedCount: 0 });
    expect(none.outcome).toBe('tool-activity-recorded');
    expect(none.evidence).toMatchObject({ requiredInputCount: 0, requiredInputReadNotObservedCount: 0 });
  });

  // v0.9.103 (G5): a dispatch_task has no wait timer, so nothing is settled, and no timeout receipt taken, before the
  // reply: however late it lands, its one settlement carries the receipt observed then.
  it.each([[true, 101], [false, 101], [false, 301]] as const)('takes one receipt for required input read=%s at the reply, however late (%sms)', async (read, replyAt) => {
    vi.useFakeTimers();
    try {
      const bus = new MessageBus();
      const resolver = taskInputResolver();
      const evidence: Array<{ outcome: string; evidence: any }> = [];
      let assignment: Message | undefined;
      let attemptId = '';
      const tools = new TeamTools('pm', view, bus, {
        timeoutMs: 100,
        taskInputResolver: resolver,
        evidenceEnabled: true,
        onDelegationDispatched: (event) => { attemptId = event.attemptId ?? ''; },
        onDelegationEvidence: (event) => evidence.push(event),
      });
      bus.onType('task.assign', (message: Message) => { assignment = message; });

      await tools.run('dispatch_task', {
        agent: 'dev', instruction: 'Inspect the declared source.', contract: sourceInput(true),
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(evidence).toEqual([]);

      await vi.advanceTimersByTimeAsync(replyAt - 100);
      if (read) resolver.noteWorkspaceRead(attemptId, 'dev', 'src/backend/TeamTools.ts');
      bus.send('dev', 'pm', 'task.partial', {
        instruction: 'The source was reviewed, but one synthesis step remains.',
        metadata: { completionState: 'partial', unfinishedActivity: 'Finish the synthesis.' },
      }, 'normal', assignment!.correlationId);
      await vi.advanceTimersByTimeAsync(0);

      expect(evidence).toHaveLength(1);
      const late = evidence[0];
      // v0.9.102: 301 ms is past where the late window closed before (3 × the wait). A reply then is classified like any
      // other result.
      expect(late.outcome).toBe(read ? 'no-evidence' : 'required-input-read-not-observed');
      expect(late.evidence.completionState).toBe('partial');
      expect(late.evidence.receiptSnapshots.timeout).toBeUndefined();
      expect(late.evidence.receiptSnapshots.terminal).toMatchObject({
        requiredInputCount: 1,
        requiredInputReadNotObservedCount: read ? 0 : 1,
        observedAt: expect.any(String),
      });
      expect(resolver.isAttemptLive(attemptId, 'dev')).toBe(false);
      tools.consumeAsyncResult(assignment!.correlationId!);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Regression: two teammates share a role → role delegation must SPREAD across them, not pile both
// tasks onto the first match (the "PM sent both tasks to Developer, none to Backend Developer" bug).
describe('TeamTools role-spread (multiple same-role teammates)', () => {
  const twoDevsRoster = [
    { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
    { id: 'dev1', role: 'senior-dev', name: 'Developer', status: 'idle' },
    { id: 'dev2', role: 'senior-dev', name: 'Backend Developer', status: 'idle' },
  ];
  // A naive view.resolve that always returns the FIRST same-role match — the old behavior. The point
  // of these tests is that TeamTools now spreads regardless of how the extension's resolver behaves.
  const twoDevsView: TeamView = {
    list: () => twoDevsRoster,
    resolve: (ref) => {
      if (ref === 'pm') { return { id: 'pm' }; }
      if (ref === 'dev1' || ref === 'dev2') { return { id: ref }; }
      if (ref === 'senior-dev') { return { id: 'dev1' }; } // first match — the trap
      return undefined;
    },
  };

  let bus: MessageBus;
  let team: TeamTools;
  beforeEach(() => {
    bus = new MessageBus();
    team = new TeamTools('pm', twoDevsView, bus, { timeoutMs: 1000 });
  });

  it('round-robins sequential assign_task("role") across same-role teammates', async () => {
    const targets: string[] = [];
    bus.onType('task.assign', (m: Message) => {
      targets.push(String(m.to));
      bus.send(String(m.to), m.from, 'task.complete', { instruction: `done by ${m.to}` }, 'normal', m.correlationId);
    });
    const a = await team.run('assign_task', { agent: 'senior-dev', instruction: 'task A' });
    const b = await team.run('assign_task', { agent: 'senior-dev', instruction: 'task B' });
    expect(targets).toEqual(['dev1', 'dev2']); // not ['dev1','dev1']
    expect(a).toBe('done by dev1');
    expect(b).toBe('done by dev2');
  });

  it('fans parallel assign_task_async("role") out to different teammates', async () => {
    // No responder → both stay in flight; the second must skip the now-busy first match.
    const a = await team.run('assign_task_async', { agent: 'senior-dev', instruction: 'A' });
    const b = await team.run('assign_task_async', { agent: 'senior-dev', instruction: 'B' });
    expect(a).toMatch(/Dispatched to dev1\./);
    expect(b).toMatch(/Dispatched to dev2\./);
  });

  it('resolves a teammate by display name (not just id/role)', async () => {
    bus.onType('task.assign', (m: Message) => {
      bus.send(String(m.to), m.from, 'task.complete', { instruction: `done by ${m.to}` }, 'normal', m.correlationId);
    });
    expect(await team.run('assign_task', { agent: 'Backend Developer', instruction: 'x' })).toBe('done by dev2');
  });

  it('still honors an exact id and never reinterprets it', async () => {
    bus.onType('task.assign', (m: Message) => {
      bus.send(String(m.to), m.from, 'task.complete', { instruction: `done by ${m.to}` }, 'normal', m.correlationId);
    });
    expect(await team.run('assign_task', { agent: 'dev2', instruction: 'x' })).toBe('done by dev2');
  });

  it('keeps a firm retry on the SAME teammate (does not round-robin the retry away)', async () => {
    const targets: string[] = [];
    const attempts = new Map<string, number>();
    bus.onType('task.assign', (m: Message) => {
      const to = String(m.to);
      targets.push(to);
      const n = (attempts.get(to) ?? 0) + 1;
      attempts.set(to, n);
      // dev1's first reply is empty (triggers a firm retry); its retry returns real work.
      const text = to === 'dev1' && n === 1 ? '' : `done by ${to}`;
      bus.send(to, m.from, 'task.complete', { instruction: text }, 'normal', m.correlationId);
    });
    const out = await team.run('assign_task', { agent: 'senior-dev', instruction: 'task A' });
    expect(out).toBe('done by dev1');
    expect(targets).toEqual(['dev1', 'dev1']); // retry stayed on dev1, did not jump to dev2
  });

  it('does not mark a real tool-active delegated reply verified when the coordinator receives no delivery (T4)', async () => {
    const outcomes: string[] = [];
    const evidence = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      evidenceEnabled: true,
      onDelegationEvidence: ({ outcome }) => outcomes.push(outcome),
    });
    bus.onType('task.assign', (m: Message) => {
      // The worker genuinely used a tool, but its final result is empty. This is the coordinator's
      // incomplete-delivery case, not a synthetic direct call to the classifier.
      bus.send('dev', m.from, 'task.complete', {
        instruction: '',
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
      }, 'normal', m.correlationId);
    });

    expect(await evidence.run('assign_task', { agent: 'dev', instruction: 'Inspect the data and return the rows.' }))
      .toContain('teammate returned no output');
    expect(outcomes).toEqual(['no-evidence']);
    expect(evidence.takeSettledOutcomes()).toEqual(['no-evidence']);
    // Mutation: restoring the former pure hadToolActions route makes this named test red.
  });

  it('names a typed empty reply with its observed facts instead of "returned no output" (v0.9.90 §7)', async () => {
    const records: any[] = [];
    // The teammate becomes unreachable after its first reply, so no retry can be dispatched and the coordinator
    // receives that first, empty reply as framed evidence.
    let reachable = true;
    const flaky: TeamView = {
      ...view,
      list: () => (reachable ? view.list() : view.list().filter((entry) => entry.id !== 'dev')),
      resolve: (ref) => (reachable ? view.resolve(ref) : undefined),
    };
    const evidence = new TeamTools('pm', flaky, bus, {
      timeoutMs: 1000, evidenceEnabled: true, onDelegationEvidence: (event) => records.push(event),
    });
    const responseOutcome = {
      kind: 'empty-reply',
      attempts: [1, 2].map((attempt) => ({ attempt, gateway: 'openrouter', inputBasis: 'reported', inputTokens: 246_668 })),
    };
    bus.onType('task.assign', (m: Message) => {
      reachable = false;
      bus.send('dev', m.from, 'task.complete', {
        instruction: '', metadata: { responseOutcome, delegationEvidence: { hadToolActions: false, changedFiles: [] } },
      }, 'normal', m.correlationId);
    });
    const output = await evidence.run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
    expect(output).toContain('[delegation: no-evidence]');
    expect(output).toContain('response (backend observed): empty-reply — the model returned an empty reply at about 246,668 '
      + 'input tokens after 2 attempts. It is a delivery failure, not completed work.');
    expect(output).toContain('[empty reply] The model returned an empty reply after 2 attempts.');
    expect(output).not.toContain('teammate returned no output');
    expect(records[0]).toMatchObject({ outcome: 'no-evidence', evidence: { responseOutcome: { kind: 'empty-reply' } } });
  });

  it('keeps the F2 field payload out of green verified when only tool activity is mechanically recorded (T7)', async () => {
    const outcomes: string[] = [];
    const evidence = new TeamTools('pm', view, bus, {
      timeoutMs: 1000,
      evidenceEnabled: true,
      onDelegationEvidence: ({ outcome }) => outcomes.push(outcome),
    });
    const f2Reply = [
      'search_files /AUDIT_v0943_skills_catalogue_REPORT/',
      'No matches.',
      'F2 was delivered earlier.',
    ].join('\n');
    bus.onType('task.assign', (m: Message) => {
      bus.send('dev', m.from, 'task.complete', {
        instruction: f2Reply,
        metadata: { delegationEvidence: { hadToolActions: true, changedFiles: [] } },
      }, 'normal', m.correlationId);
    });

    const output = await evidence.run('assign_task', { agent: 'dev', instruction: 'Deliver F2 with a table and changed files.' });
    expect(output).toContain('[delegation: tool-activity-recorded]');
    expect(output).toContain('Tool activity was recorded; delivery was not mechanically checked.');
    expect(output).not.toContain('[delegation: verified]');
    expect(outcomes).toEqual(['tool-activity-recorded']);
    expect(evidence.takeSettledOutcomes()).toEqual(['tool-activity-recorded']);
    // Mutation: restoring the former returnedNothing-only green fall-through makes this named field-payload test red.
  });
});

describe('classifyDelegationEvidence (framework-verified, not prose-trusting)', () => {
  const ev = (o: Partial<Parameters<typeof classifyDelegationEvidence>[1]> = {}) =>
    ({ hadToolActions: true, changedFiles: [], verification: { ran: false, passed: false }, unrecordedWrites: false, ...o });

  it('reaches verified for a declared command-exit-zero sensor', () => {
    expect(classifyDelegationEvidence('done', ev({ changedFiles: ['a.ts'], verification: { ran: true, passed: true } })).outcome)
      .toBe('replied-not-verified');
    expect(classifyDelegationEvidence('done', ev({ changedFiles: ['a.ts'], verification: { ran: true, passed: true, source: 'command-exit-zero' } }), commandExitPlan).outcome)
      .toBe('verified');
  });
  it('records read-only research activity without asserting that it was delivered', () => {
    expect(classifyDelegationEvidence('here is what I found', ev()).outcome).toBe('tool-activity-recorded');
  });
  it('does not award verified to an empty-but-tool-active reply the coordinator rejects as incomplete (T4)', () => {
    const verdict = classifyDelegationEvidence('', ev());
    expect(verdict.outcome).not.toBe('verified');
    expect(verdict.outcome).toBe('no-evidence');
    // Mutation: restoring the old pure `hadToolActions` branch makes this named test red.
  });
  it('treats a typed empty reply as no delivery even when the host appended its own text (v0.9.90 §7)', () => {
    const empty = { kind: 'empty-reply' as const, attempts: [{ attempt: 1, gateway: 'claude-cli', inputBasis: 'reported' as const, inputTokens: 1_000 }] };
    const verdict = classifyDelegationEvidence('Host execution hook blocked turn completion: policy.', ev(), undefined, 'complete', empty);
    expect(verdict.outcome).toBe('no-evidence');
    expect(verdict.responseOutcome).toEqual(empty);
    expect(classifyDelegationEvidence('here is what I found', ev(), undefined, 'complete', { kind: 'reply' }).responseOutcome).toBeUndefined();
  });
  it('does not downgrade an honest failure report (negation not read as a pass-claim)', () => {
    expect(classifyDelegationEvidence('the existing tests do not pass on main', ev()).outcome).toBe('tool-activity-recorded');
  });
  it('flags a write with no passing verification', () => {
    expect(classifyDelegationEvidence('done', ev({ changedFiles: ['a.ts'] })).outcome).toBe('replied-not-verified');
  });
  it('flags an unrecorded native write only when not verified', () => {
    expect(classifyDelegationEvidence('done', ev({ unrecordedWrites: true })).outcome).toBe('replied-not-verified');
    expect(classifyDelegationEvidence('done', ev({ unrecordedWrites: true, verification: { ran: true, passed: true, source: 'command-exit-zero' } }), commandExitPlan).outcome)
      .toBe('verified');
  });
  it('records the same host-observed outcome regardless of the reply language', () => {
    expect(classifyDelegationEvidence('测试全部通过', ev()).outcome)
      .toBe(classifyDelegationEvidence('all tests pass', ev()).outcome);
    expect(classifyDelegationEvidence('测试全部通过', ev()).outcome).toBe('tool-activity-recorded');
  });
  it('classifies a reply with no tool actions as no-evidence', () => {
    expect(classifyDelegationEvidence('looks good', ev({ hadToolActions: false })).outcome).toBe('no-evidence');
  });
});

describe('declared command-exit-zero is reachable for ordinary work', () => {
  const ev = (o: Partial<Parameters<typeof classifyDelegationEvidence>[1]> = {}) =>
    ({ hadToolActions: true, changedFiles: [], verification: { ran: false, passed: false }, unrecordedWrites: false, ...o });

  it('a teammate that wrote code and ran its OWN passing test is verified', () => {
    const evidence = ev({
      changedFiles: ['_smoke/app.js', '_smoke/app.test.js'],
      verification: { ran: true, passed: true, command: 'node _smoke/app.test.js', source: 'command-exit-zero' },
    });
    expect(classifyDelegationEvidence('All tests passed', evidence, commandExitPlan).outcome).toBe('verified');
  });

  it('a teammate that wrote code and ran a FAILING test is still not verified', () => {
    const evidence = ev({
      changedFiles: ['_smoke/app.js'],
      verification: { ran: true, passed: false, command: 'node _smoke/app.test.js', source: 'command-exit-zero' },
    });
    expect(classifyDelegationEvidence('done', evidence, commandExitPlan).outcome).toBe('verification-failed');
  });

  it('a teammate that wrote code and ran NO verification is not verified', () => {
    expect(classifyDelegationEvidence('All tests passed', ev({ changedFiles: ['_smoke/app.js'] })).outcome)
      .toBe('replied-not-verified');
  });
});

describe('TeamTools empty-reply ladder in the production configuration (v0.9.90 §7)', () => {
  const EMPTY = {
    kind: 'empty-reply',
    attempts: [1, 2].map((attempt) => ({ attempt, gateway: 'openrouter', inputBasis: 'reported', inputTokens: 246_668 })),
  };
  type Reply = { text?: string; outcome?: unknown; type?: 'task.complete' | 'task.partial' | 'system.error'; tool?: boolean };

  /** A teammate that answers each dispatch with the next scripted reply; `outcome` rides as its typed responseOutcome. */
  function worker(bus: MessageBus, replies: Reply[]): Message[] {
    const assigns: Message[] = [];
    bus.onType('task.assign', (m: Message) => {
      if (m.to !== 'dev') return;
      assigns.push(m);
      const reply = replies[Math.min(assigns.length - 1, replies.length - 1)];
      bus.send('dev', m.from, reply.type ?? 'task.complete', {
        instruction: reply.text ?? '',
        metadata: {
          ...(reply.outcome ? { responseOutcome: reply.outcome } : {}),
          ...(reply.type === 'task.partial' ? { completionState: 'partial', stopped: true, stopReason: 'step-safety-limit' } : {}),
          delegationEvidence: { hadToolActions: !!reply.tool, changedFiles: [] },
        },
      }, 'normal', m.correlationId);
    });
    return assigns;
  }
  const production = (bus: MessageBus, extra: Record<string, unknown> = {}) =>
    new TeamTools('pm', view, bus, { timeoutMs: 1000, evidenceEnabled: true, taskInputResolver: taskInputResolver(), ...extra });

  it('retries a typed empty reply once with the observed fact, and hands the coordinator the retry result', async () => {
    const bus = new MessageBus();
    const records: any[] = [];
    const assigns = worker(bus, [{ outcome: EMPTY }, { text: 'Wrote the file.', outcome: { kind: 'reply' } }]);
    const out = await production(bus, { onDelegationEvidence: (event: any) => records.push(event) })
      .run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
    expect(assigns).toHaveLength(2);
    // The retry is an ordinary dispatch (its own correlation), with a factual instruction and no diagnosis.
    expect(assigns[1].correlationId).not.toBe(assigns[0].correlationId);
    expect(String(assigns[1].payload.instruction)).toBe('[host retry] Your previous reply to this task was empty: no text and no '
      + 'tool call reached the host. Carry out the task now with your tools and return the result.\n\nTask: Write the file.');
    expect(out).toContain('Wrote the file.');
    expect(records[0]).toMatchObject({ outcome: 'no-evidence', evidence: { responseOutcome: { kind: 'empty-reply' } } });
  });

  it('stops after the firm retry without a fallback, stating the facts and never a refusal', async () => {
    const bus = new MessageBus();
    const receipts: unknown[] = [];
    const assigns = worker(bus, [{ outcome: EMPTY }]);
    const out = await production(bus, { onDelegationEmptyOutcome: (event: unknown) => receipts.push(event) })
      .run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
    expect(assigns).toHaveLength(2);
    expect(out).toContain('[BLOCKED: dev returned an empty reply (no text and no tool call) again after a firm retry, and no fallback model is configured for it.');
    expect(out).toContain('Last reply: The model returned an empty reply after 2 attempts. The last attempt used about 246,668 input tokens (provider-reported)');
    expect(out).not.toMatch(/refus|did not do/i);
    expect(receipts).toHaveLength(1);
  });

  it('moves to the fallback model once when the firm retry is empty too', async () => {
    const bus = new MessageBus();
    const escalated: string[] = [];
    const assigns = worker(bus, [{ outcome: EMPTY }, { outcome: EMPTY }, { text: 'Done on the fallback.', outcome: { kind: 'reply' } }]);
    const out = await production(bus, {
      escalate: (id: string) => { escalated.push(id); return { switched: true, reason: 'switched', from: 'cheap', to: 'strong' }; },
    }).run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
    expect(assigns).toHaveLength(3);
    expect(escalated).toEqual(['dev']);
    expect(out).toContain('[Note: dev returned empty replies on cheap; switched it to its fallback model strong and retried.]');
    expect(out).toContain('Done on the fallback.');
  });

  it('never retries a tool-only turn, an error, a stop or a reply without a typed outcome', async () => {
    const cases: Reply[] = [
      { text: '', outcome: { kind: 'tool-only' }, tool: true },
      { type: 'system.error', text: 'Error: the model request failed.', outcome: { kind: 'error' } },
      { type: 'task.partial', text: 'Partial work.', outcome: { kind: 'stopped' } },
      { text: '' },
    ];
    for (const reply of cases) {
      const bus = new MessageBus();
      const assigns = worker(bus, [reply]);
      await production(bus).run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
      expect(assigns).toHaveLength(1);
    }
  });

  it('runs the same ladder for an async delegation', async () => {
    const bus = new MessageBus();
    const assigns = worker(bus, [{ outcome: EMPTY }, { text: 'Async work done.', outcome: { kind: 'reply' } }]);
    const tools = production(bus);
    expect(await tools.run('assign_task_async', { agent: 'dev', instruction: 'Write the file.' })).toMatch(/Handle:/);
    expect(await tools.run('await_tasks', {})).toContain('Async work done.');
    expect(assigns).toHaveLength(2);
  });

  it('runs the same ladder for a contract dispatch, with a fresh admission for the retry', async () => {
    const bus = new MessageBus();
    const assigns = worker(bus, [{ outcome: EMPTY }, { text: 'Contract work done.', outcome: { kind: 'reply' } }]);
    const tools = production(bus);
    const declared = ['src/retry-contract.ts'];
    await expect(tools.run('dispatch_task', {
      agent: 'dev', instruction: 'Implement the retry contract.',
      contract: taskContract({ effects: { read_files: declared, expected_file_effect: 'none' }, required_capabilities: { version: 1, capabilities: ['read'] } }),
    })).resolves.toContain('Handle:');
    await vi.waitFor(async () => expect(assigns).toHaveLength(2));
    await vi.waitFor(async () => expect(await tools.run('collect_ready_tasks', {})).toContain('Contract work done.'));
    expect(assigns[1].payload.taskAttempt?.attemptId).not.toBe(assigns[0].payload.taskAttempt?.attemptId);
  });

  /** A roster whose teammate can be made unreachable, so a retry or fallback attempt cannot start. */
  function flakyView() {
    const state = { reachable: true };
    const flaky: TeamView = {
      ...view,
      list: () => (state.reachable ? view.list() : view.list().filter((entry) => entry.id !== 'dev')),
      resolve: (ref) => (state.reachable ? view.resolve(ref) : undefined),
    };
    return { state, flaky };
  }

  it('says a host retry that could not be dispatched was not dispatched, and keeps the first reply\'s evidence', async () => {
    const bus = new MessageBus();
    const { state, flaky } = flakyView();
    worker(bus, [{ outcome: EMPTY }]);
    bus.onType('task.assign', () => { state.reachable = false; });
    const out = await new TeamTools('pm', flaky, bus, { timeoutMs: 1000, evidenceEnabled: true, taskInputResolver: taskInputResolver() })
      .run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
    expect(out).toMatch(/^\[BLOCKED: dev returned an empty reply \(no text and no tool call\), and the host retry was not dispatched: Error: no teammate "dev"/);
    expect(out).toContain('Last reply: The model returned an empty reply after 2 attempts.');
    expect(out).toContain('[delegation: no-evidence]');
    expect(out).not.toMatch(/even after switching/);
  });

  it('never calls a fallback attempt that was not dispatched an empty reply from the fallback model', async () => {
    const bus = new MessageBus();
    const { state, flaky } = flakyView();
    const assigns = worker(bus, [{ outcome: EMPTY }]);
    const out = await new TeamTools('pm', flaky, bus, {
      timeoutMs: 1000, evidenceEnabled: true, taskInputResolver: taskInputResolver(),
      // Switching the model succeeds, but the teammate is gone before the fallback attempt can start.
      escalate: () => { state.reachable = false; return { switched: true, reason: 'switched', from: 'cheap', to: 'strong' }; },
    }).run('assign_task', { agent: 'dev', instruction: 'Write the file.' });
    expect(assigns).toHaveLength(2);
    expect(out).toContain('It was switched to its fallback model strong, but that attempt was not dispatched: Error: no teammate "dev"');
    expect(out).not.toMatch(/even after switching to its fallback model/);
  });

  it('says a contract retry that was not admitted was not admitted', async () => {
    const bus = new MessageBus();
    const { state, flaky } = flakyView();
    const assigns = worker(bus, [{ outcome: EMPTY }]);
    bus.onType('task.assign', () => { state.reachable = false; });
    const tools = new TeamTools('pm', flaky, bus, { timeoutMs: 1000, evidenceEnabled: true, taskInputResolver: taskInputResolver() });
    await tools.run('dispatch_task', {
      agent: 'dev', instruction: 'Implement the retry contract.',
      contract: taskContract({ effects: { read_files: ['src/a.ts'], expected_file_effect: 'none' }, required_capabilities: { version: 1, capabilities: ['read'] } }),
    });
    let collected = '';
    await vi.waitFor(async () => { collected = await tools.run('collect_ready_tasks', {}); expect(collected).toContain('BLOCKED'); });
    expect(assigns).toHaveLength(1);
    expect(collected).toContain('and the attempt-bound retry was not admitted: target dev is unavailable');
  });
});

describe('v0.9.91 typed delegation settlements', () => {
  let bus: MessageBus;
  const nextAssignment = () => new Promise<Message>((resolve) => {
    const off = bus.onType('task.assign', (message: Message) => { off(); resolve(message); });
  });
  // A real worker answers later, from its own session: never inside the invocation that dispatched it.
  const replyLater = (type: Message['type'], instruction: string, correlationId: string | undefined, metadata?: Record<string, unknown>) =>
    setTimeout(() => bus.send('dev', 'pm', type, { instruction, ...(metadata ? { metadata } : {}) }, 'normal', correlationId), 0);

  beforeEach(() => {
    bus = new MessageBus();
  });

  it('reports a blocking delegation by how it settled, never by its wording', async () => {
    const team = new TeamTools('pm', view, bus, { timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver() });
    for (const [type, instruction, metadata, expected] of [
      ['system.error', 'compile failed', undefined, { status: 'failed', failureKind: 'error' }],
      ['task.complete', 'Error handling is fixed in auth.ts.', undefined, { status: 'success' }],
      ['system.error', 'Team policy refused this attempt.', { policyRefused: true }, { status: 'refused', reason: 'capability' }],
    ] as const) {
      const assigned = nextAssignment();
      const pending = team.runOutcome('assign_task', { agent: 'dev', instruction: 'x' });
      replyLater(type, instruction, (await assigned).correlationId, metadata);
      expect(await pending).toMatchObject(expected);
    }
  });

  it('reports a blocking timeout as an unknown outcome, because the teammate may still act', async () => {
    const team = new TeamTools('pm', view, bus, { timeoutMs: 20, cwd: process.cwd(), taskInputResolver: taskInputResolver() });
    expect(await team.runOutcome('assign_task', { agent: 'dev', instruction: 'silent' }))
      .toMatchObject({ status: 'failed', failureKind: 'outcome_unknown', output: expect.stringMatching(/timed out/) });
  });

  it('flags collected async results by their settlement, and keeps a retained settlement across a restart', async () => {
    const team = new TeamTools('pm', view, bus, { timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver() });
    const retained: unknown[] = [];
    const watching = new TeamTools('pm', view, bus, {
      timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver(),
      onAsyncResultRetained: (result) => retained.push(result),
    });
    for (const [tools, type, instruction, failed] of [
      [team, 'task.complete', 'Error handling is fixed in auth.ts.', false],
      [watching, 'system.error', 'compile failed', true],
    ] as const) {
      const assigned = nextAssignment();
      await tools.run('assign_task_async', { agent: 'dev', instruction: 'x' });
      replyLater(type, instruction, (await assigned).correlationId);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const collected = await tools.runOutcome('collect_ready_tasks', {});
      expect(collected.output.includes('[tasks FAILED]')).toBe(failed);
      expect(collected.status).toBe(failed ? 'failed' : 'success');
    }
    expect(retained).toEqual([expect.objectContaining({ outcome: { status: 'failed', observedBy: 'host', failureKind: 'error' } })]);

    // After a restart the retained settlement still decides. A result retained before v0.9.91 has none: it is never
    // counted a success, and its text, whatever it says, does not decide it either.
    const restored = new TeamTools('pm', view, bus, {
      timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver(),
      recoveredAsyncResults: [
        { handle: 'h-failed', ref: 'dev', text: 'The build is green.', outcome: { status: 'failed', observedBy: 'host', failureKind: 'error' } },
      ],
    });
    const restoredCollected = await restored.runOutcome('collect_ready_tasks', {});
    // The exact retained fact, not only a failure status: an unknown outcome would also be a failure.
    expect(restoredCollected).toMatchObject({ status: 'failed', failureKind: 'error' });
    expect(restoredCollected.output).toContain('[tasks FAILED]');
    const legacy = new TeamTools('pm', view, bus, {
      timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver(),
      recoveredAsyncResults: [{ handle: 'h-legacy', ref: 'dev', text: 'Error: something happened.' }],
    });
    const legacyCollected = await legacy.runOutcome('collect_ready_tasks', {});
    expect(legacyCollected).toMatchObject({ status: 'failed', failureKind: 'outcome_unknown' });
    expect(legacyCollected.output).not.toContain('[tasks FAILED]');
  });
});

describe('v0.9.91 combined delegation outcomes', () => {
  const failed = (failureKind: 'error' | 'cancelled' | 'outcome_unknown') => ({ status: 'failed' as const, observedBy: 'host' as const, failureKind });
  const refused = { status: 'refused' as const, observedBy: 'host' as const, reason: 'capability' as const };
  const success = { status: 'success' as const, observedBy: 'host' as const };

  it('keeps one non-success settlement exactly, and turns disagreeing ones into one unknown outcome', () => {
    expect(aggregateDelegationFacts([success, success])).toEqual(success);
    // One non-success fact, alone or repeated, keeps its exact reason or failure kind.
    expect(aggregateDelegationFacts([success, refused])).toEqual(refused);
    expect(aggregateDelegationFacts([failed('cancelled'), success])).toEqual(failed('cancelled'));
    expect(aggregateDelegationFacts([failed('outcome_unknown')])).toEqual(failed('outcome_unknown'));
    expect(aggregateDelegationFacts([refused, refused])).toEqual(refused);
    // Different non-success facts cannot be kept without loss: one unknown outcome, never a coarser label.
    expect(aggregateDelegationFacts([refused, failed('error')])).toEqual(failed('outcome_unknown'));
    expect(aggregateDelegationFacts([failed('cancelled'), failed('error')])).toEqual(failed('outcome_unknown'));
    // A result with no recorded settlement is never a success.
    expect(aggregateDelegationFacts([success, undefined])).toEqual(failed('outcome_unknown'));
  });

  it('delivers a policy refusal that arrives after an async dispatch returned, and the model sees it as refused', async () => {
    const bus = new MessageBus();
    const woken: unknown[] = [];
    const team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver(),
      onAsyncResultReady: (result) => { woken.push(result); return false; },
    });
    let handle = '';
    bus.onType('task.assign', (message: Message) => { handle = message.correlationId ?? ''; });
    expect((await team.runOutcome('assign_task_async', { agent: 'dev', instruction: 'x' })).status).toBe('success');
    // The refusal arrives later, from outside the invocation that dispatched the task.
    setTimeout(() => bus.send('dev', 'pm', 'system.error', {
      instruction: 'Team policy refused this attempt.', metadata: { policyRefused: true },
    }, 'normal', handle), 0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(woken).toEqual([expect.objectContaining({ handle, outcome: { status: 'refused', observedBy: 'host', reason: 'capability' } })]);
    const collected = await team.runOutcome('collect_ready_tasks', {});
    expect(collected).toMatchObject({
      status: 'refused',
      reason: 'capability',
      contentSource: 'mixed-external',
      output: expect.stringContaining('policy-refused'),
    });
  });

  it('keeps worker output externally sourced when one result succeeds and another is refused', async () => {
    const bus = new MessageBus();
    const team = new TeamTools('pm', view, bus, {
      timeoutMs: 1000, cwd: process.cwd(), taskInputResolver: taskInputResolver(),
      onAsyncResultReady: () => false,
    });
    const handles = new Map<string, string>();
    bus.onType('task.assign', (message: Message) => {
      handles.set(message.to, message.correlationId ?? '');
    });

    await team.runOutcome('assign_task_async', { agent: 'dev', instruction: 'implement' });
    await team.runOutcome('assign_task_async', { agent: 'tester', instruction: 'check policy' });
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Worker-produced implementation details.' }, 'normal', handles.get('dev'));
    bus.send('tester', 'pm', 'system.error', {
      instruction: 'Team policy refused this attempt.', metadata: { policyRefused: true },
    }, 'normal', handles.get('tester'));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const collected = await team.runOutcome('collect_ready_tasks', {});
    expect(collected).toMatchObject({
      status: 'refused',
      reason: 'capability',
      contentSource: 'mixed-external',
    });
    expect(collected.output).toContain('Worker-produced implementation details.');
    expect(collected.output).toContain('policy-refused');
  });
});

/**
 * v0.9.106 (field retest, 2026-11-18): a Codex reviewer closed a review that found no defect with one finding, "PASS for
 * add.js ...", and the PM accepted the review with a caveat and no finding decision. The task read accepted while the
 * request's Review section read F1 "not decided yet". An acceptance of a review now decides each of its findings first.
 * Through the real run ledger: its review sets, decisions and review-loop projection.
 */
describe('v0.9.106: an acceptance of a review decides each of its findings first (field retest, 2026-11-18)', () => {
  const PASS_STATEMENT = 'PASS for add.js lines 1–5: no concrete defect found; add(a, b) returns a + b and the export matches the task.';
  type Finding = { classification: 'observed' | 'inferred'; statement: string };

  /** A ledger whose request holds review `handle`, settled with the findings it closed with, and optionally a settled dev task. */
  function ledgerWithReview(findings: Finding[], options: { handle?: string; dev?: boolean } = {}): RunLedger {
    const ledger = new RunLedger();
    const handle = options.handle ?? 'review-1';
    const settle = (taskHandle: string, agentId: string, attemptId: string) => {
      ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: taskHandle, requestedAgent: agentId, agentId,
        instruction: `Task ${taskHandle}.`, originCorrelationId: 'root-retest',
        resultCompletion: { attemptId, settledEventId: `settled-${taskHandle}` } } as never);
      const identity = ledger.resultIdentity('pm', taskHandle)!;
      ledger.recordResultSettlement(identity, 'ready');
      return identity;
    };
    if (options.dev) settle('dev-1', 'dev', 'attempt-retest-dev');
    const identity = settle(handle, 'tester', 'attempt-retest-review');
    expect(ledger.recordReviewSet(identity, {
      reviewSetId: 'review-set-retest-1',
      review: { attemptId: 'attempt-retest-review', reviewerAgentId: 'tester', admission: { policyId: 'artifact-review', code: 'not-selected' },
        target: { inputId: 'target', lexicalPath: '/ws/add.js', contentDigest: 'b'.repeat(64), capturedAt: '2026-11-18T09:00:00.000Z', key: '/ws/add.js' },
        dispatchedAt: '2026-11-18T09:00:00.000Z', closedAt: '2026-11-18T09:01:00.000Z' },
      coverage: 'complete',
      findings: findings.map((finding, index) => ({ findingId: `F${index + 1}` as `F${number}`, ...finding,
        citations: finding.classification === 'observed' ? [{ path: 'add.js', startLine: 1, endLine: 5 }] : [] })),
    })).toBe(true);
    return ledger;
  }

  function pmTools(ledger: RunLedger): TeamTools {
    return new TeamTools('pm', view, new MessageBus(), {
      inspectTaskStatus: (handles) => ledger.inspectTaskStatus('pm', handles),
      onDelegationDisposition: (event) => ledger.recordDisposition(event),
      resolveFindingRefs: (handle, refs) => ledger.resolveFindingRefs(handle, refs, 'pm'),
      undecidedReviewFindings: (handle) => ledger.undecidedReviewFindings(handle, 'pm'),
    });
  }

  const reviewOf = (ledger: RunLedger, handle = 'review-1') =>
    ledger.snapshot().flatMap((run) => run.delegations).find((delegation) => delegation.handle === handle)!;
  const loopStates = (ledger: RunLedger) => projectReviewLoop(ledger.requestRunsOf(ledger.snapshot()[0])).findings
    .map((finding) => [finding.findingId, finding.state]);

  it('refuses an acceptance that leaves a finding undecided, names it with its words and says how to decide it; nothing is recorded', async () => {
    const ledger = ledgerWithReview([{ classification: 'observed', statement: PASS_STATEMENT }]);
    const tools = pmTools(ledger);

    const refused = await tools.run('record_task_disposition', { handle: 'review-1', disposition: 'accepted-with-caveat',
      reason: 'The review found no defect; add.js is accepted.' });

    expect(refused).toBe('Error: accepted-with-caveat of review-1 was not recorded: 1 finding of its review has no decision yet: '
      + 'review-1#F1 ("PASS for add.js lines 1–5: no concrete defect found; add(a, b) returns a + b and the export matches the task.")'
      + '. Accepting a review does not decide its findings. Decide each one in this same call with findings entries '
      + '{"finding": "<reviewHandle>#F<n>", "action": "...", "reason": "..."}. Here the action is fixing-myself, not-adopted, '
      + 'deferred, disputed or needs-user; not-adopted, deferred, disputed and needs-user need a reason. A finding that is not a '
      + 'defect is not-adopted, with your reason. To have a teammate fix one, first record needs-rework on the task that will fix '
      + 'it with that finding as fix-requested, or dispatch the fix with contract.fixes; then accept this review. The ledger was not changed.');
    expect(reviewOf(ledger).dispositions).toEqual([]);
    expect(loopStates(ledger)).toEqual([['F1', 'pending']]);
    // Every acceptance is held the same way; a decision that is no acceptance is not.
    for (const disposition of ['accepted', 'accepted-after-rework', 'accepted-despite-framework-no-evidence']) {
      expect(await tools.run('record_task_disposition', { handle: 'review-1', disposition })).toMatch(/^Error: .* was not recorded: 1 finding/);
    }
    expect(reviewOf(ledger).dispositions).toEqual([]);
  });

  it('records the acceptance once each finding is decided in the same call, and the Review section has nothing undecided', async () => {
    const ledger = ledgerWithReview([{ classification: 'observed', statement: PASS_STATEMENT }]);
    const tools = pmTools(ledger);

    expect(await tools.run('record_task_disposition', { handle: 'review-1', disposition: 'accepted-with-caveat',
      reason: 'The review found no defect', findings: [{ finding: 'review-1#F1', action: 'not-adopted', reason: 'It reports a pass, not a defect.' }] }))
      .toBe('Recorded coordinator acceptance with caveat for review-1: The review found no defect. This is not enterprise/customer acceptance.');
    expect(reviewOf(ledger).dispositions).toEqual([expect.objectContaining({ disposition: 'accepted-with-caveat',
      findings: { schemaVersion: 1, entries: [{ ref: { reviewSetId: 'review-set-retest-1', findingId: 'F1' }, action: 'not-adopted',
        reason: 'It reports a pass, not a defect.' }] } })]);
    expect(loopStates(ledger)).toEqual([['F1', 'not-adopted']]);
    const section = reviewLoopSection(projectReviewLoop(ledger.requestRunsOf(ledger.snapshot()[0])))!;
    expect(section.rows).toContainEqual({ label: 'Findings', value: '1: 1 not adopted' });
    expect(JSON.stringify(section)).not.toContain('not decided yet');
  });

  it('a review that found no defect closed with no finding is accepted as before', async () => {
    const ledger = ledgerWithReview([]);
    expect(await pmTools(ledger).run('record_task_disposition', { handle: 'review-1', disposition: 'accepted' }))
      .toBe('Recorded coordinator acceptance for review-1. This is coordinator-accepted only; it is not enterprise/customer acceptance.');
    expect(reviewOf(ledger).dispositions).toHaveLength(1);
    expect(loopStates(ledger)).toEqual([]);
  });

  it('a finding sent for a fix first is decided: only the other one is listed, and once it is decided the review is accepted', async () => {
    const ledger = ledgerWithReview([
      { classification: 'observed', statement: 'add() subtracts instead of adding.' },
      { classification: 'inferred', statement: 'The name add is vague.' },
    ], { dev: true });
    const tools = pmTools(ledger);

    expect(await tools.run('record_task_disposition', { handle: 'dev-1', disposition: 'needs-rework', reason: 'add() must add.',
      findings: [{ finding: 'review-1#F1', action: 'fix-requested' }] })).toBe('Recorded needs-rework for dev-1; the actionable reason was sent to dev.');
    const refused = await tools.run('record_task_disposition', { handle: 'review-1', disposition: 'accepted' });
    expect(refused).toMatch(/^Error: accepted of review-1 was not recorded: 1 finding of its review has no decision yet: review-1#F2 \("The name add is vague\."\)\. /);
    expect(refused).not.toContain('review-1#F1');
    expect(await tools.run('record_task_disposition', { handle: 'review-1', disposition: 'accepted',
      findings: [{ finding: 'review-1#F2', action: 'deferred', reason: 'Naming is for a later pass.' }] }))
      .toBe('Recorded coordinator acceptance for review-1. This is coordinator-accepted only; it is not enterprise/customer acceptance.');
    expect(loopStates(ledger)).toEqual([['F1', 'fix-requested'], ['F2', 'unresolved']]);
  });

  it('a decision that is no acceptance is recorded with findings left undecided, and they stay pending', async () => {
    const ledger = ledgerWithReview([{ classification: 'inferred', statement: 'The name add is vague.' }]);
    expect(await pmTools(ledger).run('record_task_disposition', { handle: 'review-1', disposition: 'needs-human', reason: 'Ask the user.' }))
      .toMatch(/^Recorded that review-1 requires human intervention/);
    expect(loopStates(ledger)).toEqual([['F1', 'pending']]);
  });

  it('lists at most ten findings with their words, cuts a long statement, and counts the rest', () => {
    const undecided = Array.from({ length: 12 }, (_, index) => ({ ref: { reviewSetId: 'review-set-x', findingId: `F${index + 1}` as `F${number}` },
      reviewHandle: 'review-9', ...(index === 1 ? {} : { statement: index === 0 ? 'x'.repeat(130) : `Finding ${index + 1}.` }) }));
    const text = undecidedFindingsRefusal('review-9', 'accepted', undecided);
    expect(text).toContain(`12 findings of its review have no decision yet: review-9#F1 ("${'x'.repeat(120)}…"); review-9#F2 (text no longer kept); review-9#F3 ("Finding 3.")`);
    expect(text).toContain('review-9#F10 ("Finding 10."); and 2 more.');
    expect(text).not.toContain('review-9#F11');
  });
});
