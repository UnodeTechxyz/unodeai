#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_MUTATIONS as mainMutations } from './mutation-check.mjs';
import { ALL_MUTATIONS as v0973Mutations } from './mutation-check-v0973.mjs';
import { replaceExactlyOnce } from './mutation-runtime.mjs';

function assertMutationAnchors(mutations, readSource) {
  const sources = new Map();
  const problems = [];
  for (const mutation of mutations) {
    if (!sources.has(mutation.file)) {
      try {
        sources.set(mutation.file, readSource(mutation.file));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        sources.set(mutation.file, undefined);
      }
    }
    const source = sources.get(mutation.file);
    if (source === undefined) {
      problems.push(`${mutation.id} ${mutation.file} (0 matches; source file missing)`);
      continue;
    }
    const result = replaceExactlyOnce(source, mutation);
    if (result.kind === 'invalid') {
      problems.push(`${mutation.id} ${mutation.file} (${result.matchCount} matches)`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`check:mutation-anchors failed; expected exactly one match per anchor:\n- ${problems.join('\n- ')}`);
  }
}

export function checkMutationAnchors(root, { selfTestOnly = false } = {}) {
  const started = performance.now();
  const fixture = { id: 'fixture', file: 'fixture.ts', from: 'before\nanchor', to: 'replacement' };
  assert.throws(() => assertMutationAnchors([fixture], () => 'before\r\nstale'), /fixture fixture\.ts \(0 matches\)/);
  assert.throws(() => assertMutationAnchors([fixture], () => 'before\r\nanchor\r\nbefore\r\nanchor'), /fixture fixture\.ts \(2 matches\)/);
  assert.doesNotThrow(() => assertMutationAnchors([fixture], () => 'before\r\nanchor'));
  if (selfTestOnly) {
    console.log('check:mutation-anchors self-test passed (zero and two matches rejected).');
    return;
  }
  const mutations = [...mainMutations, ...v0973Mutations];
  assertMutationAnchors(mutations, (file) => readFileSync(join(root, file), 'utf8'));
  console.log(`check:mutation-anchors passed (${mutations.length} anchors in ${((performance.now() - started) / 1000).toFixed(2)}s; zero and two matches rejected by self-test).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkMutationAnchors(process.cwd(), { selfTestOnly: process.argv.includes('--self-test') });
}
