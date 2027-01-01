import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

function fixture(choice: string, fails = false, files = false) {
  const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'resetWorkspaceStateCommand');
  if (!fn) throw new Error('Missing actual reset command');
  const steps: string[] = [];
  const host = {
    vscode: { window: { showWarningMessage: vi.fn(async () => choice) }, commands: { executeCommand: vi.fn(async () => { steps.push('reload'); }) } },
    sessionManager: { getAll: () => [{ config: { id: 'worker' } }], remove: vi.fn(async () => { steps.push('remove'); }) },
    messageSaveTimer: undefined, runSaveTimer: undefined,
    resettingRunHistory: false,
    fileRunHistory: files,
    runHistoryFiles: files ? {
      resetIsPending: false,
      reset: vi.fn(async () => { steps.push('reset run files'); }),
      rememberResetCutover: vi.fn(async () => { steps.push('remember file cutover'); }),
    } : undefined,
    extensionContext: { globalState: {} },
    firstUseDeps: vi.fn(),
    firstUseController: { retire: vi.fn(async () => { steps.push('retire first use'); }) },
    FirstUseController: class {
      async rosterLoaded() { steps.push('restore first use'); }
    },
    chatDraftMirror: { retire: vi.fn(async () => { steps.push('retire'); }) },
    checkpointSaves: { reset: vi.fn(async (clear: () => Promise<void>) => { steps.push('settle edit history'); await clear(); }) },
    checkpointStore: { clear: vi.fn(() => { steps.push('clear edit history'); }) },
    persistence: { cancelOrdinaryPersistence: vi.fn(() => { steps.push('cancel'); }),
      flushPersistence: vi.fn(async () => { steps.push('drain old persistence'); }),
      resumePersistenceAfterResetFailure: vi.fn(),
      resetWorkspaceState: vi.fn(async () => { steps.push('reset'); }), deleteTeamFile: vi.fn(async () => {
      steps.push('delete'); if (fails) throw new Error('private-error-canary');
    }) },
    effectiveConnectionRegistry: { profiles: [{ id: 'openai', apiKeySecretName: 'API_KEY' }, { id: 'custom:owned', apiKeySecretName: 'CUSTOM_KEY' }] },
    secrets: { delete: vi.fn(async () => { steps.push('key'); }) },
    // v0.9.106: the unsent first goal of this workspace is cleared with the rest of its state.
    FIRST_USE_RECORD_KEY: 'unode.firstUse.v1',
    rootWorkspaceState: { update: vi.fn(async (key: string, value: unknown) => { steps.push(`clear ${key}=${String(value)}`); }) },
    outputChannel: { error: vi.fn() }, showResultNotice: vi.fn(async () => { steps.push('notice'); }),
  };
  const js = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run: () => Promise<void> = new Function('host', `with (host) { ${js}; return resetWorkspaceStateCommand; }`)(host);
  return { host, steps, run };
}

describe('actual reset command partial-failure truth', () => {
  it('drains old saves and resets run files before generic workspace keys are wiped', async () => {
    const { steps, run } = fixture('Reset', false, true);
    await run();
    expect(steps.slice(steps.indexOf('settle edit history'), steps.indexOf('clear edit history')))
      .toEqual(['settle edit history', 'drain old persistence', 'reset run files', 'retire', 'reset']);
    expect(steps.slice(-3)).toEqual(['delete', 'remember file cutover', 'reload']);
  });
  it('keeps generic persistence and draft writes available when Reset cannot reach the run folder', async () => {
    const { host, run } = fixture('Reset', false, true);
    const failure = new Error('Run folder unavailable');
    host.runHistoryFiles!.reset.mockRejectedValueOnce(failure);
    await expect(run()).rejects.toBe(failure);
    expect(host.persistence.flushPersistence).toHaveBeenCalledOnce();
    expect(host.persistence.resetWorkspaceState).not.toHaveBeenCalled();
    expect(host.persistence.resumePersistenceAfterResetFailure).toHaveBeenCalledOnce();
    expect(host.chatDraftMirror.retire).not.toHaveBeenCalled();
  });
  it('reports what was cleared and what was not; never reloads into an undeleted team or clears keys after refusal', async () => {
    const { host, steps, run } = fixture('Reset + clear built-in API keys', true); await run();
    expect(steps).toEqual(['retire first use', 'cancel', 'remove', 'settle edit history', 'retire', 'reset', 'clear edit history',
      'clear unode.firstUse.v1=undefined', 'delete', 'restore first use', 'notice']);
    expect(host.showResultNotice).toHaveBeenCalledExactlyOnceWith('error', expect.stringContaining('The window stayed open and API keys are still stored.'));
    expect(host.showResultNotice.mock.calls[0].join(' ')).not.toContain('private-error-canary');
    expect(host.outputChannel.error).toHaveBeenCalledWith(expect.stringContaining('private-error-canary'));
    expect(host.persistence.resumePersistenceAfterResetFailure).toHaveBeenCalledOnce();
    expect(host.vscode.commands.executeCommand).not.toHaveBeenCalled(); expect(host.secrets.delete).not.toHaveBeenCalled();
  });
  it('restores a live first-use controller when resetting persisted state fails before team deletion', async () => {
    const { host, steps, run } = fixture('Reset');
    const retired = host.firstUseController;
    const failure = new Error('reset failed before deleting team');
    host.persistence.resetWorkspaceState.mockRejectedValueOnce(failure);
    await expect(run()).rejects.toBe(failure);
    expect(retired.retire).toHaveBeenCalledOnce();
    expect(host.firstUseController).toBeInstanceOf(host.FirstUseController);
    expect(steps).toContain('restore first use');
    expect(host.checkpointStore.clear).not.toHaveBeenCalled();
    expect(host.persistence.deleteTeamFile).not.toHaveBeenCalled();
    expect(host.vscode.commands.executeCommand).not.toHaveBeenCalled();
  });
  it('retains the successful reset/key/reload order and never deletes custom gateway keys', async () => {
    const { host, steps, run } = fixture('Reset + clear built-in API keys'); await run();
    expect(steps).toEqual(['retire first use', 'cancel', 'remove', 'settle edit history', 'retire', 'reset', 'clear edit history',
      'clear unode.firstUse.v1=undefined', 'delete', 'key', 'reload']);
    expect(host.vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('permanently deletes .unode/team.json'), { modal: true }, 'Keep current workspace', 'Reset', 'Reset + clear built-in API keys');
    expect(host.secrets.delete).toHaveBeenCalledExactlyOnceWith('API_KEY'); expect(host.showResultNotice).not.toHaveBeenCalled();
  });
  it('does nothing when the real confirmation returns the non-consent choice', async () => {
    const { steps, run } = fixture('Keep current workspace', true); await run(); expect(steps).toEqual([]);
  });
});
