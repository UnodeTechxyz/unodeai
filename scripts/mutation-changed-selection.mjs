// Which mutation cases the changes since a base can affect. This is the `--changed` selector of the developer
// commands: partial by construction, never the gate. A group is `{ label, mutations, definitionsFile, manifest,
// schema }` with repository-relative paths.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';
import {
  affectedMutationCases, MAIN_PROOF_SCHEMA, MUTATION_SUPPLEMENT_FILE, mutationProofFile,
  readFocusedManifest, validateProofManifest,
} from './mutation-focused-runtime.mjs';

// These inputs are compared by case ID and checked by the fixed runner self-tests.
const RUNNER_SELECTION_INPUTS = new Set([
  'scripts/mutation-changed-selection.mjs',
  'scripts/mutation-check-v0973.mjs',
  'scripts/mutation-check.mjs',
  'scripts/mutation-expected-population.mjs',
  'scripts/mutation-focused-main.mjs',
  'scripts/mutation-focused-runtime.mjs',
  'scripts/mutation-focused-runtime.selftest.mjs',
  'scripts/mutation-main-proofs.json',
  'scripts/mutation-main-supplement.json',
  'scripts/mutation-runtime.mjs',
  'scripts/mutation-runtime.selftest.mjs',
  'scripts/mutation-v0973-proofs.json',
  'scripts/mutation-warm-engine.mjs',
  'scripts/mutation-warm-worker.mjs',
  'scripts/run-mutation-changed.mjs',
  'scripts/run-mutation-parallel.mjs',
  'scripts/run-mutation-warm.mjs',
]);

export async function changedSelection(root, group, ref) {
  const manifest = JSON.parse(readFocusedManifest(join(root, group.manifest), group.schema));
  const proofById = validateProofManifest(manifest, group.mutations, group.schema);
  const [selection] = await changedSelections(root, [{ ...group, proofById }], ref);
  return selection;
}

function gitOutput(root, args) {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(run.stderr || String(run.error)).trim()}`);
  return run.stdout;
}

function withoutProjectVersion(text) {
  const manifest = JSON.parse(text);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Expected a package manifest object.');
  }
  delete manifest.version;
  const rootPackage = manifest.packages?.[''];
  if (rootPackage && typeof rootPackage === 'object' && !Array.isArray(rootPackage)) {
    delete rootPackage.version;
  }
  return manifest;
}

function hasOnlyProjectVersionChanges(root, base, path) {
  try {
    const previous = withoutProjectVersion(gitOutput(root, ['show', `${base}:${path}`]));
    const current = withoutProjectVersion(readFileSync(join(root, path), 'utf8'));
    return isDeepStrictEqual(previous, current);
  } catch {
    // An unreadable or invalid manifest must still trigger the shared-input fallback.
    return false;
  }
}

// Load definitions with the historical helpers and supplement. A changed helper can change the meaning of
// unchanged definitions, and a removed helper may still be needed to evaluate the base.
async function loadBaseGroups(root, groups, commit, basePaths) {
  const directory = mkdtempSync(join(tmpdir(), 'unode-mutation-base-'));
  const copied = new Set();
  const read = (path) => {
    if (!basePaths.has(path)) throw new Error(`base file is missing: ${path}`);
    return gitOutput(root, ['show', `${commit}:${path}`]);
  };
  const copyModule = (path) => {
    if (copied.has(path)) return;
    const source = read(path);
    const target = join(directory, path);
    copied.add(path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source, 'utf8');
    const module = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
    for (const statement of module.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (specifier && ts.isStringLiteral(specifier) && /^\.{1,2}\//.test(specifier.text)) {
        copyModule(posix.join(posix.dirname(path), specifier.text));
      }
    }
  };
  try {
    const historical = [];
    for (const group of groups) {
      copyModule(group.definitionsFile);
      const manifest = JSON.parse(read(group.manifest));
      const supplementPath = posix.join(posix.dirname(group.definitionsFile), MUTATION_SUPPLEMENT_FILE);
      if (group.schema === MAIN_PROOF_SCHEMA && basePaths.has(supplementPath)) {
        const supplement = read(supplementPath);
        writeFileSync(join(directory, supplementPath), supplement, 'utf8');
        manifest.cases = [...manifest.cases, ...JSON.parse(supplement).proofs];
      }
      const { ALL_MUTATIONS: mutations } = await import(pathToFileURL(join(directory, group.definitionsFile)).href);
      const proofById = validateProofManifest(manifest, mutations, group.schema);
      for (const mutation of mutations) {
        for (const path of [mutation.file, mutationProofFile(proofById.get(mutation.id))]) {
          if (!basePaths.has(path)) throw new Error(`${mutation.id} base file is missing: ${path}`);
        }
      }
      historical.push({ mutations, proofById });
    }
    return historical;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Select across the loaded groups so a retired proof path is recognized in every group. */
export async function changedSelections(root, groups, ref) {
  const merge = spawnSync('git', ['merge-base', 'HEAD', ref], { cwd: root, encoding: 'utf8', windowsHide: true });
  const base = merge.status === 0 ? merge.stdout.trim() : undefined;
  if (!base) throw new Error(`--changed cannot find where HEAD and ${ref} diverge.`);
  const since = `changes since ${base.slice(0, 7)} (${ref})`;
  // The sandbox copies the working tree, so include committed, staged, unstaged and untracked files. Keep
  // untracked paths separate so a scratch copy of shared test support does not force a full selection.
  // Renames are split into a deletion and an addition.
  const changedPaths = [];
  const removedPaths = [];
  const deletions = new Set();
  const status = gitOutput(root, ['diff', '--name-status', '--no-renames', '-z', base]).split('\0');
  for (let index = 0; index + 1 < status.length; index += 2) {
    const [kind, path] = status.slice(index, index + 2);
    if (kind === 'M' && (path === 'package.json' || path === 'package-lock.json')
        && hasOnlyProjectVersionChanges(root, base, path)) continue;
    (kind === 'A' || kind === 'M' ? changedPaths : removedPaths).push(path);
    if (kind === 'D') deletions.add(path);
  }
  const untrackedPaths = gitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const runnerInputs = [...new Set([...changedPaths, ...untrackedPaths, ...removedPaths]
    .filter((path) => RUNNER_SELECTION_INPUTS.has(path)))].sort();
  const metadata = { baseCommit: base, runnerInputs };
  const everyCase = (group, reason, removedIds = []) => ({
    ...metadata,
    cases: group.mutations,
    complete: false,
    label: `all ${group.mutations.length} cases (${reason})`,
    notes: ['Every case was selected, but this is still change-scoped feedback, not the complete gate.'],
    reason,
    removedIds,
  });
  let historical;
  try {
    const basePaths = new Set(gitOutput(root, ['ls-tree', '-r', '--name-only', '-z', base]).split('\0').filter(Boolean));
    historical = await loadBaseGroups(root, groups, base, basePaths);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    return groups.map((group) => everyCase(group, `the case definitions at ${base.slice(0, 7)} could not be compared: ${message}`));
  }
  const casePaths = (populations) => new Set(populations.flatMap(({ mutations, proofById }) =>
    mutations.flatMap(({ id, file }) => [file, mutationProofFile(proofById.get(id))])));
  const oldCasePaths = casePaths(historical);
  const currentCasePaths = casePaths(groups);
  const knownRemovals = new Set([...deletions].filter((path) => RUNNER_SELECTION_INPUTS.has(path)
    || (oldCasePaths.has(path) && !currentCasePaths.has(path))));
  return groups.map((group, index) => {
    const previous = historical[index];
    const basePopulation = new Map(previous.mutations.map((mutation) => [mutation.id, mutation]));
    const removedIds = [...basePopulation.keys()].filter((id) => !group.proofById.has(id)).sort();
    const affected = affectedMutationCases({
      mutations: group.mutations, proofById: group.proofById, basePopulation, baseProofById: previous.proofById,
      changedPaths, untrackedPaths, removedPaths, knownRemovals,
    });
    if (affected.full) return everyCase(group, affected.reason, removedIds);
    const ids = new Set(affected.ids);
    const notes = ['Release tags run the complete population, including changes to imports of mapped sources and proofs.'];
    if (affected.unmapped.length > 0) notes.push(`Changed src paths that no ${group.label} case names: ${affected.unmapped.join(', ')}`);
    const reason = ids.size > 0 ? 'case definitions, anchors or proofs changed'
      : runnerInputs.length > 0 ? 'runner or manifest changes affect no current cases' : 'no current cases affected';
    return {
      ...metadata,
      cases: group.mutations.filter((mutation) => ids.has(mutation.id)),
      complete: false,
      label: `${ids.size} case(s) affected by ${since}: ${reason}`,
      notes,
      reason,
      removedIds,
    };
  });
}
