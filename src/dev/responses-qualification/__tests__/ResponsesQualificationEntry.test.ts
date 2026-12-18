import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activate } from '../ResponsesQualificationEntry';
import * as routing from '../../../routes/ConnectionRegistry';
import { EGRESS_CONSENT_DECLINES_KEY, EGRESS_CONSENT_KEY } from '../../../security/ModelEgressAuthority';
import { modelDeclineKey } from '../../../security/ImpliedConsent';

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  register: vi.fn((id, handler) => { host.handlers.set(id, handler); return { dispose: vi.fn() }; }),
  warning: vi.fn(),
  information: vi.fn(),
  configuration: vi.fn(),
  production: vi.fn(() => { throw new Error('Production entry loaded'); }),
}));

vi.mock('vscode', () => ({
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  commands: { registerCommand: host.register },
  window: { showWarningMessage: host.warning, showInformationMessage: host.information },
  workspace: { getConfiguration: host.configuration },
}));
vi.mock('../../../extension', host.production);

const unode = {
  command: 'unode.dev.qualifyUnodeResponses', connectionId: 'unode',
  base: 'https://www.unodetech.xyz/v1', destination: 'https://www.unodetech.xyz:443',
  host: 'www.unodetech.xyz', secret: 'roam.secret.UNODE_API_KEY',
};
const openai = {
  command: 'unode.dev.qualifyOpenAIResponses', connectionId: 'openai',
  base: 'https://api.openai.com/v1', destination: 'https://api.openai.com:443',
  host: 'api.openai.com', secret: 'roam.secret.OPENAI_API_KEY',
};
const model = 'gpt-6.1-sol';
const key = 'fixture-key-never-in-receipt';
const opaque = 'fixture-opaque-reasoning-never-in-receipt';
const reasoning = { type: 'reasoning', id: 'rs_fixture', encrypted_content: opaque, summary: [] };
const call = {
  type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'qualification_lookup',
  arguments: '{"name":"sample"}', status: 'completed',
};
const answer = (text: string) => ({
  type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }],
});
const cardFor = (route: typeof unode) => ({
  id: 'fixture-card', review: 'fixture-review', ownerApproval: 'fixture-approval',
  connectionId: route.connectionId, endpointBase: route.base, profileRevision: 1,
  model, maxRequests: 2, maxOutputTokens: 32_768,
  recordRequestIds: true,
});
const stageEfforts = (efforts: string[], maxRequests: number) => {
  vi.stubGlobal('__RESPONSES_QUALIFICATION_CARD__', { ...cardFor(unode), efforts, maxRequests });
};
const grantFor = (route: typeof unode) => ({
  host: route.host, destination: route.destination, profileId: route.connectionId, profileRevision: 1,
});
const usage = {
  input_tokens: 30, output_tokens: 10, total_tokens: 40, cost: 0,
  input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 4 },
  ignored: opaque,
};

function streams(...events: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n',
  );
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': 'req_fixture' } });
}

function terminal(output: unknown[], status = 'completed', type = `response.${status}`) {
  return { type, response: { id: 'resp_fixture', status, output, usage } };
}

const recorded: ReturnType<typeof fixture>[] = [];
const fetchRecorder = vi.fn<typeof fetch>();

function fixture(route = unode, extensionMode = 2) {
  const writes = vi.fn();
  const decisions = new Map<string, unknown>([
    [EGRESS_CONSENT_KEY, [grantFor(route)]],
    [EGRESS_CONSENT_DECLINES_KEY, []],
  ]);
  const globalState = { get: vi.fn(name => decisions.get(name)), update: writes, setKeysForSync: writes };
  const workspaceState = { get: vi.fn(), update: writes, setKeysForSync: writes };
  const secrets = { get: vi.fn(async name => name === route.secret ? key : undefined), store: writes, delete: writes };
  const settings = { inspect: vi.fn(), get: vi.fn(), update: writes };
  host.configuration.mockReturnValue(settings);
  const context = { globalState, workspaceState, secrets, extensionMode, subscriptions: [] };
  vi.stubGlobal('__RESPONSES_QUALIFICATION_CARD__', cardFor(route));
  activate(context as unknown as Parameters<typeof activate>[0]);
  const run = (...args: unknown[]) => host.handlers.get(route.command)?.(...args);
  const result = { writes, decisions, globalState, workspaceState, secrets, settings, run };
  recorded.push(result);
  return result;
}

beforeEach(() => {
  host.handlers.clear();
  host.warning.mockReset().mockImplementation(async (_message, options) => options?.modal ? 'Run qualification' : undefined);
  host.information.mockReset().mockResolvedValue(undefined);
  fetchRecorder.mockReset().mockRejectedValue(new Error('Unexpected request reached the recorder'));
  vi.stubGlobal('fetch', fetchRecorder);
});

afterEach(() => {
  expect(host.production).not.toHaveBeenCalled();
  for (const f of recorded.splice(0)) {
    expect(f.writes).not.toHaveBeenCalled();
    expect(f.workspaceState.get).not.toHaveBeenCalled();
    expect(f.settings.inspect).not.toHaveBeenCalled();
    expect(f.settings.get).not.toHaveBeenCalled();
    expect(f.globalState.get.mock.calls.flat().every(key => key === EGRESS_CONSENT_KEY || key === EGRESS_CONSENT_DECLINES_KEY)).toBe(true);
  }
  expect(host.configuration).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function expectNoSend() {
  expect(fetchRecorder).not.toHaveBeenCalled();
  expect(host.warning.mock.calls.some(([, options]) => options?.modal)).toBe(false);
}

describe('development Responses qualification entry', () => {
  it.each([unode, openai])('confirms and records two stateless streamed requests for $connectionId', async route => {
    const f = fixture(route);
    expect([...host.handlers.keys()]).toEqual([unode.command, openai.command]);
    fetchRecorder.mockResolvedValueOnce(streams(terminal([reasoning, call])))
      .mockResolvedValueOnce(streams(terminal([answer('cobalt-4827')])));
    host.warning.mockImplementationOnce(async () => {
      expect(fetchRecorder).not.toHaveBeenCalled();
      expect(f.secrets.get).toHaveBeenCalledExactlyOnceWith(route.secret);
      return 'Run qualification';
    });
    host.information.mockResolvedValueOnce('View receipt');

    const receipt = await f.run();
    const requests = fetchRecorder.mock.calls;
    expect(requests).toHaveLength(2);
    for (const [url, init] of requests) {
      expect(url).toBe(route.base + '/responses');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + key } });
    }
    const first = JSON.parse(requests[0][1]!.body as string);
    const second = JSON.parse(requests[1][1]!.body as string);
    const fields = { model, stream: true, store: false, max_output_tokens: 32_768, reasoning: { effort: 'medium' } };
    expect(first).toEqual({ ...fields, input: [expect.objectContaining({ role: 'user' })], tools: [expect.objectContaining({
      type: 'function', name: 'qualification_lookup', strict: false,
      parameters: { type: 'object', properties: { name: { type: 'string' }, uppercase: { type: 'boolean' } }, required: ['name'], additionalProperties: false },
    })] });
    expect(JSON.stringify(first)).not.toContain('cobalt-4827');
    expect(second).toEqual({ ...fields, input: [
      ...first.input, reasoning, call, { type: 'function_call_output', call_id: 'call_fixture', output: 'cobalt-4827' },
    ] });
    expect(host.warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(route.connectionId + ' and ' + model),
      { modal: true, detail: expect.stringContaining([
        route.base + '/responses',
        'Card fixture-card · Review fixture-review · Owner approval fixture-approval',
        'Reasoning efforts in order: medium.',
        'Up to 2 billable synthetic requests total with a cap of 32768 output tokens each.',
      ].join('\n')) },
      'Do not send',
      'Run qualification',
    );
    expect(receipt).toMatchObject({ outcome: 'passed', efforts: [{
      effort: 'medium', outcome: 'passed', replayedToolResult: true, optionalArgumentPresent: false, attempts: [
        { httpStatus: 200, requestId: 'req_fixture', responseId: 'resp_fixture', reasoningItems: 1, encryptedReasoningItems: 1,
          requestFields: ['input', 'max_output_tokens', 'model', 'reasoning', 'store', 'stream', 'tools'],
          usage: { input_tokens: 30, output_tokens: 10, cached_tokens: 0, reasoning_tokens: 4 }, reportedCost: 0 },
        { httpStatus: 200, reasoningItems: 0, requestFields: ['input', 'max_output_tokens', 'model', 'reasoning', 'store', 'stream'] },
      ],
    }] });
    const shown = JSON.stringify(host.information.mock.calls);
    for (const raw of [key, opaque, 'cobalt-4827', 'call_fixture']) {
      expect(JSON.stringify(receipt)).not.toContain(raw);
      expect(shown).not.toContain(raw);
    }
    expect(shown).toContain('fixture-card');
    expect(f.secrets.get.mock.calls).toEqual([[route.secret], [route.secret], [route.secret]]);
    await f.run();
    expect(fetchRecorder).toHaveBeenCalledTimes(2);
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringContaining('already used'));
  });

  it.each([
    { efforts: ['high', 'low'], maxRequests: 4 },
    { efforts: ['low', 'high', 'xhigh', 'max'], maxRequests: 8 },
  ])('confirms once and records $maxRequests ordered requests across the listed efforts', async ({ efforts, maxRequests }) => {
    const f = fixture();
    stageEfforts(efforts, maxRequests);
    for (const _effort of efforts) {
      fetchRecorder.mockResolvedValueOnce(streams(terminal([reasoning, call])))
        .mockResolvedValueOnce(streams(terminal([answer('cobalt-4827')])));
    }
    host.warning.mockImplementationOnce(async () => {
      expect(fetchRecorder).not.toHaveBeenCalled();
      return 'Run qualification';
    });

    expect(await f.run()).toMatchObject({
      outcome: 'passed',
      efforts: efforts.map(effort => ({
        effort, outcome: 'passed', replayedToolResult: true,
        attempts: [{ httpStatus: 200, reasoningItems: 1 }, { httpStatus: 200, reasoningItems: 0 }],
      })),
    });
    expect(host.warning).toHaveBeenCalledExactlyOnceWith(
      'Run the approved Responses qualification for unode and gpt-6.1-sol?',
      {
        modal: true,
        detail: [
          unode.base + '/responses',
          'Card fixture-card · Review fixture-review · Owner approval fixture-approval',
          `Reasoning efforts in order: ${efforts.join(', ')}.`,
          `Up to ${maxRequests} billable synthetic requests total with a cap of 32768 output tokens each.`,
          'Confirm that this card still has its approved budget. No workspace content is sent.',
        ].join('\n'),
      },
      'Do not send',
      'Run qualification',
    );
    const bodies = fetchRecorder.mock.calls.map(([url, init]) => {
      expect(url).toBe(unode.base + '/responses');
      return JSON.parse(init!.body as string);
    });
    expect(bodies).toEqual(efforts.flatMap(effort => [
      { ...bodies[0], reasoning: { effort } },
      { ...bodies[1], reasoning: { effort } },
    ]));
    expect(f.secrets.get).toHaveBeenCalledTimes(1 + maxRequests);

    await f.run();
    expect(fetchRecorder).toHaveBeenCalledTimes(maxRequests);
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringContaining('already used'));
  });

  it('keeps earlier and later results when an effort fails at either request', async () => {
    const f = fixture();
    stageEfforts(['low', 'high', 'xhigh', 'max'], 8);
    fetchRecorder
      .mockResolvedValueOnce(streams(terminal([call])))
      .mockResolvedValueOnce(streams(terminal([answer('cobalt-4827')])))
      .mockResolvedValueOnce(streams(terminal([{ ...call, arguments: '{"name":"sample","uppercase":true}' }])))
      .mockResolvedValueOnce(new Response(opaque, { status: 429 }))
      .mockRejectedValueOnce(new Error(opaque))
      .mockResolvedValueOnce(streams(terminal([call])))
      .mockResolvedValueOnce(streams(terminal([answer('cobalt-4827')])));
    const receipt = await f.run();
    expect(receipt).toMatchObject({
      outcome: 'inconclusive',
      efforts: [
        { effort: 'low', outcome: 'passed', optionalArgumentPresent: false, attempts: [{ httpStatus: 200 }, { httpStatus: 200 }] },
        { effort: 'high', outcome: 'inconclusive', optionalArgumentPresent: true, attempts: [{ httpStatus: 200 }, { httpStatus: 429 }] },
        { effort: 'xhigh', outcome: 'inconclusive', attempts: [{ requestFields: expect.any(Array) }] },
        { effort: 'max', outcome: 'passed', optionalArgumentPresent: false, attempts: [{ httpStatus: 200 }, { httpStatus: 200 }] },
      ],
    });
    expect(JSON.stringify(receipt)).not.toContain(opaque);
    expect(fetchRecorder.mock.calls.map(([, init]) => JSON.parse(init!.body as string).reasoning.effort))
      .toEqual(['low', 'low', 'high', 'high', 'xhigh', 'max', 'max']);
    expect(host.information).toHaveBeenCalledWith('Responses qualification inconclusive.', 'View receipt');
  });

  it.each(['egress revoked', 'credential changed'])('stops the batch between efforts when %s', async change => {
    const f = fixture();
    stageEfforts(['low', 'high', 'xhigh', 'max'], 8);
    fetchRecorder.mockResolvedValueOnce(streams(terminal([call]))).mockImplementationOnce(async () => {
      if (change === 'egress revoked') f.decisions.delete(EGRESS_CONSENT_KEY);
      else f.secrets.get.mockResolvedValue('new-fixture-key');
      return streams(terminal([answer('cobalt-4827')]));
    });
    expect(await f.run()).toMatchObject({
      outcome: 'blocked',
      efforts: [
        { effort: 'low', outcome: 'passed', attempts: [{ httpStatus: 200 }, { httpStatus: 200 }] },
        { effort: 'high', outcome: 'blocked', attempts: [] },
      ],
    });
    expect(f.secrets.get).toHaveBeenCalledTimes(4);
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringMatching(/grant is no longer current|API key changed/));
    f.decisions.set(EGRESS_CONSENT_KEY, [grantFor(unode)]);
    f.secrets.get.mockResolvedValue(key);
    await f.run();
    expect(fetchRecorder).toHaveBeenCalledTimes(2);
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringContaining('already used'));
  });

  it.each([1, 3])('registers nothing and touches no state in extension mode %s', async mode => {
    const f = fixture(unode, mode);
    await f.run();
    expect(host.register).not.toHaveBeenCalled();
    expect(f.secrets.get).not.toHaveBeenCalled();
    expect(f.globalState.get).not.toHaveBeenCalled();
    expectNoSend();
  });

  it('rejects model, task and command URI style payloads before reading any stores', async () => {
    const f = fixture();
    for (const argument of [undefined, 'command:' + unode.command, { endpoint: openai.base }, { model }, { key }, { file: 'workspace.txt' }]) {
      await f.run(argument);
    }
    expect(f.secrets.get).not.toHaveBeenCalled();
    expect(f.globalState.get).not.toHaveBeenCalled();
    expectNoSend();
  });

  it.each(['absent', 'blank', 'inaccessible'])('blocks a %s key before confirmation', async scenario => {
    const f = fixture();
    if (scenario === 'inaccessible') f.secrets.get.mockRejectedValue(new Error(key));
    else f.secrets.get.mockResolvedValue(scenario === 'blank' ? '   ' : undefined);
    await f.run();
    expect(host.warning).toHaveBeenCalledWith(expect.stringContaining('no accessible API key'));
    expectNoSend();
    expect(f.globalState.get).not.toHaveBeenCalled();
  });

  it('blocks a changed host route profile before reading secrets', async () => {
    const f = fixture();
    const registry = routing.BUILTIN_CONNECTION_REGISTRY;
    const profile = registry.connectionProfile('unode')!;
    vi.spyOn(registry, 'connectionProfile').mockReturnValue({
      ...profile, presentation: { ...profile.presentation, endpointDefault: openai.base },
    });
    await f.run();
    expect(f.secrets.get).not.toHaveBeenCalled();
    expect(f.globalState.get).not.toHaveBeenCalled();
    expectNoSend();
  });

  it.each(['missing', 'legacy host-only', 'wrong revision', 'other route', 'declined'])('blocks a %s egress decision without persisting', async scenario => {
    const f = fixture();
    if (scenario === 'missing') f.decisions.delete(EGRESS_CONSENT_KEY);
    if (scenario === 'legacy host-only') f.decisions.set(EGRESS_CONSENT_KEY, [unode.host]);
    if (scenario === 'wrong revision') f.decisions.set(EGRESS_CONSENT_KEY, [{ ...grantFor(unode), profileRevision: 2 }]);
    if (scenario === 'other route') f.decisions.set(EGRESS_CONSENT_KEY, [grantFor(openai)]);
    if (scenario === 'declined') f.decisions.set(EGRESS_CONSENT_DECLINES_KEY, [modelDeclineKey('unode', unode.destination)]);
    await f.run();
    expect(host.warning).toHaveBeenCalledWith(expect.stringContaining('no current model egress grant'));
    expectNoSend();
  });

  it.each([
    ['missing', null], ['other route', cardFor(openai)], ['wrong model', { ...cardFor(unode), model: 'other' }],
    ['wrong endpoint', { ...cardFor(unode), endpointBase: openai.base }],
    ['wrong revision', { ...cardFor(unode), profileRevision: 2 }],
    ['missing independent review', { ...cardFor(unode), review: '' }],
    ['missing approval', { ...cardFor(unode), ownerApproval: '' }],
    ['wrong budget', { ...cardFor(unode), maxRequests: 1 }],
    ['empty efforts', { ...cardFor(unode), efforts: [], maxRequests: 0 }],
    ['non-array efforts', { ...cardFor(unode), efforts: 'high' }],
    ['null efforts', { ...cardFor(unode), efforts: null }],
    ['unsupported effort', { ...cardFor(unode), efforts: ['minimal'] }],
    ['non-string effort', { ...cardFor(unode), efforts: [3] }],
    ['duplicate efforts', { ...cardFor(unode), efforts: ['high', 'high'], maxRequests: 4 }],
    ['under-budgeted efforts', { ...cardFor(unode), efforts: ['high', 'low'] }],
    ['over-budgeted efforts', { ...cardFor(unode), efforts: ['high', 'low'], maxRequests: 6 }],
    ['smaller cap without evidence', { ...cardFor(unode), maxOutputTokens: 512 }],
  ])('blocks a %s staged card', async (_label, card) => {
    const f = fixture();
    vi.stubGlobal('__RESPONSES_QUALIFICATION_CARD__', card);
    await f.run();
    expect(host.warning).toHaveBeenCalledWith(expect.stringContaining('Stage the reviewed route card'));
    expectNoSend();
  });

  it.each([undefined, 'Do not send'])('requires affirmative operator confirmation after a zero-argument invocation (%s)', async choice => {
    const f = fixture();
    host.warning.mockResolvedValueOnce(choice);
    await f.run();
    expect(host.warning).toHaveBeenCalledTimes(1);
    expect(fetchRecorder).not.toHaveBeenCalled();
  });

  it('does not duplicate requests or confirmations while the operator decides', async () => {
    const f = fixture();
    let dismiss!: () => void;
    const decision = new Promise<void>(resolve => { dismiss = resolve; });
    host.warning.mockImplementationOnce(() => decision);
    const pending = f.run();
    await vi.waitFor(() => expect(host.warning).toHaveBeenCalledTimes(1));
    await f.run();
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringContaining('already in progress'));
    dismiss();
    await pending;
    expect(fetchRecorder).not.toHaveBeenCalled();
  });

  it.each(['egress revoked', 'credential changed'])('rechecks authority after confirmation: %s', async change => {
    const f = fixture();
    host.warning.mockImplementationOnce(async () => {
      if (change === 'egress revoked') f.decisions.delete(EGRESS_CONSENT_KEY);
      else f.secrets.get.mockResolvedValue('new-fixture-key');
      return 'Run qualification';
    });
    await f.run();
    expect(fetchRecorder).not.toHaveBeenCalled();
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringMatching(/grant is no longer current|API key changed/));
  });

  it('rechecks egress between the tool call and continuation', async () => {
    const f = fixture();
    fetchRecorder.mockImplementationOnce(async () => {
      f.decisions.delete(EGRESS_CONSENT_KEY);
      return streams(terminal([reasoning, call]));
    });
    expect(await f.run()).toMatchObject({
      outcome: 'blocked',
      efforts: [{ effort: 'medium', outcome: 'blocked', attempts: [{ usage: { total_tokens: 40 } }] }],
    });
    expect(fetchRecorder).toHaveBeenCalledTimes(1);
    expect(host.warning).toHaveBeenLastCalledWith(expect.stringContaining('grant is no longer current'));
  });

  it('keeps request IDs out of the receipt without permission in the staged card', async () => {
    const f = fixture();
    vi.stubGlobal('__RESPONSES_QUALIFICATION_CARD__', { ...cardFor(unode), recordRequestIds: false });
    fetchRecorder.mockResolvedValueOnce(streams(terminal([call]))).mockResolvedValueOnce(streams(terminal([answer('cobalt-4827')])));
    const receipt = await f.run();
    expect(receipt).toMatchObject({ outcome: 'passed' });
    expect(JSON.stringify(receipt)).not.toMatch(/req_fixture|resp_fixture/);
  });

  it('validates and applies a supplied optional argument in memory', async () => {
    const f = fixture();
    fetchRecorder.mockResolvedValueOnce(streams(terminal([{ ...call, arguments: '{"name":"sample","uppercase":true}' }])))
      .mockResolvedValueOnce(streams(terminal([answer('COBALT-4827')])));
    expect(await f.run()).toMatchObject({ outcome: 'passed', efforts: [{ outcome: 'passed', optionalArgumentPresent: true }] });
    const second = JSON.parse(fetchRecorder.mock.calls[1][1]!.body as string);
    expect(second.input.at(-1)).toEqual({ type: 'function_call_output', call_id: 'call_fixture', output: 'COBALT-4827' });
  });

  it.each([
    ['tool args complete followed by failed terminal', [
      { type: 'response.output_item.done', item: call }, terminal([call], 'failed'),
    ]],
    ['missing terminal', [{ type: 'response.output_item.done', item: call }]],
    ['conflicting terminals', [terminal([call]), terminal([call], 'failed')]],
    ['completion with failed status', [terminal([call], 'failed', 'response.completed')]],
    ['duplicate calls', [terminal([call, call])]],
    ['wrong tool', [terminal([{ ...call, name: 'other' }])]],
    ['malformed arguments', [terminal([{ ...call, arguments: '{"name":' }])]],
    ['unknown argument', [terminal([{ ...call, arguments: '{"name":"sample","path":"workspace.txt"}' }])]],
    ['text-only success', [terminal([answer('cobalt-4827')])]],
  ])('sends no continuation for %s', async (_label, events) => {
    const f = fixture();
    fetchRecorder.mockResolvedValueOnce(streams(...events));
    expect(await f.run()).toMatchObject({
      outcome: 'inconclusive', efforts: [{ outcome: 'inconclusive', replayedToolResult: false }],
    });
    expect(fetchRecorder).toHaveBeenCalledTimes(1);
  });

  it.each(['wrong answer', 'failed terminal', 'HTTP error'])('does not qualify or retry a second request with %s', async outcome => {
    const f = fixture();
    fetchRecorder.mockResolvedValueOnce(streams(terminal([call]))).mockResolvedValueOnce(
      outcome === 'HTTP error' ? new Response(opaque, { status: 429 })
        : streams(outcome === 'wrong answer' ? terminal([answer('approximate')]) : terminal([], 'failed')),
    );
    const receipt = await f.run();
    expect(receipt).toMatchObject({ outcome: 'inconclusive' });
    expect(JSON.stringify(receipt)).not.toContain(opaque);
    expect(fetchRecorder).toHaveBeenCalledTimes(2);
  });
});
