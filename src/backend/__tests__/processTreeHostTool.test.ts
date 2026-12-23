import * as fs from 'fs/promises';
import * as os from 'os';
import { expect, it, vi } from 'vitest';
import { OBSERVED_HOST_TOOL_TIMEOUT_MS, runHostTool, terminateProcessTreeObserved } from '../processTree';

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
    resolveExecutable: name => name,
    runHostTool,
    kill,
  });
  expect(runHostTool.mock.calls[0]).toEqual([
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', expect.stringMatching(/^\$env:PSModulePath = "\$PSHOME\\Modules"; Get-CimInstance /)],
    OBSERVED_HOST_TOOL_TIMEOUT_MS,
  ]);
});
