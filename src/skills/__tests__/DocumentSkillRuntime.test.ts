import { expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { SkillRegistry } from '../SkillRegistry';
import { documentSkillRuntime } from '../DocumentSkillRuntime';
import { LocalApplicationCatalog } from '../../office/LocalApplicationCatalog';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolveHostExecutable } from '../../security/HostExecutableResolver';

it('explains the native entry point for an unregistered skill without changing a registered refusal', async () => {
  const registry = SkillRegistry.load(path.resolve('skills'));
  const unknown = await registry.runToolWithRuntime('load_skill', { name: 'native:pdf' }, ['docx']);
  expect(unknown).toMatchObject({ status: 'refused', reason: 'capability' });
  expect(unknown?.output).toContain('UnodeAi-registered skills');
  expect(unknown?.output).toContain('native skill entry point');
  expect(unknown?.output).not.toContain('write_document');
  const denied = await registry.runToolWithRuntime('load_skill', { name: 'docx' }, []);
  expect(denied).toMatchObject({ status: 'refused', reason: 'capability', output: 'Error: skill "docx" is not authorized for this agent.' });
});

it.each([
  ['darwin', 'python3', '/fixture/User Applications/LibreOffice.app/Contents/MacOS/soffice'],
  ['linux', 'python3', '/fixture/libreoffice/program/soffice.bin'],
  ['win32', 'python', path.win32.join('D:', 'Program Files', 'LibreOffice', 'program', 'soffice.exe')],
] as const)('the product load_skill path supplies %s document helper argument data', async (platform, python, executable) => {
  const registry = SkillRegistry.load(path.resolve('skills'));
  const candidate = vi.fn(async () => ({ id: 'libreoffice' as const, path: executable, bytes: 4, sha256: 'a'.repeat(64) }));
  const raster = platform === 'win32' ? path.win32.join('D:', 'PDF Tools', 'pdftoppm.exe') : '/fixture/bin/pdftoppm';
  const resolve = vi.fn(() => raster);
  registry.bindDocumentRuntime(() => documentSkillRuntime(platform, { candidate }, resolve));
  for (const name of ['docx', 'pptx']) {
    const result = await registry.runToolWithRuntime('load_skill', { name }, [name]);
    expect(result?.status).toBe('success');
    const metadata = JSON.parse(result!.output.split('\n')[0]);
    expect(metadata).toMatchObject({
      document_runtime: { python, python_requirement: 'Python 3.10 or newer', libreoffice: executable, pdftoppm: raster },
      identity: { status: 'matches-bundled-record' },
    });
    const nextStep = metadata.document_runtime.next_step;
    expect(nextStep).toContain('Python 3.10 or newer');
    expect(nextStep).toContain('existing dependency installation tiers');
    expect(nextStep).toContain('Prefer export_pdf when offered; it needs no Python');
    if (platform === 'darwin') {
      expect(nextStep).toContain('built-in python3 from the Command Line Tools is 3.9 and cannot run these helpers');
      expect(nextStep).toContain('python.org or Homebrew');
    } else {
      expect(nextStep).not.toContain('Command Line Tools');
    }
    expect(result!.output).toContain('ordinary command authority');
    expect(result!.output).toContain('Python 3.10 or newer');
    const runtime = await registry.runToolWithRuntime('read_skill_file', { name, relpath: 'RUNTIME.md' }, [name]);
    expect(runtime!.output).toContain(`${python} scripts/office/soffice.py --soffice`);
    expect(runtime!.output).toContain('Python 3.10 or newer');
    expect(runtime!.output).toContain('built-in python3 from the Command Line Tools is 3.9');
    expect(runtime!.output).toContain('export_pdf, which needs no Python');
  }
  expect(candidate.mock.calls).toEqual([['libreoffice'], ['libreoffice']]);
  expect(resolve.mock.calls).toEqual([['pdftoppm'], ['pdftoppm']]);
});

it('missing applications are facts, not a new refusal or a fallback command', async () => {
  const registry = SkillRegistry.load(path.resolve('skills'));
  const candidate = vi.fn(async () => undefined);
  registry.bindDocumentRuntime(() => documentSkillRuntime('darwin', { candidate }, () => { throw Error('missing'); }));
  expect((await registry.runToolWithRuntime('load_skill', { name: 'docx' }, []))?.status).toBe('refused');
  expect(candidate).not.toHaveBeenCalled();
  const result = await registry.runToolWithRuntime('load_skill', { name: 'docx' }, ['docx']);
  expect(result?.status).toBe('success');
  expect(JSON.parse(result!.output.split('\n')[0]).document_runtime)
    .toMatchObject({ python: 'python3', python_requirement: 'Python 3.10 or newer', libreoffice: null, pdftoppm: null });
  expect(result!.output).toContain('File > Export as PDF');
});

it.each(['darwin', 'linux'] as const)('passes the M2 catalog native %s executable through the actual skill tool', async platform => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'unode-m11-catalog-')));
  try {
    const applications = path.join(root, 'User Applications');
    const contents = path.join(applications, 'LibreOffice.app', 'Contents');
    const programs = path.join(root, 'libreoffice', 'program');
    const executable = platform === 'darwin' ? path.join(contents, 'MacOS', 'native-entry.bin') : path.join(programs, 'soffice.bin');
    await mkdir(path.dirname(executable), { recursive: true });
    if (platform === 'darwin') await writeFile(path.join(contents, 'Info.plist'),
      '<plist><dict><key>CFBundleExecutable</key><string>native-entry.bin</string></dict></plist>');
    await writeFile(executable, Buffer.from(platform === 'darwin' ? 'cffaedfe1234' : '7f454c461234', 'hex'));
    await chmod(executable, 0o755);
    const catalog = new LocalApplicationCatalog({ platform, env: {}, posixOffice: { applications: [applications], linuxPrograms: [programs] },
      resolveExecutable: file => resolveHostExecutable(file, { platform: process.platform, env: {} }) });
    const registry = SkillRegistry.load(path.resolve('skills'));
    registry.bindDocumentRuntime(() => documentSkillRuntime(platform, catalog));
    const load = () => registry.runToolWithRuntime('load_skill', { name: 'docx' }, ['docx']);
    const result = await load();
    expect(JSON.parse(result!.output.split('\n')[0]).document_runtime.libreoffice).toBe(executable);
    await writeFile(executable, 'changed native bytes');
    const changed = await load();
    expect(JSON.parse(changed!.output.split('\n')[0]).document_runtime.libreoffice).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});
