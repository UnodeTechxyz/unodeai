import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';
import { offlinePolicy, preparePublicBlobs, publicEntries, verifyDrop, writeDrop } from './build-public-drop.mjs';
import { publicChangeScope } from './change-scope.mjs';
import { PROOF_COSTS_PATH, checkFiles, checkPullRequest, checksum, classifyPaths, git, scanFile, verifyPaths } from './check-public-clean.mjs';
import { PROOF_COSTS_SCHEMA, validateProofCosts } from './mutation-partition.mjs';

function withGitObjects(run) {
  const root = mkdtempSync(join(tmpdir(), 'unode-clean-git-'));
  try {
    git(root, ['init', '--bare', '--quiet']);
    const object = (type, bytes) => git(root, ['hash-object', '-w', '-t', type, '--stdin'], bytes).toString().trim();
    const tree = (text, path = 'notes.md', mode = '100644') => {
      const segments = path.split('/');
      const file = segments.pop();
      const blob = object('blob', text);
      const leaf = git(root, ['mktree'], mode + ' blob ' + blob + '\t' + file + '\n').toString().trim();
      return segments.reverse().reduce((child, directory) =>
        git(root, ['mktree'], '040000 tree ' + child + '\t' + directory + '\n').toString().trim(), leaf);
    };
    const identity = 'Fixture <person@example.com> 1700000000 +0000';
    const commit = (oid, parents = [], message = 'Notes') => object('commit', [
      'tree ' + oid, ...parents.map((parent) => 'parent ' + parent),
      'author ' + identity, 'committer ' + identity, '', message, '',
    ].join('\n'));
    run(root, { tree, commit });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('public documentation change scope', () => {
  const modified = (path, newMode = '100644') => ({ path, status: 'M', oldMode: '100644', newMode });

  it('takes the short lane only for regular documentation changes', () => {
    expect(publicChangeScope([]).docsOnly).toBe(false);
    expect(publicChangeScope([modified('docs/guide.md')]).docsOnly).toBe(true);
    expect(publicChangeScope([modified('docs/guide.md', '100755')]).docsOnly).toBe(false);
    expect(publicChangeScope([{ path: 'CONTRIBUTING.md', status: 'A', oldMode: '000000', newMode: '100644' }]).docsOnly).toBe(false);
    expect(publicChangeScope([modified('CONTRIBUTING.md')]).docsOnly).toBe(true);
    expect(publicChangeScope([modified('scripts/guide.md')]).docsOnly).toBe(false);
    expect(publicChangeScope([modified('docs/example.cjs')]).docsOnly).toBe(false);
    expect(publicChangeScope([modified('docs/wiki/index.html')]).docsOnly).toBe(true);
  });

  it('runs documentation reader tests for shipped docs and the wiki', () => {
    expect(publicChangeScope([modified('USAGE.md')])).toEqual({ docsOnly: true, docsTests: true });
    expect(publicChangeScope([modified('docs/wiki/guide.md')])).toEqual({ docsOnly: true, docsTests: true });
    expect(publicChangeScope([modified('docs/wiki/index.html')])).toEqual({ docsOnly: true, docsTests: true });
    expect(publicChangeScope([modified('docs/guide.md')])).toEqual({ docsOnly: true, docsTests: false });
    expect(publicChangeScope([modified('CONTRIBUTING.md')])).toEqual({ docsOnly: true, docsTests: false });
    expect(publicChangeScope([modified('src/source.ts')])).toEqual({ docsOnly: false, docsTests: false });
  });
});

describe('public source boundary', () => {
  it('requires a decision for every tracked path', () => {
    expect(() => classifyPaths(['guide.md', 'new.md'], 'public\tguide.md\n')).toThrow('unclassified path');
  });

  it('rejects duplicate and stale inventory entries', () => {
    expect(() => classifyPaths(['guide.md'], 'public\tguide.md\nprivate\tguide.md\n')).toThrow('duplicate');
    expect(() => classifyPaths(['guide.md'], 'public\tguide.md\nomitted\told.md\n')).toThrow('stale');
  });

  const sourceDocs = ['AGENTS.md', 'CONTRIBUTING.md'].map((path) => ({
    path: 'docs/public-source/' + path, mode: '100644', oid: path,
  }));
  const mappedInventory = sourceDocs.map(({ path }) => 'public\t' + path).join('\n');

  it('requires both root document mappings', () => {
    expect(() => publicEntries(sourceDocs.slice(0, 1), mappedInventory)).toThrow('root document mapping');
    expect(() => publicEntries([...sourceDocs, { path: 'AGENTS.md' }], mappedInventory + '\npublic\tAGENTS.md'))
      .toThrow('root document mapping');
    const extra = 'docs/public-source/notes.md';
    expect(() => publicEntries([...sourceDocs, { path: extra }], mappedInventory + '\npublic\t' + extra))
      .toThrow('unmapped file');
  });

  it('exports the exact approved bytes at the public paths', () => {
    const out = mkdtempSync(join(tmpdir(), 'unode-clean-test-'));
    try {
      const inputs = [...sourceDocs, { path: 'local.md', mode: '100644', oid: 'local' }];
      const { published } = publicEntries(inputs, mappedInventory + '\nprivate\tlocal.md');
      const blobs = new Map(sourceDocs.map(({ oid }) => [oid, Buffer.from(oid + '\r\n')]));
      const manifest = writeDrop(out, published, blobs);
      expect(manifest).toEqual(sourceDocs.map(({ oid, mode }) => ({ path: oid, mode, sha256: checksum(blobs.get(oid)) })));
      expect(readFileSync(join(out, 'CONTRIBUTING.md'))).toEqual(blobs.get('CONTRIBUTING.md'));
      expect(() => readFileSync(join(out, 'docs', 'public-source', 'CONTRIBUTING.md'))).toThrow();
      expect(() => writeDrop(out, published, blobs)).toThrow('empty');
      renameSync(join(out, 'AGENTS.md'), join(out, 'unexpected.md'));
      expect(() => verifyDrop(out, published, blobs)).toThrow('paths differ');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('exports usable mutation costs without private provenance or absent tests', () => {
    const included = 'src/retained.test.ts';
    const absent = 'src/omitted.test.ts';
    const table = {
      schema: PROOF_COSTS_SCHEMA, source: { run: 123456, commit: 'f'.repeat(40), platform: 'win32/x64' },
      auxiliaryMs: { sensors: 15 }, perCaseMs: { [included]: 7, [absent]: 9 },
      baselineMs: { [included]: 30, [absent]: 40 },
    };
    const entries = [PROOF_COSTS_PATH, included].map((path) => ({ path, mode: '100644', oid: path }));
    const originals = Buffer.from(JSON.stringify(table));
    const blobs = new Map([[PROOF_COSTS_PATH, originals], [included, Buffer.alloc(0)]]);
    expect(() => checkFiles(entries, blobs)).toThrow('private metadata');

    const prepared = preparePublicBlobs(entries, blobs);
    const output = JSON.parse(blobs.get(prepared[0].oid));
    expect(output).toEqual({
      schema: PROOF_COSTS_SCHEMA, auxiliaryMs: { sensors: 15 }, perCaseMs: { [included]: 7 }, baselineMs: { [included]: 30 },
    });
    expect(validateProofCosts(output).medianPerCaseMs).toBe(7);
    expect(blobs.get(PROOF_COSTS_PATH)).toBe(originals);
    expect(checkFiles(prepared, blobs)).toEqual([]);
    expect(() => checkFiles(prepared.slice(0, 1), blobs)).toThrow('missing from the public tree');
  });

  it('reports each missing build input in an exported tree', () => {
    const inputs = [
      'docs/mcp-example.cjs',
      'scripts/build-voice-native.mjs',
      'scripts/check-mutation-anchors.mjs',
      'scripts/container-audio-worker-bundle.mjs',
      'scripts/doc-reader-tests.mjs',
      'scripts/doc-reader-tests.test.mjs',
      'scripts/document-worker-bundle.mjs',
      'scripts/document-worker-no-native.cjs',
      'scripts/generate-document-unicode.mjs',
      'scripts/runtime-license-text.mjs',
      'scripts/runtime-package-directories.mjs',
      'scripts/license-texts/Apache-2.0.txt',
      'scripts/license-texts/docx-9.7.1-embedded.json',
      'scripts/license-texts/docx-9.7.1-embedded.txt',
      'scripts/license-texts/MIT.txt',
      'scripts/license-texts/saxes-6.0.0.txt',
      'scripts/mutation-warm-topologies.json',
      'scripts/release-test-baseline.json',
      'scripts/release-test-baseline.mjs',
      'scripts/release-test-diagnostics-reporter.mjs',
      'scripts/voice-darwin-build-lock.json',
      'scripts/voice-native-build-lock.json',
    ];
    const out = mkdtempSync(join(tmpdir(), 'unode-clean-build-inputs-'));
    try {
      const blobs = new Map([['package.json', Buffer.from('{"scripts":{}}')], ['fixture', Buffer.from('fixture')]]);
      const files = [{ path: 'package.json', mode: '100644', oid: 'package.json' },
        ...inputs.map((path) => ({ path, mode: '100644', oid: 'fixture' }))];
      writeDrop(out, files, blobs);
      const checker = fileURLToPath(new URL('./check-public-drop-scripts.mjs', import.meta.url));
      const check = () => spawnSync(process.execPath, [checker, '--drop', out], { encoding: 'utf8', windowsHide: true });
      expect(check().status).toBe(0);
      for (const input of inputs) {
        const original = join(out, input);
        const moved = join(out, 'moved-file');
        renameSync(original, moved);
        const result = check();
        renameSync(moved, original);
        expect(result.stderr, input).toContain(`required build input is missing: ${input}`);
        expect(result.status, input).toBe(1);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('limits the pull request clean job to the public repository', () => {
    const workflow = yaml.load(readFileSync(new URL('../.github/workflows/public-clean.yml', import.meta.url), 'utf8'));
    expect(workflow.on.pull_request.branches).toEqual(['main']);
    expect(workflow.jobs['public-clean'].if).toBe("${{ github.repository == 'UnodeTechxyz/unodeai' }}");
  });

  it('runs a read-only basic lane and gates the expensive steps on trusted change scope', () => {
    const workflow = yaml.load(readFileSync(new URL('../.github/workflows/public-clean.yml', import.meta.url), 'utf8'));
    expect(Object.keys(workflow.on)).toEqual(['pull_request']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const basic = workflow.jobs['public-basic'];
    expect(basic.if).toBe(workflow.jobs['public-clean'].if);
    expect(basic.needs).toBe('public-clean');
    for (const job of Object.values(workflow.jobs)) {
      expect(job['runs-on']).toBe('ubuntu-latest');
      expect(job.permissions).toBeUndefined();
      expect(job.environment).toBeUndefined();
      for (const step of job.steps.filter(({ uses }) => uses)) {
        expect(step.uses).toMatch(/^actions\/(checkout|setup-node)@[a-f0-9]{40}$/);
        if (step.uses.startsWith('actions/checkout@')) expect(step.with['persist-credentials']).toBe(false);
      }
    }
    expect(workflow.jobs['public-clean'].outputs.docs_only).toBe('${{ steps.clean.outputs.docs_only }}');
    expect(workflow.jobs['public-clean'].outputs.docs_tests).toBe('${{ steps.clean.outputs.docs_tests }}');
    expect(basic.steps.find(({ name }) => name === 'Install from the lockfile')).toMatchObject({
      if: "needs.public-clean.outputs.docs_only != 'true' || needs.public-clean.outputs.docs_tests != 'false'",
      run: 'npm ci --ignore-scripts --no-audit --no-fund',
    });
    expect(basic.steps.find(({ name }) => name === 'Run documentation reader tests')).toMatchObject({
      if: "needs.public-clean.outputs.docs_only == 'true' && needs.public-clean.outputs.docs_tests != 'false'",
      run: 'node scripts/doc-reader-tests.mjs',
    });
    const fullSteps = basic.steps.filter((step) => step.if === "needs.public-clean.outputs.docs_only != 'true'");
    expect(fullSteps.map(({ run }) => run)).toEqual([
      'npm run build',
      'npm run lint',
      'npm test -- --maxWorkers=2',
    ]);
  });

  it('refuses nonportable paths and nonregular Git entries', () => {
    const file = { mode: '100644', path: 'docs/Guide.md' };
    expect(() => verifyPaths([{ ...file, mode: '120000' }])).toThrow('unsupported');
    expect(() => verifyPaths([{ ...file, path: '../guide.md' }])).toThrow('unsafe');
    expect(() => verifyPaths([file, { ...file, path: 'docs/guide.md' }])).toThrow('conflicting');
    expect(() => verifyPaths([file, { ...file, path: 'Docs/other.md' }])).toThrow('conflicting');
  });

  it('withholds sensitive values in content and filenames', () => {
    const secret = ['ghp_', 'a'.repeat(26)].join('');
    const violations = scanFile(`${secret}.md`, Buffer.from(secret));
    expect(violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ location: 'path', kind: 'credential' }),
      expect.objectContaining({ location: 'line 1', kind: 'credential' }),
    ]));
    expect(JSON.stringify(violations)).not.toContain(secret);
    const exceptions = new Set([checksum(JSON.stringify(['notes.md', 'credential', secret]))]);
    expect(scanFile('notes.md', Buffer.from(secret), { exceptions })).toHaveLength(1);
  });

  it('flags personal information, internal names and private links, including encoded URLs', () => {
    const values = [
      ['personal information', ['contact', 'mailbox.dev'].join('@')],
      ['personal information', ['', 'Users', 'someone', 'file.txt'].join('/')],
      ['internal filename', ['DESIGN', 'synthetic.md'].join('_')],
      ['private link', ['https://', 'files%2Ecorp%2Einternal', '/a'].join('')],
    ];
    const violations = scanFile('notes.md', Buffer.from(values.map(([, value]) => value).join('\r\n')));
    expect(violations.map(({ kind }) => kind)).toEqual(values.map(([kind]) => kind));
    for (const [, value] of values) expect(JSON.stringify(violations)).not.toContain(value);
  });

  it('applies private vocabulary only when supplied offline', () => {
    const filename = 'quiet notes.md';
    const identity = 'old mark';
    const link = ['https://code.example.org', '/restricted'].join('');
    const asset = 'docs/notes.txt';
    const decisions = new Map([['docs/' + filename, 'private'], [asset, 'private']]);
    const offline = offlinePolicy(decisions, [], { identities: [identity], links: [link] });
    const bytes = Buffer.from([filename, identity, link, '[notes](../' + asset + ')'].join('\n'));
    expect(scanFile('notes.md', bytes)).toEqual([]);
    expect(scanFile('notes.md', bytes, { offline }).map(({ kind }) => kind))
      .toEqual(['internal filename', 'private identity', 'private link', 'private link']);
  });

  it('limits a reviewed content exception to its exact path, category and line', () => {
    const example = 'Contact ' + ['author', 'public.dev'].join('@');
    const exceptions = new Set([checksum(JSON.stringify(['LICENSE', 'personal information', example]))]);
    expect(scanFile('LICENSE', Buffer.from(example), { exceptions })).toEqual([]);
    expect(scanFile('README.md', Buffer.from(example), { exceptions })).toHaveLength(1);
    expect(scanFile('LICENSE', Buffer.from(example + '!'), { exceptions })).toHaveLength(1);
  });

  it('rejects the retired product name in public paths and content', () => withGitObjects((root, { tree, commit }) => {
    const plain = 'Roam is a provider. roam.provider is a storage key.\n';
    expect(scanFile('docs/Roam.md', Buffer.from(plain))).toEqual([]);
    const clean = tree(plain, 'docs/Roam.md');
    const variants = [['Roam', 'Crew'].join(' '), ['roam', 'CREW'].join('_'),
      ['ROAM', 'crew'].join('-'), ['roam', 'crew'].join('')];
    const path = `docs/${variants[2]}.md`;
    const dirty = tree(plain + variants.join('\n'), path);
    const base = commit(clean);
    const head = commit(dirty, [base]);
    const merge = commit(dirty, [base, head]);
    const kind = 'retired product name';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => checkPullRequest(root, base, head, merge)).toThrow('5 issue(s)');
      expect(error.mock.calls.map(([message]) => message)).toEqual(
        ['path', 'line 2', 'line 3', 'line 4', 'line 5'].map((location) => `${path} — ${location} — ${kind}`),
      );
    } finally {
      error.mockRestore();
    }
    const exceptions = new Set([checksum(JSON.stringify(['notes.md', kind, variants[0]]))]);
    expect(scanFile('notes.md', Buffer.from(variants[0]), { exceptions }))
      .toEqual([{ file: 'notes.md', location: 'line 1', kind }]);
  }));

  it('checks the PR commit range and candidate merge tree from Git', () => withGitObjects((root, { tree, commit }) => {
    const clean = tree('Public notes\n');
    const credential = ['ghp_', 'x'.repeat(26)].join('');
    const dirty = tree(credential);
    const base = commit(clean);
    const transient = commit(dirty, [base]);
    const fixed = commit(clean, [transient]);
    const head = commit(clean, [base]);
    const merge = commit(clean, [base, head]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => checkPullRequest(root, base, head, merge)).not.toThrow();
      expect(() => checkPullRequest(root, base, fixed, merge)).toThrow('does not match');
      expect(() => checkPullRequest(root, base, fixed, commit(clean, [base, fixed]))).toThrow('1 issue');
      expect(() => checkPullRequest(root, base, head, commit(dirty, [base, head]))).toThrow('1 issue');
      const sensitiveMessage = commit(clean, [base], credential);
      expect(() => checkPullRequest(root, base, sensitiveMessage, commit(clean, [base, sensitiveMessage])))
        .toThrow('sensitive commit metadata');
      expect(JSON.stringify(error.mock.calls)).not.toContain(credential);
    } finally {
      error.mockRestore();
    }
  }));

  it('takes the short lane only for a documentation-only candidate merge', () => withGitObjects((root, { tree, commit }) => {
    const oldDocs = tree('Old guide\n', 'docs/guide.md');
    const newDocs = tree('New guide\n', 'docs/guide.md');
    const base = commit(oldDocs);
    const head = commit(newDocs, [base]);
    const scope = (candidate) => checkPullRequest(root, base, head, commit(candidate, [base, head]));

    expect(scope(newDocs).docsOnly).toBe(true);
    expect(scope(oldDocs).docsOnly).toBe(false);
    expect(scope(tree('Source\n', 'scripts/guide.md')).docsOnly).toBe(false);
    expect(scope(tree('Source\n', 'docs/example.cjs')).docsOnly).toBe(false);
    expect(scope(tree('New guide\n', 'docs/guide.md', '100755')).docsOnly).toBe(false);
    expect(scope(tree('New contributor guide\n', 'CONTRIBUTING.md')).docsOnly).toBe(false);
    expect(scope(tree('New wiki page\n', 'docs/wiki/index.html')).docsOnly).toBe(true);
    const oldGuide = commit(tree('Old contributor guide\n', 'CONTRIBUTING.md'));
    const updatedGuide = commit(tree('New contributor guide\n', 'CONTRIBUTING.md'), [oldGuide]);
    expect(checkPullRequest(root, oldGuide, updatedGuide,
      commit(tree('New contributor guide\n', 'CONTRIBUTING.md'), [oldGuide, updatedGuide])).docsOnly).toBe(true);
  }));

  it('identifies documentation reader inputs in the reviewed candidate', () => withGitObjects((root, { tree, commit }) => {
    const scope = (path) => {
      const base = commit(tree('Before\n', path));
      const head = commit(tree('After\n', path), [base]);
      return checkPullRequest(root, base, head, commit(tree('After\n', path), [base, head]));
    };
    expect(scope('USAGE.md')).toEqual({ docsOnly: true, docsTests: true });
    expect(scope('docs/wiki/guide.md')).toEqual({ docsOnly: true, docsTests: true });
    expect(scope('docs/guide.md')).toEqual({ docsOnly: true, docsTests: false });
    expect(scope('docs/wiki/index.html')).toEqual({ docsOnly: true, docsTests: true });
    expect(scope('CONTRIBUTING.md')).toEqual({ docsOnly: true, docsTests: false });
    expect(scope('src/source.ts')).toEqual({ docsOnly: false, docsTests: false });
  }));

  it('classifies the candidate merge diff when the reviewed head changes only documentation', () => withGitObjects((root, { tree, commit }) => {
    const oldDocs = tree('Old guide\n', 'docs/guide.md');
    const newDocs = tree('New guide\n', 'docs/guide.md');
    const base = commit(oldDocs);
    const head = commit(newDocs, [base]);
    const candidate = commit(oldDocs, [base, head]);
    // The merge discards the head's documentation change, so the base-to-merge diff is empty.
    expect(checkPullRequest(root, base, head, candidate)).toEqual({ docsOnly: false, docsTests: false });
  }));

  it('requires a refreshed reviewed base when the candidate merge base has moved', () => withGitObjects((root, { tree, commit }) => {
    const baseline = tree('Old guide\n', 'docs/guide.md');
    const revised = tree('New guide\n', 'docs/guide.md');
    const reviewedBase = commit(baseline);
    const movedBase = commit(baseline, [reviewedBase]);
    const head = commit(revised, [reviewedBase]);
    const staleMerge = commit(revised, [movedBase, head]);
    expect(() => checkPullRequest(root, reviewedBase, head, staleMerge)).toThrow('does not match the reviewed base and head');
    const updatedHead = commit(revised, [movedBase, head]);
    expect(checkPullRequest(root, movedBase, updatedHead, commit(revised, [movedBase, updatedHead])).docsOnly).toBe(true);
  }));
});
