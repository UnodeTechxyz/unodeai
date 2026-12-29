import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { formatProjectKnowledgeIndex, indexSummary, ProjectKnowledge } from '../ProjectKnowledge';

describe('ProjectKnowledge (P1)', () => {
  it('indexes structured docs without injecting their full bodies, and points to read_file on demand', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-project-knowledge-'));
    try {
      await fs.mkdir(path.join(root, 'docs', 'guide'), { recursive: true });
      await fs.writeFile(path.join(root, 'docs', 'guide', 'workflow.md'), '# Workflow\n\nUse the release checklist before publishing.\n' + 'x'.repeat(2_000), 'utf8');
      await fs.writeFile(path.join(root, 'docs', 'ignore.txt'), 'not indexed', 'utf8');
      const knowledge = new ProjectKnowledge(root);

      await knowledge.load();

      expect(knowledge.snapshot()).toHaveLength(1);
      expect(knowledge.snapshot()[0]).toMatchObject({ relativePath: 'docs/guide/workflow.md' });
      const prompt = knowledge.promptBlock();
      expect(prompt).toContain('Structured docs are indexed, not loaded whole');
      expect(prompt).toContain('`read_file`');
      expect(prompt).toContain('docs/guide/workflow.md');
      expect(prompt).not.toContain('x'.repeat(2_000));
      expect(prompt).toContain('do not change the fixed precedence');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses deterministic headings and excerpts rather than a semantic model summary', () => {
    expect(indexSummary('# First\n\nRead this source first.\n## Second')).toBe('Headings: First / Second. Excerpt: Read this source first.');
    expect(formatProjectKnowledgeIndex([{ relativePath: 'docs/a.md', bytes: 10, summary: 'Headings: A' }]))
      .toContain('`docs/a.md` (10 bytes) — Headings: A');
  });

  it('publishes each finished pass while documents keep changing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-project-knowledge-'));
    try {
      const document = path.join(root, 'docs', 'guide.md');
      await fs.mkdir(path.dirname(document));
      await fs.writeFile(document, '# Before');
      const knowledge = new ProjectKnowledge(root);
      await knowledge.load();
      await fs.writeFile(document, '# After');
      const loader = knowledge as unknown as { collect: (...args: unknown[]) => Promise<void> };
      const collect = loader.collect.bind(knowledge);
      const visible: boolean[] = [];
      const spy = vi.spyOn(loader, 'collect').mockImplementation(async (...args) => {
        visible.push(knowledge.promptBlock().includes('Headings: After'));
        await collect(...args);
        if (visible.length < 4) void knowledge.load(true);
      });
      try {
        await knowledge.load(true);
      } finally {
        spy.mockRestore();
      }
      expect(visible).toEqual([false, true, true, true]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the previous snapshot while concurrent callers share a capped index load', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-project-knowledge-'));
    try {
      const docs = path.join(root, 'docs');
      await fs.mkdir(docs);
      await Promise.all(Array.from({ length: 82 }, (_, index) =>
        fs.writeFile(path.join(docs, `file-${String(index).padStart(2, '0')}.md`), '# Original')));
      const knowledge = new ProjectKnowledge(root);
      await knowledge.load();
      const before = knowledge.snapshot();
      const prompt = knowledge.promptBlock();
      const fullPrompt = knowledge.fullPromptBlock();
      expect(before).toHaveLength(80);
      await fs.writeFile(path.join(docs, 'file-00.md'), '# Updated');
      const loads = Array.from({ length: 20 }, () => knowledge.load());
      try {
        expect(knowledge.snapshot()).toEqual(before);
        expect(knowledge.promptBlock()).toBe(prompt);
        expect(knowledge.fullPromptBlock()).toBe(fullPrompt);
      } finally {
        await Promise.all(loads);
      }
      expect(knowledge.snapshot().map((entry) => entry.relativePath)).toEqual(before.map((entry) => entry.relativePath));
      expect(knowledge.promptBlock()).toContain('Headings: Updated');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
