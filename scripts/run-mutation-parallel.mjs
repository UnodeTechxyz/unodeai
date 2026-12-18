#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AUXILIARY_GROUPS, runAuxiliaryGroup } from './mutation-auxiliary.mjs';
import { deriveExpectedPopulations } from './mutation-expected-population.mjs';
import { validateMutationPlan } from './mutation-receipts.mjs';
import { loadRetirementInputs, verifyRetirements } from './mutation-retirements.mjs';
import { validateMutationAttempts } from './mutation-runtime.mjs';

const workerArg = process.argv.find((arg) => arg.startsWith('--workers='));
const workers = workerArg ? Number(workerArg.slice('--workers='.length)) : 4;
if (!Number.isSafeInteger(workers) || workers < 1 || workers > 8) {
  throw new Error('--workers must be an integer from 1 to 8.');
}
const unexpected = process.argv.slice(2).filter((arg) => arg !== workerArg);
if (unexpected.length > 0) throw new Error(`Unknown option(s): ${unexpected.join(', ')}`);
const gateStarted = Date.now();
const root = resolve('.');

// v0.9.104 (Codex's note on the D0.2 audit): this diagnostic judges the population too, so it first asks the same
// question as the warm aggregation: has any case gone since the last released baseline without a record naming it?
{
  const plan = validateMutationPlan(JSON.parse(readFileSync(join(root, 'scripts', 'mutation-ci-plan.json'), 'utf8')));
  const derived = deriveExpectedPopulations(root);
  verifyRetirements({ plan, ...loadRetirementInputs(root),
    populations: new Map(Object.keys(plan.minimumPopulation).map((group) => [group, derived[group].ids])) });
}

const tasks = [
  ['runner contract', 'scripts/mutation-runtime.selftest.mjs'],
  ['focused runner contract', 'scripts/mutation-focused-runtime.selftest.mjs'],
  ['focused main', 'scripts/mutation-focused-main.mjs'],
  ['focused terminal outcomes', 'scripts/mutation-focused-main.mjs', '--group=terminal-outcome'],
  ['harness sensors', 'scripts/check-harness-sensor-mutations.mjs'],
  ['shared memory', 'scripts/check-shared-memory-trust-mutations.mjs'],
];

function run([label, script, ...args]) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({
      label,
      code: 1,
      stdout,
      stderr: `${stderr}\n${error.stack ?? error}`,
      ms: Date.now() - started,
    }));
    child.on('close', (code) => resolve({ label, code: code ?? 1, stdout, stderr, ms: Date.now() - started }));
  });
}

let next = 0;
const results = [];
async function consume() {
  while (next < tasks.length) {
    const task = tasks[next++];
    console.log(`START ${task[0]}`);
    const result = await run(task);
    results.push(result);
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    console.log(`${result.code === 0 ? 'PASS' : 'FAIL'} ${result.label} (${(result.ms / 1000).toFixed(1)}s)`);
  }
}

console.log(`Running the complete mutation population as ${tasks.length} isolated tasks with ${workers} workers.`);
await Promise.all(Array.from({ length: Math.min(workers, tasks.length) }, consume));
const failures = results.filter((result) => result.code !== 0);
async function countEvidence(label, reportPath, auxiliary) {
  const run = results.find((result) => result.label === label);
  if (run.code !== 0) return 0;
  try {
    if (auxiliary) {
      const group = await runAuxiliaryGroup(root, auxiliary, async () => run);
      if (group.problems.length > 0) throw new Error(group.problems.join(', '));
      return group.killedIds.length;
    }
    const report = JSON.parse(readFileSync(join(root, '.mutation-receipts', reportPath), 'utf8'));
    if (report.status !== 'passed' || report.complete !== true || report.cases.length !== report.populationIds.length
        || new Set(report.cases.map((entry) => entry.id)).size !== report.populationIds.length) {
      throw new Error('the focused report does not cover its complete population');
    }
    for (const entry of report.cases) {
      validateMutationAttempts(entry, `${label}/${entry.id}`);
      if (entry.verdict !== 'killed') throw new Error(`${entry.id} ended ${entry.verdict}`);
    }
    return report.cases.length;
  } catch (error) {
    console.error(`${label}: ${error.message}`);
    failures.push({ label });
    return 0;
  }
}
const [sensors, sharedMemory] = AUXILIARY_GROUPS;
const observedPopulation = {
  main: await countEvidence('focused main', 'main-focused.json'),
  terminalOutcome: await countEvidence('focused terminal outcomes', 'terminal-outcome-focused.json'),
  sensors: await countEvidence('harness sensors', undefined, sensors),
  sharedMemory: await countEvidence('shared memory', undefined, sharedMemory),
};
const minimumPopulation = { main: 52, terminalOutcome: 41, sensors: 43, sharedMemory: 1 };
for (const [group, minimum] of Object.entries(minimumPopulation)) {
  if (observedPopulation[group] < minimum) {
    failures.push({ label: `${group} population ${observedPopulation[group]}/${minimum}` });
  }
}
console.log(`Population observed: main ${observedPopulation.main}, terminal-outcome invariants ${observedPopulation.terminalOutcome}, sensors ${observedPopulation.sensors}, shared memory ${observedPopulation.sharedMemory}.`);
if (failures.length > 0) {
  console.error(`Mutation gate failed in ${failures.length} task(s): ${failures.map((result) => result.label).join(', ')}`);
  process.exitCode = 1;
} else {
  console.log(`Complete mutation population passed (${tasks.length}/${tasks.length} tasks; ${((Date.now() - gateStarted) / 1000).toFixed(1)}s).`);
}
