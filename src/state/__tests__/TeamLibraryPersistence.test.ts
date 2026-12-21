import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentConfig } from '../../types';

/**
 * The saved-team round trip against a filesystem, rather than against my belief about one.
 *
 * The pure helpers in `TeamLibrary.test.ts` prove how a name is slugged and which snapshots get pruned.
 * They prove nothing about the part that can actually lose someone's team: that a file written by
 * `saveTeamToLibrary` is still readable by `validateTeamFile`, which is a different function with its own
 * opinion about what a team document may contain. Two extra top-level keys ride in that file. If the
 * validator rejected an unknown key — or if the serialiser dropped one — a saved team would list and then
 * fail to open, and no unit test on either side would have noticed.
 */

const state = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  globalValues: new Map<string, unknown>(),
  files: new Map<string, Uint8Array>(),
  workspaceRoot: '/workspace',
}));

vi.mock('vscode', () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
    joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
  },
  FileType: { File: 1, Directory: 2 },
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: state.workspaceRoot } }]; },
    fs: {
      createDirectory: vi.fn(async () => {}),
      writeFile: vi.fn(async (uri: { fsPath: string }, data: Uint8Array) => { state.files.set(uri.fsPath, data); }),
      readFile: vi.fn(async (uri: { fsPath: string }) => {
        const value = state.files.get(uri.fsPath);
        if (!value) {
          throw Object.assign(new Error('File not found'), { code: 'FileNotFound' });
        }
        return value;
      }),
      readDirectory: vi.fn(async (uri: { fsPath: string }) => {
        const prefix = `${uri.fsPath}/`;
        const names = [...state.files.keys()]
          .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'))
          .map((path) => [path.slice(prefix.length), 1] as [string, number]);
        if (names.length === 0) {
          throw Object.assign(new Error('Directory not found'), { code: 'FileNotFound' });
        }
        return names;
      }),
      delete: vi.fn(async (uri: { fsPath: string }) => {
        if (!state.files.delete(uri.fsPath)) {
          throw Object.assign(new Error('File not found'), { code: 'FileNotFound' });
        }
      }),
    },
  },
  window: { showWarningMessage: vi.fn() },
}));

import { PersistenceManager } from '../PersistenceManager';
import { automaticSnapshotSlug } from '../TeamLibrary';
import { savedCommandPreference, applySavedPermissionRestore } from '../SavedPermissionRestore';
import { filterReviewedPermissionWarnings, shouldReviewSavedPermissions } from '../SavedPermissionReview';
import { migrateLegacyCommandTools } from '../../host/LegacyCommandTools';

const TEAMS = '/workspace/.unode/teams';
const GLOBAL_TEAMS = '/global/teams';

function agent(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    name: `Agent ${id}`,
    role: 'reviewer',
    skill: 'read',
    provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' },
    model: 'deepseek-v4-flash',
    backend: 'openai-compat',
    systemPrompt: 'Review.',
    autoApprove: false,
    allowedTools: ['read'],
    ...overrides,
  } as AgentConfig;
}

function context() {
  const memento = (values: Map<string, unknown>) => ({
    get: <T>(key: string, fallback?: T): T | undefined => values.has(key)
      ? values.get(key) as T
      : fallback,
    update: async (key: string, value: unknown) => {
      if (value === undefined) { values.delete(key); } else { values.set(key, value); }
    },
    keys: () => [...values.keys()],
  });
  return {
    globalStorageUri: { fsPath: '/global' },
    workspaceState: memento(state.values),
    globalState: memento(state.globalValues),
  } as any;
}

function fileAt(slug: string): Record<string, unknown> {
  const bytes = state.files.get(`${TEAMS}/${slug}.json`);
  expect(bytes, `${slug}.json should exist`).toBeDefined();
  return JSON.parse(Buffer.from(bytes!).toString('utf8')) as Record<string, unknown>;
}

function globalFileAt(slug: string): Record<string, unknown> {
  const bytes = state.files.get(`${GLOBAL_TEAMS}/${slug}.json`);
  expect(bytes, `${slug}.json should exist in the global library`).toBeDefined();
  return JSON.parse(Buffer.from(bytes!).toString('utf8')) as Record<string, unknown>;
}

beforeEach(() => {
  state.values.clear();
  state.globalValues.clear();
  state.files.clear();
  state.workspaceRoot = '/workspace';
});

describe('saving a team and bringing it back', () => {
  const chatBinding = { connectionId: 'unode', modelId: 'gemini-3.8-flash' };
  const endpointBinding = { connectionId: 'unode', modelId: 'gpt-transcribe' };
  const chatAudio = { ...chatBinding, method: 'chat-audio' as const };
  const endpoint = { ...endpointBinding, method: 'transcription-endpoint' as const };

  it.each([
    { scope: 'global', slug: 'crew' }, { scope: 'workspace', slug: 'crew' },
    { scope: 'workspace', slug: automaticSnapshotSlug(new Date('2026-12-20T00:00:00Z')) },
  ] as const)('cannot save and reload an empty restricted scope through $scope/$slug', async ref => {
    const manager = new PersistenceManager(context());
    const held = agent('held', {
      folderAccess: [],
      importedTeamMember: { source: 'fixture', generation: 'one', folderLimit: [], folderScopeUnavailable: true },
    });
    await expect(manager.saveTeamToLibrary(ref, 'Held team', [held])).rejects
      .toThrow(/Agent held has no available folders/);
    expect(await manager.loadSavedTeamWithTrust(ref)).toBeUndefined();
    expect(state.files.size).toBe(0);
  });

  it('writes rollback-compatible global model bindings and restores chat audio', async () => {
    const manager = new PersistenceManager(context());
    const ref = { scope: 'global' as const, slug: 'mixed-transcription' };
    await manager.saveTeamToLibrary(ref, 'Mixed transcription', [
      agent('chat', { mediaModels: { transcription: chatAudio } }),
      agent('endpoint', { mediaModels: { transcription: endpoint } }),
    ]);

    const saved = globalFileAt(ref.slug);
    expect((saved.members as AgentConfig[]).map(member => member.mediaModels?.transcription))
      .toStrictEqual([chatBinding, endpointBinding]);
    expect(saved.transcriptionChatAudio).toStrictEqual({ chat: chatBinding });
    expect(await manager.listSavedTeams()).toContainEqual(expect.objectContaining({ ...ref, memberCount: 2 }));
    const loaded = await manager.loadSavedTeamWithTrust(ref);
    expect(loaded?.document.members.map(member => member.mediaModels?.transcription))
      .toStrictEqual([chatAudio, endpointBinding]);
    expect(loaded?.permissionSource).toBe(loaded?.document.members);

    (saved.members as AgentConfig[])[0].mediaModels = { transcription: endpointBinding };
    state.files.set(`${GLOBAL_TEAMS}/${ref.slug}.json`, Buffer.from(JSON.stringify(saved)));
    expect((await manager.loadSavedTeamWithTrust(ref))?.document.members[0].mediaModels?.transcription)
      .toStrictEqual(endpointBinding);
  });

  it('restores chat audio from a recognised workspace save only', async () => {
    const manager = new PersistenceManager(context());
    const ref = { scope: 'workspace' as const, slug: 'chat-transcription' };
    await manager.saveTeamToLibrary(ref, 'Chat transcription', [agent('chat', { mediaModels: { transcription: chatAudio } })]);
    expect((fileAt(ref.slug).members as AgentConfig[])[0].mediaModels?.transcription).toStrictEqual(chatBinding);
    const loaded = await manager.loadSavedTeamWithTrust(ref);
    expect(loaded?.document.members[0].mediaModels).toBeUndefined();
    expect(loaded?.permissionSource?.[0].mediaModels?.transcription).toStrictEqual(chatAudio);

    state.files.set(`${TEAMS}/copy.json`, state.files.get(`${TEAMS}/${ref.slug}.json`)!);
    const copied = await manager.loadSavedTeamWithTrust({ ...ref, slug: 'copy' });
    expect(copied?.fingerprintMatched).toBe(false);
    expect(copied?.permissionSource?.[0].mediaModels).toBeUndefined();
  });

  it('writes rollback-compatible active roster bindings and clears chat audio when replaced', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveAgents([
      agent('chat', { mediaModels: { transcription: chatAudio } }),
      agent('endpoint', { mediaModels: { transcription: endpoint } }),
    ]);
    const stored = state.values.get('roam.agents') as AgentConfig[];
    expect(stored.map(member => member.mediaModels?.transcription)).toStrictEqual([chatBinding, endpointBinding]);
    expect(manager.loadAgents().map(member => member.mediaModels?.transcription)).toStrictEqual([chatAudio, endpointBinding]);

    await manager.saveAgents([agent('chat', { mediaModels: { transcription: chatBinding } })]);
    expect((state.values.get('roam.agents') as AgentConfig[])[0]).not.toHaveProperty('transcriptionChatAudio');
    expect(manager.loadAgents()[0].mediaModels?.transcription).toStrictEqual(chatBinding);
  });

  it('old source reload silently migrates; a re-save restores the preference without rewriting the archive', async () => {
    const manager = new PersistenceManager(context()); const oldRef = { scope: 'workspace' as const, slug: 'old-answerless' };
    await manager.saveTeamToLibrary(oldRef, 'Old', [agent('same-id', { roleTemplateKey: 'contract-analyst', allowedTools: ['read'] })]);
    const original = Buffer.from(state.files.get(`${TEAMS}/${oldRef.slug}.json`)!);
    let active: AgentConfig[] = [];
    for (let load = 0; load < 2; load++) {
      const source = (await manager.loadSavedTeamWithTrust(oldRef))!;
      active = structuredClone(source.document.members);
      expect(active[0].executePreference).toBeUndefined(); expect(active[0].allowedTools).not.toContain('execute');
      const migration = migrateLegacyCommandTools(active);
      expect(migration.added).toBe(1); active = migration.members; await manager.saveAgents(active);
      expect(manager.loadAgents()[0].executePreference).toBe('template');
      expect(Buffer.from(state.files.get(`${TEAMS}/${oldRef.slug}.json`)!)).toEqual(original);
    }
    const newRef = { scope: 'workspace' as const, slug: 'explicitly-resaved' };
    await manager.saveTeamToLibrary(newRef, 'Resaved', active);
    const resaved = (await manager.loadSavedTeamWithTrust(newRef))!;
    expect(resaved.fingerprintMatched).toBe(true);
    const restored = structuredClone(resaved.document.members);
    applySavedPermissionRestore(restored[0], { skillIds: [], skills: [], allowedTools: ['read'], playbooks: [],
      backendKind: 'openai-compat', commandPreference: savedCommandPreference(resaved.permissionSource![0], resaved.fingerprintMatched) });
    await manager.saveAgents(restored); active = restored;
    expect(migrateLegacyCommandTools(active).changed).toBe(false);
    expect(Buffer.from(state.files.get(`${TEAMS}/${oldRef.slug}.json`)!)).toEqual(original);
    expect([...state.globalValues.keys()]).toEqual(['unode.teamLibrary.workspaceFingerprints.v1']);
  });
  it.each(['template', 'allow', 'deny'] as const)('library %s preference survives only its recognised source boundary, with no archive rewrite', async executePreference => {
    const manager = new PersistenceManager(context());
    const saved = agent('commands', { roleTemplateKey: 'contract-analyst', executePreference,
      builtinToolDefaultsRevision: 1, allowedTools: ['read'], skills: [] });
    for (const scope of ['workspace', 'global'] as const) {
      const ref = { scope, slug: 'preferences' }; await manager.saveTeamToLibrary(ref, 'Preferences', [saved]);
      const filePath = `${scope === 'workspace' ? TEAMS : GLOBAL_TEAMS}/preferences.json`;
      const original = Buffer.from(state.files.get(filePath)!); const loaded = await manager.loadSavedTeamWithTrust(ref);
      expect(loaded?.fingerprintMatched).toBe(true); expect(loaded?.permissionSource?.[0].executePreference).toBe(executePreference);
      expect(savedCommandPreference(loaded!.permissionSource![0], loaded!.fingerprintMatched)?.preference).toBe(executePreference);
      expect(await manager.savedTeamSourceMatches(ref, loaded?.sourceVersion)).toBe(true);
      if (scope === 'workspace') expect(loaded?.document.members[0].executePreference).toBe(executePreference === 'deny' ? 'deny' : undefined);
      else expect(loaded?.document.members[0].executePreference).toBe(executePreference);
      expect(Buffer.from(state.files.get(filePath)!)).toEqual(original);
      state.files.set(filePath, Buffer.from(original.toString('utf8').replace('Preferences', 'Preference!')));
      expect(await manager.savedTeamSourceMatches(ref, loaded?.sourceVersion)).toBe(false);
      if (scope === 'workspace') {
        const changed = await manager.loadSavedTeamWithTrust(ref); expect(changed?.fingerprintMatched).toBe(false);
        expect(savedCommandPreference(changed!.permissionSource![0], changed!.fingerprintMatched)).toBeUndefined();
      }
    }
  });
  it('copied project preference declarations have no trusted context, and old archives do not gain a preference', async () => {
    const manager = new PersistenceManager(context()); const ref = { scope: 'workspace' as const, slug: 'old' };
    await manager.saveTeamToLibrary(ref, 'Old', [agent('legacy', { roleTemplateKey: 'contract-analyst', allowedTools: ['read'] })]);
    const originalPath = `${TEAMS}/old.json`; const original = Buffer.from(state.files.get(originalPath)!);
    const old = await manager.loadSavedTeamWithTrust(ref); expect(old?.permissionSource?.[0]).not.toHaveProperty('executePreference');
    expect(savedCommandPreference(old!.permissionSource![0], true)).toBeUndefined();
    state.files.set(`${TEAMS}/copy.json`, original);
    const copy = await manager.loadSavedTeamWithTrust({ scope: 'workspace', slug: 'copy' });
    expect(copy?.fingerprintMatched).toBe(false);
    expect(await manager.savedTeamSourceMatches({ scope: 'workspace', slug: 'copy' }, old?.sourceVersion)).toBe(false);
    expect(Buffer.from(state.files.get(originalPath)!)).toEqual(original);
  });
  it('recognises only the exact project save at its original path (PelagoWebsite two-folder case)', async () => {
    const manager = new PersistenceManager(context());
    const saved = agent('writer', {
      role: 'pm',
      skills: [{ id: 'code-generation', name: 'Code Generation', description: 'Write code.', category: 'development' }],
      playbooks: ['skills/release-check'],
      allowedTools: ['read', 'search', 'write', 'execute', 'delegate'],
    });
    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'pelago' }, 'PelagoWebsite', [saved]);

    const own = await manager.loadSavedTeamWithTrust({ scope: 'workspace', slug: 'pelago' });
    expect(own?.fingerprintMatched).toBe(true);
    expect(own?.document.members[0].allowedTools).toEqual(['read', 'search']);
    expect(own?.document.members[0]).not.toHaveProperty('skills');
    expect(own?.permissionSource?.[0]).toMatchObject({
      allowedTools: ['read', 'search', 'write', 'execute', 'delegate'],
      skills: [{ id: 'code-generation' }],
      playbooks: ['skills/release-check'],
    });

    const originalPath = `${TEAMS}/pelago.json`;
    const original = Buffer.from(state.files.get(originalPath)!);
    const edited = Buffer.from(original.toString('utf8').replace('PelagoWebsite', 'PelagoWebsitf'), 'utf8');
    state.files.set(originalPath, edited);
    expect((await manager.loadSavedTeamWithTrust({ scope: 'workspace', slug: 'pelago' }))?.fingerprintMatched).toBe(false);

    state.workspaceRoot = '/workspace/PelagoWebsite-clone';
    state.files.set(`${state.workspaceRoot}/.unode/teams/pelago.json`, original);
    expect((await new PersistenceManager(context()).loadSavedTeamWithTrust({ scope: 'workspace', slug: 'pelago' }))?.fingerprintMatched)
      .toBe(false);
  });

  it('removes a deleted project save fingerprint without touching another scope', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'project-crew' }, 'Project crew', [agent('project')]);
    await manager.saveTeamToLibrary({ scope: 'global', slug: 'personal-crew' }, 'Personal crew', [agent('personal')]);
    const original = state.files.get(`${TEAMS}/project-crew.json`)!;

    await manager.deleteSavedTeam({ scope: 'global', slug: 'personal-crew' });
    expect((await manager.loadSavedTeamWithTrust({ scope: 'workspace', slug: 'project-crew' }))?.fingerprintMatched).toBe(true);

    await manager.deleteSavedTeam({ scope: 'workspace', slug: 'project-crew' });
    // A file recreated at the same path by Git or another process is not the save this host remembers.
    state.files.set(`${TEAMS}/project-crew.json`, original);
    expect((await manager.loadSavedTeamWithTrust({ scope: 'workspace', slug: 'project-crew' }))?.fingerprintMatched).toBe(false);
  });

  it('keeps same-named workspace and global teams distinct, with host authority only in the global library', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'crew' }, 'Workspace crew', [agent('workspace', { env: { KEEP: 'workspace-only' } })]);
    await manager.saveTeamToLibrary({ scope: 'global', slug: 'crew' }, 'Personal crew', [agent('global', { env: { SECRET: 'never-global' } })]);

    expect((await manager.listSavedTeams()).map((entry) => `${entry.scope}:${entry.slug}`).sort())
      .toEqual(['global:crew', 'workspace:crew']);
    expect((fileAt('crew').members as any[])[0]).not.toHaveProperty('env');
    expect((globalFileAt('crew').members as any[])[0].env).toEqual({ SECRET: 'never-global' });
    expect((await manager.loadSavedTeam({ scope: 'workspace', slug: 'crew' }))?.members[0].id).toBe('workspace');
    expect((await manager.loadSavedTeam({ scope: 'global', slug: 'crew' }))?.members[0]).toMatchObject({
      id: 'global', env: { SECRET: 'never-global' }, backend: 'openai-compat',
    });
  });

  it('preserves host-owned global MCP and env grants and never places automatic snapshots globally', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary({ scope: 'global', slug: 'legacy' }, 'Legacy', [agent('a', {
      mcpServers: ['same-id'],
      env: { TOKEN: 'old' },
      skills: [{ id: 'host-skill', name: 'Host skill', description: 'Chosen by the user.', category: 'development' }],
      playbooks: ['skills/host-playbook'],
      backend: 'openai-compat',
      baseUrl: 'https://user.example.test/v1',
      autoRestart: true,
      toolProtocol: 'xml',
      editToolDialect: 'apply-patch',
    })]);
    const restored = await manager.loadSavedTeam({ scope: 'global', slug: 'legacy' });
    expect(restored?.members[0]).toMatchObject({
      mcpServers: ['same-id'],
      env: { TOKEN: 'old' },
      skills: [{ id: 'host-skill' }],
      playbooks: ['skills/host-playbook'],
      backend: 'openai-compat',
      baseUrl: 'https://user.example.test/v1',
      autoRestart: true,
      toolProtocol: 'xml',
      editToolDialect: 'apply-patch',
    });
    await expect(manager.saveTeamToLibrary({ scope: 'global', slug: automaticSnapshotSlug(new Date()) }, 'Snapshot', [agent('a')]))
      .rejects.toThrow(/always stored in the workspace/i);
  });

  it('keeps global user-owned grants while the workspace library retains the repository boundary', async () => {
    const target = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-global-team-target-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-global-team-outside-'));
    const inside = path.join(target, 'inside');
    const escapeLink = path.join(target, 'escape-link');
    await fs.mkdir(inside);
    await fs.symlink(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    state.workspaceRoot = target;
    try {
      const manager = new PersistenceManager(context());
      await manager.saveTeamToLibrary({ scope: 'global', slug: 'portable' }, 'Portable', [agent('a', {
        folderAccess: [
          { path: outside, permission: 'read' },
          { path: path.join('..', path.basename(outside)), permission: 'read' },
          { path: 'escape-link', permission: 'readwrite' },
          { path: 'inside', permission: 'read' },
        ],
        mcpServers: ['matching-local-id'],
        env: { TOKEN: 'must-not-survive' },
      })]);

      const restored = await manager.loadSavedTeam({ scope: 'global', slug: 'portable' });
      expect(restored?.members[0].folderAccess).toEqual([
        { path: outside, permission: 'read' },
        { path: path.join('..', path.basename(outside)), permission: 'read' },
        { path: 'escape-link', permission: 'readwrite' },
        { path: 'inside', permission: 'read' },
      ]);
      expect(restored?.members[0]).toMatchObject({
        mcpServers: ['matching-local-id'], env: { TOKEN: 'must-not-survive' },
      });

      await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'local' }, 'Local', [agent('a', {
        folderAccess: [{ path: outside, permission: 'read' }],
        mcpServers: ['matching-local-id'],
        env: { KEEP: 'workspace-only' },
      })]);
      const local = (await manager.loadSavedTeam({ scope: 'workspace', slug: 'local' }))?.members[0];
      expect(local?.folderAccess).toEqual([]);
      expect(local).not.toHaveProperty('mcpServers');
      expect(local).not.toHaveProperty('env');
    } finally {
      await fs.rm(target, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('round-trips inert fields while omitting host-only execution attachments', async () => {
    const manager = new PersistenceManager(context());
    const roster = [
      agent('lead', { name: 'Contract lead', systemPrompt: 'Read the contract first.', maxTokens: 8000 }),
      agent('reviewer', { name: 'Redline reviewer', playbooks: ['skills/legal/clause-playbook-redline'] }),
    ];

    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'contract-crew' }, 'Contract crew', roster, '2026-08-20T09:00:00.000Z');

    const entries = await manager.listSavedTeams();
    expect(entries).toEqual([{
      scope: 'workspace', slug: 'contract-crew', label: 'Contract crew', savedAt: '2026-08-20T09:00:00.000Z', memberCount: 2,
    }]);

    // The part the pure tests could not reach: the validator accepts the file the serialiser wrote.
    const reopened = await manager.loadSavedTeam({ scope: 'workspace', slug: 'contract-crew' });
    expect(reopened?.members.map((member) => member.name)).toEqual(['Contract lead', 'Redline reviewer']);
    expect(reopened?.members[0]).toMatchObject({ systemPrompt: 'Read the contract first.', maxTokens: 8000 });
    expect(reopened?.members[1]).not.toHaveProperty('playbooks');

    await manager.saveTeamToLibrary({ scope: 'global', slug: 'personal-contract-crew' }, 'Personal contract crew', roster);
    const global = await manager.loadSavedTeam({ scope: 'global', slug: 'personal-contract-crew' });
    expect(global?.members[1].playbooks).toEqual(['skills/legal/clause-playbook-redline']);
    expect(global?.members[1].backend).toBe('openai-compat');
  });

  // Two keys the team-file schema does not define ride in this file. If it rejected them, or if the reader
  // dropped them, a saved team would list under the wrong name or fail to open at all.
  it('carries its label and date as extra top-level keys the team-file reader tolerates', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'crew' }, 'Crew', [agent('a')], '2026-08-20T09:00:00.000Z');

    const raw = fileAt('crew');
    expect(raw.label).toBe('Crew');
    expect(raw.savedAt).toBe('2026-08-20T09:00:00.000Z');
    expect(raw.version).toBe('1.0');
    await expect(manager.loadSavedTeam({ scope: 'workspace', slug: 'crew' })).resolves.toMatchObject({ members: [{ id: 'a' }] });
  });

  /**
   * A saved team is a roster. Restoring applies `members` and nothing else, so writing the workspace's own
   * MCP servers and workflows into the file would promise a restore that never happens — and would put this
   * workspace's server command lines into a file meant to travel through git to a colleague.
   */
  it('saves the roster only, not the workspace configuration around it', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamConfig({
      members: [agent('a')],
      mcpServers: [{ id: 'private', name: 'Private', transport: 'stdio', command: 'node', args: ['/srv/internal.js'] }],
      workflows: [],
    } as any);

    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'crew' }, 'Crew', [agent('a')]);

    const raw = fileAt('crew');
    expect(raw.mcpServers).toEqual([]);
    expect(raw.workflows).toEqual([]);
    expect(JSON.stringify(raw)).not.toContain('/srv/internal.js');
  });

  it('lists newest first, marks the host-written snapshots, and deletes the one it is asked to', async () => {
    const manager = new PersistenceManager(context());
    const auto = automaticSnapshotSlug(new Date('2026-08-20T11:00:00.000Z'));

    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'older' }, 'Older', [agent('a')], '2026-08-20T09:00:00.000Z');
    await manager.saveTeamToLibrary({ scope: 'workspace', slug: auto }, 'Before switching · 1 agent', [agent('b')], '2026-08-20T11:00:00.000Z');

    expect((await manager.listSavedTeams()).map((entry) => [entry.slug, entry.automatic ?? false]))
      .toEqual([[auto, true], ['older', false]]);

    await manager.deleteSavedTeam({ scope: 'workspace', slug: auto });
    expect((await manager.listSavedTeams()).map((entry) => entry.slug)).toEqual(['older']);
  });

  it('reports nothing rather than throwing when no team has ever been saved', async () => {
    await expect(new PersistenceManager(context()).listSavedTeams()).resolves.toEqual([]);
    await expect(new PersistenceManager(context()).loadSavedTeam({ scope: 'workspace', slug: 'missing' })).resolves.toBeUndefined();
    // Deleting something already gone is the state the caller wanted; it is not an error.
    await expect(new PersistenceManager(context()).deleteSavedTeam({ scope: 'workspace', slug: 'missing' })).resolves.toBeUndefined();
  });

  // A file edited by hand into something the schema refuses must not be offered as restorable: opening it
  // would build a roster the user never saved, which is worse than being told it is missing.
  it('skips a saved file that no longer validates instead of repairing it', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary({ scope: 'workspace', slug: 'good' }, 'Good', [agent('a')], '2026-08-20T09:00:00.000Z');
    state.files.set(`${TEAMS}/broken.json`, Buffer.from('{ not json', 'utf8'));

    expect((await manager.listSavedTeams()).map((entry) => entry.slug)).toEqual(['good']);
    await expect(manager.loadSavedTeam({ scope: 'workspace', slug: 'broken' })).resolves.toBeUndefined();
    // Left on disk exactly as it was — the user may want to fix it.
    expect(state.files.has(`${TEAMS}/broken.json`)).toBe(true);
  });
});

describe('v0.9.100: typed Custom roles and saved-permission trust', () => {
  const ref = { scope: 'workspace' as const, slug: 'integrators' };
  const roleWarnings = (warnings: readonly string[] | undefined) => (warnings ?? []).filter(warning => warning.includes('.role was cleaned'));

  it('a team UnodeAi saved with typed roles lists, loads recognised, and needs no review or role notice', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary(ref, 'Integrators', [agent('a', { role: 'System Integrator' }), agent('b', { role: '图像编辑' })]);
    expect((await manager.listSavedTeams()).map(entry => entry.slug)).toEqual(['integrators']);
    const loaded = await manager.loadSavedTeamWithTrust(ref);
    expect(loaded?.fingerprintMatched).toBe(true);
    expect(shouldReviewSavedPermissions('workspace', loaded!.fingerprintMatched)).toBe(false);
    expect(loaded?.document.members.map(member => member.role)).toEqual(['System Integrator', '图像编辑']);
    expect(loaded?.permissionSource?.map(member => [member.id, member.role])).toEqual([['a', 'System Integrator'], ['b', '图像编辑']]);
    expect(roleWarnings(loaded?.document.validationWarnings)).toEqual([]);
  });

  it('cleaning a hand-edited role neither makes the save trusted nor hides its other warnings', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamToLibrary(ref, 'Integrators', [agent('a', { role: 'System Integrator' })]);
    const filePath = `${TEAMS}/integrators.json`;
    const parsed = JSON.parse(Buffer.from(state.files.get(filePath)!).toString('utf8'));
    // A hand edit: a NUL in the role, plus a host-only field the project file may not set.
    parsed.members[0].role = 'System\u0000Integrator'; parsed.members[0].env = { TOKEN: 'x' };
    const edited = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`); state.files.set(filePath, edited);
    const loaded = await manager.loadSavedTeamWithTrust(ref);
    expect(loaded?.fingerprintMatched).toBe(false);
    expect(shouldReviewSavedPermissions('workspace', loaded!.fingerprintMatched)).toBe(true);
    expect(savedCommandPreference(loaded!.permissionSource![0], loaded!.fingerprintMatched)).toBeUndefined();
    expect(loaded?.document.members[0].role).toBe('SystemIntegrator');
    expect(loaded?.permissionSource?.[0]).toMatchObject({ id: 'a', role: 'SystemIntegrator' });
    expect(loaded?.document.members[0]).not.toHaveProperty('env');
    const shown = filterReviewedPermissionWarnings(loaded!.document.validationWarnings ?? [], loaded!.fingerprintMatched);
    expect(roleWarnings(shown)).toEqual([expect.stringContaining('members[0].role was cleaned')]);
    expect(shown).toContainEqual(expect.stringContaining('ignored host-only fields: env'));
    // Reading is not a reason to rewrite the save.
    expect(state.files.get(filePath)).toBe(edited);
  });

  it('a recognised save whose role alone needs cleaning keeps its trust and its other warnings', async () => {
    const manager = new PersistenceManager(context());
    // An older Builder could save a role ending in a space after its 80-character cut; the bytes are UnodeAi's own.
    const oldRole = `${'a'.repeat(79)} `;
    await manager.saveTeamToLibrary(ref, 'Integrators', [agent('a', { role: oldRole, roleTemplateKey: 'contract-analyst',
      executePreference: 'deny', builtinToolDefaultsRevision: 1 })]);
    const loaded = await manager.loadSavedTeamWithTrust(ref);
    expect(loaded?.fingerprintMatched).toBe(true);
    expect(loaded?.document.members[0].role).toBe('a'.repeat(79));
    expect(savedCommandPreference(loaded!.permissionSource![0], loaded!.fingerprintMatched)).toEqual({ roleKey: 'contract-analyst', preference: 'deny' });
    const shown = filterReviewedPermissionWarnings(loaded!.document.validationWarnings ?? [], loaded!.fingerprintMatched);
    expect(roleWarnings(shown)).toEqual([expect.stringContaining('members[0].role was cleaned')]);
  });
});
