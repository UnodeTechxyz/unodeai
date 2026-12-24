import { afterAll, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type * as cp from 'node:child_process';
import { samePath } from '../../backend/folderAccess';
import { isPathStrictlyInside } from '../../backend/pathContainment';

// Each activated test file has its own Vitest module graph. No installed CLI is a permissible child.
const state = vi.hoisted(() => ({
  base: '', fake: undefined as undefined | {
    executable: string;
    args: () => string[];
    started?: (argv: string[], child: cp.ChildProcess, cwd: cp.SpawnOptions['cwd']) => void;
  },
  record: undefined as undefined | ((method: string, command: string, argv: readonly string[]) => void),
  fixtureCommand: undefined as undefined | { command: string; cwd: string },
  discoverable: [] as string[],
  violations: [] as string[],
}));

export function configureActivatedCli(fake?: typeof state.fake, record?: typeof state.record): void {
  state.fake = fake;
  state.record = record;
}

export function setActivatedDiscoveredPrograms(programs: string[]): void {
  state.discoverable = programs;
}

/** A flow that deliberately tests a real, fixture-local project check can name that exact shell command. */
export function allowActivatedFixtureCommand(command: string, cwd: string): void {
  if (!state.base || !isPathStrictlyInside(state.base, cwd)) throw new Error('Check must run in the activation fixture');
  state.fixtureCommand = { command, cwd };
}

export function isolateActivatedCli(base: string): void {
  state.base = base;
  const home = path.join(base, 'home');
  // Windows resolves the known folders through USERPROFILE, not just the env variables.
  const local = process.platform === 'win32' ? path.join(home, 'AppData', 'Local') : path.join(home, 'local');
  const roaming = process.platform === 'win32' ? path.join(home, 'AppData', 'Roaming') : path.join(home, 'roaming');
  for (const [name, folder] of Object.entries({
    HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: roaming,
    CODEX_HOME: path.join(home, 'codex'), CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'),
  })) {
    fs.mkdirSync(folder, { recursive: true });
    vi.stubEnv(name, folder);
  }
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'UNODE_API_KEY', 'ROAM_API_KEY', 'OPENROUTER_API_KEY']) {
    vi.stubEnv(name, undefined);
  }
  // A fixture-local npm check must not use the person's npm configuration/cache or contact a registry.
  for (const name of ['userconfig', 'globalconfig']) {
    const file = path.join(home, name + '.npmrc');
    fs.writeFileSync(file, '');
    vi.stubEnv('npm_config_' + name, file);
  }
  for (const [name, value] of Object.entries({ cache: path.join(home, 'npm-cache'), offline: 'true', update_notifier: 'false', audit: 'false', fund: 'false' })) {
    vi.stubEnv('npm_config_' + name, value);
  }
}

// Run discovery against fixture paths alone. Host PATH/npm/editor installs cannot change a flow.
const discoveryFs = {
  executableIdentity: (file: string) => state.discoverable.find(program => samePath(program, file)),
  exists: (file: string) => state.discoverable.some(program => samePath(program, file)),
  readDir: () => [] as string[],
};
vi.mock('../../backend/codexCliPath', async (original) => {
  const actual = await original<typeof import('../../backend/codexCliPath')>();
  return { ...actual, discoverCodexCliCandidates: (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) =>
    actual.discoverCodexCliCandidates(env, platform, discoveryFs) };
});
vi.mock('../../backend/cliRuntime', async (original) => {
  const actual = await original<typeof import('../../backend/cliRuntime')>();
  return {
    ...actual,
    discoverClaudeCliCandidates: (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) =>
      actual.discoverClaudeCliCandidates(env, platform, discoveryFs),
    discoverCodexExtensionCandidates: (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) =>
      actual.discoverCodexExtensionCandidates(env, platform, discoveryFs),
    resolveClaudeCliLaunch: (configured: string, resolve: (command: string) => string, platform?: NodeJS.Platform) =>
      actual.resolveClaudeCliLaunch(configured, (command) => {
        // With no configured program the real resolver would search the host PATH for claude.cmd/claude.
        if (!configured.trim()) throw new Error('No Claude CLI is installed in the activation fixture');
        return resolve(command);
      }, platform),
  };
});
vi.mock('../../security/RepositoryCliConfig', async (original) => {
  const actual = await original<typeof import('../../security/RepositoryCliConfig')>();
  return {
    ...actual,
    inspectRepositoryCliLaunch: (kind: 'claude' | 'codex', workspaceRoot: string, cwd: string,
      options: import('../../security/RepositoryCliConfig').RepositoryCliInspectionOptions) => {
      if (!state.base) throw new Error('Activated CLI fixture has no discovery boundary');
      return actual.inspectRepositoryCliLaunch(kind, workspaceRoot, cwd, {
        ...options, homeDirectory: path.join(state.base, 'home'), ancestorBoundary: state.base,
      });
    },
  };
});

function refuse(command: string): never {
  const message = `Activated flow refused unexpected process start: ${command}`;
  state.violations.push(message);
  throw new Error(message);
}

// Non-CLI host helpers needed by activation (process identity/stop, clock, and local Git/office facts).
// Deny unknown programs, even renamed CLIs; do not forward arbitrary shell commands or CLI launchers.
const hostHelpers = new Set(['powershell', 'taskkill', 'ps', 'sysctl', 'reg', 'git']);
function guard(method: string, command: string, args: unknown[]): void {
  const program = command.replace(/^"|"$/g, '');
  const argv = Array.isArray(args[0]) ? args[0].map(String) : [];
  state.record?.(method, command, argv);
  const options = (Array.isArray(args[0]) ? args[1] : args[0]) as { shell?: unknown; cwd?: string } | undefined;
  const name = path.basename(program).replace(/\.exe$/i, '').toLowerCase();
  const nodeFixture = path.isAbsolute(program) && samePath(process.execPath, program)
    && argv.length > 0 && path.isAbsolute(argv[0])
    && samePath(path.join(process.cwd(), 'src', 'mcp', '__tests__', 'fixtures', 'stdio-mcp-server.cjs'), argv[0]);
  const fixture = state.fixtureCommand;
  if (method === 'spawn' && fixture && command === fixture.command && options?.shell
      && options.cwd && samePath(options.cwd, fixture.cwd) && argv.length === 0) return;
  if (method === 'exec' || method === 'execSync' || method === 'fork' || options?.shell
      || (!hostHelpers.has(name) && !nodeFixture)
      || argv.some((arg) => /^(?:app-server|stream-json|auth|login)$/.test(arg))) refuse(command);
}

function guardedChildProcess(actual: typeof cp): typeof cp {
  const spawn = ((command: string, args?: readonly string[] | object, options?: object) => {
    const fake = state.fake;
    if (fake && path.isAbsolute(command.replace(/^"|"$/g, ''))
        && samePath(fake.executable, command.replace(/^"|"$/g, ''))) {
      const argv = Array.isArray(args) ? [...args] : [];
      state.record?.('spawn', command, argv);
      const spawnOptions: cp.SpawnOptions = { ...(Array.isArray(args) ? options : args), shell: false };
      const child = actual.spawn(process.execPath, [...fake.args(), ...argv], spawnOptions);
      fake.started?.(argv, child, spawnOptions.cwd);
      return child;
    }
    guard('spawn', command, [args, options]);
    return (actual.spawn as any)(command, args, options);
  }) as typeof actual.spawn;
  const wrap = (method: 'exec' | 'execFile' | 'fork' | 'spawnSync' | 'execSync' | 'execFileSync') => {
    const original = actual[method] as any;
    const wrapped = (command: string, ...args: unknown[]) => { guard(method, command, args); return original(command, ...args); };
    const custom = original[promisify.custom];
    if (custom) (wrapped as any)[promisify.custom] = (command: string, ...args: unknown[]) => {
      guard(method, command, args); return custom(command, ...args);
    };
    return wrapped;
  };
  const replaced = { spawn, exec: wrap('exec'), execFile: wrap('execFile'), fork: wrap('fork'),
    spawnSync: wrap('spawnSync'), execSync: wrap('execSync'), execFileSync: wrap('execFileSync') };
  return { ...actual, ...replaced, default: { ...actual, ...replaced } } as unknown as typeof cp;
}
vi.mock('child_process', async (original) => guardedChildProcess(await original<typeof cp>()));
vi.mock('node:child_process', async (original) => guardedChildProcess(await original<typeof cp>()));

// A start can be caught by the production error path; still fail the suite rather than silently accept it.
afterAll(() => {
  vi.unstubAllEnvs();
  expect(state.violations).toEqual([]);
});

/** Exercise the actual mocked exports without leaving an expected violation in the suite's ledger. */
export async function proveActivatedCliGuard(base: string): Promise<void> {
  const plain = await import('child_process');
  const node = await import('node:child_process');
  for (const module of [plain, node]) {
    for (const attempted of [
      // Use the fixture's actual local app-data root so the guard checks the managed store on either platform.
      path.join(process.env.LOCALAPPDATA!, 'UnodeAi', 'cli-store', 'instances', 'fixture', 'versions', 'fixture', 'bin', 'codex.exe'),
      path.join(base, 'not-the-configured-fake', 'claude.exe'),
      path.join(base, 'not-the-configured-fake', 'renamed-cli.exe'),
      path.join(base, 'not-the-configured-fake', 'claude.cmd'),
    ]) {
      const message = `Activated flow refused unexpected process start: ${attempted}`;
      for (const start of [
        () => module.spawn(attempted, ['--version']),
        () => module.spawnSync(attempted, ['--version']),
        () => module.execFile(attempted, ['--version']),
        () => module.execFileSync(attempted, ['--version']),
        () => promisify(module.execFile)(attempted, ['--version']),
        () => module.exec(attempted),
        () => module.execSync(attempted),
        () => module.fork(attempted),
      ]) {
        expect(start).toThrow(message);
        expect(state.violations.pop()).toBe(message);
      }
    }
  }
}
