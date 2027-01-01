import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isPathInsideOrEqual } from './pathContainment';
import type { TeamFileActivity } from './TemporaryFolders';

export interface TaskTemporaryFolder {
  project: string;
  root: string;
  identity: string;
}

export function taskTemporaryRoot(project: string): string {
  return path.join(project, '.unode', 'tmp');
}

function identity(stat: Awaited<ReturnType<typeof fs.lstat>>): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

export function prepareTaskTemporaryFolder(projectPath: string, handle: string, writeRoots: readonly string[],
  previous?: TaskTemporaryFolder): TaskTemporaryFolder | undefined {
  try {
    const project = realpathSync.native(projectPath);
    const parent = taskTemporaryRoot(project);
    if (!writeRoots.some(root => isPathInsideOrEqual(realpathSync.native(root), parent))) return undefined;
    const shortId = createHash('sha256').update(handle).digest('hex').slice(0, 16);
    const root = path.join(parent, shortId);
    for (const directory of [path.dirname(parent), parent, root]) {
      try { mkdirSync(directory); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (directory === root && (!previous || path.relative(previous.root, root)
          || previous.identity !== identity(lstatSync(root)))) return undefined;
      }
      if (!lstatSync(directory).isDirectory() || path.relative(directory, realpathSync.native(directory))) return undefined;
    }
    try { writeFileSync(path.join(root, '.gitignore'), '*\n', { flag: 'wx' }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = lstatSync(root);
    if (!stat.isDirectory() || path.relative(root, realpathSync.native(root))) return undefined;
    return { project, root, identity: identity(stat) };
  } catch { return undefined; }
}

/** Only inside the exact directory held for this task, with no aliases or links in the named path. */
export async function verifyTaskTemporaryTarget(folder: TaskTemporaryFolder, target: string): Promise<boolean> {
  if (path.relative(taskTemporaryRoot(folder.project), path.dirname(folder.root))
    || !isPathInsideOrEqual(folder.root, target)) return false;
  try {
    if (path.relative(folder.project, await fs.realpath(folder.project))) return false;
    const project = await fs.lstat(folder.project);
    if (!project.isDirectory()) return false;
    let cursor = folder.project;
    for (const component of path.relative(folder.project, target).split(path.sep)) {
      cursor = path.join(cursor, component);
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink() || stat.dev !== project.dev) return false;
      if (!path.relative(cursor, folder.root) && (!stat.isDirectory() || identity(stat) !== folder.identity)) return false;
    }
    return !path.relative(target, await fs.realpath(target));
  } catch { return false; }
}

export async function taskTemporaryContents(folder: TaskTemporaryFolder): Promise<boolean> {
  return await verifyTaskTemporaryTarget(folder, folder.root)
    && await fs.readdir(folder.root).then(names => names.some(name => name !== '.gitignore'), () => false);
}

export async function recoverTaskTemporaryFolder(folder: TaskTemporaryFolder, activity: TeamFileActivity) {
  const stat = await fs.lstat(folder.root, { bigint: true }).catch(() => undefined);
  if (!stat?.isDirectory() || !stat.ino || !activity.owns(folder.root, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs)) return undefined;
  const birthtimeMs = Number(stat.birthtimeNs / 1_000_000_000n) * 1000 + Number(stat.birthtimeNs % 1_000_000_000n) / 1e6;
  const recovered = { ...folder, identity: `${Number(stat.dev)}:${Number(stat.ino)}:${birthtimeMs}` };
  if (!await verifyTaskTemporaryTarget(recovered, recovered.root)) return undefined;
  return { recovered, version: `${recovered.identity}:${stat.mtimeNs}:${stat.ctimeNs}` };
}

export async function listTaskTemporaryFolders(projectPath: string,
  listed?: (project: string, roots: readonly string[]) => void): Promise<(TaskTemporaryFolder & { created: number })[]> {
  try {
    const project = await fs.realpath(projectPath);
    const parent = taskTemporaryRoot(project);
    if (path.relative(project, projectPath)) return [];
    for (const directory of [path.dirname(parent), parent]) {
      const stat = await fs.lstat(directory).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!stat) { listed?.(project, []); return []; }
      if (!stat.isDirectory() || path.relative(directory, await fs.realpath(directory))) return [];
    }
    const entries = await fs.readdir(parent, { withFileTypes: true });
    listed?.(project, entries.map(entry => path.join(parent, entry.name)));
    const rows: (TaskTemporaryFolder & { created: number })[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const root = path.join(parent, entry.name);
      const stat = await fs.lstat(root).catch(() => undefined);
      if (!stat?.isDirectory()) continue;
      const folder = { project, root, identity: identity(stat), created: stat.birthtimeMs };
      if (await taskTemporaryContents(folder)) rows.push(folder);
    }
    return rows;
  } catch { return []; }
}

export async function taskTemporarySize(folder: TaskTemporaryFolder, signal: AbortSignal): Promise<number | undefined> {
  let bytes = 0;
  const pending = [folder.root];
  try {
    while (pending.length && !signal.aborted) {
      const target = pending.pop()!;
      if (!await verifyTaskTemporaryTarget(folder, target)) continue;
      const stat = await fs.lstat(target);
      if (stat.isDirectory()) {
        for (const name of await fs.readdir(target)) pending.push(path.join(target, name));
      } else if (stat.isFile()) {
        bytes += stat.size;
      }
    }
    return signal.aborted ? undefined : bytes;
  } catch { return undefined; }
}
