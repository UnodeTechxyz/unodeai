import { gatewayErrorGuidance, gatewayRequestId } from '../backend/gatewayErrorGuidance';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { ERROR_REPLY_LIMIT, extractTranscriptionProviderReason } from './TranscriptionProviderReason';

export interface LiveEndpoint {
  socketUrl: string;
  consentUrl: string;
}

export function liveTranscriptionEndpoint(base: string): LiveEndpoint {
  const invalid = () => new Error('Invalid Unode realtime endpoint.');
  if (!/^(https?|wss?):\/\/[^/\s?#]+/i.test(base) || /^[^:]+:\/\/[^/]*@/.test(base)) throw invalid();
  let url: URL;
  try { url = new URL(base); } catch { throw invalid(); }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || base.includes('?') || base.includes('#')) throw invalid();
  const insecure = url.protocol === 'http:' || url.protocol === 'ws:';
  if (insecure && url.hostname !== '127.0.0.1') throw invalid();
  url.protocol = insecure ? 'ws:' : 'wss:';
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/v1/realtime') ? path : path + (path.endsWith('/v1') ? '/realtime' : '/v1/realtime');
  url.search = '?intent=transcription&model=gpt-live-transcribe';
  const socketUrl = url.href;
  url.protocol = insecure ? 'http:' : 'https:';
  return { socketUrl, consentUrl: url.href };
}

export interface LiveSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  readonly protocol: string;
  on(event: 'message', listener: (data: Buffer, binary: boolean) => void): this;
  on(event: 'open', listener: () => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: (code: number) => void): this;
  on(event: 'unexpected-response', listener: (req: ClientRequest, res: IncomingMessage) => void): this;
  send(data: string, callback: (error?: Error) => void): void;
  close(code: number): void;
  terminate(): void;
  removeAllListeners(): this;
}

interface LiveSocketOptions {
  headers: { Authorization: string };
  followRedirects: boolean;
  perMessageDeflate: boolean;
  handshakeTimeout: number;
  maxPayload: number;
}

export type LiveSocketFactory = (url: string, protocols: string[], options: LiveSocketOptions) => LiveSocket;
export type LiveProxyAdmission = (consentUrl: string) => 'direct' | 'unsupported';
export interface LiveClock {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}
export const liveClock: LiveClock = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: timer => clearTimeout(timer),
};

export const LIVE_PROTOCOL_REASON = 'Live dictation protocol error. Start a new dictation; if it happens again, contact support.';
export const LIVE_PROXY_REASON = 'Proxy not supported for live dictation; check your editor/system proxy settings.';
const NETWORK_REASON = 'Unode live dictation connection failed; result and charge may be unknown.\nIf your network requires a proxy, live dictation does not support proxies yet.';
export const LIVE_BACKLOG_LIMIT = 1_048_576;
function defaultFactory(url: string, protocols: string[], options: LiveSocketOptions): LiveSocket {
  // Narrow adapter type, independent of any editor-private ws copy.
  const WS = require('ws') as new (url: string, protocols: string[], options: LiveSocketOptions) => LiveSocket;
  return new WS(url, protocols, options);
}

function httpReason(status: number, message?: string): string {
  switch (status) {
    case 400: return 'Unode rejected the realtime request or model gpt-live-transcribe.';
    case 401: return 'The gateway rejected the key. Check it in Settings > Providers.';
    case 403: return 'The gateway denied access. Contact your gateway administrator.';
    case 404: return 'Unode realtime route or model is unavailable.';
    default: return status >= 300 && status < 400 ? 'Unode realtime redirect refused.'
      : 'Unode realtime upgrade failed (HTTP ' + status + ').' + (message ? ' ' + message : '');
  }
}

export interface LiveTransportOptions {
  baseUrl: string;
  secret: string;
  admission: LiveProxyAdmission;
  factory?: LiveSocketFactory;
  clock?: LiveClock;
  onAttempt?: () => void;
}

export class LiveTranscriptionTransport {
  private socket?: LiveSocket;
  private response?: IncomingMessage;
  private request?: ClientRequest;
  private terminal = false;
  private opened = false;
  private connecting?: ReturnType<typeof setTimeout>;
  private grace?: ReturnType<typeof setTimeout>;
  private resolveClosed!: () => void;
  readonly closed = new Promise<void>(resolve => { this.resolveClosed = resolve; });
  private readonly clock: LiveClock;
  private secret: string;
  constructor(options: LiveTransportOptions, onMessage: (text: string) => void, onFailure: (reason: string) => void, onNormalClose?: () => boolean) {
    this.clock = options.clock ?? liveClock;
    const endpoint = liveTranscriptionEndpoint(options.baseUrl);
    let admitted = false;
    try { admitted = options.admission(endpoint.consentUrl) === 'direct'; } catch { /* fail closed */ }
    if (!admitted) throw new Error(LIVE_PROXY_REASON);
    this.secret = options.secret;
    const fail = (reason: string) => {
      if (this.terminal) return;
      this.abort();
      onFailure(reason);
    };
    try {
      options.onAttempt?.();
      this.socket = (options.factory ?? defaultFactory)(endpoint.socketUrl, [], {
        headers: { Authorization: 'Bearer ' + this.secret },
        followRedirects: false, perMessageDeflate: false, handshakeTimeout: 20_000, maxPayload: 2 * 1024 * 1024,
      });
    } catch { this.secret = ''; throw new Error(NETWORK_REASON); }
    const socket = this.socket;
    this.connecting = this.clock.setTimeout(() => fail('Unode live dictation connection timed out.'), 20_000);
    socket.on('open', () => {
      this.clearConnecting();
      if (socket.protocol !== '') fail('Unode realtime protocol negotiation failed.');
      else this.opened = true;
    });
    socket.on('error', () => fail(NETWORK_REASON));
    socket.on('close', code => {
      this.clearConnecting();
      this.clearGrace();
      this.resolveClosed();
      if (code === 1000 && onNormalClose?.()) { this.terminal = true; this.secret = ''; }
      if (!this.terminal) fail(code === 1000 ? 'Live dictation ended before the result was confirmed; result and charge may be unknown.'
        : code === 4000 ? 'Live dictation service failed; result and charge may be unknown. Try a new dictation later.'
        : code === 4001 ? LIVE_PROTOCOL_REASON
        : code === 4002 ? 'Account funds or key quota ran out during live dictation. Check balance in Settings > Providers.'
        : 'Unode live dictation disconnected (code ' + code + '); result and charge may be unknown.');
      this.socket = undefined;
      socket.removeAllListeners();
      // An injected port may emit a late error; it must not reach the settled client.
      socket.on('error', () => {});
    });
    socket.on('message', (data, binary) => {
      if (this.terminal) return;
      if (!this.opened || binary) fail('Invalid Unode realtime message.');
      else onMessage(data.toString('utf8'));
    });
    socket.on('unexpected-response', (req, res) => {
      if (this.terminal) { res.destroy(); req.destroy(); return; }
      this.request = req;
      this.response = res;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finish = (body = '') => {
        chunks.length = 0;
        if (!this.terminal) {
          const reason = gatewayErrorGuidance(res.statusCode ?? 0, body) ?? httpReason(res.statusCode ?? 0,
            extractTranscriptionProviderReason(body, this.secret).providerMessage);
          const id = gatewayRequestId({ get: name => typeof res.headers?.[name] === 'string' ? res.headers[name] as string : null }, body, this.secret);
          fail(reason + (id ? ' (request id: ' + id + ')' : ''));
        }
      };
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > ERROR_REPLY_LIMIT) finish();
        else if (!this.terminal) chunks.push(chunk);
      });
      res.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
      res.on('error', () => finish());
      res.on('aborted', () => finish());
      res.on('close', () => { chunks.length = 0; });
    });
  }

  send(text: string, onError: () => void, beforeDispatch?: () => void): void {
    const socket = this.socket;
    if (this.terminal || !socket || !this.opened || socket.readyState !== 1 ||
        socket.bufferedAmount + Buffer.byteLength(text) > LIVE_BACKLOG_LIMIT) {
      throw new Error('Unode live dictation connection unavailable or network backlog exceeded; result and charge may be unknown.');
    }
    beforeDispatch?.();
    if (this.terminal || socket.readyState !== 1) throw new Error('Unode live dictation connection unavailable.');
    try { socket.send(text, error => { if (error && !this.terminal) onError(); }); }
    catch { throw new Error(NETWORK_REASON); }
  }

  private clearConnecting(): void {
    if (this.connecting !== undefined) this.clock.clearTimeout(this.connecting);
    this.connecting = undefined;
  }
  private clearGrace(): void {
    if (this.grace !== undefined) this.clock.clearTimeout(this.grace);
    this.grace = undefined;
  }
  abort(): void {
    this.terminal = true;
    this.secret = '';
    this.clearConnecting();
    this.clearGrace();
    this.response?.destroy();
    this.request?.destroy();
    this.response = undefined;
    this.request = undefined;
    if (this.socket && this.socket.readyState !== 3) this.socket.terminate();
    else this.resolveClosed();
  }
  close(): void {
    if (this.terminal) return;
    this.terminal = true;
    this.secret = '';
    if (!this.socket || this.socket.readyState !== 1) { this.abort(); return; }
    this.grace = this.clock.setTimeout(() => this.abort(), 1000);
    try { this.socket.close(1000); } catch { this.abort(); }
  }
}
