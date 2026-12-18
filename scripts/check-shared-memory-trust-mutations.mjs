#!/usr/bin/env node
/* Re-runnable v0.9.79 trust-priority mutation proof. The working tree is never mutated. */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SHARED_MEMORY, reportAuxiliaryCase } from './mutation-auxiliary.mjs';
import { classifyVitestProof, escapeTestName, mutationDiagnostic } from './mutation-focused-runtime.mjs';
import { mutationResult, replaceExactlyOnce, shouldRetryMutation } from './mutation-runtime.mjs';

const ROOT = resolve('.');
const SANDBOX = join(process.env.RUNNER_TEMP?.trim() || tmpdir(), `unodeai-memory-mutation-${process.pid}`);
const SOURCE = SHARED_MEMORY.source;
const SUITE = 'src/session/__tests__/SharedMemory.test.ts';
const PROOF_NAME = 'SharedMemory uses exact-row human attestation for admission priority and never semantic kind';
const FILES = [SOURCE, SUITE, 'src/backend/workspacePath.ts', 'src/backend/pathContainment.ts', 'src/types.ts', 'vitest.config.ts', 'src/__tests__/support/adminPolicyFixtureSetup.ts'];

function copy(relativePath) {
  const target = join(SANDBOX, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(ROOT, relativePath), target);
}

function nodeModules(start) {
  let directory = start;
  for (;;) {
    const candidate = join(directory, 'node_modules');
    if (existsSync(join(candidate, 'vitest'))) return candidate;
    const parent = dirname(directory);
    if (parent === directory) throw new Error('Could not locate node_modules with vitest.');
    directory = parent;
  }
}

function runProof(baseline = false) {
  const started = Date.now();
  const cli = join(nodeModules(ROOT), 'vitest', 'vitest.mjs');
  const report = join(SANDBOX, 'proof.json');
  rmSync(report, { force: true });
  const selection = baseline ? [] : ['-t', escapeTestName(PROOF_NAME)];
  const run = spawnSync(process.execPath, [cli, 'run', SUITE, ...selection,
    '--maxWorkers=1', '--reporter=json', `--outputFile=${report}`], {
    cwd: SANDBOX,
    windowsHide: true,
    timeout: 60_000,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --preserve-symlinks --preserve-symlinks-main`.trim(),
      // The Vite cache stays in the sandbox and goes with it, instead of landing in the real node_modules.
      UNODE_VITEST_CACHE_DIR: join(SANDBOX, '.vite-cache'),
    },
  });
  let json;
  try { json = JSON.parse(readFileSync(report, 'utf8')); } catch { /* classified as missing */ }
  const files = json?.testResults ?? [];
  const tests = files.flatMap((file) => (file.assertionResults ?? []).map((assertion) => ({
    file: SUITE, name: assertion.fullName, status: assertion.status, failureMessages: assertion.failureMessages,
  })));
  const collectionErrors = files.filter((file) => file.status === 'failed'
    && !file.assertionResults?.some((test) => test.status === 'failed'));
  const outcome = classifyVitestProof({ exitCode: run.status, error: run.error, reportMissing: !json, tests, collectionErrors },
    { testFile: SUITE, testName: PROOF_NAME, expectedFailure: 'AssertionError' });
  return { ...outcome, durationMs: Date.now() - started,
    diagnostic: mutationDiagnostic([...collectionErrors.map((file) => file.message), ...tests.flatMap((test) => test.failureMessages ?? [])]) };
}

function cleanup() {
  try { rmdirSync(join(SANDBOX, 'node_modules')); } catch { /* absent */ }
  try { rmSync(SANDBOX, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
}

try {
  FILES.forEach(copy);
  symlinkSync(nodeModules(ROOT), join(SANDBOX, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const sourcePath = join(SANDBOX, SOURCE);
  const source = readFileSync(sourcePath, 'utf8');
  const trusted = '.filter((note) => attestedDigests.has(note.digest))';
  const untrusted = '.filter((note) => !attestedDigests.has(note.digest))';
  const trustedMutation = replaceExactlyOnce(source, {
    file: SOURCE,
    from: trusted,
    to: ".filter((note) => note.kind === 'contract')",
  });
  if (trustedMutation.kind === 'invalid') {
    throw new Error(`INVALID trusted-note mutation: ${trustedMutation.reason}`);
  }
  const untrustedMutation = replaceExactlyOnce(trustedMutation.text, {
    file: SOURCE,
    from: untrusted,
    to: ".filter((note) => note.kind !== 'contract')",
  });
  if (untrustedMutation.kind === 'invalid') {
    throw new Error(`INVALID untrusted-note mutation: ${untrustedMutation.reason}`);
  }
  if (runProof(true).verdict !== 'survived') throw new Error('Shared-memory mutation baseline is not green.');
  console.log('shared-memory mutation baseline green');
  const attempt = () => {
    try {
      writeFileSync(sourcePath, untrustedMutation.text, 'utf8');
      return runProof();
    } finally {
      writeFileSync(sourcePath, source, 'utf8');
    }
  };
  const first = attempt();
  const result = mutationResult(first, shouldRetryMutation(first) ? attempt() : undefined);
  reportAuxiliaryCase(SHARED_MEMORY.id, result);
  if (result.verdict === 'survived') throw new Error('SURVIVED: an agent-selected contract regained trust/admission priority.');
  if (result.verdict === 'invalid') throw new Error(`INVALID: ${result.attempts.at(-1).error}`);
  console.log(SHARED_MEMORY.killedLine);
} finally {
  cleanup();
}
