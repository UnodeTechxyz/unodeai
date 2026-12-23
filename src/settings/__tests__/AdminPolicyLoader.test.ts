import { mkdtemp, mkdir, readFile, writeFile, rm, rename, symlink, realpath } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFilePolicyAdapter, MAX_ADMIN_POLICY_BYTES, policyPathUnder, posixOwnershipProbe, type PolicyOwnershipProbe, type PolicyPathEntry } from '../AdminPolicyAdapter';
import { AdminPolicyLoader, createAdminPolicyAdapter } from '../AdminPolicyLoader';
import { windowsAclProtected, windowsAdminPolicyAdapter } from '../WindowsAdminPolicyAdapter';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, lstat: vi.fn(actual.lstat) };
});

const policy = { schemaVersion: 1, revision: 'fixture-1', writes: 'ask', publicWebAccess: 'off' };
const bytes = JSON.stringify(policy);

describe('fixture-only policy loader and watcher', () => {
  let root: string;
  let directory: string;
  let file: string;
  let loader: AdminPolicyLoader;
  let ownership: Map<string, { uid: bigint; mode: bigint }>;
  let readFailure: boolean;

  const probe: PolicyOwnershipProbe = async entries => {
    if (readFailure) throw Object.assign(new Error('fixture transient error'), { code: 'EIO' });
    return posixOwnershipProbe(entries.map(entry => ({
      ...entry, stat: { ...entry.stat, ...(ownership.get(entry.path) ?? { uid: 0n, mode: 0o755n }) },
    })));
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'unode-admin-policy-'));
    directory = join(root, 'UnodeAi');
    file = policyPathUnder(root);
    ownership = new Map();
    readFailure = false;
    loader = new AdminPolicyLoader(createFilePolicyAdapter(file, root, probe));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function install(content = bytes) {
    await mkdir(directory, { recursive: true });
    await writeFile(file, content);
  }

  it('absent is unmanaged, even if the optional directory is not provisioned', async () => {
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
    ownership.set(root, { uid: 1n, mode: 0o777n });
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
    readFailure = true;
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
  });

  it('publishes an immutable verified policy with identity of exact bytes', async () => {
    await install();
    const state = await loader.refresh();
    expect(state).toEqual({ kind: 'verified', policy, contentIdentity: createHash('sha256').update(bytes).digest('hex') });
    expect(Object.isFrozen(state)).toBe(true);
    expect(await loader.refresh()).toBe(state);
  });

  it.each([
    ['invalid JSON', '{', 'Invalid policy JSON'],
    ['invalid schema', JSON.stringify({ ...policy, writes: 'invalid' }), 'Invalid write'],
    ['oversized', 'x'.repeat(MAX_ADMIN_POLICY_BYTES + 1), 'size limit'],
  ])('warns on initially %s content', async (_name, content, reason) => {
    await install(content);
    const state = await loader.refresh();
    expect(state).toMatchObject({ kind: 'unverifiable', outcome: 'warn-only' });
    expect(state).not.toHaveProperty('policy');
    expect(state).toHaveProperty('reason', expect.stringContaining(reason));
  });

  it('rejects malformed UTF-8 rather than replacing bytes', async () => {
    await install();
    await writeFile(file, Buffer.concat([Buffer.from('{"schemaVersion":1,"revision":"'), Buffer.from([255]), Buffer.from('"}')]));
    expect(await loader.refresh()).toMatchObject({ kind: 'unverifiable', reason: expect.stringContaining('encoding') });
  });

  it('rejects other than a regular file', async () => {
    await mkdir(file, { recursive: true });
    expect(await loader.refresh()).toMatchObject({ kind: 'unverifiable' });
  });

  it('rejects a linked directory in the chain', async () => {
    const target = join(root, 'target');
    await mkdir(target);
    await writeFile(join(target, 'policy.json'), bytes);
    await symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await loader.refresh()).toMatchObject({ kind: 'unverifiable' });
  });

  it.each([
    ['file', 'owner'], ['file', 'group'], ['file', 'other'],
    ['parent', 'owner'], ['parent', 'group'], ['parent', 'other'],
    ['root', 'group'],
  ])('rejects a %s with untrusted %s write authority', async (location, authority) => {
    await install();
    const path = location === 'file' ? file : location === 'parent' ? directory : root;
    ownership.set(path, { uid: authority === 'owner' ? 1n : 0n,
      mode: authority === 'group' ? 0o775n : authority === 'other' ? 0o757n : 0o755n });
    expect(await loader.refresh()).toMatchObject({ kind: 'unverifiable' });
  });

  it('retains last trusted revision on invalid replacement and recovers on valid replacement', async () => {
    await install();
    const initial = await loader.refresh();
    const replacement = join(directory, 'replacement.json');
    await writeFile(replacement, '{');
    await rename(replacement, file);
    expect(await loader.refresh()).toMatchObject({ ...initial, kind: 'retained',
      reason: expect.stringContaining('retaining last trusted revision') });
    await writeFile(file, JSON.stringify({ ...policy, revision: 'fixture-2' }));
    expect(await loader.refresh()).toMatchObject({ kind: 'verified', policy: { revision: 'fixture-2' } });
    expect(loader.state).not.toHaveProperty('reason');
  });

  it('distinguishes verified removal from unverified absence and transient failure', async () => {
    await install();
    const initial = await loader.refresh(true);
    readFailure = true;
    expect(await loader.refresh(true)).toMatchObject({ ...initial, kind: 'retained' });
    readFailure = false;
    await rm(file);
    ownership.set(directory, { uid: 1n, mode: 0o755n });
    expect(await loader.refresh(true)).toMatchObject({ ...initial, kind: 'retained' });
    ownership.clear();
    readFailure = true;
    expect(await loader.refresh(true)).toMatchObject({ ...initial, kind: 'retained' });
    readFailure = false;
    expect(await loader.refresh(true)).toEqual({ kind: 'unmanaged' });
  });

  it('does not mistake an unverifiable initial policy for a trusted revision', async () => {
    await install('{');
    expect(await loader.refresh()).toMatchObject({ kind: 'unverifiable' });
    await rm(directory, { recursive: true });
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
  });

  it('handles a failing adapter without clearing a trusted snapshot', async () => {
    const adapter = { read: vi.fn().mockResolvedValueOnce({ kind: 'bytes', bytes: Buffer.from(bytes) })
      .mockRejectedValueOnce(new Error('fixture IO error')) };
    const service = new AdminPolicyLoader(adapter);
    await service.refresh();
    expect(await service.refresh()).toMatchObject({ kind: 'retained', policy });
  });

  it('serializes simultaneous refreshes and performs a new read for each decision', async () => {
    let completeFirst!: (value: { kind: 'bytes'; bytes: Buffer }) => void;
    const adapter = {
      read: vi.fn().mockImplementationOnce(() => new Promise(resolve => { completeFirst = resolve; }))
        .mockResolvedValueOnce({ kind: 'bytes', bytes: Buffer.from(JSON.stringify({ ...policy, revision: 'fixture-2' })) }),
    };
    const service = new AdminPolicyLoader(adapter);
    const first = service.refresh();
    await vi.waitFor(() => expect(adapter.read).toHaveBeenCalledTimes(1));
    const second = service.refresh();
    expect(adapter.read).toHaveBeenCalledTimes(1);
    completeFirst({ kind: 'bytes', bytes: Buffer.from(bytes) });
    expect(await first).toMatchObject({ kind: 'verified', policy: { revision: 'fixture-1' } });
    expect(await second).toMatchObject({ kind: 'verified', policy: { revision: 'fixture-2' } });
    expect(adapter.read).toHaveBeenCalledTimes(2);
  });

  it('a decision refresh waits behind a pending decision and publishes its warning once', async () => {
    const initial = { kind: 'unverifiable' as const, reason: 'synthetic initial warning' };
    let completeInitial!: (value: typeof initial) => void;
    const adapter = { read: vi.fn().mockImplementationOnce(() => new Promise(resolve => { completeInitial = resolve; }))
      .mockResolvedValue(initial) };
    const service = new AdminPolicyLoader(adapter);
    const observe = vi.fn();
    const stop = service.watch(observe);
    try {
      const first = service.refresh();
      await vi.waitFor(() => expect(adapter.read).toHaveBeenCalledTimes(1));
      let completed = false;
      const decision = service.refresh().then(() => { completed = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(completed).toBe(false);
      expect(adapter.read).toHaveBeenCalledTimes(1);
      expect(observe).not.toHaveBeenCalled();
      completeInitial(initial);
      await first;
      await decision;
      expect(adapter.read).toHaveBeenCalledTimes(2);
      expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'unverifiable', outcome: 'warn-only' }));
    } finally {
      completeInitial?.(initial);
      stop();
    }
  });

  it('rereads even if watcher has not yet seen the change, and publishes changes to subscribers', async () => {
    const changes = vi.fn();
    const stop = loader.watch(changes, 20);
    try {
      await loader.refresh();
      await install();
      await vi.waitFor(() => expect(changes).toHaveBeenCalledWith(expect.objectContaining({ kind: 'verified' })));
      await writeFile(file, JSON.stringify({ ...policy, revision: 'fixture-2' }));
      expect(await loader.refresh()).toMatchObject({ kind: 'verified', policy: { revision: 'fixture-2' } });
      expect(changes).toHaveBeenLastCalledWith(loader.state);
      const count = changes.mock.calls.length;
      await loader.refresh();
      expect(changes).toHaveBeenCalledTimes(count);
      stop();
      await rm(file);
      expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
      expect(changes).toHaveBeenCalledTimes(count);
    } finally {
      stop();
    }
  });

  it('rejects content changed during verification instead of publishing stale identity', async () => {
    await install();
    let calls = 0;
    const changingProbe: PolicyOwnershipProbe = async (entries: readonly PolicyPathEntry[]) => {
      if (++calls === 1) await writeFile(file, JSON.stringify({ ...policy, revision: 'changed-during-probe' }));
      return probe(entries);
    };
    const service = new AdminPolicyLoader(createFilePolicyAdapter(file, root, changingProbe));
    expect(await service.refresh()).toMatchObject({ kind: 'unverifiable' });
  });
});

it('unsupported platform stays unmanaged with an explicit status', async () => {
  const loader = new AdminPolicyLoader(createAdminPolicyAdapter(tmpdir(), 'freebsd'));
  expect(await loader.refresh()).toEqual({ kind: 'unmanaged', reason: 'Admin policy not supported on this platform' });
});

describe('synthetic Windows ACL records (no OS ACL reads)', () => {
  const admin = 'S-1-5-32-544';
  const system = 'S-1-5-18';
  const installer = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
  const ordinary = 'S-1-5-32-545';
  const allow = (sid: string, mask: number, flags = 0) => ({ sid, mask, flags, qualifier: 'AccessAllowed' });
  const protectedEntry = { owner: admin, aces: [allow(system, 0x1f01ff), allow(ordinary, 0x1200a9)] };

  it('accepts trusted owners and read-only ordinary ACEs', () => {
    expect(windowsAclProtected([protectedEntry, { owner: installer, aces: [allow(admin, 0x1f01ff)] }], 2, true)).toBe(true);
    expect(windowsAclProtected([{ owner: system, aces: [{ sid: ordinary, mask: 2, flags: 0, qualifier: 'AccessDenied' }] }], 1, true)).toBe(true);
    expect(windowsAclProtected([{ owner: admin, aces: [allow(ordinary, 0xA0000000 | 0)] }], 1, true)).toBe(true);
  });

  it('accepts the audited Windows root and ProgramData ACL shapes and an admin-created inheriting folder', () => {
    const authenticatedUsers = 'S-1-5-11';
    const creatorOwner = 'S-1-3-0';
    const root = { owner: admin, aces: [
      ...protectedEntry.aces,
      allow(authenticatedUsers, 0x1301bf, 0x0b), // (OI)(CI)(IO)(M)
      allow(authenticatedUsers, 0x4), // (AD)
    ] };
    const programData = { owner: system, aces: [
      ...protectedEntry.aces,
      allow(creatorOwner, 0x1f01ff, 0x0b), // (OI)(CI)(IO)(F)
      allow(ordinary, 0x116, 0x02), // (CI)(WD,AD,WEA,WA)
    ] };
    const unode = { owner: admin, aces: [
      ...protectedEntry.aces,
      allow(ordinary, 0x116, 0x12), // (I)(CI)(WD,AD,WEA,WA)
    ] };
    expect(windowsAclProtected([root, programData, unode, protectedEntry], 4, true)).toBe(true);
    expect(windowsAclProtected([root, programData, unode], 3, false)).toBe(true);
    expect(windowsAclProtected([root, programData, { ...unode, owner: ordinary }, protectedEntry], 4, true)).toBe(false);
    expect(windowsAclProtected([root, programData, unode, { ...protectedEntry, owner: ordinary }], 4, true)).toBe(false);
  });

  it.each([2, 4, 0x10, 0x100])('accepts add-only directory right %i but rejects it on the file', mask => {
    const entry = { owner: admin, aces: [allow(ordinary, mask)] };
    expect(windowsAclProtected([entry, protectedEntry], 2, true)).toBe(true);
    expect(windowsAclProtected([entry], 1, false)).toBe(true);
    expect(windowsAclProtected([protectedEntry, entry], 2, true)).toBe(false);
  });

  it.each([0x40, 0x10000, 0x40000, 0x80000, 0x40000000, 0x10000000, 0x2000000])('rejects forbidden directory and file ACE mask %i for an ordinary SID', mask => {
    const entry = { owner: admin, aces: [allow(ordinary, mask)] };
    expect(windowsAclProtected([entry, protectedEntry, protectedEntry], 3, true)).toBe(false);
    expect(windowsAclProtected([protectedEntry, entry, protectedEntry], 3, true)).toBe(false);
    expect(windowsAclProtected([protectedEntry, entry], 2, false)).toBe(false);
    expect(windowsAclProtected([protectedEntry, entry], 2, true)).toBe(false);
  });

  it('ignores inherit-only writes on their own object but not effective inherited writes', () => {
    const entry = { owner: admin, aces: [allow(ordinary, 0x1f01ff, 0x0b)] };
    expect(windowsAclProtected([entry, protectedEntry], 2, true)).toBe(true);
    expect(windowsAclProtected([entry], 1, false)).toBe(true);
    expect(windowsAclProtected([{ owner: admin, aces: [allow(ordinary, 0x1f01ff, 0x10)] }], 1, false)).toBe(false);
  });

  it('rejects untrusted owners, null DACLs, incomplete records and unknown ACE types', () => {
    expect(windowsAclProtected([{ ...protectedEntry, owner: ordinary }], 1, true)).toBe(false);
    expect(windowsAclProtected([{ owner: admin, aces: null }], 1, true)).toBe(false);
    expect(windowsAclProtected([protectedEntry], 2, true)).toBe(false);
    expect(windowsAclProtected([{ owner: admin, aces: [{ sid: admin, mask: 1, flags: 8, qualifier: 'unknown' }] }], 1, true)).toBe(false);
    expect(windowsAclProtected([{ owner: admin, aces: [{ sid: ordinary, mask: 1, qualifier: 'AccessAllowed' }] }], 1, true)).toBe(false);
  });
});

describe('Windows adapter with a blocked ACL runner (fixture filesystem only)', () => {
  let root: string;
  let helper: string;
  const framedHelper = () => '$env:PSModulePath = "$PSHOME\\Modules"\n& {\n' + helper + '\n}';

  beforeEach(async () => {
    // The adapter inspects each ancestor and rejects links, including a linked temp root.
    root = await mkdtemp(join(await realpath(tmpdir()), "unode-windows 'fixture-"));
    vi.stubEnv('SystemRoot', root);
    vi.stubEnv('ProgramData', root);
    helper = await readFile(join(process.cwd(), 'resources', 'admin-policy', 'ReadAdminPolicyAcl.ps1'), 'utf8');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  function blockedRunner() {
    return vi.fn(async (_executable: string, args: string[]) => {
      // Restricted policy rejects script-file invocation. Fixed command text can
      // resolve the known folder, but the ACL probe still fails in this fixture.
      if (args.includes('-File')) throw new Error('running scripts is disabled on this system');
      if (args[6] === 'folder') {
        return { stdout: Buffer.from(root, 'utf8').toString('base64') };
      }
      throw new Error('running scripts is disabled on this system');
    });
  }

  function fixtureRunner(isProtected: () => boolean = () => true) {
    return vi.fn(async (_executable: string, args: string[]) => {
      if (args[6] === 'folder') return { stdout: Buffer.from(root).toString('base64') };
      const paths = JSON.parse(Buffer.from(args[8], 'base64').toString('utf8')) as string[];
      return { stdout: JSON.stringify(paths.map(() => ({ owner: isProtected() ? 'S-1-5-18' : 'fixture', aces: [] }))) };
    });
  }

  it('narrows module discovery before both machine policy helper operations', async () => {
    await mkdir(join(root, 'UnodeAi'));
    await writeFile(policyPathUnder(root), bytes);
    const runner = fixtureRunner();
    const adapter = windowsAdminPolicyAdapter(process.cwd(), runner);
    expect(await adapter.read()).toMatchObject({ kind: 'bytes' });
    expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['folder', 'acl', 'acl']);
    for (const [, args] of runner.mock.calls) {
      expect(args[4]).toBe(framedHelper());
    }
  });

  async function watchFixture(runner: ReturnType<typeof fixtureRunner>) {
    vi.useFakeTimers();
    const adapter = windowsAdminPolicyAdapter(process.cwd(), runner);
    const read = vi.spyOn(adapter, 'read');
    const loader = new AdminPolicyLoader(adapter);
    const stop = loader.watch(vi.fn());
    await loader.refresh(); // Drain initial watcher read before counting polls.
    return { loader, stop, poll: async () => {
      const before = read.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(read).toHaveBeenCalledTimes(before + 1);
      // Real fixture IO is asynchronous even with fake timer ticks.
      await read.mock.results[before].value;
      await Promise.resolve();
    } };
  }

  it('polls unchanged unmanaged fixtures without runner calls and detects a new directory and file', async () => {
    const runner = fixtureRunner();
    const { loader, stop, poll } = await watchFixture(runner);
    try {
      expect(loader.state).toEqual({ kind: 'unmanaged' });
      runner.mockClear();
      for (let i = 0; i < 24; i++) await poll(); // Two full recheck intervals.
      expect(runner).not.toHaveBeenCalled();
      await mkdir(join(root, 'UnodeAi'));
      await poll();
      expect(loader.state).toEqual({ kind: 'unmanaged' });
      expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['acl', 'acl']);
      runner.mockClear();
      for (let i = 0; i < 24; i++) await poll();
      expect(runner).not.toHaveBeenCalled();
      await writeFile(policyPathUnder(root), bytes);
      await poll();
      expect(loader.state).toMatchObject({ kind: 'verified', policy });
      expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['acl', 'acl']);
    } finally { stop(); vi.useRealTimers(); }
  });

  it('bounds unchanged managed polls to two runner calls per minute and verifies retained removal', async () => {
    await mkdir(join(root, 'UnodeAi'));
    await writeFile(policyPathUnder(root), bytes);
    let protectedAcl = true;
    const runner = fixtureRunner(() => protectedAcl);
    const { loader, stop, poll } = await watchFixture(runner);
    try {
      expect(loader.state).toMatchObject({ kind: 'verified', policy });
      runner.mockClear();
      for (let minute = 0; minute < 2; minute++) {
        for (let i = 0; i < 11; i++) await poll();
        expect(runner).toHaveBeenCalledTimes(minute * 2);
        await poll();
        expect(runner).toHaveBeenCalledTimes((minute + 1) * 2);
      }
      protectedAcl = false;
      await rm(policyPathUnder(root));
      await poll();
      expect(loader.state).toMatchObject({ kind: 'retained', policy });
      runner.mockClear();
      protectedAcl = true; // Synthetic parent protection recovers without a chain identity change.
      for (let i = 0; i < 10; i++) await poll();
      expect(loader.state).toMatchObject({ kind: 'retained', policy });
      expect(runner).not.toHaveBeenCalled();
      await poll();
      expect(loader.state).toEqual({ kind: 'unmanaged' });
      expect(runner).toHaveBeenCalledTimes(2);
      runner.mockClear();
      for (let i = 0; i < 24; i++) await poll();
      expect(runner).not.toHaveBeenCalled();
    } finally { stop(); vi.useRealTimers(); }
  });

  it('reprobes a present file on the next poll when synthetic ACL ChangeTime changes', async () => {
    await mkdir(join(root, 'UnodeAi'));
    const file = policyPathUnder(root);
    await writeFile(file, bytes);
    let protectedAcl = true;
    const runner = fixtureRunner(() => protectedAcl);
    const { loader, stop, poll } = await watchFixture(runner);
    const { lstat: originalLstat } = await vi.importActual<typeof fs>('node:fs/promises');
    const lstat = vi.mocked(fs.lstat);
    try {
      expect(loader.state).toMatchObject({ kind: 'verified', policy });
      runner.mockClear();
      await poll();
      expect(runner).not.toHaveBeenCalled();
      // Model Windows ChangeTime changing on ACL edits. No real ACL, ownership,
      // file content or mtime is changed; only fixture lstat metadata is adjusted.
      lstat.mockImplementation(async (...args) => {
        const stat = await originalLstat(...args);
        if (args[0] === file && 'ctimeNs' in stat) stat.ctimeNs += 1n;
        return stat;
      });
      protectedAcl = false;
      await poll();
      expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['acl']);
      expect(loader.state).toMatchObject({ kind: 'retained', policy });
    } finally { lstat.mockImplementation(originalLstat); stop(); vi.useRealTimers(); }
  });

  it('runs only the reviewed helper from a synthetic installed root', async () => {
    const applicationRoot = join(root, 'installed-extension');
    const scriptDir = join(applicationRoot, 'resources', 'admin-policy');
    await mkdir(scriptDir, { recursive: true });
    const script = join(scriptDir, 'ReadAdminPolicyAcl.ps1');
    await writeFile(script, helper, 'utf8');
    await mkdir(join(root, 'UnodeAi'));
    await writeFile(policyPathUnder(root), bytes);
    const runner = fixtureRunner();
    const loader = new AdminPolicyLoader(windowsAdminPolicyAdapter(applicationRoot, runner));
    expect(await loader.refresh()).toMatchObject({ kind: 'verified', policy });
    expect(runner.mock.calls.map(([, args]) => args[4])).toEqual(
      runner.mock.calls.map(() => framedHelper()));
    runner.mockClear();
    await writeFile(script, helper + ' ', 'utf8');
    const tampered = new AdminPolicyLoader(windowsAdminPolicyAdapter(applicationRoot, runner));
    expect(await tampered.refresh()).toMatchObject({ kind: 'unverifiable', outcome: 'warn-only' });
    expect(runner).not.toHaveBeenCalled();
    await rm(script);
    const missing = new AdminPolicyLoader(windowsAdminPolicyAdapter(applicationRoot, runner));
    expect(await missing.refresh()).toMatchObject({ kind: 'unverifiable', outcome: 'warn-only' });
    expect(runner).not.toHaveBeenCalled();
  });

  it('reports absent and unmanaged with no policy file even when the ACL runner is blocked', async () => {
    await mkdir(join(root, 'UnodeAi'));
    const runner = blockedRunner();
    const adapter = windowsAdminPolicyAdapter(process.cwd(), runner);
    expect(await adapter.read()).toEqual({ kind: 'absent', verified: false });
    expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['folder', 'acl']);
    const [folderArgs, aclArgs] = runner.mock.calls.map(([, args]) => args);
    const fixedArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', framedHelper(), '-Operation'];
    expect(folderArgs).toEqual([...fixedArgs, 'folder']);
    expect(aclArgs).toEqual([...fixedArgs, 'acl', '-PathsBase64', expect.stringMatching(/^[A-Za-z0-9+/]+={0,2}$/)]);
    const paths = JSON.parse(Buffer.from(aclArgs[8], 'base64').toString('utf8'));
    expect(paths.slice(-2)).toEqual([root, join(root, 'UnodeAi')]);
    expect(aclArgs[4]).not.toContain(root);
    const loader = new AdminPolicyLoader(adapter);
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('failed folder lookup uses only synthetic fallback presence (file: %s)', async present => {
    await mkdir(join(root, 'UnodeAi'));
    if (present) await writeFile(policyPathUnder(root), bytes);
    const runner = vi.fn(async (_exe: string, _args: string[], _options: { timeout: number }) => {
      throw new Error('synthetic folder lookup failure');
    });
    const loader = new AdminPolicyLoader(windowsAdminPolicyAdapter(process.cwd(), runner));
    const state = await loader.refresh();
    if (present) expect(state).toMatchObject({ kind: 'unverifiable', outcome: 'warn-only' });
    else expect(state).toEqual({ kind: 'unmanaged' });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0][1][6]).toBe('folder');
    expect(runner.mock.calls[0][2].timeout).toBe(15_000);
    expect(state).not.toHaveProperty('policy');
    runner.mockClear();
    // Advance a monotonic clock well past the first retry deadline without
    // starting a watcher. Even then, decision reads must not retry.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 600_000);
    try {
      for (let i = 0; i < 8; i++) expect(await loader.refresh(i === 7)).toBe(state);
      expect(runner).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it('retries only on polls at 5 s, 30 s, 2 min, then every 10 min and caches success', async () => {
    await mkdir(join(root, 'UnodeAi'));
    await writeFile(policyPathUnder(root), bytes);
    let blocked = true;
    const working = fixtureRunner();
    const runner = vi.fn(async (exe: string, args: string[]) => {
      if (blocked) throw new Error('synthetic folder lookup failure');
      return working(exe, args);
    });
    const { loader, stop, poll } = await watchFixture(runner);
    try {
      expect(loader.state).toMatchObject({ kind: 'unverifiable', outcome: 'warn-only' });
      runner.mockClear();
      // Each failed attempt is followed by a delay measured from completion.
      for (const ticks of [1, 6, 24, 120, 120]) {
        for (let tick = 1; tick < ticks; tick++) {
          await poll();
          expect(runner).not.toHaveBeenCalled();
        }
        // Even an explicitly forced decision does not initiate a retry.
        await loader.refresh(true);
        expect(runner).not.toHaveBeenCalled();
        await poll();
        expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['folder']);
        runner.mockClear();
      }
      blocked = false;
      for (let tick = 1; tick < 120; tick++) {
        await poll();
        expect(runner).not.toHaveBeenCalled();
      }
      await poll();
      expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['folder', 'acl', 'acl']);
      expect(loader.state).toMatchObject({ kind: 'verified', policy });
      expect(loader.state).not.toHaveProperty('reason');
      runner.mockClear();
      blocked = true;
      // Once resolved, normal reads never look up the folder again, even
      // beyond the longest retry delay (ACL ownership rechecks are separate).
      for (let tick = 0; tick < 121; tick++) await poll();
      expect(runner.mock.calls.map(([, args]) => args[6])).not.toContain('folder');
    } finally { stop(); vi.useRealTimers(); }
  });

  it('reports a present fixture policy as unverifiable when the ACL runner is blocked', async () => {
    await mkdir(join(root, 'UnodeAi'));
    await writeFile(policyPathUnder(root), bytes);
    const runner = blockedRunner();
    const adapter = windowsAdminPolicyAdapter(process.cwd(), runner);
    expect(await adapter.read()).toMatchObject({ kind: 'unverifiable' });
    expect(runner.mock.calls.map(([, args]) => args[6])).toEqual(['folder', 'acl']);
  });
  it('checks unchanged absent and present identities without starting an adapter process per decision', async () => {
    let protectedAcl = true;
    const runner = fixtureRunner(() => protectedAcl);
    const loader = new AdminPolicyLoader(windowsAdminPolicyAdapter(process.cwd(), runner));
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
    const absentStarts = runner.mock.calls.length;
    for (let i = 0; i < 5; i++) expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
    expect(runner).toHaveBeenCalledTimes(absentStarts);
    await mkdir(join(root, 'UnodeAi'));
    await writeFile(policyPathUnder(root), bytes);
    expect(await loader.refresh()).toMatchObject({ kind: 'verified', policy });
    const presentStarts = runner.mock.calls.length;
    expect(presentStarts).toBeGreaterThan(absentStarts);
    for (let i = 0; i < 5; i++) expect(await loader.refresh()).toMatchObject({ kind: 'verified', policy });
    expect(runner).toHaveBeenCalledTimes(presentStarts);
    await writeFile(policyPathUnder(root), JSON.stringify({ ...policy, revision: 'fixture-next' }));
    expect(await loader.refresh()).toMatchObject({ kind: 'verified', policy: { revision: 'fixture-next' } });
    expect(runner.mock.calls.length).toBeGreaterThan(presentStarts);
    const changedStarts = runner.mock.calls.length;
    protectedAcl = false;
    expect(await loader.refresh(true)).toMatchObject({ kind: 'retained' });
    expect(runner.mock.calls.length).toBeGreaterThan(changedStarts);
    protectedAcl = true;
    expect(await loader.refresh(true)).toMatchObject({ kind: 'verified' });
    await rm(policyPathUnder(root));
    expect(await loader.refresh()).toEqual({ kind: 'unmanaged' });
    expect(runner.mock.calls.filter(([, args]) => args[6] === 'folder')).toHaveLength(1);
  });
});
