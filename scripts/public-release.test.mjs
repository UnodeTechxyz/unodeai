import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipFile } from 'yazl';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { PUBLIC_REPOSITORY } from './check-public-source-drop.mjs';
import { verifyPublicRelease, verifyRegistryPackages } from './public-release.mjs';
import { publishFrozen } from './publish-frozen.mjs';

const oid = (letter) => letter.repeat(40);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.from('canonical package bytes');
const audit = { verdict: 'PASS', tag: 'v1.2.3', tagObject: oid('a'), commit: oid('b'), tree: oid('c') };
const runId = 777;
const attempt = 2;
const file = 'unodeai-1.2.3-bundled.vsix';
const plan = JSON.parse(readFileSync(new URL('./mutation-ci-plan.json', import.meta.url), 'utf8'));
const jobs = plan.jobs.map(({ key }) => key);
const artifact = {
  schema: 'unode-public-release-artifact/v1', tag: audit.tag, tagObject: audit.tagObject, commit: audit.commit,
  tree: audit.tree, runId, attempt, file, sha256: hash(bytes), bytes: bytes.length,
};

async function zip(entries) {
  const archive = new ZipFile();
  for (const [name, data] of entries) archive.addBuffer(Buffer.from(data), name);
  archive.end();
  const chunks = [];
  for await (const chunk of archive.outputStream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function verify(overrides = {}) {
  const { ref = audit.tagObject, tree = audit.tree, version = '1.2.3', run = {}, mutation = {},
    missing = false, canonical = {}, local = bytes, accepted = audit, activeAttempt,
    latest = '1.2.2', secondRef = ref, use = verifyPublicRelease, artifactRun = runId, jobResult = 'success',
    annotation = audit.tag, refName = audit.tag, artifactEntry = file, refType = 'tag' } = overrides;
  const report = {
    schema: 'unode-mutation-aggregate/v1', complete: true, sourceCommit: audit.commit, jobs,
    counts: plan.minimumPopulation, retired: { retired: {} }, manifests: { main: hash('manifest') }, ...mutation,
  };
  const mutationArchive = await zip([['.mutation-aggregate.json', JSON.stringify(report)]]);
  const canonicalArchive = await zip([
    ['release-artifact.json', JSON.stringify({ ...artifact, ...canonical })], [artifactEntry, bytes],
  ]);
  const records = new Map([
    ['/git/ref/tags/v1.2.3', { ref: 'refs/tags/' + refName, object: { type: refType, sha: ref } }],
    ['/git/tags/' + audit.tagObject, { tag: annotation, object: { type: 'commit', sha: audit.commit } }],
    ['/git/commits/' + audit.commit, { sha: audit.commit, tree: { sha: tree } }],
    ['/contents/package.json?ref=' + audit.commit, { encoding: 'base64', content: Buffer.from(JSON.stringify({ version })).toString('base64') }],
    ['/actions/runs/777', { id: runId, event: 'push', head_branch: audit.tag, head_sha: audit.commit,
      path: '.github/workflows/public-release.yml', status: 'completed', run_attempt: attempt, ...run }],
    ['/actions/runs/777/attempts/2/jobs?per_page=100', { jobs: [
      ...['Release source', 'Release validation', 'Release E2E', 'Release integrity'].map((name) => ({ name, conclusion: jobResult })),
      ...jobs.map((_, ix) => ({ name: 'Mutation warm (' + (ix + 1) + '/3)', conclusion: 'success' })),
    ] }],
  ]);
  const prefix = 'https://api.github.com/repos/' + PUBLIC_REPOSITORY;
  let refReads = 0;
  const fetchImpl = async (url) => {
    if (url === 'https://open-vsx.org/api/unode/unodeai') return { ok: true, json: async () => ({ version: latest }) };
    const request = url.slice(prefix.length);
    if (!url.startsWith(prefix)) throw new Error('Unexpected repository');
    if (request === '/git/ref/tags/v1.2.3' && ++refReads > 1) {
      return { ok: true, json: async () => ({ ref: 'refs/tags/v1.2.3', object: { type: 'tag', sha: secondRef } }) };
    }
    if (records.has(request)) return { ok: true, json: async () => records.get(request) };
    if (request.startsWith('/actions/runs/777/artifacts?')) {
      const name = new URL(url).searchParams.get('name');
      const isCanonical = name === 'canonical-vsix-777-2';
      if (!isCanonical && !jobs.some((key) => name === 'mutation-warm-aggregate-' + key + '-777-2')) throw new Error('Unexpected artifact');
      const archive = isCanonical ? canonicalArchive : mutationArchive;
      return { ok: true, json: async () => ({ artifacts: !isCanonical && missing ? [] : [{
        name, id: isCanonical ? 101 : 102, digest: 'sha256:' + hash(archive),
        workflow_run: { id: isCanonical ? runId : artifactRun, head_sha: audit.commit },
      }] }) };
    }
    if (request === '/actions/artifacts/101/zip') return { ok: true, arrayBuffer: async () => canonicalArchive };
    if (request === '/actions/artifacts/102/zip') return { ok: true, arrayBuffer: async () => mutationArchive };
    throw new Error('Unexpected request ' + request);
  };
  return use({ audit: accepted, runId, plan, acceptedHash: artifact.sha256, vsix: local, activeAttempt, fetchImpl });
}

describe('public release evidence', () => {
  it('binds the audited tag and tree to the same run, mutation population, and frozen package', async () => {
    await expect(verify()).resolves.toMatchObject({ ...artifact, mutation: { runId, attempt, jobs } });
    await expect(verify({ ref: audit.commit, refType: 'commit', accepted: { ...audit, tagObject: audit.commit },
      canonical: { tagObject: audit.commit } })).resolves.toMatchObject({ tagObject: audit.commit });
  });

  it('refuses a tag that differs from the public package version', async () => {
    await expect(verify({ version: '1.2.4' })).rejects.toThrow('Release tag does not match the public package version');
  });

  it('refuses a tag moved to a different ref object', async () => {
    await expect(verify({ ref: oid('d') })).rejects.toThrow('Public tag moved');
    await expect(verify({ secondRef: oid('d') })).rejects.toThrow('Public tag moved');
  });

  it('refuses a tag response for a different name', async () => {
    await expect(verify({ refName: 'v1.2.4' })).rejects.toThrow('GitHub did not return the requested public tag');
    await expect(verify({ annotation: 'v1.2.4' })).rejects.toThrow('Annotated tag name differs');
  });

  it('refuses a tag that points to a different commit than the audit', async () => {
    await expect(verify({ accepted: { ...audit, commit: oid('d') } })).rejects.toThrow('Public tag commit differs from the audited commit');
  });

  it('refuses a public tree that differs from the audited tree', async () => {
    await expect(verify({ tree: oid('d') })).rejects.toThrow('Public tree differs from the audited tree');
  });

  it('refuses an approval without an independent PASS', async () => {
    await expect(verify({ accepted: { ...audit, verdict: 'PENDING' } })).rejects.toThrow('Supply the independent PASS');
  });

  it('refuses a release older than the published version', async () => {
    await expect(verify({ latest: '1.3.0' })).rejects.toThrow('Release tag is older than the version on Open VSX');
    await expect(verify({ latest: '1.1.9999' })).resolves.toMatchObject({ sha256: artifact.sha256 });
  });

  it('refuses a run from a different workflow', async () => {
    await expect(verify({ run: { path: '.github/workflows/other.yml' } })).rejects.toThrow('Run is not from the public release workflow');
  });

  it('refuses a run from a different attempt when publishing in Actions', async () => {
    await expect(verify({ run: { run_attempt: 3 }, activeAttempt: 2 })).rejects.toThrow('Run attempt differs from the publishing attempt');
    await expect(verify({ run: { status: 'waiting' } })).resolves.toMatchObject({ attempt });
  });

  it('refuses a release while a qualifying job has failed', async () => {
    await expect(verify({ jobResult: 'failure' })).rejects.toThrow('Release source concluded failure');
  });

  it('refuses a missing mutation receipt', async () => {
    await expect(verify({ missing: true })).rejects.toThrow(/0 unexpired artifacts named mutation-warm-aggregate/);
  });

  it('refuses a mutation receipt for a different commit', async () => {
    await expect(verify({ mutation: { sourceCommit: oid('d') } })).rejects.toThrow(/verified commit d{40}/);
  });

  it('refuses a mutation receipt from a different run', async () => {
    await expect(verify({ artifactRun: 888 })).rejects.toThrow('belongs to run 888');
  });

  it('refuses a canonical artifact receipt for a different tree', async () => {
    await expect(verify({ canonical: { tree: oid('d') } })).rejects.toThrow('Canonical artifact has different release identity');
  });

  it('refuses a changed local VSIX', async () => {
    await expect(verify({ local: Buffer.from('changed candidate') })).rejects.toThrow('SHA-256 MISMATCH');
  });

  it('refuses the canonical receipt when its hash does not describe the accepted VSIX', async () => {
    await expect(verify({ canonical: { sha256: hash('other bytes') } })).rejects.toThrow('Canonical VSIX differs from the accepted package');
  });

  it('refuses an artifact without the canonical package entry', async () => {
    await expect(verify({ artifactEntry: 'different.vsix' })).rejects.toThrow('must contain one receipt and one VSIX');
  });

  it('refuses different bytes across the two registries', () => {
    const folder = mkdtempSync(join(tmpdir(), 'release-registry-test-'));
    try {
      const marketplace = join(folder, 'marketplace.vsix');
      const openVsx = join(folder, 'open-vsx.vsix');
      writeFileSync(marketplace, bytes);
      writeFileSync(openVsx, bytes);
      expect(verifyRegistryPackages(artifact.sha256, marketplace, openVsx)).toBe(artifact.sha256);
      writeFileSync(openVsx, 'different registry package');
      expect(() => verifyRegistryPackages(artifact.sha256, marketplace, openVsx)).toThrow('Registry VSIX hashes differ');
      writeFileSync(marketplace, 'different registry package');
      expect(() => verifyRegistryPackages(artifact.sha256, marketplace, openVsx)).toThrow('SHA-256 MISMATCH');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('passes the same verified bytes to both registry commands and blocks before either on a bad release', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'release-publish-test-'));
    try {
      const auditPath = join(folder, 'audit.json');
      const vsixPath = join(folder, 'accepted.vsix');
      writeFileSync(auditPath, JSON.stringify(audit));
      const launches = [];
      const use = async ({ fetchImpl }) => {
        for (const [registry, flags] of [['vsce', ['--oidc']], ['ovsx', []]]) {
          writeFileSync(vsixPath, bytes);
          await publishFrozen(['--file', vsixPath, '--sha256', artifact.sha256, '--run', String(runId),
            '--audit', auditPath, '--registry', registry, ...flags], {
            env: { OVSX_PAT: 'fake-for-test' }, log: () => {},
            fetchImpl: (url) => {
              // Replace the original after the verifier has read it. The CLI must get its verified snapshot.
              writeFileSync(vsixPath, 'changed on disk');
              return fetchImpl(url);
            },
            launch: (_node, args) => {
              if (args[2] === '--help') return { status: 0, stdout: 'Options:\n  --oidc  Use OpenID Connect\n' };
              const staged = args.find((arg) => arg.endsWith('.vsix'));
              expect(staged).not.toBe(vsixPath);
              launches.push({ registry, bytes: readFileSync(staged), oidc: args.includes('--oidc') });
              return { status: 0 };
            },
          });
        }
      };
      await expect(verify({ use, missing: true })).rejects.toThrow(/0 unexpired artifacts/);
      expect(launches).toEqual([]);
      await expect(verify({ use })).resolves.toBeUndefined();
      expect(launches).toEqual([{ registry: 'vsce', bytes, oidc: true }, { registry: 'ovsx', bytes, oidc: false }]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('requires release evidence on the real publish entry even for a matching hash', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'release-missing-evidence-'));
    try {
      const path = join(folder, 'candidate.vsix');
      writeFileSync(path, bytes);
      const unexpected = () => { throw new Error('Publish was reached without release evidence'); };
      await expect(publishFrozen(['--file', path, '--sha256', artifact.sha256], {
        launch: unexpected, fetchImpl: unexpected, log: () => {},
      })).rejects.toThrow('Supply --audit');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('refuses Marketplace OIDC without local vsce support before any network call', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'release-oidc-test-'));
    try {
      const auditPath = join(folder, 'audit.json');
      const vsixPath = join(folder, 'accepted.vsix');
      writeFileSync(auditPath, JSON.stringify(audit));
      writeFileSync(vsixPath, bytes);
      const launches = [];
      await expect(publishFrozen(['--file', vsixPath, '--sha256', artifact.sha256, '--run', String(runId),
        '--audit', auditPath, '--registry', 'vsce', '--oidc'], {
        root: folder, env: {}, log: () => {},
        launch: (_node, args) => {
          launches.push(args);
          return { status: 0, stdout: 'Options:\n  --azure-credential  Use Microsoft Entra ID\n' };
        },
        fetchImpl: () => { throw new Error('Network was reached before checking vsce OIDC support'); },
      })).rejects.toThrow('Upgrade @vscode/vsce');
      expect(launches).toEqual([[join(folder, 'node_modules', '@vscode', 'vsce', 'vsce'), 'publish', '--help']]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('uses a tag-only workflow with an approved publish job and scoped registry authentication', () => {
    const installed = new URL('../.github/workflows/public-release.yml', import.meta.url);
    const draft = new URL('../.github/workflow-drafts/public-release.yml', import.meta.url);
    const workflow = yaml.load(readFileSync(existsSync(installed) ? installed : draft, 'utf8'));
    expect(workflow.on).toEqual({ push: { tags: ['v*'] } });
    expect(workflow.jobs.source.if).toContain('github.ref_protected');
    expect(workflow.jobs.source.if).toContain('github.event.created');
    const publish = workflow.jobs.publish;
    expect(publish.environment).toBe('release');
    expect(publish.needs).toEqual(['source', 'validate', 'e2e', 'release-integrity', 'mutation-warm']);
    expect(publish.permissions['id-token']).toBe('write');
    const marketplace = publish.steps.find((step) => step.name?.includes('Marketplace'));
    expect(marketplace.if).toContain("vars.MARKETPLACE_TRUSTED_PUBLISHING == 'true'");
    expect(marketplace.run).toContain('--registry vsce --oidc');
    const openVsx = publish.steps.find((step) => step.name === 'Publish to Open VSX');
    expect(openVsx.env.OVSX_PAT).toContain('secrets.OVSX_PAT');
    for (const step of [marketplace, openVsx]) {
      expect(step.run).toContain('--file "$vsix" --sha256 "$ACCEPTED_SHA256"');
    }
    for (const job of Object.values(workflow.jobs)) {
      for (const { uses } of job.steps.filter((step) => step.uses)) expect(uses).toMatch(/@[a-f0-9]{40}$/);
    }
  });
});
