import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, symlink, chmod } from 'node:fs/promises';
import { join, dirname, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { PDFDocument } from 'pdf-lib';
import PptxGenJS from 'pptxgenjs';
import { Document, Packer, Paragraph } from 'docx';
import { LocalApplicationCatalog } from '../LocalApplicationCatalog';
import { selectOfficeRenderer } from '../OfficeRendererSelection';
import { NativeOfficeRenderer } from '../NativeOfficeRenderer';
import { OfficeRenderPureHost } from '../OfficeRenderPureHost';
import { terminateChildProcessTree } from '../../backend/processTree';
import { posixOfficeExportPlan, runPosixOfficeExport } from '../platform/PosixOfficeExport';
import { pdfPageRasterPlatform } from '../platform/PdfPageRasterPlatform';
import { resolveHostExecutable } from '../../security/HostExecutableResolver';

let root: string; let worker: string; let fake: string; let pdf: Buffer; let docx: Buffer; let pptx: Buffer;
const stages = new Set<string>();
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'unode-posix-office-test-')));
  worker = join(root, 'pure.cjs');
  await build({ entryPoints: ['src/office/OfficeRenderPureWorker.ts'], bundle: true, outfile: worker, platform: 'node', format: 'cjs' });
  const p = await PDFDocument.create(); p.addPage(); pdf = Buffer.from(await p.save());
  docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('M2 document')] }] }));
  const deck = new PptxGenJS(); deck.addSlide().addText('M2 deck', { x: 1, y: 1, w: 4, h: 1 }); pptx = Buffer.from(await deck.write({ outputType: 'nodebuffer' }) as Buffer);
  fake = join(root, 'fake.cjs');
  await writeFile(fake, `const fs = require('fs'); const path = require('path'); const args = process.argv.slice(3);
    const output = path.join(args[args.indexOf('--outdir')+1], 'render-copy.pdf');
    const mode = process.argv[2];
    if (mode === 'env') fs.writeFileSync(path.join(process.cwd(), 'environment.json'), JSON.stringify(Object.keys(process.env).sort()));
    if (mode === 'wait') { require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { shell: false, stdio: 'ignore' }); fs.writeFileSync(path.join(process.cwd(),'ready'), 'ready'); setTimeout(() => process.exit(0), 8500); }
    else if (mode === 'missing') {}
    else if (mode === 'invalid') fs.writeFileSync(output, 'invalid');
    else if (mode === 'changed') { fs.writeFileSync(args.at(-1),'changed'); fs.writeFileSync(output, Buffer.from('${pdf.toString('base64')}', 'base64')); }
    else fs.writeFileSync(output, Buffer.from('${pdf.toString('base64')}', 'base64'));
  `);
});
afterAll(async () => {
  for (const stage of stages) { expect(dirname(stage)).toBe(await realpath(tmpdir())); expect(stage).toContain('unode-native-render-'); await rm(stage, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
  await rm(root, { recursive: true, force: true });
});
async function macCatalog() {
  const applications = join(root, 'User Applications'); const contents = join(applications, 'LibreOffice.app', 'Contents');
  await mkdir(join(contents, 'MacOS'), { recursive: true }); const executable = join(contents, 'MacOS', 'native-entry.bin');
  await writeFile(join(contents, 'Info.plist'), '<?xml version="1.0"?><plist><dict><key>CFBundleExecutable</key><string>native-entry.bin</string></dict></plist>');
  await writeFile(executable, Buffer.from('cffaedfe1234', 'hex')); await chmod(executable, 0o755);
  const resolve = (file: string) => resolveHostExecutable(file, { platform: process.platform, env: {} });
  return { executable, catalog: new LocalApplicationCatalog({ platform: 'darwin', env: {}, posixOffice: { applications: [join(root, 'absent'), applications] }, resolveExecutable: resolve }) };
}
it('uses CFBundleExecutable from user Applications, advertises export only and rejects changed native bytes', async () => {
  const { executable, catalog } = await macCatalog();
  expect((await catalog.detect()).applications.find(a => a.id === 'libreoffice')).toMatchObject({ installed: true, candidate_operations: ['export-docx-pdf', 'export-pptx-pdf'] });
  expect(await catalog.candidate('libreoffice')).toMatchObject({ path: executable });
  expect(await selectOfficeRenderer('docx', { preferred: 'word-powerpoint', automaticWindowsCom: true }, catalog)).toBe('libreoffice');
  await writeFile(executable, '#!/bin/bash\nexit 0'); expect(await catalog.candidate('libreoffice')).toBeUndefined();
  expect(await selectOfficeRenderer('docx', { preferred: 'automatic', automaticWindowsCom: true }, catalog)).toBeUndefined();
});
it('resolves Linux installed program wrappers to native ELF sibling, refuses unrelated shell wrappers and rechecks exclusion', async () => {
  const bin = join(root, 'bin'); const program = join(root, 'libreoffice', 'program'); await mkdir(bin); await mkdir(program, { recursive: true });
  const wrapper = join(program, 'soffice'); const executable = join(program, 'soffice.bin'); const link = join(bin, 'soffice');
  await writeFile(wrapper, '#!/bin/sh\nexit 0'); await writeFile(executable, Buffer.from('7f454c461234', 'hex'));
  await chmod(wrapper, 0o755); await chmod(executable, 0o755);
  // A real file symlink is used on POSIX. On Windows, the fixture resolver injects the same resolved path.
  if (process.platform !== 'win32') await symlink(wrapper, link); else await writeFile(link, '#!/bin/sh\nexit 0');
  let excluded: string[] = [];
  const resolve = (file: string) => {
    if (process.platform === 'win32' && file === link) return wrapper;
    return resolveHostExecutable(file, { platform: process.platform, env: {}, workspaceRoots: excluded });
  };
  const catalog = new LocalApplicationCatalog({ platform: 'linux', env: { PATH: [bin].join(delimiter) }, posixOffice: { linuxPrograms: [] }, resolveExecutable: resolve });
  expect(await catalog.candidate('libreoffice')).toMatchObject({ path: executable });
  excluded = [program]; expect(await catalog.candidate('libreoffice')).toBeUndefined();
  excluded = []; await writeFile(executable, '#!/bin/sh\nexit 0');
  await catalog.detect(true); expect(await catalog.candidate('libreoffice')).toBeUndefined();
});
function fixture(kind: 'docx' | 'pptx', mode = '', platform: 'darwin' | 'linux' = 'darwin', observed = true) {
  const controller = new AbortController(); let child: ReturnType<typeof spawn>; let stage = '';
  const spawnFake = vi.fn((command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
    expect(command).toBe(process.execPath); expect(options).toMatchObject({ shell: false, detached: true });
    expect(args).toContain('--headless'); expect(args).toContain('--convert-to');
    expect(args[0]).toMatch(/^-env:UserInstallation=file:/);
    stage = dirname(options!.cwd as string);
    child = spawn(process.execPath, [fake, mode, ...args], options);
    return child;
  });
  const terminate = vi.fn(async (proc: ReturnType<typeof spawn>) => {
    const outcome = await terminateChildProcessTree(proc);
    // Windows can observe the tree gone before Node delivers the root's exit.
    // Wait for that event before the Windows groupGone stand-in checks the root.
    if (process.platform === 'win32' && outcome.status === 'confirmed-stopped'
      && proc.exitCode === null && proc.signalCode === null) await once(proc, 'exit');
    return observed ? outcome : { status: 'unknown' as const, detail: 'fixture unconfirmed' };
  });
  const catalog = { candidate: async () => ({ id: 'libreoffice' as const, path: process.execPath, sha256: 'a'.repeat(64), bytes: 1 }) };
  const renderer = new NativeOfficeRenderer({ platform, catalog, pure: new OfficeRenderPureHost(worker),
    posixExport: { spawn: spawnFake, terminate, ...(process.platform === 'win32' ? { groupGone: () => child?.exitCode !== null || child?.signalCode !== null } : {}) },
    retainStage: stage => stages.add(stage), pdfPages: async file => (await PDFDocument.load(await readFile(file))).getPageCount() });
  const source = kind === 'docx' ? docx : pptx;
  const onPdf = vi.fn(); const beforeStart = vi.fn(async () => {});
  const job = { source, kind, renderer: 'libreoffice' as const, intent: 'deliver-pdf' as const, signal: controller.signal, current: () => true, beforeStart, onPage: vi.fn(), onPdf };
  return { renderer, job, controller, spawnFake, terminate, stage: () => stage, child: () => child };
}
it.each([['darwin', 'fixture-home'], ['linux', 'fixture-home'], ['darwin', undefined], ['linux', undefined]] as const)('passes only the fixed private child environment on %s (HOME=%s)', async (platform, parentHome) => {
  const stage = join(root, 'env-' + platform + (parentHome === undefined ? '-no-home' : '')); const home = join(stage, 'helper-home'); const temporary = join(stage, 'tmp');
  const plan = posixOfficeExportPlan(process.execPath, stage, 'docx', false);
  await mkdir(home, { recursive: true }); await mkdir(temporary); await mkdir(plan.output);
  const parent = { PATH: 'fixture-path', HOME: parentHome, USER: 'fixture-user', LOGNAME: 'fixture-logname',
    LANG: 'fixture-lang', LC_ALL: 'fixture-locale', LC_CTYPE: platform === 'linux' ? 'fixture-ctype' : undefined, XDG_RUNTIME_DIR: 'fixture-runtime',
    ANTHROPIC_API_KEY: 'fixture', UNODE_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture' };
  const expected = { PATH: parent.PATH, ...(parent.HOME !== undefined ? { HOME: parent.HOME } : {}), USER: parent.USER, LOGNAME: parent.LOGNAME,
    LANG: parent.LANG, LC_ALL: parent.LC_ALL, TMPDIR: temporary, SAL_ENABLE_FILE_LOCKING: '1',
    ...(platform === 'linux' ? { LC_CTYPE: parent.LC_CTYPE, SAL_USE_VCLPLUGIN: 'svp' } : {}) };
  try {
    for (const [key, value] of Object.entries(parent)) vi.stubEnv(key, value);
    const spawnFake = vi.fn((command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      expect(options?.env).toEqual(expected);
      return spawn(command, [fake, 'env', ...args], options);
    });
    expect(await runPosixOfficeExport(plan, home, temporary, platform, new AbortController().signal, 10000,
      { spawn: spawnFake, groupGone: () => true })).toEqual({ status: 'exited', code: 0, native_app: 'ended' });
    expect(spawnFake).toHaveBeenCalledTimes(1);
    const reported: string[] = JSON.parse(await readFile(join(home, 'environment.json'), 'utf8'));
    for (const key of ['ANTHROPIC_API_KEY', 'UNODE_API_KEY', 'OPENAI_API_KEY', 'XDG_RUNTIME_DIR']) expect(reported).not.toContain(key);
    if (platform === 'darwin') { expect(reported).not.toContain('LC_CTYPE'); expect(reported).not.toContain('SAL_USE_VCLPLUGIN'); }
    // libuv supplies Windows OS variables; macOS adds __CF_USER_TEXT_ENCODING to children.
    if (process.platform === 'win32') expect(reported).toEqual(expect.arrayContaining(Object.keys(expected)));
    else expect(reported.filter(key => process.platform !== 'darwin' || key !== '__CF_USER_TEXT_ENCODING')).toEqual(Object.keys(expected).sort());
  } finally { vi.unstubAllEnvs(); }
});
it.each(['docx', 'pptx'] as const)('exports %s through the product staging path without source mutation', async kind => {
  const f = fixture(kind); const path = join(root, 'source.' + kind); await writeFile(path, f.job.source); const before = sha(await readFile(path));
  const result = await f.renderer.render(f.job);
  expect(result).toMatchObject({ state: 'passed', source_sha256: before, pdf: { pages: 1, sha256: sha(pdf) }, native_stop: { native_app: 'ended', output: 'kept', staging: 'removed' } });
  expect(f.job.onPdf).toHaveBeenCalledWith(expect.objectContaining({ data: pdf })); expect(f.job.onPage).not.toHaveBeenCalled();
  expect(f.job.beforeStart).toHaveBeenCalledWith(expect.objectContaining({ posix_export: expect.objectContaining({ command: expect.stringContaining('--convert-to') }) }));
  expect(sha(await readFile(path))).toBe(before);
});
it.each(['missing', 'invalid', 'changed'])('rejects %s output or changed copy without delivery', async mode => {
  const f = fixture('docx', mode, 'linux'); expect((await f.renderer.render(f.job)).state).toBe('failed'); expect(f.job.onPdf).not.toHaveBeenCalled();
});
it('does not run explicit Word, raster or missing LibreOffice on POSIX', async () => {
  const f = fixture('docx');
  expect(await f.renderer.render({ ...f.job, renderer: 'word' })).toMatchObject({ state: 'not-run', error: 'windows-native-renderer-unavailable' });
  expect(await f.renderer.render({ ...f.job, intent: 'render-pages' })).toMatchObject({ state: 'not-run', error: 'platform-unsupported' });
  const missing = new NativeOfficeRenderer({ platform: 'linux', catalog: { candidate: async () => undefined } });
  expect(await missing.render(f.job)).toMatchObject({ state: 'not-run', error: 'renderer-not-detected' });
  expect(f.spawnFake).not.toHaveBeenCalled(); expect(pdfPageRasterPlatform('darwin')).toBeUndefined(); expect(pdfPageRasterPlatform('linux')).toBeUndefined();
});
it('cancellation waits for observed owned process-tree stop and never delivers output', async () => {
  const f = fixture('docx', 'wait'); const pending = f.renderer.render(f.job);
  try { await vi.waitFor(async () => expect(await readFile(join(f.stage(), 'helper-home', 'ready'), 'utf8')).toBe('ready'), { timeout: 10000 }); }
  finally { f.controller.abort(); }
  const result = await pending;
  // In restricted Windows sandboxes the observed stop can fail; the bounded fixture exits by itself.
  if (f.child()?.exitCode === null && f.child()?.signalCode === null) await new Promise<void>(resolve => f.child().once('exit', () => resolve()));
  expect(f.terminate).toHaveBeenCalledTimes(1);
  expect(await f.terminate.mock.results[0].value).toMatchObject({ status: 'confirmed-stopped' });
  expect(result).toMatchObject({ state: 'cancelled', native_stop: { operation: 'stopped', native_app: 'ended', output: 'none' } });
  // Windows can refuse to remove the folder of a process that has just ended. It is then kept, and the result says so.
  if (process.platform === 'win32' && stages.has(f.stage())) {
    expect(result).toMatchObject({ staging_cleanup: 'not-removed', native_stop: { staging: 'kept-until-app-ends' } });
  } else {
    expect(result.native_stop?.staging).toBe('removed');
  }
  expect(f.job.onPdf).not.toHaveBeenCalled();
}, 20000);

it.each(['confirmed-stopped', 'unknown'] as const)('does not treat root exit during a pending %s tree stop as a successful export', async status => {
  const controller = new AbortController();
  const child = Object.assign(new EventEmitter(), { pid: 12345 }) as unknown as ChildProcess;
  let complete!: (outcome: import('../../backend/processTree').ProcessTerminationOutcome) => void;
  const stop = new Promise<import('../../backend/processTree').ProcessTerminationOutcome>(resolve => { complete = resolve; });
  const terminate = vi.fn(() => stop);
  const pending = runPosixOfficeExport(posixOfficeExportPlan(process.execPath, root, 'docx', false), root, root, 'darwin', controller.signal, 30000,
    { spawn: () => child, terminate, groupGone: () => true });
  let finished = false; void pending.then(() => { finished = true; });
  controller.abort(); child.emit('exit', 0); await Promise.resolve(); await Promise.resolve();
  expect(terminate).toHaveBeenCalledWith(child); expect(finished).toBe(false);
  complete(status === 'confirmed-stopped' ? { status } : { status, detail: 'unconfirmed' });
  expect(await pending).toEqual({ status: 'stopped', native_app: status === 'confirmed-stopped' ? 'ended' : 'unknown' });
});
