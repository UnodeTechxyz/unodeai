import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export const BUILD_STAMP_INPUTS = ['src', 'esbuild.config.mjs', 'package.json', 'package-lock.json',
  'resources/voice', 'resources/admin-policy', 'scripts/voice-darwin-build-lock.json', 'scripts/unode-build-profile.mjs'];
const PRODUCTION = Object.freeze({ kind: 'production', base: 'https://www.unodetech.xyz/v1' });
const SMOKE = Object.freeze({ kind: 'live-smoke-test', base: 'https://test.unodetech.xyz/v1' });

export function selectBuildProfile(args) {
  if (args.length === 0) return PRODUCTION;
  if (args.length === 1 && args[0] === '--live-smoke-test') return SMOKE;
  throw new Error('Expected no build selector or exactly --live-smoke-test');
}

// Fingerprint runtime inputs, not the entire HEAD (artifact receipts would make a full-HEAD stamp self-referential).
export function buildStamp(profile, git = args => execFileSync('git', args, { encoding: 'utf8' }).trim()) {
  try {
    const revisions = BUILD_STAMP_INPUTS.map(input => git(['rev-parse', 'HEAD:' + input]));
    const fingerprint = createHash('sha256').update([profile.kind, profile.base, ...revisions].join('\0')).digest('hex').slice(0, 12);
    const dirty = git(['status', '--porcelain', '--untracked-files=normal', '--', ...BUILD_STAMP_INPUTS]).length > 0;
    return 'inputs-' + fingerprint + (dirty ? '-dirty' : '');
  } catch {
    return 'unknown';
  }
}

export function buildIdentity(profile, stamp = buildStamp(profile)) {
  return { kind: profile.kind, base: profile.base, stamp };
}

export function profileMarker(identity) {
  return ['UNODE_PROFILE_V1', identity.kind, identity.base, identity.stamp].join('|');
}

export function assertRuntimeProfileText(text, profile) {
  if (profile.kind === 'production' && (/test\.unodetech\.xyz/i.test(text) || text.includes('UNODE_PROFILE_V1|live-smoke-test|'))) {
    throw new Error('Release runtime contains smoke profile or test host');
  }
}

// Match literal marker grammar, not unrelated informational production URLs.
export function assertBuildIdentity(javascript, identityText, profile = PRODUCTION, expected) {
  assertRuntimeProfileText(javascript, profile);
  assertRuntimeProfileText(identityText, profile);
  const identity = JSON.parse(identityText);
  if (!identity || Object.keys(identity).sort().join(',') !== 'base,kind,stamp'
    || identity.kind !== profile.kind || identity.base !== profile.base
    || typeof identity.stamp !== 'string' || !/^(?:inputs-[0-9a-f]{12}(?:-dirty)?|unknown)$/.test(identity.stamp)
    || (expected && profileMarker(identity) !== profileMarker(expected))) throw new Error('Unexpected Unode build identity');
  const markers = [...javascript.matchAll(/["'](UNODE_PROFILE_V1\|[^"'\r\n]*)["']/g)].map(match => match[1]);
  if (markers.length !== 1 || markers[0] !== profileMarker(identity)) throw new Error('Missing, conflicting or mismatched compiled Unode marker');
  return identity;
}

export function archiveName(version, identity, dirty = false) {
  return identity.kind === 'live-smoke-test'
    ? 'unodeai-' + version + '-bundled-live-smoke-test-' + identity.stamp + '.vsix'
    : 'unodeai-' + version + '-bundled' + (dirty ? '-dirty' : '') + '.vsix';
}

export function assertArchiveProfileName(path, profile, identity) {
  const name = basename(path);
  if (profile.kind === 'live-smoke-test') {
    if (!name.endsWith('-bundled-live-smoke-test-' + identity.stamp + '.vsix')) throw new Error('Smoke archive must have its own artifact name');
  } else if (name.includes('live-smoke-test')) throw new Error('Smoke archive is not releasable');
}
