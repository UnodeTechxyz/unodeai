import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatBackend, type FetchFn } from '../OpenAICompatBackend';
import type { BackendEvent, TurnAttachments } from '../AgentBackend';
import type { AgentConfig } from '../../types';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from '../../routes/__tests__/customGatewayFixture';

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return { id: 'q7', name: 'Worker', role: 'senior-dev', skill: '',
    provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, model: 'deepseek-chat',
    systemPrompt: 'Be terse.', autoApprove: true, allowedTools: [], workingDirectory: process.cwd(), ...overrides };
}

async function runOneTurn(backend: OpenAICompatBackend, instruction: string, attachments?: TurnAttachments): Promise<BackendEvent[]> {
  const events: BackendEvent[] = [];
  const done = new Promise<void>(resolve => backend.onEvent(event => {
    events.push(event);
    if (event.kind === 'turn_complete') resolve();
  }));
  await backend.start({ ROAM_API_KEY: 'sk-test', [CUSTOM_GATEWAY_SECRET_REF]: 'fixture-key' });
  backend.sendUserTurn(instruction, attachments);
  await done;
  return events;
}

function okBody(content: string): string {
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
}

describe('F5 Chat Completions content-filter refusal', () => {
  it.each([[400, false], [500, false], [400, true], [500, true]] as const)(
    'makes one request for the structured refusal at HTTP %s (streaming %s)', async (status, stream) => {
      const text = JSON.stringify({ error: { code: 'sensitive_words_detected', message: 'function tools are not supported' } });
      const send = vi.fn<FetchFn>(async () => ({ ok: false, status, text: async () => text }));
      const backend = new OpenAICompatBackend(makeConfig(), send, undefined, undefined, undefined,
        { retryBaseMs: 0, maxRetries: 2 }, undefined, send);
      try {
        const events = await runOneTurn(backend, 'hi', { modelParams: { stream } });
        expect(send).toHaveBeenCalledTimes(1);
        expect(JSON.parse(send.mock.calls[0][1].body).stream).toBe(stream);
        expect(events.find(event => event.kind === 'turn_complete')).toMatchObject({ result: {
          interruption: { kind: 'provider-content-filter', retry: 'not-retryable', attempts: 1 },
        } });
      } finally { await backend.stop(); }
    },
  );

  it.each([false, true])('keeps plain HTTP 500 retries (streaming %s)', async stream => {
    const send = vi.fn<FetchFn>(async () => ({ ok: false, status: 500, text: async () => 'temporary failure: sensitive_words_detected' }));
    const backend = new OpenAICompatBackend(makeConfig(), send, undefined, undefined, undefined,
      { retryBaseMs: 0, maxRetries: 2 }, undefined, send);
    try {
      const events = await runOneTurn(backend, 'hi', { modelParams: { stream } });
      expect(send.mock.calls.map(([, init]) => JSON.parse(init.body).stream)).toEqual(stream ? [true, false, false] : [false, false, false]);
      expect(events.find(event => event.kind === 'turn_complete')).toMatchObject({ result: {
        interruption: { kind: 'provider-error' },
      } });
    } finally { await backend.stop(); }
  });
});

describe('Q7 gateway redirect refusal', () => {
  const base = 'https://ai.weroam.xyz/v1';
  const target = 'https://redirect.invalid/private';
  const message = `The gateway at ${base} returned an HTTP redirect. Redirects are refused. Set the direct API endpoint in Settings > Providers, or ask your gateway administrator to fix the address, then try again.`;

  async function verify(streaming: boolean) {
    for (const { status, rejected } of [{ status: 307, rejected: true }, { status: 308, rejected: true }, { status: 302, rejected: false }]) {
      const requests: unknown[] = [];
      const read = vi.fn(async () => `unsupported_endpoint ${target} sk-test`);
      const send: FetchFn = async (url, init) => {
        requests.push([url, init.redirect]);
        if (rejected && init.redirect === 'error') throw new TypeError('fetch failed', { cause: new Error('unexpected redirect', { cause: new Error(`${status} Location: ${target} sk-test`) }) });
        return { ok: false, status, text: read };
      };
      const backend = new OpenAICompatBackend(makeConfig(), send, undefined, undefined, undefined,
        { retryBaseMs: 0, maxRetries: 4 }, undefined, send);
      try {
        const events = await runOneTurn(backend, 'hi', { modelParams: { stream: streaming } });
        expect(requests).toEqual([[base + '/chat/completions', 'error']]);
        expect(read).not.toHaveBeenCalled();
        expect(events.filter(e => e.kind === 'error')).toEqual([{ kind: 'error', message }]);
        expect(events.find(e => e.kind === 'turn_complete')).toMatchObject({ result: {
          isError: true, gatewayRedirectRefused: true, interruption: { retry: 'not-retryable' },
          interruptionDetail: { name: 'GatewayRedirectRefusedError', message }, responseOutcome: { kind: 'error' },
        } });
        expect(events.some(e => e.kind === 'response_retry' || e.kind === 'turn_input_delivered')).toBe(false);
        expect(JSON.stringify(events)).not.toContain(target);
        expect(JSON.stringify(events)).not.toContain('sk-test');
      } finally { await backend.stop(); }
    }
  }

  it('refuses buffered redirects at the configured address', async () => { await verify(false); });
  it('refuses streaming redirects at the configured address', async () => { await verify(true); });
  it('sanitizes the selected custom gateway address and never reads the Location', async () => {
    const endpoint = 'https://gateway.example/fixture-key/v1';
    const text = vi.fn(async () => `Location: ${target} fixture-key`);
    const send: FetchFn = vi.fn(async () => ({ ok: false, status: 308, text }));
    const backend = new OpenAICompatBackend(makeConfig({
      provider: { providerId: CUSTOM_GATEWAY_ID, apiKeySecretName: CUSTOM_GATEWAY_SECRET_REF },
      route: { routeVersion: 1, kind: 'openai-compatible', connectionId: CUSTOM_GATEWAY_ID, modelId: 'gateway-model' },
    }), send, undefined, undefined, undefined, { retryBaseMs: 0, maxRetries: 3, connectionResolver: customGatewayResolver({ endpoint }) });
    try {
      const events = await runOneTurn(backend, 'hi');
      expect(send).toHaveBeenCalledExactlyOnceWith(endpoint + '/chat/completions', expect.objectContaining({ redirect: 'error' }));
      expect(text).not.toHaveBeenCalled();
      expect(events).toContainEqual({ kind: 'error', message: message.replace(base, 'https://gateway.example/[redacted credential]/v1') });
      expect(JSON.stringify(events)).not.toMatch(/fixture-key|redirect\.invalid/);
    } finally { await backend.stop(); }
  });
  it('retries an opaque transient fetch rejection', async () => {
    let calls = 0;
    const fetch: FetchFn = async () => {
      if (++calls === 1) throw new TypeError('fetch failed');
      return { ok: true, status: 200, text: async () => okBody('recovered') };
    };
    const backend = new OpenAICompatBackend(makeConfig(), fetch, undefined, undefined, undefined, { retryBaseMs: 0 });
    try {
      const events = await runOneTurn(backend, 'hi');
      expect(calls).toBe(2);
      expect(events.find(e => e.kind === 'turn_complete')).toMatchObject({ result: { isError: false, text: 'recovered' } });
    } finally { await backend.stop(); }
  });
});
