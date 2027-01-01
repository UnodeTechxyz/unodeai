import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * v0.9.102 R3 (audit F1, F2): a saved team loaded through the extension's real entry. The extension module is imported
 * and its own activate() runs; the test then invokes the commands activate() registered, `unode.saveTeam` and
 * `unode.openSavedTeam` (the "Create/Save/Load a Team" picker), and reads the result the command returns (the live
 * roster) and the roster the extension persisted. Only the VS Code API is stood in: a generic stand-in that answers
 * every call, an in-memory file system, and scripted answers for the pickers and dialogs a person would answer.
 * No window or webview opens. A real empty folder backs the workspace path checked on member start.
 */
const host = vi.hoisted(() => {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const files = new Map<string, Uint8Array>();
  const overrides: Record<string, unknown> = {};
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
      // The fixture has no explicit settings. Configuration reads answer their supplied defaults.
      apply(_target, _this, args) {
        if (path.endsWith('.get')) return args[1];
        if (path.endsWith('.inspect')) return undefined;
        return stub(`${path}()`);
      },
      construct() { return stub(`new ${path}`) as object; },
    });
  }
  return { commands, files, overrides, stub };
});

vi.mock('vscode', () => {
  const root = host.stub('vscode') as Record<PropertyKey, unknown>;
  class EventEmitter<T> {
    private listeners: ((value: T) => void)[] = [];
    event = (listener: (value: T) => void) => { this.listeners.push(listener); return { dispose() {} }; };
    fire(value: T) { for (const listener of this.listeners) listener(value); }
    dispose() {}
  }
  class Disposable { constructor(private readonly done?: () => void) {} dispose() { this.done?.(); } static from() { return new Disposable(); } }
  const Uri = {
    file: (fsPath: string) => ({ fsPath, scheme: 'file', path: fsPath, toString: () => `file://${fsPath}` }),
    joinPath: (uri: { fsPath: string }, ...parts: string[]) => Uri.file([uri.fsPath, ...parts].join('/')),
    parse: (value: string) => Uri.file(value),
  };
  const missing = () => Object.assign(new Error('missing'), { code: 'FileNotFound' });
  Object.assign(host.overrides, {
    'vscode.EventEmitter': EventEmitter, 'vscode.Disposable': Disposable, 'vscode.Uri': Uri,
    // Enumerations the extension compares against keep their VS Code values.
    'vscode.FileType': { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    'vscode.QuickPickItemKind': { Separator: -1, Default: 0 },
    'vscode.ExtensionMode': { Production: 1, Development: 2, Test: 3 },
    'vscode.ExtensionKind': { UI: 1, Workspace: 2 },
    'vscode.ConfigurationTarget': { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    'vscode.commands.registerCommand': (name: string, handler: (...args: unknown[]) => unknown) => {
      host.commands.set(name, handler); return new Disposable();
    },
    'vscode.workspace.isTrusted': true,
    'vscode.env.appName': 'Visual Studio Code',
    'vscode.env.remoteName': undefined,
    'vscode.workspace.fs': {
      readFile: async (uri: { fsPath: string }) => { const bytes = host.files.get(uri.fsPath); if (!bytes) throw missing(); return bytes; },
      writeFile: async (uri: { fsPath: string }, bytes: Uint8Array) => { host.files.set(uri.fsPath, Buffer.from(bytes)); },
      createDirectory: async () => {},
      delete: async (uri: { fsPath: string }) => { host.files.delete(uri.fsPath); },
      stat: async (uri: { fsPath: string }) => { if (!host.files.has(uri.fsPath)) throw missing(); return { type: 1, size: host.files.get(uri.fsPath)!.length }; },
      readDirectory: async (uri: { fsPath: string }) => {
        const prefix = `${uri.fsPath}/`;
        const names = [...host.files.keys()].filter(k => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')).map(k => [k.slice(prefix.length), 1]);
        if (names.length === 0) throw missing();
        return names;
      },
    },
  });
  return new Proxy({}, { has: () => true, get: (_target, prop) => (prop === 'then' ? undefined : root[prop]) });
});

vi.mock('../../views/TeamRulesPanel', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../views/TeamRulesPanel')>(),
  // This fixture uses the real folder for path checks only. Roster changes can schedule a rules write past shutdown.
  syncTeamRulesWithRoster: (current: string) => current,
}));

import * as vscode from 'vscode';
import type { AgentConfig } from '../../types';
import { PersistenceManager } from '../PersistenceManager';
import { RootScopedWorkspaceState } from '../RootScopedWorkspaceState';
import { AgentConfigBuilder } from '../../roles/RoleConfig';
import { defaultBackendKind } from '../../backend/backendKind';
import { BUILTIN_CONNECTION_REGISTRY } from '../../routes/ConnectionRegistry';
import { secretStorageKey } from '../../secrets/secretStorageKey';
import type { SessionManager } from '../../session/SessionManager';

// These flow tests run real persistence, sessions, backends and commands, taking about 0.5-3 s each here and
// several times that on CI. The warm mutation worker keeps Vitest's 5 s default, so the suite's own 30 s budget
// (vitest.config.ts) is set here; CI 42814839194 judged two proofs invalid when a rerun ran past 5 s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function memento() {
  const values = new Map<string, unknown>();
  return { get: (key: string, fallback?: unknown) => (values.has(key) ? structuredClone(values.get(key)) : fallback),
    update: async (key: string, value: unknown) => { if (value === undefined) values.delete(key); else values.set(key, structuredClone(value)); },
    keys: () => [...values.keys()], setKeysForSync() {} };
}
const context = {
  subscriptions: [] as { dispose(): void }[], globalState: memento(), workspaceState: memento(),
  extensionUri: { fsPath: process.cwd() }, extensionPath: process.cwd(), globalStorageUri: { scheme: 'vscode-userdata', fsPath: '/global' },
  storageUri: { fsPath: '/storage' }, logUri: { fsPath: '/log' }, extensionMode: 3, extension: { packageJSON: {}, extensionKind: 2 },
  secrets: {
    get: async (key: string) => key === secretStorageKey('UNODE_API_KEY') ? 'synthetic-unode-key' : undefined,
    store: async () => {}, delete: async () => {}, onDidChange: () => ({ dispose() {} }),
  },
  asAbsolutePath: (value: string) => value, environmentVariableCollection: { replace() {}, clear() {} },
};

/** The persisted roster the next window starts from, read the way the extension stores it (activation-root scope). */
function persistedRoster(): AgentConfig[] {
  return new PersistenceManager(context as never, undefined, () => workspaceRoot, undefined, undefined,
    new RootScopedWorkspaceState(context.workspaceState as never, workspaceRoot)).loadAgents();
}

let workspaceRoot: string;
const notices: { kind: string; text: string }[] = [];
let teamSessions: SessionManager | undefined;
let chooseTeam: (items: readonly { action?: string; ref?: { scope: string; slug: string } }[]) => unknown = () => undefined;

function quickPick() {
  const accepted: (() => void)[] = []; const hidden: (() => void)[] = [];
  const picker = {
    items: [] as { action?: string; ref?: { scope: string; slug: string } }[], selectedItems: [] as unknown[],
    title: '', placeholder: '', matchOnDescription: false, matchOnDetail: false, buttons: [],
    onDidAccept: (f: () => void) => { accepted.push(f); return { dispose() {} }; },
    onDidHide: (f: () => void) => { hidden.push(f); return { dispose() {} }; },
    onDidTriggerItemButton: () => ({ dispose() {} }), onDidChangeValue: () => ({ dispose() {} }),
    onDidChangeSelection: () => ({ dispose() {} }), onDidChangeActive: () => ({ dispose() {} }),
    show: () => { queueMicrotask(() => {
      const item = chooseTeam(picker.items);
      if (!item) { for (const f of hidden) f(); return; }
      picker.selectedItems = [item]; for (const f of accepted) f();
    }); },
    // VS Code reports the hide after the accept handler has returned.
    hide: () => { setTimeout(() => { for (const f of hidden) f(); }, 0); }, dispose() {},
  };
  return picker;
}

/** The person opens Create/Save/Load a Team and chooses one saved team. Returns the live roster the command returns. */
async function openSavedTeam(scope: 'workspace' | 'global', slug: string): Promise<AgentConfig[]> {
  chooseTeam = items => items.find(item => item.action === 'saved' && item.ref?.scope === scope && item.ref.slug === slug);
  const loaded = await host.commands.get('unode.openSavedTeam')!() as AgentConfig[] | undefined;
  expect(notices.filter(notice => notice.kind === 'error'), JSON.stringify(notices)).toEqual([]);
  return loaded ?? [];
}

function member(key: string, id: string, providerId = 'anthropic', patch: (config: AgentConfig) => void = () => {}): AgentConfig {
  const config = new AgentConfigBuilder().fromTemplate(key).setProviderById(providerId).setId(id).setName(id).build();
  config.backend = defaultBackendKind(config, BUILTIN_CONNECTION_REGISTRY);
  patch(config);
  return config;
}
const byId = (configs: readonly AgentConfig[]) => new Map(configs.map(config => [config.id, config]));

beforeAll(async () => {
  await mkdir('tmp', { recursive: true });
  workspaceRoot = await realpath(await mkdtemp(join('tmp', 'saved-team-workspace-')));
  host.overrides['vscode.workspace.workspaceFolders'] = [{ uri: vscode.Uri.file(workspaceRoot), name: 'workspace', index: 0 }];
  for (const [method, kind] of [['showInformationMessage', 'information'], ['showWarningMessage', 'warning'], ['showErrorMessage', 'error']] as const) {
    host.overrides[`vscode.window.${method}`] = vi.fn(async (text: string, ...rest: unknown[]) => {
      notices.push({ kind, text });
      // The Save-a-team scope question: This project.
      return rest.includes('Save to This project') ? 'Save to This project' : undefined;
    });
  }
  host.overrides['vscode.window.createQuickPick'] = quickPick;
  host.overrides['vscode.window.showQuickPick'] = vi.fn(async () => undefined);
  host.overrides['vscode.window.showInputBox'] = vi.fn(async () => 'Round trip');
  host.overrides['vscode.window.registerWebviewViewProvider'] = (id: string, provider: { sessionManager?: SessionManager }) => {
    if (id === 'unode.teamPanel') teamSessions = provider.sessionManager;
    return { dispose() {} };
  };

  // Simulate activation after a reload with an existing local roster.
  const localCodex = member('senior-dev', 'local-codex', 'codex', config => { config.codexPermissionProfile = 'full-access'; });
  const local = new PersistenceManager(context as never, undefined, () => workspaceRoot, undefined, undefined,
    new RootScopedWorkspaceState(context.workspaceState as never, workspaceRoot));
  await local.saveAgents([localCodex]);

  // A team saved to This project with explicit Codex profiles, Run commands Off,
  // and an agent saved before command choices existed.
  const seed = new PersistenceManager(context as never, undefined, () => workspaceRoot);
  await seed.saveTeamToLibrary({ scope: 'global', slug: 'personal' }, 'Personal', [localCodex]);
  await seed.saveTeamToLibrary({ scope: 'workspace', slug: 'crew' }, 'Crew', [
    member('senior-dev', 'codex', 'codex', config => { config.codexPermissionProfile = 'full-access'; }),
    member('senior-dev', 'codex-ask', 'codex', config => { config.codexPermissionProfile = 'ask-for-approval'; }),
    member('tester', 'off', 'anthropic', config => {
      config.executePreference = 'deny'; config.allowedTools = config.allowedTools!.filter(tool => tool !== 'execute');
      config.publicSearch = 'off'; config.mediaModels = { transcription: 'off' };
    }),
    member('business-analyst', 'old', 'anthropic', config => {
      delete config.executePreference; delete config.builtinToolDefaultsRevision; config.allowedTools = ['message', 'read', 'search', 'write'];
    }),
  ]);
  // The same bytes copied to another name.
  const projectTeam = (name: string) => vscode.Uri.joinPath(vscode.Uri.file(workspaceRoot), '.unode', 'teams', `${name}.json`).fsPath;
  const crew = host.files.get(projectTeam('crew'))!;
  host.files.set(projectTeam('copied'), crew);
  const edited = JSON.parse(Buffer.from(crew).toString('utf8'));
  edited.members[0].name = 'Edited Codex';
  host.files.set(projectTeam('edited'), Buffer.from(JSON.stringify(edited)));
  await seed.saveTeamToLibrary({ scope: 'workspace', slug: 'codex-profiles' }, 'Codex profiles', [
    member('senior-dev', 'codex-default', 'codex', config => { config.codexPermissionProfile = 'approve-for-me'; }),
    member('senior-dev', 'codex-full', 'codex', config => { config.codexPermissionProfile = 'full-access'; }),
    member('senior-dev', 'codex-off', 'codex', config => {
      config.codexPermissionProfile = 'full-access'; config.executePreference = 'deny';
      config.allowedTools = config.allowedTools!.filter(tool => tool !== 'execute');
    }),
  ]);

  const extension = await import('../../extension');
  const info = vi.fn();
  host.overrides['vscode.window.createOutputChannel().info'] = info;
  await extension.activate(context as never);
  expect(teamSessions?.get('local-codex')?.config.codexPermissionProfile).toBe('full-access');
  expect(info).toHaveBeenCalledWith(expect.stringContaining('location=local-desktop windowRemote=none wslRemoteHost=false'));
  expect(host.commands.has('unode.openSavedTeam')).toBe(true);
  expect(host.commands.has('unode.saveTeam')).toBe(true);
}, 60_000);

afterAll(async () => {
  await (await import('../../extension')).deactivate();
  await rm(workspaceRoot, { recursive: true, force: true });
});

describe('v0.9.102 R3: a saved team through the real Create/Save/Load a Team command (audit F1, F2)', () => {
  it('opens and resaves project settings with Codex Full access reset, Ask for approval kept, and Run commands choices kept', async () => {
    for (const slug of ['crew', 'round-trip']) {
      if (slug === 'round-trip') {
        // Save the loaded team again through the real Save command, to This project, and load that save.
        await host.commands.get('unode.saveTeam')!();
        expect(notices.some(notice => notice.text.includes('Saved "Round trip" to This project'))).toBe(true);
      }
      notices.length = 0;
      const live = byId(await openSavedTeam('workspace', slug));
      expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
      for (const [label, roster] of [['live', live], ['stored', byId(persistedRoster())]] as const) {
        expect([...roster.keys()].sort(), `${slug} ${label}`).toEqual(['codex', 'codex-ask', 'off', 'old']);
        expect(roster.get('codex'), `${slug} ${label}`).toMatchObject({ backend: 'codex', codexPermissionProfile: 'approve-for-me', toolCeiling: 'bounded' });
        expect(roster.get('codex-ask')?.codexPermissionProfile, `${slug} ${label}`).toBe('ask-for-approval');
        expect(roster.get('off')!.executePreference, `${slug} ${label}`).toBe('deny');
        expect(roster.get('off')!.allowedTools, `${slug} ${label}`).not.toContain('execute');
        expect(roster.get('off')).toMatchObject({ publicSearch: 'off', mediaModels: { transcription: 'off' } });
        // Saved before command choices existed: it follows its role's command default; a missing execute is not Off.
        expect(roster.get('old')!.executePreference, `${slug} ${label}`).toBe('template');
        expect([...roster.get('old')!.allowedTools!].sort(), `${slug} ${label}`).toEqual(['execute', 'message', 'read', 'search', 'write']);
      }
      expect(notices.some(notice => notice.text.includes('agent(s) restored'))).toBe(true);
      // Codex choices in a project save should not cause an unknown-setting warning.
      expect(notices.filter(notice => notice.text.includes('does not recognise'))).toEqual([]);
    }
  });

  it('a copy opens without restoring Full access or asking a question, even in Restricted Mode', async () => {
    notices.length = 0;
    const live = byId(await openSavedTeam('workspace', 'copied'));
    expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
    expect(notices.some(notice => /without restoring|Review permissions/.test(notice.text))).toBe(false);
    for (const [label, roster] of [['live', live], ['stored', byId(persistedRoster())]] as const) {
      expect([...roster.keys()].sort(), label).toEqual(['codex', 'codex-ask', 'off', 'old']);
      expect(roster.get('codex'), label).toMatchObject({ backend: 'codex', codexPermissionProfile: 'approve-for-me', toolCeiling: 'bounded' });
      expect(roster.get('off')!.executePreference, label).toBe('deny');
      expect(roster.get('off')!.allowedTools, label).not.toContain('execute');
      expect(roster.get('off')).toMatchObject({ publicSearch: 'off', mediaModels: { transcription: 'off' } });
      expect(roster.get('old')!.executePreference, label).toBe('template');
      expect([...roster.get('old')!.allowedTools!].sort(), label).toEqual(['execute', 'message', 'read', 'search', 'write']);
    }
    expect(live.get('codex')!.allowedTools).toEqual(expect.arrayContaining(['write', 'execute']));
    // The same Full access reset applies in Restricted Mode.
    host.overrides['vscode.workspace.isTrusted'] = false;
    try {
      for (const slug of ['copied', 'crew', 'edited']) {
        const restricted = byId(await openSavedTeam('workspace', slug));
        expect(restricted.get('codex')!.allowedTools, slug).toEqual(expect.arrayContaining(['write', 'execute']));
        expect(restricted.get('codex')!.codexPermissionProfile, slug).toBe('approve-for-me');
        expect(restricted.get('off')!.executePreference, slug).toBe('deny');
        expect(restricted.get('off')!.publicSearch, slug).toBe('off');
      }
      expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
    } finally { host.overrides['vscode.workspace.isTrusted'] = true; }
  });

  it('refuses to start saved Codex members in Restricted Mode', async () => {
    host.overrides['vscode.workspace.isTrusted'] = false;
    notices.length = 0;
    try {
      const loaded = await openSavedTeam('workspace', 'codex-profiles');
      expect(loaded.map(config => config.codexPermissionProfile)).toEqual(['approve-for-me', 'approve-for-me', 'approve-for-me']);
      expect(teamSessions).toBeDefined();
      for (const config of loaded) {
        await host.commands.get('unode.agentStart')!(config.id);
        const current = teamSessions!.get(config.id);
        expect(current?.errorMessage).toMatch(config.id === 'codex-off'
          ? /Run commands is Off/i : /untrusted workspace|trust the workspace/i);
        expect(current?.pid).toBeUndefined();
      }
    } finally { host.overrides['vscode.workspace.isTrusted'] = true; notices.length = 0; }
  });
  it('keeps Codex Full access from the personal library, live and stored', async () => {
    notices.length = 0;
    expect(await openSavedTeam('global', 'personal')).toMatchObject([{ id: 'local-codex', codexPermissionProfile: 'full-access' }]);
    expect(persistedRoster()).toMatchObject([{ id: 'local-codex', codexPermissionProfile: 'full-access' }]);
  });
});

describe('Hardware Procurement through the registered team picker', () => {
  it('creates Hardware Procurement from system defaults and persists its specialists plus Solo', async () => {
    const priorWarning = host.overrides['vscode.window.showWarningMessage'];
    const priorQuickPick = host.overrides['vscode.window.showQuickPick'];
    const priorChooseTeam = chooseTeam;
    const priorPanel = host.overrides['vscode.window.createWebviewPanel'];
    try {
      notices.length = 0;
      chooseTeam = items => items.find(item => item.action === 'preset'
        && 'preset' in item && (item.preset as { teamLabel?: string }).teamLabel === 'Hardware Procurement');
      host.overrides['vscode.window.showWarningMessage'] = vi.fn(async () => 'Add to current team');
      host.overrides['vscode.window.showQuickPick'] = vi.fn(async (items: readonly { providerKey?: string }[]) =>
        items.find(item => item.providerKey === 'unode'));
      // Answer the current production Team connections & models screen with the inherited defaults.
      host.overrides['vscode.window.createWebviewPanel'] = vi.fn(() => ({
        webview: { html: '', cspSource: 'test:', onDidReceiveMessage: (receive: (message: unknown) => void) => {
          queueMicrotask(() => receive({ command: 'save', plan: { connectionId: 'unode' } }));
          return { dispose() {} };
        }, postMessage: vi.fn() },
        onDidDispose: () => ({ dispose() {} }), dispose() {},
      }));

      const made = await host.commands.get('unode.createTeamPreset')!() as AgentConfig[] | undefined;
      const expected = ['pm', 'procurement-analyst', 'hardware-technical-analyst', 'financial-analyst', 'contract-analyst', 'solo'];
      expect(notices.filter(notice => notice.kind === 'error')).toEqual([]);
      expect(made?.map(agent => agent.roleTemplateKey)).toEqual(expected);
      const saved = byId(persistedRoster());
      for (const agent of made!) {
        expect(saved.get(agent.id)).toMatchObject({ roleTemplateKey: agent.roleTemplateKey, name: agent.name });
        expect(agent.workingDirectory).toBeUndefined();
      }
      const technical = made!.find(agent => agent.roleTemplateKey === 'hardware-technical-analyst')!;
      expect(technical.name).toBe('Hardware Technical Analyst');
      expect(technical.allowedTools).toEqual(expect.arrayContaining(['read', 'search', 'write', 'execute', 'message']));
      expect(technical.allowedTools).not.toContain('delegate');
      expect(technical.executePreference).toBe('template');
    } finally {
      host.overrides['vscode.window.showWarningMessage'] = priorWarning;
      host.overrides['vscode.window.showQuickPick'] = priorQuickPick;
      chooseTeam = priorChooseTeam;
      host.overrides['vscode.window.createWebviewPanel'] = priorPanel;
    }
  });
});
