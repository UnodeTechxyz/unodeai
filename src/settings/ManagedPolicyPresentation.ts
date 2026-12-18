import { activeAdminPolicy, adminPolicyStatus, effectiveAdminAutonomy, effectiveAdminPermission, effectiveAdminWebAccess } from './AuthoritySettings';
import type { CommandApprovalMode } from '../backend/CommandPolicy';
import { normalizeWebAccessPolicy, type WebAccessPolicy } from '../backend/WebAccessPolicy';
import { AUTONOMY_MENU_LABEL, FILE_EDIT_APPROVAL, type AutonomyMode } from './AutonomyPolicy';

export const MANAGED_LABEL = 'Managed by your organization';
export const SAVED_CHOICE = 'Your saved choice is kept and returns when the policy is removed. Contact your administrator.';
export const WEB_DISCLOSURE = 'Providers and other connections can still receive data.';
export const UNVERIFIED_NOTICE = 'Couldn’t verify your organization’s settings. They weren’t applied. Contact your administrator.';
export const RETAINED_NOTICE = 'Couldn’t verify the update. Your previous organization settings still apply. Contact your administrator.';

export function managedPolicyNotice(): string | undefined {
  const state = adminPolicyStatus();
  return state?.kind === 'unverifiable' ? UNVERIFIED_NOTICE : state?.kind === 'retained' ? RETAINED_NOTICE : undefined;
}

export interface ManagedPolicyChoices {
  command: CommandApprovalMode;
  allowedCommands: readonly string[];
  memberCommands?: readonly string[];
  write: 'ask' | 'none';
  web: WebAccessPolicy;
  autonomy: AutonomyMode;
  memberAutonomy?: AutonomyMode;
  effectiveAutonomy?: AutonomyMode;
  effectiveWrite?: 'off' | 'ask' | 'none';
}

export interface ManagedPolicyPresentation {
  notice?: string;
  commandsOff?: boolean;
  commands?: string;
  commandDetails?: string;
  writes?: string;
  organizationRequiresWriteApproval?: boolean;
  web?: string;
  autonomy?: string;
}

/** Describe the intersection, not a replacement enum: ask and allowlist are independent predicates. */
export function managedPolicyPresentation(choices: ManagedPolicyChoices): ManagedPolicyPresentation {
  const state = adminPolicyStatus();
  if (!state || state.kind === 'not-read' || state.kind === 'unmanaged') return {};
  const p = activeAdminPolicy(state);
  if (!p) return { notice: managedPolicyNotice() };
  const mode = choices.command;
  const templates = (values: readonly string[]) => values.length ? values.join(', ') : '(none)';
  const effectiveCommand = p.commands && (mode === 'none' || p.commands.mode === 'none' ? 'Off'
    : mode + ' (saved/project templates: ' + templates(choices.allowedCommands) + ') intersected with organization ' + p.commands.mode
      + ' (organization templates: ' + templates(p.commands.allowedCommands) + ')'
      + (choices.memberCommands ? '; member templates: ' + templates(choices.memberCommands) : ''));
  const organizationRequiresWriteApproval = choices.effectiveWrite !== 'off' && (p.writes === 'ask' || p.autonomy === 'review');
  const write = choices.effectiveWrite === 'off' ? 'File editing is off.'
    : effectiveAdminPermission('writes', (choices.effectiveWrite ?? choices.write) === 'ask' ? 'ask' : 'allow') !== 'ask'
      ? 'UnodeAi file edits run automatically.'
      : organizationRequiresWriteApproval
        ? FILE_EDIT_APPROVAL + ' Your organization requires this approval.'
        : FILE_EDIT_APPROVAL;
  const web = effectiveAdminWebAccess(normalizeWebAccessPolicy(choices.web));
  const webText = web === 'off'
    ? p.publicWebAccess === web ? 'Your organization turned off public web searches and page fetches.' : 'Public web searches and page fetches are off.'
    : web === 'ask'
      ? p.publicWebAccess === web ? 'Your organization requires approval for public web access.' : 'Public web access requires approval.'
      : 'Public web access is allowed.';
  const autonomy = choices.effectiveAutonomy ?? effectiveAdminAutonomy(choices.autonomy, choices.memberAutonomy ?? choices.autonomy);
  const savedAutonomy = choices.memberAutonomy ?? choices.autonomy;
  return {
    notice: managedPolicyNotice(),
    ...(p.commands?.mode === 'none' ? { commandsOff: true } : {}),
    ...(p.commands ? {
      commands: p.commands.mode === 'none' ? 'Your organization turned commands off.'
        : mode === 'none' ? 'Commands are off. Your organization also limits which commands can run.'
          : 'Your organization limits which commands can run. See Commands in Settings.',
      commandDetails: effectiveCommand,
    } : {}),
    ...(p.writes || p.autonomy === 'review' ? { writes: write } : {}),
    ...(organizationRequiresWriteApproval ? { organizationRequiresWriteApproval: true } : {}),
    ...(p.publicWebAccess ? { web: webText + ' ' + WEB_DISCLOSURE } : {}),
    ...(p.autonomy ? { autonomy: p.autonomy === autonomy
      ? `Your organization sets Autonomy to ${AUTONOMY_MENU_LABEL[autonomy]}.` + (autonomy !== savedAutonomy ? ' Your choice is saved.' : '')
      : `Autonomy uses ${AUTONOMY_MENU_LABEL[autonomy]}.` } : {}),
  };
}

export function managedPolicyLines(view?: ManagedPolicyPresentation): string[] {
  return view ? [view.notice, view.commands, view.writes, view.web, view.autonomy].filter((line): line is string => !!line) : [];
}

/** UI choice only. Saved settings are never rewritten on a policy update. */
export function autonomyChoiceManagedRefusal(choice: AutonomyMode): string | undefined {
  if (!activeAdminPolicy()?.autonomy) return undefined;
  return effectiveAdminAutonomy(choice, choice) !== choice ? 'Your organization limits this choice. Contact your administrator.' : undefined;
}
