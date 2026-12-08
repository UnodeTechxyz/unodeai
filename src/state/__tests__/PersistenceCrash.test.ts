import { fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PersistenceLane } from '../PersistenceLane';

describe('isolated persistence crash', () => {
  it.each(['pending', 'count', 'time'])('keeps acknowledged barriers on kill after %s', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'unode-persistence-'));
    const file = join(root, 'journal');
    const child = fork(join(__dirname, 'fixtures/persistence-crash.mjs'), [file, mode], { execArgv: ['--experimental-transform-types'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`fixture exited ${code}`)));
        child.once('message', () => { child.kill('SIGKILL'); resolve(); });
      });
      await new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', () => resolve()); });
      const records = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(records.slice(0, 3)).toEqual([['admission-incomplete'], ['ordinary-committed', 31], ['admission-incomplete', 'ordinary-before-barrier', 'receipt']]);
      expect(records.flat()).not.toContain('unflushed');
      if (mode === 'count') expect(records.at(-1)).toEqual(['count-committed', 31]);
      if (mode === 'time') expect(records.at(-1)).toEqual(['time-committed']);
    } finally {
      child.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('keeps independent writer shards and cancels a pending shared log before clear', async () => {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), 'unode-s3-writers-'));
  const lane = (key: string) => new PersistenceLane<string[]>(items => writeFileSync(join(root, key), JSON.stringify(items)), error => { throw error; });
  const read = (key: string) => JSON.parse(readFileSync(join(root, key), 'utf8'));
  try {
    const a = lane('run-a'), b = lane('run-b');
    const logA = lane('shared-log'), logB = lane('shared-log');
    await a.barrier(['task-a', 'receipt-a']);
    await b.barrier(['task-b', 'grant-b']);
    await logA.barrier(['old']);
    logA.ordinary(() => ['old', 'ordinary-a']);
    await logA.barrier([]);
    await logB.barrier(['replacement']);
    await logA.close();
    await vi.advanceTimersByTimeAsync(250);
    expect(read('shared-log')).toEqual(['replacement']);
    expect(read('run-a')).toEqual(['task-a', 'receipt-a']);
    expect(read('run-b')).toEqual(['task-b', 'grant-b']);
  } finally { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); }
});
