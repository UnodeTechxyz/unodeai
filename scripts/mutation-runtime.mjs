import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

export function shouldRetryMutation({ verdict, registryError, proofVerdict }) {
  return verdict === 'invalid' && !registryError && proofVerdict !== 'survived';
}

export function mutationResult(first, second) {
  const final = second ?? first;
  const attempts = [first, ...(second ? [second] : [])].map(({ verdict, durationMs, reason, diagnostic, epoch }) => ({
    verdict, durationMs, epoch,
    ...(verdict === 'invalid' ? { error: [reason, diagnostic].filter(Boolean).join(': ').slice(0, 300) } : {}),
  }));
  return { ...final, firstVerdict: first.verdict, attempts };
}

export function validateMutationAttempts({ verdict, firstVerdict, durationMs, attempts }, label) {
  if (!Array.isArray(attempts) || attempts.length < 1 || attempts.length > 2) {
    throw new Error(`${label} has missing or invalid mutation attempts.`);
  }
  for (const attempt of attempts) {
    if (!['killed', 'survived', 'invalid'].includes(attempt?.verdict)
        || !Number.isSafeInteger(attempt.durationMs) || attempt.durationMs < 0
        || (attempt.epoch !== undefined && (!Number.isSafeInteger(attempt.epoch) || attempt.epoch < 1))
        || (attempt.verdict === 'invalid' && (typeof attempt.error !== 'string'
          || !attempt.error.trim() || attempt.error.length > 300 || /[\r\n]/.test(attempt.error)))) {
      throw new Error(`${label} has a malformed mutation attempt.`);
    }
  }
  const [first, second] = attempts;
  if (first.verdict !== firstVerdict) throw new Error(`${label} disagrees with its first mutation attempt.`);
  if (second && (first.verdict !== 'invalid' || ((first.epoch !== undefined || second.epoch !== undefined)
      && !(second.epoch > first.epoch)))) {
    throw new Error(`${label} did not retry an invalid proof in a fresh worker.`);
  }
  const final = second ?? first;
  if (final.verdict !== verdict || final.durationMs !== durationMs) {
    throw new Error(`${label} disagrees with its final mutation attempt.`);
  }
}

const TREE_EXCLUDES = new Set([
  '.git',
  '.ovsx-pat',
  '.vscode-test',
  'coverage',
  'dist',
  'node_modules',
  'out',
]);
// v0.9.104 (ROADMAP item 13, the Owner): the root's own out/ is copied, as the one exception. Proofs that start a Codex
// App Server or a document or content worker spawn its compiled worker from there (src/backend/cliClosure.ts:390); the
// CI mutation jobs compile before they copy. A mutant of a worker's source is not compiled into it, so such a mutant can
// only survive, never pass falsely.
const ROOT_KEPT = new Set(['out']);

const LOCAL_STATE_ROOTS = new Set([
  '.agents',
  '.claude',
  '.codex',
  '.gemini',
  '.kilo',
  '.mutation-receipts',
  '.npm-cache',
  '.roam',
  '.unode',
]);

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function stableMutationId(group, label) {
  const prefix = group.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!prefix || !label) throw new Error('Mutation ids require a non-empty group and label.');
  return `${prefix}-${digest(label).slice(0, 10)}`;
}

export function mutationCases(group, cases) {
  const identified = cases.map((mutation) => ({
    ...mutation,
    id: mutation.id ?? stableMutationId(group, mutation.name),
  }));
  const ids = identified.map((mutation) => mutation.id);
  if (new Set(ids).size !== ids.length) throw new Error(`Duplicate mutation id in ${group}.`);
  return identified;
}

/**
 * Apply a textual mutant only when its complete anchor occurs exactly once.
 * Missing and duplicated anchors are both invalid evidence: String.replace()
 * silently accepting either case is how the streaming route assertion escaped
 * the main mutation population.
 */
export function replaceExactlyOnce(text, mutation) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const from = String(mutation.from).split('\n').join(eol);
  const to = String(mutation.to).split('\n').join(eol);
  const first = text.indexOf(from);
  if (first < 0) {
    return {
      kind: 'invalid',
      matchCount: 0,
      reason: `anchor matches zero times in ${mutation.file ?? 'source'}`,
    };
  }
  let matchCount = 1;
  for (let match = first; match < text.length;) {
    match = text.indexOf(from, match + 1);
    if (match < 0) break;
    matchCount += 1;
  }
  if (matchCount > 1) {
    return {
      kind: 'invalid',
      matchCount,
      reason: `anchor matches more than once in ${mutation.file ?? 'source'}`,
    };
  }
  return {
    kind: 'mutated',
    text: `${text.slice(0, first)}${to}${text.slice(first + from.length)}`,
  };
}

function parseValue(args, index, option) {
  const inline = args[index].startsWith(`${option}=`) ? args[index].slice(option.length + 1) : undefined;
  if (inline !== undefined) return { value: inline, consumed: 1 };
  if (args[index] === option && args[index + 1]) return { value: args[index + 1], consumed: 2 };
  throw new Error(`${option} requires a value.`);
}

export function parseMutationSelection(args) {
  let list = false;
  let shard;
  const caseIds = [];
  for (let index = 0; index < args.length;) {
    const arg = args[index];
    if (arg === '--list') {
      list = true;
      index += 1;
    } else if (arg === '--case' || arg.startsWith('--case=')) {
      const parsed = parseValue(args, index, '--case');
      const parsedIds = parsed.value.split(',').map((value) => value.trim()).filter(Boolean);
      if (parsedIds.length === 0) throw new Error('--case requires at least one case id.');
      caseIds.push(...parsedIds);
      index += parsed.consumed;
    } else if (arg === '--shard' || arg.startsWith('--shard=')) {
      if (shard) throw new Error('--shard may be specified only once.');
      const parsed = parseValue(args, index, '--shard');
      const match = /^(\d+)\/(\d+)$/.exec(parsed.value);
      if (!match) throw new Error('--shard must use the one-based form INDEX/COUNT.');
      const part = Number(match[1]);
      const count = Number(match[2]);
      if (!Number.isSafeInteger(part) || !Number.isSafeInteger(count) || count < 1 || part < 1 || part > count) {
        throw new Error('--shard must satisfy 1 <= INDEX <= COUNT.');
      }
      shard = { part, count };
      index += parsed.consumed;
    } else {
      throw new Error(`Unknown mutation-runner option: ${arg}`);
    }
  }
  if (list && (shard || caseIds.length > 0)) throw new Error('--list cannot be combined with --case or --shard.');
  if (shard && caseIds.length > 0) throw new Error('--case and --shard cannot be combined.');
  if (new Set(caseIds).size !== caseIds.length) throw new Error('--case ids must be unique.');
  return { list, shard, caseIds };
}

function shardBucket(id, count) {
  return Number.parseInt(digest(id).slice(0, 12), 16) % count;
}

export function selectMutationCases(cases, selection) {
  const known = new Set(cases.map((mutation) => mutation.id));
  const unknown = selection.caseIds.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`Unknown mutation case id(s): ${unknown.join(', ')}`);

  let selected = cases;
  if (selection.caseIds.length > 0) {
    const requested = new Set(selection.caseIds);
    selected = cases.filter((mutation) => requested.has(mutation.id));
  } else if (selection.shard) {
    selected = cases.filter((mutation) => shardBucket(mutation.id, selection.shard.count) === selection.shard.part - 1);
  }
  if (selected.length === 0 && !selection.list) throw new Error('Mutation selection is empty.');
  return {
    cases: selected,
    complete: !selection.shard && selection.caseIds.length === 0,
    label: selection.shard
      ? `shard ${selection.shard.part}/${selection.shard.count}`
      : selection.caseIds.length > 0 ? `${selection.caseIds.length} selected case(s)` : 'complete population',
  };
}

function isScratchRoot(name) {
  const lower = name.toLowerCase();
  return LOCAL_STATE_ROOTS.has(lower)
    || lower === '.impl-worktrees'
    || lower === '.audit-worktrees'
    || lower === '.worktrees'
    || lower === '.ui-repro'
    || lower === 'release-test-stress'
    || lower.startsWith('.tmp')
    || lower.startsWith('.public-drop')
    || lower.startsWith('.canonical-')
    || lower.startsWith('.docx_review')
    || /^release-v\d/.test(lower);
}

/**
 * Copy the live source tree without recursively cloning accumulated worktrees, release drops, caches or
 * agent-local state into every mutation sandbox. Source/config edits remain visible because this is deliberately
 * a working-tree copy rather than a checkout of HEAD.
 */
/**
 * v0.9.104 (item 13): a warning when this checkout has no compiled workers, which a proof that starts a Codex App Server
 * spawns from out/ (src/backend/cliClosure.ts). Its baseline then fails with nothing more specific; CI compiles first.
 */
export function compiledWorkersWarning(root) {
  return existsSync(join(root, 'out', 'backend', 'cliClosureWorker.js')) ? undefined
    : 'warning: out/ has no compiled workers; a proof that starts a Codex App Server cannot run in the sandboxes. Run npm run compile first.';
}

function gateName(name) {
  return /^\.v\d+-(?:(?:claude-|codex-)?gates|codex)$/i.test(name);
}

function trackedGateEntries(root) {
  if (!existsSync(join(root, '.git'))) return undefined;
  try {
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
    return [...new Set(files.split('\0').map(file => file.split('/')[0]).filter(gateName))];
  } catch {
    return undefined;
  }
}

function outsideTree(rel) {
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export function createMutationCopyFilter(root, destination) {
  const trackedGates = trackedGateEntries(root);
  const destinationRelative = destination && relative(root, destination);
  return (source) => {
    const rel = relative(root, source);
    if (!rel) return true;
    if (outsideTree(rel) || (destinationRelative && relative(destinationRelative, rel) === '')) return false;
    const parts = rel.split(sep);
    if (parts.some((part, index) => TREE_EXCLUDES.has(part.toLowerCase()) && !(index === 0 && ROOT_KEPT.has(part.toLowerCase())))) {
      return false;
    }
    if (isScratchRoot(parts[0])) return false;
    if (gateName(parts[0]) && !trackedGates?.some((entry) => relative(entry, parts[0]) === '')) return false;
    return !basename(source).toLowerCase().endsWith('.vsix');
  };
}

// Node rejects cpSync(root, destination) itself when destination is below root, even with a pruning filter.
export function copyMutationTree(root, destination) {
  const source = realpathSync.native(root);
  const target = join(realpathSync.native(dirname(destination)), basename(destination));
  const rel = relative(source, target);
  if (!rel) throw new Error('The mutation sandbox must differ from the source tree.');

  const filter = createMutationCopyFilter(source, target);
  const options = { recursive: true, filter };
  if (outsideTree(rel)) {
    cpSync(source, target, options);
    return;
  }

  const targetEntry = join(source, rel.split(sep)[0]);
  if (filter(targetEntry)) {
    throw new Error('Put the mutation sandbox inside an excluded root gate directory or outside the checkout.');
  }
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    const entry = join(source, name);
    if (filter(entry)) cpSync(entry, join(target, name), options);
  }
}
