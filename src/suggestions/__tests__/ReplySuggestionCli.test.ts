import type { ChildProcess, ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliRuntimeProvider } from '../../backend/cliRuntime';
import type { CliSpawn, ResolvedCliStart } from '../../host/cliRuntimeResolver';
import { codexSuggestionModel, replySuggestionInvocation, reviewerEffort, runReplySuggestionCli, type CliReviewModel } from '../ReplySuggestionCli';
import { approvalReviewFailureMessage, attemptReview, COMMAND_REVIEW_PROCESS_MS, markReviewRateLimit, ReviewStartError } from '../../backend/CodexReview';

vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    // The mock child sees the fixture's filesystem. Checkout markers above the fixture are outside it.
    existsSync(file: Parameters<typeof actual.existsSync>[0]) {
      if (typeof file === 'string' && path.basename(file) === '.git') {
        const relative = path.relative(path.dirname(file), tmpdir());
        if (!path.isAbsolute(relative) && !relative.startsWith('..')) return false;
      }
      return actual.existsSync(file);
    },
  };
});

const program = process.execPath;
const claudeSuccess = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Add a test?' });
const codexSuccess = [
  { type: 'item.completed', item: { type: 'agent_message', text: 'Intermediate' } },
  { type: 'item.completed', item: { type: 'agent_message', text: 'Add a test?' } },
  { type: 'turn.completed' },
].map(value => JSON.stringify(value)).join('\r\n');

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(provider: CliRuntimeProvider = 'claude-cli', waitForStart?: Promise<void>, commandReview?: CliReviewModel, wrapRefusal = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'unode b6 验证-'));
  roots.push(root);
  const controller = new AbortController();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { pid: 42, stdin, stdout, stderr }) as unknown as ChildProcessWithoutNullStreams;
  const transcript = 'Visible fixture chat';
  const input: string[] = [];
  stdin.setEncoding('utf8').on('data', text => input.push(text));
  const release = vi.fn();
  const admit = vi.fn(() => true);
  const onSpawn = vi.fn();
  const log = vi.fn();
  const terminate = vi.fn(async (process: ChildProcess) => {
    process.emit('close', null);
    return { status: 'confirmed-stopped' } as const;
  });
  const launch = vi.fn((_program: string, _argv: readonly string[], _options: object) => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const start = async (startChild: CliSpawn) => {
    if (waitForStart) await waitForStart;
    const launched = await Promise.resolve(startChild({ executable: program, shell: false })).catch(error => {
      if (wrapRefusal) throw new Error('Managed CLI spawn was refused.');
      throw error;
    });
    return { child: launched, executable: program, release } as ResolvedCliStart;
  };
  const send = (codexVersion?: string) => runReplySuggestionCli({ provider, transcript, signal: controller.signal, admit, onSpawn, commandReview, log, codexVersion }, {
    start, neutralParent: () => root,
    env: { CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      ANTHROPIC_API_KEY: 'not-the-cli-account', OPENAI_BASE_URL: 'alternate-provider', NODE_OPTIONS: '--require arbitrary' },
    spawn: launch as unknown as typeof spawn, terminate,
  });
  return { root, input, transcript, child, controller, release, admit, onSpawn, terminate, launch, send, log };
}

describe('one-shot reply suggestion CLI', () => {
  it('names the review model and effort for both CLIs', () => {
    expect(replySuggestionInvocation('claude-cli', 'fixture', 'test', 'claude-sonnet-5-6', 'low').argv)
      .toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5-6', '--effort', 'low']));
    expect(replySuggestionInvocation('codex-cli', 'fixture', 'test', 'gpt-6.1-terra', 'low').argv)
      .toEqual(expect.arrayContaining(['--model', 'gpt-6.1-terra', 'model_reasoning_effort="low"']));
    expect(reviewerEffort(['medium', 'high'])).toBe('medium');
    expect(reviewerEffort(['medium', 'low'])).toBe('low');
  });

  it('selects the newest stable Luna without falling back to the account default', () => {
    const models = [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.1-luna' }, { id: 'gpt-6.10-luna' }, { id: 'gpt-7-luna-preview' }];
    expect(codexSuggestionModel(models)).toBe('gpt-6.10-luna');
    expect(codexSuggestionModel(models.slice(0, 1))).toBeUndefined();
    expect(codexSuggestionModel([], 'gpt-5.4-mini')).toBe('gpt-5.4-mini');
  });

  it('can finish preparing a command review after ten seconds', async () => {
    vi.useFakeTimers();
    let ready!: () => void;
    const h = fixture('claude-cli', new Promise(resolve => { ready = resolve; }), {
      modelId: 'claude-sonnet-5-6', effort: 'low',
    });
    const result = h.send();
    await vi.advanceTimersByTimeAsync(10_000);
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.launch).toHaveBeenCalledOnce();
    h.child.stdout.write(claudeSuccess);
    h.child.emit('close', 0);
    await expect(result).resolves.toBe('Add a test?');
  });

  it.each([true, false])('keeps a ready reply when the process timer wakes first (review: %s)', async review => {
    vi.useFakeTimers();
    const h = fixture('claude-cli', undefined, review ? { modelId: 'claude-sonnet-5-6', effort: 'low' } : undefined);
    const result = h.send();
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(review ? COMMAND_REVIEW_PROCESS_MS : 20_000);
    h.child.stdout.write(claudeSuccess);
    h.child.emit('close', 0);
    await expect(result).resolves.toBe('Add a test?');
    expect(h.terminate).not.toHaveBeenCalled();
  });

  it('starts Claude once with tools disabled and persistence off', async () => {
    const h = fixture();
    const result = h.send();
    await Promise.resolve();
    const [executable, args, options] = h.launch.mock.calls[0];
    expect(executable).toBe(program);
    expect(h.launch).toHaveBeenCalledOnce();
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(args).toContain('--no-session-persistence');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain(h.transcript);
    expect(args).not.toContain('--resume');
    expect(options).toMatchObject({ shell: false, stdio: 'pipe', env: {
      CLAUDE_CONFIG_DIR: path.join(h.root, 'claude'),
    } });
    expect((options as { env: object }).env).toEqual({ CLAUDE_CONFIG_DIR: path.join(h.root, 'claude') });
    const cwd = (options as { cwd: string }).cwd;
    expect(path.dirname(cwd)).toBe(h.root);
    expect(h.input).toEqual([h.transcript]);
    expect(h.child.stdin.writableEnded).toBe(true);
    expect(h.onSpawn).toHaveBeenCalledOnce();
    h.child.stdout.write(claudeSuccess);
    h.child.emit('close', 0);
    await expect(result).resolves.toBe('Add a test?');
    expect(h.release).toHaveBeenCalledOnce();
    expect(existsSync(cwd)).toBe(false);
  });

  it('starts Codex once with the approved controls and uses the final message', async () => {
    const h = fixture('codex-cli');
    const result = h.send('0.179.0');
    await Promise.resolve();
    const [, args] = h.launch.mock.calls[0];
    expect(args).toEqual([
      '--no-daemon', '-a', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      '--skip-git-repo-check', '--sandbox', 'read-only', '--no-subagents', '--color', 'never', '--json',
      '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
      ...['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'hooks', 'computer_use', 'browser_use',
        'browser_use_external', 'image_generation', 'multi_agent_v2', 'multi_agent', 'js_repl', 'goals',
        'sleep_tool', 'code_mode_host', 'tool_search'].flatMap(feature => ['--disable', feature]), '-',
    ]);
    expect(h.input[0]).toMatch(/\n\nVisible fixture chat$/);
    h.child.stdout.write(codexSuccess);
    h.child.emit('close', 0);
    await expect(result).resolves.toBe('Add a test?');
    expect(h.launch).toHaveBeenCalledOnce();
  });

  it.each(['success', 'failure', 'timeout', 'cancelled'])('uses private Codex instructions and removes them after %s', async outcome => {
    vi.useFakeTimers();
    const h = fixture('codex-cli');
    const result = h.send('0.180.0').catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    const [, args, options] = h.launch.mock.calls[0];
    const cwd = (options as { cwd: string }).cwd;
    const instructions = path.join(cwd, 'instructions.md');
    expect(args).toEqual(expect.arrayContaining([
      'model_instructions_file=' + JSON.stringify(instructions), 'skills.include_instructions=false',
      'include_permissions_instructions=false', 'include_environment_context=false', 'include_apps_instructions=false',
    ]));
    expect(readFileSync(instructions, 'utf8')).toBe(replySuggestionInvocation('codex-cli', h.transcript).stdin.split('\n\n' + h.transcript)[0]);
    expect(h.input).toEqual([h.transcript]);
    if (outcome === 'success') h.child.stdout.write(codexSuccess);
    if (outcome === 'success' || outcome === 'failure') h.child.emit('close', outcome === 'success' ? 0 : 1);
    if (outcome === 'cancelled') h.controller.abort();
    if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(20_002);
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === 'success') expect(await result).toBe('Add a test?');
    else expect(await result).toMatchObject(outcome === 'cancelled' ? { name: 'AbortError' }
      : { reason: outcome === 'timeout' ? 'timeout' : 'exit-code' });
    expect(existsSync(instructions)).toBe(false);
    expect(existsSync(cwd)).toBe(false);
  });

  it.each([
    { limited: true, succeeds: true, outcome: 'success' },
    { limited: true, succeeds: false, outcome: 'rate-limited' },
    { limited: false, succeeds: false, outcome: 'timeout' },
    { limited: false, succeeds: true, outcome: 'success' },
  ])('logs Codex outcome $outcome with rateLimitSeen=$limited', async ({ limited, succeeds, outcome }) => {
    vi.useFakeTimers();
    const h = fixture('codex-cli');
    const result = h.send().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    if (limited) {
      h.child.stdout.write('{"type":"error","message":"unexpected status 4');
      h.child.stdout.write('29 Too Many Requests: private fixture account"}\r\n');
    }
    const answer = 'Was 429 in the test?';
    if (succeeds) {
      h.child.stdout.write(codexSuccess.replace('Add a test?', answer));
      h.child.emit('close', 0);
      expect(await result).toBe(answer);
    } else {
      await vi.advanceTimersByTimeAsync(20_002);
      expect(await result).toMatchObject({ reason: outcome });
    }
    expect(h.log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`outcome=${outcome} .*rateLimitSeen=${limited}$`)));
    expect(h.log.mock.calls[0][0]).not.toMatch(/private fixture account|Visible fixture chat|Was 429/);
  });

  it('reports a structured Codex 429 followed by exit 1 without logging the diagnostic', async () => {
    vi.useFakeTimers();
    const h = fixture('codex-cli');
    const result = h.send().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    h.child.stdout.write('{"type":"error","status":429,"message":"private fixture account"}\n');
    h.child.emit('close', 1);
    expect(await result).toMatchObject({ reason: 'rate-limited', exitCode: 1 });
    expect(h.log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/outcome=rate-limited .*rateLimitSeen=true$/));
    expect(h.log.mock.calls[0][0]).not.toContain('private fixture account');
  });

  it('uses only the last attempt’s rate-limit mark if the outer review timer fires', async () => {
    vi.useFakeTimers();
    for (const markedAttempt of [1, 2]) {
      let attempts = 0;
      const result = attemptReview({ current: () => true }, ({ signal }) => {
        if (++attempts === markedAttempt) markReviewRateLimit(signal);
        return new Promise<string>(() => undefined);
      }, Date.now() + 120_000, undefined, approvalReviewFailureMessage, true);
      await vi.advanceTimersByTimeAsync(100_004);
      expect(attempts).toBe(2);
      expect(await result).toBe(markedAttempt === 2
        ? 'Codex is receiving too many requests right now, so this one is yours to decide.'
        : 'The AI check timed out, so this one is yours to decide.');
    }
  });

  it('accepts a suggestion when preparation takes five seconds', async () => {
    vi.useFakeTimers();
    let ready!: () => void;
    const h = fixture('claude-cli', new Promise(resolve => { ready = resolve; }));
    const result = h.send();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.launch).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.launch).toHaveBeenCalledOnce();
    h.child.stdout.write(claudeSuccess);
    h.child.emit('close', 0);
    await expect(result).resolves.toBe('Add a test?');
  });

  it('stops and cleans up the hung child at the total deadline without retrying', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const result = h.send().catch(error => error);
    await vi.advanceTimersByTimeAsync(20_002);
    try {
      expect(h.terminate).toHaveBeenCalledOnce();
    } finally {
      if (h.terminate.mock.calls.length === 0) h.child.emit('close', 1);
    }
    expect(await result).toMatchObject({ reason: 'timeout' });
    expect(h.log.mock.calls).toEqual([[expect.stringMatching(/route=claude-cli model=haiku outcome=timeout preparationMs=\d+ totalMs=\d+/)]]);
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.launch).toHaveBeenCalledOnce();
    expect(existsSync((h.launch.mock.calls[0][2] as { cwd: string }).cwd)).toBe(false);
  });

  it.each([[2, 'exit-code'], [0, 'invalid-reply']] as const)('logs a failed child once without including its output (exit %s)', async (code, reason) => {
    const h = fixture();
    const result = h.send();
    await Promise.resolve();
    h.child.stdout.write('private fixture reply');
    h.child.emit('close', code);
    await expect(result).rejects.toMatchObject({ reason });
    expect(h.log).toHaveBeenCalledOnce();
    expect(h.log.mock.calls[0][0]).toContain(`outcome=${reason}`);
    expect(h.log.mock.calls[0][0]).not.toContain('private fixture reply');
  });

  it.each(['stdout', 'stderr'] as const)('stops on excess %s and discards the response', async stream => {
    const h = fixture();
    const result = expect(h.send()).rejects.toThrow(/exceeded .* limit/);
    await Promise.resolve();
    h.child[stream].write(Buffer.alloc((stream === 'stdout' ? 64 : 16) * 1024 + 1));
    await result;
    expect(h.terminate).toHaveBeenCalledOnce();
    expect(h.launch).toHaveBeenCalledOnce();
  });

  it('never spawns when the parent budget rejects the dispatch', async () => {
    const h = fixture();
    h.admit.mockReturnValue(false);
    await expect(h.send()).rejects.toMatchObject({ reason: 'refused-before-start' });
    expect(h.launch).not.toHaveBeenCalled();
    expect(h.onSpawn).not.toHaveBeenCalled();
  });

  it('keeps a refusal wrapped by the managed launcher', async () => {
    const h = fixture('codex-cli', undefined, { modelId: 'fixture', effort: 'low' }, true);
    h.admit.mockImplementation(() => { throw new ReviewStartError('limit-reached'); });
    await expect(h.send()).rejects.toMatchObject({ reason: 'refused-before-start', startReason: 'limit-reached' });
    expect(h.launch).not.toHaveBeenCalled();
  });

  it('drops output when cancelled while the CLI is running', async () => {
    const h = fixture();
    const result = expect(h.send()).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    h.child.stdout.write(claudeSuccess);
    h.controller.abort();
    await result;
    expect(h.terminate).toHaveBeenCalledOnce();
  });
});
