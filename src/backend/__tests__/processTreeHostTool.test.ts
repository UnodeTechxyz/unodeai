import * as fs from 'fs/promises';
import * as os from 'os';
import { expect, it } from 'vitest';
import { OBSERVED_HOST_TOOL_TIMEOUT_MS, runHostTool } from '../processTree';

it('runs a host tool in the OS temporary directory', async () => {
  const result = await runHostTool(process.execPath, ['-e', 'console.log(process.cwd())'], OBSERVED_HOST_TOOL_TIMEOUT_MS);
  expect(result?.code).toBe(0);
  expect(await fs.realpath(result!.stdout.trim())).toBe(await fs.realpath(os.tmpdir()));
});
