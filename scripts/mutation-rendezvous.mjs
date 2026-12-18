#!/usr/bin/env node
// In-place rendezvous for partitioned mutation coordinators. After a coordinator has uploaded its receipt, it
// stays on its runner, waits for the receipt of every coordinator in its topology, and writes them to one
// directory. The existing aggregator then runs on that directory, in this coordinator's own checkout. No further
// job, and so no further wait for a runner, stands between the last coordinator and the verdict.
//
// A receipt is taken only from this workflow run and attempt, under its exact artifact name. Nothing searches for
// an earlier or "latest" run. Every receipt, including this coordinator's own, is read back from the uploaded
// artifact, so every coordinator aggregates the same immutable bytes.
//
//   node scripts/mutation-rendezvous.mjs --topology=dual --job=warm-1 --receipt=.mutation-receipts/warm-1.json
//        --out=.mutation-rendezvous --record=.mutation-rendezvous.json [--timeout-seconds=240]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { planForTopology, validateMutationPlan } from './mutation-receipts.mjs';

export const RENDEZVOUS_SCHEMA = 'unode-mutation-rendezvous/v1';
/**
 * The wait bound allows for uneven runtimes across runners. The wait ends as soon as all receipts arrive.
 */
export const RENDEZVOUS_MAX_TIMEOUT_SECONDS = 900;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The one artifact a coordinator uploads its receipt as. The run and attempt make it unique to this execution. */
export function receiptArtifactName(jobKey, run) {
  return `mutation-warm-receipt-${jobKey}-${run.id}-${run.attempt}`;
}

/** The files of a zip archive, read from its central directory. Stored and deflated entries; no ZIP64. */
export function readZip(buffer) {
  let end = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 0xffff); at--) {
    if (buffer.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new Error('the archive has no zip end record');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error('ZIP64 archives are not supported');
  const files = [];
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('the zip central directory is corrupt');
    const method = buffer.readUInt16LE(at + 10);
    const compressedSize = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    if (name.endsWith('/')) continue;
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error(`the zip entry ${name} has no local header`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + compressedSize);
    if (method !== 0 && method !== 8) throw new Error(`the zip entry ${name} uses unsupported compression ${method}`);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    if (data.length !== size) throw new Error(`the zip entry ${name} has the wrong size`);
    files.push({ name, data });
  }
  return files;
}

/**
 * A server error, rate limit, or unavailable GitHub response can clear before the rendezvous ends.
 */
class TransientApiError extends Error {}
const transientStatus = (status) => status === 429 || status >= 500;
const DOWNLOAD_ATTEMPTS = 5;

/**
 * Wait until every coordinator in `keys` has uploaded its receipt to this run and attempt, then return the receipt
 * bytes read back from those artifacts. A transient GitHub failure (see TransientApiError) counts as "not there yet"
 * while waiting, and a download is tried up to DOWNLOAD_ATTEMPTS times; any other API error stops. Throws on a timeout, a duplicate artifact, an artifact of another run or
 * commit, a digest that does not match the download, an archive that is not exactly one receipt file, a receipt
 * for another job, run or attempt, and an own receipt whose uploaded bytes differ from the local file.
 */
export async function rendezvous({
  keys, ownKey, ownReceipt, run, repository, sourceCommit, token, apiUrl = 'https://api.github.com',
  timeoutMs = 240_000, pollMs = 3000, fetchImpl = fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = Date.now, log = () => {},
}) {
  if (!keys.includes(ownKey)) throw new Error(`${ownKey} is not a coordinator of this topology.`);
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' };
  const request = async (url) => {
    let response;
    try {
      response = await fetchImpl(url, { headers, redirect: 'follow' });
    } catch (error) {
      throw new TransientApiError(`GitHub API unreachable for ${url.replace(apiUrl, '')}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      const message = `GitHub API ${response.status} for ${url.replace(apiUrl, '')}`;
      throw transientStatus(response.status) ? new TransientApiError(message) : new Error(message);
    }
    return response;
  };
  const download = async (url) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return Buffer.from(await (await request(url)).arrayBuffer());
      } catch (error) {
        if (!(error instanceof TransientApiError) || attempt >= DOWNLOAD_ATTEMPTS) throw error;
        log(`${error.message}; trying again (${attempt}/${DOWNLOAD_ATTEMPTS})`);
        await sleep(pollMs);
      }
    }
  };
  const started = now();
  const found = new Map();
  let polls = 0;
  let lastTransient;
  for (;;) {
    polls += 1;
    for (const key of keys.filter((candidate) => !found.has(candidate))) {
      const name = receiptArtifactName(key, run);
      let listed;
      try {
        listed = await (await request(`${apiUrl}/repos/${repository}/actions/runs/${run.id}/artifacts?per_page=100&name=${encodeURIComponent(name)}`)).json();
      } catch (error) {
        if (!(error instanceof TransientApiError)) throw error;
        lastTransient = error.message;
        log(`${error.message}; asking again at the next poll`);
        continue;
      }
      const matches = (listed.artifacts ?? []).filter((artifact) => artifact.name === name && !artifact.expired);
      if (matches.length > 1) throw new Error(`Run ${run.id} holds ${matches.length} artifacts named ${name}; a receipt must be unique.`);
      if (matches.length === 1) found.set(key, matches[0]);
    }
    if (found.size === keys.length) break;
    const missing = keys.filter((key) => !found.has(key));
    if (now() - started >= timeoutMs) {
      throw new Error(`No receipt from ${missing.join(', ')} within ${Math.round(timeoutMs / 1000)} s (run ${run.id}, attempt ${run.attempt}).`
        + (lastTransient ? ` Last transient API failure: ${lastTransient}.` : ''));
    }
    log(`waiting for ${missing.join(', ')} (${Math.round((now() - started) / 1000)} s)`);
    await sleep(pollMs);
  }
  const waitedMs = now() - started;

  const receipts = new Map();
  const record = [];
  for (const key of keys) {
    const artifact = found.get(key);
    if (artifact.workflow_run?.id !== run.id) throw new Error(`${artifact.name} belongs to run ${artifact.workflow_run?.id}, not ${run.id}.`);
    if (artifact.workflow_run?.head_sha !== sourceCommit) throw new Error(`${artifact.name} was uploaded for commit ${artifact.workflow_run?.head_sha}, not ${sourceCommit}.`);
    if (!/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? '')) throw new Error(`${artifact.name} has no recorded digest.`);
    const archive = await download(`${apiUrl}/repos/${repository}/actions/artifacts/${artifact.id}/zip`);
    if (`sha256:${sha256(archive)}` !== artifact.digest) throw new Error(`${artifact.name} download does not match its recorded digest.`);
    const files = readZip(archive);
    if (files.length !== 1 || files[0].name !== `${key}.json`) {
      throw new Error(`${artifact.name} must hold exactly ${key}.json; it holds ${files.map((file) => file.name).join(', ') || 'nothing'}.`);
    }
    const bytes = files[0].data;
    if (key === ownKey && !bytes.equals(ownReceipt)) throw new Error(`The uploaded ${key} receipt differs from the one this coordinator wrote.`);
    let receipt;
    try {
      receipt = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new Error(`${artifact.name} is not a JSON receipt.`);
    }
    if (receipt.jobKey !== key) throw new Error(`${artifact.name} holds the receipt of ${receipt.jobKey}.`);
    if (receipt.run?.id !== run.id || receipt.run?.attempt !== run.attempt) {
      throw new Error(`${key} receipt was written by run ${receipt.run?.id} attempt ${receipt.run?.attempt}, not run ${run.id} attempt ${run.attempt}.`);
    }
    receipts.set(key, bytes);
    record.push({ jobKey: key, artifact: artifact.name, artifactId: artifact.id, artifactDigest: artifact.digest, receiptSha256: sha256(bytes), status: receipt.status });
  }
  return {
    receipts,
    record: { schema: RENDEZVOUS_SCHEMA, job: ownKey, run, sourceCommit, waitedMs, polls, receipts: record },
  };
}

function option(name, fallback) {
  const prefix = `--${name}=`;
  const values = process.argv.slice(2).filter((arg) => arg.startsWith(prefix)).map((arg) => arg.slice(prefix.length));
  if (values.length === 0 && fallback !== undefined) return fallback;
  if (values.length !== 1 || !values[0]) throw new Error(`Exactly one ${prefix}<value> is required.`);
  return values[0];
}

/**
 * The commit GitHub records as the head of this run. An artifact's `workflow_run.head_sha` holds that commit, so
 * it is what the receipts' artifacts are matched against. On a push it is GITHUB_SHA. On a pull request GITHUB_SHA
 * is the merge commit under test and the run's head is the branch head, which the workflow passes as
 * MUTATION_RUN_HEAD_SHA. The commit each receipt was produced from is a different check and stays with
 * GITHUB_SHA: the coordinator and the aggregator make it.
 */
export function runHeadCommit(environment = process.env) {
  const head = environment.MUTATION_RUN_HEAD_SHA?.trim() || environment.GITHUB_SHA?.trim() || '';
  if (!/^[a-f0-9]{40}$/.test(head)) {
    throw new Error('The run head commit is not set as a 40-hex commit id; the rendezvous runs inside a GitHub Actions job.');
  }
  return head;
}

async function main() {
  const root = resolve('.');
  const known = new Set(['topology', 'job', 'receipt', 'out', 'record', 'timeout-seconds']);
  for (const arg of process.argv.slice(2)) {
    const match = /^--([^=]+)=/.exec(arg);
    if (!match || !known.has(match[1])) throw new Error(`Unknown rendezvous option: ${arg}`);
  }
  const inside = (value, label) => {
    const absolute = resolve(root, value);
    const rel = relative(root, absolute);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error(`${label} must stay inside the workspace.`);
    return absolute;
  };
  const env = (name) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is not set; the rendezvous runs inside a GitHub Actions job.`);
    return value;
  };
  const readJson = (file) => JSON.parse(readFileSync(join(root, 'scripts', file), 'utf8'));
  const topology = option('topology', '');
  const plan = topology
    ? planForTopology(readJson('mutation-ci-plan.json'), readJson('mutation-warm-topologies.json'), topology)
    : validateMutationPlan(readJson('mutation-ci-plan.json'));
  const keys = plan.jobs.filter((job) => job.runner === 'warm').map((job) => job.key);
  const ownKey = option('job');
  const out = inside(option('out'), '--out');
  const recordPath = inside(option('record'), '--record');
  const timeoutSeconds = Number(option('timeout-seconds', '240'));
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > RENDEZVOUS_MAX_TIMEOUT_SECONDS) {
    throw new Error(`--timeout-seconds must be an integer from 1 to ${RENDEZVOUS_MAX_TIMEOUT_SECONDS}.`);
  }
  const run = { id: Number(env('GITHUB_RUN_ID')), attempt: Number(env('GITHUB_RUN_ATTEMPT')) };
  const result = await rendezvous({
    keys,
    ownKey,
    ownReceipt: readFileSync(inside(option('receipt'), '--receipt')),
    run,
    repository: env('GITHUB_REPOSITORY'),
    sourceCommit: runHeadCommit(),
    token: env('GITHUB_TOKEN'),
    apiUrl: process.env.GITHUB_API_URL?.trim() || 'https://api.github.com',
    timeoutMs: timeoutSeconds * 1000,
    log: (line) => console.log(`rendezvous: ${line}`),
  });
  // Only receipts go into the directory the aggregator reads.
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const [key, bytes] of result.receipts) writeFileSync(join(out, `${key}.json`), bytes);
  writeFileSync(recordPath, `${JSON.stringify(result.record, null, 2)}\n`, 'utf8');
  console.log(`rendezvous: ${keys.length} receipt(s) of run ${run.id} attempt ${run.attempt} after ${(result.record.waitedMs / 1000).toFixed(1)} s and ${result.record.polls} poll(s): ${result.record.receipts.map((entry) => `${entry.jobKey} ${entry.status} ${entry.receiptSha256.slice(0, 12)}`).join(', ')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  }
}
