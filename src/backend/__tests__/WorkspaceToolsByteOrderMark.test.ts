import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { WorkspaceTools } from '../WorkspaceTools';

// Owner, 2026-11-27 ("fix both in 0.9.111"): read_file shows a file's text without its UTF-8 byte-order mark, so a
// model that rewrote the whole file dropped the mark, and some Windows programs then misread the file. A write that
// replaces a file keeps the mark the file began with; a new file, or a file without one, is written as given.

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const BOM_CHAR = String.fromCharCode(0xfeff);
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function sandbox(files: Record<string, Buffer | string>): Promise<{ tools: WorkspaceTools; root: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-bom-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(root, name), content);
  return { tools: new WorkspaceTools(root, new Set(['read', 'write']), 'test'), root };
}

const marked = (text: string) => Buffer.concat([BOM, Buffer.from(text, 'utf8')]);

describe('a write keeps the UTF-8 byte-order mark of the file it replaces', () => {
  it('write_file of the text read_file showed keeps the mark, and its receipt says so', async () => {
    const { tools, root } = await sandbox({ 'notes.csv': marked('名前,値\r\nA,1\r\n') });
    const read = await tools.run('read_file', { path: 'notes.csv' });
    expect(read.status).toBe('success');
    expect(read.output.startsWith(BOM_CHAR)).toBe(false);
    expect(read.output).toContain('名前,値');

    const written = await tools.run('write_file', { path: 'notes.csv', content: '名前,値\r\nA,1\r\nB,2\r\n' });
    expect(written.status).toBe('success');
    const after = await fs.readFile(path.join(root, 'notes.csv'));
    expect(after.equals(marked('名前,値\r\nA,1\r\nB,2\r\n'))).toBe(true);
    expect(written.output).toContain(`Wrote ${after.length} bytes`);
    expect(written.output).toContain('It kept the UTF-8 byte-order mark the file began with.');
  });

  it('does not add a second mark when the content brings its own', async () => {
    const { tools, root } = await sandbox({ 'a.txt': marked('one\n') });
    await tools.run('read_file', { path: 'a.txt' });
    const written = await tools.run('write_file', { path: 'a.txt', content: `${BOM_CHAR}two\n` });
    expect(written.status).toBe('success');
    expect((await fs.readFile(path.join(root, 'a.txt'))).equals(marked('two\n'))).toBe(true);
    expect(written.output).not.toContain('byte-order mark');
  });

  it('adds no mark to a file that had none, or to a new file', async () => {
    const { tools, root } = await sandbox({ 'plain.txt': 'one\n' });
    await tools.run('read_file', { path: 'plain.txt' });
    const replaced = await tools.run('write_file', { path: 'plain.txt', content: 'two\n' });
    expect(replaced.status).toBe('success');
    expect(await fs.readFile(path.join(root, 'plain.txt'), 'latin1')).toBe('two\n');
    expect(replaced.output).not.toContain('byte-order mark');

    const created = await tools.run('write_file', { path: 'new.txt', content: 'fresh\n' });
    expect(created.status).toBe('success');
    expect(await fs.readFile(path.join(root, 'new.txt'), 'latin1')).toBe('fresh\n');
    expect(created.output).not.toContain('byte-order mark');
  });

  it('records the text written, mark included, as the change', async () => {
    const { tools } = await sandbox({ 'a.txt': marked('one\n') });
    await tools.run('read_file', { path: 'a.txt' });
    await tools.run('write_file', { path: 'a.txt', content: 'two\n' });
    const last = tools.lastResult as { oldContent?: string | null; newContent?: string } | undefined;
    expect(last?.oldContent).toBe(`${BOM_CHAR}one\n`);
    expect(last?.newContent).toBe(`${BOM_CHAR}two\n`);
  });

  it('apply_edit keeps the mark: the edit replaces only the snippet', async () => {
    const { tools, root } = await sandbox({ 'notes.md': marked('# Title\nhello\n') });
    const edited = await tools.run('apply_edit', { path: 'notes.md', old_string: 'hello', new_string: 'goodbye' });
    expect(edited.status).toBe('success');
    expect((await fs.readFile(path.join(root, 'notes.md'))).equals(marked('# Title\ngoodbye\n'))).toBe(true);
  });
});
