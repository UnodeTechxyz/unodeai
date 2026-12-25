import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect } from 'vitest';

export function writeSharedProjectContext(root: string) {
  const nested = path.join(root, 'context-nested');
  const docs = path.join(root, 'docs');
  const memory = path.join(root, '.unode', 'memory');
  for (const folder of [nested, docs, memory]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '## Shared rule\nVerify the result.\n');
  fs.writeFileSync(path.join(docs, 'context-plan.md'), '# Shared plan\nUse the fixture.\n');
  const noteFile = path.join(memory, 'notes.md');
  const notes = Array.from({ length: 32 }, (_, index) =>
    `- [2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z] [dev] [economy] [decision] Shared fixture café ${index}\n`).join('');
  fs.writeFileSync(noteFile, notes);
  return { nested, noteFile, notes };
}

/** Read the project block from the message the provider fixture actually received. */
export function deliveredProjectContext(text: string): string {
  const blocks = [...text.matchAll(/<project_context>\n([\s\S]*?)\n<\/project_context>/g)];
  expect(blocks).toHaveLength(1);
  expect(blocks[0][1]).toContain('</shared_memory>');
  return blocks[0][1];
}
