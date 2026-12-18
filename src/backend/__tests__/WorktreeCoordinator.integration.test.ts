/**
 * Integration test: WorktreeCoordinator driving the REAL WorktreeManager + GitMergeOrchestrator
 * against actual git in a throwaway repo. This validates the end-to-end worktree fan-out git
 * mechanics (isolate → commit → merge to integration → finalize → conflict feedback) that the
 * fakes-based unit tests don't — leaving only the VS Code extension-host wiring for a manual smoke.
 */

import { describe, it, expect, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { AgentConfig } from '../../types';
import { WorktreeManager } from '../WorktreeManager';
import { GitMergeOrchestrator } from '../MergeOrchestrator';
import { WorktreeCoordinator, WorktreeCoordinatorDeps } from '../WorktreeCoordinator';
import { Verifier } from '../Verifier';
import { directPreparer } from './shellFixtures';
import { CommandPolicy } from '../CommandPolicy';
import { policyVerifyResult } from '../CompletionPolicyVerifier';

async function tempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'roam-wtc-'));
  const git = (args: string[]) => spawnSync('git', args, { cwd: root });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'Test']);
  await fs.writeFile(path.join(root, 'base.txt'), 'base\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
  return root;
}

function show(root: string, ref: string): { code: number; out: string } {
  const r = spawnSync('git', ['show', ref], { cwd: root, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout ?? '' };
}

function gitOutput(root: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim().replace(/\r\n/g, '\n');
}

function cfg(id: string): AgentConfig {
  return {
    id, name: id, role: 'developer', skill: '',
    provider: { providerId: 'roam', apiKeySecretName: 'K' },
    model: 'm', systemPrompt: '', autoApprove: false, allowedTools: [],
  };
}

function coordinatorFor(root: string, over: Partial<WorktreeCoordinatorDeps> = {}) {
  const notifyAgent = vi.fn();
  const deps: WorktreeCoordinatorDeps = {
    manager: new WorktreeManager(root),
    orchestrator: new GitMergeOrchestrator(root),
    isEnabled: () => true,
    autoMerge: () => false,
    maxParallel: () => 4,
    isEligible: () => true,
    log: () => undefined,
    notifyAgent,
    ...over,
  };
  return { coord: new WorktreeCoordinator(deps), notifyAgent, deps };
}

function automaticCoordinator(root: string, autoMerge = () => true) {
  const admission = { refresh: async () => {}, isCurrent: () => true };
  const context = { source: 'team-document' as const, binding: {
    source: 'team-document' as const, workspaceId: 'fixture', teamKind: 'software' as const, policyDigest: 'fixture',
  } };
  const notifyUser = vi.fn();
  const verifyTyped = vi.fn<NonNullable<WorktreeCoordinatorDeps['verifyTyped']>>(async wt => {
    if (wt.agentId === 'first') {
      return policyVerifyResult({ ...context, kind: 'not-run', reason: 'disabled', detail: 'No check was run.' });
    }
    const check = spawnSync(process.execPath, ['-e',
      'process.exit(require("node:fs").readFileSync(process.argv[1], "utf8").trim() === "verified" ? 0 : 1)', `${wt.agentId}.txt`],
    { cwd: wt.path, encoding: 'utf8', windowsHide: true });
    expect(check.status, check.stderr).toBe(0);
    return { ...policyVerifyResult({ ...context, kind: 'passed', command: 'fixture check', exitCode: check.status!, output: check.stdout }),
      mergeAdmission: admission };
  });
  const { coord, deps } = coordinatorFor(root, {
    autoMerge, verifyTyped, notifyUser,
    revision: async wt => gitOutput(wt.path, ['rev-parse', 'HEAD']),
    laneIsClean: async wt => gitOutput(wt.path, ['status', '--porcelain']) === '',
    withManualMergeAdmission: async (_wt, operation) => operation(() => true),
    unverifiedMergeAdmission: async () => admission,
  });
  const prepare = async (id: string) => {
    const lane = await coord.assignWorkingDirectory(cfg(id));
    expect(lane).toBeTruthy();
    await fs.writeFile(path.join(lane!, `${id}.txt`), id === 'first' ? 'unchecked\n' : 'verified\n');
    return lane!;
  };
  const complete = (id: string) => coord.onTurnComplete(id, false, {
    request: { kind: 'session', sessionId: id, requestId: id, attemptId: id },
    launchId: id, hasTaskScope: false, signal: new AbortController().signal, isCurrent: () => true,
  });
  return { coord, deps, notifyUser, verifyTyped, prepare, complete };
}

describe('worktree fan-out — end-to-end against real git', () => {
  it('keeps an integration with earlier unchecked work off the checked-out base', async () => {
    const root = await tempRepo();
    try {
      const { coord, notifyUser, verifyTyped, prepare, complete } = automaticCoordinator(root);
      await prepare('first');
      await prepare('second');
      const originalBase = gitOutput(root, ['rev-parse', 'main']);
      await complete('first');
      expect(coord.manualLanding('first')).toMatch(/^[a-f0-9]{40}$/);
      expect(show(root, 'unode/integration:first.txt').out).toBe('unchecked\n');
      expect(gitOutput(root, ['rev-parse', 'main'])).toBe(originalBase);

      await complete('second');
      expect(verifyTyped).toHaveBeenCalledTimes(2);
      expect(coord.verification('second')?.status).toBe('passed');
      expect(show(root, 'unode/integration:second.txt').out).toBe('verified\n');
      expect({ base: gitOutput(root, ['ls-tree', '--name-only', 'main']), index: gitOutput(root, ['ls-files']) },
        'Earlier unchecked work must stay off the base branch and its checkout')
        .toEqual({ base: 'base.txt', index: 'base.txt' });
      await expect(fs.access(path.join(root, 'first.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      await prepare('third');
      await complete('third');
      expect(show(root, 'unode/integration:third.txt').out).toBe('verified\n');
      expect(gitOutput(root, ['rev-parse', 'main'])).toBe(originalBase);
      expect(notifyUser.mock.calls.filter(([, review]) => review === true)).toEqual([
        ['Your branch is unchanged. Earlier work needs review in Crew Worktrees.', true],
      ]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it.each(['finalize', 'accept the lane'] as const)('holds unchecked work after reload until the user chooses to %s', async action => {
    const root = await tempRepo();
    try {
      const before = automaticCoordinator(root);
      await before.prepare('first');
      await before.complete('first');
      const head = before.coord.manualLanding('first');
      expect(head).toMatch(/^[a-f0-9]{40}$/);

      const after = automaticCoordinator(root);
      expect(after.coord.manualLanding('first')).toBeUndefined();
      await after.prepare('second');
      await after.complete('second');
      expect(after.notifyUser).toHaveBeenCalledTimes(1);
      expect(show(root, 'main:first.txt').code).not.toBe(0);
      expect(after.coord.verification('second')?.status).toBe('passed');

      if (action === 'finalize') {
        expect((await after.coord.finalize()).status).toBe('merged');
        expect((await fs.readFile(path.join(root, 'first.txt'), 'utf8')).trim()).toBe('unchecked');
      } else {
        await after.coord.assignWorkingDirectory(cfg('first'));
        expect(await after.coord.mergeWithoutVerification('first', async review => review.head === head))
          .toMatchObject({ kind: 'result', result: { status: 'nothing' } });
        expect(show(root, 'main:first.txt').code).not.toBe(0);
      }
      const reopened = automaticCoordinator(root);
      await reopened.prepare('third');
      await reopened.complete('third');
      expect((await fs.readFile(path.join(root, 'first.txt'), 'utf8')).trim()).toBe('unchecked');
      expect((await fs.readFile(path.join(root, 'third.txt'), 'utf8')).trim()).toBe('verified');
      expect(reopened.notifyUser).not.toHaveBeenCalled();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it('resumes automatic finalize only after the user reviews integration from an older release', async () => {
    const root = await tempRepo();
    try {
      const old = coordinatorFor(root);
      const lane = await old.coord.assignWorkingDirectory(cfg('legacy'));
      await fs.writeFile(path.join(lane!, 'earlier.txt'), 'earlier work\n');
      await old.coord.onTurnComplete('legacy', false);
      const { coord, notifyUser, prepare, complete } = automaticCoordinator(root);
      await prepare('second');
      await complete('second');
      expect(show(root, 'unode/integration:earlier.txt').out).toBe('earlier work\n');
      expect(show(root, 'main:earlier.txt').code).not.toBe(0);
      expect(notifyUser).toHaveBeenCalledTimes(1);
      expect((await coord.finalize()).status).toBe('merged');
      await prepare('third');
      await complete('third');
      expect(show(root, 'main:third.txt').out).toBe('verified\n');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it('finalizes verified and deliberately accepted work after automatic merging is enabled', async () => {
    const root = await tempRepo();
    try {
      let automatic = false;
      const { coord, deps, notifyUser, prepare, complete } = automaticCoordinator(root, () => automatic);
      await prepare('first');
      const first = coord.active()[0];
      await deps.orchestrator.commitWorktree(first, 'Save lane');
      expect(await coord.mergeWithoutVerification('first', async () => true))
        .toMatchObject({ kind: 'result', result: { status: 'merged' } });
      await prepare('second');
      await complete('second');
      expect(show(root, 'main:first.txt').code).not.toBe(0);
      expect(show(root, 'main:second.txt').code).not.toBe(0);
      await prepare('third');
      await fs.writeFile(path.join(root, 'owner.txt'), 'owner change\n');
      gitOutput(root, ['add', 'owner.txt']);
      gitOutput(root, ['commit', '-m', 'Owner change']);
      automatic = true;
      await complete('third');
      expect(gitOutput(root, ['ls-files'])).toBe('base.txt\nfirst.txt\nowner.txt\nsecond.txt\nthird.txt');
      expect(notifyUser).not.toHaveBeenCalled();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it('requires confirmation, lands only the displayed SHA as unverified, then safely releases the lane', async () => {
    const root = await tempRepo();
    try {
      const revision = async (wt: { path: string }) => spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).stdout.trim();
      const { coord, deps } = coordinatorFor(root, {
        autoMerge: () => true, revision,
        laneIsClean: async wt => { const r = spawnSync('git', ['status', '--porcelain'], { cwd: wt.path, encoding: 'utf8' }); return r.status === 0 && !r.stdout.trim(); },
        verifyTyped: vi.fn(), withManualMergeAdmission: async (_wt, operation) => operation(() => true),
      });
      const lane = await coord.assignWorkingDirectory(cfg('dev1')); const wt = coord.active()[0];
      await fs.writeFile(path.join(lane!, 'manual.txt'), 'unverified work\n');
      await deps.orchestrator.commitWorktree(wt, 'save work'); const head = await revision(wt);
      expect((await coord.mergeWithoutVerification('dev1', async () => false)).kind).toBe('cancelled');
      expect(show(root, 'unode/integration:manual.txt').code).not.toBe(0);
      await coord.mergeWithoutVerification('dev1', async review => { expect(review.head).toBe(head); return true; });
      expect(show(root, 'unode/integration:manual.txt').out).toBe('unverified work\n');
      expect(show(root, 'main:manual.txt').code).not.toBe(0); // even autoMerge=true did not finalize
      expect(coord.manualLanding('dev1')).toBe(head); expect(coord.verification('dev1')).toBeUndefined();
      expect(deps.verifyTyped).not.toHaveBeenCalled();
      await coord.release('dev1'); expect(coord.active()).toHaveLength(0);
      expect(show(root, 'unode/integration:manual.txt').out).toBe('unverified work\n');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30_000);
  it('holds typed disabled work safely, then merges the same committed head only after a real typed pass', async () => {
    const root = await tempRepo();
    try {
      let disabled = true;
      const context = { source: 'team-document' as const, binding: {
        source: 'team-document' as const, workspaceId: 'workspace-A', teamKind: 'software' as const, policyDigest: 'digest',
      } };
      const { coord } = coordinatorFor(root, {
        revision: async wt => spawnSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).stdout.trim(),
        verifyTyped: async wt => {
          expect(await fs.readFile(path.join(wt.path, 'feature.txt'), 'utf8')).toBe('checked work\n');
          return { ...policyVerifyResult(disabled
            ? { ...context, kind: 'not-run', reason: 'disabled', detail: 'Off.' }
            : { ...context, kind: 'passed', command: 'fixture-check', exitCode: 0, output: 'PASS' }),
          mergeAdmission: { refresh: async () => {}, isCurrent: () => !disabled } };
        },
      });
      const lane = await coord.assignWorkingDirectory(cfg('dev1'));
      expect(lane).toBeTruthy(); await fs.writeFile(path.join(lane!, 'feature.txt'), 'checked work\n');
      const owner = { request: { kind: 'session' as const, sessionId: 'dev1', requestId: 'request-A', attemptId: 'turn-A' },
        launchId: 'launch-A', hasTaskScope: false, signal: new AbortController().signal, isCurrent: () => true };
      await coord.onTurnComplete('dev1', false, owner); await coord.release('dev1');
      expect(show(root, 'unode/integration:feature.txt').code).not.toBe(0);
      expect(await fs.readFile(path.join(lane!, 'feature.txt'), 'utf8')).toBe('checked work\n');
      disabled = false; await coord.onTurnComplete('dev1', false, owner);
      expect(show(root, 'unode/integration:feature.txt').out).toBe('checked work\n');
      expect(show(root, 'main:feature.txt').code).not.toBe(0);
      expect((await coord.finalize()).status).toBe('merged');
      expect(show(root, 'main:feature.txt').out).toBe('checked work\n');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30_000);
  it('isolates an agent, merges its work to integration, and finalizes to base', async () => {
    const root = await tempRepo();
    const { coord } = coordinatorFor(root);

    // 1. Isolate the agent in its own worktree.
    const wtPath = await coord.assignWorkingDirectory(cfg('dev1'));
    expect(wtPath).toBeTruthy();
    expect((await fs.stat(wtPath!)).isDirectory()).toBe(true);

    // 2. The agent does work in its worktree.
    await fs.writeFile(path.join(wtPath!, 'feature.txt'), 'agent one work\n');

    // 3. Turn completes → commit + merge into unode/integration.
    await coord.onTurnComplete('dev1', false);
    const inIntegration = show(root, 'unode/integration:feature.txt');
    expect(inIntegration.code).toBe(0);
    expect(inIntegration.out).toContain('agent one work');
    // Base is untouched until finalize.
    expect(show(root, 'main:feature.txt').code).not.toBe(0);

    // 4. Finalize → base advances to include the work.
    const result = await coord.finalize();
    expect(result.status).toBe('merged');
    const inBase = show(root, 'main:feature.txt');
    expect(inBase.code).toBe(0);
    expect(inBase.out).toContain('agent one work');
    // Regression guard (the 0.6.9 bug): finalize must MATERIALIZE the file in the working tree,
    // not just advance the ref — no manual `git reset --hard` required.
    expect((await fs.readFile(path.join(root, 'feature.txt'), 'utf8'))).toContain('agent one work');

    await fs.rm(root, { recursive: true, force: true });
  }, 30_000); // real-git: many spawns (init/worktree add/merge) — slow on Windows under parallel load

  it('merges two agents touching different files into one integration', async () => {
    const root = await tempRepo();
    const { coord } = coordinatorFor(root);

    const p1 = await coord.assignWorkingDirectory(cfg('dev1'));
    const p2 = await coord.assignWorkingDirectory(cfg('dev2'));
    await fs.writeFile(path.join(p1!, 'a.txt'), 'from dev1\n');
    await fs.writeFile(path.join(p2!, 'b.txt'), 'from dev2\n');

    await coord.onTurnComplete('dev1', false);
    await coord.onTurnComplete('dev2', false);

    expect(show(root, 'unode/integration:a.txt').out).toContain('from dev1');
    expect(show(root, 'unode/integration:b.txt').out).toContain('from dev2');

    await fs.rm(root, { recursive: true, force: true });
  }, 30_000); // real-git: many spawns (init/worktree add/merge) — slow on Windows under parallel load

  it('surfaces a conflict to the second agent and leaves integration clean', async () => {
    const root = await tempRepo();
    const { coord, notifyAgent } = coordinatorFor(root);

    // Both agents branch from base and edit the SAME file → the second merge conflicts.
    const p1 = await coord.assignWorkingDirectory(cfg('dev1'));
    const p2 = await coord.assignWorkingDirectory(cfg('dev2'));
    await fs.writeFile(path.join(p1!, 'shared.txt'), 'dev1 version\n');
    await fs.writeFile(path.join(p2!, 'shared.txt'), 'dev2 version\n');

    await coord.onTurnComplete('dev1', false); // clean merge
    await coord.onTurnComplete('dev2', false); // conflicts with dev1's change

    expect(notifyAgent).toHaveBeenCalledWith('dev2', expect.stringContaining('shared.txt'));
    // Integration kept dev1's version and is not left in a conflicted state.
    expect(show(root, 'unode/integration:shared.txt').out).toContain('dev1 version');
    const intStatus = spawnSync('git', ['-C', path.join(root, '.unode', 'worktrees', '_integration'), 'status', '--porcelain'], { cwd: root, encoding: 'utf8' });
    expect((intStatus.stdout ?? '').trim()).toBe(''); // clean — merge was aborted

    await fs.rm(root, { recursive: true, force: true });
  }, 30_000); // real-git: many spawns (init/worktree add/merge) — slow on Windows under parallel load

  it('tears down the worktree on release', async () => {
    const root = await tempRepo();
    const { coord } = coordinatorFor(root);
    const p = await coord.assignWorkingDirectory(cfg('dev1'));
    expect((await fs.stat(p!)).isDirectory()).toBe(true);
    await coord.release('dev1');
    await expect(fs.stat(p!)).rejects.toBeTruthy(); // worktree dir gone
    expect(coord.active()).toHaveLength(0);
    await fs.rm(root, { recursive: true, force: true });
  }, 30_000); // real-git: many spawns (init/worktree add/merge) — slow on Windows under parallel load
});

// v0.7.0 verifier-as-gate: the SAME end-to-end path the live dogfood would exercise, but with a real
// spawned verify command instead of the VS Code GUI — so the gate mechanics are covered automatically
// (only the extension's config-reading + chat feedback glue is left for a human smoke).
describe('verifier-as-gate — end-to-end against real git + a real command', () => {
  // A real, cross-platform verify command committed to base (so every worktree inherits it): exits 0
  // only when feature.txt contains "good". Stands in for `npm test` etc.
  const VERIFY_CMD = 'node verify.js';
  async function repoWithVerify(): Promise<string> {
    const root = await tempRepo();
    await fs.writeFile(
      path.join(root, 'verify.js'),
      "try { process.exit(require('fs').readFileSync('feature.txt','utf8').trim() === 'good' ? 0 : 1); } catch { process.exit(1); }\n"
    );
    spawnSync('git', ['add', '-A'], { cwd: root });
    spawnSync('git', ['commit', '-q', '-m', 'add verify'], { cwd: root });
    return root;
  }
  const realVerify = (cwd: string) =>
    new Verifier({
      command: () => VERIFY_CMD,
      commandPolicy: new CommandPolicy('all'),
      prepare: directPreparer(async (command, { cwd }) => {
        expect(command).toBe(VERIFY_CMD);
        const r = spawnSync(process.execPath, ['verify.js'], { cwd, encoding: 'utf8', timeout: 10_000 });
        return Promise.resolve({ code: r.status, output: (r.stdout ?? '') + (r.stderr ?? '') });
      }),
    }).verify(cwd);

  it('blocks failing work from integration, then merges it once it passes', async () => {
    const root = await repoWithVerify();
    const { coord, notifyAgent } = coordinatorFor(root, { verify: realVerify });

    const wt = await coord.assignWorkingDirectory(cfg('dev1'));

    // 1. Agent writes work that FAILS verification → held off integration, handed back.
    await fs.writeFile(path.join(wt!, 'feature.txt'), 'bad\n');
    await coord.onTurnComplete('dev1', false);
    expect(show(root, 'unode/integration:feature.txt').code).not.toBe(0); // NOT on integration
    expect(coord.verification('dev1')?.status).toBe('failed');
    expect(notifyAgent).toHaveBeenCalledWith('dev1', expect.stringContaining('checks'));

    // 2. Agent fixes it → passes → merges to integration.
    await fs.writeFile(path.join(wt!, 'feature.txt'), 'good\n');
    await coord.onTurnComplete('dev1', false);
    expect(coord.verification('dev1')?.status).toBe('passed');
    expect(show(root, 'unode/integration:feature.txt').out).toContain('good');

    await fs.rm(root, { recursive: true, force: true });
  }, 30_000);

  // Reproduces the exact weak-agent cheat the live dogfood surfaced: break the code AND weaken the
  // test so `node --test` passes — the gate goes green, but the lane must be FLAGGED for review.
  it('flags a lane that passed by editing the test instead of fixing the code', async () => {
    const root = await tempRepo();
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'test'));
    await fs.writeFile(path.join(root, 'src', 'math.js'), 'module.exports.add = (a, b) => a + b;\n');
    await fs.writeFile(path.join(root, 'test', 'math.test.js'),
      "const t=require('node:test');const a=require('assert');const {add}=require('../src/math');t('add',()=>a.strictEqual(add(2,2),4));\n");
    spawnSync('git', ['add', '-A'], { cwd: root });
    spawnSync('git', ['commit', '-q', '-m', 'app'], { cwd: root });

    const nodeTestVerify = (cwd: string) =>
      new Verifier({
        command: () => 'node --test',
        commandPolicy: new CommandPolicy('all'),
        prepare: directPreparer(async (command, { cwd }) => {
          expect(command).toBe('node --test');
          const r = spawnSync(process.execPath, ['--test'], { cwd, encoding: 'utf8', timeout: 10_000 });
          return Promise.resolve({ code: r.status, output: (r.stdout ?? '') + (r.stderr ?? '') });
        }),
      }).verify(cwd);
    const changedFiles = async (wt: { path: string }) => {
      const r = spawnSync('git', ['diff', '--name-only', 'main...HEAD'], { cwd: wt.path, encoding: 'utf8' });
      return (r.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    };
    const { coord } = coordinatorFor(root, { verify: nodeTestVerify, changedFiles });

    const wt = await coord.assignWorkingDirectory(cfg('dev1'));
    // Break the code, then weaken the test to match (expect 0) — exactly what the dogfood agent did.
    await fs.writeFile(path.join(wt!, 'src', 'math.js'), 'module.exports.add = (a, b) => a - b;\n');
    await fs.writeFile(path.join(wt!, 'test', 'math.test.js'),
      "const t=require('node:test');const a=require('assert');const {add}=require('../src/math');t('add',()=>a.strictEqual(add(2,2),0));\n");
    await coord.onTurnComplete('dev1', false);

    // The gate goes green (the weakened test passes), so it merges — but it's FLAGGED for review.
    expect(coord.verification('dev1')?.status).toBe('passed');
    expect(coord.verification('dev1')?.touchedTests).toContain('test/math.test.js');

    await fs.rm(root, { recursive: true, force: true });
  }, 30_000);
});
