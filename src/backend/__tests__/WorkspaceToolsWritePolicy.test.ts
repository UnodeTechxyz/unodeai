import { AdminPolicyLoader } from '../../settings/AdminPolicyLoader';
import type { PolicyRead } from '../../settings/AdminPolicyAdapter';
import { installAdminPolicy, refreshAdminPolicy } from '../../settings/AuthoritySettings';
/*
 * v0.9.97 P2: the host's write, edit, patch and delete tools under the shared write policy, on a real file system
 * and, where the rule is about Git, a real repository. Each test names the rule it realises: review resolution §3
 * (deferred per-target evidence and its six-step order), file effects design §3 (dirty targets, not-yet-created
 * descendants) and handoff §4 (approval, then a per-target lock, then rechecks before the effect).
 */
import { spawnSync } from 'child_process';
import { realpathSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceTools, type WriteApprover } from '../WorkspaceTools';
import { FileWritePolicy, OWN_EFFECT_MAX_AGE_MS, type OverwriteDecisionRequest } from '../fileWritePolicy';
import { gitPathStatus } from '../gitPathStatus';
import { resolveEffectiveRoots } from '../folderAccess';
import type { ResolvedFileGrant } from '../../types';
import { removeTemporaryFolders, temporaryFolder } from './pathSafetyFixtures';
import { resolveAutonomyPolicy } from '../../settings/AutonomyPolicy';
import { createAgentCommandPolicy } from '../../host/claudeBackendComposition';
import { CommandPolicy, SAFE_COMMAND_TEMPLATES } from '../CommandPolicy';
import { gateShellCommand, type CommandApprovalContext } from '../ShellCommandGate';
import { BASH_SHELL } from './shellFixtures';

afterEach(removeTemporaryFolders);

const linkKind = process.platform === 'win32' ? 'junction' : 'dir';

async function folder(prefix = 'unode-p2-tools-'): Promise<string> {
  return realpathSync.native(await temporaryFolder(prefix));
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', ['-c', 'user.email=p2@example.invalid', '-c', 'user.name=P2', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
}

async function repository(files: Record<string, string>): Promise<string> {
  const root = await folder('unode-p2-repo-');
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  return root;
}

/**
 * One host: the real Git probe, editors whose unsaved files the test lists, requests the test starts and ends, a
 * clock it moves, records kept in memory, and the person's decisions answered by `decide`.
 */
function host(options: { decide?: (request: OverwriteDecisionRequest) => Promise<'once' | 'deny'> } = {}) {
  const state = {
    dirty: [] as string[],
    request: 'r1',
    running: new Set<string>(),
    now: 5_000_000,
    stored: undefined as unknown,
    decisions: [] as OverwriteDecisionRequest[],
    notices: [] as string[],
  };
  const policyHost = {
    workspaceId: () => 'workspace',
    dirtyEditorPaths: () => state.dirty,
    gitPath: gitPathStatus,
    isRequestRunning: (id: string) => state.running.has(id),
    ownEffects: { load: () => state.stored, save: (records: unknown) => { state.stored = records; } },
    now: () => state.now,
  };
  let policy = new FileWritePolicy(policyHost);
  const agent = () => policy.forAgent({
    agentId: 'dev',
    requestId: () => state.request,
    notice: message => state.notices.push(message),
    decide: async (request) => {
      state.decisions.push(request);
      return options.decide ? options.decide(request) : 'once';
    },
  });
  return {
    state,
    agent,
    /** A new extension host on the same workspace storage: records stay, what requests read is gone. */
    restart: () => { policy = new FileWritePolicy(policyHost); },
  };
}

function toolsFor(root: string, h: ReturnType<typeof host>, options: {
  ask?: boolean;
  approve?: WriteApprover;
  trusted?: () => boolean;
  fileGrants?: { read: ResolvedFileGrant[]; write: ResolvedFileGrant[] };
} = {}): WorkspaceTools {
  const tools = new WorkspaceTools(
    root, new Set(['read', 'write']), 'dev',
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    () => options.ask ?? false, options.approve,
    undefined, undefined, undefined, [], options.trusted ?? (() => true),
    undefined, undefined, undefined, undefined, undefined, undefined, options.fileGrants,
  );
  tools.setFileWrites(h.agent());
  return tools;
}

describe('host write tools: Git, non-Git and unsaved editors (review resolution §3)', () => {
  it('keeps the host approval expiry distinct from a human denial and makes no file change', async () => {
    const root = await folder();
    const tools = toolsFor(root, host(), { ask: true, approve: async () => 'expired' });
    const result = await tools.run('write_file', { path: 'not-written.txt', content: 'fixture' });
    expect(result.status).toBe('refused');
    expect(result.output).toContain('Nobody answered. It did not run. Go on with the work that does not need it.');
    await expect(fs.stat(path.join(root, 'not-written.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    { state: 'before choosing', updated: false },
    { state: 'after choosing the new rules', updated: true },
    { state: 'after keeping review', updated: false, explicit: true },
    { state: 'under managed review', updated: true, managed: true },
  ])('uses the real host edit and command policies $state', async ({ updated, explicit, managed }) => {
    const stop = managed ? await installAdminPolicy(new AdminPolicyLoader({ read: async () => ({ kind: 'bytes',
      bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'host-ask-fixture', autonomy: 'review' })),
    }) }), () => undefined) : undefined;
    try {
      if (stop) await refreshAdminPolicy();
      const root = await folder();
      const h = host();
      const config = { name: 'Dev', autonomyMode: 'review' } as import('../../types').AgentConfig;
      const commandMode = explicit ? 'ask' : 'all';
      const autonomy = () => resolveAutonomyPolicy({ config, backend: 'openai-compat', defaultMode: 'workspace',
        trusted: true, commandMode, writeApproval: explicit ? 'ask' : 'none', updatedAsk: updated });
      const commandPolicy = createAgentCommandPolicy(new CommandPolicy(commandMode), config, () => config, autonomy);
      const ordinary = updated && !explicit && !managed;
      const tools = toolsFor(root, h, { ask: autonomy().writeReview, approve: async () => 'deny' });
      const write = await tools.run('write_file', { path: 'new.txt', content: 'fixture' });
      expect(write.status).toBe(ordinary ? 'success' : 'refused');
      await fs.mkdir(path.join(root, 'generated'));
      const cases = [
        { command: 'npm test' }, { command: 'npm run build' }, { command: 'npm run lint' }, { command: 'rm -rf generated' },
        ...['npm run test:unit', 'npm run build-web', 'npm run compile:watch', 'npm run typecheck',
          'npm run check', 'npm run type-check', 'pnpm type-check', 'pnpm type-check-web', 'yarn check:types',
          'pnpm run lint', 'pnpm build', 'pnpm typecheck-web', 'yarn build', 'yarn lint:fix', 'yarn run test:unit',
          'vitest run', 'jest', 'mocha', 'npm run test:unit && yarn build'].map(command => ({ command })),
        ...['npm run build:deploy', 'npm run check:deploy', 'pnpm run test:publish', 'yarn compile-release', 'yarn run lint:git-push',
          'npm run test:unit && yarn build:deploy', 'npm build', 'pnpm exec vitest', 'yarn install',
          'npx tsc --noEmit', 'npx vitest'].map(command => ({ command, card: {} })),
        { command: 'npm run test:unit > output.txt', card: { singleUse: true } },
        { command: 'echo start | echo end', card: { singleUse: true, warning: expect.stringContaining('could not read') } },
        { command: 'npm install fixture-library', card: { conversationDecision: 'package-network' } },
        ...['local.tgz', 'local.tar.gz', 'local.tar', '@scope/local.TgZ', '@scope/local.Tar.GZ', '@scope/local.TAR'].map(archive => ({
          command: `npm install ${archive}`, card: expect.not.objectContaining({ conversationDecision: 'package-network' }),
        })),
        { command: 'npm install --global fixture-library', card: { forcePrompt: true, installNote: expect.any(String) } },
        { command: 'git push origin work/fixture', card: { forcePrompt: true, outwardUnknownReason: expect.any(String) } },
        { command: 'git push origin main', card: { forcePrompt: true, outwardUnknownReason: expect.any(String) } },
        { command: 'rm -rf .', card: { dangerous: true, singleUse: true } },
      ];
      for (const { command, card } of cases) {
        const prompts: CommandApprovalContext[] = [];
        const result = await gateShellCommand({ command, roots: root, cwd: root, shell: BASH_SHELL, source: 'model', commandPolicy,
          ordinaryDeleteScope: { workspaceRoots: [root], writeRoots: [root] },
          requestApproval: async (_command, context) => { prompts.push(context); return { allow: false }; } });
        expect(result.ok, command).toBe(ordinary && !card);
        expect(prompts, command).toHaveLength(ordinary && !card ? 0 : 1);
        if (card) expect(prompts[0], command).toMatchObject(card);
      }
    } finally { stop?.(); }
  });

  it('preserves the initial Allowlist templates after the Ask migration', () => {
    const config = { name: 'Dev', autonomyMode: 'review' } as import('../../types').AgentConfig;
    const autonomy = () => resolveAutonomyPolicy({ config, backend: 'openai-compat', defaultMode: 'workspace',
      trusted: true, commandMode: 'allowlist', writeApproval: 'none', updatedAsk: true });
    const policy = createAgentCommandPolicy(new CommandPolicy('allowlist', SAFE_COMMAND_TEMPLATES), config, () => config, autonomy);
    expect(policy.check('npm run test', { shell: BASH_SHELL }).allowed).toBe(true);
    for (const command of ['npm run test:unit', 'npm run check', 'pnpm type-check', 'yarn check:types',
      'pnpm run lint', 'yarn build', 'vitest run']) {
      expect(policy.check(command, { shell: BASH_SHELL }).allowed, command).toBe(false);
    }
  });
  it('rule 4: a tracked file Git shows unchanged is written without a question', async () => {
    const root = await repository({ 'src/a.ts': 'export const a = 1;\n' });
    const h = host();
    const tools = toolsFor(root, h);
    expect(await tools.run('write_file', { path: 'src/a.ts', content: 'export const a = 2;\n' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    expect(await fs.readFile(path.join(root, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
  });

  it('uncommitted work in Git is edited without an extra ownership question, with a notice', async () => {
    const root = await repository({ 'notes.md': 'committed\n' });
    await fs.writeFile(path.join(root, 'notes.md'), 'the person\'s uncommitted edit\n');
    let answer: 'once' | 'deny' = 'deny';
    const h = host({ decide: async () => answer });
    const tools = toolsFor(root, h);
    const denied = await tools.run('apply_edit', { path: 'notes.md', old_string: 'edit', new_string: 'EDIT' });
    expect(denied).toMatchObject({ status: 'success' });
    expect(await fs.readFile(path.join(root, 'notes.md'), 'utf8')).toBe('the person\'s uncommitted EDIT\n');
    expect(h.state.decisions).toHaveLength(0);
    expect(h.state.notices.join('\n')).toContain('had changes UnodeAi did not make');

    answer = 'once';
    expect(await tools.run('apply_edit', { path: 'notes.md', old_string: 'EDIT', new_string: 'EDIT again' })).toMatchObject({ status: 'success' });
    expect(await tools.run('apply_edit', { path: 'notes.md', old_string: 'EDIT', new_string: 'edit, twice' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toHaveLength(0);
  });

  it('an untracked file is writable without an ownership UI, including in a headless host', async () => {
    const root = await repository({ 'a.txt': 'a\n' });
    await fs.writeFile(path.join(root, 'draft.txt'), 'untracked draft\n');
    const h = host({ decide: async () => 'deny' });
    await toolsFor(root, h).run('write_file', { path: 'draft.txt', content: 'replaced' });
    expect(h.state.decisions).toEqual([]);
    const tools = new WorkspaceTools(root, new Set(['read', 'write']), 'dev');
    tools.setFileWrites(new FileWritePolicy({ workspaceId: () => 'w', gitPath: gitPathStatus }).forAgent({ agentId: 'dev' }));
    const refused = await tools.run('write_file', { path: 'draft.txt', content: 'replaced' });
    expect(refused).toMatchObject({ status: 'success' });
    expect(await fs.readFile(path.join(root, 'draft.txt'), 'utf8')).toBe('replaced');
  });

  it('rule 5: outside Git, a file this request read is written without a question, and one it did not read asks once', async () => {
    const root = await folder();
    await fs.writeFile(path.join(root, 'read.txt'), 'read first\n');
    await fs.writeFile(path.join(root, 'unread.txt'), 'never read\n');
    const h = host();
    const tools = toolsFor(root, h);
    expect(await tools.run('read_file', { path: 'read.txt' })).toMatchObject({ status: 'success' });
    expect(await tools.run('write_file', { path: 'read.txt', content: 'changed' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    expect(await tools.run('write_file', { path: 'unread.txt', content: 'changed' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    expect(h.state.notices.join('\n')).toContain('unread.txt');
  });

  // v0.9.99 (A2): the file is written and deleted on disk; the editor's unsaved text is never saved or discarded (the
  // host has no editor here to touch); one line tells the person each time. Nobody is asked anything new, and the
  // person's own Ask setting still holds.
  it('rule 1: a file with unsaved editor changes is written and deleted on disk, nobody is asked, and the person is told', async () => {
    const root = await repository({ 'a.txt': 'on disk\n' });
    const h = host();
    h.state.dirty = [path.join(root, 'a.txt')];
    const approvals: string[] = [];
    const tools = toolsFor(root, h, { ask: true, approve: async (request) => { approvals.push(request.path); return 'once'; } });
    const result = await tools.run('write_file', { path: 'a.txt', content: 'agent' });
    expect(result).toMatchObject({ status: 'success' });
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('agent');
    expect(h.state.notices).toEqual([
      '"a.txt" had unsaved changes in an editor when it was changed on disk. Your unsaved text is still in the editor; '
        + 'when you save, VS Code lets you compare the two versions and choose.',
    ]);
    expect(await tools.run('delete_file', { path: 'a.txt' })).toMatchObject({ status: 'success' });
    await expect(fs.stat(path.join(root, 'a.txt'))).rejects.toThrow();
    expect(h.state.notices[1]).toBe('"a.txt" had unsaved changes in an editor when it was deleted. Your unsaved text is still in the editor; save it there to keep it.');
    expect(h.state.decisions).toEqual([]);
    // The person's Ask setting is a floor: it was asked for both, as for any write.
    expect(approvals).toEqual(['a.txt', 'a.txt']);
  });

  it('rule 1: a write the person denies under Ask leaves the dirty file alone and says nothing about the editor', async () => {
    const root = await repository({ 'a.txt': 'on disk\n' });
    const h = host();
    h.state.dirty = [path.join(root, 'a.txt')];
    const tools = toolsFor(root, h, { ask: true, approve: async () => 'deny' });
    expect(await tools.run('write_file', { path: 'a.txt', content: 'agent' })).toMatchObject({ status: 'refused' });
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('on disk\n');
    expect(h.state.notices).toEqual([]);
  });
});

describe('own effects across requests (review resolution §3)', () => {
  it('a later request continues a file an earlier one wrote, until it expires or someone else changes it', async () => {
    const root = await repository({ 'a.txt': 'a\n' });
    const h = host();
    const tools = toolsFor(root, h);
    // r1 creates an untracked file: a new file asks nothing.
    expect(await tools.run('write_file', { path: 'made.txt', content: 'r1' })).toMatchObject({ status: 'success' });
    h.state.request = 'r2';
    expect(await tools.run('write_file', { path: 'made.txt', content: 'r2' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);

    // Someone else's change in between: the record no longer matches, so r3 asks.
    await fs.writeFile(path.join(root, 'made.txt'), 'the person');
    h.state.request = 'r3';
    expect(await tools.run('write_file', { path: 'made.txt', content: 'r3' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toHaveLength(0);

    // r3's record expires after 30 days.
    h.state.now += OWN_EFFECT_MAX_AGE_MS + 1;
    h.state.request = 'r4';
    expect(await tools.run('write_file', { path: 'made.txt', content: 'r4' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toHaveLength(0);
  });

  it('a record of a request that is still running is concurrent work, not permission', async () => {
    const root = await repository({ 'a.txt': 'a\n' });
    const h = host();
    const tools = toolsFor(root, h);
    h.state.running.add('r1');
    expect(await tools.run('write_file', { path: 'made.txt', content: 'r1' })).toMatchObject({ status: 'success' });
    h.state.request = 'r2';
    await tools.run('write_file', { path: 'made.txt', content: 'r2' });
    expect(h.state.decisions).toEqual([]);
    expect(h.state.notices.join('\n')).toContain('made.txt');
  });

  it('records survive a restart of the host; what a request read does not', async () => {
    const root = await folder();
    await fs.writeFile(path.join(root, 'read.txt'), 'x');
    const h = host();
    let tools = toolsFor(root, h);
    expect(await tools.run('write_file', { path: 'made.txt', content: 'before restart' })).toMatchObject({ status: 'success' });
    await tools.run('read_file', { path: 'read.txt' });
    h.restart();
    tools = toolsFor(root, h);
    h.state.request = 'r2';
    expect(await tools.run('write_file', { path: 'made.txt', content: 'after restart' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    h.state.request = 'r1';
    expect(await tools.run('write_file', { path: 'read.txt', content: 'y' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    expect(h.state.notices.join('\n')).toContain('read.txt');
  });
});

describe('waits, rechecks and the per-target lock (handoff §4)', () => {
  it('a decision is void when the file changes while it is open', async () => {
    const root = await folder();
    const target = path.join(root, 'a.txt');
    await fs.writeFile(target, 'original');
    const h = host({ decide: async () => { await fs.writeFile(target, 'changed while asked'); return 'once'; } });
    const tools = toolsFor(root, h, { ask: true, approve: async () => { await fs.writeFile(target, 'changed while asked'); return 'once'; } });
    const result = await tools.run('write_file', { path: 'a.txt', content: 'agent' });
    expect(result.output).toMatch(/changed while this change waited/);
    expect(await fs.readFile(target, 'utf8')).toBe('changed while asked');
  });

  it('an ordinary approval is held to the file it was given for', async () => {
    const root = await repository({ 'a.txt': 'committed\n' });
    const target = path.join(root, 'a.txt');
    const h = host();
    const tools = toolsFor(root, h, { ask: true, approve: async () => { await fs.writeFile(target, 'edited during approval\n'); return 'once'; } });
    expect((await tools.run('write_file', { path: 'a.txt', content: 'agent\n' })).output).toMatch(/changed while this change waited/);
    expect(await fs.readFile(target, 'utf8')).toBe('edited during approval\n');
  });

  it('trust lost, the agent stopped or the call stopped during the wait: no effect', async () => {
    const root = await repository({ 'a.txt': 'committed\n' });
    const target = path.join(root, 'a.txt');
    let trusted = true;
    const h = host();
    const abort = new AbortController();
    const cases: Array<[string, (tools: WorkspaceTools) => void, RegExp, { signal?: AbortSignal }]> = [
      ['trust', () => { trusted = false; }, /no longer trusted/, {}],
      ['call', () => { abort.abort(); }, /request was stopped/, { signal: abort.signal }],
      // The host's own shutdown, through the surface's test seam for it.
      ['shutdown', (tools) => { (tools as unknown as { backgroundShutdown: { started: boolean } }).backgroundShutdown = { started: true }; }, /agent is stopping/, {}],
      ['agent', (tools) => { tools.retire(); }, /agent is stopping/, {}],
    ];
    for (const [name, change, message, options] of cases) {
      trusted = true;
      h.state.dirty = [];
      // A surface of its own for each case, so no case's stop carries into the next.
      const tools: WorkspaceTools = toolsFor(root, h, { ask: true, trusted: () => trusted, approve: async () => { change(tools); return 'once'; } });
      const result = await tools.run('write_file', { path: 'a.txt', content: `agent ${name}\n` }, options);
      expect(result.output, name).toMatch(message);
      expect(await fs.readFile(target, 'utf8'), name).toBe('committed\n');
    }
    // v0.9.99 (A2): an editor that gets unsaved changes during the wait no longer stops the write.
    h.state.dirty = [];
    const tools: WorkspaceTools = toolsFor(root, h, { ask: true, approve: async () => { h.state.dirty = [target]; return 'once'; } });
    expect(await tools.run('write_file', { path: 'a.txt', content: 'agent dirty\n' })).toMatchObject({ status: 'success' });
    expect(await fs.readFile(target, 'utf8')).toBe('agent dirty\n');
  });

  it('runs two changes to one file one after the other, and the second, planned for no file, finds one and stops', async () => {
    const root = await folder();
    const h = host();
    const tools = toolsFor(root, h);
    const other = toolsFor(root, h);
    const [first, second] = await Promise.all([
      tools.run('write_file', { path: 'a.txt', content: 'first' }),
      other.run('write_file', { path: 'a.txt', content: 'second' }),
    ]);
    // Review resolution §3 rule 6: a file that appears while a new-file plan waits ends that plan. Which of the two
    // reaches the lock first is not fixed; exactly one writes, and the other stops.
    const results = [{ result: first, content: 'first', tools }, { result: second, content: 'second', tools: other }];
    const won = results.filter((entry) => entry.result.status === 'success');
    const lost = results.filter((entry) => entry.result.status !== 'success');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].result.output).toMatch(/appeared while this change waited/);
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe(won[0].content);
    // Planned again, it finds this request's own last write there and goes on.
    expect(await lost[0].tools.run('write_file', { path: 'a.txt', content: lost[0].content })).toMatchObject({ status: 'success' });
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe(lost[0].content);
    expect(h.state.decisions).toEqual([]);
  });
});

describe('not-yet-created descendants (file effects design §3)', () => {
  it('creates missing folders as part of the write, names them, and creates nothing when the write is refused', async () => {
    const root = await folder();
    const h = host();
    const tools = toolsFor(root, h, { ask: true, approve: async () => 'deny' });
    expect(await tools.run('write_file', { path: 'a/b/c.txt', content: 'x' })).toMatchObject({ status: 'refused' });
    expect(await fs.readdir(root)).toEqual([]);

    const allowed = toolsFor(root, h);
    const result = await allowed.run('write_file', { path: 'a/b/c.txt', content: 'x' });
    expect(result).toMatchObject({ status: 'success' });
    expect(result.output).toContain('Created folders a, a/b.');
  });

  it('refuses when a missing folder on the way becomes a link out while the approval is open', async () => {
    const root = await folder();
    const outside = await folder('unode-p2-outside-');
    const h = host();
    const tools = toolsFor(root, h, {
      ask: true,
      approve: async () => { await fs.symlink(outside, path.join(root, 'a'), linkKind); return 'once'; },
    });
    const result = await tools.run('write_file', { path: 'a/b/c.txt', content: 'x' });
    expect(result.status).not.toBe('success');
    expect(result.output).toMatch(/escapes configured workspace/);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('writes an exact-file grant outside every writable folder in place, leaving nothing beside it', async () => {
    const root = await folder();
    const elsewhere = await folder('unode-p2-grant-');
    const granted = path.join(elsewhere, 'notes.md');
    await fs.writeFile(granted, 'granted file\n');
    const resolved = resolveEffectiveRoots({
      grants: [{ path: granted, permission: 'readwrite' }],
      fallbackPrimaryRoot: root, fallbackReadRoots: [], workspaceRoots: [root], isTrusted: true,
    });
    const h = host();
    const tools = toolsFor(root, h, { fileGrants: { read: resolved.readFiles, write: resolved.writeFiles } });
    await tools.run('read_file', { path: granted });
    expect(await tools.run('write_file', { path: granted, content: 'changed\n' })).toMatchObject({ status: 'success' });
    expect(await fs.readFile(granted, 'utf8')).toBe('changed\n');
    expect(await fs.readdir(elsewhere)).toEqual(['notes.md']);
  });
});

describe('deletes under the same policy', () => {
  it('a file nobody vouches for needs a decision before delete_file; one this request read does not', async () => {
    const root = await folder();
    await fs.writeFile(path.join(root, 'unread.txt'), 'u');
    await fs.writeFile(path.join(root, 'read.txt'), 'r');
    const h = host({ decide: async () => 'deny' });
    const tools = toolsFor(root, h);
    expect(await tools.run('delete_file', { path: 'unread.txt' })).toMatchObject({ status: 'success' });
    await expect(fs.stat(path.join(root, 'unread.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await tools.run('read_file', { path: 'read.txt' });
    expect(await tools.run('delete_file', { path: 'read.txt' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    expect(h.state.notices.join('\n')).toContain('unread.txt');
  });

  it('P2-N1: delete_file refuses a symbolic link; the link and its target stay and nothing is recorded', async () => {
    const root = await folder();
    const h = host();
    const tools = toolsFor(root, h);
    const link = path.join(root, 'link');
    // A file symlink to a regular file on POSIX (Codex's exact case); a junction on Windows, where a file symlink
    // needs privilege. Both are reported by lstat as a symbolic link, and the delete must refuse either.
    let readTarget: () => Promise<string>;
    if (process.platform === 'win32') {
      const dir = path.join(root, 'realdir');
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'keep.txt'), 'referent bytes');
      await fs.symlink(dir, link, 'junction');
      readTarget = () => fs.readFile(path.join(dir, 'keep.txt'), 'utf8');
    } else {
      const file = path.join(root, 'real.txt');
      await fs.writeFile(file, 'referent bytes');
      await fs.symlink(file, link, 'file');
      readTarget = () => fs.readFile(file, 'utf8');
    }
    const result = await tools.run('delete_file', { path: 'link' });
    expect(result).toMatchObject({ status: 'failed' });
    expect(result.output).toMatch(/symbolic link/);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true); // the link object was not removed
    expect(await readTarget()).toBe('referent bytes'); // its referent was not touched or recorded as gone
    expect(h.state.decisions).toEqual([]); // refused before any referent evidence/decision was taken
  });

  it('delete_dir asks for a folder holding someone else\'s files, names them, and removes the request\'s own folder freely', async () => {
    const root = await folder();
    await fs.mkdir(path.join(root, 'theirs'));
    await fs.writeFile(path.join(root, 'theirs', 'keep.txt'), 'k');
    const h = host({ decide: async () => 'deny' });
    const tools = toolsFor(root, h);
    const refused = await tools.run('delete_dir', { path: 'theirs' });
    expect(refused).toMatchObject({ status: 'refused' });
    expect(refused.output).toContain('The user did not confirm deleting this folder.');
    // v0.9.99 field run: a declined delete is not described as missing folder access.
    expect(refused.output).not.toMatch(/folder access/i);
    expect(await fs.readFile(path.join(root, 'theirs', 'keep.txt'), 'utf8')).toBe('k');
    expect(h.state.decisions).toHaveLength(1); expect(h.state.decisions[0]).toMatchObject({ foreignFiles: ['keep.txt'] });

    await tools.run('write_file', { path: 'tmp/one.txt', content: '1' });
    await tools.run('write_file', { path: 'tmp/two/two.txt', content: '2' });
    expect(await tools.run('delete_dir', { path: 'tmp' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toHaveLength(1);
    const confirmed = host({ decide: async () => 'once' });
    const approve = async () => { throw new Error('a second write card must not open'); };
    expect(await toolsFor(root, confirmed, { ask: true, approve }).run('delete_dir', { path: 'theirs' })).toMatchObject({ status: 'success' });
    expect(confirmed.state.decisions).toHaveLength(1);
    await expect(fs.stat(path.join(root, 'theirs'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(confirmed.state.notices.join('\n')).not.toContain('restore option');
  });

  it('Stop after a folder-delete answer still leaves the user files intact', async () => {
    const root = await folder(); await fs.mkdir(path.join(root, 'drafts')); await fs.writeFile(path.join(root, 'drafts', 'a.txt'), 'mine');
    const stop = new AbortController(); const h = host({ decide: async () => { stop.abort(); return 'once'; } });
    expect(await toolsFor(root, h).run('delete_dir', { path: 'drafts' }, { signal: stop.signal })).toMatchObject({ status: 'refused' });
    expect(await fs.readFile(path.join(root, 'drafts', 'a.txt'), 'utf8')).toBe('mine');
  });

  it('delete_dir deletes its own folder holding a file with unsaved editor changes and says so, and refuses one whose content changed during the wait', async () => {
    const root = await folder();
    const h = host();
    const tools = toolsFor(root, h);
    await tools.run('write_file', { path: 'gone/a.txt', content: 'a' });
    h.state.dirty = [path.join(root, 'gone', 'a.txt')];
    // v0.9.99 (A2): no refusal, and no new question: the agent made the file, so the folder needs no confirmation.
    expect(await tools.run('delete_dir', { path: 'gone' })).toMatchObject({ status: 'success' });
    expect(h.state.decisions).toEqual([]);
    expect(h.state.notices).toEqual([
      '"gone/a.txt" had unsaved changes in an editor when its folder was deleted. Your unsaved text is still in the editor; save it there to keep it.',
    ]);
    h.state.dirty = [];

    await tools.run('write_file', { path: 'tmp/a.txt', content: 'a' });

    const asking = toolsFor(root, h, { ask: true, approve: async () => { await fs.writeFile(path.join(root, 'tmp', 'late.txt'), 'late'); return 'once'; } });
    expect((await asking.run('delete_dir', { path: 'tmp' })).output).toMatch(/changed while this delete waited/);
    expect(await fs.readFile(path.join(root, 'tmp', 'late.txt'), 'utf8')).toBe('late');
  });
});

describe('a file with more than one name (review resolution §10.4)', () => {
  it('is not replaced, and one of its names may still be deleted', async () => {
    const root = await folder();
    const outside = await folder('unode-p2-outside-');
    await fs.writeFile(path.join(outside, 'real.txt'), 'outside');
    await fs.link(path.join(outside, 'real.txt'), path.join(root, 'alias.txt'));
    const h = host();
    const tools = toolsFor(root, h);
    await tools.run('read_file', { path: 'alias.txt' });
    const result = await tools.run('write_file', { path: 'alias.txt', content: 'changed' });
    expect(result.output).toMatch(/more than one name on disk/);
    expect(await fs.readFile(path.join(outside, 'real.txt'), 'utf8')).toBe('outside');
    expect(await tools.run('delete_file', { path: 'alias.txt' })).toMatchObject({ status: 'success' });
    expect(await fs.readFile(path.join(outside, 'real.txt'), 'utf8')).toBe('outside');
  });
});

it('the live organization write rule reviews a new synthetic document, then verified removal restores the user choice', async () => {
  let read: PolicyRead = { kind: 'absent', verified: true };
  const dispose = await installAdminPolicy(new AdminPolicyLoader({ read: async () => read }), () => undefined);
  const root = await folder();
  let approvals = 0;
  const tools = toolsFor(root, host(), { approve: async () => { approvals++; return 'deny'; } });
  try {
    read = { kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'fixture', writes: 'ask' })) };
    expect(await tools.run('write_file', { path: 'fixture.txt', content: 'ordinary fixture' })).toMatchObject({ status: 'refused' });
    expect(approvals).toBe(1);
    await expect(fs.stat(path.join(root, 'fixture.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    read = { kind: 'absent', verified: true };
    expect(await tools.run('write_file', { path: 'fixture.txt', content: 'ordinary fixture' })).toMatchObject({ status: 'success' });
    expect(approvals).toBe(1);
    expect(await fs.readFile(path.join(root, 'fixture.txt'), 'utf8')).toBe('ordinary fixture');
  } finally { tools.retire(); dispose(); }
});
