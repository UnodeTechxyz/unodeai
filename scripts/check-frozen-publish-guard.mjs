#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 * Load-bearing release-integrity regression: a deliberately wrong expected hash must prevent an
 * upload before credentials or registry CLIs are consulted.
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const fixtureDir = mkdtempSync(join(tmpdir(), 'unode-frozen-publish-guard-'));
const fixture = join(fixtureDir, 'accepted-but-tampered.vsix');
const frozenPublisher = join(root, 'scripts', 'publish-frozen.mjs');
const impossibleHash = '0'.repeat(64);

try {
  writeFileSync(fixture, 'this is intentionally not a valid VSIX; the hash guard runs before upload');
  for (const flags of [['--registry', 'ovsx'], ['--registry', 'vsce', '--oidc']]) {
    const result = spawnSync(process.execPath, [
      frozenPublisher, '--file', fixture, '--sha256', impossibleHash, ...flags,
    ], { cwd: fixtureDir, env: {}, encoding: 'utf8', windowsHide: true });
    if (result.status !== 1 || !result.stderr.includes('SHA-256 MISMATCH')) {
      throw new Error(`Expected ${flags[1]} to refuse the mismatched hash.\n${result.stderr ?? ''}`);
    }
  }
  console.log('OK: both publish commands refused the planted SHA-256 mismatch.');
} finally {
  rmSync(fixtureDir, { recursive: true, force: true });
}
