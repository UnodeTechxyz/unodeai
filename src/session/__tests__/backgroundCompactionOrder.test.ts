import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '../SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { OpenAICompatBackend, type FetchFn, type StreamFetchFn } from '../../backend/OpenAICompatBackend';
import type { AgentConfig } from '../../types';
import { EgressConsentDeclinedError, type BackendEvent } from '../../backend/AgentBackend';
import { ContextCompactionCoordinator } from '../../compaction/ContextCompactionCoordinator';
import { MapReduceSummarizer } from '../../compaction/MapReduceSummarizer';
import { bundledSmartCompactionPolicy } from '../../compaction/BundledSmartCompactionPolicy';
import { resolveSmartCompactionPolicy } from '../../compaction/SmartCompactionPolicy';
import { sendSummaryRequest } from '../../compaction/SummaryRequest';

/**
 * v0.9.99 P6: a summary prepared beside a turn never goes out ahead of the turn's own provider request. With a real
 * OpenAI-compatible backend under the session, the foreground transport is invoked before the summary starts, on the
 * buffered and on the streaming transport.
 */
function config(): AgentConfig {
  return {
    id: 'dev', name: 'dev', role: 'senior-dev', skill: '',
    provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' },
    model: 'deepseek-chat', systemPrompt: '', autoApprove: true, allowedTools: [], workingDirectory: process.cwd(),
  };
}

async function order(transport: 'buffered' | 'streaming'): Promise<string[]> {
  const events: string[] = [];
  const reply = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] });
  const fetchFn: FetchFn = async () => {
    events.push('foreground transport');
    return { ok: true, status: 200, text: async () => reply };
  };
  const streamFetchFn: StreamFetchFn = async () => {
    events.push('foreground transport');
    const encoder = new TextEncoder();
    return { ok: true, status: 200, body: (async function* () {
      yield encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done' } }] })}\n\n`);
      yield encoder.encode('data: [DONE]\n\n');
    })() };
  };
  const bus = new MessageBus();
  let backend!: OpenAICompatBackend;
  const mgr = new SessionManager(5, bus, {
    createBackend: (agent: AgentConfig) => {
      backend = new OpenAICompatBackend(agent, fetchFn, undefined, undefined, undefined, { retryBaseMs: 0 }, undefined,
        transport === 'streaming' ? streamFetchFn : undefined);
      return backend;
    },
    resolveEnv: async () => ({ ROAM_API_KEY: 'sk-test' }),
    compaction: {
      run: async () => ({ kind: 'not-needed', reason: 'below-trigger' }),
      // A due request that fits: send now, and start the summary when the session says so.
      gate: async () => ({ outcomes: [], startBackground: () => { events.push('summary start'); } }),
      cancelBackground: async () => undefined,
    },
  } as any);
  mgr.create(config());
  await mgr.start('dev', { pin: 'take' });
  const finished = new Promise<void>((resolve) => mgr.on('session.statusChanged', () => {
    if (mgr.get('dev')?.status === 'idle' && events.includes('foreground transport')) resolve();
  }));
  bus.send('user', 'dev', 'task.assign', { instruction: 'go' });
  await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, 2_000))]);
  await mgr.stop('dev');
  return events;
}

describe('background summary start order (v0.9.99 P6)', () => {
  it('invokes the turn\'s buffered transport before the summary starts', async () => {
    expect(await order('buffered')).toEqual(['foreground transport', 'summary start']);
  });

  it('invokes the turn\'s streaming transport before the summary starts', async () => {
    expect(await order('streaming')).toEqual(['foreground transport', 'summary start']);
  });
});

type ModelStep = 'write' | 'write-again' | 'overflow' | 'answer' | 'reading-overflow';
const oldUser = 'earlier request details '.repeat(1_000);
const oldReply = 'earlier answer details '.repeat(1_000);
const providerOverflow = "This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens. Please reduce the length of the messages.";

async function liveTurn(steps: ModelStep[], options: {
  writeText?: string; declineSummary?: boolean; maxRetries?: number; responses?: boolean;
  firstTurn?: boolean; failSummary?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'unode-live-compact-'));
  const bus = new MessageBus();
  const modelBodies: Array<Record<string, unknown>> = [];
  const events: BackendEvent[] = [];
  const requests: string[] = [];
  const terminal = (step: ModelStep) => {
    const path = step === 'write-again' ? 'another.txt' : 'result.txt';
    const callId = step === 'write-again' ? 'write-again' : 'write-once';
    const args = JSON.stringify({ path, content: options.writeText ?? 'done' });
    if (options.responses) {
      return { status: 'completed', output: step === 'write'
        ? [{ type: 'reasoning', id: 'r1', encrypted_content: 'opaque-fixture', summary: [] },
          { type: 'function_call', status: 'completed', id: 'fc1', call_id: 'write-once', name: 'write_file', arguments: args }]
        : [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: 'Finished the turn.' }] }] };
    }
    return { choices: [{ message: step === 'write' || step === 'write-again'
      ? { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function',
        function: { name: 'write_file', arguments: args } }] }
      : { role: 'assistant', content: 'Finished the turn.' } }] };
  };
  const send = (body: string) => {
    const step = steps[modelBodies.length];
    modelBodies.push(JSON.parse(body));
    requests.push('model');
    if (!step) throw new Error('Unexpected model request');
    return step;
  };
  const fetch: FetchFn = async (_url, init) => {
    const step = send(init.body);
    return { ok: step !== 'overflow', status: step === 'overflow' ? 502 : 200, text: async () =>
      step === 'overflow' ? providerOverflow : JSON.stringify(terminal(step)) };
  };
  const stream: StreamFetchFn | undefined = steps.includes('reading-overflow') ? async (_url, init) => {
    const step = send(init.body);
    expect(step).toBe('reading-overflow');
    return { ok: true, status: 200, body: (async function* () {
      const encoder = new TextEncoder();
      yield encoder.encode('data: {"choices":[{"delta":{"content":"Partial answer."}}]}\n\n');
      yield encoder.encode(`event: error\ndata: ${JSON.stringify({ error: { message: providerOverflow } })}\n\n`);
    })() };
  } : undefined;
  const approveSummary = vi.fn(async () => {
    if (options.declineSummary) throw new EgressConsentDeclinedError('fixture.example');
  });
  const boundary = vi.fn(async () => 'proceed' as const);
  const spend = { beginUsageUnit: vi.fn(), noteModelRequest: vi.fn(), settleUsageUnit: vi.fn() };
  const compaction = new ContextCompactionCoordinator({
    resolvePolicy: (agent, contextWindow, route) =>
      resolveSmartCompactionPolicy({ policy: bundledSmartCompactionPolicy(), agent, contextWindow, route }),
    admitted: () => true,
    spend,
    newOperationId: () => 'summary-op',
    hostSummarizer: () => ({
      model: 'economy', contextWindow: 128_000, summarizer: new MapReduceSummarizer(),
      io: { chatCompletion: async (messages, model, params, signal, onRequestSent) => {
        const reply = await sendSummaryRequest({
          url: 'https://fixture.example/v1/chat/completions', apiKey: 'fixture-key',
          body: { messages, model, ...params }, scope: { profileId: 'roam', profileRevision: 1 }, signal, onRequestSent,
        }, {
          approveEgress: approveSummary, requestBoundary: boundary, fetch: async () => {
            requests.push('summary');
            if (options.failSummary) return { ok: false, status: 500, text: async () => 'Fixture summary failure.' };
            return { ok: true, status: 200, text: async () => 'Earlier work summary.' };
          },
        });
        if (!reply.ok) throw new Error(reply.text);
        return { text: reply.text, usage: { inputTokens: 15, outputTokens: 4, usageBasis: 'reported' } };
      } },
    }),
  });
  let backend!: OpenAICompatBackend;
  const manager = new SessionManager(5, bus, {
    createBackend: (agent) => {
      backend = new OpenAICompatBackend(agent, fetch, undefined, undefined, undefined,
        { retryBaseMs: 0, maxRetries: options.maxRetries ?? 4 }, undefined, stream);
      if (!options.firstTurn) expect(backend.restore({ version: 1, backend: 'openai-compat', messages: [
        { role: 'system', content: 'Fixture system instructions.' },
        { role: 'user', content: oldUser },
        { role: 'assistant', content: oldReply },
      ] })).toBe(true);
      return backend;
    },
    resolveEnv: async () => ({ ROAM_API_KEY: 'fixture-key', UNODE_API_KEY: 'fixture-key' }),
    compaction,
  });
  try {
    manager.create({ ...config(), contextWindowTokens: 24_000, toolProtocol: 'native',
      ...(options.responses ? { model: 'gpt-6.1-sol', provider: { providerId: 'unode' } } : {}),
      allowedTools: ['write'], workingDirectory: root });
    await manager.start('dev', { pin: 'take' });
    const done = new Promise<Extract<BackendEvent, { kind: 'turn_complete' }>['result']>(resolve => backend.onEvent(event => {
      events.push(event);
      if (event.kind === 'turn_complete') resolve(event.result);
    }));
    bus.send('user', 'dev', 'task.assign', { instruction: 'Finish the current task.' });
    const result = await done;
    const file = events.some(event => event.kind === 'tool_result' && event.outcome.status === 'success')
      ? await readFile(join(root, 'result.txt'), 'utf8') : undefined;
    return { requests, modelBodies, events, result, file, approveSummary, boundary, spend, snapshot: backend.snapshot() };
  } finally {
    compaction.dispose();
    await manager.stop('dev');
    await rm(root, { recursive: true, force: true });
  }
}

describe('in-turn context compaction', () => {
  it('continues a first tool turn past the threshold with nothing compactable', async () => {
    const turn = await liveTurn(['write', 'answer'], { firstTurn: true, writeText: 'a'.repeat(90_000) });
    expect(turn.requests).toEqual(['model', 'model']);
    expect(turn.events.filter(event => event.kind === 'runtime_notice')).toContainEqual({
      kind: 'runtime_notice', text: 'There is no earlier history that can be compacted. The turn is continuing.',
    });
    expect(turn.modelBodies[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'write-once' }),
    ]));
    expect(turn.result).toMatchObject({ text: 'Finished the turn.', isError: false });
  });

  it('continues after a failing threshold summary with exactly one summary attempt', async () => {
    const turn = await liveTurn(['write', 'write-again', 'answer'], { failSummary: true, writeText: 'a'.repeat(40_000) });
    expect(turn.requests).toEqual(['model', 'summary', 'model', 'model']);
    expect(turn.events.filter(event => event.kind === 'runtime_notice' && event.text.endsWith('The turn is continuing.')))
      .toHaveLength(1);
    expect(JSON.stringify(turn.modelBodies[2])).toContain(oldReply);
    expect(turn.events.filter(event => event.kind === 'tool_result')).toHaveLength(2);
    expect(turn.result).toMatchObject({ text: 'Finished the turn.', isError: false });
  });

  it('stops on a provider overflow after a threshold attempt without trying another summary', async () => {
    const turn = await liveTurn(['write', 'overflow'], { failSummary: true, writeText: 'a'.repeat(40_000) });
    expect(turn.requests).toEqual(['model', 'summary', 'model']);
    expect(turn.result).toMatchObject({ isError: true, text: expect.stringContaining('Automatic compaction was already attempted this turn.') });
    expect(JSON.stringify(turn.snapshot.messages)).toContain(oldReply);
  });

  it('crosses the hard threshold between tool steps and completes after one summary', async () => {
    const writeText = 'a'.repeat(40_000);
    const turn = await liveTurn(['write', 'answer'], { writeText });
    expect(turn.requests).toEqual(['model', 'summary', 'model']);
    expect(turn.file).toBe(writeText);
    expect(turn.result).toMatchObject({ text: 'Finished the turn.', isError: false });
    expect(turn.events.filter(event => event.kind === 'tool_use')).toHaveLength(1);
    expect(turn.events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    expect(turn.modelBodies[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', tool_calls: [expect.objectContaining({ id: 'write-once' })] }),
      expect.objectContaining({ role: 'tool', tool_call_id: 'write-once' }),
    ]));
    expect(JSON.stringify(turn.modelBodies[1])).toContain('Earlier work summary.');
    expect(JSON.stringify(turn.modelBodies[1])).not.toContain(oldUser);
    expect(JSON.stringify(turn.snapshot.messages)).toContain(oldUser);
    expect(turn.approveSummary).toHaveBeenCalledWith(expect.any(String), { profileId: 'roam', profileRevision: 1 });
    expect(turn.boundary).toHaveBeenCalledTimes(1);
    expect(turn.spend.noteModelRequest).toHaveBeenCalledTimes(1);
    expect(turn.spend.settleUsageUnit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ inputTokens: 15, outputTokens: 4 }));
  });

  it('compacts after an explicit pre-response overflow and retries once successfully', async () => {
    const turn = await liveTurn(['overflow', 'answer']);
    expect(turn.requests).toEqual(['model', 'summary', 'model']);
    expect(turn.result).toMatchObject({ text: 'Finished the turn.', isError: false });
    expect(JSON.stringify(turn.modelBodies[0])).toContain(oldReply);
    expect(JSON.stringify(turn.modelBodies[1])).not.toContain(oldReply);
  });

  it('stops plainly after a second overflow with exactly two model requests', async () => {
    const turn = await liveTurn(['overflow', 'overflow']);
    expect(turn.requests).toEqual(['model', 'summary', 'model']);
    expect(turn.result).toMatchObject({ isError: true, text: expect.stringContaining('still refused the request after compaction') });
    expect(turn.result.text).toContain('Use Compact (the ring below the message box)');
    expect(turn.result.text).not.toContain(providerOverflow);
    expect(turn.events.filter(event => event.kind === 'tool_use')).toHaveLength(0);
  });

  it('retries the refused continuation without executing its tool effect twice', async () => {
    const turn = await liveTurn(['write', 'overflow', 'answer']);
    expect(turn.requests).toEqual(['model', 'model', 'summary', 'model']);
    expect(turn.file).toBe('done');
    expect(turn.events.filter(event => event.kind === 'tool_use')).toHaveLength(1);
    expect(turn.events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    const exchange = (body: Record<string, unknown>) => (body.messages as Array<{ role: string; tool_calls?: unknown }>)
      .filter(message => message.role === 'tool' || message.tool_calls);
    expect(exchange(turn.modelBodies[2])).toEqual(exchange(turn.modelBodies[1]));
    expect(exchange(turn.modelBodies[2])).toHaveLength(2);
    expect(turn.result).toMatchObject({ text: 'Finished the turn.', isError: false });
  });

  it('keeps the Responses call, output and encrypted replay paired through a compacted retry', async () => {
    const turn = await liveTurn(['write', 'overflow', 'answer'], { responses: true });
    expect(turn.requests).toEqual(['model', 'model', 'summary', 'model']);
    expect(turn.file).toBe('done');
    expect(turn.events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    const refused = turn.modelBodies[1].input as unknown[];
    const retry = turn.modelBodies[2].input as unknown[];
    expect(refused.slice(-3)).toEqual([
      expect.objectContaining({ type: 'reasoning', encrypted_content: 'opaque-fixture' }),
      expect.objectContaining({ type: 'function_call', call_id: 'write-once' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'write-once' }),
    ]);
    expect(retry.slice(-3)).toEqual(refused.slice(-3));
    expect(turn.result).toMatchObject({ text: 'Finished the turn.', isError: false });
  });

  it('keeps no-retry after output starts and overflow arrives while reading', async () => {
    const turn = await liveTurn(['reading-overflow']);
    expect(turn.requests).toEqual(['model']);
    expect(turn.events).toContainEqual({ kind: 'assistant_delta', delta: 'Partial answer.' });
    expect(turn.result).toMatchObject({ isError: true, interruption: { phase: 'reading-response' } });
  });

  it('stops plainly after summary consent is declined and leaves the earlier history intact', async () => {
    const turn = await liveTurn(['overflow'], { declineSummary: true });
    expect(turn.requests).toEqual(['model']);
    expect(turn.approveSummary).toHaveBeenCalledTimes(1);
    expect(turn.boundary).not.toHaveBeenCalled();
    expect(turn.spend.beginUsageUnit).not.toHaveBeenCalled();
    expect(turn.result).toMatchObject({ isError: true, text: expect.stringContaining('Permission to send the summary request was declined.') });
    expect(JSON.stringify(turn.snapshot.messages)).toContain(oldUser);
  });

  it('stops without a summary or resend when the request budget is exhausted', async () => {
    const turn = await liveTurn(['overflow'], { maxRetries: 0 });
    expect(turn.requests).toEqual(['model']);
    expect(turn.result).toMatchObject({ isError: true, text: expect.stringContaining('The model request budget had no retry left.') });
  });
});
