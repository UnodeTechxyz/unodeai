import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { samePath } from './folderAccess';
import { isPathInsideOrEqual, isPathStrictlyInside } from './pathContainment';
import type { TargetState } from './fileWritePolicy';

const MAX_ENTRIES = 500;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_CANDIDATES = 8;
const MAX_REFERENCE_TEXT = 128 * 1024;

export type FolderTrash = (target: string) => Promise<void>;

export class TeamFileActivity {
  private turns: { member: string; start: bigint; end?: bigint }[] = [];
  private readonly editorPaths = new Set<string>();
  private now() { return BigInt(Date.now()) * 1_000_000n; }
  begin(member: string): void {
    this.finish(member);
    this.turns.push({ member, start: this.now() + 1_000_000n });
  }
  finish(member: string): void {
    const turn = this.turns.find(turn => turn.member === member && turn.end === undefined);
    if (turn) turn.end = this.now();
  }
  clear(member?: string): void {
    this.turns = member === undefined ? [] : this.turns.filter(turn => turn.member !== member);
    if (member === undefined) this.editorPaths.clear();
  }
  edited(target: string): void { this.editorPaths.add(target); }
  owns(target: string, birth: bigint, mtime: bigint, ctime: bigint): boolean {
    const now = this.now();
    return ![...this.editorPaths].some(edited => isPathInsideOrEqual(edited, target))
      && [birth, mtime, ctime].every(time => time > 0n && this.turns.some(({ start, end }) =>
        time >= start && time < (end ?? now)));
  }
}

export class WorkspaceFileActivity {
  private readonly active = new Set<{ overlapped: boolean }>();

  begin() {
    const window = { overlapped: this.active.size !== 0 };
    for (const other of this.active) other.overlapped = true;
    this.active.add(window);
    return {
      alone: () => !window.overlapped && this.active.has(window),
      finish: () => { this.active.delete(window); },
    };
  }
}

export type FileActivity = ReturnType<WorkspaceFileActivity['begin']>;

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function version(stat: BigIntStats): string {
  return `${identity(stat)}:${stat.size}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.nlink}`;
}

/** Linux reports bind mounts here even when stat gives them the same device as their parent. */
async function linuxMountPoints(): Promise<string[]> {
  const data = await fs.readFile('/proc/self/mountinfo', 'utf8');
  return data.trimEnd().split('\n').map(line => {
    const mount = line.split(' ')[4];
    if (!mount?.startsWith('/')) throw new Error('Mount table unavailable');
    return mount.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  });
}

interface FolderListing {
  cwd: string;
  entries: Map<string, string>;
}

/** Names of direct entries and identities of ordinary subfolders. */
export async function directFolderIdentities(cwd: string): Promise<FolderListing | undefined> {
  try {
    const base = await fs.lstat(cwd, { bigint: true });
    if (!base.isDirectory() || base.ino === 0n) return undefined;
    const entries = await fs.readdir(cwd, { withFileTypes: true });
    const result = new Map<string, string>();
    for (let i = 0; i < entries.length; i += 32) {
      await Promise.all(entries.slice(i, i + 32).map(async entry => {
        if (!entry.isDirectory()) { result.set(entry.name, ''); return; }
        const stat = await fs.lstat(path.join(cwd, entry.name), { bigint: true });
        if (!stat.isDirectory() || stat.ino === 0n) throw new Error('Directory entry changed');
        result.set(entry.name, identity(stat));
      }));
    }
    if (version(await fs.lstat(cwd, { bigint: true })) !== version(base)) return undefined;
    return { cwd: identity(base), entries: result };
  } catch {
    return undefined;
  }
}

type FolderEntry = { identity: string; birthtimeNs: bigint; version: string; file?: TargetState };
interface FolderRecord {
  ancestry: string;
  birthtimeNs: bigint;
  entries: Map<string, FolderEntry>;
}

async function scanFolder(root: string, folder: string, maxEntries: number): Promise<FolderRecord | undefined> {
  if (!isPathStrictlyInside(root, folder)) return undefined;
  try {
    const mounts = process.platform === 'linux' ? await linuxMountPoints() : [];
    if (mounts.some(mount => isPathInsideOrEqual(root, mount) && !samePath(mount, path.parse(root).root)
      && (isPathInsideOrEqual(mount, folder) || isPathInsideOrEqual(folder, mount)))) return undefined;

    const ancestry = async (): Promise<{ key: string; dev: bigint; birthtimeNs: bigint }> => {
      const chain: string[] = [];
      let current = folder;
      let device: bigint | undefined;
      let birthtimeNs = 0n;
      for (;;) {
        const stat = await fs.lstat(current, { bigint: true });
        if (!stat.isDirectory() || stat.ino === 0n || (device !== undefined && device !== stat.dev)) {
          throw new Error('Folder ancestry changed');
        }
        if (device === undefined) birthtimeNs = stat.birthtimeNs ?? 0n;
        device = stat.dev;
        chain.push(identity(stat));
        if (samePath(root, current)) return { key: chain.join('/'), dev: device, birthtimeNs };
        current = path.dirname(current);
      }
    };

    const anchor = await ancestry();
    const entries = new Map<string, FolderEntry>();
    let budget = MAX_BYTES;
    const walk = async (dir: string): Promise<void> => {
      const before = version(await fs.lstat(dir, { bigint: true }));
      const names = await fs.readdir(dir);
      if (names.includes('HEAD') && names.includes('objects') && names.includes('refs')) throw new Error('Git repository');
      for (const name of names) {
        if (entries.size >= maxEntries || ['.git', '.unode'].includes(name.toLowerCase())) throw new Error('Ineligible folder entry');
        const target = path.join(dir, name);
        const stat = await fs.lstat(target, { bigint: true });
        if (stat.dev !== anchor.dev || stat.ino === 0n) throw new Error('Unknown or mounted entry');
        const entry = { identity: identity(stat), birthtimeNs: stat.birthtimeNs ?? 0n };
        if (stat.isDirectory()) {
          entries.set(target, { ...entry, version: entry.identity });
          await walk(target);
        } else {
          if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(budget)) throw new Error('Ineligible file');
          const size = Number(stat.size);
          budget -= size;
          const fd = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
          try {
            const bytes = Buffer.alloc(size + 1);
            const before = version(stat);
            if (version(await fd.stat({ bigint: true })) !== before) throw new Error('File changed before reading');
            let count = 0;
            while (count < bytes.length) {
              const { bytesRead } = await fd.read(bytes, count, bytes.length - count, count);
              if (bytesRead === 0) break;
              count += bytesRead;
            }
            if (count !== size || version(await fs.lstat(target, { bigint: true })) !== before) {
              throw new Error('File changed while reading');
            }
            entries.set(target, { ...entry, version: before, file: {
              exists: true, kind: 'file', size, dev: String(stat.dev), ino: String(stat.ino),
              mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), sha256: createHash('sha256').update(bytes.subarray(0, size)).digest('hex'),
            } });
          } finally {
            await fd.close();
          }
        }
      }
      if (version(await fs.lstat(dir, { bigint: true })) !== before) throw new Error('Folder changed while reading');
    };
    await walk(folder);
    if ((await ancestry()).key !== anchor.key) return undefined;
    return { ancestry: anchor.key, birthtimeNs: anchor.birthtimeNs, entries };
  } catch {
    return undefined;
  }
}

function hasCommandEntries(record: FolderRecord, earliestBirthtimeNs: bigint, previous?: FolderRecord): boolean {
  for (const [target, entry] of record.entries) {
    if (entry.identity === previous?.entries.get(target)?.identity) continue;
    if (entry.birthtimeNs < earliestBirthtimeNs) return false;
  }
  return true;
}

interface Candidate {
  root: string;
  record: FolderRecord;
}

/** In-memory evidence for one tool instance and one request. */
export class TemporaryFolders {
  private readonly candidates = new Map<string, Candidate>();
  private instructions = '';
  private answers = '';
  private incomplete = false;
  private request?: string;

  constructor(instruction: string, private readonly maxEntries = MAX_ENTRIES) {
    this.reference(instruction);
  }

  reference(text: string, kind: 'instruction' | 'answer' | 'delta' = 'instruction'): void {
    if (this.instructions.length + this.answers.length + text.length >= MAX_REFERENCE_TEXT) this.incomplete = true;
    if (this.incomplete) return;
    if (kind === 'instruction') this.instructions += '\n' + text;
    else this.answers += (kind === 'delta' ? '' : '\n') + text;
  }

  bindRequest(request: string): void {
    this.request ??= request;
  }

  belongsTo(request: string | undefined): boolean {
    return request !== undefined && this.request === request;
  }

  clear(): void { this.candidates.clear(); }

  forget(folder: string): void {
    for (const target of this.candidates.keys()) {
      if (samePath(target, folder)) this.candidates.delete(target);
    }
  }

  async matches(folder: string, root: string, ownWrite: (target: string, state: TargetState) => boolean): Promise<boolean> {
    return (await this.matchingRecord(folder, root, ownWrite)) !== undefined;
  }

  private async matchingRecord(folder: string, root: string,
    ownWrite: (target: string, state: TargetState) => boolean): Promise<FolderRecord | undefined> {
    const named = [...this.candidates.keys()].find(target => samePath(target, folder));
    const candidate = named && this.candidates.get(named);
    if (!named || !candidate || !samePath(candidate.root, root)) return undefined;
    const now = await scanFolder(root, named, this.maxEntries);
    const old = candidate.record;
    const files = [...(now?.entries ?? []), ...old.entries].flatMap(([target, entry]) => entry.file ? [target] : []);
    if (!now || now.ancestry !== old.ancestry || this.incomplete
      || TemporaryFolders.namesReferenced(this.instructions, [folder, ...files]) || TemporaryFolders.namesReferenced(this.answers, files)
      || [...old.entries.keys()].some(target => !now.entries.has(target))) {
      this.forget(folder);
      return undefined;
    }
    for (const [target, entry] of now.entries) {
      if (entry.version === old.entries.get(target)?.version || (entry.file && ownWrite(target, entry.file))) continue;
      this.forget(folder);
      return undefined;
    }
    return now;
  }

  static namesReferenced(text: string, paths: readonly string[]): boolean {
    const decoded = text.replace(/(?:%[0-9a-f]{2})+/gi, encoded => {
      try { return decodeURIComponent(encoded); } catch { return encoded; }
    }).normalize('NFC');
    const spellings = new Set(paths.map(target => path.basename(target).normalize('NFC')));
    for (const name of spellings) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Match path segments and standalone names, including absolute and relative spellings.
      if (new RegExp(`(?:^|[^\\p{L}\\p{N}_.-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`,
        process.platform === 'linux' ? 'u' : 'iu').test(decoded)) return true;
    }
    return false;
  }

  async beforeCommand(cwd: string, referenced: readonly string[], ownWrite: (target: string, state: TargetState) => boolean) {
    // Commands can name paths outside their cwd. Recheck every previously tracked folder before attributing edits.
    for (const [folder, candidate] of this.candidates) {
      if (referenced.some(target => isPathInsideOrEqual(folder, target))) this.forget(folder);
      else {
        const record = await this.matchingRecord(folder, candidate.root, ownWrite);
        if (record) candidate.record = record;
      }
    }
    return directFolderIdentities(cwd);
  }

  async afterCommand(cwd: string, root: string, before: FolderListing, startedNs: bigint, current: () => boolean): Promise<void> {
    const after = await directFolderIdentities(cwd);
    if (!after || before.cwd !== after.cwd || !current()) { this.candidates.clear(); return; }
    // Some tools record whole-second birthtimes. startedNs is the end of the launch millisecond.
    const launchTickNs = startedNs - 1n;
    const earliestBirthtimeNs = launchTickNs - launchTickNs % 1_000_000_000n;
    for (const [folder, candidate] of this.candidates) {
      const record = await scanFolder(candidate.root, folder, this.maxEntries);
      if (!record || candidate.record.ancestry !== record.ancestry || !hasCommandEntries(record, earliestBirthtimeNs, candidate.record)) this.forget(folder);
      else this.candidates.set(folder, { root: candidate.root, record });
    }
    const compareName = (name: string) => process.platform === 'linux' ? name : name.toUpperCase();
    const existing = new Set([...before.entries.keys()].map(compareName));
    const identities = new Set(before.entries.values());
    for (const [name, id] of after.entries) {
      if (!id || existing.has(compareName(name)) || identities.has(id) || this.candidates.size >= MAX_CANDIDATES) continue;
      const folder = path.join(cwd, name);
      const record = await scanFolder(root, folder, this.maxEntries);
      if (record?.ancestry.startsWith(id + '/') && record.birthtimeNs >= earliestBirthtimeNs
        && hasCommandEntries(record, earliestBirthtimeNs)) {
        this.candidates.set(folder, { root, record });
      }
    }

    if (!current()) this.candidates.clear();
  }
}
