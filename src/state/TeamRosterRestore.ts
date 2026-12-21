import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../models/spend/SpendTypes';
import { ROLE_TEMPLATES } from '../roles/RoleConfig';
import { intersectTaskWorkspaceAccess, resolveEffectiveRoots } from '../backend/folderAccess';
import type { AgentConfig, FolderGrant } from '../types';
import { completionVerificationFields, type TeamFileDocument } from './TeamFileSchema';

export type ImportedReviewTool = 'execute' | 'write' | 'delegate';

export function importedTeamBlocksTool(binding: NonNullable<AgentConfig['importedTeamMember']>, tool: string): boolean {
  return (tool === 'execute' && binding.commandDeniedByFile === true)
    || (binding.toolLimit !== undefined && !binding.toolLimit.includes(tool));
}

export function importedPermissionsNeedingReview(member: AgentConfig, canDelegate: boolean): ImportedReviewTool[] {
  const source = member.importedTeamMember;
  if (!source) return [];
  const needs: ImportedReviewTool[] = [];
  if (source.commandsAvailable && !source.commandsReviewed && !member.allowedTools?.includes('execute')) needs.push('execute');
  needs.push(...(source.requestedTools ?? []).filter(tool => (tool !== 'delegate' || canDelegate)
    && !source.reviewedTools?.includes(tool) && !member.allowedTools?.includes(tool)));
  return needs;
}


function sourceDigest(member: AgentConfig, limits: readonly string[] | undefined): string {
  return createHash('sha256').update(canonicalJson({ limits, folders: member.folderAccess,
    commandDenied: member.executePreference === 'deny', subagentsOff: member.disableNativeSubagents === true })).digest('hex');
}

export interface PortableTeamScope {
  limits?: ReadonlyMap<string, readonly string[]>;
  workspaceRoot: string;
  trusted: boolean;
}

function resolveFolders(grants: readonly FolderGrant[] | undefined, scope: PortableTeamScope, workspaceOnly = false) {
  if (grants?.length === 0) return { readRoots: [], writeRoots: [], readFiles: [], writeFiles: [] };
  const root = scope.workspaceRoot;
  return resolveEffectiveRoots({ grants, fallbackPrimaryRoot: root, fallbackReadRoots: [], workspaceRoots: [root],
    isTrusted: scope.trusted && !workspaceOnly });
}

function intersectFolders(left: FolderGrant[] | undefined, right: FolderGrant[], scope: PortableTeamScope): FolderGrant[] {
  // Recheck project confinement even after trust. A declared path can be redirected after parsing the file.
  const overlap = intersectTaskWorkspaceAccess(resolveFolders(left, scope), resolveFolders(right, scope, true), scope.trusted, scope.workspaceRoot);
  if (!overlap) return [];
  const writable = new Set([...overlap.writeRoots, ...(overlap.writeFiles ?? []).map(file => file.realPath)]);
  return [...new Set([...overlap.readRoots, ...(overlap.readFiles ?? []).map(file => file.realPath), ...writable])]
    .map(path => ({ path, permission: writable.has(path) ? 'readwrite' : 'read' }));
}

/** The host keeps the editor's folder choice apart from the enforced, portable ceiling. */
export function enforceImportedTeamScope(config: AgentConfig, scope: PortableTeamScope): AgentConfig {
  const binding = config.importedTeamMember;
  if (!binding) return config;
  const folders = binding.folderLimit === undefined ? config.folderAccess
    : (binding.additionalFolderLimits ?? []).reduce(
      (current, next) => intersectFolders(current, next, scope),
      intersectFolders(binding.localFolderAccess, binding.folderLimit, scope),
    );
  const limit = binding.toolLimit;
  const tools = limit ? (config.allowedTools ?? []).filter(tool => limit.includes(tool)) : config.allowedTools;
  const commandOff = importedTeamBlocksTool(binding, 'execute');
  return {
    ...config,
    folderAccess: folders,
    allowedTools: commandOff ? tools?.filter(tool => tool !== 'execute') : tools,
    ...(limit && (config.backend === 'codex' || config.provider.providerId === 'codex') ? { toolCeiling: 'bounded' as const } : {}),
    ...(commandOff ? { executePreference: 'deny' as const } : {}),
    ...(binding.subagentsDeniedByFile ? { disableNativeSubagents: true } : {}),
    importedTeamMember: { ...binding, folderScopeUnavailable: binding.folderLimit !== undefined && folders?.length === 0 ? true : undefined },
  };
}

/** Seed only an uninitialised workspace. The file supplies a roster and ceilings, never a local grant. */
export function seedPortableTeamMembers(portable: readonly AgentConfig[], scope: PortableTeamScope, locallyAuthored = false): AgentConfig[] {
  return portable.map(member => {
    const toolLimit = scope.limits?.get(member.id);
    const requestedTools = toolLimit && (['write', 'delegate'] as const).filter(tool => toolLimit.includes(tool));
    const builtin = !!member.roleTemplateKey && Object.hasOwn(ROLE_TEMPLATES, member.roleTemplateKey);
    const commandsAvailable = builtin && member.executePreference !== 'deny' && (!toolLimit || toolLimit.includes('execute'));
    return enforceImportedTeamScope({ ...member,
      importedTeamMember: { source: sourceDigest(member, toolLimit), generation: randomUUID(), ...(locallyAuthored ? { locallyAuthored: true } : {}),
        ...(toolLimit ? { toolLimit: [...toolLimit] } : {}), ...(member.folderAccess ? { folderLimit: structuredClone(member.folderAccess) } : {}),
        ...(member.executePreference === 'deny' ? { commandDeniedByFile: true } : {}),
        ...(member.disableNativeSubagents === true ? { subagentsDeniedByFile: true } : {}),
        ...(commandsAvailable ? { commandsAvailable: true } : {}), ...(requestedTools?.length ? { requestedTools } : {}) },
      allowedTools: (member.allowedTools ?? []).filter(tool => tool !== 'execute'),
      ...(builtin || member.executePreference === 'deny' ? { executePreference: 'deny' as const } : {}),
    }, scope);
  });
}

/** A file edit can change a bound ceiling. It does not replace a member or clear an earlier restriction. */
export function narrowImportedTeamMember(current: AgentConfig, portable: AgentConfig | undefined, scope: PortableTeamScope): AgentConfig {
  const binding = current.importedTeamMember;
  if (!binding || !portable) return current;
  const incomingTools = scope.limits?.get(portable.id);
  const source = sourceDigest(portable, incomingTools);
  if (source === binding.source) return current;
  const toolLimit = incomingTools && binding.toolLimit ? binding.toolLimit.filter(tool => incomingTools.includes(tool)) : incomingTools ?? binding.toolLimit;
  const incomingFolders = portable.folderAccess;
  const folderLimit = binding.folderLimit ?? (incomingFolders && structuredClone(incomingFolders));
  const previousLimits = binding.additionalFolderLimits ?? [];
  const hasNewFolderLimit = incomingFolders !== undefined && binding.folderLimit !== undefined
    && ![binding.folderLimit, ...previousLimits].some(limit => isDeepStrictEqual(limit, incomingFolders));
  const additionalFolderLimits = hasNewFolderLimit
    ? [...previousLimits, structuredClone(incomingFolders)] : binding.additionalFolderLimits;
  const commandDeniedByFile = binding.commandDeniedByFile || portable.executePreference === 'deny' ? true : undefined;
  const requestedTools = toolLimit && (['write', 'delegate'] as const).filter(tool => toolLimit.includes(tool));
  return enforceImportedTeamScope({ ...current,
    ...(portable.disableNativeSubagents === true ? { disableNativeSubagents: true } : {}),
    importedTeamMember: { ...binding, source, toolLimit: toolLimit && [...toolLimit], folderLimit, additionalFolderLimits, commandDeniedByFile,
      ...(portable.disableNativeSubagents === true ? { subagentsDeniedByFile: true } : {}),
      ...(commandDeniedByFile || toolLimit && !toolLimit.includes('execute') ? { commandsAvailable: undefined } : {}),
      requestedTools: requestedTools ?? binding.requestedTools },
  }, scope);
}

/** A saved library carries a roster and raw check policy, not workspace-wide workflows or MCP grants.
 * Absence in the incoming source must remove the outgoing explicit policy, not inherit it. */
export function activeDocumentForSavedTeam(current: TeamFileDocument | undefined, incoming: TeamFileDocument): TeamFileDocument {
  const { completionVerification: _outgoingPolicy, validationWarnings: _warnings, ...workspace } =
    current ?? { version: '1.0', members: [], workflows: [], mcpServers: [] };
  return { ...workspace, members: structuredClone(incoming.members), ...completionVerificationFields(incoming) };
}
