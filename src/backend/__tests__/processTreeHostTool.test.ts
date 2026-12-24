import * as fs from 'fs/promises';
import * as os from 'os';
import { win32 } from 'node:path';
import { expect, it, vi } from 'vitest';
import { windowsProcessListInvocation } from '../../host/windowsPowerShellPath';
import { resolveHostExecutable } from '../../security/HostExecutableResolver';
import { OBSERVED_HOST_TOOL_TIMEOUT_MS, runHostTool, terminateProcessTreeObserved } from '../processTree';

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
