import { describe, expect, it, vi } from 'vitest';

import { MessageBus } from '../../bus/MessageBus';
import { OrchestrationProgressTracker } from '../orchestrationProgress';
import { RunLedger } from '../../observability/RunLedger';
import { compileTaskContract } from '../../backend/TaskContract';
import { requiredInputsLine, type DelegationEvidencePresentation } from '../../observability/DelegationEvidencePresentation';

describe('OrchestrationProgressTracker', () => {
  it('defers a review headline until correlated completion and republishes late facts under the same outcome', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker(id => id);
    bus.on('message.sent', message => tracker.recordMessage(message));
    const counts = { required: 3, read: 2, timeoutAt: '2026-12-20T12:00:00.000Z' };
    const first: DelegationEvidencePresentation = { counts, inputs: requiredInputsLine(counts), details: [],
      headline: { text: 'Review \u00b7 no findings \u00b7 Recheck results unavailable', hover: 'Review', tone: 'neutral' } };
    tracker.recordEvidencePresentation('review', first);
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Review' }, 'normal', 'review');
    tracker.recordEvidence('review', 'no-applicable-sensor');
    const item = () => tracker.snapshot()[0].items[0];
    expect(item().evidenceHeadline).toBeUndefined();
    expect(item().inputHeadline?.text).toBe('At timeout \u00b7 Required inputs read: 2 of 3');
    bus.send('other', 'pm', 'task.complete', { instruction: 'Wrong agent' }, 'normal', 'review');
    expect(item().status).toBe('working');
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Review finished' }, 'normal', 'review');
    expect(item().evidenceHeadline).toEqual(first.headline);
    const terminal = { required: 3, read: 3 };
    const late: DelegationEvidencePresentation = { ...first, counts: terminal, inputs: requiredInputsLine(terminal),
      headline: { ...first.headline!, text: 'Review \u00b7 no findings \u00b7 Recheck: 1 resolved' } };
    expect(tracker.recordEvidencePresentation('review', late)).toBe(true);
    expect(item().status).toBe('no-applicable-sensor');
    expect(item().inputHeadline).toEqual(late.inputs);
    expect(tracker.agentStates()[0].evidenceHeadline).toEqual(late.headline);
    bus.dispose();
  });

  it('keeps the same failed row when a different session closes first and progress arrives last', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker(id => id);
    bus.on('message.sent', message => tracker.recordMessage(message));
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Work on the fixture' }, 'normal', 'bound-attempt');
    bus.send('other', 'pm', 'task.complete', { instruction: 'Different session' }, 'normal', 'bound-attempt');
    bus.send('dev', 'pm', 'system.error', { instruction: 'Worker failed' }, 'normal', 'bound-attempt');
    bus.send('dev', 'pm', 'task.status', { instruction: 'Earlier progress' }, 'normal', 'bound-attempt');
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Repeated close' }, 'normal', 'bound-attempt');
    expect(tracker.snapshot()[0].items).toEqual([expect.objectContaining({
      id: 'bound-attempt', status: 'blocked', result: 'Worker failed',
    })]);
    bus.dispose();
  });
  it('tracks coordinator fan-out as done/total progress', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => ({ pm: 'PM', dev: 'Developer', qa: 'QA' }[id] ?? id));

    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    const dev = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build the fix' }, 'high', 'dev-task');
    const qa = bus.send('pm', 'qa', 'task.assign', { instruction: 'Test the fix' }, 'high', 'qa-task');

    let [summary] = tracker.snapshot();
    expect(summary.total).toBe(2);
    expect(summary.working).toBe(2);
    expect(summary.done).toBe(0);
    expect(summary.items.map((item) => item.agentName)).toEqual(['Developer', 'QA']);
    expect(summary.items.map((item) => ({ stepCount: item.stepCount, updatedAt: item.updatedAt }))).toEqual([
      { stepCount: 0, updatedAt: undefined },
      { stepCount: 0, updatedAt: undefined },
    ]);
    expect(tracker.agentStates().find((state) => state.agentId === 'dev')?.liveState).toBe('assigned');

    bus.send('dev', 'pm', 'task.complete', { instruction: 'done' }, 'normal', dev.correlationId);
    bus.send('qa', 'pm', 'system.error', { instruction: 'tests failed' }, 'normal', qa.correlationId);

    [summary] = tracker.snapshot();
    expect(summary.working).toBe(0);
    expect(summary.done).toBe(1);
    expect(summary.blocked).toBe(1);
    expect(summary.completedAt).toBeDefined();

    const states = tracker.agentStates();
    expect(states.find((state) => state.agentId === 'dev')?.status).toBe('done');
    expect(states.find((state) => state.agentId === 'qa')?.status).toBe('blocked');

    bus.dispose();
  });

  // v0.9.106 retest 3, T4: a teammate whose start was refused (no CLI program chosen) never took the task.
  it('shows a refused start as Did not start, in no task count, and never as Blocked; a later verdict does not change it', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => ({ pm: 'PM', reviewer: 'Codex Reviewer', dev: 'Dev' }[id] ?? id));
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));
    const review = bus.send('pm', 'reviewer', 'task.assign', { instruction: 'Review add.js' }, 'high', 'review-task');
    const fix = bus.send('pm', 'dev', 'task.assign', { instruction: 'Fix it' }, 'high', 'fix-task');
    bus.send('reviewer', 'pm', 'system.error', {
      instruction: 'No Codex CLI is selected, so nothing was started.', metadata: { isError: true, startRefused: true },
    }, 'normal', review.correlationId);
    tracker.recordEvidence(review.correlationId!, 'no-evidence');

    let [summary] = tracker.snapshot();
    expect(summary).toMatchObject({ total: 2, working: 1, done: 0, partial: 0, blocked: 0, notStarted: 1 });
    expect(summary.items.find((item) => item.agentId === 'reviewer')?.status).toBe('not-started');
    expect(tracker.agentStates().find((state) => state.agentId === 'reviewer')?.status).toBe('not-started');

    // An ordinary error is still Blocked, and is counted so.
    bus.send('dev', 'pm', 'system.error', { instruction: 'tests failed' }, 'normal', fix.correlationId);
    [summary] = tracker.snapshot();
    expect(summary).toMatchObject({ total: 2, working: 0, blocked: 1, notStarted: 1 });
    bus.dispose();
  });

  it('restores a dispatch that did not start after a reload, as a policy refusal is', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'dev-h', requestedAgent: 'dev', agentId: 'dev', instruction: 'Fix it.',
      originCorrelationId: 'turn-1',
    });
    ledger.recordRefusedDispatch({
      coordinatorId: 'pm', handle: 'not-started-h', requestedAgent: 'reviewer',
      reason: 'It did not start, so it never took this task. No Codex CLI is selected.',
      taskState: 'not-started', recordedAt: '2026-11-18T18:41:32.000Z', originCorrelationId: 'turn-1',
    });
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(new RunLedger(ledger.snapshot()).snapshot());
    const [summary] = tracker.snapshot();
    expect(summary).toMatchObject({ total: 2, working: 1, blocked: 0, notStarted: 1 });
    expect(summary.items.find((item) => item.id === 'not-started-h')).toMatchObject({ status: 'not-started' });
  });

  it('records partial as its own completion state and counter even when evidence is verified', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build it' }, 'high', 'partial-task');

    bus.send('dev', 'pm', 'task.partial', {
      instruction: 'Implemented the core.',
      metadata: { completionState: 'partial', unfinishedActivity: 'Run integration checks.' },
    }, 'normal', task.correlationId);
    tracker.recordEvidence(task.correlationId!, 'verified');
    tracker.recordDisposition(task.correlationId!, 'accepted', undefined, '2026-08-31T12:00:00.000Z');

    const [summary] = tracker.snapshot();
    expect(summary).toMatchObject({ working: 0, done: 0, partial: 1, blocked: 0 });
    expect(summary.items[0]).toMatchObject({
      completionState: 'partial', status: 'coordinator-accepted', evidenceOutcome: 'verified', coordinatorDisposition: 'accepted',
    });
    expect(tracker.agentStates()[0]).toMatchObject({ completionState: 'partial', status: 'coordinator-accepted' });
    bus.dispose();
  });

  it('shows a late rework reply until the PM accepts it after rework', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => ({ pm: 'PM', dev: 'Developer' }[id] ?? id));
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Implement the fix' }, 'high', 'rework-task');
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Initial result.' }, 'normal', task.correlationId);
    tracker.recordEvidence(task.correlationId!, 'verified');
    tracker.recordDisposition(task.correlationId!, 'needs-rework', 'Cover the empty state.', '2026-09-25T22:11:07.000Z');

    expect(tracker.snapshot()[0]).toMatchObject({ done: 1, working: 0, blocked: 0, verified: 1,
      items: [{ status: 'needs-rework', amendedFrom: 'verified', evidenceOutcome: 'verified' }] });
    expect(tracker.agentStates()[0].task).toBe('Coordinator asked for changes: Cover the empty state.');
    expect(tracker.recordReworkExecution('dev', 'unrelated', '2026-09-25T22:11:08.000Z')).toBe(false);
    expect(tracker.recordReworkExecution('dev', task.correlationId, '2026-09-25T22:11:09.000Z')).toBe(true);
    bus.send('dev', 'pm', 'task.status', { instruction: 'Editing the draft.' }, 'normal', task.correlationId);
    expect(tracker.snapshot()[0]).toMatchObject({ done: 0, working: 1, blocked: 0, verified: 1,
      items: [{ status: 'working', startedAt: '2026-09-25T22:11:09.000Z', evidenceOutcome: 'verified' }] });
    expect(tracker.agentStates()[0]).toMatchObject({ status: 'working', task: 'Editing the draft.' });
    expect(tracker.recordReworkExecution('dev', undefined, '2026-09-25T22:11:12.000Z')).toBe(true);
    tracker.recordEvidence(task.correlationId!, 'tool-activity-recorded');
    expect(tracker.snapshot()[0]).toMatchObject({ done: 1, working: 0, blocked: 0,
      items: [{ status: 'needs-rework', amendedFrom: 'verified', evidenceOutcome: 'tool-activity-recorded' }] });

    expect(tracker.recordLateReworkReply(task.correlationId!, '2026-09-25T22:11:13.000Z'))
      .toBe("UnodeAi: Developer replied to the PM's rework request. Ask the PM to review it.");
    expect(tracker.snapshot()[0].items[0]).toMatchObject({
      coordinatorDisposition: 'needs-rework', reworkReplyAt: '2026-09-25T22:11:13.000Z',
    });
    expect(tracker.agentStates()[0].task)
      .toBe("UnodeAi: Developer replied to the PM's rework request. Ask the PM to review it.");

    tracker.recordDisposition(task.correlationId!, 'accepted-after-rework', undefined, '2026-09-25T22:11:20.000Z');
    expect(tracker.snapshot()[0].items[0]).toMatchObject({ coordinatorDisposition: 'accepted-after-rework' });
    expect(tracker.snapshot()[0].items[0].reworkReplyAt).toBeUndefined();
    bus.dispose();
  });

  it('keeps a host safety stop distinct from an ordinary partial result', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Inspect everything' }, 'high', 'stopped-task');
    bus.send('dev', 'pm', 'task.partial', {
      instruction: 'Inspected the core files; integration checks remain.',
      metadata: { completionState: 'partial', stopped: true, stopReason: 'step-safety-limit' },
    }, 'normal', task.correlationId);

    expect(tracker.snapshot()[0].items[0]).toMatchObject({
      completionState: 'partial', stopped: true, stopReason: 'step-safety-limit',
    });
    expect(tracker.agentStates()[0]).toMatchObject({ stopped: true, stopReason: 'step-safety-limit' });
    bus.dispose();
  });

  it('ignores direct user assignments because they are not crew delegation', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    bus.send('user', 'dev', 'task.assign', { instruction: 'Do this' }, 'normal');

    expect(tracker.snapshot()).toEqual([]);
    bus.dispose();
  });

  it('records a delegated status as current activity without completing the task', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => ({ pm: 'PM', dev: 'Developer' }[id] ?? id));
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Implement the fix' }, 'high', 'dev-task');
    bus.send('dev', 'pm', 'task.status', {
      instruction: 'Provider request open: Implement the fix.', metadata: { phase: 'request-open' },
    }, 'low', task.correlationId);

    let [summary] = tracker.snapshot();
    expect(summary.working).toBe(1);
    expect(summary.done).toBe(0);
    expect(summary.items[0]).toMatchObject({
      status: 'working', activity: 'Provider request open: Implement the fix.', phase: 'request-open', stepCount: 1,
      waitingOn: 'model provider',
    });
    expect(tracker.agentStates().find((state) => state.agentId === 'dev')?.task).toBe('Provider request open: Implement the fix.');

    tracker.recordReworkExecution('dev', task.correlationId, '2026-09-25T22:11:09.000Z');
    bus.send('dev', 'pm', 'task.status', { instruction: 'Streaming response.' }, 'low', task.correlationId);
    [summary] = tracker.snapshot();
    expect(summary.items[0]).toMatchObject({
      status: 'working', activity: 'Streaming response.', stepCount: 1,
    });
    expect(summary.items[0].waitingOn).toBeUndefined();
    tracker.recordReworkExecution('dev', undefined, '2026-09-25T22:11:12.000Z');
    expect(tracker.snapshot()[0].items[0]).toMatchObject({ status: 'working', activity: 'Streaming response.' });
    bus.dispose();
  });

  it('records a host approval as a known wait and clears it when the decision closes', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Apply the fix' }, 'high', 'approval-task');

    bus.send('dev', 'pm', 'task.status', {
      instruction: 'Waiting on your approval.', metadata: { phase: 'host-wait' },
    }, 'low', task.correlationId);
    expect(tracker.snapshot()[0].items[0]).toMatchObject({
      phase: 'host-wait', waitingOn: 'your approval', status: 'working',
    });
    expect(tracker.agentStates()[0].liveState).toBe('waiting');

    bus.send('dev', 'pm', 'task.status', {
      instruction: 'Approval wait ended.', metadata: { phase: 'host-wait-ended' },
    }, 'low', task.correlationId);
    expect(tracker.snapshot()[0].items[0].waitingOn).toBeUndefined();
    bus.dispose();
  });

  it('counts cancellation as its own terminal receipt, never as done, blocked, or a coordinator decision', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build the fix' }, 'high', 'dev-task');
    // Both callbacks can race the cancellation bus receipt. Neither may rewrite its terminal state.
    tracker.recordEvidence(task.correlationId!, 'verified');
    tracker.recordDisposition(task.correlationId!, 'rejected', 'not a result', '2026-08-10T12:00:00.000Z');
    bus.send('dev', 'pm', 'system.error', {
      instruction: 'Stopped by user.', metadata: { cancelled: true },
    }, 'normal', task.correlationId);

    const [summary] = tracker.snapshot();
    expect(summary).toMatchObject({ total: 1, working: 0, done: 0, blocked: 0, cancelled: 1 });
    expect(summary.items[0]).toMatchObject({ status: 'cancelled' });
    expect(summary.items[0].coordinatorDisposition).toBeUndefined();
    expect(summary.items[0].evidenceOutcome).toBeUndefined();
    expect(tracker.agentStates().find((state) => state.agentId === 'dev')?.status).toBe('cancelled');
    bus.dispose();
  });

  it('shows an explicit temporary folder scope on the delegation card data', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    bus.send('pm', 'dev', 'task.assign', {
      instruction: 'Review the implementation.',
      taskScope: { folderAccess: [{ path: 'src', permission: 'read' }] },
    }, 'high', 'scoped-task');

    expect(tracker.snapshot()[0].items[0]).toMatchObject({
      scope: 'read-only src',
      scopeMode: 'per-turn-requested',
    });
    expect(tracker.recordTaskScopeApplied('scoped-task')).toBe(true);
    expect(tracker.snapshot()[0].items[0].scopeMode).toBe('per-turn-enforced');
    bus.dispose();
  });

  it('shows what the host admitted in place of what the coordinator asked for, whichever arrives first', () => {
    // Field, 4c06a304 S7c and S7d: Activity said read/write for a file allowed to be read, and named a link.
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    bus.send('pm', 'dev', 'task.assign', {
      instruction: 'Read it.',
      taskScope: { folderAccess: [{ path: 'source.txt', permission: 'readwrite' }] },
    }, 'high', 'after-card');
    expect(tracker.snapshot()[0].items[0].scope).toBe('read/write source.txt');
    expect(tracker.recordAdmittedScope('after-card', 'read-only C:\\outside\\source.txt')).toBe(true);
    expect(tracker.snapshot()[0].items[0].scope).toBe('read-only C:\\outside\\source.txt');

    expect(tracker.recordAdmittedScope('before-card', 'read/write C:\\outside\\task')).toBe(false);
    bus.send('pm', 'dev', 'task.assign', {
      instruction: 'Write it.',
      taskScope: { folderAccess: [{ path: 'link-out', permission: 'readwrite' }] },
    }, 'high', 'before-card');
    const before = tracker.snapshot().flatMap((summary) => summary.items).find((item) => item.id === 'before-card');
    expect(before?.scope).toBe('read/write C:\\outside\\task');
    bus.dispose();
  });

  it('projects confirmed fixed fallback without a temporary scope or applied receipt', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));
    tracker.recordAdmittedScope('fixed', 'read-only src');
    tracker.recordTaskScopeApplied('fixed');
    bus.send('pm', 'writer', 'task.assign', { instruction: 'Write.', requestedScopeNotEnforced: true }, 'high', 'fixed');
    expect(tracker.recordTaskScopeApplied('fixed')).toBe(false);
    expect(tracker.snapshot()[0].items[0]).toMatchObject({ requestedScopeNotEnforced: true, scope: undefined, scopeMode: 'fixed-session-permissions', status: 'working' });
    const ledger = new RunLedger();
    const contract = compileTaskContract({
      version: 1, objective: 'Read', expected_deliverable: 'Result',
      effects: { read_files: [], expected_file_effect: 'none', write_scope: { folder_access: [{ path: 'src', permission: 'read' }] } },
      inputs: [], constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required',
    }, 'pm').contract!;
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'fixed', requestedAgent: 'writer', agentId: 'writer',
      instruction: 'Read', contract, requestedScopeNotEnforced: true, scopeMode: 'fixed-session-permissions' });
    const restored = new OrchestrationProgressTracker(id => id);
    restored.hydrate(new RunLedger(ledger.snapshot()).snapshot());
    expect(restored.snapshot()[0].items[0]).toMatchObject({ requestedScopeNotEnforced: true, scopeMode: 'fixed-session-permissions' });
    expect(restored.snapshot()[0].items[0].scope).toBeUndefined();
    bus.dispose();
  });

  it('labels an unscoped delegation as fixed session permissions rather than isolation', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    bus.send('pm', 'writer', 'task.assign', { instruction: 'Write the paragraph.' }, 'high', 'unscoped-task');

    expect(tracker.snapshot()[0].items[0]).toMatchObject({
      scope: undefined,
      scopeMode: 'fixed-session-permissions',
    });
    bus.dispose();
  });

  it('replaces a raw Done with a framework evidence verdict on agent state', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build the fix' }, 'high', 'dev-task');
    // TeamTools can report before the task.complete bus listener sees completion.
    tracker.recordEvidence(task.correlationId!, 'replied-not-verified');
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Done' }, 'normal', task.correlationId);

    const [summary] = tracker.snapshot();
    expect(summary.items[0].status).toBe('replied-not-verified');
    expect(tracker.agentStates()[0].status).toBe('replied-not-verified');
    // Completion accounting must still be correct even though evidence arrived first: `working` decremented
    // and the item marked complete. Guards the evidence-before-completion ordering from sticking the busy card.
    expect(summary.working).toBe(0);
    expect(summary.items[0].completedAt).toBeDefined();
    bus.dispose();
  });

  it('keeps context-gap as an independent task state across the evidence-before-completion race', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Use the owner brief.' }, 'high', 'gap-task');
    tracker.recordEvidence(task.correlationId!, 'tool-activity-recorded');
    tracker.recordTaskState(task.correlationId!, {
      kind: 'context-gap', inputId: 'brief', reason: 'unreadable', purpose: 'Owner acceptance boundary',
      reportedAt: '2026-08-25T12:00:00.000Z',
    });
    bus.send('dev', 'pm', 'task.complete', { instruction: 'The input is unreadable.' }, 'normal', task.correlationId);

    const item = tracker.snapshot()[0].items[0];
    expect(item.status).toBe('tool-activity-recorded');
    expect(item.taskState).toMatchObject({ kind: 'context-gap', reason: 'unreadable', purpose: 'Owner acceptance boundary' });
    expect(tracker.agentStates()[0]).toMatchObject({
      status: 'tool-activity-recorded',
      task: expect.stringContaining('Context gap unreadable'),
    });
    bus.dispose();
  });

  it('visibly amends a displayed framework verdict when the coordinator later rejects it', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => ({ pm: 'PM', dev: 'Developer' }[id] ?? id));
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build the release evidence' }, 'high', 'dev-task');
    tracker.recordEvidence(task.correlationId!, 'verified');
    bus.send('dev', 'pm', 'task.complete', { instruction: 'Done' }, 'normal', task.correlationId);
    expect(tracker.snapshot()[0].items[0].status).toBe('verified');

    tracker.recordDisposition(task.correlationId!, 'rejected', 'The acceptance table is missing.', '2026-08-09T09:17:17.000Z');
    const [summary] = tracker.snapshot();
    expect(summary.items[0]).toMatchObject({
      status: 'coordinator-rejected',
      evidenceOutcome: 'verified',
      amendedFrom: 'verified',
      dispositionReason: 'The acceptance table is missing.',
    });
    expect(tracker.agentStates()[0]).toMatchObject({
      status: 'coordinator-rejected',
      task: 'Coordinator changed the result to Rejected. The acceptance table is missing.',
    });
    bus.dispose();
  });

  it('names an empty reply with its observed cause, live and after a reload, and a rejection keeps that cause (v0.9.90 §7.3)', () => {
    const emptyReply = {
      kind: 'empty-reply',
      attempts: [1, 2].map((attempt) => ({ attempt, gateway: 'openrouter', inputBasis: 'reported', inputTokens: 246_668, finishSignal: 'stop' })),
    };
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => ({ pm: 'PM', dev: 'Developer' }[id] ?? id));
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Write the file' }, 'high', 'empty-task');
    bus.send('dev', 'pm', 'task.complete', { instruction: '', metadata: { responseOutcome: emptyReply } }, 'normal', task.correlationId);
    tracker.recordEvidence(task.correlationId!, 'no-evidence');
    expect(tracker.snapshot()[0].items[0]).toMatchObject({
      status: 'no-evidence',
      emptyReply: 'the model returned an empty reply at about 246,668 input tokens',
    });
    expect(tracker.snapshot()[0].items[0].result).toMatch(/^The model returned an empty reply after 2 attempts\./);
    tracker.recordDisposition(task.correlationId!, 'rejected', 'Rework it.', '2026-09-29T09:00:00.000Z');
    expect(tracker.agentStates()[0].task).toBe('Rejected — the model returned an empty reply at about 246,668 input tokens. Coordinator: Rework it.');
    bus.dispose();

    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'empty-h', requestedAgent: 'dev', agentId: 'dev', instruction: 'Write the file' });
    ledger.recordDelegationEvidence({
      handle: 'empty-h', agentId: 'dev', outcome: 'no-evidence', evidence: {
        outcome: 'no-evidence', changedFiles: [], hadToolActions: false,
        verification: { ran: false, passed: false }, unrecordedWrites: false, responseOutcome: emptyReply as any,
      },
    });
    const restored = new OrchestrationProgressTracker((id) => id);
    restored.hydrate(new RunLedger(ledger.snapshot()).snapshot());
    expect(restored.snapshot().flatMap((summary) => summary.items).find((item) => item.id === 'empty-h'))
      .toMatchObject({ status: 'no-evidence', emptyReply: 'the model returned an empty reply at about 246,668 input tokens' });
  });

  it('hydrates terminal lifecycle from the Run Ledger so reload cannot show settled work as Working (T2m)', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'settled-h', requestedAgent: 'dev', agentId: 'dev', instruction: 'Done task.' });
    ledger.recordDelegationEvidence({
      handle: 'settled-h', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: {
        outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true,
        verification: { ran: false, passed: false }, unrecordedWrites: false,
      },
    });
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'cancelled-h', requestedAgent: 'qa', agentId: 'qa', instruction: 'Stopped task.' });
    ledger.recordDelegationCancelled({
      coordinatorId: 'pm', handle: 'cancelled-h', agentId: 'qa', reason: 'owner stopped it',
      cancelledAt: '2026-08-29T02:00:00.000Z',
    });
    ledger.recordRefusedDispatch({
      coordinatorId: 'pm', handle: 'policy-h', requestedAgent: 'reviewer',
      reason: 'Choose a reviewer with a different reported model id.',
      taskState: 'policy-refused', policyId: 'artifact-review-different-reported-model-v1',
      recordedAt: '2026-08-29T02:01:00.000Z',
    });

    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(new RunLedger(ledger.snapshot()).snapshot());

    const items = tracker.snapshot().flatMap((summary) => summary.items);
    expect(items.find((item) => item.id === 'settled-h')?.status).toBe('tool-activity-recorded');
    expect(items.find((item) => item.id === 'cancelled-h')?.status).toBe('cancelled');
    expect(items.find((item) => item.id === 'policy-h')).toMatchObject({
      status: 'policy-refused',
      result: 'Choose a reviewer with a different reported model id.',
    });
    expect(items.some((item) => item.status === 'working')).toBe(false);
  });

  // F7-20 (v0.9.88): one card per run, live and after a reload.
  it('keeps one card per run while two requests overlap, and a woken turn joins its run\'s card', () => {
    const bus = new MessageBus();
    let currentRun = 'origin-a';
    const tracker = new OrchestrationProgressTracker((id) => id, () => currentRun);
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));

    bus.send('pm', 'dev', 'task.assign', { instruction: 'Async job for request A' }, 'high', 'h-a1');
    currentRun = 'origin-b';
    // The previous run still has an async worker when the PM dispatches in its next turn.
    bus.send('pm', 'qa', 'task.assign', { instruction: 'Job for request B' }, 'high', 'h-b1');
    currentRun = 'origin-a';
    bus.send('pm', 'writer', 'task.assign', { instruction: 'Follow-up after the wake' }, 'high', 'h-a2');

    const cards = tracker.snapshot();
    expect(cards.map((card) => card.id)).toEqual(['delegation-run-origin-a', 'delegation-run-origin-b']);
    expect(cards[0].items.map((item) => item.id)).toEqual(['h-a1', 'h-a2']);
    expect(cards[1].items.map((item) => item.id)).toEqual(['h-b1']);
  });

  it('rebuilds the same run cards after a reload, marked restored, and names them once the roster loads', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-a1', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Async job for request A', originCorrelationId: 'origin-a', dispatchedAt: '2026-09-26T10:00:00.000Z',
    });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-b1', requestedAgent: 'qa', agentId: 'qa',
      instruction: 'Job for request B', originCorrelationId: 'origin-b', dispatchedAt: '2026-09-26T10:01:00.000Z',
    });
    const roster = new Map<string, string>();
    const tracker = new OrchestrationProgressTracker((id) => roster.get(id) ?? `Removed agent (${id.slice(0, 8)})`);
    tracker.hydrate(ledger.snapshot());

    let cards = tracker.snapshot();
    expect(cards.map((card) => [card.id, card.restored])).toEqual([
      ['delegation-run-origin-a', true],
      ['delegation-run-origin-b', true],
    ]);
    // Hydration runs before the roster: no bare ids, and the names arrive with the roster.
    expect(cards[0].items[0].agentName).toBe('Removed agent (dev)');
    roster.set('pm', 'Project Manager').set('dev', 'Developer').set('qa', 'QA');
    expect(tracker.refreshNames()).toBe(true);
    expect(tracker.refreshNames()).toBe(false);
    cards = tracker.snapshot();
    expect(cards.map((card) => [card.coordinatorName, card.items[0].agentName])).toEqual([
      ['Project Manager', 'Developer'],
      ['Project Manager', 'QA'],
    ]);
  });

  it('hydrates an interrupted task without a running timer and retains its replacement link', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'lost-handle', requestedAgent: 'dev', agentId: 'dev',
      instruction: 'Build it.', originCorrelationId: 'root-lost', dispatchedAt: '2026-09-11T13:00:00.000Z',
    });
    ledger.reconcileRestoredActiveDelegations('2026-09-11T13:05:00.000Z');
    ledger.recordDisposition({
      handle: 'lost-handle', agentId: 'dev', outcome: 'no-evidence', disposition: 'superseded',
      reason: 'A replacement was admitted.', replacementHandle: 'new-handle', recordedAt: '2026-09-11T13:06:00.000Z',
    });
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(ledger.snapshot());

    const [summary] = tracker.snapshot();
    // The interruption is kept in the card with its replacement link. It is history now: it is counted in no
    // total, and it is not what the agent is doing.
    expect(summary).toMatchObject({ total: 0, historical: 1, working: 0, blocked: 0, completedAt: '2026-09-11T13:05:00.000Z' });
    expect(summary.items[0]).toMatchObject({
      status: 'interrupted', historical: 'superseded',
      activity: 'Work interrupted', completedAt: '2026-09-11T13:05:00.000Z',
      coordinatorDisposition: 'superseded', replacementHandle: 'new-handle',
    });
    expect(summary.items[0].interruption).toEqual({
      reason: 'host-restarted',
      lastObservedAt: '2026-09-11T13:00:00.000Z',
      detectedAt: '2026-09-11T13:05:00.000Z',
    });
    expect(summary.items[0]).not.toHaveProperty('completionState');
    expect(tracker.agentStates()).toEqual([]);
  });

  it('settles a live Activity row from an interruption receipt instead of classifying a worker reply', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build it.' }, 'high', 'lost-live');
    bus.send('dev', 'pm', 'system.error', {
      instruction: 'Worker stopped.',
      metadata: {
        interrupted: true, interruptionReason: 'worker-lost',
        lastObservedAt: '2026-09-11T14:01:00.000Z', detectedAt: '2026-09-11T14:02:00.000Z',
      },
    }, 'normal', task.correlationId);

    const [summary] = tracker.snapshot();
    expect(summary).toMatchObject({ working: 0, blocked: 1, done: 0, completedAt: '2026-09-11T14:02:00.000Z' });
    expect(summary.items[0]).toMatchObject({
      status: 'interrupted', completionState: 'not-observed',
      updatedAt: '2026-09-11T14:01:00.000Z', completedAt: '2026-09-11T14:02:00.000Z',
    });
    bus.dispose();
  });
});

describe('v0.9.60 verification outcomes', () => {
  it('keeps no-applicable, not-run, and failed verification outcomes distinct on the team card state', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => { tracker.recordMessage(message); });
    const outcomes = ['no-applicable-sensor', 'replied-not-verified', 'verification-failed'] as const;
    for (const [index, outcome] of outcomes.entries()) {
      const id = `plan-${index}`;
      bus.send('pm', 'dev', 'task.assign', { instruction: `Task ${index}` }, 'high', id);
      tracker.recordEvidence(id, outcome);
      bus.send('dev', 'pm', 'task.complete', { instruction: 'Done' }, 'normal', id);
    }
    expect(tracker.snapshot().flatMap((summary) => summary.items.map((item) => item.status))).toEqual(outcomes);
  });
});

// Field test 2026-09-26: the ledger closed a stopped run as partial, but its card showed it only after a reload.
describe('OrchestrationProgressTracker run closeouts', () => {
  it('shows a run the ledger closes on its card at once, live or restored, and only once', () => {
    const host = { hostInstanceId: 'window-1', epoch: 'activation-1' };
    const ledger = new RunLedger([], { host });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-a', requestedAgent: 'dev', agentId: 'dev', instruction: 'Write long.txt.',
      originCorrelationId: 'origin-a', dispatchedAt: '2026-09-26T10:00:00.000Z',
    });
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id, () => 'origin-a');
    bus.on('message.sent', (msg) => tracker.recordMessage(msg));
    bus.send('pm', 'dev', 'task.assign', { instruction: 'Write long.txt.' }, 'high', 'h-a');
    const card = () => tracker.snapshot().find((summary) => summary.id === 'delegation-run-origin-a');
    expect(card()?.closeoutCompletionState).toBeUndefined();

    ledger.recordDelegationCancelled({ coordinatorId: 'pm', handle: 'h-a', agentId: 'dev', reason: 'Stopped by user.', cancelledAt: '2026-09-26T10:01:00.000Z' });
    expect(tracker.applyRunCloseouts(ledger.closedRunCloseouts())).toBe(false);
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'h-b', requestedAgent: 'dev', agentId: 'dev', instruction: 'Write long.txt again.',
      originCorrelationId: 'origin-b', dispatchedAt: '2026-09-26T10:02:00.000Z',
    });
    expect(tracker.applyRunCloseouts(ledger.closedRunCloseouts())).toBe(true);
    expect(card()?.closeoutCompletionState).toBe('partial');
    expect(tracker.applyRunCloseouts(ledger.closedRunCloseouts())).toBe(false);

    const restored = new OrchestrationProgressTracker((id) => id);
    const reopened = new RunLedger(ledger.snapshot());
    restored.hydrate(reopened.snapshot());
    expect(restored.snapshot().find((summary) => summary.id === 'delegation-run-origin-a')?.closeoutCompletionState).toBe('partial');
  });
});

describe('the delegation card counts the work as it stands', () => {
  const evidence = (extra: Record<string, unknown> = {}) => ({
    outcome: 'tool-activity-recorded' as const, completionState: 'complete' as const, changedFiles: [], hadToolActions: true,
    verification: { ran: false, passed: false }, unrecordedWrites: false, ...extra,
  });
  const counts = (summary: { total: number; done: number; partial: number; blocked: number; working: number; historical?: number; cancelled?: number }) => ({
    total: summary.total, done: summary.done, partial: summary.partial, blocked: summary.blocked,
    working: summary.working, historical: summary.historical ?? 0, cancelled: summary.cancelled ?? 0,
  });
  function live() {
    const bus = new MessageBus();
    // One run, so one card: without a run key a later assignment opens a card of its own.
    const tracker = new OrchestrationProgressTracker((id) => id, () => 'run-1');
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const assign = (agent: string, handle: string) => bus.send('pm', agent, 'task.assign', { instruction: `Do ${handle}.` }, 'high', handle);
    const reply = (agent: string, handle: string, type: 'task.complete' | 'task.partial' | 'system.error' = 'task.complete') =>
      bus.send(agent, 'pm', type, { instruction: 'reply' }, 'normal', handle);
    return { bus, tracker, assign, reply };
  }

  it.each([
    ['a complete result', 'task.complete'],
    ['a partial result', 'task.partial'],
    ['a failed attempt', 'system.error'],
  ] as const)('keeps a superseded attempt with %s in the card and counts only its replacement', (_name, type) => {
    const { bus, tracker, assign, reply } = live();
    assign('dev', 'old');
    reply('dev', 'old', type);
    assign('qa', 'new');
    reply('qa', 'new');
    expect(counts(tracker.snapshot()[0]).total).toBe(2);

    expect(tracker.recordDisposition('old', 'superseded', 'Replaced by a narrower task.', '2026-10-11T10:05:00.000Z', 'new')).toBe(true);

    const [summary] = tracker.snapshot();
    expect(counts(summary)).toEqual({ total: 1, done: 1, partial: 0, blocked: 0, working: 0, historical: 1, cancelled: 0 });
    expect(summary.items.map((item) => [item.id, item.historical])).toEqual([['old', 'superseded'], ['new', undefined]]);
    expect(summary.items[0]).toMatchObject({ coordinatorDisposition: 'superseded', replacementHandle: 'new' });
    bus.dispose();
  });

  it('counts an evidence verdict of standing work only', () => {
    const { bus, tracker, assign, reply } = live();
    assign('dev', 'old');
    reply('dev', 'old');
    tracker.recordEvidence('old', 'verification-failed');
    assign('qa', 'new');
    reply('qa', 'new');
    tracker.recordEvidence('new', 'verified');
    expect(tracker.snapshot()[0]).toMatchObject({ verificationFailed: 1, verified: 1 });

    tracker.recordDisposition('old', 'superseded', 'Replaced.', '2026-10-11T10:05:00.000Z', 'new');

    const [summary] = tracker.snapshot();
    expect(summary.verified).toBe(1);
    expect(summary).not.toHaveProperty('verificationFailed');
    // The verdict itself is not rewritten: it stays on the historical item.
    expect(summary.items[0]).toMatchObject({ evidenceOutcome: 'verification-failed', historical: 'superseded' });
    bus.dispose();
  });

  it('shows the same totals after a reload as it showed live', () => {
    const { bus, tracker, assign, reply } = live();
    assign('dev', 'old');
    reply('dev', 'old');
    assign('qa', 'new');
    reply('qa', 'new', 'task.partial');
    tracker.recordDisposition('old', 'superseded', 'Replaced.', '2026-10-11T10:05:00.000Z', 'new');
    const liveCounts = counts(tracker.snapshot()[0]);
    bus.dispose();

    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'old', requestedAgent: 'dev', agentId: 'dev', instruction: 'Do old.',
      originCorrelationId: 'root', dispatchedAt: '2026-10-11T10:00:00.000Z',
    });
    ledger.recordDelegationEvidence({ handle: 'old', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: evidence() });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'new', requestedAgent: 'qa', agentId: 'qa', instruction: 'Do new.',
      originCorrelationId: 'root', dispatchedAt: '2026-10-11T10:01:00.000Z',
    });
    ledger.recordDelegationEvidence({ handle: 'new', agentId: 'qa', outcome: 'tool-activity-recorded', evidence: evidence({ completionState: 'partial' }) });
    ledger.recordDisposition({
      handle: 'old', agentId: 'dev', outcome: 'tool-activity-recorded', disposition: 'superseded',
      reason: 'Replaced.', replacementHandle: 'new', recordedAt: '2026-10-11T10:05:00.000Z',
    });
    const restored = new OrchestrationProgressTracker((id) => id);
    restored.hydrate(new RunLedger(ledger.snapshot()).snapshot());

    expect(liveCounts).toEqual({ total: 1, done: 0, partial: 1, blocked: 0, working: 0, historical: 1, cancelled: 0 });
    expect(counts(restored.snapshot()[0])).toEqual(liveCounts);
    expect(restored.snapshot()[0].items.map((item) => [item.id, item.historical])).toEqual([['old', 'superseded'], ['new', undefined]]);
  });

  it('counts an abandoned interruption as blocked, live and after a reload: it has no replacement', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'lost', requestedAgent: 'dev', agentId: 'dev', instruction: 'Build it.',
      originCorrelationId: 'root', dispatchedAt: '2026-10-11T10:00:00.000Z',
    });
    ledger.reconcileRestoredActiveDelegations('2026-10-11T10:05:00.000Z');
    ledger.recordDisposition({
      handle: 'lost', agentId: 'dev', outcome: 'no-evidence', disposition: 'abandoned',
      reason: 'No longer needed.', recordedAt: '2026-10-11T10:06:00.000Z',
    });
    const restored = new OrchestrationProgressTracker((id) => id);
    restored.hydrate(ledger.snapshot());
    expect(counts(restored.snapshot()[0])).toEqual({ total: 1, done: 0, partial: 0, blocked: 1, working: 0, historical: 0, cancelled: 0 });
    expect(restored.snapshot()[0].items[0]).toMatchObject({ status: 'interrupted', coordinatorDisposition: 'abandoned' });
    expect(restored.snapshot()[0].items[0]).not.toHaveProperty('historical');
  });

  it('makes the earlier attempt of a host retry history from the retry link alone', () => {
    const { bus, tracker, assign, reply } = live();
    const item = (id: string) => tracker.snapshot()[0].items.find((candidate) => candidate.id === id)!;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-11T10:00:00.000Z'));
      assign('dev', 'first');
      reply('dev', 'first');
      vi.setSystemTime(new Date('2026-10-11T10:01:00.000Z'));
      assign('dev', 'second');
      expect(counts(tracker.snapshot()[0])).toMatchObject({ total: 2, done: 1, working: 1 });

      expect(tracker.recordRetryLink('second', 'first', 'firm-retry')).toBe(true);

      expect(counts(tracker.snapshot()[0])).toEqual({ total: 1, done: 0, partial: 0, blocked: 0, working: 1, historical: 1, cancelled: 0 });
      expect(item('first')).toMatchObject({ historical: 'retried' });
      expect(item('first')).not.toHaveProperty('coordinatorDisposition');
      reply('dev', 'second');
      expect(counts(tracker.snapshot()[0])).toEqual({ total: 1, done: 1, partial: 0, blocked: 0, working: 0, historical: 1, cancelled: 0 });
      expect(tracker.recordRetryLink('absent', 'first', 'firm-retry')).toBe(false);

      // A link between two tasks handed over at the same instant has no order the host recorded. It is not
      // used, and both stand.
      assign('qa', 'third');
      assign('qa', 'fourth');
      expect(tracker.recordRetryLink('fourth', 'third', 'firm-retry')).toBe(true);
      expect(item('third')).not.toHaveProperty('historical');
      expect(counts(tracker.snapshot()[0])).toMatchObject({ total: 3, working: 2, historical: 1 });
    } finally {
      vi.useRealTimers();
      bus.dispose();
    }
  });

  it('reads a stored retry link the same way after a reload, and leaves a rejected link alone', () => {
    const ledger = new RunLedger();
    const dispatch = (handle: string, at: string, link: Record<string, unknown> = {}) => ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev', instruction: `Do ${handle}.`,
      originCorrelationId: 'root', dispatchedAt: at, ...link,
    });
    dispatch('first', '2026-10-11T10:00:00.000Z');
    ledger.recordDelegationEvidence({ handle: 'first', agentId: 'dev', outcome: 'no-evidence', evidence: evidence({ outcome: 'no-evidence' }) });
    dispatch('second', '2026-10-11T10:01:00.000Z', { retryOfHandle: 'first', retryStage: 'firm-retry' });
    ledger.recordDelegationEvidence({ handle: 'second', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: evidence() });
    dispatch('alone', '2026-10-11T10:02:00.000Z', { retryOfHandle: 'nowhere', retryStage: 'firm-retry' });
    ledger.recordDelegationEvidence({ handle: 'alone', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: evidence() });

    const restored = new OrchestrationProgressTracker((id) => id);
    restored.hydrate(new RunLedger(ledger.snapshot()).snapshot());

    const [summary] = restored.snapshot();
    expect(summary.items.map((item) => [item.id, item.historical])).toEqual([['first', 'retried'], ['second', undefined], ['alone', undefined]]);
    expect(counts(summary)).toEqual({ total: 2, done: 2, partial: 0, blocked: 0, working: 0, historical: 1, cancelled: 0 });
  });

  it('counts an attempt as blocked when every file change it asked for was refused, and as partial when some were made', () => {
    const { bus, tracker, assign, reply } = live();
    assign('dev', 'refused');
    reply('dev', 'refused');
    assign('qa', 'half');
    reply('qa', 'half');
    assign('ops', 'reader');
    reply('ops', 'reader');
    expect(counts(tracker.snapshot()[0])).toMatchObject({ total: 3, done: 3, blocked: 0, partial: 0 });

    expect(tracker.recordEffects('refused', { refusedOutstanding: 2, succeeded: false })).toBe(true);
    expect(tracker.recordEffects('half', { refusedOutstanding: 1, succeeded: true })).toBe(true);
    expect(tracker.recordEffects('absent', { refusedOutstanding: 1, succeeded: false })).toBe(false);

    // The reader used no write authority and had nothing refused: it stays complete.
    expect(counts(tracker.snapshot()[0])).toEqual({ total: 3, done: 1, partial: 1, blocked: 1, working: 0, historical: 0, cancelled: 0 });
    bus.dispose();
  });

  it('reads the refused file changes of a stored record after a reload', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'refused', requestedAgent: 'dev', agentId: 'dev', instruction: 'Edit it.', originCorrelationId: 'root' });
    ledger.recordDelegationEvidence({ handle: 'refused', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: evidence({ refusedEffects: 2 }) });
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'half', requestedAgent: 'qa', agentId: 'qa', instruction: 'Edit both.', originCorrelationId: 'root' });
    ledger.recordDelegationEvidence({
      handle: 'half', agentId: 'qa', outcome: 'replied-not-verified', evidence: evidence({ refusedEffects: 1, changedFiles: ['src/a.ts'] }),
    });
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'forged', requestedAgent: 'ops', agentId: 'ops', instruction: 'Read it.', originCorrelationId: 'root' });
    ledger.recordDelegationEvidence({ handle: 'forged', agentId: 'ops', outcome: 'tool-activity-recorded', evidence: evidence({ refusedEffects: -3 }) as never });

    const restored = new OrchestrationProgressTracker((id) => id);
    restored.hydrate(new RunLedger(ledger.snapshot()).snapshot());

    expect(counts(restored.snapshot()[0])).toEqual({ total: 3, done: 1, partial: 1, blocked: 1, working: 0, historical: 0, cancelled: 0 });
    expect(restored.snapshot()[0].items.map((item) => item.effects)).toEqual([
      { refusedOutstanding: 2, succeeded: false }, { refusedOutstanding: 1, succeeded: true }, undefined,
    ]);
  });
});

describe('the Team row after a coordinator closed an interruption', () => {
  function interrupted(handle: string, agentId: string) {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle, requestedAgent: agentId, agentId, instruction: 'Build it.',
      originCorrelationId: 'root', dispatchedAt: '2026-09-19T10:00:00.000Z',
    });
    ledger.reconcileRestoredActiveDelegations('2026-09-19T10:05:00.000Z');
    return ledger;
  }

  it('keeps an unresolved interruption as the agent\'s state after a reload, however old it is', () => {
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(new RunLedger(interrupted('lost', 'dev').snapshot()).snapshot());

    expect(tracker.agentStates()).toEqual([expect.objectContaining({ agentId: 'dev', status: 'interrupted' })]);
    expect(tracker.snapshot()[0]).toMatchObject({ total: 1, blocked: 1 });
  });

  it.each([
    ['superseded', { replacementHandle: 'replacement' }],
    ['abandoned', {}],
  ] as const)('keeps a %s interruption in the card and no longer as the agent\'s state', (disposition, extra) => {
    const ledger = interrupted('lost', 'dev');
    ledger.recordDisposition({
      handle: 'lost', agentId: 'dev', outcome: 'no-evidence', disposition,
      reason: 'Closed by the coordinator.', recordedAt: '2026-09-19T10:06:00.000Z', ...extra,
    });
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(new RunLedger(ledger.snapshot()).snapshot());

    expect(tracker.agentStates().find((state) => state.agentId === 'dev')).toBeUndefined();
    const [item] = tracker.snapshot()[0].items;
    expect(item).toMatchObject({ status: 'interrupted', coordinatorDisposition: disposition });
    expect(item.interruption).toMatchObject({ reason: 'host-restarted' });
  });

  it('holds the first superseded decision of a stored record against an entry a legacy ledger appended', () => {
    const ledger = interrupted('lost', 'dev');
    ledger.recordDisposition({
      handle: 'lost', agentId: 'dev', outcome: 'no-evidence', disposition: 'superseded',
      reason: 'Replaced.', replacementHandle: 'replacement', recordedAt: '2026-09-19T10:06:00.000Z',
    });
    const records = new RunLedger(ledger.snapshot()).snapshot();
    // The ledger refuses a decision after a terminal one today. A record written before it did may hold one.
    records[0].delegations[0].dispositions.push({
      handle: 'lost', agentId: 'dev', outcome: 'no-evidence', disposition: 'deferred',
      reason: 'Appended later.', recordedAt: '2026-09-19T10:07:00.000Z',
    });
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(records);

    expect(tracker.snapshot()[0].items[0]).toMatchObject({ coordinatorDisposition: 'superseded', historical: 'superseded' });
    expect(tracker.snapshot()[0]).toMatchObject({ total: 0, blocked: 0, historical: 1 });
  });

  it('shows the work the agent did later instead of the closed interruption', () => {
    const ledger = interrupted('lost', 'dev');
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'replacement', requestedAgent: 'dev', agentId: 'dev', instruction: 'Build it again.',
      originCorrelationId: 'root', dispatchedAt: '2026-09-19T10:07:00.000Z',
      replacesHandle: 'lost', replacementReason: 'The first worker was lost.',
    });
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(new RunLedger(ledger.snapshot()).snapshot());

    expect(tracker.agentStates().find((state) => state.agentId === 'dev')).toMatchObject({ status: 'working' });
    expect(tracker.snapshot()[0]).toMatchObject({ total: 1, working: 1, blocked: 0, historical: 1 });
  });

  it('closes the row live when the decision arrives, without a reload', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const task = bus.send('pm', 'dev', 'task.assign', { instruction: 'Build it.' }, 'high', 'lost-live');
    bus.send('dev', 'pm', 'system.error', {
      instruction: 'Worker stopped.',
      metadata: { interrupted: true, interruptionReason: 'worker-lost', lastObservedAt: '2026-09-19T10:01:00.000Z', detectedAt: '2026-09-19T10:02:00.000Z' },
    }, 'normal', task.correlationId);
    expect(tracker.agentStates().find((state) => state.agentId === 'dev')).toMatchObject({ status: 'interrupted' });

    tracker.recordDisposition('lost-live', 'abandoned', 'No longer needed.', '2026-09-19T10:03:00.000Z');

    expect(tracker.agentStates().find((state) => state.agentId === 'dev')).toBeUndefined();
    expect(tracker.snapshot()[0]).toMatchObject({ total: 1, blocked: 1 });
    bus.dispose();
  });
});

// v0.9.104 (ROADMAP item 3, the Owner, 2026-11-15): the chat kept delegation cards for the newest 12 runs across
// coordinators, so a task still running lost its card once 12 newer runs existed. A running card is never capped.
describe('running delegation cards are never capped (v0.9.104 item 3)', () => {
  const runs = (count: number) => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    const long = bus.send('pm-0', 'dev', 'task.assign', { instruction: 'The long task' }, 'high', 'long-task');
    for (let i = 1; i <= count; i++) {
      const task = bus.send(`pm-${i}`, 'dev', 'task.assign', { instruction: `Task ${i}` }, 'high', `task-${i}`);
      bus.send('dev', `pm-${i}`, 'task.complete', { instruction: 'done' }, 'normal', task.correlationId);
    }
    return { bus, tracker, long };
  };

  it('keeps a run that is still working past 12 newer finished runs, and still caps the finished ones at 12', () => {
    const { bus, tracker, long } = runs(20);
    const shown = tracker.snapshot();
    expect(shown.map((summary) => summary.coordinatorId)).toEqual(['pm-0', ...Array.from({ length: 12 }, (_, i) => `pm-${i + 9}`)]);
    expect(shown[0]).toMatchObject({ working: 1 });
    // Once it finishes it is the oldest finished run, and it leaves the window like any other.
    bus.send('dev', 'pm-0', 'task.complete', { instruction: 'done at last' }, 'normal', long.correlationId);
    expect(tracker.snapshot().map((summary) => summary.coordinatorId)).toEqual(Array.from({ length: 12 }, (_, i) => `pm-${i + 9}`));
    bus.dispose();
  });

  it('a running run is never trimmed from memory either, and its card still follows its task to the end', () => {
    const { bus, tracker, long } = runs(40);
    expect(tracker.snapshot()[0]).toMatchObject({ coordinatorId: 'pm-0', working: 1 });
    bus.send('dev', 'pm-0', 'task.complete', { instruction: 'finished' }, 'normal', long.correlationId);
    // The finish reached its own summary: nothing shows the long task as still working.
    expect(tracker.agentStates().some((state) => state.status === 'working')).toBe(false);
    bus.dispose();
  });

  it('after a reload, a run whose task is still active is restored however many newer runs there are', () => {
    const ledger = new RunLedger();
    ledger.recordDelegationDispatched({ coordinatorId: 'pm-0', handle: 'long-h', requestedAgent: 'dev', agentId: 'dev', instruction: 'The long task' });
    for (let i = 1; i <= 20; i++) {
      ledger.recordDelegationDispatched({ coordinatorId: `pm-${i}`, handle: `h-${i}`, requestedAgent: 'dev', agentId: 'dev', instruction: `Task ${i}` });
      ledger.recordDelegationEvidence({
        handle: `h-${i}`, agentId: 'dev', outcome: 'tool-activity-recorded', evidence: {
          outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true, verification: { ran: false, passed: false }, unrecordedWrites: false,
        },
      });
    }
    const tracker = new OrchestrationProgressTracker((id) => id);
    tracker.hydrate(new RunLedger(ledger.snapshot()).snapshot());
    const shown = tracker.snapshot();
    expect(shown.flatMap((summary) => summary.items).find((item) => item.id === 'long-h')).toMatchObject({ status: 'working' });
    expect(shown.filter((summary) => summary.working === 0)).toHaveLength(12);
  });
});

// Codex's audit of 5c296230, F4: the retained count is of finished summaries; a new assignment is never trimmed.
describe('running summaries do not use up the finished window (v0.9.104 item 3, F4)', () => {
  it('a 17th run assigned while 16 runs still work gets its card', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    for (let i = 0; i < 17; i++) bus.send(`pm-${i}`, 'dev', 'task.assign', { instruction: `Task ${i}` }, 'high', `active-${i}`);
    const shown = tracker.snapshot();
    expect(shown).toHaveLength(17);
    expect(shown.every((summary) => summary.working === 1)).toBe(true);
    expect(shown.at(-1)?.coordinatorId).toBe('pm-16');
    bus.dispose();
  });

  it('with 5 runs still working and 20 finished, all 5 and the newest 12 finished are shown', () => {
    const bus = new MessageBus();
    const tracker = new OrchestrationProgressTracker((id) => id);
    bus.on('message.sent', (message) => tracker.recordMessage(message));
    for (let i = 0; i < 5; i++) bus.send(`active-pm-${i}`, 'dev', 'task.assign', { instruction: `Active ${i}` }, 'high', `active-${i}`);
    for (let i = 0; i < 20; i++) {
      const task = bus.send(`finished-${i}`, 'dev', 'task.assign', { instruction: `Finished ${i}` }, 'high', `finished-task-${i}`);
      bus.send('dev', `finished-${i}`, 'task.complete', { instruction: 'done' }, 'normal', task.correlationId);
    }
    const shown = tracker.snapshot().map((summary) => summary.coordinatorId);
    expect(shown).toEqual([...Array.from({ length: 5 }, (_, i) => `active-pm-${i}`), ...Array.from({ length: 12 }, (_, i) => `finished-${i + 8}`)]);
    bus.dispose();
  });
});
