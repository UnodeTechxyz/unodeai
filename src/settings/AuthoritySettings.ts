import { autonomyRestriction, intersectAutonomy, intersectPermissions, commandRestrictionDecision, publicWebRestrictionDecision, writeRestrictionDecision, unrepresentableVendorPolicy, type AdminPolicyState, type PermissionDecision, type PolicyDimension } from './AdminPolicy';
import type { AdminPolicyLoader } from './AdminPolicyLoader';
import type { AutonomyMode } from './AutonomyPolicy';
import type { WebAccessPolicy } from '../backend/WebAccessPolicy';
import { isDeepStrictEqual } from 'node:util';
import { parseMediaModel, restoreTranscriptionModel, transcriptionModelBinding, type MediaModel } from '../models/MediaModelSelection';

/*---------------------------------------------------------------------------------------------
 *  UnodeAi - authority-bearing VS Code settings
 *
 *  Cursor currently treats every opened folder as trusted, so VS Code's restrictedConfigurations
 *  filter is not an authority boundary there. These settings may choose executable code, filesystem
 *  reach, approval posture, or an egress destination. Their effective value therefore comes only
 *  from the user/global layer (then the manifest default), never from repository settings.
 *--------------------------------------------------------------------------------------------*/

export { AUTHORITY_SETTING_KEYS, type AuthoritySettingKey } from './AuthoritySettingKeys';
import { AUTHORITY_SETTING_KEYS, type AuthoritySettingKey } from './AuthoritySettingKeys';
/** The caller supplies host-owned project state, which repository settings cannot override. */
export function codexReviewEnabled(value: unknown): boolean {
  return value === undefined || value === true;
}
const AUTHORITY_SETTINGS = new Set<string>(AUTHORITY_SETTING_KEYS);

/** Command review choices come from host-owned project or global state. */
export function commandReviewerChoice(project: unknown, global: unknown): 'automatic' | 'off' | MediaModel {
  for (const raw of [project, global]) {
    if (!raw || typeof raw !== 'object') continue;
    const { enabled, model } = raw as { enabled?: unknown; model?: unknown };
    if (!codexReviewEnabled(enabled)) return 'off';
    const chosen = parseMediaModel(model);
    if (chosen) return chosen;
    if (enabled === true) return 'automatic';
  }
  return 'automatic';
}

export interface InspectedSetting<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
  globalLanguageValue?: T;
  workspaceLanguageValue?: T;
  workspaceFolderLanguageValue?: T;
}

export interface InspectableConfiguration {
  get<T>(key: string, fallback: T): T;
  inspect<T>(key: string): InspectedSetting<T> | undefined;
}

export function isAuthoritySettingKey(key: string): key is AuthoritySettingKey {
  return AUTHORITY_SETTINGS.has(key);
}

/** Resolve an authority-bearing setting without consulting workspace or workspace-folder values. */
export function readUserAuthoritySetting<T>(
  configuration: InspectableConfiguration,
  key: AuthoritySettingKey,
  fallback: T,
): T {
  const inspected = configuration.inspect<T>(key);
  if (inspected?.globalValue !== undefined) return inspected.globalValue;
  if (inspected?.defaultValue !== undefined) return inspected.defaultValue;
  return fallback;
}

/** Raw inspection for migrations and provenance only; never a merged authority value. */
export function inspectSettingSlot<T>(configuration: Pick<InspectableConfiguration, 'inspect'>, key: string): InspectedSetting<T> | undefined {
  return configuration.inspect?.<T>(key);
}

/** Explicit global slot only, for legacy migration and provenance. */
export function readExplicitUserAuthoritySetting<T>(configuration: Pick<InspectableConfiguration, 'inspect'>, key: AuthoritySettingKey): T | undefined {
  return configuration.inspect<T>(key)?.globalValue;
}

/** Normal settings retain normal VS Code precedence; authority settings are user/global only. */
export function readUnodeSetting<T>(configuration: InspectableConfiguration, key: string, fallback: T): T {
  return isAuthoritySettingKey(key)
    ? readUserAuthoritySetting(configuration, key, fallback)
    : configuration.get<T>(key, fallback);
}

/**
 * Source query, not a value comparison: true when the person set this setting in User Settings, even to a value equal
 * to the default. A default-only value is not explicit, and neither is a workspace or workspace-folder value, because
 * those layers never take effect for an authority-bearing setting. Display only; execution reads the live policy.
 */
export function isUserExplicitAuthoritySetting(
  configuration: Pick<InspectableConfiguration, 'inspect'>,
  key: AuthoritySettingKey,
): boolean {
  return configuration.inspect<unknown>(key)?.globalValue !== undefined;
}

export interface AuthoritySlot {
  present: boolean;
  value: unknown;
  defaultValue: unknown;
}

export function readAuthorityDefaultSnapshot(configuration: InspectableConfiguration, keys: readonly AuthoritySettingKey[]): Partial<Record<AuthoritySettingKey, AuthoritySlot>> {
  return Object.fromEntries(keys.map(key => {
    const setting = configuration.inspect<unknown>(key);
    return [key, { present: setting?.globalValue !== undefined, value: structuredClone(setting?.globalValue), defaultValue: structuredClone(setting?.defaultValue) }];
  }));
}

/** The host supplies only the user/global update adapter. */
export function createUserAuthorityWriter(updateGlobal: (key: AuthoritySettingKey, value: unknown) => PromiseLike<void>) {
  return (key: AuthoritySettingKey, value: unknown): Promise<void> => Promise.resolve(updateGlobal(key, value));
}

export type DefaultWriteGuard = (staged?: readonly AuthoritySettingKey[]) => boolean;
export class DefaultWriteError extends Error {}

/** Called inside the existing selection queue. Compare raw slots, including an absent prior global. */
export async function writeGuardedDefaults(
  configuration: () => InspectableConfiguration,
  update: (key: AuthoritySettingKey, value: unknown) => PromiseLike<void>,
  entries: readonly (readonly [AuthoritySettingKey, unknown])[],
  guard: DefaultWriteGuard,
): Promise<void> {
  const keys = entries.map(([key]) => key);
  const before = readAuthorityDefaultSnapshot(configuration(), keys);
  const expected = { ...before };
  const staged: AuthoritySettingKey[] = [];
  const matches = () => isDeepStrictEqual(expected, readAuthorityDefaultSnapshot(configuration(), keys));
  try {
    for (const [key, value] of entries) {
      if (!guard(staged) || !matches()) throw new DefaultWriteError('changed; kept current choice');
      await update(key, value);
      staged.push(key);
      expected[key] = { ...expected[key]!, present: value !== undefined, value };
    }
    if (!guard(staged) || !matches()) throw new DefaultWriteError('changed; check Settings');
  } catch (error) {
    // Do not undo any intervening user edit. Restore absence, not the effective manifest value.
    if (staged.length) {
      if (!guard(staged) || !matches()) throw new DefaultWriteError('partially applied or changed; check Settings');
      try {
        for (const key of staged.reverse()) {
          if (!matches()) throw new DefaultWriteError('partially applied or changed; check Settings');
          await update(key, before[key]?.value);
          expected[key] = before[key];
        }
      } catch {
        throw new DefaultWriteError('partially applied; check Settings');
      }
    }
    throw error;
  }
}

/** The image-generation connection chosen in User Settings; empty, blank or absent means None (image generation Off). */
export function readImageGenerationConnection(configuration: InspectableConfiguration): string | undefined {
  const value = readUserAuthoritySetting<unknown>(configuration, 'imageGenerationConnection', '');
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function readImageGenerationModel(configuration: InspectableConfiguration): string | undefined {
  const value = readUserAuthoritySetting<unknown>(configuration, 'imageGenerationModel', 'gpt-image-2.6-flare');
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export type VoiceDictation = 'unset' | 'unode-realtime' | 'os-dictation' | 'off';

export function readVoiceDictation(configuration: InspectableConfiguration): VoiceDictation {
  const value = readUserAuthoritySetting<unknown>(configuration, 'voiceDictation', 'unset');
  return value === 'unode-realtime' || value === 'os-dictation' || value === 'off' ? value : 'unset';
}

export function readTranscriptionDefault(configuration: InspectableConfiguration): MediaModel | undefined {
  const model = parseMediaModel(readUserAuthoritySetting<unknown>(configuration, 'transcriptionDefault', null));
  return model && restoreTranscriptionModel(model, readUserAuthoritySetting<unknown>(configuration, 'transcriptionDefaultChatAudio', null));
}

/** Keep the legacy setting readable while staging chat audio for the same binding. */
export function createTranscriptionDefaultWriter(
  configuration: () => InspectableConfiguration,
  updateUserSetting: (key: AuthoritySettingKey, value: unknown) => PromiseLike<void>,
): (model: MediaModel | undefined, guard?: DefaultWriteGuard) => Promise<void> {
  const key = 'transcriptionDefault';
  const chatAudioKey = 'transcriptionDefaultChatAudio';
  let pending = Promise.resolve();
  return (model, guard) => {
    // VS Code inspect() drops a null User value. Keep explicit None in the binding and remove unused metadata.
    const binding = model ? transcriptionModelBinding(model) : '';
    const chatAudio = model?.method === 'chat-audio' ? binding : undefined;
    const save = pending.then(async () => {
      if (guard) {
        if (model && !parseMediaModel(model)) throw new DefaultWriteError('unavailable');
        return writeGuardedDefaults(configuration, updateUserSetting, [[chatAudioKey, chatAudio], [key, binding]], guard);
      }
      const settings = configuration();
      const previousBinding = readExplicitUserAuthoritySetting<unknown>(settings, key);
      const previousChatAudio = readExplicitUserAuthoritySetting<unknown>(settings, chatAudioKey);
      const changed = !isDeepStrictEqual(previousChatAudio, chatAudio);
      if (changed) await updateUserSetting(chatAudioKey, chatAudio);
      try {
        if (!isDeepStrictEqual(previousBinding, binding)) await updateUserSetting(key, binding);
      } catch (error) {
        const current = configuration();
        if (changed && isDeepStrictEqual(readExplicitUserAuthoritySetting<unknown>(current, key), previousBinding)
          && isDeepStrictEqual(readExplicitUserAuthoritySetting<unknown>(current, chatAudioKey), chatAudio)) {
          await Promise.resolve(updateUserSetting(chatAudioKey, previousChatAudio)).catch(() => undefined);
        }
        throw error;
      }
    });
    pending = save.catch(() => undefined);
    return save;
  };
}

/**
 * v0.9.110: the reply suggestion model chosen in User Settings. Empty, null, absent or any malformed value is Off: no
 * suggestion, and nothing is sent. The value names a connection and an exact model, never a URL, key or parameter.
 */
export function readReplySuggestionModel(configuration: InspectableConfiguration): MediaModel | undefined {
  const model = parseMediaModel(readUserAuthoritySetting<unknown>(configuration, 'replySuggestions.model', null));
  return model?.method === undefined ? model : undefined;
}

/** Repository values that are present but deliberately ignored for authority-bearing settings. */
export function ignoredWorkspaceAuthorityKeys(configuration: InspectableConfiguration): AuthoritySettingKey[] {
  return AUTHORITY_SETTING_KEYS.filter((key) => {
    const inspected = configuration.inspect<unknown>(key);
    return inspected?.workspaceValue !== undefined || inspected?.workspaceFolderValue !== undefined;
  });
}

/** One host-wide publisher; test hosts may inject a loader with a synthetic adapter. */
let adminLoader: AdminPolicyLoader | undefined;
let releaseAdminPolicy: (() => void) | undefined;

export async function installAdminPolicy(loader: AdminPolicyLoader, notice: (message: string) => void): Promise<() => void> {
  if (releaseAdminPolicy) throw new Error('An administrator policy loader is already active in this process.');
  let stop: (() => void) | undefined;
  const dispose = () => {
    if (releaseAdminPolicy !== dispose) return;
    stop?.();
    adminLoader = undefined;
    releaseAdminPolicy = undefined;
  };
  releaseAdminPolicy = dispose;
  let lastNotice: string | undefined;
  const observe = (state: AdminPolicyState) => {
    const message = state.kind === 'unverifiable' || state.kind === 'retained' ? state.reason : undefined;
    if (message && message !== lastNotice) notice(message);
    lastNotice = message;
  };
  try {
    if (loader.state.kind !== 'not-read') observe(loader.state);
    stop = loader.watch(observe);
    adminLoader = loader;
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}

export function adminPolicyInstalled(): boolean { return adminLoader !== undefined; }

export async function refreshAdminPolicy(): Promise<void> { await adminLoader?.refresh(); }

/** A surface interaction requests initialization only. Decision boundaries still refresh live policy. */
export async function ensureAdminPolicyRead(): Promise<void> {
  await adminLoader?.ensureRead();
}

export function activeAdminPolicy(state = adminLoader?.decisionState) {
  return state?.kind === 'verified' || state?.kind === 'retained' ? state.policy : undefined;
}

/** Intersect the existing resolver's decision (including its floors) with the independent admin layer. */
export function effectiveAdminPermission(dimension: 'commands' | 'writes' | 'publicWebAccess',
  existing: PermissionDecision, matchesCommand: (templates: readonly string[]) => boolean = () => false): PermissionDecision {
  const policy = activeAdminPolicy();
  const admin = dimension === 'commands' && policy?.commands
    ? commandRestrictionDecision(policy.commands.mode, matchesCommand(policy.commands.allowedCommands))
    : dimension === 'writes' && (policy?.writes || policy?.autonomy === 'review')
      ? writeRestrictionDecision(policy?.autonomy === 'review' ? 'ask' : policy?.writes ?? 'none')
    : dimension === 'publicWebAccess' && policy?.publicWebAccess ? publicWebRestrictionDecision(policy.publicWebAccess) : undefined;
  return intersectPermissions({ user: existing, floor: existing, admin });
}

export function effectiveAdminWebAccess(user: WebAccessPolicy): WebAccessPolicy {
  const result = effectiveAdminPermission('publicWebAccess', publicWebRestrictionDecision(user));
  return result === 'deny' ? 'off' : result;
}

export function effectiveAdminAutonomy(user: AutonomyMode, member: AutonomyMode): AutonomyMode {
  const admin = activeAdminPolicy()?.autonomy;
  if (!admin) return member;
  const effective = intersectAutonomy(intersectAutonomy(autonomyRestriction(user), autonomyRestriction(member)), autonomyRestriction(admin));
  return effective.review ? 'review' : effective.reach === 'full' ? 'full-access' : 'workspace';
}

/** Immutable, read-only publication for UI; never an additional settings reader. */
export function adminPolicyStatus(): AdminPolicyLoader['state'] | undefined { return adminLoader?.state; }

export function adminCommandMode() { return activeAdminPolicy()?.commands?.mode; }
export function adminPolicyIdentity(): string | undefined {
  const state = adminLoader?.decisionState;
  return state?.kind === 'verified' || state?.kind === 'retained' ? state.contentIdentity : undefined;
}

/** Only restrictions not representable by the chosen native settings or host mediation need Q2.
 * Claude mediates commands, writes and web; its shell has no OS reach sandbox.
 * Codex represents sandbox reach and web natively, but ordinary native writes and
 * sandboxed commands need not request host approval, including under Review.
 */
export function watchNativeAdminRestrictions(vendor: 'claude' | 'codex', notice: (message: string) => void,
  heldCodexRestrictions?: () => { autonomy: boolean; publicWebAccess: boolean }): () => void {
  const loader = adminLoader;
  if (!loader) return () => undefined;
  let previous = '';
  let previousAutonomy = 'full-access';
  let previousWeb = 'allow';
  let phase: 'launch' | 'running-session' = 'launch';
  const observe = (state: AdminPolicyState) => {
    const policy = activeAdminPolicy(state);
    const restrictions: [PolicyDimension, unknown][] = [];
    if (policy?.commands && policy.commands.mode !== 'all') restrictions.push(['commands', policy.commands]);
    if (policy?.writes === 'ask') restrictions.push(['writes', policy.writes]);
    if (policy?.publicWebAccess && policy.publicWebAccess !== 'allow') restrictions.push(['publicWebAccess', policy.publicWebAccess]);
    if (policy?.autonomy && policy.autonomy !== 'full-access') restrictions.push(['autonomy', policy.autonomy]);
    const warned = restrictions.filter(([dimension, restriction]) => vendor === 'codex'
      ? dimension === 'commands' || dimension === 'writes' || (dimension === 'autonomy' && restriction === 'review')
      : dimension === 'autonomy');
    const identity = JSON.stringify(warned);
    const messages: string[] = [];
    if (identity !== previous && warned.length) {
      messages.push(...warned.map(([dimension, restriction]) => {
        const reason = vendor === 'codex' && dimension === 'autonomy'
          ? 'Review requires write and command review; native writes and sandboxed commands may not request host approval'
          : 'native operations may not follow the host permission predicate (' + (dimension === 'commands' ? policy?.commands?.mode : String(restriction)) + ')';
        const result = unrepresentableVendorPolicy(vendor, dimension, phase, reason);
        return result.kind === 'unrepresentable' ? result.warning : '';
      }));
    }
    const autonomy = policy?.autonomy ?? 'full-access';
    const web = policy?.publicWebAccess ?? 'allow';
    if (vendor === 'codex' && phase === 'running-session') {
      const held = heldCodexRestrictions?.();
      const autonomyOrder = ['review', 'workspace', 'full-access'];
      const webOrder = ['off', 'ask', 'allow'];
      const dimensions: PolicyDimension[] = [];
      if (held?.autonomy && autonomyOrder.indexOf(autonomy) < autonomyOrder.indexOf(previousAutonomy)) dimensions.push('autonomy');
      if (held?.publicWebAccess && webOrder.indexOf(web) < webOrder.indexOf(previousWeb)) dimensions.push('publicWebAccess');
      if (dimensions.length) messages.push(
        `Codex CLI is already running a request under its earlier native projection. The tightened organization restriction for ${dimensions.join(' and ')} applies from the next request; extension-mediated controls apply now.`);
    }
    previousAutonomy = autonomy;
    previousWeb = web;
    previous = identity;
    phase = 'running-session';
    if (messages.length) notice(messages.join(' '));
  };
  observe(loader.decisionState);
  return loader.watch(observe);
}
