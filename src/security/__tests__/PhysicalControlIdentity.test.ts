import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { PhysicalControlIdentity, type ControlIdentityFileSystem } from '../PhysicalControlIdentity';
import { classifySecurityControlFileChange } from '../SecurityControlArtifacts';
import { SecurityControlLocationAdapter } from '../SecurityControlLocations';
import { FileWritePolicy, type OverwriteDecisionRequest } from '../../backend/fileWritePolicy';

const directory = path.resolve(path.sep, 'identity-fixture');
const name = (value: string) => path.join(directory, value);
const absent = () => Object.assign(new Error('missing fixture entry'), { code: 'ENOENT' });

function fixture(platform: 'darwin' | 'linux', insensitive: boolean, entries: string[], probe: string[] = entries,
  preserveNativeSpelling = platform === 'linux') {
  const objects = new Map<string, bigint>([[directory, 1n], ...entries.map((entry, index): [string, bigint] => [name(entry), BigInt(index + 2)])]);
  const links = new Map<string, string>();
  const canonical = (target: string) => {
    const actual = [...objects.keys()].find(candidate => insensitive ? candidate.toLowerCase() === target.toLowerCase() : candidate === target);
    if (!actual) throw absent();
    return actual;
  };
  const lstat = async (target: string) => ({ dev: 1n, ino: objects.get(canonical(target))!,
    isDirectory: () => canonical(target) === directory, isSymbolicLink: () => links.has(canonical(target)) });
  const stat = async (target: string) => lstat(links.get(canonical(target)) ?? target);
  const io: ControlIdentityFileSystem = { nativePath: target => {
    const actual = canonical(target);
    if (links.has(actual)) return canonical(links.get(actual)!);
    return preserveNativeSpelling ? target : actual;
  }, stat, lstat, names: async () => probe };
  return { identity: new PhysicalControlIdentity(io, platform), io, objects, links };
}

describe('physical protected names on injected host filesystems', () => {
  it.each([['darwin', true], ['darwin', false], ['linux', true], ['linux', false]] as const)(
    '%s insensitive=%s: existing and prospective names, registration dedup and action classification', async (platform, insensitive) => {
      const { identity } = fixture(platform, insensitive, ['Probe', 'Settings.json', ...(!insensitive ? ['settings.json'] : [])]);
      const locations = [{ kind: 'user-settings' as const, path: name('Settings.json') }];
      const alias = await identity.resolve(name('settings.json'), false);
      expect(await identity.compare(alias, await identity.resolve(locations[0].path, false))).toBe(insensitive ? 'same' : 'different');
      expect(await identity.compare(alias, await identity.resolve(locations[0].path))).toBe(insensitive ? 'same' : 'different');
      const classify = (target: string, effect: 'write' | 'replace' | 'remove') => classifySecurityControlFileChange(
        target, '{}', '{"unode.commandApproval":"all"}', locations, effect, identity);
      for (const effect of ['write', 'replace', 'remove'] as const) {
        const result = await classify(name('settings.json'), effect);
        if (insensitive) expect(result).toMatchObject({ changed: true, comparison: 'fields', physicalPath: name(platform === 'linux' ? 'settings.json' : 'Settings.json') });
        else expect(result).toBeUndefined();
        expect(await classify(name('ordinary.json'), effect)).toBeUndefined();
      }
      expect(await identity.compareNames(name('Future.json'), name('future.json'), false)).toBe(insensitive ? 'same' : 'different');
      const future = [{ kind: 'codex-config' as const, path: name('Future.json') }];
      const created = await classifySecurityControlFileChange(name('future.json'), undefined, 'new', future, 'replace', identity);
      if (insensitive) expect(created).toMatchObject({ changed: true, comparison: 'raw' });
      else expect(created).toBeUndefined();
      const adapter = new SecurityControlLocationAdapter({ hostFileSystem: 'unknown', runtimeLocations: () => [
        ...future, { ...future[0], path: name('future.json') }, ...locations, { ...locations[0], path: name('settings.json') },
      ] }, identity);
      expect(await adapter.getLocations()).toHaveLength(insensitive ? 2 : 4);
    });

  it('Linux named hard links remain distinct when both names are observed, and unknown when the listing cannot distinguish them', async () => {
    const entries = ['Settings.json', ...Array.from({ length: 31 }, (_, i) => String(i)), 'settings.json'];
    const { identity, io, objects } = fixture('linux', false, entries);
    objects.set(name('settings.json'), objects.get(name('Settings.json'))!);
    expect(await identity.compareNames(name('Settings.json'), name('settings.json'), false)).toBe('unknown');
    io.names = async () => ['Settings.json', 'settings.json'];
    expect(await identity.compareNames(name('Settings.json'), name('settings.json'), false)).toBe('different');
    expect(await identity.compareNames(name('Settings.json'), name('settings.json'))).toBe('same');
  });

  it('Linux existing aliases without a directory-rule signal use the existing approval for replace and remove', async () => {
    const { identity } = fixture('linux', true, [...Array.from({ length: 32 }, (_, i) => String(i)), 'Settings.json']);
    const target = name('settings.json');
    const protectedFile = { kind: 'user-settings' as const, path: name('Settings.json') };
    const named = await identity.resolve(target, false);
    expect(await identity.compare(named, await identity.resolve(protectedFile.path, false))).toBe('unknown');
    expect(await identity.compare(named, await identity.resolve(protectedFile.path))).toBe('unknown');
    const requests: OverwriteDecisionRequest[] = [];
    const before = Buffer.from('{"editor.fontSize":12}');
    const after = Buffer.from('{"editor.fontSize":14}');
    const policy = new FileWritePolicy({ workspaceId: () => directory,
      securityControls: () => [protectedFile], securityControlIdentityForTest: identity,
      readState: async () => ({ state: { exists: true, kind: 'file' }, bytes: before }) });
    const writes = policy.forAgent({ agentId: 'fixture', decide: async request => { requests.push(request); return 'once'; } });
    for (const effect of ['replace', 'remove'] as const) {
      const proposed = effect === 'replace' ? after : undefined;
      expect(await classifySecurityControlFileChange(target, before.toString(), proposed?.toString(), [protectedFile], effect, identity))
        .toMatchObject({ changed: true, comparison: 'raw' });
      expect(await writes.authorizeSecurityControlChange({ physical: target, display: target, effect,
        observed: (await writes.observe(target)).state, before, after: proposed })).toMatchObject({ status: 'ready', required: true });
    }
    expect(requests.map(request => [request.purpose, request.operation])).toEqual([['security-control', 'write'], ['security-control', 'delete']]);
  });

  it('unknown name rules only classify relevant alternatives, and do not deduplicate them', async () => {
    const { identity } = fixture('darwin', true, ['123'], ['123']);
    const protectedFile = { kind: 'user-settings' as const, path: name('Future.json') };
    const classify = (target: string) => classifySecurityControlFileChange(target, undefined, '{"editor.fontSize":12}', [protectedFile], 'replace', identity);
    expect(await classify(name('future.json'))).toMatchObject({ changed: true, comparison: 'raw' });
    expect(await classify(name('ordinary.json'))).toBeUndefined();
    expect(await classify(name('Future.json'))).toMatchObject({ changed: false, comparison: 'fields' });
    const adapter = new SecurityControlLocationAdapter({ hostFileSystem: 'unknown', runtimeLocations: () => [
      protectedFile, { ...protectedFile, path: name('future.json') },
    ] }, identity);
    expect(await adapter.getLocations()).toHaveLength(2);
  });

  it('a changing directory identity or unreadable probe leaves the rule unknown', async () => {
    const { identity, io, objects } = fixture('darwin', true, ['Probe']);
    const first = await identity.resolve(name('Future.json'), false);
    const second = await identity.resolve(name('future.json'), false);
    io.names = async () => { objects.set(directory, 99n); return ['Probe']; };
    expect(await identity.compare(first, second)).toBe('unknown');
    objects.set(directory, 1n);
    io.names = async () => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }); };
    expect(await identity.compare(first, second)).toBe('unknown');
  });

  it('unknown relevant first writes use the existing approval and recheck the parent identity', async () => {
    const { identity, objects } = fixture('darwin', true, ['123']);
    const requests: OverwriteDecisionRequest[] = [];
    const policy = new FileWritePolicy({ workspaceId: () => directory,
      securityControls: () => [{ kind: 'user-settings', path: name('Future.json') }],
      securityControlIdentityForTest: identity, readState: async () => ({ state: { exists: false } }) });
    const writes = policy.forAgent({ agentId: 'fixture', decide: async request => { requests.push(request); return 'once'; } });
    // Both targets are missing in the injected filesystem; no fixture is created or written.
    const proposal = async (target: string) => ({ physical: target, display: target, effect: 'replace' as const,
      observed: (await writes.observe(target)).state, after: Buffer.from('{"editor.fontSize":12}') });
    expect(await writes.authorizeSecurityControlChange(await proposal(name('ordinary.json')))).toMatchObject({ status: 'ready', required: false });
    const approval = await writes.authorizeSecurityControlChange(await proposal(name('future.json')));
    expect(approval).toMatchObject({ status: 'ready', required: true });
    expect(requests).toHaveLength(1);
    expect(requests[0].purpose).toBe('security-control');
    if (approval.status === 'ready') {
      expect(await approval.recheck()).toBeUndefined();
      objects.set(directory, 99n);
      expect(await approval.recheck()).toContain('target changed');
    }
  });
});

describe('named directory removal on POSIX', () => {
  it('enumerates controls under the real directory, not under an ordinary final-component link', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'unode-control-identity-'));
    try {
      const user = path.join(root, 'User');
      const alias = path.join(root, 'user-link');
      await fs.mkdir(user);
      const settings = path.join(user, 'settings.json');
      await fs.writeFile(settings, '{"unode.commandApproval":"ask"}');
      await fs.symlink(user, alias, process.platform === 'win32' ? 'junction' : 'dir');
      // On Windows exercise the POSIX comparison branch with real junction metadata.
      const identity = new PhysicalControlIdentity(undefined, process.platform === 'win32' ? 'linux' : process.platform);
      const named = await identity.resolve(alias, false);
      const entry = await fs.lstat(alias, { bigint: true });
      expect(named.linkIdentity).toEqual({ dev: entry.dev, ino: entry.ino });
      const policy = new FileWritePolicy({ workspaceId: () => root, securityControlIdentityForTest: identity,
        securityControls: () => [{ kind: 'user-settings', path: settings }] });
      expect(await policy.securityControlPathsUnder(alias)).toEqual([]);
      expect(await policy.securityControlPathsUnder(user)).toEqual([await fs.realpath(settings)]);
      // Final-component link is different from a link in the parent path of a file effect.
      const locations = [{ kind: 'user-settings' as const, path: settings }];
      expect(await classifySecurityControlFileChange(path.join(alias, 'settings.json'), '{"unode.commandApproval":"ask"}',
        undefined, locations, 'remove', identity)).toMatchObject({ changed: true });
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});

describe('final-component file links on POSIX', () => {
  it.each(['darwin', 'linux'] as const)('%s: a distinct case-spelled link is not the real protected entry', async platform => {
    const { identity, links } = fixture(platform, false, ['Settings.json', 'settings.json']);
    links.set(name('settings.json'), name('Settings.json'));
    const locations = [{ kind: 'user-settings' as const, path: name('Settings.json') }];
    const before = '{"unode.commandApproval":"ask"}';
    expect(await classifySecurityControlFileChange(name('settings.json'), before, undefined, locations, 'remove', identity)).toBeUndefined();
    expect(await classifySecurityControlFileChange(name('settings.json'), before, '{}', locations, 'replace', identity)).toBeUndefined();
    expect(await classifySecurityControlFileChange(name('settings.json'), before, '{}', locations, 'write', identity)).toMatchObject({ changed: true });
  });

  it.each([['darwin', true], ['darwin', false], ['linux', true], ['linux', false]] as const)(
    '%s insensitive=%s: named removal/replacement and referent writes remain distinct', async (platform, insensitive) => {
      const { identity, links } = fixture(platform, insensitive, ['Probe', 'Settings.json', 'Alias.json', 'Registered.json']);
      links.set(name('Alias.json'), name('Settings.json'));
      links.set(name('Registered.json'), name('Settings.json'));
      const locations = [{ kind: 'user-settings' as const, path: name('Settings.json') }];
      const before = '{"unode.commandApproval":"ask"}', after = '{"unode.commandApproval":"all"}';
      const classify = (target: string, effect: 'write' | 'replace' | 'remove') => classifySecurityControlFileChange(
        target, before, effect === 'remove' ? undefined : after, locations, effect, identity);
      expect(await classify(name('Alias.json'), 'remove')).toBeUndefined();
      expect(await classify(name('Alias.json'), 'replace')).toBeUndefined();
      expect(await classify(name('Alias.json'), 'write')).toMatchObject({ changed: true });
      // A link published as a control location is itself protected, including case variants on insensitive volumes.
      const registered = [{ kind: 'user-settings' as const, path: name('Registered.json') }];
      for (const effect of ['remove', 'replace'] as const) {
        expect(await classifySecurityControlFileChange(name('Registered.json'), before, effect === 'remove' ? undefined : after,
          registered, effect, identity)).toMatchObject({ changed: true });
        const variant = await classifySecurityControlFileChange(name('registered.json'), before, effect === 'remove' ? undefined : after,
          registered, effect, identity);
        if (insensitive) expect(variant).toMatchObject({ changed: true });
        else expect(variant).toBeUndefined();
      }
    });

  it.skipIf(process.platform === 'win32')('real file symlinks retain the protected referent for named effects', async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'unode-control-file-link-'));
    try {
      const settings = path.join(root, 'settings.json'), alias = path.join(root, 'alias.json');
      const before = '{"unode.commandApproval":"ask"}', after = '{"unode.commandApproval":"all"}';
      await fs.writeFile(settings, before);
      await fs.symlink(settings, alias);
      const locations = [{ kind: 'user-settings' as const, path: settings }];
      expect(await classifySecurityControlFileChange(alias, before, undefined, locations, 'remove')).toBeUndefined();
      expect(await classifySecurityControlFileChange(alias, before, after, locations, 'replace')).toBeUndefined();
      expect(await classifySecurityControlFileChange(alias, before, after, locations, 'write')).toMatchObject({ changed: true });
      expect(await fs.readFile(settings, 'utf8')).toBe(before);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});
