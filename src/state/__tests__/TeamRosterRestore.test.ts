import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { activeDocumentForSavedTeam, enforceImportedTeamScope, narrowImportedTeamMember, seedPortableTeamMembers } from '../TeamRosterRestore';
import { AgentConfigBuilder } from '../../roles/RoleConfig';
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
      expect(enforceImportedTeamScope(tightened, restricted).folderAccess).toEqual([{ path: realReview, permission: 'read' }]);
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
