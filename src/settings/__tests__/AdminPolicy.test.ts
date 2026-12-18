import { describe, expect, it } from 'vitest';
import { AUTHORITY_SETTING_KEYS, readUnodeSetting, type InspectableConfiguration } from '../AuthoritySettings';
import {
  AUTHORITY_POLICY_DIMENSIONS, autonomyRestriction, commandRestrictionDecision, intersectAutonomy,
  intersectPermissions, publicWebRestrictionDecision, validateAdminPolicy, writeRestrictionDecision,
  unverifiableAdminPolicy, unrepresentableVendorPolicy, type AdminPolicyState, type PermissionDecision, type PolicyDimension,
} from '../AdminPolicy';
import type { AuthoritySettingKey } from '../AuthoritySettings';

const managed: Partial<Record<AuthoritySettingKey, PolicyDimension>> = {
  commandApproval: 'commands', allowedCommands: 'commands', writeApproval: 'writes',
  webAccess: 'publicWebAccess', autonomy: 'autonomy',
};

const fixture = (values: Record<string, unknown>): InspectableConfiguration => ({
  get: <T>() => 'ordinary' as T,
  inspect: <T>() => values as { defaultValue?: T; globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T },
});

describe('authority inventory and unchanged setting scopes', () => {
  it('covers every authority key exactly once and adds no new authority keys', () => {
    expect(Object.keys(AUTHORITY_POLICY_DIMENSIONS).sort()).toEqual([...AUTHORITY_SETTING_KEYS].sort());
  });
  it.each(AUTHORITY_SETTING_KEYS)('%s retains its user authority and exact policy classification', key => {
    expect(AUTHORITY_POLICY_DIMENSIONS[key]).toBe(managed[key] ?? null);
    const repository = { workspaceValue: 'workspace', workspaceFolderValue: 'folder' };
    expect(readUnodeSetting(fixture({ ...repository, globalValue: 'user', defaultValue: 'default' }), key, 'fallback')).toBe('user');
    expect(readUnodeSetting(fixture({ ...repository, defaultValue: 'default' }), key, 'fallback')).toBe('default');
    expect(readUnodeSetting(fixture(repository), key, 'fallback')).toBe('fallback');
    expect(readUnodeSetting(fixture({ ...repository, globalValue: false }), key, true)).toBe(false);
  });
  it('does not classify or change ordinary settings', () => {
    expect(Object.hasOwn(AUTHORITY_POLICY_DIMENSIONS, 'logLevel')).toBe(false);
    expect(readUnodeSetting(fixture({}), 'logLevel', 'fallback')).toBe('ordinary');
  });
});

const header = { schemaVersion: 1, revision: 'fixture-revision' };
describe('normalized policy schema', () => {
  it('accepts absent dimensions without adding restrictions or defaults', () => {
    expect(validateAdminPolicy(header)).toEqual({ kind: 'valid', policy: header });
  });
  it.each(['none', 'all', 'ask', 'allowlist'] as const)('accepts the existing command mode %s', mode => {
    const allowedCommands = mode === 'allowlist' || mode === 'ask' ? ['fixture template'] : [];
    expect(validateAdminPolicy({ ...header, commands: { mode, allowedCommands } })).toEqual({
      kind: 'valid', policy: { ...header, commands: { mode, allowedCommands } },
    });
  });
  it.each(['none', 'ask'])('accepts write mode %s', writes => {
    expect(validateAdminPolicy({ ...header, writes })).toEqual({ kind: 'valid', policy: { ...header, writes } });
  });
  it.each(['off', 'ask', 'allow'])('accepts public web mode %s', publicWebAccess => {
    expect(validateAdminPolicy({ ...header, publicWebAccess })).toEqual({ kind: 'valid', policy: { ...header, publicWebAccess } });
  });
  it.each(['workspace', 'review', 'full-access'])('accepts autonomy mode %s', autonomy => {
    expect(validateAdminPolicy({ ...header, autonomy })).toEqual({ kind: 'valid', policy: { ...header, autonomy } });
  });
  it('snapshots all four dimensions atomically, with detached immutable templates', () => {
    const allowedCommands = ['fixture template'];
    const raw = { ...header, commands: { mode: 'ask', allowedCommands }, writes: 'ask', publicWebAccess: 'off', autonomy: 'review' };
    const result = validateAdminPolicy(raw);
    expect(result.kind).toBe('valid');
    if (result.kind !== 'valid') throw new Error('fixture invalid');
    allowedCommands.push('new template');
    raw.writes = 'none';
    expect(result.policy).toEqual({ ...header, commands: { mode: 'ask', allowedCommands: ['fixture template'] },
      writes: 'ask', publicWebAccess: 'off', autonomy: 'review' });
    expect(Object.isFrozen(result.policy)).toBe(true);
    expect(Object.isFrozen(result.policy.commands)).toBe(true);
    expect(Object.isFrozen(result.policy.commands?.allowedCommands)).toBe(true);
  });
  it.each([
    null, [], 'policy', {}, { ...header, schemaVersion: 2 }, { ...header, revision: ' ' },
    { ...header, revision: 1 }, { ...header, provider: 'fixture' }, JSON.parse('{"schemaVersion":1,"revision":"r","__proto__":{}}'),
    { ...header, commands: null }, { ...header, commands: { mode: 'auto' } },
    { ...header, commands: { mode: 'ask', unknown: true } }, { ...header, commands: { mode: 'allowlist' } },
    { ...header, commands: { mode: 'all', allowedCommands: ['fixture template'] } },
    { ...header, commands: { mode: 'ask', allowedCommands: 'fixture template' } },
    { ...header, commands: { mode: 'ask', allowedCommands: [' '] } },
    { ...header, commands: { mode: 'ask', allowedCommands: [1] } },
    { ...header, writes: 'off' }, { ...header, writes: undefined }, { ...header, publicWebAccess: 'all' },
    { ...header, autonomy: 'inherit' }, { ...header, writes: 'ask', autonomy: null },
  ])('rejects malformed or out-of-scope policy %j without partial publication', raw => {
    const result = validateAdminPolicy(raw);
    expect(result.kind).toBe('invalid');
    expect(result).not.toHaveProperty('policy');
  });
  it('represents an explicitly empty command allowlist and an ask with no exemptions', () => {
    for (const command of [{ mode: 'allowlist', allowedCommands: [] }, { mode: 'ask' }]) {
      expect(validateAdminPolicy({ ...header, commands: command })).toEqual({
        kind: 'valid', policy: { ...header, commands: { mode: command.mode, allowedCommands: [] } },
      });
    }
  });
});

describe('permission matrix', () => {
  it.each([
    ['none', 'deny', 'deny'], ['ask', 'allow', 'ask'], ['allowlist', 'allow', 'deny'], ['all', 'allow', 'allow'],
  ] as const)('commands %s: match and non-match', (mode, match, outside) => {
    expect(commandRestrictionDecision(mode, true)).toBe(match);
    expect(commandRestrictionDecision(mode, false)).toBe(outside);
  });
  it('keeps independent ask and allowlist predicates, in both directions', () => {
    const ask = commandRestrictionDecision('ask', false);
    const listed = commandRestrictionDecision('allowlist', true);
    const unlisted = commandRestrictionDecision('allowlist', false);
    for (const [admin, user] of [[ask, listed], [listed, ask]]) {
      expect(intersectPermissions({ admin, user, floor: 'allow' })).toBe('ask');
    }
    for (const [admin, user] of [[ask, unlisted], [unlisted, ask]]) {
      expect(intersectPermissions({ admin, user, floor: 'allow' })).toBe('deny');
    }
  });
  it.each([['none', 'allow'], ['ask', 'ask']] as const)('writes %s', (mode, expected) => {
    expect(writeRestrictionDecision(mode)).toBe(expected);
  });
  it.each([['off', 'deny'], ['ask', 'ask'], ['allow', 'allow']] as const)('public web %s', (mode, expected) => {
    expect(publicWebRestrictionDecision(mode)).toBe(expected);
  });
  it.each([
    ['workspace', 'scoped', false], ['review', 'scoped', true], ['full-access', 'full', false],
  ] as const)('autonomy %s has independent reach and review', (mode, reach, review) => {
    expect(autonomyRestriction(mode)).toEqual({ reach, review });
  });
  it.each([
    ['workspace', 'workspace', 'scoped', false], ['workspace', 'review', 'scoped', true],
    ['workspace', 'full-access', 'scoped', false], ['review', 'workspace', 'scoped', true],
    ['review', 'review', 'scoped', true], ['review', 'full-access', 'scoped', true],
    ['full-access', 'workspace', 'scoped', false], ['full-access', 'review', 'scoped', true],
    ['full-access', 'full-access', 'full', false],
  ] as const)('autonomy intersection %s / %s', (admin, user, reach, review) => {
    expect(intersectAutonomy(autonomyRestriction(admin), autonomyRestriction(user))).toEqual({ reach, review });
  });
  it.each(['admin', 'user', 'member', 'task', 'floor'] as const)('%s can restrict but cannot be loosened', layer => {
    const base = { admin: 'allow', user: 'allow', member: 'allow', task: 'allow', floor: 'allow' } as const;
    expect(intersectPermissions(base)).toBe('allow');
    expect(intersectPermissions({ ...base, [layer]: 'ask' })).toBe('ask');
    expect(intersectPermissions({ ...base, [layer]: 'deny' })).toBe('deny');
    expect(intersectPermissions({ ...base, admin: 'ask', [layer]: 'deny' })).toBe('deny');
  });
  it.each(['deny', 'ask', 'allow'] as const)('absent administrative restriction preserves existing %s', user => {
    expect(intersectPermissions({ user, floor: 'allow' })).toBe(user);
  });
  it('exhaustively intersects operation decisions instead of ranking raw modes', () => {
    const decisions: PermissionDecision[] = ['deny', 'ask', 'allow'];
    for (const admin of decisions) for (const user of decisions) for (const member of decisions)
      for (const task of decisions) for (const floor of decisions) {
        const values = [admin, user, member, task, floor];
        const expected = values.every(v => v === 'allow') ? 'allow' : values.every(v => v !== 'deny') ? 'ask' : 'deny';
        expect(intersectPermissions({ admin, user, member, task, floor })).toBe(expected);
      }
  });
});

describe('Owner-decided outcomes', () => {
  it('warns without a policy snapshot on initial unverifiable policy', () => {
    const unknown = unverifiableAdminPolicy('fixture');
    const retained: AdminPolicyState = { kind: 'retained', policy: { ...header, schemaVersion: 1 }, contentIdentity: 'fixture', reason: 'fixture' };
    expect(unknown).toEqual({
      kind: 'unverifiable', outcome: 'warn-only',
      reason: 'Organization policy was found but could not be verified, so it is not applied: fixture',
    });
    expect(Object.isFrozen(unknown)).toBe(true);
    expect(unknown).not.toHaveProperty('policy');
    expect(retained.policy.revision).toBe(header.revision);
  });
  it.each(['claude', 'codex'] as const)('warns without claiming native %s enforcement', vendor => {
    for (const phase of ['launch', 'running-session'] as const) {
      for (const dimension of ['commands', 'writes', 'publicWebAccess', 'autonomy'] as const) {
        const result = unrepresentableVendorPolicy(vendor, dimension, phase, 'fixture');
        expect(result).toMatchObject({ kind: 'unrepresentable', outcome: 'run-with-warning', vendor, dimension, phase });
        if (result.kind !== 'unrepresentable') throw new Error('Expected warning');
        expect(result.warning).toContain(`${vendor} CLI cannot enforce`);
        expect(result.warning).toContain(dimension);
        expect(result.warning).toContain(phase);
        expect(result.warning).toContain('Extension-mediated controls still apply');
        expect(result).not.toHaveProperty('decision');
      }
    }
  });
});
