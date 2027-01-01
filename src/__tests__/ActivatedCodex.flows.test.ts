import { assertOutsideWorkspace } from './support/offlineWorkspaceFixture';
import { resolveHostExecutable } from '../security/HostExecutableResolver';
import { codexProjectTrustKeys } from '../backend/CodexSpawnArgs';
import { docxClauses, docxInputs, taskDocumentContract, writeTaskDocuments } from './support/taskDocumentFixture';
import { configureActivatedCli, isolateActivatedCli, proveActivatedCliGuard } from './support/activatedCliIsolation';
import { openWindowsCliAlias } from './support/windowsCliAliasFixture';
import { deliveredProjectContext, writeSharedProjectContext } from './support/sharedProjectContextFixture';
import { WorktreeCoordinator } from '../backend/WorktreeCoordinator';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { once } from 'node:events';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { samePath } from '../backend/folderAccess';
import { ResultDeliveryHost } from '../host/orchestration/ResultDeliveryHost';

/**
 * v0.9.102 (the Owner, 2026-11-12): Codex sandbox crossings through the extension's real entry. `activate()` runs with
 * the VS Code API stood in, repository discovery confined to the fixture, and one process start redirected: the configured Codex program (a real file chosen with
 * unode.codexCliPath) is run as a scripted fake App Server. Everything between, the program resolver and its checks,
 * the consent, the Codex backend, the approval broker, the chat and its page, is what activation itself builds.
 * A person's message is typed into the chat page and sent with its Send button; the card is answered on the page.
 * Not a native VS Code host: no window, no real webview, no network, no real Codex.
 */
const host = vi.hoisted(() => {
  const nodePath = require('path') as typeof import('path');
  const nodeOs = require('os') as typeof import('os');
  const nodeFs = require('fs') as typeof import('fs');
  const overrides: Record<string, unknown> = {};
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const views = new Map<string, unknown>();
  const warnings: string[] = [];
  const infos: string[] = [];
  function stub(path: string): unknown {
    const cache = new Map<PropertyKey, unknown>();
    return new Proxy(function () {} as object, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        if (prop === Symbol.toPrimitive) return () => '';
        if (prop === Symbol.iterator) return function* () {};
        const key = `${path}.${String(prop)}`;
        if (key in overrides) return overrides[key];
        if (!cache.has(prop)) cache.set(prop, stub(key));
        return cache.get(prop);
      },
      apply(_target, _this, args) { return path.endsWith('.get') ? args[1] : stub(`${path}()`); },
      construct() { return stub(`new ${path}`) as object; },
    });
  }
  // The Codex program the person chose: a real file in its own folder. Its starts are redirected below.
  const root = nodeFs.realpathSync.native(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'unode-activated-codex-')));
  const fixtureAncestors = new Set<string>();
  for (let folder = nodePath.dirname(root); ; folder = nodePath.dirname(folder)) {
    fixtureAncestors.add(folder);
    if (nodePath.dirname(folder) === folder) break;
  }
  const binFolder = nodePath.join(root, 'bin');
  nodeFs.mkdirSync(binFolder);
  const codexExe = nodePath.join(binFolder, process.platform === 'win32' ? 'codex.exe' : 'codex');
  nodeFs.writeFileSync(codexExe, 'not a real program: its starts run the scripted fake App Server', { mode: 0o700 });
  const control = nodePath.join(binFolder, 'control.json');
  const fakeScript = nodePath.join(process.cwd(), 'src', '__tests__', 'fixtures', 'fakeCodexAppServer.cjs');
  const panels = new Map<string, { webview: { html: string }; receive?: (message: unknown) => void }>();
  const configurationListeners: Array<(event: { affectsConfiguration(key: string): boolean }) => void> = [];
  return { configurationListeners, overrides, commands, views, panels, warnings, infos, stub, codexExe, control, fakeScript, binFolder, root, fixtureAncestors };
});

const blockedProjectRead = vi.hoisted(() => ({ path: '', attempts: 0 }));
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  const readFileSync = ((file: Parameters<typeof actual.readFileSync>[0], options?: any) => {
    if (file === blockedProjectRead.path) {
      blockedProjectRead.attempts++;
      throw Object.assign(new Error('Synthetic read lock'), { code: 'EBUSY' });
    }
    return actual.readFileSync(file, options);
  }) as typeof actual.readFileSync;
  const existsSync: typeof actual.existsSync = (file) => {
    // The activation fixture models its own filesystem. Host Git markers above it are out of scope,
    // including for the tools-off reviewer's neutral folder. Git markers inside the fixture still count.
    if (typeof file === 'string' && path.basename(file) === '.git' && host.fixtureAncestors.has(path.dirname(file))) return false;
    return actual.existsSync(file);
  };
  return { ...actual, readFileSync, existsSync };
});


vi.mock('../backend/processTree', async (original) => {
  const actual = await original<typeof import('../backend/processTree')>();
  return {
    ...actual,
    async terminateChildProcessTree(proc: Parameters<typeof actual.terminateChildProcessTree>[0],
      deps?: Parameters<typeof actual.terminateChildProcessTree>[1]) {
      // This exact fixture starts no children. Observe its exit without the Windows tree-enumeration sandbox limits.
      if (proc.spawnargs[1] !== host.fakeScript || proc.spawnargs[2] !== host.control
        || proc.spawnargs[3] !== 'app-server' || proc.exitCode !== null || proc.signalCode !== null) {
        return actual.terminateChildProcessTree(proc, deps);
      }
      const exited = once(proc, 'exit');
      proc.kill();
      await exited;
      return { status: 'confirmed-stopped' } as const;
    },
  };
});

vi.mock('vscode', async () => {
  const nodeFs = await import('fs');
  const root = host.stub('vscode') as Record<PropertyKey, unknown>;
  class EventEmitter<T> {
    private listeners: ((value: T) => void)[] = [];
    event = (listener: (value: T) => void) => { this.listeners.push(listener); return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== listener); } }; };
    fire(value: T) { for (const listener of [...this.listeners]) listener(value); }
    dispose() { this.listeners = []; }
  }
  class Disposable { constructor(private readonly done?: () => void) {} dispose() { this.done?.(); } static from() { return new Disposable(); } }
  const Uri = {
    file: (fsPath: string) => ({ fsPath, scheme: 'file', path: fsPath.replace(/\\/g, '/'), toString: () => `file://${fsPath}`, with: () => Uri.file(fsPath) }),
    joinPath: (uri: { fsPath: string }, ...parts: string[]) => Uri.file(require('path').join(uri.fsPath, ...parts)),
    parse: (value: string) => Uri.file(value.replace(/^file:\/\//, '')),
  };
  const notFound = (error: unknown) => Object.assign(new Error(String(error)), { code: 'FileNotFound' });
  Object.assign(host.overrides, {
    'vscode.EventEmitter': EventEmitter, 'vscode.Disposable': Disposable, 'vscode.Uri': Uri,
    'vscode.FileType': { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    'vscode.QuickPickItemKind': { Separator: -1, Default: 0 },
    'vscode.ExtensionMode': { Production: 1, Development: 2, Test: 3 },
    'vscode.ConfigurationTarget': { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    'vscode.ViewColumn': { One: 1, Two: 2, Active: -1, Beside: -2 },
    'vscode.commands.registerCommand': (name: string, handler: (...args: unknown[]) => unknown) => {
      host.commands.set(name, handler); return new Disposable();
    },
    'vscode.window.registerWebviewViewProvider': (id: string, provider: unknown) => { host.views.set(id, provider); return new Disposable(); },
    // A webview panel (the Security panel): its HTML is kept, and the handler of its page's messages is captured.
    'vscode.window.createWebviewPanel': (viewType: string) => {
      const panel = {
        viewType,
        webview: {
          html: '', cspSource: 'test:', options: {},
          asWebviewUri: (uri: unknown) => uri,
          postMessage: () => Promise.resolve(true),
          onDidReceiveMessage: (listener: (message: unknown) => void) => { panel.receive = listener; return new Disposable(); },
        },
        receive: undefined as ((message: unknown) => void) | undefined,
        onDidDispose: () => new Disposable(),
        onDidChangeViewState: () => new Disposable(),
        reveal() {}, dispose() {},
      };
      host.panels.set(viewType, panel);
      return panel;
    },
    'vscode.workspace.onDidGrantWorkspaceTrust': () => new Disposable(),
    'vscode.workspace.onDidChangeConfiguration': (listener: (typeof host.configurationListeners)[number]) => {
      host.configurationListeners.push(listener); return new Disposable();
    },
    'vscode.workspace.isTrusted': true,
    'vscode.env.appName': 'Visual Studio Code',
    // VS Code always gives a window a session id; the run ledger's owner of a delegation is that window. Without it,
    // every delegation still active at a 5 s ownership tick read as owner-less and was marked interrupted (the
    // v0.9.102 release chain: a result that never woke the PM, only when a slow machine let a tick land mid-task).
    'vscode.env.sessionId': 'activated-flows-window',
    'vscode.workspace.fs': {
      readFile: async (uri: { fsPath: string }) => { try { return nodeFs.readFileSync(uri.fsPath); } catch (e) { throw notFound(e); } },
      writeFile: async (uri: { fsPath: string }, bytes: Uint8Array) => {
        nodeFs.mkdirSync(require('path').dirname(uri.fsPath), { recursive: true }); nodeFs.writeFileSync(uri.fsPath, bytes);
      },
      createDirectory: async (uri: { fsPath: string }) => { nodeFs.mkdirSync(uri.fsPath, { recursive: true }); },
      delete: async (uri: { fsPath: string }) => { nodeFs.rmSync(uri.fsPath, { recursive: true, force: true }); },
      stat: async (uri: { fsPath: string }) => {
        try { const s = nodeFs.statSync(uri.fsPath); return { type: s.isDirectory() ? 2 : 1, size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs }; } catch (e) { throw notFound(e); }
      },
      readDirectory: async (uri: { fsPath: string }) => {
        try { return nodeFs.readdirSync(uri.fsPath, { withFileTypes: true }).map((d) => [d.name, d.isDirectory() ? 2 : 1]); } catch (e) { throw notFound(e); }
      },
    },
  });
  return new Proxy({}, { has: () => true, get: (_target, prop) => (prop === 'then' ? undefined : root[prop]) });
});

import type { AgentConfig } from '../types';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import { bootWebviewScript, type WebviewBootResult } from '../views/__tests__/support/webviewBoot';
import { CODEX_COMMAND_CARD_WARNING, CODEX_REDIRECT_LINE, CODEX_REDIRECT_NOTE } from '../backend/codexCrossing';
import type { ExternalCliDiagnostic } from '../host/cliRuntimeHost';
import { chatHistoryKey } from '../views/chatHistory';
import { MessageBus } from '../bus/MessageBus';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const flush = async (rounds = 4) => {
  for (let round = 0; round < rounds; round++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }
};

function memento() {
  const values = new Map<string, unknown>();
  return { get: (key: string, fallback?: unknown) => (values.has(key) ? structuredClone(values.get(key)) : fallback),
    update: async (key: string, value: unknown) => { if (value === undefined) values.delete(key); else values.set(key, JSON.parse(JSON.stringify(value))); },
    keys: () => [...values.keys()], setKeysForSync() {} };
}

/* ---------------------------------------------------------------------------------------------------------------------
 * The fake App Server's script and its log: what it received from the extension, and the answers it got.
 * ------------------------------------------------------------------------------------------------------------------- */
type LogEntry = { pid: number; t?: number; event: string; argv?: string[]; message?: any; id?: string; decision?: unknown;
  cwd?: string; physicalCwd?: string; key?: string; layers?: unknown; userSentinel?: string };
const logFile = path.join(host.binFolder, 'log.jsonl');
function setScenario(scenario: { escapes: string[]; sandboxAttemptBetween: boolean; reply: string;
  sandboxAttemptCommand?: string; sandboxAttemptOutput?: string; networkContext?: boolean; escapeBeforeTurnReply?: boolean;
  finishOnEarlySteer?: boolean; startupStderr?: string; unknownConfigField?: boolean; effectiveConfig?: Record<string, unknown>;
  effectiveConfigReadFailure?: 'error' | 'exit';
  effectiveLayers?: Array<{ name: { type: 'project' }; disabledReason?: string }>;
  aliasReadback?: { projectRoot: string; userHome: string; mode: 'disabled' | 'active' | 'missing-key' };
  computerUse?: { app: string; persist: string[] }; readFile?: { path: string };
  commandReview?: { inner?: string; inners?: string[]; result: string };
  waitForReviewerAdvice?: boolean;
  failedTurn?: string;
  pauseNative?: 'waiting' | 'end';
  taskDocument?: { marker: string; assignment: string; comparison: string; older: boolean; files: string[]; dispatch: Record<string, unknown>;
    holdCoordinator?: boolean } }) {
  fs.writeFileSync(host.control, JSON.stringify({ log: logFile, scenario }));
}
const fakeLog = (): LogEntry[] => (fs.existsSync(logFile)
  ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogEntry) : []);

/* ---------------------------------------------------------------------------------------------------------------------
 * The chat on screen: the real ChatViewProvider activation registered, its page booted from the HTML it serves.
 * ------------------------------------------------------------------------------------------------------------------- */
function chatScreen(provider: { resolveWebviewView(view: unknown, ...rest: unknown[]): void }) {
  let page: WebviewBootResult | undefined;
  const queued: unknown[] = [];
  let fromPage: ((message: unknown) => void) | undefined;
  const deliver = (message: unknown) => { for (const listener of page?.listeners.message ?? []) listener({ data: message }); };
  const view = {
    visible: true,
    webview: {
      cspSource: 'test:', html: '', options: {},
      asWebviewUri: (uri: unknown) => uri,
      postMessage: (message: unknown) => { if (page) deliver(message); else queued.push(message); return Promise.resolve(true); },
      onDidReceiveMessage: (listener: (message: unknown) => void) => { fromPage = listener; return { dispose() {} }; },
    },
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
    show() {},
  };
  provider.resolveWebviewView(view, undefined, undefined);
  page = bootWebviewScript(view.webview.html);
  let sent = 0;
  const pump = async () => {
    for (const message of queued.splice(0)) deliver(message);
    while (sent < page!.postedMessages.length) fromPage?.(page!.postedMessages[sent++]);
    await flush();
  };
  const descendants = (node: any): any[] => (Array.isArray(node?.children) ? node.children : []).flatMap((child: any) => [child, ...descendants(child)]);
  const text = (node: any): string => [node?.textContent, ...(Array.isArray(node?.children) ? node.children.map(text) : [])].filter(Boolean).join(' ');
  const cards = () => (page!.elements.get('approvals') as any)?.children?.filter((node: any) => node.className === 'appr-card') ?? [];
  return {
    pump,
    transcript: () => text(page!.elements.get('transcript')),
    pressTranscript: async (label: string) => {
      await pump();
      const button = descendants(page!.elements.get('transcript')).find(node => node.textContent === label);
      expect(button, `the transcript's ${label} button`).toBeDefined();
      page!.dispatchElementEvent(button, 'click');
      await pump();
    },
    /** The approval cards on the page: their warning, their command body, their buttons. */
    cards: () => cards().map((card: any) => ({
      card,
      warning: descendants(card).find((node: any) => node.className === 'appr-warn')?.textContent ?? '',
      body: descendants(card).find((node: any) => node.className === 'appr-cmd')?.textContent ?? '',
      /** Every text on the card (v0.9.105: a tool card's name and detail are not in its command line). */
      text: text(card),
      buttons: descendants(descendants(card).find((node: any) => node.className === 'appr-actions'))
        .map((node: any) => node.textContent).filter(Boolean),
    })),
    /** The person presses a button on the first card. */
    press: async (label: string) => {
      await pump();
      const button = descendants(cards()[0]).find((node: any) => node.textContent === label);
      expect(button, `the card's ${label} button`).toBeDefined();
      page!.dispatchElementEvent(button, 'click');
      await pump();
    },
    select: async (agentId: string) => {
      await pump();
      const select = page!.elements.get('agent') as any;
      select.value = agentId;
      page!.dispatchElementEvent(select, 'change');
      await pump();
    },
    send: async (message: string) => {
      await pump();
      (page!.elements.get('input') as any).value = message;
      page!.dispatchElementEvent(page!.elements.get('send') as never, 'click');
      await pump();
    },
    stop: async () => {
      await pump();
      const stop = page!.elements.get('stop');
      expect(stop?.hidden).toBe(false);
      page!.dispatchElementEvent(stop as never, 'click');
      await pump();
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------------------
 * The window: a real temporary workspace, two Codex Solo agents saved there before the window opened, and activate().
 * ------------------------------------------------------------------------------------------------------------------- */
const base = host.root;
const project = path.join(base, 'project');
const workspace = path.join(project, 'ws');
const ancestorCases = ['absent', 'disabled', 'active', 'malformed', 'load-failure', 'read-failure', 'read-exit', 'sandbox-downgrade', 'unrelated-exit'] as const;
const outside = fs.mkdtempSync(path.join(base, 'unode-codex-outside-'));
// Flow 3's own folder, and flow 5's folder whose name is itself sensitive (design test 20a).
const granted = fs.mkdtempSync(path.join(base, 'unode-codex-granted-'));
const sensitive = fs.mkdtempSync(path.join(base, 'privatevalue-'));
// Test 20b's crew folder, the grant-failure folder (deleted before the click), and the ceiling flow's named folder.
const crewFolder = fs.mkdtempSync(path.join(base, 'unode-codex-crew-'));
const doomed = fs.mkdtempSync(path.join(base, 'unode-codex-doomed-'));
const ceilingNamed = fs.mkdtempSync(path.join(base, 'unode-codex-ceiling-'));
fs.mkdirSync(workspace, { recursive: true });
const sharedContextFixture = writeSharedProjectContext(workspace);
const extensionFolder = path.join(base, 'extension');
fs.mkdirSync(extensionFolder);
const context = {
  subscriptions: [] as { dispose(): void }[], globalState: memento(), workspaceState: memento(),
  extensionUri: { fsPath: extensionFolder }, extensionPath: extensionFolder, globalStorageUri: { fsPath: path.join(base, '.global') },
  storageUri: { fsPath: path.join(base, '.storage'), scheme: 'file' }, logUri: { fsPath: path.join(base, '.log') }, extensionMode: 3, extension: { packageJSON: {} },
  secrets: { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }) },
  asAbsolutePath: (value: string) => value, environmentVariableCollection: { replace() {}, clear() {} },
};

function codexSolo(id: string, name: string, profile?: 'ask-for-approval'): AgentConfig {
  const config = new AgentConfigBuilder().fromTemplate('solo').setProviderById('codex-cli').setId(id).setName(name).setModel('gpt-test').build();
  config.backend = 'codex';
  if (profile) config.codexPermissionProfile = profile;
  return config;
}

let screen: ReturnType<typeof chatScreen>;
let chatProvider: any;
const runningAppServers = new Set<ChildProcess>();
let workspaceAppServerStarts = 0;
const history = (agentId: string): Array<{ role: string; text: string }> => chatProvider.loadHistory(agentId) as Array<{ role: string; text: string }>;
const historyText = (agentId: string): string => history(agentId).map((message) => message.text).join('\n');

it('admits the fake CLI only outside the workspace', () => {
  const roots = { workspaceRoots: [workspace] };
  const owned = path.join(workspace, path.basename(host.codexExe));
  fs.copyFileSync(host.codexExe, owned);
  try {
    expect(resolveHostExecutable(host.codexExe, roots)).toBe(host.codexExe);
    expect(() => resolveHostExecutable(owned, roots)).toThrow(/workspace/i);
  } finally { fs.rmSync(owned, { force: true }); }
});

beforeAll(async () => {
  const roots = [workspace, project, extensionFolder];
  for (const candidate of [host.codexExe, outside, granted, sensitive, crewFolder, doomed, ceilingNamed]) {
    assertOutsideWorkspace(candidate, roots);
  }
  isolateActivatedCli(base);
  await context.globalState.update('unode.externalCliDiagnostics.v1', [{
    provider: 'codex-cli', detail: 'legacy fixture startup detail', startupFailure: 'legacy fixture startup excerpt',
  }]);
  configureActivatedCli({
    executable: host.codexExe, args: () => [host.fakeScript, host.control],
    started: (args, child, cwd) => {
      if (args[0] !== 'app-server') return;
      // The background runtime check starts from extension storage.
      if (typeof cwd === 'string' && samePath(cwd, workspace)) workspaceAppServerStarts++;
      runningAppServers.add(child);
      child.once('close', () => runningAppServers.delete(child));
    },
  });
  Object.assign(host.overrides, {
    'vscode.workspace.workspaceFolders': [{ uri: { fsPath: workspace, scheme: 'file', path: workspace, toString: () => `file://${workspace}` }, name: 'w', index: 0 }],
  });
  const declared = (JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).contributes.configuration as
    Array<{ properties: Record<string, { default?: unknown }> }> | { properties: Record<string, { default?: unknown }> });
  const defaults = new Map<string, unknown>();
  for (const block of Array.isArray(declared) ? declared : [declared]) {
    for (const [key, spec] of Object.entries(block.properties)) defaults.set(key, spec.default);
  }
  // The person's one choice: the Codex program, as Check / choose CLI saves it.
  const userValues = new Map<string, unknown>([['unode.codexCliPath', host.codexExe]]);
  host.overrides['vscode.workspace.getConfiguration'] = (section?: string) => {
    const full = (key: string) => (section ? `${section}.${key}` : key);
    return {
      get: (key: string, fallback?: unknown) => {
        const name = full(key);
        if (userValues.has(name)) return structuredClone(userValues.get(name));
        return defaults.has(name) && defaults.get(name) !== undefined ? structuredClone(defaults.get(name)) : fallback;
      },
      has: (key: string) => defaults.has(full(key)) || userValues.has(full(key)),
      inspect: (key: string) => ({ key: full(key), defaultValue: defaults.get(full(key)),
        ...(userValues.has(full(key)) ? { globalValue: userValues.get(full(key)) } : {}) }),
      update: async (key: string, value: unknown) => { if (value === undefined) userValues.delete(full(key)); else userValues.set(full(key), value); },
    };
  };
  for (const [method, list] of [['showWarningMessage', host.warnings], ['showInformationMessage', host.infos], ['showErrorMessage', host.warnings]] as const) {
    host.overrides[`vscode.window.${method}`] = vi.fn(async (text: string) => { list.push(String(text)); return undefined; });
  }
  setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
  const projectState = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  await projectState.update('unode.codexReview.noticeShown', true);
  await projectState.update('unode.codexReview.taskMessagesNoticeShown', ['codex-cli']);
  await projectState.update('unode.codexReview.preference', { model: { connectionId: 'codex-cli', modelId: 'gpt-test' } });
  await new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
    projectState).saveAgents([
    { ...codexSolo('doc-pm', 'Document PM'), role: 'pm' },
    { ...codexSolo('doc-codex', 'Document worker'), role: 'senior-dev' },
    { ...codexSolo('doc-codex-older', 'Existing document worker'), role: 'senior-dev' },
    codexSolo('solo', 'Solo'),
    codexSolo('review-demo', 'Automatic review fixture'),
    codexSolo('deleter', 'Deleter'),
    codexSolo('own-folder', 'Own folder'),
    codexSolo('context-codex-a', 'Shared context A'),
    { ...codexSolo('context-codex-b', 'Shared context B'), workingDirectory: sharedContextFixture.nested },
    codexSolo('asker', 'Asker', 'ask-for-approval'),
    codexSolo('approval-pause', 'Approval pause', 'ask-for-approval'),
    codexSolo('failed-turn-stop', 'Failed turn stop'),
    // One fresh agent per later flow, so each starts with no grant, no network and its own App Server.
    codexSolo('granter', 'Granter'),
    codexSolo('networker', 'Networker'),
    codexSolo('site-reader', 'Site reader'),
    codexSolo('keeper', 'Keeper'),
    codexSolo('crew-a', 'CrewA'),
    codexSolo('crew-b', 'CrewB'),
    codexSolo('racer', 'Racer'),
    codexSolo('failer', 'Failer'),
    codexSolo('startup-error', 'Startup error'),
    codexSolo('startup-retry', 'Startup retry'),
    codexSolo('startup-liveness', 'Startup liveness'),
    codexSolo('startup-warning', 'Startup warning'),
    codexSolo('startup-unverified', 'Startup unverified'),
    codexSolo('startup-runtime-lock', 'Startup runtime lock'),
    codexSolo('startup-unreadable', 'Startup unreadable configuration'),
    codexSolo('startup-required-config', 'Startup required configuration'),
    ...ancestorCases.map(outcome => codexSolo(`startup-ancestor-${outcome}`, `Startup ancestor ${outcome}`)),
    codexSolo('startup-dual-role-limit', 'Startup dual-role review limit'),
    ...(['junction', 'subst'] as const).map(kind => ({ ...codexSolo(`startup-alias-${kind}`, `Startup alias ${kind}`),
      workingDirectory: path.join(workspace, `alias-nested-${kind}`) })),
    codexSolo('startup-active-project', 'Startup active project'),
    codexSolo('startup-unverified-keys', 'Startup unverified trust keys'),
    // An agent with a Folder Access ceiling: Read + Write to the workspace only.
    { ...codexSolo('fenced', 'Fenced'), folderAccess: [{ path: workspace, permission: 'readwrite' as const }] },
  ]);
  const extension = await import('../extension');
  await extension.activate(context as never);
  const chat = host.views.get('unode.chat') as Parameters<typeof chatScreen>[0];
  expect(chat, 'activation registers the chat view').toBeDefined();
  chatProvider = chat;
  screen = chatScreen(chat);
  await screen.pump();
});

afterAll(async () => {
  for (const sub of context.subscriptions.splice(0)) { try { sub.dispose(); } catch { /* ignore */ } }
  await flush(20);
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* a process may still hold it */ }
});


/** The section 3 smoke escape: a shell write into a folder no grant covers, with a secret in the same command. */
const escapeCommand = () => `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Set-Content -LiteralPath '${path.join(outside, 'cmd.txt')}' -Value hi; # token=privatevalue"`;

/**
 * v0.9.105 (CI 44007091429, 44017485725): bounded by wall-clock time from the process clock, never by a count of rounds,
 * about what the 400 rounds gave; one that runs out fails here, so waits in a row cannot add up past the mutation
 * engine's 60 s per case.
 */
async function until(condition: () => boolean, deadlineMs = 30_000): Promise<void> {
  const deadline = process.hrtime.bigint() + BigInt(deadlineMs) * 1_000_000n;
  while (!condition()) {
    if (process.hrtime.bigint() >= deadline) throw new Error(`Waited ${deadlineMs / 1_000} s by the process clock for: ${condition.toString()} ${JSON.stringify({ log: fakeLog().map((e) => [e.event, e.argv?.[0], e.message?.method]), warnings: host.warnings, infos: host.infos, transcript: screen.transcript() })}`);
    await screen.pump();
  }
}

// Let startup failure exercise the shared program's once-per-window idle check before any healthy start.
describe('Codex App Server startup through activate()', () => {
  it('shows why the chosen Codex CLI exited in the chat before a task reaches it', async () => {
    const reason = "config.toml:220:23: unknown configuration field computer_use.windows.always_allowed_app_ids";
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '', startupStderr: reason });
    const before = fakeLog().length;
    try {
      const previousDiagnostics = context.globalState.get('unode.externalCliDiagnostics.v1', []);
      expect(previousDiagnostics).toContainEqual({ provider: 'codex-cli', detail: 'Codex CLI could not start' });
      await screen.select('startup-error');
      await screen.send('Start the synthetic task.');
      await until(() => fakeLog().slice(before).some(entry => entry.argv?.[0] === 'app-server'));
      const live = () => chatProvider.transcriptItems('startup-error').map((item: { text?: string }) => item.text).join('\n');
      await until(() => live().includes('Codex CLI 0.165.0 could not start: ' + reason), 8000);
      expect(live()).toContain('Fix the problem it names, or choose another Codex CLI in Settings \u2192 Providers \u2192 Codex CLI \u2192 Choose program\u2026');
      const summary = 'Codex CLI could not start. Open Settings \u2192 Providers \u2192 Codex CLI and press Check.';
      expect(historyText('startup-error')).toContain(summary);
      expect(historyText('startup-error')).not.toContain(reason);
      const saved = chatProvider.deps.state.get(chatHistoryKey('startup-error'));
      expect(JSON.stringify(saved)).toContain(summary);
      expect(JSON.stringify(saved)).not.toContain(reason);
      expect(fakeLog().slice(before).some(entry => entry.message?.method === 'turn/start')).toBe(false);
    } finally {
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
    }
  });

  it('a successful App Server start clears the same Codex program startup failure from storage', async () => {
    const reason = 'config.toml:220:23: unknown configuration field computer_use.windows.always_allowed_app_ids';
    const diagnostic = () => (context.globalState.get('unode.externalCliDiagnostics.v1', []) as ExternalCliDiagnostic[])
      .find(record => record.physical === host.codexExe);
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '', startupStderr: reason });
    try {
      if (!diagnostic()?.failureCategory) {
        await screen.select('startup-error');
        await screen.send('Start the failing synthetic task.');
        await until(() => diagnostic()?.failureCategory === 'codex-startup');
      }
      const failed = diagnostic()!;
      expect(failed).not.toHaveProperty('startupFailure');
      expect(JSON.stringify(failed)).not.toContain(reason);
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'The repaired CLI completed the task.' });
      await screen.select('startup-retry');
      await screen.send('Start the synthetic task after fixing its config.');
      await until(() => historyText('startup-retry').includes('The repaired CLI completed the task.'));
      expect(diagnostic()).toMatchObject({ programStamp: failed.programStamp, digest: failed.digest });
      expect(diagnostic()?.failureCategory).toBeUndefined();
    } finally {
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      await host.commands.get('unode.stopAllAgents')!();
    }
  });

  // These starts share the once-per-window background check with the startup failure recovery test.
  it.each([
    { id: 'startup-runtime-lock', name: '.sqlite-maintenance.lock', succeeds: true, reserved: true },
    { id: 'startup-unreadable', name: 'helper', succeeds: true, reserved: false },
    { id: 'startup-active-project', name: 'helper', succeeds: false, reserved: false, active: true },
    { id: 'startup-unverified-keys', name: 'helper', succeeds: false, reserved: false, missingKeys: true },
  ])('checks a locked ancestor input through the real start callback ($id)', async ({ id, name, succeeds, reserved, active, missingKeys }) => {
    const directory = path.join(project, '.codex');
    const file = path.join(directory, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(file, 'Nonempty synthetic input');
    blockedProjectRead.path = file;
    blockedProjectRead.attempts = 0;
    const reply = 'The synthetic start completed.';
    const pathLabel = `../.codex/${name}`;
    const failure = `Couldn’t read ${pathLabel}. UnodeAi couldn’t verify that project automation was off.`;
    const notice = `Couldn’t read ${pathLabel}. This start uses your own settings with project automation off.`;
    const beforeLog = fakeLog().length;
    const beforeWarnings = host.warnings.length;
    const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
    const trustKey = 'unode.repositoryCliTrust.v1';
    const beforeGrants = state.get(trustKey);
    setScenario({
      escapes: [], sandboxAttemptBetween: false, reply,
      effectiveConfig: missingKeys ? { projects: {} } : undefined,
      effectiveLayers: reserved ? [] : [{
        name: { type: 'project' }, ...(active ? {} : { disabledReason: 'Untrusted' }),
      }],
    });
    try {
      await screen.select(id);
      await screen.send('Start the synthetic task.');
      await until(() => historyText(id).includes(reply) || historyText(id).includes(failure));
      const events = fakeLog().slice(beforeLog);
      const launch = events.find(entry => entry.argv?.[0] === 'app-server')!;
      const trust = launch.argv!.find(arg => arg.startsWith('projects='))!;
      if (reserved) expect(trust).toContain('trust_level = "trusted"');
      else {
        const [ancestorKey] = codexProjectTrustKeys([project]);
        expect(trust).toContain(`${JSON.stringify(ancestorKey)} = { trust_level = "untrusted" }`);
        expect(trust).not.toContain('trust_level = "trusted"');
      }
      expect(events.some(entry => entry.message?.method === 'config/read')).toBe(true);
      expect(events.some(entry => entry.message?.method === 'thread/start')).toBe(succeeds);
      expect(events.some(entry => entry.message?.method === 'turn/start')).toBe(succeeds);
      expect(historyText(id).includes(reply)).toBe(succeeds);
      expect(historyText(id).includes(failure)).toBe(!succeeds);
      const notices = chatProvider.transcriptItems(id).filter((item: { text?: string }) => item.text === notice);
      expect(notices).toHaveLength(succeeds && !reserved ? 1 : 0);
      expect(blockedProjectRead.attempts).toBe(reserved ? 0 : 1);
      expect(host.warnings.slice(beforeWarnings).filter(text => text.includes('executable configuration'))).toEqual([]);
      expect(state.get(trustKey)).toEqual(beforeGrants);
    } finally {
      blockedProjectRead.path = '';
      await host.commands.get('unode.stopAllAgents')!();
      fs.unlinkSync(file);
      fs.rmdirSync(directory);
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
    }
  });

  it('names a required project config directory and refuses before launching Codex', async () => {
    const id = 'startup-required-config';
    const directory = path.join(workspace, '.codex');
    fs.mkdirSync(path.join(directory, 'config.toml'), { recursive: true });
    const beforeStarts = workspaceAppServerStarts;
    const beforeWarnings = host.warnings.length;
    try {
      await screen.select(id);
      await screen.send('Start the synthetic task.');
      await until(() => historyText(id).includes("Couldn't read .codex/config.toml. Make the file readable and start the agent again."));
      expect(workspaceAppServerStarts).toBe(beforeStarts);
      expect(host.warnings.slice(beforeWarnings).filter(text => text.includes('executable configuration'))).toEqual([]);
      expect(historyText(id)).not.toContain('This start uses your own settings');
    } finally {
      fs.rmdirSync(path.join(directory, 'config.toml'));
      fs.rmdirSync(directory);
    }
  });

  it.each(ancestorCases)(
    'requires restricted readback before using a locked configuration above the Git root (%s)', async outcome => {
      const directory = path.join(project, '.codex');
      const locked = path.join(directory, 'config.toml');
      const git = path.join(workspace, '.git');
      fs.mkdirSync(git);
      fs.mkdirSync(directory);
      fs.writeFileSync(locked, 'synthetic_setting = true');
      blockedProjectRead.path = locked;
      const before = fakeLog().length;
      const id = `startup-ancestor-${outcome}`;
      const reply = `Restricted ancestor ${outcome} completed.`;
      const success = outcome === 'absent' || outcome === 'disabled';
      const unreadable = 'Couldn’t read ../.codex/config.toml.';
      const loadFailure = outcome === 'load-failure';
      const unrelatedExit = outcome === 'unrelated-exit';
      const unrelatedDiagnostic = 'Synthetic App Server runtime library failed to load.';
      const downgrade = outcome === 'sandbox-downgrade';
      const sandboxMessage = process.platform === 'win32' ? 'Codex downgraded workspace-write to read-only.'
        : 'the host-owned sandbox profile did not win over local configuration.';
      const expected = success ? reply : downgrade ? sandboxMessage : unrelatedExit ? 'Codex CLI could not start.' : unreadable;
      setScenario({ escapes: [], reply,
        effectiveLayers: outcome === 'absent' ? []
          : [{ name: { type: 'project', ...(outcome === 'malformed' ? {} : { dotCodexFolder: directory }) },
            ...(outcome === 'active' ? {} : { disabledReason: 'Untrusted' }) }],
        ...(loadFailure ? { startupStderr: 'Could not load ../.codex/config.toml: permission denied.' } : {}),
        ...(unrelatedExit ? { startupStderr: unrelatedDiagnostic } : {}),
        ...(downgrade ? { effectiveConfig: { sandbox_mode: 'read-only' } } : {}),
        ...(outcome === 'read-failure' ? { effectiveConfigReadFailure: 'error' } : {}),
        ...(outcome === 'read-exit' ? { effectiveConfigReadFailure: 'exit' } : {}),
      });
      try {
        await screen.select(id);
        await screen.send(`Run the ${outcome} ancestor fixture.`);
        await until(() => historyText(id).includes(expected));
        const trace = fakeLog().slice(before);
        const methods = trace.map(event => event.message?.method);
        expect(methods.includes('thread/start')).toBe(success);
        expect(methods.includes('turn/start')).toBe(success);
        if (!loadFailure && !unrelatedExit) {
          expect(trace.find(event => event.message?.method === 'config/read')?.message.params)
            .toMatchObject({ cwd: workspace, includeLayers: true });
        }
        expect(historyText(id).includes(reply)).toBe(success);
        if (downgrade || unrelatedExit) expect(historyText(id)).not.toContain(unreadable);
        if (unrelatedExit) expect(chatProvider.transcriptItems(id).map((item: { text?: string }) => item.text).join('\n'))
          .toContain(unrelatedDiagnostic);
      } finally {
        blockedProjectRead.path = '';
        await host.commands.get('unode.stopAllAgents')!();
        fs.unlinkSync(locked);
        fs.rmdirSync(directory);
        fs.rmdirSync(git);
        setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      }
    });

  it('shows both recovery options for an oversized dual-role Codex home without spawning', async () => {
    const id = 'startup-dual-role-limit';
    const home = path.join(workspace, '.codex');
    const directory = path.join(home, 'plugins', 'cache');
    const helper = path.join(directory, 'project-helper');
    const previousHome = process.env.CODEX_HOME;
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(helper, Buffer.alloc(5 * 1024 * 1024 + 1));
    const before = fakeLog().length;
    const beforeWarnings = host.warnings.length;
    vi.stubEnv('CODEX_HOME', home);
    try {
      await screen.select(id);
      await screen.send('Run the synthetic oversized-home task.');
      await until(() => historyText(id).includes('Reduce the project configuration or point CODEX_HOME to a separate Codex settings folder'));
      expect(fakeLog().slice(before).some(entry => entry.argv?.[0] === 'app-server')).toBe(false);
      expect(host.warnings.slice(beforeWarnings).some(text => text.includes('executable configuration'))).toBe(false);
    } finally {
      vi.stubEnv('CODEX_HOME', previousHome);
      fs.unlinkSync(helper);
      fs.rmdirSync(directory);
      fs.rmdirSync(path.dirname(directory));
      fs.rmdirSync(home);
    }
  });

  it.runIf(process.platform === 'win32').each(['junction', 'subst'] as const)(
    'uses the user Codex source through a real %s workspace alias', async kind => {
      const nested = path.join(workspace, `alias-nested-${kind}`);
      const directory = path.join(workspace, '.codex');
      const git = path.join(workspace, '.git');
      const userHome = process.env.CODEX_HOME!;
      const projectConfig = path.join(directory, 'config.toml');
      const userConfig = path.join(userHome, 'config.toml');
      fs.mkdirSync(nested, { recursive: true });
      fs.mkdirSync(git);
      fs.mkdirSync(directory);
      fs.writeFileSync(projectConfig, `fixture_sentinel = "project-${kind}"\n`);
      fs.writeFileSync(userConfig, 'fixture_sentinel = "user-sentinel"\n');
      const alias = openWindowsCliAlias(kind, workspace, base, 'extensionCodex');
      const foldersKey = 'vscode.workspace.workspaceFolders';
      const warningKey = 'vscode.window.showWarningMessage';
      const previousFolders = host.overrides[foldersKey];
      const previousWarning = host.overrides[warningKey] as (...args: unknown[]) => unknown;
      const decision = 'Continue without project automation';
      const choice = vi.fn(async (...args: unknown[]) => args.includes(decision) ? decision : previousWarning(...args));
      host.overrides[foldersKey] = [{ uri: { fsPath: alias.opened, scheme: 'file', path: alias.opened,
        toString: () => `file://${alias.opened}` }, name: 'alias', index: 0 }];
      host.overrides[warningKey] = choice;
      const id = `startup-alias-${kind}`;
      const reply = `Codex loaded only the user source through the ${kind}.`;
      const before = fakeLog().length;
      const assignDirectory = vi.spyOn(WorktreeCoordinator.prototype, 'assignWorkingDirectory').mockResolvedValue(nested);
      setScenario({ escapes: [], reply, aliasReadback: { projectRoot: workspace, userHome, mode: 'disabled' } });
      try {
        await screen.select(id);
        await screen.send(`Run through the ${kind}.`);
        await until(() => historyText(id).includes(reply));
        expect(choice.mock.calls.filter(args => args.includes(decision))).toHaveLength(1);
        const trace = fakeLog().slice(before);
        const readback = trace.find(row => row.event === 'alias-effective');
        if (!readback?.physicalCwd || !readback.key) throw new Error('The fixture did not identify its effective project');
        expect(readback).toMatchObject({ userSentinel: 'user-sentinel', layers: [
          { name: { type: 'user' } }, { name: { type: 'project', dotCodexFolder: directory }, disabledReason: 'Untrusted' },
        ] });
        expect(readback).not.toHaveProperty('projectSentinel');
        expect(samePath(readback.physicalCwd, nested)).toBe(true);
        expect(samePath(readback.key, workspace)).toBe(true);
        expect(samePath(fs.realpathSync.native(path.join(alias.opened, `alias-nested-${kind}`)), nested)).toBe(true);
        expect(trace.some(row => row.message?.method === 'turn/start')).toBe(true);
        console.info('workspace alias readback', JSON.stringify({ cli: 'codex', kind, opened: alias.opened,
          cwd: readback.cwd, projectRoot: workspace, physicalCwd: readback.physicalCwd, layers: readback.layers,
          userSentinel: readback.userSentinel }));
      } finally {
        assignDirectory.mockRestore();
        await host.commands.get('unode.stopAllAgents')!();
        host.overrides[foldersKey] = previousFolders;
        host.overrides[warningKey] = previousWarning;
        alias.dispose();
        fs.unlinkSync(userConfig);
        fs.unlinkSync(projectConfig);
        fs.rmdirSync(directory);
        fs.rmdirSync(git);
        setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      }
    },
  );

  it('starts a turn after the Codex CLI warns about an unknown config field', async () => {
    const agentId = 'startup-warning';
    const reply = 'The CLI started with the unknown config field.';
    const before = fakeLog().length;
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply, unknownConfigField: true });
    try {
      await screen.select(agentId);
      await screen.send('Start with an unrecognized setting in the synthetic Codex config.');
      await until(() => {
        const history = historyText(agentId);
        return history.includes(reply) || history.includes('unknown configuration field');
      });
      const events = fakeLog().slice(before);
      const launch = events.find(entry => entry.argv?.[0] === 'app-server');
      expect(launch?.argv).toEqual(expect.arrayContaining(['app-server', '--stdio']));
      expect(launch?.argv).not.toContain('--strict-config');
      expect(events.some(entry => entry.message?.method === 'turn/start')).toBe(true);
      expect(historyText(agentId)).toContain(reply);
    } finally {
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      await host.commands.get('unode.stopAllAgents')!();
    }
  });

  it('refuses a turn when the App Server does not report the host sandbox network value', async () => {
    const agentId = 'startup-unverified';
    const reason = 'the host-owned sandbox network setting did not win';
    const reply = 'The CLI used the unverified config.';
    const before = fakeLog().length;
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply, unknownConfigField: true,
      effectiveConfig: { sandbox_workspace_write: {} } });
    try {
      await screen.select(agentId);
      await screen.send('Start with an unverified sandbox network setting.');
      await until(() => {
        const history = historyText(agentId);
        return history.includes(reason) || history.includes(reply) || history.includes('unrecognized configuration setting');
      });
      const methods = fakeLog().slice(before).map(entry => entry.message?.method);
      expect(methods).toContain('config/read');
      expect(methods).not.toContain('thread/start');
      expect(methods).not.toContain('turn/start');
      expect(historyText(agentId)).toContain(reason);
    } finally {
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      await host.commands.get('unode.stopAllAgents')!();
    }
  });

});

it('keeps the Codex error in Chat when the person presses Stop during the failed turn', async () => {
  const id = 'failed-turn-stop';
  const error = 'Fixture Codex could not finish the turn.';
  const before = fakeLog().length;
  setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '', failedTurn: error });
  try {
    await screen.select(id);
    await screen.send('Start the failing fixture turn.');
    await until(() => fakeLog().slice(before).some(entry => entry.message?.method === 'turn/interrupt')
      && chatProvider.turnPhases.get(id)?.providerStopping === true, 10_000);
    await screen.stop();
    await until(() => historyText(id).includes('Stopped by user.'), 10_000);
    expect(historyText(id)).toContain(`Codex reported: ${error}`);
  } finally {
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
    await host.commands.get('unode.stopAllAgents')!();
  }
});

it('reviews automatically through the granted tools-off Codex CLI, shows notice once, and turns off from chat', async () => {
  fs.writeFileSync(path.join(workspace, 'review.txt'), 'fixture');
  // A delete outside the project is never accepted ahead of the check, so the reviewer is asked. Nothing here runs it.
  const outsideItem = path.join(base, 'review-item.txt');
  fs.writeFileSync(outsideItem, 'fixture');
  const fileInfo = process.platform === 'win32'
    ? 'Microsoft.PowerShell.Management\\Get-Item -LiteralPath FileSystem::review.txt' : '/usr/bin/stat -- review.txt';
  const inner = `${fileInfo}; ` + (process.platform === 'win32' ? `Remove-Item -LiteralPath ${outsideItem}` : `/bin/rm -- ${outsideItem}`);
  const shell = path.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const wrap = (body: string) => process.platform === 'win32'
    ? '"' + shell + '" -NoProfile -Command ' + "'" + body + "'" : "/bin/sh -c '" + body + "'";
  const command = wrap(inner);
  const before = fakeLog().length;
  const reviews = () => fakeLog().slice(before).filter(entry => entry.event === 'review');
  const notice = 'Codex CLI (gpt-test) receives the proposed action, facts about it, text from files it uses, and your task messages. This provider can be different from the one running the agent. This uses your ChatGPT plan quota.';
  expect(chatProvider.postRuntimeNoticeOnce('review-demo', 'codex-review:task-messages:codex-cli', 'Earlier command-check notice.')).toBe(true);
  const postNotice = chatProvider.postRuntimeNoticeOnce.bind(chatProvider);
  const noticeOrder: number[] = [];
  const posting = vi.spyOn(chatProvider, 'postRuntimeNoticeOnce').mockImplementation((...args: unknown[]) => {
    if (args[1] === 'codex-review:file-text:codex-cli') noticeOrder.push(reviews().length);
    return postNotice(...args);
  });
  try {
    await screen.select('review-demo');
    for (const [reply, result] of [
      ['The reviewer asked.', '{"decision":"ask","reason":"uncertain"}'],
      ['The reviewer allowed.', '{"decision":"allow"}'],
    ]) {
      setScenario({ escapes: [command, command], sandboxAttemptBetween: false, reply, commandReview: { inner, result } });
      await screen.send('Inspect review.txt in the project.');
      if (result.includes('"ask"')) {
        await until(() => screen.cards().length === 1);
        await screen.press('Allow once');
      }
      await until(() => historyText('review-demo').includes(reply));
    }
    expect(reviews()).toHaveLength(2);
    expect(reviews()[0].argv).toEqual(expect.arrayContaining([
      '--ephemeral', '--ignore-user-config', 'shell_tool', 'unified_exec', '--model', 'gpt-test', 'model_reasoning_effort="low"',
    ]));
    expect(reviews()[0].message.cwd).not.toBe(workspace);
    expect(JSON.parse(reviews()[0].message.input.split('\n\n').at(-1))).toMatchObject({
      proposal: { command, cwd: workspace }, currentRequestId: expect.any(String),
      taskMessages: [expect.objectContaining({ text: 'Inspect review.txt in the project.' })],
    });
    expect(noticeOrder).toEqual([0]);
    expect(history('review-demo').filter(entry => entry.text === notice)).toHaveLength(1);
    expect(host.warnings.filter(message => message.startsWith('Allow this AI to check commands?'))).toEqual([]);
    expect(new RootScopedWorkspaceState(context.workspaceState as never, workspace)
      .get('unode.codexReview.fileTextNoticeShown')).toEqual(['codex-cli']);
    expect(fakeLog().slice(before).filter(entry => entry.event === 'answer').map(entry => entry.decision))
      .toEqual(['decline', 'accept', 'decline', 'accept']);
    await host.commands.get('unode.showDashboard')!();
    await vi.waitFor(() => expect(host.panels.get('unodeDashboard')?.webview.html)
      .toContain('AI command checks · Plan usage (included above)'));
    const advice = 'Use the local copy.';
    const returned = { inner, result: JSON.stringify({ decision: 'return-to-agent', advice }) };
    const commandStart = fakeLog().length;
    setScenario({ escapes: [command, command], sandboxAttemptBetween: false, reply: 'The reviewer returned the command.',
      commandReview: returned, waitForReviewerAdvice: true });
    await screen.send('Inspect the fixture metadata again.');
    await until(() => historyText('review-demo').includes('The reviewer returned the command.'));
    const commandEvents = fakeLog().slice(commandStart);
    expect(commandEvents.filter(entry => entry.event === 'answer').map(entry => entry.decision)).toEqual(['decline', 'decline']);
    const commandAdvice = commandEvents.filter(entry => entry.message?.method === 'turn/steer')
      .flatMap(entry => (entry.message.params.input ?? []).map((item: { text?: string }) => item.text ?? ''))
      .find(text => text.includes(advice));
    expect(commandAdvice).toContain('Approval reviewer advice');
    expect(commandAdvice).not.toMatch(/user did not approve|not approved by the user/i);
    expect(screen.cards()).toHaveLength(0);

    const target = path.join(base, 'review-outside.txt');
    fs.writeFileSync(target, 'Outside fixture contents.');
    const readStart = fakeLog().length;
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'The reviewer returned the read.',
      commandReview: returned, readFile: { path: target } });
    await screen.send('Read the outside fixture.');
    await until(() => historyText('review-demo').includes('The reviewer returned the read.'));
    const read = fakeLog().slice(readStart).find(entry => entry.event === 'answer' && entry.id === 'read-file-1')?.result;
    expect(read).toMatchObject({ success: false });
    const readAdvice = JSON.stringify(read);
    expect(readAdvice).toContain(advice);
    expect(readAdvice).not.toMatch(/user did not approve|not approved by the user|Outside fixture contents/i);
    expect(screen.cards()).toHaveLength(0);
    await screen.pressTranscript('Turn off');
    setScenario({ escapes: [command, command], sandboxAttemptBetween: false, reply: 'A card after turning off.',
      commandReview: { inner, result: '{"decision":"allow"}' } });
    await screen.send('Check review.txt again.');
    await until(() => screen.cards().length === 1);
    expect(reviews()).toHaveLength(4);
    await screen.press('Deny');
    await until(() => historyText('review-demo').includes('A card after turning off.'));
    await host.commands.get('unode.showSecurity')!();
    const security = host.panels.get('unode.security')!;
    await vi.waitFor(() => expect(security.webview.html).toContain('Automatic review is off'));
    security.receive?.({ command: 'setCodexReviewEnabled', enabled: true });
    await vi.waitFor(() => expect(security.webview.html).toContain('Automatic review is on'));
    // What a Claude member may run without being asked is accepted at the first request here too.
    const quietStart = fakeLog().length;
    setScenario({ escapes: [wrap(fileInfo)], sandboxAttemptBetween: false, reply: 'No check was needed.' });
    await screen.send('Inspect the file in the project.');
    await until(() => historyText('review-demo').includes('No check was needed.'));
    expect(fakeLog().slice(quietStart).filter(entry => entry.event === 'answer').map(entry => entry.decision)).toEqual(['accept']);
    expect(reviews()).toHaveLength(4);
    expect(screen.cards()).toHaveLength(0);
  } finally {
    posting.mockRestore();
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
    await host.commands.get('unode.stopAllAgents')!();
  }
});

/** What a Codex member gets from the activated extension while Commands is Automatic: the checks of every other member. */
describe.runIf(process.platform === 'win32')('Codex deletes through activate()', () => {
  const shell = path.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').replaceAll('\\', '\\\\');
  const wrap = (inner: string) => '"' + shell + '" -Command ' + "'" + inner + "'";
  const windowKey = 'vscode.window.showWarningMessage';
  /** One turn that asks for each command in order. */
  const turn = async (inners: string[], result: string, reply: string, sandboxAttemptBetween = false) => {
    const before = fakeLog().length;
    setScenario({ escapes: inners.map(wrap), sandboxAttemptBetween, reply, commandReview: { inners, result } });
    await screen.select('deleter');
    await screen.send('Clean up the drafts of this task.');
    await until(() => historyText('deleter').includes(reply) || screen.cards().length > 0);
    const log = fakeLog().slice(before);
    return { decisions: log.filter(entry => entry.event === 'answer').map(entry => entry.decision),
      reviews: log.filter(entry => entry.event === 'review').map(entry => JSON.parse(entry.message.input.split('\n\n').at(-1))),
      cards: screen.cards().map((card: { text: string }) => card.text) };
  };
  const setCommands = async (value: string | undefined) => {
    await (host.overrides['vscode.workspace.getConfiguration'] as (section: string) => { update(key: string, value: unknown): Promise<void> })('unode')
      .update('commandApproval', value);
    for (const listener of host.configurationListeners) {
      listener({ affectsConfiguration: (key: string) => key === 'unode' || key === 'unode.commandApproval' });
    }
    await flush();
  };
  const draftRepository = (name: string) => {
    const repository = path.join(workspace, name);
    fs.mkdirSync(path.join(repository, 'drafts'), { recursive: true });
    execFileSync('git', ['init', '-q', repository]);
    fs.writeFileSync(path.join(repository, 'drafts', 'new.txt'), 'never committed');
    return 'Remove-Item -LiteralPath ' + name + '/drafts -Recurse -Force';
  };

  it('sends a folder with uncommitted work to the checking AI first', async () => {
    const seen = await turn([draftRepository('draft-repository')], '{"decision":"allow"}', 'The uncommitted drafts were checked.');
    expect(seen).toMatchObject({ decisions: ['accept'], cards: [] });
    expect(seen.reviews).toHaveLength(1);
    expect(JSON.stringify(seen.reviews[0].facts)).toContain('new.txt');
  });

  it('deletes direct files of a project folder without a question, as for a Claude member', async () => {
    const folder = path.join(workspace, 'older-notes');
    fs.mkdirSync(folder);
    for (const name of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(folder, name), 'keep');
    const previous = host.overrides[windowKey] as (...args: unknown[]) => unknown;
    const windows: string[] = [];
    host.overrides[windowKey] = async (...args: unknown[]) => {
      if (!String(args[0]).startsWith('Deleter wants to delete files in older-notes.')) return previous(...args);
      windows.push(String(args[0]));
      return undefined;
    };
    try {
      const seen = await turn(['a.txt', 'b.txt', 'c.txt'].map(name => 'Remove-Item -LiteralPath older-notes/' + name + ' -Force'),
        '{"decision":"ask","reason":"These notes may be needed."}', 'The notes were handled.');
      expect(seen).toMatchObject({ decisions: ['accept', 'accept', 'accept'], reviews: [], cards: [] });
      expect(windows).toEqual([]);
    } finally { host.overrides[windowKey] = previous; }
  });

  it('tells the checking AI that a member deletes in the temporary folder of its own task', async () => {
    const folders = path.join(workspace, '.unode', 'tmp');
    const earlier = new Set(fs.existsSync(folders) ? fs.readdirSync(folders) : []);
    await screen.select('own-folder');
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'The task folder is ready.' });
    await screen.send('Prepare the archive.');
    await until(() => historyText('own-folder').includes('The task folder is ready.'));
    const [name] = fs.readdirSync(folders).filter(entry => !earlier.has(entry));
    fs.mkdirSync(path.join(folders, name, 'unpacked'));
    const command = 'Remove-Item -LiteralPath .unode/tmp/' + name + '/unpacked -Recurse -Force';
    const before = fakeLog().length;
    setScenario({ escapes: [wrap(command), wrap(command)], sandboxAttemptBetween: true, reply: 'The archive is cleaned up.',
      commandReview: { inner: command, result: '{"decision":"allow"}' } });
    await screen.send('Clean up the archive.');
    await until(() => historyText('own-folder').includes('The archive is cleaned up.') || screen.cards().length > 0);
    const log = fakeLog().slice(before);
    expect(screen.cards()).toEqual([]);
    expect(log.filter(entry => entry.event === 'answer').map(entry => entry.decision)).toEqual(['decline', 'accept']);
    const reviews = log.filter(entry => entry.event === 'review');
    expect(reviews).toHaveLength(1);
    expect(JSON.parse(reviews[0].message.input.split('\n\n').at(-1)).facts).toMatchObject({ ownTemporaryDeleteTargets: true });
  });

  it('asks the person as before while Commands is not Automatic, from the next request on', async () => {
    const command = draftRepository('asked-repository');
    try {
      await setCommands('allowlist');
      const asked = await turn([command], '{"decision":"allow"}', 'The person was asked.');
      expect(asked).toMatchObject({ decisions: [], reviews: [] });
      expect(asked.cards).toHaveLength(1);
      await screen.press('Deny');
      await until(() => historyText('deleter').includes('The person was asked.'));
    } finally { await setCommands(undefined); }
    const checked = await turn([command], '{"decision":"allow"}', 'Automatic again.');
    expect(checked).toMatchObject({ decisions: ['accept'], cards: [] });
    expect(checked.reviews).toHaveLength(1);
  });
});

describe.runIf(process.platform === 'win32')('v0.9.102 Codex sandbox crossings through activate(): sandbox first, then the person', () => {
  it('ends Workbench working time on a pre-ready exit and sends only the retry', async () => {
    const agentId = 'startup-liveness';
    const failedTask = 'Run the task before the synthetic startup failure.';
    const retryTask = 'Run the task with the repaired App Server.';
    const reason = 'config.toml:17:3: invalid synthetic setting';
    const send = vi.spyOn(MessageBus.prototype, 'send');
    const liveness = () => chatProvider.projectionForTests().liveness;
    const before = fakeLog().length;
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '', startupStderr: reason });
    try {
      await screen.select(agentId);
      await screen.send(failedTask);
      await until(() => chatProvider.transcriptItems(agentId).some((item: { text?: string }) =>
        item.text?.includes('could not start: ' + reason)), 8000);
      await screen.pump();
      expect(liveness().runningAgentIds).not.toContain(agentId);
      expect(liveness().turnStartedAt).not.toHaveProperty(agentId);
      expect(fakeLog().slice(before).some(entry => entry.message?.method === 'turn/start')).toBe(false);

      const request = send.mock.results.find(result => result.type === 'return'
        && result.value.to === agentId && result.value.payload.instruction === failedTask)?.value;
      expect(request).toBeDefined();
      const failures = () => send.mock.results.filter(result => result.type === 'return'
        && result.value.from === agentId && result.value.type === 'system.error').map(result => result.value);
      expect(failures()).toEqual([expect.objectContaining({
        correlationId: request?.correlationId ?? request?.id,
        payload: expect.objectContaining({ metadata: expect.objectContaining({ startRefused: true }) }),
      })]);

      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'The repaired App Server answered.' });
      await screen.send(retryTask);
      await until(() => historyText(agentId).includes('The repaired App Server answered.'));
      const turns = fakeLog().slice(before).filter(entry => entry.message?.method === 'turn/start');
      expect(turns).toHaveLength(1);
      expect(JSON.stringify(turns[0].message.params.input)).toContain(retryTask);
      expect(failures()).toHaveLength(1);
    } finally {
      send.mockRestore();
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      await host.commands.get('unode.stopAllAgents')!();
    }
  });

  // Codex's audit of db06e059, finding 2: the escape reached the host before the answer carrying the turn's id; the chat
  // said the sandbox-first note was sent, but it was never sent. It is held until the id arrives, then sent on that turn.
  it('Approve for me, the escape before the turn\'s id: the sandbox-first note is still sent on that turn, after the decline', async () => {
    const command = escapeCommand();
    setScenario({ escapes: [command], sandboxAttemptBetween: false, reply: 'Early: I will try inside the sandbox.',
      escapeBeforeTurnReply: true, finishOnEarlySteer: true });
    const before = fakeLog().length;
    await screen.select('solo');
    await screen.send(`Using a shell command, create early.txt containing hi in ${outside}.`);
    await until(() => historyText('solo').includes('Early: I will try inside the sandbox.'));
    const steers = () => fakeLog().slice(before).filter((entry) => entry.event === 'received' && entry.message?.method === 'turn/steer');
    const log = fakeLog().slice(before);
    expect(log.filter((entry) => entry.event === 'answer')).toEqual([expect.objectContaining({ id: 'escape-1', decision: 'decline' })]);
    expect(steers()).toHaveLength(1);
    expect(steers()[0].message.params).toMatchObject({ expectedTurnId: 'turn-1', input: [{ type: 'text', text: CODEX_REDIRECT_NOTE }] });
    const indexOf = (predicate: (entry: LogEntry) => boolean) => log.findIndex(predicate);
    expect(indexOf((e) => e.event === 'answer' && e.id === 'escape-1')).toBeLessThan(indexOf((e) => e.message?.method === 'turn/steer'));
    expect(historyText('solo') + screen.transcript()).toContain(CODEX_REDIRECT_LINE);
  });

  it('Approve for me: the first escape is declined with the sandbox-first note; asked again after a sandbox failure, it is the card, and Deny declines it', async () => {
    const command = escapeCommand();
    setScenario({ escapes: [command, command], sandboxAttemptBetween: true, reply: 'The folder is not writable; I did not create cmd.txt.' });
    const before = fakeLog().length;
    await screen.select('solo');
    await screen.send(`Using a shell command, create cmd.txt containing hi in ${outside}.`);
    await until(() => screen.cards().length > 0);
    const log = fakeLog().slice(before);
    const answers = log.filter((entry) => entry.event === 'answer');
    // The first escape: declined, then the note on the same turn; nothing was accepted.
    expect(answers, JSON.stringify({ log: log.map((e) => [e.event, e.message?.method, e.id, e.decision]), warnings: host.warnings, history: historyText('solo') }))
      .toEqual([expect.objectContaining({ id: 'escape-1', decision: 'decline' })]);
    const steers = log.filter((entry) => entry.event === 'received' && entry.message?.method === 'turn/steer');
    expect(steers).toHaveLength(1);
    expect(steers[0].message.params).toMatchObject({ expectedTurnId: 'turn-1', input: [{ type: 'text', text: CODEX_REDIRECT_NOTE }] });
    const indexOf = (predicate: (entry: LogEntry) => boolean) => log.findIndex(predicate);
    expect(indexOf((e) => e.event === 'answer' && e.id === 'escape-1')).toBeLessThan(indexOf((e) => e.message?.method === 'turn/steer'));
    expect(historyText('solo') + screen.transcript()).toContain(CODEX_REDIRECT_LINE);

    // The second escape is a card on the page: the exact command, the outside-run warning, and two choices.
    const [card] = screen.cards();
    expect(card.body.startsWith(command)).toBe(true);
    expect(card.warning).toBe(`${NO_AI_ANSWER}\n\n${CODEX_COMMAND_CARD_WARNING}`);
    expect(card.text).toContain('Codex asked to run outside its sandbox.');
    expect(card.text).toContain(`Locations named in the command: ${path.join(outside, 'cmd.txt')}.`);
    const summary = card.text.indexOf('Stated purpose: The folder is outside the writable workspace.');
    expect(summary).toBeGreaterThanOrEqual(0);
    expect(card.text.indexOf(command)).toBeGreaterThan(summary);
    // The command's target is inside the inline -Command script, so the folder comes from what the person's own message
    // named: exactly that physical folder, and never the program's own folder (C:\Windows\System32\...).
    expect(card.buttons).toEqual(['Allow once', `Grant ${outside} Read + Write to your team for this session, then run once`, 'Deny']);
    expect(card.buttons.join(' ')).not.toMatch(/System32/i);
    expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer' && entry.id === 'escape-2')).toEqual([]);

    await screen.press('Deny');
    await until(() => historyText('solo').includes('The folder is not writable'));
    const after = fakeLog().slice(before);
    expect(after.filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision]))
      .toEqual([['escape-1', 'decline'], ['escape-2', 'decline']]);
    expect(after.some((entry) => entry.event === 'answer' && entry.decision === 'accept')).toBe(false);
    expect(fs.existsSync(path.join(outside, 'cmd.txt'))).toBe(false);
    // The card's kept record: the program and the choice, nothing of the command.
    const records = history('solo').filter((message) => /^Codex command \(/.test(message.text));
    expect(records.map((message) => message.text), historyText('solo')).toEqual([expect.stringMatching(/^Codex command \(powershell\): declined at \d\d:\d\d\.$/)]);
    expect(records[0].text).not.toContain('privatevalue');
    expect(records[0].text).not.toContain(outside);
    expect(screen.cards()).toEqual([]);
  });

  it('Ask for approval: the same escape is the card at once, with no note', async () => {
    const command = escapeCommand();
    setScenario({ escapes: [command], sandboxAttemptBetween: false, reply: 'I did not create cmd.txt.' });
    const before = fakeLog().length;
    await screen.select('asker');
    await screen.send(`Using a shell command, create cmd.txt containing hi in ${outside}.`);
    await until(() => screen.cards().length > 0);
    const [card] = screen.cards();
    expect(card?.body.startsWith(command), JSON.stringify({ log: fakeLog().slice(before).map((e) => [e.event, e.message?.method, e.id]), warnings: host.warnings })).toBe(true);
    expect(card.warning).toBe(`The command may touch credentials.\n\n${CODEX_COMMAND_CARD_WARNING}`);
    expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer')).toEqual([]);
    await screen.press('Deny');
    await until(() => historyText('asker').includes('I did not create cmd.txt.'));
    const log = fakeLog().slice(before);
    expect(log.filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision])).toEqual([['escape-1', 'decline']]);
    expect(log.filter((entry) => entry.event === 'received' && entry.message?.method === 'turn/steer')).toEqual([]);
    expect(historyText('asker')).not.toContain(CODEX_REDIRECT_LINE);
    expect(fs.existsSync(path.join(outside, 'cmd.txt'))).toBe(false);
  });

  it('offers the Ask migration before the choice and removes the option after acceptance', async () => {
    const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
    const key = 'unode.approvalReview.askMigration.v1';
    const offer = 'vscode.window.showInformationMessage';
    const pick = 'vscode.window.showQuickPick';
    const createPicker = 'vscode.window.createQuickPick';
    const originalOffer = host.overrides[offer];
    const originalPick = host.overrides[pick];
    const originalPicker = host.overrides[createPicker];
    let selectRules!: (choice: string) => void;
    const selected = new Promise<string>(resolve => { selectRules = resolve; });
    const asked = vi.fn(async () => selected);
    type Row = { label: string };
    const openedRows = vi.fn<(labels: string[]) => void>();
    host.overrides[offer] = asked;
    host.overrides[pick] = async (rows: Row[]) => rows.find(row => row.label === 'This project');
    host.overrides[createPicker] = () => {
      let accept: () => void;
      let hide: () => void;
      return {
        items: [] as Row[], selectedItems: [] as Row[], dispose() {},
        onDidAccept: (listener: () => void) => { accept = listener; },
        onDidHide: (listener: () => void) => { hide = listener; },
        show() {
          openedRows(this.items.map(row => row.label));
          this.selectedItems = this.items.filter(row => row.label === 'Review changes to Ask for approval');
          if (this.selectedItems.length) accept();
          else hide();
        },
      };
    };
    try {
      await host.commands.get('unode.showSecurity')!();
      const panel = host.panels.get('unode.security')!;
      panel.receive?.({ command: 'pickCodexReviewer' });
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      expect(state.get(key)).toBeUndefined();
      selectRules('Use new approval rules');
      await vi.waitFor(() => expect(state.get(key)).toBe('updated'));
      panel.receive?.({ command: 'pickCodexReviewer' });
      await vi.waitFor(() => expect(openedRows).toHaveBeenCalledTimes(2));
      expect(openedRows.mock.calls[1][0]).not.toContain('Review changes to Ask for approval');
      expect(asked).toHaveBeenCalledOnce();
    } finally {
      selectRules('Use new approval rules');
      host.overrides[offer] = originalOffer;
      host.overrides[pick] = originalPick;
      host.overrides[createPicker] = originalPicker;
    }
  });

  it('resumes the ended approval from the real Codex card and receives one exact fixture result', async () => {
    const command = escapeCommand();
    const scenario = { escapes: [command, command], sandboxAttemptBetween: false, reply: 'The native command returned.' };
    setScenario({ ...scenario, pauseNative: 'waiting' });
    const before = fakeLog().length;
    try {
      await screen.select('approval-pause');
      await screen.send('Run the native fixture command.');
      await until(() => fakeLog().slice(before).some(entry => entry.message?.method === 'turn/start')
        && screen.cards().some(card => card.buttons.includes('Allow once')));
      setScenario({ ...scenario, pauseNative: 'end' });
      await until(() => screen.cards().some(card => card.buttons.includes('Run and continue')));
      await screen.press('Run and continue');
      await until(() => historyText('approval-pause').includes('The native command returned.'));
      const entries = fakeLog().slice(before);
      expect(entries.filter(entry => entry.event === 'answer').map(entry => [entry.id, entry.decision])).toEqual([['escape-2', 'accept']]);
      expect(entries.filter(entry => entry.message?.method === 'turn/start')).toHaveLength(2);
      expect(screen.transcript()).toContain('Output from the exact native fixture command.');
      expect(screen.cards()).toEqual([]);
    } finally {
      setScenario({ escapes: [], sandboxAttemptBetween: false, reply: '' });
      await host.commands.get('unode.stopAllAgents')!();
    }
  });
});

/** The fake reviewer exits without an answer. The value in the command no longer keeps it from being asked. */
const NO_AI_ANSWER = 'The AI check stopped before answering, so this one is yours to decide. If this keeps happening, check that Claude Code or Codex is signed in.';
/** A shell write into a folder, as App Server 0.165 transports it from Windows PowerShell. */
const writeInto = (folder: string, secret = 'token=privatevalue') => `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Set-Content -LiteralPath '${path.join(folder, 'cmd.txt')}' -Value hi; # ${secret}"`;
/** A download, as App Server 0.165 transports it: no file path anywhere in it. */
const download = (target = 'https://example.com') => `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Invoke-WebRequest -UseBasicParsing -Uri '${target}' -OutFile page.html"`;
const NETWORK_FAILURE = 'Invoke-WebRequest : 无法连接到远程服务器';
/** Measured in the Windows sandbox with network off (Codex 0.165, 2026-11-12), as PowerShell 5.1 wraps native stderr. */
const NPM_NETWORK_FAILURE = 'npm : npm error code EACCES\r\n    + CategoryInfo          : NotSpecified: (npm error code EACCES:String) [], RemoteException\r\n'
  + '    + FullyQualifiedErrorId : NativeCommandError\r\nnpm error errno EACCES\r\n'
  + "npm error FetchError: request to https://registry.npmjs.org/left-pad failed, reason: \r\nnpm error   code: 'EACCES',";
const NODE_NETWORK_FAILURE = 'node:internal/process/promises:332\r\n    triggerUncaughtException(err, true /* fromPromise */);\r\n'
  + 'TypeError: fetch failed\r\n    at node:internal/deps/undici/undici:13181:23 {\r\n  [cause]: AggregateError [EACCES]: \r\n'
  + '      at internalConnectMultiple (node:net:1193:18)';
const NPM_CERTIFICATE_FAILURE = 'npm error code CERT_HAS_EXPIRED\r\nnpm error FetchError: request to https://registry.npmjs.org/left-pad failed, reason: certificate has expired';
const GRANT_NOTICE = 'Read + Write file access granted for this session.';
const sameFolder = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
/** The newest sandbox policy the fake App Server received on a turn start. */
const lastTurnPolicy = (since: number) => fakeLog().slice(since)
  .filter((entry) => entry.event === 'received' && entry.message?.method === 'turn/start').at(-1)?.message.params.sandboxPolicy;

// The Codex program the extension resolves is a Windows executable in the field; these flows run on Windows.
describe.runIf(process.platform === 'win32')('v0.9.102 Codex card choices through activate(): a lasting grant, network for the session, a sensitive folder', () => {
  it('Grant then run once: the folder is granted first, only then is the command accepted, and the next turn\'s sandbox can write there', async () => {
    const command = writeInto(granted);
    setScenario({ escapes: [command, command], sandboxAttemptBetween: true, reply: 'Created cmd.txt.' });
    const before = fakeLog().length;
    await screen.select('granter');
    await screen.send(`Using a shell command, create cmd.txt containing hi in ${granted}.`);
    await until(() => screen.cards().length > 0);
    const grantLabel = `Grant ${granted} Read + Write to your team for this session, then run once`;
    expect(screen.cards()[0].buttons, JSON.stringify(fakeLog().slice(before).map((e) => [e.event, e.message?.method, e.id, e.decision])))
      .toEqual(['Allow once', grantLabel, 'Deny']);
    // Nothing is accepted before the person's click.
    expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision])).toEqual([['escape-1', 'decline']]);
    expect(pathGrantId(await securityPage(), granted)).toBeUndefined();
    await screen.press(grantLabel);
    await until(() => historyText('granter').includes('Created cmd.txt.'));
    // The Security page, open before the choice, lists the grant with no Refresh and no reopening.
    await until(() => pathGrantId(openSecurityHtml(), granted) !== undefined);
    expect(pathGrantId(openSecurityHtml(), granted)).toBeDefined();
    const log = fakeLog().slice(before);
    const accept = log.find((entry) => entry.event === 'answer' && entry.id === 'escape-2');
    expect(accept?.decision).toBe('accept');
    // The grant is made first: its notice is in the chat no later than the accept reached App Server.
    const notice = history('granter').find((message) => message.text.startsWith(GRANT_NOTICE)) as { text: string; ts: string } | undefined;
    expect(notice, historyText('granter')).toBeDefined();
    expect(Date.parse(notice!.ts)).toBeLessThanOrEqual(accept!.t!);
    expect(notice!.text).not.toContain(granted);
    // The card's kept record: run once, outside the sandbox, and nothing of the command or its folder.
    const records = history('granter').filter((message) => /^Codex command \(/.test(message.text));
    expect(records.map((message) => message.text)).toEqual([expect.stringMatching(/^Codex command \(powershell\): grant folder, then run once at \d\d:\d\d, outside the sandbox\.$/)]);
    expect(records[0].text).not.toContain('privatevalue');
    expect(records[0].text).not.toContain(granted);

    // The next turn: the sandbox it starts with can write in the granted folder, so no escape is needed there.
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'Next turn done.' });
    const nextTurn = fakeLog().length;
    await screen.send('Thanks. Anything else?');
    await until(() => historyText('granter').includes('Next turn done.'));
    const policy = lastTurnPolicy(nextTurn);
    expect(policy?.type, JSON.stringify({ log: fakeLog().slice(nextTurn).map((e) => [e.pid, e.event, e.message?.method, e.argv?.[0]]), history: history('granter').slice(-6), warnings: host.warnings.slice(-5), infos: host.infos.slice(-5) })).toBe('workspaceWrite');
    expect((policy.writableRoots as string[]).some((root) => sameFolder(root, granted)), JSON.stringify(policy)).toBe(true);
    expect(fakeLog().slice(nextTurn).filter((entry) => entry.message?.method === 'item/commandExecution/requestApproval')).toEqual([]);
  });

  it('Network for the session: a card for a command that differs from the failed one has no network choice; the same command after a connection failure does, and the next turn runs with network on', async () => {
    await screen.select('networker');
    // A connection failure of another command is no evidence for this one: no network choice.
    setScenario({ escapes: [download('https://example.com/a'), download('https://example.com/b')], sandboxAttemptBetween: true,
      sandboxAttemptCommand: download('https://example.com/a'), sandboxAttemptOutput: NETWORK_FAILURE, reply: 'Nothing downloaded.' });
    let before = fakeLog().length;
    await screen.send('Download the example page.');
    await until(() => screen.cards().length > 0);
    expect(screen.cards()[0].buttons, JSON.stringify(fakeLog().slice(before).map((e) => [e.event, e.message?.method, e.id, e.decision])))
      .toEqual(['Allow once', 'Deny']);
    await screen.press('Deny');
    await until(() => historyText('networker').includes('Nothing downloaded.'));

    // The same command that just failed to connect inside the sandbox: the card offers network for this agent.
    const command = download();
    setScenario({ escapes: [command, command], sandboxAttemptBetween: true, sandboxAttemptCommand: command,
      sandboxAttemptOutput: NETWORK_FAILURE, reply: 'Downloaded page.html.',
      commandReview: { inner: command, result: '{"decision":"ask","reason":"Please confirm network use."}' } });
    before = fakeLog().length;
    await screen.send('Please try the download again.');
    await until(() => screen.cards().length > 0);
    const allowLabel = 'Allow network for Networker for this session, then run once';
    expect(screen.cards()[0].buttons, JSON.stringify(fakeLog().slice(before).map((e) => [e.event, e.message?.method, e.id, e.decision])))
      .toEqual(['Allow once', allowLabel, 'Deny']);
    expect(fakeLog().slice(before).filter(entry => entry.event === 'review')).toHaveLength(1);
    expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision])).toEqual([['escape-1', 'decline']]);
    // The Security page is open before the choice (field 2026-11-12: it kept the old state until Refresh).
    expect(await securityPage()).not.toContain('Networker · Network · For this session');
    await screen.press(allowLabel);
    await until(() => historyText('networker').includes('Downloaded page.html.'));
    // The open page shows it with no Refresh and no reopening.
    await until(() => openSecurityHtml().includes('Networker · Network · For this session'));
    expect(openSecurityHtml()).toContain('Networker · Network · For this session');
    expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision]))
      .toEqual([['escape-1', 'decline'], ['escape-2', 'accept']]);
    // The card's kept record names the actual choice, and nothing of the command.
    expect(history('networker').filter((message) => /^Codex command \(/.test(message.text)).map((message) => message.text).at(-1))
      .toMatch(/^Codex command \(powershell\): allow network, then run once at \d\d:\d\d, outside the sandbox\.$/);

    // The next turn: a new App Server with network on in its sandbox, and the turn's sandbox policy says so.
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'Network turn done.' });
    const nextTurn = fakeLog().length;
    await screen.send('Thanks. Anything else?');
    await until(() => historyText('networker').includes('Network turn done.'));
    const after = fakeLog().slice(nextTurn);
    const started = after.filter((entry) => entry.event === 'start' && entry.argv?.[0] === 'app-server');
    expect(started.length, JSON.stringify(after.map((e) => [e.event, e.message?.method]))).toBeGreaterThanOrEqual(1);
    expect(started.at(-1)!.argv).toEqual(expect.arrayContaining(['sandbox_workspace_write.network_access=true']));
    const policy = lastTurnPolicy(nextTurn);
    expect(policy, JSON.stringify(after.map((e) => [e.event, e.message?.method]))).toMatchObject({ type: 'workspaceWrite', networkAccess: true });
  });

  it('npm and Node fetch failing to connect in the sandbox (measured Windows output): the card shows the network choice; a certificate error does not', async () => {
    // Solo's own flows are done by now; the activated host runs at most ten agents, so no new agent is added.
    await screen.select('solo');
    const allowLabel = 'Allow network for Solo for this session, then run once';
    const cases: Array<[string, string, string, boolean]> = [
      ['npm i', NPM_NETWORK_FAILURE, 'Install declined.', true],
      [`node -e "fetch('https://registry.npmjs.org/left-pad').then(r=>console.log(r.status))"`, NODE_NETWORK_FAILURE, 'Fetch declined.', true],
      ['npm i', NPM_CERTIFICATE_FAILURE, 'Certificate case declined.', false],
    ];
    for (const [inner, output, reply, offered] of cases) {
      const command = `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "${inner.replace(/"/g, '\\"')}"`;
      setScenario({ escapes: [command, command], sandboxAttemptBetween: true, sandboxAttemptCommand: command,
        sandboxAttemptOutput: output, reply });
      const before = fakeLog().length;
      const cardsBefore = screen.cards().length;
      await screen.send(`Run ${inner}`);
      await until(() => screen.cards().length > cardsBefore);
      expect(screen.cards().at(-1)!.buttons, JSON.stringify(fakeLog().slice(before).map((e) => [e.event, e.message?.method, e.id, e.decision])))
        .toEqual(offered ? ['Allow once', allowLabel, 'Deny'] : ['Allow once', 'Deny']);
      await screen.press('Deny');
      await until(() => historyText('solo').includes(reply));
      // The first request was sent back to the sandbox; the card's request was declined by the person.
      expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer').map((entry) => entry.decision)).toEqual(['decline', 'decline']);
    }
  });

  it('A sensitive folder name: granting it keeps the name out of every record the card adds', async () => {
    const approvalEvents: unknown[] = [];
    const subscription = chatProvider.onApprovalEvent((event: unknown) => approvalEvents.push(event));
    try {
      const command = writeInto(sensitive, 'note');
      setScenario({ escapes: [command, command], sandboxAttemptBetween: true, reply: 'Done.' });
      const before = fakeLog().length;
      const historyBefore = history('keeper').length;
      await screen.select('keeper');
      await screen.send(`Using a shell command, create cmd.txt containing hi in ${sensitive}.`);
      await until(() => screen.cards().length > 0);
      const grantLabel = `Grant ${sensitive} Read + Write to your team for this session, then run once`;
      // The live card shows the exact folder: the person must see what is granted.
      expect(screen.cards()[0].buttons).toContain(grantLabel);
      // The folder's own Grant access item, which the person's message named, is already in the chat before the card is
      // answered: it is the existing grant record, not something the card adds, and it names the full path by design.
      const accessItems = history('keeper').filter((message) => String((message as { noticeKey?: string }).noticeKey ?? '').startsWith('outcome-repair/path-access-'));
      expect(accessItems.map((message) => message.text.includes(sensitive)), JSON.stringify(history('keeper'))).toEqual([true]);
      const accessKey = (accessItems[0] as { noticeKey?: string }).noticeKey;
      await screen.press(grantLabel);
      await until(() => historyText('keeper').includes('Done.'));
      expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision]))
        .toEqual([['escape-1', 'decline'], ['escape-2', 'accept']]);
      // Every chat entry this turn added except, by identity, the person's own message and the folder's pre-existing
      // Grant access item: replies, notices, the kept record. The command's own activity card is not a chat history
      // entry.
      const added = history('keeper').slice(historyBefore)
        .filter((message) => message.role !== 'user' && (message as { noticeKey?: string }).noticeKey !== accessKey);
      expect(added.some((message) => message.text.startsWith(GRANT_NOTICE)), JSON.stringify(added)).toBe(true);
      expect(added.some((message) => /^Codex command \(powershell\): grant folder, then run once at \d\d:\d\d, outside the sandbox\.$/.test(message.text)), JSON.stringify(added)).toBe(true);
      expect(added.filter((message) => message.text.includes('privatevalue')), JSON.stringify(added)).toEqual([]);
      // The approval events the card produced.
      expect(approvalEvents.length).toBeGreaterThan(0);
      expect(JSON.stringify(approvalEvents)).not.toContain('privatevalue');
    } finally {
      subscription.dispose();
    }
  });
});

/* ---------------------------------------------------------------------------------------------------------------------
 * The Security panel, opened with its command as a person opens it; a page message is posted through the handler the
 * panel itself registered, exactly as its revoke and remove buttons post them.
 * ------------------------------------------------------------------------------------------------------------------- */
/** The open Security page as it is now, without running the command (which would redraw it). */
const openSecurityHtml = (): string => host.panels.get('unode.security')?.webview.html ?? '';
async function securityPage(): Promise<string> {
  await host.commands.get('unode.showSecurity')!();
  await flush(10);
  return host.panels.get('unode.security')!.webview.html;
}
async function securityMessage(message: Record<string, unknown>): Promise<void> {
  await securityPage();
  const panel = host.panels.get('unode.security')!;
  expect(panel.receive, 'the Security panel listens to its page').toBeDefined();
  panel.receive!(message);
  await flush(10);
  await screen.pump();
}
/** The id behind a File access grant's revoke button, found in the row that names the folder. */
const pathGrantId = (html: string, folder: string): string | undefined => html.split('<li>')
  .find((row) => row.includes(`<code>${folder}</code>`) && row.includes('data-path-grant='))
  ?.match(/data-path-grant="([^"]+)"/)?.[1];
const writableRoots = (policy: any): string[] => (Array.isArray(policy?.writableRoots) ? policy.writableRoots : []);
const answersSince = (since: number) => fakeLog().slice(since).filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision]);
/** One turn of an agent that only replies: returns the sandbox policy its turn started with. */
async function plainTurn(agentId: string, reply: string, input = 'Any news?'): Promise<any> {
  setScenario({ escapes: [], sandboxAttemptBetween: false, reply });
  const since = fakeLog().length;
  await screen.select(agentId);
  await screen.send(input);
  const replied = () => history(agentId).some((message) => message.role === 'agent' && message.text === reply);
  await until(replied);
  expect(replied(), JSON.stringify(fakeLog().slice(since).map((e) => [e.event, e.message?.method]))).toBe(true);
  return lastTurnPolicy(since);
}

it('delivers byte-identical shared project context on cold and warm Codex turns across working folders', async () => {
  const assign = vi.spyOn(WorktreeCoordinator.prototype, 'assignWorkingDirectory').mockImplementation(async config =>
    config.id === 'context-codex-b' ? sharedContextFixture.nested : workspace);
  const since = fakeLog().length;
  try {
    await plainTurn('context-codex-a', 'First shared context read.', 'Read the first shared context.');
    await plainTurn('context-codex-b', 'Second shared context read.', 'Read the second shared context.');
    await plainTurn('context-codex-a', 'Warm shared context read.', 'Read the warm shared context.');
    const methods = fakeLog().slice(since).filter(entry => entry.event === 'received').map(entry => entry.message);
    const starts = methods.filter(message => message?.method === 'thread/start');
    expect(starts).toHaveLength(2);
    expect(samePath(starts[0].params.cwd, workspace)).toBe(true);
    expect(samePath(starts[1].params.cwd, sharedContextFixture.nested)).toBe(true);
    const turns = methods.filter(message => message?.method === 'turn/start');
    expect(turns).toHaveLength(3);
    const text = turns.map(turn => (turn.params.input as Array<{ type: string; text: string }>)
      .filter(part => part.type === 'text').map(part => part.text).join('\n'));
    const project = deliveredProjectContext(text[0]);
    expect(project).toContain('Shared fixture café 31');
    expect(text[0]).not.toBe(text[1]);
    for (const delivered of text.slice(1)) {
      expect(Buffer.from(deliveredProjectContext(delivered), 'utf8')).toEqual(Buffer.from(project, 'utf8'));
    }
  } finally {
    assign.mockRestore();
    await host.commands.get('unode.agentStop')!('context-codex-a');
    await host.commands.get('unode.agentStop')!('context-codex-b');
  }
});

describe.runIf(process.platform === 'win32')('v0.9.102 Codex card choices through activate(): the crew grant, a stale network card, a failed grant, a ceiling', () => {
  it('20b: a folder granted from one agent\'s card reaches the next turns of that agent and another; revoked in Security, it reaches neither', async () => {
    const command = writeInto(crewFolder);
    setScenario({ escapes: [command, command], sandboxAttemptBetween: true, reply: 'CrewA wrote cmd.txt.' });
    await screen.select('crew-a');
    await screen.send(`Using a shell command, create cmd.txt containing hi in ${crewFolder}.`);
    await until(() => screen.cards().length > 0);
    const grantLabel = `Grant ${crewFolder} Read + Write to your team for this session, then run once`;
    expect(screen.cards()[0].buttons).toEqual(['Allow once', grantLabel, 'Deny']);
    await screen.press(grantLabel);
    await until(() => historyText('crew-a').includes('CrewA wrote cmd.txt.'));
    // The grant is the crew's: the next turn of A and a turn of B both start with the folder writable.
    const sinceA = fakeLog().length;
    const policyA = await plainTurn('crew-a', 'CrewA next turn.');
    expect(writableRoots(policyA).some((root) => sameFolder(root, crewFolder)), JSON.stringify({ crewFolder, policyA,
      log: fakeLog().slice(sinceA).map((e) => [e.pid, e.event, e.message?.method, e.message?.params?.sandboxPolicy?.writableRoots ?? e.message?.params?.runtimeWorkspaceRoots]),
      history: history('crew-a').map((m) => m.text.slice(0, 120)) })).toBe(true);
    expect(writableRoots(await plainTurn('crew-b', 'CrewB first turn.')).some((root) => sameFolder(root, crewFolder))).toBe(true);

    // The person revokes it in Security.
    const id = pathGrantId(await securityPage(), crewFolder);
    expect(id, await securityPage()).toBeDefined();
    await securityMessage({ command: 'revokePathAccess', id });
    expect(pathGrantId(await securityPage(), crewFolder)).toBeUndefined();
    expect(writableRoots(await plainTurn('crew-a', 'CrewA after revoke.')).some((root) => sameFolder(root, crewFolder))).toBe(false);
    expect(writableRoots(await plainTurn('crew-b', 'CrewB after revoke.')).some((root) => sameFolder(root, crewFolder))).toBe(false);
  });

  // v0.9.103 (release chain on 42a84185): the escape reached the host before the answer carrying the turn's id, and the
  // card's record line and the decline's reason were dropped from the chat. Here that order is made certain.
  it('17b: an escape that arrives before the turn\'s id still writes its card record in the chat when it is declined', async () => {
    await screen.select('racer');
    const command = download();
    setScenario({ escapes: [command], sandboxAttemptBetween: false, networkContext: true, reply: 'Racer early download.', escapeBeforeTurnReply: true });
    const since = fakeLog().length;
    await screen.send('Download it early.');
    await until(() => screen.cards().length > 0);
    await until(() => fakeLog().slice(since).some((entry) => entry.event === 'turn-admitted'));
    expect(screen.cards()[0].buttons).toContain('Deny');
    await screen.press('Deny');
    await until(() => historyText('racer').includes('Racer early download.'));
    expect(answersSince(since)).toEqual([['escape-1', 'decline']]);
    await until(() => /Codex command \(powershell\): declined at/.test(historyText('racer')));
    expect(historyText('racer'), JSON.stringify(history('racer').map((m) => m.text.slice(0, 160)))).toMatch(/Codex command \(powershell\): declined at/);
  });

  // Codex's audit of bb22ed26: in the same order, the person's note on Deny went nowhere: it was kept with no turn id and
  // never sent. It is sent on this turn, with the id the turn has by then.
  it('17c: an escape that arrives before the turn\'s id: the note typed on Deny reaches Codex on that turn', async () => {
    await screen.select('racer');
    const command = download();
    setScenario({ escapes: [command], sandboxAttemptBetween: false, networkContext: true, reply: 'Racer noted download.', escapeBeforeTurnReply: true });
    const since = fakeLog().length;
    await screen.send('Download it, early again.');
    await until(() => screen.cards().length > 0);
    // The card opened without the turn's id; the person answers once the turn has it.
    await until(() => fakeLog().slice(since).some((entry) => entry.event === 'turn-admitted'));
    const field = (screen.cards()[0].card.children as any[]).flatMap(function all(node: any): any[] { return [node, ...((node?.children ?? []) as any[]).flatMap(all)]; })
      .find((node: any) => node.className === 'appr-note');
    expect(field, 'the card note field').toBeDefined();
    field.value = 'Use the local archive instead of downloading.';
    await screen.press('Deny');
    await until(() => historyText('racer').includes('Racer noted download.'));
    expect(answersSince(since)).toEqual([['escape-1', 'decline']]);
    const steers = () => fakeLog().slice(since).filter((entry) => entry.event === 'received' && entry.message?.method === 'turn/steer');
    await until(() => steers().length > 0);
    expect(steers()).toHaveLength(1);
    expect(steers()[0].message.params.expectedTurnId).toBe('turn-1');
    expect(JSON.stringify(steers()[0].message.params.input)).toContain('Use the local archive instead of downloading.');
  });

  it('17: a network card answered after network was removed in Security changes nothing and runs nothing; the next turn has network off', async () => {
    await screen.select('racer');
    const command = download();
    const allowLabel = 'Allow network for Racer for this session, then run once';
    // Network is allowed for Racer from a card, as in the network flow.
    setScenario({ escapes: [command], sandboxAttemptBetween: false, networkContext: true, reply: 'Racer first download.' });
    let since = fakeLog().length;
    await screen.send('Download the example page.');
    await until(() => screen.cards().length > 0);
    expect(screen.cards()[0].buttons).toContain(allowLabel);
    await screen.press(allowLabel);
    await until(() => historyText('racer').includes('Racer first download.'));
    expect(answersSince(since)).toEqual([['escape-1', 'accept']]);

    // A new card opens; before the person answers it, network is removed in Security.
    setScenario({ escapes: [command], sandboxAttemptBetween: false, networkContext: true, reply: 'Racer second download.' });
    since = fakeLog().length;
    await screen.send('Download it once more.');
    await until(() => screen.cards().length > 0);
    expect(screen.cards()[0].buttons).toContain(allowLabel);
    await securityMessage({ command: 'removeCodexSessionNetwork', agentId: 'racer' });
    await screen.press(allowLabel);
    await until(() => historyText('racer').includes('Racer second download.'));
    expect(answersSince(since)).toEqual([['escape-1', 'decline']]);
    // The notice is posted by its own update, which under the full suite's load can come after the turn's reply
    // (release chain on aab3fa18, Node 25): wait for it, bounded, before asserting it.
    await until(() => historyText('racer').includes('Network for this agent changed while the card was open'));
    expect(historyText('racer'), JSON.stringify(history('racer').map((m) => m.text.slice(0, 160)))).toContain('Network for this agent changed while the card was open');

    // The next turn: a new App Server with network off, and the turn's sandbox says so.
    since = fakeLog().length;
    const policy = await plainTurn('racer', 'Racer third turn.');
    expect(policy, JSON.stringify(fakeLog().slice(since).map((e) => [e.event, e.message?.method]))).toMatchObject({ type: 'workspaceWrite', networkAccess: false });
    const started = fakeLog().slice(since).filter((entry) => entry.event === 'start' && entry.argv?.[0] === 'app-server');
    expect(started.length).toBeGreaterThanOrEqual(1);
    expect(started.at(-1)!.argv).toEqual(expect.arrayContaining(['sandbox_workspace_write.network_access=false']));
  });

  it('a folder that is gone when Grant is pressed: nothing is granted and nothing runs, and the chat says why', async () => {
    const command = writeInto(doomed);
    setScenario({ escapes: [command, command], sandboxAttemptBetween: true, reply: 'Failer could not write.' });
    const since = fakeLog().length;
    await screen.select('failer');
    await screen.send(`Using a shell command, create cmd.txt containing hi in ${doomed}.`);
    await until(() => screen.cards().length > 0);
    const grantLabel = `Grant ${doomed} Read + Write to your team for this session, then run once`;
    expect(screen.cards()[0].buttons).toContain(grantLabel);
    fs.rmSync(doomed, { recursive: true, force: true });
    await screen.press(grantLabel);
    await until(() => historyText('failer').includes('Failer could not write.'));
    expect(answersSince(since)).toEqual([['escape-1', 'decline'], ['escape-2', 'decline']]);
    expect(historyText('failer'), JSON.stringify(history('failer').map((m) => m.text.slice(0, 160)))).toContain('The folder could not be granted');
    expect(pathGrantId(await securityPage(), doomed)).toBeUndefined();
  });

  it('an agent with a Folder Access ceiling: an escape is refused before any card, so no folder grant is ever offered', async () => {
    const command = writeInto(ceilingNamed);
    setScenario({ escapes: [command, command], sandboxAttemptBetween: true, reply: 'Fenced did not write.' });
    const since = fakeLog().length;
    await screen.select('fenced');
    await screen.send(`Using a shell command, create cmd.txt containing hi in ${ceilingNamed}.`);
    // Watch the page the whole time: no card appears for this agent's escapes.
    let cardsSeen = 0;
    await until(() => {
      cardsSeen = Math.max(cardsSeen, screen.cards().length);
      return history('fenced').some((message) => message.role === 'agent' && message.text === 'Fenced did not write.');
    });
    expect(history('fenced').some((message) => message.role === 'agent' && message.text === 'Fenced did not write.'),
      JSON.stringify(fakeLog().slice(since).filter((e) => e.event !== 'start').map((e) => [e.event, e.message?.method, e.id, e.decision]))).toBe(true);
    expect(cardsSeen).toBe(0);
    // The Folder Access ceiling is a host floor: both escapes are declined at once, with no redirect and no grant.
    expect(answersSince(since)).toEqual([['escape-1', 'decline'], ['escape-2', 'decline']]);
    expect(historyText('fenced')).not.toContain(CODEX_REDIRECT_LINE);
    expect(historyText('fenced')).not.toMatch(/^Codex command \(/m);
    expect(pathGrantId(await securityPage(), ceilingNamed)).toBeUndefined();
  });
});

/*
 * v0.9.105 (field smoke F8.3): a Codex agent read an installed skill outside the workspace with the host's read_file; it
 * was refused and nothing offered Grant access. Through activate(), the fake App Server calls read_file on a file in a
 * folder no grant covers: the read is refused, and the person is offered Grant access for that file, as a notice and as
 * the request's item on the chat page. Nothing here is emitted by the test.
 */
describe.runIf(process.platform === 'win32')('v0.9.105 Codex host read_file outside every folder, through activate()', () => {
  it('a refused read_file offers Grant access for the file: a notice and an item on the chat page', async () => {
    // A folder of its own, so no grant an earlier flow made can cover it; the agent is one already running (the window
    // runs at most 10 agents).
    const skill = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'unode-codex-skill-')));
    assertOutsideWorkspace(skill, [workspace, project]);
    const target = path.join(skill, 'SKILL.md');
    fs.writeFileSync(target, 'field word');
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'I could not read the skill.', readFile: { path: target } });
    const before = fakeLog().length;
    const warningsBefore = host.warnings.length;
    await screen.select('solo');
    await screen.send('What is the field word? Use your installed skill.');
    await until(() => historyText('solo').includes('I could not read the skill.'));
    const answer = fakeLog().slice(before).find((entry) => entry.event === 'answer' && entry.id === 'read-file-1') as (LogEntry & { result?: { success?: boolean; contentItems?: Array<{ text?: string }> } }) | undefined;
    expect(answer?.result?.success, JSON.stringify({ answer, warnings: host.warnings.slice(warningsBefore) })).toBe(false);
    expect(answer?.result?.contentItems?.[0]?.text).toContain('workspace-escape');
    expect(answer?.result?.contentItems?.[0]?.text).not.toContain('field word');
    const notices = host.warnings.slice(warningsBefore);
    expect(notices.filter((text) => text.includes('Solo couldn’t read it') && text.includes(target)),
      JSON.stringify(notices)).toHaveLength(1);
    await until(() => screen.transcript().includes('File SKILL.md — needs access'));
    expect(screen.transcript()).toContain('File SKILL.md — needs access');
    expect(screen.transcript()).toContain('Read access is needed');
    fs.rmSync(skill, { recursive: true, force: true });
  });
});

/*
 * v0.9.105 D5-1: Codex's own per-app Computer Use card, through activate(). The fake App Server sends the request in the
 * shape the probe of 2026-11-16 recorded on Codex 0.169; before D5-1 UnodeAi declined it without
 * showing it. The card asks Codex's own question, offers only the lasting choices Codex offered, and the answer reaches
 * App Server in the form Codex's own client uses.
 */
describe.runIf(process.platform === 'win32')('v0.9.105 Codex Computer Use card through activate()', () => {
  const computerUseTurn = async (persist: string[], press: string, reply: string) => {
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply, computerUse: { app: 'Notepad', persist } });
    const before = fakeLog().length;
    await screen.select('asker');
    await screen.send('Look at Notepad and tell me its window title.');
    await until(() => screen.cards().length > 0);
    const [card] = screen.cards();
    const text = card.text;
    // Nothing is answered before the person's click.
    expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer')).toEqual([]);
    const buttons = card.buttons;
    await screen.press(press);
    await until(() => historyText('asker').includes(reply));
    const answers = fakeLog().slice(before).filter((entry) => entry.event === 'answer') as Array<LogEntry & { persist?: string; result?: unknown }>;
    return { buttons, text, answers };
  };

  it('the card asks Codex\'s question with the choices Codex offered; "Allow for this conversation" answers accept with persist session', async () => {
    const { buttons, text, answers } = await computerUseTurn(['session', 'always'], 'Allow for this conversation', 'Notepad is open.');
    expect(buttons).toEqual(['Allow once', 'Allow for this conversation', 'Always allow Notepad', 'Deny']);
    expect(text).toContain('Allow Codex to use Notepad?');
    expect(text).toContain('Computer Use: Notepad');
    expect(answers.map((entry) => [entry.id, entry.decision, entry.persist])).toEqual([['computer-use-1', 'accept', 'session']]);
    expect(answers[0].result).toEqual({ action: 'accept', content: {}, _meta: { persist: 'session' } });
    // v0.9.105 (D5-1, Codex's audit of bad9b468): the Computer Use action itself arrives as Codex's own MCP item; its
    // row on the chat page says Codex ran it and UnodeAi did not approve or check it, and that Codex's own permission
    // question (the card just answered) is shown as a card. Nothing here is emitted by the test: the fake App Server
    // sends the item, and the row is what the real page shows.
    await until(() => screen.transcript().includes('Codex-native MCP · node_repl · js'));
    const shown = screen.transcript();
    expect(shown).toContain('Run by Codex itself; UnodeAi does not approve or check this call.');
    expect(shown).toContain('such as Computer Use asking to use an app, is shown to you as a card');
    expect(shown).not.toContain('not approved or mediated by UnodeAi');
  });

  it('"Always allow" answers accept with persist always; "Allow once" answers accept with no lasting choice', async () => {
    const always = await computerUseTurn(['session', 'always'], 'Always allow Notepad', 'Notepad is open again.');
    expect(always.answers[0].result).toEqual({ action: 'accept', content: {}, _meta: { persist: 'always' } });
    const once = await computerUseTurn(['session', 'always'], 'Allow once', 'Notepad is open once.');
    expect(once.answers[0].result).toEqual({ action: 'accept', content: {} });
  });

  it('a choice Codex did not offer is not on the card, and Deny declines it', async () => {
    const { buttons, answers } = await computerUseTurn(['always'], 'Deny', 'I could not use Notepad.');
    expect(buttons).toEqual(['Allow once', 'Always allow Notepad', 'Deny']);
    expect(answers.map((entry) => [entry.id, entry.decision, entry.persist])).toEqual([['computer-use-1', 'decline', undefined]]);
    expect(answers[0].result).toEqual({ action: 'decline' });
  });
});

it('rejects every unexpected CLI executable before spawning it', async () => {
  await proveActivatedCliGuard(base);
});

it.each([
  { worker: 'doc-codex', older: false },
  { worker: 'doc-codex-older', older: true },
])('D2 joins Codex document results for $worker', async ({ worker, older }) => {
  // Previous flows leave idle app servers occupying the activation's agent slots.
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => runningAppServers.size === 0, 10_000);
  await writeTaskDocuments(workspace);
  const bytes = docxInputs.map(file => fs.readFileSync(path.join(workspace, file)));
  if (older) {
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'Ready before the document assignment.' });
    await screen.select(worker);
    await screen.send('Prepare to compare files.');
    await until(() => historyText(worker).includes('Ready before the document assignment.'), 10_000);
  }
  const marker = `Send document task to ${worker}`;
  const assignment = `Read the three Word files for ${worker}.`;
  const comparison = `${worker}: Clause 4 conflicts [[D1:1-1]] [[D2:1-1]]. Currency [[D3:3-3]].`;
  const base = fakeLog().length;
  setScenario({ escapes: [], sandboxAttemptBetween: false, reply: `Comparison recorded from ${worker}.`, taskDocument: {
    marker, assignment, comparison, older, files: docxInputs,
    dispatch: { agent: worker, instruction: assignment, contract: taskDocumentContract() },
  } });
  await screen.select('doc-pm');
  await screen.send(`${marker}: ${docxInputs.join(', ')}.`);
  const since = () => fakeLog().slice(base);
  await until(() => since().some(entry => entry.event === 'answer' && entry.id === 'doc-dispatch'), 10_000);
  expect(since().find(entry => entry.event === 'answer' && entry.id === 'doc-dispatch')?.decision).toMatchObject({ success: true });
  await until(() => since().some(entry => entry.message?.method === 'turn/start'
    && JSON.stringify(entry.message.params.input).includes(assignment)), 10_000);
  for (let index = 0; index < (older ? 3 : 4); index++) {
    await until(() => since().some(entry => entry.event === 'answer' && entry.id === `doc-read-${index}`), 10_000);
  }
  await until(() => since().some(entry => entry.message?.method === 'turn/start'
    && JSON.stringify(entry.message.params.input).includes(comparison)), 10_000);
  await until(() => historyText('doc-pm').includes(`Comparison recorded from ${worker}.`), 10_000);
  const log = since();
  if (!older) expect(log.filter(entry => entry.message?.method === 'thread/start')
    .filter(entry => entry.message.params.dynamicTools.some((tool: { name: string }) => tool.name === 'read_task_document'))).toHaveLength(1);
  const results = log.filter(entry => entry.event === 'answer' && entry.id?.startsWith('doc-read-'));
  expect(results).toHaveLength(older ? 3 : 4);
  if (!older) expect(results.at(-1)?.decision).toMatchObject({ success: false });
  for (const [index, clause] of docxClauses.entries()) expect(JSON.stringify(results[index].decision)).toContain(clause);
  const report = log.find(entry => entry.message?.method === 'turn/start' && JSON.stringify(entry.message.params.input).includes(comparison));
  expect(JSON.stringify(report?.message.params.input)).toContain('3 of 3 files read');
  expect(JSON.stringify(report?.message.params.input)).toContain('a.docx · lines 1–1 · source version');
  expect(JSON.stringify(report?.message.params.input)).toContain('b.docx · lines 1–1 · source version');
  expect(docxInputs.map(file => fs.readFileSync(path.join(workspace, file)))).toEqual(bytes);
});

it('wakes the Codex coordinator once for a result left waiting when App Server exits', async () => {
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => runningAppServers.size === 0, 10_000);
  await writeTaskDocuments(workspace);
  const marker = 'Send a document task before the Codex exit.';
  const assignment = 'Read the three Word files before the Codex exit.';
  const comparison = 'Codex exit fixture: Clause 4 conflicts [[D1:1-1]].';
  const person = 'Check the Codex fixture schedule.';
  const base = fakeLog().length;
  const pmTurns = () => fakeLog().slice(base).filter(entry => entry.message?.method === 'turn/start'
    && !JSON.stringify(entry.message.params.input).includes(assignment));
  const retained = vi.spyOn(ResultDeliveryHost.prototype, 'retain');
  try {
    setScenario({ escapes: [], sandboxAttemptBetween: false, reply: 'Codex fixture reviewed.', taskDocument: {
      marker, assignment, comparison, older: false, files: docxInputs, holdCoordinator: true,
      dispatch: { agent: 'doc-codex', instruction: assignment, contract: taskDocumentContract() },
    } });
    await screen.select('doc-pm');
    await screen.send(`${marker} ${docxInputs.join(', ')}.`);
    const savedAt = () => retained.mock.calls.findIndex(([id, result]) => id === 'doc-pm' && result.text.includes(comparison));
    await until(() => savedAt() >= 0, 10_000);
    const [id, result] = retained.mock.calls[savedAt()];
    const saved = retained.mock.contexts[savedAt()];
    expect(saved.canDeliver(id, result.handle)).toBe(true);
    expect(pmTurns()).toHaveLength(1);
    const [pm] = runningAppServers;
    const exited = once(pm, 'exit');
    pm.kill();
    await exited;
    await until(() => pmTurns().length === 2 && !saved.canDeliver(id, result.handle), 10_000);
    expect(JSON.stringify(pmTurns()[1].message.params.input)).toContain(comparison);
    await until(() => historyText('doc-pm').includes('Codex fixture reviewed.'), 10_000);
    await screen.send(person);
    await until(() => pmTurns().length === 3, 10_000);
    const turns = pmTurns().map(entry => JSON.stringify(entry.message.params.input));
    expect(turns.join('\n').split(comparison).length - 1).toBe(1);
    expect(turns.join('\n').split(person).length - 1).toBe(1);
    expect(turns[1]).not.toContain(person);
    expect(turns[2]).not.toContain(comparison);
  } finally {
    retained.mockRestore();
    await host.commands.get('unode.stopAllAgents')!();
  }
});

it('allows reading from the named site through the real approval broker and declines raw curl', async () => {
  await screen.select('site-reader');
  const before = fakeLog().length;
  setScenario({ escapes: ['curl https://example.com/pricing'], sandboxAttemptBetween: false, networkContext: true, reply: 'No raw command ran.' });
  await screen.send('Read the example pricing page.');
  const label = 'Allow reading from this site for this conversation';
  await until(() => screen.cards().some((card) => card.buttons.includes(label)));
  await screen.press(label);
  await until(() => fakeLog().slice(before).some((entry) => entry.event === 'answer' && entry.id === 'escape-1'));
  expect(fakeLog().slice(before).filter((entry) => entry.event === 'answer').map((entry) => [entry.id, entry.decision]))
    .toEqual([['escape-1', 'decline']]);
  await until(() => historyText('site-reader').includes('Allowed to read example.com in this conversation. No command ran.'));
  expect(await securityPage()).toContain('https://example.com');
  await until(() => historyText('site-reader').includes('No raw command ran.'));
});
