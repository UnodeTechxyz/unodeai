import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { terminateChildProcessTree, treeSeenStopped } from '../backend/processTree';
import type { CliRuntimeProvider } from '../backend/cliRuntime';
import type { CliSpawn, ResolvedCliStart } from '../host/cliRuntimeResolver';
import { SUGGESTION_SYSTEM_PROMPT } from './ReplySuggestionInput';
import type { TurnUsage } from '../backend/AgentBackend';

const CODEX_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'hooks', 'computer_use', 'browser_use',
  'browser_use_external', 'image_generation', 'multi_agent_v2', 'multi_agent', 'js_repl', 'goals',
  'sleep_tool', 'code_mode_host', 'tool_search',
];

export function replySuggestionInvocation(provider: CliRuntimeProvider, transcript: string, systemPrompt = SUGGESTION_SYSTEM_PROMPT) {
  if (provider === 'claude-cli') return {
    argv: ['--print', '--input-format', 'text', '--output-format', 'json',
      '--safe-mode', '--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
      '--permission-prompts', 'none', '--no-chrome', '--no-session-persistence', '--prompt-suggestions', 'false',
      '--model', 'haiku', '--system-prompt', systemPrompt],
    stdin: transcript,
  };
  return {
    argv: ['--no-daemon', '-a', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      '--skip-git-repo-check', '--sandbox', 'read-only', '--no-subagents', '--color', 'never', '--json',
      '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
      ...CODEX_DISABLED_FEATURES.flatMap(feature => ['--disable', feature]), '-'],
    stdin: `${systemPrompt}\n\n${transcript}`,
  };
}

const PROCESS_ENV = new Set([
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
]);

export function replySuggestionCliEnvironment(provider: CliRuntimeProvider, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cliHome = provider === 'claude-cli' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  return Object.fromEntries(Object.entries(env).filter(([key]) => {
    const name = process.platform === 'win32' ? key.toUpperCase() : key;
    return PROCESS_ENV.has(name) || name === cliHome;
  }));
}

function resultText(provider: CliRuntimeProvider, stdout: string, onUsage?: (usage: TurnUsage) => void): string {
  const reportUsage = (usage: { input_tokens?: unknown; output_tokens?: unknown; cached_input_tokens?: unknown } | undefined) => {
    const input = usage?.input_tokens, output = usage?.output_tokens, cached = usage?.cached_input_tokens;
    if (onUsage && typeof input === 'number' && Number.isSafeInteger(input) && input >= 0
      && typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) {
      onUsage({ inputTokens: input, outputTokens: output, usageBasis: 'reported',
        ...(typeof cached === 'number' && Number.isSafeInteger(cached) && cached >= 0 ? { cachedInputTokens: Math.min(cached, input) } : {}) });
    }
  };
  if (provider === 'claude-cli') {
    const data = JSON.parse(stdout);
    if (data?.type === 'result') {
      const usage = data.usage;
      if (usage && [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0]
        .every(value => Number.isSafeInteger(value) && value >= 0)) {
        reportUsage({ input_tokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
          cached_input_tokens: usage.cache_read_input_tokens, output_tokens: usage.output_tokens });
      }
    }
    if (data?.type === 'result' && data.subtype === 'success' && data.is_error === false
      && typeof data.result === 'string') return data.result;
    throw new Error('Claude CLI returned no successful result');
  }
  let text: string | undefined;
  let completed = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event?.type === 'turn.failed') throw new Error('Codex CLI turn failed');
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message'
      && typeof event.item.text === 'string') text = event.item.text;
    if (event?.type === 'turn.completed') {
      completed = true;
      reportUsage(event.usage);
    }
  }
  if (!completed) throw new Error('Codex CLI returned no successful result');
  return text ?? '';
}

function assertOutsideGit(folder: string): void {
  for (let cursor = folder; ; cursor = path.dirname(cursor)) {
    if (existsSync(path.join(cursor, '.git')) || ['HEAD', 'objects', 'refs'].every(name => existsSync(path.join(cursor, name)))) {
      throw new Error('The CLI suggestion folder is inside a Git repository');
    }
    if (path.dirname(cursor) === cursor) return;
  }
}

interface CliSuggestionRun {
  provider: CliRuntimeProvider;
  transcript: string;
  systemPrompt?: string;
  signal: AbortSignal;
  /** Recheck authority and reserve the parent budget immediately before spawn. */
  admit(executable: string): boolean;
  onSpawn(): void;
  onUsage?(usage: TurnUsage): void;
}

interface CliSuggestionHost {
  start(spawn: CliSpawn): Promise<ResolvedCliStart>;
  neutralParent(): string;
  env: NodeJS.ProcessEnv;
  spawn?: typeof spawnProcess;
  terminate?: typeof terminateChildProcessTree;
}

/** One child with bounded input/output and no shell. Cleanup can finish after the caller's deadline. */
export async function runReplySuggestionCli(request: CliSuggestionRun, host: CliSuggestionHost): Promise<string> {
  const startedAt = performance.now();
  const localMs = 3_000;
  const totalMs = 20_000;
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort(request.signal.reason);
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  let stopWaiting!: () => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    stopWaiting = () => reject(signal.reason);
    if (signal.aborted) stopWaiting();
    else signal.addEventListener('abort', stopWaiting, { once: true });
  });
  const localTimer = setTimeout(() => controller.abort(new Error('CLI preparation timed out')), localMs);
  const totalTimer = setTimeout(() => controller.abort(new Error('CLI suggestion timed out')), totalMs);
  const run = async () => {
    let cwd: string | undefined;
    let output: Promise<string> | undefined;
    let started: ResolvedCliStart | undefined;
    let leaseReleasable = true;
    try {
      signal.throwIfAborted();
      const parent = host.neutralParent();
      assertOutsideGit(parent);
      cwd = mkdtempSync(path.join(parent, 'reply-'));
      const invocation = replySuggestionInvocation(request.provider, request.transcript, request.systemPrompt);
      const env = replySuggestionCliEnvironment(request.provider, host.env);
      started = await host.start(async program => {
        if (program.shell) throw new Error('CLI suggestions require a native launch');
        const launch = program.codexLaunch ? await program.codexLaunch(invocation.argv, env)
          : { executable: program.executable, args: invocation.argv };
        signal.throwIfAborted();
        if (performance.now() - startedAt >= localMs) throw new Error('CLI preparation timed out');
        if (!request.admit(program.executable)) throw new Error('CLI suggestion was refused before spawn');
        const child = (host.spawn ?? spawnProcess)(launch.executable, launch.args, {
          cwd, env, shell: false, stdio: 'pipe', windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
        output = readChild(child, request.provider, signal, host.terminate ?? terminateChildProcessTree,
          reason => controller.abort(reason), confirmed => { leaseReleasable = confirmed; }, request.onUsage);
        output.catch(() => undefined);
        // Node assigns the pid only when the OS accepted the spawn. Charge it before a cancellation can close the unit.
        if (child.pid !== undefined) request.onSpawn();
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject);
          child.once('spawn', () => {
            clearTimeout(localTimer);
            if (!signal.aborted) child.stdin.end(invocation.stdin, 'utf8');
            resolve();
          });
        });
        return child;
      });
      const text = await output!;
      signal.throwIfAborted();
      if (performance.now() - startedAt >= totalMs) throw new Error('CLI suggestion timed out');
      return text;
    } finally {
      if (output) await output.catch(() => undefined);
      if (leaseReleasable) started?.release();
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    }
  };
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(localTimer);
    clearTimeout(totalTimer);
    request.signal.removeEventListener('abort', abort);
    signal.removeEventListener('abort', stopWaiting);
  }
}

function readChild(child: ChildProcessWithoutNullStreams, provider: CliRuntimeProvider, signal: AbortSignal,
  terminate: typeof terminateChildProcessTree, fail: (error: Error) => void,
  treeStopped: (confirmed: boolean) => void, onUsage?: (usage: TurnUsage) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stopping: Promise<void> | undefined;
    const stop = () => {
      stopping ??= Promise.resolve().then(() => terminate(child))
        .then(outcome => treeStopped(treeSeenStopped(outcome)), () => treeStopped(false));
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.stdout.on('data', (data: Buffer) => {
      if (signal.aborted) return;
      stdoutBytes += data.length;
      if (stdoutBytes > 64 * 1024) fail(new Error('CLI suggestion output exceeded its limit'));
      else stdout.push(data);
    });
    child.stderr.on('data', (data: Buffer) => {
      stderrBytes += data.length;
      if (!signal.aborted && stderrBytes > 16 * 1024) fail(new Error('CLI suggestion diagnostics exceeded their limit'));
    });
    child.stdin.on('error', () => fail(new Error('CLI suggestion stdin closed')));
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      // Wait for an in-progress tree stop before releasing host resources.
      void Promise.resolve(stopping).then(() => {
        signal.throwIfAborted();
        if (code !== 0) throw new Error('CLI suggestion process failed');
      return resultText(provider, Buffer.concat(stdout).toString('utf8'), onUsage);
      }).then(resolve, reject);
    });
  });
}
