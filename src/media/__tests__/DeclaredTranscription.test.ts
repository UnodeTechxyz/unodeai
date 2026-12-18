/**
 * v0.9.111 (slice C2b, design §5.3/§6): transcription through a contract declared in Providers → Media capabilities.
 * Through the real accessor, route builder, host and sender: the declared endpoint on the connection's own origin, its
 * response format and no price. Verification samples are optional evidence.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MEDIA_CAPABILITIES_KEY, MediaCapabilityAuthority, readStoredMediaCapabilities } from '../MediaCapabilityAuthority';
import { declaredTranscriptionRoute, transcriptionRouteForModel, resolveLiveDictationRoute, liveDictationCatalogRefusal } from '../DeclaredTranscriptionRoute';
import { TranscriptionHost } from '../TranscriptionHost';
import { FORMAT_SAMPLE_MAX_SECONDS, verifyTranscriptionFormat, type FormatVerificationPorts } from '../TranscriptionFormatVerification';
import { manageMediaCapabilities, pickMediaModelId, type MediaCapabilityPromptUi, type TranscriptionFormatVerifier } from '../mediaCapabilityPrompts';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { saveHost } from '../../backend/__tests__/attachmentSaveFixtures';
import { TRANSCRIPTION_DURATION_MESSAGE, TRANSCRIPTION_MAX_BYTES } from '../TranscriptionAudio';
import { checkRecording } from '../TranscriptionInput';
import { UNODE_DEFAULT_BASE_URL } from '../../backend/openAICompatBaseUrl';

const SPEECH = { apiStyle: 'openai-multipart-transcription', relativeEndpoint: '/v2/speech/transcribe', maxInputBytes: 30_000_000,
  maxInputSeconds: 1_500, responseFormat: 'text' } as const;
const KEY = { connectionId: 'custom:speech', modelId: 'house-stt', operation: 'transcription' as const };
const SHA = 'a'.repeat(64);

function wavWithFrames(frames: number): Buffer {
  const data = Buffer.alloc(frames * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii'); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8_000, 24); header.writeUInt32LE(16_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii'); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
const wave = wavWithFrames(2 * 8_000);
const opus = () => readFileSync(join(__dirname, 'fixtures', 'audio', 'speech-opus.ogg'));

function setup(revision = 1) {
  const values = new Map<string, unknown>();
  const store = { get: (key: string) => values.get(key), update: vi.fn(async (key: string, value: unknown) => { values.set(key, structuredClone(value)); }) };
  let profileRevision = revision;
  const registry = () => new EffectiveConnectionRegistry({ registryRevision: profileRevision, profiles: [
    { connectionId: 'custom:speech', revision: profileRevision, displayName: 'Speech', endpointBase: 'https://speech.example.test/api', secretRef: 'speech-key' } as never,
  ] });
  const authority = new MediaCapabilityAuthority(store, registry, UNODE_DEFAULT_BASE_URL);
  const route = () => declaredTranscriptionRoute(authority, { connectionId: KEY.connectionId, modelId: KEY.modelId });
  return { authority, values, route, stored: () => readStoredMediaCapabilities(values.get(MEDIA_CAPABILITIES_KEY)),
    bumpConnection: () => { profileRevision += 1; } };
}

describe('a declared transcription contract', () => {
  it('transcribes with a manually entered model on its chosen gateway when listing fails, after upload consent', async () => {
    const { authority } = setup();
    const choice = await pickMediaModelId({
      title: 'Audio transcription model', capability: 'audio-transcription', connectionName: 'Speech', knownModels: new Map(),
      discover: async () => { throw Error('fixture /models unavailable'); }, current: () => true,
    }, {
      pick: async items => items.find(item => item.label === 'Enter model ID…' || item.label === 'Transcription endpoint'),
      input: async options => {
        expect(options.prompt).toBe('Enter the exact model ID on Speech');
        return ' house-stt ';
      },
    });
    expect(choice).toStrictEqual({ modelId: 'house-stt' });
    if (!choice) throw Error('No model returned');
    const route = () => transcriptionRouteForModel(authority, { connectionId: KEY.connectionId, ...choice });
    const fixture = await saveHost({ capabilities: ['read'] });
    const tools = fixture.tools('researcher');
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      expect(url).toBe('https://speech.example.test/api/audio/transcriptions');
      const request = new Request(url, init);
      expect(request.headers.get('authorization')).toBe('Bearer speech-fixture-key');
      expect(request.redirect).toBe('manual');
      const form = await request.formData();
      expect(form.get('response_format')).toBe('json');
      expect(form.get('model')).toBe('house-stt');
      expect(Buffer.from(await (form.get('file') as File).arrayBuffer())).toEqual(wave);
      return Response.json({ text: 'Transcript from the selected gateway.' });
    });
    const secret = vi.fn(async () => 'speech-fixture-key');
    const audioEgress = vi.fn(async () => {});
    const host = new TranscriptionHost({ route, secret, egressCurrent: () => true, receipt: () => {}, fetch, activity: () => {},
      modelEgress: async () => {}, audioEgress });
    tools.setTranscription({ host, turnId: () => 'selected-route' });
    try {
      await writeFile(join(fixture.root, 'memo.wav'), wave);
      expect(tools.specs().map(spec => spec.function.name)).toContain('transcribe_audio');
      audioEgress.mockRejectedValueOnce(Error('upload declined'));
      expect((await tools.run('transcribe_audio', { path: 'memo.wav' })).status).toBe('refused');
      expect(fetch).not.toHaveBeenCalled();
      const result = await tools.run('transcribe_audio', { path: 'memo.wav' });
      expect(result.status, result.output).toBe('success');
      expect(result.output).toContain('Transcript from the selected gateway.');
      expect(secret).toHaveBeenCalledWith(route()?.secretName);
      expect(fetch).toHaveBeenCalledOnce();
    } finally { tools.retire(); await fixture.assets.dispose(); }
  });

  // Codex's audit of c219bece, F3: a truthful small limit is accepted; only the host's existing 12-byte floor remains.
  it('accepts a source with small per-request limits, refusing only limits no upload can meet', async () => {
    const { authority } = setup();
    await expect(authority.declare({ ...KEY, contract: { ...SPEECH, maxInputSeconds: 0 } })).rejects.toThrow('media-contract-invalid');
    await expect(authority.declare({ ...KEY, contract: { ...SPEECH, maxInputBytes: 11 } })).rejects.toThrow('media-contract-invalid');
    expect(await authority.declare({ ...KEY, contract: { ...SPEECH, maxInputSeconds: 60, maxInputBytes: 500_000 } })).toMatchObject({ contractRevision: 1 });
  });

  it('records a verified format only for its current contract revision, keeps it on a price-only change, and drops it otherwise', async () => {
    const { authority, values, bumpConnection } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    expect(await authority.recordVerifiedFormat({ ...KEY, contractRevision: 2 }, { group: 'wav', verifiedOn: '2026-11-27', sampleSha256: SHA })).toBe(false);
    expect(await authority.recordVerifiedFormat({ ...KEY, contractRevision: 1 }, { group: 'wav', verifiedOn: '2026-11-27', sampleSha256: 'not-a-hash' })).toBe(false);
    expect(await authority.recordVerifiedFormat({ ...KEY, contractRevision: 1 }, { group: 'wav', verifiedOn: '2026-11-27', sampleSha256: SHA, requestId: 'req-1' })).toBe(true);
    expect(await authority.recordVerifiedFormat({ ...KEY, contractRevision: 1 }, { group: 'wav', verifiedOn: '2026-11-28', sampleSha256: SHA })).toBe(true);
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)?.verifiedFormats).toEqual([{ group: 'wav', verifiedOn: '2026-11-28', sampleSha256: SHA }]);
    const priced = await authority.declare({ ...KEY, contract: SPEECH, price: { asOf: '2026-11-27', source: 'Vendor page', note: 'USD 0.006 per minute' } });
    expect(priced).toMatchObject({ contractRevision: 1, verifiedFormats: [expect.objectContaining({ group: 'wav' })] });
    const changed = await authority.declare({ ...KEY, contract: { ...SPEECH, responseFormat: 'json' } });
    expect(changed).toMatchObject({ contractRevision: 2, verifiedFormats: [] });
    expect(await authority.recordVerifiedFormat({ ...KEY, contractRevision: 2 }, { group: 'flac', verifiedOn: '2026-11-27', sampleSha256: SHA })).toBe(true);
    // A malformed stored record is no record at all, not a partial one.
    const stored = values.get(MEDIA_CAPABILITIES_KEY) as { entries: Array<Record<string, unknown>> };
    expect(readStoredMediaCapabilities({ ...stored, entries: [{ ...stored.entries[0], verifiedFormats: [{ group: 'flac', verifiedOn: 'today', sampleSha256: SHA }] }] })).toEqual([]);
    bumpConnection();
    expect(await authority.recordVerifiedFormat({ ...KEY, contractRevision: 2 }, { group: 'wav', verifiedOn: '2026-11-27', sampleSha256: SHA })).toBe(false);
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)).toBeUndefined();
  });

  it('routes to the declared endpoint on the connection origin, at most 25,000,000 bytes', async () => {
    const { authority, route } = setup();
    expect(route()).toBeUndefined();
    await authority.declare({ ...KEY, contract: SPEECH });
    expect(route()).toEqual({ connectionId: 'custom:speech', connectionLabel: 'Speech', revision: 1, endpointBase: 'https://speech.example.test/api', model: 'house-stt',
      secretName: expect.any(String), verifiedLimit: 25_000_000,
      contract: { url: 'https://speech.example.test/api/v2/speech/transcribe', responseFormat: 'text', maxInputSeconds: 1_500, contractRevision: 1 } });
    await authority.recordVerifiedFormat({ ...KEY, contractRevision: 1 }, { group: 'ogg-opus', verifiedOn: '2026-11-27', sampleSha256: SHA });
    await authority.recordVerifiedFormat({ ...KEY, contractRevision: 1 }, { group: 'aiff', verifiedOn: '2026-11-27', sampleSha256: SHA });
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)?.verifiedFormats).toContainEqual(expect.objectContaining({ group: 'ogg-opus' }));
    expect(declaredTranscriptionRoute(authority, { connectionId: 'custom:speech', modelId: 'other-model' })).toBeUndefined();
    expect(declaredTranscriptionRoute(undefined, { connectionId: 'custom:speech', modelId: 'house-stt' })).toBeUndefined();
  });

  it('transcribes through the real host: the declared URL and response format, a plain-text reply and no price without a verified sample', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    const sent: Array<{ url: string; format: unknown; model: unknown }> = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      const form = init?.body as FormData;
      sent.push({ url: String(url), format: form.get('response_format'), model: form.get('model') });
      return new Response('  plain transcript body  ', { headers: { 'x-request-id': 'req-42' } });
    });
    const activity = vi.fn();
    const audioEgress = vi.fn(async () => {});
    const host = new TranscriptionHost({ route: () => route(), secret: async () => 'fixture-only', egressCurrent: () => true, receipt: () => {}, fetch, activity,
      modelEgress: async () => {}, audioEgress });
    const task = (bytes: Buffer, name: string) => ({ agentId: 'researcher', turnId: 'turn', signal: new AbortController().signal, current: () => true,
      prepare: async () => ({ name, bytes, sha256: 'fixture', current: async () => true }) });
    expect(host.availableFor('researcher')).toBe(true);
    const done = await host.transcribe(task(wave, 'memo.wav'));
    expect(done, JSON.stringify(done)).toMatchObject({ state: 'succeeded', transcript: { text: '  plain transcript body  ' } });
    expect(sent).toEqual([{ url: 'https://speech.example.test/api/v2/speech/transcribe', format: 'text', model: 'house-stt' }]);
    expect(audioEgress).toHaveBeenCalledWith(expect.objectContaining({ host: 'speech.example.test', provider: 'custom:speech (house-stt)' }), expect.anything());
    expect(activity).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('with house-stt on custom:speech at speech.example.test'));
    expect(activity.mock.calls.map(call => String(call[1])).join('\n')).not.toMatch(/About \$/);
    expect(done).not.toHaveProperty('usage.pricing.estimatedUsdAtList');
  });

  it('prices nothing for a declared proxy that reuses a Unode model id, and asks for its own key by connection', async () => {
    const { authority } = setup();
    await authority.declare({ connectionId: 'custom:speech', modelId: 'gpt-transcribe', operation: 'transcription', contract: { ...SPEECH, responseFormat: 'json' } });
    await authority.recordVerifiedFormat({ connectionId: 'custom:speech', modelId: 'gpt-transcribe', operation: 'transcription', contractRevision: 1 },
      { group: 'wav', verifiedOn: '2026-11-27', sampleSha256: SHA });
    const route = () => declaredTranscriptionRoute(authority, { connectionId: 'custom:speech', modelId: 'gpt-transcribe' });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ text: 'hello', usage: { type: 'duration', seconds: 2 } })));
    const activity = vi.fn();
    let key: string | undefined = undefined;
    const host = new TranscriptionHost({ route, secret: async () => key, egressCurrent: () => true, receipt: () => {}, fetch, activity,
      modelEgress: async () => {}, audioEgress: async () => {} });
    const task = { agentId: 'researcher', turnId: 'turn', signal: new AbortController().signal, current: () => true,
      prepare: async () => ({ name: 'memo.wav', bytes: wave, sha256: 'fixture', current: async () => true }) };
    expect(await host.transcribe(task)).toMatchObject({ state: 'unavailable', message: expect.stringContaining('this connection’s card') });
    key = 'fixture-only';
    const done = await host.transcribe(task);
    expect(done).toMatchObject({ state: 'succeeded', usage: { seconds: 2, pricing: { basis: 'unavailable' } } });
    expect(activity.mock.calls.map(call => String(call[1])).join('\n')).not.toMatch(/About \$/);
  });
});

describe('Verify a recording format…', () => {
  function ports(route: FormatVerificationPorts['route'], fetch: typeof globalThis.fetch, overrides: Partial<FormatVerificationPorts> = {}): FormatVerificationPorts {
    return { route, secret: async () => 'fixture-only', egressCurrent: () => true, modelEgress: async () => {}, audioEgress: async () => {},
      today: () => '2026-11-27', fetch, ...overrides };
  }

  it('records the sample group, its hash and request id after one send that returned text', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('hello there', { headers: { 'x-request-id': 'req-7' } }));
    const result = await verifyTranscriptionFormat(authority, { name: 'sample.ogg', bytes: opus() }, ports(route, fetch), new AbortController().signal);
    expect(result).toEqual({ state: 'recorded', group: 'ogg-opus', label: expect.stringContaining('Opus') });
    expect(fetch).toHaveBeenCalledOnce();
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)?.verifiedFormats).toEqual([{ group: 'ogg-opus', verifiedOn: '2026-11-27',
      sampleSha256: createHash('sha256').update(opus()).digest('hex'), requestId: 'req-7' }]);
  });

  it('records nothing for an empty transcript or a refused request, and says it may have cost', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    for (const [reply, message] of [
      [() => new Response('   '), 'The connection returned no text'],
      [() => new Response('unsupported', { status: 400 }), 'Speech refused the request (HTTP 400). It said: "unsupported"'],
    ] as const) {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => reply());
      const result = await verifyTranscriptionFormat(authority, { name: 'sample.wav', bytes: wave }, ports(route, fetch), new AbortController().signal);
      expect(result).toMatchObject({ state: 'not-recorded', mayHaveCost: true, message: expect.stringContaining(message) });
      expect(fetch).toHaveBeenCalledOnce();
    }
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)?.verifiedFormats).toEqual([]);
  });

  // Codex's audit of c219bece, F2: the live grants are re-checked by the sender right before the upload, after the
  // asynchronous container preparation; a withdrawn grant sends nothing and records nothing.
  it('sends nothing and records nothing when a grant is withdrawn after approval, while the container is prepared', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('hello'));
    let granted = true;
    let checks = 0;
    // Granted through both gates and the first check after them; withdrawn before the sender's own pre-upload checks.
    const egressCurrent = () => { checks += 1; if (checks > 1) granted = false; return granted; };
    const result = await verifyTranscriptionFormat(authority, { name: 'sample.ogg', bytes: opus() }, ports(route, fetch, { egressCurrent }),
      new AbortController().signal);
    expect(result).toMatchObject({ state: 'not-sent', message: expect.stringContaining('nothing was sent') });
    expect(checks).toBeGreaterThan(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)?.verifiedFormats).toEqual([]);
    // Still granted: the same sample is sent once and recorded.
    const allowed = await verifyTranscriptionFormat(authority, { name: 'sample.ogg', bytes: opus() }, ports(route, fetch), new AbortController().signal);
    expect(allowed).toMatchObject({ state: 'recorded', group: 'ogg-opus' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('takes a sample only within the declared request length', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: { ...SPEECH, maxInputSeconds: 60 } });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('hello'));
    expect(await verifyTranscriptionFormat(authority, { name: 'long.wav', bytes: wavWithFrames(61 * 8_000) }, ports(route, fetch), new AbortController().signal))
      .toMatchObject({ state: 'not-sent', message: expect.stringContaining('at most 60 seconds') });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends nothing when the upload is declined, the key is missing, the sample is too long, or the declaration changes during approval', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('hello'));
    const signal = new AbortController().signal;
    const sample = { name: 'sample.wav', bytes: wave };
    expect(await verifyTranscriptionFormat(authority, sample, ports(route, fetch, { audioEgress: async () => { throw new Error('declined'); } }), signal))
      .toMatchObject({ state: 'not-sent', message: expect.stringContaining('not approved') });
    expect(await verifyTranscriptionFormat(authority, sample, ports(route, fetch, { secret: async () => '  ' }), signal)).toMatchObject({ state: 'not-sent' });
    expect(await verifyTranscriptionFormat(authority, { name: 'long.wav', bytes: wavWithFrames((FORMAT_SAMPLE_MAX_SECONDS + 1) * 8_000) }, ports(route, fetch), signal))
      .toMatchObject({ state: 'not-sent', message: expect.stringContaining(`at most ${FORMAT_SAMPLE_MAX_SECONDS} seconds`) });
    expect(await verifyTranscriptionFormat(authority, sample, ports(route, fetch, {
      audioEgress: async () => { await authority.declare({ ...KEY, contract: { ...SPEECH, responseFormat: 'json' } }); } }), signal))
      .toMatchObject({ state: 'not-sent', message: expect.stringContaining('changed') });
    expect(fetch).not.toHaveBeenCalled();
    expect(authority.resolve(KEY.connectionId, KEY.modelId, KEY.operation)?.verifiedFormats).toEqual([]);
  });
});

describe('Providers → Media capabilities for transcription', () => {
  function scripted(answers: Array<string | boolean | undefined>, recording?: { name: string; bytes: Buffer }) {
    const notices: string[] = [];
    const confirms: string[] = [];
    const next = () => answers.shift();
    const ui: MediaCapabilityPromptUi = {
      pick: async items => { const want = next(); return want === undefined ? undefined : items.find(item => item.label.startsWith(String(want))); },
      pickMany: async () => undefined,
      input: async options => { const value = next(); if (typeof value !== 'string') return undefined; expect(options.validate(value)).toBeUndefined(); return value; },
      notice: text => { notices.push(text); },
      pickRecording: async () => recording,
      confirm: async text => { confirms.push(text); return next() === true; },
    };
    return { ui, notices, confirms };
  }

  it('declares a transcription model with its endpoint, limits and response format, and says no format is verified yet', async () => {
    const { authority, stored } = setup();
    const { ui, notices } = scripted(['Declare an audio transcription model', 'house-stt', '/audio/transcriptions', '25,000,000', '1500', 'verbose_json']);
    const changed = vi.fn();
    await manageMediaCapabilities(authority, 'custom:speech', 'Speech', ui, changed);
    expect(stored()).toEqual([expect.objectContaining({ modelId: 'house-stt', operation: 'transcription', contractRevision: 1,
      contract: { apiStyle: 'openai-multipart-transcription', relativeEndpoint: '/audio/transcriptions', maxInputBytes: 25_000_000, maxInputSeconds: 1_500, responseFormat: 'verbose_json' } })]);
    expect(changed).toHaveBeenCalledOnce();
    expect(notices.at(-1)).toContain('To record a successful sample, choose Verify a recording format… on this declaration.');
  });

  it('stores a truthful small per-request limit and refuses zero before anything is stored', async () => {
    const { authority, stored } = setup();
    let validation: string | undefined;
    const ui: MediaCapabilityPromptUi = {
      pick: async items => items.find(item => item.label.startsWith('Declare an audio transcription model')) ?? items[0],
      pickMany: async () => undefined,
      input: async options => {
        if (options.prompt.includes('longest audio')) {
          validation = options.validate('0');
          expect(options.validate('120')).toBeUndefined();
          return validation ? '120' : undefined;
        }
        if (options.prompt.includes('largest upload')) { expect(options.validate('500000')).toBeUndefined(); return '500000'; }
        return options.prompt.includes('model id') ? 'house-stt' : options.value;
      },
      notice: () => {},
    };
    await manageMediaCapabilities(authority, 'custom:speech', 'Speech', ui, () => {});
    expect(validation).toContain('from 1 to 86,400');
    expect(stored()).toEqual([expect.objectContaining({ contract: expect.objectContaining({ maxInputSeconds: 120, maxInputBytes: 500_000 }) })]);
  });

  it('verifies a format only after the person confirms the one send, and names the host and size', async () => {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: SPEECH });
    const entryLabel = 'Audio transcription · house-stt';
    const verify = vi.fn<TranscriptionFormatVerifier['verify']>(async () => ({ state: 'recorded', group: 'wav', label: 'WAV' }));
    const verifier: TranscriptionFormatVerifier = { route: () => route(), verify };
    const declined = scripted([entryLabel, 'Verify a recording format', false], { name: 'sample.wav', bytes: wave });
    await manageMediaCapabilities(authority, 'custom:speech', 'Speech', declined.ui, () => {}, verifier);
    expect(declined.confirms[0]).toMatch(/Send sample\.wav \(WAV, 2 s, 32,044 bytes\) once to speech\.example\.test for house-stt/);
    expect(verify).not.toHaveBeenCalled();
    const accepted = scripted([entryLabel, 'Verify a recording format', true], { name: 'sample.wav', bytes: wave });
    const changed = vi.fn();
    await manageMediaCapabilities(authority, 'custom:speech', 'Speech', accepted.ui, changed, verifier);
    expect(verify).toHaveBeenCalledExactlyOnceWith('house-stt', { name: 'sample.wav', bytes: wave });
    expect(changed).toHaveBeenCalledOnce();
    expect(accepted.notices.at(-1)).toContain('Verified for the multipart transcription endpoint.');
  });
});

describe('declared limits through the real transcribe_audio tool (Codex audit of c219bece, F1 and F3)', () => {
  async function declaredTool(contract: Record<string, unknown>, group = 'wav', reply?: (file: File) => Promise<Response>) {
    const { authority, route } = setup();
    await authority.declare({ ...KEY, contract: { ...SPEECH, ...contract } });
    await authority.recordVerifiedFormat({ ...KEY, contractRevision: 1 }, { group, verifiedOn: '2026-11-27', sampleSha256: SHA });
    const uploads: number[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const file = (init?.body as FormData).get('file') as File;
      uploads.push(file.size);
      return reply ? reply(file) : new Response(`part ${uploads.length}`);
    });
    const host = new TranscriptionHost({ route: () => route(), secret: async () => 'fixture-only', egressCurrent: () => true, receipt: () => {}, fetch,
      activity: () => {}, modelEgress: async () => {}, audioEgress: async () => {} });
    const fixture = await saveHost();
    const tools = fixture.tools();
    tools.setTranscription({ host, turnId: () => 'declared-turn' });
    return { fixture, tools, fetch, uploads };
  }

  it('transcribes and saves a 1,501-second recording for a declared source, in parts within its request length', async () => {
    const { fixture, tools, fetch, uploads } = await declaredTool({ maxInputSeconds: 240 });
    try {
      const long = wavWithFrames(1_501 * 8_000);
      expect(long.length).toBe(24_016_044);
      await writeFile(join(fixture.root, 'meeting.wav'), long);
      const done = await tools.run('transcribe_audio', { path: 'meeting.wav' });
      expect(done.status, done.output).toBe('success');
      expect(fetch).toHaveBeenCalledTimes(7);
      expect(uploads.every(size => size <= 240 * 16_000 + 44)).toBe(true);
      expect(await readFile(join(fixture.root, 'meeting.transcript.txt'), 'utf8')).toBe(['part 1', 'part 2', 'part 3', 'part 4', 'part 5', 'part 6', 'part 7'].join('\n'));
    } finally { tools.retire(); await fixture.assets.dispose(); }
  });

  it('keeps the Unode route at its 1,500-second limit for the same recording', async () => {
    const fixture = await saveHost();
    const tools = fixture.tools();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ text: 'never' })));
    const host = new TranscriptionHost({ route: () => ({ model: 'gpt-transcribe', connectionId: 'unode', revision: 1, endpointBase: UNODE_DEFAULT_BASE_URL,
      secretName: 'UNODE_API_KEY', verifiedLimit: TRANSCRIPTION_MAX_BYTES }), secret: async () => 'fixture-only', egressCurrent: () => true,
    receipt: () => {}, fetch, activity: () => {}, modelEgress: async () => {}, audioEgress: async () => {} });
    tools.setTranscription({ host, turnId: () => 'unode-turn' });
    try {
      await writeFile(join(fixture.root, 'meeting.wav'), wavWithFrames(1_501 * 8_000));
      expect(await tools.run('transcribe_audio', { path: 'meeting.wav' })).toMatchObject({ status: 'refused', output: expect.stringContaining(TRANSCRIPTION_DURATION_MESSAGE) });
      expect(fetch).not.toHaveBeenCalled();
    } finally { tools.retire(); await fixture.assets.dispose(); }
  });

  it('cuts parts to a small declared upload size and request length', async () => {
    const { fixture, tools, fetch, uploads } = await declaredTool({ maxInputSeconds: 60, maxInputBytes: 500_000 });
    try {
      // 120 s of 8 kHz 16-bit mono: 60 s parts would be 960,044 bytes, so each part is halved to 30 s (480,044 bytes).
      await writeFile(join(fixture.root, 'memo.wav'), wavWithFrames(120 * 8_000));
      const done = await tools.run('transcribe_audio', { path: 'memo.wav' });
      expect(done.status, done.output).toBe('success');
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(uploads).toEqual([480_044, 480_044, 480_044, 480_044]);
    } finally { tools.retire(); await fixture.assets.dispose(); }
  });

  // Codex's audit of 649e927a, F3: a container part's whole upload (preroll and packet rounding included) stays within
  // the declared request length. The provider measures every upload with the real parser and refuses one over 5 s.
  it('keeps every whole container upload within a 5-second declared source and returns the complete transcript', async () => {
    const seconds: number[] = [];
    const { fixture, tools, fetch } = await declaredTool({ maxInputSeconds: 5 }, 'ogg-opus', async file => {
      const checked = await checkRecording(Buffer.from(await file.arrayBuffer()), TRANSCRIPTION_MAX_BYTES, file.name, undefined, Number.POSITIVE_INFINITY);
      seconds.push(checked.seconds);
      return checked.seconds > 5 ? new Response('too long', { status: 400 }) : new Response(`part ${seconds.length}`);
    });
    try {
      await writeFile(join(fixture.root, 'speech.ogg'), opus());
      const done = await tools.run('transcribe_audio', { path: 'speech.ogg' });
      expect(done.status, done.output).toBe('success');
      expect(seconds.length).toBeGreaterThanOrEqual(4);
      expect(Math.max(...seconds)).toBeLessThanOrEqual(5);
      expect(fetch).toHaveBeenCalledTimes(seconds.length);
      expect(await readFile(join(fixture.root, 'speech.transcript.txt'), 'utf8')).toBe(seconds.map((_, index) => `part ${index + 1}`).join('\n'));
    } finally { tools.retire(); await fixture.assets.dispose(); }
  });
});

it('pins the exact live route to the registered Unode profile and never falls back to batch', async () => {
  const { authority } = setup();
  const live = resolveLiveDictationRoute(authority, 'unode-realtime');
  expect(live).toEqual({ connectionId: 'unode', connectionLabel: 'Unode', revision: 1,
    endpointBase: UNODE_DEFAULT_BASE_URL, model: 'gpt-live-transcribe', secretName: 'UNODE_API_KEY',
    method: 'realtime', contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 });
  for (const binding of ['off', 'unset', 'os-dictation'] as const) expect(resolveLiveDictationRoute(authority, binding)).toBeUndefined();
  expect(resolveLiveDictationRoute(authority, 'unode-realtime', true)).toBeUndefined();
  expect(resolveLiveDictationRoute(authority, 'unode-realtime', false, 'whisper-1')).toBeUndefined();
  expect(resolveLiveDictationRoute(undefined, 'unode-realtime')).toBeUndefined();
  const profile = authority.liveProfile('unode')!;
  for (const bad of [
    { ...profile, endpointBase: 'https://other.example.test/v1' },
    { ...profile, profile: { ...profile.profile, revision: 99 } },
    { ...profile, profile: { ...profile.profile, apiKeySecretName: 'OTHER' } },
  ]) {
    const spy = vi.spyOn(authority, 'liveProfile').mockReturnValue(bad);
    expect(resolveLiveDictationRoute(authority, 'unode-realtime')).toBeUndefined();
    spy.mockRestore();
  }
  const model = { connectionId: 'unode', modelId: 'gpt-live-transcribe' };
  expect(transcriptionRouteForModel(authority, model)).toBeUndefined();
  expect(transcriptionRouteForModel(authority, { ...model, method: 'chat-audio' })).toBeUndefined();
  expect(declaredTranscriptionRoute(authority, model)).toBeUndefined();
  expect(transcriptionRouteForModel(authority, { ...model, modelId: 'gpt-transcribe' })).toMatchObject({ endpointBase: live?.endpointBase, secretName: live?.secretName });
  const selected = await pickMediaModelId({ title: 'Files', capability: 'audio-transcription', connectionName: 'Unode',
    knownModels: new Map([[model.modelId, 'hint']]), discover: async () => [{ id: model.modelId, source: 'endpoint' }],
    current: () => true }, {
    pick: async items => { expect(items.map(item => item.label)).not.toContain(model.modelId); return items[0]; },
    input: async options => { expect(options.validate(model.modelId)).toBeDefined(); return model.modelId; },
  });
  expect(selected).toBeUndefined();
});

it('uses only current profile-scoped catalog evidence as a live route hint, with no discovery', () => {
  const { authority } = setup();
  const live = resolveLiveDictationRoute(authority, 'unode-realtime')!;
  const hint = { connectionId: live.connectionId, revision: live.revision, endpointBase: live.endpointBase,
    model: live.model, current: true, status: 'not-listed' as const };
  expect(liveDictationCatalogRefusal(live, hint)).toEqual({
    reason: 'gpt-live-transcribe is not listed by the configured Unode connection.', action: 'providers' });
  expect(resolveLiveDictationRoute(authority, 'unode-realtime', false, live.model, hint)).toBeUndefined();
  expect(liveDictationCatalogRefusal(live, { ...hint, status: 'not-allowed' })).toMatchObject({
    reason: 'Unode does not allow this key to use gpt-live-transcribe.', action: 'providers' });
  for (const stale of [{ ...hint, current: false }, { ...hint, revision: 99 }, { ...hint, endpointBase: 'https://stale.example.test/v1' },
    { ...hint, model: 'gpt-transcribe' }, { ...hint, connectionId: 'roam' }, { ...hint, status: 'available' as const }]) {
    expect(resolveLiveDictationRoute(authority, 'unode-realtime', false, live.model, stale)).toEqual(live);
  }
});
