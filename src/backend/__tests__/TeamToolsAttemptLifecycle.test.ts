import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { writeTaskDocx } from '../../__tests__/support/taskDocumentFixture';
import {
  TeamTools,
  type DelegationExecutionObservation,
  type TeamRosterEntry,
  type TeamToolsOptions,
  type TeamView,
} from '../TeamTools';
import { MessageBus } from '../../bus/MessageBus';
import { TeamMcpBridge } from '../../mcp/TeamMcpBridge';
import { TaskClaimRegistry } from '../TaskClaimRegistry';
import type { Message } from '../../types';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { TaskInputResolver } from '../TaskContract';
import { RunLedger } from '../../observability/RunLedger';
import { attemptCard } from '../../observability/AttemptOutcomePresentation';
import { hostAuthoredCloseout } from '../OpenAICompatBackend';
import { removeTemporaryFolders, temporaryFolder } from './pathSafetyFixtures';

/*
 * v0.9.97 L0: a long task's wait, its execution and its delivery are three facts, each bound to the task's own
 * handle. Field incident (2026-10-19): a delegated Claude task's wait timed out, the user had it cancelled, the
 * same agent was later running a new direct-user turn, and the coordinator then read the agent-wide `running` as
 * the old handle's state, could not record a decision on the old handle after its tools were rebuilt, and a stop
 * of a handle could end whatever turn the agent was in.
 *
 * Each test names the design sentence it realises (DESIGN_v0997 review resolution, section 6).
 */

function taskContract(): Record<string, unknown> {
  return {
    version: 1,
    objective: 'Draft the article.',
    expected_deliverable: 'Return the draft.',
    effects: { read_files: [], expected_file_effect: 'none' },
    inputs: [],
    constraints: [],
    dependencies: [],
    required_capabilities: { version: 1, capabilities: [] },
    execution_strategy: 'delegate-required',
  };
}

const TIMEOUT_MS = 100;
/**
 * Far past the late window that closed at three wait windows before v0.9.102 (the Owner's field report, 2026-11-12: a
 * teammate that finished after it was marked timed out and its result reached no one). There is no such window now.
 */
const LONG_AFTER_MS = TIMEOUT_MS * 20;

interface Harness {
  bus: MessageBus;
  ledger: RunLedger;
  resolver: TaskInputResolver;
  roster: TeamRosterEntry[];
  /** What the host reports for (agent, handle); `undefined` leaves the host without an execution view. */
  executions: Map<string, DelegationExecutionObservation>;
  cancelled: Array<{ handle: string; agentId: string }>;
  hostCancel: { reach: boolean };
  stopTeammate: ReturnType<typeof vi.fn>;
  woke: ReturnType<typeof vi.fn>;
  evidence: Array<{ handle: string; outcome: string; executionEnded?: boolean }>;
  tools(options?: TeamToolsOptions, withExecutionView?: boolean): TeamTools;
}

function harness(): Harness {
  const bus = new MessageBus();
  const ledger = new RunLedger();
  const resolver = new TaskInputResolver(new ContentAssetStore(), process.cwd());
  const roster: TeamRosterEntry[] = [
    { id: 'pm', role: 'pm', name: 'PM', status: 'running' },
    { id: 'writer', role: 'custom', name: 'Content Strategist', status: 'idle' },
  ];
  const executions = new Map<string, DelegationExecutionObservation>();
  const cancelled: Array<{ handle: string; agentId: string }> = [];
  const hostCancel = { reach: true };
  const stopTeammate = vi.fn(() => true);
  const woke = vi.fn(() => true);
  const evidence: Harness['evidence'] = [];
  const h: Harness = {
    bus, ledger, resolver, roster, executions, cancelled, hostCancel, stopTeammate, woke, evidence,
    tools(options = {}, withExecutionView = true) {
      const view: TeamView = {
        list: () => roster,
        resolve: (ref) => roster.find((entry) => entry.id === ref || entry.name === ref) ? { id: roster.find((entry) => entry.id === ref || entry.name === ref)!.id } : undefined,
        preflightTaskScope: () => undefined,
        ...(withExecutionView
          ? { execution: (agentId: string, handle: string) => executions.get(`${agentId}:${handle}`) ?? { state: 'not-running' as const } }
          : {}),
      };
      return new TeamTools('pm', view, bus, {
        timeoutMs: TIMEOUT_MS,
        evidenceEnabled: true,
        cwd: process.cwd(),
        taskInputResolver: resolver,
        onDelegationDispatched: (event) => ledger.recordDelegationDispatched({ ...event, originCorrelationId: 'root-turn' }),
        onDelegationEvidence: (event) => {
          evidence.push({ handle: event.handle, outcome: event.outcome, executionEnded: event.executionEnded });
          ledger.recordDelegationEvidence(event);
        },
        onDelegationCancelled: (event) => ledger.recordDelegationCancelled(event),
        onDelegationInterrupted: (event) => ledger.recordDelegationInterrupted(event),
        onDelegationDisposition: (event) => ledger.recordDisposition(event),
        inspectTaskStatus: (handles, thread) => ledger.inspectTaskStatus('pm', handles, undefined, thread),
        turnOrigin: () => ({ correlationId: 'root-turn' }),
        cancelDelegatedWorker: (event) => {
          cancelled.push({ handle: event.handle, agentId: event.agentId });
          return hostCancel.reach;
        },
        stopTeammate,
        onAsyncResultReady: woke,
        ...options,
      });
    },
  };
  return h;
}

async function dispatch(h: Harness, team: TeamTools): Promise<{ handle: string; assignment: Message }> {
  let assignment: Message | undefined;
  const off = h.bus.onType('task.assign', (message) => { assignment = message; });
  const out = await team.run('dispatch_task', { agent: 'writer', instruction: 'Draft the article.', contract: taskContract() });
  off();
  const handle = out.match(/Handle: ([0-9a-f-]+)/i)?.[1];
  if (!handle || !assignment) throw new Error(`dispatch failed: ${out}`);
  // The assignment is what the host would now be running for this agent.
  h.executions.set(`writer:${handle}`, { state: 'running' });
  return { handle, assignment };
}

/**
 * v0.9.103 (G5): dispatch_task arms no wait timer, so a wait that times out exists only on the legacy tools. The timed-out
 * path below is kept for them, and is reached here through assign_task_async, which returns at once as dispatch_task does.
 * It creates no task attempt: grants and saved batches are a dispatch_task's, proven without a timeout.
 */
async function dispatchLegacy(h: Harness, team: TeamTools): Promise<{ handle: string; assignment: Message }> {
  let assignment: Message | undefined;
  const off = h.bus.onType('task.assign', (message) => { assignment = message; });
  const out = await team.run('assign_task_async', { agent: 'writer', instruction: 'Draft the article.' });
  off();
  const handle = out.match(/Handle: ([0-9a-f-]+)/i)?.[1];
  if (!handle || !assignment) throw new Error(`dispatch failed: ${out}`);
  h.executions.set(`writer:${handle}`, { state: 'running' });
  return { handle, assignment };
}

function recorded(h: Harness, handle: string) {
  return h.ledger.snapshot().flatMap((run) => run.delegations).find((delegation) => delegation.handle === handle)!;
}

describe('queued Word review', () => {
  const store = new ContentAssetStore();
  afterEach(async () => {
    await store.dispose();
    await removeTemporaryFolders();
  });

  async function queueReview(firstApproval = Promise.resolve({ allowed: true })) {
    const h = harness();
    h.roster[1].capabilities = { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'per-turn' };
    const claims = new TaskClaimRegistry();
    const approve = vi.fn(async () => ({ allowed: true })).mockImplementationOnce(() => firstApproval);
    const team = h.tools({ claims, taskInputResolver: new TaskInputResolver(store, process.cwd()), approveCoordinatorBriefEgress: approve });
    const bridge = new TeamMcpBridge(team);
    const assignments: Message[] = [];
    h.bus.onType('task.assign', message => assignments.push(message));
    const source = join(await temporaryFolder('unode-queued-word-'), 'review.docx');
    await writeTaskDocx(source, 'Review this clause.');
    const { assetId } = await store.storeBinaryAttachment(await readFile(source), undefined, 'review.docx');
    team.setDelegationContentSources([{ assetId, kind: 'user-attachment', label: 'review.docx',
      location: 'user binary attachment', mediaKind: 'binary', wordReviewViews: ['accepted'] }]);
    const folder = 'src';
    expect(claims.claim('overlapping', 'writer', [folder], 'Holds test claim').ok).toBe(true);
    const queued = await bridge.callToolOutcome('dispatch_task', {
      agent: 'writer', instruction: 'Review the Word attachment and save notes.',
      contract: {
        ...taskContract(),
        inputs: [{ kind: 'contentAsset', input_id: 'word', asset_id: assetId, purpose: 'Review the Word text',
          required: true, provenance: { kind: 'user-turn', source_refs: [] }, freshness: 'attempt-start', word_views: ['accepted'] }],
        effects: { read_files: [], expected_file_effect: 'modify',
          write_scope: { folder_access: [{ path: folder, permission: 'readwrite' }] } },
        required_capabilities: { version: 1, capabilities: ['read', 'write'] },
      },
    });
    expect(queued.output).toMatch(/^Queued contract/);
    const handle = queued.output.match(/Handle: ([0-9a-f-]+)/i)![1];
    expect(approve).not.toHaveBeenCalled();
    return { team, bridge, assignments, assetId, approve, handle, release: () => claims.release('overlapping') };
  }

  it.each(['live', 'discarded'] as const)('uses the accepted source snapshot when the attachment is %s after the next turn', async availability => {
    const { team, assignments, assetId, approve, handle, release } = await queueReview();
    try {
      team.setDelegationContentSources([]);
      if (availability === 'discarded') await store.discard(assetId);
      release();
      if (availability === 'discarded') {
        await setImmediate();
        expect(await team.run('collect_ready_tasks', { handles: [handle] })).toContain('required input "word" is expired or unavailable');
        expect(approve).not.toHaveBeenCalled();
        expect(assignments).toEqual([]);
        return;
      }
      await setImmediate();
      expect(await team.run('collect_ready_tasks', { handles: [handle] })).toContain('Still pending:');
      await vi.waitFor(() => expect(assignments).toHaveLength(1));
      expect(approve).toHaveBeenCalledExactlyOnceWith('pm', 'writer', true);
      expect(assignments[0].correlationId).toBe(handle);
      expect(assignments[0].payload.taskAttempt?.grants.map(grant => grant.inputId)).toEqual(['word', 'word#word-accepted']);
      expect(assignments[0].payload.delegationContentSources).toEqual([
        { assetId, kind: 'user-attachment', label: 'review.docx', location: 'user binary attachment', mediaKind: 'binary' },
      ]);
    } finally {
      team.interruptPending();
    }
  });

  it.each(['claim release', 'open consent'] as const)('parks Word-only consent across enforcement Stop at %s', async timing => {
    const firstApproval = Promise.withResolvers<{ allowed: boolean }>();
    const { team, bridge, assignments, approve, handle, release } = await queueReview(firstApproval.promise);
    try {
      if (timing === 'open consent') {
        release();
        await vi.waitFor(() => expect(approve).toHaveBeenCalledExactlyOnceWith('pm', 'writer', true));
      }
      bridge.prepareClose({ kind: 'pm-enforcement' });
      await bridge.close();
      if (timing === 'claim release') release();
      firstApproval.resolve({ allowed: true });
      await setImmediate();
      expect(await team.run('inspect_task_status', { handles: [handle] })).toContain('state: queued (contract');
      expect(await team.run('collect_ready_tasks', { handles: [handle] })).toContain('Still pending:');
      expect(approve).toHaveBeenCalledTimes(timing === 'open consent' ? 1 : 0);
      expect(assignments).toEqual([]);

      team.setDelegationContentSources([]);
      team.resumeAfterEnforcement();
      await vi.waitFor(() => expect(assignments).toHaveLength(1));
      expect(approve).toHaveBeenCalledTimes(timing === 'open consent' ? 2 : 1);
      expect(assignments[0].correlationId).toBe(handle);
    } finally {
      firstApproval.resolve({ allowed: false });
      team.interruptPending();
    }
  });
});

describe('a long task attempt: wait, execution and delivery stay separate and bound to its handle (L0)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // §6: "等待超时不是执行已终止，也不是完成" - a wait timeout is neither the end of execution nor completion.
  it.each(['continue', 'revoked', 'user Stop', 'shutdown'] as const)(
    'keeps the admitted and accepted queue identities through enforcement, then %s', async afterHold => {
      const h = harness();
      const claims = new TaskClaimRegistry();
      h.roster[1].capabilities = { read: true, write: true, shell: false, toolFamilies: ['read', 'write'], taskScope: 'per-turn' };
      const assignments: Message[] = [];
      const team = h.tools({
        claims,
        waitForTaskAdmission: true,
        onDelegationDispatched: event => h.ledger.recordDelegationDispatched({ ...event, originCorrelationId: 'root-turn' }),
      });
      const original = new TeamMcpBridge(team);
      h.bus.onType('task.assign', message => {
        assignments.push(message);
        if (message.payload.instruction === 'not yet admitted') return;
        h.bus.send(message.to, 'pm', 'task.admitted', {}, 'normal', message.correlationId);
      });
      const invoke = async (instruction: string, id: string, contract = taskContract()) => {
        const outcome = await original.callToolOutcome('dispatch_task', { agent: 'writer', instruction, contract }, undefined, id);
        expect(outcome.status, outcome.output).toBe('success');
        return outcome.output.match(/Handle: ([0-9a-f-]+)/i)![1];
      };
      const running = await invoke('independent', 'toolu_independent');
      const offending = await invoke('offending', 'toolu_offending');
      const pending = await team.run('dispatch_task', { agent: 'writer', instruction: 'not yet admitted', contract: taskContract() });
      const unresolved = pending.match(/Handle: ([0-9a-f-]+)/i)![1];
      const file = 'src';
      expect(claims.claim('external', 'writer', [file], 'Holds test claim').ok).toBe(true);
      const queued = await invoke('queued', 'toolu_queued', {
        ...taskContract(),
        effects: { read_files: [], expected_file_effect: 'modify', write_scope: { folder_access: [{ path: file, permission: 'readwrite' }] } },
        required_capabilities: { version: 1, capabilities: ['write'] },
      });
      expect(assignments.map(m => m.correlationId)).toEqual([running, offending, unresolved]);

      original.prepareClose({ kind: 'pm-enforcement', offendingToolUseId: 'toolu_offending' });
      await original.close();
      expect(h.cancelled.map(event => event.handle)).toEqual([offending, unresolved]);
      expect(recorded(h, offending).state).toBe('interrupted');
      expect((await original.callToolOutcome('dispatch_task', { agent: 'writer', instruction: 'old RPC', contract: taskContract() })).status).toBe('failed');

      if (afterHold === 'user Stop') team.cancelPending();
      if (afterHold === 'shutdown') team.interruptPending();
      if (afterHold === 'revoked') {
        h.roster[1].capabilities!.write = false;
      }
      claims.release('external');
      await vi.advanceTimersByTimeAsync(0);
      if (afterHold === 'continue') {
        expect(assignments.map(m => m.correlationId)).toEqual([running, offending, unresolved, queued]);
        h.bus.send('writer', 'pm', 'task.complete', { instruction: 'Independent result.' }, 'normal', running);
        await vi.advanceTimersByTimeAsync(0);
        expect(h.woke).not.toHaveBeenCalled();
        team.resumeAfterEnforcement();
        const replacement = new TeamMcpBridge(team);
        expect((await replacement.callToolOutcome('collect_ready_tasks', { handles: [running] })).output).toContain('Independent result.');
        expect(assignments).toHaveLength(4);
      } else {
        expect(assignments).toHaveLength(3);
        if (afterHold === 'revoked') expect(h.cancelled.map(event => event.handle)).not.toContain(running);
        else expect(h.cancelled.map(event => event.handle)).toContain(running);
      }
      team.interruptPending();
      h.bus.dispose();
    });

  it('ignores a dispatch decision that arrives from an old bridge after rebind', async () => {
    const h = harness();
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<'proceed'>();
    const team = h.tools({ requestBoundary: async () => { entered.resolve(); return answer.promise; } });
    const assignments: Message[] = [];
    h.bus.onType('task.assign', message => assignments.push(message));
    const original = new TeamMcpBridge(team);
    const waiting = original.callToolOutcome('dispatch_task', {
      agent: 'writer', instruction: 'An old launch awaits a decision.', contract: taskContract(),
    });
    await entered.promise;
    original.prepareClose({ kind: 'pm-enforcement' });
    await original.close();
    team.resumeAfterEnforcement();
    const replacement = new TeamMcpBridge(team);
    answer.resolve('proceed');
    expect((await waiting).status).toBe('failed');
    expect(assignments).toEqual([]);
    expect((await replacement.callToolOutcome('list_agents', {})).status).toBe('success');
    h.bus.dispose();
  });

  it.each(['handle', 'all', 'agent'] as const)('attributes only the cancel_task %s action in the current thread', async scope => {
    const h = harness();
    let thread = 'root-turn';
    const team = h.tools({
      turnOrigin: () => ({ correlationId: thread }),
      cancelDelegatedWorker: event => {
        // A synchronous host stop receipt can use different wording. Keep the tool's recorded reason.
        h.bus.send('writer', 'pm', 'system.error', { instruction: 'Worker stop receipt', metadata: { cancelled: true } }, 'normal', event.handle);
        return true;
      },
    });
    const { handle } = await dispatch(h, team);
    const reason = 'The user asked to stop.';
    h.executions.set(`writer:${handle}`, { state: 'stop-unconfirmed' });
    h.stopTeammate.mockImplementation((_agent, why, provenance) => {
      h.bus.send('writer', 'pm', 'system.error', { instruction: why, metadata: { cancelled: true, cancellationProvenance: provenance } }, 'normal', handle);
      return true;
    });
    await team.run('cancel_task', { [scope]: scope === 'handle' ? handle : scope === 'agent' ? 'writer' : true, reason });
    const cancellation = recorded(h, handle);
    expect(cancellation).toMatchObject({ state: 'cancelled', cancellationReason: reason, cancellationProvenance: { kind: 'coordinator-tool', actorId: 'pm' } });
    const state = team.coordinatorCloseoutState();
    expect(state.coordinatorCancellations?.count).toBe(1);
    expect(hostAuthoredCloseout(state)).toMatch(/^UnodeAi: Content Strategist's assignment was cancelled by PM at .+: The user asked to stop\. No delegation result was recorded\.$/);
    expect(hostAuthoredCloseout(state)).not.toMatch(/process|nothing is running|retry/);
    expect(h.woke).not.toHaveBeenCalled();
    expect(cancellation.evidence).toBeUndefined();
    thread = 'another-thread';
    expect(team.coordinatorCloseoutState().coordinatorCancellations).toBeUndefined();
    expect(hostAuthoredCloseout(team.coordinatorCloseoutState())).toContain('No assignment close was recorded');
  });

  it('a result that arrives before the cancellation receipt wins without attribution', async () => {
    const h = harness();
    const team = h.tools({
      cancelDelegatedWorker: event => {
        h.bus.send('writer', 'pm', 'task.complete', { instruction: 'Review finished.' }, 'normal', event.handle);
        return true;
      },
    });
    const { handle } = await dispatch(h, team);
    await team.run('cancel_task', { handle, reason: 'No longer needed.' });
    expect(recorded(h, handle).state).toBe('settled');
    expect(recorded(h, handle).cancellationProvenance).toBeUndefined();
    expect(team.coordinatorCloseoutState().coordinatorCancellations).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('does not attribute an ordinary stop with identical reason or retrospectively relabel it', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatch(h, team);
    team.cancelPending('Coordinator cancelled the assignment.');
    await team.run('cancel_task', { handle });
    expect(recorded(h, handle).cancellationProvenance).toBeUndefined();
    expect(team.coordinatorCloseoutState().coordinatorCancellations).toBeUndefined();
  });

  it('records a wait timeout without ending the attempt, so a later cancellation is still recorded', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatchLegacy(h, team);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(recorded(h, handle)).toMatchObject({ state: 'active', evidence: { outcome: 'timed-out' } });
    expect(h.evidence.at(-1)).toMatchObject({ handle, outcome: 'timed-out', executionEnded: false });

    await team.run('cancel_task', { handle, reason: 'The user asked to stop.' });
    // The timeout fact stays; the cancellation is now on the record instead of being dropped by a settled row.
    expect(recorded(h, handle)).toMatchObject({ state: 'cancelled', evidence: { outcome: 'timed-out' } });
  });

  // §6: "soft wait timeout 只结束该次等待 ... 明确显示'仍在执行'或'执行状态未知'".
  it('says a timed-out wait ended only the wait and names what the host knows of the execution', async () => {
    const h = harness();
    const team = h.tools();
    let handle = '';
    h.bus.onType('task.assign', (message) => {
      handle = message.correlationId!;
      h.executions.set(`writer:${handle}`, { state: 'running' });
    });
    const waiting = team.run('assign_task', { agent: 'writer', instruction: 'Draft it.' });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    const out = await waiting;
    expect(out).toMatch(/timed out after 0s waiting for writer/);
    expect(out).toContain('ended only the wait');
    expect(out).toContain('still running');
    expect(out).not.toMatch(/\bcompleted?\b/i);
    // v0.9.102 (Codex's proposal the Owner forwarded): the PM's turn ends with a progress report, not with the request.
    expect(out).toContain('End this turn with a progress report to the user: what is delivered, what is still running and what blocks it.');
    expect(out).toContain('It is not the end of the request.');
    team.cancelPending('test cleanup');

    const blind = harness();
    const unseen = blind.tools({}, false);
    const waitingBlind = unseen.run('assign_task', { agent: 'writer', instruction: 'Draft it.' });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(await waitingBlind).toContain('execution state is unknown');
    unseen.cancelPending('test cleanup');
  });

  // §6: "旧 handle 不得借用当前 roster 的 running".
  it('never shows the teammate-wide running of a later turn as the old handle\'s state', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatchLegacy(h, team);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + LONG_AFTER_MS);
    // The old attempt is gone from the host, and the same agent now runs a new direct-user turn.
    h.executions.set(`writer:${handle}`, { state: 'not-running' });
    h.roster[1].status = 'running';

    const status = await team.run('inspect_task_status', { handles: [handle] });
    expect(status).toContain('wait state: timed-out-result-pending');
    expect(status).toContain('execution state: not running');
    expect(status).toContain('teammate activity: busy, not with this task');
    expect(status).not.toMatch(/worker state: running/);
    expect(status).not.toMatch(/execution state: running/);
  });

  it('projects native status only for the exact live active row, never another handle or terminal row', async () => {
    const h = harness();
    let active = '';
    let lifecycle: 'active' | 'settled' = 'active';
    const snapshot = { openParents: 1, kinds: ['Agent' as const], openedAt: new Date(Date.now() - 730000).toISOString(),
      lastChildAction: { label: 'mcp__spreadsheet__read_workbook', observedAt: new Date(Date.now() - 452000).toISOString() } };
    const activity = () => ({ startedHere: true, phase: 'native-subagent' as const, lastActivityAt: snapshot.lastChildAction.observedAt,
      nativeSubagent: { handle: active, agentId: 'writer', epoch: 1, snapshot } });
    const query = vi.fn(activity);
    const team = h.tools({
      liveAttemptActivity: query,
      inspectTaskStatus: (handles) => (handles ?? [active]).map(handle => ({
        handle, agentId: 'writer', lifecycle: handle === 'unknown' ? 'unknown' : lifecycle,
        // Simulate an accidentally supplied stale overlay: it must not be reused.
        nativeSubagent: snapshot,
      })),
    });
    active = (await dispatch(h, team)).handle;
    const current = await team.run('inspect_task_status', { handles: [active] });
    expect(query).toHaveBeenCalledWith(active, 'writer');
    expect(current).toContain('Claude subagent working (Agent) - open 12m 10s; last observed child action: read_workbook, 7m 32s ago.');
    const other = (await dispatch(h, team)).handle;
    expect(await team.run('inspect_task_status', { handles: [other] })).not.toContain('Claude subagent');
    expect(await team.run('inspect_task_status', { handles: ['unknown'] })).not.toContain('Claude subagent');
    lifecycle = 'settled';
    expect(await team.run('inspect_task_status', { handles: [active] })).not.toContain('Claude subagent');
    team.cancelPending('test cleanup');
  });

  // v0.9.103 slice 2: an attempt whose turn ended waiting for the coordinator's answer is live work, not a dead task.
  it('says an attempt waiting for the coordinator\'s answer is waiting, names its exchanges and the tool that answers them', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatch(h, team);
    h.executions.set(`writer:${handle}`, { state: 'waiting-for-answer', exchangeIds: ['exchange-1234abcd', 'exchange-5678ef90'] });
    const status = await team.run('inspect_task_status', { handles: [handle] });
    expect(status).toContain('execution state: waiting-for-answer (its turn ended waiting for your answer to exchange-1234abcd, '
      + 'exchange-5678ef90; answer with reply_to_task, do not redispatch it)');
    expect(status).not.toContain('not running');
    team.cancelPending('test cleanup');
  });

  // §6: "没有新终态事实不能把 unknown 渲染成 stopped".
  it('renders an execution the host cannot observe as unknown, never as running or stopped', async () => {
    const h = harness();
    const team = h.tools({}, false);
    const { handle } = await dispatch(h, team);
    h.roster[1].status = 'running';
    const live = await team.run('inspect_task_status', { handles: [handle] });
    expect(live).toContain('execution state: unknown');
    expect(live).toContain('teammate activity: running (agent-wide; this task cannot be told apart)');

    await team.run('cancel_task', { handle });
    const afterCancel = await team.run('inspect_task_status', { handles: [handle] });
    expect(afterCancel).toContain('execution state: unknown');
    expect(afterCancel).not.toContain('execution state: stopped');
  });

  // §6: "cancel(handle) 只停止这个 attempt；无匹配运行实例就如实说明，不杀同 agent 后来的 turn".
  it('cancels only the handle\'s own attempt and never stops a later turn of the same teammate', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatch(h, team);
    // The host finds no running or queued instance of this handle: the agent is in another turn.
    h.hostCancel.reach = false;
    h.executions.set(`writer:${handle}`, { state: 'not-running' });
    h.roster[1].status = 'running';

    const out = await team.run('cancel_task', { handle, reason: 'Stop the old draft.' });
    expect(h.cancelled).toEqual([{ handle, agentId: 'writer' }]);
    expect(h.stopTeammate).not.toHaveBeenCalled();
    expect(out).toContain('found no running or queued instance');
    expect(out).toContain('nothing was stopped');
    expect(out).not.toContain('stopped its teammate');
  });

  it('reports a reached cancellation as a stop under way, not as a confirmed stop', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatch(h, team);
    // The host's cancellation reaches the running turn; the stop of its process is still under way.
    h.executions.set(`writer:${handle}`, { state: 'stopping' });

    const out = await team.run('cancel_task', { handle });
    expect(h.stopTeammate).not.toHaveBeenCalled();
    expect(out).toContain(`Cancelled ${handle}`);
    expect(out).toContain('its stop is not confirmed yet');
    expect(out).not.toMatch(/turn is ended/);
  });

  // §6: "late window 结束不能丢执行所有权/停止能力". v0.9.102: there is no late window; long after the wait, it is still owned.
  it('keeps the ability to stop the attempt long after its wait timed out', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatchLegacy(h, team);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + LONG_AFTER_MS);
    const status = await team.run('inspect_task_status', { handles: [handle] });
    expect(status).toContain('wait state: timed-out-result-pending');
    expect(status).toContain('result state: pending');

    const out = await team.run('cancel_task', { handle, reason: 'User stop.' });
    expect(h.cancelled).toEqual([{ handle, agentId: 'writer' }]);
    expect(out).toContain(`Cancelled ${handle}`);
    expect(recorded(h, handle)).toMatchObject({ state: 'cancelled', evidence: { outcome: 'timed-out' } });
  });

  // §6: "late window 结束不能丢执行所有权" - the coordinator's own Stop (cancelPending) still reaches the attempt.
  it('keeps the attempt in the coordinator\'s Stop and cancel_task all long after its wait timed out', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatchLegacy(h, team);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + LONG_AFTER_MS);

    expect(team.cancelPending('The user pressed Stop.')).toBe(1);
    expect(h.cancelled).toEqual([{ handle, agentId: 'writer' }]);
    expect(recorded(h, handle)).toMatchObject({ state: 'cancelled', evidence: { outcome: 'timed-out' } });
  });

  // v0.9.102 (the Owner's field report, 2026-11-12): Contract Analyst finished about 21 minutes after its dispatch, after
  // the late window had closed. Its row turned red "Timed out" and the PM never got the result. A teammate's finished
  // work wakes the coordinator with its result, however late, and is classified like any other result.
  // v0.9.103 (G5): on the legacy tools, the one place a wait still times out. A slow dispatch_task, which keeps its grants
  // until it ends, is in 'a slow dispatch_task has no wait timer' below.
  it('delivers a reply that arrives long after the wait timed out, and wakes the coordinator with it', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatchLegacy(h, team);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(recorded(h, handle)).toMatchObject({ state: 'active', evidence: { outcome: 'timed-out' } });
    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS);
    expect(h.woke).not.toHaveBeenCalled();

    h.bus.send('writer', 'pm', 'task.complete', { instruction: 'The whole late article.' }, 'normal', handle);
    await vi.advanceTimersByTimeAsync(0);

    expect(h.woke).toHaveBeenCalledTimes(1);
    expect(h.woke).toHaveBeenCalledWith(expect.objectContaining({ handle, reason: 'delegation-result', text: expect.stringContaining('The whole late article.') }));
    const ended = h.evidence.at(-1)!;
    expect(ended).toMatchObject({ handle, executionEnded: true });
    expect(ended.outcome).not.toBe('timed-out');
    expect(recorded(h, handle).state).toBe('settled');
    expect(recorded(h, handle).evidence?.outcome).not.toBe('timed-out');
    expect(await team.run('inspect_task_status', { handles: [handle] })).toContain('wait state: timed-out-result-arrived');
    expect(await team.run('collect_ready_tasks', {})).toContain('The whole late article.');
    expect(await team.run('cancel_task', { handle })).toMatch(/already terminal/);
  });

  it('never lets a cancelled attempt\'s late reply complete it, wake the coordinator or replace a newer result', async () => {
    const h = harness();
    const team = h.tools();
    const first = await dispatch(h, team);
    await team.run('cancel_task', { handle: first.handle });
    const second = await dispatch(h, team);
    h.bus.send('writer', 'pm', 'task.complete', { instruction: 'Newer result.' }, 'normal', second.handle);
    await vi.advanceTimersByTimeAsync(0);
    h.woke.mockClear();

    h.bus.send('writer', 'pm', 'task.complete', { instruction: 'Late reply of the cancelled attempt.' }, 'normal', first.handle);
    await vi.advanceTimersByTimeAsync(0);

    expect(h.woke).not.toHaveBeenCalled();
    expect(recorded(h, first.handle).state).toBe('cancelled');
    const collected = await team.run('collect_ready_tasks', {});
    expect(collected).toContain('Newer result.');
    expect(collected).not.toContain('Late reply of the cancelled attempt.');
  });

  // §6: "仍运行的不得用 deferred 伪装为停止".
  // v0.9.103 (G5): a dispatch_task has no wait to time out; it is refused while the slow attempt runs, however long.
  it('refuses a disposition while a slow attempt is still running', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatch(h, team);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);

    const out = await team.run('record_task_disposition', { handle, disposition: 'deferred', reason: 'Decide later.' });
    expect(out).toMatch(/^Error: .*still running/);
    expect(recorded(h, handle).dispositions).toEqual([]);

    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS);
    expect(await team.run('record_task_disposition', { handle, disposition: 'deferred', reason: 'Decide later.' }))
      .toMatch(/^Error: .*still running/);
    expect(recorded(h, handle).dispositions).toEqual([]);
  });

  // §6: "host 重建后不因内存记录丢失就拒绝已持久确定的终态。修改处置不改变原始超时事实".
  it('lets rebuilt team tools record a decision on a persisted, ended timed-out attempt, keeping the timeout fact', async () => {
    const h = harness();
    const original = h.tools();
    const { handle } = await dispatchLegacy(h, original);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await original.run('cancel_task', { handle, reason: 'User stop.' });
    expect(recorded(h, handle).state).toBe('cancelled');

    // The coordinator's tools are rebuilt: nothing of the first instance's memory is available.
    const rebuilt = h.tools();
    h.executions.set(`writer:${handle}`, { state: 'stopped' });
    const out = await rebuilt.run('record_task_disposition', {
      handle, disposition: 'deferred', reason: 'Re-dispatched as a narrower task.',
    });
    expect(out).toContain(`Recorded deferred for ${handle}`);
    expect(recorded(h, handle)).toMatchObject({
      state: 'cancelled',
      evidence: { outcome: 'timed-out' },
      dispositions: [expect.objectContaining({ disposition: 'deferred', outcome: 'timed-out' })],
    });
    expect(await rebuilt.run('inspect_task_status', { handles: [handle] }))
      .toMatch(/state: timed-out[\s\S]*execution state: stopped[\s\S]*evidence: timed-out[\s\S]*disposition: deferred/);
  });

  it('after a rebuild, neither disposes nor calls terminal a persisted attempt the host still runs, and can stop it', async () => {
    const h = harness();
    const original = h.tools();
    const { handle } = await dispatch(h, original);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(recorded(h, handle).state).toBe('active');

    const rebuilt = h.tools();
    expect(await rebuilt.run('record_task_disposition', { handle, disposition: 'deferred', reason: 'Later.' }))
      .toMatch(/^Error: .*still running/);
    const out = await rebuilt.run('cancel_task', { handle, reason: 'User stop.' });
    expect(out).not.toMatch(/already terminal|Nothing is running/);
    expect(h.cancelled).toContainEqual({ handle, agentId: 'writer' });
    expect(recorded(h, handle).state).toBe('cancelled');
    expect(h.stopTeammate).not.toHaveBeenCalled();
    original.cancelPending('test cleanup');
  });

  it('keeps refusing a decision on a cancellation that never had a result, with the real reason', async () => {
    const h = harness();
    const original = h.tools();
    const { handle } = await dispatch(h, original);
    await original.run('cancel_task', { handle });
    const rebuilt = h.tools();
    expect(await rebuilt.run('record_task_disposition', { handle, disposition: 'deferred', reason: 'Later.' }))
      .toMatch(/^Error: .*cancelled before any result/);
  });

  // §6: "停止请求先使效果授权失效" - the field CLI's publish_task_artifact after Stop must be refused by the host.
  it('refuses a late artifact from a cancelled attempt, and from a slow one once it is stopped', async () => {
    const h = harness();
    const team = h.tools();
    const first = await dispatch(h, team);
    const firstAttempt = first.assignment.payload.taskAttempt!.attemptId;
    expect(h.resolver.isAttemptLive(firstAttempt, 'writer')).toBe(true);
    await team.run('cancel_task', { handle: first.handle });
    expect(await h.resolver.publishArtifact(firstAttempt, 'writer', 'The whole late article.'))
      .toEqual({ error: 'no live task attempt can publish this artifact' });

    const second = await dispatch(h, team);
    const secondAttempt = second.assignment.payload.taskAttempt!.attemptId;
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(h.resolver.isAttemptLive(secondAttempt, 'writer')).toBe(true);
    // v0.9.102: an attempt that still runs keeps its grants until it ends (the Owner's decision); v0.9.103 (G5): it has
    // no wait timer to end either.
    await vi.advanceTimersByTimeAsync(LONG_AFTER_MS);
    expect(h.resolver.isAttemptLive(secondAttempt, 'writer')).toBe(true);
    expect(team.cancelPending('The user pressed Stop.')).toBe(1);
    expect(await h.resolver.publishArtifact(secondAttempt, 'writer', 'The whole late article.'))
      .toEqual({ error: 'no live task attempt can publish this artifact' });
  });

  // v0.9.102 (Codex's audit of dc03880f, F2): a queued task can be refused at its final admission long after its dispatch.
  // v0.9.103 (G5): a task attempt has no wait to time out meanwhile; the refusal ends it, however late.
  it('ends an attempt refused at its final admission long after its dispatch, and hands the refusal to the coordinator', async () => {
    const h = harness();
    const team = h.tools();
    const { handle, assignment } = await dispatch(h, team);
    const attempt = assignment.payload.taskAttempt!.attemptId;
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS + LONG_AFTER_MS);
    h.bus.send('writer', 'pm', 'system.error', {
      instruction: 'Team policy refused this attempt.',
      metadata: { policyRefused: true, policyId: 'policy-1' },
    }, 'normal', handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.resolver.isAttemptLive(attempt, 'writer')).toBe(false);
    expect(h.woke).toHaveBeenCalledWith(expect.objectContaining({ handle, text: expect.stringContaining('policy-refused') }));
    // Nothing owns it any more: no live attempt is left to stop.
    expect(await team.run('cancel_task', { handle })).toMatch(/there is nothing running to stop/);
    expect(await team.run('inspect_task_status', { handles: [handle] })).not.toContain('timed-out');
  });

  it('settles an interruption that arrives after the wait timed out, instead of leaving the attempt owned forever', async () => {
    const h = harness();
    const team = h.tools();
    const { handle } = await dispatchLegacy(h, team);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(recorded(h, handle)).toMatchObject({ evidence: { outcome: 'timed-out' } });
    h.bus.send('writer', 'pm', 'system.error', {
      instruction: 'Worker session stopped before a terminal result was observed.',
      metadata: { interrupted: true, interruptionReason: 'worker-lost', detectedAt: '2026-10-19T04:30:00.000Z' },
    }, 'normal', handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(recorded(h, handle).state).toBe('interrupted');
    expect(await team.run('cancel_task', { handle })).toMatch(/already terminal/);
  });

  it('joins interrupted work to the admitted worker turn and leaves the other attempt alone', async () => {
    const h = harness();
    h.roster.push({ id: 'editor', role: 'custom', name: 'Editor', status: 'idle' });
    const assignments = new Map<string, Message>();
    const off = h.bus.onType('task.assign', assignment => {
      assignments.set(assignment.to, assignment);
      h.bus.send(assignment.to, 'pm', 'task.admitted', {
        metadata: { turnId: assignment.id, delegationAttemptId: assignment.payload.taskAttempt?.attemptId },
      }, 'normal', assignment.correlationId);
    });
    const team = h.tools({ waitForTaskAdmission: true });
    const { handle, assignment } = await dispatch(h, team);
    const second = await team.run('dispatch_task', { agent: 'editor', instruction: 'Edit the draft.', contract: taskContract() });
    const other = second.match(/Handle: ([0-9a-f-]+)/i)![1];
    off();
    const end = (turnId: string, from = 'writer', forHandle = handle, forAttempt = assignment, file = 'only-writer.md') => h.bus.send(from, 'pm', 'system.error', {
      instruction: 'Worker ended.',
      metadata: { interrupted: true, interruptionReason: 'worker-lost', turnId,
        delegationAttemptId: forAttempt.payload.taskAttempt?.attemptId,
        interruptedWork: { execution: 'observed-end', changedFiles: [file] } },
    }, 'normal', forHandle);
    end('wrong-turn');
    expect(recorded(h, handle).state).toBe('active');
    end(assignment.id, 'editor');
    expect(recorded(h, handle).state).toBe('active');
    const editor = assignments.get('editor')!;
    end(assignment.id, 'writer', handle, editor);
    expect(recorded(h, handle).state).toBe('active');
    end(assignment.id);
    expect(recorded(h, handle)).toMatchObject({ state: 'interrupted', interruption: {
      work: { execution: 'observed-end', changedFiles: ['only-writer.md'] },
    } });
    h.bus.send('writer', 'pm', 'task.complete', { instruction: 'Late reply' }, 'normal', handle);
    expect(recorded(h, handle).state).toBe('interrupted');
    expect(recorded(h, other).state).toBe('active');
    end(editor.id, 'editor', other, editor, 'only-editor.md');
    const writerStatus = await team.run('inspect_task_status', { handles: [handle] });
    const editorStatus = await team.run('inspect_task_status', { handles: [other] });
    expect(writerStatus).toContain('only-writer.md');
    expect(writerStatus).not.toContain('only-editor.md');
    expect(editorStatus).toContain('only-editor.md');
    expect(editorStatus).not.toContain('only-writer.md');
    expect(h.woke).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed end distinct from an observed end without a result', () => {
    const h = harness();
    const event = { coordinatorId: 'pm', agentId: 'writer', requestedAgent: 'writer', instruction: 'Draft',
      dispatchedAt: new Date().toISOString() };
    for (const execution of ['unconfirmed', 'observed-end'] as const) {
      h.ledger.recordDelegationDispatched({ ...event, handle: execution, attemptId: execution });
      h.ledger.recordDelegationInterrupted({ ...event, handle: execution, attemptId: execution,
        reason: 'worker-lost', lastObservedAt: event.dispatchedAt, detectedAt: event.dispatchedAt,
        work: { execution, changedFiles: [] } });
      const restored = new RunLedger(h.ledger.snapshot());
      const card = attemptCard({ attempt: restored.delegationAttempt('pm', execution), role: 'Writer', status: 'interrupted' });
      expect(card.title, 'terminal copy must distinguish observed and unconfirmed execution')
        .toBe(execution === 'unconfirmed' ? 'Stop not confirmed' : 'Task ended without a result.');
      expect(card.lines.join(' ')).toContain('No changes were recorded. The task may still have changed files.');
      expect(card.canRetry).toBeUndefined();
    }
  });
});

/** The coordinator's wait as production sets it: 5 minutes. */
const PRODUCTION_WAIT_MS = 5 * 60_000;
/** Far past it: the Owner's field task finished about 21 minutes after its dispatch. */
const SLOW_TASK_MS = 30 * 60_000;

/*
 * v0.9.103 (G5, the Owner's decision of 2026-11-12): a dispatch_task call is where the coordinator ends its turn, and the
 * task's result wakes it when it lands. There is no wait in between, so nothing can time out: a slow task is never
 * recorded or shown as timed out, and its progress report is asked for in the dispatch's own return. Only the legacy
 * assign_task keeps its timer, where it ends a real in-turn wait.
 */
describe('a slow dispatch_task has no wait timer (G5)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns at once with the progress-report instruction, and arms no wait timer', async () => {
    const h = harness();
    const team = h.tools({ timeoutMs: PRODUCTION_WAIT_MS });
    const timersBefore = vi.getTimerCount();
    const returned = await team.run('dispatch_task', { agent: 'writer', instruction: 'Draft the article.', contract: taskContract() });
    expect(returned).toMatch(/^Dispatched contract \S+ to writer\. Handle: [0-9a-f-]+\. /);
    expect(returned).toContain('End this turn with a progress report to the user: what is delivered, what is still running and what blocks it.');
    expect(returned).toContain('It is not the end of the request: UnodeAi opens a later PM turn when the result settles, however long it takes.');
    expect(vi.getTimerCount()).toBe(timersBefore);
    const handle = returned.match(/Handle: ([0-9a-f-]+)/)![1];
    expect(await team.run('inspect_task_status', { handles: [handle] })).toContain('result state: pending');
    team.cancelPending('test cleanup');
  });

  it('keeps fixed fallback as a real active attempt, then settles and wakes without a refusal', async () => {
    const h = harness();
    h.roster[1].capabilities = { read: true, write: false, shell: false, toolFamilies: ['read'], taskScope: 'fixed-session-only', backend: 'codex' };
    const team = h.tools();
    let assignment: Message | undefined;
    h.bus.onType('task.assign', m => { assignment = m; });
    const result = await team.runOutcome('dispatch_task', { agent: 'writer', instruction: 'Review.', contract: { ...taskContract(), required_capabilities: { version: 1, capabilities: ['read'] }, effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'docs', permission: 'read' }] } } } });
    expect(result).toMatchObject({ status: 'success', output: expect.stringContaining('requested task scope not enforced') });
    const handle = assignment!.correlationId!;
    expect(h.resolver.isAttemptLive(assignment!.payload.taskAttempt!.attemptId, 'writer')).toBe(true);
    expect(recorded(h, handle)).toMatchObject({ state: 'active', requestedScopeNotEnforced: true, scopeMode: 'fixed-session-permissions' });
    expect(recorded(h, handle).temporaryScope).toBeUndefined();
    h.bus.send('writer', 'pm', 'task.complete', { instruction: 'Reviewed.' }, 'normal', handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.woke).toHaveBeenCalledTimes(1);
    expect(recorded(h, handle).state).toBe('settled');
    expect(h.resolver.isAttemptLive(assignment!.payload.taskAttempt!.attemptId, 'writer')).toBe(false);
  });

  it('records no timeout however long it runs: it stays in progress with its grants, and Stop still reaches it', async () => {
    const h = harness();
    const team = h.tools({ timeoutMs: PRODUCTION_WAIT_MS });
    const { handle, assignment } = await dispatch(h, team);
    const attempt = assignment.payload.taskAttempt!.attemptId;

    await vi.advanceTimersByTimeAsync(SLOW_TASK_MS);
    expect(h.evidence).toEqual([]);
    expect(recorded(h, handle).state).toBe('active');
    expect(recorded(h, handle).evidence).toBeUndefined();
    expect(team.takeSettledOutcomes()).toEqual([]);
    expect(team.takeTimedOutBlockingDispatches()).toBe(0);
    const status = await team.run('inspect_task_status', { handles: [handle] });
    expect(status).not.toContain('timed-out');
    expect(status).toContain('result state: pending');
    expect(h.woke).not.toHaveBeenCalled();
    expect(h.resolver.isAttemptLive(attempt, 'writer')).toBe(true);

    expect(team.cancelPending('The user pressed Stop.')).toBe(1);
    expect(h.cancelled).toEqual([{ handle, agentId: 'writer' }]);
    expect(recorded(h, handle).state).toBe('cancelled');
    expect(recorded(h, handle).evidence?.outcome).not.toBe('timed-out');
    expect(h.resolver.isAttemptLive(attempt, 'writer')).toBe(false);
  });

  it('wakes the coordinator once with a result that lands long after, classified as a result and never as timed out', async () => {
    const h = harness();
    const team = h.tools({ timeoutMs: PRODUCTION_WAIT_MS });
    const { handle, assignment } = await dispatch(h, team);
    const attempt = assignment.payload.taskAttempt!.attemptId;
    await vi.advanceTimersByTimeAsync(SLOW_TASK_MS);

    h.bus.send('writer', 'pm', 'task.complete', { instruction: 'The whole slow article.' }, 'normal', handle);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.woke).toHaveBeenCalledTimes(1);
    expect(h.woke).toHaveBeenCalledWith(expect.objectContaining({
      handle, reason: 'delegation-result', text: expect.stringContaining('The whole slow article.'),
    }));
    expect(h.evidence).toHaveLength(1);
    expect(h.evidence[0]).toMatchObject({ handle, executionEnded: true });
    expect(h.evidence[0].outcome).not.toBe('timed-out');
    expect(recorded(h, handle).state).toBe('settled');
    expect(await team.run('inspect_task_status', { handles: [handle] })).not.toContain('timed-out');
    expect(h.resolver.isAttemptLive(attempt, 'writer')).toBe(false);
    await vi.advanceTimersByTimeAsync(PRODUCTION_WAIT_MS);
    expect(h.woke).toHaveBeenCalledTimes(1);
  });

  it('keeps the timer on assign_task, the one in-turn wait: it still ends at 5 minutes, as before', async () => {
    const h = harness();
    const team = h.tools({ timeoutMs: PRODUCTION_WAIT_MS });
    let ended = false;
    const waiting = team.run('assign_task', { agent: 'writer', instruction: 'Draft it.' });
    void waiting.then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(PRODUCTION_WAIT_MS - 1);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
    const out = await waiting;
    expect(out).toMatch(/^Error: timed out after 300s waiting for writer\. This ended only the wait/);
    expect(out).toContain('End this turn with a progress report to the user');
    expect(h.evidence.at(-1)).toMatchObject({ outcome: 'timed-out', executionEnded: false });
    expect(team.takeTimedOutBlockingDispatches()).toBe(1);
    team.cancelPending('test cleanup');
  });
});
