#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInventoryDecisions } from './check-public-clean.mjs';
import { MUTATION_SUPPLEMENT_FILE } from './mutation-focused-runtime.mjs';
import {
  POPULATION_IDS_FILE, RETIREMENTS_FILE, validatePopulationBaseline, validateRetirements,
} from './mutation-retirements.mjs';
import {
  RELEASE_TEST_BASELINE_FILE, RELEASE_TEST_SKIP_LISTS, RELEASE_TEST_SUPPLEMENT_FILE, loadReleaseTestBaseline,
} from './release-test-baseline.mjs';
import { reporterIdentityFromVitestList } from './release-test-classifier.mjs';
import { capLocalReleaseWorkers } from './release-test-workers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scriptPath = (file) => join(root, 'scripts', file);
const read = (file) => JSON.parse(readFileSync(scriptPath(file), 'utf8'));
const inventoryPath = scriptPath('public-drop-inventory.tsv');
const decisions = existsSync(inventoryPath) ? readInventoryDecisions(readFileSync(inventoryPath, 'utf8')) : undefined;
for (const supplement of [MUTATION_SUPPLEMENT_FILE, RELEASE_TEST_SUPPLEMENT_FILE]) {
  if ((decisions && decisions.get(`scripts/${supplement}`) !== 'private')
      || (!decisions && existsSync(scriptPath(supplement)))) {
    throw new Error(`The public-drop inventory must classify ${supplement} as private.`);
  }
}

const plan = read('mutation-ci-plan.json');
const population = validatePopulationBaseline(read(POPULATION_IDS_FILE), plan);
const { retirements } = validateRetirements(read(RETIREMENTS_FILE), plan);
for (const { group, ids } of retirements) {
  for (const id of ids) {
    if (!population.groups[group].includes(id)) {
      throw new Error(`${RETIREMENTS_FILE} names ${group} case ${id}, which the public baseline never had.`);
    }
  }
}

const baseline = read(RELEASE_TEST_BASELINE_FILE);
loadReleaseTestBaseline(root);
// Public pretest has no excluded files to inspect. Run the full collection check
// explicitly in a public clone when verifying the export before publication.
if (!decisions && process.argv.includes('--private-pretest')) process.exit(0);
const { createVitest } = await import('vitest/node');
const { maxWorkers } = capLocalReleaseWorkers([]);
const vitest = await createVitest('test', { root, watch: false, run: true, maxWorkers, reporters: [] });

async function collectNames(specifications) {
  if (specifications.length === 0) return [];
  // Collection expands parameterized tests and retains skipped cases in the module tree.
  // Vitest's list CLI filters skipped cases out of its JSON output.
  const { testModules, unhandledErrors } = await vitest.collectTests(specifications);
  const errors = [...unhandledErrors, ...testModules.flatMap((module) => [
    ...module.errors(),
    ...[...module.children.allSuites()].flatMap((suite) => suite.errors()),
  ])];
  if (errors.length) throw new AggregateError(errors, 'Public baseline test collection failed.');
  const requested = new Set(specifications.map(({ moduleId }) => moduleId));
  const collected = testModules.filter(({ moduleId }) => requested.has(moduleId));
  if (collected.length !== specifications.length) throw new Error('Public baseline test collection missed files.');
  return collected.flatMap((module) =>
    [...module.children.allTests()].map((test) => reporterIdentityFromVitestList(test.fullName)));
}

const skipEntries = RELEASE_TEST_SKIP_LISTS.flatMap((list) =>
  Object.entries(baseline[list] ?? {}).flatMap(([platform, skips]) =>
    skips.map((name) => ({ list, platform, name }))));

function checkPublicNames(entries, publicTests) {
  const names = new Set(publicTests);
  const violations = entries.filter(({ name }) => !names.has(name)).map(({ list, platform, name }) =>
    `${list}.${platform} names a test absent from the public drop: ${name}.`);
  if (violations.length > 0) throw new Error(violations.join('\n'));
}

try {
  const files = await vitest.getRelevantTestSpecifications();
  if (decisions) {
    const isPublic = ({ moduleId }) => decisions.get(relative(root, moduleId).split(sep).join('/')) === 'public';
    const privateFiles = files.filter((file) => !isPublic(file));
    const privateNames = new Set(await collectNames(privateFiles));
    const candidates = skipEntries.filter(({ name }) => privateNames.has(name));
    // A name shared by an exported module is valid for the public gate. Collect public modules
    // only when there is a candidate so normal private pretest needs only the excluded modules.
    if (candidates.length > 0) checkPublicNames(candidates, await collectNames(files.filter(isPublic)));
    console.log(`Public gate baselines passed (${retirements.length} retirement records, ${privateFiles.length} excluded test files checked).`);
  } else {
    const publicTests = await collectNames(files);
    checkPublicNames(skipEntries, publicTests);
    if (files.length < baseline.minimumFiles || publicTests.length < baseline.minimumTests) {
      throw new Error(`Public discovery is below the release floor: ${files.length}/${baseline.minimumFiles} files, ${publicTests.length}/${baseline.minimumTests} tests.`);
    }
    console.log(`Public gate baselines passed (${retirements.length} retirement records, ${files.length} files, ${publicTests.length} tests).`);
  }
} finally {
  await vitest.close();
}
