/*---------------------------------------------------------------------------------------------
 * What a committed change touches, read from Git's own tree delta and from nothing else.
 *
 * Two questions are answered here, both fail-closed: a change either provably fits the narrow
 * answer or it does not, and "does not" always means the complete gate.
 *
 *   docsOnlyScope       every changed path is a regular file under docs/, outside docs/wiki/
 *   ciChangeScope       full CI, CI script tests, documentation checks, or no product checks
 *   packageDocScope     the change is README.md, files under docs/, and PNG images a reviewer named
 *
 * This module runs no command and reads no file. Callers hand it the output of
 *   git diff --raw -z --no-renames --no-abbrev <base> <head> --
 * Rename detection is off on purpose: similarity scoring is a heuristic, and a rename read as a
 * delete plus an add must be safe on both paths.
 *--------------------------------------------------------------------------------------------*/

import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

const require = createRequire(import.meta.url);

const REGULAR_FILE = '100644';
const ABSENT = '000000';
const RAW_RECORD = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])$/;
const IMAGE_PATH = /^images\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.png$/;

/**
 * Parse the NUL-separated raw diff. With --no-renames every record is one header and one path.
 * Anything that is not exactly that shape throws: an inventory that cannot be read is not a small one.
 */
export function parseRawDiff(text) {
  if (typeof text !== 'string') throw new Error('the raw diff is not text');
  if (text === '') return [];
  if (!text.endsWith('\0')) throw new Error('the raw diff does not end with a NUL');
  const fields = text.slice(0, -1).split('\0');
  if (fields.length % 2 !== 0) throw new Error('the raw diff has a record without a path');
  const entries = [];
  for (let index = 0; index < fields.length; index += 2) {
    const header = RAW_RECORD.exec(fields[index]);
    const path = fields[index + 1];
    if (!header) throw new Error(`unreadable raw diff record: ${JSON.stringify(fields[index])}`);
    if (!path) throw new Error('a raw diff record has an empty path');
    entries.push({ status: header[5], oldMode: header[1], newMode: header[2], path });
  }
  return entries;
}

/** A repository path Git would print for a tracked file: forward slashes, no empty, `.` or `..` segment. */
function isPlainPath(path) {
  if (typeof path !== 'string' || path === '' || path.includes('\\') || path.startsWith('/')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * An added, changed or deleted regular file whose mode did not change. A symbolic link, a submodule, an
 * executable bit, a type change and every status other than A, M and D are not this.
 */
function isRegularFileChange(entry) {
  if (entry.status === 'A') return entry.oldMode === ABSENT && entry.newMode === REGULAR_FILE;
  if (entry.status === 'D') return entry.oldMode === REGULAR_FILE && entry.newMode === ABSENT;
  if (entry.status === 'M') return entry.oldMode === REGULAR_FILE && entry.newMode === REGULAR_FILE;
  return false;
}

function isInternalDocPath(path) {
  return path.startsWith('docs/') && !path.startsWith('docs/wiki/');
}

/**
 * True only for a change that is not empty and whose every path is a regular file under docs/ and outside
 * docs/wiki/. The wiki is public, so it is not internal documentation: at most it takes the lane of documentation
 * that ships (ciChangeScope).
 */
export function docsOnlyScope(entries) {
  if (!Array.isArray(entries)) return { docsOnly: false, reason: 'no change inventory' };
  if (entries.length === 0) return { docsOnly: false, reason: 'the change is empty' };
  for (const entry of entries) {
    if (!isPlainPath(entry.path)) return { docsOnly: false, reason: `not a plain repository path: ${JSON.stringify(entry.path)}` };
    if (!isInternalDocPath(entry.path)) return { docsOnly: false, reason: `outside docs/, or under docs/wiki/: ${entry.path}` };
    if (!isRegularFileChange(entry)) {
      return { docsOnly: false, reason: `not a plain add, change or delete of a regular file: ${entry.path} (${entry.status} ${entry.oldMode} ${entry.newMode})` };
    }
  }
  return { docsOnly: true, reason: `${entries.length} path(s), all regular files under docs/ outside docs/wiki/` };
}

/**
 * The Markdown documents the package carries at the root. Only a change in
 * place counts: adding or deleting one changes what the package is, and takes the complete workflow.
 */
const RELEASE_UNIT_DOCS = new Set(['README.md', 'USAGE.md', 'CHANGELOG.md', 'SECURITY.md', 'docs/wiki/README.md', 'docs/wiki/index.html']);
const SHIPPED_ROOT_DOCS = new Set(['README.md', 'USAGE.md', 'CHANGELOG.md', 'SECURITY.md', 'PRIVACY.md', 'THIRD_PARTY_NOTICES.md']);
const RELEASE_UNIT_PACKAGES = ['package.json', 'package-lock.json'];
const RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function uniqueJson(text) {
  // The CI docs-scope entry point imports this module before npm ci.
  const { parseTree } = require('jsonc-parser');
  const errors = [];
  const tree = parseTree(text, errors, { disallowComments: true });
  function unique(node) {
    if (node.type === 'object') {
      const keys = node.children.map(({ children }) => children[0].value);
      if (keys.length !== new Set(keys).size) return false;
    }
    return (node.children ?? []).every(unique);
  }
  if (errors.length || tree?.type !== 'object' || !unique(tree)) throw new Error('invalid or ambiguous package JSON');
  // JSON.parse preserves own keys such as "__proto__" for the structural comparison.
  return { tree, value: JSON.parse(text), text };
}

function versionInputs(read, side) {
  const { findNodeAtLocation } = require('jsonc-parser');
  const manifest = uniqueJson(read('package.json', side));
  const lock = uniqueJson(read('package-lock.json', side));
  const version = manifest.value.version;
  const packages = lock.value.packages;
  if (typeof version !== 'string' || !RELEASE_VERSION.test(version) || lock.value.lockfileVersion !== 3
    || lock.value.version !== version || packages?.['']?.version !== version) throw new Error('invalid or inconsistent package versions');
  function withoutStamps(document, paths) {
    const nodes = paths.map(path => findNodeAtLocation(document.tree, path)).sort((a, b) => b.offset - a.offset);
    return nodes.reduce((text, { offset, length }) => text.slice(0, offset) + '""' + text.slice(offset + length), document.text);
  }
  return { version, metadata: [
    withoutStamps(manifest, [['version']]),
    withoutStamps(lock, [['version'], ['packages', '', 'version']]),
  ] };
}

// Keep wiki markup, attributes, comments and raw-text elements byte-identical. Allow copy edits
// in ordinary text nodes. Unknown or unbalanced markup syntax takes the full gate.
function wikiMarkup(text) {
  const syntax = /<!--[\s\S]*?-->|<(script|style|title|textarea|xmp|iframe|noembed|noframes|plaintext)\b[^>]*>[\s\S]*?<\/\1\s*>|<!doctype html>|<\/?[a-z][a-z0-9:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^"'<>])*)?\s*\/?>|</gi;
  const tokens = [...text.matchAll(syntax)].map(match => match[0]);
  if (tokens.includes('<') || tokens.some(token =>
    /^<(?:script|style|title|textarea|xmp|iframe|noembed|noframes|plaintext)\b/i.test(token) && !/<\/[^>]+>$/.test(token))) {
    throw new Error('unrecognized wiki markup');
  }
  return tokens;
}

/** Scope only the release-chain unit step. The blob reader uses side 0 for base and 1 for head. */
export function releaseChainUnitScope(entries, read) {
  const full = reason => ({ eligible: false, reason });
  const paths = entries.map(entry => entry.path);
  const changed = new Set(paths);
  if (!paths.length || changed.size !== paths.length || entries.some(entry =>
    entry.status !== 'M' || !isRegularFileChange(entry)
    || !(RELEASE_UNIT_DOCS.has(entry.path) || RELEASE_UNIT_PACKAGES.includes(entry.path)))) {
    return full('the delta is outside the exact in-place release text and version list');
  }
  try {
    if (changed.has('docs/wiki/index.html')
      && !isDeepStrictEqual(wikiMarkup(read('docs/wiki/index.html', 0)), wikiMarkup(read('docs/wiki/index.html', 1)))) {
      return full('wiki markup or executable content changed');
    }
    const versionChanged = RELEASE_UNIT_PACKAGES.some(path => changed.has(path));
    if (versionChanged) {
      if (!RELEASE_UNIT_PACKAGES.every(path => changed.has(path))) return full('both package files must change');
      const base = versionInputs(read, 0);
      const head = versionInputs(read, 1);
      if (base.version === head.version || !isDeepStrictEqual(base.metadata, head.metadata)) {
        return full('the package delta exceeds a version stamp change');
      }
    }
    return { eligible: true, paths, versionChanged };
  } catch (error) {
    return full(error.message);
  }
}

const PUBLIC_ROOT_DOCS = new Set([
  ...SHIPPED_ROOT_DOCS, 'AGENTS.md', 'BUILDING.md', 'CODE_OF_CONDUCT.md', 'CONTRIBUTING.md', 'TRADEMARK.md',
]);

export function publicDocsOnlyScope(entries) {
  return entries.length > 0 && entries.every((entry) =>
    isRegularFileChange(entry) && (
      (entry.status === 'M' && PUBLIC_ROOT_DOCS.has(entry.path))
      || (entry.path.startsWith('docs/') && entry.path.endsWith('.md'))
      || entry.path === 'docs/wiki/index.html'
    ));
}

export function publicChangeScope(entries) {
  const docsOnly = publicDocsOnlyScope(entries);
  const docsTests = docsOnly && entries.some(({ path }) => SHIPPED_ROOT_DOCS.has(path) || isWikiPath(path));
  return { docsOnly, docsTests };
}

function isWikiPath(path) {
  return path.startsWith('docs/wiki/');
}

const MUTATION_DATA = /^scripts\/mutation-(?:population-ids|proof-costs|main-supplement|(?:[\w-]+-)?retirements)\.json$/;
const TEST_PATH = /^(?:test-e2e\/|(?:src|scripts|packages|tools)\/(?:(?:[^/]+\/)*__tests__\/|.+\.test\.[cm]?[jt]sx?$))/;
const CI_SCRIPT = /^scripts\/(?:ci-[\w-]+|change-scope|public-clean|public-release|publish-frozen|package-doc-gate|windows-nightly-[\w-]+|release-(?:authority-canaries|runner-integrity|test-[\w-]+)|run-release-(?:tests|test-stress|chain-unit)|run-mutation-[\w-]+|mutation-[\w-]+|mutation-(?:runtime|focused-runtime|receipts)\.selftest|verify-tag-mutation-evidence|aggregate-mutation-receipts|doc-reader-tests|check-(?:docs[\w-]*|doc-version-stamps|internal-doc-refs|canonical-artifact-rehearsal|bundle-determinism|frozen-publish-guard))\.[cm]?js$/;

/** Narrow lanes require a recognized, ordinary file on every path. Product and unknown paths take full CI. */
export function ciChangeScope(entries) {
  const full = (reason) => ({ scope: 'full', reason });
  if (!Array.isArray(entries)) return full('no change inventory');
  if (entries.length === 0) return full('the change is empty');
  const seen = new Set();
  let ciScripts = false;
  let internal = false;
  let shipped = 0;
  for (const entry of entries) {
    if (!isPlainPath(entry.path)) return full(`not a plain repository path: ${JSON.stringify(entry.path)}`);
    if (!isRegularFileChange(entry)) {
      return full(`not a plain add, change or delete of a regular file: ${entry.path} (${entry.status} ${entry.oldMode} ${entry.newMode})`);
    }
    if (seen.has(entry.path)) return full(`path listed twice: ${entry.path}`);
    seen.add(entry.path);
    if (SHIPPED_ROOT_DOCS.has(entry.path)) {
      if (entry.status !== 'M') return full(`${entry.path} must be changed in place, not added or deleted`);
      shipped += 1;
    } else if (isWikiPath(entry.path)) {
      shipped += 1;
    } else if (isInternalDocPath(entry.path) || PUBLIC_ROOT_DOCS.has(entry.path) || entry.path === 'CLAUDE.md') {
      internal = true;
    } else if (TEST_PATH.test(entry.path) || MUTATION_DATA.test(entry.path)
      || /^(?:review-evidence|smoke-evidence|release-v[\d.]+)\//.test(entry.path)) {
      continue;
    } else if (CI_SCRIPT.test(entry.path) || entry.path === 'scripts/public-drop-inventory.tsv'
      || /^\.github\/(?:workflows|workflow-drafts)\/[^/]+\.ya?ml$/.test(entry.path)) {
      ciScripts = true;
    } else {
      return full(`product or unclassified path: ${entry.path}`);
    }
  }
  if (ciScripts && shipped) return { scope: 'ci-scripts-and-shipped-docs', reason: 'CI scripts and documentation that ships' };
  if (ciScripts && internal) return { scope: 'ci-scripts-and-internal-docs', reason: 'CI scripts and internal documentation' };
  if (ciScripts) return { scope: 'ci-scripts', reason: 'CI or release scripts without product changes' };
  if (shipped) return { scope: 'shipped-docs', reason: 'documentation that ships, without product changes' };
  if (internal) return { scope: 'internal-docs', reason: 'documentation without product changes' };
  return { scope: 'no-product', reason: 'only tests, records or generated mutation data changed' };
}

/** What a status of the diff must show up as in the package. */
const PAYLOAD_KIND = { A: 'added', M: 'changed', D: 'removed' };

/**
 * Whether a change may take the short package-document gate: README.md changed in place, regular files under
 * docs/, and exactly the PNG images a reviewer named. An image that changed and was not named, and an image
 * that was named and did not change, both refuse: the reviewer's statement and the diff must be the same list.
 *
 * `payload` is what the change must do to the package, and all it may do: one `{ path, kind }` for README.md
 * when it changed and one for each named image, where `kind` is `added`, `changed` or `removed` as Git says.
 * A change of docs/ alone has an empty payload: the package may not differ at all.
 */
export function packageDocScope(entries, namedImages) {
  const refuse = (reason) => ({ eligible: false, reason, payload: [] });
  if (!Array.isArray(entries) || !Array.isArray(namedImages)) return refuse('no change inventory or no image list');
  if (entries.length === 0) return refuse('the change is empty');
  const named = new Set();
  for (const image of namedImages) {
    if (!isPlainPath(image) || !IMAGE_PATH.test(image) || image.startsWith('images/_brand/')) {
      return refuse(`not a documentation image path: ${JSON.stringify(image)}`);
    }
    if (named.has(image)) return refuse(`image named twice: ${image}`);
    named.add(image);
  }
  const seen = new Set();
  const payload = [];
  for (const entry of entries) {
    if (!isPlainPath(entry.path)) return refuse(`not a plain repository path: ${JSON.stringify(entry.path)}`);
    if (!isRegularFileChange(entry)) {
      return refuse(`not a plain add, change or delete of a regular file: ${entry.path} (${entry.status} ${entry.oldMode} ${entry.newMode})`);
    }
    // Git lists a path once. An inventory that lists one twice would ask the package for two things at once.
    if (seen.has(entry.path)) return refuse(`path listed twice: ${entry.path}`);
    seen.add(entry.path);
    if (entry.path === 'README.md') {
      if (entry.status !== 'M') return refuse('README.md must be changed in place, not added or deleted');
      payload.push({ path: entry.path, kind: PAYLOAD_KIND.M });
    } else if (entry.path.startsWith('docs/')) {
      // Every file under docs/ is outside the package, the public wiki included.
    } else if (named.has(entry.path)) {
      payload.push({ path: entry.path, kind: PAYLOAD_KIND[entry.status] });
    } else {
      return refuse(`outside README.md, docs/ and the named images: ${entry.path}`);
    }
  }
  for (const image of named) {
    if (!seen.has(image)) return refuse(`a named image did not change: ${image}`);
  }
  payload.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    eligible: true,
    reason: `${entries.length} path(s): ${payload.map((item) => `${item.path} ${item.kind}`).join(', ') || 'nothing that is packaged'}; the rest under docs/`,
    payload,
  };
}
