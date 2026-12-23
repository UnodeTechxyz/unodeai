import type { ChildProcess, ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliRuntimeProvider } from '../../backend/cliRuntime';
import type { CliSpawn, ResolvedCliStart } from '../../host/cliRuntimeResolver';
import { runReplySuggestionCli } from '../ReplySuggestionCli';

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

function fixture(provider: CliRuntimeProvider = 'claude-cli', waitForStart?: Promise<void>) {
  const root = mkdtempSync(path.join(tmpdir(), 'unode-b6-child-'));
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
    const launched = await startChild({ executable: program, shell: false });
    return { child: launched, executable: program, release } as ResolvedCliStart;
  };
  const send = () => runReplySuggestionCli({ provider, transcript, signal: controller.signal, admit, onSpawn }, {
    start, neutralParent: () => root,
    env: { CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      ANTHROPIC_API_KEY: 'not-the-cli-account', OPENAI_BASE_URL: 'alternate-provider', NODE_OPTIONS: '--require arbitrary' },
    spawn: launch as unknown as typeof spawn, terminate,
  });
  return { root, input, transcript, child, controller, release, admit, onSpawn, terminate, launch, send };
}

describe('one-shot reply suggestion CLI', () => {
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
    const result = h.send();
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

  it('ends slow preparation without a late spawn', async () => {
    vi.useFakeTimers();
    let ready!: () => void;
    const h = fixture('claude-cli', new Promise(resolve => { ready = resolve; }));
    const result = expect(h.send()).rejects.toThrow('CLI preparation timed out');
    await vi.advanceTimersByTimeAsync(3_000);
    await result;
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.launch).not.toHaveBeenCalled();
  });

  it('stops and cleans up the hung child at the total deadline without retrying', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const result = h.send().catch(error => error);
    await vi.advanceTimersByTimeAsync(20_000);
    try {
      expect(h.terminate).toHaveBeenCalledOnce();
    } finally {
      if (h.terminate.mock.calls.length === 0) h.child.emit('close', 1);
    }
    expect(await result).toMatchObject({ message: 'CLI suggestion timed out' });
    expect(h.release).toHaveBeenCalledOnce();
    expect(h.launch).toHaveBeenCalledOnce();
    expect(existsSync((h.launch.mock.calls[0][2] as { cwd: string }).cwd)).toBe(false);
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
    await expect(h.send()).rejects.toThrow('refused before spawn');
    expect(h.launch).not.toHaveBeenCalled();
    expect(h.onSpawn).not.toHaveBeenCalled();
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
