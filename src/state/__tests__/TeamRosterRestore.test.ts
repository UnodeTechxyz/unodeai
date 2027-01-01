import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { activeDocumentForSavedTeam, applySavedPermissions, enforceImportedTeamScope, narrowImportedTeamMember, seedPortableTeamMembers } from '../TeamRosterRestore';
import { AgentConfigBuilder, ROLE_TEMPLATES } from '../../roles/RoleConfig';
import { agentBuilderTools } from '../../roles/AgentBuilderTools';
import type { TeamFileDocument } from '../TeamFileSchema';
import type { AgentConfig } from '../../types';

const team = (): TeamFileDocument => ({ members: [new AgentConfigBuilder().fromTemplate('business-analyst').build()],
  workflows: [], mcpServers: [] });

describe('active document for a saved team', () => {
  it('removes the outgoing explicit policy when the saved source did not contain one', () => {
    const current = { ...team(), completionVerification: { mode: 'command' as const, command: 'npm run prior' } };
    const incoming = team(); const result = activeDocumentForSavedTeam(current, incoming);
    expect(result).not.toHaveProperty('completionVerification'); expect(current.completionVerification.command).toBe('npm run prior');
    expect(result.members).toEqual(incoming.members); expect(result.members).not.toBe(incoming.members);
  });

  it('copies only incoming members and raw check policy while retaining workspace-local configuration', () => {
    const current = { ...team(), smartCompactionProfiles: { software: { windowPercent: 40 } } } as TeamFileDocument;
    const incoming = { ...team(), completionVerification: { mode: 'disabled' as const } };
    const result = activeDocumentForSavedTeam(current, incoming);
    expect(result.completionVerification).toEqual({ mode: 'disabled' });
    expect(result.smartCompactionProfiles).toEqual(current.smartCompactionProfiles);
    expect(result.workflows).toEqual(current.workflows); expect(result.mcpServers).toEqual(current.mcpServers);
  });
});


describe('local edits of imported team members', () => {
  const scope = { workspaceRoot: process.cwd(), trusted: true };

  it('keeps an explicit Off decision through missing or equivalent source data', () => {
    const [source] = team().members;
    const [initial] = seedPortableTeamMembers([source], scope);
    const saved: AgentConfig = { ...initial, name: 'Local reviewer',
      importedTeamMember: { ...initial.importedTeamMember!, commandsReviewed: true } };
    const reordered = Object.fromEntries(Object.entries(source).reverse()) as AgentConfig;
    expect(narrowImportedTeamMember(saved, reordered, scope)).toBe(saved);
    expect(narrowImportedTeamMember(saved, undefined, scope)).toBe(saved);
    expect(seedPortableTeamMembers([source], scope)[0].importedTeamMember?.commandsReviewed).toBeUndefined();
  });

  it('keeps local settings and narrows only a matching member after a permission change', () => {
    const [source] = team().members;
    const [initial] = seedPortableTeamMembers([source], scope);
    const saved: AgentConfig = { ...initial, allowedTools: ['read', 'execute'], executePreference: 'allow',
      importedTeamMember: { ...initial.importedTeamMember!, commandsReviewed: true } };
    const renamed = { ...source, systemPrompt: 'Other instructions.' };
    expect(narrowImportedTeamMember(saved, renamed, scope)).toBe(saved);
    const restricted: AgentConfig = { ...source, executePreference: 'deny', disableNativeSubagents: true };
    const result = narrowImportedTeamMember(saved, restricted, scope);
    expect(result).toMatchObject({ allowedTools: ['read'], executePreference: 'deny', disableNativeSubagents: true,
      systemPrompt: saved.systemPrompt });
    expect(narrowImportedTeamMember(result, undefined, scope)).toBe(result);
    expect(narrowImportedTeamMember(source, restricted, scope)).toBe(source);
  });

  it('intersects folder reach and keeps an empty intersection restricted', () => {
    const [source] = team().members;
    const [initial] = seedPortableTeamMembers([{ ...source, folderAccess: [{ path: 'docs', permission: 'readwrite' }] }], scope);
    const tightened = narrowImportedTeamMember(initial, { ...source,
      folderAccess: [{ path: path.join('docs', 'wiki'), permission: 'read' }] }, scope);
    expect(tightened.folderAccess).toEqual([{ path: path.join(scope.workspaceRoot, 'docs', 'wiki'), permission: 'read' }]);
    const blocked = narrowImportedTeamMember(tightened, { ...source, folderAccess: [{ path: 'src', permission: 'read' }] }, scope);
    expect(blocked.folderAccess).toEqual([]);
    expect(blocked.importedTeamMember?.folderScopeUnavailable).toBe(true);
    expect(narrowImportedTeamMember(blocked, undefined, scope)).toBe(blocked);
  });

  it('enforces both declarations after trust arrives and a declared folder is created', async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(tmpdir(), 'unode-team-folders-'));
    try {
      const [source] = team().members;
      const restricted = { workspaceRoot, trusted: false };
      const [seeded] = seedPortableTeamMembers([{ ...source, folderAccess: [{ path: 'docs', permission: 'readwrite' }] }], restricted);
      const tightened = narrowImportedTeamMember(seeded, { ...source,
        folderAccess: [{ path: path.join('docs', 'review'), permission: 'readwrite' }] }, restricted);
      expect(tightened.importedTeamMember?.folderScopeUnavailable).toBe(true);
      const review = path.join(workspaceRoot, 'docs', 'review');
      await fs.mkdir(review, { recursive: true });
      const realReview = await fs.realpath(review);
      expect(enforceImportedTeamScope(tightened, restricted).folderAccess).toEqual([{ path: realReview, permission: 'readwrite' }]);
      expect(enforceImportedTeamScope(tightened, { ...restricted, trusted: true }).folderAccess)
        .toEqual([{ path: realReview, permission: 'readwrite' }]);
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('narrows a bound member seeded from an owned file when a foreign edit arrives', () => {
    const [source] = team().members;
    const [member] = seedPortableTeamMembers([source], scope, true);
    const narrowed = narrowImportedTeamMember(member, { ...source, executePreference: 'deny' }, scope);
    expect(narrowed.importedTeamMember?.commandsAvailable).toBeUndefined();
    expect(narrowed.importedTeamMember?.commandDeniedByFile).toBe(true);
  });
});

describe('saved permissions of a team file', () => {
  const trusted = { workspaceRoot: process.cwd(), trusted: true };
  const untrusted = { ...trusted, trusted: false };
  const routes = ['claude', 'codex', 'openai'] as const;
  const row = (key: string, route: string, tools?: string[], patch: Partial<AgentConfig> = {}): { member: AgentConfig; tools?: string[] } => {
    const built = new AgentConfigBuilder().fromTemplate(key).setId(`${key}-1`).setProviderById(route === 'openai' ? 'openai' : `${route}-cli`).build();
    // The project reader keeps read, search and message only and drops skills, the command preference and integrations.
    const { skills: _skills, executePreference: _preference, builtinToolDefaultsRevision: _revision, allowedTools: _tools, ...portable } = built;
    return { tools, member: { ...portable, ...(route === 'openai' ? {} : { backend: route }), ...(route === 'codex' ? { toolCeiling: 'bounded' as const, allowedTools: [] } : {}),
      ...(tools ? { allowedTools: tools.filter(tool => ['read', 'search', 'message'].includes(tool)) } : {}), ...patch } as AgentConfig };
  };
  const limits = (rows: ReturnType<typeof row>[]) => new Map(rows.flatMap(({ member, tools }) => tools ? [[member.id, tools] as const] : []));
  const seed = (rows: ReturnType<typeof row>[], scope = trusted) => seedPortableTeamMembers(rows.map(item => item.member), { ...scope, limits: limits(rows) });
  const all = ['read', 'search', 'message', 'write', 'execute'];

  it.each(routes)('starts a %s member with the permissions of its file, and the manager can delegate', route => {
    const rows = [row('pm', route, [...all, 'delegate']), row('senior-dev', route, all)];
    const [manager, developer] = applySavedPermissions(seed(rows), trusted);
    expect(manager.allowedTools).toEqual([...all, 'delegate']);
    expect(developer).toMatchObject({ allowedTools: all, executePreference: 'allow', importedTeamMember: { savedPermissionsApplied: true } });
    expect(developer.skills?.map(skill => skill.id)).toContain('code-generation');
    expect(developer.toolCeiling).toBe(route === 'codex' ? 'bounded' : undefined);
    expect(developer).not.toHaveProperty('autoApprove', true);
  });

  it.each(routes)('gives a %s member the normal permissions of its role where the file names no tools', route => {
    const [developer] = applySavedPermissions(seed([row('senior-dev', route)]), trusted);
    const normal = new AgentConfigBuilder().fromTemplate('senior-dev').build();
    expect([...developer.allowedTools!].sort()).toEqual([...normal.allowedTools!].sort());
    expect(developer.skills).toEqual(normal.skills);
  });

  it.each(routes)('loads the same saved %s permissions before and after trust', route => {
    const restricted = applySavedPermissions(seed([row('senior-dev', route, all)], untrusted), untrusted);
    expect(restricted[0]).toMatchObject({ allowedTools: all, executePreference: 'allow', importedTeamMember: { savedPermissionsApplied: true } });
    expect(applySavedPermissions(restricted, trusted)[0]).toBe(restricted[0]);
  });

  it.each(routes)('keeps what a %s file forbids', route => {
    const [denied, fewer] = applySavedPermissions(seed([
      row('senior-dev', route, all, { executePreference: 'deny', disableNativeSubagents: true, folderAccess: [{ path: 'docs', permission: 'read' }] }),
      row('devops', route, ['read', 'execute']),
    ]), trusted);
    expect(denied).toMatchObject({ allowedTools: ['read', 'search', 'message', 'write'], executePreference: 'deny', disableNativeSubagents: true,
      folderAccess: [{ path: path.join(trusted.workspaceRoot, 'docs'), permission: 'read' }] });
    expect(fewer.allowedTools).toEqual(['read', 'execute']);
  });

  it('never gives delegation to a member who is not the coordinator, or a tool its role refuses', () => {
    const [, developer, reviewer] = applySavedPermissions(seed([row('pm', 'claude', ['read', 'delegate']),
      row('senior-dev', 'claude', [...all, 'delegate']), row('reviewer', 'claude', [...all, 'unknown-tool'])]), trusted);
    expect(developer.allowedTools).toEqual(all);
    expect(reviewer.allowedTools).not.toContain('unknown-tool');
  });

  it('keeps what the person set before trust and applies the rest', () => {
    const [member] = seed([row('senior-dev', 'claude', all)], untrusted);
    const binding = member.importedTeamMember!;
    const [writeOff] = applySavedPermissions([{ ...member, importedTeamMember: { ...binding, reviewedTools: ['write'] } }], trusted);
    expect(writeOff.allowedTools).toEqual(['read', 'search', 'message', 'execute']);
    const [commandsOff] = applySavedPermissions([{ ...member, importedTeamMember: { ...binding, commandsReviewed: true } }], trusted);
    expect(commandsOff).toMatchObject({ allowedTools: ['read', 'search', 'message', 'write'], executePreference: 'deny' });
  });

  it('applies once: a permission switched off later and a wider file add nothing', () => {
    const narrow = row('senior-dev', 'claude', ['read', 'write']);
    const [applied] = applySavedPermissions(seed([narrow]), trusted);
    const wider = row('senior-dev', 'claude', all);
    const widened = narrowImportedTeamMember(applied, wider.member, { ...trusted, limits: limits([wider]) });
    expect(applySavedPermissions([widened], trusted)[0].allowedTools).toEqual(['read', 'write']);
    // The same change while the folder still waits for trust.
    const [waiting] = seed([narrow], untrusted);
    const later = narrowImportedTeamMember(waiting, wider.member, { ...untrusted, limits: limits([wider]) });
    expect(applySavedPermissions([later], trusted)[0].allowedTools).toEqual(['read', 'write']);
    const off = { ...applied, allowedTools: ['read'] };
    expect(applySavedPermissions([off], trusted)[0]).toBe(off);
    const tighter = row('senior-dev', 'claude', ['read']);
    expect(narrowImportedTeamMember(applied, tighter.member, { ...trusted, limits: limits([tighter]) }).allowedTools).toEqual(['read']);
  });

  describe('a team loaded by 1.0.10 with permissions off', () => {
    // The exact fields 1.0.10 stored: requestedTools instead of the marker.
    const loaded = (item: ReturnType<typeof row>, binding: Partial<NonNullable<AgentConfig['importedTeamMember']>> = {}, patch: Partial<AgentConfig> = {}): AgentConfig => {
      const [member] = seed([item]);
      const { savedPermissionsApplied: _marker, ...source } = member.importedTeamMember!;
      const requestedTools = item.tools?.filter(tool => ['write', 'delegate'].includes(tool));
      return structuredClone({ ...member, ...patch, importedTeamMember: { ...source, ...(requestedTools?.length ? { requestedTools } : {}), ...binding } });
    };
    const edited = { skills: [] };

    it.each(routes)('gives them back to a %s member once', route => {
      const before = loaded(row('senior-dev', route, all));
      expect(before).toMatchObject({ allowedTools: ['read', 'search', 'message'], executePreference: 'deny' });
      const [restored] = applySavedPermissions([before], trusted);
      expect(applySavedPermissions([before], untrusted)[0]).toEqual(restored);
      expect(restored).toMatchObject({ allowedTools: all, executePreference: 'allow', importedTeamMember: { savedPermissionsApplied: true } });
      // A start interrupted before the save reads the old data again and gets the same result.
      expect(applySavedPermissions([structuredClone(before)], trusted)[0]).toEqual(restored);
      const off = structuredClone({ ...restored, allowedTools: ['read'], executePreference: 'deny' as const });
      expect(applySavedPermissions([off], trusted)[0]).toBe(off);
    });

    it.each(routes)('uses the role for a %s member whose file names no tools', route => {
      const normal = new AgentConfigBuilder().fromTemplate('senior-dev').build();
      expect([...applySavedPermissions([loaded(row('senior-dev', route))], trusted)[0].allowedTools!].sort()).toEqual([...normal.allowedTools!].sort());
    });

    it.each(routes)('leaves what the person reviewed on a %s member as set', route => {
      const item = row('senior-dev', route, all);
      const [off] = applySavedPermissions([loaded(item, { commandsReviewed: true, reviewedTools: ['write'] }, edited)], trusted);
      expect(off).toMatchObject({ allowedTools: ['read', 'search', 'message'], executePreference: 'deny' });
      const [on] = applySavedPermissions([loaded(item, { commandsReviewed: true, reviewedTools: ['write'] },
        { ...edited, allowedTools: all, executePreference: 'template' })], trusted);
      expect(on).toMatchObject({ allowedTools: all, executePreference: 'template' });
    });

    it('gives back every saved permission after an ordinary save without a record of a switch', () => {
      const [member] = applySavedPermissions([loaded(row('senior-dev', 'claude', ['read', 'search', 'message', 'execute']), {}, { ...edited, allowedTools: ['read'] })], trusted);
      expect(member.allowedTools).toEqual(['read', 'search', 'message', 'execute']);
      expect(member.executePreference).toBe('allow');
    });

    it('gives Run commands back after an ordinary save of a role without a commands switch', () => {
      const { roleTemplateKey: _role, ...custom } = row('senior-dev', 'claude', all).member;
      const own = loaded({ tools: all, member: { ...custom, role: 'archivist' } });
      expect(own.importedTeamMember?.commandsAvailable).toBeUndefined();
      expect(applySavedPermissions([own], trusted)[0].allowedTools).toEqual(all);
      expect(applySavedPermissions([{ ...own, ...edited }], trusted)[0].allowedTools).toEqual(all);
    });

    it.each(routes)('with no record of who switched them off, Write files and Delegate tasks of a %s member come back once after an ordinary Agent Builder save', route => {
      const item = row('pm', route, ['read', 'search', 'write', 'delegate']);
      const [manager] = applySavedPermissions([loaded(item, {}, { ...edited, allowedTools: ['read'] })], trusted);
      expect(manager.allowedTools).toEqual(['read', 'search', 'write', 'delegate']);
      expect(manager.importedTeamMember?.savedPermissionsApplied).toBe(true);
      const off = { ...manager, allowedTools: ['read'] };
      expect(applySavedPermissions([off], trusted)[0]).toBe(off);
      const [reviewed] = applySavedPermissions([loaded(item, { reviewedTools: ['write', 'delegate'] }, edited)], trusted);
      expect(reviewed).toMatchObject({ allowedTools: ['read', 'search'], skills: [] });
    });

    it('gives a member saved without skills the skill that lets Agent Builder switch Write files off again', () => {
      const [developer] = applySavedPermissions([loaded(row('senior-dev', 'claude', all), {}, edited)], trusted);
      const off = agentBuilderTools({ roleKey: 'senior-dev', skills: [], current: developer, backend: 'claude' });
      expect(developer.allowedTools).toContain('write');
      expect(off.allowedTools).not.toContain('write');
      // Nothing is given back here, so nothing else of the member changes either.
      for (const key of Object.keys(ROLE_TEMPLATES)) {
        const reviewed = loaded(row(key, 'claude', all), { commandsReviewed: true, reviewedTools: ['write'] }, edited);
        expect(applySavedPermissions([reviewed], trusted)[0].skills, key).toEqual([]);
      }
      const kept = [new AgentConfigBuilder().fromTemplate('tech-writer').build().skills![0]];
      expect(applySavedPermissions([loaded(row('senior-dev', 'claude', all), {}, { skills: kept })], trusted)[0].skills).toEqual(kept);
    });
  });

  it('does not touch a member that came from no file', () => {
    const local = new AgentConfigBuilder().fromTemplate('senior-dev').build();
    expect(applySavedPermissions([local], trusted)[0]).toBe(local);
  });
});
