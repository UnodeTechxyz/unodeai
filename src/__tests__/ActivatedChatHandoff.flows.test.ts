import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { SessionManager } from '../session/SessionManager';
import { ChatViewProvider } from '../views/ChatViewProvider';
import type { ChatHistoryMessage } from '../views/chatHistory';
import { parseChatWebviewInboundMessage } from '../views/chatWebviewProtocol';
import { createChatExportPayload } from '../views/transcriptPort';
import { chatScreen, installActivatedExtension, latestUser, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let screen: ReturnType<typeof chatScreen>;
let chatProvider: ChatViewProvider;
installActivatedExtension(host, (ready) => { ({ screen, chatProvider } = ready); });

const timestamp = '2026-11-29T12:00:00.000Z';
const source = { id: 'source', name: 'Previous agent', role: 'senior-dev' };
const intro = 'Imported chat\nUse this transcript as background. Follow my current request.';
const input = (surface = screen) => surface.page().elements.get('input') as HTMLTextAreaElement;
const draft = (surface = screen) => input(surface).value;
const selected = () => chatProvider.getSelectedAgentId();
const editDraft = async (value: string, surface = screen) => {
  input(surface).value = value;
  surface.page().dispatchElementEvent(input(surface), 'input');
  await surface.pump();
};

async function sendToDev(text: string) {
  scripts.set('dev-model', () => ({ text: 'handoff received' }));
  const before = requests.length;
  await screen.sendBox();
  await pumpWhile(() => !requests.slice(before).some((request) => latestUser(request) === text), screen.pump);
  expect(requests.slice(before)).toHaveLength(1);
  expect(requests[before].model).toBe('dev-model');
  await pumpWhile(() => !chatProvider.exportSelected()?.messages.some((message) => message.text === 'handoff received'), screen.pump);
  return requests[before];
}

const runImport = (source?: 'sidebar' | 'workbench') => host.commands.get('unode.importChat')!(source);

async function importChat(messages: ChatHistoryMessage[], droppedItems = 0, invoke = () => runImport()) {
  const file = path.join(workspace, 'chat-export.json');
  const payload = createChatExportPayload(source, messages, timestamp);
  if (droppedItems > 0) {
    payload.truncation = { occurred: true, droppedItems, retainedItems: payload.messages.length, limit: 50 };
  }
  fs.writeFileSync(file, JSON.stringify(payload));
  host.overrides['vscode.window.showOpenDialog'] = async () => [{ fsPath: file }];
  const warning = vi.fn(async () => 'Replace');
  host.overrides['vscode.window.showWarningMessage'] = warning;
  let choose!: (choice: string | undefined) => void;
  const result = new Promise<string | undefined>((resolve) => { choose = resolve; });
  const notice = vi.fn((message: string) => message.startsWith('Imported ') ? result : Promise.resolve(undefined));
  host.overrides['vscode.window.showInformationMessage'] = notice;
  await invoke();
  await screen.pump();
  return {
    notice, warning,
    choose: async (choice?: string) => {
      choose(choice);
      await screen.pump();
    },
  };
}

function openWorkbench(open = () => chatProvider.openWorkbench(false)) {
  let dispose!: () => void;
  const workbench = chatScreen({
    resolveWebviewView(view: any) {
      host.overrides['vscode.window.createWebviewPanel'] = (viewType: string) => {
        expect(viewType).toBe(ChatViewProvider.workbenchViewType);
        return {
          visible: true, viewColumn: 1, webview: view.webview,
          onDidChangeViewState: view.onDidChangeVisibility,
          onDidDispose: (listener: () => void) => { dispose = listener; return { dispose() {} }; },
          reveal() {},
        };
      };
      try {
        open();
      } finally {
        delete host.overrides['vscode.window.createWebviewPanel'];
      }
    },
  });
  return { workbench, close: () => dispose() };
}

async function importFromWorkbenchMenu(workbench: typeof screen) {
  let execution: unknown;
  const execute = vi.fn((name: string, source?: 'sidebar' | 'workbench') => {
    if (name === 'unode.importChat') execution = runImport(source);
    return Promise.resolve();
  });
  host.overrides['vscode.commands.executeCommand'] = execute;
  try {
    const page = workbench.page();
    page.dispatchElementEvent(page.elements.get('sessionMenuTrigger')!, 'click');
    const clickMenuItem = page.listeners.click.find(listener => listener.toString().includes('button[data-chat-command]'));
    expect(clickMenuItem).toBeDefined();
    const target = { closest: () => ({ dataset: { chatCommand: 'unode.importChat' } }) };
    clickMenuItem!({ target });
    await workbench.pump();
    expect(execute).toHaveBeenCalledWith('unode.importChat', 'workbench');
    await execution;
  } finally {
    delete host.overrides['vscode.commands.executeCommand'];
  }
}

async function focus(surface: typeof screen) {
  for (const listener of surface.page().listeners.focus ?? []) listener();
  await surface.pump();
}

describe('Import Chat handoff', () => {
  beforeEach(async () => {
    await screen.select('dev');
    await editDraft('');
    await screen.select('writer');
    await editDraft('');
    await screen.select('dev');
  });

  it('binds the opted-in draft to the imported agent and sends it once as user text', async () => {
    const before = requests.length;
    await editDraft('Keep my existing draft.');
    const imported = await importChat([
      { role: 'user', text: 'Earlier goal', ts: timestamp },
      { role: 'agent', fromName: 'Previous agent', text: 'Earlier result', ts: timestamp,
        attachments: [{ name: 'unopened-file.txt', kind: 'file', mime: 'text/plain' }] },
    ]);
    expect(imported.notice).toHaveBeenCalledWith('Imported 2 chat message(s) into Dev.', { modal: false }, 'Add to draft');
    expect(draft()).toBe('Keep my existing draft.');
    await screen.select('writer');
    await editDraft('Writer draft');
    expect(requests).toHaveLength(before);
    await imported.choose('Add to draft');

    const expected = `Keep my existing draft.\n\n${intro}\n\nYou: Earlier goal\n\nPrevious agent: Earlier result`;
    expect(selected()).toBe('dev');
    expect(draft()).toBe(expected);
    expect(screen.page().postedMessages.filter((message: any) => message.command === 'composerInsertionApplied')).toHaveLength(1);
    chatProvider.refresh();
    await screen.pump();
    expect(draft()).toBe(expected);
    await screen.select('writer');
    expect(draft()).toBe('Writer draft');
    await screen.select('dev');
    expect(draft()).toBe(expected);
    expect(requests).toHaveLength(before);

    const edited = `${expected}\n\nNext, summarize the unresolved work.`;
    await editDraft(edited);
    const request = await sendToDev(edited);
    expect(request.messages.filter((message) => message.role === 'user').map((message) => message.content)).toEqual([edited]);
    expect(screen.page().postedMessages).toContainEqual(expect.objectContaining({ command: 'send', agentId: 'dev', attachments: [] }));
    expect(draft()).toBe('');
  });

  it('keeps the existing replacement prompt and import truncation when the action is dismissed', async () => {
    const before = requests.length;
    const previous = await importChat([{ role: 'user', text: 'Previous visible chat', ts: timestamp }]);
    await previous.choose();
    await editDraft('Unsent draft');
    const messages: ChatHistoryMessage[] = Array.from({ length: 50 }, (_, index) => ({
      role: 'agent', text: `Imported message ${index}`, ts: timestamp,
    }));
    const imported = await importChat(messages, 1);
    expect(imported.warning).toHaveBeenCalledWith('Importing this chat will replace the current visible chat with Dev.',
      { modal: true }, 'Keep current chat', 'Replace');
    await imported.choose();
    expect(chatProvider.exportSelected()?.messages.map((message) => message.text)).toEqual(messages.map((message) => message.text));
    expect(screen.transcript()).toContain('Older messages are not shown here.');
    expect(draft()).toBe('Unsent draft');
    expect(requests).toHaveLength(before);
  });

  it('bounds the oversized handoff and counts the earlier messages left out (C1)', async () => {
    const before = requests.length;
    const messages: ChatHistoryMessage[] = Array.from({ length: 50 }, (_, index) => ({
      role: 'agent', fromName: 'Previous agent', ts: timestamp, text: `Reply ${index} `.padEnd(32_000, 'x'),
    }));
    await editDraft('Please continue from this context.');
    const imported = await importChat(messages, 3);
    await imported.choose('Add to draft');

    const existing = 'Please continue from this context.\n\n';
    expect(draft().slice(existing.length).length).toBeLessThanOrEqual(32_768);
    expect(draft()).toBe(`${existing}${intro}\n\n[52 earlier messages left out.]\n\nPrevious agent: ${messages.at(-1)!.text}`);
    expect(requests).toHaveLength(before);
    const staged = draft();
    await sendToDev(staged);
    const sent = screen.page().postedMessages.find((message: any) => message.command === 'send' && message.text === staged);
    expect(parseChatWebviewInboundMessage(sent).ok).toBe(true);
  });

  it('removes hidden characters from both speaker and body and keeps visible text in order (C2)', async () => {
    const before = requests.length;
    const imported = await importChat([
      { role: 'user', text: 'Requested\tinput\r\nSecond line', ts: timestamp },
      { role: 'agent', fromName: 'Pre\u202evious\u200b agent', text: '\u0000Re\u2066sult\u0085\u2069\u{e0001}', ts: timestamp },
    ]);
    await imported.choose('Add to draft');

    expect(draft()).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Cf}/u);
    expect(draft()).toBe(`${intro}\n\nYou: Requested\tinput\nSecond line\n\nPrevious agent: Result`);
    expect(requests).toHaveLength(before);
    await sendToDev(draft());
  });

  it('leaves other drafts alone if the imported agent is gone', async () => {
    const before = requests.length;
    const imported = await importChat([{ role: 'user', text: 'Former agent context', ts: timestamp }]);
    await screen.select('writer');
    await editDraft('Writer draft');
    const original = SessionManager.prototype.getAll;
    const roster = vi.spyOn(SessionManager.prototype, 'getAll').mockImplementation(function (this: SessionManager) {
      return original.call(this).filter((session) => session.config.id !== 'dev');
    });
    try {
      await imported.choose('Add to draft');
      expect(imported.notice).toHaveBeenCalledWith("This chat's agent is no longer available.");
      expect(selected()).toBe('writer');
      expect(draft()).toBe('Writer draft');
      expect(requests).toHaveLength(before);
    } finally {
      roster.mockRestore();
    }
  });
  it.each(['sidebar title menu', 'Workbench menu', 'command without a menu'] as const)(
    'appends only to the originating draft from the %s', async (entry) => {
      const { workbench, close } = openWorkbench();
      try {
        await workbench.pump();
        const before = requests.length;
        const acknowledgments = (surface: typeof screen) =>
          surface.page().postedMessages.filter((message: any) => message.command === 'composerInsertionApplied').length;
        const sidebarDraft = 'Keep this sidebar draft.';
        const workbenchDraft = 'Keep this Workbench draft.';
        await editDraft(sidebarDraft);
        await editDraft(workbenchDraft, workbench);
        const fromWorkbench = entry === 'Workbench menu';
        const origin = fromWorkbench ? workbench : screen;
        const other = fromWorkbench ? screen : workbench;
        const originAcks = acknowledgments(origin);
        const otherAcks = acknowledgments(other);
        // A native title menu command has no webview focus event.
        await focus(entry === 'command without a menu' ? screen : other);
        expect(draft(workbench)).toBe(workbenchDraft);
        const imported = await importChat([{ role: 'user', text: 'An earlier goal', ts: timestamp }], 0, () => {
          if (fromWorkbench) return importFromWorkbenchMenu(workbench);
          if (entry === 'sidebar title menu') return host.commands.get('unode.importSidebarChat')!();
          return runImport();
        });
        await workbench.pump();
        expect(draft(screen)).toBe(sidebarDraft);
        expect(draft(workbench)).toBe(workbenchDraft);
        await focus(other);
        await imported.choose('Add to draft');
        await workbench.pump();
        await screen.pump();
        expect(draft(origin)).toBe(`${fromWorkbench ? workbenchDraft : sidebarDraft}\n\n${intro}\n\nYou: An earlier goal`);
        expect(draft(other)).toBe(fromWorkbench ? sidebarDraft : workbenchDraft);
        expect(acknowledgments(origin)).toBe(originAcks + 1);
        expect(acknowledgments(other)).toBe(otherAcks);
        expect(requests).toHaveLength(before);
      } finally {
        close();
      }
    },
  );

  it('reopens the originating Workbench if it was closed before Add to draft', async () => {
    const before = requests.length;
    await editDraft('Keep this sidebar draft.');
    const { workbench, close } = openWorkbench();
    const imported = await importChat([{ role: 'user', text: 'An earlier goal', ts: timestamp }], 0,
      () => importFromWorkbenchMenu(workbench));
    close();
    const reopen = chatProvider.openWorkbench.bind(chatProvider);
    let reopened: ReturnType<typeof openWorkbench> | undefined;
    const opening = vi.spyOn(chatProvider, 'openWorkbench').mockImplementationOnce(() => {
      reopened = openWorkbench(reopen);
    });
    try {
      await imported.choose('Add to draft');
      expect(reopened).toBeDefined();
      await reopened!.workbench.pump();
      expect(draft(reopened!.workbench)).toBe(`${intro}\n\nYou: An earlier goal`);
      expect(draft()).toBe('Keep this sidebar draft.');
      expect(requests).toHaveLength(before);
    } finally {
      opening.mockRestore();
      reopened?.close();
    }
  });
});
