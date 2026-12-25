import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import { basename, join, win32 } from 'node:path';
import { expect, it, vi } from 'vitest';
import { windowsProcessListInvocation } from '../../host/windowsPowerShellPath';
import { resolveHostExecutable } from '../../security/HostExecutableResolver';
import * as processTree from '../processTree';
import { WorkspaceTools } from '../WorkspaceTools';
import { CommandPolicy } from '../CommandPolicy';
import type { CommandExecutionProvider } from '../CommandExecution';
import { CMD_SHELL } from './shellFixtures';

const { OBSERVED_HOST_TOOL_TIMEOUT_MS, runHostTool, terminateProcessTreeObserved } = processTree;

const fixtureDrive = (letter: string) => `${letter}:${win32.sep}`;
const systemRoot = win32.join(fixtureDrive('R'), 'Windows');
const hostBin = win32.join(fixtureDrive('R'), 'host', 'bin');

it('runs a host tool in the OS temporary directory', async () => {
  const result = await runHostTool(process.execPath, ['-e', 'console.log(process.cwd())'], OBSERVED_HOST_TOOL_TIMEOUT_MS);
  expect(result?.code).toBe(0);
  expect(await fs.realpath(result!.stdout.trim())).toBe(await fs.realpath(os.tmpdir()));
});

it('narrows module discovery before the Windows process list query', async () => {
  const runHostTool = vi.fn(async (_command: string, _args: string[], _timeout: number) => undefined);
  const gone = Object.assign(new Error('fixture process ended'), { code: 'ESRCH' });
  const kill = vi.fn(() => { throw gone; }).mockImplementationOnce(() => {});
  await terminateProcessTreeObserved(100, {
    platform: 'win32',
    env: { SYSTEMROOT: systemRoot },
    resolveExecutable: name => name,
    runHostTool,
    kill,
  });
  expect(runHostTool.mock.calls[0]).toEqual([
    win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', expect.stringMatching(/^\$env:PSModulePath = "\$PSHOME\\Modules"; Get-CimInstance /)],
    OBSERVED_HOST_TOOL_TIMEOUT_MS,
  ]);
});

it.each([
  {},
  { SystemRoot: 'relative', WINDIR: systemRoot },
  { SystemRoot: systemRoot, SYSTEMROOT: win32.join(fixtureDrive('S'), 'Windows') },
  { SystemRoot: systemRoot },
])('falls back to the checked PowerShell PATH lookup for %j', (rootEnv) => {
  const env = { ...rootEnv, PATH: hostBin };
  const executable = win32.join(hostBin, 'powershell.exe');
  const resolve = (candidate: string) => resolveHostExecutable(candidate, {
    env, platform: 'win32', isExecutableFile: (file) => file === executable, realpath: (file) => file,
  });
  expect(windowsProcessListInvocation(env, resolve).executable).toBe(executable);
});

it.each(['workspaceRoots', 'worktreeRoots'] as const)('refuses a PATH PowerShell owned by %s', (rootType) => {
  const ownedBin = win32.join(fixtureDrive('R'), 'owned', 'bin');
  const env = { PATH: ownedBin };
  const resolve = (candidate: string) => resolveHostExecutable(candidate, {
    env, platform: 'win32', [rootType]: [win32.dirname(ownedBin)],
    isExecutableFile: () => true, realpath: (file) => file,
  });
  expect(() => windowsProcessListInvocation(env, resolve)).toThrow('inside workspace-owned path');
});

it('uses only the checked PATH lookup for a rooted malformed SystemRoot', () => {
  const fallback = win32.join(hostBin, 'powershell.exe');
  const resolve = vi.fn((candidate: string) => candidate === 'powershell.exe' ? fallback : candidate);
  const invocation = windowsProcessListInvocation({ SystemRoot: win32.join(systemRoot, 'nested') }, resolve);
  expect(invocation.executable, 'a nested rooted override must reach the checked fallback').toBe(fallback);
  expect(resolve.mock.calls).toEqual([['powershell.exe']]);
});

it.runIf(process.platform === 'win32')('standalone kill_command refuses workspace-owned stop executables and their physical aliases', async () => {
  const fixture = await fs.mkdtemp(join(os.tmpdir(), 'unode-standalone-stop-'));
  const workspace = join(fixture, 'workspace');
  const outside = join(fixture, 'outside');
  const alias = join(outside, 'workspace-alias');
  const owned = join(workspace, 'fixture-host-tool.exe');
  const external = join(outside, basename(owned));
  const child = Object.assign(new EventEmitter(), {
    pid: 5151, kill: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(),
  }) as unknown as ChildProcess;
  const provider: CommandExecutionProvider = {
    async acquire() { throw new Error('The synthetic background command needs no foreground lane.'); },
    prepareDirect: () => ({
      ok: true,
      shell: CMD_SHELL,
      execute: async () => { throw new Error('The synthetic command runs only in the background.'); },
      startBackground: () => ({ ok: true, process: child }),
    }),
  };
  const stop = vi.spyOn(processTree, 'terminateChildProcessTree');
  try {
    await fs.mkdir(workspace);
    await fs.mkdir(outside);
    await fs.writeFile(owned, 'executable marker only');
    await fs.writeFile(external, 'executable marker only');
    await fs.symlink(workspace, alias, 'junction');
    stop.mockImplementationOnce(async (process, options) => {
      expect(process).toBe(child);
      const resolve = options?.resolveExecutable;
      expect(resolve).toBeTypeOf('function');
      expect(() => resolve!(owned), 'standalone stop forwards workspace roots').toThrow('inside workspace-owned path');
      expect(() => resolve!(join(alias, basename(owned))), 'the physical workspace boundary').toThrow('inside workspace-owned path');
      expect(resolve!(external)).toBe(await fs.realpath(external));
      process.emit('close', null);
      return { status: 'confirmed-stopped' };
    });
    const tools = new WorkspaceTools(workspace, new Set(['execute']), 'agent', undefined, new CommandPolicy('all'),
      120_000, undefined, undefined, undefined, provider);
    expect(await tools.run('run_command', { command: 'npm run watch', background: true })).toMatchObject({ status: 'success' });
    const stopped = await tools.run('kill_command', { id: 'bg_1' });
    expect(stopped.status, stopped.output).toBe('success');
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    stop.mockRestore();
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
