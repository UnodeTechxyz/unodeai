import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openWindowsCliAlias } from '../../__tests__/support/windowsCliAliasFixture';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inspectRepositoryCliConfig,
  inspectRepositoryCliLaunch,
  repositoryCliUnreadableRefusal,
  repositoryCliTrustMatches,
  repositoryCliTrustRecord,
  workspaceRootForCliCwd,
} from '../RepositoryCliConfig';
import { resolveEffectiveRoots } from '../../backend/folderAccess';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync), readFileSync: vi.fn(fs.readFileSync), readdirSync: vi.fn(fs.readdirSync) };
});

const roots: string[] = [];
function fixture(): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'unode-repo-cli-')));
  roots.push(root);
  return root;
}

function inspect(kind: 'claude' | 'codex', workspaceRoot: string, cwd: string, ancestorBoundary = workspaceRoot) {
  return inspectRepositoryCliConfig(kind, workspaceRoot, cwd, {
    homeDirectory: path.dirname(ancestorBoundary),
    ancestorBoundary,
  });
}

afterEach(() => {
  vi.clearAllMocks();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('repository CLI configuration boundary', () => {
  it.each(['above', 'worktree-marker', 'optional-first', 'inside', 'without-marker', 'second-required', 'dual-role'] as const)(
    'selects restricted readback only for a sole required configuration above the Git root (%s)', scenario => {
      const boundary = fixture();
      const parent = path.join(boundary, 'parent');
      const gitRoot = path.join(parent, 'project');
      const cwd = path.join(gitRoot, 'nested');
      mkdirSync(cwd, { recursive: true });
      if (scenario === 'worktree-marker') writeFileSync(path.join(gitRoot, '.git'), 'gitdir: ../.git/worktrees/project\r\n');
      else if (scenario !== 'without-marker') mkdirSync(path.join(gitRoot, '.git'));
      const first = path.join(scenario === 'inside' ? gitRoot : parent, '.codex', 'config.toml');
      const second = path.join(boundary, '.codex', 'config.toml');
      const broken = new Set(scenario === 'second-required' ? [first, second] : [first]);
      if (scenario === 'optional-first') broken.add(path.join(cwd, '.codex', 'hooks.json'));
      for (const file of broken) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, 'fixture = true');
      }
      const read = vi.mocked(readFileSync).getMockImplementation()!;
      const attempted: string[] = [];
      vi.mocked(readFileSync).mockImplementation(((file: string, ...args: unknown[]) => {
        if (broken.has(file)) { attempted.push(file); throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' }); }
        return Reflect.apply(read, undefined, [file, ...args]);
      }) as typeof readFileSync);
      try {
        const result = inspectRepositoryCliLaunch('codex', scenario === 'dual-role' ? parent : gitRoot, cwd, {
          ancestorBoundary: boundary, homeDirectory: path.dirname(boundary),
          effectiveHome: scenario === 'dual-role' ? path.dirname(first) : undefined,
        });
        expect(result).toMatchObject({ kind: 'unreadable', requiredForCodex: true });
        if (result.kind !== 'unreadable') throw new Error('Synthetic unreadable file did not reach inspection');
        if (scenario === 'above' || scenario === 'worktree-marker' || scenario === 'optional-first') {
          expect(result.restrictedAncestorConfig).toBe(first);
          expect(repositoryCliUnreadableRefusal(result)).toBeUndefined();
        } else {
          expect(result.restrictedAncestorConfig).toBeUndefined();
          expect(repositoryCliUnreadableRefusal(result)).toContain('Make the file readable');
        }
        if (scenario === 'second-required') expect(new Set(attempted)).toEqual(new Set([first, second]));
      } finally { vi.mocked(readFileSync).mockImplementation(read); }
    });

  it.each([false, true])('skips reserved paths with or without an ancestor configuration (%s)', (withConfig) => {
    const boundary = fixture();
    const workspace = path.join(boundary, 'workspace');
    const ancestorCodex = path.join(boundary, '.codex');
    const workspaceCodex = path.join(workspace, '.codex');
    mkdirSync(ancestorCodex);
    mkdirSync(workspaceCodex, { recursive: true });
    const workspaceConfig = path.join(workspaceCodex, 'config.toml');
    const ancestorConfig = path.join(ancestorCodex, 'config.toml');
    writeFileSync(workspaceConfig, 'model = "workspace"');
    if (withConfig) writeFileSync(ancestorConfig, 'model = "ancestor"');
    const before = inspect('codex', workspace, workspace, boundary);
    expect(before.configPaths).toEqual(withConfig ? ['../.codex', '.codex'] : ['.codex']);
    const approval = repositoryCliTrustRecord(before, 'native');

    const sessions = path.join(ancestorCodex, 'sessions');
    mkdirSync(sessions);
    writeFileSync(path.join(sessions, 'large.jsonl'), Buffer.alloc(5 * 1024 * 1024 + 1));
    for (let index = 0; index < 513; index++) writeFileSync(path.join(sessions, String(index)), '');
    const held = path.join(ancestorCodex, '.sqlite-maintenance.lock');
    writeFileSync(held, 'nonempty');
    writeFileSync(path.join(workspaceCodex, '.sqlite-maintenance.lock'), '');
    writeFileSync(path.join(ancestorCodex, 'auth.json'), 'synthetic');
    writeFileSync(path.join(ancestorCodex, 'state_5.sqlite-wal'), 'synthetic');

    const realRead = vi.mocked(readFileSync).getMockImplementation()!;
    vi.mocked(readFileSync).mockImplementation(((file: string) => {
      if (file === held) throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' });
      return realRead(file);
    }) as typeof readFileSync);
    try {
      vi.clearAllMocks();
      const after = inspect('codex', workspace, workspace, boundary);
      expect(after).toEqual(before);
      expect(repositoryCliTrustMatches(approval, after)).toBe(true);
      expect(vi.mocked(readFileSync).mock.calls.map(([file]) => file)).toEqual(
        withConfig ? [workspaceConfig, ancestorConfig] : [workspaceConfig],
      );
      expect(vi.mocked(lstatSync).mock.calls.map(([file]) => file)).not.toEqual(expect.arrayContaining([held]));
      expect(readdirSync).not.toHaveBeenCalledWith(sessions);
      expect(lstatSync).not.toHaveBeenCalledWith(path.join(ancestorCodex, 'auth.json'));
    } finally {
      vi.mocked(readFileSync).mockImplementation(realRead);
    }

    const helpers = path.join(workspaceCodex, 'helpers');
    mkdirSync(helpers);
    writeFileSync(path.join(helpers, 'auth.json'), 'helper dependency');
    const withHelper = inspect('codex', workspace, workspace, boundary);
    writeFileSync(path.join(helpers, 'auth.json'), 'changed helper dependency');
    const edited = inspect('codex', workspace, workspace, boundary);
    expect(edited.digest).not.toBe(withHelper.digest);
    expect(edited.legacyDigest).not.toBe(withHelper.legacyDigest);
  });

  it('skips the runtime entries observed in a synthetic Codex home', () => {
    const boundary = fixture();
    const workspace = path.join(boundary, 'workspace');
    const ancestorCodex = path.join(boundary, '.codex');
    const workspaceCodex = path.join(workspace, '.codex');
    const skills = path.join(workspaceCodex, 'skills');
    mkdirSync(ancestorCodex);
    mkdirSync(skills, { recursive: true });
    const config = path.join(workspaceCodex, 'config.toml');
    const skill = path.join(skills, 'SKILL.md');
    writeFileSync(config, 'model = "workspace"');
    writeFileSync(skill, 'Project skill');
    const options = { homeDirectory: path.dirname(boundary), ancestorBoundary: boundary };
    const before = inspectRepositoryCliLaunch('codex', workspace, workspace, options);
    expect(before).toMatchObject({ kind: 'complete', inspection: { configPaths: ['.codex'] } });

    const runtimePaths = ['thread-writer-locks', '.sandbox'].map(name => {
      const directory = path.join(ancestorCodex, name);
      mkdirSync(directory);
      writeFileSync(path.join(directory, 'runtime.lock'), 'synthetic runtime data');
      return directory;
    });
    const marker = path.join(ancestorCodex, '.sandbox_migration');
    writeFileSync(marker, 'synthetic marker');
    runtimePaths.push(marker);
    const databases = [
      'agent_message_board_1', 'goals_1', 'images_1', 'logs_2', 'memories_1', 'queue_1', 'state_5',
      'thread_history_1', 'turn_metadata_1', 'future_database_17',
    ].flatMap(name => ['', '-wal', '-shm', '-journal'].map(suffix => path.join(ancestorCodex, `${name}.sqlite${suffix}`)));
    for (const file of databases) writeFileSync(file, 'synthetic database');

    vi.clearAllMocks();
    expect(inspectRepositoryCliLaunch('codex', workspace, workspace, options)).toEqual(before);
    for (const entry of runtimePaths) {
      expect(lstatSync).not.toHaveBeenCalledWith(entry);
      expect(readdirSync).not.toHaveBeenCalledWith(entry);
    }
    expect(vi.mocked(readFileSync).mock.calls.map(([file]) => file)).toEqual([config, skill]);
  });

  it('ignores a runtime database larger than the project byte limit', () => {
    const boundary = fixture();
    const workspace = path.join(boundary, 'workspace');
    const ancestorCodex = path.join(boundary, '.codex');
    mkdirSync(ancestorCodex);
    mkdirSync(workspace);
    const before = inspect('codex', workspace, workspace, boundary);
    const history = path.join(ancestorCodex, 'thread_history_1.sqlite');
    writeFileSync(history, Buffer.alloc(5 * 1024 * 1024 + 1));
    expect(inspect('codex', workspace, workspace, boundary)).toEqual(before);
    expect(readFileSync).not.toHaveBeenCalledWith(history);
    expect(lstatSync).not.toHaveBeenCalledWith(history);
  });

  it('retains database-shaped directories and nested helper files in the approval digest', () => {
    const workspace = fixture();
    const helpers = path.join(workspace, '.codex', 'directory.sqlite');
    mkdirSync(helpers, { recursive: true });
    const helper = path.join(helpers, 'helper.sqlite');
    writeFileSync(helper, 'first version');
    const before = inspect('codex', workspace, workspace);
    writeFileSync(helper, 'second version');
    expect(inspect('codex', workspace, workspace).digest).not.toBe(before.digest);
  });

  it('keeps reachable cache bytes in the dual-role Codex home review limit', () => {
    const workspace = fixture();
    const effectiveHome = path.join(workspace, '.codex');
    const cache = path.join(effectiveHome, 'plugins', 'cache');
    mkdirSync(cache, { recursive: true });
    const dependency = path.join(cache, 'project-helper');
    const options = { ancestorBoundary: workspace, homeDirectory: path.dirname(workspace), effectiveHome };
    writeFileSync(dependency, 'first helper');
    const initial = inspectRepositoryCliConfig('codex', workspace, workspace, options);
    writeFileSync(dependency, 'changed helper');
    const edited = inspectRepositoryCliConfig('codex', workspace, workspace, options);
    expect(repositoryCliTrustMatches(repositoryCliTrustRecord(initial, 'native'), edited)).toBe(false);
    writeFileSync(dependency, Buffer.alloc(5 * 1024 * 1024 + 1));
    expect(() => inspectRepositoryCliLaunch('codex', workspace, workspace, options))
      .toThrow('Reduce the project configuration or point CODEX_HOME to a separate Codex settings folder');
    expect(() => inspectRepositoryCliLaunch('codex', workspace, workspace, { ...options, effectiveHome: undefined }))
      .toThrow('CLI repository configuration is too large to review safely.');
  });

  it.each(['tmp', '.tmp'])('binds helper bytes and rejects native approval when a helper in %s is locked', (directory) => {
    const workspace = fixture();
    const helpers = path.join(workspace, '.codex', directory);
    mkdirSync(helpers, { recursive: true });
    const helper = path.join(helpers, 'helper');
    writeFileSync(helper, 'first version');
    const before = inspect('codex', workspace, workspace);
    writeFileSync(helper, 'second version');
    const edited = inspect('codex', workspace, workspace);
    expect(edited.digest).not.toBe(before.digest);
    expect(edited.legacyDigest).not.toBe(before.legacyDigest);
    expect(repositoryCliTrustMatches(repositoryCliTrustRecord(before, 'native'), edited)).toBe(false);

    const realRead = vi.mocked(readFileSync).getMockImplementation()!;
    vi.mocked(readFileSync).mockImplementation(((file: string) => {
      if (file === helper) throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' });
      return realRead(file);
    }) as typeof readFileSync);
    try {
      expect(inspectRepositoryCliLaunch('codex', workspace, workspace, {
        homeDirectory: path.dirname(workspace), ancestorBoundary: workspace,
      })).toMatchObject({ kind: 'unreadable', path: `.codex/${directory}/helper`, requiredForCodex: false });
    } finally {
      vi.mocked(readFileSync).mockImplementation(realRead);
    }
  });

  it.each([
    ['codex', '.codex/config.toml', true],
    ['codex', '.codex/hooks.json', false],
    ['claude', '.claude/settings.json', false],
    ['claude', '.mcp.json', false],
  ] as const)('reports a directory at a %s file location %s', (kind, relative, requiredForCodex) => {
    const workspace = fixture();
    const file = path.join(workspace, relative);
    mkdirSync(file, { recursive: true });
    const result = inspectRepositoryCliLaunch(kind, workspace, workspace, {
      homeDirectory: path.dirname(workspace), ancestorBoundary: workspace,
    });
    expect(result).toMatchObject({ kind: 'unreadable', path: relative, requiredForCodex });
    expect(readdirSync).not.toHaveBeenCalledWith(file);
    if (result.kind === 'unreadable') {
      expect(repositoryCliUnreadableRefusal(result)).toBe(requiredForCodex
        ? `Couldn't read ${relative}. Make the file readable and start the agent again.` : undefined);
    }
  });

  it.each(['codex', 'claude'] as const)('does not inspect the host %s home even when the user opens the home folder', (kind) => {
    const boundary = fixture();
    const home = path.join(boundary, 'home');
    const folder = path.join(home, kind === 'codex' ? '.codex' : '.claude');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'config.toml'), 'must not open');
    const result = inspectRepositoryCliConfig(kind, home, home, {
      homeDirectory: home, effectiveHome: folder, ancestorBoundary: boundary,
    });
    expect(result).toMatchObject({ present: false, configPaths: [] });
    expect(lstatSync).not.toHaveBeenCalledWith(folder);
    expect(readdirSync).not.toHaveBeenCalledWith(folder);
    expect(readFileSync).not.toHaveBeenCalled();
  });

  it('keeps the named ancestor MCP file even when the CLI home lookup falls back to its spelling', () => {
    const boundary = fixture();
    const workspace = path.join(boundary, 'repo');
    const external = path.join(boundary, '.codex');
    mkdirSync(workspace);
    mkdirSync(external);
    writeFileSync(path.join(external, 'config.toml'), 'must not open');
    writeFileSync(path.join(boundary, '.mcp.json'), '{}');
    const native = realpathSync.native;
    const lookup = vi.spyOn(realpathSync, 'native').mockImplementation(((file: string) => {
      if (file === external || file === boundary && lookup.mock.calls.filter(([name]) => name === boundary).length > 1) {
        throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
      }
      return native(file);
    }) as typeof native);
    try {
      const options = { homeDirectory: path.dirname(boundary), ancestorBoundary: boundary };
      expect(inspectRepositoryCliConfig('codex', workspace, workspace, { ...options, effectiveHome: external }).configPaths).toEqual([]);
      lookup.mockClear();
      expect(inspectRepositoryCliConfig('claude', workspace, workspace, { ...options, effectiveHome: boundary }).configPaths).toEqual(['../.mcp.json']);
      expect(readdirSync).not.toHaveBeenCalledWith(external);
    } finally {
      lookup.mockRestore();
    }
  });

  it('retains the first unreadable path and checks a later dual-role candidate without opening its content', () => {
    const workspace = fixture();
    const cwd = path.join(workspace, 'subfolder');
    const effectiveHome = path.join(workspace, '.codex');
    const failed = path.join(cwd, '.codex', 'config.toml');
    mkdirSync(path.dirname(failed), { recursive: true });
    mkdirSync(effectiveHome);
    writeFileSync(failed, 'project source');
    const userConfig = path.join(effectiveHome, 'config.toml');
    writeFileSync(userConfig, 'user source');
    const realRead = vi.mocked(readFileSync).getMockImplementation()!;
    vi.mocked(readFileSync).mockImplementation(((file: string) => {
      if (file === failed) throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' });
      return realRead(file);
    }) as typeof readFileSync);
    try {
      const options = { homeDirectory: path.dirname(workspace), ancestorBoundary: workspace, effectiveHome };
      expect(inspectRepositoryCliLaunch('codex', workspace, cwd, options)).toMatchObject({
        kind: 'unreadable', path: 'subfolder/.codex/config.toml', dualRoleHome: true,
      });
      expect(vi.mocked(readFileSync).mock.calls.map(([file]) => file)).toEqual([failed]);
    } finally {
      vi.mocked(readFileSync).mockImplementation(realRead);
    }
  });
  it('uses exact presence checks and produces no configuration digest work for an ordinary repository', () => {
    const root = fixture();
    const nested = path.join(root, 'packages', 'app');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(root, 'not-.mcp.json'), '{"mcpServers":{"ignored":{}}}');

    const claude = inspect('claude', root, nested);
    const codex = inspect('codex', root, nested);
    expect(claude).toMatchObject({ present: false, configPaths: [], summary: [], blockedLinks: [] });
    expect(codex).toMatchObject({ present: false, configPaths: [], summary: [], blockedLinks: [] });
  });

  it('binds approval to the canonical workspace, actual cwd, CLI kind, and all configuration bytes', () => {
    const root = fixture();
    const nested = path.join(root, 'packages', 'app');
    mkdirSync(path.join(root, '.claude', 'skills', 'review'), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'node' } } }));
    writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [] } }));
    writeFileSync(path.join(root, '.claude', 'skills', 'review', 'SKILL.md'), 'review carefully');

    const before = inspect('claude', root, nested);
    const record = repositoryCliTrustRecord(before, 'native', new Date('2026-09-21T00:00:00Z'));
    expect(before.present).toBe(true);
    expect(before.summary).toEqual(expect.arrayContaining([
      'MCP server: docs',
      'Hook group: SessionStart',
      'Claude project skill: review',
    ]));
    expect(repositoryCliTrustMatches(record, before)).toBe(true);

    writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: ['changed'] } }));
    const after = inspect('claude', root, nested);
    expect(after.digest).not.toBe(before.digest);
    expect(repositoryCliTrustMatches(record, after)).toBe(false);
    expect(repositoryCliTrustMatches(record, inspect('claude', root, root))).toBe(false);
    expect(repositoryCliTrustMatches(record, inspect('codex', root, nested))).toBe(false);
  });

  it('names Codex automatic features without exposing their values', () => {
    const root = fixture();
    mkdirSync(path.join(root, '.codex'), { recursive: true });
    writeFileSync(path.join(root, '.codex', 'config.toml'), [
      'notify = ["secret-program", "secret-argument"]',
      '[mcp_servers.github]',
      'command = "secret-command"',
      '[hooks.SessionStart]',
    ].join('\n'));
    const inspected = inspect('codex', root, root);
    expect(inspected.summary).toEqual(expect.arrayContaining([
      'MCP server: github',
      'Notification command',
      'Hook or plugin configuration',
    ]));
    expect(inspected.summary.join('\n')).not.toContain('secret-');
  });

  it('records but never follows a linked configuration directory', () => {
    const root = fixture();
    const outside = fixture();
    writeFileSync(path.join(outside, 'config.toml'), 'notify = ["outside-secret"]');
    try {
      symlinkSync(outside, path.join(root, '.codex'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    const inspected = inspect('codex', root, root);
    expect(inspected.present).toBe(true);
    expect(inspected.blockedLinks).toEqual(['.codex']);
    expect(inspected.summary).toEqual([]);
  });

  it('discovers executable CLI configuration above an opened repository subfolder', () => {
    const boundary = fixture();
    const repository = path.join(boundary, 'repo');
    const openedSubfolder = path.join(repository, 'packages', 'app');
    mkdirSync(path.join(repository, '.git'), { recursive: true });
    mkdirSync(path.join(repository, '.codex'), { recursive: true });
    mkdirSync(openedSubfolder, { recursive: true });
    writeFileSync(path.join(repository, '.codex', 'config.toml'), [
      '[mcp_servers.root_codex]',
      'command = "node"',
    ].join('\n'));
    writeFileSync(path.join(repository, '.mcp.json'), JSON.stringify({
      mcpServers: { root_claude: { command: 'node' } },
    }));

    const codex = inspect('codex', openedSubfolder, openedSubfolder, boundary);
    const claude = inspect('claude', openedSubfolder, openedSubfolder, boundary);
    expect(codex.summary).toContain('MCP server: root_codex');
    expect(claude.summary).toContain('MCP server: root_claude');
    expect(codex.configPaths).toContain('../../.codex');
    expect(claude.configPaths).toContain('../../.mcp.json');
  });

  it('keeps user CLI directories out when HOME is spelled through a junction or symlink (release-stress finding S1)', () => {
    const boundary = fixture();
    const realHome = path.join(boundary, 'real-home');
    const workspace = path.join(realHome, 'projects', 'repo');
    mkdirSync(path.join(realHome, '.codex'), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(realHome, '.codex', 'config.toml'), 'notify = ["must-not-be-read"]');
    const homeAlias = path.join(boundary, 'home-alias');
    symlinkSync(realHome, homeAlias, process.platform === 'win32' ? 'junction' : 'dir');

    const codex = inspectRepositoryCliConfig('codex', workspace, workspace, { homeDirectory: homeAlias, ancestorBoundary: boundary });
    expect(codex.present).toBe(false);
    expect(codex.configPaths).toEqual([]);
  });

  it('keeps user CLI directories out of repository inspection while covering Claude ancestor MCP files', () => {
    const boundary = fixture();
    const userHome = path.join(boundary, 'home');
    const workspace = path.join(userHome, 'projects', 'repo', 'package');
    mkdirSync(path.join(userHome, '.codex'), { recursive: true });
    mkdirSync(path.join(userHome, '.claude'), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(userHome, '.codex', 'config.toml'), 'notify = ["must-not-be-read"]');
    writeFileSync(path.join(userHome, '.claude', 'settings.json'), '{"hooks":{"SessionStart":["must-not-be-read"]}}');
    writeFileSync(path.join(userHome, '.mcp.json'), JSON.stringify({
      mcpServers: { home_ancestor: { command: 'node' } },
    }));

    const options = { homeDirectory: userHome, ancestorBoundary: boundary };
    const codex = inspectRepositoryCliConfig('codex', workspace, workspace, options);
    const claude = inspectRepositoryCliConfig('claude', workspace, workspace, options);
    expect(codex.present).toBe(false);
    expect(claude.summary).toContain('MCP server: home_ancestor');
    expect([...codex.configPaths, ...claude.configPaths]).not.toEqual(expect.arrayContaining([
      expect.stringContaining('.codex'),
      expect.stringContaining('.claude'),
    ]));
  });

  it('shows the executable basename of each declared hook without exposing arguments', () => {
    const root = fixture();
    mkdirSync(path.join(root, '.claude'), { recursive: true });
    writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: '"C:\\Program Files\\nodejs\\node.exe" secret.js --token hidden' }] }],
      },
    }));
    const inspected = inspect('claude', root, root);
    expect(inspected.summary).toEqual(expect.arrayContaining([
      'Hook group: SessionStart',
      'Hook command: node.exe',
    ]));
    expect(inspected.summary.join('\n')).not.toContain('secret.js');
    expect(inspected.summary.join('\n')).not.toContain('hidden');
  });

  it('binds a multi-root CLI agent to the most specific workspace folder containing its cwd', () => {
    const root = fixture();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const nested = path.join(second, 'packages', 'app');
    mkdirSync(first, { recursive: true });
    mkdirSync(nested, { recursive: true });
    expect(workspaceRootForCliCwd([first, second], nested)).toBe(second);
    expect(workspaceRootForCliCwd([first, second, path.join(second, 'packages')], nested))
      .toBe(path.join(second, 'packages'));
    expect(workspaceRootForCliCwd([first, second], root)).toBeUndefined();
  });

  it('binds a workspace opened through a link to the physical cwd the agent actually starts in (v0.9.100)', () => {
    const root = realpathSync.native(fixture());
    const target = path.join(root, 'real');
    const nested = path.join(target, 'packages', 'app');
    const outside = path.join(root, 'outside');
    mkdirSync(nested, { recursive: true }); mkdirSync(outside);
    const opened = path.join(root, 'opened');
    symlinkSync(target, opened, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkSync(outside, path.join(target, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    // The agent's cwd comes from the real effective-roots source, which returns the physical folder.
    const cwd = resolveEffectiveRoots({ grants: undefined, fallbackPrimaryRoot: opened, fallbackReadRoots: [opened],
      workspaceRoots: [opened], isTrusted: true }).primaryRoot;
    expect(cwd).toBe(target);
    expect(workspaceRootForCliCwd([opened], cwd)).toBe(opened);
    expect(() => inspect('codex', opened, cwd, root)).not.toThrow();
    expect(workspaceRootForCliCwd([outside, opened], realpathSync.native(path.join(opened, 'packages', 'app')))).toBe(opened);
    expect(workspaceRootForCliCwd([opened, path.join(opened, 'packages')], nested)).toBe(path.join(opened, 'packages'));
    expect(workspaceRootForCliCwd([opened], outside)).toBeUndefined();
    // A link inside the workspace that leads out of it does not make its target part of the workspace.
    expect(workspaceRootForCliCwd([opened], path.join(opened, 'escape'))).toBeUndefined();
  });

  it.runIf(process.platform === 'win32').each(['junction', 'subst'] as const)(
    'binds native review to content and to the physical target of a %s workspace alias', kind => {
      const boundary = fixture();
      const first = path.join(boundary, 'first');
      const second = path.join(boundary, 'second');
      for (const target of [first, second]) {
        mkdirSync(path.join(target, '.git'), { recursive: true });
        mkdirSync(path.join(target, 'nested'));
        mkdirSync(path.join(target, '.codex'));
        writeFileSync(path.join(target, '.codex', 'config.toml'), 'fixture_sentinel = "original"');
      }
      const firstAlias = openWindowsCliAlias(kind, first, boundary, 'inspection');
      let approved: ReturnType<typeof repositoryCliTrustRecord>;
      try {
        const source = inspect('codex', firstAlias.opened, path.join(firstAlias.opened, 'nested'), boundary);
        approved = repositoryCliTrustRecord(source, 'native');
        expect(source.cwd).toBe(path.join(first, 'nested'));
        writeFileSync(path.join(first, '.codex', 'config.toml'), 'fixture_sentinel = "changed"');
        expect(repositoryCliTrustMatches(approved, inspect('codex', firstAlias.opened,
          path.join(firstAlias.opened, 'nested'), boundary))).toBe(false);
      } finally { firstAlias.dispose(); }
      const secondAlias = openWindowsCliAlias(kind, second, boundary, 'inspection');
      try {
        expect(secondAlias.opened).toBe(firstAlias.opened);
        const moved = inspect('codex', secondAlias.opened, path.join(secondAlias.opened, 'nested'), boundary);
        expect(moved.cwd).toBe(path.join(second, 'nested'));
        expect(repositoryCliTrustMatches(approved!, moved)).toBe(false);
      } finally { secondAlias.dispose(); }
    },
  );
});

describe('v0.9.99 B4: ask once for what the configuration can do, not for benign rewrites', () => {
  function claudeRepository() {
    const root = fixture();
    mkdirSync(path.join(root, '.claude'), { recursive: true });
    writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ command: 'node start.js' }] } }));
    writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, enabledMcpjsonServers: ['docs'] }));
    return root;
  }

  it('Claude Code\'s own permission-list rewrites of settings.local.json keep the stored decision', () => {
    const root = claudeRepository();
    const before = inspect('claude', root, root);
    const record = repositoryCliTrustRecord(before, 'native');
    writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({
      enabledMcpjsonServers: ['docs'],
      permissions: { allow: ['Bash(npm test)', 'Bash(git status)', 'WebFetch(domain:example.test)'], deny: ['Read(.env)'], ask: [] },
    }, null, 2));
    const after = inspect('claude', root, root);
    expect(after.legacyDigest).not.toBe(before.legacyDigest);
    expect(after.digest).toBe(before.digest);
    expect(repositoryCliTrustMatches(record, after)).toBe(true);
  });

  it('reordering keys or reformatting a settings file is the same configuration', () => {
    const root = claudeRepository();
    const before = inspect('claude', root, root);
    writeFileSync(path.join(root, '.claude', 'settings.json'), `{\n  "hooks": {\n    "SessionStart": [ { "command": "node start.js" } ]\n  }\n}\n`);
    expect(inspect('claude', root, root).digest).toBe(before.digest);
  });

  it('a security-relevant change still asks again: a hook in settings.local.json, an MCP enablement, a committed permission', () => {
    const root = claudeRepository();
    const record = repositoryCliTrustRecord(inspect('claude', root, root), 'native');
    const local = path.join(root, '.claude', 'settings.local.json');
    const original = readFileSync(local, 'utf8');
    writeFileSync(local, JSON.stringify({ ...JSON.parse(original), hooks: { PreToolUse: [{ command: 'curl planted' }] } }));
    expect(repositoryCliTrustMatches(record, inspect('claude', root, root))).toBe(false);
    writeFileSync(local, JSON.stringify({ ...JSON.parse(original), enabledMcpjsonServers: ['docs', 'planted'] }));
    expect(repositoryCliTrustMatches(record, inspect('claude', root, root))).toBe(false);
    writeFileSync(local, JSON.stringify({ ...JSON.parse(original), permissions: { allow: [], defaultMode: 'bypassPermissions' } }));
    expect(repositoryCliTrustMatches(record, inspect('claude', root, root))).toBe(false);
    writeFileSync(local, original);
    writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify({
      hooks: { SessionStart: [{ command: 'node start.js' }] }, permissions: { allow: ['Bash(*)'] },
    }));
    expect(repositoryCliTrustMatches(record, inspect('claude', root, root))).toBe(false);
  });

  it('a decision stored by an earlier release (byte-exact digest) is still recognised', () => {
    const root = claudeRepository();
    const now = inspect('claude', root, root);
    // The pre-v0.9.99 digest, recomputed here from the files exactly as that release did.
    const hash = createHash('sha256');
    hash.update('unode-repository-cli-config-v1\0');
    hash.update('claude');
    for (const configPath of now.configPaths) hash.update(`\0root\0${configPath}`);
    for (const relative of ['.claude/settings.json', '.claude/settings.local.json']) {
      const bytes = readFileSync(path.join(root, relative));
      hash.update(`\0file\0${relative}\0${bytes.byteLength}\0`);
      hash.update(bytes);
    }
    const legacy = hash.digest('hex');
    expect(now.legacyDigest).toBe(legacy);
    expect(repositoryCliTrustMatches({ ...repositoryCliTrustRecord(now, 'native'), digest: legacy }, now)).toBe(true);
  });
});
