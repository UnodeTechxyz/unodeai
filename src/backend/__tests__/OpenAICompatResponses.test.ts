import { reducedFixture } from './reducedImageFixtures';
import { handoffFixture } from './handoffFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatBackend, type BackendNetworkOptions, type FetchFn, type StreamFetchFn } from '../OpenAICompatBackend';
import type { BackendEvent, ConversationSnapshot, TurnAttachments } from '../AgentBackend';
import type { AgentConfig, AgentModelParams } from '../../types';
import { ModelParamResolver } from '../../params/ModelParamResolver';
import { AgentConfigBuilder, ROLE_TEMPLATES } from '../../roles/RoleConfig';
import { PNG_BASE64 } from '../../__tests__/fixtures/tinyPng';
import { BUILTIN_CONNECTION_REGISTRY } from '../../routes/ConnectionRegistry';
import * as capabilities from '../../routes/ResponsesCapabilities';

const model = 'gpt-6.1-sol';
const otherModel = 'gpt-6-astra';
const base = 'https://www.unodetech.xyz/v1';
const cfg: AgentConfig = {
  id: 'responses-test', name: 'Responses test', role: 'senior-dev', skill: '', autoApprove: true,
  model, provider: { providerId: 'unode' }, workingDirectory: process.cwd(), allowedTools: ['read'],
  systemPrompt: 'Fixture instructions.',
};

const modelParams = new ModelParamResolver({
  get: (key, fallback) => ({ 'modelDefaults.reasoningEffort': 'medium', 'modelDefaults.topP': 1 } as Record<string, unknown>)[key] as typeof fallback ?? fallback,
  update: async () => {},
});
const stock = modelParams.resolve(cfg);
const stockRole = (role: string) => new AgentConfigBuilder().fromTemplate(role)
  .setProviderById('unode').setModel(model).build();
const tunedRole = (effort: NonNullable<AgentModelParams['reasoning_effort']>) => {
  const config = stockRole('senior-dev');
  return { ...config, modelParams: { ...config.modelParams, reasoning_effort: effort } };
};
const omission = (field: string) =>
  `Responses API omitted ${field}. The provider chooses the effective setting.`;

type Item = Record<string, unknown>;
type Frame = { status?: number; body?: unknown; events?: unknown[]; namedError?: unknown; hold?: boolean; headers?: Record<string, string> };
const text = (value: string) => ({
  type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: value, annotations: [] }],
});
const reasoning = { type: 'reasoning', id: 'rs_fixture', encrypted_content: 'private-opaque-fixture', summary: [] };
const call = (id = 'call_fixture', args = '{"path":"package.json","limit":1}') =>
  ({ type: 'function_call', id: 'fc_' + id, status: 'completed', call_id: id, name: 'read_file', arguments: args });
const usage = (input = 20, output = 8, cached?: number) => ({
  input_tokens: input, output_tokens: output, total_tokens: input + output,
  ...(cached === undefined ? {} : { input_tokens_details: { cached_tokens: cached } }),
  output_tokens_details: { reasoning_tokens: 2 },
});
const completed = (output: Item[], figures?: unknown) => ({ status: 'completed', output, ...(figures ? { usage: figures } : {}) });
const terminal = (output: Item[], figures?: unknown) => ({ type: 'response.completed', response: completed(output, figures) });
const chat = (content = 'chat answer') => ({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
const rejectEndpoint = { status: 404, body: { error: { code: 'unsupported_endpoint', message: 'Responses endpoint not implemented.' } } };

function fixture(frames: Frame[], options: {
  json?: boolean; config?: Partial<AgentConfig>; net?: BackendNetworkOptions; snapshot?: ConversationSnapshot;
} = {}) {
  const requests: Array<{ url: string; init: Parameters<FetchFn>[1]; body: Record<string, any> }> = [];
  const send = (url: string, init: Parameters<FetchFn>[1]) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    const frame = frames[requests.length - 1];
    if (!frame) throw new Error('Unexpected fixture request');
    return frame;
  };
  const fetch: FetchFn = async (url, init) => {
    const frame = send(url, init);
    return { ok: !frame.status, status: frame.status ?? 200, text: async () => JSON.stringify(frame.body),
      headers: new Headers(frame.headers), url, redirected: false };
  };
  const stream: StreamFetchFn = async (url, init) => {
    const frame = send(url, init);
    if (frame.status) return { ok: false, status: frame.status, text: async () => JSON.stringify(frame.body),
      headers: new Headers(frame.headers), url, redirected: false };
    return {
      ok: true, status: 200, body: (async function* () {
        const wire = new TextEncoder().encode(frame.namedError
          ? 'event: error\r\ndata: ' + JSON.stringify(frame.namedError) + '\r\n\r\n'
          : (frame.events ?? [frame.body]).map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''));
        for (let offset = 0; offset < wire.length; offset += 13) yield wire.subarray(offset, offset + 13);
        if (frame.hold && !init.signal?.aborted) await new Promise<void>(resolve => init.signal!.addEventListener('abort', () => resolve(), { once: true }));
      })(),
    };
  };
  const backend = new OpenAICompatBackend({ ...cfg, ...options.config }, fetch, undefined, undefined, undefined,
    { retryBaseMs: 0, maxRetries: 0, ...options.net }, undefined, options.json ? undefined : stream);
  if (options.snapshot) expect(backend.restore(options.snapshot)).toBe(true);
  const start = (key = 'fixture-key') => backend.start({ UNODE_API_KEY: key, OPENAI_API_KEY: key });
  const turn = (attachments: TurnAttachments = {}, instruction = 'Use the file if helpful.') => {
    const events: BackendEvent[] = [];
    return new Promise<{ events: BackendEvent[]; result: Extract<BackendEvent, { kind: 'turn_complete' }>['result'] }>(resolve => {
      const dispose = backend.onEvent(event => {
        events.push(event);
        if (event.kind === 'turn_complete') {
          dispose();
          resolve({ events, result: event.result });
        }
      });
      backend.sendUserTurn(instruction, { modelParams: stock, ...attachments });
    });
  };
  return { backend, requests, start, turn };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([false, true])('carries the terminal Responses HTTP facts through the turn (buffered %s)', async json => {
  const firstId = '20261214123456789012345First123';
  const lastId = '20261214123456789012345Final123';
  const f = fixture([
    { status: 503, headers: { 'x-oneapi-request-id': firstId }, body: { error: { code: 'upstream_overloaded' } } },
    { status: 401, headers: { 'x-oneapi-request-id': lastId },
      body: { error: { code: 'invalid_api_key', message: `private prose (request id: ${firstId})` } } },
  ], { json, net: { maxRetries: 1 } });
  await f.start();
  try {
    const { result } = await f.turn();
    expect(f.requests.map(({ url }) => url)).toEqual([base + '/responses', base + '/responses']);
    expect(result.reportHttpFailure).toEqual({ status: 401, code: 'invalid_api_key', requestId: lastId });
    expect(result.interruptionDetail?.message).toContain('The gateway rejected the API key.');
    expect(JSON.stringify(f.backend.snapshot())).not.toContain(lastId);
  } finally { await f.backend.stop(); }
});

it('does not borrow a request ID from an earlier attempt or from error prose', async () => {
  const earlier = '20261214123456789012345Earlier1';
  const f = fixture([
    { status: 503, headers: { 'x-oneapi-request-id': earlier }, body: { error: { code: 'upstream_overloaded' } } },
    { status: 401, body: { error: { code: 'unrecognized_code', message: `private prose (request id: ${earlier})` } } },
  ], { net: { maxRetries: 1 } });
  await f.start();
  try {
    const { result } = await f.turn();
    expect(result.reportHttpFailure).toEqual({ status: 401, code: undefined, requestId: undefined });
    expect(result.interruptionDetail?.message).toContain(`(request id: ${earlier})`);
  } finally { await f.backend.stop(); }
});

describe('F5 Responses content-filter refusal', () => {
  it.each([[400, false], [500, false], [400, true], [500, true]] as const)(
    'makes one request for the structured refusal at HTTP %s (buffered %s)', async (status, json) => {
      const refusal = { status, body: { error: { code: 'sensitive_words_detected', message: 'Responses tools are not supported' } } };
      const f = fixture([refusal, refusal, refusal], { json, net: { maxRetries: 2 } });
      await f.start();
      try {
        const { result } = await f.turn();
        expect(f.requests.map(({ url }) => url)).toEqual([base + '/responses']);
        expect(f.requests[0].body.stream).toBe(!json);
        expect(result.interruption).toMatchObject({ kind: 'provider-content-filter', retry: 'not-retryable', attempts: 1 });
      } finally { await f.backend.stop(); }
    },
  );

  it.each([false, true])('keeps plain HTTP 500 retries (buffered %s)', async json => {
    const failure = { status: 500, body: 'temporary failure: sensitive_words_detected' };
    const f = fixture([failure, failure, failure], { json, net: { maxRetries: 2 } });
    await f.start();
    try {
      const { result } = await f.turn();
      expect(f.requests.map(({ url }) => url)).toEqual(Array(3).fill(base + '/responses'));
      expect(result.interruption?.kind).toBe('provider-error');
    } finally { await f.backend.stop(); }
  });
});

describe('SG1 sampling defaults', () => {
  const image: TurnAttachments = {
    userAttachments: [{ kind: 'image', name: 'triangle.png', mime: 'image/png', dataBase64: PNG_BASE64 }],
  };
  const refused = { status: 400, body: { error: { code: 'unsupported_value', param: 'temperature' } } };
  const done = { body: chat('Done.'), events: [terminal([text('Done.')])] };
  const samplingNotices = (events: BackendEvent[]) => events.flatMap(event =>
    event.kind === 'runtime_notice' && event.text.includes('temperature') ? [event.text] : []);

  it('sends a stock Unode image in one Responses request without sampling fields', async () => {
    const config = stockRole('senior-dev');
    const f = fixture([done], { config });
    await f.start();
    const { events, result } = await f.turn({ ...image, modelParams: modelParams.resolve(config) });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    expect(JSON.stringify(f.requests[0].body.input)).toContain('data:image/png;base64,');
    expect(f.requests[0].body).not.toHaveProperty('temperature');
    expect(f.requests[0].body).not.toHaveProperty('top_p');
    expect(samplingNotices(events)).toEqual([]);
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });

  it.each(['senior-dev', 'product-manager'] as const)('repairs a person-set Unode image temperature for %s with the saved-value notice', async role => {
    const config: AgentConfig = {
      ...stockRole(role), modelParams: { temperature: 0.4 }, temperatureExplicit: true,
    };
    const f = fixture([refused, done], { config, net: { maxRetries: 1 } });
    await f.start();
    const { events, result } = await f.turn({ ...image, modelParams: modelParams.resolve(config) });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses', base + '/responses']);
    expect(f.requests[0].body.temperature).toBe(0.4);
    expect(f.requests[1].body).not.toHaveProperty('temperature');
    expect(samplingNotices(events)).toEqual([
      model + ' on Responses refused the requested temperature setting. UnodeAi is retrying without it. Your value is saved.',
    ]);
    expect(config.modelParams?.temperature).toBe(0.4);
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });

  it('sends a template temperature to unmeasured Chat and leaves top_p 1 implicit', async () => {
    const config = { ...stockRole('senior-dev'), model: 'unmeasured-chat', route: undefined };
    const f = fixture([done], { config, json: true });
    await f.start();
    const { result } = await f.turn({ modelParams: { ...modelParams.resolve(config), top_p: 1 } });
    expect(f.requests.map(request => request.url)).toEqual([base + '/chat/completions']);
    expect(f.requests[0].body.temperature).toBe(config.modelParams?.temperature);
    expect(f.requests[0].body).not.toHaveProperty('top_p');
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });

  it('leaves an explicit top_p 1 implicit on unmeasured Responses', async () => {
    const f = fixture([done], { config: { model: otherModel } });
    await f.start();
    const { result } = await f.turn({ modelParams: { temperature: 0.4, top_p: 1 } });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    expect(f.requests[0].body).toHaveProperty('temperature', 0.4);
    expect(f.requests[0].body).not.toHaveProperty('top_p');
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });

  it('omits resolver sampling defaults on declared Chat while sending chosen settings', async () => {
    const config = { ...cfg, model: 'claude-opus-4-8' };
    const resolver = new ModelParamResolver({
      get: (key, fallback) => key === 'modelDefaults.topP' ? 0.9 as typeof fallback : fallback,
      update: async () => {},
    });
    const f = fixture([done, done], { config, json: true });
    await f.start();
    await f.turn({ modelParams: resolver.resolve(config) });
    await f.turn({ modelParams: resolver.resolve({ ...config, modelParams: { temperature: 0.7, top_p: 0.9 } }) });
    expect(f.requests.map(request => request.url)).toEqual([base + '/chat/completions', base + '/chat/completions']);
    expect(f.requests[0].body).not.toHaveProperty('temperature');
    expect(f.requests[0].body).not.toHaveProperty('top_p');
    expect(f.requests[1].body).toMatchObject({ temperature: 0.7, top_p: 0.9 });
  });

  it.each([
    { routeModel: 'unmeasured-chat', protocol: 'Chat Completions', json: true },
    { routeModel: otherModel, protocol: 'Responses', json: false },
  ])('reports a default refusal on unmeasured $protocol and still tries that value when chosen', async ({ routeModel, protocol, json }) => {
    const role = stockRole('senior-dev');
    const config = { ...role, model: routeModel, route: undefined };
    const temperature = role.modelParams!.temperature!;
    const f = fixture([refused, done, done, done], { config, json, net: { maxRetries: 1 } });
    await f.start();
    const params = modelParams.resolve(config);
    const { events, result } = await f.turn({ modelParams: params });
    await f.turn({ modelParams: params });
    await f.turn({ modelParams: modelParams.resolve({ ...config, modelParams: { temperature }, temperatureExplicit: true }) });
    expect(f.requests.map(request => request.body.temperature)).toEqual([temperature, undefined, undefined, temperature]);
    expect(samplingNotices(events)).toEqual([
      routeModel + ' on ' + protocol + ' refused the default temperature setting. UnodeAi is retrying without it. '
        + 'UnodeAi will leave its default out on this route this session.',
    ]);
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });
});

describe('measured Unode Responses capability', () => {
  it.each(['low', 'medium', 'high', 'xhigh', 'max'] as const)('uses the measured wire shape and tool continuation at %s effort', async effort => {
    const config = effort === 'medium' ? stockRole('senior-dev') : tunedRole(effort);
    expect(config.modelParams).toEqual(effort === 'medium' ? ROLE_TEMPLATES['senior-dev'].modelParams
      : { ...ROLE_TEMPLATES['senior-dev'].modelParams, reasoning_effort: effort });
    const toolCall = call('call_fixture', '{"path":"package.json"}');
    const f = fixture([
      { events: [terminal([toolCall])] },
      { events: [terminal([text('Done with the file.')])] },
    ], { config: { ...config, contextWindowTokens: 1_000 } });
    await f.start();
    const { events, result } = await f.turn({ mode: 'act', modelParams: modelParams.resolve(config) });
    expect(events.filter(event => event.kind === 'log' && event.line === omission('temperature'))).toHaveLength(1);
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses', base + '/responses']);
    const [initial, next] = f.requests.map(request => request.body);
    const commonKeys = ['input', 'max_output_tokens', 'model', 'reasoning', 'store', 'stream'];
    expect(Object.keys(initial).sort()).toEqual([...commonKeys, 'tools']);
    expect(Object.keys(next).sort()).toEqual(['include', ...commonKeys, 'tools']);
    expect(f.requests[0].init.body).toBe(JSON.stringify({
      model, stream: true, store: false, max_output_tokens: 32_768, reasoning: { effort },
      input: initial.input, tools: initial.tools,
    }));
    expect(next.tools).toEqual(initial.tools);
    expect(next.include).toEqual(['reasoning.encrypted_content']);
    for (const body of [initial, next]) {
      expect(body).toMatchObject({ model, stream: true, store: false, max_output_tokens: 32_768, reasoning: { effort } });
    }
    expect(initial.tools.find((tool: Item) => tool.name === 'read_file')).toMatchObject({
      type: 'function', strict: false,
      parameters: { required: [], properties: { file_path: { type: 'string' }, limit: { type: 'integer' } } },
    });
    expect(next.input).toEqual([...initial.input, toolCall,
      { type: 'function_call_output', call_id: 'call_fixture', output: expect.any(String) }]);
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'tool_result', name: 'read_file', outcome: expect.objectContaining({ status: 'success' }),
    }));
    expect(result).toMatchObject({ text: 'Done with the file.', isError: false });
  });

  it('registers exactly the five measured rows on the qualified route and shape', () => {
    expect(capabilities.VERIFIED_RESPONSES_CAPABILITIES).toHaveLength(5);
    expect(new Set(capabilities.VERIFIED_RESPONSES_CAPABILITIES.map(row => row.shape.effort)))
      .toEqual(new Set(['low', 'medium', 'high', 'xhigh', 'max']));
    for (const { shape, evidence, date, ...route } of capabilities.VERIFIED_RESPONSES_CAPABILITIES) {
      expect(route).toEqual({ connectionId: 'unode', profileRevision: 1, endpointBase: base, model, images: false });
      expect(shape).toEqual({ stream: true, maxOutputTokens: 32_768, effort: shape.effort });
      expect(evidence).toContain(`at ${shape.effort} effort`);
      expect(date).toBe('2026-11-29');
    }
  });

  it.each(['minimal', 'none'] as const)('tries Responses for the stock role at unmeasured %s effort', async effort => {
    const config = tunedRole(effort);
    const f = fixture([{ events: [terminal([text('Done.')])] }], { config });
    await f.start();
    const { result } = await f.turn({ mode: 'act', modelParams: modelParams.resolve(config) });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    expect(f.requests[0].body).toHaveProperty('reasoning.effort', effort);
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });

  it.each(Object.keys(ROLE_TEMPLATES).filter(role => role !== 'senior-dev'))(
    'uses the measured Responses row with the stock %s role parameters', async role => {
      const config = stockRole(role);
      expect(config.modelParams).toEqual(ROLE_TEMPLATES[role].modelParams);
      const f = fixture([{ events: [terminal([text('Done.')])] }], { config });
      await f.start();
      const { events, result } = await f.turn({ mode: 'act', modelParams: modelParams.resolve(config) });
      expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
      const body = f.requests[0].body;
      expect(Object.keys(body).sort()).toEqual(['input', 'max_output_tokens', 'model', 'reasoning', 'store', 'stream', 'tools']);
      expect(body).toMatchObject({ model, stream: true, store: false, max_output_tokens: 32_768,
        reasoning: { effort: 'medium' } });
      expect(body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'function', strict: false })]));
      expect(events.filter(event => event.kind === 'log' && event.line === omission('temperature'))).toHaveLength(1);
      expect(result).toMatchObject({ text: 'Done.', isError: false });
    },
  );

  it('sends explicitly chosen sampling settings on the first Responses request', async () => {
    const config = { ...stockRole('senior-dev'), modelParams: { temperature: 0, top_p: 0.5 } };
    const f = fixture([{ events: [terminal([text('Done.')])] }], { config });
    await f.start();
    const { result } = await f.turn({ mode: 'act', modelParams: modelParams.resolve(config) });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    expect(f.requests[0].body).toMatchObject({ temperature: 0, top_p: 0.5 });
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });

  it.each<{ change: string; attachments?: TurnAttachments; config?: Partial<AgentConfig>; endpoint?: string }>([
    { change: 'different cap at a measured effort', attachments: {
      modelParams: { ...modelParams.resolve(tunedRole('high')), max_tokens: 32_767 },
    } },
    { change: 'non-streaming', attachments: { modelParams: { ...stock, stream: false } } },
    { change: 'image', attachments: {
      userAttachments: [{ kind: 'image', name: 'fixture.png', mime: 'image/png', dataBase64: PNG_BASE64 }],
    } },
    { change: 'another model', attachments: { model: otherModel } },
    { change: 'another route', config: { provider: { providerId: 'openai' } }, endpoint: 'https://api.openai.com/v1' },
  ])('tries Responses for $change', async ({ attachments, config, endpoint = base }) => {
    const f = fixture([{ body: completed([text('Done.')]), events: [terminal([text('Done.')])] }], { config });
    await f.start();
    const { result } = await f.turn({ mode: 'act', ...attachments });
    expect(f.requests.map(request => request.url)).toEqual([endpoint + '/responses']);
    expect(result).toMatchObject({ text: 'Done.', isError: false });
  });
});

describe('SG2 Responses tool continuations', () => {
  const refusedTools = { status: 400, body: { error: { code: 'tools_not_supported', param: 'tools' } } };
  const step = (...items: Item[]): Frame => ({ events: [terminal(items)] });

  it('completes two different tools on measured Unode and replays ordered items and results', async () => {
    const first = call('call_read');
    const second = { ...call('call_list', '{"path":"."}'), name: 'list_dir' };
    const config = stockRole('senior-dev');
    const f = fixture([step(first), step(reasoning, second), step(text('Both tools completed.'))], { config });
    await f.start();
    const { events, result } = await f.turn({ modelParams: modelParams.resolve(config) });
    expect(result).toMatchObject({ text: 'Both tools completed.', isError: false });
    expect(f.requests.map(({ url }) => url)).toEqual(Array(3).fill(base + '/responses'));
    const [initial, next, last] = f.requests.map(({ body }) => body);
    expect(next.tools).toEqual(initial.tools);
    expect(last.tools).toEqual(initial.tools);
    expect(next.include).toEqual(['reasoning.encrypted_content']);
    expect(next.input).toEqual([...initial.input, first,
      { type: 'function_call_output', call_id: 'call_read', output: expect.any(String) }]);
    expect(last.input).toEqual([...next.input, reasoning, second,
      { type: 'function_call_output', call_id: 'call_list', output: expect.any(String) }]);
    expect(events.filter(event => event.kind === 'tool_result')).toMatchObject([
      { name: 'read_file', outcome: { status: 'success' } },
      { name: 'list_dir', outcome: { status: 'success' } },
    ]);
  });

  it('retries a refused continuation once and remembers only post-result offers for this route and model', async () => {
    const config = stockRole('senior-dev');
    const f = fixture([
      step(reasoning, call('call_one')), refusedTools, step(text('Repaired.')),
      step(call('call_other_model')), step(text('Other model kept tools.')),
      step(call('call_two')), step(text('Used the remembered refusal.')),
    ], { config, net: { maxRetries: 2 } });
    await f.start();
    const modelParamsForTurn = modelParams.resolve(config);
    const { events, result } = await f.turn({ modelParams: modelParamsForTurn });
    expect(result).toMatchObject({ text: 'Repaired.', isError: false });
    const [first, refused, retried] = f.requests.map(({ body }) => body);
    const { tools, ...continuation } = refused;
    expect(tools).toEqual(first.tools);
    expect(retried).toEqual(continuation);
    expect(retried.input).toEqual([...first.input, reasoning, call('call_one'),
      { type: 'function_call_output', call_id: 'call_one', output: expect.any(String) }]);
    expect(events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice',
      text: model + ' on Responses refused tools after a tool result. UnodeAi is retrying without tools and will leave them out after tool results on this route this session.' }));

    expect((await f.turn({ model: otherModel, modelParams: modelParamsForTurn })).result.text).toBe('Other model kept tools.');
    expect(f.requests[4].body.tools).toEqual(f.requests[3].body.tools);
    expect(f.requests[4].body.tools).toBeDefined();
    const later = await f.turn({ modelParams: modelParamsForTurn });
    expect(later.result.text).toBe('Used the remembered refusal.');
    expect(later.events.filter(event => event.kind === 'runtime_notice')).toEqual([]);
    expect(f.requests[5].body.tools).toEqual(first.tools);
    expect(f.requests[6].body.tools).toBeUndefined();
    expect(f.requests.map(({ url }) => url)).toEqual(Array(7).fill(base + '/responses'));
  });

  it.each([
    { label: 'ambiguous 400', refusal: { status: 400, body: { error: { message: 'Invalid request.' } } }, maxRetries: 2, attempts: 2 },
    { label: 'exhausted budget', refusal: refusedTools, maxRetries: 0, attempts: 2 },
    { label: 'failed tool-free retry', refusal: refusedTools, maxRetries: 2, attempts: 3 },
  ])('stays on Responses with a committed call after $label', async ({ refusal, maxRetries, attempts }) => {
    const f = fixture([step(call()), refusal, { status: 503, body: { error: { message: 'Unavailable.' } } }],
      { net: { maxRetries } });
    await f.start();
    const { events, result } = await f.turn();
    expect(result.isError).toBe(true);
    expect(events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    expect(f.requests.map(({ url }) => url)).toEqual(Array(attempts).fill(base + '/responses'));
  });
});

describe('Responses through OpenAICompatBackend', () => {
  it.each<Frame>([
    { status: 400, body: { error: { code: 'context_length_exceeded' } } },
    { events: [{ type: 'response.failed', response: {
      status: 'failed', error: { code: 'context_length_exceeded' }, usage: usage(20, 0),
    } }] },
  ])('learns from a provider context refusal without falling back ($status)', async frame => {
    const f = fixture([frame], { net: { maxRetries: 3 } });
    await f.start();
    const { events, result } = await f.turn({}, 'Pasted source: '.repeat(4_000));
    expect(result.isError).toBe(true);
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'context_overflow', model }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'error', message: expect.stringContaining(
      frame.status ? 'The provider refused the request because it exceeded the context window.' : 'too large for the model',
    ) }));
    expect(f.backend.contextUsage().source).toBe('observed');
  });

  it.each([true, false])('round trips a tool with optional parameters and accounts its attempts (SSE %s)', async stream => {
    const first = [reasoning, call('call_fixture', stream ? '{"path":"package.json","limit":1}' : '{"path":"package.json"}')];
    const end = [text('Done with the file.')];
    const f = fixture(stream
      ? [{ events: [{ type: 'response.function_call_arguments.delta', delta: '{"path":' },
        { type: 'response.function_call_arguments.done', arguments: first[1].arguments }, terminal(first, usage(20, 8, 4))] },
      { events: [{ type: 'response.output_text.delta', delta: 'Done with the file.', sequence_number: 3 },
        { type: 'response.output_text.delta', delta: 'Done with the file.', sequence_number: 3 }, terminal(end, usage(31, 5, 0))] }]
      : [{ body: completed(first, usage(20, 8, 4)) }, { body: completed(end, usage(31, 5, 0)) }], { json: !stream });
    await f.start();
    const { events, result } = await f.turn({ projectContext: 'Fixture project context.', modelParams: { ...stock, temperature: 0.1 } });
    expect(result).toMatchObject({ text: 'Done with the file.', isError: false, usage: {
      inputTokens: 51, outputTokens: 13, cachedInputTokens: 4, usageBasis: 'reported', attributedAttempts: 2,
    } });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses', base + '/responses']);
    expect(f.requests[0].init).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer fixture-key',
      Accept: stream ? 'text/event-stream' : 'application/json' } });
    const [initial, next] = f.requests.map(request => request.body);
    expect(initial).toMatchObject({ temperature: 0.1, include: ['reasoning.encrypted_content'] });
    expect(initial).toMatchObject({ model, stream, store: false, max_output_tokens: 32_768, reasoning: { effort: 'medium' } });
    expect(initial.tools.find((tool: Item) => tool.name === 'read_file')).toMatchObject({ type: 'function', strict: false,
      parameters: { required: [], properties: { file_path: { type: 'string' }, limit: { type: 'integer' } } },
    });
    expect(next.tools).toEqual(initial.tools);
    expect(next.input).toEqual([...initial.input, ...first,
      { type: 'function_call_output', call_id: 'call_fixture', output: expect.stringContaining('{') }]);
    expect(events.filter(event => event.kind === 'tool_result')).toEqual([
      expect.objectContaining({ name: 'read_file', outcome: expect.objectContaining({ status: 'success' }) }),
    ]);
    expect(events.filter(event => event.kind === 'generation_usage')).toMatchObject([
      { outputTokens: 8, reasoningTokens: 2 }, { outputTokens: 5, reasoningTokens: 2 },
    ]);
    expect(events.filter(event => event.kind === 'assistant_delta')).toHaveLength(stream ? 1 : 0);
    expect(events.filter(event => event.kind === 'request_composition')).toMatchObject([
      { attempt: 1, measurement: { turn_input: expect.any(Number), system: expect.any(Number), tools: expect.any(Number) } },
      { attempt: 2, measurement: { attribution: 'partial', largest_tool_result: { tool: 'read_file' } } },
    ]);
    for (const publicData of [events, f.backend.snapshot()]) {
      expect(JSON.stringify(publicData)).not.toContain(reasoning.encrypted_content);
    }
  });

  it('keeps complete arguments inert when the stream fails', async () => {
    const f = fixture([{ events: [
      { type: 'response.output_item.done', item: call() },
      { type: 'response.function_call_arguments.done', arguments: call().arguments },
      { type: 'response.failed', response: { status: 'failed', output: [call()], usage: usage(22, 6, 0) } },
    ] }]);
    await f.start();
    const { events, result } = await f.turn();
    expect(f.requests).toHaveLength(1);
    expect(events.some(event => event.kind === 'tool_use')).toBe(false);
    expect(result).toMatchObject({ isError: true, usage: { inputTokens: 22, outputTokens: 6, cachedInputTokens: 0, usageBasis: 'reported-partial' } });
  });

  it.each([
    ['duplicate terminal', [terminal([call()]), terminal([call()])]],
    ['duplicate call id', [terminal([call(), call()])]],
    ['non-object arguments', [terminal([call('call_invalid', '[]')])]],
    ['mismatched terminal', [{ type: 'response.completed', response: { status: 'incomplete', output: [call()] } }]],
    ['missing terminal', [{ type: 'response.output_item.done', item: call() }]],
    ['unoffered tool', [terminal([{ ...call(), name: 'write_file' }])]],
  ])('does not dispatch after %s', async (_label, events) => {
    const f = fixture([{ events }]);
    await f.start();
    const result = await f.turn();
    expect(result.result.isError).toBe(true);
    expect(result.events.filter(event => event.kind === 'tool_use')).toHaveLength(0);
    expect(f.requests).toHaveLength(1);
  });

  it('stops while arguments are complete and before a terminal', async () => {
    const f = fixture([{ events: [{ type: 'response.function_call_arguments.done', arguments: call().arguments }], hold: true }], { net: { maxRetries: 4 } });
    await f.start();
    let inputObserved = false;
    const dispose = f.backend.onEvent(event => {
      if (event.kind === 'provider_activity' && event.activity === 'tool-input') inputObserved = true;
    });
    const pending = f.turn();
    await vi.waitFor(() => expect(inputObserved).toBe(true));
    await f.backend.stop();
    const { events, result } = await pending;
    dispose();
    expect(result.responseOutcome?.kind).toBe('stopped');
    expect(events.filter(event => event.kind === 'tool_use')).toHaveLength(0);
    expect(f.requests).toHaveLength(1);
  });

  it('keeps a committed result and never switches protocols after a subsequent endpoint failure', async () => {
    const f = fixture([{ events: [terminal([call()], usage())] }, rejectEndpoint], { net: { maxRetries: 3 } });
    await f.start();
    const { events, result } = await f.turn();
    expect(result).toMatchObject({ isError: true, usage: { inputTokens: 20, outputTokens: 8, attributedAttempts: 1 } });
    expect(events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses', base + '/responses']);
    expect(f.backend.snapshot().messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_fixture' }));
  });

  it('does not replay a committed call id in a further tool-bearing response', async () => {
    const f = fixture([{ events: [terminal([call()])] }, { events: [terminal([call()])] }]);
    await f.start();
    const { events, result } = await f.turn({ modelParams: { ...stock, temperature: 0.4 } });
    expect(f.requests[1].body.tools).toBeDefined();
    expect(result.isError).toBe(true);
    expect(events.filter(event => event.kind === 'tool_use')).toHaveLength(1);
  });

  it('falls back only for explicit incompatibility and scopes the latch to the model and credential', async () => {
    const f = fixture([rejectEndpoint, { body: chat() }, { body: chat() },
      { body: completed([text('different model')]) }, { body: completed([text('new credential')]) }],
    { json: true, net: { maxRetries: 2 } });
    await f.start();
    expect((await f.turn()).result.text).toBe('chat answer');
    await f.turn();
    await f.turn({ model: otherModel });
    await f.start('replacement-key');
    await f.turn();
    expect(f.requests.map(request => [request.url.split('/v1/')[1], request.body.model])).toEqual([
      ['responses', model], ['chat/completions', model], ['chat/completions', model],
      ['responses', otherModel], ['responses', model],
    ]);
    expect(f.requests.at(-1)?.init.headers.Authorization).toBe('Bearer replacement-key');
    expect(f.requests.every(request => request.init.redirect === 'error')).toBe(true);
  });

  it.each([true, false])('refuses a Responses redirect without format fallback (buffered %s)', async json => {
    const f = fixture([{ status: 307, body: rejectEndpoint.body }], { json, net: { maxRetries: 4 } });
    await f.start();
    const { result } = await f.turn();
    expect(result).toMatchObject({ isError: true, gatewayRedirectRefused: true });
    expect(f.requests.map(request => [request.url, request.init.redirect])).toEqual([[base + '/responses', 'error']]);
  });

  it.each([400, 401, 403, 404, 422])('does not switch after ordinary HTTP %s', async status => {
    const f = fixture([{ status, body: { error: { message: 'This model is not available for this account.' } } }],
      { json: true, net: { maxRetries: 2 } });
    await f.start();
    expect((await f.turn()).result.isError).toBe(true);
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
  });

  it.each([
    ['provider default', { reasoning_effort: undefined }], ['explicit none', { reasoning_effort: 'none' }],
    ['different cap', { max_tokens: 32_767 }],
    ['unverified stream', { stream: true }], ['unknown optional field', { response_format: { type: 'json_object' } }],
  ] satisfies Array<[string, AgentModelParams]>)('tries Responses for unmeasured %s', async (_case, overrides) => {
    const f = fixture([{ body: completed([text('Done.')]) }], { json: true });
    await f.start();
    expect((await f.turn({ modelParams: { ...stock, ...overrides } })).result.text).toBe('Done.');
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    if (overrides.response_format) expect(f.requests[0].body.text).toEqual({ format: overrides.response_format });
  });

  it('carries a retained image in Responses without requiring a measured row', async () => {
    const f = fixture([{ body: completed([text('image arrived')]) }, { body: completed([text('retained')]) }], { json: true });
    await f.start();
    await f.turn({ userAttachments: [{ kind: 'image', name: 'fixture.png', mime: 'image/png', dataBase64: PNG_BASE64 }] });
    await f.turn();
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses', base + '/responses']);
    expect(JSON.stringify(f.requests[1].body.input)).toContain('data:image/png;base64,');
  });

  it('uses the changed route base without requiring a measured row', async () => {
    const profile = BUILTIN_CONNECTION_REGISTRY.connectionProfile('unode')!;
    const registry = {
      ...BUILTIN_CONNECTION_REGISTRY,
      revision: BUILTIN_CONNECTION_REGISTRY.revision,
      connectionIdForProviderId: () => 'unode',
      legacyProviderIdForConnectionId: () => 'unode',
      connectionProfile: () => ({ ...profile, presentation: { ...profile.presentation, endpointDefault: 'https://fixture.invalid/prefix/v1' } }),
    };
    const f = fixture([{ body: completed([text('new base')]) }], { json: true, net: { connectionResolver: registry } });
    await f.start();
    expect((await f.turn()).result.text).toBe('new base');
    expect(f.requests.map(request => request.url)).toEqual(['https://fixture.invalid/prefix/v1/responses']);
  });

  it('reuses the exact reduced image in Responses history after restoring a completed turn', async () => {
    const photo = reducedFixture();
    const url = 'data:image/png;base64,' + photo.reducedImage!.dataBase64;
    const f = fixture([{ body: completed([text('seen')]) }], { json: true });
    await f.start();
    try {
      const { events } = await f.turn({ userAttachments: [photo] });
      expect(JSON.stringify(f.requests[0].body.input)).toContain(url);
      expect(JSON.stringify(f.requests[0].body.input)).toContain('the supplied image block is a reduced copy');
      expect(JSON.stringify(f.requests[0].body.input)).not.toContain(photo.dataBase64);
      expect(events.filter(event => event.kind === 'turn_input_delivered')).toEqual([expect.objectContaining({ userAttachments: [0] })]);
      const snapshot = f.backend.snapshot();
      const restored = fixture([{ body: completed([text('again')]) }], { json: true, snapshot });
      await restored.start();
      try {
        await restored.turn({}, 'Again.');
        expect(JSON.stringify(restored.requests[0].body.input)).toContain(url);
        expect(JSON.stringify(restored.requests[0].body.input)).not.toContain(photo.dataBase64);
      } finally { await restored.backend.stop(); }
    } finally { await f.backend.stop(); }
  });

  it('does not claim reduced-copy delivery on a Responses image refusal', async () => {
    const photo = reducedFixture();
    const rejected = { status: 400, body: { error: { code: 'unsupported_parameter', param: 'input_image' } } };
    const f = fixture([rejected, { body: completed([text('text only')]) }], { json: true, net: { maxRetries: 1 } });
    await f.start();
    try {
      const { events } = await f.turn({ userAttachments: [photo] });
      expect(JSON.stringify(f.requests[0].body.input)).toContain('the supplied image block is a reduced copy');
      expect(JSON.stringify(f.requests[1].body.input)).not.toContain('reduced copy');
      expect(JSON.stringify(f.requests[1].body.input)).not.toContain(photo.reducedImage!.dataBase64);
      expect(events.filter(event => event.kind === 'turn_input_delivered')).toEqual([expect.objectContaining({ userAttachments: [] })]);
    } finally { await f.backend.stop(); }
  });

  it('omits a provider-rejected image on retry and leaves text Responses eligible', async () => {
    const rejected = { status: 400, body: { error: { code: 'unsupported_parameter', param: 'input_image' } } };
    const f = fixture([rejected, { body: completed([text('text only')]) }, { body: completed([text('still on Responses')]) }],
      { json: true, net: { maxRetries: 1 } });
    await f.start();
    const { result, events } = await f.turn({
      userAttachments: [{ kind: 'image', name: 'fixture.png', mime: 'image/png', dataBase64: PNG_BASE64 }],
    });
    expect(result.text).toBe('text only');
    expect(JSON.stringify(f.requests[0].body)).toContain('input_image');
    expect(JSON.stringify(f.requests[1].body.input)).not.toContain(PNG_BASE64);
    expect(events.filter(event => event.kind === 'turn_input_delivered')).toEqual([expect.objectContaining({ userAttachments: [] })]);
    await f.turn();
    expect(f.requests[2].url).toBe(base + '/responses');
    expect(JSON.stringify(f.requests[2].body.input)).not.toContain(PNG_BASE64);
    const independentText = fixture([{ body: completed([text('qualified when text only')]) }], { json: true });
    await independentText.start();
    expect((await independentText.turn()).result.text).toBe('qualified when text only');
  });

  it('repairs a stated cap and a refused value and tries a different value on the same route', async () => {
    const f = fixture([
      { status: 400, body: { error: { param: 'max_output_tokens', message: 'Range of max_output_tokens should be [1, 4096]' } } },
      { status: 400, body: { error: { code: 'unsupported_value', param: 'temperature' } } },
      { body: completed([text('covered repairs')]) },
      { body: completed([text('different value')]) },
    ], { json: true, net: { maxRetries: 2 } });
    await f.start();
    const { events, result } = await f.turn({ modelParams: { ...stock, temperature: 0 } });
    expect(result.text).toBe('covered repairs');
    expect(f.requests.map(request => [request.url, request.body.max_output_tokens, request.body.temperature])).toEqual([
      [base + '/responses', 32_768, 0], [base + '/responses', 4096, 0], [base + '/responses', 4096, undefined],
    ]);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('refused the requested temperature') }));
    await f.turn({ modelParams: { ...stock, temperature: 0.1 } });
    expect(f.requests[3].body).toMatchObject({ temperature: 0.1, max_output_tokens: 4096 });
  });

  it('repairs a field named by a structured SSE error event', async () => {
    const f = fixture([
      { namedError: { type: 'error', code: 'unsupported_value', param: 'temperature' } },
      { events: [terminal([text('Repaired.')])] },
      { events: [terminal([text('Remembered.')])] },
    ], { net: { maxRetries: 1 } });
    await f.start();
    const attachments = { modelParams: { temperature: 0.15, top_p: 0.6 } };
    expect((await f.turn(attachments)).result.text).toBe('Repaired.');
    expect((await f.turn(attachments)).result.text).toBe('Remembered.');
    expect(f.requests.map(({ body }) => [body.temperature, body.top_p])).toEqual([
      [0.15, 0.6], [undefined, 0.6], [undefined, 0.6],
    ]);
  });

  it('repairs both sampling fields named in one Responses refusal', async () => {
    const f = fixture([
      { status: 400, body: { error: { message: 'temperature and top_p are not supported for this model.' } } },
      { body: completed([text('Repaired both.')]) },
      { body: completed([text('Remembered both.')]) },
      { body: completed([text('Tried both new values.')]) },
    ], { json: true, net: { maxRetries: 1 } });
    await f.start();
    const modelParams = { temperature: 0.15, top_p: 0.6 };
    const { events, result } = await f.turn({ modelParams });
    expect(result.text).toBe('Repaired both.');
    expect(events.filter(event => event.kind === 'runtime_notice').map(event => event.text)).toEqual([
      expect.stringContaining('refused the requested temperature'), expect.stringContaining('refused the requested top_p'),
    ]);
    expect((await f.turn({ modelParams })).result.text).toBe('Remembered both.');
    await f.turn({ modelParams: { temperature: 0.2, top_p: 0.7 } });
    expect(f.requests.map(({ url, body }) => [url, body.temperature, body.top_p])).toEqual([
      [base + '/responses', 0.15, 0.6], [base + '/responses', undefined, undefined],
      [base + '/responses', undefined, undefined], [base + '/responses', 0.2, 0.7],
    ]);
    expect(modelParams).toEqual({ temperature: 0.15, top_p: 0.6 });
  });

  it('repairs three sent fields in one Responses retry', async () => {
    const f = fixture([
      { status: 400, body: { error: { message: 'temperature, top_p and text.format are not supported.' } } },
      { body: completed([text('Repaired all three.')]) },
    ], { json: true, net: { maxRetries: 1 } });
    await f.start();
    const modelParams = { temperature: 0.15, top_p: 0.6, response_format: { type: 'json_object' as const } };

    const { events, result } = await f.turn({ modelParams });

    expect(result.text).toBe('Repaired all three.');
    expect(f.requests.map(({ url }) => url)).toEqual([base + '/responses', base + '/responses']);
    const [initial, retry] = f.requests.map(({ body }) => body);
    const { temperature, top_p, text: wireText, ...otherFields } = initial;
    expect({ temperature, top_p, response_format: wireText?.format }).toEqual(modelParams);
    expect(retry).toEqual(otherFields);
    const notices = events.filter(event => event.kind === 'runtime_notice').map(event => event.text);
    expect(notices).toHaveLength(3);
    expect(notices).toEqual(expect.arrayContaining([
      expect.stringContaining('refused the requested temperature setting'),
      expect.stringContaining('refused the requested top_p setting'),
      expect.stringContaining('refused the requested text setting'),
    ]));
  });

  it('repairs only the sent fields when a Responses refusal also names an unsent field', async () => {
    const sentParams = { temperature: 0.15, top_p: 0.6 };
    const modelParams = { ...sentParams, response_format: { type: 'json_object' as const } };
    const f = fixture([
      { status: 400, body: { error: { message: 'temperature, top_p and text.format are not supported.' } } },
      { body: completed([text('Repaired both sent fields.')]) },
      { body: completed([text('Used the saved format.')]) },
    ], { json: true, config: { modelParams }, net: { maxRetries: 1 } });
    await f.start();

    const { events, result } = await f.turn({ modelParams: sentParams });

    expect(result.text).toBe('Repaired both sent fields.');
    expect(f.requests.map(({ url }) => url)).toEqual([base + '/responses', base + '/responses']);
    const [initial, retry] = f.requests.map(({ body }) => body);
    const { temperature, top_p, ...otherFields } = initial;
    expect({ temperature, top_p }).toEqual(sentParams);
    expect(initial).not.toHaveProperty('text');
    expect(retry).toEqual(otherFields);
    const notices = events.filter(event => event.kind === 'runtime_notice').map(event => event.text);
    expect(notices).toHaveLength(2);
    expect(notices).toEqual(expect.arrayContaining([
      expect.stringContaining('refused the requested temperature setting'),
      expect.stringContaining('refused the requested top_p setting'),
    ]));
    expect(modelParams).toEqual({ temperature: 0.15, top_p: 0.6, response_format: { type: 'json_object' } });
    expect(sentParams).toEqual({ temperature: 0.15, top_p: 0.6 });

    expect((await f.turn({ modelParams })).result.text).toBe('Used the saved format.');
    expect(f.requests).toHaveLength(3);
    expect(f.requests[2].url).toBe(base + '/responses');
    expect(f.requests[2].body).toHaveProperty('text.format.type', 'json_object');
    expect(f.requests[2].body).not.toHaveProperty('temperature');
    expect(f.requests[2].body).not.toHaveProperty('top_p');
  });

  it('falls back on an explicit function-tool refusal and keeps text Responses eligible', async () => {
    const f = fixture([{ status: 400, body: { error: { code: 'tools_not_supported', param: 'tools' } } }, { body: chat() },
      { body: chat('remembered refusal') }, { body: completed([text('text-only response')]) }],
    { json: true, net: { maxRetries: 1 } });
    await f.start();
    const { result, events } = await f.turn();
    expect(result.text).toBe('chat answer');
    expect(events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice',
      text: expect.stringContaining('refused the Responses function tools') }));
    expect((await f.turn()).result.text).toBe('remembered refusal');
    vi.spyOn(f.backend as unknown as { turnToolSpecs(): unknown[] }, 'turnToolSpecs').mockReturnValue([]);
    expect((await f.turn()).result.text).toBe('text-only response');
    expect(f.requests.map(r => r.url)).toEqual([
      base + '/responses', base + '/chat/completions', base + '/chat/completions', base + '/responses',
    ]);
  });

  it('attempts a text-only Responses model and respects JSON output and stream off', async () => {
    const f = fixture([{ body: completed([text('{"done":true}')]) }]);
    vi.spyOn(f.backend as unknown as { turnToolSpecs(): unknown[] }, 'turnToolSpecs').mockReturnValue([]);
    await f.start();
    await f.turn({ modelParams: { stream: false, response_format: { type: 'json_object' } } });
    expect(f.requests[0].url).toBe(base + '/responses');
    expect(f.requests[0].body).toMatchObject({ stream: false, text: { format: { type: 'json_object' } } });
    expect(f.requests[0].body.tools).toBeUndefined();
  });

  it('reports refusal as an answer and output-limit incomplete usage without executing tool calls', async () => {
    const refusal = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot answer.' }] };
    const f = fixture([
      { body: completed([refusal], usage()) },
      { body: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [call()], usage: usage(25, 9) } },
    ], { json: true });
    await f.start();
    expect((await f.turn()).result).toMatchObject({ text: 'I cannot answer.', isError: false });
    const { events, result } = await f.turn();
    expect(result).toMatchObject({ isError: true, usage: { inputTokens: 25, outputTokens: 9, usageBasis: 'reported-partial' } });
    expect(events.filter(event => event.kind === 'tool_use')).toHaveLength(0);
  });

  it('checks egress again before requesting the continuation', async () => {
    const gate = vi.fn(async (_url: string) => {});
    gate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('fixture egress changed'));
    const f = fixture([{ body: completed([call()]) }], { json: true, net: { onBeforeEgress: gate } });
    await f.start();
    const { events, result } = await f.turn();
    expect(result.isError).toBe(true);
    expect(f.requests).toHaveLength(1);
    expect(gate.mock.calls).toEqual([[base + '/responses'], [base + '/responses']]);
    expect(events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
  });

  it('reconstructs from the canonical transcript after reload and drops opaque replay on a model switch', async () => {
    const f = fixture([{ body: completed([reasoning, call()]) }, { body: completed([text('finished')]) },
      { body: completed([text('same route')]) }, { body: completed([text('switched')]) }], { json: true });
    await f.start();
    await f.turn();
    const snapshot = f.backend.snapshot();
    await f.turn({}, 'same model turn');
    expect(JSON.stringify(f.requests[2].body)).toContain(reasoning.encrypted_content);
    await f.turn({ model: otherModel }, 'different model turn');
    expect(JSON.stringify(f.requests[3].body)).not.toContain(reasoning.encrypted_content);
    const restored = fixture([{ body: completed([text('restored')]) }], { json: true, snapshot });
    await restored.start();
    await restored.turn({}, 'restored turn');
    const { input } = restored.requests[0].body;
    expect(input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'call_fixture', name: 'read_file' }));
    expect(input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_fixture', output: expect.stringContaining('{') }));
    expect(JSON.stringify(input)).not.toContain(reasoning.encrypted_content);
  });

  it('keeps partial provider usage, unknown cache and reported figures distinct from estimates', async () => {
    const f = fixture([{ body: completed([text('partial')], { output_tokens: 4 }) },
      { body: completed([text('unreported')]) }, { body: completed([text('reported')], usage(9, 3)) }], { json: true });
    await f.start();
    const partial = await f.turn();
    expect(partial.result.usage).toMatchObject({ inputTokens: 0, outputTokens: 4, usageBasis: 'reported-partial' });
    expect(partial.events.filter(event => event.kind === 'usage_progress')).toHaveLength(0);
    expect((await f.turn()).result.usage).toMatchObject({ estimated: true, usageBasis: 'reconstructed' });
    const reported = await f.turn();
    expect(reported.result.usage).toMatchObject({ inputTokens: 9, outputTokens: 3, usageBasis: 'reported' });
    expect(reported.result.usage?.cachedInputTokens).toBeUndefined();
    expect(reported.events.filter(event => event.kind === 'usage_progress')).toEqual([
      { kind: 'usage_progress', singleRequest: true, attempt: 1, inputTokens: 9, outputTokens: 3 },
    ]);
  });

  it('retains XML recovery on the unqualified non-streaming Chat Completions path', async () => {
    const f = fixture([{ body: chat('<read_file><path>package.json</path><limit>1</limit></read_file>') }, { body: chat() }, { body: chat('next XML turn') }],
      { json: true, config: { model: 'unlisted-model' } });
    await f.start();
    const { events, result } = await f.turn();
    expect(result.text).toBe('chat answer');
    expect(events.filter(event => event.kind === 'tool_use')).toHaveLength(1);
    expect(f.requests.map(request => request.url)).toEqual([base + '/chat/completions', base + '/chat/completions']);
    expect(f.requests[0].body.tools).toBeDefined();
    // Text recovery latches XML for the next turn; the recovered tool result is still paired by the host.
    expect(f.requests[1].body.messages).toEqual(expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining('[Tool result: read_file]') })]));
    expect((await f.turn()).result.text).toBe('next XML turn');
    expect(f.requests[2].body.tools).toBeUndefined();
  });
});

describe('S1b Responses acceptance and ambiguity', () => {
  it.each([true, false])('preserves Responses wire mode and reports actual acceptance, buffered=%s', async json => {
    const receipt = handoffFixture('openai-compat');
    const f = fixture([{ body: completed([text('done')]), events: [terminal([text('done')])] }], {
      json, net: { onBeforeEgress: async () => { expect(receipt.receipt).not.toHaveBeenCalled(); } },
    });
    await f.start();
    await f.turn({ handoff: receipt.handoff, ...(json ? { modelParams: { ...stock, stream: false } } : {}) }, 'new instruction');
    expect(receipt.receipt).toHaveBeenCalledExactlyOnceWith(receipt.expected);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].url).toBe(base + '/responses');
    expect(f.requests[0].init.redirect).toBe('error');
    expect(JSON.stringify(f.requests[0].body.input)).toContain(JSON.stringify(receipt.handoff.preview + '\n\nnew instruction').slice(1,-1));
  });

  it.each([true, false])('does not fall back to Chat after a refused first Responses request, buffered=%s', async json => {
    const receipt = handoffFixture('openai-compat');
    const f = fixture([rejectEndpoint, { body: chat(), events: [terminal([text('done')])] }], { json, net: { maxRetries: 3 } });
    await f.start();
    await f.turn({ handoff: receipt.handoff, ...(json ? { modelParams: { ...stock, stream: false } } : {}) });
    expect(receipt.receipt).toHaveBeenCalledExactlyOnceWith({ ...receipt.expected, disposition: 'uncertain' });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
  });

  it('rechecks the claim after awaited route consent, before actual transport', async () => {
    let selected = true;
    const receipt = handoffFixture('openai-compat', () => selected);
    const f = fixture([], { net: { onBeforeEgress: async () => { await Promise.resolve(); selected = false; } } });
    await f.start();
    await f.turn({ handoff: receipt.handoff });
    expect(f.requests).toHaveLength(0);
    expect(receipt.receipt).toHaveBeenCalledExactlyOnceWith({ ...receipt.expected, disposition: 'not-handed' });
  });

  it('allows normal accepted tool continuation without another handoff receipt', async () => {
    const receipt = handoffFixture('openai-compat');
    const f = fixture([{ events: [terminal([call()])] }, { events: [terminal([text('done')])] }]);
    await f.start();
    await f.turn({ handoff: receipt.handoff });
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses', base + '/responses']);
    expect(receipt.receipt).toHaveBeenCalledExactlyOnceWith(receipt.expected);
  });
});

it.each([true, false])('keeps the Responses route and recognized guidance on a 403 (buffered=%s)', async json => {
  const f = fixture([{ status: 403, body: { error: { code: 'model_not_allowed', message: 'Model not allowed (request id: fixture-id)', type: 'new_api_error' } } }], { json });
  try {
    await f.start();
    const { events, result } = await f.turn();
    expect(result.isError).toBe(true);
    expect(f.requests.map(request => request.url)).toEqual([base + '/responses']);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'error', message: expect.stringContaining('This key or its group is not allowed to use the model.') }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'error', message: expect.stringContaining('fixture-id') }));
  } finally { await f.backend.stop(); }
});
