import { WorkspaceTools } from '../backend/WorkspaceTools';
import { docxClauses, docxInputs, taskDocumentContract, writeTaskDocuments } from './support/taskDocumentFixture';
import { configureActivatedCli, isolateActivatedCli, proveActivatedCliGuard } from './support/activatedCliIsolation';
import { openWindowsCliAlias } from './support/windowsCliAliasFixture';
import { deliveredProjectContext, writeSharedProjectContext } from './support/sharedProjectContextFixture';
import { samePath } from '../backend/folderAccess';
import { WorktreeCoordinator } from '../backend/WorktreeCoordinator';
import { ReviewAttemptError } from '../backend/CodexReview';
import { parseApprovalReviewReply, type ApprovalReviewer } from '../security/ApprovalReview';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

/**
 * v0.9.103 (the Owner, 2026-11-14; design draft 3, acceptance §4 flows (a)-(f)): a message the person sends while a
 * Claude agent works, through the extension's real entry. `activate()` runs with the VS Code API stood in, discovery isolated, and one
 * process start redirected: the configured Claude program (a real file chosen with unode.claudeCliPath) is run as a relay
 * to this test, which plays the Claude CLI over its stream-json stdio with the facts the live probe on Claude CLI 2.1.318
 * showed (design §2). Everything between, the program resolver, the consent, the Claude backend with its loopback
 * bridges, TeamTools, the session manager, the spend ledger, the chat and its page, is what activation itself builds.
 * The one other stand-in is the EndTurn execution hook of flow (d): its declaration is a real setting, its approval and
 * its action are replaced by a barrier the test opens. A person's message is typed into the chat page and sent with its
 * Send button. Not a native VS Code host: no window, no real webview, no network, no real Claude.
 * Its own file, beside the activated flows of v0.9.102: a window has one coordinator, and here it is a Claude PM.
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
  // The Claude program the person chose: a real file in its own folder. Its starts are redirected below.
  const binFolder = nodeFs.realpathSync.native(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'unode-claude-bin-')));
  const claudeExe = nodePath.join(binFolder, process.platform === 'win32' ? 'claude.exe' : 'claude');
  nodeFs.writeFileSync(claudeExe, 'not a real program: its starts run the relay to the test', { mode: 0o700 });
  const relay = nodePath.join(process.cwd(), 'src', '__tests__', 'fixtures', 'fakeClaudeRelay.cjs');
  return { overrides, commands, views, warnings, infos, stub, claudeExe, relay, binFolder, port: 0 };
});

/** The EndTurn barrier of flow (d): while `hold` is set, the hook waits for its gate. */
const endTurn = vi.hoisted(() => ({ hold: undefined as undefined | { entered: () => void; gate: Promise<void> } }));
const trustListeners: Array<() => void> = [];

vi.mock('../backend/processTree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend/processTree')>();
  const { once } = await import('node:events');
  return {
    ...actual,
    terminateChildProcessTree: async (...args: Parameters<typeof actual.terminateChildProcessTree>) => {
      const [child] = args;
      if (child.spawnargs[1] !== host.relay || child.exitCode !== null || child.signalCode !== null) {
        return actual.terminateChildProcessTree(...args);
      }
      const relay = clis.find(cli => cli.pid === child.pid && !cli.closed);
      // The fake CLI has no child processes. Stop it directly and observe its real exit.
      const exited = once(child, 'exit');
      if (relay) relay.socket.end();
      else child.kill();
      await exited;
      return { status: 'confirmed-stopped' as const };
    },
  };
});

/**
 * The program-file hashing worker runs from its own TypeScript source, so these flows need no compiled out/ folder
 * (a mutation sandbox has none). It is the same worker code, transpiled here; the hasher around it is unchanged.
 */
vi.mock('../backend/cliClosure', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend/cliClosure')>();
  const ts = await import('typescript');
  const { Worker } = await import('node:worker_threads');
  const source = require('fs').readFileSync(require('path').join(process.cwd(), 'src', 'backend', 'cliClosureWorker.ts'), 'utf8') as string;
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  class SourceWorkerHasher extends actual.ClosureHasher {
    constructor(options: ConstructorParameters<typeof actual.ClosureHasher>[0] = {}) {
      super({ ...options, startWorker: options?.startWorker ?? (() => new Worker(code, { eval: true })) });
    }
  }
  return { ...actual, ClosureHasher: SourceWorkerHasher };
});

/** The EndTurn hook's approval and action: the declaration comes from the setting; its action is the barrier. */
vi.mock('../backend/ExecutionHooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend/ExecutionHooks')>();
  return {
    ...actual,
    constructApprovedExecutionHooks: (candidate: { declarations: any[] }) => (candidate.declarations.length === 0 ? undefined
      : new actual.HostExecutionHooks(candidate.declarations as any, new Map([['end-barrier', async () => {
        const hold = endTurn.hold;
        if (hold) { hold.entered(); await hold.gate; }
        return {};
      }]]))),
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
    'vscode.workspace.onDidGrantWorkspaceTrust': (listener: () => void) => {
      trustListeners.push(listener);
      return new Disposable();
    },
    'vscode.workspace.isTrusted': true,
    'vscode.env.appName': 'Visual Studio Code',
    'vscode.env.sessionId': 'activated-claude-flows-window',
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
import type { AwayReceipt, AwayStop } from '../views/AwaySummaryHost';
import type { ChatHistoryMessage } from '../views/chatHistory';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import { bootWebviewScript, type WebviewBootResult } from '../views/__tests__/support/webviewBoot';
import { TeamTools, PUBLICATION_STEER_PENDING_ERROR } from '../backend/TeamTools';
import { ResultDeliveryHost } from '../host/orchestration/ResultDeliveryHost';
import { CLI_UPDATE_PERMISSION_QUESTION } from '../host/CliUpdateNotices';
import { STEER_QUEUED_NOTICE } from '../session/SessionManager';
import { unreadSteerNotice } from '../backend/AgentBackend';
import type { SessionManager } from '../session/SessionManager';
import { OFFER_ENDED_NOTICE, continueMessageText } from '../host/unrequestedTurnOffer';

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
 * The Claude CLI, played by the test: each relay connection is one CLI process; its stdin packets arrive here, and the
 * events sent back are its stream-json stdout.
 * ------------------------------------------------------------------------------------------------------------------- */
type Packet = { type: string; uuid?: string; message?: { role: string; content: unknown } };
type Cli = { pid: number; argv: string[]; cwd: string; sessionId: string; model: string; packets: Packet[]; socket: net.Socket; closed: boolean;
  sources?: { physicalCwd: string; names: string[]; user?: string; project?: string };
  hookResults: Map<string, { allowed: boolean; error?: string }> };
const clis: Cli[] = [];
let server: net.Server;

const textOf = (content: unknown): string => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : '')).join('') : '');
const send = (cli: Cli, ...events: unknown[]) => { cli.socket.write(events.map((event) => `${JSON.stringify(event)}\n`).join('')); };
const userPackets = (cli: Cli): Packet[] => cli.packets.filter((packet) => packet.type === 'user');
/** The CLI starts a packet: `command_lifecycle` started for its uuid (the acknowledgement that confirms support). */
const acknowledge = (cli: Cli, packet: Packet) => send(cli, { type: 'command_lifecycle', command_uuid: packet.uuid, state: 'started', uuid: randomUUID(), session_id: 's' });
/** The CLI reads a packet: its replay echo with our uuid. */
const echo = (cli: Cli, packet: Packet) => send(cli, { type: 'user', isReplay: true, uuid: packet.uuid, session_id: 's', parent_tool_use_id: null,
  timestamp: new Date().toISOString(), message: packet.message });
const say = (cli: Cli, text: string) => send(cli,
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
  { type: 'assistant', message: { id: `msg-${randomUUID()}`, content: [{ type: 'text', text }] } });
const cliInit = (cli: Cli) => send(cli, { type: 'system', subtype: 'init', model: cli.model, session_id: cli.sessionId });
const cliResult = (cli: Cli, text: string, total: number, fields: Record<string, unknown> = {}) => send(cli, {
  type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: total, num_turns: 1,
  usage: { input_tokens: 10, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 90, output_tokens: 16 }, ...fields,
});

/** The CLI must obtain a real PreToolUse decision before the fixture reports an executed call. */
async function beforeTool(cli: Cli, id: string, name: string, input: Record<string, unknown>, deadlineMs?: number): Promise<void> {
  send(cli, { fixtureHook: { tool_use_id: id, tool_name: name, tool_input: input } });
  await until(() => cli.hookResults.has(id), 'the CLI received its PreToolUse decision', deadlineMs);
  expect(cli.hookResults.get(id)).toEqual({ id, allowed: true });
}

/** A loopback MCP call the CLI makes to one of the bridges the extension gave it in its --mcp-config. */
function fixtureMcpConfig(cli: Cli) {
  const at = cli.argv.indexOf('--mcp-config');
  return JSON.parse(fs.readFileSync(path.resolve(cli.cwd, cli.argv[at + 1]), 'utf8')) as { mcpServers: Record<string, { url: string; headers?: Record<string, string>; alwaysLoad?: boolean }> };
}

async function bridgeRequest(cli: Cli, prefix: string, method: string, params?: Record<string, unknown>, deadlineMs?: number) {
  const config = fixtureMcpConfig(cli);
  const entry = Object.entries(config.mcpServers).find(([id]) => id.startsWith(prefix));
  if (!entry) return undefined;
  const url = new URL(entry[1].url);
  const body = JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params });
  return new Promise<any>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(url.port), path: url.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(entry[1].headers ?? {}) } }, (res) => {
      let out = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { out += chunk; }); res.on('end', () => resolve(out ? JSON.parse(out) : undefined));
    });
    req.on('error', reject);
    if (deadlineMs) req.setTimeout(deadlineMs, () => req.destroy(new Error('No MCP response within 10 s')));
    req.end(body);
  });
}

async function callBridge(cli: Cli, prefix: string, tool: string, args: Record<string, unknown>, toolUseId: string, deadlineMs?: number) {
  const response = await bridgeRequest(cli, prefix, 'tools/call', { name: tool, arguments: args, _meta: { 'claudecode/toolUseId': toolUseId } }, deadlineMs);
  expect(response, `the CLI was given a ${prefix} bridge`).toBeDefined();
  return { text: textOf(response?.result?.content), isError: response?.result?.isError === true };
}

/** The model calls a bridge tool: its tool_use, the MCP call, then the CLI's tool_result with exactly what came back. */
async function bridgeTool(cli: Cli, prefix: string, tool: string, args: Record<string, unknown>, options: { delayMs?: number; deadlineMs?: number } = {}): Promise<{ text: string; isError: boolean }> {
  const toolUseId = `toolu_${randomUUID().replace(/-/g, '')}`;
  const serverId = Object.keys(JSON.parse(fs.readFileSync(path.resolve(cli.cwd, cli.argv[cli.argv.indexOf('--mcp-config') + 1]), 'utf8')).mcpServers)
    .find((id) => id.startsWith(prefix))!;
  send(cli, { type: 'assistant', message: { id: `msg-${randomUUID()}`, content: [{ type: 'tool_use', id: toolUseId, name: `mcp__${serverId}__${tool}`, input: args }] } });
  await beforeTool(cli, toolUseId, `mcp__${serverId}__${tool}`, args, options.deadlineMs);
  const result = await callBridge(cli, prefix, tool, args, toolUseId, options.deadlineMs);
  if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
  send(cli, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text: result.text }],
    ...(result.isError ? { is_error: true } : {}) }] } });
  const receiptId = /receipt-[0-9a-f-]{36}/.exec(result.text)?.[0];
  if (prefix === 'unode_files' && receiptId) {
    await until(() => receiptObservation.mock.calls.some(([id], index) => id === receiptId
      && receiptObservation.mock.results[index]?.value === true), 'the host observed the exact CLI tool_result receipt');
  }
  return result;
}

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
  page = bootWebviewScript(view.webview.html, { liveRows: true,
    window: { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) } });
  let sent = 0;
  const pump = async () => {
    for (const message of queued.splice(0)) deliver(message);
    while (sent < page!.postedMessages.length) fromPage?.(page!.postedMessages[sent++]);
    await flush();
  };
  return {
    pump,
    focus: async () => {
      for (const listener of page!.listeners.focus ?? []) listener({});
      await pump();
    },
    /** The Send button as the person sees it: its glyph and its accessible name. */
    composer: () => {
      const button = page!.elements.get('send') as any;
      return { glyph: String(button.textContent), label: String(button.getAttribute('aria-label')) };
    },
    hint: () => String((page!.elements.get('steerHint') as any)?.textContent ?? ''),
    stop: async () => {
      await pump();
      const button = page!.elements.get('stop') as any;
      expect(button.hidden, 'Stop is shown while the agent is in its turn').toBe(false);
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
    mode: async (mode: 'plan' | 'act') => {
      await pump();
      page!.dispatchElementEvent(page!.elements.get(mode + 'Mode') as never, 'click');
      await pump();
    },
    send: async (message: string) => {
      await pump();
      (page!.elements.get('input') as any).value = message;
      page!.dispatchElementEvent(page!.elements.get('send') as never, 'click');
      await pump();
    },
  };
}

/* ---------------------------------------------------------------------------------------------------------------------
 * The window: a real temporary workspace, a team of Claude agents saved there before the window opened, and activate().
 * ------------------------------------------------------------------------------------------------------------------- */
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'unode-activated-claude-')));
const workspace = path.join(base, 'ws');
// The extension's own files that a Claude start reads: the PreToolUse gate it ships at out/claudeToolGate.cjs, and its
// skills. The test runs from source, so they are laid out the way the package has them.
const extensionRoot = path.join(base, 'extension');
fs.mkdirSync(workspace, { recursive: true });
const sharedContextFixture = writeSharedProjectContext(workspace);
fs.mkdirSync(path.join(extensionRoot, 'out'), { recursive: true });
fs.copyFileSync(path.join(process.cwd(), 'src', 'claudeToolGate.cjs'), path.join(extensionRoot, 'out', 'claudeToolGate.cjs'));
fs.cpSync(path.join(process.cwd(), 'skills'), path.join(extensionRoot, 'skills'), { recursive: true });
const context = {
  subscriptions: [] as { dispose(): void }[], globalState: memento(), workspaceState: memento(),
  extensionUri: { fsPath: extensionRoot }, extensionPath: process.cwd(), globalStorageUri: { fsPath: path.join(base, '.global') },
  storageUri: { fsPath: path.join(base, '.storage'), scheme: 'file' }, logUri: { fsPath: path.join(base, '.log') }, extensionMode: 3, extension: { packageJSON: {} },
  secrets: { get: async () => undefined, store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }) },
  asAbsolutePath: (value: string) => value, environmentVariableCollection: { replace() {}, clear() {} },
};

function claudeAgent(template: string, id: string, name: string): AgentConfig {
  const config = new AgentConfigBuilder().fromTemplate(template).setProviderById('claude-cli').setId(id).setName(name).setModel('claude-sonnet-4-5').build();
  config.backend = 'claude';
  config.autoApprove = true;
  return config;
}

// Call through to production; observe delivery, never mark it from the fixture.
const receiptObservation = vi.spyOn(TeamTools.prototype, 'markTurnContentReceiptDelivered');
let screen: ReturnType<typeof chatScreen>;
let chatProvider: any;
const windowState = { focused: false };
let windowChanged: (state: typeof windowState) => void;
host.overrides['vscode.window.state'] = windowState;
host.overrides['vscode.window.onDidChangeWindowState'] = (listener: (state: typeof windowState) => void) => {
  windowChanged = listener;
  return { dispose() {} };
};
let reviewClaudeFixture: ApprovalReviewer | undefined;
const history = (agentId: string): ChatHistoryMessage[] => chatProvider.loadHistory(agentId);
const replies = (agentId: string): string[] => history(agentId).filter((message) => message.role === 'agent' && !message.runtimeNotice).map((message) => message.text);
const notices = (agentId: string): string[] => history(agentId).filter((message) => message.runtimeNotice).map((message) => message.text);

/** Chat shows that the PM does not continue until the person sends a message. */
const saysPmWaits = (): boolean => chatProvider.pmLive.get('pm')?.lines.some((line: { kind: string }) => line.kind === 'stopped') === true;

/** Bounded well below a mutant run's 60 s, so a protection that is gone fails the flow rather than timing it out. */
/** v0.9.105 (CI 44007091429, 44017485725): bounded by wall-clock time from the process clock, never by a count of rounds. */
async function until(condition: () => boolean, label: string, deadlineMs = 30_000): Promise<void> {
  const deadline = process.hrtime.bigint() + BigInt(deadlineMs) * 1_000_000n;
  while (!condition() && process.hrtime.bigint() < deadline) await screen.pump();
  expect(condition(), `${label}: ${diagnosis()}`).toBe(true);
}

/** What the window and the CLI processes show, for a failure message. */
function diagnosis(): string {
  return JSON.stringify({
    clis: clis.map((cli) => ({ pid: cli.pid, closed: cli.closed, packets: cli.packets.map((packet) => [packet.type, textOf(packet.message?.content).slice(-80)]) })),
    history: Object.fromEntries(['pm', 'steer-a', 'queue-b', 'stop-e', 'restart-f', 'hold-g', 'wake-h', 'wake-i', 'wake-j', 'trust-claude', 'trust-teammate'].map((id) => [id, history(id).slice(-6).map((message) => message.text.slice(0, 160))])),
    warnings: host.warnings.slice(-5), infos: host.infos.slice(-5),
  });
}

/** The CLI process of an agent: the newest open one whose first packet names it. */
function cliOf(agentId: string): Cli | undefined {
  return [...clis].reverse().find((cli) => !cli.closed && textOf(userPackets(cli)[0]?.message?.content).includes(`agent "${agentId}"`));
}

/**
 * The PM's chat selected and a PM process that has confirmed it reads messages sent while it works: the one still
 * running if an earlier case started it, otherwise one started here with a turn of its own, settled before returning.
 * Every case establishes what it needs, so each passes when it is selected alone (as a mutant run selects it).
 */
async function confirmedPm(): Promise<Cli> {
  await screen.select('pm');
  const running = cliOf('pm');
  if (running) return running;
  const settled = persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length;
  await screen.send('Get ready for a few questions.');
  await until(() => !!cliOf('pm'), 'the PM\'s CLI started and got its turn');
  const cli = cliOf('pm')!;
  acknowledge(cli, userPackets(cli)[0]);
  cliResult(cli, 'Ready.', 0.01);
  await until(() => replies('pm').some((text) => text.includes('Ready.')), 'the PM\'s first turn ends');
  await until(() => persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length === settled + 1, 'the PM\'s first turn is settled');
  return cli;
}

/** The usage receipts the spend ledger persisted in this window's storage. */
function persistedReceipts(): any[] {
  const found: any[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ((value as { kind?: unknown }).kind === 'usage-receipt' && (value as { receipt?: unknown }).receipt) found.push((value as { receipt: unknown }).receipt);
    for (const child of Object.values(value as Record<string, unknown>)) visit(child);
  };
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.ndjson')) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try { visit(JSON.parse(line)); } catch { /* a line still being written */ }
        }
      }
    }
  };
  walk(path.join(context.globalStorageUri.fsPath, 'spend'));
  const unique = new Map<string, any>();
  for (const receipt of found) unique.set(receipt.receiptId, receipt);
  return [...unique.values()];
}

beforeAll(async () => {
  // The CLI's cost is an API-equivalent figure without an API key in its environment; keep that fixed for the receipts.
  isolateActivatedCli(base);
  configureActivatedCli({ executable: host.claudeExe, args: () => [host.relay, String(host.port)] });
  server = net.createServer((socket) => {
    let buffer = '';
    let cli: Cli | undefined;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        if (!cli) { cli = { ...parsed.hello, packets: [], hookResults: new Map(), socket, closed: false }; clis.push(cli!); continue; }
        if (parsed.fixtureHookResult) { cli.hookResults.set(parsed.fixtureHookResult.id, parsed.fixtureHookResult); continue; }
        cli.packets.push(parsed);
      }
    });
    socket.on('close', () => { if (cli) cli.closed = true; });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  host.port = (server.address() as net.AddressInfo).port;
  Object.assign(host.overrides, {
    'vscode.workspace.workspaceFolders': [{ uri: { fsPath: workspace, scheme: 'file', path: workspace, toString: () => `file://${workspace}` }, name: 'w', index: 0 }],
  });
  const declared = (JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).contributes.configuration as
    Array<{ properties: Record<string, { default?: unknown }> }> | { properties: Record<string, { default?: unknown }> });
  const defaults = new Map<string, unknown>();
  for (const block of Array.isArray(declared) ? declared : [declared]) {
    for (const [key, spec] of Object.entries(block.properties)) defaults.set(key, spec.default);
  }
  // The person's choices: the Claude program, as Check / choose CLI saves it, and one EndTurn hook declaration.
  const userValues = new Map<string, unknown>([
    ['unode.claudeCliPath', host.claudeExe],
    ['unode.executionHooks', [{ id: 'end-barrier', point: 'EndTurn', appliedBy: 'human', timeoutMs: 60_000, maxOutputBytes: 100, onFailure: 'block' }]],
  ]);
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
  fs.writeFileSync(path.join(workspace, 'old.txt'), 'Old figures: 10, 20.');
  fs.writeFileSync(path.join(workspace, 'new.txt'), 'New figures: 30, 40.');
  fs.writeFileSync(path.join(workspace, 'summary.txt'), 'Summary: all good.');
  fs.writeFileSync(path.join(workspace, 'totals.txt'), 'Summary: all good. Totals: 70.');
  await new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
    new RootScopedWorkspaceState(context.workspaceState as never, workspace)).saveAgents([
    claudeAgent('pm', 'pm', 'PM'),
    // One agent per flow, so each starts with its own process and nothing confirmed.
    claudeAgent('senior-dev', 'steer-a', 'Ann'),
    claudeAgent('senior-dev', 'update-question', 'Uma'),
    claudeAgent('senior-dev', 'queue-b', 'Bo'),
    claudeAgent('senior-dev', 'stop-e', 'Eve'),
    claudeAgent('senior-dev', 'restart-f', 'Fay'),
    claudeAgent('senior-dev', 'hold-g', 'Gil'),
    claudeAgent('senior-dev', 'wake-h', 'Hal'),
    claudeAgent('senior-dev', 'wake-i', 'Ivy'),
    claudeAgent('senior-dev', 'wake-j', 'Jo'),
    claudeAgent('senior-dev', 'trust-claude', 'Claude trust'),
    claudeAgent('senior-dev', 'trust-teammate', 'Claude teammate'),
    claudeAgent('senior-dev', 'docx-worker', 'Document worker'),
    claudeAgent('senior-dev', 'docx-older', 'Existing document worker'),
    claudeAgent('senior-dev', 'read-gap-worker', 'Read gap worker'),
    claudeAgent('senior-dev', 'review-claude-fixture', 'Claude approval fixture'),
    claudeAgent('senior-dev', 'held-worker', 'Independent fixture worker'),
    claudeAgent('senior-dev', 'joined-worker', 'Correlated fixture worker'),
    claudeAgent('senior-dev', 'context-claude-a', 'Shared context A'),
    { ...claudeAgent('senior-dev', 'context-claude-b', 'Shared context B'), workingDirectory: sharedContextFixture.nested },
    ...(['junction', 'subst'] as const).map(kind => ({ ...claudeAgent('solo', `alias-${kind}`, `Alias ${kind}`),
      workingDirectory: path.join(workspace, `alias-nested-${kind}`) })),
  ]);
  const extension = await import('../extension');
  await extension.activate(context as never, (agentId, request) =>
    agentId === 'review-claude-fixture' && reviewClaudeFixture ? reviewClaudeFixture(request) : Promise.resolve(undefined));
  const chat = host.views.get('unode.chat') as Parameters<typeof chatScreen>[0];
  expect(chat, 'activation registers the chat view').toBeDefined();
  chatProvider = chat;
  screen = chatScreen(chat);
  await screen.pump();
});

afterAll(async () => {
  for (const sub of context.subscriptions.splice(0)) { try { sub.dispose(); } catch { /* ignore */ } }
  for (const cli of clis) cli.socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await flush(20);
  for (const folder of [base, host.binFolder]) { try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* a process may still hold it */ } }
});

it.each(['allow', 'return', 'ask', 'timeout', 'malformed', 'late-correction'] as const)(
  'handles %s from the approval reviewer through activated Claude', async scenario => {
    const agentId = 'review-claude-fixture';
    const target = path.join(host.binFolder, 'review-target.txt');
    fs.writeFileSync(target, 'Only an allowed file read gets these fixture bytes.');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const review = vi.fn<ApprovalReviewer>(async (request) => {
      expect(request.facts?.route).toBe('claude');
      if (scenario === 'return') return parseApprovalReviewReply('{"decision":"return-to-agent","advice":"Use the local copy."}');
      if (scenario === 'ask') return parseApprovalReviewReply('{"decision":"ask","reason":"Please check with the person."}');
      if (scenario === 'timeout') throw new ReviewAttemptError('timeout');
      if (scenario === 'malformed') return parseApprovalReviewReply('{"decision":true}');
      if (scenario === 'late-correction') await held;
      return parseApprovalReviewReply('{"decision":"allow"}');
    });
    reviewClaudeFixture = review;
    try {
      await host.commands.get('unode.stopAllAgents')!();
      await screen.select(agentId);
      const ask = `Check the review fixture for ${scenario}.`;
      await screen.send(ask);
      await until(() => !!cliOf(agentId) && userPackets(cliOf(agentId)!).some(packet => textOf(packet.message?.content).includes(ask)),
        'the Claude approval fixture received the user request');
      const cli = cliOf(agentId)!;
      acknowledge(cli, userPackets(cli).at(-1));
      const pending = bridgeTool(cli, 'unode_files', 'read_file', { path: target }, { deadlineMs: 10_000 });
      if (scenario === 'late-correction') {
        await until(() => review.mock.calls.length === 1, 'the reviewer is waiting');
        await screen.send('Do not read the file after all.');
        await until(() => userPackets(cli).some(packet => textOf(packet.message?.content).includes('Do not read the file after all.')),
          'Claude received the correction');
        release();
      }
      const result = await pending;
      expect(review).toHaveBeenCalledTimes(scenario === 'timeout' || scenario === 'malformed' ? 2 : 1);
      expect(result.isError).toBe(scenario !== 'allow');
      if (scenario === 'allow') expect(result.text).toContain('Only an allowed file read gets these fixture bytes.');
      else expect(result.text).not.toContain('Only an allowed file read gets these fixture bytes.');
      if (scenario === 'return') {
        expect(result.text).toContain('Use the local copy.');
        expect(result.text).not.toMatch(/user did not approve|not approved by the user/i);
        const commandResult = await bridgeTool(cli, 'unode_files', 'run_command', {
          command: 'npm install -g --offline --dry-run --ignore-scripts --no-audit unode-review-fixture',
        });
        expect(commandResult.isError, commandResult.text).toBe(true);
        expect(commandResult.text).toContain('Use the local copy.');
        expect(commandResult.text).not.toMatch(/user did not approve|not approved by the user/i);
        expect(review).toHaveBeenCalledTimes(2);
      }
      const done = `Claude fixture ${scenario} finished.`;
      cliResult(cli, done, 0);
      await until(() => replies(agentId).includes(done), 'the Claude fixture ended');
    } finally {
      release();
      reviewClaudeFixture = undefined;
    }
  },
);

it('asks once about update checks after a Claude agent starts, although the start reports no version of its own', async () => {
  await endedFirstRequest('update-question', 'Start once.', 'Started once.', 0.01);
  await until(() => host.infos.includes(CLI_UPDATE_PERMISSION_QUESTION), 'the update question');
  expect(host.infos.filter(text => text === CLI_UPDATE_PERMISSION_QUESTION)).toHaveLength(1);
});

it('delivers byte-identical shared project context on cold and warm Claude turns across working folders', async () => {
  const assign = vi.spyOn(WorktreeCoordinator.prototype, 'assignWorkingDirectory').mockImplementation(async config =>
    config.id === 'context-claude-b' ? sharedContextFixture.nested : workspace);
  try {
    const first = await endedFirstRequest('context-claude-a', 'Read the first shared context.', 'First shared context read.', 0.01);
    const second = await endedFirstRequest('context-claude-b', 'Read the second shared context.', 'Second shared context read.', 0.01);
    expect(samePath(first.cwd, workspace)).toBe(true);
    expect(samePath(second.cwd, sharedContextFixture.nested)).toBe(true);
    const firstText = textOf(userPackets(first)[0].message?.content);
    const secondText = textOf(userPackets(second)[0].message?.content);
    await screen.select('context-claude-a');
    await screen.send('Read the warm shared context.');
    await until(() => userPackets(first).some(packet => textOf(packet.message?.content).includes('Read the warm shared context.')),
      'the same Claude CLI received the warm turn');
    const warmPacket = userPackets(first).at(-1)!;
    acknowledge(first, warmPacket);
    cliResult(first, 'Warm shared context read.', 0.02);
    await until(() => replies('context-claude-a').includes('Warm shared context read.'), 'the warm Claude turn ended');

    const project = deliveredProjectContext(firstText);
    expect(project).toContain('Shared fixture café 31');
    expect(firstText.indexOf(project)).toBeLessThan(firstText.indexOf('Read the first shared context.'));
    expect(firstText).not.toBe(secondText);
    for (const text of [secondText, textOf(warmPacket.message?.content)]) {
      expect(Buffer.from(deliveredProjectContext(text), 'utf8')).toEqual(Buffer.from(project, 'utf8'));
    }
  } finally {
    assign.mockRestore();
    await host.commands.get('unode.agentStop')!('context-claude-a');
    await host.commands.get('unode.agentStop')!('context-claude-b');
  }
});

it.runIf(process.platform === 'win32').each(['junction', 'subst'] as const)(
  'keeps the user Claude source through a real %s workspace alias', async kind => {
    const project = path.join(workspace, '.claude');
    const git = path.join(workspace, '.git');
    const nested = path.join(workspace, `alias-nested-${kind}`);
    const userHome = process.env.CLAUDE_CONFIG_DIR!;
    const projectSettings = path.join(project, 'settings.json');
    const userSettings = path.join(userHome, 'settings.json');
    const control = path.join(userHome, 'alias-source-fixture.json');
    fs.mkdirSync(git);
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(project);
    fs.writeFileSync(projectSettings, JSON.stringify({ fixtureSentinel: `project-${kind}` }));
    fs.writeFileSync(userSettings, JSON.stringify({ fixtureSentinel: 'user-sentinel' }));
    fs.writeFileSync(control, JSON.stringify({ projectRoot: workspace }));
    const alias = openWindowsCliAlias(kind, workspace, base, 'extensionClaude');
    const foldersKey = 'vscode.workspace.workspaceFolders';
    const warningKey = 'vscode.window.showWarningMessage';
    const previousFolders = host.overrides[foldersKey];
    const previousWarning = host.overrides[warningKey] as (...args: unknown[]) => unknown;
    const decision = 'Continue without project automation';
    const choice = vi.fn(async (...args: unknown[]) => args.includes(decision) ? decision : previousWarning(...args));
    host.overrides[foldersKey] = [{ uri: { fsPath: alias.opened, scheme: 'file', path: alias.opened,
      toString: () => `file://${alias.opened}` }, name: 'alias', index: 0 }];
    host.overrides[warningKey] = choice;
    const id = `alias-${kind}`;
    const prompt = `Inspect the ${kind} fixture once.`;
    const assignDirectory = vi.spyOn(WorktreeCoordinator.prototype, 'assignWorkingDirectory').mockResolvedValue(nested);
    try {
      await screen.select(id);
      await screen.send(prompt);
      await until(() => !!cliOf(id), 'the alias Claude fixture started');
      const cli = cliOf(id)!;
      expect(cli.argv).toEqual(expect.arrayContaining(['--setting-sources', 'user']));
      expect(cli.sources).toMatchObject({ names: ['user'], user: 'user-sentinel' });
      expect(cli.sources).not.toHaveProperty('project');
      expect(samePath(cli.sources!.physicalCwd, nested)).toBe(true);
      expect(samePath(fs.realpathSync.native(path.join(alias.opened, `alias-nested-${kind}`)), nested)).toBe(true);
      expect(choice.mock.calls.filter(args => args.includes(decision))).toHaveLength(1);
      console.info('workspace alias readback', JSON.stringify({ cli: 'claude', kind, opened: alias.opened,
        cwd: cli.cwd, projectRoot: workspace, sources: cli.sources }));
      say(cli, 'The alias Claude fixture finished.');
      cliResult(cli, 'The alias Claude fixture finished.', 0);
      await until(() => replies(id).includes('The alias Claude fixture finished.'), 'the alias reply was recorded');
    } finally {
      assignDirectory.mockRestore();
      await host.commands.get('unode.stopAllAgents')?.();
      host.overrides[foldersKey] = previousFolders;
      host.overrides[warningKey] = previousWarning;
      alias.dispose();
      fs.unlinkSync(control);
      fs.unlinkSync(userSettings);
      fs.unlinkSync(projectSettings);
      fs.rmdirSync(project);
      fs.rmdirSync(git);
      // The synthetic CLI leaves its own test session dictionary in the nested folder.
    }
  },
);

const STEER_GLYPH = '⚡';
const QUEUE_GLYPH = '↓';
const QUEUE_LABEL = 'Queue a follow-up for after this turn';
const STEER_LABEL = 'Send a steering message to the running agent';

// Keep the existing Windows steering flows separate from the portable Workspace Trust cases.
describe.runIf(process.platform === 'win32')('v0.9.103 Claude mid-turn messages through activate() (design §4 flows)', () => {
  it('(a) a busy Claude agent takes a composer message as a steer, not a queued turn; ⚡ only after its process confirmed', async () => {
    await screen.select('steer-a');
    await screen.send('Run the three commands one at a time, then summarise.');
    await until(() => !!cliOf('steer-a'), 'the agent\'s CLI started and got its turn');
    const cli = cliOf('steer-a')!;
    expect(cli.argv).toContain('--replay-user-messages');
    const [turn] = userPackets(cli);
    expect(turn.uuid).toMatch(/^[0-9a-f-]{36}$/);
    // Working, not yet confirmed: the composer queues, and says so.
    await screen.pump();
    expect(screen.composer()).toEqual({ glyph: QUEUE_GLYPH, label: QUEUE_LABEL });
    acknowledge(cli, turn);
    await until(() => screen.composer().glyph === STEER_GLYPH, 'the composer promises a steer once the process confirmed');
    expect(screen.composer()).toEqual({ glyph: STEER_GLYPH, label: STEER_LABEL });
    say(cli, 'Running the first command.');
    send(cli, { type: 'assistant', message: { id: 'msg-tool', content: [{ type: 'tool_use', id: 'toolu_a1', name: 'Bash', input: { command: 'echo one' } }] } });
    await beforeTool(cli, 'toolu_a1', 'Bash', { command: 'echo one' });
    await screen.send('Change of plan: skip the third command.');
    await until(() => userPackets(cli).length === 2, 'the message was written into the running turn');
    const steer = userPackets(cli)[1];
    expect(steer).toEqual({ type: 'user', uuid: expect.stringMatching(/^[0-9a-f-]{36}$/), message: { role: 'user', content: 'Change of plan: skip the third command.' } });
    expect(notices('steer-a')).not.toContain(STEER_QUEUED_NOTICE);
    // The CLI reads it after the running tool call: same CLI turn, one result.
    send(cli, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a1', content: 'one' }] } });
    echo(cli, steer);
    acknowledge(cli, steer);
    say(cli, 'Skipped the third command. Printed one.');
    cliResult(cli, 'Skipped the third command. Printed one.', 0.01);
    await until(() => replies('steer-a').some((text) => text.includes('Skipped the third command. Printed one.')), 'the reply is kept');
    // Nothing was queued: no further turn reaches the CLI.
    for (let i = 0; i < 20; i++) await screen.pump();
    expect(userPackets(cli)).toHaveLength(2);
  });

  it('(b) a CLI that never acknowledges: two sends are both queued, each said once, with ↓ and no steering promise', async () => {
    await screen.select('queue-b');
    await screen.send('Do the long task.');
    await until(() => !!cliOf('queue-b'), 'the agent\'s CLI started and got its turn');
    const cli = cliOf('queue-b')!;
    await screen.pump();
    expect(screen.composer()).toEqual({ glyph: QUEUE_GLYPH, label: QUEUE_LABEL });
    expect(screen.hint()).not.toMatch(/will steer it/);
    await screen.send('First follow-up.');
    await screen.send('Second follow-up.');
    await until(() => notices('queue-b').filter((text) => text === STEER_QUEUED_NOTICE).length === 2, 'each queued message is said once');
    expect(userPackets(cli)).toHaveLength(1);
    expect(screen.composer()).toEqual({ glyph: QUEUE_GLYPH, label: QUEUE_LABEL });
    // The turn ends; the queued messages run after it, in order.
    say(cli, 'Long task done.');
    cliResult(cli, 'Long task done.', 0.01);
    await until(() => userPackets(cli).length === 2, 'the first queued message runs as the next turn');
    expect(textOf(userPackets(cli)[1].message?.content)).toContain('First follow-up.');
    cliResult(cli, 'First follow-up done.', 0.02);
    await until(() => userPackets(cli).length === 3, 'the second queued message runs after it');
    expect(textOf(userPackets(cli)[2].message?.content)).toContain('Second follow-up.');
    cliResult(cli, 'Second follow-up done.', 0.03);
    await until(() => replies('queue-b').includes('Second follow-up done.'), 'its reply is kept');
    expect(notices('queue-b').filter((text) => text === STEER_QUEUED_NOTICE)).toHaveLength(2);
    const requestIdOf = (text: string) =>
      history('queue-b').find(message => message.role === 'user' && message.text === text)?.requestId;
    const firstRequestId = requestIdOf('First follow-up.');
    const secondRequestId = requestIdOf('Second follow-up.');
    expect(firstRequestId).toEqual(expect.stringMatching(/\S/));
    expect(secondRequestId).toEqual(expect.stringMatching(/\S/));
    expect(secondRequestId).not.toBe(firstRequestId);
  });

  it('(b2) a follow-up queued in a Plan conversation runs as a Plan turn', async () => {
    await screen.select('queue-b');
    const cli = cliOf('queue-b')!;
    const before = userPackets(cli).length;
    const plan = '[PLAN MODE]';
    await screen.mode('plan');
    await screen.send('Plan the change.');
    await until(() => userPackets(cli).length === before + 1, 'the Plan turn started');
    await screen.send('Plan follow-up.');
    cliResult(cli, 'Planned.', 0.04);
    await until(() => userPackets(cli).length === before + 2, 'the follow-up runs as the next turn');
    const [first, followUp] = userPackets(cli).slice(before).map((packet) => textOf(packet.message?.content));
    expect(first).toContain(plan);
    expect(followUp).toContain('Plan follow-up.');
    expect(followUp).toContain(plan);
    cliResult(cli, 'Plan follow-up done.', 0.05);
    await until(() => replies('queue-b').includes('Plan follow-up done.'), 'its reply is kept');
    await screen.mode('act');
  });

  it('(c) D2: a publication while a steer is unread is refused; the steer is read in the same CLI turn; the corrected receipt is the one outcome', async () => {
    await screen.select('pm');
    const receiptsBefore = persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length;
    const finalsBefore = history('pm').filter((message: any) => message.turnFinal).length;
    await screen.send('Show me the figures file.');
    await until(() => !!cliOf('pm'), 'the PM\'s CLI started and got its turn');
    const cli = cliOf('pm')!;
    const [turn] = userPackets(cli);
    acknowledge(cli, turn);
    await until(() => screen.composer().glyph === STEER_GLYPH, 'the PM\'s process confirmed');
    say(cli, 'Let me read the figures.');
    const first = await bridgeTool(cli, 'unode_files', 'read_file', { path: 'old.txt' });
    const firstReceipt = /receipt-[0-9a-f-]{36}/.exec(first.text)?.[0];
    expect(firstReceipt, first.text).toBeDefined();
    await screen.send('Use new.txt instead; old.txt is outdated.');
    await until(() => userPackets(cli).length === 2, 'the correction was written into the running turn');
    const steer = userPackets(cli)[1];
    expect(textOf(steer.message?.content)).toBe('Use new.txt instead; old.txt is outdated.');
    // The model tries to publish before it has read the correction: refused, one tool call.
    const refused = await bridgeTool(cli, 'unode_team_bridge', 'publish_content_receipt', { receipt_id: firstReceipt, state: 'shown' });
    expect(refused.text).toBe(PUBLICATION_STEER_PENDING_ERROR);
    // The CLI reads the correction as soon as that tool call is done: the same CLI turn.
    echo(cli, steer);
    acknowledge(cli, steer);
    const second = await bridgeTool(cli, 'unode_files', 'read_file', { path: 'new.txt' });
    const secondReceipt = /receipt-[0-9a-f-]{36}/.exec(second.text)?.[0];
    const accepted = await bridgeTool(cli, 'unode_team_bridge', 'publish_content_receipt', { receipt_id: secondReceipt, state: 'shown' });
    expect(accepted.text).toMatch(/host is publishing receipt/i);
    say(cli, 'Here are the new figures.');
    cliResult(cli, 'Here are the new figures.', 0.05);
    await until(() => history('pm').filter((message: any) => message.turnFinal).length > finalsBefore, 'the PM\'s turn ends with one outcome');
    for (let i = 0; i < 10; i++) await screen.pump();
    const finals = history('pm').filter((message: any) => message.turnFinal).slice(finalsBefore);
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toContain('New figures: 30, 40.');
    expect(finals[0].text).not.toContain('Old figures');
    // The earlier prose stays in the transcript, and the request is settled once.
    expect(history('pm').map((message) => message.text)).toContain('Let me read the figures.');
    await until(() => persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length > receiptsBefore, 'the turn\'s usage receipt is persisted');
    for (let i = 0; i < 10; i++) await screen.pump();
    expect(persistedReceipts().filter((receipt) => receipt.agentId === 'pm')).toHaveLength(receiptsBefore + 1);
    expect(userPackets(cli)).toHaveLength(2);
  });

  it('(d) D2 finalization barrier: a correction sent while EndTurn holds an accepted turn is queued, said once, and runs as the next turn', async () => {
    // Its own prerequisite, whatever ran before it: the PM's chat selected and a PM process that confirmed support.
    const cli = await confirmedPm();
    const receiptsBefore = persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length;
    const base = userPackets(cli).length;
    let reached = false;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    endTurn.hold = { entered: () => { reached = true; }, gate };
    try {
      await screen.send('Show me the summary.');
      await until(() => userPackets(cli).length === base + 1, 'the PM got its next turn');
      acknowledge(cli, userPackets(cli)[base]);
      const read = await bridgeTool(cli, 'unode_files', 'read_file', { path: 'summary.txt' });
      const receipt = /receipt-[0-9a-f-]{36}/.exec(read.text)?.[0];
      const accepted = await bridgeTool(cli, 'unode_team_bridge', 'publish_content_receipt', { receipt_id: receipt, state: 'shown' });
      expect(accepted.text).toMatch(/host is publishing receipt/i);
      // The final result: the delivery is consumed, and the EndTurn hook holds the turn on the barrier.
      cliResult(cli, 'Here is the summary.', 0.08);
      await until(() => reached, 'the EndTurn hook holds the finishing turn');
      const packets = userPackets(cli).length;
      const queuedBefore = notices('pm').filter((text) => text === STEER_QUEUED_NOTICE).length;
      expect(screen.composer().glyph, 'the turn is still running').toBe(STEER_GLYPH);
      await screen.send('Also include the totals.');
      for (let i = 0; i < 20; i++) await screen.pump();
      // Not written into the finishing turn: queued, and said once.
      expect(userPackets(cli).map((packet) => textOf(packet.message?.content)).slice(packets),
        'admission: no steer packet is written into a turn whose delivery was accepted and consumed').toEqual([]);
      expect(notices('pm').filter((text) => text === STEER_QUEUED_NOTICE),
        'queue: the correction is queued with one "runs after this turn" line').toHaveLength(queuedBefore + 1);
      endTurn.hold = undefined;
      open();
      await until(() => replies('pm').some((text) => text.includes('Summary: all good.') && !text.includes('Totals')), 'the original turn ends with its delivery');
      await until(() => persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length === receiptsBefore + 1, 'the original turn is settled once');
      // The following host turn receives the correction and publishes its revision.
      await until(() => userPackets(cli).length === packets + 1, 'the correction runs as the next turn');
      const next = userPackets(cli)[packets];
      expect(textOf(next.message?.content)).toContain('Also include the totals.');
      acknowledge(cli, next);
      const revisedRead = await bridgeTool(cli, 'unode_files', 'read_file', { path: 'totals.txt' });
      const revised = /receipt-[0-9a-f-]{36}/.exec(revisedRead.text)?.[0];
      const revision = await bridgeTool(cli, 'unode_team_bridge', 'publish_content_receipt', { receipt_id: revised, state: 'shown' });
      expect(revision.text).toMatch(/host is publishing receipt/i);
      cliResult(cli, 'Here are the totals.', 0.11);
      await until(() => replies('pm').some((text) => text.includes('Totals: 70.')), 'the revision is the next turn\'s outcome');
      await until(() => persistedReceipts().filter((receipt) => receipt.agentId === 'pm').length === receiptsBefore + 2, 'the next turn is settled');
      for (let i = 0; i < 10; i++) await screen.pump();
      expect(persistedReceipts().filter((receipt) => receipt.agentId === 'pm')).toHaveLength(receiptsBefore + 2);
    } finally {
      endTurn.hold = undefined;
      open();
    }
    // The test's whole budget (45 s) ends before the EndTurn hook's own 60 s window could: the barrier never times out.
  }, 45_000);

  it('(e) D3 Stop with a known cost: the held segment\'s reported cost survives once as partial; only the unread message is named; nothing restarts', async () => {
    await screen.select('stop-e');
    await screen.send('Summarise the logs.');
    await until(() => !!cliOf('stop-e'), 'the agent\'s CLI started and got its turn');
    const cli = cliOf('stop-e')!;
    acknowledge(cli, userPackets(cli)[0]);
    await until(() => screen.composer().glyph === STEER_GLYPH, 'the process confirmed');
    say(cli, 'The logs look fine.');
    await screen.send('Also check the error count.');
    await until(() => userPackets(cli).length === 2, 'the message was written into the running turn');
    const first = userPackets(cli)[1];
    // The CLI's last request was already in flight (design §2, run B): its result comes before it reads the message,
    // with a cost that is not the reference token price.
    cliResult(cli, 'The logs look fine.', 0.123456);
    // The CLI runs the message as its own next turn, which reads it.
    cliInit(cli);
    echo(cli, first);
    say(cli, 'Counting the errors');
    await until(() => String(chatProvider.liveMessages.get('stop-e')?.text ?? '').includes('Counting the errors'), 'the next CLI turn is under way');
    expect(history('stop-e').some((message: any) => message.turnFinal)).toBe(false);
    await screen.send('And the warning count.');
    await until(() => userPackets(cli).length === 3, 'a second message was written, and not read');
    await screen.stop();
    await until(() => persistedReceipts().some((receipt) => receipt.agentId === 'stop-e'), 'the stopped turn\'s usage receipt is persisted');
    for (let i = 0; i < 20; i++) await screen.pump();
    const receipts = persistedReceipts().filter((receipt) => receipt.agentId === 'stop-e');
    expect(receipts).toHaveLength(1);
    // The reported amount and basis, once; partial; the started CLI turn that reported nothing is an unattributed attempt.
    expect(receipts[0]).toMatchObject({
      providerAttempts: 2,
      coverageGap: 'one-or-more-attempts-unattributed',
      tokens: { input: 1_100, cachedInput: 1_000, output: 16, basis: 'reported-partial' },
      displayCost: { nanoUsd: '123456000', basis: 'api-equivalent', sourceId: 'provider-reported' },
    });
    // The held segment's progress is covered by this receipt, not counted beside it.
    expect(receipts[0].coveredProgressIds).toHaveLength(1);
    // Only the unread message is named, once; the one the agent read is not.
    expect(notices('stop-e').filter((text) => text.startsWith('Your message was not delivered'))).toEqual([unreadSteerNotice('And the warning count.')]);
    // The held result's text is in the kept chat history.
    expect(history('stop-e').map((message) => message.text).join('\n')).toContain('The logs look fine.');
    // Stopped, and nothing starts again: no turn, no process.
    expect(chatProvider.deps.listAgents().find((agent: any) => agent.id === 'stop-e').status).toBe('stopped');
    expect(screen.composer().glyph).toBe('↑');
    const connections = clis.length;
    for (let i = 0; i < 20; i++) await screen.pump();
    expect(userPackets(cli)).toHaveLength(3);
    expect(clis.length).toBe(connections);
  });

  it('(f) process replacement: a restarted agent shows ↓ until its new process confirms; the old process confirms nothing for it', async () => {
    await screen.select('restart-f');
    await screen.send('First task.');
    await until(() => !!cliOf('restart-f'), 'the agent\'s CLI started and got its turn');
    const oldCli = cliOf('restart-f')!;
    const oldTurn = userPackets(oldCli)[0];
    acknowledge(oldCli, oldTurn);
    await until(() => screen.composer().glyph === STEER_GLYPH, 'the first process confirmed');
    cliResult(oldCli, 'First task done.', 0.01);
    await until(() => replies('restart-f').includes('First task done.'), 'the first turn ends');
    const connections = clis.length;
    const restarting = host.commands.get('unode.agentRestart')!('restart-f') as Promise<unknown>;
    // A late word of the old process while it is being replaced.
    acknowledge(oldCli, oldTurn);
    echo(oldCli, oldTurn);
    await restarting;
    await until(() => clis.length > connections, 'the new process started');
    const newCli = clis[clis.length - 1];
    expect(newCli.pid).not.toBe(oldCli.pid);
    expect(newCli.argv).toEqual(expect.arrayContaining(['--resume', oldCli.sessionId, '--model', oldCli.model]));
    await screen.send('Second task.');
    await until(() => userPackets(newCli).length === 1, 'the new process got the turn');
    for (let i = 0; i < 10; i++) await screen.pump();
    expect(screen.composer()).toEqual({ glyph: QUEUE_GLYPH, label: QUEUE_LABEL });
    if (!oldCli.closed) acknowledge(oldCli, oldTurn);
    for (let i = 0; i < 10; i++) await screen.pump();
    expect(screen.composer()).toEqual({ glyph: QUEUE_GLYPH, label: QUEUE_LABEL });
    acknowledge(newCli, userPackets(newCli)[0]);
    await until(() => screen.composer().glyph === STEER_GLYPH, 'the new process confirmed');
    expect(screen.composer()).toEqual({ glyph: STEER_GLYPH, label: STEER_LABEL });
    cliResult(newCli, 'Second task done.', 0.02);
    await until(() => replies('restart-f').includes('Second task done.'), 'the second turn ends');
  });

  /*
   * Codex's audit of 611615ac, I1: a held result's text reached only the live chat buffer. A history restore while the
   * turn was held (as after a host reload) lost a result the person had seen. The held prose is now committed to the
   * kept chat at the hold, the turn keeps running, and the final reply does not show it a second time.
   */
  it('(g) a held result-only text is in the kept chat before anything else happens, and appears once after the turn ends', async () => {
    await screen.select('hold-g');
    await screen.send('Check the logs.');
    await until(() => !!cliOf('hold-g'), 'the agent\'s CLI started and got its turn');
    const cli = cliOf('hold-g')!;
    acknowledge(cli, userPackets(cli)[0]);
    await until(() => screen.composer().glyph === STEER_GLYPH, 'the process confirmed');
    await screen.send('Also count the errors.');
    await until(() => userPackets(cli).length === 2, 'the message was written into the running turn');
    const steer = userPackets(cli)[1];
    // The segment's text arrives only in its result, while the message is unread: the result is held.
    cliResult(cli, 'The logs look fine.', 0.02);
    const shown = () => String(chatProvider.liveMessages.get('hold-g')?.text ?? '') + history('hold-g').map((message) => message.text).join('\n');
    await until(() => shown().includes('The logs look fine.'), 'the held result-only text is on screen');
    // Before any further event: the saved chat state, restored by a fresh production chat view, has the held text.
    const saved = chatProvider.deps.state.get('roam.chat.hold-g', []) as Array<{ role: string; text: string }>;
    expect(saved.filter((message) => message.role === 'agent').map((message) => message.text), 'the saved chat holds the held text')
      .toContain('The logs look fine.');
    const restoredView = () => new chatProvider.constructor(chatProvider.extensionUri, { ...chatProvider.deps, presentation: undefined, onReply: () => () => {} });
    const restored = restoredView().loadHistory('hold-g') as Array<{ role: string; text: string }>;
    expect(restored.filter((message) => message.role === 'agent').map((message) => message.text), 'a fresh view restores the held text')
      .toContain('The logs look fine.');
    // The turn is still running, and the person can still steer it.
    expect(screen.composer()).toEqual({ glyph: STEER_GLYPH, label: STEER_LABEL });
    // The steer's own CLI turn completes the host turn.
    cliInit(cli);
    echo(cli, steer);
    say(cli, 'There are 3 errors.');
    cliResult(cli, 'There are 3 errors.', 0.05);
    await until(() => history('hold-g').some((message: any) => message.turnFinal), 'the turn ends');
    for (let i = 0; i < 5; i++) await screen.pump();
    const agentTexts = (messages: Array<{ role: string; text: string; runtimeNotice?: boolean }>) => messages
      .filter((message) => message.role === 'agent' && !message.runtimeNotice).map((message) => message.text);
    const occurrences = (texts: string[], needle: string) => texts.join('\n').split(needle).length - 1;
    expect(occurrences(agentTexts(history('hold-g')), 'The logs look fine.'), JSON.stringify(agentTexts(history('hold-g')))).toBe(1);
    expect(occurrences(agentTexts(history('hold-g')), 'There are 3 errors.')).toBe(1);
    const final = history('hold-g').find((message: any) => message.turnFinal)!;
    expect(final.text).toBe('There are 3 errors.');
    expect(occurrences(agentTexts(restoredView().loadHistory('hold-g')), 'The logs look fine.')).toBe(1);
    expect(screen.composer().glyph).toBe('↑');
  });
});

/*
 * v0.9.103 F2 (the Owner's option A), activation level (design §4.5; Codex's audit of 6b332fa3, deviation 6 and finding
 * 1): a turn the Claude CLI begins on its own after the request ended. The CLI's background-task notification and its
 * next init reach the real Claude backend and SessionManager; the offer is activation's own non-modal
 * showInformationMessage with Continue, and Continue goes through the chat's own request entry.
 */
const BACKGROUND_SUMMARY = 'Background command "Run sleep 15 then echo done" completed (exit code 0)';
const taskNotification = (cli: Cli, taskId: string, summary = BACKGROUND_SUMMARY) => send(cli, {
  type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: `toolu_${taskId}`, status: 'completed',
  output_file: `C:\\probe-tmp\\tasks\\${taskId}.output`, summary, uuid: randomUUID(), session_id: 's',
});

/** The offers activation shows: each waits for the person's choice, which the flow makes when it chooses. */
function offerWindow() {
  const offers: Array<{ text: string; choose: (choice: string | undefined) => void }> = [];
  const original = host.overrides['vscode.window.showInformationMessage'] as (...args: unknown[]) => unknown;
  host.overrides['vscode.window.showInformationMessage'] = (text: string, ...items: unknown[]) => (items[0] === 'Continue'
    ? new Promise<string | undefined>((resolve) => { offers.push({ text: String(text), choose: resolve }); })
    : original(text, ...items));
  return { offers, restore: () => { host.overrides['vscode.window.showInformationMessage'] = original; } };
}

/** The agent's first request, started and ended through the chat; its CLI is returned idle. */
async function endedFirstRequest(agentId: string, ask: string, answer: string, total: number): Promise<Cli> {
  await screen.select(agentId);
  await screen.send(ask);
  await until(() => !!cliOf(agentId), `${agentId}'s CLI started and got its turn`);
  const cli = cliOf(agentId)!;
  acknowledge(cli, userPackets(cli)[0]);
  cliResult(cli, answer, total);
  await until(() => replies(agentId).includes(answer), `${agentId}'s first request ends`);
  await until(() => persistedReceipts().some((receipt) => receipt.agentId === agentId), `${agentId}'s first receipt is persisted`);
  return cli;
}

const continuePackets = (cli: Cli) => userPackets(cli).filter((packet) => textOf(packet.message?.content).includes('Continue: something you started in the background'));

it.each([
  { id: 'trust-claude', sender: 'person' },
  { id: 'trust-teammate', sender: 'PM assignment' },
])('rebuilds the Claude tool gate after Workspace Trust for a $sender and resumes the same conversation', async ({ id, sender }) => {
  const trustKey = 'vscode.workspace.isTrusted';
  const disallowed = (cli: Cli) => {
    const flag = cli.argv.indexOf('--disallowedTools');
    if (flag < 0) return [];
    const nextFlag = cli.argv.findIndex((argument, index) => index > flag && argument.startsWith('--'));
    return cli.argv.slice(flag + 1, nextFlag < 0 ? undefined : nextFlag);
  };
  host.overrides[trustKey] = false;
  try {
    const restricted = await endedFirstRequest(id, 'Review the fixture in Restricted Mode.', 'Restricted Claude reply.', 0);
    expect(disallowed(restricted)).toEqual(expect.arrayContaining(['Write', 'Bash']));
    host.overrides[trustKey] = true;
    for (const listener of trustListeners) listener();
    expect(restricted.closed).toBe(false);
    const agentName = sender === 'PM assignment' ? 'Claude teammate' : 'Claude trust';
    await until(() => notices(id).includes(`${agentName} will use the trusted folder from its next request.`),
      'the restricted agent chat shows how to use the trusted folder');

    const restrictedWrite = { file_path: path.join(workspace, 'restricted-write.txt'), content: 'must stay unwritten' };
    send(restricted, { fixtureHook: { tool_use_id: 'toolu_stale_write', tool_name: 'Write', tool_input: restrictedWrite } });
    await until(() => restricted.hookResults.has('toolu_stale_write'), 'the old launch refuses a write after the grant');
    expect(restricted.hookResults.get('toolu_stale_write')).toMatchObject({
      allowed: false, reason: 'This agent will use the trusted folder from its next request.',
    });

    const file = path.join(workspace, `${id}.txt`);
    const instruction = `Write ${path.basename(file)} in the trusted workspace.`;
    let delegatedWrite: { pm: Cli; handle: string } | undefined;
    if (sender === 'PM assignment') {
      await screen.select('pm');
      const count = cliOf('pm') ? userPackets(cliOf('pm')!).length : 0;
      await screen.send('Delegate the trusted workspace write to the Claude teammate.');
      await until(() => !!cliOf('pm') && userPackets(cliOf('pm')!).length > count, 'the PM received the request');
      const pm = cliOf('pm')!;
      acknowledge(pm, userPackets(pm).at(-1)!);
      const dispatched = await bridgeTool(pm, 'unode_team_bridge', 'dispatch_task', {
        agent: id, instruction, contract: {
          version: 2, objective: instruction, expected_deliverable: path.basename(file),
          effects: { read_files: [], expected_file_effect: 'create' }, inputs: [],
          outputs: [{ output_id: 'report', path: file, kind: 'file', required: true }],
          constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['write'] },
          execution_strategy: 'delegate-required',
        },
      });
      expect(dispatched.isError, dispatched.text).toBe(false);
      const handle = dispatched.text.match(/Handle: ([^\s.]+)/)?.[1];
      expect(handle, dispatched.text).toBeDefined();
      delegatedWrite = { pm, handle: handle! };
      cliResult(pm, 'The write is delegated.', 0);
    } else {
      await screen.send(instruction);
    }
    await until(() => (!!cliOf(id) && cliOf(id) !== restricted) || userPackets(restricted).length > 1,
      'the next request reaches a Claude process');
    expect(userPackets(restricted)).toHaveLength(1);
    const trusted = cliOf(id)!;
    expect(trusted.argv).toEqual(expect.arrayContaining(['--resume', restricted.sessionId]));
    expect(disallowed(trusted)).not.toContain('Write');
    expect(disallowed(trusted)).not.toContain('Bash');
    const [turn] = userPackets(trusted);
    expect(textOf(turn.message?.content)).toContain(instruction);
    const input = { file_path: file, content: 'trusted fixture' };
    acknowledge(trusted, turn);
    await beforeTool(trusted, 'toolu_trust_write', 'Write', input);
    // The relay plays the native CLI and only writes after the real hook allows it.
    fs.writeFileSync(input.file_path, input.content);
    expect(fs.readFileSync(file, 'utf8')).toBe(input.content);
    expect(userPackets(trusted)).toHaveLength(1);
    cliResult(trusted, 'Trusted Claude reply.', 0);
    await until(() => replies(id).includes('Trusted Claude reply.'), 'the trusted Claude reply arrives');
    if (delegatedWrite) {
      const { pm, handle } = delegatedWrite;
      const resultWake = () => userPackets(pm).find(packet => textOf(packet.message?.content).includes('Trusted Claude reply.'));
      await until(() => !!resultWake(), 'the PM receives the trusted write result');
      acknowledge(pm, resultWake()!);
      const disposition = await bridgeTool(pm, 'unode_team_bridge', 'record_task_disposition', { handle, disposition: 'accepted' });
      expect(disposition.isError, disposition.text).toBe(false);
      cliResult(pm, 'The trusted write is accepted.', 0);
      await until(() => replies('pm').includes('The trusted write is accepted.'), 'the PM finishes the trusted write result turn');
    }
  } finally {
    host.overrides[trustKey] = true;
  }
});


describe.runIf(process.platform === 'win32')('v0.9.103 F2 through activate(): a turn the Claude CLI began on its own', () => {
  it('(h) one offer with Continue, none for a second wake while it is open; Continue sends one message; each wake is its own receipt of the request before it', async () => {
    const window = offerWindow();
    try {
      const cli = await endedFirstRequest('wake-h', 'Start the background job, h.', 'Started, h.', 0.25);
      // The first wake: the notification, then the CLI's own turn.
      taskNotification(cli, 'bg-h1');
      cliInit(cli);
      await until(() => window.offers.length === 1, 'the offer is shown');
      expect(window.offers[0].text).toBe(`Hal: something it started in the background finished after your request ended (${BACKGROUND_SUMMARY}). `
        + 'It can read files in that turn but cannot run commands or change files. To let it act on the result, press Continue.');
      say(cli, 'Wake one is done.');
      cliResult(cli, 'Wake one is done.', 0.375);
      await until(() => notices('wake-h').some((text) => text === 'Hal, in a turn it began on its own: Wake one is done.'), 'the wake\'s text is shown apart');
      expect(replies('wake-h')).not.toContain('Wake one is done.');
      // A second wake while the offer is open adds no second offer.
      taskNotification(cli, 'bg-h2');
      cliInit(cli);
      for (let i = 0; i < 20; i++) await screen.pump();
      expect(window.offers).toHaveLength(1);

      // Continue: one ordinary message of the person, written to the CLI and held behind the running wake.
      window.offers[0].choose('Continue');
      await until(() => continuePackets(cli).length === 1, 'Continue reached the CLI');
      const continued = continuePackets(cli)[0];
      expect(textOf(continued.message?.content)).toContain(continueMessageText(BACKGROUND_SUMMARY));
      expect(history('wake-h').filter((message) => message.role === 'user' && message.text === continueMessageText(BACKGROUND_SUMMARY))).toHaveLength(1);
      say(cli, 'Wake two is done.');
      cliResult(cli, 'Wake two is done.', 0.5);
      await until(() => notices('wake-h').some((text) => text === 'Hal, in a turn it began on its own: Wake two is done.'), 'the second wake ends');
      // The CLI reads Continue in a turn of its own: the request opens and ends with its own result.
      cliInit(cli);
      echo(cli, continued);
      say(cli, 'Checked the result, h.');
      cliResult(cli, 'Checked the result, h.', 0.75);
      await until(() => replies('wake-h').includes('Checked the result, h.'), 'the Continue request ends');
      await until(() => persistedReceipts().filter((receipt) => receipt.agentId === 'wake-h').length === 4, 'four receipts are persisted');
      for (let i = 0; i < 10; i++) await screen.pump();
      expect(continuePackets(cli)).toHaveLength(1);
      expect(window.offers).toHaveLength(1);

      // Codex's audit of 6b332fa3, finding 1 (the Owner: its own receipt).
      const receipts = persistedReceipts().filter((receipt) => receipt.agentId === 'wake-h');
      const wakes = receipts.filter((receipt) => String(receipt.usageUnitId).startsWith('wake:'));
      const turns = receipts.filter((receipt) => !String(receipt.usageUnitId).startsWith('wake:'));
      expect(turns, JSON.stringify(receipts)).toHaveLength(2);
      const [firstRequest, continueRequest] = turns.sort((a, b) => String(a.observedAt).localeCompare(String(b.observedAt)));
      expect(firstRequest.displayCost.nanoUsd).toBe('250000000');
      expect(wakes.map((receipt) => [receipt.requestId, receipt.displayCost.nanoUsd]))
        .toEqual([[firstRequest.requestId, '125000000'], [firstRequest.requestId, '125000000']]);
      expect(continueRequest.requestId).not.toBe(firstRequest.requestId);
      expect(continueRequest.displayCost.nanoUsd).toBe('250000000');
    } finally { window.restore(); }
  });

  it('(i) a stale offer, after a restart of that agent, sends nothing and says so', async () => {
    const window = offerWindow();
    try {
      const cli = await endedFirstRequest('wake-i', 'Start the background job, i.', 'Started, i.', 0.25);
      taskNotification(cli, 'bg-i1');
      cliInit(cli);
      await until(() => window.offers.length === 1, 'the offer is shown');
      const connections = clis.length;
      await host.commands.get('unode.agentRestart')!('wake-i');
      await until(() => clis.length > connections, 'the new process started');
      const warnings = host.warnings.length;
      window.offers[0].choose('Continue');
      await until(() => host.warnings.length > warnings, 'the person is told');
      expect(host.warnings.slice(warnings)).toEqual([OFFER_ENDED_NOTICE]);
      for (let i = 0; i < 10; i++) await screen.pump();
      for (const each of clis.filter((entry) => textOf(userPackets(entry)[0]?.message?.content).includes('agent "wake-i"'))) {
        expect(continuePackets(each)).toEqual([]);
      }
      expect(history('wake-i').filter((message) => message.role === 'user' && message.text.startsWith('Continue:'))).toEqual([]);
    } finally { window.restore(); }
  });

  it('(j) Continue while the agent works on another request sends nothing and says so', async () => {
    const window = offerWindow();
    try {
      const cli = await endedFirstRequest('wake-j', 'Start the background job, j.', 'Started, j.', 0.25);
      taskNotification(cli, 'bg-j1');
      cliInit(cli);
      await until(() => window.offers.length === 1, 'the offer is shown');
      say(cli, 'Wake is done, j.');
      cliResult(cli, 'Wake is done, j.', 0.375);
      await until(() => notices('wake-j').some((text) => text.startsWith('Jo, in a turn it began on its own:')), 'the wake ends');
      await screen.send('Another request, j.');
      await until(() => userPackets(cli).length === 2, 'the other request reached the CLI');
      const warnings = host.warnings.length;
      window.offers[0].choose('Continue');
      await until(() => host.warnings.length > warnings, 'the person is told');
      expect(host.warnings.slice(warnings)).toEqual(['That agent is working on another request; nothing was sent.']);
      for (let i = 0; i < 10; i++) await screen.pump();
      expect(continuePackets(cli)).toEqual([]);
      expect(history('wake-j').filter((message) => message.role === 'user' && message.text.startsWith('Continue:'))).toEqual([]);
      acknowledge(cli, userPackets(cli)[1]);
      cliResult(cli, 'Done, j.', 0.5);
      await until(() => replies('wake-j').includes('Done, j.'), 'the other request ends');
    } finally { window.restore(); }
  });
});

it('rejects every unexpected CLI executable before spawning it', async () => {
  await proveActivatedCliGuard(base);
});

it.each([false, true])('D2 joins Word reads on a Claude worker (existing conversation: %s)', async older => {
  // Previous flows leave idle CLI sessions occupying the activation's agent slots.
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => clis.every(cli => cli.closed), 'the previous CLI connections close', 10_000);
  const workerId = older ? 'docx-older' : 'docx-worker';
  const marker = `Compare three synthetic files on ${workerId}`;
  await writeTaskDocuments(workspace);
  const bytes = docxInputs.map(file => fs.readFileSync(path.join(workspace, file)));
  if (older) {
    await screen.select(workerId);
    await screen.send('Prepare to compare files.');
    await until(() => !!cliOf(workerId), 'the ordinary worker gets its initial request', 10_000);
    const worker = cliOf(workerId)!;
    expect((await bridgeRequest(worker, 'unode_team_bridge', 'tools/list', undefined, 10_000))?.result?.tools ?? []).toHaveLength(0);
    acknowledge(worker, userPackets(worker)[0]);
    cliResult(worker, 'Ready to compare files.', 0);
    await until(() => replies(workerId).includes('Ready to compare files.'), 'the ordinary reply settles', 10_000);
  }
  await screen.select('pm');
  await screen.send(`${marker}: ${docxInputs.join(', ')}.`);
  const pmRequest = () => {
    const cli = cliOf('pm');
    return cli && userPackets(cli).find(packet => textOf(packet.message?.content).includes(marker));
  };
  await until(() => !!pmRequest(), 'the PM receives this document request', 10_000);
  const pm = cliOf('pm')!;
  acknowledge(pm, pmRequest()!);
  const coordinator = await bridgeRequest(pm, 'unode_team_bridge', 'tools/list', undefined, 10_000);
  expect(coordinator.result.tools).toHaveLength(14);
  const dispatched = await bridgeTool(pm, 'unode_team_bridge', 'dispatch_task', {
    agent: workerId, instruction: marker, contract: taskDocumentContract(),
  }, { deadlineMs: 10_000 });
  expect(dispatched.isError, dispatched.text).toBe(false);
  cliResult(pm, 'The Word comparison is underway.', 0);
  await until(() => !!cliOf(workerId) && userPackets(cliOf(workerId)!).some(packet => textOf(packet.message?.content).includes(marker)),
    'the new worker attempt is received', 10_000);
  const worker = cliOf(workerId)!;
  const turn = userPackets(worker).at(-1)!;
  acknowledge(worker, turn);
  const bridge = await bridgeRequest(worker, 'unode_team_bridge', 'tools/list', undefined, 10_000);
  expect(bridge?.result?.tools.map((tool: { name: string }) => tool.name) ?? []).toEqual(older ? [] : ['read_task_document']);
  expect(textOf(turn.message?.content)).toContain(older ? 'line_numbers: true' : '__read_task_document with input ID doc-2');
  if (!older) {
    const mcp = fixtureMcpConfig(worker);
    const entry = Object.entries(mcp.mcpServers).find(([id]) => id.startsWith('unode_team_bridge'));
    expect(entry?.[1].alwaysLoad).toBe(true);
  }
  const deliveries = vi.spyOn(WorkspaceTools.prototype, 'observeTaskDocumentDelivery');
  try {
    for (const [index, file] of docxInputs.entries()) {
      const result = older
        ? await bridgeTool(worker, 'unode_files', 'read_file', { path: file, line_numbers: true }, { delayMs: 60, deadlineMs: 10_000 })
        : await bridgeTool(worker, 'unode_team_bridge', 'read_task_document', { input_id: `doc-${index}` }, { delayMs: 60, deadlineMs: 10_000 });
      expect(result.isError, result.text).toBe(false);
      expect(result.text).toContain(docxClauses[index]);
      await until(() => deliveries.mock.calls.some(([text]) => text === result.text), `the result for ${file} joined`, 10_000);
    }
    if (!older) {
      const denied = await bridgeTool(worker, 'unode_team_bridge', 'read_task_document', { input_id: 'undeclared' }, { deadlineMs: 10_000 });
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain('Use only a declared input ID');
    }
  } finally {
    deliveries.mockRestore();
  }
  const comparison = `${workerId}: Clause 4 conflicts [[D1:1-1]] [[D2:1-1]]. Currency [[D3:3-3]].`;
  cliResult(worker, comparison, 0);
  await until(() => userPackets(pm).some(packet => textOf(packet.message?.content).includes(comparison)),
    'the coordinator receives the new result and read record', 10_000);
  const report = textOf(userPackets(pm).at(-1)?.message?.content);
  expect(report).toContain('3 of 3 files read');
  expect(report).toContain('a.docx · lines 1–1 · source version');
  expect(report).toContain('b.docx · lines 1–1 · source version');
  expect(report).toContain('Some document content may be missing.');
  expect(docxInputs.map(file => fs.readFileSync(path.join(workspace, file)))).toEqual(bytes);
  acknowledge(pm, userPackets(pm).at(-1)!);
  cliResult(pm, `Comparison received from ${workerId}.`, 0);
  await until(() => replies('pm').some(text => text.startsWith(`Comparison received from ${workerId}.`)), 'the coordinator finishes its result turn', 10_000);
});

it('keeps the PM and running and queued work live after two hosted read gaps', async () => {
  await screen.select('pm');
  const marker = 'Check the team while two fixture tasks are waiting.';
  await screen.send(marker);
  const pmTurn = () => cliOf('pm') && userPackets(cliOf('pm')!).find(packet => textOf(packet.message?.content).includes(marker));
  await until(() => !!pmTurn(), 'the PM receives the read-gap request');
  const pm = cliOf('pm')!;
  acknowledge(pm, pmTurn()!);
  const workerId = 'read-gap-worker';
  const launchTask = (instruction: string) => bridgeTool(pm, 'unode_team_bridge', 'dispatch_task', {
    agent: workerId, instruction, contract: {
      version: 2, objective: instruction, expected_deliverable: 'A short factual reply.',
      effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], outputs: [],
      constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] },
      execution_strategy: 'delegate-required',
    },
  });
  const running = await launchTask('Report the morning figure.');
  expect(running.isError, running.text).toBe(false);
  await until(() => !!cliOf(workerId) && userPackets(cliOf(workerId)!).length === 1, 'the first worker is running');
  const worker = cliOf(workerId)!;
  const queued = await launchTask('Report the afternoon figure.');
  expect(queued.isError, queued.text).toBe(false);
  const before = await bridgeTool(pm, 'unode_team_bridge', 'inspect_task_status', {});
  expect(before.text).toMatch(/state: queued/);
  const serverId = Object.keys(fixtureMcpConfig(pm).mcpServers).find(id => id.startsWith('unode_team_bridge'))!;
  const name = `mcp__${serverId}__list_agents`;
  const cardCount = () => ((chatProvider as any).toolActivities.get('pm') ?? []).filter((card: any) =>
    card.outcome?.failureKind === 'read_unavailable').length;
  const originalCount = cardCount();
  for (let index = 0; index < 2; index++) {
    const id = `toolu_read_gap_${index}`;
    send(pm, { type: 'assistant', parent_tool_use_id: null, message: { content: [
      { type: 'tool_use', id, name, input: {}, caller: { type: 'direct' } },
    ] } });
    const read = await callBridge(pm, 'unode_team_bridge', 'list_agents', {}, id);
    expect(read.isError).toBe(false);
    send(pm, { type: 'user', parent_tool_use_id: null, message: { content: [
      { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: read.text }] },
    ] } });
  }
  await until(() => cardCount() === originalCount + 2, 'both gaps appear as local read failures');
  const after = await bridgeTool(pm, 'unode_team_bridge', 'inspect_task_status', {});
  expect(after.text).toMatch(/state: queued/);
  expect(pm.closed).toBe(false);
  expect(worker.closed).toBe(false);
  expect(userPackets(worker)).toHaveLength(1);
  cliResult(pm, 'The team is still working.', 0);
  await until(() => replies('pm').includes('The team is still working.'), 'the original PM turn ends normally');
  cliResult(worker, 'The morning figure is 4.', 0);
  await until(() => userPackets(worker).length === 2, 'the queued work starts after the running task ends');
  cliResult(worker, 'The afternoon figure is 5.', 0);
}, 45_000);

it('an enforcement Stop preserves independent running and queued work through one automatic rebind', async () => {
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => clis.every(cli => cli.closed), 'earlier fixture processes close', 10_000);
  const binds = vi.spyOn(TeamTools.prototype, 'bindCoordinatorLaunch');
  const retained = vi.spyOn(ResultDeliveryHost.prototype, 'retain');
  let saidPmWaits = false;
  const setPmLive = chatProvider.setPmLive.bind(chatProvider);
  const strips = vi.spyOn(chatProvider, 'setPmLive').mockImplementation((next: unknown) => {
    setPmLive(next);
    saidPmWaits ||= saysPmWaits();
  });
  try {
    await screen.select('pm');
    await screen.send('Check three independent fixture assignments.');
    await until(() => !!cliOf('pm'), 'the PM receives its request', 10_000);
    const pm = cliOf('pm')!;
    cliInit(pm);
    acknowledge(pm, userPackets(pm)[0]);
    const args = (agent: string, instruction: string) => ({
      agent, instruction, contract: {
        version: 2, objective: instruction, expected_deliverable: 'A short factual reply.',
        effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], outputs: [],
        constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] },
        execution_strategy: 'delegate-required',
      },
    });
    const first = await bridgeTool(pm, 'unode_team_bridge', 'dispatch_task', args('held-worker', 'Take the first measurement.'));
    expect(first.isError, first.text).toBe(false);
    const firstHandle = /Handle: ([0-9a-f-]+)/i.exec(first.text)![1];
    await until(() => !!cliOf('held-worker'), 'the independent worker starts', 10_000);
    const worker = cliOf('held-worker')!;
    const queued = await bridgeTool(pm, 'unode_team_bridge', 'dispatch_task', args('held-worker', 'Take the next measurement.'));
    expect(queued.isError, queued.text).toBe(false);
    const queueHandle = /Handle: ([0-9a-f-]+)/i.exec(queued.text)![1];
    expect((await bridgeTool(pm, 'unode_team_bridge', 'inspect_task_status', { handles: [queueHandle] })).text).toMatch(/state: queued/);

    const id = 'toolu_b36_correlated';
    const serverId = Object.keys(fixtureMcpConfig(pm).mcpServers).find(key => key.startsWith('unode_team_bridge'))!;
    const name = `mcp__${serverId}__dispatch_task`;
    const offending = args('joined-worker', 'Take the third measurement.');
    send(pm, { type: 'assistant', parent_tool_use_id: null, message: { content: [
      { type: 'tool_use', id, name, input: offending, caller: { type: 'direct' } },
    ] } });
    await beforeTool(pm, id, name, offending, 10_000);
    const crossed = await callBridge(pm, 'unode_team_bridge', 'dispatch_task', offending, id, 10_000);
    expect(crossed.isError, crossed.text).toBe(false);
    await until(() => !!cliOf('joined-worker'), 'the offending worker is admitted', 10_000);
    const excluded = cliOf('joined-worker')!;
    // Same current tool-use ID and host admission, but a malformed terminal packet.
    send(pm, { type: 'user', parent_tool_use_id: null, message: { content: [
      { type: 'tool_result', tool_use_id: id, is_error: 'broken', content: crossed.text },
    ] } });
    await until(() => pm.closed && excluded.closed, 'only the PM and correlated worker stop', 10_000);
    expect(worker.closed).toBe(false);
    expect(notices('pm').join('\n')).not.toContain('Teammates can finish work already assigned.');

    cliResult(worker, 'Independent measurement was 24.', 0);
    await until(() => userPackets(worker).length === 2, 'the accepted queue progresses without the PM', 10_000);
    cliResult(worker, 'Queued measurement was 36.', 0);
    await until(() => [firstHandle, queueHandle].every(handle => retained.mock.calls.some(([owner, row]) =>
      owner === 'pm' && row.handle === handle)), 'both independent bodies enter host custody', 10_000);
    await until(() => !!cliOf('pm'), 'automatic recovery starts a replacement PM', 10_000);
    const replacement = cliOf('pm')!;
    expect(replacement).not.toBe(pm);
    expect(replacement.argv).toEqual(expect.arrayContaining(['--resume', pm.sessionId]));
    const continuation = userPackets(replacement)[0];
    expect(userPackets(replacement)).toHaveLength(1);
    expect(textOf(continuation.message?.content)).toContain('The last command may or may not have run.');
    expect(textOf(continuation.message?.content)).toContain('Do not repeat it blindly.');
    cliInit(replacement);
    acknowledge(replacement, continuation);
    const recoveryNotice = 'UnodeAi could not confirm the last command. The PM is checking it and continuing.';
    await until(() => notices('pm').includes(recoveryNotice), 'Chat shows the recovery notice');
    expect(saidPmWaits).toBe(false);
    expect(binds.mock.calls).toHaveLength(2);
    expect(binds.mock.contexts[1]).toBe(binds.mock.contexts[0]);
    cliResult(replacement, 'I will review the saved measurements.', 0);
    const measurementsIn = (packet: Packet) => textOf(packet.message?.content)
      .match(/Independent measurement was 24\.|Queued measurement was 36\./g) ?? [];
    const offered = () => userPackets(replacement).slice(1);
    const measurements: string[] = [];
    let completedWakes = 0;
    // Finish each automatic turn before waiting for the next result, including review reminders.
    do {
      await until(() => offered().length > completedWakes, 'the replacement receives a saved-result wake', 10_000);
      const wake = offered()[completedWakes++];
      measurements.push(...measurementsIn(wake));
      acknowledge(replacement, wake);
      const reply = `I reviewed saved measurements in wake ${completedWakes}.`;
      cliResult(replacement, reply, 0);
      await until(() => replies('pm').some(text => text.startsWith(reply)), 'the replacement finishes the wake turn', 10_000);
    } while (measurements.length < 2 || offered().length > completedWakes);
    expect(measurements.sort()).toEqual(['Independent measurement was 24.', 'Queued measurement was 36.']);
    expect(offered()).toHaveLength(completedWakes);
    expect(userPackets(worker)).toHaveLength(2);
    expect(notices('pm').filter(line => line === recoveryNotice)).toHaveLength(1);
  } finally {
    binds.mockRestore();
    retained.mockRestore();
    strips.mockRestore();
    await host.commands.get('unode.stopAllAgents')!();
  }
}, 45_000);

it.each(['queued person', 'result only', 'two results', 'Stop before exit', 'Stop after exit', 'Restart', 'crash loop',
  'result exits after replacement'] as const)(
  'a waiting teammate result wakes a fresh Claude PM after exit [%s]', async scenario => {
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => clis.every(cli => cli.closed), 'earlier fixture processes close', 10_000);
  const manager = (host.views.get('unode.teamPanel') as { sessionManager: SessionManager }).sessionManager;
  const binds = vi.spyOn(TeamTools.prototype, 'bindCoordinatorLaunch');
  const retained = vi.spyOn(ResultDeliveryHost.prototype, 'retain');
  const starts = vi.spyOn(manager, 'start');
  const person = 'Please check the delivery schedule.';
  const answer = 'The fixture measured exactly 173 units.';
  const secondAnswer = 'The other fixture measured exactly 284 units.';
  const holdPreparation = Promise.withResolvers<void>();
  const prepare = ResultDeliveryHost.prototype.prepareWake;
  const preparing = vi.spyOn(ResultDeliveryHost.prototype, 'prepareWake').mockImplementation(async function (this: ResultDeliveryHost, ...args) {
    if (scenario === 'crash loop') await holdPreparation.promise;
    return prepare.apply(this, args);
  });
  const stopAfterExit = (event: { sessionId: string; data: { exitCode: number | null } }) => {
    if (scenario === 'Stop after exit' && event.sessionId === 'pm' && event.data.exitCode === 17) manager.interrupt('pm');
  };
  manager.on('session.stopped', stopAfterExit);
  try {
    await screen.select('pm');
    await screen.send('Collect an independent fixture measurement.');
    await until(() => !!cliOf('pm'), 'the original PM gets its turn', 10_000);
    const pm = cliOf('pm')!;
    const settle = async (agent: string, instruction: string, result: string) => {
      const dispatched = await bridgeTool(pm, 'unode_team_bridge', 'dispatch_task', {
        agent, instruction, contract: {
          version: 2, objective: instruction, expected_deliverable: 'A short factual reply.',
          effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], outputs: [], constraints: [], dependencies: [],
          required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required',
        },
      });
      expect(dispatched.isError, dispatched.text).toBe(false);
      const handle = /Handle: ([0-9a-f-]+)/i.exec(dispatched.text)![1];
      await until(() => !!cliOf(agent), 'the worker gets its assignment', 10_000);
      cliResult(cliOf(agent)!, result, 0);
      return handle;
    };
    const handle = await settle('held-worker', 'Measure the fixture.', answer);
    const otherHandle = scenario === 'two results' ? await settle('joined-worker', 'Measure the other fixture.', secondAnswer) : undefined;
    const tools = binds.mock.contexts[0];
    const saved = () => retained.mock.contexts[retained.mock.calls.findIndex(([id, row]) => id === 'pm' && row.handle === handle)];
    await until(() => !!saved()?.canDeliver('pm', handle) && tools.isAsyncResultReady(handle), 'the result is saved and ready in the old bridge', 10_000);
    if (otherHandle) await until(() => tools.isAsyncResultReady(otherHandle), 'the second result is ready');
    for (const waiting of saved()!.recover('pm').filter(result => result.handle === handle || result.handle === otherHandle)) {
      expect(manager.resultWakeQueued('pm', waiting.handle, waiting.resultRevision)).toBe(true);
    }
    const withPerson = scenario !== 'result only' && scenario !== 'crash loop';
    if (withPerson) await screen.send(person);
    expect(userPackets(pm)).toHaveLength(1);
    expect(manager.deliverySnapshot('pm').queuedIds).toHaveLength(withPerson ? 1 : 0);
    const launchCount = clis.length;
    const historyFloor = history('pm').reduce((latest, message) => Math.max(latest, message.seq ?? 0), 0);
    const newNotices = () => history('pm').filter(message => message.runtimeNotice && (message.seq ?? 0) > historyFloor)
      .map(message => message.text);
    const stops = () => newNotices().filter(line => line.startsWith('The Project Manager stopped at '));
    const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
    const savedStop = () => state.get<AwayStop>('unode.awayEvidence.v1.stop.pm');
    if (scenario === 'result exits after replacement') {
      windowState.focused = true;
      await screen.focus();
      windowState.focused = false;
      windowChanged(windowState);
      await screen.pump();
      expect(state.get<{ away?: unknown }>('unode.awaySummary.visit.v1')?.away).toBeDefined();
    }
    if (scenario === 'Stop before exit') await screen.stop();
    else if (scenario === 'Restart') await host.commands.get('unode.agentRestart')!('pm');
    else send(pm, { fixtureExit: 17 });
    await until(() => pm.closed && !tools.isAsyncResultReady(handle), 'the old process exits and its bridge loses readiness', 10_000);
    if (scenario === 'Stop before exit' || scenario === 'Stop after exit') {
      await flush(20);
      expect(manager.get('pm')?.status).toBe('stopped');
      expect(manager.get('pm')?.pendingStart).not.toBe(true);
      expect(manager.deliverySnapshot('pm').queuedIds).toEqual([]);
      expect(clis).toHaveLength(launchCount);
      expect(starts.mock.calls.filter(([id]) => id === 'pm')).toHaveLength(1);
      expect(userPackets(pm)).toHaveLength(1);
      expect(stops()).toHaveLength(scenario === 'Stop before exit' ? 0 : 1);
      return;
    }
    expect(saved()!.recover('pm')).toContainEqual(expect.objectContaining({ handle, text: expect.stringContaining(answer) }));
    expect(saved()!.canDeliver('pm', handle)).toBe(true);

    if (scenario === 'crash loop') {
      await until(() => clis.length > launchCount && preparing.mock.calls.length > 0, 'the replacement becomes ready and begins preparing the saved result');
      const replacement = clis[launchCount];
      expect(userPackets(replacement)).toHaveLength(0);
      send(replacement, { fixtureExit: 17 });
      await until(() => replacement.closed && manager.get('pm')?.status === 'stopped', 'the ready replacement exits before submission');
      holdPreparation.resolve();
      await flush(50);
      expect(manager.get('pm')?.status).toBe('stopped');
      expect(manager.get('pm')?.pendingStart).not.toBe(true);
      expect(clis).toHaveLength(launchCount + 1);
      expect(starts.mock.calls.filter(([id]) => id === 'pm')).toHaveLength(2);
      expect(saved()!.canDeliver('pm', handle)).toBe(true);
      expect(stops()).toHaveLength(1);
      return;
    }

    const returned = () => newNotices().find(line => line.includes('Your queued message was not sent') && line.includes(person));
    await until(() => !!cliOf('pm') || !!returned(), 'the saved result starts the replacement PM', 5_000);
    expect(returned(), 'the saved result must wake the PM without returning the queued message').toBeUndefined();
    const replacement = cliOf('pm')!;
    expect(replacement).not.toBe(pm);
    const packetText = () => userPackets(replacement).map(packet => textOf(packet.message?.content));
    if (withPerson) {
      expect(packetText()).toEqual([expect.stringContaining(person)]);
      expect(packetText()[0]).not.toContain(answer);
      expect(packetText()[0]).not.toContain(secondAnswer);
      acknowledge(replacement, userPackets(replacement)[0]);
      cliResult(replacement, 'The schedule is checked.', 0);
    }
    if (scenario === 'result exits after replacement') {
      await until(() => packetText().length === 2, 'the PM takes the result after the successful reply');
      expect(packetText()[1]).toContain(answer);
      const firstStop = savedStop();
      expect(firstStop?.reason).toBe('UnodeAi could not resume the interrupted PM request.');
      expect(stops()).toHaveLength(1);
      send(replacement, { fixtureExit: 17 });
      await until(() => replacement.closed && manager.get('pm')?.status === 'stopped', 'the PM exits in its result turn');
      await flush(50);
      expect(starts.mock.calls.filter(([id]) => id === 'pm')).toHaveLength(2);
      expect(stops()).toHaveLength(2);
      expect(stops()[1]).toMatch(/^The Project Manager stopped at \d{2}:\d{2}\. The process ended and UnodeAi could not confirm that its commands stopped\.$/);
      const latestStop = savedStop()!;
      expect(latestStop.at > firstStop!.at).toBe(true);
      const receipts = () => state.keys().filter(key => key.startsWith('unode.awaySummary.receipt.v1.'))
        .map(key => state.get<AwayReceipt>(key));
      windowState.focused = true;
      await screen.focus();
      await until(() => receipts().some(receipt => receipt?.stop?.at === latestStop.at), 'the return receipt carries the second stop time');
      expect(receipts().find(receipt => receipt?.stop?.at === latestStop.at)?.stop).toEqual(latestStop);
      return;
    }
    const remaining = new Set(otherHandle ? [answer, secondAnswer] : [answer]);
    const firstWake = withPerson ? 1 : 0;
    // The two bodies can be ready in one pass or finish saving at different times.
    for (let index = firstWake; index < firstWake + 4 && remaining.size; index++) {
      await until(() => packetText().length > index, 'the replacement gets its next result turn', 10_000);
      const text = packetText()[index];
      expect(text).not.toContain(person);
      for (const body of remaining) if (text.includes(body)) remaining.delete(body);
      acknowledge(replacement, userPackets(replacement)[index]);
      const reply = `The measurement is checked (${scenario}, turn ${index}).`;
      cliResult(replacement, reply, 0);
      await until(() => replies('pm').includes(reply), 'the result turn ends');
    }
    expect([...remaining]).toEqual([]);
    await until(() => !saved()!.canDeliver('pm', handle) && (!otherHandle || !saved()!.canDeliver('pm', otherHandle)), 'the receipts settle each saved result');
    const sent = packetText().join('\n');
    expect(sent.split(answer).length - 1).toBe(1);
    expect(sent.split(person).length - 1).toBe(withPerson ? 1 : 0);
    expect(sent.split(secondAnswer).length - 1).toBe(otherHandle ? 1 : 0);
    if (scenario === 'queued person') {
      expect(stops().filter(line => line.includes('could not resume the interrupted PM request.'))).toHaveLength(1);
    } else if (scenario === 'Restart') {
      expect(stops()).toEqual([]);
    }
  } finally {
    if (scenario === 'result exits after replacement') {
      windowState.focused = false;
      windowChanged(windowState);
    }
    manager.off('session.stopped', stopAfterExit);
    holdPreparation.resolve();
    preparing.mockRestore();
    starts.mockRestore();
    // Each case ends its result scope before the shared fixture starts its next conversation.
    retained.mock.contexts[0]?.scope('pm', 'coordinator-removed');
    binds.mockRestore();
    retained.mockRestore();
    await host.commands.get('unode.stopAllAgents')!();
  }
}, 45_000);

it('Chat says that the PM waits for a message after a stop it does not recover from, until the message is taken', async () => {
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => clis.every(cli => cli.closed), 'earlier fixture processes close', 10_000);
  try {
    await screen.select('pm');
    await screen.send('Start the fixture check.');
    await until(() => !!cliOf('pm'), 'the PM receives its request', 10_000);
    const pm = cliOf('pm')!;
    cliInit(pm);
    acknowledge(pm, userPackets(pm)[0]);
    send(pm, { type: 'assistant', parent_tool_use_id: null, message: { content: [
      { type: 'tool_use', id: 'toolu_strip_background', name: 'Bash', input: { command: 'echo strip-fixture' }, caller: { type: 'direct' } },
    ] } });
    send(pm, { type: 'system', subtype: 'task_started', session_id: pm.sessionId, task_type: 'local_bash',
      task_id: 'toolu_strip_task', tool_use_id: 'toolu_strip_background', is_backgrounded: true });
    await until(() => pm.closed, 'the PM stops', 10_000);
    await until(saysPmWaits, 'Chat says that the PM waits for a message', 3_000);
    await screen.send('Continue, please.');
    await until(() => !!cliOf('pm'), 'the message starts the PM', 10_000);
    const next = cliOf('pm')!;
    cliInit(next);
    await until(() => userPackets(next).length === 1, 'the PM takes the message', 10_000);
    acknowledge(next, userPackets(next)[0]);
    await until(() => !saysPmWaits(), 'Chat no longer asks for a message', 3_000);
    cliResult(next, 'The check is done.', 0);
    await until(() => replies('pm').includes('The check is done.'), 'the PM answers');
  } finally {
    await host.commands.get('unode.stopAllAgents')!();
  }
}, 45_000);

it('lets the new PM assign work to a stopped former PM after saving the roles in Agent Builder', async () => {
  await host.commands.get('unode.stopAllAgents')!();
  await until(() => clis.every(cli => cli.closed), 'earlier fixture processes close', 10_000);
  const manager = (host.views.get('unode.teamPanel') as { sessionManager: SessionManager }).sessionManager;
  const originalPanel = host.overrides['vscode.window.createWebviewPanel'];
  let html = '';
  let receive: ((message: unknown) => Promise<void>) | undefined;
  let dispose: (() => void) | undefined;
  host.overrides['vscode.window.createWebviewPanel'] = () => {
    html = '';
    return { webview: { get html() { return html; }, set html(value: string) { html = value; },
      cspSource: 'test:', options: {}, asWebviewUri: (uri: unknown) => uri,
      onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return { dispose() {} }; },
      postMessage: () => Promise.resolve(true),
    }, reveal() {}, dispose: () => dispose?.(),
    onDidDispose: (listener: () => void) => { dispose = listener; return { dispose() {} }; },
    onDidChangeViewState: () => ({ dispose() {} }) };
  };
  async function saveRole(id: string, roleKey: 'pm' | 'senior-dev') {
    await host.commands.get('unode.openAgentBuilder')!(id);
    await until(() => /let formToken = "([^"]+)"/.test(html), 'Agent Builder shows the editable form', 10_000);
    const formToken = /let formToken = "([^"]+)"/.exec(html)![1];
    const config = manager.get(id)!.config;
    await receive?.({ command: 'save', formToken, payload: {
      id, name: config.name, roleKey, providerId: 'anthropic', model: config.model,
      systemPrompt: 'Complete the fixture task.',
      skillIds: [roleKey === 'pm' ? 'project-management' : 'code-generation'], playbooks: [], mcpServers: [],
    } });
    expect(manager.get(id)?.config.role).toBe(roleKey);
  }
  const nextPmId = 'joined-worker';
  try {
    await screen.select('pm');
    await screen.send('Start a check before changing roles.');
    await until(() => !!cliOf('pm'), 'the original PM starts', 10_000);
    const original = cliOf('pm')!;
    cliInit(original);
    send(original, { type: 'assistant', parent_tool_use_id: null, message: { content: [
      { type: 'tool_use', id: 'toolu_role_background', name: 'Bash', input: { command: 'echo role-fixture' }, caller: { type: 'direct' } },
    ] } });
    send(original, { type: 'system', subtype: 'task_started', session_id: original.sessionId, task_type: 'local_bash',
      task_id: 'toolu_role_task', tool_use_id: 'toolu_role_background', is_backgrounded: true });
    await until(() => original.closed && saysPmWaits(), 'the original PM stops and waits', 10_000);
    await saveRole('pm', 'senior-dev');
    await saveRole(nextPmId, 'pm');
    expect(manager.coordinatorId()).toBe(nextPmId);

    await screen.select(nextPmId);
    await screen.send('Ask the former PM for a fixture result.');
    await until(() => !!cliOf(nextPmId), 'the new PM starts', 10_000);
    const next = cliOf(nextPmId)!;
    cliInit(next);
    const instruction = 'Report the fixture result.';
    const delegated = await bridgeTool(next, 'unode_team_bridge', 'dispatch_task', {
      agent: 'pm', instruction, contract: {
        version: 2, objective: instruction, expected_deliverable: 'A short factual reply.',
        effects: { read_files: [], expected_file_effect: 'none' }, inputs: [], outputs: [],
        constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['read'] },
        execution_strategy: 'delegate-required',
      },
    });
    expect(delegated.isError, delegated.text).toBe(false);
    await until(() => !!cliOf('pm'), 'the former PM starts for the new assignment without a person starting it', 10_000);
    expect(userPackets(cliOf('pm')!)[0].message?.content).toEqual(expect.stringContaining(instruction));
  } finally {
    await host.commands.get('unode.stopAllAgents')!();
    host.overrides['vscode.window.createWebviewPanel'] = originalPanel;
  }
}, 75_000);
