import { projectedRows } from '../views/__tests__/support/transcriptFixture';
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * v0.9.106 (F-1, the Owner's 2026-11-14 decision): a check of the PM's that commands Off blocked tells the person once,
 * in the request: the run_checks card says that the check did not run, why, and the steps to the setting; its full
 * refusal is the card's detail. No toast repeats it, Off stays Off, and nothing offers to run it anyway. A later,
 * independent block still reports: the PM's next check in its own request, and another agent's own command.
 * Production entry: activate() with only the VS Code API and the model's HTTP endpoint stood in (see
 * ActivatedExtension.flows.test.ts). This file has its own activate(), so the window's one-time notice is still owed.
 */
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());

vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { scripts, lastToolResult, replies, installActivatedExtension, pumpWhile, workspace, context, fakeFetch, type chatScreen } from './support/activatedHarness';
import { ModelPricing } from '../models/ModelPricing';
import { ResultCardProjection } from '../observability/ResultCardProjection';
import { ensureAdminPolicyRead } from '../settings/AuthoritySettings';
import { recordPanels } from './support/setupGuidePage';
import { TeamViewProvider } from '../views/TeamViewProvider';
import type { ChatAgent } from '../views/ChatViewProvider';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// The window's setting changes reach activation through onDidChangeConfiguration, as an edit in Settings does.
type ConfigurationChange = { affectsConfiguration(section: string): boolean };
const configurationListeners: Array<(event: ConfigurationChange) => void> = [];
host.overrides['vscode.workspace.onDidChangeConfiguration'] = (listener: (event: ConfigurationChange) => void) => {
  configurationListeners.push(listener);
  return { dispose() {} };
};
const focusListeners: Array<(state: { focused: boolean }) => void> = [];
host.overrides['vscode.window.onDidChangeWindowState'] = (listener: (state: { focused: boolean }) => void) => {
  focusListeners.push(listener);
  return { dispose() {} };
};
type FileListener = (uri: { fsPath: string }) => void;
const plainFileEvents = { create: [] as FileListener[], change: [] as FileListener[] };
host.overrides['vscode.workspace.createFileSystemWatcher'] = (pattern: string) => {
  const subscribe = (listeners: FileListener[]) => (listener: FileListener) => {
    // The named configuration and docs globs don't match the plain root-level .txt fixture.
    if (pattern === '**/*') listeners.push(listener);
    return { dispose() {} };
  };
  return { onDidCreate: subscribe(plainFileEvents.create), onDidChange: subscribe(plainFileEvents.change),
    onDidDelete: () => ({ dispose() {} }), dispose() {} };
};
// Every command the extension runs, by name: opening Settings or enabling commands would show here.
const executed: string[] = [];
host.overrides['vscode.commands.executeCommand'] = async (name: string) => { executed.push(name); return undefined; };

const panels = recordPanels(host);
let startupSpendRefreshes = 0;
const realTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const pendingCardSyncs = new Map<Parameters<typeof clearTimeout>[0], () => void>();
const realNow = Date.now;
let pickerReference: MockInstance<ModelPricing['setReference']>;
beforeAll(() => {
  const offset = Date.parse('2026-12-20T00:00:00Z') - realNow();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
  pickerReference = vi.spyOn(ModelPricing.prototype, 'setReference');
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 150) {
      const run = () => {
        pendingCardSyncs.delete(timer);
        callback(...args);
      };
      const timer = realTimeout(run, ms);
      pendingCardSyncs.set(timer, run);
      return timer;
    }
    if (ms !== 300) return realTimeout(callback, ms, ...args);
    return realTimeout(() => { callback(...args); startupSpendRefreshes++; }, ms + 60);
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(timer => {
    pendingCardSyncs.delete(timer);
    realClearTimeout(timer);
  });
});
afterAll(() => { vi.restoreAllMocks(); });

let screen: ReturnType<typeof chatScreen>;
let chatProvider: any;
installActivatedExtension(host, (ready) => { chatProvider = ready.chatProvider; screen = ready.screen; });

async function setUserSetting(key: string, value: unknown): Promise<void> {
  const vscode = (await import('vscode')) as any;
  await vscode.workspace.getConfiguration('unode').update(key, value, 1);
  const name = `unode.${key}`;
  for (const listener of configurationListeners) {
    listener({ affectsConfiguration: (section) => section === name || name.startsWith(`${section}.`) });
  }
}

async function userSetting(key: string): Promise<unknown> {
  const vscode = (await import('vscode')) as any;
  return vscode.workspace.getConfiguration('unode').get(key);
}

const REASON = 'Commands are disabled, so UnodeAi did not run';
const BLOCK_TOAST = /Command blocked/;
const ranMarker = path.join(workspace, 'checks-ran.txt');
type ChatItem = Record<string, any>;
const items = (): ChatItem[] => projectedRows(chatProvider) as ChatItem[];
const said = (item: ChatItem): string => [item.text, item.summary, item.detail].filter((part) => typeof part === 'string').join('\n');
const checkCards = () => items().filter((item) => item.kind === 'tool' && item.name === 'run_checks');
const lastCheckRow = (): string | undefined => {
  const summaries = items().filter((item) => item.kind === 'requestSummary');
  const rows = summaries.at(-1)?.view?.sections?.flatMap((section: { rows: Array<{ label: string; value: string }> }) => section.rows) ?? [];
  return rows.find((row: { label: string }) => row.label === 'Last completion check')?.value;
};

it('ignores plain file creates and edits and schedules card sync only for a changed resolution on focus', () => {
  // Activation can leave a queued refresh. Run it before measuring whether focus starts a new one.
  for (const [timer, run] of [...pendingCardSyncs]) {
    clearTimeout(timer);
    run();
  }
  const refreshPaths = vi.spyOn(ResultCardProjection.prototype, 'refreshPaths')
    .mockReturnValueOnce(false).mockReturnValueOnce(true);
  const jobView = vi.spyOn(ResultCardProjection.prototype, 'jobView');
  const timers = vi.mocked(setTimeout);
  const cardSyncs = () => timers.mock.calls.filter(([, delay]) => delay === 150).length;
  const before = cardSyncs();
  try {
    const fsPath = path.join(workspace, 'focus-card.txt');
    for (const [event, content] of [['create', 'first'], ['change', 'edited']] as const) {
      fs.writeFileSync(fsPath, content);
      for (const listener of plainFileEvents[event]) listener({ fsPath });
      expect(plainFileEvents[event]).toHaveLength(0);
    }
    expect(jobView).not.toHaveBeenCalled();
    expect(refreshPaths).not.toHaveBeenCalled();
    expect(cardSyncs()).toBe(before);

    for (const listener of focusListeners) listener({ focused: false });
    expect(refreshPaths).not.toHaveBeenCalled();
    for (const listener of focusListeners) listener({ focused: true });
    expect(refreshPaths).toHaveBeenCalledTimes(1);
    expect(cardSyncs()).toBe(before);
    for (const listener of focusListeners) listener({ focused: true });
    expect(refreshPaths).toHaveBeenCalledTimes(2);
    expect(cardSyncs()).toBe(before + 1);
  } finally {
    refreshPaths.mockRestore();
    jobView.mockRestore();
  }
});

describe('v0.9.106 F-1: a check of the PM\'s that commands Off blocked is told once, in its request', () => {
  it('the PM\'s run_checks under Off: one card with the reason and the steps, no toast, Off unchanged, nothing ran', async () => {
    await ensureAdminPolicyRead();
    const member = () => (chatProvider.deps.listAgents() as ChatAgent[]).find(row => row.id === 'pm')!;
    const before = member().effectivePolicy!;
    expect(before).toBeDefined();
    expect(member().effectivePolicy).toBe(before);
    await setUserSetting('writeApproval', 'ask');
    expect(member().effectivePolicy?.write.value).toContain('asks before file edits');
    expect(member().effectivePolicy).not.toBe(before);
    await setUserSetting('writeApproval', undefined);
    // The project's own check, found by detection (no check is configured): it would leave a marker if it ran.
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'f1', private: true,
      scripts: { test: 'node -e "require(\'fs\').writeFileSync(\'checks-ran.txt\', \'ran\')"' } }));
    await setUserSetting('commandApproval', 'none');
    expect(member().effectivePolicy?.runCommands.value).toBe('UnodeAi commands: Off.');
    let toolText = '';
    scripts.set('pm-model', (request) => {
      const tool = lastToolResult(request);
      if (tool) { toolText = tool; return { text: 'The checks could not run.' }; }
      return { calls: [{ name: 'run_checks', args: {} }] };
    });
    await screen.select('pm');
    host.warnings.length = 0; executed.length = 0;
    await screen.send('Please run the checks.');
    await pumpWhile(() => !replies('pm').includes('The checks could not run.') || lastCheckRow() === undefined, screen.pump,
      { detail: () => JSON.stringify({ replies: replies('pm'), warnings: host.warnings, toolText }) });

    // The check did not run, and the model was told so.
    expect(fs.existsSync(ranMarker)).toBe(false);
    expect(toolText).toMatch(/^Completion checks not run \(policy-blocked\): Commands are disabled/);
    // One record in the request: the run_checks card, refused, with the reason in its summary and the full refusal,
    // with the steps to the setting, as its detail. No other chat item repeats the reason.
    const cards = checkCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ phase: 'result', ok: false });
    expect(cards[0].summary).toContain(REASON);
    expect(cards[0].detail).toContain('1. Run UnodeAi: Open Settings from the Command Palette.');
    expect(cards[0].detail).toContain('2. Open Team > Permissions > Commands.');
    expect(cards[0].detail).toContain('3. In User settings, choose all or ask.');
    expect(items().filter((item) => said(item).includes(REASON)), JSON.stringify(items().map(said))).toEqual([cards[0]]);
    // The fact that the check did not run stays in the request's summary.
    expect(lastCheckRow()).toBe('not run — blocked by current permissions');
    // No toast: neither "Command blocked by unode.commandApproval" with Open Settings nor the one-time notice with
    // Enable Commands. Nothing opened Settings or enabled commands, and Off is still Off.
    expect(host.warnings.filter((text) => BLOCK_TOAST.test(text)), JSON.stringify(host.warnings)).toEqual([]);
    expect(executed.filter((name) => name === 'unode.enableCommands' || name === 'workbench.action.openSettings')).toEqual([]);
    expect(await userSetting('commandApproval')).toBe('none');
  });

  it('a later, independent block still reports: the PM\'s next check in its own request, and Dev\'s own command', async () => {
    // The PM's next request runs its check again: it has its own card, with the reason, in its own request.
    scripts.set('pm-model', (request) => (lastToolResult(request) ? { text: 'Still not run.' }
      : { calls: [{ name: 'run_checks', args: {} }] }));
    await screen.select('pm');
    host.warnings.length = 0;
    await screen.send('Try the checks again.');
    await pumpWhile(() => !replies('pm').includes('Still not run.'), screen.pump);
    expect(checkCards()).toHaveLength(2);
    expect(checkCards()[1].summary).toContain(REASON);
    expect(host.warnings.filter((text) => BLOCK_TOAST.test(text))).toEqual([]);

    // Another agent's own command under Off is a different block, and its chat still says what did not run. (On this
    // route the refusal comes before the command policy, so it never showed the one-time notice; that the PM's checks
    // leave the notice owed is proved in CommandPolicy.test.ts and AgentCommandPolicy.test.ts.)
    const command = 'node -e "require(\'fs\').writeFileSync(\'dev-ran.txt\', \'ran\')"';
    scripts.set('dev-model', (request) => (lastToolResult(request) ? { text: 'The command was not run.' }
      : { calls: [{ name: 'run_command', args: { command } }] }));
    await screen.select('dev');
    await screen.send('Run the command.');
    await pumpWhile(() => !replies('dev').includes('The command was not run.'), screen.pump,
      { detail: () => JSON.stringify({ replies: replies('dev'), warnings: host.warnings }) });
    expect(fs.existsSync(path.join(workspace, 'dev-ran.txt'))).toBe(false);
    expect(replies('dev').some((text) => text.startsWith(REASON)), JSON.stringify(replies('dev'))).toBe(true);
    expect(await userSetting('commandApproval')).toBe('none');
  });
});

it('opens with restored agents and labels stale reference prices without a startup notice', async () => {
  const team = String((host.views.get(TeamViewProvider.viewType) as any)._getHtml({ cspSource: 'test:', asWebviewUri: (u: unknown) => u }));
  expect(team).toContain('<summary>Status key</summary>');
  // Wait for activation's debounced Spend refresh, including the 60 ms delay at its timer edge.
  await pumpWhile(() => startupSpendRefreshes === 0, screen.pump, { deadlineMs: 5_000 });
  const staleOffset = Date.parse('2027-02-01T00:00:00Z') - realNow();
  vi.mocked(Date.now).mockImplementation(() => realNow() + staleOffset);
  for (const listener of configurationListeners) {
    listener({ affectsConfiguration: section => section === 'unode.spend' });
  }
  expect(host.infos.filter(text => /reference prices UnodeAi shows were captured.*are now stale/.test(text))).toEqual([]);
  expect(context.globalState.get('unode.spend.staleReferenceRemindedAt')).toBeUndefined();
  expect(pickerReference).toHaveBeenCalledWith(expect.any(Object), 'Unode reference 2026-12-22, stale');
  await host.commands.get('unode.openSettings')!('spend');
  const spend = panels.findLast(panel => panel.viewType === 'unodeSettings');
  await vi.waitFor(() => {
    expect(spend?.webview.html).toContain('Unode reference: 112 models, captured 2026-12-22* — <strong>stale</strong>');
    expect(spend?.webview.html).toContain('Roam reference: 23 models, captured 2026-12-22 — <strong>stale</strong>');
  }, { timeout: 5_000 });

  const quickPick = host.overrides['vscode.window.showQuickPick'];
  host.overrides['vscode.window.showQuickPick'] = async (items: Array<{ host: string }>) =>
    items.filter(item => item.host === 'www.unodetech.xyz');
  const requested = vi.fn(async () => new Response('Unavailable', { status: 503 }));
  vi.stubGlobal('fetch', requested);
  try {
    const warningsBefore = host.warnings.length;
    await host.commands.get('unode.updateUnodeReferencePrices')!();
    expect(requested).toHaveBeenCalledOnce();
    expect(host.warnings.slice(warningsBefore)).toEqual([
      expect.stringContaining('Unode reference prices were not updated; the previous capture stays in use.'),
    ]);
  } finally {
    host.overrides['vscode.window.showQuickPick'] = quickPick;
    vi.stubGlobal('fetch', fakeFetch);
  }
});
