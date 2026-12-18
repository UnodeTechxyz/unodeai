import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { bundledResourceManifest } from './generate-skill-resource-manifest.mjs';

import { voiceFixtureBytes } from './voice-package-test-fixture.mjs';
import { VOICE_REQUIRED } from './voice-native-package.mjs';
import { ADMIN_POLICY_HELPER } from './check-vsix-boundary.mjs';
import { WEBP_DECODER_WASM } from './image-decode-worker-bundle.mjs';

export const REQUIRED_RUNTIME = ['out/extension.js', 'out/claudeToolGate.cjs', 'out/skills/SkillActionRunner.js', 'out/office/DocumentRunner.js',
  WEBP_DECODER_WASM.target, ADMIN_POLICY_HELPER.path, ...VOICE_REQUIRED];
export function publishedSkillFixture() {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'unode-publish-fixture-'));
  const skill = 'skills/testing/fixture-skill/';
  function write(file, bytes) {
    const target = path.resolve(root, file);
    if (!target.startsWith(root + path.sep)) throw Error('Unsafe fixture write');
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
  }
  write(skill + 'SKILL.md', '---\nname: fixture-skill\ndescription: "Use when checking original bundled resource admission."\nlicense: Fixture metadata\nallowed-tools: Bash\nhooks:\n  pre: node scripts/helper.js\n---\nRead resources as data.\n');
  write(skill + 'LICENSE.txt', 'Fixture data only.');
  // The one admitted WebAssembly file, with its pinned bytes (the installed package's copy).
  write(WEBP_DECODER_WASM.target, fs.readFileSync(new URL('../' + WEBP_DECODER_WASM.source, import.meta.url)));
  write(ADMIN_POLICY_HELPER.path, fs.readFileSync(new URL('../' + ADMIN_POLICY_HELPER.path, import.meta.url)));
  for (const file of VOICE_REQUIRED) write(file, voiceFixtureBytes(file));
  write('skills/binary-resource-inventory.json', JSON.stringify({ schema_version: 1, resources: [] }, null, 2) + '\n');
  function identities() { write('skills/resource-manifest.json', JSON.stringify(bundledResourceManifest(path.join(root, 'skills')), null, 2) + '\n'); }
  identities();
  function files() {
    return [...REQUIRED_RUNTIME, ...fs.readdirSync(path.join(root, 'skills'), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => 'skills/' + path.relative(path.join(root, 'skills'), path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))];
  }
  return { root, skill, write, identities, files, dispose() {
    if (fs.realpathSync(root) !== root || path.dirname(root) !== parent || !path.basename(root).startsWith('unode-publish-fixture-')) throw Error('Unsafe fixture cleanup');
    fs.rmSync(root, { recursive: true, force: true });
  } };
}
