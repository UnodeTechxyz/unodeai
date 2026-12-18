/*---------------------------------------------------------------------------------------------
 *  Resolves the native executable behind the official npm Windows wrapper without ever spawning
 *  the .cmd file through a shell. A configured path is always explicit; PATH is never consulted.
 *--------------------------------------------------------------------------------------------*/
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { posixCliLocations, type PosixDiscoveryFs } from './posixCliDiscovery';
import { hostExecutablePhysicalIdentity } from '../security/HostExecutableResolver';

export interface CodexCliPathFs extends PosixDiscoveryFs {}

export type CodexCliCandidateSource = 'npm global install' | 'standard install location' | 'PATH';

export interface CodexCliCandidate {
  path: string;
  source: CodexCliCandidateSource;
}

const nodeFs: CodexCliPathFs = {
  exists: existsSync,
  readDir: (dir) => readdirSync(dir, { encoding: 'utf8' }),
  executableIdentity: hostExecutablePhysicalIdentity,
};

/**
 * Node cannot safely spawn a Windows .cmd wrapper with `shell: false`. The official npm package installs
 * that wrapper beside a native vendor binary, so resolve that explicit sibling instead of enabling a shell.
 */
export function resolveCodexCliLaunchPath(
  configuredPath: string,
  platform = process.platform,
  fs: CodexCliPathFs = nodeFs,
): string {
  if (platform !== 'win32' || path.win32.extname(configuredPath).toLowerCase() !== '.cmd') {
    return configuredPath;
  }
  // Keep the configured path authoritative: a nonexistent wrapper must fail the regular exact-path check,
  // rather than letting a similarly named directory select a different binary.
  if (!fs.exists(configuredPath)) {
    return configuredPath;
  }

  const npmRoot = path.win32.dirname(configuredPath);
  const packageRoot = path.win32.join(npmRoot, 'node_modules', '@openai', 'codex', 'node_modules');
  let packageNames: string[];
  try {
    packageNames = fs.readDir(path.win32.join(packageRoot, '@openai'));
  } catch {
    throw wrapperResolutionError();
  }

  for (const packageName of packageNames.filter((name) => /^codex-win32-/i.test(name)).sort()) {
    const vendorRoot = path.win32.join(packageRoot, '@openai', packageName, 'vendor');
    let targets: string[];
    try {
      targets = fs.readDir(vendorRoot);
    } catch {
      continue;
    }
    for (const target of targets.sort()) {
      const executable = path.win32.join(vendorRoot, target, 'bin', 'codex.exe');
      if (fs.exists(executable)) {
        return executable;
      }
    }
  }

  throw wrapperResolutionError();
}

/**
 * Find explicit Codex executable candidates without running Codex and without consulting its home folder.
 * POSIX uses inherited PATH order, then known locations. Windows retains npm-global and ordinary user
 * install locations before PATH, where an editor-bundled preview can shadow the CLI the user installed.
 */
export function discoverCodexCliCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  fs: CodexCliPathFs = nodeFs,
  posixHome = homedir(),
): CodexCliCandidate[] {
  if (platform !== 'win32') {
    const seen = new Set<string>();
    return posixCliLocations('codex', env, fs, posixHome).filter(candidate => {
      if (!fs.exists(candidate.path)) return false;
      const identity = fs.executableIdentity?.(candidate.path);
      if (!identity || seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  }
  // Path rules follow the platform argument, not the host running this code, so a caller (or a test on
  // Linux CI) asking about Windows gets Windows semantics: absolute drive paths, `;` PATH delimiter.
  const hostPath = path.win32;
  const candidates: CodexCliCandidate[] = [];
  const seen = new Set<string>();
  const add = (candidatePath: string | undefined, source: CodexCliCandidateSource): void => {
    if (!candidatePath || !hostPath.isAbsolute(candidatePath) || !fs.exists(candidatePath)) return;
    let launchPath: string;
    try {
      launchPath = resolveCodexCliLaunchPath(candidatePath, platform, fs);
    } catch {
      return;
    }
    if (!fs.exists(launchPath)) return;
    const key = fs.executableIdentity ? fs.executableIdentity(launchPath) : hostPath.resolve(launchPath);
    if (!key || seen.has(key) || (!fs.executableIdentity && [...seen].some(entry => hostPath.relative(entry, key) === ''))) return;
    seen.add(key);
    candidates.push({ path: launchPath, source });
  };

  for (const npmRoot of inferredNpmGlobalRoots(env)) {
    add(hostPath.join(hostPath.dirname(npmRoot), 'codex.cmd'), 'npm global install');
    for (const executable of windowsVendorExecutables(npmRoot, fs)) add(executable, 'npm global install');
  }

  add(env.LOCALAPPDATA && hostPath.join(env.LOCALAPPDATA, 'Programs', 'Codex', 'codex.exe'), 'standard install location');
  add(env.LOCALAPPDATA && hostPath.join(env.LOCALAPPDATA, 'Programs', 'OpenAI Codex', 'codex.exe'), 'standard install location');
  add(env.LOCALAPPDATA && hostPath.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'codex.exe'), 'standard install location');
  add(env.USERPROFILE && hostPath.join(env.USERPROFILE, '.local', 'bin', 'codex.exe'), 'standard install location');
  const pathNames = ['codex.exe', 'codex.cmd'];
  for (const entry of String(env.PATH ?? '').split(hostPath.delimiter).filter(entry => hostPath.isAbsolute(entry))) {
    for (const name of pathNames) add(hostPath.join(entry, name), 'PATH');
  }
  return candidates;
}

function inferredNpmGlobalRoots(env: NodeJS.ProcessEnv): string[] {
  const hostPath = path.win32;
  const roots: string[] = [];
  const add = (value: string | undefined): void => {
    if (!value || !hostPath.isAbsolute(value)) return;
    const resolved = hostPath.resolve(value);
    if (!roots.some((root) => hostPath.relative(root, resolved) === '')) {
      roots.push(resolved);
    }
  };
  add(env.APPDATA && hostPath.join(env.APPDATA, 'npm', 'node_modules'));
  for (const entry of (env.PATH ?? env.Path ?? '').split(hostPath.delimiter)) {
    if (hostPath.isAbsolute(entry)) add(hostPath.join(entry, 'node_modules'));
  }
  return roots;
}

function windowsVendorExecutables(npmRoot: string, fs: CodexCliPathFs): string[] {
  const platformPackages = path.win32.join(npmRoot, '@openai', 'codex', 'node_modules', '@openai');
  let packageNames: string[];
  try {
    packageNames = fs.readDir(platformPackages);
  } catch {
    return [];
  }
  const executables: string[] = [];
  for (const packageName of packageNames.filter((name) => /^codex-win32-/i.test(name)).sort()) {
    const vendorRoot = path.win32.join(platformPackages, packageName, 'vendor');
    let targets: string[];
    try {
      targets = fs.readDir(vendorRoot);
    } catch {
      continue;
    }
    for (const target of targets.sort()) {
      const executable = path.win32.join(vendorRoot, target, 'bin', 'codex.exe');
      if (fs.exists(executable)) executables.push(executable);
    }
  }
  return executables;
}

function wrapperResolutionError(): Error {
  return new Error(
    'The selected Codex .cmd wrapper has no adjacent native codex.exe. Reinstall @openai/codex or set '
    + 'unode.codexCliPath to its absolute codex.exe path. UnodeAi will not launch a .cmd wrapper through a shell.'
  );
}
