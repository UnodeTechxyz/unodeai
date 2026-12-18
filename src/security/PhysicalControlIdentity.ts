import { realpathSync, statSync, lstatSync, opendirSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

type Identity = { dev: bigint; ino: bigint };
export type NameRule = 'sensitive' | 'insensitive' | 'unknown';
export type PhysicalComparison = 'same' | 'different' | 'unknown';
type Entry = Identity & { isDirectory(): boolean; isSymbolicLink(): boolean };

/** Read-only platform seam. No state or permission keys are derived from this adapter. */
export interface ControlIdentityFileSystem {
  nativePath(name: string): string;
  stat(name: string): Promise<Entry>;
  lstat(name: string): Promise<Entry>;
  names(directory: string): Promise<readonly string[]>;
}

const nativeFileSystem: ControlIdentityFileSystem = {
  nativePath: name => realpathSync.native(name),
  stat: name => fs.stat(name, { bigint: true }),
  lstat: name => fs.lstat(name, { bigint: true }),
  async names(directory) {
    const dir = await fs.opendir(directory);
    const names: string[] = [];
    try {
      for (let i = 0; i < 32; i++) {
        const entry = await dir.read();
        if (!entry) break;
        names.push(entry.name);
      }
    } finally { await dir.close(); }
    return names;
  },
};

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.ino > 0n && b.ino > 0n && a.dev === b.dev && a.ino === b.ino;
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function folded(name: string): string { return name.normalize('NFC').toLowerCase(); }

type ProbeRequest = { kind: 'stat' | 'lstat' | 'names' | 'nativePath'; name: string };
type ProbeResult = Entry | readonly string[] | string;

/** One bounded observation algorithm for control checks and activation-time root binding. */
function* observeNameRule(directory: string, expected: Identity, platform: NodeJS.Platform,
  paths: typeof path.posix = path, directoryAliases = false): Generator<ProbeRequest, NameRule, ProbeResult> {
  let result: NameRule = 'unknown';
  try {
    if (!sameIdentity(expected, (yield { kind: 'stat', name: directory }) as Entry)) return 'unknown';
    const names = ((yield { kind: 'names', name: directory }) as readonly string[]).slice(0, 32);
    for (const name of names) {
      const alternate = name.replace(/[a-zA-Z]/, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
      if (alternate === name) continue;
      const original = paths.join(directory, name);
      const flipped = paths.join(directory, alternate);
      if (((yield { kind: 'lstat', name: original }) as Entry).isSymbolicLink()) continue;
      const before = (yield { kind: 'stat', name: original }) as Entry;
      if (before.ino <= 0n) return 'unknown';
      if (before.dev !== expected.dev) continue; // a mounted entry does not describe this directory's filesystem
      let signal: NameRule;
      let alternateEntry: Entry | undefined;
      try {
        alternateEntry = (yield { kind: 'lstat', name: flipped }) as Entry;
      } catch (error) { if (!missing(error)) return 'unknown'; }
      if (alternateEntry) {
        if (alternateEntry.isSymbolicLink()) continue;
        const other = (yield { kind: 'stat', name: flipped }) as Entry;
        if (other.ino <= 0n) return 'unknown';
        if (!sameIdentity(alternateEntry, other)) return 'unknown';
        // Linux realpath can preserve the input spelling even for the same directory entry.
        // Without canonical spelling, equal identities and a truncated listing cannot distinguish hard links.
        if (names.includes(alternate) || !sameIdentity(before, other)) signal = 'sensitive';
        else if (platform === 'darwin') {
          signal = (yield { kind: 'nativePath', name: original }) !== (yield { kind: 'nativePath', name: flipped }) ? 'sensitive' : 'insensitive';
        } else {
          // Linux cannot hard-link directories. The workspace probe can use a directory's
          // verified alternate entry even when the parent listing is truncated.
          if (names.length === 32 && !(directoryAliases && platform === 'linux' && before.isDirectory() && other.isDirectory())) continue;
          signal = 'insensitive';
        }
      } else {
        try { yield { kind: 'stat', name: flipped }; return 'unknown'; }
        catch (error) { if (!missing(error)) return 'unknown'; }
        signal = 'sensitive';
      }
      if (!sameIdentity(before, (yield { kind: 'stat', name: original }) as Entry)) return 'unknown';
      if (result !== 'unknown' && result !== signal) return 'unknown';
      result = signal;
    }
    return sameIdentity(expected, (yield { kind: 'stat', name: directory }) as Entry) ? result : 'unknown';
  } catch { return 'unknown'; }
}

export interface WorkspaceIdentityFileSystem {
  nativePath(name: string): string;
  stat(name: string): Entry;
  lstat(name: string): Entry;
  names(directory: string): readonly string[];
}

const nativeWorkspaceFileSystem: WorkspaceIdentityFileSystem = {
  nativePath: name => realpathSync.native(name),
  stat: name => statSync(name, { bigint: true }),
  lstat: name => lstatSync(name, { bigint: true }),
  names(directory) {
    const dir = opendirSync(directory);
    const names: string[] = [];
    try {
      for (let i = 0; i < 32; i++) {
        const entry = dir.readSync();
        if (!entry) break;
        names.push(entry.name);
      }
    } finally { dir.closeSync(); }
    return names;
  },
};

/** Read-only physical facts. The parent, not the root's contents, controls its name. */
export function workspacePhysicalFacts(absolute: string, platform: NodeJS.Platform,
  io: WorkspaceIdentityFileSystem = nativeWorkspaceFileSystem,
  paths: typeof path.posix = path): { physical: string; identity: Identity; rule: NameRule; legacyOwned: boolean } | undefined {
  function rule(directory: string, expected: Identity): NameRule {
    const probe = observeNameRule(directory, expected, platform, paths, true);
    let step = probe.next();
    while (!step.done) {
      let value: ProbeResult;
      try { value = io[step.value.kind](step.value.name); }
      catch (error) { step = probe.throw(error); continue; }
      step = probe.next(value);
    }
    return step.value;
  }
  try {
    const physical = io.nativePath(absolute);
    const first = io.stat(absolute);
    if (!first.isDirectory() || !sameIdentity(first, io.stat(physical))) return undefined;
    const parent = paths.dirname(physical);
    const nameRule = rule(parent, io.stat(parent));
    // Old keys folded every component and converted backslashes to slashes. Only inherit
    // an ASCII, unsymlinked spelling when every naming location is proven insensitive.
    let legacyOwned = nameRule === 'insensitive' && /^[\x00-\x7f]*$/.test(absolute)
      && !absolute.includes('\\') && physical.toLowerCase() === absolute.toLowerCase();
    try {
      if (legacyOwned) {
        const parts = absolute.split('/').filter(Boolean);
        if (parts.length > 16) legacyOwned = false;
        for (let i = 0; legacyOwned && i < parts.length; i++) {
          const prefix = paths.join('/', ...parts.slice(0, i));
          const entryPath = paths.join(prefix, parts[i]);
          const entry = io.lstat(entryPath);
          const parentIdentity = io.stat(prefix);
          if (entry.isSymbolicLink() || rule(prefix, parentIdentity) !== 'insensitive') {
            legacyOwned = false;
            break;
          }
          // The old JavaScript fold could conflate additional Unicode names, and its
          // separator replacement conflated literal POSIX backslashes with directories.
          // A complete bounded listing must rule out competitors for each prefix.
          const names = io.names(prefix);
          if (names.length >= 32) { legacyOwned = false; break; }
          const suffix = parts.slice(i).join('/').toLowerCase();
          let found = false;
          for (const name of names) {
            const normalized = name.replace(/\\/g, '/').toLowerCase();
            if (normalized === parts[i].toLowerCase()) {
              const candidate = io.lstat(paths.join(prefix, name));
              if (candidate.isSymbolicLink() || !sameIdentity(entry, candidate)) { legacyOwned = false; break; }
              found = true;
            } else if (name.includes('\\') && (suffix === normalized || suffix.startsWith(normalized + '/'))) {
              legacyOwned = false;
              break;
            }
          }
          if (!found || !sameIdentity(entry, io.lstat(entryPath)) || !sameIdentity(parentIdentity, io.stat(prefix))) legacyOwned = false;
        }
      }
    } catch { legacyOwned = false; }
    if (!sameIdentity(first, io.stat(absolute)) || !sameIdentity(first, io.stat(physical))) return undefined;
    return { physical, identity: first, rule: nameRule, legacyOwned };
  } catch { return undefined; }
}

export interface PhysicalControlPath {
  path: string;
  anchor: string;
  identity?: Identity;
  suffix: readonly string[];
  uncertain: boolean;
  namedExisting?: boolean;
  /** Only for a non-followed final link: the entry's lstat identity, not its referent's. */
  linkIdentity?: Identity;
}

/** One comparison uses current metadata only: no cached volume assumption survives a remount or rename. */
export class PhysicalControlIdentity {
  constructor(private readonly io: ControlIdentityFileSystem = nativeFileSystem,
    readonly platform: NodeJS.Platform = process.platform) {}

  async resolve(name: string, followFinal = true): Promise<PhysicalControlPath> {
    const absolute = path.resolve(name);
    let current = followFinal ? absolute : path.dirname(absolute);
    const suffix = followFinal ? [] : [path.basename(absolute)];
    let uncertain = false;
    // Keep a verified existing ancestor even if the final name cannot be read.
    for (;;) {
      try {
        const physical = this.io.nativePath(current);
        const first = await this.io.stat(current);
        const second = await this.io.stat(physical);
        if (!sameIdentity(first, second)) uncertain = true;
        let namedExisting = false;
        let linkIdentity: Identity | undefined;
        if (!followFinal && suffix.length === 1) {
          const entry = path.join(physical, suffix[0]);
          try {
            const named = await this.io.lstat(entry);
            if (named.isSymbolicLink()) {
              linkIdentity = { dev: named.dev, ino: named.ino };
              if (named.ino <= 0n) uncertain = true;
            } else {
              const canonical = this.io.nativePath(entry);
              if (!sameIdentity(named, await this.io.lstat(canonical))) uncertain = true;
              else { suffix[0] = path.basename(canonical); namedExisting = true; }
            }
          } catch (error) { if (!missing(error)) uncertain = true; }
        }
        return { path: path.join(physical, ...suffix), anchor: physical, identity: second, suffix, uncertain, namedExisting, linkIdentity };
      } catch (error) {
        if (!missing(error)) uncertain = true;
        else {
          // A dangling or replaced entry is not a verified absent name.
          try { await this.io.lstat(current); uncertain = true; }
          catch (entryError) { if (!missing(entryError)) uncertain = true; }
        }
        const parent = path.dirname(current);
        if (parent === current) return { path: absolute, anchor: parent, suffix: [], uncertain: true };
        suffix.unshift(path.basename(current));
        current = parent;
      }
    }
  }

  private async nameRule(directory: string, expected: Identity): Promise<NameRule> {
    const probe = observeNameRule(directory, expected, this.platform);
    let step = probe.next();
    while (!step.done) {
      let value: ProbeResult;
      try { value = await this.io[step.value.kind](step.value.name); }
      catch (error) { step = probe.throw(error); continue; }
      step = probe.next(value);
    }
    return step.value;
  }

  /** Compare names, and optionally existing referents (in-place writes, never unrelated hard-link removals). */
  async compare(a: PhysicalControlPath, b: PhysicalControlPath, referents = false): Promise<PhysicalComparison> {
    if (this.platform === 'win32') return a.path.toLowerCase() === b.path.toLowerCase() ? 'same' : 'different';
    if (referents && !a.uncertain && !b.uncertain && a.suffix.length === 0 && b.suffix.length === 0
      && a.identity && b.identity && sameIdentity(a.identity, b.identity)) return 'same';
    const sameAnchor = a.identity && b.identity && sameIdentity(a.identity, b.identity);
    const aName = a.suffix.join('/');
    const bName = b.suffix.join('/');
    if (a.path === b.path || (sameAnchor && aName === bName)) {
      if ((a.linkIdentity || b.linkIdentity) && !(a.linkIdentity && b.linkIdentity && sameIdentity(a.linkIdentity, b.linkIdentity))) return 'unknown';
      return a.uncertain || b.uncertain || (a.anchor === b.anchor && !sameAnchor) ? 'unknown' : 'same';
    }
    if (folded(a.path) !== folded(b.path) && !(sameAnchor && folded(aName) === folded(bName))) return 'different';
    if (a.uncertain || b.uncertain) return 'unknown';
    // Only Darwin's native resolver is known to return the on-disk spelling; other POSIX hosts need the directory rule.
    if (this.platform === 'darwin' && (a.suffix.length === 0 || a.namedExisting) && (b.suffix.length === 0 || b.namedExisting)) return 'different';
    if (a.suffix.length === 0 && path.dirname(a.path) !== a.path) return this.compare(await this.resolve(a.path, false), b);
    if (b.suffix.length === 0 && path.dirname(b.path) !== b.path) return this.compare(a, await this.resolve(b.path, false));
    if (a.anchor !== b.anchor && !sameAnchor && a.suffix.length === b.suffix.length) return 'different';
    if (!a.identity || !b.identity || !sameAnchor) return 'unknown';
    if (!/^[\x00-\x7f]*$/.test(aName) || !/^[\x00-\x7f]*$/.test(bName)) return 'unknown';
    // Two differently spelled existing names in the same directory cannot be the same entry
    // if one is a link and the other is not, or their link identities differ. This is direct
    // evidence even when the directory probe skips links and has no other name to sample.
    if ((a.linkIdentity && b.namedExisting) || (b.linkIdentity && a.namedExisting)
      || (a.linkIdentity && b.linkIdentity && !sameIdentity(a.linkIdentity, b.linkIdentity))) return 'different';
    const rule = await this.nameRule(a.anchor, a.identity);
    if (rule === 'sensitive') return 'different';
    // ASCII case is the observed rule; Unicode equivalence is not inferred from an ASCII probe.
    return rule === 'insensitive' ? 'same' : 'unknown';
  }

  async compareNames(left: string, right: string, followFinal = true): Promise<PhysicalComparison> {
    return this.compare(await this.resolve(left, followFinal), await this.resolve(right, followFinal), followFinal);
  }
}
