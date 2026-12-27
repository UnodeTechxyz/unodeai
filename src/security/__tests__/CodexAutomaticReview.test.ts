import { describe, expect, it, vi } from 'vitest';
import { CODEX_REVIEW_PROMPT, reviewCodexCommand, type CodexReviewer } from '../CodexAutomaticReview';
import { attemptCommandReview } from '../../backend/CodexReview';
import { replySuggestionInvocation } from '../../suggestions/ReplySuggestionCli';

const allow = '{"decision":"allow","writeLocations":[]}';
const ask = '{"decision":"ask","reason":"I could not establish where it writes."}';

function fixture(text = allow) {
  const controller = new AbortController();
  const request = { command: '/usr/bin/stat -- file', cwd: process.cwd(), reason: 'Read metadata.',
    current: vi.fn(() => true), signal: controller.signal, chooseManually: vi.fn() };
  const reviewer: CodexReviewer = {
    model: { connectionId: 'codex-cli', modelId: 'codex-cli-default' }, label: 'Codex CLI',
    destination: 'https://example.test', route: { kind: 'cli', provider: 'codex-cli' },
    current: vi.fn(() => true),
  };
  const usage = { inputTokens: 6, outputTokens: 2, usageBasis: 'reported' } as const;
  const account = { id: 'unit-1', admit: vi.fn(() => true), sent: vi.fn(), finish: vi.fn() };
  const runCli = vi.fn<Parameters<typeof reviewCodexCommand>[1]['runCli']>(async run => {
    if (!run.admit()) throw new Error('Fixture admission refused');
    run.onSpawn();
    run.onUsage?.(usage);
    return text;
  });
  const ports = {
    reviewer: vi.fn(async () => reviewer as CodexReviewer | undefined), current: vi.fn(() => true),
    estimate: vi.fn<() => string | undefined>(() => 'Uses ChatGPT quota'), account: vi.fn(() => account),
    runCli, started: vi.fn(),
  };
  return { controller, request, reviewer, account, ports, usage, run: () => reviewCodexCommand(request, ports) };
}

describe('Codex automatic review', () => {
  it('sends the full command over the existing tools-off subscription route and accounts even on ask', async () => {
    const f = fixture(ask);
    f.request.command += '\n' + 'x'.repeat(5000);
    expect(await f.run()).toEqual({ ask: 'I could not establish where it writes.' });
    const [run] = f.ports.runCli.mock.calls[0];
    const spec = replySuggestionInvocation(run.provider, run.transcript, run.systemPrompt);
    expect(spec.argv).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', 'shell_tool', 'unified_exec']));
    expect(spec.stdin).toBe(CODEX_REVIEW_PROMPT + '\n\n' + JSON.stringify({
      command: f.request.command, cwd: f.request.cwd, reason: f.request.reason,
    }));
    expect(f.account.sent).toHaveBeenCalledOnce();
    expect(f.account.finish).toHaveBeenCalledExactlyOnceWith(f.usage);
  });

  it('returns a content-free allowance and never turns ask or invalid output into allow', async () => {
    expect(await fixture().run()).toMatchObject({
      writeLocations: [],
      receipt: { model: 'Codex CLI', destination: 'https://example.test', cost: 'Uses ChatGPT quota',
        reason: 'routine', usageUnitId: 'unit-1' },
    });
    expect(await fixture(ask).run()).toHaveProperty('ask');
    for (const value of ['{"decision":"allow","reason":"routine"}',
      '{"decision":"ask","decision":"allow","writeLocations":[]}', 'allow', allow + ' trailing text']) {
      await expect(fixture(value).run(), value).rejects.toThrow('Invalid command reviewer reply');
    }
  });

  it('does not exclude a command on a credential keyword alone', async () => {
    const f = fixture();
    f.request.command = 'gh auth status';
    f.request.reason = 'Check credential status.';
    expect(await f.run()).toHaveProperty('receipt');
    expect(f.ports.runCli).toHaveBeenCalledOnce();
  });

  it('rechecks egress authority in the final synchronous admission before spawn', async () => {
    const f = fixture();
    vi.mocked(f.reviewer.current).mockReturnValueOnce(true).mockReturnValue(false);
    expect(await f.run()).toBeUndefined();
    expect(f.account.admit).not.toHaveBeenCalled();
    expect(f.account.sent).not.toHaveBeenCalled();
  });

  it.each(['off', 'no route', 'no grant', 'budget', 'credential', 'cancelled'] as const)('sends nothing on %s', async kind => {
    const f = fixture();
    if (kind === 'off') f.ports.current.mockReturnValue(false);
    if (kind === 'no route') f.ports.reviewer.mockResolvedValue(undefined);
    if (kind === 'no grant') vi.mocked(f.reviewer.current).mockReturnValue(false);
    if (kind === 'budget') f.account.admit.mockReturnValue(false);
    if (kind === 'credential') f.request.reason = 'Use API_KEY=synthetic-secret';
    if (kind === 'cancelled') f.controller.abort();
    const result = await f.run();
    expect(result).toEqual(kind === 'credential' ? { ask: 'The command may touch credentials.' } : undefined);
    expect(f.account.sent).not.toHaveBeenCalled();
  });

  it('retries an invalid reply once and returns the second result', async () => {
    const f = fixture();
    f.ports.runCli.mockResolvedValueOnce('invalid');
    const run = vi.fn((request: typeof f.request) => reviewCodexCommand(request, f.ports));
    const result = await attemptCommandReview(f.request, run, Date.now() + 60_000, f.controller.signal);
    expect(result).toHaveProperty('receipt');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0].signal).not.toBe(run.mock.calls[1][0].signal);
  });

  it('makes one pending decision when both attempts fail', async () => {
    const f = fixture('invalid');
    const run = vi.fn((request: typeof f.request) => reviewCodexCommand(request, f.ports));
    expect(await attemptCommandReview(f.request, run, Date.now() + 60_000)).toEqual({
      ask: 'The reviewer could not finish checking this command.',
    });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
