import type { Dirent } from 'node:fs';
import { lstat, opendir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { samePath } from '../backend/folderAccess';
import { readRegularFileInsideRoot } from '../backend/workspacePath';
import { readmeDescription } from './readmeDescription';

const ENTRY_LIMIT = 160;
const FILE_LIMIT = 32 * 1024;
const PACKAGE_LIMIT = 96 * 1024;
const TOTAL_LIMIT = 160 * 1024;
const README_NAMES = ['README.md', 'README.txt', 'README'];
const MANIFEST_NAMES = ['package.json', 'pyproject.toml', 'Cargo.toml'];
const LOCK_FILES = [
  ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'],
] as const;
const OFFICE_EXTENSIONS = [
  ['.doc', '.docx', '.odt'], ['.xls', '.xlsx', '.ods'], ['.ppt', '.pptx', '.odp'],
];

type SourcedText = { source: string; text: string };
export type ProjectFacts =
  | { kind: 'empty' | 'unreadable' }
  | { kind: 'facts'; folders: string[]; office: number[]; partial: boolean;
    description?: SourcedText; commands: { source: string; name: string; invocation: string; text: string }[] };

function excerpt(value: string, limit: number): string {
  const characters = Array.from(value.trim());
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('');
}

function decode(bytes: Buffer): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return /\p{Cc}/u.test(text.replace(/[\t\n\r]/gu, '')) ? '' : text;
  } catch {
    return '';
  }
}

/** Recognize a literal, single-line description in the supported manifest table. */
function tomlDescription(text: string, table: string): string {
  // Ignore multiline strings so their contents cannot masquerade as a table or a description.
  const lines = text.replace(/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/gu, '').split(/\r?\n/u);
  let inTable = false;
  for (const line of lines) {
    if (/^\s*\[/u.test(line)) inTable = line.replace(/\s*#.*$/u, '').trim() === table;
    if (!inTable) continue;
    const match = /^\s*description\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/u.exec(line);
    if (match) {
      try { return match[2] ?? (JSON.parse('"' + match[1] + '"') as string); } catch { return ''; }
    }
  }
  return '';
}

export async function readProjectOverview(selectedRoot: string): Promise<ProjectFacts> {
  try {
    if (!path.isAbsolute(selectedRoot)) return { kind: 'unreadable' };
    const root = await realpath(selectedRoot);
    const initial = await lstat(root, { bigint: true });
    if (!initial.isDirectory()) return { kind: 'unreadable' };
    const rootMatches = async () => {
      const now = await lstat(root, { bigint: true });
      return now.isDirectory() && now.dev === initial.dev && now.ino === initial.ino
        && samePath(root, await realpath(root));
    };

    const entries = new Map<string, Dirent>();
    const dir = await opendir(root);
    let checked = 0;
    try {
      if (!await rootMatches()) return { kind: 'unreadable' };
      for (; checked < ENTRY_LIMIT; checked++) {
        const entry = await dir.read();
        if (!entry) break;
        entries.set(entry.name, entry);
      }
    } finally {
      await dir.close();
    }
    if (!await rootMatches()) return { kind: 'unreadable' };
    if (!entries.size) return { kind: 'empty' };

    const folders: string[] = [];
    const office = [0, 0, 0];
    for (const entry of entries.values()) {
      if (folders.length < 6 && entry.isDirectory() && !entry.name.startsWith('.')) folders.push(entry.name);
      if (!entry.isFile()) continue;
      const suffix = path.extname(entry.name).toLowerCase();
      const index = OFFICE_EXTENSIONS.findIndex(extensions => extensions.includes(suffix));
      if (index >= 0) office[index]++;
    }

    let description: SourcedText | undefined;
    const commands: Extract<ProjectFacts, { kind: 'facts' }>['commands'] = [];
    const manager = LOCK_FILES.find(([name]) => entries.get(name)?.isFile())?.[1] ?? 'npm';
    let remaining = TOTAL_LIMIT;
    for (const source of [...README_NAMES, ...MANIFEST_NAMES]) {
      if (!remaining) break;
      // A README that is unreadable or has no prose gives way to the next one.
      const prefix = README_NAMES.includes(source);
      if (prefix && description) continue;
      if (!entries.get(source)?.isFile()) continue;
      const limit = Math.min(remaining, source === 'package.json' ? PACKAGE_LIMIT : FILE_LIMIT);
      let text: string;
      try {
        const file = await lstat(path.join(root, source), { bigint: true });
        if (!file.isFile() || (!prefix && file.size > BigInt(limit))) continue;
        // Reserve the maximum this attempt can read, even if its final identity check fails.
        const bytes = Number(file.size > BigInt(limit) ? BigInt(limit) : file.size);
        remaining -= bytes;
        const result = await readRegularFileInsideRoot(root, source, bytes, {
          topLevelSnapshot: { root: initial, file, ...(prefix && { readPrefix: true as const }) },
        });
        if (result.status !== 'read') continue;
        const end = result.truncated ? result.bytes.lastIndexOf(0x0a) + 1 : result.bytes.length;
        text = decode(result.bytes.subarray(0, end));
      } catch {
        continue;
      }
      if (!text) continue;
      let summary = '';
      if (prefix) summary = readmeDescription(text);
      else if (source === 'package.json') {
        try {
          const manifest = JSON.parse(text);
          if (typeof manifest?.description === 'string') summary = manifest.description;
          for (const name of ['start', 'dev']) {
            const command = manifest?.scripts?.[name];
            if (typeof command !== 'string' || !command.trim()) continue;
            const invocation = name === 'start' && manager !== 'bun' ? `${manager} start` : `${manager} run ${name}`;
            commands.push({ source, name, invocation, text: excerpt(command, 160) });
          }
        } catch { /* Malformed manifests supply no facts. */ }
      } else if (source === 'pyproject.toml') summary = tomlDescription(text, '[project]');
      else if (source === 'Cargo.toml') summary = tomlDescription(text, '[package]');
      if (!description && summary.trim()) description = { source, text: excerpt(summary, 240) };
    }
    if (!await rootMatches()) return { kind: 'unreadable' };
    return { kind: 'facts', folders, office, partial: checked === ENTRY_LIMIT, description, commands };
  } catch {
    return { kind: 'unreadable' };
  }
}

export interface OverviewFolder {
  name: string;
  path: string;
}

export type ProjectOverviewView =
  | { kind: 'choose' }
  | { kind: 'loading'; folder: string }
  | { kind: 'result'; folder: string; facts: ProjectFacts; teamFolder?: string; canChoose: boolean };

/** Keeps one preview in memory for the current project task and workspace folder list. */
export class ProjectOverviewSession {
  private request?: { revision: number; folders: readonly OverviewFolder[]; folder?: OverviewFolder; view?: ProjectOverviewView };

  constructor(private readonly deps: {
    folders: () => readonly OverviewFolder[];
    boundFolder: () => string | undefined;
    pick: (folders: readonly OverviewFolder[]) => Promise<OverviewFolder | undefined>;
    changed: () => void;
  }) {}

  private foldersMatch(folders: readonly OverviewFolder[]): boolean {
    const current = this.deps.folders();
    return current.length === folders.length && folders.every((folder, index) =>
      folder.name === current[index].name && samePath(folder.path, current[index].path));
  }

  view(revision: number | undefined): ProjectOverviewView | undefined {
    const request = this.request;
    if (request && (request.revision !== revision || !this.foldersMatch(request.folders))) this.request = undefined;
    return this.request?.view;
  }

  async show(revision: number, current: () => boolean, chooseAgain: boolean): Promise<void> {
    this.view(revision);
    const folders = this.deps.folders();
    const previous = this.request?.folder;
    this.request = undefined;
    if (!folders.length) return;
    const request: NonNullable<ProjectOverviewSession['request']> = { revision, folders };
    this.request = request;
    const valid = () => this.request === request && current() && this.foldersMatch(request.folders);
    let folder = chooseAgain ? undefined : previous;
    folder ??= folders.length === 1 ? folders[0] : undefined;
    if (!folder) {
      request.view = { kind: 'choose' };
      this.deps.changed();
      try { folder = await this.deps.pick(folders); } catch { return; }
      if (!folder || !folders.includes(folder) || !valid()) return;
    }
    request.folder = folder;
    request.view = { kind: 'loading', folder: folder.name };
    this.deps.changed();
    const facts = await readProjectOverview(folder.path);
    if (!valid()) return;
    const bound = this.deps.boundFolder();
    const teamFolder = bound && !samePath(bound, folder.path)
      ? folders.find(item => samePath(bound, item.path))?.name ?? (path.basename(bound) || bound) : undefined;
    request.view = { kind: 'result', folder: folder.name, facts, teamFolder, canChoose: folders.length > 1 };
    this.deps.changed();
  }
}
