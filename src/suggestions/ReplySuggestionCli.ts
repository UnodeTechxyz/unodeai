import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { terminateChildProcessTree, treeSeenStopped } from '../backend/processTree';
import type { CliRuntimeProvider } from '../backend/cliRuntime';
import type { CliSpawn, ResolvedCliStart } from '../host/cliRuntimeResolver';
import { SUGGESTION_SYSTEM_PROMPT } from './ReplySuggestionInput';
import type { TurnUsage } from '../backend/AgentBackend';
import { latestFamilyModel, type FamilyModel } from '../models/ModelFamily';
import { COMMAND_REVIEW_PROCESS_MS, markReviewRateLimit, ReviewAttemptError, ReviewStartError } from '../backend/CodexReview';

const CODEX_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'hooks', 'computer_use', 'browser_use',
  'browser_use_external', 'image_generation', 'multi_agent_v2', 'multi_agent', 'js_repl', 'goals',
  'sleep_tool', 'code_mode_host', 'tool_search',
];

export interface CliReviewModel {
  readonly modelId: string;
  readonly effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'minimal' | 'none';
}

export function reviewerEffort(supported: readonly string[] | undefined): CliReviewModel['effort'] {
  const preference = ['low', 'minimal', 'none', 'medium', 'high', 'xhigh', 'max'] as const;
  return preference.find(effort => supported?.includes(effort)) ?? 'low';
}

export function codexSuggestionModel(models: readonly FamilyModel[], choice = 'codex-cli-default'): string | undefined {
  return choice === 'codex-cli-default' ? latestFamilyModel('gpt-6.1-luna', models)?.id : choice;
}

export function replySuggestionInvocation(provider: CliRuntimeProvider, transcript: string, systemPrompt = SUGGESTION_SYSTEM_PROMPT,
  modelId?: string, effort?: CliReviewModel['effort'], instructionsFile?: string) {
  if (provider === 'claude-cli') return {
    argv: ['--print', '--input-format', 'text', '--output-format', 'json',
      '--safe-mode', '--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
      '--permission-prompts', 'none', '--no-chrome', '--no-session-persistence', '--prompt-suggestions', 'false',
      '--model', modelId ?? 'haiku', ...(effort ? ['--effort', effort] : []), '--system-prompt', systemPrompt],
    stdin: transcript,
  };
  return {
    argv: ['--no-daemon', '-a', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      '--skip-git-repo-check', '--sandbox', 'read-only', '--no-subagents', '--color', 'never', '--json',
      ...(modelId ? ['--model', modelId] : []),
      ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
      '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
      ...(instructionsFile ? [
        '-c', 'model_instructions_file=' + JSON.stringify(instructionsFile),
        '-c', 'skills.include_instructions=false', '-c', 'include_permissions_instructions=false',
        '-c', 'include_environment_context=false', '-c', 'include_apps_instructions=false',
      ] : []),
      ...CODEX_DISABLED_FEATURES.flatMap(feature => ['--disable', feature]), '-'],
    stdin: instructionsFile ? transcript : `${systemPrompt}\n\n${transcript}`,
  };
}

function supportsShortCodexCheck(version: string | undefined): boolean {
  // 0.180.0 is the first version on which we measured this combination of settings.
  const stable = /^(\d+)\.(\d+)\.\d+(?:\+[\w.-]+)?$/.exec(version ?? '');
  return !!stable && (Number(stable[1]) > 0 || Number(stable[2]) >= 180);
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

function resultText(provider: CliRuntimeProvider, stdout: string, onUsage?: (usage: TurnUsage) => void,
  onModel?: (model: string) => void): string {
  const reportModel = (value: unknown) => {
    if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(value)) onModel?.(value);
  };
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
      const usageModels = data.modelUsage && typeof data.modelUsage === 'object' ? Object.keys(data.modelUsage) : [];
      reportModel(data.model ?? (usageModels.length === 1 ? usageModels[0] : undefined));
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
    if (event?.type === 'thread.started' || event?.type === 'turn.completed') reportModel(event.model);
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
  modelId?: string;
  codexVersion?: string;
  commandReview?: CliReviewModel;
  /** Recheck authority and reserve the parent budget immediately before spawn. */
  admit(executable: string): boolean;
  onSpawn(): void;
  onUsage?(usage: TurnUsage): void;
  onModel?(model: string): void;
  onRateLimit?(): void;
  log?(line: string): void;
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
  const totalMs = request.commandReview ? COMMAND_REVIEW_PROCESS_MS : 20_000;
  let spawnedAt: number | undefined;
  let admissionFailure: ReviewAttemptError | undefined;
  let rateLimitSeen = false;
  const noteRateLimit = () => {
    if (rateLimitSeen) return;
    rateLimitSeen = true;
    if (request.commandReview) markReviewRateLimit(request.signal);
    request.onRateLimit?.();
  };
  const timeout = () => new ReviewAttemptError(rateLimitSeen ? 'rate-limited'
    : request.commandReview && spawnedAt === undefined ? 'preparation-timeout' : 'timeout', undefined, true);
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
  let drain: ReturnType<typeof setImmediate> | undefined;
  const expire = () => controller.abort(timeout());
  const totalTimer = setTimeout(() => {
    // Timers can run before the ready pipe and close handlers after a busy host unblocks.
    drain = setImmediate(() => { drain = setImmediate(expire); });
  }, totalMs);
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
      const env = replySuggestionCliEnvironment(request.provider, host.env);
      const spawn = async (program: Parameters<CliSpawn>[0]) => {
        if (program.shell) throw new Error('CLI suggestions require a native launch');
        signal.throwIfAborted();
        const codexVersion = program.managed?.entry.version ?? program.codexLaunch?.version ?? request.codexVersion;
        let instructionsFile: string | undefined;
        if (request.provider === 'codex-cli' && supportsShortCodexCheck(codexVersion)) {
          instructionsFile = path.join(cwd!, 'instructions.md');
          writeFileSync(instructionsFile, request.systemPrompt ?? SUGGESTION_SYSTEM_PROMPT, { mode: 0o600, flag: 'wx' });
        }
        const invocation = replySuggestionInvocation(request.provider, request.transcript, request.systemPrompt,
          request.commandReview?.modelId ?? request.modelId, request.commandReview?.effort, instructionsFile);
        const launch = program.codexLaunch ? await program.codexLaunch(invocation.argv, env)
          : { executable: program.executable, args: invocation.argv };
        signal.throwIfAborted();
        if (performance.now() - startedAt >= totalMs) throw timeout();
        if (!request.admit(program.executable)) {
          throw new ReviewAttemptError('refused-before-start');
        }
        const child = (host.spawn ?? spawnProcess)(launch.executable, launch.args, {
          cwd, env, shell: false, stdio: 'pipe', windowsHide: true,
        }) as ChildProcessWithoutNullStreams;
        output = readChild(child, request.provider, signal, host.terminate ?? terminateChildProcessTree,
          reason => controller.abort(reason), confirmed => { leaseReleasable = confirmed; }, request.onUsage,
          request.onModel, noteRateLimit);
        output.catch(() => undefined);
        // Node assigns the pid only when the OS accepted the spawn. Charge it before a cancellation can close the unit.
        if (child.pid !== undefined) {
          spawnedAt = performance.now();
          request.onSpawn();
        }
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject);
          child.once('spawn', () => {
            spawnedAt = performance.now();
            if (!signal.aborted) child.stdin.end(invocation.stdin, 'utf8');
            resolve();
          });
        });
        return child;
      };
      started = await host.start(program => spawn(program).catch(error => {
        // The managed launcher wraps callback failures as spawn failures. Preserve the admission reason.
        if (error instanceof ReviewAttemptError) admissionFailure = error;
        throw error;
      }));
      const text = await output!;
      signal.throwIfAborted();
      return text;
    } finally {
      if (output) await output.catch(() => undefined);
      if (leaseReleasable) started?.release();
      if (cwd) rmSync(cwd, { recursive: true, force: true });
    }
  };
  const logSuggestion = (outcome: string, exitCode?: number) => {
    const endedAt = performance.now();
    const model = request.modelId ?? (request.provider === 'claude-cli' ? 'haiku' : 'unknown');
    const safeModel = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model) ? model : '<model-id>';
    const rateLimit = request.provider === 'codex-cli' ? ` rateLimitSeen=${rateLimitSeen}` : '';
    request.log?.(`[reply-suggestion] route=${request.provider} model=${safeModel} outcome=${outcome}${exitCode === undefined ? '' : ' exitCode=' + exitCode} preparationMs=${Math.round((spawnedAt ?? endedAt) - startedAt)} totalMs=${Math.round(endedAt - startedAt)}${rateLimit}`);
  };
  try {
    const text = await Promise.race([run(), deadline]);
    if (!request.commandReview && request.provider === 'codex-cli') logSuggestion('success');
    return text;
  } catch (error) {
    const failure = admissionFailure ?? (rateLimitSeen && error instanceof ReviewAttemptError && error.reason === 'exit-code'
      ? new ReviewAttemptError('rate-limited', error.exitCode) : error);
    if (!request.commandReview && !request.signal.aborted) {
      const reason = failure instanceof ReviewAttemptError ? failure.reason
        : spawnedAt === undefined ? 'refused-before-start' : 'transport-failed';
      const exitCode = failure instanceof ReviewAttemptError ? failure.exitCode : undefined;
      logSuggestion(reason, exitCode);
    }
    if (request.commandReview && spawnedAt === undefined && !(failure instanceof ReviewAttemptError) && !signal.aborted) {
      throw new ReviewStartError('start-failed');
    }
    throw failure;
  } finally {
    clearTimeout(totalTimer);
    if (drain) clearImmediate(drain);
    request.signal.removeEventListener('abort', abort);
    signal.removeEventListener('abort', stopWaiting);
  }
}

function readChild(child: ChildProcessWithoutNullStreams, provider: CliRuntimeProvider, signal: AbortSignal,
  terminate: typeof terminateChildProcessTree, fail: (error: Error) => void,
  treeStopped: (confirmed: boolean) => void, onUsage?: (usage: TurnUsage) => void,
  onModel?: (model: string) => void, onRateLimit?: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const codexLines: string[] = [];
    const decoder = provider === 'codex-cli' ? new StringDecoder('utf8') : undefined;
    let pending = '';
    const acceptCodexLine = (line: string) => {
      try {
        const event = JSON.parse(line);
        if (event?.type === 'error' || event?.type === 'turn.failed') {
          const detail = event.type === 'error' ? event : event.error;
          if (detail?.status === 429 || (typeof detail?.message === 'string'
            && /\b(?:http|status(?: code)?)\s*[:=]?\s*429\b|\b429\s+too many requests\b/i.test(detail.message))) {
            onRateLimit?.();
          }
          if (event.type === 'turn.failed') codexLines.push('{"type":"turn.failed"}');
          return;
        }
      } catch { /* Keep malformed output for the strict reply parser. */ }
      codexLines.push(line);
    };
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
      else if (decoder) {
        const lines = (pending + decoder.write(data)).split('\n');
        pending = lines.pop()!;
        for (const line of lines) acceptCodexLine(line);
      } else stdout.push(data);
    });
    child.stderr.on('data', (data: Buffer) => {
      stderrBytes += data.length;
      if (!signal.aborted && stderrBytes > 16 * 1024) fail(new Error('CLI suggestion diagnostics exceeded their limit'));
    });
    child.stdin.on('error', () => fail(new Error('CLI suggestion stdin closed')));
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (decoder && !signal.aborted) acceptCodexLine(pending + decoder.end());
      // Wait for an in-progress tree stop before releasing host resources.
      void Promise.resolve(stopping).then(() => {
        signal.throwIfAborted();
        if (code !== 0) throw new ReviewAttemptError('exit-code', code ?? undefined);
        try {
          const text = decoder ? codexLines.join('\n') : Buffer.concat(stdout).toString('utf8');
          return resultText(provider, text, onUsage, onModel);
        } catch {
          throw new ReviewAttemptError('invalid-reply');
        }
      }).then(resolve, reject);
    });
  });
}
