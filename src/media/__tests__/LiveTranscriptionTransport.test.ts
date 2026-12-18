import { EventEmitter } from 'node:events';
import type { LiveSocket } from '../LiveTranscriptionTransport';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveTranscriptionEndpoint, LiveTranscriptionTransport } from '../LiveTranscriptionTransport';

const WS = require('ws');
let server: Server | undefined;
let wss: InstanceType<typeof WS.Server> | undefined;
let transport: LiveTranscriptionTransport | undefined;
const sockets = new Set<Socket>();
async function listen(handler?: Parameters<typeof createServer>[0]) {
  server = createServer(handler);
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as { port: number }).port;
  return 'http://127.0.0.1:' + port;
}
afterEach(async () => {
  transport?.abort();
  await transport?.closed;
  transport = undefined;
  for (const client of wss?.clients ?? []) client.terminate();
  if (wss) await new Promise<void>(resolve => wss.close(resolve));
  wss = undefined;
  for (const socket of sockets) socket.destroy();
  if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  await vi.waitFor(() => expect(sockets.size).toBe(0));
});

describe('canonical live endpoint', () => {
  it.each(['https://example.invalid', 'https://example.invalid/', 'https://example.invalid/v1', 'https://example.invalid/v1/realtime/'])('normalizes %s', base => {
    expect(liveTranscriptionEndpoint(base)).toEqual({
      socketUrl: 'wss://example.invalid/v1/realtime?intent=transcription&model=gpt-live-transcribe',
      consentUrl: 'https://example.invalid/v1/realtime?intent=transcription&model=gpt-live-transcribe',
    });
  });
  it('preserves prefix and port', () => {
    expect(liveTranscriptionEndpoint('ws://127.0.0.1:12345/prefix/')).toEqual({
      socketUrl: 'ws://127.0.0.1:12345/prefix/v1/realtime?intent=transcription&model=gpt-live-transcribe',
      consentUrl: 'http://127.0.0.1:12345/prefix/v1/realtime?intent=transcription&model=gpt-live-transcribe',
    });
  });
  it.each(['http://example.invalid', 'https://user@example.invalid', 'https://example.invalid/?x=1',
    'https://example.invalid/#', 'https://example.invalid/?', 'https:example.invalid', 'https://@example.invalid', 'ftp://example.invalid', 'bad'])('rejects %s', base => {
    expect(() => liveTranscriptionEndpoint(base)).toThrow('Invalid');
  });
  it('does not construct or attempt a socket without DIRECT admission', () => {
    const factory = vi.fn(), onAttempt = vi.fn();
    expect(() => new LiveTranscriptionTransport({ baseUrl: 'https://example.invalid', secret: randomUUID(),
      admission: () => 'unsupported', factory, onAttempt }, vi.fn(), vi.fn())).toThrow('Proxy not supported');
    expect(factory).not.toHaveBeenCalled();
    expect(onAttempt).not.toHaveBeenCalled();
  });
});

describe('actual loopback websocket transport', () => {
  it('opens a session with Bearer only when the gateway rejects subprotocol offers', { timeout: 10_000 }, async () => {
    const secret = randomUUID();
    const baseUrl = await listen();
    const verifyClient = vi.fn(({ req }: { req: IncomingMessage }) =>
      req.headers.authorization === 'Bearer ' + secret && req.headers['sec-websocket-protocol'] === undefined);
    wss = new WS.Server({ server, verifyClient });
    wss.on('connection', (peer: any) => peer.send(JSON.stringify({ type: 'session.created' })));
    const onAttempt = vi.fn(), failure = vi.fn();
    const received = await new Promise<string>((resolve, reject) => {
      transport = new LiveTranscriptionTransport({ baseUrl, secret, admission: () => 'direct', onAttempt }, resolve, reason => {
        failure(reason);
        reject(new Error(reason));
      });
    });
    expect(JSON.parse(received)).toEqual({ type: 'session.created' });
    expect(onAttempt).toHaveBeenCalledOnce();
    expect(verifyClient).toHaveBeenCalledOnce();
    const { req } = verifyClient.mock.calls[0][0];
    expect(req.headers.authorization).toBe('Bearer ' + secret);
    expect(req.headers['sec-websocket-protocol']).toBeUndefined();
    expect(req.url).toBe('/v1/realtime?intent=transcription&model=gpt-live-transcribe');
    const peer = [...wss.clients][0];
    const close = new Promise(resolve => peer.once('close', resolve));
    transport!.close();
    expect(await close).toBe(1000);
    await transport!.closed;
    expect(failure).not.toHaveBeenCalled();
  });

  it('fails once and closes when the server selects an unoffered subprotocol', { timeout: 10_000 }, async () => {
    const baseUrl = await listen();
    wss = new WS.Server({ server });
    const upgrades = vi.fn((headers: string[]) => headers.push('Sec-WebSocket-Protocol: realtime'));
    wss.on('headers', upgrades);
    const received = vi.fn(), failure = vi.fn(), onAttempt = vi.fn();
    const reason = await new Promise<string>(resolve => {
      transport = new LiveTranscriptionTransport({ baseUrl, secret: randomUUID(), admission: () => 'direct', onAttempt }, received, value => {
        failure(value);
        resolve(value);
      });
    });
    await transport!.closed;
    expect(reason).toContain('Unode live dictation connection failed');
    expect(upgrades).toHaveBeenCalledOnce();
    expect(onAttempt).toHaveBeenCalledOnce();
    expect(failure).toHaveBeenCalledOnce();
    expect(received).not.toHaveBeenCalled();
  });

  it.each([[400, 'rejected'], [401, 'rejected the key'], [403, 'denied access'], [404, 'unavailable']])(
    'maps HTTP %i to a fixed reason', async (status, expected) => {
      const secret = randomUUID();
      const baseUrl = await listen((_req, res) => {
        res.writeHead(status as number); res.end(JSON.stringify({ error: { message: secret } }));
      });
      const failed = new Promise<string>(resolve => {
        transport = new LiveTranscriptionTransport({ baseUrl, secret, admission: () => 'direct' }, vi.fn(), resolve);
      });
      const reason = await failed;
      expect(reason).toContain(expected);
      expect(reason).not.toContain(secret);
      await transport!.closed;
    });

  it('refuses redirect rather than following it', async () => {
    const target = createServer();
    let hits = 0;
    target.on('request', () => hits++);
    target.on('upgrade', () => hits++);
    await new Promise<void>((resolve, reject) => { target.once('error', reject); target.listen(0, '127.0.0.1', resolve); });
    try {
      const baseUrl = await listen((_req, res) => {
        res.writeHead(302, { Location: 'http://127.0.0.1:' + (target.address() as { port: number }).port });
        res.end();
      });
      const reason = await new Promise<string>(resolve => {
        transport = new LiveTranscriptionTransport({ baseUrl, secret: randomUUID(), admission: () => 'direct' }, vi.fn(), resolve);
      });
      expect(reason).toContain('redirect refused');
      expect(hits).toBe(0);
    } finally { await new Promise<void>(resolve => target.close(() => resolve())); }
  });

  it.each([false, true])('bounds generic body, oversized=%s', async oversized => {
    const secret = randomUUID() + ' + =';
    const baseUrl = await listen((_req, res) => {
      res.writeHead(500);
      res.end(JSON.stringify({ message: oversized ? 'x'.repeat(9000) : encodeURIComponent(secret) + ' ' + 'y'.repeat(500) }));
    });
    const reason = await new Promise<string>(resolve => {
      transport = new LiveTranscriptionTransport({ baseUrl, secret, admission: () => 'direct' }, vi.fn(), resolve);
    });
    expect(reason).not.toContain(encodeURIComponent(secret));
    expect(reason).not.toContain(secret);
    expect(reason.length).toBeLessThan(350);
    expect(reason.includes('redacted')).toBe(!oversized);
  });

  it('redacts all selected sentinel forms before truncating a generic error reason', async () => {
    const secret = randomUUID() + ' + ="';
    const forms = [secret, encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2), JSON.stringify(secret).slice(1, -1)];
    const baseUrl = await listen((_req, res) => {
      res.writeHead(500); res.end(JSON.stringify({ error: { message: forms.join(' / ') + ' ' + 'x'.repeat(400) } }));
    });
    const reason = await new Promise<string>(resolve => {
      transport = new LiveTranscriptionTransport({ baseUrl, secret, admission: () => 'direct' }, vi.fn(), resolve);
    });
    for (const form of forms) expect(reason).not.toContain(form);
    expect(reason.match(/\[redacted\]/g)).toHaveLength(4);
    expect(reason.length).toBeLessThan(350);
  });

  it('redacts a selected encoded form straddling the message truncation boundary', async () => {
    const secret = '= + ' + randomUUID();
    const encoded = encodeURIComponent(secret);
    const baseUrl = await listen((_req, res) => {
      res.writeHead(500); res.end(JSON.stringify({ message: 'x'.repeat(289) + encoded }));
    });
    const reason = await new Promise<string>(resolve => {
      transport = new LiveTranscriptionTransport({ baseUrl, secret, admission: () => 'direct' }, vi.fn(), resolve);
    });
    expect(reason).not.toContain(encoded.slice(0, 10));
    expect(reason).toContain('[redacted]');
  });

  it('times out a slow unsuccessful upgrade body without retaining the socket', async () => {
    const request = vi.fn();
    const baseUrl = await listen((_req, res) => {
      res.writeHead(500); res.write('partial'); request();
    });
    let deadline: (() => void) | undefined;
    const clock = { setTimeout: (callback: () => void, ms: number) => {
      expect(ms).toBe(20_000); deadline = callback; return setTimeout(() => {}, ms);
    }, clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer) };
    const failure = vi.fn();
    transport = new LiveTranscriptionTransport({ baseUrl, secret: randomUUID(), admission: () => 'direct', clock }, vi.fn(), failure);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    deadline!();
    await transport.closed;
    expect(failure).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  });

  it.each([false, true])('terminates on cancellation during connecting/reading, reading=%s', async reading => {
    const request = vi.fn();
    const baseUrl = await listen((_req, res) => {
      request();
      if (reading) { res.writeHead(500); res.write('partial'); }
    });
    transport = new LiveTranscriptionTransport({ baseUrl, secret: randomUUID(), admission: () => 'direct' }, vi.fn(), vi.fn());
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    transport.abort();
    await transport.closed;
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  });
});

describe('mocked gateway handshake', () => {
  it.each([[401, 'invalid_api_key', 'rejected the API key'], [403, 'model_not_allowed', 'not allowed'], [503, 'no_available_channel', 'no available capacity']] as const)('uses code and request ID on %s', (status, code, expected) => {
    const socket = Object.assign(new EventEmitter(), { readyState: 0, bufferedAmount: 0, protocol: '', send: vi.fn(), terminate: vi.fn(), close: vi.fn() });
    socket.terminate.mockImplementation(() => { socket.readyState = 3; socket.emit('close', 1006); });
    const fail = vi.fn();
    transport = new LiveTranscriptionTransport({ baseUrl: 'https://fixture.invalid/v1', secret: 'fixture-secret', admission: () => 'direct', factory: () => socket as unknown as LiveSocket }, vi.fn(), fail);
    const response = Object.assign(new EventEmitter(), { statusCode: status, headers: { 'x-oneapi-request-id': 'fixture-request' }, destroy: vi.fn() });
    const request = { destroy: vi.fn() };
    socket.emit('unexpected-response', request, response);
    response.emit('data', Buffer.from(JSON.stringify({ error: { code, message: 'Invalid API key (request id: <id>)', type: 'new_api_error' } })));
    response.emit('end');
    expect(fail).toHaveBeenCalledOnce(); expect(fail.mock.calls[0][0]).toContain(expected); expect(fail.mock.calls[0][0]).toContain('fixture-request');
    expect(socket.send).not.toHaveBeenCalled(); expect(socket.terminate).toHaveBeenCalledOnce(); expect(request.destroy).toHaveBeenCalledOnce();
  });
});
