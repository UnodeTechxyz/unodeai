import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { aggregateArtifactName, verifyTagMutationEvidence } from './verify-tag-mutation-evidence.mjs';

// A stored (uncompressed) zip: local headers, data, central directory, end record.
function zipOf(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

const plan = JSON.parse(readFileSync(new URL('./mutation-ci-plan.json', import.meta.url), 'utf8'));
const keys = plan.jobs.map((job) => job.key);
const sha = 'a'.repeat(40);
const tag = 'v0.9.104';
const runId = 777;
const counts = { main: 2052, 'terminal-outcome': 41, sensors: 43, 'shared-memory': 1 };
const report = (overrides = {}) => ({
  schema: 'unode-mutation-aggregate/v1', complete: true, sourceCommit: sha, jobs: [...keys], counts: { ...counts },
  retired: { retired: { main: 0, 'terminal-outcome': 0, sensors: 0, 'shared-memory': 0 }, added: {}, baselineRecordedAt: '2026-11-15' },
  derivedGroups: Object.keys(counts).sort(), manifests: { main: 'm'.repeat(64) }, ...overrides,
});

/** A GitHub API for one tag run. `change` edits the run, the jobs or one coordinator's artifact before serving. */
function api({ run = {}, jobs, artifacts = {}, attempt = 1 } = {}) {
  const runRecord = { event: 'push', head_branch: tag, head_sha: sha, status: 'completed', run_attempt: attempt, ...run };
  const jobList = jobs ?? keys.map((_, index) => ({ name: `Mutation warm (${index + 1}/${keys.length})`, conclusion: 'success' }));
  const stored = [];
  keys.forEach((key, index) => {
    const spec = { files: [['.mutation-aggregate.json', JSON.stringify(report())], ['.mutation-rendezvous.json', '{}']], ...artifacts[key] };
    for (const copy of spec.copies ?? [{}]) {
      const archive = zipOf(spec.files);
      stored.push({
        archive,
        meta: {
          id: 100 + stored.length, name: spec.name ?? aggregateArtifactName(key, runId, attempt), expired: false,
          digest: spec.digest ?? `sha256:${createHash('sha256').update(archive).digest('hex')}`,
          workflow_run: { id: runId, head_sha: sha, ...spec.workflowRun }, ...copy,
        },
      });
    }
  });
  return async (url) => {
    const path = url.replace('https://api.github.com/repos/o/r', '');
    if (path === `/actions/runs/${runId}`) return { ok: true, status: 200, json: async () => runRecord };
    if (path === `/actions/runs/${runId}/attempts/${runRecord.run_attempt}/jobs?per_page=100`) return { ok: true, status: 200, json: async () => ({ jobs: jobList }) };
    const list = /^\/actions\/runs\/\d+\/artifacts\?per_page=100&name=(.+)$/.exec(path);
    if (list) {
      const name = decodeURIComponent(list[1]);
      return { ok: true, status: 200, json: async () => ({ artifacts: stored.filter((item) => item.meta.name === name).map((item) => item.meta) }) };
    }
    const zip = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(path);
    const item = zip && stored.find((candidate) => candidate.meta.id === Number(zip[1]));
    if (item) return { ok: true, status: 200, arrayBuffer: async () => item.archive };
    return { ok: false, status: 404 };
  };
}
const verify = (fetchImpl, overrides = {}) => verifyTagMutationEvidence({ plan, repository: 'o/r', runId, sha, tag, token: 't', fetchImpl, ...overrides });
const third = keys[keys.length - 1];

describe('tag mutation evidence', () => {
  it('preserves successful retry evidence and rejects missing or inconsistent history', async () => {
    const retried = { group: 'main', id: 'm1', verdict: 'killed', firstVerdict: 'invalid', durationMs: 1, attempts: [
      { verdict: 'invalid', durationMs: 2, error: 'test collection failed' }, { verdict: 'killed', durationMs: 1 },
    ] };
    const reportWith = (retriedCases) => report({ schema: 'unode-mutation-aggregate/v2', retriedCases });
    const all = (value, last = value) => api({ artifacts: Object.fromEntries(keys.map((key) => [key, {
      files: [['.mutation-aggregate.json', JSON.stringify(key === third ? last : value)]],
    }])) });
    const good = reportWith([retried]);
    await expect(verify(all(good))).resolves.toMatchObject({ retriedCases: [retried] });
    await expect(verify(all(good, reportWith(undefined)))).rejects.toThrow(/missing retry evidence/);
    await expect(verify(all(good, reportWith([])))).rejects.toThrow(/different mutation retry evidence/);
    await expect(verify(all(good, reportWith([{ ...retried, attempts: [retried.attempts[1]] }])))).rejects.toThrow(/first mutation attempt/);
  });

  it('passes when the tag run verified the complete population on every coordinator of the plan', async () => {
    await expect(verify(api())).resolves.toEqual({ runId, attempt: 1, sha, tag, jobs: keys, counts });
    expect(keys).toEqual(['warm-1', 'warm-2', 'warm-3']);
  });

  it('refuses a run that is not the push of that tag at that commit, or is not finished', async () => {
    await expect(verify(api({ run: { event: 'pull_request' } }))).rejects.toThrow(/not the push of tag v0\.9\.104/);
    await expect(verify(api({ run: { head_branch: 'main' } }))).rejects.toThrow(/run of main, not the push of tag/);
    await expect(verify(api({ run: { head_sha: 'b'.repeat(40) } }))).rejects.toThrow(/built commit b{40}/);
    await expect(verify(api({ run: { status: 'in_progress' } }))).rejects.toThrow(/is in_progress, not completed/);
    await expect(verify(api(), { sha: 'abc' })).rejects.toThrow(/full 40-hex/);
    await expect(verify(api(), { tag: 'main' })).rejects.toThrow(/version tag/);
  });

  it('refuses when a coordinator did not succeed in the latest attempt', async () => {
    const jobs = keys.map((_, index) => ({ name: `Mutation warm (${index + 1}/3)`, conclusion: index === 2 ? 'cancelled' : 'success' }));
    await expect(verify(api({ jobs }))).rejects.toThrow(/Mutation warm \(3\/3\) concluded cancelled/);
    await expect(verify(api({ jobs: jobs.slice(0, 2) }))).rejects.toThrow(/0 jobs named Mutation warm \(3\/3\)/);
    // The former two-job names are not the plan's checks.
    const old = [{ name: 'Mutation warm (1/2)', conclusion: 'success' }, { name: 'Mutation warm (2/2)', conclusion: 'success' }];
    await expect(verify(api({ jobs: old }))).rejects.toThrow(/0 jobs named Mutation warm \(1\/3\)/);
  });

  it('reads only the aggregates of the latest attempt, exactly one per coordinator', async () => {
    // Attempt 2 is the run's latest; aggregates named for attempt 1 do not count.
    const earlier = Object.fromEntries(keys.map((key) => [key, { name: aggregateArtifactName(key, runId, 1) }]));
    await expect(verify(api({ attempt: 2, artifacts: earlier }))).rejects.toThrow(/0 unexpired artifacts named mutation-warm-aggregate-warm-1-777-2/);
    await expect(verify(api({ artifacts: { [third]: { copies: [{}, {}] } } }))).rejects.toThrow(/2 unexpired artifacts named mutation-warm-aggregate-warm-3-777-1/);
    await expect(verify(api({ artifacts: { [third]: { copies: [{ expired: true }] } } }))).rejects.toThrow(/0 unexpired artifacts named mutation-warm-aggregate-warm-3/);
    await expect(verify(api({ artifacts: { [third]: { workflowRun: { head_sha: 'c'.repeat(40) } } } }))).rejects.toThrow(/belongs to run 777 at c{40}/);
    await expect(verify(api({ artifacts: { [third]: { digest: `sha256:${'0'.repeat(64)}` } } }))).rejects.toThrow(/does not match its recorded digest/);
  });

  it('refuses an aggregate that did not pass, or that is not complete for this commit and plan', async () => {
    const withReport = (value) => api({ artifacts: { [third]: { files: [['.mutation-aggregate.json', typeof value === 'string' ? value : JSON.stringify(value)]] } } });
    await expect(verify(api({ artifacts: { [third]: { files: [['.mutation-rendezvous.json', '{}']] } } }))).rejects.toThrow(/holds no aggregate report: warm-3's aggregation did not pass/);
    await expect(verify(withReport('{not json'))).rejects.toThrow(/not JSON/);
    await expect(verify(withReport(report({ complete: false })))).rejects.toThrow(/does not report a complete aggregate/);
    await expect(verify(withReport(report({ schema: 'other' })))).rejects.toThrow(/does not report a complete aggregate/);
    await expect(verify(withReport(report({ sourceCommit: 'd'.repeat(40) })))).rejects.toThrow(/verified commit d{40}/);
    await expect(verify(withReport(report({ jobs: ['warm-1', 'warm-2'] })))).rejects.toThrow(/aggregated jobs warm-1,warm-2, not warm-1, warm-2, warm-3/);
    await expect(verify(withReport(report({ counts: { ...counts, main: 10 } })))).rejects.toThrow(/reports main 10, below its floor 883/);
    await expect(verify(withReport(report({ retired: undefined })))).rejects.toThrow(/has no retirement check/);
  });

  it('refuses coordinators that aggregated different populations', async () => {
    const other = api({ artifacts: { [third]: { files: [['.mutation-aggregate.json', JSON.stringify(report({ manifests: { main: 'n'.repeat(64) } }))]] } } });
    await expect(verify(other)).rejects.toThrow(/warm-3 and warm-1 aggregated different populations or manifests/);
  });

  it('stops on an API error', async () => {
    await expect(verify(async () => ({ ok: false, status: 403 }))).rejects.toThrow(/GitHub API 403/);
  });
});
