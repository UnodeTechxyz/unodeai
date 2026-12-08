import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

const ui = vi.hoisted(() => ({
  root: '', receive: undefined as any, dispose: undefined as any,
  pick: vi.fn(), input: vi.fn(), information: vi.fn(), warning: vi.fn(), command: vi.fn(), posted: vi.fn(),
  quick: vi.fn(),
  pickerErrors: [] as unknown[],
  providers: new Map<string, any>(), closeListeners: new Set<(doc: any) => void>(),
  open: vi.fn(), show: vi.fn(), providerDisposed: vi.fn(), listenerDisposed: vi.fn(),
}));
vi.mock('vscode', () => {
  return {
    Uri: { parse: (value: string) => ({ scheme: value.split(':')[0], toString: () => value }),
      file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
      joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: path.join(base.fsPath, ...parts), scheme: 'file' }) },
    QuickPickItemKind: { Separator: -1 }, ViewColumn: { One: 1 },
    ThemeIcon: class { constructor(readonly id: string) {} },
    l10n: { t: (value: string, ...args: unknown[]) => value.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)])) },
    commands: { executeCommand: ui.command },
    workspace: {
      registerTextDocumentContentProvider: (scheme: string, provider: any) => {
        ui.providers.set(scheme, provider);
        return { dispose: () => { ui.providers.delete(scheme); ui.providerDisposed(); } };
      },
      onDidCloseTextDocument: (listener: (doc: any) => void) => {
        ui.closeListeners.add(listener);
        return { dispose: () => { ui.closeListeners.delete(listener); ui.listenerDisposed(); } };
      },
      openTextDocument: ui.open,
      get workspaceFolders() { return [{ uri: { fsPath: ui.root, scheme: 'file' } }]; },
      getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback, inspect: () => undefined }),
      fs: { readFile: (uri: any) => fs.readFile(uri.fsPath), writeFile: (uri: any, data: Uint8Array) => fs.writeFile(uri.fsPath, data),
        createDirectory: (uri: any) => fs.mkdir(uri.fsPath, { recursive: true }), stat: (uri: any) => fs.stat(uri.fsPath),
        rename: (from: any, to: any) => fs.rename(from.fsPath, to.fsPath), delete: (uri: any) => fs.rm(uri.fsPath, { force: true }) },
    },
    window: {
      showTextDocument: ui.show,
      showQuickPick: ui.pick, showInputBox: ui.input, showInformationMessage: ui.information,
      createQuickPick: () => {
        let accept: () => void;
        let hide: () => void;
        let trigger: (button: any) => void;
        let triggerItem: (event: any) => Promise<void>;
        const picker = {
          items: [] as any[], selectedItems: [] as any[], buttons: [] as any[], enabled: true,
          onDidAccept: (fn: typeof accept) => { accept = fn; },
          onDidHide: (fn: typeof hide) => { hide = fn; },
          onDidTriggerButton: (fn: typeof trigger) => { trigger = fn; },
          onDidTriggerItemButton: (fn: typeof triggerItem) => { triggerItem = fn; },
          hide: () => hide(), dispose: () => {},
          clear: () => hide(),
          cleanup: () => trigger(picker.buttons[0]),
          remove: (item: any) => triggerItem({ item, button: item.buttons.find((button: any) => button.tooltip === 'Remove record') }),
          continue: (item: any) => triggerItem({ item, button: item.buttons.find((button: any) => button.tooltip === 'Continue') }),
          show: async () => {
            try {
              if (ui.quick.getMockImplementation()) { await ui.quick(picker); return; }
              const item = await ui.pick(picker.items, { placeHolder: 'Select workflow to run' });
              if (item) { picker.selectedItems = [item]; accept(); } else hide();
            } catch (error) {
              ui.pickerErrors.push(error);
              hide();
            }
          },
        };
        return picker;
      },
      showWarningMessage: ui.warning, showErrorMessage: ui.warning,
      createWebviewPanel: () => ({ reveal() {},
        webview: { cspSource: 'test:', html: '', postMessage: ui.posted,
          onDidReceiveMessage: (fn: any) => { ui.receive = fn; return { dispose() {} }; } },
        onDidDispose: (fn: any) => { ui.dispose = fn; return { dispose() {} }; },
      }),
    },
  };
});

import { showInterruptedWorkflowContinue, showRunWorkflowDialog } from '../../dialogs';
import { WorkflowEditor } from '../../views/WorkflowEditor';
import { WorkflowEngine, type GateDeps } from '../WorkflowEngine';
import { PersistenceManager } from '../../state/PersistenceManager';
import { MessageBus } from '../../bus/MessageBus';
import { SessionManager } from '../../session/SessionManager';
import { OpenAICompatBackend } from '../../backend/OpenAICompatBackend';
import type { AgentConfig, WorkflowConfig, WorkflowInstance } from '../../types';
import { createPersistentWorkflowEngine } from '../WorkflowRecovery';

// Real editor save/strict team-file reload, command dialog, bus, manager, API tool loop and engine.
// VS Code UI is scripted and provider replies are deterministic; no native host or HTTP.
const cleanup: Array<() => Promise<void>> = [];
const observed = { timeout: 60_000, interval: 10 };
const step = (id: string, autoTransition = true) => ({ id, from: 'requester', to: 'dev', action: id, autoTransition });
const definition = (): WorkflowConfig => ({ id: 'saved', name: 'Saved fixture', steps: [step('write'), step('finish')] });
const answer = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] });
const select = (label: string) => ({ choices: [{ message: { role: 'assistant', content: null,
  tool_calls: [{ id: 'select', type: 'function', function: { name: 'select_workflow_branch', arguments: JSON.stringify({ label }) } }] } }] });
const agent = (): AgentConfig => ({ id: 'dev', name: 'Developer', role: 'senior-dev', skill: '',
  provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, model: 'deepseek-chat',
  systemPrompt: 'Work.', allowedTools: [], autoApprove: true, workingDirectory: ui.root });
function memento() {
  const data = new Map<string, unknown>();
  return { get: (key: string, fallback: unknown) => structuredClone(data.has(key) ? data.get(key) : fallback),
    update: vi.fn(async (key: string, value: unknown) => {
      if (value === undefined) data.delete(key); else data.set(key, structuredClone(value));
    }), keys: () => [...data.keys()] };
}
async function setup(workflow = definition(), bodies: unknown[] = [answer('written output'), answer('final output')]) {
  const context = { workspaceState: memento(), globalState: memento() };
  const persistence = () => new PersistenceManager(context as any, undefined, () => ui.root);
  const bus = new MessageBus(); const requests: any[] = [];
  const manager = new SessionManager(4, bus, {
    createBackend: config => new OpenAICompatBackend(config, async (_url, init) => {
      requests.push(JSON.parse(init.body));
      const response = bodies.shift();
      const body = response instanceof Promise ? await response : response;
      if (!body) throw new Error('Unexpected fixture request');
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    }, undefined, undefined, undefined, { retryBaseMs: 0 }),
    resolveEnv: async () => ({ ROAM_API_KEY: 'synthetic-not-a-key' }),
  });
  manager.create(agent()); await manager.start('dev', { pin: 'take' });
  const author = new WorkflowEngine(manager, bus, undefined, undefined, persistence());
  WorkflowEditor.createOrShow({} as never, { listWorkflows: () => author.listWorkflows(),
    listAgents: () => [{ id: 'dev', name: 'Developer', role: 'senior-dev' }],
    saveWorkflow: value => author.saveWorkflow(value), deleteWorkflow: id => author.deleteWorkflow(id) });
  await ui.receive({ command: 'saveWorkflow', workflow });
  expect(ui.posted).toHaveBeenCalledWith({ command: 'saved', id: workflow.id });
  ui.dispose(); ui.dispose = undefined;
  // New persistence reader and engine, as after a team reload. No in-memory author definition reused.
  const stored = persistence(); let writes: (() => Promise<void>) | undefined;
  const engine = new WorkflowEngine(manager, bus, () => writes?.(), undefined, stored);
  cleanup.push(async () => { engine.dispose(); author.dispose(); await manager.stopAll(); manager.dispose(); bus.dispose(); });
  ui.input.mockResolvedValue('seed task');
  ui.pick.mockImplementation(async (items: any[]) => items.find(item => item.workflow?.builtin === false));
  const deps = { workflowEngine: engine, output: { info: vi.fn() } } as any;
  const teamPath = path.join(ui.root, '.unode', 'team.json');
  const edit = async (fn: (doc: any) => void) => { const doc = JSON.parse(await fs.readFile(teamPath, 'utf8')); fn(doc); await fs.writeFile(teamPath, JSON.stringify(doc)); };
  return { engine, manager, bus, requests, deps, stored, edit, persistence, workspaceState: context.workspaceState,
    duringSave: (fn: () => Promise<void>) => { writes = fn; } };
}
beforeEach(async () => {
  vi.clearAllMocks(); ui.quick.mockReset(); ui.providers.clear(); ui.closeListeners.clear();
  ui.open.mockImplementation(async (uri: any) => ({ uri, getText: () => ui.providers.get(uri.scheme).provideTextDocumentContent(uri) }));
  ui.show.mockResolvedValue(undefined);
  ui.root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-w3-'));
});
afterEach(async () => {
  ui.dispose?.(); ui.dispose = undefined;
  for (const fn of cleanup.splice(0).reverse()) await fn();
  await fs.rm(ui.root, { recursive: true, force: true });
  const [error] = ui.pickerErrors.splice(0);
  if (error) throw error;
});

describe('W3 saved workflow launch through the production command dialog', () => {
  it('saves via the editor, reloads, launches the linear definition with its seed, and retains the final output', async () => {
    const f = await setup(); await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('completed'), observed);
    const run = f.engine.getActiveWorkflows()[0];
    expect(run.origin).toBe('saved'); expect(run.lastResult?.output).toBe('final output');
    expect(run.context).toMatchObject({ request: 'seed task', write_output: 'written output', finish_output: 'final output' });
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.payload.instruction)).toEqual(['write', 'finish']);
    expect(f.requests).toHaveLength(2);
    const items = ui.pick.mock.calls[0][0];
    expect(items.filter((item: any) => item.kind === -1).map((item: any) => item.label)).toEqual(['Built-in', 'Saved']);
    expect(ui.input).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Describe the task to seed this workflow' }));
  });

  it.each(['explicit', 'default'] as const)('keeps an immediate %s branch jump to Auto Transition off', async kind => {
    const workflow = definition(); workflow.steps[0].branches = [{ label: 'ship', goto: 'finish' }, { label: 'otherwise', fallback: true, goto: 'finish' }];
    workflow.steps[1].autoTransition = false;
    const f = await setup(workflow, kind === 'explicit' ? [select('ship'), answer('choice made'), answer('branch output')] : [answer('default taken'), answer('branch output')]);
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('completed'), observed);
    expect(f.engine.getActiveWorkflows()[0].lastResult?.output).toBe('branch output');
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.payload.instruction)).toEqual(['write', 'finish']);
    expect(JSON.stringify(ui.information.mock.calls)).not.toContain('Auto Transition is off');
    expect(JSON.stringify(f.requests[0])).toContain('select_workflow_branch');
  });

  it('discloses each unchanged linear rerun boundary and inspects held progress after the definition is deleted', async () => {
    const workflow = definition(); workflow.steps[1].autoTransition = false;
    const f = await setup(workflow, [answer('first result'), answer('repeated result')]);
    for (let n = 1; n <= 2; n++) {
      await showRunWorkflowDialog(f.deps);
      await vi.waitFor(() => expect(f.engine.getActiveWorkflows().filter(r => r.status === 'paused')).toHaveLength(n), observed);
    }
    expect(ui.information.mock.calls.filter(([text]) => text.includes('Auto Transition is off'))).toHaveLength(2);
    const run = f.engine.getActiveWorkflows()[0];
    expect(run).toMatchObject({ currentStep: 'finish', lastVerifiedStep: 'write', workflowPhase: 'held', lastResult: { output: 'first result' } });
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(2);
    await f.edit(doc => { doc.workflows = []; });
    const restored = new WorkflowEngine(f.manager, f.bus);
    restored.restore(f.engine.exportState());
    f.deps.workflowEngine = restored;
    cleanup.push(async () => restored.dispose());
    ui.pick.mockImplementation(async (items: any[]) => {
      expect(items.some(i => i.label === 'Interrupted and paused runs')).toBe(true);
      return items.find(i => i.run?.id === run.id);
    });
    ui.information.mockResolvedValueOnce('Edit Workflow');
    await showRunWorkflowDialog(f.deps);
    expect(ui.show.mock.calls.at(-1)![0].getText()).toMatch(/Next step: finish\. Last verified step: write\.[\s\S]*first result[\s\S]*repeat completed work/);
    expect(ui.information).toHaveBeenLastCalledWith(
      'Auto Transition is off at step ‘finish’. Continue runs this step using the workflow as it was when this run started.',
      'Continue', 'Edit Workflow',
    );
    expect(ui.command).toHaveBeenCalledWith('unode.editWorkflow');
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(2);
  });

  it('marks a boundary conditional when a declared branch can bypass it', async () => {
    const workflow = definition(); workflow.steps[0].branches = [{ label: 'skip', goto: 'finish' }]; workflow.steps[1].autoTransition = false;
    const f = await setup(workflow, [answer('no selection')]); await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('paused'), observed);
    expect(ui.information).toHaveBeenCalledWith(expect.stringContaining('step "finish" if reached linearly'));
  });

  it.each(['edited', 'deleted'] as const)('rejects a %s selection and offers the picker', async change => {
    const f = await setup();
    ui.input.mockImplementation(async () => { await f.edit(doc => { if (change === 'deleted') doc.workflows = []; else doc.workflows[0].steps[0].action = 'changed'; }); return 'seed'; });
    ui.warning.mockResolvedValueOnce('Run Workflow'); await showRunWorkflowDialog(f.deps);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(ui.warning).toHaveBeenCalledWith(expect.stringContaining('deleted or edited'), 'Run Workflow');
    expect(ui.command).toHaveBeenCalledWith('unode.runWorkflow');
  });

  it('rechecks the stored definition after awaiting the dispatch-intent save', async () => {
    const f = await setup(); let edited = false;
    f.duringSave(async () => { if (!edited) { edited = true; await f.edit(doc => { doc.workflows[0].name = 'Changed during save'; }); } });
    await showRunWorkflowDialog(f.deps);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(f.engine.getActiveWorkflows()[0]).toMatchObject({ status: 'paused', heldReason: expect.stringContaining('deleted or edited') });
  });

  it('does not turn a cancelled launch into a held run when its pending definition recheck fails', async () => {
    const f = await setup(); const load = f.stored.loadTeamConfig.bind(f.stored); let reads = 0;
    vi.spyOn(f.stored, 'loadTeamConfig').mockImplementation(async () => {
      const doc = await load();
      if (++reads === 3) { // picker, launch resolution, then pre-enqueue recheck
        f.engine.cancel(f.engine.getActiveWorkflows()[0].id);
        return { ...doc!, workflows: [] };
      }
      return doc;
    });
    await showRunWorkflowDialog(f.deps);
    expect(f.engine.getActiveWorkflows()[0].status).toBe('cancelled');
    expect(f.engine.exportState()).toEqual([]);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(f.deps.output.info).not.toHaveBeenCalled();
  });

  it('resolves colliding built-in and saved IDs by source', async () => {
    const f = await setup(definition(), [answer('built-in output'), answer('written output'), answer('final output')]);
    await f.edit(doc => { doc.workflows[0].id = 'docs-generate'; });
    // Same ID is legal as supplied stored data; it must never replace the built-in selection.
    f.manager.create({ ...agent(), id: 'writer', name: 'Writer', role: 'tech-writer' });
    f.manager.get('dev')!.config.role = 'tester';
    await f.manager.start('writer', { pin: 'take' });
    ui.pick.mockImplementationOnce(async (items: any[]) => {
      expect(items.filter(i => i.workflow?.id === 'docs-generate')).toHaveLength(2);
      return items.find(i => i.workflow?.id === 'docs-generate' && i.workflow.builtin);
    });
    await showRunWorkflowDialog(f.deps);
    expect(f.engine.getActiveWorkflows()[0]).toMatchObject({ origin: 'builtin', config: { id: 'docs-generate' } });
    expect(f.bus.query({ type: 'task.assign' })[0].to).toBe('writer');
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('completed'), observed);
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows().find(r => r.origin === 'saved')?.status).toBe('completed'), observed);
    expect(f.bus.query({ type: 'task.assign' }).slice(1).map(m => m.payload.instruction)).toEqual(['write', 'finish']);
  });

  it.each(['gate', 'target', 'recipient'] as const)('blocks an unsupported %s with workflow/step diagnostics before dispatch', async kind => {
    const f = await setup(); await f.edit(doc => {
      const w = doc.workflows[0];
      if (kind === 'gate') w.gates = [{ after: 'write', objective: true }];
      if (kind === 'target') w.steps[0].branches = [{ label: 'bad', goto: 'missing' }];
      if (kind === 'recipient') w.steps[1].to = 'missing';
    });
    ui.warning.mockResolvedValueOnce('Edit Workflow'); await showRunWorkflowDialog(f.deps);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(ui.warning).toHaveBeenCalledWith(expect.stringContaining('Saved fixture'), 'Edit Workflow');
    const text = ui.warning.mock.calls.at(-1)![0];
    expect(text).toContain(kind === 'gate' ? 'Custom gates' : kind === 'target' ? 'write' : 'finish');
    if (kind === 'recipient') expect(text).toContain('Add the member to your team');
    expect(ui.command).toHaveBeenCalledWith('unode.editWorkflow');
  });

  it('discloses manual triggers before enqueue and pins the trigger data without executing it', async () => {
    const f = await setup(); const triggers = [{ type: 'schedule', config: { cron: '* * * * *' } }];
    await f.edit(doc => { doc.workflows[0].triggers = triggers; });
    f.bus.onType('task.assign', () => expect(ui.information).toHaveBeenCalledWith(expect.stringContaining('Configured triggers do not run')));
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('completed'), observed);
    expect(f.engine.getActiveWorkflows()[0].config.triggers).toEqual(triggers);
    expect((await f.stored.loadTeamConfig())!.workflows[0].triggers).toEqual(triggers);
    expect(f.requests).toHaveLength(2);
  });

  it('rejects Codex labels even with a default, but admits linear and default-only steps', async () => {
    const f = await setup(); f.manager.get('dev')!.config.backend = 'codex';
    await f.edit(doc => { doc.workflows[0].steps[0].branches = [{ label: 'ship', goto: 'finish' }, { label: 'default', fallback: true, goto: 'finish' }]; });
    await showRunWorkflowDialog(f.deps);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(ui.warning).toHaveBeenCalledWith(expect.stringMatching(/write.*Developer.*Codex.*Edit Workflow/), 'Edit Workflow');
    await f.edit(doc => { doc.workflows[0].steps[0].branches.shift(); });
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('completed'), observed);
    expect(f.bus.query({ type: 'task.assign' })[0].payload.workflowBranchLabels).toBeUndefined();
  });

  it('holds a labelled step when the route changes after launch preflight and before enqueue', async () => {
    const f = await setup(); await f.edit(doc => { doc.workflows[0].steps[1].branches = [{ label: 'again', goto: 'write' }]; });
    let saves = 0;
    f.duringSave(async () => { if (++saves === 2) f.manager.get('dev')!.config.backend = 'codex'; });
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('paused'), observed);
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.payload.instruction)).toEqual(['write']);
    expect(f.engine.getActiveWorkflows()[0]).toMatchObject({ currentStep: 'finish', heldReason: expect.stringMatching(/Developer.*Codex/) });
  });

  it('rechecks the member when a role resolves to a different recipient at the next dispatch', async () => {
    const f = await setup(); await f.edit(doc => {
      doc.workflows[0].steps[1].to = 'senior-dev';
      doc.workflows[0].steps[1].branches = [{ label: 'again', goto: 'write' }];
    });
    let saves = 0;
    f.duringSave(async () => {
      if (++saves === 2) {
        f.manager.get('dev')!.config.role = 'tester';
        f.manager.create({ ...agent(), id: 'new-recipient', name: 'Codex recipient',
          provider: { providerId: 'codex', apiKeySecretName: '' }, backend: 'codex' });
      }
    });
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.engine.getActiveWorkflows()[0]?.status).toBe('paused'), observed);
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.to)).toEqual(['dev']);
    expect(f.engine.getActiveWorkflows()[0].heldReason).toMatch(/finish.*Codex recipient.*Edit Workflow/);
  });

  it('lists all missing built-in recipients and opens Add agent without dispatching', async () => {
    const f = await setup();
    f.manager.get('dev')!.config.role = 'tech-writer';
    ui.pick.mockImplementationOnce(async (items: any[]) => items.find(i => i.workflow?.builtin && i.workflow.id === 'bug-fix'));
    ui.warning.mockResolvedValueOnce('Add agent');
    await showRunWorkflowDialog(f.deps);
    expect(ui.warning).toHaveBeenCalledWith('Workflow needs agents for: senior-dev, tester. Add them to your team first.', 'Add agent');
    expect(ui.command).toHaveBeenCalledWith('unode.addAgent');
    expect(f.engine.getActiveWorkflows()).toEqual([]);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(f.requests).toHaveLength(0);
  });

  it('inspects a paused built-in with its full multiline result in a read-only view without Edit Workflow or dispatch', async () => {
    const output = Array.from({ length: 200 }, (_, i) => `Result line ${i}: retained agent output.`).join('\n');
    const f = await setup(); f.engine.restore([{ id: 'paused', config: { id: 'bug-fix', name: 'Old built-in', steps: [step('old')] },
      origin: 'builtin', status: 'paused', currentStep: 'old', startedAt: 'retained time', context: { __unverifiedGates: [{ after: 'previous', reason: 'not run' }] },
      lastResult: { step: 'previous', output },
      lastVerifiedStep: 'previous', heldReason: 'Review needed.' }]);
    const before = f.engine.exportState();
    ui.information.mockResolvedValueOnce('Edit Workflow'); // Even an obsolete action must not edit a built-in.
    ui.pick.mockImplementationOnce(async (items: any[]) => items.find(i => i.run?.id === 'paused'));
    await showRunWorkflowDialog(f.deps);
    expect(ui.show).toHaveBeenCalledTimes(1);
    const [document, options] = ui.show.mock.calls[0];
    expect(document.getText()).toBe(`Old built-in\n\nReview needed.\n\nNext step: old. Last verified step: previous.\n\nLast result (previous): ${output}\n\nUnverified checks.`);
    expect(options).toEqual({ preview: false });
    expect(document.uri.scheme).toMatch(/^unode-workflow-run-/); // Content provider, no writable filesystem/untitled document.
    expect(ui.providers.has(document.uri.scheme)).toBe(true);
    expect(ui.information).not.toHaveBeenCalled();
    expect(ui.command).not.toHaveBeenCalled();
    expect(ui.input).not.toHaveBeenCalled(); expect(f.bus.query({ type: 'task.assign' })).toHaveLength(0);
    expect(f.requests).toHaveLength(0); expect(f.engine.exportState()).toEqual(before);
    for (const listener of ui.closeListeners) listener({ uri: { toString: () => 'unrelated:/document.md' } });
    expect(ui.providerDisposed).not.toHaveBeenCalled();
    for (const listener of ui.closeListeners) listener(document);
    expect(ui.providerDisposed).toHaveBeenCalledTimes(1); expect(ui.listenerDisposed).toHaveBeenCalledTimes(1);
    expect(ui.providers.size).toBe(0); expect(ui.closeListeners.size).toBe(0);
  });

  it('releases an inspection snapshot if the document cannot be opened', async () => {
    const f = await setup(); f.engine.restore([{ id: 'paused', config: { id: 'bug-fix', name: 'Built-in', steps: [step('old')] },
      origin: 'builtin', status: 'paused', currentStep: 'old', startedAt: '', context: {} }]);
    ui.pick.mockImplementationOnce(async (items: any[]) => items.find(i => i.run?.id === 'paused'));
    ui.open.mockRejectedValueOnce(new Error('Document unavailable'));
    await expect(showRunWorkflowDialog(f.deps)).rejects.toThrow('Document unavailable');
    expect(ui.providers.size).toBe(0); expect(ui.closeListeners.size).toBe(0);
    expect(ui.providerDisposed).toHaveBeenCalledTimes(1); expect(ui.listenerDisposed).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(0);
  });
});

const workflowKey = 'roam.workflows';
const denialKey = 'roam.removedWorkflowIds';
const choiceKey = 'roam.workflowCleanup';
function retainedRecord(id: string, startedAt?: string, origin: WorkflowInstance['origin'] = 'saved'): WorkflowInstance {
  const record: WorkflowInstance = {
    id, config: { ...definition(), name: id }, status: 'paused', workflowPhase: 'held', origin,
    startedAt: startedAt ?? '', currentStep: 'finish', context: { retained: id }, lastResult: { step: 'write', output: 'retained result' },
  };
  if (startedAt === undefined) delete (record as Partial<WorkflowInstance>).startedAt;
  return record;
}

function restoreRecords(f: Awaited<ReturnType<typeof setup>>, gateDeps: GateDeps = {}) {
  f.deps.workflowEngine.dispose();
  const persistence = f.persistence();
  const failures = vi.fn();
  const engine = createPersistentWorkflowEngine(f.manager, f.bus, persistence, gateDeps, vi.fn(), failures);
  f.deps.workflowEngine = engine;
  engine.restore(persistence.loadWorkflows());
  cleanup.push(async () => engine.dispose());
  return { engine, persistence, failures };
}

async function chooseCleanup(f: Awaited<ReturnType<typeof setup>>, enabled: boolean, inspect?: (items: any[], options: any) => void) {
  let open = true;
  ui.quick.mockImplementation((picker: any) => {
    expect(picker.buttons[0].tooltip).toBe('Run record cleanup');
    if (open) { open = false; picker.cleanup(); } else picker.clear();
  });
  ui.pick.mockImplementationOnce(async (items: any[], options: any) => {
    inspect?.(items, options);
    return items.find(item => item.enabled === enabled);
  });
  await showRunWorkflowDialog(f.deps);
}

describe('W4 retained record cleanup through the production Run Workflow command', () => {
  it('removes only the selected record, saves denials first, and keeps a 0.9.111-readable array after opt-in', async () => {
    const f = await setup();
    const removed = retainedRecord('remove', '2026-10-01T00:00:00Z');
    const kept = retainedRecord('keep', '2026-11-01T00:00:00Z');
    await f.stored.saveWorkflows([removed, kept]);
    f.bus.send('dev', 'workflow', 'task.complete', { instruction: 'Activity result' }, 'normal', removed.id);
    const { engine } = restoreRecords(f);
    const written = f.workspaceState.update.mock.calls;
    ui.quick.mockImplementation(async (picker: any) => {
      const rows = picker.items.filter((item: any) => item.run);
      expect(rows.map((item: any) => item.run.id)).toEqual(['keep', 'remove']);
      expect(rows[1].buttons[0].tooltip).toBe('Remove record');
      await picker.remove(rows[1]);
      expect(picker.items.some((item: any) => item.run?.id === removed.id)).toBe(false);
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(written.slice(-2).map(([key]) => key)).toEqual([denialKey, workflowKey]);
    expect(ui.information).toHaveBeenCalledWith('Run record removed.');
    expect(engine.getWorkflow(kept.id)?.lastResult?.output).toBe('retained result');

    await chooseCleanup(f, true, (items, options) => {
      expect(options).toMatchObject({ title: 'Run record cleanup', placeHolder: 'Applies to this workspace' });
      expect(items[0]).toMatchObject({ label: 'Off (keep all records)', description: 'Current choice' });
      expect(items[1].detail).toContain('No records are removed now.');
      expect(items[1].detail).toContain('Removed records cannot be restored.');
    });
    // 0.9.111 reads the raw Memento array and iterates it directly during restore.
    const legacy = f.workspaceState.get(workflowKey, []) as WorkflowInstance[];
    expect(Array.isArray(legacy)).toBe(true);
    const legacyIds = [];
    for (const record of legacy) legacyIds.push(record.id);
    expect(legacyIds).toEqual([kept.id]);
    expect(f.workspaceState.get(choiceKey, false)).toBe(true);
    expect(f.workspaceState.get(denialKey, [])).toEqual([removed.id]);
    const reloaded = restoreRecords(f);
    expect(reloaded.engine.getWorkflow(removed.id)).toBeUndefined();
    expect(reloaded.engine.getRunRecordCleanup().enabled).toBe(true);
    expect((await reloaded.engine.listWorkflows()).find(template => !template.builtin)?.savedDefinition).toEqual(definition());
    expect(f.bus.query({ type: 'task.complete' }).at(-1)?.payload.instruction).toBe('Activity result');
    expect(f.requests).toHaveLength(0);
  });

  it('keeps Off by default, orders ties and undated IDs, protects resumable runs, and stops pruning when Off', async () => {
    // Hold the restored assignment in flight while checking automatic cleanup's running-record exclusion.
    let finish!: () => void;
    const pending = new Promise(resolve => { finish = () => resolve(answer('resumed built-in')); });
    const f = await setup(definition(), [pending]);
    cleanup.push(async () => finish());
    const dated = Array.from({ length: 98 }, (_, n) => retainedRecord(`dated-${n}`, '2026-09-01T00:00:00Z',
      (['saved', 'unknown', 'builtin'] as const)[n % 3]));
    const undated = [retainedRecord('z-absent'), retainedRecord('M-invalid', 'invalid'), retainedRecord('a-invalid', 'bad')];
    const resumable = { ...retainedRecord('resumable', '2020-01-01T00:00:00Z', 'builtin'), status: 'running' as const,
      currentStep: 'write', heldReason: 'inconsistent legacy metadata', config: {
        ...definition(), steps: [step('write'), step('finish')],
      } };
    await f.stored.saveWorkflows([resumable, ...undated, ...dated]);
    const { engine, persistence } = restoreRecords(f);
    await vi.waitFor(() => expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1), observed);
    expect(engine.getRetainedRunRecords()).toHaveLength(101);
    expect(engine.getRetainedRunRecords().slice(-3).map(run => run.id)).toEqual(['M-invalid', 'a-invalid', 'z-absent']);
    expect(engine.canRemoveRunRecord(resumable.id)).toBe(false);
    expect(f.workspaceState.get(denialKey, [])).toEqual([]);
    await chooseCleanup(f, true, items => expect(items[1].detail).toContain('Choosing this now removes 1 older record in this workspace.'));
    expect(engine.getRetainedRunRecords().map(run => run.id).sort()).toEqual([...dated.map(run => run.id), 'M-invalid', 'a-invalid'].sort());
    expect(engine.getWorkflow(resumable.id)?.status).toBe('running');
    expect(ui.information).toHaveBeenCalledWith('Automatic cleanup is on for this workspace. Kept 100 eligible records; removed 1.');

    const missing = { ...retainedRecord('missing', '2024-01-01T00:00:00Z', 'builtin'), status: 'running' as const,
      currentStep: 'missing', config: { ...definition(), steps: [{ ...step('missing'), to: 'absent-member' }] } };
    const newlyHeld = retainedRecord('newly-held', '2026-10-01T00:00:00Z');
    engine.restore([missing, newlyHeld]);
    await vi.waitFor(() => expect(engine.getRunRecordCleanup().lastAutomaticCleanup).toEqual({ remaining: 100, removed: 2 }), observed);
    expect(engine.getWorkflow(missing.id)).toBeDefined();
    expect(engine.getWorkflow('M-invalid')).toBeUndefined();
    expect(engine.getWorkflow('a-invalid')).toBeUndefined();
    await chooseCleanup(f, false, (items, options) => {
      expect(items[1].description).toBe('Current choice');
      expect(options.placeHolder).toContain('Last cleanup kept 100 eligible records and removed 2.');
    });
    engine.restore([retainedRecord('after-off')]);
    await persistence.saveWorkflows(engine.exportState());
    expect(persistence.loadWorkflows()).toHaveLength(102);
    expect(restoreRecords(f).engine.getRunRecordCleanup().enabled).toBe(false);
  });

  it('leaves a failed removal inspectable in-session and filters its durable denial on reload', async () => {
    const f = await setup();
    const record = retainedRecord('remove-on-retry');
    await f.stored.saveWorkflows([record]);
    const { engine, persistence } = restoreRecords(f);
    await persistence.saveWorkflows(engine.exportState());
    const before = f.workspaceState.get(workflowKey, []);
    const update = f.workspaceState.update.getMockImplementation()!;
    f.workspaceState.update.mockImplementationOnce(update).mockRejectedValueOnce(new Error('array write failed'));
    ui.warning.mockResolvedValueOnce('Run Workflow');
    ui.quick.mockImplementation(async (picker: any) => {
      const row = picker.items.find((item: any) => item.run?.id === record.id);
      await picker.remove(row);
      expect(picker.items.some((item: any) => item.run?.id === record.id)).toBe(true);
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(f.workspaceState.get(workflowKey, [])).toEqual(before);
    expect(f.workspaceState.get(denialKey, [])).toEqual([record.id]);
    expect(f.persistence().loadWorkflows()).toEqual([]);
    expect(engine.getWorkflow(record.id)).toBeDefined();
    expect(ui.warning).toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'Run Workflow');
    expect(ui.command).toHaveBeenCalledWith('unode.runWorkflow');
    expect(ui.information).not.toHaveBeenCalledWith('Run record removed.');

    ui.quick.mockImplementation(async (picker: any) => {
      await picker.remove(picker.items.find((item: any) => item.run?.id === record.id));
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(engine.getWorkflow(record.id)).toBeUndefined();
    expect(ui.information).toHaveBeenCalledWith('Run record removed.');
    expect(f.workspaceState.get(workflowKey, undefined)).toEqual([]);
  });

  it('keeps the last saved choice on failure and offers cleanup even with no retained rows', async () => {
    const f = await setup();
    const { engine, persistence } = restoreRecords(f);
    await persistence.saveWorkflows(engine.exportState());
    const update = f.workspaceState.update.getMockImplementation()!;
    // Like VS Code Memento, the in-memory value can change before a save rejects.
    f.workspaceState.update.mockImplementationOnce(async (key, value) => {
      await update(key, value);
      throw new Error('choice write failed');
    });
    await chooseCleanup(f, true);
    expect(engine.getRunRecordCleanup().enabled).toBe(false);
    expect(f.persistence().loadWorkflowCleanup().enabled).toBe(false);
    expect(ui.information).not.toHaveBeenCalled();
    expect(ui.warning).toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'Run Workflow');
    await chooseCleanup(f, true);
    expect(f.persistence().loadWorkflowCleanup().enabled).toBe(true);
    expect(ui.information).toHaveBeenCalledWith('Automatic cleanup is on for this workspace. Kept 0 eligible records; removed 0.');
  });

  it('keeps a row whose run is now protected and refreshes a row already removed elsewhere', async () => {
    const f = await setup();
    await f.stored.saveWorkflows([retainedRecord('protected'), retainedRecord('elsewhere')]);
    const { engine } = restoreRecords(f);
    ui.quick.mockImplementation(async (picker: any) => {
      const protectedRow = picker.items.find((item: any) => item.run?.id === 'protected');
      const removedRow = picker.items.find((item: any) => item.run?.id === 'elsewhere');
      engine.getWorkflow('protected')!.status = 'running';
      await picker.remove(protectedRow);
      expect(engine.getWorkflow('protected')?.status).toBe('running');
      await engine.removeRunRecord('elsewhere');
      await picker.remove(removedRow);
      expect(picker.items.some((item: any) => item.run)).toBe(false);
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(ui.warning).toHaveBeenCalledExactlyOnceWith('This run is running or can resume. Its record was kept.');
    expect(ui.information).not.toHaveBeenCalled();
  });

  it('queues older saves before a cleanup and filters a later capture that still contains the removed run', async () => {
    const f = await setup();
    await f.stored.saveWorkflows([retainedRecord('older'), retainedRecord('survivor')]);
    const { engine, persistence } = restoreRecords(f);
    await persistence.saveWorkflows(engine.exportState());
    let unblock!: () => void;
    const stuck = new Promise<void>(resolve => { unblock = resolve; });
    const update = f.workspaceState.update.getMockImplementation()!;
    f.workspaceState.update.mockImplementationOnce(async (key, value) => { await stuck; await update(key, value); });
    const older = persistence.saveWorkflows(engine.exportState());
    let later!: Promise<void>;
    ui.quick.mockImplementation(async (picker: any) => {
      const removal = picker.remove(picker.items.find((item: any) => item.run?.id === 'older'));
      expect(engine.getWorkflow('older')).toBeDefined();
      const snapshot = engine.exportState();
      snapshot.find(run => run.id === 'survivor')!.context.progress = 'later';
      later = persistence.saveWorkflows(snapshot);
      unblock();
      await removal;
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    await Promise.all([older, later]);
    expect(f.workspaceState.update.mock.calls.slice(-4).map(([key]) => key)).toEqual([workflowKey, denialKey, workflowKey, workflowKey]);
    expect(persistence.loadWorkflows()).toEqual([expect.objectContaining({ id: 'survivor', context: { retained: 'survivor', progress: 'later' } })]);
  });
});

const manualDefinition = (): WorkflowConfig => ({ ...definition(), steps: [step('write'), step('finish', false), step('ship', false)] });
const boundaryCopy = 'Auto Transition is off at step ‘finish’. Continue runs this step using the workflow as it was when this run started.';
const saveFailureCopy = 'Continue could not be saved. This step was not sent.';
const recordRow = (picker: any, id: string) => picker.items.find((item: any) => item.run?.id === id);
const rowActions = (row: any) => row.buttons.map((button: any) => button.tooltip);

async function startManual(f: Awaited<ReturnType<typeof setup>>) {
  const { engine, persistence } = restoreRecords(f);
  await showRunWorkflowDialog(f.deps);
  const [run] = engine.getActiveWorkflows();
  await vi.waitFor(() => expect(persistence.loadWorkflows().find(r => r.id === run.id)?.manualBoundary).toBeDefined(), observed);
  return run;
}

describe('W5 Continue through Run Workflow', () => {
  it('continues from a reloaded picker row exactly once and uses pinned steps after an edit', async () => {
    const f = await setup(manualDefinition());
    const original = await startManual(f);
    const previousDispatch = original.workflowDispatchId;
    await f.edit(doc => { doc.workflows[0].steps[1].action = 'changed after launch'; });
    const { engine, persistence } = restoreRecords(f);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1);
    ui.quick.mockImplementation(async picker => {
      const originalRow = recordRow(picker, original.id);
      expect(rowActions(originalRow)).toEqual(['Remove record', 'Continue']);
      expect(originalRow.detail).toContain(boundaryCopy);
      const continued = picker.continue(originalRow);
      expect(recordRow(picker, original.id)).toBeUndefined();
      await picker.continue(originalRow);
      await continued;
      await vi.waitFor(() => expect(recordRow(picker, original.id)?.run.currentStep).toBe('ship'), observed);
      expect(recordRow(picker, original.id).boundary).not.toBe(originalRow.boundary);
      await picker.continue(originalRow);
      expect(recordRow(picker, original.id)?.run.currentStep).toBe('ship');
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    const assignments = f.bus.query({ type: 'task.assign' });
    expect(assignments.map(m => [m.correlationId, m.payload.instruction])).toEqual([[original.id, 'write'], [original.id, 'finish']]);
    expect(assignments[1].payload.metadata?.workflowDispatchId).not.toBe(previousDispatch);
    expect(assignments[1].payload.context).toMatchObject({ request: 'seed task', write_output: 'written output' });
    expect(engine.getWorkflow(original.id)).toMatchObject({ currentStep: 'ship', lastVerifiedStep: 'finish' });
    expect(persistence.loadWorkflows().find(run => run.id === original.id)?.manualBoundary?.dispatchId)
      .toBe(assignments[1].payload.metadata?.workflowDispatchId);
    expect(f.requests).toHaveLength(2);
  });

  it('continues from the read-only record notice after definition deletion and refreshes a stale notice', async () => {
    const f = await setup(manualDefinition());
    const original = await startManual(f);
    await f.edit(doc => { doc.workflows = []; });
    const { engine } = restoreRecords(f);
    ui.pick.mockImplementation(async items => items.find((item: any) => item.run?.id === original.id));
    let clickStale!: (action: string) => void;
    const staleNotice = new Promise<string>(resolve => { clickStale = resolve; });
    ui.information.mockReturnValueOnce(staleNotice).mockResolvedValueOnce('Continue');
    const older = showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(ui.information).toHaveBeenLastCalledWith(boundaryCopy, 'Continue', 'Edit Workflow'), observed);
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(engine.getWorkflow(original.id)?.currentStep).toBe('ship'), observed);
    clickStale('Continue');
    await older;
    expect(ui.command).toHaveBeenCalledWith('unode.runWorkflow');
    const record = ui.show.mock.calls[0][0];
    expect(record.uri.scheme).toMatch(/^unode-workflow-run-/);
    expect(record.getText()).toContain('Next step: finish. Last verified step: write.');
    expect(record.getText()).toContain(boundaryCopy);
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.payload.instruction)).toEqual(['write', 'finish']);
  });

  it('keeps a missing-recipient record without Continue after the agent returns', async () => {
    const f = await setup(manualDefinition());
    const original = await startManual(f);
    const { persistence } = restoreRecords(f);
    await f.manager.remove('dev');
    ui.warning.mockResolvedValueOnce('Add agent');
    ui.quick.mockImplementation(async picker => {
      const row = recordRow(picker, original.id);
      expect(rowActions(row)).toContain('Continue');
      await picker.continue(row);
      expect(rowActions(recordRow(picker, original.id))).toEqual(['Remove record']);
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(ui.warning).toHaveBeenCalledWith('Step ‘finish’ needs recipient ‘dev’. Add the member to your team to run this workflow again.', 'Add agent');
    expect(ui.command).toHaveBeenCalledWith('unode.addAgent');
    expect(persistence.loadWorkflows()[0].continueIssue).toEqual({ kind: 'missing-recipient', recipient: 'dev' });
    f.manager.create(agent()); await f.manager.start('dev', { pin: 'take' });
    const reloaded = restoreRecords(f);
    expect(reloaded.engine.getContinueBoundary(original.id)).toBeUndefined();
    expect(reloaded.engine.canRemoveRunRecord(original.id)).toBe(true);
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1);
  });

  it('opens Run Workflow from the interrupted-Continue notice and keeps the record read-only', async () => {
    const f = await setup(manualDefinition());
    const original = await startManual(f);
    const { engine, persistence } = restoreRecords(f);
    await persistence.saveWorkflows(persistence.loadWorkflows());
    const update = f.workspaceState.update.getMockImplementation()!;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    f.workspaceState.update.mockImplementationOnce(async (key, value) => { await update(key, value); await waiting; });
    const clicked = engine.continueRun(original.id, engine.getContinueBoundary(original.id)!);
    await vi.waitFor(() => expect(persistence.loadWorkflows()[0].continuingStep).toBe('finish'), observed);
    ui.warning.mockResolvedValueOnce('Run Workflow');
    const reloaded = restoreRecords(f, { notifyInterruptedContinue: showInterruptedWorkflowContinue });
    release(); await clicked;
    const message = 'The editor reloaded while continuing step ‘finish’. Its outcome is unproven. Open Run Workflow to inspect the record.';
    expect(ui.warning).toHaveBeenCalledExactlyOnceWith(message, 'Run Workflow');
    expect(ui.command).toHaveBeenCalledWith('unode.runWorkflow');
    ui.pick.mockImplementationOnce(async items => items.find(item => item.run?.id === original.id));
    await showRunWorkflowDialog(f.deps);
    expect(ui.show.mock.calls.at(-1)![0].getText()).toContain(message);
    expect(reloaded.engine.getContinueBoundary(original.id)).toBeUndefined();
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1);
  });

  it('rechecks branch capability after the continuation intent save', async () => {
    const workflow = manualDefinition();
    workflow.steps[1].branches = [{ label: 'again', goto: 'write' }];
    const f = await setup(workflow);
    const original = await startManual(f);
    const { persistence } = restoreRecords(f);
    await persistence.saveWorkflows(persistence.loadWorkflows());
    const update = f.workspaceState.update.getMockImplementation()!;
    f.workspaceState.update.mockImplementationOnce(async (key, value) => {
      await update(key, value);
      f.manager.get('dev')!.config.backend = 'codex';
    });
    ui.warning.mockResolvedValueOnce('Edit Workflow');
    ui.quick.mockImplementation(async picker => {
      await picker.continue(recordRow(picker, original.id));
      expect(rowActions(recordRow(picker, original.id))).toEqual(['Remove record']);
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(ui.warning).toHaveBeenCalledWith(expect.stringMatching(/finish.*cannot select a branch on Codex/), 'Edit Workflow');
    expect(ui.command).toHaveBeenCalledWith('unode.editWorkflow');
    expect(persistence.loadWorkflows()[0].continueIssue?.kind).toBe('incompatible-route');
    expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1);
  });

  it('restores a failed intent through ordered saves and retries only explicitly', async () => {
    const f = await setup(manualDefinition(), [answer('written output'), answer('other output'), answer('final output')]);
    const original = await startManual(f);
    const { engine, persistence } = restoreRecords(f);
    await persistence.saveWorkflows(persistence.loadWorkflows());
    const update = f.workspaceState.update.getMockImplementation()!;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.workspaceState.update.mockImplementationOnce(async (key, value) => {
      await update(key, value);
      await blocked;
      throw new Error('intent save failed after changing Memento');
    });
    ui.quick.mockImplementation(async picker => {
      const row = recordRow(picker, original.id);
      const attempt = picker.continue(row);
      const other = engine.run({ ...definition(), steps: [step('other')], description: 'Unrelated run' });
      release();
      await Promise.all([attempt, other]);
      expect(recordRow(picker, original.id)?.boundary).toBe(row.boundary);
      expect(persistence.loadWorkflows().find(r => r.id === original.id)).toMatchObject({ status: 'paused', manualBoundary: original.manualBoundary });
      expect(f.bus.query({ type: 'task.assign' }).filter(message => message.correlationId === original.id)).toHaveLength(1);
      await picker.continue(recordRow(picker, original.id));
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(ui.warning).toHaveBeenCalledExactlyOnceWith(saveFailureCopy);
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.payload.instruction)).toEqual(['write', 'other', 'finish']);
  });

  it('confirms the original hold before retrying if the first reconciliation also failed', async () => {
    const f = await setup(manualDefinition());
    const original = await startManual(f);
    const { persistence } = restoreRecords(f);
    await persistence.saveWorkflows(persistence.loadWorkflows());
    const update = f.workspaceState.update.getMockImplementation()!;
    f.workspaceState.update.mockImplementationOnce(async (key, value) => {
      await update(key, value);
      throw new Error('initial write rejected after the in-memory value changed');
    }).mockRejectedValueOnce(new Error('reconciliation rejected'));
    ui.quick.mockImplementation(async picker => {
      await picker.continue(recordRow(picker, original.id));
      expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1);
      expect(persistence.loadWorkflows()[0].continuingStep).toBe('finish');
      const writesBeforeRetry = f.workspaceState.update.mock.calls.length;
      await picker.continue(recordRow(picker, original.id));
      const retry = f.workspaceState.update.mock.calls.slice(writesBeforeRetry, writesBeforeRetry + 2);
      expect(retry).toEqual([
        [workflowKey, [expect.objectContaining({ id: original.id, status: 'paused', manualBoundary: original.manualBoundary })]],
        [workflowKey, [expect.objectContaining({ id: original.id, status: 'running', continuingStep: 'finish' })]],
      ]);
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    expect(ui.warning).toHaveBeenCalledExactlyOnceWith(saveFailureCopy);
    expect(f.bus.query({ type: 'task.assign' }).map(m => m.payload.instruction)).toEqual(['write', 'finish']);
  });

  it.each(['Remove', 'Continue'])('honors the %s claim when both actions race', async firstAction => {
    const f = await setup(manualDefinition());
    const original = await startManual(f);
    const { engine, persistence } = restoreRecords(f);
    await persistence.saveWorkflows(persistence.loadWorkflows());
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const update = f.workspaceState.update.getMockImplementation()!;
    f.workspaceState.update.mockImplementationOnce(async (key, value) => { await blocked; await update(key, value); });
    ui.quick.mockImplementation(async picker => {
      const row = recordRow(picker, original.id);
      expect(rowActions(row)).toEqual(['Remove record', 'Continue']);
      if (firstAction === 'Remove') {
        const removed = picker.remove(row);
        const stale = engine.continueRun(original.id, row.boundary);
        release(); await removed;
        await expect(stale).resolves.toBeUndefined();
        await picker.continue(row);
      } else {
        const continued = picker.continue(row);
        await picker.remove(row);
        release(); await continued;
      }
      picker.clear();
    });
    await showRunWorkflowDialog(f.deps);
    if (firstAction === 'Remove') {
      expect(engine.getWorkflow(original.id)).toBeUndefined();
      expect(persistence.loadWorkflowCleanup().removedIds).toEqual([original.id]);
      expect(f.bus.query({ type: 'task.assign' })).toHaveLength(1);
      expect(restoreRecords(f).engine.getWorkflow(original.id)).toBeUndefined();
    } else {
      expect(persistence.loadWorkflowCleanup().removedIds).toEqual([]);
      expect(f.bus.query({ type: 'task.assign' })).toHaveLength(2);
      expect(ui.warning).toHaveBeenCalledWith('This run is running or can resume. Its record was kept.');
    }
  });

  it('keeps every continuable hold outside opt-in and later automatic cleanup counts', async () => {
    const f = await setup(manualDefinition());
    const first = await startManual(f);
    await showRunWorkflowDialog(f.deps);
    await vi.waitFor(() => expect(f.persistence().loadWorkflows().filter(run => run.manualBoundary)).toHaveLength(2), observed);
    const manual = f.persistence().loadWorkflows().map(run => ({ ...run, startedAt: '2020-01-01T00:00:00Z' }));
    const ordinary = Array.from({ length: 102 }, (_value, index) => retainedRecord(`ordinary-${index}`, '2025-01-01T00:00:00Z'));
    await f.stored.saveWorkflows([...manual, ...ordinary]);
    const { engine, persistence } = restoreRecords(f);
    await chooseCleanup(f, true, items => expect(items[1].detail).toContain('removes 2 older records'));
    expect(persistence.loadWorkflows()).toHaveLength(102);
    engine.restore([retainedRecord('later-oldest', '2021-01-01T00:00:00Z')]);
    await vi.waitFor(() => expect(persistence.loadWorkflowCleanup().removedIds).toContain('later-oldest'), observed);
    expect(manual.every(run => engine.getContinueBoundary(run.id))).toBe(true);
    expect(persistence.loadWorkflows().some(run => run.id === first.id)).toBe(true);
  });
});
