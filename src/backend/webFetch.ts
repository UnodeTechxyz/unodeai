import { looksLikeAudioContainer } from '../media/TranscriptionFormats';
import { inspectTranscriptionAudio } from '../media/TranscriptionAudio';
import { lookup } from 'dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { Readable } from 'node:stream';
import { decodeUtf8Strict, sniffContent } from '../contentSniff';
import { imageMimeFromBytes } from '../content/ContentAssetStore';
import { hostToolFailed, hostToolSucceeded, type HostToolOutcome } from './toolSummary';

/**
 * Maximum response body accepted by the public-web tool. This limits extension memory and the download, and bytes are
 * bounded before decoding. v0.9.99: it is the only size limit on a text response; the decoded text is returned whole
 * (or handed to `onText`), never cut to a preview here.
 */
export const WEB_FETCH_MAX_BODY_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const UNSAFE_BINARY_ERROR = 'Error: Unsupported or unsafe binary content. No bytes were added to context.';
export const VIDEO_UNSUPPORTED_ERROR = 'Error: This fetch has no full-video model carrier. Use a still image or an audio-only copy.';
/** v0.9.99: what a fetch the caller stopped (the turn's Stop) returns. */
export const WEB_FETCH_STOPPED_ERROR = 'Error: The fetch was stopped before it finished. Nothing from it was added.';
/**
 * v0.9.99: what a fetch returns when the network layer closed a connection that sent nothing for a long time (Node's
 * fetch ends a connection whose headers or body go silent for its own inactivity period). It is a real network error,
 * named as one, not a deadline of this tool.
 */
export const WEB_FETCH_SILENT_CONNECTION_ERROR = 'Error: The site sent no data for a long time, so the network connection '
  + 'was closed before the response finished. Nothing from it was added. Try again later, or use another source.';

// Hostnames that compare equal after stripping optional IPv6 brackets.
const BLOCKED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
]);

/** True for an IPv4 string in a loopback / "this host" / link-local / RFC1918 private range. */
function isPrivateV4(v4: string): boolean {
  return /^127\./.test(v4)          // loopback 127.0.0.0/8 (not just 127.0.0.1)
      || /^0\./.test(v4)            // "this host" 0.0.0.0/8
      || /^169\.254\./.test(v4)     // link-local / cloud metadata 169.254.0.0/16
      || /^10\./.test(v4)           // RFC1918
      || /^172\.(1[6-9]|2\d|3[01])\./.test(v4)
      || /^192\.168\./.test(v4);
}

/**
 * Decode an inet_aton-style numeric IPv4 host into dotted-quad form, or undefined if it isn't one.
 * Covers the SSRF-bypass encodings of 127.0.0.1: decimal (2130706433), hex (0x7f000001), octal
 * (0177.0.0.1), and short forms (127.1). Defense-in-depth so we block these by the literal even when
 * platform DNS wouldn't normalize them for us. A real DNS hostname contains a non-numeric label and
 * returns undefined here (→ falls through to the normal DNS-resolution check).
 */
export function numericV4ToDotted(host: string): string | undefined {
  const parts = host.split('.');
  if (parts.length === 0 || parts.length > 4) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    if (p === '') return undefined;
    let n: number;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p, 16);
    else if (/^0[0-7]+$/.test(p)) n = parseInt(p, 8);
    else if (/^[1-9]\d*$/.test(p) || p === '0') n = parseInt(p, 10);
    else return undefined; // a non-numeric label → a real hostname, not a numeric IP literal
    if (!Number.isSafeInteger(n) || n < 0) return undefined;
    nums.push(n);
  }
  // inet_aton: the final part fills all the bytes the leading single-byte parts didn't.
  const last = nums.pop()!;
  let value = 0;
  for (const n of nums) {
    if (n > 0xff) return undefined;
    value = value * 256 + n;
  }
  const remaining = 4 - nums.length; // bytes the last part must fill
  if (last > 2 ** (8 * remaining) - 1) return undefined;
  value = value * 2 ** (8 * remaining) + last;
  if (value < 0 || value > 0xffffffff) return undefined;
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
}

/** True if a hostname OR resolved IP literal points at a private/internal address. */
function isBlocked(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTS.has(h)) return true;
  if (isPrivateV4(h)) return true;
  // Numeric-encoded IPv4 (decimal/hex/octal/short) that decodes into a private range — block by the
  // literal, before any DNS step, so e.g. http://2130706433/ (=127.0.0.1) never connects.
  const decoded = numericV4ToDotted(h);
  if (decoded && isPrivateV4(decoded)) return true;
  // IPv6 loopback / ULA (fc00::/7 → fc,fd) / link-local (fe80::/10).
  if (h === '::1' || /^f[cd]/.test(h) || /^fe80:/.test(h)) return true;
  // IPv4-mapped IPv6 (::ffff:… — Node may normalize the embedded v4 to hex): block the whole class,
  // since mapped addresses are essentially never needed for a legitimate public fetch.
  if (h.startsWith('::ffff:')) return true;
  return false;
}

export { isBlocked as isBlockedWebHost };

function isPublicSiteAddress(value: string): boolean {
  if (isBlocked(value)) return false;
  if (isIP(value) === 6) return /^[23]/.test(value) && !/^2001:(?:db8|0):|^2002:/i.test(value);
  if (isIP(value) !== 4) return false;
  return !/^(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.(?:0|88)\.|198\.(?:18|19|51)\.|203\.0\.113\.|(?:22[4-9]|23\d|24\d|25\d)\.)/.test(value);
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function contentTypeValue(header: string): string {
  return header.split(';', 1)[0].trim().toLowerCase();
}

/** Whether a declared type is one the text-only fetch tool can safely interpret in this release. */
function isTextualContentType(type: string): boolean {
  return type === ''
    || type.startsWith('text/')
    || type === 'application/json'
    || type.endsWith('+json')
    || type === 'application/javascript'
    || type === 'application/xml'
    || type.endsWith('+xml');
}

function declaredLengthIsTooLarge(value: string | null, maxBytes: number): boolean {
  if (!value || !/^\d+$/.test(value.trim())) return false;
  const length = Number(value);
  return Number.isSafeInteger(length) && length > maxBytes;
}

/** Read a WHATWG response stream without ever materialising an unbounded string. */
async function readBoundedBody(response: Response, controller: AbortController, maxBytes: number): Promise<Uint8Array | undefined> {
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        // Both cancellation mechanisms matter: cancel asks the stream producer to stop, while abort
        // stops a fetch-backed body on runtimes that keep pulling after a reader is cancelled.
        await reader.cancel('response body exceeds safety limit').catch(() => undefined);
        controller.abort();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Resolve a hostname to its IPs. Injectable so tests don't hit the network. */
export type HostResolver = (hostname: string) => Promise<string[]>;
const defaultResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true })).map((r) => r.address);

export interface WebFetchOptions<BinaryResult = string> {
  signal?: AbortSignal;
  /** Recheck the host's public-web decision before each DNS lookup and HTTP request. */
  beforeContact?: () => Promise<string | undefined>;
  /** A conversation's host-mediated GET, rechecked after DNS and before the HTTP request. */
  scopedGet?: { origin: string; current: () => boolean };
  /** Injectable socket boundary for browser-free, offline tests. */
  scopedTransport?: typeof pinnedHttpsGet;
  /** Override DNS resolution (tests). Defaults to dns.lookup. */
  resolve?: HostResolver;
  /** Higher only for a host-owned binary asset store; text output remains capped by the default. */
  maxBodyBytes?: number;
  /** PDF bytes can be handed only to the host-owned temporary asset store, never to model text. */
  onPdf?: (bytes: Uint8Array, declaredContentType: string) => Promise<BinaryResult>;
  /** Image bytes can be handed only to the host-owned temporary asset store, never to model text. */
  onImage?: (bytes: Uint8Array, declaredContentType: string) => Promise<BinaryResult>;
  /** Captured media still needs the host's bounded audio reader and separate upload authorization. */
  onRecording?: (bytes: Uint8Array) => Promise<BinaryResult>;
  /**
   * v0.9.99: the whole text of a successful text response (HTML stripped, JSON as sent), for a host that keeps it and
   * returns a preview with a continuation. Without it the whole text is returned.
   */
  onText?: (text: string) => Promise<string>;
}

/** v0.9.99: a network error in plain words: a silent connection the runtime closed is named as that. */
function pinnedHttpsGet(url: URL, address: string, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const family = isIP(address);
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: 'GET', signal, agent: false, family, autoSelectFamily: false,
      lookup: (_hostname, _options, callback) => callback(null, address, family),
    };
    const request = httpsRequest(url, options, (message) => {
      const headers = new Headers();
      for (const [header, value] of Object.entries(message.headers)) {
        if (typeof value === 'string') headers.append(header, value);
        else for (const part of value ?? []) headers.append(header, part);
      }
      const status = message.statusCode ?? 502;
      if (status === 204 || status === 205 || status === 304) message.resume();
      resolve(new Response(status === 204 || status === 205 || status === 304 ? null
        : Readable.toWeb(message) as ReadableStream<Uint8Array>, { status, headers }));
    });
    request.once('error', reject);
    request.end();
  });
}

function networkErrorText(err: any): string {
  const code = err?.cause?.code ?? err?.code;
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') return WEB_FETCH_SILENT_CONNECTION_ERROR;
  return `Error: ${err?.message ?? err}`;
}

/** Block if the host's DNS records resolve to a private/internal address (anti-rebinding). DNS
 *  failures are NOT treated as blocked — fetch will surface the real error. */
async function resolvesToPrivate(hostname: string, resolve: HostResolver): Promise<boolean> {
  try {
    const ips = await resolve(hostname);
    return ips.some((ip) => isBlocked(ip));
  } catch {
    return false;
  }
}

const STOPPED = Symbol('stopped');
const fetchFailed = (output: string) => hostToolFailed(output, { contentSource: 'mixed-external' });
const fetchSucceeded = (output: string) => hostToolSucceeded(output, { contentSource: 'mixed-external' });
const fetchStopped = () => hostToolFailed(WEB_FETCH_STOPPED_ERROR, { failureKind: 'cancelled', contentSource: 'mixed-external' });

/**
 * v0.9.99: `work`'s result, or STOPPED as soon as `signal` aborts, whichever comes first. A result or failure of `work`
 * that arrives after Stop is consumed here, so it is never an unhandled rejection.
 */
function unlessStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | typeof STOPPED> {
  if (!signal) return work;
  return new Promise<T | typeof STOPPED>((resolve, reject) => {
    const onAbort = () => resolve(STOPPED);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * Fetch a public http/https URL and return its text (HTML stripped, JSON as-is), within the body size limit.
 * v0.9.99: no deadline of its own. A slow response is read until it ends; the caller's signal (Stop) ends it at once;
 * a connection that goes silent ends with the network layer's own error, named for what it is.
 * SSRF-guarded: rejects private/internal hosts by literal (incl. decimal/hex/octal IPv4 encodings)
 * AND by DNS resolution, and follows redirects MANUALLY so every hop is re-validated (a public URL
 * can't 302 into the internal network).
 *
 * KNOWN RESIDUAL (TOCTOU): we resolve DNS to validate, then fetch() resolves again at connect time —
 * a hostname could in theory rebind between the two. Closing it fully needs pinning the validated IP
 * onto the connection (a custom agent/lookup), which Node's global fetch doesn't expose cleanly. The
 * literal + DNS checks block the practical cases; tracked in BACKLOG 10b.
 */
export async function webFetchOutcome(url: string, opts: WebFetchOptions<HostToolOutcome> = {}): Promise<HostToolOutcome> {
  const resolve = opts.resolve ?? defaultResolver;
  const maxBodyBytes = typeof opts.maxBodyBytes === 'number' && Number.isFinite(opts.maxBodyBytes)
    ? Math.max(1, opts.maxBodyBytes)
    : WEB_FETCH_MAX_BODY_BYTES;
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    return fetchFailed('Error: Invalid URL');
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      return fetchFailed('Error: URL not allowed');
    }
    if (isBlocked(current.hostname)) {
      return fetchFailed('Error: URL not allowed - private network');
    }
    // v0.9.99: Stop also ends the address lookup that comes before each request. A stopped fetch looks nothing up and
    // sends nothing; a lookup still pending when Stop comes is left to finish on its own, unread.
    if (opts.signal?.aborted) {
      return fetchStopped();
    }
    const lookupRefusal = await opts.beforeContact?.();
    if (opts.signal?.aborted) return fetchStopped();
    if (lookupRefusal) return fetchFailed(lookupRefusal);
    const lease = opts.scopedGet;
    if (lease && (current.protocol !== 'https:' || current.origin !== lease.origin || current.username
      || current.password || current.search || current.hash || !lease.current())) return fetchFailed('Site read permission changed.');
    const addresses = lease ? await unlessStopped(resolve(current.hostname).catch(() => []), opts.signal) : undefined;
    if (addresses === STOPPED) return fetchStopped();
    if (addresses && (!addresses.length || addresses.some((address) => !isPublicSiteAddress(address)))) {
      return fetchFailed('Error: URL not allowed - could not verify a public address');
    }
    const resolvedPrivate = lease ? false : await unlessStopped(resolvesToPrivate(current.hostname, resolve), opts.signal);
    if (resolvedPrivate === STOPPED) {
      return fetchStopped();
    }
    if (resolvedPrivate) {
      return fetchFailed('Error: URL not allowed - resolves to a private network');
    }
    const requestRefusal = await opts.beforeContact?.();
    if (opts.signal?.aborted) return fetchStopped();
    if (requestRefusal) return fetchFailed(requestRefusal);
    if (lease && !lease.current()) return fetchFailed('Site read permission changed.');

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    if (opts.signal?.aborted) {
      controller.abort();
    } else {
      opts.signal?.addEventListener('abort', abortFromCaller, { once: true });
    }
    const cleanupRequest = () => {
      opts.signal?.removeEventListener('abort', abortFromCaller);
    };

    let response: Response;
    try {
      response = addresses
        ? await (opts.scopedTransport ?? pinnedHttpsGet)(current, addresses[0], controller.signal)
        : await fetch(current.toString(), { signal: controller.signal, redirect: 'manual' });
    } catch (err: any) {
      cleanupRequest();
      if (opts.signal?.aborted) {
        return fetchStopped();
      }
      return fetchFailed(networkErrorText(err));
    }

    try {
      // Follow redirects ourselves so the next hop goes through the same SSRF checks.
      if (response.status >= 300 && response.status < 400) {
        if (lease) {
          void response.body?.cancel().catch(() => undefined);
          return fetchFailed('The site redirected the read. Approve the destination separately.');
        }
        const location = response.headers.get('location');
        if (!location) {
          return fetchFailed(`Error: HTTP ${response.status}`);
        }
        try {
          current = new URL(location, current);
        } catch {
          return fetchFailed('Error: Invalid redirect target');
        }
        continue;
      }

      if (!response.ok) return fetchFailed(`Error: HTTP ${response.status}`);
      const contentType = contentTypeValue(response.headers.get('content-type') ?? '');
      // A response must be classified before its body is touched. This makes a PDF/image response a
      // clean, context-free error instead of a large mojibake string in the conversation history.
      const declaredPdf = contentType === 'application/pdf' || contentType === 'application/x-pdf';
      const declaredImage = contentType === 'image/png' || contentType === 'image/jpeg' || contentType === 'image/webp' || contentType === 'image/gif';
      const declaredMedia = contentType.startsWith('video/') || contentType.startsWith('audio/');
      const genericBinary = contentType === 'application/octet-stream' && !!(opts.onPdf || opts.onImage || opts.onRecording);
      if (!opts.onRecording && contentType.startsWith('video/')) return fetchFailed(VIDEO_UNSUPPORTED_ERROR);
      if (!isTextualContentType(contentType) && !declaredPdf && !declaredImage && !(opts.onRecording && declaredMedia) && !genericBinary) {
        return fetchFailed(UNSAFE_BINARY_ERROR);
      }
      if (declaredLengthIsTooLarge(response.headers.get('content-length'), maxBodyBytes)) {
        return fetchFailed(`Error: Response body exceeds the ${maxBodyBytes}-byte safety limit. No bytes were added to context.`);
      }

      const bytes = await readBoundedBody(response, controller, maxBodyBytes);
      if (!bytes) {
        return fetchFailed(`Error: Response body exceeds the ${maxBodyBytes}-byte safety limit. No bytes were added to context.`);
      }
      // The same sniffer the workspace reader and the attachment path use. Content-Type is metadata the
      // remote server controls, so it is never the only binary boundary — and there is one verdict for a
      // given set of bytes rather than one per entrance.
      const sniff = sniffContent(bytes);
      if (sniff.label === 'PDF') {
        return opts.onPdf ? await opts.onPdf(bytes, contentType) : fetchFailed(UNSAFE_BINARY_ERROR);
      }
      if (imageMimeFromBytes(bytes)) {
        return opts.onImage ? await opts.onImage(bytes, contentType) : fetchFailed(UNSAFE_BINARY_ERROR);
      }
      // A server calling ordinary bytes PDF is not enough. The magic header must agree before a parser sees
      // them; otherwise this stays on the existing binary refusal path.
      if (opts.onRecording && (looksLikeAudioContainer(bytes) || ((declaredMedia || sniff.binary || genericBinary)
        && inspectTranscriptionAudio(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))))) {
        return await opts.onRecording(bytes);
      }
      if (declaredMedia || sniff.label?.includes('video')) return fetchFailed(VIDEO_UNSUPPORTED_ERROR);
      if (declaredPdf || declaredImage || sniff.binary || genericBinary) return fetchFailed(UNSAFE_BINARY_ERROR);

      const decoded = decodeUtf8Strict(bytes);
      if (decoded === undefined) return fetchFailed(UNSAFE_BINARY_ERROR);
      const text = decoded;
      const output = contentType.includes('json') ? text : stripHtml(text);
      return fetchSucceeded(opts.onText ? await opts.onText(output) : output);
    } catch (err: any) {
      if (opts.signal?.aborted) {
        return fetchStopped();
      }
      return fetchFailed(networkErrorText(err));
    } finally {
      // Stop covers the body, not only the response headers: a server that sends headers and then stalls is ended by
      // Stop, or by the network layer's own inactivity error.
      cleanupRequest();
      if (lease && response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
    }
  }

  return fetchFailed('Error: Too many redirects');
}

/** String result for the chat composer's explicit @url fetch. */
export async function webFetch(url: string, opts: WebFetchOptions = {}): Promise<string> {
  const { onPdf, onImage, onRecording, ...options } = opts;
  const result = await webFetchOutcome(url, {
    ...options,
    onPdf: onPdf && (async (bytes, type) => fetchSucceeded(await onPdf(bytes, type))),
    onImage: onImage && (async (bytes, type) => fetchSucceeded(await onImage(bytes, type))),
  });
  return result.output;
}
