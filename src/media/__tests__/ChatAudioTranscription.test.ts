import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { RequestBoundary } from '../../backend/requestBoundary';
import { TRANSCRIPTION_MAX_BYTES } from '../TranscriptionAudio';
import { TranscriptionHost, type TranscriptionRoute } from '../TranscriptionHost';

const GEMINI = 'gemini-3.8-flash';
const GROK = 'grok-4.6';
const BASE = 'https://gateway.example/tenant/v1';
const GEMINI_URL = 'https://gateway.example/v1beta/models/' + GEMINI + ':generateContent';
const CHAT_URL = BASE + '/chat/completions';
const SECRET = 'fixture-key-do-not-display';
const QUERY_SECRET = "fixture-key+/=& ?#'";
const ENCODED_QUERY_SECRET = 'fixture-key%2B%2F%3D%26+%3F%23%27';
const GEMINI_FETCH_URL = GEMINI_URL + '?key=' + SECRET;
const INSTRUCTION = 'Transcribe the attached recording verbatim, in the language spoken. Output only the transcript text: no summary, labels, timestamps or commentary. If there is no speech, output nothing.';
const OPENAI_INSTRUCTION = 'If you can hear the attached recording, reply with `TRANSCRIPT:` followed by the verbatim transcript in the language spoken, and nothing else. If you cannot access or hear any audio, reply with `NO_AUDIO:` followed by a short reason.';
const GLM_REPLY = "I don't have any audio attached to this conversation, so there's nothing to transcribe. If you upload or attach the recording, I'll transcribe it verbatim as requested.";

function wave(length = 32_044, sampleRate = 8_000) {
  const bytes = Buffer.alloc(length);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(length - 44, 40);
  return bytes;
}

function geminiReply(text = 'First second.', usage = true) {
  return Response.json({ candidates: [{ content: { parts: [{ text: text.slice(0, 6) }, { text: text.slice(6) }] } }],
    ...(usage ? { usageMetadata: { promptTokenCount: 24, candidatesTokenCount: 3 } } : {}) });
}

function openAIReply(content: unknown = [{ type: 'text', text: 'TRANS' }, { type: 'unknown', text: 'Ignore' }, { type: 'text', text: 'CRIPT: First second.' }]) {
  return Response.json({ choices: [{ message: { content } }],
    usage: { prompt_tokens: 30, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 7 } } });
}

function fixture(options: {
  model?: string; bytes?: Buffer; boundary?: RequestBoundary; fetch?: typeof fetch; method?: TranscriptionRoute['method']; secret?: string;
} = {}) {
  let route: TranscriptionRoute = { connectionId: 'custom:speech', connectionLabel: 'Speech', revision: 2, endpointBase: BASE,
    model: options.model ?? GEMINI, method: options.method ?? 'chat-audio', secretName: 'fixture', verifiedLimit: TRANSCRIPTION_MAX_BYTES };
  const bytes = options.bytes ?? wave();
  const secret = vi.fn(async () => options.secret ?? SECRET);
  const egressCurrent = vi.fn((_route: TranscriptionRoute, _url: string) => true);
  const modelEgress = vi.fn(async (_route: TranscriptionRoute, _task: unknown, _url: string) => {});
  const audioEgress = vi.fn(async () => {});
  const fetch = vi.fn<typeof globalThis.fetch>(options.fetch ?? (async () => geminiReply()));
  const uploadResponse = vi.fn();
  const activity = vi.fn();
  const started = vi.fn();
  const settled = vi.fn();
  const receipt = vi.fn();
  const host = new TranscriptionHost({
    route: () => route, secret, egressCurrent, modelEgress, audioEgress, fetch, uploadResponse, activity, started, settled, receipt,
  });
  const run = () => host.transcribe({
    agentId: 'agent', turnId: 'turn', signal: new AbortController().signal, current: () => true, boundary: options.boundary,
    prepare: async () => ({ name: 'speech.wav', sha256: createHash('sha256').update(bytes).digest('hex'), bytes, current: async () => true }),
  });
  return { host, run, bytes, fetch, secret, egressCurrent, modelEgress, audioEgress, uploadResponse, activity, started, settled, receipt,
    setRoute: (update: Partial<TranscriptionRoute>) => { route = { ...route, ...update }; } };
}

function bodyOf(call: Parameters<typeof fetch>) {
  return JSON.parse(String(call[1]?.body));
}

describe('chat audio transcription through TranscriptionHost', () => {
  it('dispatches Gemini through generateContent with exact inline bytes and reports its usage', async () => {
    const boundary = vi.fn<RequestBoundary>(async () => 'proceed');
    const h = fixture({ boundary, secret: QUERY_SECRET });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'succeeded', transcript: { text: 'First second.' },
      usage: { seconds: 2, tokens: { input: 24, output: 3 }, pricing: { basis: 'unavailable' } },
      media: { model: GEMINI, receiver: 'gateway.example' } });
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(GEMINI_URL + '?key=' + ENCODED_QUERY_SECRET, expect.objectContaining({
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
    }));
    expect(bodyOf(h.fetch.mock.calls[0])).toEqual({ contents: [{ role: 'user', parts: [
      { text: INSTRUCTION }, { inline_data: { mime_type: 'audio/wav', data: h.bytes.toString('base64') } },
    ] }] });
    expect(h.modelEgress.mock.calls.map(call => call[2])).toEqual([GEMINI_URL]);
    expect(h.egressCurrent).toHaveBeenCalled();
    expect(h.egressCurrent.mock.calls.every(call => call[1] === GEMINI_URL)).toBe(true);
    expect(h.audioEgress).toHaveBeenCalledExactlyOnceWith({ host: 'gateway.example', provider: 'Speech (' + GEMINI + ')',
      kind: 'transcription', mediaClass: 'audio', byteCount: h.bytes.length }, expect.anything());
    expect(boundary.mock.calls.map(call => call[0])).toEqual(['effect', 'provider-request']);
    expect(h.uploadResponse).toHaveBeenCalledOnce();
    expect(h.activity).toHaveBeenCalledWith(expect.anything(),
      'Transcribing speech.wav (32044 bytes) with ' + GEMINI + ' (chat audio) on Speech at gateway.example. Price estimate unavailable (2 s).');
    expect(h.receipt).toHaveBeenCalledOnce();
    const exposed = JSON.stringify([result, h.modelEgress.mock.calls, h.audioEgress.mock.calls, h.egressCurrent.mock.calls,
      h.activity.mock.calls, h.receipt.mock.calls, h.started.mock.calls, h.settled.mock.calls, h.uploadResponse.mock.calls]);
    expect(exposed).not.toContain(QUERY_SECRET);
    expect(exposed).not.toContain(ENCODED_QUERY_SECRET);
  });

  it('posts exact OpenAI-style input_audio and joins only text parts with reported usage', async () => {
    const h = fixture({ model: GROK, fetch: async () => openAIReply() });
    expect(await h.run()).toMatchObject({ state: 'succeeded', transcript: { text: 'First second.' },
      usage: { seconds: 2, tokens: { input: 30, output: 4, cachedInput: 7 } } });
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(CHAT_URL, expect.objectContaining({
      headers: { authorization: 'Bearer ' + SECRET, 'content-type': 'application/json' },
    }));
    expect(bodyOf(h.fetch.mock.calls[0])).toEqual({ model: GROK, messages: [{ role: 'user', content: [
      { type: 'text', text: OPENAI_INSTRUCTION }, { type: 'input_audio', input_audio: { data: h.bytes.toString('base64'), format: 'wav' } },
    ] }], stream: false });
  });

  it('remembers the fallback shape only on its route and model', async () => {
    const fallback = vi.fn<typeof fetch>(async url => new URL(String(url)).pathname.endsWith(':generateContent')
      ? Response.json({ error: { message: 'Unknown field inline_data' } }, { status: 400 })
      : openAIReply('TRANSCRIPT: Speech from fallback.'));
    const h = fixture({ fetch: fallback });
    expect(await h.run()).toMatchObject({ state: 'succeeded', transcript: { text: 'Speech from fallback.' } });
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([GEMINI_FETCH_URL, CHAT_URL]);
    expect(bodyOf(h.fetch.mock.calls[1]).messages[0].content[0].text).toBe(OPENAI_INSTRUCTION);
    expect(h.modelEgress.mock.calls.map(call => call[2])).toEqual([GEMINI_URL, CHAT_URL]);
    expect(h.started.mock.calls.map(call => call[1].operationId)).toEqual([
      expect.stringMatching(/^transcription-/), expect.stringMatching(/-attempt-2$/),
    ]);
    expect(h.settled.mock.calls.map(call => call[1].state)).toEqual(['service-failed', 'succeeded']);
    expect(h.uploadResponse).toHaveBeenCalledTimes(2);
    h.fetch.mockClear();
    expect(await h.run()).toMatchObject({ state: 'succeeded' });
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([CHAT_URL]);
    h.fetch.mockClear();
    h.setRoute({ revision: 3 });
    await h.run();
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([GEMINI_FETCH_URL, CHAT_URL]);
  });

  it('enforces the envelope when falling back from Gemini to OpenAI chat', async () => {
    const h = fixture({ fetch: async url => url === GEMINI_FETCH_URL
      ? new Response('Unsupported endpoint', { status: 405 }) : openAIReply('Unlabelled speech') });
    expect(await h.run()).toMatchObject({ state: 'service-failed', mayHaveCost: true,
      chatReplyFailure: 'unexpected-format', providerMessage: 'Unlabelled speech' });
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([GEMINI_FETCH_URL, CHAT_URL]);
  });

  it('accepts an unchanged Gemini reply when falling back from OpenAI chat', async () => {
    const text = '  Native plain text.\r\n';
    const h = fixture({ model: GROK, fetch: async url => url === CHAT_URL
      ? new Response('Unsupported endpoint', { status: 405 }) : geminiReply(text) });
    expect(await h.run()).toMatchObject({ state: 'succeeded', transcript: { text } });
    expect(bodyOf(h.fetch.mock.calls[1]).contents[0].parts[0].text).toBe(INSTRUCTION);
  });

  it('tries the other shape once when both shapes reject the request', async () => {
    const h = fixture({ model: GROK, fetch: async url => new Response('Unsupported endpoint', { status: url === CHAT_URL ? 405 : 501 }) });
    expect(await h.run()).toMatchObject({ state: 'service-failed', status: 501, providerMessage: 'Unsupported endpoint',
      message: expect.stringContaining('refused both chat audio request shapes') });
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([CHAT_URL, 'https://gateway.example/v1beta/models/' + GROK + ':generateContent?key=' + SECRET]);
  });

  it.each([400, 401, 429, 500, 504])('keeps the original shape after HTTP %d when no shape was identified', async status => {
    const reply = vi.fn<typeof fetch>().mockImplementationOnce(async () => new Response('Quota or connection error on this endpoint', { status }))
      .mockImplementation(async () => geminiReply());
    const h = fixture({ fetch: reply });
    expect(await h.run()).toMatchObject({ state: 'service-failed', status, providerMessage: 'Quota or connection error on this endpoint' });
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(await h.run()).toMatchObject({ state: 'succeeded' });
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([GEMINI_FETCH_URL, GEMINI_FETCH_URL]);
  });

  it('returns a redirect without following it or exposing its location', async () => {
    const h = fixture({ fetch: async (_url, init) => init?.redirect === 'manual'
      ? Response.redirect('https://other.example/?key=' + SECRET, 307)
      : geminiReply() });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'service-failed', status: 307, mayHaveCost: true });
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(GEMINI_FETCH_URL, expect.objectContaining({ redirect: 'manual' }));
    expect(JSON.stringify([result, h.receipt.mock.calls, h.activity.mock.calls])).not.toContain(SECRET);
  });

  it('redacts both the raw key and the authenticated URL echoed in a provider error', async () => {
    const h = fixture({ secret: QUERY_SECRET, fetch: async url => Response.json({ error: {
      message: 'Rejected ' + QUERY_SECRET + ' at ' + url,
    } }, { status: 403 }) });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'service-failed', status: 403,
      providerMessage: 'Rejected [redacted] at ' + GEMINI_URL + '?key=[redacted]' });
    expect(JSON.stringify(h.receipt.mock.calls)).not.toContain('providerMessage');
    const exposed = JSON.stringify([result, h.activity.mock.calls, h.receipt.mock.calls, h.settled.mock.calls]);
    expect(exposed).not.toContain(QUERY_SECRET);
    expect(exposed).not.toContain(ENCODED_QUERY_SECRET);
  });

  it('keeps the authenticated URL from a thrown fetch error out of results, receipts and logs', async () => {
    const h = fixture({ secret: QUERY_SECRET, fetch: async url => { throw new Error('Could not fetch ' + url); } });
    const logs = (['log', 'info', 'debug', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    try {
      const result = await h.run();
      expect(result).toMatchObject({ state: 'outcome-unknown', mayHaveCost: true });
      expect(h.fetch).toHaveBeenCalledOnce();
      expect(h.receipt).toHaveBeenCalledOnce();
      const exposed = JSON.stringify([result, h.receipt.mock.calls, h.activity.mock.calls, h.settled.mock.calls,
        logs.flatMap(log => log.mock.calls.map(args => args.map(String)))]);
      expect(exposed).not.toContain(QUERY_SECRET);
      expect(exposed).not.toContain(ENCODED_QUERY_SECRET);
    } finally {
      logs.forEach(log => log.mockRestore());
    }
  });

  it('redacts a Gemini key echoed into the transcript or request ID', async () => {
    const h = fixture({ fetch: async url => {
      const response = geminiReply('Read back ' + url);
      response.headers.set('x-request-id', 'echo-' + SECRET);
      return response;
    } });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'succeeded', transcript: { text: 'Read back ' + GEMINI_URL + '?key=[redacted]' } });
    expect(JSON.stringify([result, h.receipt.mock.calls, h.settled.mock.calls])).not.toContain(SECRET);
  });

  it('does not learn from transport loss or fall back after a successful response with no transcript', async () => {
    const reply = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('timeout')).mockImplementation(async () => geminiReply('  ', false));
    const h = fixture({ fetch: reply });
    expect(await h.run()).toMatchObject({ state: 'outcome-unknown' });
    expect(await h.run()).toMatchObject({ state: 'service-failed', message: expect.stringContaining('returned no transcript'),
      usage: { seconds: 2, pricing: { basis: 'unavailable' } } });
    expect(h.fetch.mock.calls.map(call => call[0])).toEqual([GEMINI_FETCH_URL, GEMINI_FETCH_URL]);
    expect(h.uploadResponse).toHaveBeenCalledOnce();
  });

  it.each(['**', '`\n`', '  _ _ ', '\u2014', '\u201c\u201d\u2014'])('reports no transcript for formatting-only Gemini content %j', async text => {
    const h = fixture({ fetch: async () => geminiReply(text) });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'service-failed', mayHaveCost: true,
      message: expect.stringContaining('The chat model returned no transcript.'),
      usage: { tokens: { input: 24, output: 3 } } });
    expect(result).not.toHaveProperty('transcript');
    expect(result).not.toHaveProperty('providerMessage');
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ state: 'service-failed' }));
    expect(h.receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outcome: expect.objectContaining({ state: 'service-failed' }),
    }));
  });

  it.each(['Yes', 'Yes.', '**Yes.**', '\u5b57', '\u4e2d', '\u9225', '42', '\u0664'])('keeps short Gemini content %j exactly as returned', async text => {
    const h = fixture({ fetch: async () => geminiReply(text) });
    expect(await h.run()).toMatchObject({ state: 'succeeded', transcript: { text } });
  });

  it.each([
    ['TRANSCRIPT: Yes.', 'Yes.'],
    ['**TRANSCRIPT:** \u4e2d', '\u4e2d'],
    [' \r\n_tRaNsCrIpT:_  **Yes.**\r\n  \u0664  ', '**Yes.**\r\n  \u0664'],
    ['```text\r\nTRANSCRIPT: Yes.\r\n```', 'Yes.'],
    ['~~~\nTRANSCRIPT: Yes.\n~~~~', 'Yes.'],
    ["TRANSCRIPT: I don't have any audio attached to this conversation.", "I don't have any audio attached to this conversation."],
  ])('accepts the envelope %j and keeps the transcript text', async (reply, text) => {
    const h = fixture({ model: GROK, fetch: async () => openAIReply(reply) });
    expect(await h.run()).toMatchObject({ state: 'succeeded', transcript: { text } });
  });

  it.each([
    ['TRANSCRIPT:', 'no-transcript', ''],
    ['TRANSCRIPT: **', 'no-transcript', '**'],
    ['NO_AUDIO: no attachment', 'no-audio', 'no attachment'],
    [GLM_REPLY, 'unexpected-format', GLM_REPLY],
    ['**', 'unexpected-format', '**'],
    ['Here it is: TRANSCRIPT: Yes.', 'unexpected-format', 'Here it is: TRANSCRIPT: Yes.'],
    ['**TRANSCRIPT: Yes.**', 'unexpected-format', '**TRANSCRIPT: Yes.**'],
    ['```\n```\nTRANSCRIPT: Yes.\n```\n```', 'unexpected-format', '``` ``` TRANSCRIPT: Yes. ``` ```'],
    ['```\nTRANSCRIPT: Yes.\n```\nFollowing text.\n```', 'unexpected-format', '``` TRANSCRIPT: Yes. ``` Following text. ```'],
    ['````\nTRANSCRIPT: Yes.\n```', 'unexpected-format', '```` TRANSCRIPT: Yes. ```'],
  ])('rejects the chat reply %j', async (reply, chatReplyFailure, providerMessage) => {
    const h = fixture({ model: GROK, fetch: async () => openAIReply(reply) });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'service-failed', mayHaveCost: true, status: 200, chatReplyFailure, providerMessage,
      usage: { tokens: { input: 30, output: 4, cachedInput: 7 } } });
    if (chatReplyFailure === 'no-transcript') {
      expect(result).toMatchObject({ message: expect.stringContaining('The chat model returned no transcript.') });
    }
    expect(result).not.toHaveProperty('transcript');
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.settled).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ state: 'service-failed' }));
    expect(h.receipt.mock.calls[0][0].outcome).not.toHaveProperty('providerMessage');
  });

  it('bounds and redacts a chat reason at a whole character before exposing it', async () => {
    const safe = 'Read "[redacted]" Bearer [redacted], [redacted], api_key=[redacted], ';
    const reason = 'Read "' + SECRET + '" \u0000Bearer private-token,\u202e sk-private, api_key=hidden,\n';
    const nonBmp = '\u{1f642}';
    const h = fixture({ model: GROK, fetch: async () => openAIReply('NO_AUDIO: ' + reason + nonBmp.repeat(300) + ' tail') });
    expect(await h.run()).toMatchObject({ state: 'service-failed',
      providerMessage: safe + nonBmp.repeat(300 - safe.length) });
    expect(h.receipt.mock.calls[0][0].outcome).not.toHaveProperty('providerMessage');
  });

  it('reports the redacted provider reason, keeps it out of receipts, and remembers format refusals per method', async () => {
    const h = fixture({ fetch: async () => Response.json({ error: {
      message: 'Unsupported audio format; Bearer fixture-key-do-not-display',
    } }, { status: 415, headers: { 'x-request-id': 'refused-1' } }) });
    expect(await h.run()).toMatchObject({ state: 'format-refused', providerMessage: 'Unsupported audio format; Bearer [redacted]',
      requestId: 'refused-1', providerConnection: 'Speech' });
    expect(h.receipt).toHaveBeenCalledWith(expect.objectContaining({
      outcome: expect.objectContaining({ status: 415, requestId: 'refused-1' }),
    }));
    expect(h.receipt.mock.calls[0][0].outcome).not.toHaveProperty('providerMessage');
    expect(await h.run()).toMatchObject({ state: 'refused', reason: 'format' });
    expect(h.fetch).toHaveBeenCalledOnce();
    h.setRoute({ method: 'transcription-endpoint' });
    expect(await h.run()).toMatchObject({ state: 'format-refused' });
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['model decline', 'audio decline', 'stale grant', 'stale secret'] as const)('sends nothing after %s', async scenario => {
    const h = fixture();
    if (scenario === 'model decline') h.modelEgress.mockRejectedValueOnce(new Error('declined'));
    if (scenario === 'audio decline') h.audioEgress.mockRejectedValueOnce(new Error('declined'));
    if (scenario === 'stale grant') h.egressCurrent.mockReturnValue(false);
    if (scenario === 'stale secret') h.secret.mockResolvedValueOnce('original').mockResolvedValue('new');
    expect(await h.run()).toMatchObject({ state: 'refused', mayHaveCost: false });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.uploadResponse).not.toHaveBeenCalled();
    expect(h.started).not.toHaveBeenCalled();
  });

  it.each(['chat-audio', 'transcription-endpoint'] as const)('sends nothing after switching from %s at the request boundary', async method => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<'proceed'>();
    const boundary: RequestBoundary = async kind => {
      if (kind === 'provider-request') {
        entered.resolve();
        return release.promise;
      }
      return 'proceed';
    };
    const h = fixture({ method, boundary });
    const run = h.run();
    await entered.promise;
    h.setRoute({ method: method === 'chat-audio' ? 'transcription-endpoint' : 'chat-audio' });
    release.resolve('proceed');
    expect(await run).toMatchObject({ state: 'refused', mayHaveCost: false });
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('splits a recording below the duration cap at the 14,000,000-byte per-request bound', async () => {
    const bytes = wave(14_000_002, 32_000);
    const uploads: Buffer[] = [];
    const boundary = vi.fn<RequestBoundary>(async () => 'proceed');
    const h = fixture({ bytes, boundary, fetch: async (_url, init) => {
      uploads.push(Buffer.from(bodyOf([GEMINI_URL, init]).contents[0].parts[1].inline_data.data, 'base64'));
      return geminiReply();
    } });
    expect(await h.run()).toMatchObject({ state: 'succeeded', transcript: { text: 'First second.\nFirst second.' },
      usage: { tokens: { input: 48, output: 6 } }, parts: [expect.anything(), expect.anything()] });
    expect(uploads).toHaveLength(2);
    expect(uploads.every(part => part.length <= 14_000_000)).toBe(true);
    expect(Buffer.concat(uploads.map(part => part.subarray(44))).equals(bytes.subarray(44))).toBe(true);
    expect(boundary.mock.calls.map(call => call[0])).toEqual(['effect', 'provider-request', 'provider-request']);
    expect(h.uploadResponse).toHaveBeenCalledTimes(2);
  });

  it('keeps the multipart duration policy for chat audio and names the missing range when a later part fails', async () => {
    const reply = vi.fn<typeof fetch>().mockImplementationOnce(async () => geminiReply())
      .mockImplementation(async () => new Response('Recording processing failed', { status: 500 }));
    const h = fixture({ bytes: wave(241 * 16_000 + 44), fetch: reply });
    expect(await h.run()).toMatchObject({ state: 'incomplete', missing: { startSeconds: 240, endSeconds: 241 },
      providerMessage: 'Recording processing failed', parts: [{ state: 'succeeded' }, { state: 'service-failed' }] });
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.receipt.mock.calls)).not.toContain('Recording processing failed');
  });

  it('keeps the chat failure category and quoted reason for an incomplete recording', async () => {
    const reply = vi.fn<typeof fetch>().mockImplementationOnce(async () => openAIReply('TRANSCRIPT: First part.'))
      .mockImplementationOnce(async () => openAIReply('NO_AUDIO: missing from the request'));
    const h = fixture({ model: GROK, bytes: wave(241 * 16_000 + 44), fetch: reply });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'incomplete', mayHaveCost: true, status: 200,
      chatReplyFailure: 'no-audio', providerMessage: 'missing from the request',
      missing: { startSeconds: 240, endSeconds: 241 }, parts: [{ state: 'succeeded' }, { state: 'service-failed' }] });
    expect(result).not.toHaveProperty('transcript');
    expect(JSON.stringify(h.receipt.mock.calls)).not.toContain('missing from the request');
  });
});

/*
 * v0.9.114: a provider can reflect the selected key in a SUCCESSFUL reply. Before this release only the Gemini shape
 * removed it; the OpenAI shape returned it into the transcript (the dictation draft) and the request ID (receipts).
 */
describe('the selected key echoed in a successful chat audio reply', () => {
  const ECHO = 'fixture-key"\+/= ?#&x';
  const forms = [ECHO, encodeURIComponent(ECHO), new URLSearchParams({ k: ECHO }).toString().slice(2), JSON.stringify(ECHO).slice(1, -1)];
  const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
    : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
  const leaked = (value: unknown, keys: readonly string[]) => strings(value).filter(text => keys.some(key => text.includes(key)));

  it.each(forms.map((form, index) => [index, form] as const))('OpenAI shape: form %i is removed from the transcript', async (_index, form) => {
    const h = fixture({ model: GROK, secret: ECHO, fetch: async () => openAIReply('TRANSCRIPT: before ' + form + ' after') });
    const result = await h.run();
    expect(result).toMatchObject({ state: 'succeeded', transcript: { text: 'before [redacted] after' } });
    expect(leaked([result, h.receipt.mock.calls, h.settled.mock.calls, h.activity.mock.calls], forms)).toEqual([]);
  });

  it('OpenAI shape: a request ID holding the key is dropped; an unrelated one is kept', async () => {
    const reply = (id: string) => { const response = openAIReply('TRANSCRIPT: hello'); response.headers.set('x-request-id', id); return response; };
    const echoed = fixture({ model: GROK, fetch: async () => reply('echo-' + SECRET) });
    const result = await echoed.run();
    expect(result).toMatchObject({ state: 'succeeded', transcript: { text: 'hello' } });
    expect(result).not.toHaveProperty('requestId');
    expect(leaked([result, echoed.receipt.mock.calls, echoed.settled.mock.calls], [SECRET])).toEqual([]);
    const plain = fixture({ model: GROK, fetch: async () => reply('req-123') });
    expect(await plain.run()).toMatchObject({ state: 'succeeded', requestId: 'req-123' });
  });

  it('a shape fallback finalizes each attempt before it is settled', async () => {
    const h = fixture({ model: GEMINI, fetch: async url => {
      if (String(url).includes(':generateContent')) {
        const refused = Response.json({ error: { message: 'Unknown endpoint generateContent' } }, { status: 404 });
        refused.headers.set('x-request-id', 'first-' + SECRET);
        return refused;
      }
      const response = openAIReply('TRANSCRIPT: said ' + SECRET);
      response.headers.set('x-request-id', 'second-' + SECRET);
      return response;
    } });
    const result = await h.run();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ state: 'succeeded', transcript: { text: 'said [redacted]' } });
    expect(h.settled.mock.calls.length).toBeGreaterThan(0);
    expect(leaked([result, h.receipt.mock.calls, h.settled.mock.calls, h.activity.mock.calls], [SECRET])).toEqual([]);
  });
});
