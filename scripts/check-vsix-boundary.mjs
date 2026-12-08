import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import yauzl from 'yauzl';
import { WEBP_DECODER_WASM } from './image-decode-worker-bundle.mjs';
import { voiceMembership } from './voice-native-package.mjs';
import { publishedSkillResources } from './published-skill-resources.mjs';

const root = process.cwd();
const require = createRequire(import.meta.url);
const { listFiles, PackageManager } = require('@vscode/vsce');
const qualificationCommands = require('../src/dev/responses-qualification/commands.json');
const developmentMarkers = [
  'responses-qualification', 'ResponsesQualificationEntry', 'qualification_lookup',
  ...qualificationCommands.flatMap(({ command, title }) => [command, title]),
].map(marker => marker.toLowerCase());

function hasDevelopmentMarker(text) {
  const folded = text.toLowerCase();
  return developmentMarkers.some(marker => folded.includes(marker));
}

function hasDevelopmentInlineMap(javascript) {
  const sourceMaps = /^[\t ]*\/\/[#@][\t ]*sourceMappingURL=data:application\/json(?:;charset=[\w-]+)?(;base64)?,(\S+)/gm;
  for (const [, base64, data] of javascript.matchAll(sourceMaps)) {
    const map = base64 ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data);
    if (hasDevelopmentMarker(map)) return true;
  }
  return false;
}

/** Check the actual archive bytes after VSCE, including bundles whose command was never contributed. */
export async function assertVsixArchiveBoundary(archivePath) {
  const zip = await yauzl.openPromise(archivePath, { lazyEntries: true, strictFileNames: true });
  let manifestFound = false;
  const extensionFiles = [];
  try {
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (/\.node$/i.test(name)) throw new Error('Unexpected native VSIX entry: ' + name);
      if (name.toLowerCase().startsWith('extension/')) {
        if (!name.startsWith('extension/')) throw new Error('Noncanonical VSIX extension path: ' + name);
        const file = name.slice('extension/'.length);
        extensionFiles.push(file);
      }
      const isManifest = name.toLowerCase() === 'extension/package.json';
      const isJavaScript = /\.[cm]?js$/i.test(name);
      if (hasDevelopmentMarker(name)) throw new Error(`VSIX contains a Responses qualification development entry in ${name}.`);
      if (!isManifest && !isJavaScript && !/\.map$/i.test(name)) continue;
      const chunks = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      if (isManifest) {
        if (manifestFound) throw new Error('VSIX contains more than one extension manifest.');
        manifestFound = true;
      }
      if (hasDevelopmentMarker(isManifest ? JSON.stringify(JSON.parse(body)) : body)
        || (isJavaScript && hasDevelopmentInlineMap(body))) {
        throw new Error(`VSIX contains a Responses qualification development marker in ${name}.`);
      }
    }
    if (!manifestFound) throw new Error('VSIX is missing extension/package.json.');
    voiceMembership(extensionFiles);
  } finally {
    zip.close();
  }
}

export async function listVsixFiles(cwd = root, { noDependencies = false } = {}) {
  // Use VSCE's installed API directly. Spawning the Windows .cmd shim loses or misquotes output in restricted
  // editor shells, which previously made a valid staging directory look like an empty package.
  return listFiles({
    cwd,
    packageManager: noDependencies ? PackageManager.None : PackageManager.Npm,
  });
}

export function assertVsixBoundary(files, { label = 'VSIX', bundled = false, cwd = root } = {}) {
  const resources = bundled ? publishedSkillResources(join(cwd, 'skills'), files) : undefined;
  // v0.9.111: libwebp's decoder is the one WebAssembly file a bundle ships, at its exact path with its pinned bytes.
  const admittedCodec = (file) => bundled && file === WEBP_DECODER_WASM.target
    && createHash('sha256').update(readFileSync(join(cwd, file))).digest('hex') === WEBP_DECODER_WASM.sha256;
  const commonRules = [
    { pattern: /^packages\//i, reason: 'workspace packages must not ship in the extension' },
    { pattern: /(^|\/)\.env(?:\.|$)/i, reason: 'environment files may contain secrets' },
    { pattern: /(^|\/)\.ovsx/i, reason: 'Open VSX credentials must not ship' },
    { pattern: /\.(?:pat|token|p12|pfx|pem|key)$/i, reason: 'credential material must not ship' },
    { pattern: /(^|\/)\.unode(?:\/|$)/i, reason: 'workspace runtime state must not ship' },
    { pattern: /(^|\/)\.roam(?:\/|$)/i, reason: 'legacy workspace runtime state must not ship' },
    { pattern: /\.vsix$/i, reason: 'nested extension packages must not ship' },
  ];
  const bundledRules = [
    // Source helpers are admitted only as exact, validated skill resources. Native binaries remain subject
    // to the empty 107 inventory; the same shell/native file outside an admitted root still fails here.
    { pattern: /\.(?:exe|dll|node|wasm|cmd|bat|ps1|sh)$/i, reason: 'bundled extension must not contain native or executable payloads', admittedResourceOnly: true },
    { pattern: /^node_modules\/require-from-string\//i, reason: 'runtime string compilation helper is not needed' },
    { pattern: /^node_modules\/[^/]+\/(?:test|tests|spec|benchmark|examples?|\.github)(?:\/|$)/i, reason: 'dependency development files are not runtime assets' },
  ];
  const rules = bundled ? [...commonRules, ...bundledRules] : commonRules;
  const violations = [];

  for (const rawFile of files) {
    const file = rawFile.replaceAll('\\', '/');
    if (/\.node$/i.test(file)) violations.push(file + ' (unapproved native or executable payloads)');
    if (hasDevelopmentMarker(file)) violations.push(`${file} (Responses qualification development entry must not ship)`);
    for (const rule of rules) {
      if (rule.admittedResourceOnly && (resources?.admitted.has(file) || admittedCodec(file))) continue;
      if (rule.pattern.test(file)) {
        violations.push(`${file} (${rule.reason})`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`${label} boundary check failed:\n- ${violations.join('\n- ')}`);
  }
  if (bundled && !files.some((rawFile) => /^skills\/[^/]+\/[^/]+\/SKILL\.md$/i.test(rawFile.replaceAll('\\', '/')))) {
    throw new Error(`${label} boundary check failed: bundled VSIX is missing skills/**/SKILL.md. `
      + `Listed ${files.length} files; first entries: ${files.slice(0, 12).join(', ') || '(none)'}.`);
  }
  if (bundled && !files.some((rawFile) => admittedCodec(rawFile.replaceAll('\\', '/')))) {
    throw new Error(`${label} boundary check failed: bundled VSIX is missing the pinned ${WEBP_DECODER_WASM.target}.`);
  }
  if (bundled && !files.some((rawFile) => rawFile.replaceAll('\\', '/') === 'out/claudeToolGate.cjs')) {
    throw new Error(`${label} boundary check failed: bundled VSIX is missing out/claudeToolGate.cjs.`);
  }
  if (bundled && !files.some((rawFile) => rawFile.replaceAll('\\', '/') === 'out/skills/SkillActionRunner.js')) {
    throw new Error(`${label} boundary check failed: bundled VSIX is missing the fixed executable-Skill runner.`);
  }
  if (bundled && !files.some(rawFile => rawFile.replaceAll('\\', '/') === 'out/office/DocumentRunner.js')) {
    throw new Error(`${label} boundary check failed: bundled VSIX is missing the managed Office runner.`);
  }
  voiceMembership(files.map(file => file.replaceAll('\\', '/')));
  console.log(`${label} boundary check passed (${files.length} files).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2]) await assertVsixArchiveBoundary(process.argv[2]);
  else assertVsixBoundary(await listVsixFiles(), { label: 'Raw VSIX file list' });
}
