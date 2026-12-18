import { selectBuildProfile, assertBuildIdentity, assertRuntimeProfileText, assertArchiveProfileName } from './unode-build-profile.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import yauzl from 'yauzl';
import { WEBP_DECODER_WASM } from './image-decode-worker-bundle.mjs';
import { DARWIN_VOICE_PIN, VOICE_PIN, VOICE_REQUIRED, verifyVoiceBytes, verifyVoiceFile, voiceMembership } from './voice-native-package.mjs';
import { publishedSkillResources } from './published-skill-resources.mjs';

const root = process.cwd();
const require = createRequire(import.meta.url);
const { listFiles, PackageManager } = require('@vscode/vsce');
export const ADMIN_POLICY_HELPER = Object.freeze(require('../src/settings/admin-policy-helper-pin.json'));
const qualificationCommands = require('../src/dev/responses-qualification/commands.json');
const developmentMarkers = [
  'responses-qualification', 'ResponsesQualificationEntry', 'qualification_lookup',
  ...qualificationCommands.flatMap(({ command, title }) => [command, title]),
].map(marker => marker.toLowerCase());

function verifyAdminPolicyHelper(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== ADMIN_POLICY_HELPER.sha256) {
    throw new Error('Admin-policy helper differs from the pinned SHA-256');
  }
}

function requireAdminPolicyHelper(files) {
  const matches = files.filter(file => file.toLowerCase() === ADMIN_POLICY_HELPER.path.toLowerCase());
  if (matches.length !== 1 || matches[0] !== ADMIN_POLICY_HELPER.path) {
    throw new Error('Missing, duplicate or noncanonical admin-policy helper entry');
  }
}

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
export async function assertVsixArchiveBoundary(archivePath, { profile = selectBuildProfile([]), expected } = {}) {
  const zip = await yauzl.openPromise(archivePath, { lazyEntries: true, strictFileNames: true });
  let manifestFound = false;
  let javascript, identityText;
  const extensionFiles = [];
  try {
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (/\.node$/i.test(name) && name !== 'extension/' + VOICE_PIN.path) throw new Error('Unexpected native VSIX entry: ' + name);
      if (name.toLowerCase().startsWith('extension/')) {
        if (!name.startsWith('extension/')) throw new Error('Noncanonical VSIX extension path: ' + name);
        const file = name.slice('extension/'.length);
        extensionFiles.push(file);
      }
      const isManifest = name.toLowerCase() === 'extension/package.json';
      const isJavaScript = /\.[cm]?js$/i.test(name);
      if (hasDevelopmentMarker(name)) throw new Error(`VSIX contains a Responses qualification development entry in ${name}.`);
      const isIdentity = name.toLowerCase() === 'extension/out/unode-build-profile.json';
      const voiceFile = name.startsWith('extension/') ? name.slice('extension/'.length) : '';
      const isVoice = VOICE_REQUIRED.includes(voiceFile);
      if (voiceFile === DARWIN_VOICE_PIN.path && (entry.versionMadeBy >>> 8) === 3 &&
          (entry.externalFileAttributes >>> 16 & 0o170000) === 0o120000) {
        throw new Error('Voice module must be a regular VSIX entry.');
      }
      const isAdminHelper = name === 'extension/' + ADMIN_POLICY_HELPER.path;
      // Existing skill resources are validated in staging; no other PowerShell
      // file outside those resources may enter the archive.
      if (/\.ps1$/i.test(name) && !isAdminHelper && !name.startsWith('extension/skills/')) {
        throw new Error('Unexpected PowerShell VSIX entry: ' + name);
      }
      if (!isManifest && !isJavaScript && !isIdentity && !isVoice && !isAdminHelper && !/\.map$/i.test(name)) continue;
      const chunks = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (isAdminHelper) { verifyAdminPolicyHelper(bytes); continue; }
      if (isVoice) verifyVoiceBytes(voiceFile, bytes);
      if (isVoice && !isJavaScript) continue;
      const body = bytes.toString('utf8');
      if (isIdentity) {
        if (name !== 'extension/out/unode-build-profile.json' || identityText !== undefined) throw new Error('Duplicate or noncanonical Unode build identity');
        identityText = body;
      }
      if (name.toLowerCase() === 'extension/out/extension.js') {
        if (name !== 'extension/out/extension.js' || javascript !== undefined) throw new Error('Duplicate or noncanonical Unode bundle');
        javascript = body;
      }
      assertRuntimeProfileText(body, profile);
      if (isJavaScript && name !== 'extension/out/extension.js' && /["']UNODE_PROFILE_V1\|/.test(body)) {
        throw new Error('Unexpected compiled Unode marker outside extension bundle: ' + name);
      }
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
    requireAdminPolicyHelper(extensionFiles);
    if (javascript === undefined || identityText === undefined) throw new Error('VSIX missing compiled Unode build identity');
    const identity = assertBuildIdentity(javascript, identityText, profile, expected);
    assertArchiveProfileName(archivePath, profile, identity);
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
  const admittedAdminHelper = file => file === ADMIN_POLICY_HELPER.path
    && (verifyAdminPolicyHelper(readFileSync(join(cwd, file))), true);
  const admittedVoice = file => file === VOICE_PIN.path && (verifyVoiceBytes(file, readFileSync(join(cwd, file))), true);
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
    if (/\.node$/i.test(file) && file !== VOICE_PIN.path) violations.push(file + ' (unapproved native or executable payloads)');
    if (hasDevelopmentMarker(file)) violations.push(`${file} (Responses qualification development entry must not ship)`);
    for (const rule of rules) {
      if (rule.admittedResourceOnly && (resources?.admitted.has(file) || admittedCodec(file) || admittedVoice(file) || admittedAdminHelper(file))) continue;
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
  const canonical = files.map(file => file.replaceAll('\\', '/'));
  voiceMembership(canonical, { bundled });
  if (bundled) requireAdminPolicyHelper(canonical);
  for (const file of VOICE_REQUIRED) verifyVoiceFile(cwd, file, bundled);
  console.log(`${label} boundary check passed (${files.length} files).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2]) await assertVsixArchiveBoundary(process.argv[2]);
  else assertVsixBoundary(await listVsixFiles(), { label: 'Raw VSIX file list' });
}
