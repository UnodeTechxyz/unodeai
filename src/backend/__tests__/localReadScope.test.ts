import * as path from 'path';
import { homedir, tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTemporaryFolders, temporaryFolder } from './pathSafetyFixtures';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import { TASK_TIMING_CHANNEL } from '../../observability/TaskTiming';
import {
  LOCAL_READ_SCOPE_GRANT_ACTION,
  localReadRootsForScope,
  fullFileAccessGuidance,
  localReadScopeGuidance,
  isImpliedLocalReadRoot,
  offerLocalReadScopeRecovery,
  SessionLocalReadScopeConsent,
  type LocalReadScopePrompt,
} from '../localReadScope';
import {
  AttentionSignal, blockingPrompt, installAttentionSignal, localReadAttentionKey, untimedPrompt,
} from '../../views/attentionSignal';

// Keep profile checks in a disposable fixture, rather than depending on a real user's profile.
const profile = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => profile.home,
}));
let profileRoot: string;
beforeAll(async () => {
  profileRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'unode-synthetic-profile-')));
  profile.home = path.join(profileRoot, 'profile');
  await mkdir(profile.home);
});
afterAll(async () => { await rm(profileRoot, { recursive: true, force: true }); });

it('keeps a missing-parent file separate from an explicitly selected ancestor grant', async () => {
  const root = await mkdtemp(path.join(profileRoot, 'temp-'));
  const file = path.join(root, 'icii_cp', 'show.py');
  const consent = new SessionLocalReadScopeConsent(async () => false);
  const owner = { requestId: 'missing-parent', isCurrent: () => true };
  const choose = vi.fn(async () => ({ permission: 'read' as const, lifetime: 'request' as const }));
  await expect(consent.requestPathAccess(file, owner, choose)).resolves.toBeUndefined();
  expect(choose).not.toHaveBeenCalled();
  expect(consent.listPathAccess()).toEqual([]);
  const explicit = vi.fn(async (_named: string, _target: { realPath: string }) => choose());
  expect((await consent.requestPathAccess(file, owner, choose, explicit))?.target.realPath).toBe(root);
  expect(explicit).toHaveBeenCalledWith(file, expect.objectContaining({ kind: 'directory', realPath: root }));
});

it('invalidates an exact-file picker if its parent is moved and replaced before selection', async () => {
  const root = await mkdtemp(path.join(profileRoot, 'temp-'));
  const parent = path.join(root, 'icii_cp');
  const file = path.join(parent, 'show.py');
  await mkdir(parent);
  const consent = new SessionLocalReadScopeConsent(async () => false);
  const timing = channel(TASK_TIMING_CHANNEL);
  const marks: Array<{ event: string; elapsedMs: number }> = [];
  const sample = (mark: unknown) => marks.push(mark as typeof marks[number]);
  timing.subscribe(sample);
  try {
    const choice = await consent.requestPathAccess(file, { requestId: 'moved-parent', isCurrent: () => true }, async target => {
      expect(target).toMatchObject({ kind: 'file', realPath: file });
      await rename(parent, path.join(root, 'moved'));
      await mkdir(parent);
      return { permission: 'read', lifetime: 'request' };
    });
    expect(choice).toBeUndefined();
    expect(consent.listPathAccess()).toEqual([]);
    expect(marks.map(mark => mark.event)).toEqual([
      'access-validation-start', 'access-validation-end', 'picker-open', 'picker-close',
      'access-validation-start', 'access-validation-end',
    ]);
    const ms = (a: number, b: number) => (marks[b].elapsedMs - marks[a].elapsedMs).toFixed(2);
    process.stdout.write(`S4 access validation=${ms(0, 1)}ms picker=${ms(2, 3)}ms revalidation=${ms(4, 5)}ms\n`);
  } finally { timing.unsubscribe(sample); }
});

describe('A9 profile roots require existing discovery consent', () => {
  it('does not imply home, its ancestors or conventional multi-user containers', () => {
    let root = homedir();
    for (;;) { expect(isImpliedLocalReadRoot(root), root).toBe(false); const parent = path.dirname(root); if (parent === root) break; root = parent; }
    const volume = path.parse(homedir()).root;
    expect(isImpliedLocalReadRoot(path.join(volume, 'Users'))).toBe(false);
    if (path.sep === '/') expect(isImpliedLocalReadRoot(path.join(volume, 'home'))).toBe(false);
  });
  it('distinguishes workspace directly under home, deeper under home and outside home', async () => {
    const direct = path.join(homedir(), 'unode-a9-project'); const deeper = path.join(homedir(), 'unode-a9-projects', 'app');
    const outside = path.join(profileRoot, 'outside', 'app');
    for (const folder of [direct, deeper, outside]) await mkdir(folder, { recursive: true });
    expect(isImpliedLocalReadRoot(localReadRootsForScope('parent', direct, true)[0])).toBe(false);
    expect(localReadScopeGuidance('parent', direct, true)).toContain('not granted yet');
    expect(isImpliedLocalReadRoot(localReadRootsForScope('parent', deeper, true)[0])).toBe(true);
    expect(isImpliedLocalReadRoot(localReadRootsForScope('parent', outside, true)[0])).toBe(true);
  });
  it('asks once for home, suppresses a declined retry and keeps an explicit later grant', async () => {
    const asked: string[] = []; let allow = false;
    const consent = new SessionLocalReadScopeConsent(async root => { asked.push(root); return allow; }, undefined, { autoGrant: isImpliedLocalReadRoot });
    consent.beginUserRequest(); expect(await consent.ensure(homedir())).toBe(false); expect(await consent.ensure(homedir())).toBe(false); expect(asked).toHaveLength(1);
    allow = true; consent.beginUserRequest(); expect(await consent.ensure(homedir())).toBe(true); expect(await consent.ensure(homedir())).toBe(true); expect(asked).toHaveLength(2);
  });
  it('new Ask requires a real folder decision even after another route used implied discovery', async () => {
    const root = path.resolve('parent');
    const asked: string[] = [];
    const consent = new SessionLocalReadScopeConsent(async target => { asked.push(target); return true; }, undefined,
      { autoGrant: () => true });
    expect(await consent.ensure(root)).toBe(true);
    expect(consent.isGranted(root, false)).toBe(false);
    const approve = () => consent.ensure(root, undefined, false);
    expect(await Promise.all([approve(), approve()])).toEqual([true, true]);
    expect(consent.isGranted(root, false)).toBe(true);
    expect(await approve()).toBe(true);
    expect(asked).toEqual([root]);
  });
});

describe('localReadRootsForScope', () => {
  const workspace = path.join(path.parse(process.cwd()).root, 'work', 'unode');

  it('keeps the workspace-only boundary when selected or unknown', () => {
    expect(localReadRootsForScope('workspace', workspace, true)).toEqual([]);
    expect(localReadRootsForScope(undefined, workspace, true)).toEqual([]);
  });

  it('adds only the immediate parent for sibling-project discovery', () => {
    expect(localReadRootsForScope('parent', workspace, true)).toEqual([path.dirname(workspace)]);
  });

  it('adds the current filesystem volume only after Workspace Trust', () => {
    expect(localReadRootsForScope('volume', workspace, true)).toEqual([path.parse(workspace).root]);
    expect(localReadRootsForScope('parent', workspace, false)).toEqual([]);
    expect(localReadRootsForScope('volume', workspace, false)).toEqual([]);
  });

  it('coalesces concurrent decisions, latches a decline for the request, and re-asks on a new user request', async () => {
    const requests: string[] = [];
    const consent = new SessionLocalReadScopeConsent(async (root) => {
      requests.push(root);
      return requests.length > 1;
    });
    const root = path.dirname(workspace);

    consent.beginUserRequest();
    await expect(Promise.all([consent.ensure(root), consent.ensure(root)])).resolves.toEqual([false, false]);
    await expect(consent.ensure(root)).resolves.toBe(false);
    consent.beginUserRequest();
    await expect(consent.ensure(root)).resolves.toBe(true);
    await expect(consent.ensure(root)).resolves.toBe(true);
    expect(requests).toEqual([root, root]);
    expect(consent.list()).toEqual([{ absoluteRoot: root, status: 'granted' }]);
  });

  it('gives each agent that waits on the one prompt its own wait, and none to a root already decided', async () => {
    let answer: (allowed: boolean) => void = () => {};
    const consent = new SessionLocalReadScopeConsent(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const root = path.dirname(workspace);
    const waits: string[] = [];
    const waitingFor = (agent: string) => async <T>(wait: () => PromiseLike<T>): Promise<T> => {
      waits.push(`${agent} waits`);
      try {
        return await wait();
      } finally {
        waits.push(`${agent} done`);
      }
    };

    consent.beginUserRequest();
    const pm = consent.ensure(root, waitingFor('pm'));
    const dev = consent.ensure(root, waitingFor('dev'));
    await Promise.resolve();
    await Promise.resolve();
    // One prompt is open and both agents are waiting on it.
    expect(waits).toEqual(['pm waits', 'dev waits']);
    answer(true);
    await expect(Promise.all([pm, dev])).resolves.toEqual([true, true]);
    expect(waits.slice().sort()).toEqual(['dev done', 'dev waits', 'pm done', 'pm waits']);

    // The root is granted: nobody waits for a person now, so no clock is paused.
    waits.length = 0;
    await expect(consent.ensure(root, waitingFor('qa'))).resolves.toBe(true);
    expect(waits).toEqual([]);
  });

  it('fails closed without recording a decision or re-spamming a failed dialog in the same request', async () => {
    let attempts = 0;
    const consent = new SessionLocalReadScopeConsent(async () => {
      attempts++;
      throw new Error('window unavailable');
    });

    consent.beginUserRequest();
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    expect(attempts).toBe(1);
    expect(consent.list()).toEqual([]);
    consent.beginUserRequest();
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    expect(attempts).toBe(2);
    expect(consent.list()).toEqual([]);
  });

  it('shows one modal and one recovery notice per root across a coordinator and its delegates', async () => {
    let prompts = 0;
    let notices = 0;
    const consent = new SessionLocalReadScopeConsent(
      async () => { prompts++; return false; },
      () => { notices++; },
    );

    consent.beginUserRequest();
    // Coordinator, delegate one, and delegate two all share the current top-level user-request epoch.
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    expect({ prompts, notices }).toEqual({ prompts: 1, notices: 1 });

    consent.beginUserRequest();
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    expect({ prompts, notices }).toEqual({ prompts: 2, notices: 2 });
  });

  it('binds the recovery action to the declined root and grants it for the session', async () => {
    const requests: string[] = [];
    let recovery: { root: string; grant: () => Promise<boolean> } | undefined;
    const consent = new SessionLocalReadScopeConsent(
      async (root) => {
        requests.push(root);
        return requests.length > 1;
      },
      (root, grant) => { recovery = { root, grant }; },
    );
    const root = path.dirname(workspace);

    consent.beginUserRequest();
    await expect(consent.ensure(root)).resolves.toBe(false);
    expect(recovery).toBeDefined();
    expect(recovery!.root).toBe(root);
    await expect(recovery!.grant()).resolves.toBe(true);
    await expect(consent.ensure(root)).resolves.toBe(true);
    expect(requests).toEqual([root, root]);
  });

  it('offers the named recovery action for the refused root and runs only that bound grant', async () => {
    const root = path.dirname(workspace);
    const notices: Array<{ message: string; action: string }> = [];
    let grants = 0;

    await expect(offerLocalReadScopeRecovery(
      root,
      async () => { grants++; return true; },
      async (message, action) => {
        notices.push({ message, action });
        return action;
      },
    )).resolves.toBe(true);

    expect(notices).toEqual([{ message: expect.stringContaining(root), action: LOCAL_READ_SCOPE_GRANT_ACTION }]);
    expect(grants).toBe(1);
  });

  it('revokes a grant before the next call and permits a later user request to re-ask', async () => {
    const decisions = [true, false];
    let attempts = 0;
    const consent = new SessionLocalReadScopeConsent(async () => {
      attempts++;
      return decisions.shift() ?? false;
    });

    consent.beginUserRequest();
    await expect(consent.ensure(workspace)).resolves.toBe(true);
    await expect(consent.ensure(workspace)).resolves.toBe(true);
    expect(attempts).toBe(1);
    expect(consent.revoke(workspace)).toBe(true);
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    expect(attempts).toBe(1);
    consent.beginUserRequest();
    await expect(consent.ensure(workspace)).resolves.toBe(false);
    expect(attempts).toBe(2);
    expect(consent.list()).toEqual([{ absoluteRoot: path.resolve(workspace), status: 'declined' }]);
  });
});

// v0.9.88 §5.11: the prompt learns which appearance it is, so the attention sound keys on root + epoch.
describe('local read scope attention appearances', () => {
  const root = path.join(path.parse(process.cwd()).root, 'work');

  it('sounds once for agents coalescing in one request and again when the next request asks after a decline', async () => {
    const played: string[] = [];
    installAttentionSignal(new AttentionSignal({ enabled: () => true, play: (id) => { played.push(id); return 'sidebar'; }, log: () => {} }));
    try {
      const prompts: LocalReadScopePrompt[] = [];
      const consent = new SessionLocalReadScopeConsent((absoluteRoot, prompt) => {
        prompts.push(prompt);
        return Promise.resolve(blockingPrompt(
          prompt.userInitiated ? undefined : localReadAttentionKey(absoluteRoot, prompt.epoch),
          () => Promise.resolve(false),
          untimedPrompt('each waiting agent times its own wait'),
        ));
      });
      consent.beginUserRequest();
      await Promise.all([consent.ensure(root), consent.ensure(root), consent.ensure(root)]);
      await consent.ensure(root);
      expect(prompts).toEqual([{ epoch: 1, userInitiated: false }]);
      expect(played).toHaveLength(1);

      consent.beginUserRequest();
      await consent.ensure(root);
      expect(prompts.at(-1)).toEqual({ epoch: 2, userInitiated: false });
      expect(played).toHaveLength(2);

      // A grant the user asks for from the recovery notice or the Security panel is a dialog they opened.
      await consent.requestGrant(root);
      expect(prompts.at(-1)).toEqual({ epoch: 2, userInitiated: true });
      expect(played).toHaveLength(2);
    } finally {
      installAttentionSignal(undefined);
    }
  });
});

describe('localReadScopeGuidance (v0.9.89 field fix)', () => {
  let root: string;
  beforeAll(async () => {
    root = path.join(await realpath(await temporaryFolder('unode-local-guidance-')), 'app');
    await mkdir(root);
  });
  afterAll(removeTemporaryFolders);

  it('names nothing for the workspace scope or an untrusted workspace', () => {
    expect(localReadScopeGuidance('workspace', root, true)).toBe('');
    expect(localReadScopeGuidance('parent', root, false)).toBe('');
    expect(localReadScopeGuidance('parent', undefined, true)).toBe('');
  });

  it('names the canonical parent or volume root; v0.9.99: the parent is readable, the volume still asks', () => {
    const parent = localReadScopeGuidance('parent', root, true);
    expect(parent).toContain(path.dirname(root));
    expect(parent).not.toMatch(/not granted yet/);
    expect(parent).toMatch(/the user is told the first time/);
    expect(localReadScopeGuidance('volume', root, true)).toMatch(/not granted yet/);
    // v0.9.100 (field, 4523a765): a write outside can be granted, so the guidance no longer says it never can.
    expect(parent).toMatch(/Writes and deletes stay in your working folder unless the user grants access to an outside path/);
    expect(parent).not.toMatch(/stay confined/);
    const volume = localReadScopeGuidance('volume', root, true);
    expect(volume).toContain(path.parse(root).root);
    expect(volume).toMatch(/whole volume/);
  });
});

describe('fullFileAccessGuidance (v0.9.100 S5, S6)', () => {
  it('tells an agent on host file tools that it can read and write outside, and replaces the old statement', () => {
    for (const backend of ['openai-compat', 'claude']) {
      const text = fullFileAccessGuidance(backend);
      expect(text).toContain('Full access is on for you now');
      expect(text).toContain('replaces any statement that you can only work inside your workspace root');
      expect(text).toContain('can read and write outside your working folder');
      expect(text).toContain('Plan is still read only');
      expect(text).toContain('a task scope still limits you');
      expect(text).not.toMatch(/stay confined/);
    }
  });

  it('promises native Codex reads only, because its writes follow its own permission setting', () => {
    const text = fullFileAccessGuidance('codex');
    expect(text).toContain('Your writes follow your Codex permission setting');
    expect(text).not.toContain('read and write outside');
  });
});

describe('v0.9.99 B3: the parent folder is read without a question; a volume and a revoke still ask', () => {
  let parent: string;
  let volume: string;
  beforeAll(async () => {
    parent = await realpath(await temporaryFolder('unode-local-discovery-'));
    volume = path.parse(parent).root;
  });
  afterAll(removeTemporaryFolders);
  function gate() {
    const asked: string[] = [];
    const told: string[] = [];
    const consent = new SessionLocalReadScopeConsent(
      async (root) => { asked.push(root); return false; },
      undefined,
      { autoGrant: isImpliedLocalReadRoot, onAutoGranted: (root) => told.push(root) },
    );
    consent.beginUserRequest();
    return { consent, asked, told };
  }

  it('grants the parent folder at its first read, tells the person once, and asks nothing', async () => {
    const { consent, asked, told } = gate();
    await expect(Promise.all([consent.ensure(parent), consent.ensure(parent)])).resolves.toEqual([true, true]);
    await expect(consent.ensure(parent)).resolves.toBe(true);
    expect(asked).toEqual([]);
    expect(told).toEqual([parent]);
    expect(consent.list()).toEqual([{ absoluteRoot: parent, status: 'granted' }]);
  });

  it('keeps the question for a whole volume, which can hold other projects and profiles', async () => {
    const { consent, asked, told } = gate();
    expect(isImpliedLocalReadRoot(volume)).toBe(false);
    await expect(consent.ensure(volume)).resolves.toBe(false);
    expect(asked).toEqual([volume]);
    expect(told).toEqual([]);
  });

  it('a revoke survives a new request: the parent is asked about again instead of re-granted', async () => {
    const { consent, asked, told } = gate();
    await expect(consent.ensure(parent)).resolves.toBe(true);
    expect(consent.revoke(parent)).toBe(true);
    consent.beginUserRequest();
    await expect(consent.ensure(parent)).resolves.toBe(false);
    expect(asked).toEqual([parent]);
    expect(told).toEqual([parent]);
  });
});
