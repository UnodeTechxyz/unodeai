#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 * Mutation gate for the v0.9.36 Harness Lab sensors.
 *
 * Every Requirement.met initializer is replaced with true, one at a time, in a temporary copy.
 * A passing focused suite means that requirement is unconstrained and the mutant survived.
 *
 * The TypeScript AST finds property assignments rather than matching line text. This matters for E2,
 * whose object brace and met property are on different lines and was missed by the first manual sweep.
 * The working tree is never mutated.
 *--------------------------------------------------------------------------------------------*/

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { SENSOR_SOURCE as SOURCE, SENSOR_SUITE as SUITE, reportAuxiliaryCase, sensorRequirements } from './mutation-auxiliary.mjs';
import { mutationDiagnostic } from './mutation-focused-runtime.mjs';
import { mutationResult, replaceExactlyOnce, shouldRetryMutation } from './mutation-runtime.mjs';

const ROOT = resolve('.');
const SANDBOX_ROOT = process.env.RUNNER_TEMP && process.env.RUNNER_TEMP.trim()
  ? process.env.RUNNER_TEMP.trim()
  : tmpdir();
const SANDBOX = join(SANDBOX_ROOT, 'unodeai-harness-mutation-' + process.pid);

function resolveNodeModules(start) {
  let directory = start;
  for (;;) {
    const candidate = join(directory, 'node_modules');
    if (existsSync(join(candidate, 'vitest')) && existsSync(join(candidate, 'typescript'))) {
      return candidate;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      throw new Error('Could not find populated node_modules above ' + start + '.');
    }
    directory = parent;
  }
}

function copyFile(relativePath) {
  const target = join(SANDBOX, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(join(ROOT, relativePath), target);
}

function prepareSandbox() {
  mkdirSync(join(SANDBOX, 'src'), { recursive: true });
  cpSync(join(ROOT, 'src', 'harness'), join(SANDBOX, 'src', 'harness'), { recursive: true });
  for (const file of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src/__tests__/support/adminPolicyFixtureSetup.ts']) {
    copyFile(file);
  }
  symlinkSync(
    resolveNodeModules(ROOT),
    join(SANDBOX, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
}

function cleanup() {
  try { rmdirSync(join(SANDBOX, 'node_modules')); } catch { /* junction may already be absent */ }
  try { rmSync(SANDBOX, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
}

function runFocusedSuite() {
  const nodeModules = resolveNodeModules(ROOT);
  const vitest = join(nodeModules, 'vitest', 'vitest.mjs');
  const preserve = '--preserve-symlinks --preserve-symlinks-main';
  const nodeOptions = ((process.env.NODE_OPTIONS || '') + ' ' + preserve).trim();
  return spawnSync(process.execPath, [vitest, 'run', SUITE], {
    cwd: SANDBOX,
    // The Vite cache stays in the sandbox and goes with it. Left to the default it lands, through the junction,
    // in the real node_modules as one directory per run that nothing removes.
    env: { ...process.env, NODE_OPTIONS: nodeOptions, UNODE_VITEST_CACHE_DIR: join(SANDBOX, '.vite-cache') },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function reportFailure(result) {
  const output = outputOf(result);
  if (output) {
    console.error(output.slice(-6000));
  }
  if (result.error) {
    console.error(result.error);
  }
}

function outputOf(result) {
  return ((result.stdout || '') + '\n' + (result.stderr || '')).trim();
}

function isExpectedAssertionFailure(result, requirement) {
  const output = outputOf(result);
  return result.status === 1
    && !result.error
    && !result.signal
    && output.includes('AssertionError')
    && output.includes("['" + requirement.id + "']");
}

let gatePassed = false;
try {
  prepareSandbox();
  const sourcePath = join(SANDBOX, SOURCE);
  const original = readFileSync(sourcePath, 'utf8');
  const requirements = sensorRequirements(original);
  if (requirements.length === 0) {
    throw new Error('No Requirement.met property assignments found.');
  }
  if (new Set(requirements.map((requirement) => requirement.id)).size !== requirements.length) {
    throw new Error('Requirement ids must be unique.');
  }
  const invalidAnchors = requirements.flatMap((requirement) => {
    const applied = replaceExactlyOnce(original, { file: SOURCE, from: requirement.from, to: requirement.to });
    return applied.kind === 'invalid' ? [`[${requirement.id}] ${applied.reason}`] : [];
  });
  if (invalidAnchors.length > 0) {
    throw new Error('Sensor mutation population contains invalid anchors:\n' + invalidAnchors.map((item) => '  - ' + item).join('\n'));
  }

  const baseline = runFocusedSuite();
  if (baseline.status !== 0) {
    console.error('Focused suite is not green on unmutated source.');
    reportFailure(baseline);
  } else {
    console.log('baseline green; AST found ' + requirements.length + ' sensor requirements');
    const survivors = [];
    const invalidRuns = [];

    for (const [index, requirement] of requirements.entries()) {
      const applied = replaceExactlyOnce(original, {
        file: SOURCE,
        from: requirement.from,
        to: requirement.to,
      });
      if (applied.kind === 'invalid') {
        const number = String(index + 1).padStart(2, '0');
        console.log('INVALID  ' + number + '  [' + requirement.id + '] ' + requirement.reason);
        invalidRuns.push({ requirement, reason: applied.reason });
        writeFileSync(sourcePath, original, 'utf8');
        continue;
      }
      const attempt = () => {
        const started = Date.now();
        try {
          writeFileSync(sourcePath, applied.text, 'utf8');
          const run = runFocusedSuite();
          const durationMs = Date.now() - started;
          if (run.status === 0) return { verdict: 'survived', durationMs };
          if (isExpectedAssertionFailure(run, requirement)) return { verdict: 'killed', durationMs };
          return { verdict: 'invalid', durationMs, reason: 'sensor suite failed without the expected assertion',
            diagnostic: mutationDiagnostic(outputOf(run).split(/\r?\n/)) };
        } finally {
          writeFileSync(sourcePath, original, 'utf8');
        }
      };
      const first = attempt();
      const result = mutationResult(first, shouldRetryMutation(first) ? attempt() : undefined);
      reportAuxiliaryCase(`sensor:${requirement.id}`, result);
      const survived = result.verdict === 'survived';
      const killed = result.verdict === 'killed';
      const number = String(index + 1).padStart(2, '0');
      const label = survived ? 'SURVIVED' : killed ? 'killed  ' : 'INVALID ';
      console.log(label + ' ' + number + '  [' + requirement.id + '] ' + requirement.reason);
      if (survived) {
        survivors.push(requirement);
      } else if (!killed) {
        invalidRuns.push({ requirement, reason: result.attempts.at(-1).error });
      }
    }
    writeFileSync(sourcePath, original, 'utf8');

    if (survivors.length > 0) {
      console.error('\n' + survivors.length + ' requirement mutant(s) survived:');
      for (const survivor of survivors) {
        console.error('  - [' + survivor.id + '] ' + survivor.reason);
      }
    }
    if (invalidRuns.length > 0) {
      console.error('\n' + invalidRuns.length + ' invalid mutation run(s):');
      for (const invalid of invalidRuns) {
        console.error('  - [' + invalid.requirement.id + '] ' + invalid.requirement.reason);
        if (invalid.reason) {
          console.error('    ' + invalid.reason);
        } else {
          reportFailure(invalid.result);
        }
      }
    }
    if (survivors.length === 0 && invalidRuns.length === 0) {
      console.log('\nevery sensor requirement mutant killed (' + requirements.length + '/' + requirements.length + ')');
      gatePassed = true;
    }
  }
} catch (error) {
  console.error(error);
} finally {
  cleanup();
}

if (!gatePassed) {
  process.exitCode = 1;
}
