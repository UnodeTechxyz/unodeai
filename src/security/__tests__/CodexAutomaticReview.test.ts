import { describe, expect, it, vi } from 'vitest';
import { CODEX_REVIEW_PROMPT, defaultCodexReviewer, reviewCodexCommand, type CodexReviewer } from '../CodexAutomaticReview';
import { replySuggestionInvocation } from '../../suggestions/ReplySuggestionCli';

const allow = '{"decision":"allow","reason":"routine"}';
const ask = '{"decision":"ask","reason":"uncertain"}';

function fixture(text = allow) {
  const controller = new AbortController();
  const request = { command: '/usr/bin/stat -- file', cwd: process.cwd(), reason: 'Read metadata.',
    current: vi.fn(() => true), signal: controller.signal, chooseManually: vi.fn() };
  const reviewer: CodexReviewer = {
    model: { connectionId: 'openai', modelId: 'gpt-5.6-luna' }, label: 'Luna', destination: 'https://example.test',
    route: { kind: 'http', revision: 3, key: 'fixture-key', url: 'https://example.test/v1/chat/completions' },
    current: vi.fn(() => true),
  };
  const account = { id: 'unit-1', admit: vi.fn(() => true), sent: vi.fn(), finish: vi.fn(() => 'Billed $0.001') };
  const fetch = vi.fn(async (_url: string, _init: { body: string }) => ({
    ok: true, status: 200, text: async () => JSON.stringify({
      choices: [{ message: { content: text } }], usage: { prompt_tokens: 34, completion_tokens: 12 },
    }),
  }));
  const ports = {
    reviewer: vi.fn(async () => reviewer as CodexReviewer | undefined), current: vi.fn(() => true),
    estimate: vi.fn<() => string | undefined>(() => 'Estimated $0.002'),
    account: vi.fn(() => account), fetch, runCli: vi.fn(async () => allow), started: vi.fn(),
  };
  return { controller, request, reviewer, account, ports, run: () => reviewCodexCommand(request, ports) };
}

describe('Codex automatic review', () => {
  it('prefers the granted Codex CLI before even looking up an HTTP model', async () => {
    const http = vi.fn(async () => 'first configured HTTP model');
    expect(await defaultCodexReviewer(() => 'granted Codex CLI', http)).toBe('granted Codex CLI');
    expect(http).not.toHaveBeenCalled();
    expect(await defaultCodexReviewer(() => undefined, http)).toBe('first configured HTTP model');
    expect(await defaultCodexReviewer(() => undefined, async () => undefined)).toBeUndefined();
  });

  it('sends the exact fields once to the pinned route and settles reported Spend even on ask', async () => {
    const f = fixture(ask);
    expect(await f.run()).toBeUndefined();
    expect(f.ports.fetch).toHaveBeenCalledOnce();
    const [url, wire] = f.ports.fetch.mock.calls[0];
    expect(url).toBe('https://example.test/v1/chat/completions');
    expect(JSON.parse(wire.body)).toEqual({
      model: 'gpt-5.6-luna', stream: false, max_completion_tokens: 128,
      messages: [
        { role: 'system', content: CODEX_REVIEW_PROMPT },
        { role: 'user', content: JSON.stringify({ command: f.request.command, cwd: f.request.cwd, reason: f.request.reason }) },
      ],
    });
    expect(f.account.sent).toHaveBeenCalledOnce();
    expect(f.account.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ inputTokens: 34, outputTokens: 12 }));
  });

  it('returns a content-free allowance and never turns ask or invalid output into allow', async () => {
    const result = await fixture().run();
    expect(result?.receipt).toEqual({
      model: 'Luna', destination: 'https://example.test', cost: 'Billed $0.001', reason: 'routine', usageUnitId: 'unit-1',
    });
    for (const value of [ask, '{"decision":"ask","reason":"routine"}',
      '{"decision":"deny","reason":"routine"}', '{"decision":"ask","decision":"allow","reason":"routine"}',
      'allow', allow + ' trailing text', allow.replace('}', ',"extra":1}')]) {
      expect(await fixture(value).run(), value).toBeUndefined();
    }
  });

  it('rechecks egress authority in the final synchronous admission before fetch', async () => {
    const f = fixture();
    vi.mocked(f.reviewer.current).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    expect(await f.run()).toBeUndefined();
    expect(f.account.admit).not.toHaveBeenCalled();
    expect(f.ports.fetch).not.toHaveBeenCalled();
  });

  it.each(['off', 'no route', 'no grant', 'budget', 'no price', 'credential', 'cancelled'] as const)(
    'falls through without sending on %s', async kind => {
      const f = fixture();
      if (kind === 'off') f.ports.current.mockReturnValue(false);
      if (kind === 'no route') f.ports.reviewer.mockResolvedValue(undefined);
      if (kind === 'no grant') vi.mocked(f.reviewer.current).mockReturnValue(false);
      if (kind === 'budget') f.account.admit.mockReturnValue(false);
      if (kind === 'no price') f.ports.estimate.mockReturnValue(undefined);
      if (kind === 'credential') f.request.reason = 'Use API_KEY=synthetic-secret';
      if (kind === 'cancelled') f.controller.abort();
      expect(await f.run()).toBeUndefined();
      expect(f.ports.fetch).not.toHaveBeenCalled();
      expect(f.ports.runCli).not.toHaveBeenCalled();
      expect(f.account.sent).not.toHaveBeenCalled();
    });

  it('uses the shared tools-off CLI invocation and accounts for one plan request', async () => {
    const f = fixture();
    f.reviewer.route = { kind: 'cli', provider: 'codex-cli' };
    const runCli = vi.fn(async (request: Parameters<Parameters<typeof reviewCodexCommand>[1]['runCli']>[0]) => {
      const spec = replySuggestionInvocation(request.provider, request.transcript, request.systemPrompt);
      expect(spec.argv).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', 'shell_tool', 'unified_exec']));
      expect(spec.stdin).toBe(CODEX_REVIEW_PROMPT + '\n\n' + JSON.stringify({
        command: f.request.command, cwd: f.request.cwd, reason: f.request.reason,
      }));
      expect(request.admit()).toBe(true);
      request.onSpawn();
      request.onUsage?.({ inputTokens: 6, outputTokens: 2, usageBasis: 'reported' });
      return allow;
    });
    expect(await reviewCodexCommand(f.request, { ...f.ports, runCli })).toBeDefined();
    expect(runCli).toHaveBeenCalledOnce();
    expect(f.ports.fetch).not.toHaveBeenCalled();
    expect(f.account.finish).toHaveBeenCalledExactlyOnceWith({ inputTokens: 6, outputTokens: 2, usageBasis: 'reported' });
  });
});
