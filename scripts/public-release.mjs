#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  githubReleaseApi, PUBLIC_REPOSITORY, readPublicReleaseSource, readPublicTag, validateReleaseAudit, verifyOpenVsxFreshness,
} from './check-public-source-drop.mjs';
import { readZip } from './mutation-rendezvous.mjs';
import { downloadRunArtifact, verifyTagMutationEvidence } from './verify-tag-mutation-evidence.mjs';

const ARTIFACT_SCHEMA = 'unode-public-release-artifact/v1';
const WORKFLOW = '.github/workflows/public-release.yml';
const REQUIRED_JOBS = ['Release source', 'Release validation', 'Release E2E', 'Release integrity'];
const SHA256 = /^[a-f0-9]{64}$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const artifactFile = (tag) => 'unodeai-' + tag.slice(1) + '-bundled.vsix';

export function verifyVsixHash(bytes, expected) {
  if (!SHA256.test(expected ?? '')) throw new Error('Supply the accepted VSIX SHA-256 as 64 lowercase hexadecimal digits.');
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error('SHA-256 MISMATCH. Use the verified canonical VSIX.');
  return actual;
}

// Compare raw downloads or two proposed upload files using the accepted canonical hash.
export function verifyRegistryPackages(expected, marketplace, openVsx) {
  const first = readFileSync(marketplace);
  const second = readFileSync(openVsx);
  if (!first.equals(second)) throw new Error('Registry VSIX hashes differ. Check the two release downloads.');
  return verifyVsixHash(first, expected);
}

export async function verifyPublicRelease({ audit, runId, plan, acceptedHash, vsix, token, activeAttempt, fetchImpl }) {
  validateReleaseAudit(audit);
  verifyVsixHash(vsix, acceptedHash);
  const get = githubReleaseApi(token, fetchImpl);
  const source = await readPublicReleaseSource(get, audit);
  const mutation = await verifyTagMutationEvidence({
    plan, repository: PUBLIC_REPOSITORY, runId, sha: source.commit, tag: source.tag, token, fetchImpl,
    release: { workflow: WORKFLOW, requiredJobs: REQUIRED_JOBS, activeAttempt },
  });
  const name = 'canonical-vsix-' + mutation.runId + '-' + mutation.attempt;
  const { archive, digest } = await downloadRunArtifact(get, { name, runId: mutation.runId, sha: source.commit });
  const entries = readZip(archive);
  const file = artifactFile(source.tag);
  const record = entries.find((entry) => entry.name === 'release-artifact.json');
  const packaged = entries.find((entry) => entry.name === file);
  if (!record || !packaged || entries.length !== 2) throw new Error('Canonical artifact must contain one receipt and one VSIX.');
  const canonical = JSON.parse(record.data.toString('utf8'));
  const identity = { schema: ARTIFACT_SCHEMA, ...source, runId: mutation.runId, attempt: mutation.attempt, file };
  if (Object.entries(identity).some(([key, value]) => canonical?.[key] !== value)) {
    throw new Error('Canonical artifact has different release identity.');
  }
  if (canonical.sha256 !== acceptedHash || canonical.bytes !== packaged.data.length || !vsix.equals(packaged.data)) {
    throw new Error('Canonical VSIX differs from the accepted package.');
  }
  await verifyOpenVsxFreshness(source.tag, fetchImpl);
  await readPublicTag(get, source.tag, source.tagObject);
  return { ...identity, sha256: acceptedHash, bytes: canonical.bytes, canonicalDigest: digest, mutation };
}

function gitObject(ref) {
  const result = spawnSync('git', ['rev-parse', '--verify', ref], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error('Cannot read the release checkout.');
  return result.stdout.trim();
}

async function checkoutSource(env) {
  if (env.GITHUB_REPOSITORY !== PUBLIC_REPOSITORY || env.GITHUB_REF_TYPE !== 'tag' || env.GITHUB_REF_PROTECTED !== 'true') {
    throw new Error('Release jobs require a protected tag in the public repository.');
  }
  const source = await readPublicReleaseSource(githubReleaseApi(env.GITHUB_TOKEN), {
    tag: env.GITHUB_REF_NAME, commit: gitObject('HEAD'), tree: gitObject('HEAD^{tree}'),
  });
  if (![source.tagObject, source.commit].includes(env.GITHUB_SHA)) throw new Error('Public tag differs from the triggering SHA.');
  return source;
}

async function main([command, ...args], env) {
  if (command === 'source' && args.length === 0) {
    const source = await checkoutSource(env);
    await verifyOpenVsxFreshness(source.tag);
    console.log(JSON.stringify(source));
    return;
  }
  if (command === 'record' && args.length === 1) {
    const source = await checkoutSource(env);
    const [path] = args;
    const file = basename(path);
    if (file !== artifactFile(source.tag)) throw new Error('Expected the canonical bundled VSIX filename.');
    const bytes = readFileSync(path);
    const record = {
      schema: ARTIFACT_SCHEMA, ...source, runId: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT),
      file, sha256: sha256(bytes), bytes: bytes.length,
    };
    writeFileSync('release-artifact.json', JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(record));
    return;
  }
  if (command === 'compare' && args.length === 3) {
    console.log('Both registry VSIX files match SHA-256 ' + verifyRegistryPackages(...args));
    return;
  }
  throw new Error('Usage: source | record <canonical.vsix> | compare <sha256> <marketplace.vsix> <open-vsx.vsix>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
