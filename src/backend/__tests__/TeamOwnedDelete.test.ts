import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { commandApprovalWithReview, deleteFolderQueue, type ApprovalRoute } from '../../security/ApprovalRouting';
import { prepareApprovalReviewPayload } from '../../security/ApprovalReview';
import { CommandPolicy } from '../CommandPolicy';
import { commandShellIdentity } from '../CommandShell';
import { decideCommandPermission } from '../commandPermission';
import { gateShellCommand, prepareDeleteFolder, type CommandApprover } from '../ShellCommandGate';
import { TeamFileActivity } from '../TemporaryFolders';
import { prepareTaskTemporaryFolder, recoverTaskTemporaryFolder } from '../TaskTemporaryFolder';
import { CodexBackend } from '../CodexBackend';
import { APPROVAL_EXPIRED_NOTE } from '../WebAccessPolicy';

vi.mock('vscode', () => ({}));

function folderGrants(route: ApprovalRoute, current: () => boolean = () => true) {
  const grants = new Set<string>();
  const queues = new Map<string, ReturnType<typeof deleteFolderQueue>>();
  route.deleteFolder = key => {
    const wait = queues.get(key) ?? deleteFolderQueue();
    queues.set(key, wait);
    return { current, wait, remembered: () => grants.has(key), remember: () => { if (current()) grants.add(key); } };
  };
  return grants;
}

async function fixture() {
  const fixtureRoot = join('tmp', 'own-files-tests');
  await fs.mkdir(fixtureRoot, { recursive: true });
  const root = await fs.realpath(await fs.mkdtemp(join(fixtureRoot, 'project-')));
  const scope = { workspaceRoots: [root], writeRoots: [root] };
  const reviewer = vi.fn<ApprovalRoute['reviewer']>(async () => ({ decision: 'ask', reason: 'Look at the fixture.' }));
  const human = vi.fn<CommandApprover>(async () => ({ allow: false }));
  const task = { requestId: 'fixture', taskMessages: [{ requestId: 'fixture', at: 1, text: 'Clean up the fixtures.' }],
    applyDecision: vi.fn(decision => decision) };
  const route: ApprovalRoute = { reviewer, taskContext: () => task };
  const policy = new CommandPolicy('all');
  const shell = commandShellIdentity('bash', 'native-provider-command');
  const gate = (command: string, backend: 'api' | 'claude' = 'api', signal?: AbortSignal, useTeamReview = true) => {
    const requestApproval = commandApprovalWithReview({ backend, route, mayReview: () => true,
      mayUseDeleteReview: () => useTeamReview, captureCurrent: () => () => true, human, timeoutMs: () => 5000 });
    return backend === 'api' ? gateShellCommand({ command, cwd: root, roots: [root], shell,
      commandPolicy: policy, ordinaryDeleteScope: scope, source: 'model', requestApproval, signal })
      : decideCommandPermission('Bash', { command }, { cwd: root, deleteReviewCwd: root, roots: [root],
        policy, ordinaryDeleteScope: scope, requestApproval, signal });
  };
  return { root, scope, reviewer, human, route, policy, shell, gate };
}

it.each(['api', 'claude'] as const)('keeps the silent delete proof inside the task folder on %s', async backend => {
  const { root, route, gate, human, reviewer } = await fixture();
  const activity = new TeamFileActivity();
  const own = prepareTaskTemporaryFolder(root, 'my-task', [root])!;
  route.taskTemporaryFolder = () => own;
  route.teamFileActivity = () => activity;
  const operand = './.unode/tmp/' + own.root.split(/[\\/]/).at(-1);
  await fs.mkdir(join(own.root, 'scratch'));
  activity.begin('worker');
  await new Promise(resolve => setTimeout(resolve, 25));
  await fs.writeFile(join(root, 'made.txt'), 'made by the team');

  const allowed = backend === 'api' ? { ok: true } : { behavior: 'allow' };
  expect(await gate(`rm -rf ${operand}/scratch ${operand}/missing`, backend, undefined, false)).toMatchObject(allowed);
  expect(human).not.toHaveBeenCalled();
  expect(reviewer).not.toHaveBeenCalled();

  reviewer.mockResolvedValueOnce({ decision: 'allow' });
  expect(await gate(`mkdir -p ${operand}/new; rm -rf ${operand}/scratch`, backend)).toMatchObject(allowed);
  expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ ownTemporaryDeleteTargets: true }) }));
  expect(human).not.toHaveBeenCalled();

  await gate(`rm -rf ${operand}/scratch made.txt`, backend);
  expect(human.mock.calls.length + reviewer.mock.calls.length).toBeGreaterThan(1);

  await fs.rename(own.root, own.root + '-previous');
  await fs.mkdir(own.root);
  const copied = join(own.root, 'copied.txt');
  await fs.writeFile(copied, 'copied into the replacement');
  const old = new Date(2000, 0, 1);
  await fs.utimes(copied, old, old);
  await new Promise(resolve => setTimeout(resolve, 25));
  expect((await recoverTaskTemporaryFolder(own, activity))?.recovered.identity).not.toBe(own.identity);
  expect(await gate(`rm -f ${operand}/copied.txt`, backend)).toMatchObject(allowed);
});

it.each(['api', 'claude'] as const)('point 5: %s needs one folder decision for 30 older files', async backend => {
  const { root, gate, human, reviewer, route, policy } = await fixture();
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const folder = join(root, 'drafts');
  await fs.mkdir(folder);
  for (let i = 0; i < 30; i++) await fs.writeFile(join(folder, `old-${i}.txt`), 'fixture');
  const queues = new Map<string, ReturnType<typeof deleteFolderQueue>>();
  let grant = new Set<string>();
  let generation = 0;
  route.deleteFolder = key => {
    const held = generation, revision = policy.approvalRevision;
    const current = () => held === generation && revision === policy.approvalRevision;
    const wait = queues.get(key) ?? deleteFolderQueue();
    queues.set(key, wait);
    return { current, wait, remembered: () => grant.has(key), remember: () => { if (current()) grant.add(key); } };
  };
  human.mockResolvedValueOnce({ allow: true }).mockResolvedValueOnce({ allow: true, rememberDeleteFolder: true });
  // A bare literal file delete already passes the ordinary-file gate. This shape
  // reaches the existing approval route while naming exactly one delete target.
  await fs.writeFile(join(root, 'notes.txt'), 'fixture');
  const after = ['&& git status', '; cat notes.txt', '&& npm test'];
  const command = (i: number) => `rm -rf drafts/old-${i}.txt ${after[i % after.length]}`;
  await gate(command(0), backend); // Allow once does not create a grant.
  expect(grant.size).toBe(0);
  for (let i = 0; i < 30; i++) {
    const result = await gate(command(i), backend);
    expect('ok' in result ? result.ok : result.behavior === 'allow', command(i)).toBe(true);
  }
  expect(human).toHaveBeenCalledTimes(2);
  expect(human.mock.calls[1][1].deleteFolder).toMatchObject({ folder, paths: [join(folder, 'old-0.txt')] });
  expect(reviewer.mock.calls.length).toBeLessThanOrEqual(2);
  expect(grant.size).toBe(1);
  generation++;
  grant = new Set();
  await gate(command(29), backend);
  expect(human).toHaveBeenCalledTimes(3);
});

it('point 5: the proof requires existing direct files, one physical folder and a safe remainder', async () => {
  const { root, shell, scope, policy } = await fixture();
  for (const dir of ['first/drafts/sub', 'second/drafts', 'secrets/nested']) await fs.mkdir(join(root, dir), { recursive: true });
  for (const file of ['old.txt', 'first/drafts/a.txt', 'first/drafts/b.txt', 'first/drafts/sub/child.txt', 'second/drafts/a.txt',
    'first/drafts/.env', 'secrets/nested/a.txt']) await fs.writeFile(join(root, file), 'fixture');
  const prove = (command: string) => prepareDeleteFolder(command, root, shell, scope, policy);
  const one = await prove('rm first/drafts/a.txt && echo done');
  expect(one?.paths).toEqual([join(root, 'first/drafts/a.txt')]);
  expect((await prove('rm first/drafts/a.txt first/drafts/b.txt'))?.key).toBe(one?.key);
  expect((await prove('ls && cd first; rm drafts/a.txt'))?.key).toBe(one?.key);
  expect((await prove('rm second/drafts/a.txt'))?.key).not.toBe(one?.key);
  await fs.symlink(join(root, 'first/drafts'), join(root, 'linked'), 'junction');
  for (const command of ['rm old.txt', 'rm first/drafts/missing.txt', 'rm -r first/drafts',
    'rm first/drafts/a.txt first/drafts/sub/child.txt', 'rm first/drafts/a.txt && git push',
    'npm test; rm first/drafts/a.txt', 'rm first/drafts/.env', 'rm secrets/nested/a.txt', 'rm linked/a.txt']) {
    expect(await prove(command), command).toBeUndefined();
  }
  await fs.rename(join(root, 'first/drafts'), join(root, 'first/old-drafts'));
  await fs.mkdir(join(root, 'first/drafts'));
  await fs.writeFile(join(root, 'first/drafts/a.txt'), 'replacement');
  expect(await one?.current()).toBe(false);
});

function codexFolderFixture({ root, route, policy }: Awaited<ReturnType<typeof fixture>>) {
  const human = vi.fn<NonNullable<ConstructorParameters<typeof CodexBackend>[2]>['requestApproval']>(
    async () => ({ allow: true, rememberDeleteFolder: true, noteOrigin: 'human' }));
  const backend = new CodexBackend({
    id: 'codex', name: 'Codex', role: 'reviewer', skill: '', model: 'gpt-test',
    provider: { providerId: 'codex', apiKeySecretName: 'FIXTURE' }, systemPrompt: '',
    autoApprove: true, allowedTools: ['read', 'write', 'execute'], backend: 'codex',
    workingDirectory: root, codexPermissionProfile: 'approve-for-me',
  }, undefined, { access: () => ({ trusted: true, restricted: false, readRoots: [root], writeRoots: [root] }),
    commandPolicy: policy, approvalReview: route, requestApproval: human });
  Object.assign(backend, { proc: {}, threadId: 'thread', turnId: 'turn', turnRun: {} });
  backend['turnRedirectState']().sandboxFailureSeen = true;
  const ask = (file: string, ended?: AbortSignal, body = 'rm -r ' + file) => {
    const executable = process.platform === 'win32'
      && join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = executable ? '"' + executable.replaceAll('\\', '\\\\') + '" -Command ' + body : "/bin/sh -c '" + body + "'";
    return backend['commandApproval']({ command, cwd: root, threadId: 'thread', turnId: 'turn', itemId: file,
      commandActions: [{ type: 'unknown', command: body }], availableDecisions: ['accept', 'decline'] }, false, false, () => !ended?.aborted, undefined, ended);
  };
  return { backend, human, ask };
}

it('point 5: Codex holds a folder decision to the native reply and rechecks the next delete', async () => {
  const f = await fixture();
  const { root, route, reviewer } = f;
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const folder = join(root, 'drafts');
  await fs.mkdir(folder);
  for (const name of ['a.txt', 'b.txt']) await fs.writeFile(join(folder, name), 'fixture');
  const grants = folderGrants(route);
  const { backend, human, ask } = codexFolderFixture(f);
  const first = await ask('drafts/a.txt', undefined, 'rm drafts/a.txt; echo done');
  expect(first.decision).toBe('accept');
  expect(human.mock.calls[0][0].deleteFolder?.paths).toEqual([join(folder, 'a.txt')]);
  expect(grants.size).toBe(0);
  const bound = backend['scopedApprovalReplies'].get(first);
  expect(await bound?.effectCurrent?.()).toBe(true);
  bound?.record();
  expect(grants.size).toBe(1);
  const reviews = reviewer.mock.calls.length;
  const next = await ask('drafts/b.txt', undefined, 'rm drafts/b.txt');
  expect(next.decision).toBe('accept');
  expect(human).toHaveBeenCalledTimes(1);
  expect(reviewer).toHaveBeenCalledTimes(reviews);
  const held = backend['scopedApprovalReplies'].get(next);
  expect(await held?.effectCurrent?.()).toBe(true);
  const outside = join(root, '..', 'point-five-outside.txt');
  const remainders = ['npm test', 'curl https://example.invalid/', 'git reset --hard'];
  for (const remainder of remainders) {
    reviewer.mockResolvedValueOnce({ decision: 'allow' });
    expect((await ask('drafts/b.txt', undefined, `rm drafts/b.txt; ${remainder}`)).decision, remainder).toBe('accept');
    expect(reviewer, remainder).toHaveBeenLastCalledWith(expect.objectContaining({
      facts: expect.objectContaining({ userAllowedDirectDeletesInFolder: folder }),
    }));
  }
  const writes = [`touch "${outside}"`];
  if (process.platform === 'win32') writes.push(`Set-Content "${outside}" fixture`);
  for (const command of writes) {
    const body = `rm drafts/b.txt; ${command}`;
    reviewer.mockResolvedValueOnce({ decision: 'allow' });
    expect((await ask('drafts/b.txt', undefined, body)).decision, command).toBe('accept');
    expect(reviewer, command).toHaveBeenLastCalledWith(expect.objectContaining({
      proposal: expect.objectContaining({ command: expect.stringContaining(body) }),
      facts: expect.objectContaining({ namedPaths: expect.arrayContaining([outside]) }),
    }));
    const facts = reviewer.mock.lastCall?.[0].facts;
    // The native PowerShell transport offers the outside folder. The POSIX wrapper's outer argv
    // contains the script as one argument, so only the already-held delete folder goes to the reviewer.
    if (process.platform === 'win32') {
      expect(facts, command).toHaveProperty('folderSuggestion', join(root, '..'));
      expect(facts, command).not.toHaveProperty('userAllowedDirectDeletesInFolder');
    } else {
      expect(facts?.folderSuggestion, command).toBeUndefined();
      expect(facts, command).toHaveProperty('userAllowedDirectDeletesInFolder', folder);
    }
  }
  expect(reviewer).toHaveBeenCalledTimes(reviews + remainders.length + writes.length);
  expect(human).toHaveBeenCalledTimes(1);
  await fs.rename(folder, join(root, 'old-drafts'));
  expect(await held?.effectCurrent?.()).toBe(false);
  const chat = vi.fn();
  backend.onEvent(chat);
  const expiredGrant = await held?.renew?.();
  const changed = 'Command not run: the files changed after review.';
  expect(expiredGrant?.decision).toBe('decline');
  expect(chat).toHaveBeenCalledWith(expect.objectContaining({ kind: 'runtime_notice', text: changed }));
  expect(backend['declineNotes'].get(expiredGrant!)).toMatchObject({ text: changed });
});

it('point 5: Codex delivers the expiry reason to the chat and the current turn', async () => {
  const f = await fixture();
  await fs.mkdir(join(f.root, 'drafts'));
  await fs.writeFile(join(f.root, 'drafts/a.txt'), 'fixture');
  folderGrants(f.route);
  const { ask, backend, human } = codexFolderFixture(f);
  human.mockResolvedValueOnce({ allow: false, noteOrigin: 'host', note: APPROVAL_EXPIRED_NOTE });
  const chat = vi.fn();
  backend.onEvent(chat);
  backend['proc'] = { stdin: { writable: true } } as typeof backend['proc'];
  const respond = vi.spyOn(backend, 'respond' as never).mockImplementation(() => {});
  const steer = vi.spyOn(backend, 'request' as never).mockResolvedValue(undefined);
  const response = await ask('drafts/a.txt');
  expect(human.mock.calls[0][0].deleteFolder).toBeDefined();
  backend['respondNativeApproval'](123, response);
  expect(respond).toHaveBeenCalledWith(123, { decision: 'decline' });
  expect(chat).toHaveBeenCalledWith(expect.objectContaining({ kind: 'runtime_notice', text: APPROVAL_EXPIRED_NOTE }));
  expect(steer).toHaveBeenCalledWith('turn/steer', expect.objectContaining({ expectedTurnId: 'turn',
    input: [expect.objectContaining({ text: APPROVAL_EXPIRED_NOTE })] }));
});

it.each(['api', 'claude'] as const)('point 5: %s reports access changed while the folder question was open', async kind => {
  const f = await fixture();
  execFileSync('git', ['init', '--quiet'], { cwd: f.root });
  await fs.mkdir(join(f.root, 'drafts'));
  await fs.writeFile(join(f.root, 'drafts/a.txt'), 'fixture');
  let current = true;
  folderGrants(f.route, () => current);
  f.human.mockImplementationOnce(async () => {
    current = false;
    return { allow: true, rememberDeleteFolder: true };
  });
  const outcome = await f.gate('rm -rf drafts/a.txt; echo done', kind);
  expect(f.human.mock.calls[0][1].deleteFolder).toBeDefined();
  expect(outcome).toMatchObject({ ...(kind === 'claude' ? { behavior: 'deny' } : { ok: false }),
    message: 'Command not run: the request or its permissions changed while you were deciding.' });
});

it('point 5: Codex checks the remainder after a folder choice arrives while waiting', async () => {
  const f = await fixture();
  await fs.mkdir(join(f.root, 'drafts'));
  await fs.writeFile(join(f.root, 'drafts/a.txt'), 'fixture');
  const grants = folderGrants(f.route);
  const getGrant = f.route.deleteFolder!;
  f.route.deleteFolder = key => ({ ...getGrant(key)!, wait: async () => { grants.add(key); return true; } });
  f.reviewer.mockResolvedValueOnce({ decision: 'ask', reason: 'Look at the fixture.' })
    .mockResolvedValueOnce({ decision: 'allow' });
  const { ask, human } = codexFolderFixture(f);
  const response = await ask('drafts/a.txt', new AbortController().signal, 'rm drafts/a.txt; npm test');
  expect(response.decision).toBe('accept');
  expect(f.reviewer).toHaveBeenCalledTimes(2);
  expect(f.reviewer).toHaveBeenLastCalledWith(expect.objectContaining({
    facts: expect.objectContaining({ userAllowedDirectDeletesInFolder: join(f.root, 'drafts') }),
  }));
  expect(human).not.toHaveBeenCalled();
});

it.each(['api', 'claude', 'codex'] as const)('point 5: %s serializes only matching folder proposals', async kind => {
  const f = await fixture();
  execFileSync('git', ['init', '--quiet'], { cwd: f.root });
  for (const dir of ['drafts', 'other', 'once', 'denied', 'changed', 'stopped']) {
    await fs.mkdir(join(f.root, dir));
    for (const file of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(join(f.root, dir, file), 'fixture');
  }
  let active = true;
  const stop = new AbortController();
  folderGrants(f.route, () => active);
  const enrolled = vi.fn();
  const findGrant = f.route.deleteFolder!;
  f.route.deleteFolder = key => {
    const grant = findGrant(key)!;
    return { ...grant, wait: (...args) => { enrolled(); return grant.wait(...args); } };
  };
  type Choice = { allow: boolean; rememberDeleteFolder?: boolean; noteOrigin: 'human' };
  const windows: Array<(choice: Choice) => void> = [];
  const prompt = () => new Promise<Choice>(resolve => windows.push(resolve));
  const codex = codexFolderFixture(f);
  codex.human.mockImplementation(prompt);
  f.human.mockImplementation(prompt);
  const ask = async (file: string) => {
    if (kind !== 'codex') {
      const decision = await f.gate('rm -rf ' + file + '; echo done', kind, stop.signal);
      return 'ok' in decision ? decision.ok : decision.behavior === 'allow';
    }
    const life = new AbortController();
    try {
      const response = await codex.ask(file, AbortSignal.any([life.signal, stop.signal]));
      const reply = codex.backend['scopedApprovalReplies'].get(response);
      if (response.decision !== 'accept' || reply && (!reply.current() || await reply.effectCurrent?.() === false)) return false;
      reply?.record();
      return true;
    } finally { life.abort(); }
  };
  const batch = (dir: string) => ['a.txt', 'b.txt', 'c.txt'].map(file => ask(dir + '/' + file));
  const click = (index: number, allow = true, rememberDeleteFolder = false) =>
    windows[index]({ allow, rememberDeleteFolder, noteOrigin: 'human' });
  const see = (count: number) => vi.waitFor(() => expect(windows).toHaveLength(count), { timeout: 4000 });

  const first = batch('drafts');
  await vi.waitFor(() => expect(enrolled).toHaveBeenCalledTimes(3), { timeout: 4000 });
  await see(1);
  const unrelated = ask('other/a.txt');
  await see(2);
  click(1);
  expect(await unrelated).toBe(true);
  click(0, true, true);
  expect(await Promise.all(first)).toEqual([true, true, true]);
  expect(windows).toHaveLength(2);

  const once = batch('once');
  await vi.waitFor(() => expect(enrolled).toHaveBeenCalledTimes(7), { timeout: 4000 });
  for (let index = 2; index < 5; index++) {
    await see(index + 1);
    click(index);
  }
  expect(await Promise.all(once)).toEqual([true, true, true]);

  const denied = batch('denied');
  await vi.waitFor(() => expect(enrolled).toHaveBeenCalledTimes(10), { timeout: 4000 });
  await see(6);
  click(5, false);
  await see(7);
  click(6, true, true);
  expect((await Promise.all(denied)).sort()).toEqual([false, true, true]);

  const granting = ask('changed/a.txt');
  await see(8);
  const waiting = ask('changed/b.txt');
  await vi.waitFor(() => expect(enrolled).toHaveBeenCalledTimes(12), { timeout: 4000 });
  await fs.rename(join(f.root, 'changed/b.txt'), join(f.root, 'changed/moved-b.txt'));
  click(7, true, true);
  expect(await granting).toBe(true);
  await see(9);
  click(8, false);
  expect(await waiting).toBe(false);

  const settled = vi.fn();
  const stopped = batch('stopped').map(result => result.then(value => { settled(value); return value; }));
  await vi.waitFor(() => expect(enrolled).toHaveBeenCalledTimes(15), { timeout: 4000 });
  await see(10);
  active = false;
  stop.abort();
  await vi.waitFor(() => expect(settled.mock.calls.filter(([value]) => value === false).length).toBeGreaterThanOrEqual(2));
  click(9, true, true);
  expect(await Promise.all(stopped)).toEqual([false, false, false]);
  expect(windows).toHaveLength(10);
}, 30000);

it.each(['api', 'claude', 'codex'] as const)('point 5: %s lets AI-approved commands proceed while a folder window is open', async kind => {
  const f = await fixture();
  await fs.mkdir(join(f.root, 'drafts'));
  for (const file of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(join(f.root, 'drafts', file), 'fixture');
  folderGrants(f.route);
  const codex = codexFolderFixture(f);
  const life = new AbortController();
  const ask = async (file: string) => {
    const body = `rm -rf drafts/${file}.txt; echo done`;
    if (kind === 'codex') return (await codex.ask('drafts/' + file + '.txt', life.signal)).decision === 'accept';
    const result = await f.gate(body, kind, life.signal);
    return 'ok' in result ? result.ok && !await result.revalidate?.() : result.behavior === 'allow';
  };
  f.reviewer.mockImplementation(async request => JSON.stringify(request.proposal).includes('a.txt')
    ? { decision: 'ask', reason: 'Look at the fixture.' } : { decision: 'allow' });
  let close: (answer: { allow: boolean }) => void = () => {};
  const prompt = () => new Promise<{ allow: boolean }>(resolve => { close = resolve; });
  const human = kind === 'codex' ? codex.human : f.human;
  human.mockImplementationOnce(prompt);
  const first = ask('a');
  try {
    await vi.waitFor(() => expect(human).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(kind === 'codex' ? codex.human.mock.calls[0][0].deleteFolder : f.human.mock.calls[0][1].deleteFolder).toBeDefined();
    const settled = vi.fn();
    for (const file of ['b', 'c']) void ask(file).then(settled);
    await vi.waitFor(() => expect(settled.mock.calls).toEqual([[true], [true]]), { timeout: 5000 });
    expect(f.reviewer).toHaveBeenCalledTimes(3);
    expect(human).toHaveBeenCalledOnce();
  } finally {
    close({ allow: false });
    life.abort();
    await first;
  }
}, 15000);

it.each(['api', 'claude', 'codex'] as const)('point 5: %s checks passwords and saves a folder decision after validation', async kind => {
  const f = await fixture();
  const folder = join(f.root, 'drafts');
  const a = join(folder, 'a.txt');
  await fs.mkdir(folder);
  for (const file of ['a.txt', 'b.txt']) await fs.writeFile(join(folder, file), 'fixture');
  const grant = folderGrants(f.route);
  const codex = codexFolderFixture(f);
  const ask = async (file: string, suffix: string) => {
    const body = `rm ${kind === 'codex' ? '-r' : '-rf'} drafts/${file}.txt${suffix}`;
    if (kind === 'codex') return (await codex.ask(file, undefined, body)).decision === 'accept';
    const result = await f.gate(body, kind);
    return 'ok' in result ? result.ok : result.behavior === 'allow';
  };
  f.human.mockImplementationOnce(async (_command, context) => {
    expect(context.deleteFolder).toBeUndefined();
    return { allow: false };
  });
  codex.human.mockImplementationOnce(async card => {
    expect(card.deleteFolder).toBeUndefined();
    return { allow: false };
  });
  expect(await ask('b', '; echo password=fixture-value')).toBe(false);
  expect(f.reviewer).toHaveBeenCalledOnce();
  const sent = JSON.stringify(f.reviewer.mock.calls.map(([request]) => prepareApprovalReviewPayload(request)));
  expect(sent).toContain('drafts/b.txt');
  expect(sent).not.toContain('fixture-value');
  expect(grant.size).toBe(0);

  const staleChoice = async () => {
    expect(grant.size).toBe(0);
    await fs.rename(a, join(folder, 'moved-a.txt'));
    return { allow: true, rememberDeleteFolder: true, noteOrigin: 'human' as const };
  };
  f.human.mockImplementationOnce(async (_command, context) => {
    expect(context.deleteFolder).toBeDefined();
    return staleChoice();
  });
  codex.human.mockImplementationOnce(async card => {
    expect(card.deleteFolder).toBeDefined();
    return staleChoice();
  }).mockResolvedValue({ allow: false });
  expect(await ask('a', '; echo done')).toBe(false);
  expect(grant.size).toBe(0);
});
