import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateLegacyCommandTools, legacyCommandMigrationNotice } from '../../host/LegacyCommandTools';

/*
 * v0.9.96: the Workbench composer's saved copy and the recovery of a Workbench tab that VS Code kept after an
 * extension host restart. These tests drive the real view and the real webview script through the production
 * attach paths (create, serializer restore, recovery), with the page's messages going through the real parser.
 */

interface FakePanel {
  panel: any;
  messages: Array<(message: unknown) => void>;
  disposeListeners: Array<() => void>;
}

const created: FakePanel[] = [];

function fakePanel(viewColumn: number): FakePanel {
  const fake: FakePanel = { panel: undefined, messages: [], disposeListeners: [] };
  const subscribe = <T>(list: T[]) => (listener: T, _thisArg?: unknown, disposables?: Array<{ dispose(): void }>) => {
    list.push(listener);
    const disposable = { dispose: () => { list.splice(list.indexOf(listener), 1); } };
    disposables?.push(disposable);
    return disposable;
  };
  fake.panel = {
    title: 'UnodeAi Workbench', visible: true, active: true, viewColumn,
    reveal: vi.fn(),
    dispose: vi.fn(() => { [...fake.disposeListeners].forEach((listener) => listener()); }),
    onDidDispose: subscribe(fake.disposeListeners),
    onDidChangeViewState: subscribe<() => void>([]),
    webview: {
      options: {}, html: '', cspSource: 'test:',
      postMessage: vi.fn(async () => true),
      onDidReceiveMessage: subscribe(fake.messages),
    },
  };
  return fake;
}

vi.mock('vscode', () => ({
  ViewColumn: { Active: -1, One: 1, Two: 2 },
  commands: { executeCommand: vi.fn() },
  window: {
    createWebviewPanel: vi.fn((_type: string, _title: string, column: number) => {
      const fake = fakePanel(column === -1 ? 1 : column);
      created.push(fake);
      return fake.panel;
    }),
  },
}));

import { ChatAgent, ChatViewDeps, ChatViewProvider } from '../ChatViewProvider';
import { ChatDraftMirror, CHAT_DRAFT_MIRROR_KEY, type ChatDraftMirrorStore } from '../chatDraftMirror';
import { projectionFixture } from './support/transcriptFixture';
import { bootWebviewScript } from './support/webviewBoot';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { hasUnavailableConnectionRepair, migrateAgentConfigOrRepair, RouteMigrationError } from '../../routes/RouteMigration';
import { BUILTIN_CONNECTION_REGISTRY } from '../../routes/ConnectionRegistry';

const pm: ChatAgent = { id: 'pm', name: 'PM', role: 'Project Manager', backend: 'openai' };
const dev: ChatAgent = { id: 'dev', name: 'Dev', role: 'Developer', backend: 'openai' };

function storeFor(available = true) {
  const values = new Map<string, unknown>();
  const pending: Array<() => void> = [];
  let hold = false;
  const store: ChatDraftMirrorStore = {
    available: () => available,
    get: <T>(key: string) => values.get(key) as T | undefined,
    update: (key, value) => new Promise<void>((resolve) => {
      const write = () => { values.set(key, JSON.parse(JSON.stringify(value))); resolve(); };
      if (hold) pending.push(write); else write();
    }),
  };
  return {
    store,
    copy: () => (values.get(CHAT_DRAFT_MIRROR_KEY) as { drafts: Record<string, { text: string }> } | undefined)?.drafts ?? {},
    incarnations: () => Object.keys((values.get(CHAT_DRAFT_MIRROR_KEY) as { incarnations?: Record<string, unknown> } | undefined)?.incarnations ?? {}),
    hold: () => { hold = true; },
    release: () => { hold = false; pending.splice(0).forEach((write) => write()); },
  };
}

function chat(options: { agents?: ChatAgent[]; backing?: ReturnType<typeof storeFor>; shuttingDown?: boolean; waitForRoster?: boolean } = {}) {
  let agents = options.agents ?? [pm, dev];
  const backing = options.backing ?? storeFor();
  const mirror = new ChatDraftMirror(backing.store);
  const chatState = new Map<string, unknown>();
  const shutting = { now: options.shuttingDown ?? false };
  const deps = {
    listAgents: () => agents,
    send: vi.fn(),
    interject: vi.fn(),
    interrupt: vi.fn(),
    onReply: () => vi.fn(),
    draftMirror: mirror,
    shuttingDown: () => shutting.now,
    waitForRoster: options.waitForRoster,
    state: {
      get: <T>(key: string) => chatState.get(key) as T | undefined,
      update: (key: string, value: unknown) => { chatState.set(key, value); return Promise.resolve(); },
    },
    getApprovals: () => ({ command: 'ask', write: 'none' }),
    setApproval: vi.fn(),
  } as unknown as ChatViewDeps;
  const provider = new ChatViewProvider({} as never, deps);
  return {
    provider, deps, mirror, backing, shutting,
    setAgents: (next: ChatAgent[]) => { agents = next; },
  };
}

/** The booted page of a panel, wired both ways: page posts reach the host handler, host posts reach the page. */
function page(fake: FakePanel, savedState?: unknown) {
  const boot = bootWebviewScript(fake.panel.webview.html, { state: savedState, liveRows: true });
  let forwarded = 0;
  const pump = () => {
    while (forwarded < boot.postedMessages.length) {
      const message = boot.postedMessages[forwarded++];
      [...fake.messages].forEach((listener) => listener(message));
    }
  };
  fake.panel.webview.postMessage.mockImplementation(async (message: unknown) => {
    (boot.listeners.message ?? []).forEach((listener) => listener({ data: message }));
    return true;
  });
  const input = boot.elements.get('input')!;
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) {
      pump();
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    }
  };
  return {
    boot, pump, input, settle,
    posted: (command: string) => boot.postedMessages.filter((message: any) => message.command === command) as any[],
    status: () => {
      const element = boot.elements.get('draftStatus')!;
      return element.hidden ? '' : String(element.textContent);
    },
    type: (text: string) => {
      input.value = text;
      (boot.listeners.input ?? []).forEach((listener) => listener());
    },
    send: () => (boot.listeners.click ?? []).find((listener) => listener.name === 'send')!(),
  };
}

const openWorkbench = (provider: ChatViewProvider) => {
  provider.openWorkbench(false);
  return created.at(-1)!;
};

beforeEach(() => {
  created.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the Workbench composer\'s saved copy (v0.9.96)', () => {
  it('copies a draft after a pause in typing, and shows a slow copy as pending until the write settles', async () => {
    const backing = storeFor();
    const { provider, mirror } = chat({ backing });
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    await workbench.settle();
    expect(workbench.posted('draftSync')).toHaveLength(1);
    const devEpoch = mirror.epochOf('dev');
    expect(devEpoch).toBeGreaterThan(0);
    backing.hold();
    workbench.type('half a thought');
    await vi.advanceTimersByTimeAsync(749);
    expect(workbench.posted('draftEdit')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await workbench.settle();
    expect(workbench.posted('draftEdit')).toEqual([expect.objectContaining({ agentId: 'dev', text: 'half a thought', epoch: devEpoch })]);
    expect(backing.copy()).toEqual({});
    await vi.advanceTimersByTimeAsync(2000);
    expect(workbench.status()).toBe('Saving a copy of this draft…');
    backing.release();
    await workbench.settle();
    expect(backing.copy().dev.text).toBe('half a thought');
    expect(workbench.status()).toBe('');
  });

  it('still copies at least every two seconds while typing never pauses', async () => {
    const { provider } = chat();
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    await workbench.settle();
    for (let keystroke = 1; keystroke <= 10; keystroke += 1) {
      workbench.type('x'.repeat(keystroke));
      await vi.advanceTimersByTimeAsync(500);
    }
    await workbench.settle();
    expect(workbench.posted('draftEdit').map((edit) => edit.text.length)).toEqual([4, 8]);
  });

  it('marks text typed after an unconfirmed send as newer than that send once its late acknowledgement arrives', async () => {
    const { provider } = chat();
    provider.selectAgent(dev.id);
    const fake = openWorkbench(provider);
    const workbench = page(fake);
    await workbench.settle();
    workbench.type('first message');
    // The acknowledgement is held back, as when the host was busy or restarting.
    fake.panel.webview.postMessage.mockImplementation(async () => true);
    workbench.send();
    workbench.pump();
    await vi.advanceTimersByTimeAsync(10_000);
    workbench.type('typed while unconfirmed');
    const accepted = (fake.panel.webview.postMessage.mock.calls as any[][])
      .map(([message]) => message).find((message: any) => message.command === 'sendAccepted');
    expect(accepted.draftSeq).toBeGreaterThan(0);
    (workbench.boot.listeners.message ?? []).forEach((listener) => listener({ data: accepted }));
    expect(workbench.input.value).toBe('typed while unconfirmed');
    const saved = workbench.boot.savedStates.at(-1) as { draftsByAgent: Record<string, { basis: number }> };
    expect(saved.draftsByAgent.dev.basis).toBeGreaterThanOrEqual(accepted.draftSeq);
  });

  it('copies a deletion at once, so a reload cannot bring back what the user removed', async () => {
    const backing = storeFor();
    const { provider } = chat({ backing });
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    workbench.type('remove me');
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    expect(backing.copy().dev.text).toBe('remove me');
    workbench.type('');
    await vi.advanceTimersByTimeAsync(0);
    await workbench.settle();
    expect(backing.copy()).toEqual({});
  });

  it('says so when a draft is too long for a copy, and sends no text of it', async () => {
    const { provider } = chat();
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    workbench.type('z'.repeat(1_000_001));
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    expect(workbench.posted('draftEdit').at(-1)).toMatchObject({ agentId: 'dev', text: '', overLimit: true });
    expect(workbench.status()).toBe('This draft is longer than 1,000,000 characters, so it has no saved copy. Only this tab holds it.');
  });

  it('keeps the sidebar out of it: VS Code reconnects the sidebar itself, so it sends no draft message', async () => {
    const { provider, mirror } = chat();
    const listeners: Array<(message: unknown) => void> = [];
    const view: any = {
      visible: true,
      webview: { options: {}, html: '', cspSource: 'test:', postMessage: vi.fn(async () => true), onDidReceiveMessage: (listener: any) => { listeners.push(listener); return { dispose() {} }; } },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
    };
    provider.resolveWebviewView(view);
    const sidebar = bootWebviewScript(view.webview.html, { liveRows: true });
    expect(sidebar.postedMessages.some((message: any) => message.command === 'draftSync')).toBe(false);
    // A sidebar message naming the Workbench's generation is still not the Workbench.
    const workbench = page(openWorkbench(provider));
    await workbench.settle();
    const surface = workbench.posted('draftSync')[0].surface;
    listeners.forEach((listener) => listener({ command: 'draftEdit', surface, agentId: 'dev', text: 'forged', revision: 99, epoch: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mirror.seed(new Set(['dev']))).toEqual([]);
  });

  it('retires the copy only when the host accepts that send, and a sidebar send leaves the Workbench copy alone', async () => {
    const backing = storeFor();
    const { provider, deps } = chat({ backing });
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    workbench.type('ship it');
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    expect(backing.copy().dev.text).toBe('ship it');

    // A send of the same agent from the sidebar is another composer's text, even one naming the Workbench's generation.
    const surface = workbench.posted('draftSync')[0].surface;
    (provider as any).onMessage({
      command: 'send', requestId: 'sidebar-1', agentId: 'dev', text: 'from the sidebar', mode: 'act', draftSurface: surface, draftRevision: Number.MAX_SAFE_INTEGER,
    }, 'sidebar');
    await workbench.settle();
    expect(backing.copy().dev.text).toBe('ship it');

    workbench.send();
    await workbench.settle();
    const [sent] = workbench.posted('send');
    expect(sent).toMatchObject({ agentId: 'dev', text: 'ship it', draftSurface: expect.any(String), draftRevision: expect.any(Number) });
    // The sidebar's send left dev running, so this one is accepted as a steering message.
    expect(deps.interject).toHaveBeenCalledWith('dev', 'ship it', { messageId: expect.any(String), ts: expect.any(String) }, 'act');
    expect(backing.copy()).toEqual({});
    expect(workbench.input.value).toBe('');
  });

  // v0.9.99 (audit I1): a send that waits for its file is settled by the draft as it was at the click. Text typed while
  // it waits is newer than that send, so the accepted send does not retire its saved copy.
  it('keeps the copy of text typed while a send waited for its file', async () => {
    const backing = storeFor();
    const { provider } = chat({ backing });
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    workbench.type('ship it');
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    (workbench.boot.listeners.drop ?? []).forEach((listener) => listener({
      preventDefault() {}, dataTransfer: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    }));
    workbench.send();
    workbench.type('ship it, and one more thing');
    for (let round = 0; round < 50 && workbench.posted('send').length === 0; round += 1) {
      await vi.advanceTimersByTimeAsync(10);
      await workbench.settle();
    }
    const [sent] = workbench.posted('send');
    expect(sent).toMatchObject({ agentId: 'dev', text: 'ship it' });
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    expect(backing.copy().dev.text).toBe('ship it, and one more thing');
    expect(workbench.input.value).toBe('ship it, and one more thing');
  });

  it('keeps the copy when the host rejects the send', async () => {
    const backing = storeFor();
    const { provider, setAgents } = chat({ backing });
    provider.selectAgent(dev.id);
    const workbench = page(openWorkbench(provider));
    workbench.type('keep me');
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    setAgents([pm]);
    workbench.send();
    await workbench.settle();
    expect(workbench.input.value).toBe('keep me');
    expect(workbench.posted('send')).toHaveLength(1);
    // A rejected send retires nothing: the saved copy still holds the text.
    expect(backing.copy().dev.text).toBe('keep me');
    // That revision was already copied, so it is not sent for copying again, and no save is shown as waiting.
    await vi.advanceTimersByTimeAsync(3000);
    await workbench.settle();
    expect(workbench.posted('draftEdit')).toHaveLength(1);
    expect(workbench.status()).toBe('');
  });

  it('retires the copy when a steering message is accepted', async () => {
    const backing = storeFor();
    const { provider, deps } = chat({ backing });
    provider.selectAgent(dev.id);
    provider.appendDelta(dev.id, 'working');
    const workbench = page(openWorkbench(provider));
    workbench.type('steer this way');
    await vi.advanceTimersByTimeAsync(750);
    await workbench.settle();
    workbench.send();
    await workbench.settle();
    expect(deps.interject).toHaveBeenCalledWith('dev', 'steer this way', { messageId: expect.any(String), ts: expect.any(String) }, 'act');
    expect(backing.copy()).toEqual({});
  });

  it('ignores a draft message of a replaced page generation, though it arrives on the live subscription', async () => {
    const { provider, mirror, shutting } = chat();
    provider.selectAgent(dev.id);
    const first = page(openWorkbench(provider));
    await first.settle();
    const oldSurface = first.posted('draftSync')[0].surface;
    shutting.now = true;
    created[0].panel.dispose();
    shutting.now = false;
    const restored = fakePanel(1);
    provider.restoreWorkbench(restored.panel, undefined);
    restored.messages.forEach((listener) => listener({ command: 'draftEdit', surface: oldSurface, agentId: 'dev', text: 'late', revision: 10, epoch: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mirror.seed(new Set(['dev']))).toEqual([]);
  });

  it('clears the copy when the user closes the Workbench, and keeps it when the window is closing', async () => {
    const backing = storeFor();
    const { provider, shutting } = chat({ backing });
    provider.selectAgent(dev.id);
    const closing = page(openWorkbench(provider));
    closing.type('survives a reload');
    await vi.advanceTimersByTimeAsync(750);
    await closing.settle();
    shutting.now = true;
    created[0].panel.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(backing.copy().dev.text).toBe('survives a reload');
    shutting.now = false;
    const reopened = page(openWorkbench(provider));
    await reopened.settle();
    created[1].panel.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(backing.copy()).toEqual({});
  });
});

describe('a Workbench rebuilt after an extension host restart (v0.9.96)', () => {
  async function savedCopy(text: string, agentId = 'dev') {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(agentId);
    const old = page(openWorkbench(before.provider));
    old.type(text);
    await vi.advanceTimersByTimeAsync(750);
    await old.settle();
    // The old host is gone without closing its page, as Restart Extension Host leaves it.
    created.length = 0;
    return backing;
  }

  it('restores the saved text and the agent in the old group, says it may be older, and sends nothing', async () => {
    const backing = await savedCopy('unsent words');
    const { provider, deps } = chat({ backing });
    // The new host starts on its first agent; nobody chose one in it.
    expect((provider as any).currentState().selectedAgentId).toBe('pm');
    provider.openRecoveredWorkbench(2);
    expect(created).toHaveLength(1);
    expect(created[0].panel.viewColumn).toBe(2);
    const rebuilt = page(created[0]);
    await rebuilt.settle();
    expect((provider as any).currentState().selectedAgentId).toBe('dev');
    expect(rebuilt.input.value).toBe('unsent words');
    expect(rebuilt.status()).toBe('This Workbench restored unsent text from its last saved copy. Text typed in the old tab after that copy was saved is not here.');
    expect(deps.send).not.toHaveBeenCalled();
    expect(deps.interject).not.toHaveBeenCalled();
    rebuilt.type('unsent words, continued');
    expect(rebuilt.status()).toBe('');
  });

  it('accepts one explicit new send from the rebuilt Workbench, exactly once, and retires its copy', async () => {
    const backing = await savedCopy('send this now');
    const { provider, deps } = chat({ backing });
    provider.openRecoveredWorkbench(1);
    const rebuilt = page(created[0]);
    await rebuilt.settle();
    rebuilt.send();
    await rebuilt.settle();
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(deps.send).toHaveBeenCalledWith('dev', 'send this now', 'act', [], expect.any(Number), expect.objectContaining({ historyId: expect.any(String) }), 'typed-send');
    expect(rebuilt.boot.postedMessages.filter((message: any) => message.command === 'send')).toHaveLength(1);
    expect(rebuilt.input.value).toBe('');
    expect(backing.copy()).toEqual({});
  });

  it('says when there was no saved copy to restore', async () => {
    const { provider } = chat();
    provider.openRecoveredWorkbench(1);
    const rebuilt = page(created[0]);
    await rebuilt.settle();
    expect(rebuilt.input.value).toBe('');
    expect(rebuilt.status()).toBe('UnodeAi had no saved copy of unsent text from the old Workbench tab.');
  });

  it('never opens a second live Workbench: a rebuild when one is attached, or an open recovery takes, creates none', () => {
    const { provider } = chat();
    openWorkbench(provider);
    provider.openRecoveredWorkbench(2);
    expect(created).toHaveLength(1);
    const gated = chat();
    gated.provider.setWorkbenchRecovery({ interceptOpen: () => true, changed: () => undefined });
    gated.provider.openWorkbench(false);
    expect(created).toHaveLength(1);
  });

  it('shows a tab the serializer restores while a Workbench is live as an older copy that runs nothing', async () => {
    const { provider } = chat();
    openWorkbench(provider);
    const late = fakePanel(2);
    provider.restoreWorkbench(late.panel, { draftsByAgent: { dev: { text: '<b>keep</b> & copy', editedAt: 5 } } });
    expect(late.panel.title).toBe('UnodeAi Workbench (older copy)');
    expect(late.panel.webview.options.enableScripts).toBe(false);
    expect(late.panel.webview.html).not.toContain('<script');
    expect(late.panel.webview.html).toContain('&lt;b&gt;keep&lt;/b&gt; &amp; copy');
    expect(late.panel.webview.html).toContain('<h2>Dev</h2>');
    expect(late.messages).toHaveLength(0);
    expect(provider.liveWorkbenchPlacement()).toEqual({ viewColumn: 1, visible: true });
  });

  it('drops a restored draft its agent\'s removal made stale, so an agent with the reused id inherits nothing', async () => {
    const { provider, mirror } = chat();
    provider.selectAgent(dev.id);
    provider.clearAgent('dev');
    expect(mirror.epochOf('dev')).toBeGreaterThan(0);
    provider.selectAgent(dev.id);
    const restored = fakePanel(1);
    provider.restoreWorkbench(restored.panel, { draftsByAgent: { dev: { text: 'for the removed dev', editedAt: 3 } } });
    const reloaded = page(restored, { draftsByAgent: { dev: { text: 'for the removed dev', editedAt: 3 } } });
    await reloaded.settle();
    expect(reloaded.input.value).toBe('');
    expect(reloaded.posted('draftSync')[0].drafts).toEqual([]);
  });

  it('drops restored text the host already accepted as a send, when the reload came before the page heard so', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    const live = page(openWorkbench(before.provider));
    await live.settle();
    const surface = live.posted('draftSync')[0].surface;
    // The host accepts the send; the page never processes the acknowledgement before the window reloads.
    (before.provider as any).onMessage({ command: 'send', requestId: 'r1', agentId: 'dev', text: 'already sent', mode: 'act', draftSurface: surface, draftRevision: 7 }, 'workbench');
    await before.mirror.flush();
    const { provider } = chat({ backing });
    provider.selectAgent(dev.id);
    const restored = fakePanel(1);
    const saved = { draftsByAgent: { dev: { text: 'already sent', editedAt: 7, epoch: 0, basis: 0 } } };
    provider.restoreWorkbench(restored.panel, saved);
    const reloaded = page(restored, saved);
    expect(reloaded.input.value).toBe('');
    await reloaded.settle();
    expect(reloaded.input.value).toBe('');
  });
});

/** The sidebar chat page, wired both ways like `page`. */
function sidebarPage(provider: ChatViewProvider, savedState?: unknown) {
  const listeners: Array<(message: unknown) => void> = [];
  const visibilityListeners: Array<() => void> = [];
  const view: any = {
    visible: true,
    webview: {
      options: {}, html: '', cspSource: 'test:',
      postMessage: vi.fn(async () => true),
      onDidReceiveMessage: (listener: (message: unknown) => void) => { listeners.push(listener); return { dispose() {} }; },
    },
    onDidChangeVisibility: (listener: () => void) => { visibilityListeners.push(listener); return { dispose() {} }; },
    onDidDispose: () => ({ dispose() {} }),
  };
  provider.resolveWebviewView(view);
  const setVisible = (visible: boolean) => {
    view.visible = visible;
    visibilityListeners.forEach(listener => listener());
  };
  const bootPage = (state?: unknown) => {
    const boot = bootWebviewScript(view.webview.html, { state, liveRows: true });
    view.webview.postMessage.mockImplementation(async (message: unknown) => {
      (boot.listeners.message ?? []).forEach((listener) => listener({ data: message }));
      return true;
    });
    let forwarded = 0;
    const pump = () => {
      while (forwarded < boot.postedMessages.length) {
        const message = boot.postedMessages[forwarded++];
        listeners.forEach(listener => listener(message));
      }
    };
    const drafts = () => ((boot.savedStates.at(-1) ?? state) as { draftsByAgent?: Record<string, { text: string; epoch: number }> } | undefined)?.draftsByAgent ?? {};
    return { boot, input: boot.elements.get('input')!, drafts, pump };
  };
  return { ...bootPage(savedState), bootPage, setVisible };
}

it('W0: a Sidebar draft survives iframe recreation with its original HTML and the host show snapshot', () => {
  const { provider, setAgents, deps } = chat({ agents: [pm] });
  const sidebar = sidebarPage(provider);
  // The HTML is generated before the new team member exists. VS Code keeps that HTML when collapsing the view.
  setAgents([pm, dev]);
  provider.refresh();
  const choose = (page: ReturnType<ReturnType<typeof sidebarPage>['bootPage']>, id: string) => {
    const select = page.boot.elements.get('agent')!;
    select.value = id;
    page.boot.dispatchElementEvent(select, 'change');
    page.pump();
    expect(select.value).toBe(id);
  };
  choose(sidebar, dev.id);
  sidebar.input.value = 'w0 draft';
  sidebar.boot.dispatchElementEvent(sidebar.input, 'input');
  choose(sidebar, pm.id);
  expect(sidebar.input.value).toBe('');
  choose(sidebar, dev.id);
  expect(sidebar.input.value).toBe('w0 draft');
  // A show without iframe recreation also sends a fresh snapshot, and must keep the text.
  sidebar.setVisible(false);
  sidebar.setVisible(true);
  expect(sidebar.input.value).toBe('w0 draft');
  const saved = structuredClone(sidebar.boot.savedStates.at(-1));
  expect(saved).toMatchObject({ draftsByAgent: { dev: { text: 'w0 draft' } } });

  sidebar.setVisible(false);
  const reopened = sidebar.bootPage(saved);
  expect(reopened.drafts()).toMatchObject({ dev: { text: 'w0 draft' } });
  expect(reopened.input.value).toBe('');
  expect(reopened.input.disabled).toBe(true);
  sidebar.setVisible(true);
  expect(reopened.boot.elements.get('agent')!.value).toBe(dev.id);
  expect(reopened.input.value).toBe('w0 draft');
  expect(reopened.input.disabled).toBe(false);
  expect(reopened.boot.elements.get('agent')!.disabled).toBe(false);
  // The page's own request can cause another snapshot after the visibility event.
  reopened.pump();
  expect(reopened.input.value).toBe('w0 draft');
  choose(reopened, pm.id);
  expect(reopened.input.value).toBe('');
  choose(reopened, dev.id);
  expect(reopened.input.value).toBe('w0 draft');
  // A genuine new WebviewView resolution instead receives fresh HTML but must likewise wait for the host.
  const resolved = sidebarPage(provider, structuredClone(reopened.boot.savedStates.at(-1)));
  expect(resolved.input.value).toBe('');
  resolved.pump();
  expect(resolved.input.value).toBe('w0 draft');
  // The next collapse of the new view also uses cached HTML. A removed member's replacement
  // must not briefly inherit the old draft, nor retain it after the live snapshot.
  const resolvedState = structuredClone(resolved.boot.savedStates.at(-1));
  resolved.setVisible(false);
  provider.clearAgent(dev.id);
  provider.selectAgent(dev.id);
  const replaced = resolved.bootPage(resolvedState);
  expect(replaced.input.value).toBe('');
  resolved.setVisible(true);
  replaced.pump();
  expect(replaced.input.value).toBe('');
  expect(replaced.drafts()).not.toHaveProperty(dev.id);
  expect(deps.send).not.toHaveBeenCalled();
  provider.dispose();
});

it('F1: folderless Sidebar draft reopens with an enabled composer', () => {
  const { provider, mirror } = chat({ backing: storeFor(false) });
  provider.selectAgent(dev.id);
  expect(mirror.available()).toBe(false);
  const sidebar = sidebarPage(provider);
  sidebar.pump();
  sidebar.input.value = 'folderless draft';
  sidebar.boot.dispatchElementEvent(sidebar.input, 'input');
  expect(sidebar.drafts()).toMatchObject({ dev: { text: 'folderless draft', epoch: 0 } });
  const saved = structuredClone(sidebar.boot.savedStates.at(-1));
  sidebar.setVisible(false);
  const reopened = sidebar.bootPage(saved);
  expect(reopened.input.disabled).toBe(true);
  sidebar.setVisible(true);
  reopened.pump();
  expect(reopened.input.value).toBe('folderless draft');
  expect(reopened.input.disabled).toBe(false);
  expect(reopened.boot.elements.get('send')!.disabled).toBe(false);
  expect(reopened.boot.elements.get('agent')!.disabled).toBe(false);
  expect(reopened.drafts()).toEqual(sidebar.drafts());
  provider.dispose();
});

it('F1: refused roster binds keyed drafts without pruning or re-entering pending on state pushes', async () => {
  const backing = storeFor();
  const before = chat({ backing });
  before.provider.selectAgent(dev.id);
  const live = page(openWorkbench(before.provider));
  await live.settle();
  live.type('dev draft');
  before.provider.selectAgent(pm.id);
  live.type('pm draft');
  await vi.advanceTimersByTimeAsync(750);
  await live.settle();
  await before.mirror.flush();
  const saved = structuredClone(live.boot.savedStates.at(-1)) as { draftsByAgent: Record<string, unknown> };
  const copy = structuredClone(backing.copy());
  const incarnations = backing.incarnations();
  expect(Object.keys(saved.draftsByAgent)).toEqual(expect.arrayContaining(['dev', 'pm']));
  const after = chat({ backing, waitForRoster: true, agents: [dev] });
  after.provider.selectAgent(dev.id);
  after.provider.rosterNotLoaded();
  const restored = page(openWorkbench(after.provider), saved);
  await restored.settle();
  expect(restored.input.value).toBe('dev draft');
  expect(restored.input.disabled).toBe(false);
  expect(restored.boot.elements.get('send')!.disabled).toBe(false);
  expect(restored.boot.elements.get('agent')!.disabled).toBe(false);
  expect(restored.status()).toContain('did not load the team');
  expect((restored.boot.savedStates.at(-1) as typeof saved).draftsByAgent).toEqual(saved.draftsByAgent);
  // No transient disable or new snapshot request, even if a positive-epoch draft is retained.
  const writes: unknown[] = [];
  let disabled = restored.input.disabled;
  Object.defineProperty(restored.input, 'disabled', {
    get: () => disabled,
    set: value => { writes.push(value); disabled = value; },
  });
  const requests = restored.posted('transcriptSnapshotRequest').length;
  after.provider.refresh();
  after.setAgents([dev, pm]);
  after.provider.selectAgent(pm.id);
  expect(restored.input.value).toBe('pm draft');
  after.provider.selectAgent(dev.id);
  expect(restored.input.value).toBe('dev draft');
  await restored.settle();
  expect(writes).not.toContain(true);
  expect(restored.posted('transcriptSnapshotRequest')).toHaveLength(requests);
  expect((restored.boot.savedStates.at(-1) as typeof saved).draftsByAgent).toEqual(saved.draftsByAgent);
  expect(backing.copy()).toEqual(copy);
  expect(backing.incarnations()).toEqual(incarnations);
  before.provider.dispose();
  after.provider.dispose();
});

it.each([false, true])('F1: loading roster waits then binds on ready (copy available: %s)', async available => {
  const backing = storeFor(available);
  const before = chat({ backing });
  before.provider.selectAgent(dev.id);
  const sidebar = sidebarPage(before.provider);
  sidebar.pump();
  sidebar.input.value = 'draft while roster reloads';
  sidebar.boot.dispatchElementEvent(sidebar.input, 'input');
  const saved = structuredClone(sidebar.boot.savedStates.at(-1));
  await before.mirror.flush();
  const after = chat({ backing, waitForRoster: true, agents: [dev] });
  after.provider.selectAgent(dev.id);
  const reopened = sidebarPage(after.provider, saved);
  reopened.pump();
  expect(reopened.input.value).toBe('');
  expect(reopened.input.disabled).toBe(true);
  expect(reopened.boot.savedStates).toHaveLength(0);
  after.provider.rosterLoaded();
  reopened.pump();
  expect(reopened.input.value).toBe('draft while roster reloads');
  expect(reopened.input.disabled).toBe(false);
  expect(reopened.boot.elements.get('send')!.disabled).toBe(false);
  before.provider.dispose();
  after.provider.dispose();
});

it.each([['sidebar', 'different-page'], ['sidebar', undefined], ['workbench', 'different-page'], ['workbench', undefined]] as const)('run 8: waits for a full authoritative roster on %s (page tag %s) despite malformed responses', (container, tag) => {
  const { provider, mirror } = chat();
  provider.selectAgent(dev.id);
  const saved = { ...(tag ? { draftPage: tag } : {}), draftsByAgent: {
    dev: { text: 'w1 draft', editedAt: 10, epoch: mirror.epochOf(dev.id), basis: 1 },
    removed: { text: 'removed member', editedAt: 11, epoch: 99, basis: 1 },
  } };
  const original = structuredClone(saved);
  const boot = container === 'sidebar' ? sidebarPage(provider, saved).boot : page(openWorkbench(provider), saved).boot;
  const input = boot.elements.get('input')!;
  const shell = (provider as any).currentState();
  const deliver = (message: unknown) => (boot.listeners.message ?? []).forEach(listener => listener({ data: message }));
  const checkPending = () => {
    expect(input.value).toBe('');
    expect(input.disabled).toBe(true);
    expect(boot.elements.get('agent')!.disabled).toBe(true);
    expect(boot.elements.get('voiceStart')!.disabled).toBe(true);
    expect(boot.savedStates).toHaveLength(0);
    expect(saved).toEqual(original);
    expect(boot.postedMessages.filter((msg: any) => ['draftSync', 'draftEdit'].includes(msg.command))).toHaveLength(0);
  };
  checkPending();
  deliver(projectionFixture(boot, { ...shell, rosterReady: false, draftEpochs: {} }, undefined, false, { freshSnapshot: true }));
  checkPending();
  const unknown = projectionFixture(boot, shell, undefined, false, { freshSnapshot: true });
  deliver({ ...unknown, state: undefined });
  checkPending();
  deliver(projectionFixture(boot, { ...shell, draftEpochs: {} }, undefined, false, { freshSnapshot: true }));
  checkPending();
  deliver(projectionFixture(boot, { ...shell, draftCopy: undefined }, undefined, false, { freshSnapshot: true }));
  checkPending();
  deliver(projectionFixture(boot, { ...shell, rosterFailed: true }, undefined, false, { freshSnapshot: true }));
  checkPending();
  boot.dispatchElementEvent(input, 'input');
  checkPending();
  deliver(projectionFixture(boot, shell, undefined, false, { freshSnapshot: true }));
  expect(input.value).toBe('w1 draft');
  expect(input.disabled).toBe(false);
  expect((boot.savedStates.at(-1) as any).draftsByAgent).toEqual({ dev: original.draftsByAgent.dev });
  provider.dispose();
});

it('run 8: a blank unedited placeholder cannot delete the mounted member draft on switch', () => {
  const { provider } = chat();
  provider.selectAgent(dev.id);
  const sidebar = sidebarPage(provider);
  sidebar.input.value = 'w1 draft';
  sidebar.boot.dispatchElementEvent(sidebar.input, 'input');
  const saved = structuredClone(sidebar.drafts());
  // A DOM blank that was never an input edit must not be saved as a deletion.
  sidebar.input.value = '';
  const select = sidebar.boot.elements.get('agent')!;
  select.value = pm.id;
  sidebar.boot.dispatchElementEvent(select, 'change');
  sidebar.pump();
  expect(sidebar.drafts()).toEqual(saved);
  expect(sidebar.input.value).toBe('');
  select.value = dev.id;
  sidebar.boot.dispatchElementEvent(select, 'change');
  sidebar.pump();
  expect(sidebar.input.value).toBe('w1 draft');
  expect(sidebar.drafts()).toEqual(saved);
  provider.dispose();
});

/** A Workbench whose send is accepted by the host but whose acknowledgement never reaches the page. */
async function unacknowledgedSend(provider: ChatViewProvider, text: string) {
  const fake = openWorkbench(provider);
  const live = page(fake);
  await live.settle();
  live.type(text);
  const withheld: unknown[] = [];
  fake.panel.webview.postMessage.mockImplementation(async (message: any) => {
    if (message.command === 'sendAccepted') withheld.push(message);
    else (live.boot.listeners.message ?? []).forEach((listener) => listener({ data: message }));
    return true;
  });
  live.send();
  live.pump();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(withheld).toHaveLength(1);
  return { fake, live, deliver: () => (live.boot.listeners.message ?? []).forEach((listener) => listener({ data: withheld[0] })) };
}

/** A reload: a new host with the same stored copy restores the Workbench from the page's saved state. */
async function reload(backing: ReturnType<typeof storeFor>, saved: unknown, select = dev.id) {
  const after = chat({ backing });
  after.provider.selectAgent(select);
  const restored = fakePanel(1);
  after.provider.restoreWorkbench(restored.panel, saved);
  const reloaded = page(restored, saved);
  await reloaded.settle();
  return { ...after, reloaded };
}

describe('the draft copy after Codex\'s audit of 0ec9c7e (v0.9.96)', () => {
  it('R1: choosing another agent after an unconfirmed send does not bring the sent text back after a reload', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    const { live } = await unacknowledgedSend(before.provider, 'already accepted');
    before.provider.selectAgent(pm.id);
    const saved = structuredClone(live.boot.savedStates.at(-1));
    await before.mirror.flush();
    const { reloaded } = await reload(backing, saved);
    expect(reloaded.input.value).toBe('');
    expect(backing.copy()).not.toHaveProperty('dev');
  });

  it('R1: choosing another agent before the late acknowledgement still clears the sent draft, and only that one', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(pm.id);
    const fake = openWorkbench(before.provider);
    const pmPage = page(fake);
    await pmPage.settle();
    pmPage.type('pm text, not sent');
    before.provider.selectAgent(dev.id);
    pmPage.type('already accepted');
    const withheld: unknown[] = [];
    fake.panel.webview.postMessage.mockImplementation(async (message: any) => {
      if (message.command === 'sendAccepted') withheld.push(message);
      else (pmPage.boot.listeners.message ?? []).forEach((listener) => listener({ data: message }));
      return true;
    });
    pmPage.send();
    pmPage.pump();
    await vi.advanceTimersByTimeAsync(10_000);
    before.provider.selectAgent(pm.id);
    expect(pmPage.input.value).toBe('pm text, not sent');
    // Editing another agent's text is not a change to the sent draft either.
    pmPage.type('pm text, still not sent');
    (pmPage.boot.listeners.message ?? []).forEach((listener) => listener({ data: withheld[0] }));
    expect(pmPage.input.value).toBe('pm text, still not sent');
    const saved = pmPage.boot.savedStates.at(-1) as { draftsByAgent: Record<string, { text: string }> };
    expect(saved.draftsByAgent).not.toHaveProperty('dev');
    expect(saved.draftsByAgent.pm.text).toBe('pm text, still not sent');
  });

  it('R1 control: text really typed after the unconfirmed send survives the reload', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    const { live } = await unacknowledgedSend(before.provider, 'already accepted');
    live.type('already accepted, and more');
    before.provider.selectAgent(pm.id);
    await vi.advanceTimersByTimeAsync(750);
    await live.settle();
    const saved = structuredClone(live.boot.savedStates.at(-1));
    await before.mirror.flush();
    const { reloaded } = await reload(backing, saved);
    expect(reloaded.input.value).toBe('already accepted, and more');
    expect(backing.copy().dev.text).toBe('already accepted, and more');
  });

  it('R2: a sidebar draft of a removed agent never reappears under a new agent with the same id', async () => {
    const { provider, mirror } = chat();
    provider.selectAgent(dev.id);
    const firstDev = mirror.epochOf('dev');
    provider.clearAgent('dev');
    provider.selectAgent(dev.id);
    expect(mirror.epochOf('dev')).not.toBe(firstDev);
    const sidebar = sidebarPage(provider, { draftsByAgent: { dev: { text: 'for the first dev', editedAt: 5, epoch: firstDev, basis: 0 } } });
    expect(sidebar.input.value).toBe('');
    expect(sidebar.drafts()).toHaveProperty('dev');
    sidebar.pump();
    expect(sidebar.input.value).toBe('');
    expect(sidebar.drafts()).not.toHaveProperty('dev');
  });

  it('R2: untagged drafts of an earlier UnodeAi are kept for the first roster\'s agents, and dropped for a recreated one', async () => {
    const { provider, mirror } = chat();
    provider.selectAgent(pm.id);
    provider.clearAgent('dev');
    provider.selectAgent(pm.id);
    const sidebar = sidebarPage(provider, {
      draftsByAgent: { pm: { text: 'typed in 0.9.95', editedAt: 5 }, dev: { text: 'old dev, 0.9.95', editedAt: 6 } },
    });
    expect(sidebar.input.value).toBe('');
    sidebar.pump();
    expect(sidebar.input.value).toBe('typed in 0.9.95');
    expect(sidebar.drafts().pm).toMatchObject({ text: 'typed in 0.9.95', epoch: mirror.epochOf('pm') });
    expect(sidebar.drafts()).not.toHaveProperty('dev');
  });

  it('a reload that restores the Workbench before the roster keeps its drafts, and copies them once the roster is in', async () => {
    const backing = storeFor();
    const qa: ChatAgent = { id: 'qa', name: 'QA', role: 'Reviewer', backend: 'openai' };
    const before = chat({ backing, agents: [pm, dev, qa] });
    before.provider.selectAgent(dev.id);
    const live = page(openWorkbench(before.provider));
    await live.settle();
    live.type('survives');
    await vi.advanceTimersByTimeAsync(750);
    await live.settle();
    // The last words never reached the copy before the reload; only the page's own state holds them.
    live.type('survives the reload');
    const saved = structuredClone(live.boot.savedStates.at(-1));
    await before.mirror.flush();
    expect(backing.copy().dev.text).toBe('survives');
    expect(backing.incarnations()).toContain('qa');

    // The new host registers the views before it restores the roster, and VS Code restores the tab at once.
    const after = chat({ backing, waitForRoster: true, agents: [] });
    const restored = fakePanel(1);
    after.provider.restoreWorkbench(restored.panel, saved);
    const reloaded = page(restored, saved);
    await reloaded.settle();
    expect(reloaded.boot.savedStates).toHaveLength(0);
    expect(reloaded.input.disabled).toBe(true);
    expect(reloaded.posted('draftSync')).toHaveLength(0);
    expect((after.provider as any).currentState()).toMatchObject({ rosterReady: false, draftEpochs: {}, draftAdopts: [] });

    // qa was removed from the team file between the two windows.
    after.setAgents([pm, dev]);
    after.provider.rosterLoaded();
    await reloaded.settle();
    after.provider.selectAgent(dev.id);
    await reloaded.settle();
    expect(reloaded.input.value).toBe('survives the reload');
    expect(backing.copy().dev.text).toBe('survives the reload');
    expect(backing.incarnations()).not.toContain('qa');
  });

  it('a Workbench opened before the roster is in deletes nothing from the copy it was not seeded with', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    const live = page(openWorkbench(before.provider));
    live.type('kept in the copy');
    await vi.advanceTimersByTimeAsync(750);
    await live.settle();
    await before.mirror.flush();
    created.length = 0;

    const after = chat({ backing, waitForRoster: true, agents: [] });
    const opened = page(openWorkbench(after.provider));
    await opened.settle();
    expect(opened.posted('draftSync')[0].drafts).toEqual([]);
    after.setAgents([pm, dev]);
    after.provider.rosterLoaded();
    await opened.settle();
    await after.mirror.flush();
    expect(backing.copy().dev.text).toBe('kept in the copy');
  });

  it('a Reload Window selects the agent last chosen once the roster is in, as Reopen Workbench does (v0.9.96)', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    await before.mirror.flush();

    // The new host restores the tab before the roster: nothing to select yet.
    const after = chat({ backing, waitForRoster: true, agents: [] });
    after.provider.restoreWorkbench(fakePanel(1).panel, undefined);
    expect((after.provider as any).currentState().selectedAgentId).toBe('');
    after.setAgents([pm, dev]);
    after.provider.rosterLoaded();
    expect((after.provider as any).currentState().selectedAgentId).toBe('dev');

    // Removed between the two windows: the first agent, as before.
    const removed = chat({ backing, waitForRoster: true, agents: [] });
    removed.setAgents([pm]);
    removed.provider.rosterLoaded();
    expect((removed.provider as any).currentState().selectedAgentId).toBe('pm');

    // No agent was ever chosen: the first agent.
    const fresh = chat({ waitForRoster: true, agents: [] });
    fresh.setAgents([pm, dev]);
    fresh.provider.rosterLoaded();
    expect((fresh.provider as any).currentState().selectedAgentId).toBe('pm');
  });

  it('a choice made before the roster loads is kept, and the first agent picked by default is not a choice (v0.9.96)', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    await before.mirror.flush();

    // Agents already listed before the roster loads: the first one is shown, but nobody chose it.
    const shown = chat({ backing, waitForRoster: true, agents: [pm, dev] });
    expect((shown.provider as any).currentState().selectedAgentId).toBe('pm');
    shown.provider.rosterLoaded();
    expect((shown.provider as any).currentState().selectedAgentId).toBe('dev');

    // The user chose PM in this start, before the roster loaded: that choice stays.
    const chosen = chat({ backing, waitForRoster: true, agents: [pm, dev] });
    chosen.provider.selectAgent(pm.id);
    chosen.provider.rosterLoaded();
    expect((chosen.provider as any).currentState().selectedAgentId).toBe('pm');
  });

  it('every way the user moves to another agent saves that choice for the next start (v0.9.96)', async () => {
    const solo: ChatAgent = { id: 'solo', name: 'Solo', role: 'solo', backend: 'openai' };
    const { provider, mirror } = chat({ agents: [pm, dev, solo] });

    // Continuing unfinished work with an agent.
    provider.selectAgent(pm.id);
    expect(provider.submitUserRequest(dev.id, 'Continue the unfinished work.')).toBe(true);
    expect(mirror.selectedAgentId()).toBe('dev');

    // Handing a request to Solo.
    provider.selectAgent(pm.id);
    (provider as any).suggestSoloHandoff(pm.id, solo.id, 'Trim the trailing spaces.', 'act', 1);
    const [suggestion] = Array.from((provider as any).soloSuggestions.keys()) as string[];
    await (provider as any).onMessage({ command: 'handoffToSolo', id: suggestion });
    expect(mirror.selectedAgentId()).toBe('solo');

    // Restoring an archived conversation.
    provider.selectAgent(dev.id);
    (provider as any).append(dev.id, { role: 'user', text: 'bring me back', ts: new Date().toISOString() });
    expect(provider.archiveSelectedAgent()).toBeGreaterThan(0);
    provider.selectAgent(pm.id);
    expect(provider.restoreArchive(provider.listArchivedChats()[0].id).ok).toBe(true);
    expect(mirror.selectedAgentId()).toBe('dev');
  });

  it('a sidebar resolved before the roster keeps its drafts', async () => {
    const { provider, setAgents, mirror } = chat({ waitForRoster: true, agents: [] });
    setAgents([]);
    const sidebar = sidebarPage(provider, { draftsByAgent: { dev: { text: 'sidebar text', editedAt: 5 } } });
    expect(sidebar.drafts()).toHaveProperty('dev');
    setAgents([pm, dev]);
    provider.rosterLoaded();
    provider.selectAgent(dev.id);
    expect(sidebar.input.value).toBe('sidebar text');
    expect(sidebar.drafts().dev).toMatchObject({ epoch: mirror.epochOf('dev') });
  });

  it('is wired so the provider waits for the roster the extension restores after registering the views', () => {
    const source = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');
    const deps = source.slice(source.indexOf('chatViewProvider = new ChatViewProvider('), source.indexOf('registerUnodeSidebarViews(context.subscriptions'));
    expect(deps).toContain('waitForRoster: true,');
    const registered = source.indexOf('registerUnodeSidebarViews(context.subscriptions');
    const restored = source.indexOf('rosterRestored = await restoreRoster();');
    expect(registered).toBeGreaterThan(0);
    expect(restored).toBeGreaterThan(registered);
  });

  it('copies no draft and recovers nothing before the roster is in', async () => {
    const backing = storeFor();
    const { provider } = chat({ backing, waitForRoster: true, agents: [] });
    expect(provider.isRosterLoaded()).toBe(false);
    const workbench = page(openWorkbench(provider));
    await workbench.settle();
    const [sync] = workbench.posted('draftSync');
    (provider as any).onMessage({ command: 'draftEdit', surface: sync.surface, agentId: 'dev', text: 'too early', revision: 99, epoch: 0 }, 'workbench');
    await workbench.settle();
    expect(backing.copy()).toEqual({});
    expect(provider.isRosterLoaded()).toBe(false);
  });
});

/**
 * extension.ts's own code, compiled alone and run against stand-ins for the module state it reads, as
 * deactivate.test.ts does: the extension does not load outside VS Code.
 */
function extensionPart(from: string, to: string, wrap: (body: string) => string, name: string): (state: Record<string, unknown>) => any {
  const source = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const js = ts.transpileModule(wrap(source.slice(start, end)), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return (state) => new Function('state', `with (state) { ${js}; return ${name}; }`)(state);
}

/** The roster loader. */
const loadRestoreRoster = extensionPart('async function restoreRoster(): Promise<boolean> {', '\nasync function saveRoster()', (body) => body, 'restoreRoster');
/** The lines of activate() right after the roster loader, which open the draft gate or keep it closed. */
const loadRosterGatePart = extensionPart('  let rosterRestored = false;', '  // Delegation cards were restored before the roster existed',
  (body) => `async function rosterGate() {\n${body}}`, 'rosterGate');
function loadRosterGate(state: Record<string, unknown>) {
  return loadRosterGatePart({ context: { extensionMode: 1 }, vscode: { ExtensionMode: { Test: 3 } },
    rosterPersistence: 'loading', sessionManager: { getAll: () => [] },
    teamViewProvider: { rosterSettled: vi.fn() },
    finishMembers: vi.fn(),
    resultDeliveryHost: { flushWakeNotices: vi.fn() },
    // The background default-setting reconciliation is outside this roster/draft-flow harness.
    reconcileAutonomyDefaultInBackground: vi.fn(), reviewLegacyCommandTools: vi.fn(), ...state });
}

/**
 * A stored agent whose connection this machine does not have. v0.9.99: the real migration holds it in the repair state
 * and the roster loads; before, it was the loader's refusal path.
 */
const unrunnableDev = {
  id: 'dev', name: 'Dev', role: 'custom', skill: 'read', systemPrompt: 'test', autoApprove: false, allowedTools: ['read'],
  provider: { providerId: 'missing-provider', apiKeySecretName: '' }, backend: 'openai-compat', model: 'example-model',
};

/** v0.9.99: the loader's remaining refusal path, a migration that throws outright (no longer the case for one agent). */
const throwingMigration = (config: any) => { throw new RouteMigrationError(config.id, 'the migration itself failed.'); };

/** What the roster loader reads, for a stored roster; `migrate` defaults to the real route migration. */
function rosterLoaderState(stored: unknown[], migrate: (config: any, registry: unknown) => unknown = migrateAgentConfigOrRepair) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const started: unknown[] = [];
  const state = {
    migrateLegacyCommandTools, legacyCommandMigrationNotice,
    firstWorkspaceRoot: () => process.cwd(), narrowImportedTeamMember: (config: AgentConfig) => config,
    applySavedPermissions: (members: AgentConfig[]) => members,
    refreshAdminPolicy: async () => undefined,
    rosterPersistence: 'loading',
    persistence: {
      prepareLegacyAgentAuthorityMigration: () => undefined,
      loadTeamConfig: async () => undefined,
      loadTeamConfigForStartup: async () => ({ kind: 'ready', document: undefined }),
      loadHostMcpServers: () => [],
      hasSavedRoster: () => true,
      loadAgents: () => stored,
      saveAgents: async () => undefined,
      saveTeamConfig: async () => undefined,
    },
    showResultNotice: async () => undefined,
    teamCompactionOverrides: undefined,
    mcpRegistry: new Map(),
    effectiveConnectionRegistry: BUILTIN_CONNECTION_REGISTRY,
    migrateAgentConfigOrRepair: migrate,
    hasUnavailableConnectionRepair,
    RouteMigrationError,
    migratePromptTemplateSource: () => false,
    outputChannel: { error: () => undefined, info: () => undefined, warn: () => undefined },
    vscode: { workspace: { isTrusted: true }, window: {
      showErrorMessage: (message: string) => { errors.push(message); }, showInformationMessage: () => undefined,
      showWarningMessage: (message: string, ...rest: unknown[]) => { warnings.push(message); expect(rest).toEqual([]); },
    } },
    sessionManager: { create: (config: unknown) => { started.push(config); } },
    teamViewProvider: { refresh: () => undefined },
    registerReferencedMcpServers: () => undefined,
  };
  return { state, errors, warnings, started };
}

/** The page's sends reach the host; the host's acknowledgements are held back until delivered. */
function holdAcknowledgements(fake: FakePanel, live: ReturnType<typeof page>) {
  const held: any[] = [];
  fake.panel.webview.postMessage.mockImplementation(async (message: any) => {
    if (message.command === 'sendAccepted') held.push(message);
    else (live.boot.listeners.message ?? []).forEach((listener) => listener({ data: message }));
    return true;
  });
  return { held, deliver: (index = 0) => (live.boot.listeners.message ?? []).forEach((listener) => listener({ data: held[index] })) };
}

describe('the draft copy after Codex\'s re-audit of 3f83edc (v0.9.96)', () => {
  it('the actual startup loader silently migrates an old built-in and records the change without asking', async () => {
    const old = { ...unrunnableDev, roleTemplateKey: 'contract-analyst', allowedTools: ['read'] };
    const loaded = rosterLoaderState([old], config => ({ config, changed: false }));
    const notice = vi.fn(); loaded.state.outputChannel.info = notice;
    await expect(loadRestoreRoster(loaded.state)()).resolves.toBe(true);
    expect(loaded.started).toEqual([expect.objectContaining({ executePreference: 'template', allowedTools: ['execute', 'read'] })]);
    expect(notice).toHaveBeenCalledWith(legacyCommandMigrationNotice(1));
    expect(old.allowedTools).toEqual(['read']);
  });
  // v0.9.99 (A14): one agent this machine cannot migrate no longer stops the roster. The real migration holds only
  // that agent in the repair state, every other agent starts, and one non-modal line names the held agent.
  it('A14: one agent whose connection cannot be migrated is held for repair and the rest of the roster loads', async () => {
    const runnable = { ...unrunnableDev, id: 'pm', name: 'Lead', provider: { providerId: 'unode', apiKeySecretName: 'UNODE_API_KEY' } };
    const loaded = rosterLoaderState([unrunnableDev, runnable]);
    await expect(loadRestoreRoster(loaded.state)()).resolves.toBe(true);
    expect(loaded.errors).toEqual([]);
    expect(loaded.started).toHaveLength(2);
    const [held, started] = loaded.started as any[];
    expect(held).toMatchObject({ id: 'dev', provider: { providerId: 'missing-provider' } });
    expect(held.routeRepair).toMatch(/^This agent's connection is not available on this machine \(.*missing-provider.*\)\. Edit the agent to choose a connection, or recreate it\.$/);
    expect(started.id).toBe('pm');
    expect(started.routeRepair).toBeUndefined();
    expect(loaded.warnings).toEqual(['The team loaded without Dev because its connection is unavailable.\nEdit the affected agents to choose a connection, or recreate them.']);

    // A roster that loads without a held agent posts no line.
    const clean = rosterLoaderState([runnable]);
    await expect(loadRestoreRoster(clean.state)()).resolves.toBe(true);
    expect(clean.warnings).toEqual([]);
  });

  it('RR1: restoreRoster reports a refused route as not loaded, and a loaded roster, also an empty one, as loaded', async () => {
    const refused = rosterLoaderState([unrunnableDev], throwingMigration);
    await expect(loadRestoreRoster(refused.state)()).resolves.toBe(false);
    expect(refused.errors).toHaveLength(1);
    expect(refused.errors[0]).toMatch(/^UnodeAi couldn’t load the team\./);
    expect(refused.started).toEqual([]);

    const empty = rosterLoaderState([]);
    await expect(loadRestoreRoster(empty.state)()).resolves.toBe(true);
    expect(empty.errors).toEqual([]);

    const runnable = { ...unrunnableDev, provider: { providerId: 'unode', apiKeySecretName: '' } };
    const loaded = rosterLoaderState([runnable], (config) => ({ config, changed: false }));
    await expect(loadRestoreRoster(loaded.state)()).resolves.toBe(true);
    expect(loaded.started).toEqual([runnable]);
  });

  it('RR1: activation opens the draft gate only for a roster that loaded, and keeps it closed after a refusal or a failure', async () => {
    const outcomes: Array<[string, () => Promise<boolean>, string]> = [
      ['loaded', async () => true, 'rosterLoaded'],
      ['refused', async () => false, 'rosterNotLoaded'],
    ];
    for (const [name, restoreRoster, expected] of outcomes) {
      const calls: string[] = [];
      const chatViewProvider = { rosterLoaded: () => calls.push('rosterLoaded'), rosterNotLoaded: () => calls.push('rosterNotLoaded') };
      const reviewLegacyCommandTools = vi.fn();
      const teamViewProvider = { rosterSettled: () => calls.push('rosterSettled') };
      const resultDeliveryHost = { flushWakeNotices: () => calls.push('flushWakeNotices') };
      await loadRosterGate({ restoreRoster, chatViewProvider, teamViewProvider, resultDeliveryHost, reviewLegacyCommandTools })();
      expect(calls, name).toEqual([expected, 'rosterSettled', 'flushWakeNotices']);
      expect(reviewLegacyCommandTools).not.toHaveBeenCalled();
    }
    const calls: string[] = [];
    const failure = new Error('the stored roster could not be read');
    const chatViewProvider = { rosterLoaded: () => calls.push('rosterLoaded'), rosterNotLoaded: () => calls.push('rosterNotLoaded') };
    await expect(loadRosterGate({ restoreRoster: async () => { throw failure; }, chatViewProvider })()).rejects.toBe(failure);
    expect(calls).toEqual(['rosterNotLoaded']);
  });

  it('RR1: a refused roster keeps the restored page\'s drafts and the saved copy, keeps recovery off, and a later start loads them', async () => {
    const backing = storeFor();
    const before = chat({ backing });
    before.provider.selectAgent(dev.id);
    const live = page(openWorkbench(before.provider));
    await live.settle();
    live.type('kept through a refused route');
    await vi.advanceTimersByTimeAsync(750);
    await live.settle();
    const saved = structuredClone(live.boot.savedStates.at(-1));
    await before.mirror.flush();
    const incarnations = backing.incarnations();
    expect(incarnations).toEqual(expect.arrayContaining(['pm', 'dev']));

    // The next start refuses the stored route: the real loader and the real lines after it in activate().
    const after = chat({ backing, waitForRoster: true, agents: [] });
    const fake = fakePanel(1);
    after.provider.restoreWorkbench(fake.panel, saved);
    const restored = page(fake, saved);
    await restored.settle();
    const refused = rosterLoaderState([unrunnableDev], throwingMigration);
    await loadRosterGate({ restoreRoster: loadRestoreRoster(refused.state), chatViewProvider: after.provider })();
    await restored.settle();
    await after.mirror.flush();
    expect(refused.errors).toHaveLength(1);
    expect(after.provider.isRosterLoaded()).toBe(false);
    expect((after.provider as any).currentState()).toMatchObject({ rosterReady: false, rosterFailed: true });
    expect(backing.copy().dev.text).toBe('kept through a refused route');
    expect(backing.incarnations()).toEqual(incarnations);
    expect((restored.boot.savedStates.at(-1) as any).draftsByAgent).toEqual((saved as any).draftsByAgent);
    expect(restored.input.disabled).toBe(true);

    // An agent created meanwhile opens nothing: its draft is not copied, and the page says so.
    const qa: ChatAgent = { id: 'qa', name: 'QA', role: 'Reviewer', backend: 'openai' };
    after.setAgents([qa]);
    after.provider.rosterLoaded();
    expect(after.provider.isRosterLoaded()).toBe(false);
    after.provider.selectAgent(qa.id);
    await restored.settle();
    restored.type('typed for the new agent');
    await vi.advanceTimersByTimeAsync(750);
    await restored.settle();
    await after.mirror.flush();
    expect(restored.posted('draftEdit')).toHaveLength(0);
    expect(backing.copy()).not.toHaveProperty('qa');
    expect(restored.status()).toContain('did not load the team');
    expect(restored.input.disabled).toBe(false);
    expect((restored.boot.savedStates.at(-1) as any).draftsByAgent).toMatchObject({
      ...(saved as any).draftsByAgent, qa: { text: 'typed for the new agent', epoch: 0 },
    });

    // A later start whose roster loads takes the draft back as usual.
    const later = chat({ backing, waitForRoster: true, agents: [] });
    const again = fakePanel(1);
    const savedAgain = structuredClone(saved);
    later.provider.restoreWorkbench(again.panel, savedAgain);
    const reloaded = page(again, savedAgain);
    await reloaded.settle();
    later.setAgents([pm, dev]);
    later.provider.rosterLoaded();
    later.provider.selectAgent(dev.id);
    await reloaded.settle();
    await later.mirror.flush();
    expect(later.provider.isRosterLoaded()).toBe(true);
    expect(reloaded.input.value).toBe('kept through a refused route');
    expect(backing.copy().dev.text).toBe('kept through a refused route');
  });

  it('RR2: text typed after Send survives an acknowledgement that comes before the timeout, with its saved copy', async () => {
    const backing = storeFor();
    const { provider, mirror } = chat({ backing });
    provider.selectAgent(dev.id);
    const fake = openWorkbench(provider);
    const live = page(fake);
    await live.settle();
    live.type('first message');
    const acks = holdAcknowledgements(fake, live);
    live.send();
    live.pump();
    expect(acks.held).toHaveLength(1);
    expect(live.input.disabled).toBe(false);
    live.type('second message, never sent');
    await vi.advanceTimersByTimeAsync(750);
    await live.settle();
    expect(backing.copy().dev.text).toBe('second message, never sent');
    acks.deliver();
    await vi.advanceTimersByTimeAsync(0);
    await live.settle();
    await mirror.flush();
    expect(live.input.value).toBe('second message, never sent');
    expect(backing.copy().dev.text).toBe('second message, never sent');
    const saved = live.boot.savedStates.at(-1) as { draftsByAgent: Record<string, { text: string; basis: number }> };
    expect(saved.draftsByAgent.dev.text).toBe('second message, never sent');
    expect(saved.draftsByAgent.dev.basis).toBeGreaterThanOrEqual(acks.held[0].draftSeq);
    const { reloaded } = await reload(backing, structuredClone(saved));
    expect(reloaded.input.value).toBe('second message, never sent');
  });

  it('RR2: on either side of the timeout, unchanged text is cleared and edited-then-restored text is kept', async () => {
    for (const wait of [9_999, 10_000]) {
      for (const edited of [false, true]) {
        const label = `${wait} ms, ${edited ? 'edited then restored' : 'unchanged'}`;
        created.length = 0;
        const backing = storeFor();
        const { provider, mirror } = chat({ backing });
        provider.selectAgent(dev.id);
        const fake = openWorkbench(provider);
        const live = page(fake);
        await live.settle();
        live.type('the message');
        await vi.advanceTimersByTimeAsync(750);
        await live.settle();
        const acks = holdAcknowledgements(fake, live);
        live.send();
        live.pump();
        if (edited) {
          live.type('the message, changed');
          live.type('the message');
        }
        await vi.advanceTimersByTimeAsync(wait);
        await live.settle();
        acks.deliver();
        await vi.advanceTimersByTimeAsync(0);
        await live.settle();
        await mirror.flush();
        expect(live.input.value, label).toBe(edited ? 'the message' : '');
        expect(backing.copy().dev?.text, label).toBe(edited ? 'the message' : undefined);
        expect(live.status(), label).toBe('');
      }
    }
  });

  it('RR2: an acknowledgement before the timeout clears only the sent agent\'s draft while another agent is shown', async () => {
    const backing = storeFor();
    const { provider, mirror } = chat({ backing });
    provider.selectAgent(pm.id);
    const fake = openWorkbench(provider);
    const live = page(fake);
    await live.settle();
    live.type('pm text, not sent');
    provider.selectAgent(dev.id);
    live.type('for dev');
    const acks = holdAcknowledgements(fake, live);
    live.send();
    live.pump();
    provider.selectAgent(pm.id);
    expect(live.input.value).toBe('pm text, not sent');
    live.type('pm text, still not sent');
    acks.deliver();
    await vi.advanceTimersByTimeAsync(750);
    await live.settle();
    await mirror.flush();
    expect(live.input.value).toBe('pm text, still not sent');
    const saved = live.boot.savedStates.at(-1) as { draftsByAgent: Record<string, { text: string }> };
    expect(saved.draftsByAgent).not.toHaveProperty('dev');
    expect(saved.draftsByAgent.pm.text).toBe('pm text, still not sent');
    expect(backing.copy()).not.toHaveProperty('dev');
    expect(backing.copy().pm.text).toBe('pm text, still not sent');
  });
});
