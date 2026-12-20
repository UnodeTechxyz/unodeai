import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as workspacePath from '../../backend/workspacePath';
import { readProjectOverview } from '../projectOverview';

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof fs>();
  return { ...actual, opendir: vi.fn(actual.opendir) };
});

let fixture: string;
beforeEach(async () => { fixture = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'unode-a3-'))); });
afterEach(async () => { await fs.rm(fixture, { recursive: true, force: true }); });

it.each([
  ['badges and a logo', '[![CI](ci.svg)](ci.yml) ![License][license]\n![Logo](logo.png)\n# Acorn\n\n**Acorn** helps teams [plan work](docs/plan.md).', 'Acorn helps teams plan work.'],
  ['YAML, comments and HTML', '---\ntitle: 开发工具\n---\n<!-- 发布模板 -->\n<div align="center">\n\n  下载与徽章\n\n</div>\n<img\n  src="logo.png"\n  alt="开发工具">\n\n这是一个 **本地开发工具**，可[整理项目](docs/guide.md)。', '这是一个 本地开发工具，可整理项目。'],
  ['Setext heading and link list', 'Data Bench\n==========\n- [Docs](docs.md)\n- [API][api]\n[api]: api.md\n\nA _small_ toolkit for exploring data.', 'A small toolkit for exploring data.'],
  ['table and horizontal rule', '# 入门\n\n功能 | 状态\n--- | ---\n导出 | 支持\n\n* * *\n> 让团队**快速**整理文档。\n> 支持[离线使用](offline.md)。', '让团队快速整理文档。 支持离线使用。'],
  ['fenced and indented code', '```sh\nnpm install\n\nRun the shell.\n```\n\n    echo "not prose"\n\nThis utility reads `config.json` locally.', 'This utility reads config.json locally.'],
  ['horizontal rules, standalone navigation and an inline comment', '---\n\n[主页](home.md) · [文档](docs.md)\n\n<!-- 摘要 -->这是_轻量_的报表工具。\n\n---\n\n后续内容。', '这是轻量的报表工具。'],
  ['no prose', '# Project\n\n[![CI][badge]][build]\n\n[badge]: badge.svg\n[build]: build.md', 'A manifest fallback.'],
])('extracts README prose after %s', async (_name, readme, expected) => {
  await fs.writeFile(join(fixture, 'README.md'), readme);
  await fs.writeFile(join(fixture, 'package.json'), JSON.stringify({ description: 'A manifest fallback.' }));
  expect(await readProjectOverview(fixture)).toMatchObject({ description: {
    source: expected === 'A manifest fallback.' ? 'package.json' : 'README.md', text: expected,
  } });
});

it('reads the first 32 KiB of a long README through the last complete UTF-8 line', async () => {
  const intro = '# 项目\r\n\r\n用来汇总销售数据。\r\n';
  const incomplete = 'x'.repeat(32 * 1024 - Buffer.byteLength(intro) - 1) + '销售';
  await fs.writeFile(join(fixture, 'README.md'), intro + incomplete + '\r\nThe rest.');
  expect(await readProjectOverview(fixture)).toMatchObject({ description: { source: 'README.md', text: '用来汇总销售数据。' } });
});

it('reads a 96 KiB package manifest and caps total reads at 160 KiB', async () => {
  const sized = (text: string, size: number) => text.padEnd(size, ' ');
  const manifest = JSON.stringify({ description: 'A large extension', scripts: { dev: 'vite' } });
  await fs.writeFile(join(fixture, 'README.md'), '# Heading\n' + ' '.repeat(32 * 1024));
  await fs.writeFile(join(fixture, 'package.json'), sized(manifest, 96 * 1024));
  await fs.writeFile(join(fixture, 'pyproject.toml'), sized('[project]\ndescription = "Python"\n', 32 * 1024));
  await fs.writeFile(join(fixture, 'Cargo.toml'), '[package]\ndescription = "Rust"\n');
  const reader = vi.spyOn(workspacePath, 'readRegularFileInsideRoot');
  try {
    expect(await readProjectOverview(fixture)).toMatchObject({
      description: { source: 'package.json', text: 'A large extension' }, commands: [{ name: 'dev', text: 'vite' }],
    });
    expect(reader.mock.calls.map(([, name, limit]) => [name, limit])).toEqual([
      ['README.md', 32 * 1024], ['package.json', 96 * 1024], ['pyproject.toml', 32 * 1024],
    ]);
    await fs.appendFile(join(fixture, 'package.json'), ' ');
    expect(await readProjectOverview(fixture)).toMatchObject({ description: { text: 'Python' }, commands: [] });
  } finally {
    reader.mockRestore();
  }
});

it.each(['root', 'ancestor'])('uses the real folder when the workspace %s is a link', async (which) => {
  const actual = join(fixture, 'real');
  const folder = which === 'root' ? actual : join(actual, 'project');
  const alias = join(fixture, 'alias');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, 'README.md'), 'A linked workspace.');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(actual, alias, kind);
  await fs.symlink(fixture, join(folder, 'child-link'), kind);
  expect(await readProjectOverview(which === 'root' ? alias : join(alias, 'project'))).toMatchObject({
    description: { text: 'A linked workspace.' }, folders: [],
  });
});

it.each([
  [undefined, 'npm start', 'npm run dev'],
  ['package-lock.json', 'npm start', 'npm run dev'],
  ['pnpm-lock.yaml', 'pnpm start', 'pnpm run dev'],
  ['yarn.lock', 'yarn start', 'yarn run dev'],
  ['bun.lock', 'bun run start', 'bun run dev'],
  ['bun.lockb', 'bun run start', 'bun run dev'],
])('suggests invocation commands with lock file %s', async (lock, start, dev) => {
  await fs.writeFile(join(fixture, 'package.json'), JSON.stringify({ scripts: { start: 'node server.js', dev: 'vite' } }));
  if (lock) await fs.writeFile(join(fixture, lock), '');
  expect(await readProjectOverview(fixture)).toMatchObject({ commands: [
    { invocation: start, text: 'node server.js' }, { invocation: dev, text: 'vite' },
  ] });
});

it('Overview reads only bounded root facts', async () => {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'unode-overview-')));
  const write = (root: string, name: string, contents: string | Buffer = '') => fs.writeFile(join(root, name), contents);
  const reader = vi.spyOn(workspacePath, 'readRegularFileInsideRoot');
  const openDir = vi.mocked(fs.opendir);
  const root = join(base, 'project');
  try {
    await fs.mkdir(root);
    expect(await readProjectOverview(root)).toEqual({ kind: 'empty' });
    openDir.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    expect(await readProjectOverview(root)).toEqual({ kind: 'unreadable' });
    expect(await readProjectOverview(join(base, 'missing'))).toEqual({ kind: 'unreadable' });

    await Promise.all(['letter.DOCX', 'table.ods', 'talk.ppt', 'letter.odt'].map(name => write(root, name)));
    expect(await readProjectOverview(root)).toMatchObject({ kind: 'facts', office: [2, 1, 1], folders: [], commands: [] });
    expect(reader).not.toHaveBeenCalled();

    const folders = ['src', 'docs', 'test', 'examples', 'media', 'tools', 'extra', '.hidden'];
    await Promise.all(folders.map(name => fs.mkdir(join(root, name))));
    await write(join(root, 'src'), 'nested.xlsx');
    await write(base, 'outside.docx', 'Outside');
    // Windows junctions exercise the same exclusion without needing the OS privilege for file symlinks.
    const windows = process.platform === 'win32';
    await fs.symlink(windows ? base : join(base, 'outside.docx'), join(root, 'linked.docx'), windows ? 'junction' : 'file');
    await fs.symlink(base, join(root, 'linked-folder'), 'junction');
    await fs.symlink(join(root, 'src'), join(root, 'inside-folder'), 'junction');
    await write(root, 'README.md', '# Project\r\n\r\n' + '🚀'.repeat(241));
    await write(root, 'README.txt', 'Lower priority');
    await write(root, 'package.json', JSON.stringify({
      description: 'Fallback', scripts: { start: 'a'.repeat(161), dev: '<script>literal</script>', test: 'ignored' },
    }));
    await write(root, 'pyproject.toml', '[project]\ndescription = "Python description"');
    await write(root, 'Cargo.toml', '[package]\ndescription = "Rust description"');
    await write(root, 'go.mod', 'module example.test/project');
    await write(root, 'other.json', 'Never read');
    const result = await readProjectOverview(root);
    expect(result).toMatchObject({
      kind: 'facts', partial: false, office: [2, 1, 1],
      description: { source: 'README.md', text: '🚀'.repeat(239) + '…' },
      commands: [
        { source: 'package.json', name: 'start', text: 'a'.repeat(159) + '…' },
        { source: 'package.json', name: 'dev', text: '<script>literal</script>' },
      ],
    });
    expect(result.kind === 'facts' && result.folders).toHaveLength(6);
    expect(result.kind === 'facts' && result.folders.every(name => folders.includes(name) && !name.startsWith('.'))).toBe(true);
    expect(reader.mock.calls.map(([, name]) => name)).toEqual(['README.md', 'package.json', 'pyproject.toml', 'Cargo.toml']);

    await write(root, 'README.md', Buffer.from([0xff, 0x00]));
    expect(await readProjectOverview(root)).toMatchObject({ description: { source: 'README.txt', text: 'Lower priority' } });
    await fs.unlink(join(root, 'README.txt'));
    await write(root, 'package.json', '{"description": "malformed"');
    expect(await readProjectOverview(root)).toMatchObject({
      description: { source: 'pyproject.toml', text: 'Python description' }, commands: [],
    });
    await write(root, 'README.md', 'x'.repeat(32_769));
    await write(root, 'pyproject.toml', '[unrelated]\ndescription = "Ignore"');
    expect(await readProjectOverview(root)).toMatchObject({ description: { source: 'Cargo.toml', text: 'Rust description' } });
    await fs.unlink(join(root, 'README.md'));
    await write(root, 'README.txt', 'Lower priority');
    expect(await readProjectOverview(root)).toMatchObject({ description: { source: 'README.txt', text: 'Lower priority' } });
    await fs.symlink(join(root, windows ? 'src' : 'README.txt'), join(root, 'README.md'), windows ? 'junction' : 'file');
    reader.mockClear();
    expect(await readProjectOverview(root)).toMatchObject({ description: { source: 'README.txt', text: 'Lower priority' } });
    expect(reader.mock.calls.map(([, name]) => name)).not.toContain('README.md');

    const many = join(base, 'many');
    await fs.mkdir(many);
    await Promise.all(Array.from({ length: 161 }, (_, index) => write(many, index + '.xlsx')));
    const dir = await fs.opendir(many);
    const read = vi.spyOn(dir, 'read');
    const close = vi.spyOn(dir, 'close');
    openDir.mockResolvedValueOnce(dir);
    expect(await readProjectOverview(many)).toMatchObject({ kind: 'facts', office: [0, 160, 0], partial: true });
    expect(read).toHaveBeenCalledTimes(160);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    reader.mockRestore();
    openDir.mockReset();
    await fs.rm(base, { recursive: true, force: true });
  }
}, 30_000);
