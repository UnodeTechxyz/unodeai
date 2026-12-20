#!/usr/bin/env node
/**
 * Export the reviewed public paths from one Git tree.
 * Usage: node scripts/build-public-drop.mjs [--tree <commit-or-tree>] [--out <empty-dir>] [--manifest <new-file>] [--dry-run]
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CleanCheckError, PROOF_COSTS_PATH, checkFiles, checksum, classifyPaths, fail, git, readBlobs, readTree, reportFindings,
} from './check-public-clean.mjs';

const ROOT_DOCUMENTS = {
  'docs/public-source/AGENTS.md': 'AGENTS.md',
  'docs/public-source/CONTRIBUTING.md': 'CONTRIBUTING.md',
};

function alternatives(values, boundary = '', prefix = '') {
  if (values.length === 0) return undefined;
  const escaped = values.map((value) => value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
  return new RegExp(prefix + '(?:' + escaped.join('|') + ')' + boundary, 'i');
}

export function offlinePolicy(decisions, published, { identities, links }) {
  const publicPaths = new Set(published.map(({ path }) => path));
  const publicNames = new Set(published.map(({ path }) => path.split('/').at(-1).toLowerCase()));
  const privatePaths = [...decisions].filter(([path, disposition]) => disposition !== 'public' && !publicPaths.has(path))
    .map(([path]) => path);
  const names = privatePaths.filter((path) => /(?:^docs\/|^[^/]+$).+\.md$/i.test(path))
    .map((path) => path.split('/').at(-1)).filter((name) => !publicNames.has(name.toLowerCase()));
  return {
    identity: alternatives(identities),
    names: alternatives(names, '(?![\\w.-])'),
    links: alternatives(links),
    localLinks: alternatives(privatePaths, '(?=[?#)"\'\\s>]|$)', '(?:\\]\\(<?|href\\s*=\\s*["\'])(?:[^)\\s"\'<>]*/)?'),
  };
}

export function publicEntries(entries, inventory) {
  const decisions = classifyPaths(entries.map(({ path }) => path), inventory, ROOT_DOCUMENTS);
  if ([...decisions].some(([path, decision]) =>
    decision === 'public' && path.startsWith('docs/public-source/') && !Object.hasOwn(ROOT_DOCUMENTS, path),
  )) fail('unmapped file in the root document source directory');
  return {
    decisions,
    published: entries.filter(({ path }) => decisions.get(path) === 'public')
      .map((entry) => ({ ...entry, path: ROOT_DOCUMENTS[entry.path] ?? entry.path })),
  };
}

export function preparePublicBlobs(entries, blobs) {
  const publicPaths = new Set(entries.map(({ path }) => path));
  const filterCosts = (times) => Object.fromEntries(Object.entries(times ?? {}).filter(([file]) => publicPaths.has(file)));
  return entries.map((entry) => {
    if (entry.path !== PROOF_COSTS_PATH) return entry;
    const { schema, auxiliaryMs, perCaseMs, baselineMs } = JSON.parse(blobs.get(entry.oid).toString('utf8'));
    const bytes = Buffer.from(JSON.stringify({
      schema, auxiliaryMs, perCaseMs: filterCosts(perCaseMs), baselineMs: filterCosts(baselineMs),
    }, null, 2) + '\n');
    // Only this exported path uses the projected bytes, even if another path shares the original blob.
    const oid = Symbol(PROOF_COSTS_PATH);
    blobs.set(oid, bytes);
    return { ...entry, oid };
  });
}

export function writeDrop(out, entries, blobs) {
  if (existsSync(out)) {
    if (!lstatSync(out).isDirectory() || readdirSync(out).length) fail('the output directory must be empty');
  } else {
    mkdirSync(out, { recursive: true });
  }
  for (const { path, mode, oid } of entries) {
    const abs = join(out, path);
    const content = blobs.get(oid);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, { flag: 'wx' });
    if (process.platform !== 'win32') chmodSync(abs, Number.parseInt(mode, 8) & 0o777);
  }
  return verifyDrop(out, entries, blobs);
}

export function verifyDrop(out, entries, blobs) {
  const expected = new Set(entries.map(({ path }) => path));
  const staged = readdirSync(out, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory());
  if (staged.length !== expected.size || staged.some(({ parentPath, name }) =>
    !expected.has(relative(out, join(parentPath, name)).split(sep).join('/')),
  )) fail('exported paths differ from the approved tree');
  return entries.map(({ path, mode, oid }) => {
    const abs = join(out, path);
    const stat = lstatSync(abs);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o777) !== (Number.parseInt(mode, 8) & 0o777))) {
      fail('exported file mode differs from the approved tree');
    }
    const output = readFileSync(abs);
    if (!output.equals(blobs.get(oid))) fail('exported file differs from the approved blob');
    return { path, mode, sha256: checksum(output) };
  });
}

const ECC_CANARY_FILES = [
  'tools/skill-ingest/sources/ecc/source.json',
  'tools/skill-ingest/sources/ecc/adapter.mjs',
  'tools/skill-ingest/sources/ecc/__tests__/adapter.test.mjs',
  'tools/skill-ingest/sources/ecc/fixtures/source.json',
  'tools/skill-ingest/sources/ecc/fixtures/source/skills/host-specific/SKILL.md',
  'tools/skill-ingest/sources/ecc/snapshots/5064474.report.json',
  'tools/skill-ingest/sources/ecc/snapshots/5064474.summary.md',
];

function onlyKeys(value, allowed, label) {
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unexpected.length) fail('ECC metadata contains an unexpected field');
}

function rejectContentKeys(value, label = 'report') {
  if (Array.isArray(value)) return value.forEach((item, index) => rejectContentKeys(item, `${label}[${index}]`));
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string' && value.length > 2048) fail('ECC metadata contains an oversized field');
    return;
  }
  const forbidden = new Set(['description', 'body', 'excerpt', 'scrubbedBody', 'scrubDiff', 'rewrittenContent', 'scriptContent', 'attachmentContent']);
  for (const [key, child] of Object.entries(value)) {
    if (forbidden.has(key)) fail('ECC metadata contains a forbidden field');
    rejectContentKeys(child, `${label}.${key}`);
  }
}

function verifyEccPublicArtifacts(out) {
  for (const relativePath of ECC_CANARY_FILES) {
    if (!existsSync(join(out, relativePath))) fail(`ECC public-drop canary missing ${relativePath}`);
  }
  const descriptor = JSON.parse(readFileSync(join(out, ECC_CANARY_FILES[0]), 'utf8'));
  const report = JSON.parse(readFileSync(join(out, 'tools/skill-ingest/sources/ecc/snapshots/5064474.report.json'), 'utf8'));
  rejectContentKeys(report);
  onlyKeys(report, ['schemaVersion', 'source', 'measurement', 'summary', 'candidates'], 'report');
  if (report.source.commit !== descriptor.pinnedCommit || report.summary.discovered !== descriptor.expectedSkillCount) {
    fail('ECC public-drop canary: report does not match the pinned descriptor inventory');
  }
  for (const [index, candidate] of report.candidates.entries()) {
    onlyKeys(candidate, ['id', 'sourcePath', 'rawSha256', 'rawBytes', 'sourceMetadata', 'provenance', 'license', 'transformation', 'ingestion', 'compatibility', 'citation'], `candidate[${index}]`);
    if (!/^skills\/[A-Za-z0-9._/-]+\/SKILL\.md$/.test(candidate.sourcePath) || candidate.sourcePath.includes('..')) {
      fail(`ECC metadata policy: invalid upstream path at candidate[${index}]`);
    }
    if (!/^[a-f0-9]{64}$/.test(candidate.rawSha256)) fail(`ECC metadata policy: invalid raw hash at candidate[${index}]`);
    if (candidate.ingestion.measurement !== 'ingestion' || candidate.citation.measurement !== 'ingestion') {
      fail(`ECC metadata policy: candidate[${index}] is not explicitly labelled as ingestion evidence`);
    }
    if (!['PASS', 'FLAG', 'REJECT'].includes(candidate.ingestion.status)) fail(`ECC metadata policy: invalid ingestion status at candidate[${index}]`);
    if (!candidate.ingestion.reasonCodes.every((code) => /^[a-z0-9_]+$/.test(code))) fail(`ECC metadata policy: invalid reason code at candidate[${index}]`);
    if (!candidate.sourceMetadata.unknownKeys.every((key) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(key))) fail(`ECC metadata policy: raw metadata escaped at candidate[${index}]`);
    if (!candidate.sourceMetadata.nestedKeys.every((key) => /^[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z][A-Za-z0-9_-]*$/.test(key))) fail(`ECC metadata policy: raw nested metadata escaped at candidate[${index}]`);
  }
  const adapter = join(out, 'tools/skill-ingest/sources/ecc/adapter.mjs');
  const fixture = spawnSync(process.execPath, [adapter, 'self-test'], { cwd: out, encoding: 'utf8', shell: false, maxBuffer: 4 * 1024 * 1024 });
  if (fixture.status !== 0 || !fixture.stdout.includes('metadata-only deterministic report')) {
    fail('ECC canary failed inside the public drop');
  }
}



function main(args) {
  const root = process.cwd();
  const options = new Map();
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (options.has(option)) fail('duplicate export option');
    if (option === '--dry-run') options.set(option, true);
    else if (['--out', '--manifest', '--tree'].includes(option) && args[index + 1] && !args[index + 1].startsWith('-')) {
      options.set(option, args[++index]);
    } else fail('invalid export option');
  }
  const out = resolve(options.get('--out') ?? '.public-drop');
  const requestedManifest = options.has('--manifest') ? resolve(options.get('--manifest')) : undefined;
  const manifestPath = requestedManifest
    ? join(realpathSync(dirname(requestedManifest)), basename(requestedManifest))
    : undefined;
  if (manifestPath && existsSync(manifestPath)) fail('the manifest file already exists');
  const tree = git(root, ['rev-parse', '--verify', '--end-of-options', (options.get('--tree') ?? 'HEAD') + '^{tree}'])
    .toString().trim();
  const inventory = git(root, ['show', tree + ':scripts/public-drop-inventory.tsv']).toString('utf8');
  const { decisions, published } = publicEntries(readTree(root, tree), inventory);
  const blobs = readBlobs(root, published);
  const prepared = preparePublicBlobs(published, blobs);
  const policy = JSON.parse(git(root, ['show', tree + ':scripts/public-drop-private-policy.json']));
  reportFindings(checkFiles(prepared, blobs, { offline: offlinePolicy(decisions, published, policy) }));
  if (!options.has('--dry-run')) {
    writeDrop(out, prepared, blobs);
    verifyEccPublicArtifacts(out);
    const catalog = spawnSync(process.execPath, ['scripts/check-integration-catalog.mjs'], {
      cwd: out, encoding: 'utf8', shell: false,
    });
    if (catalog.status !== 0 || !catalog.stdout.includes('planted failures killed')) {
      fail('integration catalog gate failed inside the public drop');
    }
    const manifest = verifyDrop(out, prepared, blobs);
    if (manifestPath) {
      const within = relative(realpathSync(out), manifestPath);
      if (!isAbsolute(within) && within !== '..' && !within.startsWith('..' + sep)) fail('the manifest must be outside the public tree');
      writeFileSync(manifestPath, JSON.stringify({ tree, files: manifest }, null, 2) + '\n', { flag: 'wx' });
    }
  }
  console.log('Public clean check passed for ' + decisions.size + ' classified paths and ' + published.length + ' public files.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error('Public drop failed. ' + (error instanceof CleanCheckError ? error.message : 'Could not read or write export inputs.'));
    process.exitCode = 1;
  }
}
