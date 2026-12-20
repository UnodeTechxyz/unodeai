import { configureActivatedCli, proveActivatedCliGuard } from './support/activatedCliIsolation';
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as path from 'path';

/**
 * v0.9.106 (setup guide, design §5 group 4 and Q2): the readiness check and its repairs, taken out of first use into
 * the shared readiness service, through the extension's real entry. The Claude CLI the person chose is a real file;
 * its starts are redirected, at the child-process boundary, to a local stand-in that answers `--version` and
 * `auth status --json` as Claude Code does, signed out or signed in as the flow sets it. No answer of "ready" is
 * injected: the extension's own probes run and read the stand-in's output. The login terminal is the VS Code terminal
 * boundary, recorded. Every process start of the window is recorded too.
 *
 * The Claude readiness and terminal cases use the Windows fixture. The Codex rechecks cover the host CLI protocol.
 */
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());

const cli = vi.hoisted(() => {
  const nodePath = require('path') as typeof import('path');
  const nodeOs = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const folder = nodeFs.realpathSync.native(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'unode-guide-cli-')));
  const claudeExe = nodePath.join(folder, process.platform === 'win32' ? 'claude.exe' : 'claude');
  nodeFs.writeFileSync(claudeExe, 'not a real program: its starts run the stand-in below', { mode: 0o700 });
  const control = nodePath.join(folder, 'control.json');
  nodeFs.writeFileSync(control, JSON.stringify({ loggedIn: false }));
  const standIn = nodePath.join(folder, 'claude-stand-in.cjs');
  nodeFs.writeFileSync(standIn, [
    "const fs = require('fs');",
    'const [control, ...args] = process.argv.slice(2);',
    "const state = JSON.parse(fs.readFileSync(control, 'utf8'));",
    "if (args[0] === '--version') { process.stdout.write('2.1.326 (Claude Code)\\n'); process.exit(0); }",
    "if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(JSON.stringify({ loggedIn: state.loggedIn }) + '\\n'); process.exit(0); }",
    'process.exit(2);',
  ].join('\n'));
  return { folder, claudeExe, control, standIn, starts: [] as string[][], started: [] as string[] };
});

configureActivatedCli({ executable: cli.claudeExe, args: () => [cli.standIn, cli.control], started: argv => cli.starts.push(argv) },
  (method, command) => cli.started.push(`${method} ${command}`));
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import * as fs from 'fs';
import { spawn } from 'node:child_process';
import * as claudeGateProbe from '../host/claudeGateProbe';
import * as codexGateProbe from '../host/codexGateProbe';
import type { ExternalCliDiagnostic } from '../host/cliRuntimeHost';
import { FIRST_USE_RECORD_KEY } from '../firstUse/firstUseRecord';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { ConsentGrantRegistry } from '../security/ConsentGrants';
import { SetupGuidePanel } from '../views/SetupGuidePanel';
import { base, context, flush, installActivatedExtension, pumpWhile, repositorySettingLayers, requests, workspace } from './support/activatedHarness';
import { guidePage, recordPanels, type GuidePage } from './support/setupGuidePage';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const panels = recordPanels(host);
const guides = () => panels.filter((panel) => panel.viewType === SetupGuidePanel.viewType);

const executed: unknown[][] = [];
const ROUTED = new Set(['unode.setupGuide', 'unode.openSettings']);
host.overrides['vscode.commands.executeCommand'] = (...args: unknown[]) => {
  executed.push(args);
  const registered = host.commands.get(String(args[0]));
  if (ROUTED.has(String(args[0])) && registered) return registered(...args.slice(1));
  return (host.stub('vscode.commands.executeCommand') as (...rest: unknown[]) => unknown)(...args);
};
const configListeners: Array<(event: unknown) => void> = [];
const trustListeners: Array<() => void> = [];
host.overrides['vscode.workspace.onDidChangeConfiguration'] = (listener: (event: unknown) => void) => { configListeners.push(listener); return { dispose() {} }; };
host.overrides['vscode.workspace.onDidGrantWorkspaceTrust'] = (listener: () => void) => { trustListeners.push(listener); return { dispose() {} }; };

/** The VS Code terminal boundary: each terminal opened, whether it was shown, and what was typed into it. */
const terminals: Array<{ name: string; shown: number; sent: Array<[string, boolean | undefined]> }> = [];
host.overrides['vscode.window.createTerminal'] = (options: unknown) => {
  const terminal = { name: typeof options === 'string' ? options : String((options as { name?: string })?.name), shown: 0, sent: [] as Array<[string, boolean | undefined]> };
  terminals.push(terminal);
  return { show: () => { terminal.shown++; }, sendText: (text: string, addNewLine?: boolean) => { terminal.sent.push([text, addNewLine]); }, dispose() {} };
};

// UnodeAi's folder for CLI checks must be outside the workspace: a global storage of its own beside it.
context.globalStorageUri.fsPath = path.join(base, '.global');
// These first-use actions start in sidebar Chat in a window with no Workbench open.
await context.globalState.update(FIRST_USE_REVEAL_HANDLED_KEY, true);

let chatProvider: any;
let chatScreen: any;
installActivatedExtension(host, (ready) => { chatProvider = ready.chatProvider; chatScreen = ready.screen; }, { agents: [] });

/** No key is stored. The Claude CLI is found on this computer. */
const storedSecrets = new Map<string, string>();
Object.assign(context.secrets, {
  get: async (name: string) => storedSecrets.get(name),
  store: async (name: string, value: string) => { storedSecrets.set(name, value); },
});

afterAll(() => {
  fs.rmSync(cli.folder, { recursive: true, force: true });
});

const config = () => (host.overrides['vscode.workspace.getConfiguration'] as (section?: string) => any)('unode');
const record = () => new RootScopedWorkspaceState(context.workspaceState as never, workspace).get<any>(FIRST_USE_RECORD_KEY);
const agents = () => chatProvider.currentState().agents as Array<{ id: string }>;
const signedIn = (loggedIn: boolean) => fs.writeFileSync(cli.control, JSON.stringify({ loggedIn }));
const descendants = (node: any): any[] => (Array.isArray(node?.children) ? node.children : []).flatMap((child: any) => [child, ...descendants(child)]);

let guide: GuidePage;

describe.runIf(process.platform === 'win32')('v0.9.106 setup guide readiness at the CLI boundary, through activate()', () => {
  it('opening the guide, its steps, Next, Back and refresh events start no program, and the Claude CLI row shows what is known without starting it', async () => {
    await pumpWhile(() => context.globalState.get(FIRST_USE_REVEAL_HANDLED_KEY) !== true, flush);
    await config().update('claudeCliPath', cli.claudeExe);
    for (const listener of configListeners) listener({ affectsConfiguration: (section: string) => section === 'unode' || section === 'unode.claudeCliPath' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = cli.started.length;
    await host.commands.get('unode.setupGuide')!();
    guide = guidePage(guides().at(-1)!);
    await pumpWhile(() => guide.views().length === 0, guide.pump);
    expect(guide.text()).toContain(`Claude CLI (default for new agents) Claude CLI · ${cli.claudeExe} (version not checked yet)`);
    for (const step of ['team', 'permissions', 'folders', 'skills', 'continue', 'connections']) await guide.click('step', step);
    for (let i = 0; i < 5; i++) await guide.click('next');
    for (let i = 0; i < 5; i++) await guide.click('back');
    const views = guide.views().length;
    for (const listener of configListeners) listener({ affectsConfiguration: (section: string) => section === 'unode' });
    for (const listener of trustListeners) listener();
    await pumpWhile(() => guide.views().length === views, guide.pump);
    await guide.pump();
    expect(cli.started.slice(before)).toEqual([]);
    expect(cli.starts).toEqual([]);
    expect(terminals).toEqual([]);
  });

  it('Check readiness checks the automatically selected Claude CLI only when clicked', async () => {
    signedIn(false);
    // The configured User Settings program remains the readiness target when repository layers disagree.
    // These are inert, nonexistent names within the isolated fixture; the child boundary is a stand-in.
    repositorySettingLayers.workspace.set('unode.claudeCliPath', path.join(cli.folder, 'fixture-workspace-cli'));
    repositorySettingLayers.workspaceFolder.set('unode.claudeCliPath', path.join(cli.folder, 'fixture-folder-cli'));
    try {
      await guide.click('check');
      expect(guide.text()).toContain(cli.claudeExe);
      expect(guide.text()).not.toContain('fixture-folder-cli');
    } finally {
      repositorySettingLayers.workspace.clear();
      repositorySettingLayers.workspaceFolder.clear();
    }
    expect(SetupGuidePanel.openSession()!.creationChoice()).toBeUndefined();
    expect(cli.starts).toEqual([['--version'], ['auth', 'status', '--json']]);
    expect(guide.text()).toContain('The Claude CLI is not signed in');
    expect(guide.text()).toContain('Press Open a terminal to sign in. The sign-in command is typed in it and has not run; press Enter there.');
    expect(guide.control('repair')?.textContent).toBe('Open a terminal');
    // Neither the default connection nor first use changed.
    expect(config().inspect('defaultProvider')?.globalValue).toBeUndefined();
    expect(record()?.connectionId).toBeUndefined();
    expect(terminals).toEqual([]);
  });

  it('the login is typed into a terminal and not run; Check readiness after signing in finds the CLI ready; nothing is sent', async () => {
    const starts = cli.starts.length;
    await guide.click('repair');
    expect(terminals).toEqual([{ name: 'UnodeAi — Claude CLI', shown: 1, sent: [['claude auth login', false]] }]);
    expect(cli.starts.length).toBe(starts);
    // Not checked again by itself: the card's one action is now Check readiness.
    expect(guide.control('repair')).toBeUndefined();
    expect(guide.control('check')?.className).toBe('primary');

    signedIn(true);
    await guide.click('check');
    expect(cli.starts.slice(starts)).toEqual([['--version'], ['auth', 'status', '--json']]);
    expect(guide.text()).toContain('Claude CLI is ready');
    // Retest 3, T2: the row no longer says "version not checked yet" beside the guide's own "is ready". It names the
    // version this check reported, and Settings' record of CLI checks is untouched.
    expect(guide.text()).toContain(`Claude CLI (default for new agents) Claude CLI · ${cli.claudeExe} (version 2.1.326, checked by Check readiness here)`);
    expect(guide.text()).not.toContain('version not checked yet');
    expect(guide.text()).toContain(`Claude CLI: ${cli.claudeExe} (version 2.1.326, checked by Check readiness here).`);
    expect(context.globalState.get('unode.cliRuntimeChecks.v1') ?? []).toEqual([]);
    expect(agents()).toEqual([]);
    expect(requests).toHaveLength(0);
    expect(record()?.connectionId).toBeUndefined();
  });

  it('Check / choose CLI reports a cancelled choice as not changed; the row\'s sign-in button types the command with its steps', async () => {
    host.overrides['vscode.window.showQuickPick'] = vi.fn(async () => undefined);
    const starts = cli.starts.length;
    await guide.click('choose-cli', 'claude-cli');
    expect(guide.outcome()).toBe('Not changed. The Claude CLI program UnodeAi starts stays as it was.');
    expect(cli.starts.length).toBe(starts);
    expect(config().get('claudeCliPath')).toBe(cli.claudeExe);

    await guide.click('open-login', 'claude-cli');
    expect(terminals.at(-1)).toEqual({ name: 'UnodeAi — Claude CLI', shown: 1, sent: [['claude auth login', false]] });
    expect(guide.outcome()).toBe('A terminal opened with the Claude CLI sign-in command typed in. It has not run.');
    expect(guide.text()).toContain('Come back here and press Check readiness.');
    expect(cli.starts.length).toBe(starts);
  });

  it('first-use Claude selection checks readiness only on choice and its login repair does not send a task', async () => {
    signedIn(false);
    const screen = chatScreen;
    await pumpWhile(() => !chatProvider.currentState().firstUse?.active, () => screen.pump());
    const actionButton = (action: string, id?: string) => descendants(screen.page().elements.get('transcript'))
      .find((node) => node.type === 'button' && node.dataset?.firstUseAction === action && (!id || node.dataset.connectionId === id));
    const press = async (action: string, id?: string) => {
      await screen.pump();
      expect(actionButton(action, id), `${action} is on the page`).toBeDefined();
      screen.page().dispatchElementEvent(actionButton(action, id), 'click');
      await screen.pump();
    };
    await press('change-connection');
    await pumpWhile(() => !actionButton('connect', 'claude-cli'), screen.pump, { deadlineMs: 10_000 });
    await pumpWhile(() => !actionButton('connect', 'claude-cli'), () => screen.pump());
    expect(actionButton('connect', 'claude-cli').children).toContainEqual(expect.objectContaining({ textContent: 'Found' }));
    const starts = cli.starts.length;
    await screen.pump();
    expect(cli.starts).toHaveLength(starts);
    await press('connect', 'claude-cli');
    await pumpWhile(() => !screen.transcript().includes('Claude Code Sign in to continue.'), () => screen.pump(), { deadlineMs: 10_000 });
    expect(actionButton('choose-program')).toBeUndefined();
    expect(cli.starts.slice(starts)).toEqual([['--version'], ['auth', 'status', '--json']]);
    const terminalsBefore = terminals.length;
    await press('repair');
    await pumpWhile(() => terminals.length === terminalsBefore, () => screen.pump());
    expect(terminals.at(-1)).toEqual({ name: 'UnodeAi — Claude CLI', shown: 1, sent: [['claude auth login', false]] });
    await pumpWhile(() => !screen.transcript().includes('Run the sign-in command in the terminal'), () => screen.pump(), { deadlineMs: 10_000 });
    expect(actionButton('check-program').className).toBe('fu-button');
    expect(cli.starts.length).toBe(starts + 2);
    signedIn(true);
    await press('check-program');
    await pumpWhile(() => chatProvider.currentState().firstUse?.phase !== 'task', () => screen.pump());
    expect(cli.starts.slice(starts + 2)).toEqual([['--version'], ['auth', 'status', '--json']]);
    expect(record()).toMatchObject({ step: 'task', connectionId: 'claude-cli' });
    expect(agents()).toEqual([]);
    expect(requests).toHaveLength(0);
  });
});

describe('External CLI Providers through activate()', () => {
  it.each([
    ['claude', 'anthropic', 'Claude CLI', '2.1.326', 'claude auth login'],
    ['codex', 'codex', 'Codex CLI', '0.169.0', 'codex login'],
  ] as const)('checks and chooses %s with a stamped probe even when npm access is declined', async (kind, id, name, version, login) => {
    const directory = fs.mkdtempSync(path.join(cli.folder, 'providers-'));
    const executable = path.join(directory, process.platform === 'win32' ? kind + '.exe' : kind);
    const alternative = path.join(directory, process.platform === 'win32' ? 'alternate.exe' : 'alternate');
    fs.writeFileSync(executable, 'first synthetic program', { mode: 0o700 });
    fs.writeFileSync(alternative, 'second synthetic program', { mode: 0o700 });
    const fixture = path.join(directory, 'version.cjs');
    fs.writeFileSync(fixture, `if (process.argv[2] !== '--version') process.exit(1); process.stdout.write(${JSON.stringify(version)});`);
    const setting = kind + 'CliPath';
    const refresh = () => {
      for (const listener of configListeners) listener({ affectsConfiguration: (section: string) => section === 'unode' || section === 'unode.' + setting });
    };
    const select = async (program?: string) => { await config().update(setting, program); refresh(); };
    const allowFake = (program: string) => configureActivatedCli({ executable: program, args: () => [fixture] });
    const records = () => (context.globalState.get('unode.cliRuntimeChecks.v1', []) as Array<{ program: string; version: string }>)
      .filter(record => [executable, alternative].includes(record.program));
    let duringProbe: (() => void | Promise<void>) | undefined;
    let probeCalls = 0;
    let refuseProbe = false;
    const probe = async (program: string) => {
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(program, ['--version'], { shell: false, windowsHide: true });
        let text = '';
        child.stdout?.on('data', data => { text += data; });
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve(text) : reject(new Error('fixture failed')));
      });
      probeCalls++;
      await duringProbe?.();
      return refuseProbe ? { result: 'fail' as const, detail: 'the idle probe was refused' }
        : { result: 'pass' as const, version: output, versionOutput: output, startedAt: new Date().toISOString(), durationMs: 1 };
    };
    const gate = kind === 'claude'
      ? vi.spyOn(claudeGateProbe, 'runClaudeGateProbe').mockImplementation(request => probe(request.launch.executable))
      : vi.spyOn(codexGateProbe, 'runExternalCodexGateProbe').mockImplementation(request => probe(request.executable));
    const pick = host.overrides['vscode.window.showQuickPick'];
    const browse = host.overrides['vscode.window.showOpenDialog'];
    const warn = host.overrides['vscode.window.showWarningMessage'];
    const progress = host.overrides['vscode.window.withProgress'];
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async (_url: string): Promise<Response> => { throw new Error('No network in this fixture'); });
    globalThis.fetch = fetchSpy as typeof fetch;
    let choice: 'current' | 'browse' | 'cancel' = 'current';
    host.overrides['vscode.window.showQuickPick'] = async (items: any[], options?: { title?: string }) => {
      if (options?.title === 'Allow model metadata requests?' || choice === 'cancel') return undefined;
      return items.find(item => choice === 'current' ? item.item?.current : item.item?.kind === 'browse');
    };
    host.overrides['vscode.window.showOpenDialog'] = async () => [{ fsPath: alternative }];
    host.overrides['vscode.window.showWarningMessage'] = async (_text: string, _opts: unknown, ...buttons: string[]) => buttons.find(b => b === 'Use this CLI');
    host.overrides['vscode.window.withProgress'] = (_options: unknown, task: () => Promise<unknown>) => task();
    try {
      allowFake(executable);
      await select(executable);
      await host.commands.get('unode.openSettings')!('providers');
      const panel = panels.filter(item => item.viewType === 'unodeSettings').at(-1)!;
      type Message = { command: string; sections?: Array<{ key: string; html: string }>; clickId?: string; text?: string; kind?: string };
      const messages = () => panel.posted as Message[];
      const cardId = 'provider:' + id;
      const html = () => messages().filter(msg => msg.command === 'providerSections').at(-1)?.sections?.find(section => section.key === cardId)?.html
        ?? panel.webview.html.split('data-provider-section="' + cardId + '"')[1]?.split('data-provider-section=')[0] ?? '';
      await vi.waitFor(() => expect(html()).toContain(executable));
      let attempt = 0;
      const click = (action: string) => {
        const button = new RegExp('data-command="' + action + '"[^>]+').exec(html())?.[0] ?? '';
        const clickId = id + '-' + ++attempt;
        const revision = Number(/data-provider-revision="(\d+)"/.exec(button)?.[1]);
        const cliGeneration = /data-cli-generation="(\d+)"/.exec(button)?.[1];
        expect(cliGeneration).toBeDefined();
        const done = panel.receive!({ command: 'providerAction', cardId, clickId, revision, action, cliGeneration });
        const replies = () => messages().filter(msg => msg.command === 'providerActionResult' && msg.clickId === clickId);
        return { replies, finish: async () => { await done; expect(replies()).toHaveLength(1); return replies()[0]; } };
      };
      let release!: () => void;
      duringProbe = () => new Promise<void>(resolve => { release = resolve; });
      const check = click('checkExternalCli');
      try {
        await vi.waitFor(() => expect(probeCalls).toBe(1), { timeout: 15_000 });
        expect(check.replies()).toEqual([]);
        expect(records()).toEqual([]);
      } finally { release?.(); duringProbe = undefined; }
      const denied = `Couldn't look up the latest version: access to registry.npmjs.org was declined.`;
      expect(await check.finish()).toMatchObject({ kind: 'denied', text: `${name} ${version}. ${denied}` });
      expect(records()).toEqual([expect.objectContaining({ program: executable, version })]);
      await vi.waitFor(() => expect(html()).toContain('Installed version:</strong> ' + version));
      expect(await click('chooseExternalCli').finish()).toMatchObject({ kind: 'denied', text: `${name} ${version}. ${denied}` });

      const beforeUntrusted = probeCalls;
      const trusted = host.overrides['vscode.workspace.isTrusted'];
      host.overrides['vscode.workspace.isTrusted'] = false;
      try {
        expect(await click('checkExternalCli').finish()).toMatchObject({ kind: 'denied', text: 'Trust this folder so UnodeAi can run programs.' });
        expect(probeCalls).toBe(beforeUntrusted);
      } finally {
        host.overrides['vscode.workspace.isTrusted'] = trusted;
      }

      const beforeInvalid = records();
      duringProbe = () => { fs.appendFileSync(executable, ' replaced during idle check'); };
      expect(await click('checkExternalCli').finish()).toMatchObject({ kind: 'stale' });
      expect(records()).toEqual(beforeInvalid);
      await vi.waitFor(() => expect(html()).toContain('Installed version:</strong> Unknown'));
      duringProbe = async () => { await select(alternative); await select(executable); };
      expect(await click('checkExternalCli').finish()).toMatchObject({ kind: 'stale' });
      expect(records()).toEqual(beforeInvalid);
      duringProbe = undefined;
      refuseProbe = true;
      expect(await click('checkExternalCli').finish()).toMatchObject({ kind: 'error' });
      expect(records()).toEqual(beforeInvalid);
      refuseProbe = false;

      choice = 'browse';
      allowFake(alternative);
      expect(await click('chooseExternalCli').finish()).toMatchObject({ kind: 'denied', text: `Selected ${name} ${version} at ${alternative}. ${denied}` });
      expect(records()).toContainEqual(expect.objectContaining({ program: alternative, version }));
      await vi.waitFor(() => expect(html()).toContain('Installed version:</strong> ' + version));
      choice = 'cancel';
      expect(await click('chooseExternalCli').finish()).toMatchObject({ kind: 'cancelled', text: 'Cancelled.' });
      expect(await click('signInExternalCli').finish()).toMatchObject({ kind: 'ok', text: 'Type Enter in the terminal to sign in.' });
      expect(terminals.at(-1)?.sent).toEqual([[login, false]]);
      if (kind === 'codex') expect(executed).toContainEqual(['workbench.action.openSettings', 'unode.codexCliPath']);
      await select(path.join(directory, 'missing'));
      await vi.waitFor(() => expect(html()).toContain('<strong>Program:</strong> not found'));
      const beforeMissing = probeCalls;
      expect(await click('checkExternalCli').finish()).toMatchObject({ kind: 'no-change', text: 'Program not found.' });
      expect(probeCalls).toBe(beforeMissing);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Exercise the same transport against an approved fixture response. The real consent registry stays unchanged.
      const originalHas = ConsentGrantRegistry.prototype.has;
      const approved = vi.spyOn(ConsentGrantRegistry.prototype, 'has').mockImplementation(function (this: ConsentGrantRegistry, grant, host) {
        return (grant === 'metadata' && host === 'registry.npmjs.org') || originalHas.call(this, grant, host);
      });
      const open = host.overrides['vscode.env.openExternal'];
      const opened = vi.fn(async () => true);
      host.overrides['vscode.env.openExternal'] = opened;
      try {
        const packageName = kind === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex';
        await select(alternative);
        await vi.waitFor(() => expect(html()).toContain(alternative));
        fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ name: packageName, version: '10.0.0' })));
        expect(await click('checkExternalCli').finish()).toMatchObject({
          kind: 'ok', text: `${name} ${version}. Latest 10.0.0 - update available.`,
        });
        await vi.waitFor(() => expect(html()).toContain('<strong>Status:</strong> Update available'));
        host.overrides['vscode.window.showQuickPick'] = async (items: any[]) => items.find(item => item.action === 'docs');
        expect(await click('updateExternalCli').finish()).toMatchObject({ kind: 'ok', text: 'Opened the update instructions.' });
        expect(opened).toHaveBeenCalledOnce();
        opened.mockResolvedValueOnce(false);
        expect(await click('updateExternalCli').finish()).toMatchObject({ kind: 'error', text: 'Could not open the update instructions.' });
        host.overrides['vscode.window.showQuickPick'] = async () => undefined;
        expect(await click('updateExternalCli').finish()).toMatchObject({ kind: 'cancelled', text: 'Cancelled.' });
        fetchSpy.mockImplementationOnce(async () => new Response(JSON.stringify({ name: packageName, version })));
        expect(await click('checkExternalCli').finish()).toMatchObject({ kind: 'ok', text: 'Up to date.' });
        await vi.waitFor(() => expect(html()).toContain('<strong>Status:</strong> Up to date'));
        fetchSpy.mockImplementationOnce(async () => new Response('{}', { status: 503 }));
        expect(await click('checkExternalCli').finish()).toMatchObject({
          kind: 'error', text: `${name} ${version}. Couldn't look up the latest version: npm answered 503.`,
        });
        await vi.waitFor(() => expect(html()).toContain('Installed version:</strong> ' + version));
        expect(fetchSpy.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(Array(3).fill('registry.npmjs.org'));
      } finally {
        approved.mockRestore();
        host.overrides['vscode.env.openExternal'] = open;
      }
    } finally {
      gate.mockRestore();
      globalThis.fetch = originalFetch;
      host.overrides['vscode.window.showQuickPick'] = pick;
      host.overrides['vscode.window.showOpenDialog'] = browse;
      host.overrides['vscode.window.showWarningMessage'] = warn;
      host.overrides['vscode.window.withProgress'] = progress;
      await select(undefined);
      configureActivatedCli({ executable: cli.claudeExe, args: () => [cli.standIn, cli.control], started: argv => cli.starts.push(argv) });
    }
  });
});

it.each(['claude-cli', 'codex-cli'] as const)('first use admits a task on a signed-in %s in three clicks', async id => {
  for (const agent of agents()) await host.commands.get('unode.agentRemove')!(agent.id);
  const screen = chatScreen;
  const nodes = () => descendants(screen.page().elements.get('transcript'));
  const action = (name: string, connection?: string) => nodes().find(node =>
    node.dataset?.firstUseAction === name && (!connection || node.dataset.connectionId === connection));
  if (chatProvider.currentState().firstUse?.phase !== 'connect') {
    await pumpWhile(() => !action('change-connection'), () => screen.pump());
    screen.page().dispatchElementEvent(action('change-connection'), 'click');
    await pumpWhile(() => record()?.step !== 'connect', screen.pump, { deadlineMs: 10_000 });
  }
  if (id === 'claude-cli') {
    signedIn(true);
    await config().update('claudeCliPath', cli.claudeExe);
  } else {
    const exe = path.join(cli.folder, process.platform === 'win32' ? 'codex.exe' : 'codex');
    const fixture = path.join(cli.folder, 'onboarding-codex.json');
    fs.writeFileSync(exe, 'synthetic program', { mode: 0o700 });
    fs.writeFileSync(fixture, JSON.stringify({ log: path.join(cli.folder, 'onboarding-codex.jsonl'), scenario: {} }));
    configureActivatedCli({ executable: exe, args: () => [path.join(process.cwd(), 'src', '__tests__', 'fixtures', 'fakeCodexAppServer.cjs'), fixture] });
    await config().update('codexCliPath', exe);
  }
  for (const listener of configListeners) listener({ affectsConfiguration: (section: string) => section === 'unode' || section.endsWith('CliPath') });
  await pumpWhile(() => !action('connect', id)?.children.some((node: any) => ['Found', 'Ready'].includes(node.textContent)), () => screen.pump(), { deadlineMs: 10_000 });
  let clicks = 0;
  const click = (button: any) => { expect(button).toBeDefined(); clicks++; screen.page().dispatchElementEvent(button, 'click'); };
  click(action('connect', id));
  const task = () => nodes().find(node => node.type === 'button' &&
    node.children.some((child: any) => child.children?.some((label: any) => label.textContent === 'Explain this project')));
  await pumpWhile(() => !task(), () => screen.pump(), { detail: () => screen.transcript() });
  click(task());
  await pumpWhile(() => !action('start-solo'), () => screen.pump());
  const send = vi.spyOn(chatProvider.deps, 'send').mockImplementation(() => {});
  try {
    click(action('start-solo'));
    await pumpWhile(() => record()?.start?.phase !== 'accepted' || !send.mock.calls.length, () => screen.pump());
    expect(record().start.connectionId).toBe(id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(clicks).toBeLessThanOrEqual(3);
  } finally { send.mockRestore(); }
});

it('rejects every unexpected CLI executable before spawning it', async () => {
  await proveActivatedCliGuard(base);
});

describe('Codex setup guide readiness through activate()', () => {
  it('runs Check readiness again after the Codex App Server exited before the stop', async () => {
    const executable = path.join(cli.folder, 'readiness',
      process.platform === 'win32' ? 'codex.exe' : 'codex');
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, 'unchanged synthetic Codex program', { mode: 0o700 });
    const log = path.join(path.dirname(executable), 'codex.jsonl');
    const control = log + '.control';
    const starts: string[][] = [];
    const reason = 'config.toml:220:23: unknown configuration field computer_use.windows.always_allowed_app_ids';
    const writeConfig = (startupStderr?: string) => {
      fs.writeFileSync(control, JSON.stringify({ log, scenario: { startupStderr } }));
    };
    configureActivatedCli({
      executable, args: () => [path.join(process.cwd(), 'src', '__tests__', 'fixtures', 'fakeCodexAppServer.cjs'), control],
      started: argv => starts.push(argv),
    });
    const pick = host.overrides['vscode.window.showQuickPick'];
    host.overrides['vscode.window.showQuickPick'] = vi.fn(async (items: any[]) => items.find(item => item.item?.current));
    const diagnostic = () => (context.globalState.get('unode.externalCliDiagnostics.v1', []) as ExternalCliDiagnostic[])
      .find(record => record.physical === executable);
    try {
      writeConfig(reason);
      await config().update('codexCliPath', executable);
      await host.commands.get('unode.setupGuide')!();
      const page = guidePage(guides().at(-1)!);
      await pumpWhile(() => !page.view(), page.pump);
      await page.choose('codex-cli');
      await page.click('choose-cli', 'codex-cli');
      await pumpWhile(() => diagnostic()?.failureCategory !== 'codex-startup' || !page.text().includes(reason), page.pump);
      expect(page.text()).toContain(reason);
      const failed = diagnostic()!;
      expect(failed).not.toHaveProperty('startupFailure');
      const before = starts.filter(args => args[0] === 'app-server').length;

      const nextReason = 'config.toml:11:1: another unknown configuration field';
      writeConfig(nextReason);
      await page.click('check');
      await pumpWhile(() => !page.text().includes(nextReason), page.pump);
      expect(page.text()).toContain(nextReason);
      expect(starts.filter(args => args[0] === 'app-server')).toHaveLength(before + 1);
      expect(diagnostic()).toMatchObject({ failureCategory: 'codex-startup' });
      expect(diagnostic()).not.toHaveProperty('startupFailure');
      expect(requests).toHaveLength(0);
    } finally {
      host.overrides['vscode.window.showQuickPick'] = pick;
      await config().update('codexCliPath', undefined);
      configureActivatedCli({ executable: cli.claudeExe, args: () => [cli.standIn, cli.control], started: argv => cli.starts.push(argv) });
    }
  });
});
