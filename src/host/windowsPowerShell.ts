/*---------------------------------------------------------------------------------------------
 * v0.9.97: one bounded run of Windows PowerShell with a fixed script.
 *
 * The host asks Windows itself for facts it cannot read from Node (publisher signatures, the process list). The
 * program is the system's own `powershell.exe`, found from `SystemRoot`, never from PATH or the current folder, and
 * refused when it lies inside a workspace or a worktree. The fixed script goes through stdin, without a script file.
 * Job input travels only through one base64 environment variable, keeping paths out of the command line and intact
 * across code pages. The environment allowlist prevents a user or project PSModulePath from shadowing system modules.
 *--------------------------------------------------------------------------------------------*/

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { samePath } from '../backend/folderAccess';
import { killProcessTree } from '../backend/processTree';
import { WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE } from './windowsPowerShellModulePath';
import {
  resolveHostExecutable,
  type HostExecutableResolutionOptions,
} from '../security/HostExecutableResolver';

export const WINDOWS_POWERSHELL_ARGS = Object.freeze(['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', '-'] as const);

/** A drive-letter Windows folder directly below the drive root, as `SystemRoot` always is (`C:\Windows`). */
export const SYSTEM_ROOT_PATTERN = /^[A-Za-z]:\\[^\\/:*?"<>|]+$/;

/** How much of stderr is kept. It is a diagnostic only and never decides anything. */
export const WINDOWS_POWERSHELL_STDERR_LIMIT = 2 * 1024;

/** The environment names the runner sets itself; an input variable may not take one of them. */
const FIXED_ENVIRONMENT_NAMES = ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PSModulePath'] as const;

function frameFixedScript(script: string): Buffer {
  // The redirected Windows PowerShell console decodes stdin in its input code page. ASCII is invariant there.
  if (!/^[\t\r\n -~]+$/.test(script) || /\r(?!\n)/.test(script)) {
    throw new TypeError('Windows PowerShell was not started: the fixed script must use ASCII and LF or CRLF.');
  }
  // Submit one dot-sourced block so statements share scope and keep their error flow. The last blank line
  // submits the block. The tail preserves the status of a final non-terminating error.
  return Buffer.from(WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE + '\n. {\n'
    + script + (script.endsWith('\n') ? '' : '\n') + 'exit ([int](-not $?))\n}\n\n', 'ascii');
}

export interface WindowsPowerShellBinding {
  readonly executable: string;
  readonly stdinSha256: string;
}

const stdinDigest = (stdin: Buffer) => createHash('sha256').update(stdin).digest('hex');

export function bindWindowsPowerShell(executable: string, script: string): WindowsPowerShellBinding {
  return Object.freeze({ executable, stdinSha256: stdinDigest(frameFixedScript(script)) });
}

/** Approval text only. A single trailing comment keeps every launch visible in a multi-stage operation. */
export function windowsPowerShellCommand(first: WindowsPowerShellBinding, ...rest: WindowsPowerShellBinding[]): string {
  const launches = [first, ...rest];
  const commands = launches.map(({ executable }) => `& "${executable.replace(/"/g, '""')}" ${WINDOWS_POWERSHELL_ARGS.join(' ')}`);
  return commands.join('; ') + ' # stdin-sha256=' + launches.map(launch => launch.stdinSha256).join(',');
}

/** `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. */
export function windowsPowerShellPath(systemRoot: string): string {
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** The system modules folder, the only `PSModulePath` the script sees. */
export function windowsPowerShellModulePath(systemRoot: string): string {
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
}

/** The complete environment of a run: these six names and nothing else. */
export function windowsPowerShellEnvironment(
  systemRoot: string,
  tmp: string,
  inputVariable: string,
  input: string,
): Record<string, string> {
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    TEMP: tmp,
    TMP: tmp,
    PSModulePath: windowsPowerShellModulePath(systemRoot),
    [inputVariable]: input,
  };
}

export interface WindowsPowerShellRequest {
  /** Fixed source text. Job inputs belong in the environment variable. */
  script: string;
  /** The one variable that carries the input, for example `UNODE_AC_INPUT`. */
  inputVariable: string;
  /** The input, base64. */
  input: string;
  /** The longest input this caller allows, in characters; a longer one is not run. */
  maxInputChars: number;
  /** A folder the caller owns: the run's working folder. */
  cwd: string;
  /** A folder the caller owns: TEMP and TMP. */
  tmp: string;
  /** The run is stopped, with its process tree, after this long. */
  timeoutMs: number;
  /** More stdout than this stops the run. */
  maxStdoutBytes: number;
  /** PowerShell inside one of these is refused. */
  workspaceRoots?: readonly string[];
  worktreeRoots?: readonly string[];
}

/**
 * Why a run gave no answer. `not-found`: not Windows, no valid `SystemRoot`, or no usable `powershell.exe` there.
 * `approval-changed`: the executable or script differs from the approved launch.
 * `spawn-failed`: Windows did not start it. `timeout` and `output-limit`: it was stopped, with its process tree.
 */
export type WindowsPowerShellUnavailableReason = 'not-found' | 'approval-changed' | 'spawn-failed' | 'timeout' | 'output-limit';

export type WindowsPowerShellRunResult =
  | {
    status: 'exited';
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    /** At most `WINDOWS_POWERSHELL_STDERR_LIMIT` bytes of stderr, as a diagnostic. */
    stderr: string;
  }
  | { status: 'unavailable'; reason: WindowsPowerShellUnavailableReason; detail: string; stderr: string };

type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** The host facts a run needs. Production uses the defaults; tests replace each one. */
export interface WindowsPowerShellDeps {
  platform?: NodeJS.Platform;
  /** Where `SystemRoot` is read from. */
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnFunction;
  resolveExecutable?: (command: string, options: HostExecutableResolutionOptions) => string;
  /** Stops the run's process tree; `killProcessTree` by default. */
  killTree?: (proc: ChildProcess) => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export type WindowsPowerShellDocumentRequest = Omit<WindowsPowerShellRequest, 'timeoutMs'> & {
  signal: AbortSignal;
  /** The executable and exact stdin bytes identified in the command approval. */
  binding?: WindowsPowerShellBinding;
  /** The helper's process number, reported once after launch (for the caller's cleanup record). */
  onSpawn?: (pid: number) => void;
  /**
   * The helper holds an interactive application that only it can close safely. The host never signals it: an abort
   * after launch is ignored (the caller asks the helper to stop by its own marker) and an output overflow only stops
   * collecting output until the helper exits by itself.
   */
  helperClosesApplication?: true;
};
export type WindowsPowerShellDocumentResult = WindowsPowerShellRunResult | {
  status: 'stopped'; reason: 'cancelled' | 'output-limit'; helper: 'not-started' | 'stopped' | 'unconfirmed';
  stdout: string; stderr: string;
};
export interface WindowsPowerShellDocumentDeps extends WindowsPowerShellDeps {
  /** Only the owned PowerShell helper, never its Office descendants or another application. */
  killHelper?: (proc: ChildProcess) => boolean;
}
type CommonRequest = Omit<WindowsPowerShellRequest, 'timeoutMs'> & Pick<WindowsPowerShellDocumentRequest, 'binding'>;
type RunMode = { kind: 'probe'; timeoutMs: number } | { kind: 'document'; signal: AbortSignal };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const INPUT_VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * `SystemRoot` from the environment. On Windows the name is matched without case, as Windows does; two spellings
 * with different values are refused rather than guessed between.
 */
function systemRootOf(env: NodeJS.ProcessEnv): string | undefined {
  const values = new Set(Object.keys(env)
    .filter((name) => name.toLowerCase() === 'systemroot')
    .map((name) => env[name])
    .filter((value): value is string => typeof value === 'string'));
  return values.size === 1 ? [...values][0] : undefined;
}

/** A request the caller built wrongly is refused before anything runs. */
function requestProblem(request: CommonRequest, mode: RunMode): string | undefined {
  if (!INPUT_VARIABLE.test(request.inputVariable)
    || FIXED_ENVIRONMENT_NAMES.some((name) => name.toLowerCase() === request.inputVariable.toLowerCase())) {
    return `the input variable name "${request.inputVariable}" is not allowed`;
  }
  if (!BASE64.test(request.input)) return 'the input is not base64';
  for (const [name, folder] of [['working folder', request.cwd], ['temporary folder', request.tmp]] as const) {
    if (typeof folder !== 'string' || !path.win32.isAbsolute(folder) || /[\0\r\n]/.test(folder)) {
      return `the ${name} is not an absolute Windows path`;
    }
  }
  if ((mode.kind === 'probe' && !(mode.timeoutMs > 0)) || !(request.maxStdoutBytes > 0) || !(request.maxInputChars > 0)) {
    return 'the run has no bounds';
  }
  return undefined;
}

/**
 * Run the fixed script once. Resolves with what PowerShell printed and how it exited, or with `unavailable`; it never
 * rejects. A request built wrongly (no bounds, an input over the caller's limit, a relative folder) throws a
 * `TypeError` before anything starts, because it is a defect of the caller rather than a fact about this computer.
 */
export function runWindowsPowerShell(
  request: WindowsPowerShellRequest,
  deps: WindowsPowerShellDeps = {},
): Promise<WindowsPowerShellRunResult> {
  return runFixedPowerShell(request, deps, { kind: 'probe', timeoutMs: request.timeoutMs });
}

/** A document helper has no kill deadline. Its caller owns foreground/background waiting and app cleanup. */
export function runDocumentWindowsPowerShell(request: WindowsPowerShellDocumentRequest,
  deps: WindowsPowerShellDocumentDeps = {}): Promise<WindowsPowerShellDocumentResult> {
  return runFixedPowerShell(request, deps, { kind: 'document', signal: request.signal });
}

function runFixedPowerShell(request: CommonRequest, deps: WindowsPowerShellDeps, mode: { kind: 'probe'; timeoutMs: number }): Promise<WindowsPowerShellRunResult>;
function runFixedPowerShell(request: CommonRequest, deps: WindowsPowerShellDocumentDeps, mode: { kind: 'document'; signal: AbortSignal }): Promise<WindowsPowerShellDocumentResult>;
function runFixedPowerShell(request: CommonRequest, deps: WindowsPowerShellDocumentDeps, mode: RunMode): Promise<WindowsPowerShellDocumentResult> {
  const problem = requestProblem(request, mode);
  if (problem) throw new TypeError(`Windows PowerShell was not started: ${problem}.`);
  if (request.input.length > request.maxInputChars) {
    throw new TypeError(`Windows PowerShell was not started: the input is ${request.input.length} characters, over the limit of ${request.maxInputChars}.`);
  }
  if (mode.kind === 'document' && mode.signal.aborted) return Promise.resolve({ status: 'stopped', reason: 'cancelled', helper: 'not-started', stdout: '', stderr: '' });
  const platform = deps.platform ?? process.platform;
  const unavailable = (reason: WindowsPowerShellUnavailableReason, detail: string, stderr = ''): WindowsPowerShellRunResult =>
    ({ status: 'unavailable', reason, detail, stderr });
  if (platform !== 'win32') return Promise.resolve(unavailable('not-found', 'Windows PowerShell exists only on Windows'));
  const systemRoot = systemRootOf(deps.env ?? process.env);
  if (systemRoot === undefined || !SYSTEM_ROOT_PATTERN.test(systemRoot)) {
    return Promise.resolve(unavailable('not-found', 'SystemRoot is missing or is not a folder directly below a drive root'));
  }
  const resolveExecutable = deps.resolveExecutable ?? resolveHostExecutable;
  let executable: string;
  try {
    executable = resolveExecutable(windowsPowerShellPath(systemRoot), {
      platform: 'win32',
      env: {},
      workspaceRoots: request.workspaceRoots ?? [],
      worktreeRoots: request.worktreeRoots ?? [],
    });
  } catch (error) {
    return Promise.resolve(unavailable('not-found', error instanceof Error ? error.message : String(error)));
  }

  const stdin = frameFixedScript(request.script);
  if (request.binding && (!samePath(executable, request.binding.executable) || stdinDigest(stdin) !== request.binding.stdinSha256)) {
    return Promise.resolve(unavailable('approval-changed', 'The approved PowerShell executable or script changed.'));
  }

  const spawn = deps.spawn ?? (nodeSpawn as SpawnFunction);
  const killTree = deps.killTree ?? ((proc: ChildProcess) => killProcessTree(proc));
  const killHelper = deps.killHelper ?? ((proc: ChildProcess) => proc.kill());
  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const env = windowsPowerShellEnvironment(systemRoot, request.tmp, request.inputVariable, request.input);

  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    let exited = false;
    let stopping: 'cancelled' | 'output-limit' | undefined;
    let timer: unknown;
    let proc: ChildProcess;
    try {
      proc = spawn(executable, WINDOWS_POWERSHELL_ARGS, {
        cwd: request.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      resolve(unavailable('spawn-failed', error instanceof Error ? error.message : String(error)));
      return;
    }
    const helperClosesApplication = mode.kind === 'document' && (request as WindowsPowerShellDocumentRequest).helperClosesApplication === true;
    const stderrText = () => Buffer.concat(stderr).toString('utf8');
    // A process can exit before its pipes close; its number may then be another process's, so it is not signalled.
    const stopped = (helper: 'stopped' | 'unconfirmed'): WindowsPowerShellDocumentResult => ({ status: 'stopped',
      reason: stopping ?? 'cancelled', helper, stdout: Buffer.concat(stdout).toString('utf8'), stderr: stderrText() });
    const stop = (reason: 'cancelled' | 'output-limit') => {
      if (mode.kind === 'probe') { if (!exited) killTree(proc); return; }
      if (settled || stopping) return;
      if (helperClosesApplication) { if (reason === 'output-limit') stopping = reason; return; }
      stopping = reason;
      if (exited) { finish(stopped('stopped')); return; }
      try { if (!killHelper(proc)) finish(stopped('unconfirmed')); }
      catch { finish(stopped('unconfirmed')); }
      // A successful signal request is not termination evidence; wait for this owned helper's exit/close.
    };
    const onAbort = () => stop('cancelled');
    if (mode.kind === 'probe') timer = setTimer(() => {
      if (settled) return;
      stop('cancelled');
      finish(unavailable('timeout', `Windows PowerShell did not finish within ${Math.round(mode.timeoutMs / 1000)} seconds`, stderrText()));
    }, mode.timeoutMs);
    function finish(result: WindowsPowerShellDocumentResult): void {
      if (settled) return;
      settled = true;
      if (mode.kind === 'probe') clearTimer(timer);
      else mode.signal.removeEventListener('abort', onAbort);
      resolve(result);
    }
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > request.maxStdoutBytes) {
        stop('output-limit');
        if (mode.kind === 'probe') finish(unavailable('output-limit', `Windows PowerShell wrote more than ${request.maxStdoutBytes} bytes`, stderrText()));
        return;
      }
      stdout.push(chunk);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= WINDOWS_POWERSHELL_STDERR_LIMIT) return;
      const kept = chunk.subarray(0, WINDOWS_POWERSHELL_STDERR_LIMIT - stderrBytes);
      stderr.push(kept);
      stderrBytes += kept.length;
    });
    proc.once('exit', () => { exited = true; if (mode.kind === 'document' && stopping) finish(stopped('stopped')); });
    proc.once('error', (error: NodeJS.ErrnoException) => {
      finish(mode.kind === 'document' && stopping ? stopped('unconfirmed')
        : unavailable(error.code === 'ENOENT' ? 'not-found' : 'spawn-failed', error.message, stderrText()));
    });
    // 'exit' does not guarantee that the pipes have drained; 'close' does.
    proc.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish(mode.kind === 'document' && stopping ? stopped('stopped')
        : { status: 'exited', code, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: stderrText() });
    });
    const input = proc.stdin;
    // PowerShell can exit before reading its input. The child events still decide the outcome.
    const closeInput = () => input?.destroy();
    input?.on('error', closeInput);
    if (mode.kind === 'document') {
      mode.signal.addEventListener('abort', onAbort, { once: true });
      if (Number.isSafeInteger(proc.pid) && proc.pid! > 0) {
        try { (request as WindowsPowerShellDocumentRequest).onSpawn?.(proc.pid!); } catch { /* A record failure never changes the run. */ }
      }
      if (mode.signal.aborted) onAbort();
    }
    if (input && !input.destroyed) {
      try { input.end(stdin); } catch { closeInput(); }
    }
  });
}
