import assert from 'node:assert/strict';
import { test } from 'vitest';
import { capLocalReleaseWorkers } from './release-test-workers.mjs';

test('local unit worker cap respects host parallelism and the release-chain argument', () => {
  assert.deepEqual(capLocalReleaseWorkers([], 8), { args: ['--maxWorkers=4'], maxWorkers: 4 });
  assert.deepEqual(capLocalReleaseWorkers([], 2), { args: ['--maxWorkers=2'], maxWorkers: 2 });
  assert.deepEqual(capLocalReleaseWorkers(['--maxWorkers=3'], 8), { args: ['--maxWorkers=3'], maxWorkers: 3 });
  assert.deepEqual(capLocalReleaseWorkers(['--maxWorkers=8'], 8), { args: ['--maxWorkers=4'], maxWorkers: 4 });
});

test('local unit runner forwards one worker option and preserves the remaining arguments', () => {
  assert.deepEqual(capLocalReleaseWorkers(['path.test.ts', '--max-workers', '25%', '--maxWorkers=9', '--', 'argument'], 8), {
    args: ['--maxWorkers=2', 'path.test.ts', '--', 'argument'],
    maxWorkers: 2,
  });
  assert.throws(() => capLocalReleaseWorkers(['--maxWorkers'], 8), /requires a positive integer/);
});
