import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { MAIN_PROOF_SCHEMA, MUTATION_SUPPLEMENT_FILE, readFocusedManifest } from './mutation-focused-runtime.mjs';
import { runWarmEngine } from './mutation-warm-engine.mjs';
import { mutationResult, shouldRetryMutation, validateMutationAttempts } from './mutation-runtime.mjs';
import { AUXILIARY_GROUPS, runAuxiliaryGroup } from './mutation-auxiliary.mjs';
import { sameAggregateRetryEvidence, validateAggregateRetryEvidence, validateMutationReceipt } from './mutation-receipts.mjs';

it('retries only invalid proofs without a registry error or observed survival', () => {
  expect(shouldRetryMutation({ verdict: 'invalid' })).toBe(true);
  for (const result of [{ verdict: 'survived' }, { verdict: 'killed' },
    { verdict: 'invalid', registryError: true }, { verdict: 'invalid', proofVerdict: 'survived' }]) {
    expect(shouldRetryMutation(result)).toBe(false);
  }
});

it('rejects missing, inconsistent or non-fresh attempt evidence', () => {
  const invalid = { verdict: 'invalid', durationMs: 2, epoch: 1, reason: 'test collection failed' };
  const killed = { verdict: 'killed', durationMs: 1, epoch: 2 };
  const good = mutationResult(invalid, killed);
  expect(() => validateMutationAttempts(good, 'proof')).not.toThrow();
  for (const bad of [
    { ...good, attempts: undefined },
    { ...good, attempts: [good.attempts[1]] },
    mutationResult({ ...invalid, reason: '' }, killed),
    mutationResult(killed, killed),
    mutationResult(invalid, { ...killed, epoch: 1 }),
    { ...good, verdict: 'survived' },
  ]) expect(() => validateMutationAttempts(bad, 'proof')).toThrow();
});

it('collects auxiliary retry evidence and refuses a pass without matching attempts', async () => {
  const group = AUXILIARY_GROUPS.find(({ key }) => key === 'shared-memory');
  const id = group.ids()[0];
  const entry = { id, verdict: 'killed', firstVerdict: 'invalid', durationMs: 1, attempts: [
    { verdict: 'invalid', durationMs: 2, error: 'test collection failed' }, { verdict: 'killed', durationMs: 1 },
  ] };
  const stdout = 'killed: agent-selected contract cannot regain trust/admission priority\n';
  const collect = (suffix = '') => runAuxiliaryGroup(resolve('.'), group, async () => ({ code: 0, stdout: stdout + suffix, stderr: '' }));
  await expect(collect(`Mutation case: ${JSON.stringify(entry)}\n`)).resolves.toMatchObject({ cases: [entry], problems: [] });
  await expect(collect()).resolves.toMatchObject({ problems: [`${id} is missing matching attempt history`] });
});

it('requires attempt history on new passing receipts', () => {
  const entry = { id: 'm1', verdict: 'killed', firstVerdict: 'killed', durationMs: 1 };
  const receipt = {
    schema: 'unode-mutation-shard-receipt/v3', jobKey: 'warm', engine: 'warm-vitest-v2',
    controllerEpochs: 1, workerRestarts: 0, sourceCommit: 'a'.repeat(40), dirty: false, complete: false,
    status: 'passed', durationMs: 1, groups: [{ name: 'main', shard: null, manifestSha256: 'b'.repeat(64),
      populationIds: ['m1'], admittedIds: ['m1'], killedIds: ['m1'], cases: [entry] }],
  };
  expect(() => validateMutationReceipt(receipt)).toThrow(/missing or invalid mutation attempts/);
  entry.attempts = [{ verdict: 'killed', durationMs: 1 }];
  expect(validateMutationReceipt(receipt)).toBe(receipt);
});

it('requires aggregate retry evidence to be complete and match across coordinators', () => {
  const schema = 'unode-mutation-aggregate/v2';
  const entry = { group: 'main', id: 'm1', verdict: 'killed', firstVerdict: 'invalid', durationMs: 1, attempts: [
    { verdict: 'invalid', durationMs: 2, error: 'test collection failed' }, { verdict: 'killed', durationMs: 1 },
  ] };
  const report = { schema, retriedCases: [entry] };
  const validate = (value) => validateAggregateRetryEvidence(value, { main: 1 }, 'aggregate');
  expect(() => validate(report)).not.toThrow();
  expect(() => validate({ schema })).toThrow(/missing retry evidence/);
  expect(() => validate({ schema, retriedCases: [{ ...entry, firstVerdict: 'killed', attempts: [entry.attempts[1]] }] })).toThrow(/two attempts/);
  expect(() => validate({ schema, retriedCases: [entry, entry] })).toThrow(/repeats a retried case/);
  expect(() => validate({ schema, retriedCases: [{ ...entry, group: 'other' }] })).toThrow(/unknown group/);
  expect(sameAggregateRetryEvidence(report, structuredClone(report))).toBe(true);
  expect(sameAggregateRetryEvidence(report, { schema, retriedCases: [] })).toBe(false);
});

it('repeats only invalid runtime proofs and uses a fresh process', async () => {
  const root = mkdtempSync(join(resolve('.'), '.tmp-mutation-retry-'));
  const source = 'export const mode = "original";';
  const file = 'subject.mjs';
  const testFile = 'subject.test.mjs';
  const item = (id, testName = id, from = 'original') => ({
    id, file, testFile, testName, mutation: { file, from, to: id },
  });
  try {
    mkdirSync(join(root, 'scripts'));
    copyFileSync(resolve('scripts/mutation-warm-worker.mjs'), join(root, 'scripts', 'mutation-warm-worker.mjs'));
    copyFileSync(resolve('scripts/mutation-focused-runtime.mjs'), join(root, 'scripts', 'mutation-focused-runtime.mjs'));
    // When TEMP is under the checkout, Vitest would otherwise pick up the parent repo's setup files.
    writeFileSync(join(root, 'vitest.config.mjs'), 'export default {};\n');
    writeFileSync(join(root, file), source);
    writeFileSync(join(root, testFile), `
      import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
      import { test } from 'vitest';
      import { mode } from './subject.mjs';
      if (mode === 'retry-start-failure') {
        unlinkSync('scripts/mutation-warm-worker.mjs');
        throw new TypeError('secret-token at ' + process.cwd());
      }
      if (!['original', 'survived', 'restore-recovered'].includes(mode)) {
        const seen = '.seen-' + mode;
        const first = !existsSync(seen);
        if (first) writeFileSync(seen, '');
        if (first || mode === 'invalid') throw new TypeError('secret-token at ' + process.cwd());
      }
      test('restore-recovered', () => {
        if (mode === 'restore-recovered') {
          writeFileSync('.restoring', '');
          throw new Error('changed');
        }
        if (existsSync('.restoring') && !existsSync('.restored')) {
          writeFileSync('.restored', '');
          throw new TypeError('secret-token at ' + process.cwd());
        }
      });
      test('recovered', () => { if (mode !== 'original') throw new Error('changed'); });
      test('later-survived', () => {});
      test('invalid', () => {});
      test('survived', () => {});
      test('retry-start-failure', () => {});
    `);
    const run = await runWarmEngine({ root, workerCount: 1, originals: new Map([[file, source]]), items: [
      item('restore-recovered'), item('recovered'), item('later-survived'), item('invalid'), item('survived'), item('bad-anchor', 'survived', 'absent'),
      item('retry-start-failure'),
    ] });
    const recovered = run.results.get('recovered');
    expect(recovered.verdict, JSON.stringify(run.baselines)).toBe('killed');
    expect(recovered.attempts.map(({ verdict }) => verdict)).toEqual(['invalid', 'killed']);
    expect(recovered.attempts[1].epoch).toBeGreaterThan(recovered.attempts[0].epoch);
    expect(recovered.attempts[0].error).toMatch(/test collection failed.*TypeError/);
    expect(JSON.stringify(recovered)).not.toMatch(/secret-token|unode-warm/);
    expect(recovered.attempts.every(({ durationMs }) => Number.isSafeInteger(durationMs) && durationMs >= 0)).toBe(true);
    const restored = run.results.get('restore-recovered');
    expect(restored.attempts.map(({ verdict }) => verdict)).toEqual(['invalid', 'killed']);
    expect(restored.attempts[0].error).toMatch(/restored bytes.*TypeError/);
    expect(restored.canary).toBe('passed');
    expect(run.results.get('later-survived').attempts.map(({ verdict }) => verdict)).toEqual(['invalid', 'survived']);
    expect(run.results.get('invalid').attempts.map(({ verdict }) => verdict)).toEqual(['invalid', 'invalid']);
    expect(run.results.get('survived').attempts.map(({ verdict }) => verdict)).toEqual(['survived']);
    expect(run.results.get('bad-anchor').attempts.map(({ verdict }) => verdict)).toEqual(['invalid']);
    expect(run.results.get('retry-start-failure').attempts.map(({ verdict, error }) => ({ verdict, error }))).toEqual([
      { verdict: 'invalid', error: 'test collection failed: TypeError' },
      { verdict: 'invalid', error: 'the fresh worker could not start' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);

it('keeps the standalone manifest byte-for-byte and loads supplemental proofs when present', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unode-proof-supplement-'));
  try {
    const file = join(dir, 'manifest.json');
    const proof = { id: 'public-proof' };
    const text = JSON.stringify({ schema: MAIN_PROOF_SCHEMA, cases: [proof] }, null, 2);
    writeFileSync(file, text);
    expect(readFocusedManifest(file, MAIN_PROOF_SCHEMA)).toBe(text);

    const supplemental = { id: 'additional-proof' };
    const supplement = join(dir, MUTATION_SUPPLEMENT_FILE);
    writeFileSync(supplement, JSON.stringify({ proofs: [supplemental] }));
    expect(JSON.parse(readFocusedManifest(file, MAIN_PROOF_SCHEMA)).cases).toEqual([proof, supplemental]);
    expect(readFocusedManifest(file, 'other-schema')).toBe(text);

    writeFileSync(supplement, '{');
    expect(() => readFocusedManifest(file, MAIN_PROOF_SCHEMA)).toThrow(SyntaxError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
