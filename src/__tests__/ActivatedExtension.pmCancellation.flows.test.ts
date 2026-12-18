import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { ChatViewProvider } from '../views/ChatViewProvider';
import { WorkspaceTools } from '../backend/WorkspaceTools';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { RequestCloseoutStore } from '../observability/RequestCloseoutStore';
import { projectRequestSummary } from '../observability/RequestCloseout';
import { RunLedger, RUN_OWNER_LEASE_MS, type RunRecord } from '../observability/RunLedger';
import { jobOutcomeView, projectJobOutcome } from '../observability/JobOutcome';
import {
  chatScreen, context, fakeFetch, installActivatedExtension, lastToolResult, latestUser,
  pumpWhile, replies, requests, scripts, storedStateQuiet, workspace,
} from './support/activatedHarness';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 });

let screen: ReturnType<typeof chatScreen>;
let chat: ChatViewProvider;
installActivatedExtension(host, (ready) => { screen = ready.screen; chat = ready.chatProvider; });

it('keeps both provider-wait cancellations user-attributed through activation and reload', async () => {
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const storage = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined, state);
  const handles = new Map<string, string>();
  const inspections = new Map<string, string>();
  const signals: AbortSignal[] = [];
  const providerWait = new Promise<never>(() => {});
  scripts.set('dev-model', () => providerWait);
  vi.stubGlobal('fetch', (input: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.model === 'dev-model' && init?.signal) signals.push(init.signal);
    return fakeFetch(input, init);
  });
  scripts.set('pm-model', (request) => {
    const prompt = latestUser(request);
    const result = lastToolResult(request);
    if (prompt.startsWith('Inspect ')) {
      if (!result) return { calls: [{ name: 'inspect_task_status', args: { handles: [handles.get(prompt.slice(8))] } }] };
      inspections.set(prompt.slice(8), result);
      return { text: 'Inspection recorded.' };
    }
    if (result) {
      const handle = /Handle: ([\w-]+)/.exec(result)?.[1];
      expect(handle, result).toBeDefined();
      handles.set(prompt, handle!);
      return { text: `Dispatched ${prompt}.` };
    }
    return { calls: [{ name: 'dispatch_task', args: {
      agent: 'dev', instruction: prompt,
      contract: { version: 1, objective: prompt, expected_deliverable: 'A short answer.',
        effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], constraints: [], dependencies: [],
        required_capabilities: { version: 1, capabilities: [] }, execution_strategy: 'delegate-required' },
    } }] };
  });

  const readRuns = async () => await storage.loadRuns() as RunRecord[];
  const readSummaries = () => new RequestCloseoutStore(state, { retainedTurnIds: () => chat.retainedTurnIds('pm') }).list('pm');
  const assertRow = async (label: string, verified: boolean) => {
    const handle = handles.get(label);
    const runs = await readRuns();
    const run = runs.find(candidate => candidate.delegations.some(row => row.handle === handle));
    const delegation = run?.delegations.find(row => row.handle === handle);
    expect(delegation?.interruption, `${label}: durable worker-loss fallback`).toBeUndefined();
    expect(delegation).toMatchObject({ state: verified ? 'cancelled' : 'active',
      pmClosures: [expect.objectContaining({ by: 'user', state: verified ? 'confirmed' : 'unconfirmed',
        stop: verified ? 'stopped' : 'unconfirmed', followUpClosed: verified })] });
    const summary = readSummaries().find(record => record.observations.run?.runId === run?.id);
    expect(summary?.observations.run?.tasks.active, `${label}: request summary running count`).toBe(0);
    const view = projectRequestSummary(summary!, { usage: () => undefined });
    expect(view.state).not.toBe('in-progress');
    expect(JSON.stringify(view)).toContain(verified ? 'cancelled by the user' : 'Stop is unverified');
    if (verified) {
      const outcome = jobOutcomeView(projectJobOutcome(run!.id, run, () => undefined));
      expect(outcome.available).toBe(true);
      expect(outcome.sections.find(section => section.title === 'Work')?.rows)
        .toContainEqual({ label: 'Cancelled by the user', value: '1' });
      expect(outcome.actions.map(action => action.id), 'the closed Job outcome should not offer a rerun').not.toContain('continueUnfinished');
    }
  };

  const progress = vi.spyOn(chat, 'setDelegationProgress');
  const stoppedWorker = RunLedger.prototype.recordWorkerInterrupted;
  let liveLedger: RunLedger | undefined;
  const stopFallback = vi.spyOn(RunLedger.prototype, 'recordWorkerInterrupted').mockImplementation(function (this: RunLedger, ...args) {
    liveLedger = this;
    return stoppedWorker.apply(this, args);
  });
  await screen.select('pm');
  for (const [index, verified] of [true, false].entries()) {
    const label = verified ? 'Confirmed' : 'Unverified';
    const cleanup = WorkspaceTools.prototype.disposeBackground;
    const unverifiedCleanup = !verified ? vi.spyOn(WorkspaceTools.prototype, 'disposeBackground')
      .mockImplementationOnce(async function (this: WorkspaceTools) {
        const result = await cleanup.call(this);
        return { unconfirmed: [...result.unconfirmed, { id: 'fixture', command: 'fixture', detail: 'Synthetic unverified cleanup receipt' }] };
      }) : undefined;
    try {
      await screen.send(label);
      await pumpWhile(() => signals.length <= index || !replies('pm').includes(`Dispatched ${label}.`)
        || !screen.strip().some(line => line.startsWith('Running: Dev')), screen.pump);
      await pumpWhile(() => !readSummaries().some(record => record.observations.run?.handles.includes(handles.get(label)!)), screen.pump);
      expect(signals[index].aborted).toBe(false);
      const countBefore = requests.length;
      (screen.page().elements.get('input') as { value: string }).value = 'Keep this draft.';
      expect(await screen.pressOnStrip('Cancel')).toBe('Keep this draft.');
      await pumpWhile(() => !signals[index].aborted || screen.strip().some(line => line.startsWith('Running: Dev')), screen.pump);
      await storedStateQuiet();
      await screen.pump();
      await assertRow(label, verified);
      expect(stopFallback.mock.results.at(-1)?.value, 'the host stop fallback emitted no interruption').toEqual([]);
      expect(liveLedger?.recordDelegationInterrupted({ coordinatorId: 'pm', agentId: 'dev', handle: handles.get(label)!,
        reason: 'worker-lost', lastObservedAt: new Date().toISOString(), detectedAt: new Date().toISOString() }),
      'a later correlated worker-loss observation cannot reclassify the closure').toBe(false);
      const summaries = progress.mock.lastCall?.[0] ?? [];
      const summary = summaries.find(group => group.items.some(item => item.id === handles.get(label)));
      expect(summary).toMatchObject({ blocked: 0, cancelled: 1, working: 0 });
      expect(summary?.items.find(item => item.id === handles.get(label))?.result)
        .toContain(verified ? 'Cancelled by the user' : 'Stop is unverified');
      await pumpWhile(() => screen.strip().some(line => line.includes('Close follow-up')) === verified, screen.pump);
      expect(screen.strip().some(line => line.includes('Close follow-up'))).toBe(!verified);
      expect(chat.exportSelected()?.messages.filter(message => message.runtimeNotice).map(message => message.text).join('\n'))
        .toContain(verified ? 'cancelled by the user' : 'Stop is unverified');
      expect(requests).toHaveLength(countBefore);
    } finally {
      unverifiedCleanup?.mockRestore();
    }
  }
  expect(chat.exportSelected()?.messages.map(message => message.text).join('\n')).not.toMatch(/task was interrupted|run the task again/);

  // Re-enter activation with the same workspace state and a fresh extension module, as a new host does.
  const extension = await import('../extension');
  stopFallback.mockRestore();
  await extension.deactivate();
  for (const sub of context.subscriptions.splice(0)) sub.dispose();
  const unverified = (await readRuns()).flatMap(run => run.delegations).find(row => row.handle === handles.get('Unverified'));
  expect(unverified?.owner?.heartbeatAt).toEqual(expect.any(String));
  const heartbeat = Date.parse(unverified!.owner!.heartbeatAt);
  vi.resetModules();
  const reloadedChatType = (await import('../views/ChatViewProvider')).ChatViewProvider;
  const restoredProgress = vi.spyOn(reloadedChatType.prototype, 'setDelegationProgress');
  const restoredLedgerType = (await import('../observability/RunLedger')).RunLedger;
  const reconcile = vi.spyOn(restoredLedgerType.prototype, 'reconcileRestoredActiveDelegations');
  const reloaded = await import('../extension');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(heartbeat + RUN_OWNER_LEASE_MS - 1);
  try {
    await reloaded.activate(context as never);
    expect(reconcile.mock.results[0]?.value, 'activation did not convert an unverified stop into worker loss').toEqual([]);
    chat = host.views.get('unode.chat') as ChatViewProvider;
    screen = chatScreen(chat);
    await screen.select('pm');
    await pumpWhile(() => !screen.strip().some(line => line.includes('Stop is unverified')), screen.pump);
    expect(screen.strip().some(line => line.includes('Close follow-up'))).toBe(false);
    vi.setSystemTime(heartbeat + RUN_OWNER_LEASE_MS);
    chat.refresh();
    await pumpWhile(() => !screen.strip().some(line => line.includes('Close follow-up')), screen.pump, { detail: () => JSON.stringify(screen.strip()) });
    expect(screen.strip()).not.toContainEqual(expect.stringMatching(/^Running:/));
    const restored = restoredProgress.mock.lastCall?.[0] ?? [];
    for (const [index, label] of ['Confirmed', 'Unverified'].entries()) {
      await assertRow(label, index === 0);
      const card = restored.find(group => group.items.some(item => item.id === handles.get(label)));
      expect(card).toMatchObject({ blocked: 0, cancelled: 1, working: 0 });
      expect(card?.items.find(item => item.id === handles.get(label))?.result)
        .toContain(index === 0 ? 'Cancelled by the user' : 'Stop is unverified');
    }
    const notices = chat.exportSelected()?.messages.filter(message => message.runtimeNotice).map(message => message.text) ?? [];
    expect(notices.filter(text => text.includes('cancelled by the user'))).toHaveLength(2);
    expect(notices.join('\n')).not.toMatch(/task was interrupted|run the task again/);
    await screen.send('Inspect Confirmed');
    await pumpWhile(() => !inspections.has('Confirmed'), screen.pump);
    await pumpWhile(() => !chat.exportSelected()?.messages.some(message => message.text === 'Inspection recorded.'), screen.pump);
    await screen.send('Inspect Unverified');
    await pumpWhile(() => !inspections.has('Unverified'), screen.pump);
    expect(inspections.get('Confirmed')).toContain('state: cancelled by the user');
    expect(inspections.get('Unverified')).toContain('Stop is unverified');
    for (const output of inspections.values()) expect(output).not.toMatch(/worker-lost|state: interrupted|dispatch a replacement|record it abandoned/);
    (screen.page().elements.get('input') as { value: string }).value = 'Keep this draft.';
    expect(await screen.pressOnStrip('Close follow-up')).toBe('Keep this draft.');
    await pumpWhile(() => !screen.strip().some(line => line.includes('The PM will no longer continue or report on this task.')), screen.pump);
    expect(screen.strip().some(line => line.includes('Close follow-up'))).toBe(false);
    await storedStateQuiet();
    const afterFollowUp = (await readRuns()).flatMap(run => run.delegations).find(row => row.handle === handles.get('Unverified'));
    expect(afterFollowUp?.pmClosures?.at(-1)).toMatchObject({ state: 'confirmed', followUpClosed: true, stop: 'unconfirmed' });
  } finally {
    vi.useRealTimers();
    reconcile.mockRestore();
    restoredProgress.mockRestore();
    await reloaded.deactivate();
  }
});

