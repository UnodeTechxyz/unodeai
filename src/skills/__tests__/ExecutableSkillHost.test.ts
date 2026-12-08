import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { ExecutableSkillHost, RUN_SKILL_ACTION_TOOL } from '../ExecutableSkillHost';
import { SkillRegistry } from '../SkillRegistry';
import { resolveBundledSkillActionHandler } from '../SkillActionHandlers';

async function fixture(): Promise<{ temp: string; root: string; skill: string; registry: SkillRegistry }> {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'unode-skill-host-'));
  const root = path.join(temp, 'skills');
  const skill = path.join(root, 'rigor', 'action-skill');
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(path.join(skill, 'SKILL.md'), `---\nname: action-skill\ndescription: Run an approved action when a local audit is requested.\n---\nUse the declared action.`);
  await fs.writeFile(path.join(skill, 'unode-actions.json'), JSON.stringify({
    version: 1,
    actions: [{ id: 'echo-input', description: 'Echo structured input.', handler: 'unode.echo-json.v1', declaredEffects: [] }],
  }));
  await fs.writeFile(path.join(temp, 'SkillActionRunner.js'), `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(JSON.parse(s).message));`);
  return { temp, root, skill, registry: SkillRegistry.load(root) };
}

describe('ExecutableSkillHost', () => {
  it('never resolves inherited object properties as compiled action handlers', () => {
    expect(resolveBundledSkillActionHandler('constructor')).toBeUndefined();
    expect(resolveBundledSkillActionHandler('__proto__')).toBeUndefined();
    expect(resolveBundledSkillActionHandler('unode.echo-json.v1')).toBeTypeOf('function');
  });
  it('requires trust and an exact-digest run-once approval, then returns an audit receipt', async () => {
    const item = await fixture();
    const approve = vi.fn(async () => ({ allow: true }));
    try {
      const host = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'),
        isTrusted: () => true, requestApproval: approve,
      });
      expect(host.toolSpec()?.function.name).toBe(RUN_SKILL_ACTION_TOOL);
      const result = await host.run({ name: 'action-skill', action: 'echo-input', input: { message: 'hello' } });
      expect(result).toMatchObject({ status: 'success', exitCode: 0, contentSource: 'mixed-external' });
      expect(result.output).toContain('hello');
      expect(result.output).toContain('digest=sha256:');
      expect(approve).toHaveBeenCalledOnce();
      expect(approve.mock.calls[0][0].warning).toContain('user authority');
      expect(approve.mock.calls[0][0].handler).toBe('unode.echo-json.v1');
    } finally {
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  });

  it('starts the approved runner with only the route baseline and fixed markers', async () => {
    const item = await fixture();
    vi.stubEnv('HOME', 'fixture-home');
    vi.stubEnv('TMPDIR', 'fixture-tmp');
    vi.stubEnv('LANG', 'fixture-locale');
    vi.stubEnv('XDG_CONFIG_HOME', 'fixture-xdg');
    vi.stubEnv('UNODE_SKILL_UNRELATED_FIXTURE', 'not-inherited');
    try {
      const runnerPath = path.join(item.temp, 'SkillActionRunner.js');
      await fs.writeFile(runnerPath, `process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({home:process.env.HOME==='fixture-home',tmp:process.env.TMPDIR==='fixture-tmp',locale:process.env.LANG==='fixture-locale',xdg:process.env.XDG_CONFIG_HOME==='fixture-xdg',unrelated:process.env.UNODE_SKILL_UNRELATED_FIXTURE!==undefined,runner:process.env.UNODE_EXECUTABLE_SKILL==='1'})));`);
      const host = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath, isTrusted: () => true, requestApproval: async () => ({ allow: true }),
      });
      const result = await host.run({ name: 'action-skill', action: 'echo-input', input: {} });
      expect(result).toMatchObject({ status: 'success' });
      const posix = process.platform !== 'win32';
      expect(result.output).toContain(JSON.stringify({ home: posix, tmp: posix, locale: true, xdg: posix, unrelated: false, runner: true }));
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  });

  it('fails closed without trust or approval and invalidates changed content', async () => {
    const item = await fixture();
    try {
      const untrusted = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'), isTrusted: () => false,
      });
      expect(await untrusted.run({ name: 'action-skill', action: 'echo-input', input: {} }))
        .toMatchObject({ status: 'refused', reason: 'trust' });

      const missingApproval = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'), isTrusted: () => true,
      });
      expect(await missingApproval.run({ name: 'action-skill', action: 'echo-input', input: {} }))
        .toMatchObject({ status: 'refused', reason: 'consent' });

      const changed = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'), isTrusted: () => true,
        requestApproval: async () => {
          await fs.writeFile(path.join(item.skill, 'SKILL.md'), `---\nname: action-skill\ndescription: Run an approved action when a local audit is requested.\n---\nChanged after approval.`);
          return { allow: true };
        },
      });
      expect(await changed.run({ name: 'action-skill', action: 'echo-input', input: {} }))
        .toMatchObject({ status: 'refused', reason: 'consent' });
    } finally {
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  });

  it('cancels before opening approval or launching, and rejects a late allow after Stop', async () => {
    const item = await fixture();
    const controller = new AbortController();
    const spawn = vi.fn();
    let allow!: (value: { allow: boolean }) => void;
    const approval = vi.fn((_request, _signal) => new Promise<{ allow: boolean }>(resolve => { allow = resolve; }));
    try {
      const host = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'),
        isTrusted: () => true, requestApproval: approval, spawn: spawn as any,
      });
      const args = { name: 'action-skill', action: 'echo-input', input: {} };
      const pending = host.run(args, controller.signal);
      expect(approval.mock.calls[0][1]).toBe(controller.signal);
      controller.abort();
      allow({ allow: true });
      expect(await pending).toMatchObject({ status: 'failed', failureKind: 'cancelled' });
      expect(await host.run(args, controller.signal)).toMatchObject({ status: 'failed', failureKind: 'cancelled' });
      expect(approval).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  });

  it.each([
    ['timeout', { status: 'unknown', detail: 'fixture stop not confirmed' }, 'outcome_unknown', 'unknown'],
    ['stop', { status: 'unknown', detail: 'fixture stop not confirmed' }, 'outcome_unknown', 'unknown'],
    ['stop', { status: 'confirmed-stopped' }, 'cancelled', 'confirmed-stopped'],
    ['stop', { status: 'already-stopped' }, 'outcome_unknown', 'unknown'],
  ] as const)('freezes output at %s and waits for observed cleanup (%j)', async (reason, stopOutcome, failureKind, treeStop) => {
    const item = await fixture();
    const controller = new AbortController();
    const proc = new EventEmitter() as any;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    proc.kill = vi.fn();
    let finishStop!: () => void;
    const stop = new Promise<typeof stopOutcome>(resolve => { finishStop = () => resolve(stopOutcome); });
    const terminate = vi.fn(() => stop);
    vi.useFakeTimers();
    try {
      const host = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'),
        isTrusted: () => true, requestApproval: async () => ({ allow: true }),
        spawn: (() => proc) as any, terminate, timeoutMs: 1_000,
      });
      let settled = false;
      const pending = host.run({ name: 'action-skill', action: 'echo-input', input: {} }, controller.signal).then(result => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(0);
      proc.stdout.write('before stop');
      proc.stderr.write('before stderr');
      if (stopOutcome.status === 'already-stopped') proc.emit('exit', 0);
      if (reason === 'stop') controller.abort();
      else await vi.advanceTimersByTimeAsync(1_000);
      expect(terminate).toHaveBeenCalledExactlyOnceWith(proc);
      proc.stdout.write('late output');
      proc.stderr.write('late stderr');
      proc.emit('exit', 0);
      proc.emit('close', 0);
      proc.emit('error', new Error('late error'));
      controller.abort();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(settled).toBe(false);
      finishStop();
      const result = await pending;
      expect(result).toMatchObject({ status: 'failed', failureKind });
      expect(result.output).toContain(`timedOut=${reason === 'timeout'}`);
      if (reason === 'stop') expect(result.output).toContain('stopped=true');
      else expect(result.output).not.toContain('stopped=true');
      expect(result.output).toContain(`treeStop=${treeStop}`);
      expect(result.output).toContain('before stop');
      expect(result.output).toContain('before stderr');
      expect(result.output).not.toContain('late ');
      expect(terminate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  });

  it('does not kill by a possibly reused pid after the fixed runner already exited', async () => {
    const item = await fixture();
    const proc = new EventEmitter() as any;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    proc.kill = vi.fn();
    const terminate = vi.fn(async () => ({ status: 'confirmed-stopped' as const }));
    try {
      const host = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath: path.join(item.temp, 'SkillActionRunner.js'),
        isTrusted: () => true, requestApproval: async () => ({ allow: true }),
        spawn: (() => {
          queueMicrotask(() => proc.emit('exit', 0));
          return proc;
        }) as any,
        terminate,
        timeoutMs: 1_000,
      });
      const result = await host.run({ name: 'action-skill', action: 'echo-input', input: {} });
      expect(result.output).toContain('timedOut=false');
      expect(result.output).toContain('exitCode=0');
      expect(terminate).not.toHaveBeenCalled();
    } finally {
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  });

  // Uses the production process-list/termination adapter, not the injected stop above.
  it('confirms explicit Stop of the real runner and its nested child on this platform', async () => {
    const item = await fixture();
    const controller = new AbortController();
    const runnerPath = path.join(item.temp, 'SkillActionRunner.js');
    const pidFile = path.join(item.temp, 'nested.pid');
    let root: ChildProcessWithoutNullStreams | undefined;
    let nestedPid: number | undefined;
    let confirmed = false;
    let pending: ReturnType<ExecutableSkillHost['run']> | undefined;
    const control = nodeSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const childScript = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
      await fs.writeFile(runnerPath, `process.stdin.resume(); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`);
      const host = new ExecutableSkillHost({
        registry: item.registry, grantedNames: ['action-skill'], agentName: 'Auditor',
        workspaceRoot: item.temp, runnerPath, isTrusted: () => true, requestApproval: async () => ({ allow: true }),
        timeoutMs: 15_000,
        spawn: ((command: string, args: string[], options: Parameters<typeof nodeSpawn>[2]) => {
          root = nodeSpawn(command, args, options) as ChildProcessWithoutNullStreams;
          return root;
        }) as typeof nodeSpawn,
      });
      pending = host.run({ name: 'action-skill', action: 'echo-input', input: {} }, controller.signal);
      await vi.waitFor(async () => {
        nestedPid = Number(await fs.readFile(pidFile, 'utf8'));
        expect(nestedPid).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      expect(() => process.kill(nestedPid!, 0)).not.toThrow();
      expect(() => process.kill(control.pid!, 0)).not.toThrow();

      controller.abort();
      const result = await pending;
      expect(result).toMatchObject({ status: 'failed', failureKind: 'cancelled' });
      expect(result.output).toContain('timedOut=false stopped=true treeStop=confirmed-stopped');
      expect(() => process.kill(nestedPid!, 0)).toThrow();
      expect(() => process.kill(root!.pid!, 0)).toThrow();
      expect(() => process.kill(control.pid!, 0)).not.toThrow();
      confirmed = true;
    } finally {
      controller.abort();
      await pending?.catch(() => undefined);
      // Match the existing native process fixture cleanup: only fixture processes, never an unrelated tree.
      if (!confirmed) {
        if (nestedPid) try { process.kill(nestedPid, 0); process.kill(nestedPid, 'SIGKILL'); } catch { /* gone */ }
        if (root && root.exitCode === null && root.signalCode === null) root.kill('SIGKILL');
      }
      if (control.exitCode === null && control.signalCode === null) control.kill('SIGKILL');
      await fs.rm(item.temp, { recursive: true, force: true });
    }
  }, 90_000);
});
