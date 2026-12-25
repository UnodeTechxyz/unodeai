import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { environmentValue } from '../host/mergeEnvironment';

export type RepositoryCliKind = 'claude' | 'codex';
export type RepositoryAutomationMode = 'native' | 'user-only';

export interface RepositoryCliLaunchContext {
  readonly cwd: string;
  readonly effectiveHome: string;
}

export type ApproveRepositoryCliLaunch = (context: RepositoryCliLaunchContext) => Promise<RepositoryCliLaunchApproval>;

export function repositoryCliEffectiveHome(kind: RepositoryCliKind, cwd: string, env: NodeJS.ProcessEnv): string {
  const platform = process.platform;
  const override = environmentValue(env, kind === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR', platform);
  const home = (platform === 'win32' && environmentValue(env, 'USERPROFILE', platform))
    || environmentValue(env, 'HOME', platform) || homedir();
  return path.resolve(cwd, override || path.join(home, kind === 'codex' ? '.codex' : '.claude'));
}

export function repositoryCliRestrictedNotice(unreadablePath: string): string {
  return `Couldn’t read ${unreadablePath}. This start uses your own settings with project automation off.`;
}

export interface RepositoryCliLaunchApproval {
  readonly mode: RepositoryAutomationMode;
  /** Canonical project root used for a process-local native CLI trust override. */
  projectRoot: string;
  readonly unreadablePath?: string;
  readonly restrictedAncestorConfig?: string;
  /** Re-hash immediately before spawn so a file cannot change after the dialog. */
  assertCurrent: () => void;
}

export interface RepositoryCliInspection {
  kind: RepositoryCliKind;
  workspaceRoot: string;
  cwd: string;
  present: boolean;
  /**
   * v0.9.99: the digest of what the configuration can do. JSON settings are hashed in a canonical form, so a
   * rewrite that only reorders keys or changes spacing is the same configuration; in Claude's user-local
   * `settings.local.json` the `permissions` allow/deny/ask lists, which Claude Code itself rewrites when you answer
   * its prompts, are left out (UnodeAi's own tool gate decides every tool call regardless). Any other change, such as
   * a hook, an MCP server, an environment value or a helper program, changes it and is asked about again.
   */
  digest: string;
  /** The byte-exact digest used before v0.9.99. A record stored with it is still recognised, never re-asked. */
  legacyDigest: string;
  configPaths: string[];
  summary: string[];
  blockedLinks: string[];
}

export interface RepositoryCliInspectionOptions {
  /** Test seam and explicit exclusion boundary; configuration inside this directory is never inferred. */
  homeDirectory?: string;
  effectiveHome?: string;
  /** Test-only virtual filesystem ceiling. Production discovery always reaches the real volume root. */
  ancestorBoundary?: string;
}

export interface RepositoryCliTrustRecord {
  version: 1;
  kind: RepositoryCliKind;
  workspaceRoot: string;
  cwd: string;
  digest: string;
  mode: RepositoryAutomationMode;
  grantedAt: string;
}

const MAX_DISCOVERY_DEPTH = 64;
const MAX_CONFIG_FILES = 512;
const MAX_CONFIG_BYTES = 5 * 1024 * 1024;

const RESERVED_ROOT_NAMES: Record<RepositoryCliKind, ReadonlySet<string>> = {
  codex: new Set([
    '.sqlite-maintenance.lock', 'auth.json', 'history.jsonl', 'installation_id', 'log', 'sessions', 'archived_sessions',
    'thread-writer-locks', '.sandbox', '.sandbox_migration',
  ]),
  claude: new Set(['.credentials.json', 'history.jsonl', 'debug', 'file-history', 'session-env']),
};

const CODEX_ROOT_DATABASE = /\.sqlite(?:-(?:wal|shm|journal))?$/;
const CODEX_PROJECT_CONFIG_FILE = 'config.toml';
const CONFIG_FILE_NAMES: Record<RepositoryCliKind, ReadonlySet<string>> = {
  codex: new Set(['hooks.json']),
  claude: new Set(['settings.json', 'settings.local.json']),
};

type UnreadableLaunchInput = {
  kind: 'unreadable'; path: string; dualRoleHome: boolean; requiredForCodex: boolean; projectRoot: string;
  absolutePath?: string;
  restrictedAncestorConfig?: string;
};

export type RepositoryCliInspectionResult =
  | { kind: 'complete'; inspection: RepositoryCliInspection }
  | UnreadableLaunchInput;

export function repositoryCliUnreadableRefusal(result: UnreadableLaunchInput): string | undefined {
  if (result.requiredForCodex && !result.restrictedAncestorConfig) {
    return `Couldn't read ${result.path}. Make the file readable and start the agent again.`;
  }
  if (result.dualRoleHome) {
    return `Couldn’t read ${result.path}. Your CLI settings folder also supplies project automation. Make the file readable and start the agent again.`;
  }
}

/** A Git marker selects a candidate. Only the launched CLI's effective layers can qualify recovery. */
function nearestPhysicalGitRoot(cwd: string, boundary: string): string | undefined {
  for (let directory = cwd; isInside(boundary, directory); directory = path.dirname(directory)) {
    try {
      const marker = path.join(directory, '.git');
      const stat = lstatSync(marker, { throwIfNoEntry: false });
      if (stat?.isDirectory() || stat?.isFile() && /^gitdir:\s*\S/im.test(readFileSync(marker, 'utf8'))) return directory;
    } catch { return undefined; }
    if (path.dirname(directory) === directory) break;
  }
  return undefined;
}

class UnreadableRepositoryCliInput extends Error {
  constructor(readonly result: UnreadableLaunchInput) {
    super(`Couldn’t read ${result.path}.`);
  }
}

export function inspectRepositoryCliLaunch(
  kind: RepositoryCliKind, workspaceRoot: string, cwd: string, options: RepositoryCliInspectionOptions,
): RepositoryCliInspectionResult {
  try {
    return { kind: 'complete', inspection: inspectRepositoryCliConfig(kind, workspaceRoot, cwd, options) };
  } catch (error) {
    if (!(error instanceof UnreadableRepositoryCliInput)) throw error;
    return error.result;
  }
}

/**
 * Inspect only the exact project-configuration locations used by the selected CLI. The walk is
 * bounded to those directories after their presence is established; it never scans the repository
 * and never follows a link or junction.
 */
export function inspectRepositoryCliConfig(
  kind: RepositoryCliKind,
  workspaceRoot: string,
  cwd: string,
  options: RepositoryCliInspectionOptions = {},
): RepositoryCliInspection {
  const canonicalWorkspace = canonicalDirectory(workspaceRoot);
  const canonicalCwd = canonicalDirectory(cwd);
  // HOME is an exclusion sentinel, never an inspection target. The candidates are physical paths, so HOME is
  // excluded by its physical spelling too (an 8.3 short name or a lowercase drive letter differs from it), and
  // by its lexical spelling, which is all there is when realpath is denied by an otherwise valid Windows sandbox.
  const homeSpellings = homeExclusionSpellings(options.homeDirectory ?? homedir());
  const canonicalBoundary = options.ancestorBoundary
    ? canonicalDirectory(options.ancestorBoundary)
    : path.parse(canonicalCwd).root;
  if (!isInside(canonicalWorkspace, canonicalCwd)) {
    throw new Error('CLI repository configuration cannot be inspected outside the bound workspace.');
  }
  if (!isInside(canonicalBoundary, canonicalCwd)) {
    throw new Error('CLI configuration discovery boundary does not contain the working directory.');
  }

  const candidates = discoveryCandidates(kind, canonicalWorkspace, canonicalCwd, homeSpellings, canonicalBoundary);
  const effectiveHome = options.effectiveHome ? homeExclusionSpellings(options.effectiveHome) : new Set<string>();
  const files: Array<{ absolute: string; relative: string; bytes: Buffer }> = [];
  const configPaths: string[] = [];
  const blockedLinks: string[] = [];
  let totalBytes = 0;
  let unreadableInput: UnreadableLaunchInput | undefined;
  let restrictedAncestorConfig: string | undefined;
  let anotherRequiredInput = false;
  let dualRoleHome = false;

  const unreadable = (absolute: string, requiredForCodex = false): UnreadableRepositoryCliInput => {
    const relative = slash(path.relative(canonicalWorkspace, absolute)) || '.';
    const displayPath = relative.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '�');
    return new UnreadableRepositoryCliInput({
      kind: 'unreadable', path: displayPath, dualRoleHome: false, requiredForCodex, projectRoot: canonicalWorkspace,
      absolutePath: absolute,
    });
  };

  const read = <T>(absolute: string, operation: () => T, requiredForCodex = false): T => {
    try { return operation(); } catch { throw unreadable(absolute, requiredForCodex); }
  };

  const addFile = (absolute: string, requiredForCodex = false): void => {
    const relative = slash(path.relative(canonicalWorkspace, absolute));
    const bytes = read(absolute, () => readFileSync(absolute), requiredForCodex);
    totalBytes += bytes.byteLength;
    if (files.length >= MAX_CONFIG_FILES || totalBytes > MAX_CONFIG_BYTES) {
      if (kind === 'codex' && dualRoleHome) {
        throw new Error('Your Codex settings folder also supplies project automation and exceeds the review limit. '
          + 'Reduce the project configuration or point CODEX_HOME to a separate Codex settings folder, then start the agent again.');
      }
      throw new Error('CLI repository configuration is too large to review safely.');
    }
    files.push({ absolute, relative, bytes });
  };

  const entryNames = (directory: string): string[] =>
    read(directory, () => readdirSync(directory)).sort((a, b) => a.localeCompare(b));
  const addConfigFile = (absolute: string, stat: Stats, requiredForCodex = false): void => {
    if (!stat.isFile()) throw unreadable(absolute, requiredForCodex);
    addFile(absolute, requiredForCodex);
  };

  const walkConfigDirectory = (directory: string, names: string[], codexConfig: string | undefined): void => {
    const pending: Array<{ directory: string; names?: string[] }> = [{ directory, names }];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const name of current.names ?? entryNames(current.directory)) {
        if (current.directory === directory && name === codexConfig) continue;
        const absolute = path.join(current.directory, name);
        const relative = slash(path.relative(canonicalWorkspace, absolute));
        const rootName = current.directory === directory ? pathKey(name) : '';
        const stat = read(absolute, () => lstatSync(absolute));
        if (isLinkLike(stat)) {
          blockedLinks.push(relative);
          continue;
        }
        if (CONFIG_FILE_NAMES[kind].has(rootName)) addConfigFile(absolute, stat);
        else if (stat.isDirectory()) pending.push({ directory: absolute });
        else if (stat.isFile()) addFile(absolute);
      }
    }
  };

  for (const candidate of candidates) {
    const isConfigDirectory = path.basename(candidate) !== '.mcp.json';
    const matchesHome = isConfigDirectory && effectiveHome.has(pathKey(candidate));
    const dualRoleCandidate = matchesHome && isInside(canonicalWorkspace, candidate);
    const checkingRemainingRequired = !!restrictedAncestorConfig && !anotherRequiredInput;
    if (unreadableInput && (kind === 'claude' || unreadableInput.requiredForCodex && !checkingRemainingRequired)
      && (!dualRoleCandidate || dualRoleHome)) continue;
    try {
      const stat = read(candidate, () => {
        try {
          return lstatSync(candidate);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        }
      });
      if (!stat) continue;
      const relative = slash(path.relative(canonicalWorkspace, candidate));
      if (isLinkLike(stat)) {
        configPaths.push(relative);
        blockedLinks.push(relative);
        dualRoleHome ||= dualRoleCandidate;
        continue;
      }
      if (matchesHome && !dualRoleCandidate && stat.isDirectory()) continue;
      if (stat.isDirectory() && isConfigDirectory) {
        // Filter known runtime entries before opening files or charging them to the review limits.
        // Database-shaped directories and links still go through the configuration walk.
        const entries = read(candidate, () => readdirSync(candidate, { withFileTypes: true }));
        const names = entries.filter(entry => !RESERVED_ROOT_NAMES[kind].has(pathKey(entry.name))
          && !(kind === 'codex' && entry.isFile() && CODEX_ROOT_DATABASE.test(pathKey(entry.name))))
          .map(entry => entry.name).sort((a, b) => a.localeCompare(b));
        if (names.length === 0) continue;
        dualRoleHome ||= dualRoleCandidate;
        // Codex reads a project's config.toml even when its layer is untrusted. The native root can be
        // set by user or managed root markers, so check this file throughout the discovery candidates.
        const codexConfig = kind === 'codex' ? names.find(name => pathKey(name) === CODEX_PROJECT_CONFIG_FILE) : undefined;
        if (codexConfig && (!unreadableInput?.requiredForCodex || checkingRemainingRequired)
          && !(unreadableInput && dualRoleCandidate && !checkingRemainingRequired)) {
          const absolute = path.join(candidate, codexConfig);
          const configStat = read(absolute, () => lstatSync(absolute), true);
          if (isLinkLike(configStat)) blockedLinks.push(slash(path.relative(canonicalWorkspace, absolute)));
          else addConfigFile(absolute, configStat, true);
        }
        if (unreadableInput) continue;
        configPaths.push(relative);
        walkConfigDirectory(candidate, names, codexConfig);
      } else {
        dualRoleHome ||= dualRoleCandidate;
        if (unreadableInput) continue;
        configPaths.push(relative);
        if (!isConfigDirectory) addConfigFile(candidate, stat);
        else if (stat.isFile()) addFile(candidate);
      }
    } catch (error) {
      if (!(error instanceof UnreadableRepositoryCliInput)) throw error;
      if (checkingRemainingRequired) anotherRequiredInput = true;
      if (error.result.requiredForCodex && error.result.absolutePath) {
        if (!unreadableInput?.requiredForCodex) {
          const git = nearestPhysicalGitRoot(canonicalCwd, canonicalBoundary);
          const project = path.dirname(path.dirname(error.result.absolutePath));
          if (git && isInside(project, git) && !isInside(git, project)) restrictedAncestorConfig = error.result.absolutePath;
        }
      }
      if (!unreadableInput || (error.result.requiredForCodex && !unreadableInput.requiredForCodex)) {
        unreadableInput = error.result;
      }
      dualRoleHome ||= dualRoleCandidate;
    }
  }
  if (unreadableInput) {
    const { absolutePath: _absolutePath, ...failure } = unreadableInput;
    throw new UnreadableRepositoryCliInput({ ...failure, dualRoleHome,
      ...(!dualRoleHome && !anotherRequiredInput && restrictedAncestorConfig ? { restrictedAncestorConfig } : {}),
    });
  }

  files.sort((a, b) => a.relative.localeCompare(b.relative));
  const digestOf = (label: string, content: (file: { relative: string; bytes: Buffer }) => Buffer): string => {
    const hash = createHash('sha256');
    hash.update(`${label}\0`);
    hash.update(kind);
    for (const configPath of [...configPaths].sort()) hash.update(`\0root\0${configPath}`);
    for (const link of [...blockedLinks].sort()) hash.update(`\0blocked-link\0${link}`);
    for (const file of files) {
      const bytes = content(file);
      hash.update(`\0file\0${file.relative}\0${bytes.byteLength}\0`);
      hash.update(bytes);
    }
    return hash.digest('hex');
  };

  return {
    kind,
    workspaceRoot: canonicalWorkspace,
    cwd: canonicalCwd,
    present: configPaths.length > 0,
    digest: digestOf('unode-repository-cli-config-v2', (file) => authorityBytes(file.relative, file.bytes)),
    legacyDigest: digestOf('unode-repository-cli-config-v1', (file) => file.bytes),
    configPaths: [...configPaths].sort(),
    summary: summarize(kind, files),
    blockedLinks: [...new Set(blockedLinks)].sort(),
  };
}

export function repositoryCliTrustMatches(
  record: RepositoryCliTrustRecord | undefined,
  inspection: RepositoryCliInspection,
): boolean {
  // v0.9.99: a record an earlier release stored with the byte-exact digest is judged as if it named today's digest.
  if (record && record.digest !== inspection.digest && record.digest === inspection.legacyDigest) {
    return repositoryCliTrustMatches({ ...record, digest: inspection.digest }, inspection);
  }
  return !!record
    && record.version === 1
    && record.kind === inspection.kind
    && pathKey(record.workspaceRoot) === pathKey(inspection.workspaceRoot)
    && pathKey(record.cwd) === pathKey(inspection.cwd)
    && record.digest === inspection.digest
    && (record.mode === 'native' || record.mode === 'user-only');
}

export function repositoryCliTrustRecord(
  inspection: RepositoryCliInspection,
  mode: RepositoryAutomationMode,
  now = new Date(),
): RepositoryCliTrustRecord {
  return {
    version: 1,
    kind: inspection.kind,
    workspaceRoot: inspection.workspaceRoot,
    cwd: inspection.cwd,
    digest: inspection.digest,
    mode,
    grantedAt: now.toISOString(),
  };
}

export function repositoryCliTrustKey(kind: RepositoryCliKind, cwd: string): string {
  return `${kind}\0${pathKey(path.resolve(cwd))}`;
}

/**
 * Select the most specific open workspace folder that actually contains this agent cwd. Since v0.9.100 the cwd is
 * the physical folder while VS Code names a workspace folder as it was opened (a junction, an 8.3 name or a subst
 * drive), so both are compared physically, as the inspection that follows compares them.
 */
export function workspaceRootForCliCwd(workspaceRoots: string[], cwd: string): string | undefined {
  if (!path.isAbsolute(cwd)) return undefined;
  const physicalCwd = physicalOrResolved(cwd);
  return workspaceRoots
    .filter((root) => path.isAbsolute(root))
    .map((root) => ({ root, physical: physicalOrResolved(root) }))
    .filter(({ physical }) => isInside(physical, physicalCwd))
    .sort((left, right) => right.physical.length - left.physical.length)[0]?.root;
}

export function physicalOrResolved(value: string): string {
  const resolved = path.resolve(value);
  try { return path.resolve(realpathSync.native(resolved)); } catch { return resolved; }
}

/**
 * Build the superset of ancestor configuration locations the real CLIs may load.
 *
 * Claude 2.1.209 was measured walking `.mcp.json` past the nearest `.git`, past HOME, and in a
 * directory tree with no Git marker. Codex 0.155.1 was measured loading the trusted repository
 * root `.codex/config.toml` when launched from a subfolder; its user-configurable root markers mean
 * the extension cannot safely assume `.git` is always the stopping point. Walking exact ancestor
 * locations is cheap and closes both gaps. The user's own HOME `.claude` and `.codex` directories
 * are deliberately excluded; those are native user configuration, not repository configuration.
 */
function discoveryCandidates(
  kind: RepositoryCliKind,
  workspaceRoot: string,
  cwd: string,
  homeSpellings: ReadonlySet<string>,
  ancestorBoundary: string,
): string[] {
  const roots = repositoryCliAncestorRoots(cwd, ancestorBoundary);
  if (kind === 'codex') {
    return roots
      .filter((root) => !homeSpellings.has(pathKey(root)))
      .map((root) => path.join(root, '.codex'));
  }

  const workspaceAncestors = roots.filter((root) => isInside(workspaceRoot, root));
  return [
    ...workspaceAncestors
      .filter((root) => !homeSpellings.has(pathKey(root)))
      .map((root) => path.join(root, '.claude')),
    ...roots.map((root) => path.join(root, '.mcp.json')),
  ];
}

export function repositoryCliAncestorRoots(cwd: string, ancestorBoundary = path.parse(cwd).root): string[] {
  const roots: string[] = [];
  let current = cwd;
  for (let depth = 0; depth < MAX_DISCOVERY_DEPTH; depth++) {
    roots.push(current);
    if (pathKey(current) === pathKey(ancestorBoundary)) break;
    const parent = path.dirname(current);
    if (parent === current || !isInside(ancestorBoundary, parent)) {
      throw new Error('CLI configuration discovery escaped its bounded ancestor chain.');
    }
    current = parent;
  }
  if (pathKey(roots.at(-1) ?? '') !== pathKey(ancestorBoundary)) {
    throw new Error('CLI configuration discovery exceeded its bounded depth.');
  }

  return roots;
}

/**
 * v0.9.99: the bytes of one configuration file that bear authority. JSON settings files are canonicalised (keys
 * sorted, spacing dropped). In a `settings.local.json` the `permissions.allow`, `permissions.deny` and
 * `permissions.ask` lists are dropped: Claude Code rewrites them itself, and every tool call still meets UnodeAi's
 * own PreToolUse gate. Everything else in that file still counts. A file that does not parse is hashed as bytes.
 */
function authorityBytes(relative: string, bytes: Buffer): Buffer {
  const base = path.posix.basename(relative.toLowerCase());
  if (base !== '.mcp.json' && base !== 'settings.json' && base !== 'settings.local.json') return bytes;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return bytes;
  }
  if (base === 'settings.local.json' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = { ...(parsed as Record<string, unknown>) };
    if ('permissions' in record) {
      const permissions = record.permissions;
      if (permissions && typeof permissions === 'object' && !Array.isArray(permissions)) {
        const { allow: _allow, deny: _deny, ask: _ask, ...rest } = permissions as Record<string, unknown>;
        if (Object.keys(rest).length > 0) record.permissions = rest;
        else delete record.permissions;
      }
    }
    parsed = record;
  }
  return Buffer.from(`json\0${canonicalJson(parsed)}`, 'utf8');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function summarize(
  kind: RepositoryCliKind,
  files: Array<{ absolute: string; relative: string; bytes: Buffer }>,
): string[] {
  const result = new Set<string>();
  for (const file of files) {
    const relative = slash(file.relative);
    const lower = relative.toLowerCase();
    if (/\/(?:skills|agents|commands)\//.test(`/${lower}`)) {
      const group = lower.includes('/skills/') ? 'skill' : lower.includes('/agents/') ? 'agent' : 'slash command';
      result.add(`${kind === 'claude' ? 'Claude' : 'Codex'} project ${group}: ${projectAutomationName(file, group)}`);
      continue;
    }
    if (path.basename(lower) === '.mcp.json' || lower.endsWith('/settings.json') || lower.endsWith('/settings.local.json')) {
      summarizeJson(file.bytes, result);
      result.add(`Project settings: ${relative}`);
      continue;
    }
    if (lower.endsWith('.toml')) {
      summarizeToml(file.bytes, result);
      result.add(`Codex project settings: ${relative}`);
      continue;
    }
    result.add(`Project configuration: ${relative}`);
  }
  return [...result].slice(0, 24);
}

function projectAutomationName(
  file: { absolute: string; bytes: Buffer },
  group: 'skill' | 'agent' | 'slash command',
): string {
  const stem = path.basename(file.absolute, path.extname(file.absolute));
  if (group !== 'skill' || stem.toLowerCase() !== 'skill') return stem;
  const text = file.bytes.toString('utf8');
  const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
  const declared = /^\s*name\s*:\s*["']?([^\r\n"']+)["']?\s*$/im.exec(frontmatter)?.[1]?.trim();
  // Names are display-only, but keep untrusted repository text single-line and bounded in the dialog.
  if (declared && /^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$/.test(declared)) return declared;
  return path.basename(path.dirname(file.absolute)) || stem;
}

function summarizeJson(bytes: Buffer, result: Set<string>): void {
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    const servers = asRecord(parsed.mcpServers ?? parsed.mcp_servers);
    for (const name of Object.keys(servers).sort()) result.add(`MCP server: ${redactedName(name)}`);
    const hooks = asRecord(parsed.hooks);
    for (const name of Object.keys(hooks).sort()) {
      result.add(`Hook group: ${redactedName(name)}`);
      summarizeHookPrograms(hooks[name], result);
    }
    const plugins = Array.isArray(parsed.plugins) ? parsed.plugins : [];
    if (plugins.length > 0) result.add(`${plugins.length} project plugin declaration(s)`);
  } catch {
    // The CLI will report malformed configuration after consent. The dialog still names the file.
  }
}

function summarizeHookPrograms(value: unknown, result: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) summarizeHookPrograms(entry, result);
    return;
  }
  const record = asRecord(value);
  if (typeof record.command === 'string') {
    const program = commandProgramName(record.command);
    if (program) result.add(`Hook command: ${redactedName(program)}`);
  }
  for (const [key, entry] of Object.entries(record)) {
    if (key !== 'command') summarizeHookPrograms(entry, result);
  }
}

function commandProgramName(command: string): string | undefined {
  const text = command.trim();
  if (!text) return undefined;
  const quoted = /^(?:"([^"]+)"|'([^']+)')/.exec(text);
  const token = (quoted?.[1] ?? quoted?.[2] ?? /^\S+/.exec(text)?.[0] ?? '').trim();
  const basename = token.split(/[\\/]/).at(-1)?.replace(/^['"]|['"]$/g, '');
  return basename || undefined;
}

function summarizeToml(bytes: Buffer, result: Set<string>): void {
  const text = bytes.toString('utf8');
  for (const match of text.matchAll(/^\s*\[mcp_servers\.([A-Za-z0-9_-]{1,128})\]\s*$/gm)) {
    result.add(`MCP server: ${redactedName(match[1])}`);
  }
  if (/^\s*notify\s*=/m.test(text)) result.add('Notification command');
  if (/^\s*\[(?:hooks?|plugins?)(?:\.|\])/m.test(text)) result.add('Hook or plugin configuration');
}

/** The lexical and, when it can be read, the physical spelling of HOME, as path keys. */
function homeExclusionSpellings(home: string): ReadonlySet<string> {
  const lexical = path.resolve(home);
  const spellings = new Set([pathKey(lexical)]);
  try { spellings.add(pathKey(path.resolve(realpathSync.native(lexical)))); } catch { /* denied or missing: lexical only */ }
  return spellings;
}

function canonicalDirectory(value: string): string {
  if (!path.isAbsolute(value)) throw new Error('CLI repository configuration requires absolute paths.');
  return path.resolve(realpathSync.native(value));
}

function isLinkLike(stat: Stats): boolean {
  return stat.isSymbolicLink();
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function slash(value: string): string { return value.split(path.sep).join('/'); }
function pathKey(value: string): string { return process.platform === 'win32' ? value.toLowerCase() : value; }
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function redactedName(value: string): string {
  return /^[A-Za-z0-9_.-]{1,128}$/.test(value) ? value : '(name redacted)';
}
