import { ChildProcess, type spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, realpath } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { discoverClaudeModels } from '../ClaudeModelDiscovery';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'unode-discovery-test-')));
  const lstat = fs.lstat;
  // The test runner's TEMP can itself be in a checkout. Treat the fixture root as the fake machine's root.
  vi.spyOn(fs, 'lstat').mockImplementation((file, options) => typeof file === 'string'
    && !file.startsWith(root + path.sep) ? Promise.reject(new Error('Outside fixture')) : lstat(file, options));
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

function fixture(reply: (request: { request_id: string }) => unknown) {
  const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const requests: unknown[] = [];
  child.stdin.on('data', chunk => {
    const request = JSON.parse(String(chunk));
    requests.push(request);
    const response = reply(request);
    if (response) child.stdout.write(JSON.stringify(response) + '\n');
    child.stderr.write('synthetic-stderr-secret');
  });
  const start = vi.fn(() => child);
  const stop = vi.fn(async () => ({ status: 'unknown' as const, detail: 'fixture' }));
  return { requests, start, stop, options: { executable: 'synthetic-claude', neutralParent: path.join(root, 'neutral'),
    workspaceRoots: [], isCurrent: () => true, spawn: start as unknown as typeof spawn, stop } };
}

it('uses isolated settings and sends exactly one initialize request, then stops without forwarding account data', async () => {
  const f = fixture(request => ({ type: 'control_response', response: { request_id: request.request_id, subtype: 'success', response: {
    models: [{ value: 'opus', displayName: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' }],
    account: { email: 'invented-email@example.invalid' },
  } } }));
  expect(await discoverClaudeModels(f.options)).toEqual([{ id: 'opus', name: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' }]);
  expect(f.requests).toEqual([{ type: 'control_request', request_id: 'unode-model-inventory', request: { subtype: 'initialize' } }]);
  expect(f.start).toHaveBeenCalledWith('synthetic-claude', [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--strict-mcp-config', '--tools', '',
    '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
  ], expect.objectContaining({ shell: false, cwd: expect.stringContaining('neutral') }));
  expect(f.stop).toHaveBeenCalledTimes(1);
  expect(await readdir(f.options.neutralParent)).toEqual([]);
});

it('stops on timeout and hides the failed response', async () => {
  const silent = fixture(() => undefined);
  expect(await discoverClaudeModels({ ...silent.options, timeoutMs: 5 })).toEqual([]);
  expect(silent.stop).toHaveBeenCalledTimes(1);
  const failed = fixture(request => ({ type: 'control_response', response: { request_id: request.request_id,
    subtype: 'error', error: 'invented-account-secret' } }));
  expect(await discoverClaudeModels(failed.options)).toEqual([]);
  expect(failed.stop).toHaveBeenCalledTimes(1);
});

it('does not start in a repository or after selection changed', async () => {
  const f = fixture(() => undefined);
  await mkdir(path.join(root, '.git'));
  expect(await discoverClaudeModels(f.options)).toEqual([]);
  await rm(path.join(root, '.git'), { recursive: true });
  expect(await discoverClaudeModels({ ...f.options, isCurrent: () => false })).toEqual([]);
  expect(f.start).not.toHaveBeenCalled();
});
