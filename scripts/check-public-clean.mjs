import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseRawDiff, publicChangeScope } from './change-scope.mjs';
import { validateProofCosts } from './mutation-partition.mjs';

export const PROOF_COSTS_PATH = 'scripts/mutation-proof-costs.json';

const patterns = JSON.parse(readFileSync(new URL('../src/security/secret-patterns.json', import.meta.url)))
  .map(({ source }) => new RegExp(source));
const extraCredentials = /\b(?:github_pat_[A-Za-z0-9_]{22,}|(?:AKIA|ASIA)[A-Z0-9]{16}|glpat-[A-Za-z0-9_-]{20,})\b/;
const internalName = /\b(?:(?:[A-Z]+_)?(?:TASK|DESIGN|ADR|RESEARCH|ROADMAP|DECISION|AUDIT|FINDINGS|PLAN|PRD|EVIDENCE|PROBE|HANDOFF)(?:_[\w.-]+)?\.(?:md|json))\b/g;
const email = /\b[A-Z0-9.!#$%&'*+/=?^_{|}~-]+@(?:[A-Z0-9-]+\.)+[A-Z]{2,}\b/gi;
const publicEmail = /^(?:support@unodetech\.xyz|[^@]+@(?:users\.noreply\.github\.com|example\.(?:com|org|net)|(?:[\w-]+\.)*(?:example|invalid|test)))$/i;
const homePath = /(?:[A-Z]:[\\/]+Users[\\/]+|\/(?:Users|home)\/)[A-Za-z0-9_-][A-Za-z0-9._-]*/i;
const privateUrl = /(?:https?|ssh|git):\/\/(?:[^/\s@]+@)?(?:(?:[a-z0-9-]+\.)+(?:internal|local|localhost)|10(?:\.\d+){3}|192\.168(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2})(?=[:/?#\s"'<>)]|$)|\b(?:github\.com|raw\.githubusercontent\.com)\/[\w.-]+\/[\w.-]+-(?:internal|private)(?=[/?#\s"'<>)]|$)/i;
const secretFilename = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.netrc|\.npmrc|id_(?:rsa|ed25519|ecdsa|dsa)|[^/]+\.(?:key|p12|pfx|pem))$/i;
const retiredProductName = /roam[ _-]?crew/i;

export function checksum(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Paths and file contents from Git are untrusted. Errors carry fixed categories.
export class CleanCheckError extends Error {}

export function fail(message) {
  throw new CleanCheckError(message);
}

export function readInventoryDecisions(inventory) {
  const decisions = new Map();
  for (const line of inventory.trimEnd().split(/\r?\n/)) {
    const [decision, path, ...rest] = line.split('\t');
    if (!['public', 'private', 'omitted'].includes(decision) || !path || rest.length || decisions.has(path)) {
      fail('invalid or duplicate inventory decision');
    }
    decisions.set(path, decision);
  }
  return decisions;
}

export function classifyPaths(paths, inventory, mappings = {}) {
  const decisions = readInventoryDecisions(inventory);
  const tracked = new Set(paths);
  for (const path of paths) {
    if (!decisions.has(path)) fail('unclassified path in the Git tree. Compare the tree with the offline inventory.');
  }
  for (const [source, target] of Object.entries(mappings)) {
    if (!tracked.has(source) || decisions.get(source) !== 'public' || decisions.get(target) === 'public') {
      fail('missing or conflicting root document mapping');
    }
  }
  if ([...decisions.keys()].some((path) => !tracked.has(path))) fail('stale inventory decision');
  return decisions;
}

function decoded(text) {
  return text.replace(/(?:%[a-f0-9]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
}

function findings(text, offline, path = false) {
  const kinds = new Set();
  for (const value of new Set([text, decoded(text)])) {
    if (patterns.some((pattern) => pattern.test(value)) || extraCredentials.test(value)
        || (path && secretFilename.test(value))) kinds.add('credential');
    if (homePath.test(value) || [...value.matchAll(email)].some(([address]) => !publicEmail.test(address))) {
      kinds.add('personal information');
    }
    if ([...value.matchAll(internalName)].some(([name]) => name !== 'TASK_example.md')
        || offline.names?.test(value)) kinds.add('internal filename');
    if (privateUrl.test(value) || offline.links?.test(value) || offline.localLinks?.test(value)) kinds.add('private link');
    if (offline.identity?.test(value)) kinds.add('private identity');
  }
  return [...kinds];
}

export function scanFile(path, bytes, { offline = {}, exceptions = new Set(), ordinal = 1 } = {}) {
  const pathFindings = findings(path, offline, true);
  const safePath = pathFindings.length === 0 && !/[\x00-\x1f\x7f]/.test(path) ? path : 'file #' + ordinal;
  const violations = pathFindings.map((kind) => ({ file: safePath, location: 'path', kind }));
  if (retiredProductName.test(path)) violations.push({ file: safePath, location: 'path', kind: 'retired product name' });
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8');
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (retiredProductName.test(line)) {
      violations.push({ file: safePath, location: 'line ' + (index + 1), kind: 'retired product name' });
    }
    for (const kind of findings(line, offline)) {
      if (kind === 'credential' || kind === 'private identity' || !exceptions.has(checksum(JSON.stringify([path, kind, line])))) {
        violations.push({ file: safePath, location: 'line ' + (index + 1), kind });
      }
    }
  }
  return violations;
}

export function git(root, args, input) {
  const result = spawnSync('git', ['--no-replace-objects', ...args], {
    cwd: root, input, shell: false, maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) fail('could not read the requested Git objects');
  return result.stdout;
}

export function readTree(root, tree) {
  return git(root, ['ls-tree', '-rz', '--full-tree', tree]).toString('utf8').split('\0').filter(Boolean).map((entry) => {
    const [, mode, oid, path] = /^(\d+) \w+ ([a-f0-9]+)\t([\s\S]+)$/.exec(entry) ?? [];
    if (!path) fail('could not read a Git path');
    return { mode, oid, path };
  });
}

export function readBlobs(root, entries) {
  const ids = [...new Set(entries.map(({ oid }) => oid))];
  if (!ids.length) return new Map();
  const output = git(root, ['cat-file', '--batch'], ids.join('\n') + '\n');
  const blobs = new Map();
  let offset = 0;
  for (const oid of ids) {
    const end = output.indexOf(10, offset);
    const [, size] = new RegExp('^' + oid + ' blob (\\d+)$').exec(output.toString('ascii', offset, end)) ?? [];
    if (!size) fail('could not read a regular Git blob');
    offset = end + 1;
    blobs.set(oid, output.subarray(offset, offset + Number(size)));
    offset += Number(size) + 1;
  }
  if (offset !== output.length) fail('could not verify the Git blob stream');
  return blobs;
}

export function verifyPaths(entries) {
  const seen = new Map();
  const files = new Set();
  for (const { path, mode } of entries) {
    if (!['100644', '100755'].includes(mode)) fail('unsupported public file mode');
    const parts = path.split('/');
    if (parts.some((part) => !part || /^\.\.?$|^\.git$|[. ]$|[\x00-\x1f\x7f<>:"\\|?*\ufffd]/i.test(part)
        || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
      fail('unsafe public file path');
    }
    // The public tree must also be representable on case-insensitive filesystems.
    for (let index = 1; index <= parts.length; index++) {
      const spelling = parts.slice(0, index).join('/');
      const key = spelling.normalize('NFC').toLowerCase();
      if (files.has(key) || (seen.has(key) && (seen.get(key) !== spelling || index === parts.length))) {
        fail('conflicting public file paths');
      }
      seen.set(key, spelling);
      if (index === parts.length) files.add(key);
    }
  }
}

export function standardExceptions() {
  return new Set(JSON.parse(readFileSync(new URL('./public-clean-exceptions.json', import.meta.url))));
}

function checkPublicProofCosts(bytes, publicPaths) {
  const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  let table;
  try {
    table = JSON.parse(bytes.toString('utf8'));
    if (!isMap(table) || Object.keys(table).some((key) =>
      !['schema', 'perCaseMs', 'baselineMs', 'auxiliaryMs'].includes(key))) {
      fail('unexpected proof cost metadata');
    }
    for (const key of ['perCaseMs', 'baselineMs', 'auxiliaryMs']) {
      if (Object.hasOwn(table, key) && !isMap(table[key])) fail('invalid proof cost map');
    }
    validateProofCosts(table);
  } catch {
    // The parser and validator can quote input. Keep private values out of the report.
    fail('public mutation proof costs contain private metadata or invalid values');
  }
  if (Object.keys(table.auxiliaryMs ?? {}).some((key) => !['sensors', 'shared-memory'].includes(key))) {
    fail('public mutation proof costs name an unknown auxiliary group');
  }
  if (['perCaseMs', 'baselineMs'].some((key) =>
    Object.keys(table[key] ?? {}).some((file) => !publicPaths.has(file)))) {
    fail('public mutation proof costs name a file missing from the public tree');
  }
}

export function checkFiles(entries, blobs, {
  offline, exceptions = standardExceptions(), publicPaths = new Set(entries.map(({ path }) => path)),
} = {}) {
  verifyPaths(entries);
  const proofCosts = entries.find(({ path }) => path === PROOF_COSTS_PATH);
  if (proofCosts) checkPublicProofCosts(blobs.get(proofCosts.oid), publicPaths);
  return entries.flatMap(({ path, oid }, index) => scanFile(path, blobs.get(oid), {
    offline, exceptions, ordinal: index + 1,
  }));
}

export function reportFindings(violations) {
  for (const { file, location, kind } of violations) console.error(file + ' — ' + location + ' — ' + kind);
  if (violations.length) fail('public clean check found ' + violations.length + ' issue(s)');
}

export function checkPullRequest(root, base, head, merge) {
  for (const revision of [base, head, merge]) {
    if (!/^[a-f0-9]{40}$/.test(revision ?? '')) fail('expected full Git commit IDs');
  }
  if (git(root, ['rev-list', '--parents', '-n', '1', merge]).toString().trim() !== [merge, base, head].join(' ')) {
    fail('the candidate merge does not match the reviewed base and head');
  }
  const commits = git(root, ['rev-list', base + '..' + head]).toString().trim().split(/\r?\n/).filter(Boolean);
  const exceptions = standardExceptions();
  const checked = new Set();
  for (const revision of [...commits, merge]) {
    const metadata = git(root, ['show', '-s', '--format=%an%n%ae%n%cn%n%ce%n%B', revision]).toString('utf8');
    const [author, authorEmail, committer, committerEmail, ...message] = metadata.split(/\r?\n/);
    if ([authorEmail, committerEmail].some((address) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)
        || /\.(?:local|internal|localhost)$/i.test(address))) fail('invalid commit contact metadata');
    if ([author, committer].some((name) => !name || !name.trim()) || findings([author, committer, ...message].join('\n'), {}).length) {
      fail('sensitive commit metadata');
    }
    const entries = readTree(root, revision);
    verifyPaths(entries);
    const pending = entries.filter(({ path, oid }) => {
      // A test can disappear in this revision even when the cost table itself is unchanged.
      if (path === PROOF_COSTS_PATH) return true;
      const key = path + '\0' + oid;
      if (checked.has(key)) return false;
      checked.add(key);
      return true;
    });
    const publicPaths = new Set(entries.map(({ path }) => path));
    reportFindings(checkFiles(pending, readBlobs(root, pending), { exceptions, publicPaths }));
  }
  console.log('Public clean check passed for ' + commits.length + ' PR commit(s) and the candidate merge tree.');
  const diff = git(root, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, merge, '--']);
  return publicChangeScope(parseRawDiff(diff.toString('utf8')));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [root, base, head, merge] = process.argv.slice(2);
    const { docsOnly, docsTests } = checkPullRequest(resolve(root ?? '.'), base, head, merge);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `docs_only=${docsOnly}\ndocs_tests=${docsTests}\n`);
  } catch (error) {
    console.error('Public clean check failed. ' + (error instanceof CleanCheckError ? error.message : 'Could not read check inputs.'));
    process.exitCode = 1;
  }
}
