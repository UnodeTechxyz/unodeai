import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const read = (relative) => readFileSync(resolve(root, relative), 'utf8');

function readTextTree(relative) {
  const values = {};
  const visit = (directory, displayPrefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = resolve(directory, entry.name);
      const display = `${displayPrefix}/${entry.name}`;
      if (entry.isDirectory()) visit(absolute, display);
      else if (entry.isFile()) values[display] = readFileSync(absolute, 'utf8');
    }
  };
  visit(resolve(root, relative), relative);
  return values;
}

function shippedRoadmapViolations({ version, readme, usage, security, changelog, shippedText = {} }) {
  const current = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!current) return [];

  const currentMajor = Number(current[1]);
  const currentMinor = Number(current[2]);
  const currentPatch = Number(current[3]);
  const documents = {
    'README.md': readme,
    'USAGE.md': usage,
    'SECURITY.md': security,
    'CHANGELOG.md': changelog,
    ...shippedText,
  };
  const violations = [];

  for (const [name, source] of Object.entries(documents)) {
    // Release scheduling belongs in internal docs/**. Check v-prefixed mentions, named UnodeAi
    // stamps, and changelog headings in the active release train. Dependencies use bare versions too.
    const releaseMentions = [...source.matchAll(/(?:\bv|(?<=\bUnodeAi ))(\d+)\.(\d+)\.(\d+)\b/g)];
    if (name === 'CHANGELOG.md') {
      releaseMentions.push(...source.matchAll(/(?<=^## \[)(\d+)\.(\d+)\.(\d+)(?=\])/gm));
    }
    for (const match of releaseMentions) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);
      if (major === currentMajor && minor === currentMinor && patch > currentPatch) {
        const line = source.slice(0, match.index).split('\n').length;
        violations.push(`${name}:${line} names unreleased ${match[0]}; future release plans belong only in internal docs/**`);
      }
    }

    const roadmapPhrasePattern = /\bscheduled for (?:later|a future|the future) releases?\b/gi;
    for (const match of source.matchAll(roadmapPhrasePattern)) {
      const line = source.slice(0, match.index).split('\n').length;
      violations.push(`${name}:${line} contains "${match[0]}"; shipped docs must state the present limitation without a roadmap promise`);
    }
  }

  return violations;
}

/** From this release on, every entry groups its notes under topic headings (the Owner, 2026-11-14). */
const CHANGELOG_TOPICS_FROM = [0, 9, 85];

function semver(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match ? match.slice(1).map(Number) : undefined;
}

function atLeast(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/**
 * The Owner, 2026-11-14 ("restore the dated version"): 0.9.100 to 0.9.102 lost the release date and the topic headings.
 * Every entry is `## [x.y.z] - YYYY-MM-DD` with a real date, and from 0.9.85 every entry has a `### ` topic of its own,
 * counted only up to the next entry, so an entry without topics never borrows the next one's. The package's version
 * has an entry.
 */
export function changelogViolations({ version, changelog }) {
  const violations = [];
  const lines = changelog.split(/\r?\n/);
  const entries = [];
  lines.forEach((line, index) => {
    const match = /^## \[([^\]]+)\](.*)$/.exec(line);
    if (match) entries.push({ version: match[1], rest: match[2], line: index + 1, topics: 0 });
    else if (entries.length > 0 && /^### \S/.test(line)) entries[entries.length - 1].topics += 1;
  });
  for (const entry of entries) {
    const date = /^ (?:-|—) (\d{4})-(\d{2})-(\d{2})(?:\s|$)/.exec(entry.rest);
    const real = date && (() => {
      const [year, month, day] = date.slice(1).map(Number);
      const when = new Date(Date.UTC(year, month - 1, day));
      return when.getUTCFullYear() === year && when.getUTCMonth() === month - 1 && when.getUTCDate() === day;
    })();
    if (!real) {
      violations.push(`CHANGELOG.md:${entry.line} [${entry.version}] needs its release date: "## [${entry.version}] - YYYY-MM-DD"`);
    }
    const parsed = semver(entry.version);
    if (parsed && atLeast(parsed, CHANGELOG_TOPICS_FROM) && entry.topics === 0) {
      violations.push(`CHANGELOG.md:${entry.line} [${entry.version}] has no "### " topic heading of its own`);
    }
  }
  if (semver(version) && !entries.some((entry) => entry.version === version)) {
    violations.push(`CHANGELOG.md has no entry for ${version}: "## [${version}] - YYYY-MM-DD"`);
  }
  return violations;
}

export function versionStampViolations({ version, usage, wikiIndex, wikiReadme, readme, security, changelog, shippedText, lockfile }) {
  const violations = [...changelogViolations({ version, changelog })];
  // package-lock.json drifted to 0.9.53 and stayed there through the whole of v0.9.54 — it is not in the
  // VSIX and no gate read it, so nothing said so. `npm version` writes both files; a hand-edited
  // package.json writes one. Cheap to check, and a lockfile that disagrees with its manifest is the kind of
  // thing a release-provenance claim should not have to explain afterwards.
  if (lockfile) {
    if (lockfile.version !== version) {
      violations.push(`package-lock.json root version is ${lockfile.version}, expected ${version}`);
    }
    const self = lockfile.packages && lockfile.packages[''];
    if (self && self.version !== version) {
      violations.push(`package-lock.json packages[""].version is ${self.version}, expected ${version}`);
    }
  }
  // The README links to the changelog, which is the source of release notes.
  if (!/(?<!!)\[[^\]\r\n]+\]\((?:\.\/)?CHANGELOG\.md(?:#[^()\s]+)?\)/.test(readme)) {
    violations.push('README.md must link to CHANGELOG.md');
  }
  const releaseHeading = /^ {0,3}#{1,6}[ \t]+(?:(?:new|previously)[ \t]+in\b|earlier[ \t]+releases?\b|release[ \t]+notes\b|what['’]s[ \t]+new\b|changelog\b|\[?v?\d+\.\d+\.\d+\b)/im;
  if (releaseHeading.test(readme)) {
    violations.push('README.md release sections belong in CHANGELOG.md');
  }
  if (!usage.includes(`Version covered: UnodeAi ${version}`)) {
    violations.push(`USAGE.md must contain "Version covered: UnodeAi ${version}"`);
  }
  if (!wikiReadme.includes(`Version covered: UnodeAi ${version}`)) {
    violations.push(`docs/wiki/README.md must contain "Version covered: UnodeAi ${version}"`);
  }
  if (!wikiIndex.includes(`<p class="eyebrow">UnodeAi ${version}</p>`)) {
    violations.push(`docs/wiki/index.html hero must contain "UnodeAi ${version}"`);
  }
  if (!wikiIndex.includes(`UnodeAi documentation for version ${version}.`)) {
    violations.push(`docs/wiki/index.html footer must contain version ${version}`);
  }
  violations.push(...shippedRoadmapViolations({ version, readme, usage, security, changelog, shippedText }));
  return violations;
}

function currentInputs() {
  return {
    version: JSON.parse(read('package.json')).version,
    lockfile: JSON.parse(read('package-lock.json')),
    usage: read('USAGE.md'),
    wikiIndex: read('docs/wiki/index.html'),
    wikiReadme: read('docs/wiki/README.md'),
    readme: read('README.md'),
    security: read('SECURITY.md'),
    changelog: read('CHANGELOG.md'),
    shippedText: {
      'package.json': read('package.json'),
      'LICENSE': read('LICENSE'),
      'THIRD_PARTY_NOTICES.md': read('THIRD_PARTY_NOTICES.md'),
      ...readTextTree('marketplace'),
      ...readTextTree('skills'),
    },
  };
}

function runSelfTest() {
  const inputs = currentInputs();
  const changedVersion = `${inputs.version}.next`;
  const violations = versionStampViolations({ ...inputs, version: changedVersion });
  const requiredStampFailures = [
    'package-lock.json root version',
    'package-lock.json packages[""]',
    'USAGE.md must contain',
    'docs/wiki/README.md must contain',
    'docs/wiki/index.html hero',
    'docs/wiki/index.html footer',
  ];
  if (!requiredStampFailures.every((expected) => violations.some((violation) => violation.includes(expected)))) {
    throw new Error('self-test failed: a planted package version bump did not fail every required stamp');
  }

  const withoutLink = versionStampViolations({ ...inputs, readme: '# UnodeAi\n\nSee CHANGELOG.md.\n' });
  if (!withoutLink.includes('README.md must link to CHANGELOG.md')) {
    throw new Error('self-test failed: a README without a changelog link was not rejected');
  }
  const withReleaseSection = versionStampViolations({
    ...inputs,
    readme: `${inputs.readme}\n## New in v${inputs.version}\n\n- A note.\n`,
  });
  if (!withReleaseSection.includes('README.md release sections belong in CHANGELOG.md')) {
    throw new Error('self-test failed: release notes pasted into the README were not rejected');
  }

  const [major, minor, patch] = inputs.version.split('.').map(Number);
  const futureVersion = `${major}.${minor}.${patch + 1}`;
  const futureVersionViolations = versionStampViolations({
    ...inputs,
    readme: `${inputs.readme}\nA future promise for v${futureVersion}.\n`,
  });
  if (!futureVersionViolations.some((violation) => violation.includes(`names unreleased v${futureVersion}`))) {
    throw new Error('self-test failed: a planted future release promise was not rejected');
  }

  const futureRoadmapViolations = versionStampViolations({
    ...inputs,
    usage: `${inputs.usage}\nScheduled for later releases.\n`,
  });
  if (!futureRoadmapViolations.some((violation) => violation.includes('without a roadmap promise'))) {
    throw new Error('self-test failed: a planted future-roadmap phrase was not rejected');
  }

  // The CHANGELOG entry rule: planted drift of each kind fails, on its own entry.
  const top = /^## \[[^\]]+\][^\n]*$/m.exec(inputs.changelog);
  const undated = inputs.changelog.replace(top[0], `## [${inputs.version}]`);
  if (!changelogViolations({ version: inputs.version, changelog: undated }).some((violation) => violation.includes(`[${inputs.version}] needs its release date`))) {
    throw new Error('self-test failed: a CHANGELOG entry without its date was not rejected');
  }
  const notADate = inputs.changelog.replace(top[0], `## [${inputs.version}] - 2026-02-30`);
  if (!changelogViolations({ version: inputs.version, changelog: notADate }).some((violation) => violation.includes('needs its release date'))) {
    throw new Error('self-test failed: a CHANGELOG entry with an impossible date was not rejected');
  }
  // An entry whose notes are a flat list, directly above an entry with topics: it must not count the next one's.
  const borrowed = inputs.changelog.replace(top[0], `## [${futureVersion}] - 2026-12-01\n\n- A flat note.\n\n${top[0]}`);
  const borrowedViolations = changelogViolations({ version: futureVersion, changelog: borrowed });
  if (!borrowedViolations.some((violation) => violation.includes(`[${futureVersion}] has no "### " topic heading`))) {
    throw new Error("self-test failed: a CHANGELOG entry without topics borrowed the next entry's headings");
  }
  if (!changelogViolations({ version: futureVersion, changelog: inputs.changelog }).some((violation) => violation.includes(`no entry for ${futureVersion}`))) {
    throw new Error('self-test failed: a package version without a CHANGELOG entry was not rejected');
  }
  console.log('check:doc-version-stamps self-test passed (planted stamp, shipped-roadmap, README and CHANGELOG entry drift fail).');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
  } else {
    const violations = versionStampViolations(currentInputs());
    if (violations.length > 0) {
      throw new Error(`check:doc-version-stamps failed:\n- ${violations.join('\n- ')}`);
    }
    console.log('check:doc-version-stamps passed.');
  }
}
