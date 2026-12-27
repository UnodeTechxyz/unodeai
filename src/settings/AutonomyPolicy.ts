import { activeAdminPolicy, effectiveAdminAutonomy, effectiveAdminPermission } from './AuthoritySettings';
import type { AgentConfig, CodexActPermissionProfile } from '../types';
import type { CommandApprovalMode } from '../backend/CommandPolicy';
import { codexReadCapable, codexWriteCapable } from '../backend/CodexPermissionProfile';

export type AutonomyMode = 'workspace' | 'review' | 'full-access';
export type AutonomyChoice = AutonomyMode | 'inherit';
export const AUTONOMY_DEFAULT_CONSENT_KEY = 'unode.autonomy.fullAccessDefault.v1';
export const FULL_ACCESS_ACTION = 'Enable full access';
export const FILE_EDIT_APPROVAL = 'UnodeAi asks before file edits it manages.';

export function isAutonomyMode(value: unknown): value is AutonomyMode {
  return value === 'workspace' || value === 'review' || value === 'full-access';
}

/** v0.9.100 (the Owner): the input-box menu's three positions, in order, with the names native Codex uses. */
export const AUTONOMY_MENU_MODES: readonly AutonomyMode[] = ['workspace', 'review', 'full-access'];
export const AUTONOMY_MENU_LABEL: Readonly<Record<AutonomyMode, string>> = {
  workspace: 'Approve for me',
  review: 'Ask for approval',
  'full-access': 'Full access',
};

const HOST_AUTONOMY_DESCRIPTIONS: Readonly<Record<AutonomyMode, string>> = {
  workspace: 'Routine edits and commands can run without asking. Commands can reach outside the project.',
  review: 'Asks before file edits and commands you haven’t already allowed.',
  'full-access': 'Agents can read and edit any file your account can.',
};

const CODEX_AUTONOMY_DESCRIPTIONS: Readonly<Record<AutonomyMode, string>> = {
  workspace: 'Codex works in its sandbox without asking. To go outside it, it asks you.',
  review: 'Codex asks before going outside its sandbox. Approve for me can retry commands inside it first.',
  'full-access': 'Codex can read and edit any file your account can and use the network.\nNative Codex runs without a sandbox, approval prompts or UnodeAi saved file versions.',
};

export function autonomyMenuDescription(mode: AutonomyMode, backend: string, updatedAsk = false): string {
  if (mode === 'review' && updatedAsk) return backend === 'codex'
    ? 'Codex tries commands inside its sandbox first. You decide when it needs approval.'
    : 'Project edits, tests and verified deletes can run. You decide when more access or approval is needed.';
  return (backend === 'codex' ? CODEX_AUTONOMY_DESCRIPTIONS : HOST_AUTONOMY_DESCRIPTIONS)[mode];
}

// Menu order and wording are fixed. The Security panel gives the effective settings.
export const AUTONOMY_MENU_LIMITS = {
  'Plan is read only': { name: 'Plan mode', detail: 'Plan mode is read-only.' },
  'Workspace Trust is read only': { name: 'untrusted workspace', detail: 'This workspace is untrusted, so it’s read-only.' },
  organization: { name: 'your organization', detail: 'Your organization limits what this agent can do.' },
  'Commands Off': { name: 'commands off', detail: 'UnodeAi commands are off.' },
  'file-write tool Off': { name: 'file editing off', detail: 'File editing is off for this agent.' },
  'host read tool Off': { name: 'file reading off', detail: 'UnodeAi file reading is off for this agent.' },
  'independent write review': { name: 'file edit approval', detail: FILE_EDIT_APPROVAL },
  'independent command review or narrowing': { name: 'command approval', detail: 'UnodeAi commands follow approval and allowlist settings.' },
  'Folder Access stays within the granted scope': { name: 'Folder Access', detail: plainAutonomyLimit('Folder Access stays within the granted scope') },
  'the current task narrows file access': { name: 'this task', detail: 'This task limits file access.' },
  'separate saved native Codex choice': { name: 'Codex’s saved setting', detail: 'Codex keeps its own saved approval setting.' },
  'running request': { name: 'the running request', detail: 'Codex uses its earlier settings for this request.' },
} as const;

/** The menu position a native Codex profile is shown as. Its names are the menu's names. */
export function autonomyModeForCodexProfile(profile: CodexActPermissionProfile): AutonomyMode {
  return profile === 'full-access' ? 'full-access' : profile === 'ask-for-approval' ? 'review' : 'workspace';
}

/** One independent restriction, in the words the menu shows. An unknown entry is shown as it is. */
export function plainAutonomyLimit(limit: string, codex = false): string {
  switch (limit) {
    case 'Plan is read only': return 'Plan mode is read-only.';
    case 'Workspace Trust is read only': return 'This workspace is untrusted, so it’s read-only.';
    case 'Folder Access stays within the granted scope': return codex ? 'Folder Access limits where Codex can write.' : 'Folder Access limits this agent to the folders you granted.';
    case 'the current task narrows file access': return 'This task limits file access.';
    case 'Commands Off': return codex ? 'UnodeAi commands are off.' : 'Commands are off.';
    case 'independent command review or narrowing': return 'Commands follow the approvals and limits in Settings.';
    case 'independent write review': return FILE_EDIT_APPROVAL;
    case 'file-write tool Off': return 'File editing is off.';
    case 'host read tool Off': return codex ? 'UnodeAi’s file reading is off.' : 'File reading is off.';
    case 'separate saved native Codex choice': return 'Codex keeps its own saved approval setting.';
    default: return limit;
  }
}

export interface AutonomyPolicyInput {
  config: AgentConfig;
  backend: string;
  defaultMode: AutonomyMode;
  trusted: boolean;
  mode?: 'plan' | 'act';
  taskScoped?: boolean;
  commandMode: CommandApprovalMode;
  writeApproval: 'none' | 'ask';
  updatedAsk?: boolean;
}

/** A projection of existing policy owners, not a second source of permission. */
export function resolveAutonomyPolicy(input: AutonomyPolicyInput) {
  const { config } = input;
  const choice: AutonomyChoice = isAutonomyMode(config.autonomyMode) ? config.autonomyMode : 'inherit';
  const savedRequested = choice === 'inherit' ? input.defaultMode : choice;
  const requested = effectiveAdminAutonomy(input.defaultMode, savedRequested);
  const restricted = !!config.folderAccess?.length || config.importedTeamMember?.folderLimit !== undefined;
  const fullFileAccess = requested === 'full-access' && input.trusted && !restricted;
  // v0.9.101 (the Owner, 2026-11-05): review comes only from what a person chose. Claude's legacy `autoApprove` is
  // false on every role Create team makes and no screen sets it, so it is no one's choice and adds no review; it
  // still selects Claude's launch mode, behind the always-on PreToolUse gate.
  const updatedAsk = input.updatedAsk === true && activeAdminPolicy()?.autonomy !== 'review';
  const writeReview = effectiveAdminPermission('writes', input.writeApproval === 'ask' || requested === 'review' && !updatedAsk ? 'ask' : 'allow') === 'ask';
  const commandReview = requested === 'review';
  const ordinaryProjectCommands = commandReview && updatedAsk && input.commandMode === 'all'
    && !config.commandNarrowing && effectiveAdminPermission('commands', 'allow') === 'allow';
  const legacy = config.codexPermissionProfile;
  // Old approve-for-me has ambiguous provenance. Only a deliberate new choice/default changes it.
  // Existing explicit native Ask/Full stay separate unless this agent's Autonomy was deliberately edited.
  const savedCodexProfile: CodexActPermissionProfile = choice === 'inherit' && (legacy === 'ask-for-approval' || legacy === 'full-access')
    ? legacy : savedRequested === 'full-access' ? 'full-access' : savedRequested === 'review' ? 'ask-for-approval' : 'approve-for-me';
  // Preserve a separate legacy native choice, but never let it widen the managed projection.
  const nativeMode = effectiveAdminAutonomy(requested, autonomyModeForCodexProfile(savedCodexProfile));
  const codexProfile: CodexActPermissionProfile = nativeMode === 'full-access' ? 'full-access'
    : nativeMode === 'review' ? 'ask-for-approval' : 'approve-for-me';
  const codexWriteReview = writeReview || codexProfile === 'full-access' || (codexProfile === 'ask-for-approval' && !updatedAsk);
  const organizationLimitsCodex = codexProfile !== savedCodexProfile;
  const limits: string[] = [];
  if (input.mode === 'plan') limits.push('Plan is read only');
  if (!input.trusted) limits.push('Workspace Trust is read only');
  if (restricted) limits.push('Folder Access stays within the granted scope');
  if (input.taskScoped) limits.push('the current task narrows file access');
  const hostExecuteOff = input.backend !== 'codex' && Array.isArray(config.allowedTools) && !config.allowedTools.includes('execute');
  if (hostExecuteOff || config.executePreference === 'deny' || input.commandMode === 'none' || config.commandNarrowing?.approvalMode === 'none') limits.push('Commands Off');
  else if (input.commandMode === 'ask' && (requested !== 'review' || updatedAsk) || input.commandMode === 'allowlist' || config.commandNarrowing) limits.push('independent command review or narrowing');
  if (input.writeApproval === 'ask' && (requested !== 'review' || updatedAsk)) limits.push('independent write review');
  if (input.backend === 'codex' ? !codexWriteCapable(config.allowedTools, config.toolCeiling)
    : Array.isArray(config.allowedTools) && !config.allowedTools.includes('write')) limits.push('file-write tool Off');
  if (input.backend === 'codex' ? !codexReadCapable(config.allowedTools, config.toolCeiling)
    : Array.isArray(config.allowedTools) && !config.allowedTools.includes('read')) limits.push('host read tool Off');
  const expectedNative = requested === 'full-access' ? 'full-access' : requested === 'review' ? 'ask-for-approval' : 'approve-for-me';
  if (input.backend === 'codex' && codexProfile !== expectedNative) limits.push('separate saved native Codex choice');
  const title = requested === 'full-access' ? 'Full access' : requested === 'review' ? 'Review' : 'Workspace';
  const label = limits.length ? `Custom · ${title} requested` : title;
  const routeDetail = input.backend === 'codex'
    ? 'Native Codex uses its own sandbox and reviewer. Ask concerns escalation, not every ordinary edit. Native Full access bypasses UnodeAi command, deletion, outward and checkpoint checks; native reads are not confined by host read roots.'
    : 'Host and Claude commands follow command policy but have no OS filesystem sandbox; their effects can reach outside the working folder.';
  const scope = `${fullFileAccess && !input.taskScoped ? 'Host file tools can reach files your OS account permits' : 'Host file tools use workspace, granted and task scope'}; `
    + `${input.mode === 'plan' || !input.trusted ? 'changes are disabled' : writeReview ? 'mediated writes use review' : 'ordinary mediated writes run automatically'}. `;
  const detail = scope + (limits.length ? `${limits.join('; ')}. ` : '') + routeDetail;
  return { choice, requested, label, detail,
    description: autonomyMenuDescription(requested, input.backend, updatedAsk),
    fullFileAccess, writeReview, commandReview, ordinaryProjectCommands, updatedAsk, codexProfile, codexWriteReview, organizationLimitsCodex, limits };
}

export interface AutonomyState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** The persisted default enable decision, written only from a contemporaneous person's choice. */
export class AutonomyDefaultConsent {
  private generation = 0;
  private commitTail: Promise<unknown> = Promise.resolve();
  private liveConsent: boolean | undefined;
  constructor(private readonly state: AutonomyState) {}
  get revision(): number { return this.generation; }
  invalidate(): void { this.generation++; this.liveConsent = false; }
  effective(configured: unknown): AutonomyMode {
    if (!isAutonomyMode(configured)) return 'workspace';
    return configured === 'full-access' && (this.liveConsent === false || this.state.get(AUTONOMY_DEFAULT_CONSENT_KEY) !== true) ? 'workspace' : configured;
  }
  async choose(mode: AutonomyMode, ports: {
    trusted(): boolean;
    confirm(): Promise<unknown>;
    write(mode: AutonomyMode): PromiseLike<void>;
  }): Promise<boolean> {
    const generation = ++this.generation;
    this.liveConsent = false;
    if (mode === 'full-access') {
      if (!ports.trusted()) return false;
      const answer = await ports.confirm();
      if (answer !== FULL_ACCESS_ACTION || generation !== this.generation || !ports.trusted()) return false;
    }
    const commit = this.commitTail.catch(() => undefined).then(async () => {
      if (generation !== this.generation || mode === 'full-access' && !ports.trusted()) return false;
      await this.state.update(AUTONOMY_DEFAULT_CONSENT_KEY, false);
      if (generation !== this.generation || mode === 'full-access' && !ports.trusted()) return false;
      try { await ports.write(mode); }
      catch (error) { await this.state.update(AUTONOMY_DEFAULT_CONSENT_KEY, false); throw error; }
      if (generation !== this.generation || mode === 'full-access' && !ports.trusted()) return false;
      if (mode === 'full-access') {
        await this.state.update(AUTONOMY_DEFAULT_CONSENT_KEY, true);
        if (generation !== this.generation || !ports.trusted()) {
          await this.state.update(AUTONOMY_DEFAULT_CONSENT_KEY, false);
          return false;
        }
      }
      this.liveConsent = mode === 'full-access';
      return true;
    });
    this.commitTail = commit;
    return commit;
  }
}
