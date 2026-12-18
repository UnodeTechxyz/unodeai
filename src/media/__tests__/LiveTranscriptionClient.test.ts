import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveTranscriptionClient } from '../LiveTranscriptionClient';
import type { LiveSocket, LiveSocketFactory } from '../LiveTranscriptionTransport';

const prefix = 'conversation.item.input_audio_transcription.';
const created = { type: 'session.created' };
const updated = { type: 'session.updated', session: { type: 'transcription' } };
const ack = { type: 'input_audio_buffer.committed', item_id: 'item' };
const complete = { type: prefix + 'completed', item_id: 'item', transcript: 'final' };

class FakeSocket extends EventEmitter {
  readyState = 0;
  protocol = '';
  bufferedAmount = 0;
  sent: any[] = [];
  send = vi.fn((text: string, callback: (error?: Error) => void) => { this.sent.push(JSON.parse(text)); callback(); });
  open() { this.readyState = 1; this.emit('open'); }
  event(event: unknown) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
  close = vi.fn((code: number) => { this.readyState = 3; this.emit('close', code); });
  terminate = vi.fn(() => { this.readyState = 3; this.emit('close', 1006); });
}
const clients: LiveTranscriptionClient[] = [];
function fixture() {
  const socket = new FakeSocket(), secret = randomUUID(), controller = new AbortController();
  const factory = vi.fn(() => socket as unknown as LiveSocket);
  const preview = vi.fn(), guard = vi.fn(() => true), onAttempt = vi.fn(), onFirstAppend = vi.fn(), onFailure = vi.fn();
  const client = new LiveTranscriptionClient({ baseUrl: 'http://127.0.0.1:12345', secret, admission: () => 'direct',
    model: 'gpt-live-transcribe', factory: factory as LiveSocketFactory, guard, onPreview: preview,
    signal: controller.signal, onAttempt, onFirstAppend, onFailure });
  clients.push(client);
  const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
  const start = async () => {
    const promise = client.start();
    socket.open(); socket.event(created); await tick(); socket.event(updated); await promise;
  };
  const finishing = async () => {
    client.append(Uint8Array.of(0, 0));
    const result = client.finish(async () => {});
    await tick(); await tick(); await tick();
    return { result };
  };
  return { client, socket, secret, controller, factory, preview, guard, onAttempt, onFirstAppend, onFailure, tick, start, finishing };
}
afterEach(async () => {
  for (const client of clients.splice(0)) { client.cancel(); await client.closed; }
  if (vi.isFakeTimers()) { expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); }
});

describe('live protocol', () => {
  it('keeps the exact event order and uses completed rather than delta, with one commit and one connection', async () => {
    const h = fixture();
    await h.start();
    expect(h.socket.sent).toEqual([{ type: 'session.update', session: { type: 'transcription', audio: { input: {
      format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe' }, turn_detection: null,
    } } } }]);
    h.client.append(Uint8Array.of(0x34, 0x12));
    h.socket.event({ type: prefix + 'delta', item_id: 'item', delta: 'guess' });
    expect(h.preview).toHaveBeenLastCalledWith('guess');
    const finish = h.client.finish(async () => { h.client.append(Uint8Array.of(0, 0)); });
    expect(h.client.finish(async () => { throw Error('duplicate'); })).toBe(finish);
    await h.tick(); await h.tick(); await h.tick();
    expect(h.socket.sent.slice(1)).toEqual([{ type: 'input_audio_buffer.append', audio: 'NBI=' },
      { type: 'input_audio_buffer.append', audio: 'AAA=' }, { type: 'input_audio_buffer.commit' }]);
    h.socket.event({ ...complete, item_id: 'wrong' });
    h.socket.event({ ...complete, usage: { seconds: 1 }, unode_usage: { cost_usd: 0 } });
    h.socket.event(ack);
    h.socket.event({ ...complete, transcript: 'duplicate', usage: { seconds: 30 } });
    h.socket.event({ type: prefix + 'delta', item_id: 'item', delta: 'late' });
    expect(await finish).toEqual({ transcript: 'final', usage: { upstreamSeconds: 1, reportedCostNanoUsd: '0' }, submittedBytes: 4 });
    expect(h.preview).toHaveBeenCalledTimes(1);
    expect(h.factory).toHaveBeenCalledTimes(1);
    expect(h.onAttempt).toHaveBeenCalledTimes(1);
    expect(h.onFirstAppend).toHaveBeenCalledTimes(1);
    expect(h.socket.close).toHaveBeenCalledWith(1000);
  });

  it('closes zero-byte capture without a commit', async () => {
    const h = fixture(); await h.start();
    expect(await h.client.finish(async () => {})).toEqual({ transcript: '', submittedBytes: 0 });
    expect(h.socket.sent).toHaveLength(1);
    expect(h.socket.close).toHaveBeenCalledWith(1000);
  });

  it('does not send audio while awaiting updated', async () => {
    const h = fixture();
    const start = h.client.start(); const rejected = expect(start).rejects.toThrow('not accepting audio');
    h.socket.open(); h.socket.event(created); await h.tick();
    expect(() => h.client.append(Uint8Array.of(0, 0))).toThrow('not accepting audio');
    await rejected;
    expect(h.socket.sent).toHaveLength(1);
  });

  it.each([null, [], { type: 1 }, { type: 'session.updated', session: { type: 'realtime' } }])('rejects malformed or wrong session %s', async bad => {
    const h = fixture();
    const start = h.client.start(); const rejected = expect(start).rejects.toThrow('Invalid');
    h.socket.open(); h.socket.event(created); await h.tick(); h.socket.event(bad);
    await rejected;
    expect(h.socket.terminate).toHaveBeenCalled();
  });

  it('rejects non-JSON and pending waits on close', async () => {
    for (const raw of [true, false]) {
      const h = fixture();
      const start = h.client.start(); const rejected = expect(start).rejects.toThrow(raw ? 'Invalid' : 'charge may be unknown');
      h.socket.open();
      if (raw) h.socket.emit('message', Buffer.from('not JSON'), false);
      else h.socket.close(1000);
      await rejected;
    }
  });

  it.each([['idle_timeout', 'idle timeout'], ['session_max_duration', 'duration limit'],
    ['concurrent_session_limit', 'concurrent session'], ['frame_too_large', 'frame limit'],
    ['no_available_channel', 'no available capacity'], ['model_not_found', 'no available capacity'],
    ['model_not_allowed', 'not allowed'], ['token_quota_exhausted', 'quota is exhausted'],
    ['invalid_api_key', 'rejected the API key'], ['upstream_overloaded', 'upstream service is busy']])(
    'preserves authoritative %s reason before coded close', async (code, reason) => {
      const h = fixture(); await h.start();
      const { result } = await h.finishing(); const rejected = expect(result).rejects.toThrow(reason);
      h.socket.event({ type: 'error', error: { code, message: h.secret } });
      h.socket.emit('close', 4001);
      await rejected;
    });

  it('redacts split secret in preview and final without partial fallback', async () => {
    const h = fixture(); await h.start();
    const split = Math.floor(h.secret.length / 2);
    h.socket.event({ type: prefix + 'delta', item_id: 'item', delta: h.secret.slice(0, split) });
    expect(h.preview).toHaveBeenLastCalledWith('');
    h.socket.event({ type: prefix + 'delta', item_id: 'item', delta: h.secret.slice(split) });
    expect(h.preview).toHaveBeenLastCalledWith('[redacted]');
    const { result } = await h.finishing();
    h.socket.event(ack); h.socket.event({ ...complete, transcript: h.secret });
    expect((await result).transcript).toBe('[redacted]');
  });

  it.each(['open', 'backlog', 'projected', 'throw', 'callback', 'guard'])('stops on %s send failure without retry', async fault => {
    const h = fixture(); await h.start();
    if (fault === 'open') h.socket.readyState = 2;
    if (fault === 'backlog') h.socket.bufferedAmount = 1_048_577;
    if (fault === 'projected') h.socket.bufferedAmount = 1_048_576;
    if (fault === 'throw') h.socket.send.mockImplementationOnce(() => { throw Error(h.secret); });
    if (fault === 'callback') h.socket.send.mockImplementationOnce((_text, callback) => callback(Error(h.secret)));
    if (fault === 'guard') h.guard.mockReturnValue(false);
    expect(() => h.client.append(Uint8Array.of(0, 0))).toThrow(fault === 'guard' ? 'Live dictation authority changed.' : /Unode/);
    expect(h.socket.terminate).toHaveBeenCalledTimes(1);
    expect(h.factory).toHaveBeenCalledTimes(1);
  });

  it.each(['created', 'updated', 'flush', 'committed', 'completed'])('enforces the %s timeout', async phase => {
    vi.useFakeTimers();
    const h = fixture();
    let promise: Promise<unknown>, ms = 20_000;
    if (phase === 'created' || phase === 'updated') {
      promise = h.client.start(); h.socket.open();
      if (phase === 'updated') { h.socket.event(created); await h.tick(); }
    } else {
      await h.start(); h.client.append(Uint8Array.of(0, 0));
      promise = h.client.finish(phase === 'flush' ? () => new Promise(() => {}) : async () => {});
      await h.tick(); await h.tick(); await h.tick();
      if (phase === 'flush') ms = 3000;
      if (phase === 'completed') { h.socket.event(ack); await h.tick(); ms = 30_000; }
    }
    const rejected = expect(promise).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(h.socket.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(h.socket.terminate).toHaveBeenCalledTimes(1);
  });

  it.each(['connecting', 'listening', 'flushing', 'committing', 'final'])('cancels during %s', async phase => {
    const h = fixture();
    let pending: Promise<unknown> | undefined;
    if (phase === 'connecting') pending = h.client.start();
    else {
      await h.start();
      if (phase !== 'listening') {
        h.client.append(Uint8Array.of(0, 0));
        pending = h.client.finish(phase === 'flushing' ? () => new Promise(() => {}) : async () => {});
        await h.tick(); await h.tick(); await h.tick();
        if (phase === 'final') { h.socket.event(ack); await h.tick(); }
      }
    }
    const rejected = pending && expect(pending).rejects.toThrow('cancelled');
    h.controller.abort();
    await rejected;
    expect(h.socket.terminate).toHaveBeenCalledTimes(1);
    if (phase !== 'committing' && phase !== 'final') expect(h.socket.sent).not.toContainEqual({ type: 'input_audio_buffer.commit' });
  });

  it('does not dispatch when attempt callback synchronously cancels', async () => {
    const h = fixture();
    h.onAttempt.mockImplementationOnce(() => h.controller.abort());
    await expect(h.client.start()).rejects.toThrow('cancelled');
    expect(h.factory).not.toHaveBeenCalled();
  });

  it('does not append after the first-append callback revokes currentness', async () => {
    const h = fixture(); await h.start();
    h.onFirstAppend.mockImplementationOnce(() => h.guard.mockReturnValue(false));
    expect(() => h.client.append(Uint8Array.of(0, 0))).toThrow('Live dictation authority changed.');
    expect(h.socket.sent).toHaveLength(1);
    expect(h.client.hasAttemptedAppend).toBe(false);
  });

  it('bounds preview keys and ignores early completed usage', async () => {
    const h = fixture(); await h.start();
    h.socket.event({ ...complete, usage: { seconds: 60 } });
    for (let i = 0; i < 101; i++) h.socket.event({ type: prefix + 'delta', item_id: String(i), delta: '' });
    expect(h.socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('waits for the exact committed item, preserves silent PCM and ignores early usage', async () => {
    const h = fixture(); await h.start();
    h.socket.event({ ...complete, transcript: 'early', usage: { seconds: 60 } });
    const { result } = await h.finishing();
    const settled = vi.fn(); void result.then(settled);
    h.socket.event(ack);
    h.socket.event({ ...complete, item_id: 'wrong', transcript: 'wrong' });
    await h.tick();
    expect(settled).not.toHaveBeenCalled();
    h.socket.event({ ...complete, transcript: '' });
    expect(await result).toEqual({ transcript: '', submittedBytes: 2, usage: {} });
  });

  it('withholds oversized final text but retains validated terminal usage', async () => {
    const h = fixture(); await h.start();
    const { result } = await h.finishing();
    h.socket.event(ack);
    h.socket.event({ ...complete, transcript: 'x'.repeat(1_000_001), usage: { seconds: 2 } });
    expect(await result).toEqual({ transcript: '', transcriptWithheld: true, submittedBytes: 2, usage: { upstreamSeconds: 2 } });
  });

  it.each([{ type: 'input_audio_buffer.committed', item_id: '' }, { ...complete, transcript: 5 },
    { ...complete, content_index: -1 }])('rejects malformed required terminal event', async event => {
    const h = fixture(); await h.start();
    const { result } = await h.finishing();
    const rejected = expect(result).rejects.toThrow('Invalid');
    h.socket.event(event);
    await rejected;
  });

  it('bounds aggregate deltas and terminal cache', async () => {
    const h = fixture(); await h.start();
    h.socket.event({ type: prefix + 'delta', item_id: 'item', delta: 'x'.repeat(1_000_001) });
    expect(h.socket.terminate).toHaveBeenCalledTimes(1);
    const other = fixture(); await other.start();
    const { result } = await other.finishing();
    const rejected = expect(result).rejects.toThrow('Invalid');
    for (let i = 0; i < 301; i++) other.socket.event({ ...complete, item_id: String(i) });
    await rejected;
  });

  it('forces termination if the peer never confirms normal close', async () => {
    vi.useFakeTimers();
    const h = fixture(); await h.start();
    h.socket.close.mockImplementationOnce(() => { h.socket.readyState = 2; });
    await h.client.finish(async () => {});
    expect(h.socket.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await h.client.closed;
    expect(h.socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('executes the protocol against a real synthetic loopback server', async () => {
    const WS = require('ws');
    const server = createServer();
    const wss = new WS.Server({ server });
    const events: any[] = [];
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      wss.on('connection', (peer: any) => {
        peer.send(JSON.stringify(created));
        peer.on('message', (data: Buffer) => {
          const event = JSON.parse(data.toString()); events.push(event);
          if (event.type === 'session.update') peer.send(JSON.stringify(updated));
          if (event.type === 'input_audio_buffer.commit') {
            peer.send(JSON.stringify(ack)); peer.send(JSON.stringify(complete));
          }
        });
      });
      const client = new LiveTranscriptionClient({ baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
        secret: randomUUID(), admission: () => 'direct', model: 'gpt-live-transcribe', guard: () => true });
      clients.push(client);
      await client.start();
      client.append(Uint8Array.of(0, 0));
      expect((await client.finish(async () => {})).transcript).toBe('final');
      await client.closed;
      expect(events.map(e => e.type)).toEqual(['session.update', 'input_audio_buffer.append', 'input_audio_buffer.commit']);
      await vi.waitFor(() => expect(wss.clients.size).toBe(0));
    } finally {
      for (const peer of wss.clients) peer.terminate();
      await new Promise<void>(resolve => wss.close(resolve));
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('gateway close codes', () => {
  it.each([[1000, 'before the result was confirmed'], [4000, 'service failed'], [4001, 'protocol error'], [4002, 'Account funds or key quota']])('uses the peer close code %s', async (code, reason) => {
    const h = fixture(); await h.start(); const { result } = await h.finishing();
    const failed = expect(result).rejects.toThrow(String(reason)); h.socket.close(Number(code)); await failed;
  });
  it.each([false, true])('rejects normal close after commit without matching completion (wrong item: %s)', async wrongItem => {
    vi.useFakeTimers();
    const h = fixture(); await h.start(); const { result } = await h.finishing();
    const outcome = result.then(value => value, error => error);
    h.socket.event(ack);
    if (wrongItem) h.socket.event({ ...complete, item_id: 'wrong' });
    h.socket.close(1000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await outcome).toBeInstanceOf(Error);
    expect((await outcome).message).toContain('ended before the result was confirmed');
  });

  it('fails after one second of unknown-error grace while still listening', async () => {
    vi.useFakeTimers();
    const h = fixture(); await h.start();
    h.socket.event({ type: 'error', error: { code: 'unknown', message: 'Fixture refusal' } });
    await vi.advanceTimersByTimeAsync(999);
    expect(h.onFailure).not.toHaveBeenCalled();
    expect(h.socket.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.onFailure).toHaveBeenCalledExactlyOnceWith('Unode live dictation failed. Fixture refusal');
    expect(h.socket.terminate).toHaveBeenCalledOnce();
    await h.client.closed;
  });

  it('allows normal close in the completion continuation race', async () => {
    const h = fixture(); await h.start(); const { result } = await h.finishing();
    h.socket.event(ack); h.socket.event(complete); h.socket.close(1000);
    expect(await result).toMatchObject({ transcript: 'final' });
  });
  it('waits for a coded close on an unknown error and stops sending', async () => {
    const h = fixture(); await h.start(); const { result } = await h.finishing();
    const failed = expect(result).rejects.toThrow('Account funds or key quota');
    h.socket.event({ type: 'error', error: { code: 'unknown', message: 'model not found' } });
    h.socket.close(4002); await failed;
  });
});

it('blocks appends after an unknown error and fails on bounded close grace without guessing from prose', async () => {
  vi.useFakeTimers();
  const h = fixture(); await h.start();
  h.socket.event({ type: 'error', error: { message: 'model not found ' + h.secret } });
  const sent = h.socket.sent.length;
  h.socket.event({ type: prefix + 'delta', item_id: 'item', delta: 'late preview' });
  expect(h.preview).not.toHaveBeenCalled();
  h.client.append(Uint8Array.of(0, 0));
  expect(h.socket.sent).toHaveLength(sent);
  expect(h.client.submittedBytes).toBe(0);
  const result = h.client.finish(async () => {});
  const refused = expect(result).rejects.toThrow('Unode live dictation failed. model not found [redacted]');
  await vi.advanceTimersByTimeAsync(1000);
  await refused;
  expect(h.socket.terminate).toHaveBeenCalledOnce();
  expect(h.factory).toHaveBeenCalledOnce();
});
