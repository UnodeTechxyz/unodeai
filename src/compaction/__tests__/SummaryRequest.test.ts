import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import * as protocol from '../../backend/ResponsesTransport';
import { requestCredential } from '../../host/RequestCredential';
import { agentRouteFromLegacyConfig, apiKeySecretNameForRoute, BUILTIN_CONNECTION_REGISTRY, EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { MapReduceSummarizer, type SummaryIO } from '../MapReduceSummarizer';
import { compactionUsageSink, summaryCompletionUsage } from '../CompactionUsage';
import { AgentConfigBuilder } from '../../roles/RoleConfig';
import {
  SummaryRequestCancelledError,
  sendSummaryRequest,
  summaryEgressScope,
  type SummaryEgressScope,
  type SummaryRequestDeps,
} from '../SummaryRequest';

const SCOPE: SummaryEgressScope = { profileId: 'unode', profileRevision: 3 };

/** A transport that records, in order, the consent it was asked for, the sent mark and the request. */
function transport(opts: { decline?: boolean; duringConsent?: () => void } = {}) {
  const events: string[] = [];
  const deps: SummaryRequestDeps = {
    approveEgress: async (url, scope) => {
      events.push(`consent ${scope.profileId}#${scope.profileRevision} ${url}`);
      opts.duringConsent?.();
      if (opts.decline) throw new Error('The user declined model egress.');
    },
    fetch: async (url, init) => {
      events.push(`fetch ${url} ${init.headers.Authorization}`);
      return { ok: true, status: 200, text: async () => '{"choices":[]}' };
    },
  };
  return { deps, events };
}

// Field run F6 and F7: a manual Compact on an agent whose connection was already allowed asked again under a
// generic scope; the request, cancelled by the 180 s budget while that dialog waited, still left a coverage gap.
describe('host-summary request on the agent\'s own connection', () => {
  it('asks consent for the agent\'s own connection, marks the request sent, then sends it', async () => {
    const { deps, events } = transport();
    const result = await sendSummaryRequest({
      url: 'https://gw.example/v1/chat/completions', apiKey: 'k', body: { model: 'eco' }, scope: SCOPE,
      onRequestSent: () => events.push('sent'),
    }, deps);
    expect(result).toEqual({ ok: true, status: 200, text: '{"choices":[]}' });
    expect(events).toEqual([
      'consent unode#3 https://gw.example/v1/chat/completions',
      'sent',
      'fetch https://gw.example/v1/chat/completions Bearer k',
    ]);
  });

  it('sends nothing and marks nothing when the user declines', async () => {
    const { deps, events } = transport({ decline: true });
    await expect(sendSummaryRequest({
      url: 'https://gw.example/v1/chat/completions', apiKey: 'k', body: {}, scope: SCOPE,
      onRequestSent: () => events.push('sent'),
    }, deps)).rejects.toThrow('declined');
    expect(events).toEqual(['consent unode#3 https://gw.example/v1/chat/completions']);
  });

  it('never sends a request that was cancelled while its consent was open', async () => {
    const controller = new AbortController();
    const { deps, events } = transport({ duringConsent: () => controller.abort() });
    await expect(sendSummaryRequest({
      url: 'https://gw.example/v1/chat/completions', apiKey: 'k', body: {}, scope: SCOPE, signal: controller.signal,
      onRequestSent: () => events.push('sent'),
    }, deps)).rejects.toBeInstanceOf(SummaryRequestCancelledError);
    expect(events).toEqual(['consent unode#3 https://gw.example/v1/chat/completions']);
  });

  it('takes the scope from the connection profile and its revision, and refuses an unknown connection', () => {
    expect(summaryEgressScope({ id: 'unode', revision: 3 }, 'PM')).toEqual({ profileId: 'unode', profileRevision: 3 });
    expect(() => summaryEgressScope(undefined, 'PM')).toThrow('Unknown connection for PM.');
  });

  it('is what the extension sends summaries through, with the agent\'s own connection and the sent mark', () => {
    const source = readFileSync(resolve(process.cwd(), 'src', 'extension.ts'), 'utf8');
    const start = source.indexOf('async function summaryChatCompletion(');
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(start).toBeGreaterThan(0);
    expect(body).toContain('const scope = summaryEgressScope(connectionProfileForAgent(config, registry), config.name);');
    expect(body).toContain('sendSummaryRequest(');
    expect(body).toContain('onRequestSent: () => onRequestSent?.(previousUsage)');
    expect(body).not.toMatch(/egressGate\(summarizerUrl/);
    expect(body).not.toMatch(/\.fetch\(summarizerUrl/);
    // v0.9.94: and every summary request asks the request limit of the agent it is made for.
    expect(body).toContain("await requestBoundaryFor(config.id)('provider-request', boundarySignal ? { signal: boundarySignal } : {});");
    expect(body).toContain('textProtocol(route, refusals.endpoint)');
  });
});

it('accounts for a refused Responses summary and its fallback on the selected route', async () => {
  const source = readFileSync(resolve(process.cwd(), 'src', 'extension.ts'), 'utf8');
  const start = source.indexOf('async function summaryChatCompletion(');
  const declaration = source.slice(start, source.indexOf('\n}\n', start) + 2);
  const js = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const endpoint = 'https://fixture.invalid/prefix/v1';
  const events: Array<{ kind: string; url?: string; body?: unknown }> = [];
  const host = {
    ...protocol, sendSummaryRequest, summaryCompletionUsage, summaryEgressScope, requestCredential: vi.fn(requestCredential),
    effectiveConnectionRegistry: BUILTIN_CONNECTION_REGISTRY, outputChannel: { warn: () => {} }, summaryRouteRefusals: new WeakMap(),
    resolvedModelCredentials: new Map(),
    connectionProfileForAgent: () => ({ id: 'unode', revision: 2 }),
    agentRouteFromLegacyConfig, apiKeySecretNameForRoute,
    resolveEnv: vi.fn(async () => {
      host.effectiveConnectionRegistry = new EffectiveConnectionRegistry({ registryRevision: 2, profiles: [] });
      return { UNODE_API_KEY: 'test-key' };
    }),
    resolveOpenAICompatBaseUrl: () => endpoint,
    makeRouteBoundaryAssert: () => () => events.push({ kind: 'assert' }),
    displayNameForProviderId: () => 'Unode',
    egressGate: async (url: string) => { events.push({ kind: 'consent', url }); },
    requestBoundaryFor: () => async () => { events.push({ kind: 'limit' }); return 'proceed'; },
    oneTextRequestFetch: async (url: string, init: { body: string }) => {
      events.push({ kind: 'send', url, body: JSON.parse(init.body) });
      const responses = url.endsWith('/responses');
      return { ok: !responses, status: responses ? 404 : 200, text: async () => JSON.stringify(responses
        ? { error: { code: 'unsupported_endpoint' } }
        : { choices: [{ message: { content: 'A usable summary.' } }], usage: { prompt_tokens: 11, completion_tokens: 4 } }) };
    },
  };
  const complete = new Function('host', 'with (host) { ' + js + '; return summaryChatCompletion; }')(host);
  const config = new AgentConfigBuilder().setProviderById('unode').setModel('gpt-6-astra').build();
  const io: SummaryIO = { chatCompletion: (...args) => complete(config, ...args) };
  const usage = compactionUsageSink(undefined, { operationId: 'fixture', requestId: 'root', agentId: config.id });
  const request = { io, model: config.model, contextWindow: 128_000, usage, records: [
    { id: 'm1', role: 'user' as const, text: 'Keep the planning notes.' },
  ] };
  const summarizer = new MapReduceSummarizer();
  expect(await summarizer.summarizeChunks(request)).toEqual({ ok: true, summary: 'A usable summary.', requests: 2 });
  expect(usage.unitIds()).toHaveLength(2);
  expect(usage.reported()).toEqual({ inputTokens: 11, outputTokens: 4 });
  expect(host.resolveEnv).toHaveBeenCalledWith(config, BUILTIN_CONNECTION_REGISTRY);
  expect(host.requestCredential).toHaveBeenCalledWith(expect.anything(), BUILTIN_CONNECTION_REGISTRY, { UNODE_API_KEY: 'test-key' }, process.platform);
  expect(events.filter(event => event.kind === 'send')).toMatchObject([
    { url: endpoint + '/responses', body: { model: config.model, stream: false, input: expect.any(Array), max_output_tokens: 2048 } },
    { url: endpoint + '/chat/completions', body: { model: config.model, stream: false, messages: expect.any(Array), max_tokens: 2048 } },
  ]);
  expect(events.map(event => event.kind)).toEqual(['assert', 'consent', 'limit', 'assert', 'send', 'assert', 'consent', 'limit', 'assert', 'send']);
  events.length = 0;
  expect(await summarizer.summarizeChunks(request)).toMatchObject({ ok: true, requests: 1 });
  expect(events.filter(event => event.kind === 'send').map(event => event.url)).toEqual([endpoint + '/chat/completions']);
});

// v0.9.94: a summary request is a model request of the request it is made for, so a request limit holds it.
describe('host-summary request at a request limit', () => {
  const request = (events: string[], signal?: AbortSignal) => ({
    url: 'https://gw.example/v1/chat/completions', apiKey: 'k', body: {}, scope: SCOPE,
    ...(signal ? { signal } : {}),
    onRequestSent: () => events.push('sent'),
  });

  it('asks the limit after consent and before the request is marked sent, with the request\'s own signal', async () => {
    const { deps, events } = transport();
    const controller = new AbortController();
    const asked: Array<AbortSignal | undefined> = [];
    await sendSummaryRequest(request(events, controller.signal), {
      ...deps,
      requestBoundary: async (signal) => {
        asked.push(signal);
        events.push('limit');
        return 'proceed';
      },
    });
    expect(events).toEqual([
      'consent unode#3 https://gw.example/v1/chat/completions',
      'limit',
      'sent',
      'fetch https://gw.example/v1/chat/completions Bearer k',
    ]);
    expect(asked).toEqual([controller.signal]);
  });

  it('sends nothing and marks nothing while the person decides, then sends on Continue', async () => {
    const { deps, events } = transport();
    let answer: (outcome: 'proceed' | 'stopped') => void = () => undefined;
    const sending = sendSummaryRequest(request(events), {
      ...deps,
      requestBoundary: () => new Promise((resolve) => { answer = resolve; }),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(['consent unode#3 https://gw.example/v1/chat/completions']);

    answer('proceed');
    await sending;
    expect(events.slice(1)).toEqual(['sent', 'fetch https://gw.example/v1/chat/completions Bearer k']);
  });

  it('sends nothing and marks nothing when the request was stopped at its limit', async () => {
    const { deps, events } = transport();
    await expect(sendSummaryRequest(request(events), { ...deps, requestBoundary: async () => 'stopped' }))
      .rejects.toBeInstanceOf(SummaryRequestCancelledError);
    expect(events).toEqual(['consent unode#3 https://gw.example/v1/chat/completions']);
  });

  it('takes any answer but proceed as a stop', async () => {
    const { deps, events } = transport();
    await expect(sendSummaryRequest(request(events), { ...deps, requestBoundary: async () => 'continue' as never }))
      .rejects.toBeInstanceOf(SummaryRequestCancelledError);
    expect(events).toEqual(['consent unode#3 https://gw.example/v1/chat/completions']);
  });

  it('never sends a request that was cancelled while the limit decision was open', async () => {
    const controller = new AbortController();
    const { deps, events } = transport();
    await expect(sendSummaryRequest(request(events, controller.signal), {
      ...deps,
      requestBoundary: async () => {
        controller.abort();
        return 'proceed';
      },
    })).rejects.toBeInstanceOf(SummaryRequestCancelledError);
    expect(events).toEqual(['consent unode#3 https://gw.example/v1/chat/completions']);
  });
});
