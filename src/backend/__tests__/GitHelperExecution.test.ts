import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { gitPathStatus } from '../gitPathStatus';
import { hostNativeSpawnOptions } from '../../security/HostExecutableResolver';

const { spawn, resolveHostExecutable } = vi.hoisted(() => ({
  spawn: vi.fn(),
  resolveHostExecutable: vi.fn(),
}));
vi.mock('child_process', () => ({ spawn }));
vi.mock('../../security/HostExecutableResolver', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../security/HostExecutableResolver')>(),
  resolveHostExecutable,
}));

describe('host Git helper execution', () => {
  it('passes host-spelled cwd and literal arguments to resolved Git without a shell', async () => {
    const root = path.resolve('Mixed Case & Workspace');
    const target = path.join(root, 'File Name.txt');
    const git = path.resolve('Host Programs', 'git');
    resolveHostExecutable.mockReturnValue(git);
    spawn.mockImplementation(() => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => { proc.stdout.emit('data', Buffer.from(' M File Name.txt\0')); proc.emit('close', 0); });
      return proc;
    });
    expect(await gitPathStatus(target, 'file')).toEqual({
      repository: true, entries: [{ path: target, folder: false, state: 'changed' }],
    });
    expect(resolveHostExecutable).toHaveBeenCalledExactlyOnceWith('git', { workspaceRoots: [root] });
    expect(spawn).toHaveBeenCalledExactlyOnceWith(git, [
      '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', root,
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--', 'File Name.txt',
    ], expect.objectContaining({ cwd: root, shell: false }));
    expect(hostNativeSpawnOptions(root)).toEqual({ cwd: root, shell: false });
  });
});
