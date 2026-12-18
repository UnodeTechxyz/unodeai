import { AUTHORITY_SETTING_KEYS, type AuthoritySettingKey } from './AuthoritySettingKeys';
import type { CommandApprovalMode } from '../backend/CommandPolicy';
import type { WebAccessPolicy } from '../backend/WebAccessPolicy';
import type { AutonomyMode } from './AutonomyPolicy';

export type PolicyDimension = 'commands' | 'writes' | 'publicWebAccess' | 'autonomy';

/** Exhaustive classification, not a settings reader or a change to stored user choices. */
const managedDimensions: Readonly<Partial<Record<AuthoritySettingKey, PolicyDimension>>> = Object.freeze({
  autonomy: 'autonomy', allowedCommands: 'commands', commandApproval: 'commands',
  writeApproval: 'writes', webAccess: 'publicWebAccess',
});

export const AUTHORITY_POLICY_DIMENSIONS = Object.freeze(Object.fromEntries(
  AUTHORITY_SETTING_KEYS.map(key => [key, managedDimensions[key] ?? null]),
)) as Readonly<Record<AuthoritySettingKey, PolicyDimension | null>>;

export type WriteApprovalMode = 'none' | 'ask';
export interface CommandRestriction {
  readonly mode: CommandApprovalMode;
  /** Independent admin templates, not project grants or an addition to the user's list. */
  readonly allowedCommands: readonly string[];
}

export interface AdminPolicy {
  readonly schemaVersion: 1;
  readonly revision: string;
  readonly commands?: CommandRestriction;
  readonly writes?: WriteApprovalMode;
  readonly publicWebAccess?: WebAccessPolicy;
  readonly autonomy?: AutonomyMode;
}

export type PolicyValidation = { readonly kind: 'valid'; readonly policy: AdminPolicy }
  | { readonly kind: 'invalid'; readonly reason: string };

/** Verification and publication belong to the adapter. An unverified initial policy carries a warning, not an enforced snapshot. */
export type AdminPolicyState =
  | { readonly kind: 'unmanaged'; readonly reason?: string }
  | { readonly kind: 'verified'; readonly policy: AdminPolicy; readonly contentIdentity: string }
  | { readonly kind: 'retained'; readonly policy: AdminPolicy; readonly contentIdentity: string; readonly reason: string }
  | { readonly kind: 'unverifiable'; readonly outcome: 'warn-only'; readonly reason: string };

export type VendorPolicyRepresentation =
  | { readonly kind: 'representable' }
  | { readonly kind: 'unrepresentable'; readonly outcome: 'run-with-warning'; readonly warning: string;
      readonly vendor: 'claude' | 'codex'; readonly dimension: PolicyDimension; readonly reason: string;
      readonly phase: 'launch' | 'running-session' };

/** Owner revised B1-Q1 (0.9.115): warn without applying an unverified policy. */
export function unverifiableAdminPolicy(reason: string): AdminPolicyState {
  return Object.freeze({
    kind: 'unverifiable', outcome: 'warn-only',
    reason: `Organization policy was found but could not be verified, so it is not applied: ${reason}`,
  });
}

/** Owner B1-Q2 B (0.9.115): the native CLI may run, without claiming native enforcement. */
export function unrepresentableVendorPolicy(
  vendor: 'claude' | 'codex', dimension: PolicyDimension,
  phase: 'launch' | 'running-session', reason: string,
): VendorPolicyRepresentation {
  return Object.freeze({
    kind: 'unrepresentable', outcome: 'run-with-warning', vendor, dimension, phase, reason,
    warning: `${vendor} CLI cannot enforce the organization restriction for ${dimension} (${phase}): ${reason}. Extension-mediated controls still apply.`,
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return values.some(v => v === value);
}

const COMMAND_MODES = ['none', 'ask', 'allowlist', 'all'] as const;
const WRITE_MODES = ['none', 'ask'] as const;
const WEB_MODES = ['off', 'ask', 'allow'] as const;
const AUTONOMY_MODES = ['workspace', 'review', 'full-access'] as const;

/** Validate a decoded JSON value atomically. No I/O, source verification, defaults from user settings, or partial policy. */
export function validateAdminPolicy(value: unknown): PolicyValidation {
  const invalid = (reason: string): PolicyValidation => ({ kind: 'invalid', reason });
  if (!record(value) || !onlyKeys(value, ['schemaVersion', 'revision', 'commands', 'writes', 'publicWebAccess', 'autonomy'])) {
    return invalid('Unknown policy fields or non-object policy');
  }
  if (value.schemaVersion !== 1 || typeof value.revision !== 'string' || !value.revision.trim()) {
    return invalid('Invalid schema version or revision');
  }
  let commands: CommandRestriction | undefined;
  if ('commands' in value) {
    const command = value.commands;
    if (!record(command) || !onlyKeys(command, ['mode', 'allowedCommands']) || !oneOf(command.mode, COMMAND_MODES)) {
      return invalid('Invalid command restriction');
    }
    const templates = 'allowedCommands' in command ? command.allowedCommands : [];
    if (!Array.isArray(templates) || !Array.from(templates).every(t => typeof t === 'string' && t.trim().length > 0)) {
      return invalid('Invalid command templates');
    }
    if (command.mode === 'allowlist' && !('allowedCommands' in command)) return invalid('Allowlist requires explicit templates');
    if ((command.mode === 'none' || command.mode === 'all') && templates.length) return invalid('Templates require ask or allowlist mode');
    commands = Object.freeze({ mode: command.mode, allowedCommands: Object.freeze([...templates] as string[]) });
  }
  const { writes, publicWebAccess, autonomy } = value;
  if (('writes' in value && !oneOf(writes, WRITE_MODES))
    || ('publicWebAccess' in value && !oneOf(publicWebAccess, WEB_MODES))
    || ('autonomy' in value && !oneOf(autonomy, AUTONOMY_MODES))) {
    return invalid('Invalid write, public web or autonomy restriction');
  }
  const policy: AdminPolicy = Object.freeze({
    schemaVersion: 1, revision: value.revision,
    ...(commands ? { commands } : {}),
    ...(oneOf(writes, WRITE_MODES) ? { writes } : {}),
    ...(oneOf(publicWebAccess, WEB_MODES) ? { publicWebAccess } : {}),
    ...(oneOf(autonomy, AUTONOMY_MODES) ? { autonomy } : {}),
  });
  return { kind: 'valid', policy };
}

/** Per-operation predicates, not a replacement for existing command inspection or approval tokens. */
export type PermissionDecision = 'deny' | 'ask' | 'allow';

/** Matching is supplied by the existing grammar-aware command inspector, separately for each layer. */
export function commandRestrictionDecision(mode: CommandApprovalMode, matchesAllowlist: boolean): PermissionDecision {
  switch (mode) {
    case 'none': return 'deny';
    case 'ask': return matchesAllowlist ? 'allow' : 'ask';
    case 'allowlist': return matchesAllowlist ? 'allow' : 'deny';
    case 'all': return 'allow';
  }
}

export function writeRestrictionDecision(mode: WriteApprovalMode): PermissionDecision {
  return mode === 'ask' ? 'ask' : 'allow';
}

export function publicWebRestrictionDecision(mode: WebAccessPolicy): PermissionDecision {
  return mode === 'off' ? 'deny' : mode;
}

export interface AutonomyRestriction {
  readonly reach: 'scoped' | 'full';
  readonly review: boolean;
}

/** Reach and review are independent predicates, not an enum ordering or a native sandbox claim. */
export function autonomyRestriction(mode: AutonomyMode): AutonomyRestriction {
  return { reach: mode === 'full-access' ? 'full' : 'scoped', review: mode === 'review' };
}

export function intersectAutonomy(left: AutonomyRestriction, right: AutonomyRestriction): AutonomyRestriction {
  return { reach: left.reach === 'scoped' || right.reach === 'scoped' ? 'scoped' : 'full', review: left.review || right.review };
}

/** Each decision is for the same operation. Missing admin/member/task restriction adds no grant.
 * The existing floor is required, including any capability, trust, scope or per-action review.
 * This result cannot itself authorize dispatch; existing confirmation and execution gates still apply.
 */
export interface PermissionLayers {
  readonly admin?: PermissionDecision;
  readonly user: PermissionDecision;
  readonly member?: PermissionDecision;
  readonly task?: PermissionDecision;
  readonly floor: PermissionDecision;
}

export function intersectPermissions(layers: PermissionLayers): PermissionDecision {
  const decisions = [layers.admin, layers.user, layers.member, layers.task, layers.floor];
  if (decisions.includes('deny')) return 'deny';
  if (decisions.includes('ask')) return 'ask';
  return 'allow';
}
