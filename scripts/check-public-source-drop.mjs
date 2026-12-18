#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PUBLIC_REPOSITORY = 'UnodeTechxyz/unodeai';
export const VERSION_TAG = /^v\d+\.\d+\.\d+$/;
export const GIT_OID = /^[0-9a-f]{40}$/;

export function githubReleaseApi(token, fetchImpl = fetch) {
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  if (token) headers.authorization = 'Bearer ' + token;
  return async (path) => {
    const response = await fetchImpl('https://api.github.com/repos/' + PUBLIC_REPOSITORY + path, { headers, redirect: 'follow' });
    if (!response.ok) throw new Error('GitHub API ' + response.status + ' for ' + path);
    return response;
  };
}

export async function readPublicTag(get, tag, expectedObject) {
  if (!VERSION_TAG.test(tag ?? '')) throw new Error('Name a public version tag such as v1.2.3.');
  const ref = 'refs/tags/' + tag;
  const result = await (await get('/git/ref/tags/' + tag)).json();
  if (result.ref !== ref || !GIT_OID.test(result.object?.sha ?? '')) throw new Error('GitHub did not return the requested public tag.');
  const tagObject = result.object.sha;
  if (expectedObject && tagObject !== expectedObject) throw new Error('Public tag moved after its identity was recorded.');
  return result.object;
}

export async function readPublicReleaseSource(get, { tag, tagObject: expectedObject, commit, tree }) {
  const ref = await readPublicTag(get, tag, expectedObject);
  let target = ref;
  if (ref.type === 'tag') {
    const annotated = await (await get('/git/tags/' + ref.sha)).json();
    if (annotated.tag !== tag) throw new Error('Annotated tag name differs from the public version tag.');
    target = annotated.object;
  }
  if (target?.type !== 'commit' || target.sha !== commit) throw new Error('Public tag commit differs from the audited commit.');
  const source = await (await get('/git/commits/' + commit)).json();
  if (source.sha !== commit || !GIT_OID.test(source.tree?.sha ?? '') || (tree && source.tree.sha !== tree)) {
    throw new Error('Public tree differs from the audited tree.');
  }
  const manifest = await (await get('/contents/package.json?ref=' + commit)).json();
  if (manifest.encoding !== 'base64' || typeof manifest.content !== 'string') throw new Error('Cannot read the public package manifest.');
  const { version } = JSON.parse(Buffer.from(manifest.content, 'base64').toString('utf8'));
  if (tag !== 'v' + version) throw new Error('Release tag does not match the public package version.');
  return { tag, tagObject: ref.sha, commit, tree: source.tree.sha };
}

export function validateReleaseAudit(audit) {
  if (audit?.verdict !== 'PASS' || !VERSION_TAG.test(audit.tag)
    || ![audit.tagObject, audit.commit, audit.tree].every((id) => GIT_OID.test(id ?? ''))) {
    throw new Error('Supply the independent PASS with the public tag, tag object, full commit, and tree.');
  }
  return audit;
}

export async function verifyOpenVsxFreshness(tag, fetchImpl = fetch) {
  const response = await fetchImpl('https://open-vsx.org/api/unode/unodeai');
  if (!response.ok) throw new Error('Cannot check the latest Open VSX version.');
  const { version } = await response.json();
  const current = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version ?? '');
  if (!current) throw new Error('Open VSX returned an invalid version.');
  const candidate = tag.slice(1).split('.').map(BigInt);
  for (const [index, part] of current.slice(1).map(BigInt).entries()) {
    if (candidate[index] < part) throw new Error('Release tag is older than the version on Open VSX.');
    if (candidate[index] > part) break;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [flag, path] = process.argv.slice(2);
    if (flag !== '--audit' || !path || process.argv.length !== 4) throw new Error('Usage: --audit <release-audit.json>');
    const audit = validateReleaseAudit(JSON.parse(readFileSync(path, 'utf8')));
    const source = await readPublicReleaseSource(githubReleaseApi(process.env.GITHUB_TOKEN), audit);
    await verifyOpenVsxFreshness(source.tag);
    console.log(JSON.stringify(source));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
