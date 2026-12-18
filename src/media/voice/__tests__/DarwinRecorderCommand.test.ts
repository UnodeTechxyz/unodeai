import type { ExecFileException, ExecFileOptions } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { runDarwinRecorder } from '../platform/darwin-arm64/VoiceRecorderCommand';
import { verifiedDarwinRecorder } from '../platform/darwin-arm64/VoiceRecorderIntegrity';

const execFile = vi.hoisted(() => vi.fn<(
  file: string, args: string[], options: ExecFileOptions, done: (error: ExecFileException | null) => void,
) => void>());
vi.mock('node:child_process', () => ({ execFile }));
vi.mock('../platform/darwin-arm64/VoiceRecorderIntegrity', () => ({ verifiedDarwinRecorder: vi.fn() }));

const root = resolve('fixture');
const file = join(root, 'resources', 'voice', 'darwin-arm64', 'audio-capture');

beforeEach(() => {
  execFile.mockReset();
  vi.mocked(verifiedDarwinRecorder).mockReset().mockReturnValue(file);
});

it('launches the verified helper with an empty environment and returns its ordinary exit status', async () => {
  execFile.mockImplementationOnce((_file, _args, _options, done) => {
    done(Object.assign(new Error('Proxy is configured'), { code: 20, killed: false }));
  });
  const args = ['--proxy', 'https://www.unodetech.xyz/v1/realtime'];

  await expect(runDarwinRecorder(root, args, 2000)).resolves.toBe(20);
  expect(verifiedDarwinRecorder).toHaveBeenCalledExactlyOnceWith(root, true);
  expect(execFile).toHaveBeenCalledExactlyOnceWith(file, args, expect.objectContaining({
    cwd: dirname(file), env: {}, shell: false, timeout: 2000,
  }), expect.any(Function));
});

it.each([
  ['terminated by a signal', { code: null, killed: true, signal: 'SIGTERM' }],
  ['timed out and exited with a numeric status after termination', { code: 20, killed: true }],
] as const)('rejects a helper that was %s', async (_case, exit) => {
  execFile.mockImplementationOnce((_file, _args, _options, done) => {
    done(Object.assign(new Error('Helper terminated'), exit));
  });

  await expect(runDarwinRecorder(root, ['--proxy', 'https://www.unodetech.xyz/v1/realtime'], 2000))
    .rejects.toThrow('Darwin recorder command could not complete.');
});
