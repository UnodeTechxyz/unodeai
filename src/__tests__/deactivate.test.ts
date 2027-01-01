import { readFileSync } from 'fs';
import { join } from 'path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { HostShutdown } from '../backend/processTree';
import { deactivateHost } from '../host/HostDeactivation';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * extension.ts's own deactivate(), run against stand-ins for the module state it reads. The extension does not load
 * outside VS Code, so the function's source is compiled alone and every name it uses is supplied here.
 */
function loadDeactivate(state: Record<string, unknown>): () => Promise<void> {
  const source = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');
  const start = source.indexOf('export async function deactivate(): Promise<void> {');
  const body = source.slice(start, source.indexOf('\n}\n', start) + 2).replace(/^export /, '');
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function('state', `with (state) { ${js}; return deactivate; }`)(state) as () => Promise<void>;
}

/** A window with a run save pending, whose every step writes what it did to `did`. */
function closingWindow(
  persistRunLedger: () => Promise<void>,
  chatDraftMirror?: { writePending(): boolean; flush(): Promise<boolean> },
  resultDrain: () => Promise<void> = async () => {},
  rosterPersistence: 'loading' | 'ready' = 'ready',
  fileRunHistory = false,
) {
  const did: string[] = [];
  const warnings: string[] = [];
  const hostShutdown = new HostShutdown();
  const voiceDispose = vi.fn();
  const gapWatchDispose = vi.fn();
  const beginShutdown = vi.fn((begin: () => void) => {
    const before = voiceDispose.mock.calls.length;
    begin();
    return voiceDispose.mock.calls.length - before;
  });
  const terminalDispose = vi.fn(async () => { did.push('terminals'); });
  let closeCalls = 0;
  const state = {
    rosterPersistence,
    hostGapWatch: { dispose: gapWatchDispose },
    agentRosterEdits: { retryUnsaved: vi.fn(async () => {}) },
    // v0.9.99: shutdown also closes the host, clearing its recovery reminders.
    resultDeliveryHost: { drain: resultDrain, close: vi.fn() },
    voiceInputHost: { dispose: voiceDispose },
    deactivateHost: (steps: Parameters<typeof deactivateHost>[0]) => deactivateHost({
      ...steps,
      beginShutdown: () => { beginShutdown(steps.beginShutdown); },
    }),
    hostShutdown,
    // v0.9.110 N: shutdown first takes the code-navigation host away.
    setCodeNavigationHost: () => undefined,
    stopAdminPolicy: vi.fn(),
    outputChannel: { info: () => undefined, warn: (message: string) => { warnings.push(message); } },
    dashboardRefreshTimer: undefined,
    runOwnerHeartbeatTimer: undefined,
    fileRunHistory,
    runHistoryFiles: fileRunHistory ? {
      flush: () => { did.push('file save'); return persistRunLedger(); },
      close: async () => { did.push('file drain'); },
    } : undefined,
    checkpointSaves: undefined,
    persistence: {
      closePersistence: () => {
        if (++closeCalls === 1) {
          did.push(`run save, shutdown begun: ${hostShutdown.started}`);
          return fileRunHistory ? Promise.resolve() : persistRunLedger();
        }
        did.push('final persistence drain');
        return Promise.resolve();
      },
    },
    taskHistory: { flush: async () => {} },
    messageBus: { exportMessages: () => [], dispose: () => { did.push('message bus disposed'); } },
    terminalManager: { disposeAll: terminalDispose },
    sessionManager: {
      hostExiting: () => { did.push('host exiting'); },
      shutdown: async () => { did.push('sessions'); },
      dispose: () => { did.push('sessions disposed'); },
      drainConversationWrites: async () => { did.push('final conversation drain'); },
    },
    directChildren: { stopAll: async () => { did.push('direct children'); } },
    nativeOfficeRenderer: { dispose: async () => { did.push('native renderer disposed'); } },
    // v0.9.108 (X2): the workbook recalculation engine's stages are released with the other native ones.
    workbookRecalcEngine: { dispose: async () => { did.push('workbook recalc disposed'); } },
    terminateChildProcessTree: async () => ({ status: 'already-stopped' }),
    resolveHostProgram: (program: string) => program,
    mcpHub: { stopAll: async () => { did.push('mcp'); } },
    agentChannels: new Map(),
    chatDraftMirror,
  };
  return { did, warnings, retryUnsaved: state.agentRosterEdits.retryUnsaved, resultHostClose: state.resultDeliveryHost.close, voiceDispose, gapWatchDispose, beginShutdown, terminalDispose, deactivate: loadDeactivate(state) };
}

const EVERY_STOP = ['host exiting', 'terminals', 'sessions', 'direct children', 'mcp'];

it('starts the file save before the stops and drains again after teardown', async () => {
  const saving = Promise.withResolvers<void>();
  const window = closingWindow(() => saving.promise, undefined, undefined, 'ready', true);
  const closing = window.deactivate();
  await tick();
  expect(window.did[0]).toBe('file save');
  expect(window.did).toEqual(expect.arrayContaining([...EVERY_STOP, 'file drain']));
  expect(window.did.indexOf('file drain')).toBeGreaterThan(window.did.indexOf('sessions disposed'));
  saving.resolve();
  await closing;
});

it('the actual shutdown starts the pending Off-save retry without delaying process stops', async () => {
  const window = closingWindow(async () => {});
  await window.deactivate();
  expect(window.retryUnsaved).toHaveBeenCalledOnce();
  expect(window.did).toEqual(expect.arrayContaining(EVERY_STOP));
});

it('the actual shutdown skips the Off-save retry when startup left an incomplete roster', async () => {
  const window = closingWindow(async () => {}, undefined, undefined, 'loading');
  await window.deactivate();
  expect(window.retryUnsaved).not.toHaveBeenCalled();
  expect(window.did).toEqual(expect.arrayContaining(EVERY_STOP));
});
const DISPOSAL = ['sessions disposed', 'native renderer disposed', 'workbook recalc disposed', 'message bus disposed', 'terminals', 'final persistence drain', 'final conversation drain'];

describe('the extension\'s deactivate (v0.9.96)', () => {
  it('disposes the host-gap watcher before shutdown starts', async () => {
    const window = closingWindow(async () => {});
    await window.deactivate();
    expect(window.gapWatchDispose).toHaveBeenCalledExactlyOnceWith();
    expect(window.gapWatchDispose.mock.invocationCallOrder[0]).toBeLessThan(window.beginShutdown.mock.invocationCallOrder[0]);
  });

  it('disposes voice capture inside beginShutdown before the first agent stop', async () => {
    const window = closingWindow(async () => {});
    await window.deactivate();
    expect(window.voiceDispose).toHaveBeenCalledOnce();
    expect(window.beginShutdown).toHaveBeenCalledOnce();
    expect(window.beginShutdown).toHaveReturnedWith(1);
    expect(window.voiceDispose.mock.invocationCallOrder[0]).toBeLessThan(window.terminalDispose.mock.invocationCallOrder[0]);
  });
  it('starts result recovery drain without holding back any stop or disposal', async () => {
    const drain = vi.fn(() => new Promise<void>(() => {}));
    const window = closingWindow(async () => {}, undefined, drain);
    let returned = false;
    void window.deactivate().then(() => { returned = true; });
    await tick();
    expect(drain).toHaveBeenCalledOnce();
    expect(window.resultHostClose).toHaveBeenCalledOnce();
    expect(window.did).toEqual(['run save, shutdown begun: true', ...EVERY_STOP, ...DISPOSAL]);
    expect(returned).toBe(false);
  });
  it('sends every stop while the run save never finishes, and disposes the services once the stops settle', async () => {
    const window = closingWindow(() => new Promise(() => undefined));
    let returned = false;
    void window.deactivate().then(() => { returned = true; });
    await tick();
    // The save takes its snapshot before the stops, as it always did, and is no longer waited for before them.
    expect(window.did).toEqual(['run save, shutdown begun: true', ...EVERY_STOP, ...DISPOSAL]);
    expect(returned).toBe(false);
  });

  it('starts a pending Workbench draft write with the other saves and still sends every stop first, though it never settles', async () => {
    const flushes: string[] = [];
    const window = closingWindow(async () => undefined, {
      writePending: () => true,
      flush: () => {
        flushes.push('draft copy write started');
        return new Promise<boolean>(() => undefined);
      },
    });
    let returned = false;
    void window.deactivate().then(() => { returned = true; });
    await tick();
    expect(flushes).toEqual(['draft copy write started']);
    expect(window.did).toEqual(['run save, shutdown begun: true', ...EVERY_STOP, ...DISPOSAL]);
    // VS Code ends the host on its own deadline; the stuck write never held a stop or a disposal back.
    expect(returned).toBe(false);
  });

  it('starts no draft write when none is pending', async () => {
    const flush = vi.fn(async () => true);
    const window = closingWindow(async () => undefined, { writePending: () => false, flush });
    await window.deactivate();
    expect(flush).not.toHaveBeenCalled();
    expect(window.did).toEqual(['run save, shutdown begun: true', ...EVERY_STOP, ...DISPOSAL]);
  });

  it('sends every stop, disposes and returns when the run save fails, and says so in the output channel', async () => {
    const window = closingWindow(() => Promise.reject(new Error('the disk is full')));
    await window.deactivate();
    expect(window.did).toEqual(['run save, shutdown begun: true', ...EVERY_STOP, ...DISPOSAL]);
    expect(window.warnings).toEqual(['A save while the window closed failed: Error: the disk is full']);
  });
});
