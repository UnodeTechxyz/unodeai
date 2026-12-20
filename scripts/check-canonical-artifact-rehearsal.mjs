#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 * Rehearse the human side of the canonical CI release flow without a credential or a publish.
 *
 * A person downloads the Ubuntu-built VSIX, compares its SHA-256 with the value CI recorded, and
 * invokes publish:frozen --dry-run first. This test proves that the existing frozen verifier accepts
 * that preflight for either registry with an empty environment and no registry CLI in the fixture.
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const fixtureDir = mkdtempSync(join(tmpdir(), 'unode-canonical-artifact-rehearsal-'));
const fixture = join(fixtureDir, 'downloaded-from-ci.vsix');
const frozenPublisher = join(root, 'scripts', 'publish-frozen.mjs');
const fixtureBytes = 'synthetic downloaded VSIX bytes - no archive is needed before hash verification';

function run(expectedHash, flags) {
  return spawnSync(process.execPath, [
    frozenPublisher,
    '--file', fixture,
    '--sha256', expectedHash,
    ...flags,
    '--dry-run',
  ], {
    cwd: fixtureDir,
    encoding: 'utf8',
    env: {},
    windowsHide: true,
  });
}

try {
  writeFileSync(fixture, fixtureBytes);
  const expected = createHash('sha256').update(fixtureBytes).digest('hex');

  for (const flags of [['--registry', 'ovsx'], ['--registry', 'vsce', '--oidc']]) {
    const accepted = run(expected, flags);
    if (accepted.status !== 0 || !accepted.stdout.includes('dry run: verified only')) {
      throw new Error(`Expected ${flags[1]} to verify the hash offline.\n${accepted.stderr ?? ''}`);
    }
    const rejected = run('0'.repeat(64), flags);
    if (rejected.status !== 1 || !rejected.stderr.includes('SHA-256 MISMATCH')) {
      throw new Error(`Expected ${flags[1]} to refuse the mismatched hash.\n${rejected.stderr ?? ''}`);
    }
  }

  console.log('OK: a CI-artifact dry run needs no publish credential and a planted mismatch is refused.');
} finally {
  rmSync(fixtureDir, { recursive: true, force: true });
}
