#!/usr/bin/env node
// Change-scoped mutation feedback for a developer about to push: the focused main and cross-layer terminal-outcome
// invariant cases that the changes since the base (default origin/main, plus staged, unstaged and untracked work)
// can affect, judged on the warm engine. Branch CI runs the same selection, including an all-selected
// result. Only tag CI runs the complete population with auxiliary groups and complete receipts.
//
// This is the only entry that selects cases for the warm engine. The coordinator (mutation-warm-main.mjs) has no
// selector and must not get one.
//
//   npm run test:mutation:changed
//   npm run test:mutation:changed -- --base <git-ref> [--workers=2] [--dry-run]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { changedSelections } from './mutation-changed-selection.mjs';
import { FOCUSED_GROUPS, loadFocusedGroup } from './mutation-expected-population.mjs';
import { mutationProofFile } from './mutation-focused-runtime.mjs';
import { mutationResult, replaceExactlyOnce } from './mutation-runtime.mjs';
import { runWarmEngine, WARM_ENGINE } from './mutation-warm-engine.mjs';
import { assertReleaseRunnerIntegrity } from './release-runner-integrity.mjs';

const ROOT = resolve('.');
const REPORT = join(ROOT, '.mutation-receipts', 'changed-partial.json');

function parseArgs(args) {
  let base = 'origin/main';
  let workers = 2;
  let dryRun = false;
  let ci = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--base' || arg.startsWith('--base=')) {
      base = arg.startsWith('--base=') ? arg.slice('--base='.length) : args[++index];
      if (!base) throw new Error('--base requires a git ref.');
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--ci') {
      ci = true;
    } else if (/^--workers=\d+$/.test(arg)) {
      workers = Number(arg.slice('--workers='.length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 8) throw new Error('--workers must be an integer from 1 to 8.');
  return { base, workers, dryRun, ci };
}

async function main() {
  const { base, workers, dryRun, ci } = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const groups = FOCUSED_GROUPS.map((group) => loadFocusedGroup(ROOT, group));
  const selected = await changedSelections(ROOT, groups, base);
  console.log(`Mutation comparison base: ${selected[0].baseCommit} (${base}).`);
  if (selected[0].runnerInputs.length > 0) {
    console.log(`Changed runner or manifest inputs: ${selected[0].runnerInputs.join(', ')}`);
  }
  const selfTests = [];
  for (const [label, script] of [
    ['runner contract', 'scripts/mutation-runtime.selftest.mjs'],
    ['classifier contract', 'scripts/mutation-focused-runtime.selftest.mjs'],
  ]) {
    const result = spawnSync(process.execPath, [script], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
    if (result.status !== 0) throw new Error(`${label} failed.`);
    selfTests.push(script);
    console.log(`Passed mutation self-test: ${script}`);
  }

  // Every anchor and proof file of every case is checked, selected or not, as the complete run does.
  const originals = new Map();
  const items = [];
  const selections = [];
  for (const [index, group] of groups.entries()) {
    for (const mutation of group.mutations) {
      const proofFile = mutationProofFile(group.proofById.get(mutation.id));
      if (!existsSync(join(ROOT, mutation.file))) throw new Error(`${mutation.id} source file is missing: ${mutation.file}`);
      if (!existsSync(join(ROOT, proofFile))) throw new Error(`${mutation.id} proof file is missing: ${proofFile}`);
      if (!originals.has(mutation.file)) originals.set(mutation.file, readFileSync(join(ROOT, mutation.file), 'utf8'));
      const anchor = replaceExactlyOnce(originals.get(mutation.file), mutation);
      if (anchor.kind === 'invalid') throw new Error(`${mutation.id} INVALID: ${anchor.reason}`);
    }
    const selection = selected[index];
    selections.push({
      group: group.key, selection: selection.label, reason: selection.reason, selected: selection.cases.length,
      population: group.mutations.length, removedIds: selection.removedIds,
    });
    console.log(selection.cases.length === 0
      ? `PARTIAL — 0 mapped cases; full gate not run (${group.label}: ${selection.label}; all ${group.mutations.length} anchors still match).`
      : `PARTIAL ${group.label} mutation run: ${selection.label}; ${selection.cases.length}/${group.mutations.length} cases`);
    for (const note of selection.notes) console.log(note);
    if (selection.removedIds.length > 0) console.log(`Removed ${group.label} cases: ${selection.removedIds.join(', ')}`);
    for (const mutation of selection.cases) {
      const entry = group.proofById.get(mutation.id);
      const proof = entry.proof;
      items.push({ id: mutation.id, group: group.key, file: mutation.file, mutation, proof,
        testFile: mutationProofFile(entry), testName: proof.testName });
    }
  }

  if (!ci && groups.every((group, index) => selected[index].cases.length === group.mutations.length)) {
    console.log('all cases selected: skipped locally, PR CI runs all selected focused cases');
    return;
  }
  if (dryRun) {
    for (const item of items) console.log(`${item.id}\t${item.proof.kind}\t${item.testFile}`);
    console.log(`PARTIAL dry run: ${items.length} selected case(s); no mutations judged and no report written.`);
    return;
  }

  // Never a receipt: the aggregator knows no such schema, and `complete` and `partial` say what this is.
  const report = {
    schema: 'unode-mutation-warm-partial/v1',
    engine: WARM_ENGINE,
    partial: true,
    complete: false,
    base,
    baseCommit: selected[0].baseCommit,
    runnerInputs: selected[0].runnerInputs,
    selfTests,
    status: 'passed',
    selections,
    cases: [],
    durationMs: 0,
  };
  let failure;
  try {
    if (items.length > 0) {
      assertReleaseRunnerIntegrity({
        root: ROOT,
        baseline: JSON.parse(readFileSync(join(ROOT, 'scripts', 'release-test-baseline.json'), 'utf8')),
      });
      const run = await runWarmEngine({ root: ROOT, items, originals, workerCount: workers, log: console.log });
      const counts = { killed: 0, survived: 0, invalid: 0 };
      for (const item of items) {
        const { verdict, firstVerdict, reason, durationMs, attempts } = run.results.get(item.id)
          ?? mutationResult({ verdict: 'invalid', reason: 'the engine returned no result', durationMs: 0 });
        counts[verdict] += 1;
        report.cases.push({ id: item.id, group: item.group, verdict, firstVerdict, reason, durationMs, attempts });
      }
      report.counts = counts;
      const baselineProblems = run.baselines.flatMap((baseline) => baseline.problems);
      if (baselineProblems.length > 0) {
        throw new Error(`Baseline invalid:\n${baselineProblems.slice(0, 10).map((problem) => `  - ${problem}`).join('\n')}`);
      }
      if (counts.invalid > 0) throw new Error(`${counts.invalid} mutation proof(s) were invalid.`);
      if (counts.survived > 0 || counts.killed !== items.length) {
        throw new Error(`${counts.survived} mutant(s) survived; ${counts.killed}/${items.length} killed.`);
      }
    }
  } catch (error) {
    failure = error;
    report.status = 'failed';
    report.error = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  } finally {
    report.durationMs = Date.now() - started;
    mkdirSync(join(ROOT, '.mutation-receipts'), { recursive: true });
    writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (failure) throw failure;
  console.log(`PARTIAL mutation feedback passed for the changes since ${base}${items.length > 0 ? ` (${items.length} case(s) killed in ${((Date.now() - started) / 1000).toFixed(1)}s)` : ''}. Release tags run the complete population.`);
}

try {
  await main();
} catch (error) {
  console.error(`PARTIAL mutation feedback FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
