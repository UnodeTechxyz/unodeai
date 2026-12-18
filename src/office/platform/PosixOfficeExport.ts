import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile, realpath, stat, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SaxesParser } from 'saxes';
import { terminateChildProcessTree, treeSeenStopped, type ProcessTerminationOutcome } from '../../backend/processTree';
import { commandShellIdentity, type CommandShellIdentity } from '../../backend/CommandShell';
import { isPathStrictlyInside } from '../../backend/pathContainment';
import { libreOfficeRecalcCommandText } from './LibreOfficeRecalc';

export const posixOfficeExportPlatform = (platform: NodeJS.Platform) => platform === 'darwin' || platform === 'linux';

function bundleExecutable(xml: string): string | undefined {
  const parser = new SaxesParser(); const stack: string[] = []; let text = ''; let key = ''; const values: string[] = [];
  parser.on('opentag', tag => { stack.push(tag.name); text = ''; });
  parser.on('text', value => { text += value; });
  parser.on('closetag', () => {
    if (stack.length === 3 && stack[0] === 'plist' && stack[1] === 'dict') {
      if (stack[2] === 'key') key = text;
      else { if (key === 'CFBundleExecutable' && stack[2] === 'string') values.push(text); key = ''; }
    }
    stack.pop(); text = '';
  });
  parser.write(xml).close();
  return values.length === 1 && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(values[0]) ? values[0] : undefined;
}
/** Native executable format, not a shebang, textual shell shim or guessed executable suffix. */
export async function nativeLibreOfficeEntry(file: string, platform: NodeJS.Platform): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const magic = Buffer.alloc(4); if ((await handle.read(magic, 0, 4, 0)).bytesRead !== 4) return false;
    const tag = magic.toString('hex');
    return platform === 'linux' ? tag === '7f454c46' : platform === 'darwin'
      && ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(tag);
  } finally { await handle.close(); }
}
export interface PosixOfficeDiscoveryPorts {
  applications?: readonly string[];
  linuxPrograms?: readonly string[];
}
/** Resolve every candidate through the shared host resolver, including the final native binary. */
export async function posixLibreOfficeCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv,
  resolve: (command: string) => string, ports: PosixOfficeDiscoveryPorts = {}): Promise<string[]> {
  const results: string[] = [];
  const add = async (file: string, bundleDirectory?: string) => {
    const resolved = resolve(file);
    if (bundleDirectory && !isPathStrictlyInside(await realpath(bundleDirectory), resolved)) throw Error('outside-bundle');
    if (platform === 'linux' && !['soffice', 'soffice.bin'].includes(path.basename(resolved))) throw Error('not-libreoffice-entry');
    if (await nativeLibreOfficeEntry(resolved, platform)) results.push(resolved);
    return resolved;
  };
  if (platform === 'darwin') {
    for (const directory of ports.applications ?? ['/Applications', path.join(homedir(), 'Applications')]) {
      try {
        const contents = path.join(directory, 'LibreOffice.app', 'Contents');
        const plist = path.join(contents, 'Info.plist');
        if ((await stat(plist)).size > 1024 * 1024) continue;
        const name = bundleExecutable(await readFile(plist, 'utf8'));
        if (name) await add(path.join(contents, 'MacOS', name), path.join(contents, 'MacOS'));
      } catch { /* No verified executable in this bundle. */ }
    }
  } else if (platform === 'linux') {
    const programs = ports.linuxPrograms ?? ['/usr/lib/libreoffice/program', '/usr/lib64/libreoffice/program', '/usr/local/lib/libreoffice/program', '/opt/libreoffice/program'];
    const paths = (env.PATH ?? '').split(path.delimiter).filter(entry => path.isAbsolute(entry));
    for (const file of [...paths.map(dir => path.join(dir, 'soffice')), ...programs.map(dir => path.join(dir, 'soffice.bin'))]) {
      try {
        const resolved = await add(file);
        // Ubuntu's symlink resolves to program/soffice (script). Never execute it or parse its commands.
        // Its installed sibling soffice.bin is the actual ELF engine, with $ORIGIN library lookup.
        if (path.basename(resolved) === 'soffice' && path.basename(path.dirname(resolved)) === 'program'
          && !await nativeLibreOfficeEntry(resolved, platform)) await add(path.join(path.dirname(resolved), 'soffice.bin'));
      } catch { /* Continue looking for a native entry. */ }
    }
  }
  return [...new Set(results)];
}

export interface PosixOfficeExportPlan {
  executable: string; args: string[]; command: string; shell: CommandShellIdentity; digest: string; profile: string; output: string;
}
export function posixOfficeExportPlan(executable: string, stage: string, kind: 'docx' | 'pptx', charts: boolean): PosixOfficeExportPlan {
  const profile = path.join(stage, 'libreoffice-profile'); const output = path.join(stage, 'pages');
  const args = [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--invisible', '--nodefault', '--nologo', '--norestore', '--nofirststartwizard',
    kind === 'docx' ? '--infilter=Office Open XML Text' : '--infilter=Impress MS PowerPoint 2007 XML',
    '--convert-to', kind === 'docx' ? 'pdf:writer_pdf_Export' : 'pdf:impress_pdf_Export', '--outdir', output, path.join(stage, 'render-copy.' + kind)];
  const command = libreOfficeRecalcCommandText(executable, args, 'linux');
  return { executable, args, command, shell: commandShellIdentity('sh', 'direct-fallback', { fingerprint: [executable] }), digest: createHash('sha256').update(JSON.stringify([command, profileXml(charts)])).digest('hex'), profile, output };
}
function profileXml(charts: boolean): string {
  return '<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry">'
    + '<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>'
    + '<prop oor:name="DisableActiveContent" oor:op="fuse"><value>' + !charts + '</value></prop><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>'
    + '<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>'
    + '<item oor:path="/org.openoffice.Office.Common/Filter/PDF/Export"><prop oor:name="ExportHiddenSlides" oor:op="fuse"><value>true</value></prop></item></oor:items>';
}
export async function preparePosixOfficeProfile(plan: PosixOfficeExportPlan, charts: boolean): Promise<void> {
  await mkdir(plan.profile); await mkdir(path.join(plan.profile, 'user'));
  await writeFile(path.join(plan.profile, 'user', 'registrymodifications.xcu'), profileXml(charts), { flag: 'wx', mode: 0o600 });
}
export interface PosixOfficeExportPorts {
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  terminate?: (child: ChildProcess) => Promise<ProcessTerminationOutcome>;
  groupGone?: (pid: number) => boolean;
}
function groupGone(pid: number): boolean {
  try { process.kill(-pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}
export interface PosixOfficeExportRun {
  status: 'exited' | 'stopped' | 'timeout' | 'spawn-failed'; code?: number | null;
  native_app: 'ended' | 'unknown' | 'not-started';
}
/** Direct native entry, private cwd/profile and no shell. A root exit during cancellation is not a tree-stop receipt. */
export function runPosixOfficeExport(plan: PosixOfficeExportPlan, cwd: string, temporary: string, platform: NodeJS.Platform,
  signal: AbortSignal, timeoutMs: number, ports: PosixOfficeExportPorts = {}): Promise<PosixOfficeExportRun> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve({ status: 'stopped', native_app: 'not-started' }); return; }
    let proc: ChildProcess;
    // The Linux ELF entry uses its installed program-relative libraries/bootstrap files; set the
    // wrapper's file-locking flag and explicitly select the headless VCL plugin, without evaluating the wrapper.
    // Preserve HOME when present so Fontconfig uses the normal user cache, not the stage.
    // No need for XDG_RUNTIME_DIR has been established, so do not forward it.
    const env: NodeJS.ProcessEnv = { TMPDIR: temporary, SAL_ENABLE_FILE_LOCKING: '1', ...(platform === 'linux' ? { SAL_USE_VCLPLUGIN: 'svp' } : {}) };
    for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    try { proc = (ports.spawn ?? spawn)(plan.executable, plan.args, { cwd, env, shell: false, detached: true, stdio: 'ignore' }); }
    catch { resolve({ status: 'spawn-failed', native_app: 'not-started' }); return; }
    let settled = false; let stopping = false;
    const gone = () => proc.pid !== undefined && (ports.groupGone ?? groupGone)(proc.pid);
    const finish = (result: PosixOfficeExportRun) => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort); resolve(result); };
    const stop = (status: 'stopped' | 'timeout') => {
      if (settled || stopping) return; stopping = true;
      void Promise.resolve().then(() => (ports.terminate ?? terminateChildProcessTree)(proc)).then(outcome =>
        finish({ status, native_app: treeSeenStopped(outcome) && gone() ? 'ended' : 'unknown' }),
        () => finish({ status, native_app: 'unknown' }));
    };
    const abort = () => stop('stopped');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    proc.once('error', () => { if (!stopping) finish({ status: 'spawn-failed', native_app: proc.pid === undefined ? 'not-started' : 'unknown' }); });
    proc.once('exit', code => { if (!stopping) finish({ status: 'exited', code, native_app: gone() ? 'ended' : 'unknown' }); });
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
}
