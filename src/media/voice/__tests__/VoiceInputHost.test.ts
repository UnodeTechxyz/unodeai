import { describe, expect, it, vi } from 'vitest';
import { VoiceInputHost, type VoiceUpdate } from '../VoiceInputHost';
import { pcmToVoiceWav } from '../VoiceCaptureProtocol';
import { effectiveMediaModel } from '../../../models/MediaModelSelection';
import { captureAudioMemory } from '../../TranscriptionInput';
import { TranscriptionHost, type LivePreflight, type LiveSession, type TranscriptionRoute } from '../../TranscriptionHost';
import type { LiveTranscriptionResult } from '../../LiveTranscriptionClient';
import { VoiceCaptureError, type VoiceCaptureAdapter, type VoiceCaptureSession, type VoiceStreamCaptureEvents } from '../VoiceCaptureAdapter';
import { createVoiceCaptureAdapter } from '../platform/VoiceCapturePlatform';

async function flush() { for (let i = 0; i < 100; i++) await Promise.resolve(); }
function harness() {
  let now = 0; let tick = () => {}; let current = true; let key = 'fixture';
  let route: TranscriptionRoute | undefined = { connectionId: 'unode', revision: 1, endpointBase: 'https://fixture.invalid',
    model: 'gpt-transcribe', secretName: 'key', verifiedLimit: 1_920_044 };
  const updates: VoiceUpdate[] = [];
  const wav = pcmToVoiceWav(Buffer.alloc(32_000, 1));
  const session: VoiceCaptureSession = {
    stop: vi.fn(async () => ({ wav, samples: 16_000 })), cancel: vi.fn(async () => {}),
  };
  const start = vi.fn<VoiceCaptureAdapter['start']>(async (_spec, events) => { events.ready(); return session; });
  const capture: VoiceCaptureAdapter = { availability: vi.fn(async () => ({ supported: true as const })), start, reobserveRelease: vi.fn(),
    permissionDeniedMessage: createVoiceCaptureAdapter('win32', 'x64', true, 'fixture').permissionDeniedMessage };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ text: '<literal>', usage: { type: 'duration', seconds: 1 } })));
  const modelEgress = vi.fn(async () => {}), audioEgress = vi.fn(async () => {}), receipt = vi.fn();
  const environmentKeyAvailable = vi.fn((_name: string) => false);
  const transcription = new TranscriptionHost({ route: () => route, secret: async () => key, environmentKeyAvailable, modelEgress, audioEgress,
    egressCurrent: () => true, activity: () => {}, receipt, fetch });
  const finish = vi.fn();
  const boundary = vi.fn(async () => 'proceed' as 'proceed' | 'stopped');
  const host = new VoiceInputHost({ capture, transcription, savedKeyConnection: (agentId, live) => transcription.voiceSavedKeyConnection(agentId, live), beginRequest: () => ({ requestId: 'voice-fixture',
    boundary, finish }), now: () => now, schedule: fn => { tick = fn; return () => {}; } });
  const composer = { generation: 'generation', agentId: 'member', current: () => current, update: (u: VoiceUpdate) => updates.push(u) };
  const startVoice = async () => {
    await host.start(composer);
    return updates.at(-1)!.sessionId;
  };
  const record = async () => {
    const id = await startVoice();
    host.visible('generation', id); await flush(); return id;
  };
  return { host, composer, capture, transcription, environmentKeyAvailable, start, session, updates, fetch, modelEgress, audioEgress, receipt, wav, finish, boundary, startVoice, record,
    setKey: (value: string) => { key = value; }, setRoute: (value?: TranscriptionRoute) => { route = value; },
    hide: () => { current = false; }, advance: (ms: number) => { now += ms; tick(); } };
}

describe('Voice input host', () => {
  it('Environment-only key explains saved-key requirement for recorded voice', async () => {
    const h = harness();
    expect(await h.host.availability('member')).toHaveProperty('disclosure');
    h.setKey('');
    expect(await h.host.availability('member')).not.toHaveProperty('keySettingsConnection');
    h.environmentKeyAvailable.mockImplementation(name => name === 'key');
    expect(await h.host.availability('member')).toEqual({
      reason: 'Voice needs an API key saved in UnodeAi.', keySettingsConnection: 'unode',
    });
    await h.host.start(h.composer);
    expect(h.updates.at(-1)?.status).toBe('Voice needs an API key saved in UnodeAi.');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('requires visible acknowledgement and one exclusive session, then releases before upload', async () => {
    const h = harness();
    const id = await h.startVoice();
    expect(h.start).not.toHaveBeenCalled();
    await h.host.start(h.composer);
    expect(h.updates).toHaveLength(1);
    expect(await h.host.availability('sibling')).toMatchObject({ reason: expect.stringContaining('busy') });
    h.host.visible('other', id); await flush();
    expect(h.start).not.toHaveBeenCalled();
    h.host.visible('generation', id); await flush();
    expect(h.start).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)?.state).toBe('recording');
    h.host.stop('generation', id); await flush();
    expect(h.session.stop).toHaveBeenCalledOnce();
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(vi.mocked(h.session.stop).mock.invocationCallOrder[0]).toBeLessThan(h.fetch.mock.invocationCallOrder[0]);
    expect(h.modelEgress).toHaveBeenCalledOnce(); expect(h.audioEgress).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)).toMatchObject({ state: 'complete', text: '<literal>' });
    expect(JSON.stringify(h.receipt.mock.calls)).not.toContain('sha256');
    expect(JSON.stringify(h.receipt.mock.calls)).not.toContain('<literal>');
    expect(h.wav.every(byte => byte === 0)).toBe(true);
    expect(h.finish).toHaveBeenCalledOnce();
  });
  it('shows gateway guidance on a failed batch dictation without changing the draft', async () => {
    const h = harness();
    h.fetch.mockResolvedValueOnce(Response.json({ error: { code: 'insufficient_user_quota', message: 'Fixture refusal' } }, { status: 403 }));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: expect.stringContaining('The gateway reports that the account funds are not enough for this request. Top up the account') });
    expect(h.updates.at(-1)?.text).toBeUndefined();
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.finish).toHaveBeenCalledOnce();
  });

  it('refuses a missing key before opening capture', async () => {
    const h = harness(); h.setKey('');
    await h.startVoice();
    expect(h.updates.at(-1)?.state).toBe('error');
    expect(h.start).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled();
  });
  it('uses the shared member override, inherit and off selection without fallback on invalid explicit routes', () => {
    const fallback = { connectionId: 'default', modelId: 'default-model' };
    const member = { connectionId: 'member', modelId: 'member-model' };
    expect(effectiveMediaModel('inherit', fallback)).toEqual(fallback);
    expect(effectiveMediaModel(undefined, fallback)).toEqual(fallback);
    expect(effectiveMediaModel('off', fallback)).toBeUndefined();
    expect(effectiveMediaModel(member, fallback)).toEqual(member);
    const invalid = { connectionId: 'missing', modelId: 'missing-model' };
    expect(effectiveMediaModel(invalid, fallback)).toEqual(invalid);
  });
  it('cancels a pending adapter and releases the late session without upload', async () => {
    const h = harness();
    let resolve!: (value: VoiceCaptureSession) => void;
    h.start.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const id = await h.startVoice(); h.host.visible('generation', id); await flush();
    h.host.cancel('generation', id); resolve(h.session); await flush();
    expect(h.session.cancel).toHaveBeenCalledOnce(); expect(h.fetch).not.toHaveBeenCalled();
  });
  it('expires the visibility lease even without an explicit hide message', async () => {
    const h = harness(); await h.record(); h.advance(3001); await flush();
    expect(h.session.cancel).toHaveBeenCalledOnce(); expect(h.fetch).not.toHaveBeenCalled();
  });
  it('never uploads on the recording cap without explicit confirmation', async () => {
    const h = harness(); const id = await h.record();
    for (let i = 0; i < 60; i++) { h.host.heartbeat('generation', id); h.advance(1000); }
    await flush();
    expect(h.session.stop).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)?.state).toBe('ready-to-transcribe');
    expect(h.fetch).not.toHaveBeenCalled();
    h.host.transcribe('generation', id); await flush(); expect(h.fetch).toHaveBeenCalledOnce();
  });
  it('cancels on credential change', async () => {
    const h = harness(); await h.record(); h.setKey('changed'); h.advance(250); await flush();
    expect(h.session.cancel).not.toHaveBeenCalled();
    h.advance(750); await flush();
    expect(h.session.cancel).toHaveBeenCalledOnce(); expect(h.fetch).not.toHaveBeenCalled();
  });
  it('does not upload when native Cap arrives during manual Stop', async () => {
    const h = harness();
    let ended!: Parameters<VoiceCaptureAdapter['start']>[1]['ended'];
    h.start.mockImplementationOnce(async (_spec, events) => { ended = events.ended; events.ready(); return h.session; });
    let resolve!: (audio: { wav: Buffer; samples: number }) => void;
    vi.mocked(h.session.stop).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    ended('cap'); resolve({ wav: h.wav, samples: 16000 }); await flush();
    expect(h.updates.at(-1)?.state).toBe('ready-to-transcribe');
    expect(h.fetch).not.toHaveBeenCalled();
    h.host.cancel(); await flush();
  });
  it('surfaces privacy denial without upload or draft change', async () => {
    const h = harness(); h.start.mockRejectedValueOnce(new VoiceCaptureError('permission-denied'));
    await h.record();
    expect(h.updates.at(-1)?.status).toContain('Let desktop apps access your microphone');
    expect(h.updates.at(-1)?.status).toBe('Microphone access was denied. In Windows Settings > Privacy & security > Microphone, enable Microphone access and Let desktop apps access your microphone, then try again.');
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
  });
  it('cancels during host disposal', async () => {
    const next = harness(); await next.record(); next.host.dispose(); await flush();
    expect(next.session.cancel).toHaveBeenCalledOnce(); expect(next.fetch).not.toHaveBeenCalled();
  });
  it('waits for confirmed finalization before requesting provider access', async () => {
    const h = harness();
    let resolve!: (audio: { wav: Buffer; samples: number }) => void;
    vi.mocked(h.session.stop).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.updates.at(-1)?.state).toBe('stopping');
    expect(h.modelEgress).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled();
    resolve({ wav: h.wav, samples: 16_000 }); await flush();
    expect(h.fetch).toHaveBeenCalledOnce();
  });
  it('reports unconfirmed release at the cancellation deadline and blocks until release', async () => {
    const h = harness();
    let resolve!: () => void;
    vi.mocked(h.session.cancel).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const id = await h.record(); h.host.cancel('generation', id);
    h.advance(5001); await flush();
    expect(h.updates.at(-1)?.status).toBe('Microphone release not yet confirmed. Click the microphone to check again.');
    expect(await h.host.availability('member')).toMatchObject({ reason: expect.stringContaining('Microphone') });
    await h.host.start(h.composer);
    expect(h.capture.reobserveRelease).toHaveBeenCalledExactlyOnceWith(id);
    expect(h.start).toHaveBeenCalledOnce();
    resolve(); await flush();
    expect(await h.host.availability('member')).not.toHaveProperty('reason');
  });
  it('ignores an obsolete ended callback after a new capture starts', async () => {
    const h = harness();
    const id = await h.record();
    const obsolete = h.start.mock.calls[0][1];
    h.host.cancel('generation', id); await flush();
    const next = await h.record();
    obsolete.ended('failed'); await flush();
    expect(h.updates.at(-1)).toMatchObject({ sessionId: next, state: 'recording' });
    expect(h.session.cancel).toHaveBeenCalledOnce();
    h.host.cancel('generation', next); await flush();
    expect(await h.host.availability('member')).not.toHaveProperty('reason');
  });
  it('blocks another capture if device release cannot be confirmed', async () => {
    const h = harness();
    vi.mocked(h.session.stop).mockRejectedValueOnce(new Error('unknown'));
    vi.mocked(h.session.cancel).mockRejectedValueOnce(new Error('unknown'));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(await h.host.availability('member')).toMatchObject({ reason: expect.stringContaining('Microphone') });
    await h.host.start(h.composer); expect(h.start).toHaveBeenCalledOnce();
  });
  it('never opens unsupported capture or an unavailable route', async () => {
    const h = harness();
    vi.mocked(h.capture.availability).mockResolvedValueOnce({ supported: false, reason: 'Unsupported' });
    const unsupported = await h.startVoice();
    h.host.visible('generation', unsupported); await flush();
    expect(h.start).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled();
    expect(h.updates.at(-1)?.state).toBe('error');
    h.setRoute(undefined);
    await h.startVoice();
    expect(h.start).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled();
  });
  it('route change invalidates a recording', async () => {
    const h = harness(); const id = await h.record(); h.setRoute(undefined);
    h.host.stop('generation', id); h.advance(250); await flush();
    expect(h.session.stop).not.toHaveBeenCalled();
    expect(h.session.cancel).toHaveBeenCalledOnce(); expect(h.fetch).not.toHaveBeenCalled();
  });
  it('hidden surface invalidates a recording', async () => {
    const next = harness(); await next.record(); next.hide(); next.advance(250); await flush();
    expect(next.session.cancel).toHaveBeenCalledOnce(); expect(next.fetch).not.toHaveBeenCalled();
  });
  it('does not fetch after model egress refusal', async () => {
    const h = harness(); h.modelEgress.mockRejectedValueOnce(new Error('refused'));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.audioEgress).not.toHaveBeenCalled(); expect(h.fetch).not.toHaveBeenCalled();
    expect(h.updates.at(-1)?.state).toBe('error');
  });
  it('does not fetch after audio egress refusal', async () => {
    const h = harness(); h.audioEgress.mockRejectedValueOnce(new Error('refused'));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.modelEgress).toHaveBeenCalledOnce(); expect(h.fetch).not.toHaveBeenCalled();
    expect(h.updates.at(-1)?.state).toBe('error');
  });
  it('does not fetch after an effect boundary refusal', async () => {
    const h = harness(); h.boundary.mockResolvedValueOnce('stopped');
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.fetch).not.toHaveBeenCalled(); expect(h.audioEgress).not.toHaveBeenCalled();
    expect(h.updates.at(-1)?.state).toBe('error');
  });
  it('drops cap audio after confirmation deadline', async () => {
    const h = harness(); const id = await h.record();
    for (let i = 0; i < 60; i++) { h.host.heartbeat('generation', id); h.advance(1000); }
    await flush();
    for (let i = 0; i < 31; i++) { h.host.heartbeat('generation', id); h.advance(1000); }
    await flush(); h.host.transcribe('generation', id); await flush();
    expect(h.fetch).not.toHaveBeenCalled(); expect(h.wav.every(byte => byte === 0)).toBe(true);
  });
  it('never inserts a late provider response after cancellation', async () => {
    const h = harness();
    let resolve!: (value: Response) => void;
    h.fetch.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.fetch).toHaveBeenCalledOnce();
    h.host.cancel('generation', id);
    resolve(new Response(JSON.stringify({ text: 'late text', usage: { type: 'duration', seconds: 1 } })));
    await flush();
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.finish).toHaveBeenCalledOnce();
    expect(h.wav.every(byte => byte === 0)).toBe(true);
  });
  it('pins the smaller route duration and byte cap before capture opens', async () => {
    const h = harness();
    h.setRoute({ connectionId: 'unode', revision: 1, endpointBase: 'https://fixture.invalid',
      model: 'gpt-transcribe', secretName: 'key', verifiedLimit: 64_044,
      contract: { url: 'https://fixture.invalid/transcribe', responseFormat: 'json', maxInputSeconds: 1, contractRevision: 1 } });
    await h.record();
    expect(h.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxSamples: 16000, maxBytes: 32000, maxMs: 1000 }), expect.anything());
    h.host.cancel(); await flush();
  });
  it('suppresses stale success from an injected transport even if it ignores abort', async () => {
    const h = harness();
    let resolve!: (result: Awaited<ReturnType<TranscriptionHost['transcribe']>>) => void;
    vi.spyOn(h.transcription, 'transcribe').mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    h.host.cancel('generation', id);
    expect(h.wav.every(byte => byte === 0)).toBe(true);
    resolve({ state: 'succeeded', mayHaveCost: true, usage: { seconds: 1, pricing: { basis: 'unavailable' } },
      transcript: { text: 'late', languages: [], segments: [] },
      media: { operationId: 'fixture', filename: 'dictation.wav', byteCount: 32044, model: 'model', receiver: 'fixture' } });
    await flush();
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.finish).toHaveBeenCalledOnce();
  });
  it('does not retry an unknown outcome', async () => {
    const h = harness();
    const transcribe = vi.spyOn(h.transcription, 'transcribe').mockResolvedValue({ state: 'outcome-unknown', mayHaveCost: true,
      media: { operationId: 'fixture', filename: 'dictation.wav', byteCount: 32044, model: 'model', receiver: 'fixture' } });
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(transcribe).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)?.status).toContain('unknown');
    expect(h.updates.at(-1)?.status).toContain('charge');
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
  });
  it('never inserts partial transcript from an incomplete response', async () => {
    const h = harness();
    vi.spyOn(h.transcription, 'transcribe').mockResolvedValueOnce({ state: 'incomplete', mayHaveCost: true,
      message: 'fixture', missing: { startSeconds: 0, endSeconds: 1 }, parts: [],
      transcript: { text: 'partial', languages: [], segments: [] },
      media: { operationId: 'fixture', filename: 'dictation.wav', byteCount: 32044, model: 'model', receiver: 'fixture' } } as Awaited<ReturnType<TranscriptionHost['transcribe']>>);
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.updates.at(-1)?.state).toBe('error');
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
  });
  it('reports provider failure without inserting text or retrying', async () => {
    const h = harness();
    h.fetch.mockResolvedValueOnce(new Response('refused', { status: 500 }));
    const id = await h.record(); h.host.stop('generation', id); await flush();
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)?.state).toBe('error');
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.wav.every(byte => byte === 0)).toBe(true);
  });
  it('checks and owns memory, invalidates and wipes it on dispose', async () => {
    const wav = pcmToVoiceWav(Buffer.alloc(32000, 2));
    const input = await captureAudioMemory(wav, wav.length, 1, () => true, new AbortController().signal);
    wav.fill(0);
    expect(input.bytes[44]).toBe(2);
    expect(await input.current()).toBe(true);
    input.dispose(); expect(await input.current()).toBe(false);
    expect(input.bytes.every(byte => byte === 0)).toBe(true);
    const other = pcmToVoiceWav(Buffer.alloc(32000));
    const signal = new AbortController().signal;
    await expect(captureAudioMemory(other, other.length - 1, 1, () => true, signal)).rejects.toThrow('audio-size-unsupported');
    await expect(captureAudioMemory(other, other.length, 0.5, () => true, signal)).rejects.toThrow('audio-duration-unsupported');
    await expect(captureAudioMemory(Buffer.alloc(44), 100, 1, () => true, signal)).rejects.toThrow('audio-format-unsupported');
  });
});

describe('live host admission', () => {
  it.each(['unset', 'off'] as const)('offers setup for the %s choice without checking the microphone', async selection => {
    const capture = { availability: vi.fn(), start: vi.fn() };
    const transcription = { voicePreflight: vi.fn(), transcribe: vi.fn(), livePreflight: vi.fn(), openLive: vi.fn() };
    const host = new VoiceInputHost({ capture, transcription, beginRequest: vi.fn(),
      streaming: { selection: () => selection, transcription } });
    expect(await host.availability('member')).toEqual({ reason: 'Set up in Settings > Providers > Voice input.' });
    expect(capture.availability).not.toHaveBeenCalled();
    expect(transcription.livePreflight).not.toHaveBeenCalled();
  });

  it('reports a missing Darwin recorder before live preflight or request', async () => {
    const capture = createVoiceCaptureAdapter('darwin', 'arm64', true, 'fixture');
    const transcription = { voicePreflight: vi.fn(), transcribe: vi.fn(), livePreflight: vi.fn(), openLive: vi.fn() };
    const beginRequest = vi.fn();
    const host = new VoiceInputHost({ capture, transcription, beginRequest,
      streaming: { selection: () => 'unode-realtime', transcription }, schedule: () => () => {} });
    const updates: VoiceUpdate[] = [];
    const composer = { generation: 'fixture', agentId: 'member', current: () => true, update: (update: VoiceUpdate) => updates.push(update) };
    const status = 'Microphone capture is unavailable. Reinstall the trusted extension or type instead.';
    expect(await host.availability('member')).toEqual({ reason: status });
    expect(await host.start(composer)).toBe('unavailable');
    expect(updates.at(-1)).toMatchObject({ state: 'error', status });
    expect(transcription.livePreflight).not.toHaveBeenCalled();
    expect(transcription.openLive).not.toHaveBeenCalled();
    expect(beginRequest).not.toHaveBeenCalled();
  });

  it('refuses an unsupported capture adapter without preflight, request or batch fallback', async () => {
    const capture = { availability: vi.fn(async () => ({ supported: false as const, reason: 'Unsupported fixture platform.' })),
      start: vi.fn(), startStream: vi.fn() };
    const transcription = { voicePreflight: vi.fn(), transcribe: vi.fn(), livePreflight: vi.fn(), openLive: vi.fn() };
    const beginRequest = vi.fn();
    const host = new VoiceInputHost({ capture, transcription, beginRequest,
      streaming: { selection: () => 'unode-realtime', transcription }, schedule: () => () => {} });
    const updates: VoiceUpdate[] = [];
    expect(await host.start({ generation: 'fixture', agentId: 'member', current: () => true, update: u => updates.push(u) })).toBe('unavailable');
    expect(updates.at(-1)).toMatchObject({ state: 'error', status: 'Unsupported fixture platform.' });
    expect(transcription.livePreflight).not.toHaveBeenCalled();
    expect(transcription.voicePreflight).not.toHaveBeenCalled();
    expect(transcription.openLive).not.toHaveBeenCalled();
    expect(capture.start).not.toHaveBeenCalled();
    expect(capture.startStream).not.toHaveBeenCalled();
    expect(beginRequest).not.toHaveBeenCalled();
  });

  it('wipes a packet in flight when cancelled even if its append check has not resolved', async () => {
    let events!: VoiceStreamCaptureEvents;
    let held!: Uint8Array;
    let unblock!: (bytes: number) => void;
    const pin: LivePreflight = { route: { connectionId: 'unode', connectionLabel: 'Unode', revision: 1,
      endpointBase: 'https://fixture.invalid', model: 'gpt-live-transcribe', secretName: 'UNODE_API_KEY', method: 'realtime',
      contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 }, current: () => true, credentialsCurrent: async () => true };
    const remote = { appendBatch: vi.fn<LiveSession['appendBatch']>(packets => {
      [held] = packets;
      return new Promise(resolve => { unblock = resolve; });
    }),
      finish: vi.fn(), cancel: vi.fn(), current: async () => true };
    const streamCapture = { stop: vi.fn(), cancel: vi.fn(async () => {}) };
    const capture: VoiceCaptureAdapter = { availability: async () => ({ supported: true }), start: vi.fn(),
      startStream: async (_spec, callbacks) => { events = callbacks; events.ready(); return streamCapture; } };
    const transcription = { voicePreflight: vi.fn(), transcribe: vi.fn(), livePreflight: async () => pin, openLive: async () => remote };
    const host = new VoiceInputHost({ capture, transcription, streaming: { selection: () => 'unode-realtime', transcription },
      beginRequest: () => ({ requestId: 'fixture', boundary: vi.fn(), finish: vi.fn() }), schedule: () => () => {} });
    const updates: VoiceUpdate[] = [];
    await host.start({ generation: 'fixture', agentId: 'member', current: () => true, update: u => updates.push(u) });
    host.visible('fixture', updates.at(-1)!.sessionId); await flush();
    events.pcm(Buffer.alloc(4000, 1)); await flush();
    expect(held.some(value => value !== 0)).toBe(true);
    host.cancel();
    expect(held.every(value => value === 0)).toBe(true);
    expect(remote.cancel).toHaveBeenCalledOnce();
    unblock(0); await flush();
    expect(remote.finish).not.toHaveBeenCalled();
    expect(streamCapture.cancel).toHaveBeenCalledOnce();
  });});

describe('live host finalization integrity', () => {
  function finalizationHarness() {
    const samples = 101; // Odd sample count, with all output buffered until flush.
    const submittedBytes = 302; // floor(3 * 101 / 2) * 2
    let events!: VoiceStreamCaptureEvents;
    let publishPreview!: (text: string) => void;
    const preview = vi.fn();
    const pin: LivePreflight = { route: { connectionId: 'unode', connectionLabel: 'Unode', revision: 1,
      endpointBase: 'https://fixture.invalid', model: 'gpt-live-transcribe', secretName: 'UNODE_API_KEY', method: 'realtime',
      contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 }, current: () => true, credentialsCurrent: async () => true };
    const commit = vi.fn();
    const final = vi.fn<() => LiveTranscriptionResult>(() => ({ transcript: 'fixture final', submittedBytes }));
    const remote = {
      appendBatch: vi.fn<LiveSession['appendBatch']>(async packets => packets.reduce((bytes, packet) => bytes + packet.byteLength, 0)),
      cancel: vi.fn(), current: async () => true,
      finish: vi.fn<LiveSession['finish']>(async releaseAndFlush => {
        await releaseAndFlush();
        commit();
        return final();
      }),
    };
    const streamCapture = { stop: vi.fn(async () => ({ samples })), cancel: vi.fn(async () => {}) };
    const capture: VoiceCaptureAdapter = { availability: async () => ({ supported: true }), start: vi.fn(),
      startStream: async (_spec, callbacks) => { events = callbacks; events.ready(); return streamCapture; } };
    const transcription = { voicePreflight: vi.fn(), transcribe: vi.fn(), livePreflight: async () => pin,
      openLive: async (task: { onPreview?: (text: string) => void }) => { publishPreview = task.onPreview!; return remote; } };
    const host = new VoiceInputHost({ capture, transcription, streaming: { selection: () => 'unode-realtime', transcription },
      beginRequest: () => ({ requestId: 'fixture', boundary: vi.fn(), finish: vi.fn() }), now: () => 0, schedule: () => () => {} });
    const updates: VoiceUpdate[] = [];
    const record = async () => {
      await host.start({ generation: 'fixture', agentId: 'member', current: () => true, update: u => updates.push(u), preview });
      const id = updates.at(-1)!.sessionId;
      host.visible('fixture', id); await flush();
      expect(updates.at(-1)?.state).toBe('recording');
      events.pcm(Buffer.alloc(samples * 2, 1)); await flush();
      expect(remote.appendBatch).not.toHaveBeenCalled();
      return id;
    };
    return { host, record, updates, remote, streamCapture, commit, final, samples, submittedBytes, preview,
      publishPreview: (text: string) => publishPreview(text) };
  }

  it('keeps the newest preview units without splitting a surrogate pair and delivers the full final', async () => {
    const h = finalizationHarness();
    const id = await h.record();
    const firstTail = '🙂' + '字'.repeat(998);
    const final = 'old words' + firstTail + '!';
    h.publishPreview('old words' + firstTail);
    expect(h.preview).toHaveBeenLastCalledWith(id, firstTail);
    h.publishPreview(final);
    expect(h.preview).toHaveBeenLastCalledWith(id, '字'.repeat(998) + '!');
    h.final.mockReturnValueOnce({ transcript: final, submittedBytes: h.submittedBytes });
    h.host.stop('fixture', id);
    await flush();
    expect(h.updates.at(-1)).toMatchObject({ state: 'complete', text: final });
    expect(h.preview).toHaveBeenCalledTimes(2);
  });

  it('reports a withheld empty final separately from no speech, without delivering text', async () => {
    const h = finalizationHarness();
    h.final.mockReturnValueOnce({ transcript: '', transcriptWithheld: true, submittedBytes: h.submittedBytes });
    const id = await h.record();
    h.host.stop('fixture', id); await flush();
    expect(h.commit).toHaveBeenCalledOnce();
    expect(h.final).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Dictation was withheld. Existing draft kept.' });
    expect(h.updates.some(u => u.status === 'No speech transcribed.')).toBe(false);
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
  });

  it('cancels a flush with a mismatched submitted byte count before commit or result', async () => {
    const h = finalizationHarness();
    h.remote.appendBatch.mockResolvedValueOnce(h.submittedBytes - 2);
    const id = await h.record();
    h.host.stop('fixture', id); await flush();
    expect(h.remote.appendBatch).toHaveBeenCalledExactlyOnceWith([expect.any(Buffer)], expect.any(Function));
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.final).not.toHaveBeenCalled();
    expect(h.remote.cancel).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Recording could not be finalized. A charge may have occurred.' });
    expect(h.updates.every(u => u.text === undefined && u.state !== 'complete')).toBe(true);
  });

  it('rejects a mismatched released sample count before flushing, commit or result', async () => {
    const h = finalizationHarness();
    h.streamCapture.stop.mockResolvedValueOnce({ samples: h.samples - 1 });
    const id = await h.record();
    h.host.stop('fixture', id); await flush();
    expect(h.streamCapture.stop).toHaveBeenCalledOnce();
    // Reject at release, not at the later byte-count check after a flush.
    expect(h.remote.appendBatch).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.final).not.toHaveBeenCalled();
    expect(h.remote.cancel).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Recording could not be finalized. A charge may have occurred.' });
    expect(h.updates.every(u => u.text === undefined && u.state !== 'complete')).toBe(true);
  });
});
