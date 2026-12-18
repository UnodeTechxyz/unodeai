/** Read-only POSIX CLI discovery adapter. Never evaluates a shell profile or npm configuration. */
import { homedir } from 'node:os';
import { posix as path } from 'node:path';

export interface PosixDiscoveryFs {
  exists(file: string): boolean;
  readDir(folder: string): string[];
  /** Physical executable identity; undefined for unreadable or non-executable files. */
  executableIdentity?(file: string): string | undefined;
}

export function absolutePosixPathEntries(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(entry => path.isAbsolute(entry));
}

/** Fixed prefixes plus bin directories inherited from a standalone installation, never Electron's execPath. */
export function posixNpmRoots(env: NodeJS.ProcessEnv, home = homedir()): string[] {
  const prefixes = ['/usr/local', '/opt/homebrew'];
  if (path.isAbsolute(home)) prefixes.push(path.join(home, '.npm-global'));
  for (const bin of absolutePosixPathEntries(env)) {
    if (path.basename(bin) === 'bin') prefixes.push(path.dirname(bin));
  }
  return [...new Set(prefixes.map(prefix => path.join(prefix, 'lib', 'node_modules')))];
}

/** PATH order first, then known locations; version managers are limited to their conventional entry points. */
export function posixCliLocations(name: 'claude' | 'codex', env: NodeJS.ProcessEnv, fs: PosixDiscoveryFs, home = homedir()): Array<{ path: string; source: 'PATH' | 'standard install location' | 'npm global install' }> {
  const locations: ReturnType<typeof posixCliLocations> = [];
  const add = (directory: string, source: typeof locations[number]['source']) => locations.push({ path: path.join(directory, name), source });
  for (const entry of absolutePosixPathEntries(env)) add(entry, 'PATH');
  add('/usr/local/bin', 'standard install location');
  add('/opt/homebrew/bin', 'standard install location');
  if (path.isAbsolute(home)) {
    add(path.join(home, '.local', 'bin'), 'standard install location');
    add(path.join(home, '.npm-global', 'bin'), 'npm global install');
    add(path.join(home, '.volta', 'bin'), 'standard install location');
    add(path.join(home, '.asdf', 'shims'), 'standard install location');
    const nvm = path.join(home, '.nvm', 'versions', 'node');
    let versions: string[] = [];
    try { versions = fs.readDir(nvm); } catch { /* nvm not installed */ }
    // No recursive walk, arbitrary directory names or unbounded per-version probes.
    for (const version of versions.filter(value => /^v\d+\.\d+\.\d+$/.test(value)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).slice(0, 32)) {
      add(path.join(nvm, version, 'bin'), 'standard install location');
    }
  }
  return locations;
}
