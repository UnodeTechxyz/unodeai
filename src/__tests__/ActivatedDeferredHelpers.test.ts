import { beforeAll, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { compileFunction } from 'node:vm';
import { build } from 'esbuild';
import type { PolicyRead } from '../settings/AdminPolicyAdapter';
import { context, installActivatedExtension, requests } from './support/activatedHarness';
import { bootWebviewScript } from '../views/__tests__/support/webviewBoot';
import { adminPolicyStatus } from '../settings/AuthoritySettings';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// Workbench and deferred policy checks wait for asynchronous activation work.
vi.setConfig({ testTimeout: 30_000 });
const adapter = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../settings/AdminPolicyLoader', async importOriginal => ({
  ...await importOriginal<typeof import('../settings/AdminPolicyLoader')>(),
  createAdminPolicyAdapter: () => adapter,
}));
const clocks = vi.hoisted(() => ({ sync: vi.fn(), async: vi.fn() }));
vi.mock('../views/WindowsClockAdapter', () => ({ queryWindowsClockSync: clocks.sync, queryWindowsClock: clocks.async }));

vi.mock('../extension', async () => {
  // Bundle the source in this sandbox so cold runs exercise the current mutation without transforming the
  // entire extension graph through Vitest. Keep the existing host, policy and process fixtures in that graph.
  const editor = await import('vscode');
  const editorExports = [
    'window', 'workspace', 'env', 'commands', 'languages', 'chat', 'l10n', 'version', 'Uri', 'Disposable',
    'EventEmitter', 'ExtensionKind', 'ExtensionMode', 'StatusBarAlignment', 'ViewColumn', 'FileType', 'FileSystemError',
    'ConfigurationTarget', 'QuickPickItemKind', 'ProgressLocation', 'CancellationTokenSource', 'RelativePattern',
    'Diagnostic', 'DiagnosticSeverity', 'CodeAction', 'CodeActionKind', 'Location', 'Position', 'Range', 'TabInputText',
    'TabInputWebview', 'ThemeColor', 'ThemeIcon', 'UIKind',
  ] as const;
  const modules = new Map<string, unknown>([
    ['vscode', Object.fromEntries(editorExports.map(key => [key, editor[key]]))],
    ['child_process', await import('child_process')],
    ['node:child_process', await import('node:child_process')],
    ['AdminPolicyLoader', await import('../settings/AdminPolicyLoader')],
    ['AuthoritySettings', await import('../settings/AuthoritySettings')],
    ['WindowsClockAdapter', await import('../views/WindowsClockAdapter')],
    ['codexCliPath', await import('../backend/codexCliPath')],
    ['cliRuntime', await import('../backend/cliRuntime')],
    ['RepositoryCliConfig', await import('../security/RepositoryCliConfig')],
  ]);
  const entry = resolve('src', 'extension.ts');
  const { outputFiles: [bundle] } = await build({
    entryPoints: [entry], bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external',
    plugins: [{ name: 'activation-fixtures', setup(builder) {
      builder.onResolve({ filter: /./ }, ({ path }) => {
        const name = path.split('/').at(-1)!;
        return modules.has(name) ? { path: name, external: true } : undefined;
      });
    } }],
  });
  const nativeRequire = createRequire(entry);
  const requireModule = (name: string) => modules.has(name) ? modules.get(name) : nativeRequire(name);
  const module = { exports: {} as typeof import('../extension') };
  compileFunction(bundle.text, ['require', 'module', 'exports', '__filename', '__dirname'], { filename: entry })(
    requireModule, module, module.exports, entry, dirname(entry));
  return module.exports;
});

let read: PolicyRead = { kind: 'absent', verified: true };
const posts: unknown[] = [];
const panels: Array<{ viewType: string; options: unknown; webview: { html: string }; receive?: (raw: unknown) => void }> = [];
beforeAll(() => {
  Object.assign(context.secrets, { get: async () => undefined });
  adapter.read.mockImplementation(async () => read);
  host.overrides['vscode.window.createWebviewPanel'] = (viewType: string, _title: string, options: unknown) => {
    const panel: typeof panels[number] = {
      viewType, options, webview: {
        html: '', cspSource: 'fixture:', postMessage: async (message: unknown) => { posts.push(message); return true; },
        onDidReceiveMessage: (listener: (raw: unknown) => void) => { panel.receive = listener; return { dispose() {} }; },
      } as typeof panels[number]['webview'],
    };
    panels.push(panel);
    return Object.assign(panel, { visible: true, viewColumn: 1, onDidDispose: () => ({ dispose() {} }),
      onDidChangeViewState: () => ({ dispose() {} }), dispose() {} });
  };
});
installActivatedExtension(host, () => {}, { agents: [] });

async function firstUsePanel() {
  const workbenches = () => panels.filter(panel => panel.viewType === 'unode.workbench');
  await vi.waitFor(() => expect(workbenches()).toHaveLength(1), { timeout: 10_000 });
  return workbenches()[0];
}

it('activates an empty profile and boots Workbench without reading policy or clock', async () => {
  const panel = await firstUsePanel();
  expect(panel.options).toMatchObject({ preserveFocus: true });
  const boot = bootWebviewScript(panel.webview.html);
  for (const callback of boot.listeners.focus ?? []) callback({});
  for (const message of boot.postedMessages) panel.receive?.(message);
  expect({ policy: adapter.read.mock.calls.length, registry: clocks.sync.mock.calls.length + clocks.async.mock.calls.length,
    reports: boot.postedMessages.filter(message => (message as { command: string }).command === 'clockReport') }).toEqual({ policy: 0, registry: 0, reports: [] });
  expect(requests).toHaveLength(0);
}, 30_000);

it('loads a restrictive policy on the first trusted interaction with Workbench', async () => {
  const panel = await firstUsePanel();
  const boot = bootWebviewScript(panel.webview.html);
  read = { kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'first-click', commands: { mode: 'none' } })) };
  for (const callback of boot.listeners.click ?? []) callback({ isTrusted: false, target: boot.body });
  const interaction = () => boot.postedMessages.find(message => (message as { command: string }).command === 'surfaceInteraction');
  expect(interaction()).toBeUndefined();
  for (const callback of boot.listeners.click ?? []) callback({ isTrusted: true, target: boot.body, preventDefault() {} });
  expect(interaction()).toBeDefined();
  // While the organization policy is still being read, moving between the first-use pages does not wait for it.
  let finishRead = () => {};
  adapter.read.mockImplementationOnce(() => new Promise(done => { finishRead = () => done(read); }));
  panel.receive?.(interaction());
  const prompt = vi.fn(async () => undefined);
  host.overrides['vscode.window.showInputBox'] = prompt;
  const act = (action: string, connectionId?: string) => { posts.length = 0; panel.receive?.({ command: 'firstUseAction', connectionId, page: /"page":"([^"]+)"/.exec(boot.script)![1], action }); };
  const phase = (): unknown => JSON.stringify(posts).match(/"phase":"(task|connect|start)"/g)?.at(-1);
  await vi.waitFor(() => expect(adapter.read).toHaveBeenCalledOnce());
  act('choose-bug');
  await vi.waitFor(() => expect(phase()).toBe('"phase":"connect"'));
  act('paste-key', 'unode');
  act('back');
  await vi.waitFor(() => expect(phase()).toBe('"phase":"task"'));
  act('choose-spreadsheet');
  await vi.waitFor(() => expect(phase()).toBe('"phase":"connect"'));
  expect(adminPolicyStatus()).toMatchObject({ kind: 'not-read' });
  finishRead();
  await vi.waitFor(() => expect(adminPolicyStatus()).toMatchObject({ kind: 'verified', policy: { revision: 'first-click' } }));
  // The key box asked for on the page that was left does not open on the new one; asking again opens it once.
  await new Promise(done => setTimeout(done, 50));
  expect(prompt).not.toHaveBeenCalled();
  act('paste-key', 'unode');
  await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
  expect(adapter.read).toHaveBeenCalledOnce();
});
