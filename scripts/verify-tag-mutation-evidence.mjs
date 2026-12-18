#!/usr/bin/env node
// Before publishing, prove that the tag run verified the complete mutation population for the exact tagged commit.
//
// The canonical package is built by `release-integrity`, which does not wait for the mutation jobs, so a package can
// exist while mutation failed or never finished. This check reads the tag run itself: it must be the push of that tag
// at that commit, completed; every warm coordinator of the checked-in plan must have succeeded in the run's latest
// attempt; and each must have uploaded exactly one aggregate of that attempt whose report says the complete population
// passed at that commit, at or above every floor, with its retirement check, the same counts and manifests as its
// peers. It changes nothing; a failure names what is missing.
//
//   node scripts/verify-tag-mutation-evidence.mjs --run=<tag run id> --sha=<40-hex tag commit> --tag=v<version> [--repo=<owner/name>]
//
// The token comes from GITHUB_TOKEN, or else from `gh auth token`.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readZip } from './mutation-rendezvous.mjs';
import {
  MUTATION_AGGREGATE_SCHEMA, MUTATION_AGGREGATE_SCHEMA_V2, sameAggregateRetryEvidence, validateAggregateRetryEvidence, validateMutationPlan,
} from './mutation-receipts.mjs';

export const aggregateArtifactName = (jobKey, runId, attempt) => `mutation-warm-aggregate-${jobKey}-${runId}-${attempt}`;
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sameMembers = (left, right) => left.length === right.length && [...left].sort().join('\n') === [...right].sort().join('\n');

export async function downloadRunArtifact(get, { name, runId, sha }) {
  const listed = await (await get('/actions/runs/' + runId + '/artifacts?per_page=100&name=' + encodeURIComponent(name))).json();
  const matches = (listed.artifacts ?? []).filter((artifact) => artifact.name === name && !artifact.expired);
  if (matches.length !== 1) throw new Error('Run ' + runId + ' holds ' + matches.length + ' unexpired artifacts named ' + name + '; exactly one is required.');
  const artifact = matches[0];
  if (artifact.workflow_run?.id !== Number(runId) || artifact.workflow_run?.head_sha !== sha) {
    throw new Error(name + ' belongs to run ' + artifact.workflow_run?.id + ' at ' + artifact.workflow_run?.head_sha + ', not run ' + runId + ' at ' + sha + '.');
  }
  const archive = Buffer.from(await (await get('/actions/artifacts/' + artifact.id + '/zip')).arrayBuffer());
  if (!/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '') || 'sha256:' + sha256(archive) !== artifact.digest) {
    throw new Error(name + ' download does not match its recorded digest.');
  }
  return { archive, digest: artifact.digest };
}

/** Throws with the first missing or contradicting fact; returns the verified counts. */
export async function verifyTagMutationEvidence({
  plan, repository, runId, sha, tag, token, apiUrl = 'https://api.github.com', fetchImpl = fetch, release,
}) {
  validateMutationPlan(plan);
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('--sha must be the full 40-hex commit of the tag.');
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '')) throw new Error('--tag must be a version tag such as v0.9.104.');
  if (!Number.isSafeInteger(Number(runId)) || Number(runId) < 1) throw new Error('--run must be the numeric id of the tag run.');
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (token) headers.authorization = 'Bearer ' + token;
  const get = async (path) => {
    const response = await fetchImpl(`${apiUrl}/repos/${repository}${path}`, { headers, redirect: 'follow' });
    if (!response.ok) throw new Error(`GitHub API ${response.status} for ${path}`);
    return response;
  };

  const run = await (await get(`/actions/runs/${runId}`)).json();
  if (run.event !== 'push' || run.head_branch !== tag) {
    throw new Error(`Run ${runId} is a ${run.event ?? 'unknown'} run of ${run.head_branch ?? 'nothing'}, not the push of tag ${tag}.`);
  }
  if (run.head_sha !== sha) throw new Error(`Run ${runId} built commit ${run.head_sha}, not ${sha}.`);
  // In the release workflow the approvals and publishing job can still be pending.
  if (run.status !== 'completed' && !(release && ['in_progress', 'waiting'].includes(run.status))) {
    throw new Error(`Run ${runId} is ${run.status}, not completed.`);
  }
  const attempt = Number(run.run_attempt);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error(`Run ${runId} reports no attempt number.`);

  if (release && (run.path !== release.workflow || run.id !== Number(runId))) {
    throw new Error('Run is not from the public release workflow.');
  }
  if (release?.activeAttempt !== undefined && attempt !== release.activeAttempt) {
    throw new Error('Run attempt differs from the publishing attempt.');
  }

  const coordinators = plan.jobs.filter((job) => job.runner === 'warm');
  const keys = coordinators.map((job) => job.key);
  const jobs = (await (await get(`/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`)).json()).jobs ?? [];
  const requiredJobs = [
    ...(release?.requiredJobs ?? []),
    ...coordinators.map((_, index) => 'Mutation warm (' + (index + 1) + '/' + coordinators.length + ')'),
  ];
  for (const name of requiredJobs) {
    const matches = jobs.filter((candidate) => candidate.name === name);
    if (matches.length !== 1) throw new Error('Attempt ' + attempt + ' of run ' + runId + ' has ' + matches.length + ' jobs named ' + name + '.');
    if (matches[0].conclusion !== 'success') {
      throw new Error(name + ' concluded ' + (matches[0].conclusion ?? 'nothing') + ' in attempt ' + attempt + ' of run ' + runId + '.');
    }
  }

  const reports = [];
  for (const key of keys) {
    const name = aggregateArtifactName(key, runId, attempt);
    const { archive, digest } = await downloadRunArtifact(get, { name, runId, sha });
    const entries = readZip(archive).filter((file) => file.name === '.mutation-aggregate.json');
    const [entry] = entries;
    if (entries.length > 1) throw new Error(name + ' holds duplicate aggregate reports.');
    // The aggregation writes its report only after every check passed; a failed one leaves the rendezvous record alone.
    if (!entry) throw new Error(`${name} holds no aggregate report: ${key}'s aggregation did not pass.`);
    let report;
    try { report = JSON.parse(entry.data.toString('utf8')); } catch { throw new Error(`${name} holds an aggregate report that is not JSON.`); }
    if (![MUTATION_AGGREGATE_SCHEMA, MUTATION_AGGREGATE_SCHEMA_V2].includes(report.schema) || report.complete !== true) {
      throw new Error(`${name} does not report a complete aggregate.`);
    }
    if (report.sourceCommit !== sha) throw new Error(`${name} verified commit ${report.sourceCommit}, not ${sha}.`);
    if (!Array.isArray(report.jobs) || !sameMembers(report.jobs, keys)) throw new Error(`${name} aggregated jobs ${report.jobs}, not ${keys.join(', ')}.`);
    for (const [group, floor] of Object.entries(plan.minimumPopulation)) {
      if (!Number.isSafeInteger(report.counts?.[group]) || report.counts[group] < floor) {
        throw new Error(`${name} reports ${group} ${report.counts?.[group] ?? 'missing'}, below its floor ${floor}.`);
      }
    }
    if (!report.retired || typeof report.retired.retired !== 'object') throw new Error(`${name} has no retirement check (an aggregate older than v0.9.104).`);
    validateAggregateRetryEvidence(report, plan.minimumPopulation, name);
    reports.push({ key, report, digest });
  }
  const [first, ...rest] = reports;
  for (const { key, report } of rest) {
    if (JSON.stringify(report.counts) !== JSON.stringify(first.report.counts) || JSON.stringify(report.manifests) !== JSON.stringify(first.report.manifests)) {
      throw new Error(`${key} and ${first.key} aggregated different populations or manifests.`);
    }
    if (!sameAggregateRetryEvidence(report, first.report)) {
      throw new Error(`${key} and ${first.key} aggregated different mutation retry evidence.`);
    }
  }
  const { counts, retriedCases } = first.report;
  return { runId: Number(runId), attempt, sha, tag, jobs: keys, counts, ...(retriedCases && { retriedCases }),
    ...(release && { digests: Object.fromEntries(reports.map(({ key, digest }) => [key, digest])) }) };
}

function option(name) {
  const values = process.argv.slice(2).filter((arg) => arg.startsWith(`--${name}=`)).map((arg) => arg.slice(name.length + 3));
  return values.length === 1 ? values[0] : undefined;
}

async function main() {
  const known = new Set(['run', 'sha', 'tag', 'repo']);
  for (const arg of process.argv.slice(2)) {
    const match = /^--([^=]+)=/.exec(arg);
    if (!match || !known.has(match[1])) throw new Error(`Unknown option: ${arg}`);
  }
  const root = resolve('.');
  const plan = JSON.parse(readFileSync(join(root, 'scripts', 'mutation-ci-plan.json'), 'utf8'));
  let repository = option('repo');
  if (!repository) {
    const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
    repository = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(origin)?.[1];
    if (!repository) throw new Error('Name the repository with --repo=<owner/name>; origin is not a GitHub remote.');
  }
  const token = process.env.GITHUB_TOKEN?.trim()
    || spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', windowsHide: true, shell: process.platform === 'win32' }).stdout?.trim();
  if (!token) throw new Error('No GitHub token: set GITHUB_TOKEN or sign in with gh.');
  const result = await verifyTagMutationEvidence({ plan, repository, runId: option('run'), sha: option('sha'), tag: option('tag'), token });
  console.log(`Tag ${result.tag} at ${result.sha.slice(0, 12)}: run ${result.runId} attempt ${result.attempt} verified the complete mutation population on ${result.jobs.length} coordinators (${Object.entries(result.counts).map(([group, count]) => `${group} ${count}`).join(', ')}).`);
  if (result.retriedCases?.length) console.log(`${result.retriedCases.length} mutation proof(s) passed on retry.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
