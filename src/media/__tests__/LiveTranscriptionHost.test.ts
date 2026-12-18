import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TranscriptionHost, type LiveHostPorts, type LiveTask } from '../TranscriptionHost';
import type { LiveTranscriptionRoute } from '../DeclaredTranscriptionRoute';
import { createLiveProxyPolicy } from '../LiveProxyPolicy';
import { createPlatformLiveProxy } from '../voice/platform/LiveProxyPlatform';
import { createWindowsLiveProxy, WINDOWS_PROXY_READ_REASON, type WindowsProxySettings } from '../voice/platform/win32-x64/LiveProxyPlatform';
import { DarwinVoiceCapture } from '../voice/platform/darwin-arm64/DarwinVoiceCapture';
import { runDarwinRecorder } from '../voice/platform/darwin-arm64/VoiceRecorderCommand';
import { createMacLiveProxy, MAC_PROXY_READ_REASON } from '../voice/platform/darwin-arm64/LiveProxyPlatform';
import { VoiceInputHost, type VoiceUpdate } from '../voice/VoiceInputHost';
import { LivePcmPacketizer } from '../voice/LivePcmPacketizer';
import { VOICE_PERMISSION_TIMEOUT_MS, VoiceCaptureError, type VoiceCaptureAdapter, type VoiceStreamCaptureEvents, type VoiceStreamCaptureSession } from '../voice/VoiceCaptureAdapter';
import type { VoiceDictation } from '../../settings/AuthoritySettings';
import type { LiveSocket } from '../LiveTranscriptionTransport';

vi.mock('../voice/platform/darwin-arm64/VoiceRecorderCommand', () => ({ runDarwinRecorder: vi.fn() }));

function fixture(proxyPorts?: Pick<LiveHostPorts, 'proxy' | 'refreshProxy'>) {
  const events: string[] = [];
  const controller = new AbortController();
  const sentinel = randomUUID();
  let key = sentinel, visible = true, granted = true, proxy: 'direct' | 'unsupported' = 'direct';
  const route: LiveTranscriptionRoute = { connectionId: 'unode', connectionLabel: 'Unode', revision: 1, endpointBase: 'https://www.unodetech.xyz/v1',
    model: 'gpt-live-transcribe', secretName: 'UNODE_API_KEY', method: 'realtime', contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 };
  let activeRoute = route;
  let afterCompleted = () => {};
  let autoCreated = true, autoUpdated = true, autoCommitted = true, autoCompleted = true, finalText = sentinel;
  const socket = Object.assign(new EventEmitter(), { readyState: 1, protocol: '', bufferedAmount: 0,
    send: vi.fn((text: string, cb: () => void) => {
      cb();
      const type = JSON.parse(text).type;
      if (type === 'session.update' && autoUpdated) queueMicrotask(() => message({ type: 'session.updated' }));
      if (type === 'input_audio_buffer.commit' && autoCommitted) queueMicrotask(() => {
        message({ type: 'input_audio_buffer.committed', item_id: 'private-item' });
        if (autoCompleted) message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'private-item', transcript: finalText,
          unode_usage: { seconds: 1, cost_usd: 0 } });
        afterCompleted();
      });
    }),
    terminate: vi.fn(() => { socket.readyState = 3; socket.emit('close', 1006); }),
    close: vi.fn(() => { socket.readyState = 3; socket.emit('close', 1000); }),
  });
  const message = (event: unknown) => socket.emit('message', Buffer.from(JSON.stringify(event)), false);
  const live = {
    route: () => activeRoute, quote: vi.fn<LiveHostPorts['quote']>(() => undefined), proxy: () => proxy, ...proxyPorts,
    modelEgress: vi.fn(async () => { events.push('model'); }),
    audioEgress: vi.fn(async () => { events.push('media'); }),
    egressCurrent: () => granted,
    started: vi.fn(() => { events.push('started'); }), settled: vi.fn(() => { events.push('settled'); }), receipt: vi.fn(),
    factory: vi.fn(() => {
      events.push('socket');
      queueMicrotask(() => { socket.emit('open'); if (autoCreated) message({ type: 'session.created' }); });
      return socket as unknown as LiveSocket;
    }),
  } satisfies LiveHostPorts;
  const release = vi.fn();
  const task: LiveTask = { agentId: 'member', requestId: 'voice-original', signal: controller.signal, current: () => true,
    visibleAck: () => visible, finishRequest: vi.fn(() => { events.push('finish'); }),
    boundary: vi.fn(async (kind, detail) => { events.push(kind); detail?.onReservation?.(release); return 'proceed'; }),
  };
  const secret = vi.fn(async () => key);
  const delaySecret = (ms: number) => {
    const read = secret.getMockImplementation()!;
    secret.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, ms));
      return read();
    });
  };
  const holdSecret = () => {
    let answer!: () => void;
    const read = secret.getMockImplementation()!;
    const pending = new Promise<void>(resolve => { answer = resolve; });
    secret.mockImplementationOnce(async () => { await pending; return read(); });
    return answer;
  };
  const host = new TranscriptionHost({ route: () => undefined, secret, modelEgress: async () => {}, audioEgress: async () => {},
    egressCurrent: () => true, activity: () => {}, receipt: () => {}, live });
  return { host, live, route, task, controller, events, socket, sentinel, release, message, secret, delaySecret, holdSecret,
    blockCreated: () => { autoCreated = false; }, blockUpdated: () => { autoUpdated = false; }, blockCommit: () => { autoCommitted = false; }, blockFinal: () => { autoCompleted = false; },
    silentFinal: () => { finalText = ''; },
    hide: () => { visible = false; }, changeKey: () => { key = randomUUID(); }, revoke: () => { granted = false; },
    setProxy: () => { proxy = 'unsupported'; }, changeRoute: () => { activeRoute = { ...route, revision: 2 }; },
    changeKeyAtCompletion: () => { afterCompleted = () => { key = randomUUID(); }; } };
}
describe('gated live host', () => {
  it('does not issue a pin for a route outside the compiled profile revision', async () => {
    const f = fixture(); f.changeRoute();
    await expect(f.host.livePreflight('member')).resolves.toBeUndefined();
    expect(f.live.factory).not.toHaveBeenCalled();
  });
  it('gates one attempt, settles once, and persists no transcript, key, provider ID or audio', async () => {
    const f = fixture();
    const pin = (await f.host.livePreflight('member'))!;
    f.task.onAttempt = () => { f.events.push('attempt'); };
    const session = await f.host.openLive(f.task, pin);
    expect(f.events).toEqual(['model', 'effect', 'media', 'provider-request', 'attempt', 'started', 'socket']);
    expect(f.live.modelEgress).toHaveBeenCalledWith(f.route, f.task, 'https://www.unodetech.xyz/v1/realtime?intent=transcription&model=gpt-live-transcribe');
    expect(f.live.audioEgress).toHaveBeenCalledWith(expect.objectContaining({ quantityBasis: 'maximum', byteCount: 2880000 }), f.task);
    await session.appendBatch([Uint8Array.of(1, 2)]);
    const finishing = session.finish(async () => {});
    expect(session.finish(async () => { throw Error('duplicate'); })).toBe(finishing);
    const result = await finishing;
    expect(result.transcript).not.toContain(f.sentinel);
    session.cancel();
    expect(f.live.settled).toHaveBeenCalledTimes(1);
    expect(f.live.receipt).toHaveBeenCalledTimes(1);
    expect(f.live.receipt).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'voice-original', byteCount: 2, filename: 'Live dictation',
      outcome: { state: 'succeeded', mayHaveCost: true } }));
    expect(JSON.stringify(f.live.receipt.mock.calls)).not.toMatch(new RegExp(f.sentinel + '|private-item|transcript"'));
    expect(f.release).not.toHaveBeenCalled();
    expect(f.events.slice(-2)).toEqual(['settled', 'finish']);
  });
  it.each(['ack', 'key', 'route', 'proxy', 'grant'] as const)('refuses before socket on %s', async fault => {
    const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
    if (fault === 'ack') f.hide();
    if (fault === 'key') f.live.modelEgress.mockImplementationOnce(async () => f.changeKey());
    if (fault === 'route') f.live.modelEgress.mockImplementationOnce(async () => f.changeRoute());
    if (fault === 'proxy') f.setProxy();
    if (fault === 'grant') f.live.audioEgress.mockImplementationOnce(async () => f.revoke());
    await expect(f.host.openLive(f.task, pin)).rejects.toThrow();
    expect(f.live.factory).not.toHaveBeenCalled();
    expect(f.live.started).not.toHaveBeenCalled();
    expect(f.live.settled).not.toHaveBeenCalled();
    expect(f.task.finishRequest).toHaveBeenCalledTimes(1);
  });
  it('cancels while a gate is held without any later reservation or socket', async () => {
    const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
    let releaseGate!: () => void;
    f.live.modelEgress.mockImplementationOnce(() => new Promise<void>(resolve => { releaseGate = resolve; }));
    const open = f.host.openLive(f.task, pin);
    const rejected = expect(open).rejects.toThrow();
    await vi.waitFor(() => expect(releaseGate).toBeTypeOf('function'));
    f.controller.abort();
    expect(f.task.finishRequest).toHaveBeenCalledTimes(1);
    releaseGate();
    await rejected;
    expect(f.task.boundary).not.toHaveBeenCalled();
    expect(f.live.factory).not.toHaveBeenCalled();
  });
  it('counts an uncertain constructor failure once and never publishes its raw exception', async () => {
    const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
    f.live.factory.mockImplementationOnce(() => { throw new Error(f.sentinel); });
    await expect(f.host.openLive(f.task, pin)).rejects.toThrow('charge may be unknown');
    expect(f.live.settled).toHaveBeenCalledTimes(1);
    expect(f.live.receipt).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.live.receipt.mock.calls)).not.toContain(f.sentinel);
    expect(f.release).not.toHaveBeenCalled();
  });
  it.each(['append', 'finish'] as const)('preserves exactly one charge sentence on service close during %s', async operation => {
    const f = fixture(); const session = await f.host.openLive(f.task, (await f.host.livePreflight('member'))!);
    if (operation === 'finish') await session.appendBatch([Uint8Array.of(1, 2)]);
    // Deliver the peer close synchronously during the next audio append or commit send.
    f.socket.send.mockImplementationOnce((_text, cb) => {
      cb(); f.socket.readyState = 3; f.socket.emit('close', 4000);
    });
    const pending = operation === 'append' ? session.appendBatch([Uint8Array.of(1, 2)]) : session.finish(async () => {});
    await expect(pending).rejects.toThrow(/^Live dictation service failed; result and charge may be unknown\. Try a new dictation later\.$/);
    expect(f.live.settled).toHaveBeenCalledOnce();
    expect(f.task.finishRequest).toHaveBeenCalledOnce();
  });

  it('keeps matched usage when a credential change withholds the final draft', async () => {
    const f = fixture(); const session = await f.host.openLive(f.task, (await f.host.livePreflight('member'))!);
    await session.appendBatch([Uint8Array.of(1, 2)]);
    f.changeKeyAtCompletion();
    await expect(session.finish(async () => {})).rejects.toThrow('charge may have occurred');
    expect(f.live.settled).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
      state: 'failed', usage: { gatewaySeconds: 1, reportedCostNanoUsd: '0' },
    }));
  });
  it('refuses model or media denial, and a proxy change during reservation', async () => {
    for (const gate of ['modelEgress', 'audioEgress'] as const) {
      const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
      f.live[gate].mockRejectedValueOnce(new Error(f.sentinel));
      await expect(f.host.openLive(f.task, pin)).rejects.not.toThrow(f.sentinel);
      expect(f.live.factory).not.toHaveBeenCalled();
    }
    const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
    vi.mocked(f.task.boundary).mockImplementation(async (kind, detail) => {
      if (kind === 'provider-request') { detail?.onReservation?.(f.release); f.setProxy(); }
      return 'proceed';
    });
    await expect(f.host.openLive(f.task, pin)).rejects.toThrow('Proxy not supported');
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.live.factory).not.toHaveBeenCalled();
  });
  it('refuses effect or reservation denial without a dispatch and never reuses a pin', async () => {
    for (const denied of ['effect', 'provider-request']) {
      const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
      vi.mocked(f.task.boundary).mockImplementation(async kind => kind === denied ? 'stopped' : 'proceed');
      await expect(f.host.openLive(f.task, pin)).rejects.toThrow();
      expect(f.live.factory).not.toHaveBeenCalled();
      await expect(f.host.openLive(f.task, pin)).rejects.toThrow();
      expect(f.live.factory).not.toHaveBeenCalled();
    }
  });
  it('cancels on a changed credential during streaming and settles a transport failure independently', async () => {
    const f = fixture(); const session = await f.host.openLive(f.task, (await f.host.livePreflight('member'))!);
    f.changeKey();
    await expect(session.appendBatch([Uint8Array.of(1, 2)])).rejects.toThrow('charge may have occurred');
    expect(f.live.settled).toHaveBeenCalledTimes(1);
    expect(f.socket.send).toHaveBeenCalledTimes(1);
    const g = fixture(); await g.host.openLive(g.task, (await g.host.livePreflight('member'))!);
    g.socket.emit('error', new Error(g.sentinel));
    expect(g.live.settled).toHaveBeenCalledTimes(1);
    expect(g.task.finishRequest).toHaveBeenCalledTimes(1);
    expect(g.live.factory).toHaveBeenCalledTimes(1);
    expect(g.release).not.toHaveBeenCalled();
  });
  it('awaits a fresh Windows read once per gate stage, including reservation and dispatch', async () => {
    const read = vi.fn(async (): Promise<WindowsProxySettings> => ({ enabled: false }));
    const policy = createLiveProxyPolicy({ platformProxy: createWindowsLiveProxy(read), editorProxy: () => '', environment: () => ({}) });
    const f = fixture(policy);
    let resolveDispatch!: (settings: WindowsProxySettings) => void;
    vi.mocked(f.task.boundary).mockImplementation(async (kind, detail) => {
      if (kind === 'provider-request') {
        expect(read).toHaveBeenCalledTimes(4);
        detail?.onReservation?.(f.release);
        read.mockImplementationOnce(() => new Promise(resolve => { resolveDispatch = resolve; }));
      }
      return 'proceed';
    });
    const outcome = f.host.openLive(f.task, (await f.host.livePreflight('member'))!).then(
      session => { session.cancel(); return undefined; }, error => error as Error,
    );
    await vi.waitFor(() => expect(resolveDispatch).toBeTypeOf('function'));
    expect(f.live.factory).not.toHaveBeenCalled();
    resolveDispatch({ enabled: true, server: 'proxy.invalid' });
    expect((await outcome)?.message).toContain('Proxy not supported');
    expect(read).toHaveBeenCalledTimes(5);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.live.factory).not.toHaveBeenCalled();
  });
  it.each([[20, 'Proxy not supported'], [21, MAC_PROXY_READ_REASON]] as const)('refuses Mac proxy result %s before reservation or socket', async (code, reason) => {
    const run = vi.fn(async () => code);
    const f = fixture(createLiveProxyPolicy({ platformProxy: createMacLiveProxy('fixture', run), editorProxy: () => '', environment: () => ({}) }));
    await expect(f.host.openLive(f.task, (await f.host.livePreflight('member'))!)).rejects.toThrow(reason);
    expect(run).toHaveBeenCalledWith('fixture', ['--proxy', 'https://www.unodetech.xyz/v1/realtime?intent=transcription&model=gpt-live-transcribe'], 2000);
    expect(f.task.boundary).not.toHaveBeenCalled();
    expect(f.live.factory).not.toHaveBeenCalled();
  });
  it('uses the Apple Silicon proxy adapter and requires a fresh read for a different URL', async () => {
    const root = resolve('fixture');
    const platformProxy = createPlatformLiveProxy('darwin', 'arm64', root);
    expect(platformProxy?.readFailureReason).toBe(MAC_PROXY_READ_REASON);
    const policy = createLiveProxyPolicy({ platformProxy, editorProxy: () => '', environment: () => ({}) });
    const first = 'https://www.unodetech.xyz/v1/realtime?intent=transcription';
    const second = first + '&model=gpt-live-transcribe';
    const run = vi.mocked(runDarwinRecorder).mockResolvedValueOnce(0).mockResolvedValueOnce(20);

    await policy.refreshProxy!(first);
    expect(run).toHaveBeenLastCalledWith(root, ['--proxy', first], 2000);
    expect(policy.proxy(first)).toBe('direct');
    expect(() => policy.proxy(second)).toThrow(MAC_PROXY_READ_REASON);

    await policy.refreshProxy!(second);
    expect(run).toHaveBeenLastCalledWith(root, ['--proxy', second], 2000);
    expect(policy.proxy(second)).toBe('unsupported');
    expect(() => policy.proxy(first)).toThrow(MAC_PROXY_READ_REASON);
  });
  it('ends a Mac stream when CFNetwork stops qualifying a direct route', async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn(async () => 0);
      const policy = createLiveProxyPolicy({ platformProxy: createMacLiveProxy('fixture', run), editorProxy: () => '', environment: () => ({}) });
      const f = fixture(policy);
      await f.host.openLive(f.task, (await f.host.livePreflight('member'))!);
      run.mockResolvedValueOnce(20);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.socket.terminate).toHaveBeenCalledOnce();
      expect(f.live.settled).toHaveBeenCalledOnce();
      expect(f.live.factory).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('refuses unreadable Windows settings before reservation or socket', async () => {
    const read = vi.fn(async () => { throw Error('private diagnostic'); });
    const f = fixture(createLiveProxyPolicy({ platformProxy: createWindowsLiveProxy(read), editorProxy: () => '', environment: () => ({}) }));
    await expect(f.host.openLive(f.task, (await f.host.livePreflight('member'))!)).rejects.toThrow(WINDOWS_PROXY_READ_REASON);
    expect(f.task.boundary).not.toHaveBeenCalled();
    expect(f.live.factory).not.toHaveBeenCalled();
  });
  it('refreshes stale Windows settings asynchronously during a stream and cancels without reconnecting', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async (): Promise<WindowsProxySettings> => ({ enabled: false }));
      const f = fixture(createLiveProxyPolicy({ platformProxy: createWindowsLiveProxy(read), editorProxy: () => '', environment: () => ({}) }));
      const session = await f.host.openLive(f.task, (await f.host.livePreflight('member'))!);
      expect(read).toHaveBeenCalledTimes(5);
      let resolveRefresh!: (settings: WindowsProxySettings) => void;
      read.mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
      await vi.advanceTimersByTimeAsync(999);
      await session.appendBatch([Uint8Array.of(1, 2)]);
      expect(read).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(6);
      await session.appendBatch([Uint8Array.of(3, 4)]); // no registry wait
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(6); // no overlapping read
      resolveRefresh({ enabled: true, server: 'proxy.invalid' });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.live.settled).toHaveBeenCalledTimes(1);
      expect(f.socket.terminate).toHaveBeenCalledTimes(1);
      await expect(session.appendBatch([Uint8Array.of(5, 6)])).rejects.toThrow('charge may have occurred');
      expect(f.live.factory).toHaveBeenCalledTimes(1);
      expect(f.socket.send).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).toHaveBeenCalledTimes(6);
    } finally { vi.useRealTimers(); }
  });
  it('settles zero bytes with unknown terminal usage and does not commit or replay', async () => {
    const f = fixture(); const session = await f.host.openLive(f.task, (await f.host.livePreflight('member'))!);
    await session.finish(async () => {});
    expect(f.live.settled).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ submittedBytes: 0, usage: undefined }));
    expect(f.socket.send).toHaveBeenCalledTimes(1);
    expect(f.live.factory).toHaveBeenCalledTimes(1);
  });
  it('refunds a reserved but provably unsent request, never a dispatched request', async () => {
    const f = fixture(); const pin = (await f.host.livePreflight('member'))!;
    vi.mocked(f.task.boundary).mockImplementation(async (kind, detail) => {
      if (kind === 'provider-request') { detail?.onReservation?.(f.release); f.changeKey(); }
      return 'proceed';
    });
    await expect(f.host.openLive(f.task, pin)).rejects.toThrow();
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.live.factory).not.toHaveBeenCalled();
    const g = fixture();
    const s = await g.host.openLive(g.task, (await g.host.livePreflight('member'))!);
    g.controller.abort();
    await expect(s.appendBatch([Uint8Array.of(1, 2)])).rejects.toThrow();
    expect(g.release).not.toHaveBeenCalled();
    expect(g.live.settled).toHaveBeenCalledTimes(1);
    expect(g.live.settled).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ state: 'cancelled', mayHaveCost: true, usage: undefined }));
  });
});

async function settleMicrotasks() { for (let i = 0; i < 150; i++) await Promise.resolve(); }
function orchestration(mac = false) {
  const f = fixture();
  let choice: VoiceDictation = 'unode-realtime', now = 0, tick = () => {}, visible = true;
  let captureEvents!: VoiceStreamCaptureEvents;
  let samples = 0;
  const updates: VoiceUpdate[] = [], preview = vi.fn();
  const captureSession = { stop: vi.fn(async () => ({ samples })), cancel: vi.fn(async () => {}) };
  const startStream = vi.fn<NonNullable<VoiceCaptureAdapter['startStream']>>(async (_spec, events) => {
    f.events.push('mic'); captureEvents = events; events.ready(); return captureSession;
  });
  const darwin = mac ? new DarwinVoiceCapture('fixture') : undefined;
  const capture = { availability: vi.fn(async () => ({ supported: true as const })), start: vi.fn(), startStream, reobserveRelease: vi.fn(),
    authorizeStream: darwin?.authorizeStream.bind(darwin), permissionDeniedMessage: darwin?.permissionDeniedMessage };
  const beginRequest = vi.fn(() => ({ requestId: f.task.requestId, boundary: f.task.boundary, finish: f.task.finishRequest }));
  const voice = new VoiceInputHost({ capture, transcription: f.host, streaming: { selection: () => choice, transcription: f.host },
    beginRequest, now: () => now, schedule: callback => { tick = callback; return () => {}; } });
  const composer = { generation: 'sidebar', agentId: 'member', current: () => visible, update: (u: VoiceUpdate) => updates.push(u), preview };
  const start = async () => { await voice.start(composer); return updates.at(-1)!.sessionId; };
  const record = async () => { const id = await start(); voice.visible('sidebar', id); await settleMicrotasks(); return id; };
  const pcm = (count = 1600, value = 0) => { samples += count; captureEvents.pcm(Buffer.alloc(count * 2, value)); };
  const sent = () => f.socket.send.mock.calls.map(([text]) => JSON.parse(text).type);
  const sentAudio = () => f.socket.send.mock.calls.flatMap(([text]) => {
    const packet = JSON.parse(text);
    return packet.type === 'input_audio_buffer.append' ? [Buffer.from(packet.audio, 'base64')] : [];
  });
  const advance = (ms: number, runTick = true) => { now += ms; if (runTick) tick(); };
  const advanceWithHeartbeat = async (id: string, ms: number) => {
    for (let remaining = ms; remaining > 0; remaining -= 1000) {
      const step = Math.min(1000, remaining);
      voice.heartbeat('sidebar', id); advance(step);
      await vi.advanceTimersByTimeAsync(step);
    }
  };
  return { ...f, voice, composer, capture, captureSession, startStream, beginRequest, updates, preview, start, record, pcm, sent, sentAudio,
    choose: (value: VoiceDictation) => { choice = value; }, hideView: () => { visible = false; },
    advance, advanceWithHeartbeat, cap: () => captureEvents.ended('cap'),
    loseDevice: () => captureEvents.ended('device-lost') };
}
describe('live dictation orchestration with real gated host and synthetic socket/capture', () => {
  it('records for 60 seconds with 160 ms secret reads and submits every sample', async () => {
    vi.useFakeTimers();
    try {
      const h = orchestration();
      const id = await h.record();
      const read = h.secret.getMockImplementation()!;
      h.secret.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 160));
        return read();
      });
      for (let frame = 0; frame < 600; frame++) {
        try { h.pcm(); } catch (error) {
          throw new Error(`At frame ${frame + 1}: ${h.updates.at(-1)?.status}`, { cause: error });
        }
        h.voice.heartbeat('sidebar', id);
        h.advance(100);
        await vi.advanceTimersByTimeAsync(100);
        expect(h.updates.at(-1)?.state, h.updates.at(-1)?.status).not.toBe('error');
      }
      for (let step = 0; step < 20; step++) {
        h.voice.heartbeat('sidebar', id);
        h.advance(100);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(h.updates.at(-1)).toMatchObject({ state: 'complete', text: expect.any(String) });
      expect(h.sentAudio().map(packet => packet.length)).toEqual(Array(600).fill(4_800));
      expect(h.live.receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ byteCount: 2_880_000 }));
    } finally { vi.useRealTimers(); }
  });

  it('checks only the queued prefix and rechecks newer packets in order after a five-second read', async () => {
    vi.useFakeTimers();
    try {
      const h = orchestration();
      const open = vi.spyOn(h.host, 'openLive');
      const id = await h.record();
      const append = vi.spyOn(await open.mock.results[0].value, 'appendBatch');
      const expected: Buffer[] = [];
      const packetizer = new LivePcmPacketizer(packet => expected.push(Buffer.from(packet)));
      const pcm = (count: number, value: number) => { h.pcm(count, value); packetizer.push(Buffer.alloc(count * 2, value)); };
      h.delaySecret(5000);
      pcm(4800, 1); await settleMicrotasks();
      for (let frame = 0; frame < 49; frame++) {
        pcm(1600, frame + 2);
        h.voice.heartbeat('sidebar', id);
        h.advance(100); await vi.advanceTimersByTimeAsync(100);
      }
      expect(h.sentAudio()).toEqual([]);
      expect(h.updates.at(-1)?.state).toBe('recording');
      // Finish the first batch's second read, then hold the first read of the next batch.
      h.secret.mockImplementationOnce(h.secret.getMockImplementation()!);
      const answer = h.holdSecret();
      h.advance(100, false); await vi.advanceTimersByTimeAsync(100);
      expect(h.sentAudio()).toEqual(expected.slice(0, 2));
      answer(); await settleMicrotasks();
      expect(h.sentAudio()).toEqual(expected);
      h.voice.stop('sidebar', id);
      packetizer.finish(); await settleMicrotasks();
      expect(h.sentAudio()).toEqual(expected);
      expect(h.updates.at(-1)?.state).toBe('complete');
      expect(append.mock.calls.flatMap(([batch]) => batch).every(packet => packet.every(byte => byte === 0))).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('sends none of the waiting audio when the key changes during batch verification', async () => {
    const h = orchestration(); const id = await h.record();
    const answer = h.holdSecret();
    h.pcm(4800, 1); await settleMicrotasks();
    h.pcm(4800, 2);
    h.changeKey(); answer(); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update']);
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation authority changed.\nA charge may have occurred.' });
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
    expect(h.live.receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ byteCount: 0 }));
    h.voice.stop('sidebar', id);
    expect(h.sent()).not.toContain('input_audio_buffer.commit');
  });

  it('checks current authority again for each packet of a verified batch', async () => {
    const h = orchestration(); await h.record();
    const send = h.socket.send.getMockImplementation()!;
    h.socket.send.mockImplementationOnce((...args) => {
      send(...args);
      // Permit the first packet's post-send check, then revoke before the second.
      h.live.egressCurrent = vi.fn(() => false).mockReturnValueOnce(true);
    });
    h.pcm(4800, 1); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update', 'input_audio_buffer.append']);
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation authority changed.\nA charge may have occurred.' });
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
  });

  it('releases the microphone on Stop and finishes after a five-second audio check', async () => {
    vi.useFakeTimers();
    try {
      const h = orchestration(); const id = await h.record();
      h.delaySecret(5000);
      h.pcm(4801, 1); await settleMicrotasks();
      h.voice.stop('sidebar', id); await settleMicrotasks();
      expect(h.captureSession.stop).toHaveBeenCalledOnce();
      await h.advanceWithHeartbeat(id, 4999);
      expect(h.updates.at(-1)?.state).toBe('stopping');
      expect(h.sent()).toEqual(['session.update']);
      await h.advanceWithHeartbeat(id, 1);
      expect(h.captureSession.cancel).not.toHaveBeenCalled();
      expect(h.sentAudio().map(packet => packet.length)).toEqual([4800, 4800, 4800, 2]);
      expect(h.updates.at(-1)).toMatchObject({ state: 'complete', text: expect.any(String) });
      expect(h.live.receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ byteCount: 14_402 }));
    } finally { vi.useRealTimers(); }
  });

  it.each([5000, Infinity])('keeps the three-second flush budget separate from the precommit check (%s ms)', async ms => {
    vi.useFakeTimers();
    try {
      const h = orchestration();
      const update = h.composer.update;
      h.composer.update = status => {
        update(status);
        if (status.state === 'transcribing') {
          if (ms === Infinity) h.holdSecret();
          else h.delaySecret(ms);
        }
      };
      const id = await h.record();
      h.pcm(4801, 1); await settleMicrotasks();
      h.voice.stop('sidebar', id); await settleMicrotasks();
      await h.advanceWithHeartbeat(id, 4999);
      expect(h.captureSession.stop).toHaveBeenCalledOnce();
      expect(h.sent()).not.toContain('input_audio_buffer.commit');
      await h.advanceWithHeartbeat(id, ms === Infinity ? 5001 : 1);
      if (ms === Infinity) {
        expect(h.sent()).not.toContain('input_audio_buffer.commit');
        expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation authority check timed out.\nA charge may have occurred.' });
      } else {
        expect(h.sent().at(-1)).toBe('input_audio_buffer.commit');
        expect(h.updates.at(-1)?.state).toBe('complete');
      }
    } finally { vi.useRealTimers(); }
  });

  it('ignores a late check after Escape cancels the waiting batches', async () => {
    const h = orchestration();
    const open = vi.spyOn(h.host, 'openLive');
    const id = await h.record();
    const append = vi.spyOn(await open.mock.results[0].value, 'appendBatch');
    const answer = h.holdSecret();
    h.pcm(4800, 1); await settleMicrotasks();
    h.pcm(1600, 2);
    const appendRejected = vi.fn();
    void append.mock.results[0].value.catch(appendRejected);
    // The voiceCancel message from Escape calls this same host entry point.
    h.voice.cancel('sidebar', id, 'user');
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation cancelled. A charge may have occurred.' });
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
    await settleMicrotasks();
    expect(appendRejected).toHaveBeenCalledOnce();
    expect(append.mock.calls[0][0].every(packet => packet.every(byte => byte === 0))).toBe(true);
    answer(); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update']);
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.live.receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ byteCount: 0 }));
  });

  it('refuses to send if the audio check wakes after the Stop deadline before the clock tick', async () => {
    const h = orchestration(); const id = await h.record();
    const answer = h.holdSecret();
    h.pcm(4800, 1); await settleMicrotasks();
    h.voice.stop('sidebar', id); await settleMicrotasks();
    for (let i = 0; i < 10; i++) {
      h.voice.heartbeat('sidebar', id);
      h.advance(1000, false);
    }
    answer(); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update']);
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation audio could not be sent fast enough.\nA charge may have occurred.' });
  });

  it('refuses to commit if sending the final batch uses the remaining Stop drain time', async () => {
    const h = orchestration(); const id = await h.record();
    const answer = h.holdSecret();
    h.pcm(2, 1);
    h.voice.stop('sidebar', id); await settleMicrotasks();
    for (let i = 0; i < 10; i++) {
      h.voice.heartbeat('sidebar', id);
      h.advance(i === 9 ? 999 : 1000, false);
    }
    const send = h.socket.send.getMockImplementation()!;
    h.socket.send.mockImplementationOnce((...args) => { send(...args); h.advance(1, false); });
    answer(); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update', 'input_audio_buffer.append']);
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation audio could not be sent fast enough. A charge may have occurred.' });
  });

  it('refuses a native release at three seconds before the clock tick', async () => {
    const h = orchestration(); const id = await h.record();
    let release!: (value: { samples: number }) => void;
    h.captureSession.stop.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    h.pcm(2);
    h.voice.stop('sidebar', id);
    h.advance(2999, false); h.voice.heartbeat('sidebar', id); h.advance(1, false);
    release({ samples: 2 }); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update']);
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Recording could not be finalized. A charge may have occurred.' });
    expect(h.captureSession.cancel).not.toHaveBeenCalled();
  });

  it.each([
    ['device-lost', 'Microphone connection was lost. Try again or type instead. A charge may have occurred.'],
    ['release-unconfirmed', 'Recording could not be finalized. A charge may have occurred.'],
    ['protocol-invalid', 'Recording could not be finalized. A charge may have occurred.'],
  ] as const)('shows the full Stop status when capture rejects with %s', async (code, status) => {
    const h = orchestration(); const id = await h.record(); h.pcm(2);
    h.captureSession.stop.mockRejectedValueOnce(new VoiceCaptureError(code));
    h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status });
    expect(h.updates.filter(update => update.state === 'error')).toHaveLength(1);
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.sent()).toEqual(['session.update']);
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
    expect(h.socket.terminate).toHaveBeenCalledOnce();
  });

  it('shows the full Stop status when capture returns a different sample count', async () => {
    const h = orchestration(); const id = await h.record(); h.pcm(2);
    h.captureSession.stop.mockResolvedValueOnce({ samples: 3 });
    h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Recording could not be finalized. A charge may have occurred.' });
    expect(h.updates.filter(update => update.state === 'error')).toHaveLength(1);
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.sent()).toEqual(['session.update']);
    expect(h.captureSession.cancel).not.toHaveBeenCalled();
    expect(h.socket.terminate).toHaveBeenCalledOnce();
  });

  it('ends the Stop drain at ten seconds when a check never answers', async () => {
    vi.useFakeTimers();
    try {
      const h = orchestration(); const id = await h.record();
      h.holdSecret();
      h.pcm(4800, 1); await settleMicrotasks();
      h.voice.stop('sidebar', id); await settleMicrotasks();
      await h.advanceWithHeartbeat(id, 9999);
      expect(h.updates.at(-1)?.state).toBe('stopping');
      await h.advanceWithHeartbeat(id, 1);
      expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation audio could not be sent fast enough. A charge may have occurred.' });
      expect(h.updates.every(update => update.text === undefined)).toBe(true);
      expect(h.sent()).toEqual(['session.update']);
      expect(h.captureSession.stop).toHaveBeenCalledOnce();
      expect(h.captureSession.cancel).not.toHaveBeenCalled();
      expect(h.socket.terminate).toHaveBeenCalledOnce();
      expect(h.task.finishRequest).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('warns of a possible charge after contact starts while the gateway is still opening', async () => {
    const h = orchestration(); h.blockCreated();
    const id = await h.record();
    expect(h.live.factory).toHaveBeenCalledOnce();
    expect(h.startStream).not.toHaveBeenCalled();
    h.voice.cancel('sidebar', id, 'user');
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation cancelled. A charge may have occurred.' });
    expect(h.live.receipt).toHaveBeenCalledWith(expect.objectContaining({ byteCount: 0, outcome: { state: 'cancelled', mayHaveCost: true } }));
  });

  it.each(['unset', 'off', 'os-dictation'] as const)('does not acquire or dispatch for %s', async setting => {
    const h = orchestration(); h.choose(setting);
    expect(await h.voice.start(h.composer)).toBe(setting === 'unset' ? 'needs-setup' : setting);
    expect(h.capture.availability).not.toHaveBeenCalled();
    expect(h.beginRequest).not.toHaveBeenCalled();
    expect(h.live.factory).not.toHaveBeenCalled();
  });
  it('shows disclosure before acknowledgement, serializes capture, releases then flushes and commits once', async () => {
    const h = orchestration();
    const id = await h.start();
    expect(h.updates.at(-1)?.status).toContain('Price estimate unavailable');
    expect(h.updates.at(-1)?.status).toContain('while you speak');
    expect(h.beginRequest).not.toHaveBeenCalled();
    expect(h.live.factory).not.toHaveBeenCalled();
    await h.voice.start({ ...h.composer, generation: 'workbench' });
    expect(h.live.factory).not.toHaveBeenCalled();
    h.voice.visible('sidebar', id); await settleMicrotasks();
    expect(h.events).toEqual(['model', 'effect', 'media', 'provider-request', 'started', 'socket', 'mic']);
    h.pcm(1601); await settleMicrotasks();
    let release!: (value: { samples: number }) => void;
    h.captureSession.stop.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    h.voice.stop('sidebar', id); h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.sent()).not.toContain('input_audio_buffer.commit');
    release({ samples: 1601 }); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update', 'input_audio_buffer.append', 'input_audio_buffer.append', 'input_audio_buffer.commit']);
    expect(h.updates.filter(u => u.text !== undefined)).toHaveLength(1);
    expect(h.updates.at(-1)?.text).not.toContain(h.sentinel);
    expect(h.live.settled).toHaveBeenCalledOnce();
    expect(h.task.finishRequest).toHaveBeenCalledOnce();
    expect(h.capture.start).not.toHaveBeenCalled();
  });
  it('starts the gateway after a late Mac grant and keeps full device and recording budgets', async () => {
    const h = orchestration(true);
    let allow!: (code: number) => void;
    let ready!: () => void;
    vi.mocked(runDarwinRecorder).mockImplementationOnce(() => new Promise(resolve => { allow = resolve; }));
    const startCapture = h.startStream.getMockImplementation()!;
    h.startStream.mockImplementationOnce((spec, events) => new Promise(resolve => {
      ready = () => { void startCapture(spec, events).then(resolve); };
    }));
    const id = await h.start();
    expect(h.updates.at(-1)?.status).toContain('while you speak');
    h.voice.visible('sidebar', id);
    expect(h.updates.at(-1)?.status).toContain('Waiting for microphone permission');
    for (let i = 0; i < 20; i++) { h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks(); }
    expect(h.beginRequest).not.toHaveBeenCalled();
    expect(h.live.factory).not.toHaveBeenCalled();
    expect(h.startStream).not.toHaveBeenCalled();
    allow(0); await settleMicrotasks();
    expect(h.live.factory).toHaveBeenCalledOnce();
    expect(h.startStream.mock.calls[0][0]).toMatchObject({ sessionId: id, maxMs: 60_000, maxSamples: 960_000 });
    for (let i = 0; i < 9; i++) { h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks(); }
    ready(); await settleMicrotasks();
    expect(h.updates.at(-1)).toMatchObject({ sessionId: id, state: 'recording', elapsedMs: 0, limitMs: 60_000 });
    h.pcm(2);
    for (let i = 0; i < 59; i++) { h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks(); }
    expect(h.captureSession.stop).not.toHaveBeenCalled();
    h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks();
    expect(h.captureSession.stop).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)?.state).toBe('complete');
  });
  it.each([
    [10, 'System Settings > Privacy & Security > Microphone'],
    [15, 'No microphone found'],
    [99, 'Microphone is unavailable'],
  ] as const)('shows Mac authorization failure %s before gateway or capture', async (code, status) => {
    const h = orchestration(true);
    vi.mocked(runDarwinRecorder).mockResolvedValueOnce(code);
    await h.record();
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: expect.stringContaining(status) });
    expect(h.updates.at(-1)?.status).not.toContain('charge');
    expect(h.beginRequest).not.toHaveBeenCalled();
    expect(h.live.factory).not.toHaveBeenCalled();
    expect(h.startStream).not.toHaveBeenCalled();
  });
  it.each(['Cancel', 'closed view', 'lost lease', 'dispose', 'timeout'] as const)('ignores a late Mac grant after %s', async trigger => {
    const h = orchestration(true);
    let allow!: (code: number) => void;
    let signal!: AbortSignal;
    vi.mocked(runDarwinRecorder).mockImplementationOnce((_root, _args, _timeout, actual) => {
      signal = actual!;
      return new Promise(resolve => { allow = resolve; });
    });
    const id = await h.record();
    if (trigger === 'Cancel') h.voice.cancel('sidebar', id);
    if (trigger === 'closed view') { h.hideView(); h.advance(250); }
    if (trigger === 'lost lease') h.advance(3000);
    if (trigger === 'dispose') h.voice.dispose();
    if (trigger === 'timeout') {
      for (let ms = 0; ms < VOICE_PERMISSION_TIMEOUT_MS; ms += 1000) {
        h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks();
      }
      expect(h.updates.at(-1)?.status).toContain('permission timed out');
    }
    expect(signal.aborted).toBe(true);
    allow(0); await settleMicrotasks();
    expect(h.beginRequest).not.toHaveBeenCalled();
    expect(h.live.factory).not.toHaveBeenCalled();
    expect(h.startStream).not.toHaveBeenCalled();
  });
  it('closes an empty capture without commit or result text', async () => {
    const h = orchestration(); const id = await h.record();
    h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.sent()).toEqual(['session.update']);
    expect(h.updates.at(-1)).toMatchObject({ status: 'No speech transcribed.' });
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
    expect(h.socket.close).toHaveBeenCalledOnce();
  });
  it('auto-finishes at cap even with silent PCM', async () => {
    const h = orchestration(); h.silentFinal(); await h.record(); h.pcm(2); h.cap(); await settleMicrotasks();
    expect(h.sent()).toContain('input_audio_buffer.commit');
    expect(h.captureSession.stop).toHaveBeenCalledOnce();
    expect(h.updates.at(-1)?.status).toBe('No speech transcribed.');
  });
  it('does not expire while approval is pending with heartbeats', async () => {
    const h = orchestration(); let approve!: () => void;
    h.live.modelEgress.mockImplementationOnce(() => new Promise(resolve => { approve = resolve; }));
    const id = await h.start(); h.voice.visible('sidebar', id); await settleMicrotasks();
    for (let i = 0; i < 25; i++) { h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks(); }
    expect(h.startStream).not.toHaveBeenCalled(); expect(h.live.factory).not.toHaveBeenCalled();
    approve(); await settleMicrotasks(); expect(h.startStream).toHaveBeenCalledOnce();
    h.voice.cancel(); await settleMicrotasks();
  });
  it('cancels transport and settles independently of stuck release, reobserving only the old owner', async () => {
    const h = orchestration(); const id = await h.record(); h.pcm();
    let release!: () => void;
    h.captureSession.stop.mockImplementationOnce(() => new Promise(() => {}));
    h.captureSession.cancel.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    h.voice.stop('sidebar', id); await settleMicrotasks();
    h.voice.heartbeat('sidebar', id); h.advance(2999); h.voice.heartbeat('sidebar', id); h.advance(1); await settleMicrotasks();
    expect(h.sent()).not.toContain('input_audio_buffer.commit');
    expect(h.socket.terminate).toHaveBeenCalledOnce();
    expect(h.task.finishRequest).toHaveBeenCalledOnce();
    expect(await h.voice.start(h.composer)).toBe('busy');
    h.advance(2000); await settleMicrotasks();
    expect(await h.voice.start(h.composer)).toBe('busy');
    expect(h.capture.reobserveRelease).toHaveBeenCalledWith(id);
    release(); await settleMicrotasks();
    expect(await h.voice.availability('member')).not.toHaveProperty('reason');
  });
  it.each(['cancel', 'hidden', 'key', 'loss', 'lease'] as const)('aborts without commit or result on %s', async trigger => {
    const h = orchestration(); await h.record(); h.pcm(); await settleMicrotasks();
    if (trigger === 'cancel') h.voice.cancel();
    if (trigger === 'hidden') { h.hideView(); h.advance(250); }
    if (trigger === 'key') { h.changeKey(); h.advance(1000); }
    if (trigger === 'loss') h.loseDevice();
    if (trigger === 'lease') h.advance(3001);
    await settleMicrotasks();
    expect(h.sent()).not.toContain('input_audio_buffer.commit');
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
    expect(h.live.settled).toHaveBeenCalledOnce();
  });
  it('ends with a text-free error on cancellation and ignores late previews', async () => {
    const h = orchestration();
    const openLive = vi.spyOn(h.host, 'openLive');
    const id = await h.record();
    h.message({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item', delta: h.sentinel + ' partial' });
    expect(h.preview).toHaveBeenLastCalledWith(id, expect.stringContaining('partial'));
    expect(JSON.stringify(h.preview.mock.calls)).not.toContain(h.sentinel);
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
    const previewCount = h.preview.mock.calls.length;
    h.voice.cancel(); await settleMicrotasks();
    expect(h.updates.at(-1)).toMatchObject({ sessionId: id, state: 'error' });
    expect(h.updates.at(-1)).not.toHaveProperty('text');

    h.message({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item', delta: ' more' });
    // Also model a delta already queued for delivery to the voice host when the transport closes.
    openLive.mock.calls[0][0].onPreview!('partial more');
    await settleMicrotasks();
    expect(h.preview).toHaveBeenCalledTimes(previewCount);
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
  });

  it('shows the pinned existing rate and maximum estimate before start', async () => {
    const h = orchestration();
    h.live.quote.mockReturnValue({ nanoUsdPerSecond: '1000000', sourceId: 'fixture', sourceDate: '2026-12-10', basis: 'unode-reference', selectedReference: false });
    await h.start();
    expect(h.updates.at(-1)?.status).toMatch(/\$0\.0010\/s; estimated \$0\.06 for 60 seconds/);
    expect(h.live.factory).not.toHaveBeenCalled();
    h.voice.cancel();
  });
  it('will not acquire before session.updated and cancels a late acquisition', async () => {
    const h = orchestration(); h.blockUpdated();
    let acquired!: (session: VoiceStreamCaptureSession) => void;
    h.startStream.mockImplementationOnce(() => new Promise(resolve => { acquired = resolve; }));
    const id = await h.record();
    expect(h.startStream).not.toHaveBeenCalled();
    h.message({ type: 'session.updated' }); await settleMicrotasks();
    expect(h.startStream).toHaveBeenCalledOnce();
    h.voice.stop('sidebar', id);
    expect(h.socket.terminate).toHaveBeenCalledOnce();
    expect(await h.voice.start(h.composer)).toBe('busy');
    acquired(h.captureSession); await settleMicrotasks();
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
    expect(await h.voice.availability('member')).not.toHaveProperty('reason');
  });
  it('retains ownership on unconfirmed native release', async () => {
    const h = orchestration(); const id = await h.record(); h.pcm();
    h.captureSession.stop.mockRejectedValueOnce(new VoiceCaptureError('release-unconfirmed'));
    h.captureSession.cancel.mockRejectedValueOnce(new VoiceCaptureError('release-unconfirmed'));
    h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.sent()).not.toContain('input_audio_buffer.commit');
    expect(h.socket.terminate).toHaveBeenCalledOnce();
    expect(h.task.finishRequest).toHaveBeenCalledOnce();
    expect(await h.voice.start(h.composer)).toBe('busy');
    expect(await h.voice.availability('member')).toMatchObject({ reason: expect.stringContaining('may still be in use') });
  });
  it('auto-finishes on the recording clock at sixty seconds', async () => {
    const h = orchestration(); const id = await h.record(); h.pcm(2);
    for (let i = 0; i < 60; i++) { h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks(); }
    expect(h.captureSession.stop).toHaveBeenCalledOnce();
    expect(h.sent()).toContain('input_audio_buffer.commit');
  });
  it('suppresses completed text after view replacement even after commit', async () => {
    const h = orchestration(); h.blockFinal(); const id = await h.record(); h.pcm(2);
    h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.sent()).toContain('input_audio_buffer.commit');
    h.hideView();
    h.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'private-item', transcript: 'late final' });
    await settleMicrotasks();
    expect(h.updates.every(u => u.text === undefined)).toBe(true);
    expect(h.task.finishRequest).toHaveBeenCalledOnce();
  });
  it.each(['created', 'updated', 'committed', 'completed'] as const)('times out the %s transport phase with heartbeat current', async phase => {
    vi.useFakeTimers();
    try {
      const h = orchestration();
      if (phase === 'created') h.blockCreated();
      if (phase === 'updated') h.blockUpdated();
      if (phase === 'committed') h.blockCommit();
      if (phase === 'completed') h.blockFinal();
      const id = await h.record();
      if (phase === 'committed' || phase === 'completed') { h.pcm(2); h.voice.stop('sidebar', id); await settleMicrotasks(); }
      const limit = phase === 'completed' ? 30 : 20;
      for (let i = 0; i < limit; i++) {
        h.voice.heartbeat('sidebar', id); h.advance(1000); await vi.advanceTimersByTimeAsync(1000);
      }
      expect(h.socket.terminate).toHaveBeenCalledOnce();
      expect(h.task.finishRequest).toHaveBeenCalledOnce();
      expect(h.updates.every(u => u.text === undefined)).toBe(true);
      if (phase === 'created' || phase === 'updated') expect(h.startStream).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('cancels before commit on a bounded packet backlog instead of dropping audio', async () => {
    const h = orchestration(); const id = await h.record();
    h.holdSecret();
    h.pcm(3200, 1); await settleMicrotasks(); // One full packet waiting in the check.
    h.pcm(1600 * 99, 2);
    expect(() => h.pcm(1600, 3)).toThrow();
    await settleMicrotasks();
    h.voice.stop('sidebar', id);
    expect(h.updates.at(-1)).toMatchObject({ state: 'error', status: 'Live dictation audio could not be sent fast enough. A charge may have occurred.' });
    expect(h.updates.every(update => update.text === undefined)).toBe(true);
    expect(h.sentAudio()).toEqual([]);
    expect(h.sent()).not.toContain('input_audio_buffer.commit');
    expect(h.socket.terminate).toHaveBeenCalledOnce();
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
    expect(h.task.finishRequest).toHaveBeenCalledOnce();
  });
  it('reports exactly one charge sentence on a service close', async () => {
    const h = orchestration(); await h.record();
    h.socket.readyState = 3; h.socket.emit('close', 4000);
    await settleMicrotasks();
    const status = h.updates.at(-1)?.status ?? '';
    expect(status).toContain('Live dictation service failed');
    expect(status.match(/charge may (?:be unknown|have occurred)/gi)).toHaveLength(1);
    expect(h.captureSession.cancel).toHaveBeenCalledOnce();
  });
  it('reports possible cost when cancelled after socket dispatch before acquisition', async () => {
    const h = orchestration(); h.blockUpdated(); const id = await h.record();
    h.voice.stop('sidebar', id); await settleMicrotasks();
    expect(h.updates.at(-1)?.status).toContain('A charge may have occurred.');
    expect(h.startStream).not.toHaveBeenCalled();
    expect(h.task.finishRequest).toHaveBeenCalledOnce();
  });
  it('times out missing visible acknowledgement without a request or capture', async () => {
    const h = orchestration(); const id = await h.start();
    for (let i = 0; i < 10; i++) { h.voice.heartbeat('sidebar', id); h.advance(1000); await settleMicrotasks(); }
    h.voice.visible('sidebar', id); await settleMicrotasks();
    expect(h.beginRequest).not.toHaveBeenCalled();
    expect(h.live.factory).not.toHaveBeenCalled();
    expect(h.capture.startStream).not.toHaveBeenCalled();
    expect(h.updates.at(-1)?.status).toContain('timed out');
  });});
