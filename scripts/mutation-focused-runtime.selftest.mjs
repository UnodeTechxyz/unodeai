import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWarmEngine } from './mutation-warm-engine.mjs';
import {
  affectedMutationCases,
  classifyCheckerProof,
  classifyVitestProof,
  escapeTestName,
  TERMINAL_OUTCOME_PROOF_SCHEMA,
  validateProofManifest,
} from './mutation-focused-runtime.mjs';

const mutation = { id: 'main-one', name: 'boundary one', file: 'src/one.ts' };
const proof = { kind: 'vitest', testFile: 'src/one.test.ts', testName: 'suite proves [one]' };
const manifest = {
  schema: 'unode-main-mutation-proofs/v1',
  cases: [{ id: mutation.id, boundary: mutation.name, sourceFile: mutation.file, proof }],
};
assert.equal(validateProofManifest(manifest, [mutation]).get(mutation.id).proof.testName, proof.testName);
assert.throws(() => validateProofManifest({ ...manifest, cases: [] }, [mutation]), /lacks/);
assert.throws(() => validateProofManifest({ ...manifest, cases: [...manifest.cases, ...manifest.cases] }, [mutation]), /duplicate id/);
assert.throws(() => validateProofManifest({ ...manifest, cases: [{ ...manifest.cases[0], boundary: 'old' }] }, [mutation]), /stale/);
const terminalOutcomeManifest = { ...manifest, schema: TERMINAL_OUTCOME_PROOF_SCHEMA };
assert.equal(validateProofManifest(terminalOutcomeManifest, [mutation], TERMINAL_OUTCOME_PROOF_SCHEMA).size, 1);
assert.throws(() => validateProofManifest(terminalOutcomeManifest, [mutation]), /unode-main-mutation-proofs/);

const run = (status, extras = {}) => ({
  exitCode: status === 'failed' ? 1 : 0,
  tests: [{ file: proof.testFile, name: proof.testName, status, failureMessages: ['expected true'] }],
  collectionErrors: [],
  reportMissing: false,
  ...extras,
});
assert.equal(classifyVitestProof(run('failed'), proof).verdict, 'killed');
assert.equal(classifyVitestProof(run('passed'), proof).verdict, 'survived');
assert.equal(classifyVitestProof(run('passed', {
  exitCode: 1,
  tests: [
    { file: proof.testFile, name: proof.testName, status: 'passed' },
    { file: proof.testFile, name: 'unrelated', status: 'failed' },
  ],
}), proof).verdict, 'invalid');
assert.equal(classifyVitestProof(run('failed', { timedOut: true }), proof).verdict, 'invalid');
assert.equal(classifyVitestProof(run('failed', { error: new Error('crash') }), proof).verdict, 'invalid');
assert.equal(classifyVitestProof(run('failed', { reportMissing: true }), proof).verdict, 'invalid');
assert.equal(classifyVitestProof(run('failed', { collectionErrors: [proof.testFile] }), proof).verdict, 'invalid');
assert.equal(classifyVitestProof(run('failed', { tests: [] }), proof).verdict, 'invalid');
assert.equal(classifyVitestProof(run('failed', { tests: [
  { file: proof.testFile, name: proof.testName, status: 'failed' },
  { file: proof.testFile, name: 'related', status: 'failed' },
] }), proof).verdict, 'killed');
assert.equal(classifyCheckerProof({ exitCode: 1, stdout: 'EXPECTED', stderr: '' }, {
  expectedFinding: 'EXPECTED',
}).verdict, 'killed');
assert.equal(classifyCheckerProof({ exitCode: 1, stdout: 'other', stderr: '' }, {
  expectedFinding: 'EXPECTED',
}).verdict, 'invalid');
assert.equal(classifyCheckerProof({ exitCode: 0 }, { expectedFinding: 'EXPECTED' }).verdict, 'survived');
assert.equal(escapeTestName('suite proves [one] (exact)'), '^suite proves \\[one\\] \\(exact\\)$');

const two = { id: 'main-two', name: 'boundary two', file: 'src/two.ts', from: 'a', to: 'b', expected: /two/ };
const twoEntry = { id: two.id, boundary: two.name, sourceFile: two.file, proof: { kind: 'vitest', testFile: 'src/__tests__/two.test.ts', testName: 'two' } };
const checker = { id: 'main-three', name: 'boundary three', file: 'src/three.ts', from: 'c', to: 'd' };
const checkerEntry = { id: checker.id, boundary: checker.name, sourceFile: checker.file, proof: { kind: 'checker', script: 'scripts/check-three.mjs', expectedFinding: 'THREE' } };
const population = [{ ...mutation, from: 'x', to: 'y' }, two, checker];
const entries = [{ ...manifest.cases[0] }, twoEntry, checkerEntry];
const affected = (changedPaths, { basePopulation = population, baseEntries = entries, removedPaths, knownRemovals } = {}) => affectedMutationCases({
  mutations: population,
  proofById: new Map(entries.map((entry) => [entry.id, entry])),
  basePopulation: new Map(basePopulation.map((item) => [item.id, item])),
  baseProofById: new Map(baseEntries.map((entry) => [entry.id, entry])),
  changedPaths,
  removedPaths,
  knownRemovals,
});
assert.deepEqual(affected([]), { full: false, ids: [], unmapped: [] });
assert.deepEqual(affected(['README.md', 'docs/x.md', 'CHANGELOG.md']), { full: false, ids: [], unmapped: [] });
assert.deepEqual(affected(['src/two.ts']).ids, ['main-two'], 'a changed source file selects its cases');
assert.deepEqual(affected(['src\\two.ts']).ids, ['main-two'], 'Windows separators are normalized');
assert.deepEqual(affected(['src/one.test.ts']).ids, ['main-one'], 'a changed proof test selects the cases it proves');
assert.deepEqual(affected(['scripts/check-three.mjs']).ids, ['main-three'], 'a changed checker selects its cases');
assert.deepEqual(affected(['src/__tests__/__snapshots__/two.test.ts.snap']).ids, ['main-two'], 'a snapshot belongs to its test');
assert.deepEqual(affected(['src/']).ids, ['main-one', 'main-two', 'main-three'], 'an untracked directory covers its files');
assert.deepEqual(affected([], { basePopulation: [population[0], { ...two, to: 'c' }, checker] }).ids, ['main-two'],
  'an edited mutant is selected');
assert.deepEqual(affected([], { basePopulation: [population[0], { ...two, expected: /other/ }, checker] }).ids, ['main-two'],
  'a changed regular expression counts as an edit');
assert.deepEqual(affected([], { basePopulation: [population[0], two] }).ids, ['main-three'], 'a new mutant is selected');
assert.deepEqual(affected([], { baseEntries: [entries[0], { ...twoEntry, proof: { ...twoEntry.proof, testName: 'old' } }, checkerEntry] }).ids,
  ['main-two'], 'a changed proof entry is selected');
for (const shared of ['package.json', 'package-lock.json', 'vitest.config.ts', 'tsconfig.json', 'src/testing/fake.ts',
  'src/views/__tests__/support/webviewBoot.ts', 'src/mcp/__tests__/fixtures/']) {
  const result = affected([shared]);
  assert.equal(result.full, true, `${shared} is shared by every proof`);
  assert.match(result.reason, /shared by every proof/);
}
assert.deepEqual(affected(['scripts/mutation-runtime.mjs', 'scripts/run-mutation-changed.mjs']).ids, [],
  'runner-only edits use the contract self-tests');
assert.deepEqual(affected(['scripts/mutation-runtime.mjs', 'src/two.ts']).ids, ['main-two'],
  'runner edits keep ordinary case impact');
assert.deepEqual(affected(['src/one.test.ts'], {
  baseEntries: [{ ...entries[0], proof: { ...proof, testFile: 'src/old.test.ts' } }, twoEntry, checkerEntry],
  removedPaths: ['src/old.test.ts'],
  knownRemovals: new Set(['src/old.test.ts']),
}).ids, ['main-one'], 'moving a registered proof selects its case');
assert.deepEqual(affected(['src/two.ts'], { removedPaths: ['docs\\old.md'] }), { full: true, reason: 'docs/old.md was deleted or renamed' },
  'a deletion or rename anywhere selects every case');
assert.deepEqual(affected(['src/two.ts', 'src/helper.ts', 'src/__tests__/other.test.ts', 'src/new/', 'docs/x.md']), {
  full: false,
  ids: ['main-two'],
  unmapped: ['src/__tests__/other.test.ts', 'src/helper.ts', 'src/new/'],
}, 'changed src paths that no case names are listed, not silently dropped');
assert.deepEqual(affected(['src/']).unmapped, [], 'an untracked directory holding a mapped file is not unmapped');

// Exercise the real warm engine with checker proofs, not just the classifier. No Vitest controller is needed.
const fixture = mkdtempSync(join(tmpdir(), 'unode-checker-proof-selftest-'));
try {
  const source = 'source.txt';
  writeFileSync(join(fixture, source), 'original');
  mkdirSync(join(fixture, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(join(fixture, 'node_modules', 'vitest', 'package.json'), '{}');
  writeFileSync(join(fixture, 'check.mjs'), `import { readFileSync } from 'node:fs';
const value = readFileSync('source.txt', 'utf8');
if (value === 'kill') { console.error('EXPECTED'); process.exitCode = 1; }
if (value === 'wrong') { console.error('OTHER'); process.exitCode = 1; }
if (value === 'survive') console.log('EXPECTED');
`);
  writeFileSync(join(fixture, 'red.mjs'), `console.error('EXPECTED'); process.exitCode = 1;`);
  const items = ['kill', 'survive', 'wrong', 'missing-anchor', 'red-baseline'].map((id) => {
    const proof = { kind: 'checker', script: id === 'red-baseline' ? 'red.mjs' : 'check.mjs', expectedFinding: 'EXPECTED' };
    return { id, file: source, mutation: { file: source, from: id === 'missing-anchor' ? 'absent' : 'original', to: id },
      proof, testFile: proof.script };
  });
  const result = await runWarmEngine({ root: fixture, items, originals: new Map([[source, 'original']]), workerCount: 1 });
  assert.equal(result.results.size, items.length);
  assert.deepEqual(items.map(({ id }) => result.results.get(id).verdict), ['killed', 'survived', 'invalid', 'invalid', 'invalid']);
  assert.match(result.results.get('wrong').reason, /without the declared finding/);
  assert.match(result.results.get('missing-anchor').reason, /anchor matches zero times/);
  assert.match(result.results.get('red-baseline').reason, /baseline was not green/);
  assert.equal(result.baselines.flatMap((baseline) => baseline.problems).length, 1);
  assert.equal(result.workers.length, 0);
  assert.equal(readFileSync(join(fixture, source), 'utf8'), 'original');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

console.log('focused mutation runtime contract passed (exact manifest, strict killed/survived/invalid classification, change-scoped selection and warm checker execution)');
