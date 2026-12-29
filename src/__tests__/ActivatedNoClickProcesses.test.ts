import { build } from 'esbuild';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { setTimeout as wallDelay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { compileFunction, constants } from 'node:vm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createControlStore } from '../host/managedCli/controlStore';
import { createInstanceStore } from '../host/managedCli/instanceStore';
import { ManagedCodexStore } from '../host/managedCli/managedCodexStore';
import { CODEX_RELEASE_HOSTS } from '../host/managedCli/updater/currentCandidate';
import { cliStoreRoots, resolveCliStoreLocation } from '../host/managedCli/storeLayout';
import { historyWorkspace } from '../history/HistoryWorkspaceIdentity';
import { approvalKey } from '../mcp/McpApproval';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import type { SessionManager } from '../session/SessionManager';
import type { MCPServerConfig } from '../types';
import { chatHistoryKey } from '../views/chatHistory';
import * as hostExecutables from '../security/HostExecutableResolver';
import * as runOwnership from '../observability/RunOwnershipMaintenance';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import type { bindWorkspaceRootIdentity } from '../state/WorkspaceRootIdentity';
import { bootWebviewScript } from '../views/__tests__/support/webviewBoot';
import { isolateActivatedCli } from './support/activatedCliIsolation';
import { agent, base, context, elsewhere, fakeFetch, memento, scripts } from './support/activatedHarness';
import { activatedVscodeModule, createActivatedHost } from './support/activatedVscode';

const persistenceHost = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(persistenceHost));

const entry = resolve('src', 'extension.ts');
const nativeRequire = createRequire(entry);
const childProcess = nativeRequire('node:child_process') as typeof import('node:child_process');
const systemRoot = process.env.SystemRoot;
const creationTime = '2026-01-01T00:00:00.0000000Z';
const leasePid = process.pid + 100_000;
const mcpFixtureArg = 'unode-retained-mcp-fixture';
const workflowPrompt = 'Resume the retained synthetic review.';
const fullAccessQuestion = 'Enable Full access (unsafe) as the User default?';
const hour = 60 * 60_000;
let bundle: ReturnType<typeof compileFunction>;

beforeAll(async () => {
  const { outputFiles: [out] } = await build({
    stdin: { resolveDir: dirname(entry), contents: [
      "export { activate, deactivate } from './extension';",
      "export { bindWorkspaceRootIdentity } from './state/WorkspaceRootIdentity';",
    ].join('\n') },
    bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external', external: ['vscode'],
    plugins: [{ name: 'fixture-host-boundaries', setup(builder) {
      builder.onResolve({ filter: /\/MacAdminPolicyAdapter$/ }, () => ({ path: 'fixtureMacPolicy', external: true }));
      // The simulated platform still runs on the real filesystem and PATH.
      builder.onResolve({ filter: /\/HostExecutableResolver$/ }, () => ({ path: 'fixtureHostExecutables', external: true }));
      builder.onResolve({ filter: /\/RunOwnershipMaintenance$/ }, () => ({ path: 'fixtureRunOwnership', external: true }));
      builder.onResolve({ filter: /\/HostGapWatch$/ }, () => ({ path: 'fixtureHostGapWatch', external: true }));
    } }],
  });
  bundle = compileFunction(out.text, ['require', 'module', 'exports', '__filename', '__dirname', 'process'], {
    filename: entry, importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  rmSync(elsewhere, { recursive: true, force: true, maxRetries: 3 });
});

afterEach(() => {
  if (vi.isFakeTimers()) vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function enrollWithLeasedOrphan() {
  const location = resolveCliStoreLocation(process.env, 'win32', 'x64');
  if (!location.ok) throw new Error(location.detail);
  mkdirSync(location.root, { recursive: true });
  const instances = createInstanceStore(cliStoreRoots(location.root), { processCreations: async () => 'unavailable' });
  const control = createControlStore({ root: location.root, admissionState: id => {
    const opened = instances.open(id);
    return opened.ok ? instances.admissionState(opened.ref) : 'missing';
  } });
  const enrolled = await new ManagedCodexStore({ control, instances }).enrol({ consentedHosts: CODEX_RELEASE_HOSTS, autoMode: true });
  if (!enrolled.ok || enrolled.control.kind !== 'readable') throw new Error('Synthetic managed enrollment failed');
  const opened = instances.open(enrolled.control.snapshot.record.enrolledStoreId!);
  if (!opened.ok) throw new Error('Synthetic instance did not open');
  const key = '1.2.3-win32-x64-' + 'b'.repeat(16);
  const orphan = join(opened.ref.root, 'versions', key);
  mkdirSync(orphan);
  utimesSync(orphan, new Date(Date.now() - 48 * hour), new Date(Date.now() - 48 * hour));
  instances.createLease(opened.ref, key, 'session', { pid: leasePid, creation: creationTime });
  return orphan;
}

function interceptChildren(home: string, finishGit: () => Promise<void>) {
  const starts: Array<{ method: string; program: string; pids?: string; args?: string[] }> = [];
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'] as const) {
    const start = (file: string, ...parameters: unknown[]): unknown => {
      const program = file.split(/[\\/]/).at(-1)!.replace(/\.exe$/i, '').toLowerCase();
      const args = Array.isArray(parameters[0]) ? parameters[0] as string[] : [];
      const options = parameters[1] as { env?: Record<string, string> } | undefined;
      const encoded = options?.env?.UNODE_PC_INPUT;
      const pids = encoded ? Buffer.from(encoded, 'base64').toString('ascii') : undefined;
      starts.push({ method, program, ...(pids ? { pids } : {}), ...(program === 'git' || args.includes(mcpFixtureArg) ? { args } : {}) });
      if (method === 'spawn' && args.includes(mcpFixtureArg)) {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), unref() {},
        });
        const lines = createInterface({ input: child.stdin });
        child.stdin.once('finish', () => {
          lines.close();
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0, null);
        });
        lines.on('line', line => {
          const request = JSON.parse(line);
          if (request.id === undefined) return;
          const result = request.method === 'initialize'
            ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
            : { tools: [] };
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
        });
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }
      if (method === 'spawn' && (pids || program === 'git')) {
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => true });
        void (program === 'git' ? finishGit() : Promise.resolve()).then(() => {
          if (pids) {
            const held = pids.split(',').includes(String(leasePid)) ? `UNODE-PC1:${leasePid} ${creationTime}\n` : '';
            child.stdout.write(`UNODE-PC1:BEGIN\nUNODE-PC1:${process.pid} ${creationTime}\n${held}UNODE-PC1:END\n`);
          }
          child.emit('exit', 0, null);
          child.emit('close', 0, null);
        });
        return child;
      }
      const stdout = program === 'powershell' && args.includes('folder') ? Buffer.from(home).toString('base64')
        : program === 'powershell' && args.includes('acl') ? JSON.stringify(
          JSON.parse(Buffer.from(args.at(-1)!, 'base64').toString()).map(() => ({ owner: 'S-1-5-18', aces: [] })))
        : program === 'reg' ? 'ActiveTimeBias REG_DWORD 0x0'
        : program === 'ps' ? `${process.pid} Thu Jan  1 00:00:00 2026\n`
        : program === 'sysctl' ? '{ sec = 1767225600, usec = 0 }' : undefined;
      const callback = parameters.at(-1);
      if (method === 'execFile' && stdout !== undefined && typeof callback === 'function') {
        queueMicrotask(() => callback(null, stdout, ''));
        return new EventEmitter();
      }
      throw new Error(`Unexpected child process ${method}: ${program}`);
    };
    const intercepted = vi.spyOn(childProcess, method).mockImplementation(start as never);
    if (method === 'execFile') {
      Object.defineProperty(intercepted, promisify.custom, { value: (file: string, ...args: unknown[]) =>
        new Promise((accept, reject) => start(file, ...args, (error: Error | null, stdout: string, stderr: string) =>
          error ? reject(error) : accept({ stdout, stderr }))) });
    }
  }
  syncBuiltinESMExports();
  return starts;
}

function bindView(host: ReturnType<typeof createActivatedHost>, viewId: string) {
  let receive: ((message: unknown) => void) | undefined;
  const view = {
    visible: true,
    webview: { html: '', cspSource: 'fixture:', asWebviewUri: <T>(uri: T) => uri, postMessage: async () => true,
      onDidReceiveMessage: (listener: (message: unknown) => void) => { receive = listener; return { dispose() {} }; } },
    onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }), show() {},
  };
  const provider = host.views.get(viewId) as { resolveWebviewView(view: unknown): void };
  provider.resolveWebviewView(view);
  const page = bootWebviewScript(view.webview.html, { document: {
    querySelectorAll: selector => selector === '[data-local-clock]'
      ? [{ getClientRects: () => [{ top: 5, left: 5, right: 70, bottom: 30 }] }] : [],
  } });
  let sent = 0;
  return {
    page,
    deliver: () => { while (sent < page.postedMessages.length) receive?.(page.postedMessages[sent++]); },
    receive: (message: unknown) => receive?.(message),
  };
}

async function verifyDeferredProcesses(platform: 'win32' | 'darwin', mode?: 'eager-proof' | 'migration' | 'repair' | 'assignment' | 'roster') {
  const eagerProof = mode === 'eager-proof';
  const restricted = eagerProof ? undefined : mode;
  const fixture = join(base, mode ? `${platform}-${mode}` : platform);
  const workspace = join(fixture, 'workspace');
  const home = join(fixture, 'home');
  const hasRepairMarker = restricted === 'repair' || restricted === 'assignment';
  mkdirSync(join(workspace, hasRepairMarker ? '.unode' : '.roam', 'worktrees', 'legacy-lane'), { recursive: true });
  isolateActivatedCli(fixture);
  vi.stubEnv('ProgramData', home);
  const local = { ...context, extension: { ...context.extension, packageJSON: { version: '1.0.0' } },
    subscriptions: [] as typeof context.subscriptions, globalState: memento(), workspaceState: memento(),
    globalStorageUri: { fsPath: join(fixture, 'storage'), scheme: 'file' }, storageUri: { fsPath: join(fixture, 'workspace-storage') },
    secrets: context.secrets,
  };
  const history = join(local.globalStorageUri.fsPath, 'history', 'v1', historyWorkspace([workspace], undefined, { platform }).workspaceId);
  const writers = () => readdirSync(join(history, 'writers'));
  const prompts = vi.fn(async () => undefined);
  const diagnostics: string[] = [];
  const orphan = platform === 'win32' ? await enrollWithLeasedOrphan() : undefined;
  const host = createActivatedHost();
  const editorApi = activatedVscodeModule(host) as Record<string, unknown>;
  const editorExports = [
    'window', 'workspace', 'env', 'commands', 'languages', 'chat', 'l10n', 'version', 'Uri', 'Disposable',
    'EventEmitter', 'ExtensionKind', 'ExtensionMode', 'StatusBarAlignment', 'ViewColumn', 'FileType', 'FileSystemError',
    'ConfigurationTarget', 'QuickPickItemKind', 'ProgressLocation', 'CancellationTokenSource', 'RelativePattern',
    'Diagnostic', 'DiagnosticSeverity', 'CodeAction', 'CodeActionKind', 'Location', 'Position', 'Range', 'TabInputText',
    'TabInputWebview', 'ThemeColor', 'ThemeIcon', 'UIKind',
  ];
  const editor = Object.fromEntries(editorExports.map(key => [key, editorApi[key]]));
  const events = new Map<string, Array<(event?: any) => void>>();
  const on = (name: string) => (listener: (event?: any) => void) => {
    const handlers = events.get(name) ?? [];
    handlers.push(listener);
    events.set(name, handlers);
    return { dispose() {} };
  };
  Object.assign(host.overrides, {
    'vscode.workspace.isTrusted': !restricted,
    'vscode.workspace.workspaceFolders': [{ uri: { fsPath: workspace, scheme: 'file' }, name: 'fixture', index: 0 }],
    'vscode.workspace.getConfiguration': (section: string) => ({
      get: (key: string, otherwise: unknown) => key === 'autonomy' ? 'full-access' : otherwise,
      inspect: (key: string) => {
        if (section !== 'unode') return undefined;
        if (key === 'autonomy') return { globalValue: 'full-access' };
        if (key === 'concurrencyStrategy' && restricted === 'assignment') return { globalValue: 'worktree' };
        return undefined;
      },
      update: async () => {},
    }),
    'vscode.workspace.onDidChangeConfiguration': on('configuration'),
    'vscode.workspace.onDidGrantWorkspaceTrust': on('trust'),
    'vscode.window.onDidChangeWindowState': on('window'),
    'vscode.workspace.createFileSystemWatcher': () => ({ onDidChange: on('file'), onDidCreate: on('create'), onDidDelete: on('delete'), dispose() {} }),
    'vscode.window.showInformationMessage': async () => undefined,
    'vscode.window.showWarningMessage': prompts,
    'vscode.window.createOutputChannel': () => ({
      info: (message: string) => diagnostics.push(message), warn: (message: string) => diagnostics.push(message),
      error: (message: string) => diagnostics.push(message), debug() {}, trace() {}, appendLine() {}, dispose() {},
    }),
    'vscode.window.showErrorMessage': async () => undefined,
  });
  scripts.set('fixture-model', () => ({ text: 'Fixture review completed.' }));
  const fetch = vi.fn(fakeFetch);
  vi.stubGlobal('fetch', fetch);
  let finishRepair!: () => void;
  const repairPending = new Promise<void>(resolveRepair => { finishRepair = resolveRepair; });
  let activated = false;
  const starts = interceptChildren(home, () => activated ? repairPending : Promise.resolve());
  vi.useFakeTimers();
  const extension = { exports: {} as typeof import('../extension') & { bindWorkspaceRootIdentity: typeof bindWorkspaceRootIdentity } };
  const simulatedProcess = Object.create(process, { platform: { value: platform } }) as NodeJS.Process;
  try {
    bundle((name: string) => name === 'vscode' ? editor
      : name === 'fixtureMacPolicy' ? { macAdminPolicyAdapter: () => ({ read: async () => ({ kind: 'absent', verified: true }) }) }
      : name === 'fixtureHostExecutables' ? hostExecutables
      // Exercise the real ownership heartbeat throughout the test, with fewer fake-timer event-loop turns.
      // The 5 s cadence has its own ownership tests. The idle helper timers keep their actual cadences.
      : name === 'fixtureRunOwnership' ? { ...runOwnership, RUN_OWNER_HEARTBEAT_INTERVAL_MS: 30_000 }
      // The real-clock diagnostic has its own stall test. Advancing 25 fake hours would replay 1.8 million samples.
      : name === 'fixtureHostGapWatch' ? { startHostGapWatch: () => ({ dispose() {}, observeSynchronousStage() {} }) }
      : nativeRequire(name), extension, extension.exports, entry, dirname(entry), simulatedProcess);
    const rootState = new RootScopedWorkspaceState(local.workspaceState as never, workspace, () => true,
      extension.exports.bindWorkspaceRootIdentity(workspace));
    const persistence = new PersistenceManager(local as never, undefined, () => workspace, undefined, undefined, rootState);
    const marker = 'unode.migratedWorktreesNeedRepair.v1';
    if (!restricted) {
      const mcpConfig: MCPServerConfig = { id: 'retained', name: 'Retained stdio', transport: 'stdio',
        command: process.execPath, args: [mcpFixtureArg] };
      const pm = agent('pm', 'pm', 'PM', 'fixture-model');
      pm.mcpServers = [mcpConfig.id];
      await persistence.saveHostMcpServers([mcpConfig]);
      await persistence.saveApprovedMcpServers([approvalKey(mcpConfig, workspace)]);
      await persistence.migrateLegacyAgentAuthority();
      await persistence.saveAgents([pm]);
      await persistence.saveWorkflows([{ id: 'returning', origin: 'builtin', status: 'running', currentStep: 'review',
        startedAt: new Date().toISOString(), context: {}, config: { id: 'code-review', name: 'Retained review',
          steps: [{ id: 'review', from: 'workflow', to: 'pm', action: workflowPrompt, autoTransition: false }] } }]);
      await rootState.update(chatHistoryKey('pm'), [
        { role: 'user', text: 'Retained history input.', ts: '2026-01-01T00:00:00Z', seq: 0 },
        { role: 'agent', text: 'Retained history result.', ts: '2026-01-01T00:00:01Z', seq: 1, turnFinal: true },
      ]);
    } else if (hasRepairMarker) {
      await rootState.update(marker, true);
      if (restricted === 'assignment') {
        await persistence.migrateLegacyAgentAuthority();
        await persistence.saveAgents([agent('senior-dev', 'engineer', 'Engineer', 'fixture-model')]);
      }
    } else if (restricted === 'roster') {
      const member = new AgentConfigBuilder().fromTemplate('senior-dev').setProviderById('claude-cli')
        .setId('legacy-claude').setName('Legacy Claude').setModel('claude-sonnet-4-5').build();
      writeFileSync(join(workspace, '.roam', 'team.json'), JSON.stringify({
        members: [{ ...member, disableNativeSubagents: true }],
      }));
      await persistence.migrateLegacyAgentAuthority();
      await persistence.saveAgents([member]);
      expect(persistence.loadAgents()[0].disableNativeSubagents).toBeUndefined();
    }
    const retainedWorkflow = persistence.loadWorkflows();
    await extension.exports.activate(local as never);
    activated = true;
    const chat = bindView(host, 'unode.chat');
    if (restricted) {
      const oldTree = join(workspace, '.roam', 'worktrees', 'legacy-lane');
      const newTree = join(workspace, '.unode', 'worktrees', 'legacy-lane');
      const gitStarts = () => starts.filter(start => start.program === 'git');
      expect(existsSync(oldTree)).toBe(false);
      expect(existsSync(newTree)).toBe(true);
      expect(rootState.get(marker)).toBe(true);
      expect(gitStarts()).toEqual([]);
      const team = host.views.get('unode.teamPanel') as { sessionManager: Pick<SessionManager, 'get'> };
      const restoredMember = () => team.sessionManager.get('legacy-claude')?.config;
      if (restricted === 'roster') {
        expect(host.overrides['vscode.workspace.isTrusted']).toBe(false);
        expect(restoredMember()).toMatchObject({ id: 'legacy-claude', disableNativeSubagents: true });
      }
      if (restricted === 'migration' || restricted === 'assignment') chat.receive({ command: 'surfaceInteraction' });
      await vi.advanceTimersByTimeAsync(0);
      expect(gitStarts()).toEqual([]);
      const boundFolders = host.overrides['vscode.workspace.workspaceFolders'];
      host.overrides['vscode.workspace.workspaceFolders'] = [{ uri: { fsPath: elsewhere, scheme: 'file' }, index: 0 }];
      host.overrides['vscode.workspace.isTrusted'] = true;
      for (const listener of events.get('trust') ?? []) listener();
      await vi.advanceTimersByTimeAsync(0);
      expect(gitStarts()).toEqual([]);
      host.overrides['vscode.workspace.workspaceFolders'] = boundFolders;
      for (const listener of events.get('trust') ?? []) listener();
      await vi.waitFor(() => expect(gitStarts(), diagnostics.join('\n')).toMatchObject([{ args: ['-C', workspace, 'worktree', 'repair'] }]));
      expect(existsSync(oldTree)).toBe(false);
      expect(existsSync(newTree)).toBe(true);
      expect(rootState.get(marker)).toBe(true);
      if (restricted === 'roster') expect(restoredMember()?.disableNativeSubagents).toBe(true);
      if (restricted === 'assignment') {
        const assigning = host.commands.get('unode.startAllAgents')!();
        await vi.advanceTimersByTimeAsync(0);
        expect(gitStarts().map(start => start.args)).toEqual([['-C', workspace, 'worktree', 'repair']]);
        finishRepair();
        await assigning;
        expect(gitStarts().map(start => start.args), diagnostics.join('\n')).toEqual([
          ['-C', workspace, 'worktree', 'repair'],
          ['rev-parse', '--is-inside-work-tree'],
        ]);
      }
      finishRepair();
      await vi.waitFor(() => expect(rootState.get(marker)).toBeUndefined());
      return;
    }
    const activity = bindView(host, 'unode.activityPanel');
    for (const surface of [chat, activity]) {
      for (const listener of surface.page.listeners.focus ?? []) listener({});
      for (const listener of surface.page.listeners.click ?? []) listener({ isTrusted: false, target: surface.page.body, preventDefault() {}, stopPropagation() {} });
      surface.deliver();
    }
    // Also deliver a clock report directly to exercise the host-side gate.
    chat.receive({ command: 'clockReport', offsetMinutes: 0 });
    for (const listener of events.get('configuration') ?? []) listener({ affectsConfiguration: (key: string) => key === 'unode' || key === 'unode.autonomy' });
    for (const event of ['file', 'create', 'delete', 'window']) for (const listener of events.get(event) ?? []) listener({ focused: true });
    await vi.waitFor(() => expect(readdirSync(join(history, 'events')).length, diagnostics.join('\n')).toBeGreaterThan(0),
      { timeout: 5_000 });
    expect(existsSync(join(workspace, '.unode', 'worktrees', 'legacy-lane'))).toBe(true);
    // Let filesystem callbacks settle at the suspect boundaries as well as at the end of the full day, and check after
    // each one: work that starts too early fails here at once, not after the whole day has been played.
    let elapsed = 0;
    const boundaries = [30_000, 60_000, 2 * 60_000, 5 * 60_000];
    if (!eagerProof) boundaries.push(25 * hour);
    for (const at of boundaries) {
      await vi.advanceTimersByTimeAsync(at - elapsed);
      await wallDelay(30);
      elapsed = at;
      expect(starts, `child processes before trusted input (${platform})`).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      expect(writers()).toEqual([]);
      expect(persistence.loadWorkflows(), 'retained workflow before trusted input').toEqual(retainedWorkflow);
      expect(prompts, 'Full access confirmation before trusted input').not.toHaveBeenCalledWith(fullAccessQuestion, expect.anything(), expect.anything());
      if (orphan) expect(existsSync(orphan)).toBe(true);
    }

    for (const listener of events.get('trust') ?? []) listener();
    await vi.waitFor(() => expect(starts, `child processes before trusted input (${platform})`).toEqual([
      expect.objectContaining({ method: 'spawn', program: 'git', args: ['-C', workspace, 'worktree', 'repair'] }),
    ]));
    if (eagerProof) return;
    for (const listener of chat.page.listeners.click ?? []) listener({ isTrusted: true, target: chat.page.body, preventDefault() {}, stopPropagation() {} });
    chat.deliver();
    await vi.waitFor(() => {
      expect(starts, diagnostics.join('\n')).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'spawn', args: [mcpFixtureArg] }),
        expect.objectContaining({ method: 'spawn', program: 'git', args: ['-C', workspace, 'worktree', 'repair'] }),
      ]));
      expect(prompts).toHaveBeenCalledWith(fullAccessQuestion, expect.anything(), expect.anything());
    });
    await vi.waitFor(() => expect(fetch.mock.calls.some(([, init]) => String(init?.body).includes(workflowPrompt)), diagnostics.join('\n')).toBe(true),
      { timeout: 5_000 });
    finishRepair();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(writers()).toHaveLength(1));
    const raw = join(local.globalStorageUri.fsPath, 'checkpoints', 'raw-v2');
    await vi.waitFor(() => expect(existsSync(raw)).toBe(true));
    if (platform === 'win32') {
      expect(systemRoot).toBeTruthy();
      await vi.waitFor(() => {
        expect(starts).toEqual(expect.arrayContaining([
          expect.objectContaining({ method: 'execFile', program: 'powershell' }),
          expect.objectContaining({ method: 'execFile', program: 'reg' }),
          expect.objectContaining({ method: 'spawn', program: 'powershell', pids: String(process.pid) }),
        ]));
      });
      // Wait for managed startup preparation to schedule the five minute collection.
      const checkedLease = () => starts.some(({ pids }) => pids?.split(',').includes(String(leasePid)));
      for (let elapsed = 0; elapsed < 7 && !checkedLease(); elapsed++) {
        await vi.advanceTimersByTimeAsync(60_000);
        await wallDelay(40);
      }
      expect(checkedLease()).toBe(true);
      expect(existsSync(orphan!)).toBe(true);
    } else {
      await vi.waitFor(() => expect(starts).toEqual(expect.arrayContaining([
        expect.objectContaining({ method: 'execFile', program: 'ps' }),
        expect.objectContaining({ method: 'execFile', program: 'sysctl' }),
      ])));
    }
    expect(fetch.mock.calls.every(([url]) => String(url).endsWith('/chat/completions'))).toBe(true);
  } finally {
    finishRepair();
    vi.useRealTimers();
    // Keep the child interceptors installed through host shutdown.
    await extension.exports.deactivate?.();
    for (const sub of local.subscriptions.splice(0)) sub.dispose();
  }
}

it.runIf(process.platform === 'win32' && process.arch === 'x64')(
  'keeps every child process deferred until trusted input across 25 hours of activation (win32)',
  () => verifyDeferredProcesses('win32'),
  60_000,
);

it(
  'keeps every child process deferred until trusted input across 25 hours of activation (darwin)',
  () => verifyDeferredProcesses('darwin'),
  60_000,
);

it.runIf(process.platform === 'win32' && process.arch === 'x64')(
  'defers eager startup work through the initial timers and trust grant (win32)',
  () => verifyDeferredProcesses('win32', 'eager-proof'),
);

it(
  'defers eager startup work through the initial timers and trust grant (darwin)',
  () => verifyDeferredProcesses('darwin', 'eager-proof'),
);

it('moves the legacy directory in Restricted Mode and defers Git repair until trust for the bound workspace',
  () => verifyDeferredProcesses('darwin', 'migration'), 60_000);

it('repairs marked worktrees on a trust grant for the bound workspace before any interaction',
  () => verifyDeferredProcesses('darwin', 'repair'), 60_000);

it('applies the legacy team file native-subagent Off setting to the restored member in Restricted Mode',
  () => verifyDeferredProcesses('darwin', 'roster'), 60_000);

it('waits for the in-flight legacy repair before assigning an agent worktree',
  () => verifyDeferredProcesses('darwin', 'assignment'), 60_000);
