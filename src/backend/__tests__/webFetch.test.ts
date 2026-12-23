import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { WorkspaceTools } from '../WorkspaceTools';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { lookup } from 'dns/promises';
import { codexCurlSite } from '../codexSiteRead';
import { webFetch, webFetchOutcome, VIDEO_UNSUPPORTED_ERROR, WEB_FETCH_MAX_BODY_BYTES, WEB_FETCH_SILENT_CONNECTION_ERROR, WEB_FETCH_STOPPED_ERROR, numericV4ToDotted } from '../webFetch.js';

// Mock DNS so tests never hit the network; default resolves public so example.com is allowed.
vi.mock('dns/promises', () => ({ lookup: vi.fn() }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
});

function mockResponse(body: string, contentType: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType, ...extraHeaders },
  });
}

function streamResponse(
  chunks: Uint8Array[],
  contentType: string,
  extraHeaders: Record<string, string> = {},
): { response: Response; cancelled: ReturnType<typeof vi.fn> } {
  let index = 0;
  const cancelled = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel: cancelled,
  });
  return {
    response: new Response(body, { headers: { 'content-type': contentType, ...extraHeaders } }),
    cancelled,
  };
}

describe('webFetch', () => {
  it('keeps a bounded public video recording behind an owned audio reference without uploading it', async () => {
    const bytes = await readFile(new URL('../../media/__tests__/fixtures/audio/clip-with-video.mp4', import.meta.url));
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
    const store = new ContentAssetStore();
    const args: ConstructorParameters<typeof WorkspaceTools> = [process.cwd(), new Set(['read']), 'fetcher'];
    args[22] = store;
    const tools = new WorkspaceTools(...args);
    try {
      const result = await tools.run('fetch_url', { url: 'https://example.com/recording?private=hidden' });
      expect(result.status, result.output).toBe('success');
      expect(result.output).toContain('No media was sent to a model');
      expect(result.output).toContain('audio-only transcription');
      expect(result.output).not.toContain('private=hidden');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const id = result.output.match(/content-\d+/)?.[0] ?? '';
      expect(store.isOwnedBy(id, 'another-agent')).toBe(false);
      expect(await store.captureAudioAttachment(id, bytes.length, 1500, () => false)).toBeUndefined();
      const received = await store.captureAudioAttachment(id, bytes.length, 1500, () => true);
      expect(received?.bytes.equals(bytes)).toBe(true);
    } finally {
      tools.retire();
      await store.dispose();
    }
  });

  it('strips HTML from text/html content', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('<html><body><p>Hello</p></body></html>', 'text/html')
    );
    const result = await webFetch('http://example.com/');
    expect(result).toBe('Hello');
  });

  it('returns JSON as-is for application/json content', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('{"a":1}', 'application/json')
    );
    const result = await webFetch('https://example.com/api');
    expect(result).toBe('{"a":1}');
  });

  it('also returns JSON as-is when content-type includes "json"', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('{"b":2}', 'application/vnd.api+json')
    );
    const result = await webFetch('https://example.com/api');
    expect(result).toBe('{"b":2}');
  });

  describe('SSRF / private network blocking', () => {
    const blocked = [
      'http://localhost:8080/',
      'http://127.0.0.1/',
      'http://192.168.1.1/',
      'http://10.0.0.1/',
      'http://169.254.169.254/',
      'http://[::1]/',
      'http://0.0.0.0/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://127.0.0.2/',            // whole 127/8 loopback, not just 127.0.0.1
      'http://[fc00::1]/',            // IPv6 ULA
      'http://[fe80::1]/',            // IPv6 link-local
      'http://[::ffff:127.0.0.1]/',   // IPv4-mapped loopback
    ];

    for (const url of blocked) {
      it(`blocks ${url}`, async () => {
        globalThis.fetch = vi.fn().mockResolvedValue(mockResponse('ok', 'text/plain'));
        const result = await webFetch(url);
        expect(result).toMatch(/^Error:/);
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });
    }
  });

  // DeepSeek follow-up (Codex review): numeric IPv4 encodings of 127.0.0.1 must be blocked by the
  // literal, not left to platform DNS normalization. Regression guard against future runtime changes.
  describe('SSRF: numeric IPv4 encodings of loopback', () => {
    const encoded = [
      'http://2130706433/',        // decimal
      'http://0x7f000001/',        // hex
      'http://0177.0.0.1/',        // octal first octet
      'http://127.1/',             // short form (a.d)
      'http://127.0.1/',           // short form (a.b.d)
    ];
    for (const url of encoded) {
      it(`blocks ${url} before any DNS/fetch`, async () => {
        // Resolver returns PUBLIC so only the literal decode can be what blocks it.
        vi.mocked(lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
        globalThis.fetch = vi.fn().mockResolvedValue(mockResponse('ok', 'text/plain'));
        const result = await webFetch(url);
        expect(result).toMatch(/^Error:/);
        expect(globalThis.fetch).not.toHaveBeenCalled();
      });
    }

    it('decodes encodings but leaves public numeric IPs allowed', () => {
      expect(numericV4ToDotted('2130706433')).toBe('127.0.0.1');
      expect(numericV4ToDotted('0x7f000001')).toBe('127.0.0.1');
      expect(numericV4ToDotted('0177.0.0.1')).toBe('127.0.0.1');
      expect(numericV4ToDotted('127.1')).toBe('127.0.0.1');
      expect(numericV4ToDotted('8.8.8.8')).toBe('8.8.8.8'); // public — decoded but not private
      expect(numericV4ToDotted('example.com')).toBeUndefined(); // real hostname
      expect(numericV4ToDotted('999.1')).toBeUndefined(); // out of range
    });
  });

  it('blocks file:// URLs', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(mockResponse('ok', 'text/plain'));
    const result = await webFetch('file:///etc/passwd');
    expect(result).toMatch(/^Error:/);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('returns error for invalid URL', async () => {
    globalThis.fetch = vi.fn();
    const result = await webFetch('not a url');
    expect(result).toBe('Error: Invalid URL');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  // v0.9.99: the old 100,000-character preview cut is gone; the body limit is the only size limit on text.
  it('returns the whole text past the old 100,000-character preview cut', async () => {
    const longBody = 'x'.repeat(100_000) + 'TAIL';
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse(longBody, 'text/plain')
    );
    const result = await webFetch('http://example.com/big');
    expect(result).toBe(longBody);
  });

  it('hands the whole decoded text to onText and returns what it makes of it', async () => {
    const longBody = 'y'.repeat(100_000) + 'TAIL';
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse(longBody, 'text/plain')
    );
    const onText = vi.fn(async (text: string) => `kept ${text.length}`);
    expect(await webFetch('http://example.com/exact', { onText })).toBe('kept 100004');
    expect(onText).toHaveBeenCalledWith(longBody);
  });

  describe('body safety boundary', () => {
    const binaryError = 'Error: Unsupported or unsafe binary content. No bytes were added to context.';

    it('hands a magic-confirmed PDF only to the host asset callback, never to text decoding', async () => {
      const bytes = new TextEncoder().encode('%PDF-1.7\nbody');
      const { response } = streamResponse([bytes], 'application/pdf');
      const onPdf = vi.fn(async (received: Uint8Array) => {
        expect(received).toEqual(bytes);
        return 'PDF stored as temporary asset content-1.';
      });
      globalThis.fetch = vi.fn().mockResolvedValue(response);

      expect(await webFetch('https://example.com/report.pdf', { onPdf })).toBe('PDF stored as temporary asset content-1.');
      expect(onPdf).toHaveBeenCalledTimes(1);
    });

    it('hands a magic-confirmed supported image only to the host asset callback', async () => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
      const { response } = streamResponse([bytes], 'image/png');
      const onImage = vi.fn(async (received: Uint8Array) => {
        expect(received).toEqual(bytes);
        return 'Image stored as temporary asset content-1.';
      });
      globalThis.fetch = vi.fn().mockResolvedValue(response);

      expect(await webFetch('https://example.com/image.png', { onImage })).toBe('Image stored as temporary asset content-1.');
      expect(onImage).toHaveBeenCalledTimes(1);
    });

    it('does not give an image-labelled text body to the image callback', async () => {
      const { response } = streamResponse([new TextEncoder().encode('not an image')], 'image/png');
      const onImage = vi.fn(async () => 'should not run');
      globalThis.fetch = vi.fn().mockResolvedValue(response);

      expect(await webFetch('https://example.com/liar.png', { onImage })).toBe(binaryError);
      expect(onImage).not.toHaveBeenCalled();
    });

    it('states that video is unsupported without reading declared video bytes', async () => {
      const getReader = vi.fn();
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: { getReader },
        headers: new Headers({ 'content-type': 'video/mp4' }),
      } as unknown as Response);

      expect(await webFetch('https://example.com/clip.mp4')).toBe(VIDEO_UNSUPPORTED_ERROR);
      expect(getReader).not.toHaveBeenCalled();
    });

    it('does not give a PDF-labelled non-PDF body to the parser callback', async () => {
      const { response } = streamResponse([new TextEncoder().encode('not actually a PDF')], 'application/pdf');
      const onPdf = vi.fn(async () => 'should not run');
      globalThis.fetch = vi.fn().mockResolvedValue(response);

      expect(await webFetch('https://example.com/liar.pdf', { onPdf })).toBe(binaryError);
      expect(onPdf).not.toHaveBeenCalled();
    });

    it.each([
      ['PDF', new TextEncoder().encode('%PDF-1.7\nbody')],
      ['JPEG', new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
    ])('refuses a falsely text/plain %s body after byte sniffing', async (_name, bytes) => {
      const { response } = streamResponse([bytes], 'text/plain');
      globalThis.fetch = vi.fn().mockResolvedValue(response);

      expect(await webFetch('https://example.com/liar')).toBe(binaryError);
    });

    it('refuses a Content-Length above the body limit before opening the stream', async () => {
      const getReader = vi.fn();
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: { getReader },
        headers: new Headers({
          'content-type': 'text/plain',
          'content-length': String(WEB_FETCH_MAX_BODY_BYTES + 1),
        }),
      } as unknown as Response);

      const result = await webFetch('https://example.com/large');
      expect(result).toContain('safety limit');
      expect(result).toContain('No bytes were added to context.');
      expect(getReader).not.toHaveBeenCalled();
    });

    it('cancels a streamed response as soon as it crosses the body limit', async () => {
      const cancel = vi.fn().mockResolvedValue(undefined);
      const reader = {
        read: vi.fn()
          .mockResolvedValueOnce({ done: false, value: new Uint8Array(WEB_FETCH_MAX_BODY_BYTES) })
          .mockResolvedValueOnce({ done: false, value: new Uint8Array([0x78]) }),
        cancel,
        releaseLock: vi.fn(),
      };
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        body: { getReader: () => reader },
        headers: new Headers({ 'content-type': 'text/plain' }),
      } as unknown as Response);

      const result = await webFetch('https://example.com/streamed-large');
      expect(result).toContain('safety limit');
      expect(result).toContain('No bytes were added to context.');
      expect(reader.read).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('refuses NUL/control data and malformed UTF-8 even with a text Content-Type', async () => {
      const nul = streamResponse([new Uint8Array([0x68, 0x69, 0x00])], 'text/plain');
      globalThis.fetch = vi.fn().mockResolvedValueOnce(nul.response)
        .mockResolvedValueOnce(streamResponse([new Uint8Array([0xc3, 0x28])], 'text/plain').response);

      expect(await webFetch('https://example.com/nul')).toBe(binaryError);
      expect(await webFetch('https://example.com/malformed')).toBe(binaryError);
    });
  });

  it('returns HTTP error for non-2xx status', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('Not Found', 'text/html', 404)
    );
    const result = await webFetch('http://example.com/missing');
    expect(result).toBe('Error: HTTP 404');
  });

  it('returns HTTP error for 500 status', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('Server Error', 'text/html', 500)
    );
    const result = await webFetch('http://example.com/broken');
    expect(result).toBe('Error: HTTP 500');
  });

  it('handles fetch rejection (network error)', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network down'));
    const result = await webFetch('http://example.com/');
    expect(result).toBe('Error: Network down');
  });

  // v0.9.99: no deadline of the tool's own. A slow response completes; Stop ends a fetch at once, whether it waits
  // for headers or for a stalled body; a silent connection the network layer closes is named as that.
  function abortableFetch(answer: (signal: AbortSignal | undefined) => Promise<Response>) {
    return vi.fn().mockImplementation((_url: string, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal ?? undefined;
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new DOMException('The operation was aborted', 'AbortError'));
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        answer(signal).then(resolve, reject);
      });
    });
  }

  it('completes a response that takes 30 seconds, well past the old 10-second deadline', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = abortableFetch(() => new Promise((resolve) => {
        setTimeout(() => resolve(mockResponse('slow but complete', 'text/plain')), 30_000);
      }));
      const promise = webFetch('http://example.com/slow');
      await vi.advanceTimersByTimeAsync(29_999);
      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toBe('slow but complete');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a body that trickles in over 30 seconds to its end', async () => {
    vi.useFakeTimers();
    try {
      const chunks = ['one ', 'two ', 'three'];
      // Like a real fetch body, the stream fails when the request's signal aborts.
      globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        let index = 0;
        let aborted = false;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              controller.error(new DOMException('The operation was aborted', 'AbortError'));
            }, { once: true });
          },
          pull(controller) {
            return new Promise<void>((resolve) => setTimeout(() => {
              if (aborted) { resolve(); return; }
              const chunk = chunks[index++];
              if (chunk) controller.enqueue(new TextEncoder().encode(chunk));
              else controller.close();
              resolve();
            }, 10_000));
          },
        });
        return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/plain' } }));
      });
      const promise = webFetch('http://example.com/trickle');
      await vi.advanceTimersByTimeAsync(40_000);
      await expect(promise).resolves.toBe('one two three');
    } finally {
      vi.useRealTimers();
    }
  });

  it('Stop ends a fetch that is still waiting for headers, with no deadline of its own', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = abortableFetch(() => new Promise<Response>(() => undefined));
      const stop = new AbortController();
      let settled = false;
      const promise = webFetch('http://example.com/never', { signal: stop.signal }).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(settled).toBe(false);
      stop.abort();
      await expect(promise).resolves.toBe(WEB_FETCH_STOPPED_ERROR);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Stop ends a fetch whose body stalls after headers', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn().mockImplementation(
        (_url: string, init?: RequestInit): Promise<Response> => {
          const signal = init?.signal;
          const reader = {
            read: () => new Promise((_resolve, reject) => {
              const rejectAbort = () => reject(new DOMException('The operation was aborted', 'AbortError'));
              if (signal?.aborted) {
                rejectAbort();
              } else {
                signal?.addEventListener('abort', rejectAbort, { once: true });
              }
            }),
            cancel: vi.fn().mockResolvedValue(undefined),
            releaseLock: vi.fn(),
          };
          return Promise.resolve({
            ok: true,
            status: 200,
            body: { getReader: () => reader },
            headers: new Headers({ 'content-type': 'text/plain' }),
          } as unknown as Response);
        },
      );

      const stop = new AbortController();
      let settled = false;
      const promise = webFetch('https://example.com/stalled-body', { signal: stop.signal }).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(settled).toBe(false);
      stop.abort();
      await expect(promise).resolves.toBe(WEB_FETCH_STOPPED_ERROR);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a connection the network layer closed for silence, as a network error', async () => {
    const silentHeaders = Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
    globalThis.fetch = vi.fn().mockRejectedValue(silentHeaders);
    expect(await webFetch('http://example.com/silent')).toBe(WEB_FETCH_SILENT_CONNECTION_ERROR);

    const reader = {
      read: vi.fn().mockRejectedValue(Object.assign(new TypeError('terminated'), { cause: { code: 'UND_ERR_BODY_TIMEOUT' } })),
      cancel: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn(),
    };
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true, status: 200, body: { getReader: () => reader }, headers: new Headers({ 'content-type': 'text/plain' }),
    } as unknown as Response);
    expect(await webFetch('http://example.com/silent-body')).toBe(WEB_FETCH_SILENT_CONNECTION_ERROR);
  });

  it('still refuses a private address before any request, with no deadline involved', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn();
      await expect(webFetch('http://10.0.0.5/admin')).resolves.toBe('Error: URL not allowed - private network');
      await expect(webFetch('http://internal.example/', { resolve: async () => ['192.168.1.9'] }))
        .resolves.toBe('Error: URL not allowed - resolves to a private network');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns success for valid https URL', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('Hello World', 'text/plain')
    );
    const result = await webFetch('https://example.com/');
    expect(result).toBe('Hello World');
  });

  it('handles missing content-type header gracefully', async () => {
    const res = new Response('some content');
    globalThis.fetch = vi.fn().mockResolvedValue(res);
    const result = await webFetch('http://example.com/');
    expect(result).toBe('some content');
  });

  it('collapses whitespace when stripping HTML', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      mockResponse('<html>\n<body>\n<p>Hello   World</p>\n</body>\n</html>', 'text/html')
    );
    const result = await webFetch('http://example.com/');
    expect(result).toBe('Hello World');
  });

  // P1 SSRF hardening (Codex review): DNS resolution + manual redirect re-validation.
  describe('SSRF: DNS resolution and redirects', () => {
    function redirect(location: string, status = 302): Response {
      return new Response(null, { status, headers: { location } });
    }

    it('blocks when the hostname resolves to a private IP (DNS rebinding)', async () => {
      vi.mocked(lookup).mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as any);
      globalThis.fetch = vi.fn().mockResolvedValue(mockResponse('secret', 'text/plain'));
      const result = await webFetch('http://internal.evil.example/');
      expect(result).toMatch(/resolves to a private network/);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('blocks a redirect that points at a private address', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(redirect('http://10.0.0.1/'));
      const result = await webFetch('http://example.com/redir');
      expect(result).toMatch(/private network/);
    });

    it('follows a redirect to another public URL and returns its body', async () => {
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce(redirect('https://example.org/final'))
        .mockResolvedValueOnce(mockResponse('final body', 'text/plain'));
      const result = await webFetch('http://example.com/start');
      expect(result).toBe('final body');
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('errors after too many redirects', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(redirect('https://example.com/loop'));
      const result = await webFetch('http://example.com/loop');
      expect(result).toBe('Error: Too many redirects');
    });
  });
});

it('a scoped Codex GET stops at the first redirect', async () => {
  const transport = vi.fn().mockResolvedValueOnce(mockResponse('', 'text/plain', 302, { location: 'https://example.com/another' }))
    .mockResolvedValueOnce(mockResponse('second request', 'text/plain'));
  globalThis.fetch = transport;
  const result = await webFetchOutcome('https://example.com/page', {
    scopedGet: { origin: 'https://example.com', current: () => true }, scopedTransport: transport,
  });
  expect(result.output).toContain('redirected');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport).toHaveBeenCalledWith(new URL('https://example.com/page'), '93.184.216.34', expect.any(AbortSignal));
});

it('a scoped Codex GET rechecks origin and lease before connecting', async () => {
  const scopedTransport = vi.fn().mockResolvedValue(mockResponse('unexpected', 'text/plain'));
  globalThis.fetch = scopedTransport;
  const scope = { origin: 'https://example.com', current: () => true };
  expect((await webFetchOutcome('https://another.example/page', { scopedGet: scope, scopedTransport })).status).not.toBe('success');
  expect((await webFetchOutcome('https://example.com/page?secret=x', { scopedGet: scope, scopedTransport })).status).not.toBe('success');
  let active = true;
  expect((await webFetchOutcome('https://example.com/page', {
    scopedGet: { ...scope, current: () => active }, scopedTransport,
    resolve: async () => { active = false; return ['93.184.216.34']; },
  })).status).not.toBe('success');
  expect(scopedTransport).not.toHaveBeenCalled();
});

it('offers site consent only for an exact anonymous curl GET', () => {
  expect(codexCurlSite('curl https://example.com/pricing', [], false)?.origin).toBe('https://example.com');
  for (const command of [
    'curl -X POST https://example.com/pricing', 'curl -L https://example.com/pricing',
    'curl https://example.com/pricing?account=1', 'curl https://user@example.com/pricing',
    'curl https://example.com/pricing; curl https://other.example/pricing', 'curl https://127.0.0.1/page',
  ]) expect(codexCurlSite(command, [], false)).toBeUndefined();
});
