import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAIN_PROOF_SCHEMA = 'unode-main-mutation-proofs/v1';
// The persisted schema string is retained so existing proof evidence remains readable. The operational name
// describes the protected contract instead of the release in which the contract was introduced.
export const TERMINAL_OUTCOME_PROOF_SCHEMA = 'unode-v0973-mutation-proofs/v1';
export const V0973_PROOF_SCHEMA = TERMINAL_OUTCOME_PROOF_SCHEMA;

export const MUTATION_SUPPLEMENT_FILE = 'mutation-main-supplement.json';

export function readMutationSupplement(directory) {
  try {
    return JSON.parse(readFileSync(new URL(MUTATION_SUPPLEMENT_FILE, directory), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function readFocusedManifest(file, schema) {
  const text = readFileSync(file, 'utf8');
  const supplement = schema === MAIN_PROOF_SCHEMA && readMutationSupplement(new URL('./', pathToFileURL(file)));
  if (!supplement) return text;
  const manifest = JSON.parse(text);
  return JSON.stringify({ ...manifest, cases: [...manifest.cases, ...supplement.proofs] });
}

export function validateProofManifest(manifest, mutations, expectedSchema = MAIN_PROOF_SCHEMA) {
  if (!manifest || manifest.schema !== expectedSchema || !Array.isArray(manifest.cases)) {
    throw new Error(`Focused mutation proof manifest must use ${expectedSchema}.`);
  }
  const mutationById = new Map(mutations.map((mutation) => [mutation.id, mutation]));
  if (mutationById.size !== mutations.length) throw new Error('Focused mutation population contains duplicate ids.');
  const proofById = new Map();
  for (const entry of manifest.cases) {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) throw new Error('Focused proof entry has no id.');
    if (proofById.has(entry.id)) throw new Error(`Focused proof manifest contains duplicate id ${entry.id}.`);
    const mutation = mutationById.get(entry.id);
    if (!mutation) throw new Error(`Focused proof manifest contains unknown id ${entry.id}.`);
    if (typeof entry.boundary !== 'string' || !entry.boundary.trim()) throw new Error(`${entry.id} has no boundary.`);
    if (entry.boundary !== mutation.name) throw new Error(`${entry.id} boundary is stale.`);
    if (entry.sourceFile !== mutation.file) throw new Error(`${entry.id} source file is stale.`);
    const proof = entry.proof;
    if (proof?.kind === 'vitest') {
      if (typeof proof.testFile !== 'string' || !proof.testFile.trim()) throw new Error(`${entry.id} has no proof test file.`);
      if (typeof proof.testName !== 'string' || !proof.testName.trim()) throw new Error(`${entry.id} has no proof test name.`);
      if (proof.expectedFailure !== undefined && (typeof proof.expectedFailure !== 'string' || !proof.expectedFailure.trim())) {
        throw new Error(`${entry.id} has an invalid expected failure signature.`);
      }
    } else if (proof?.kind === 'checker') {
      if (typeof proof.script !== 'string' || !proof.script.trim()) throw new Error(`${entry.id} has no checker script.`);
      if (typeof proof.expectedFinding !== 'string' || !proof.expectedFinding.trim()) {
        throw new Error(`${entry.id} has no checker finding.`);
      }
    } else {
      throw new Error(`${entry.id} has an unknown proof kind.`);
    }
    proofById.set(entry.id, entry);
  }
  const missing = mutations.map((mutation) => mutation.id).filter((id) => !proofById.has(id));
  if (missing.length > 0) throw new Error(`Focused proof manifest lacks: ${missing.join(', ')}.`);
  if (proofById.size !== mutationById.size) throw new Error('Focused proof manifest population is not exact.');
  return proofById;
}

export function classifyVitestProof(run, proof) {
  if (run.error || run.timedOut || run.exitCode === null || run.exitCode === undefined) {
    return { verdict: 'invalid', reason: 'runner crashed, could not launch, or timed out' };
  }
  if (run.reportMissing) return { verdict: 'invalid', reason: 'JSON test report is missing' };
  if ((run.collectionErrors ?? []).length > 0) {
    return { verdict: 'invalid', reason: 'test collection failed' };
  }
  const declared = (run.tests ?? []).filter((test) => test.file === proof.testFile && test.name === proof.testName);
  if (declared.length !== 1) {
    return { verdict: 'invalid', reason: `declared test was found ${declared.length} times` };
  }
  const test = declared[0];
  const otherFailures = (run.tests ?? []).filter((candidate) => candidate.status === 'failed' && candidate !== test);
  if (test.status === 'failed') {
    if (run.exitCode === 0) return { verdict: 'invalid', reason: 'declared test failed but the process exited zero' };
    if (proof.expectedFailure && !(test.failureMessages ?? []).some((message) => message.includes(proof.expectedFailure))) {
      return { verdict: 'invalid', reason: 'declared test failed without the expected signature' };
    }
    return { verdict: 'killed', reason: otherFailures.length > 0 ? `${otherFailures.length} collateral assertion failure(s)` : undefined };
  }
  if (test.status === 'passed' && otherFailures.length === 0 && run.exitCode === 0) {
    return { verdict: 'survived', reason: 'declared test passed' };
  }
  if (test.status === 'passed' && otherFailures.length > 0) {
    return { verdict: 'invalid', reason: 'declared test passed while another assertion failed' };
  }
  return { verdict: 'invalid', reason: `declared test status was ${test.status ?? 'missing'}` };
}

// Persist diagnostic text from a fixed vocabulary. Raw test errors can contain paths, env values or fixture data.
export function mutationDiagnostic(errors) {
  for (const error of errors) {
    const message = typeof error === 'string' ? error : error?.message;
    if (/\b(?:test|hook) timed out\b/i.test(message ?? '')) return 'test or hook timed out';
    const kind = error?.name ?? /^(\w+Error):/.exec(message ?? '')?.[1];
    if (['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'AssertionError'].includes(kind)) return kind;
  }
  return undefined;
}

export function classifyCheckerProof(run, proof) {
  if (run.error || run.timedOut || run.exitCode === null || run.exitCode === undefined) {
    return { verdict: 'invalid', reason: 'checker crashed, could not launch, or timed out' };
  }
  if (run.exitCode === 0) return { verdict: 'survived', reason: 'checker passed' };
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  return output.includes(proof.expectedFinding)
    ? { verdict: 'killed' }
    : { verdict: 'invalid', reason: 'checker failed without the declared finding' };
}

export function runCheckerProof(proof, sandbox, env) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [proof.script], {
    cwd: sandbox,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    exitCode: result.status,
    error: result.error ? String(result.error) : undefined,
    timedOut: result.error?.code === 'ETIMEDOUT',
    stdout: result.stdout,
    stderr: result.stderr,
    durationMs: Date.now() - started,
  };
}

export function escapeTestName(name) {
  return `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}

// Inputs every proof shares. A change to one of them can move any verdict, so a change-scoped run falls back to
// every case in the group rather than guess.
const SHARED_PROOF_INPUTS = [
  /^package(-lock)?\.json$/,
  /^vitest\.config\.[cm]?[jt]s$/,
  /^tsconfig[^/]*\.json$/,
  /^src\/testing\//,
];

export function mutationProofFile(entry) {
  return entry.proof.kind === 'vitest' ? entry.proof.testFile : entry.proof.script;
}

function comparable(value) {
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof RegExp) return `/${item.source}/${item.flags}`;
    if (typeof item === 'function') return String(item);
    return item;
  });
}

/**
 * Choose the cases a change can affect: the case's source file or proof file changed, or its own definition or
 * proof entry differs from the base. Paths are repository-relative. `changedPaths` contains added or modified
 * tracked paths. `untrackedPaths` can still match mapped sources and proofs. A path ending in `/` covers everything
 * under it. `removedPaths` were deleted, renamed away, changed type or left unmerged. An unexplained removal, changed
 * tracked test support, or a changed shared config or manifest selects every case in the group.
 * `unmapped` lists changed `src/` paths that no case names as its source or proof: a change there, like any change
 * to a mapped file's imports, is not selected. The complete population in CI covers both.
 */
export function affectedMutationCases({
  mutations, proofById, basePopulation, baseProofById, changedPaths, untrackedPaths = [], removedPaths = [],
  knownRemovals = new Set(),
}) {
  const normalize = (path) => path.replaceAll('\\', '/');
  const removedFiles = new Set(removedPaths.map(normalize).filter(Boolean));
  const removed = [...removedFiles].find((path) => !knownRemovals.has(path));
  if (removed) return { full: true, reason: `${removed} was deleted or renamed` };
  const normalizeChanged = (path) => normalize(path).replace(/\/__snapshots__\/([^/]+)\.snap$/, '/$1');
  const tracked = new Set(changedPaths.map(normalizeChanged));
  const files = new Set();
  const directories = [];
  for (const path of new Set([...tracked, ...untrackedPaths.map(normalizeChanged)])) {
    if (path.endsWith('/')) directories.push(path);
    else files.add(path);
  }
  for (const path of [...files, ...directories]) {
    const testSupport = tracked.has(path) && /(^|\/)__tests__\//.test(path) && !/\.test\.[cm]?[jt]s$/.test(path);
    if (testSupport || SHARED_PROOF_INPUTS.some((pattern) => pattern.test(path))) {
      return { full: true, reason: `${path} is shared by every proof` };
    }
  }
  const changed = (path) => files.has(path) || directories.some((directory) => path.startsWith(directory));
  const ids = [];
  const mapped = new Set();
  for (const mutation of mutations) {
    const entry = proofById.get(mutation.id);
    const proofFile = mutationProofFile(entry);
    mapped.add(mutation.file).add(proofFile);
    if (changed(mutation.file) || changed(proofFile)
        || removedFiles.has(mutation.file) || removedFiles.has(proofFile)
        || comparable(basePopulation.get(mutation.id)) !== comparable(mutation)
        || comparable(baseProofById.get(mutation.id)) !== comparable(entry)) {
      ids.push(mutation.id);
    }
  }
  const unmapped = [...files, ...directories].filter((path) => path.startsWith('src/')
    && !(path.endsWith('/') ? [...mapped].some((file) => file.startsWith(path)) : mapped.has(path))).sort();
  return { full: false, ids, unmapped };
}
