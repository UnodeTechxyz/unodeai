import { describe, it, expect } from 'vitest';
import { vi } from 'vitest';
import { BalanceService, BalanceFetch, UNLIMITED_SENTINEL_USD } from '../BalanceService';

/** Route by URL suffix: subscription / usage each return their own body (or a non-OK/HTML failure). */
function routedFetch(opts: {
  sub?: unknown | { status: number } | { html: string };
  usage?: unknown | { status: number };
}): { fetchFn: BalanceFetch; urls: string[] } {
  const urls: string[] = [];
  const resp = (body: unknown, ok = true, status = 200, raw?: string) => ({
    ok,
    status,
    text: async () => (raw !== undefined ? raw : JSON.stringify(body)),
  });
  const fetchFn: BalanceFetch = async (url, init) => {
    urls.push(url);
    if (url.endsWith('/api/usage/balance')) return resp({}, false, 404);
    // sanity: the key must be sent as a Bearer header
    expect(init?.headers?.Authorization).toMatch(/^Bearer /);
    if (url.endsWith('/subscription')) {
      const s = opts.sub as { status?: number; html?: string } | undefined;
      if (s && typeof s === 'object' && 'status' in s) { return resp({ error: { code: "", message: "Invalid or expired token (request id: ***)", type: "new_api_error" } }, false, s.status as number); }
      if (s && typeof s === 'object' && 'html' in s) { return resp(null, true, 200, (s as { html: string }).html); }
      return resp(opts.sub);
    }
    const u = opts.usage as { status?: number } | undefined;
    if (u && typeof u === 'object' && 'status' in u) { return resp({ error: { code: "", message: "Invalid or expired token (request id: ***)", type: "new_api_error" } }, false, u.status as number); }
    return resp(opts.usage);
  };
  return { fetchFn, urls };
}

describe('BalanceService.fetchBalance', () => {
  describe.each([
    ['https://www.unodetech.xyz/v1', 'key'],
    ['https://custom.example/v1', 'remaining'],
  ])('%s billing contract', (base, quotaKind) => {
    const observedAt = 1000;
    const fetchCase = async (sub: unknown, usage: unknown) => {
      const { fetchFn, urls } = routedFetch({ sub, usage });
      const value = await new BalanceService(fetchFn, { now: () => observedAt }).fetchBalance(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined });
      expect(urls).toEqual([base.replace(/\/v1$/, '') + '/api/usage/balance', base + '/dashboard/billing/subscription', base + '/dashboard/billing/usage']);
      expect(JSON.stringify(value)).not.toContain('fixture-key');
      return value;
    };

    it.each([
      [10, 0.6248, 9.993752],
      [10, 990, 0.1],
      [10, 16.872536 * 100, 0],
      ['7.25', '100', 6.25],
    ])('subtracts cents and clamps: %s / %s', async (hard, cents, remaining) => {
      const value = await fetchCase({ hard_limit_usd: hard }, { total_usage: cents });
      expect(value).toMatchObject({ status: 'finite', quotaKind, observedAt, limitUsd: Number(hard), usedUsd: Number(cents) / 100 });
      if (value?.status !== 'finite') throw new Error('expected finite');
      expect(value.remainingUsd).toBeCloseTo(remaining, 12);
    });

    it.each([100000000, UNLIMITED_SENTINEL_USD, 5_000_000])('recognizes unlimited limit %s', async (hard) => {
      expect(await fetchCase({ hard_limit_usd: hard }, { total_usage: 246197.1024 }))
        .toEqual({ status: 'unlimited', quotaKind, observedAt, limitUsd: hard, usedUsd: 246197.1024 / 100 });
    });

    it.each([
      [{ status: 401 }, { total_usage: 0 }],
      [{ hard_limit_usd: 100000000 }, { status: 401 }],
      [{ status: 500 }, { status: 401 }],
    ])('rejects a 401 from either endpoint', async (sub, usage) => {
      expect(await fetchCase(sub, usage)).toEqual({ status: 'rejected', quotaKind });
    });

    it.each([
      [{ hard_limit_usd: 10 }, { error: { message: 'upstream_error' }, total_usage: 0 }],
      [{ error: {}, hard_limit_usd: 10 }, { total_usage: 0 }],
      [{ hard_limit_usd: 10 }, {}],
      [{ hard_limit_usd: 100000000 }, {}],
      [{ hard_limit_usd: 10 }, { total_usage: 'Infinity' }],
      [{ hard_limit_usd: 'NaN' }, { total_usage: 0 }],
      [{ hard_limit_usd: 10 }, { total_usage: null }],
      [{ status: 404 }, { total_usage: 0 }],
      [{ html: '<html></html>' }, { total_usage: 0 }],
      [{}, { total_usage: 0 }],
      [{ hard_limit_usd: 10 }, { status: 500 }],
    ])('does not make unavailable data usable', async (sub, usage) => {
      expect(await fetchCase(sub, usage)).toEqual({ status: 'unavailable', quotaKind });
    });

    it.each([401, 403].flatMap(status => ['subscription', 'usage'].map(endpoint => ({ status, endpoint }))))('$status on $endpoint supersedes a stale success', async ({ status, endpoint }) => {
      let now = observedAt;
      const opts: { sub: unknown; usage: unknown } = { sub: { hard_limit_usd: 10 }, usage: { total_usage: 990 } };
      const { fetchFn, urls } = routedFetch(opts);
      const svc = new BalanceService(fetchFn, { now: () => now, ttlMs: 1000 });
      expect(await svc.fetchBalance(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined })).toMatchObject({ status: 'finite' });
      now += 1000;
      opts[endpoint === 'subscription' ? 'sub' : 'usage'] = { status };
      expect(await svc.fetchBalanceDetailed(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined })).toEqual({ balance: { status: 'rejected', quotaKind }, cacheState: 'fresh' });
      expect(await svc.fetchBalance(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined })).toEqual({ status: 'rejected', quotaKind });
      expect(urls).toHaveLength(6);
      now += 1000;
      opts.sub = { status: 500 };
      opts.usage = { status: 500 };
      expect(await svc.fetchBalance(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined })).toMatchObject({ status: 'unavailable', quotaKind });
      expect(await svc.fetchBalance(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined })).not.toHaveProperty('lastKnown.status');
    });

    it.each([{ error: {} }, {}, { total_usage: 'Infinity' }, { status: 500 }])('retains only a last-known snapshot on refresh failure', async (badUsage) => {
      let now = observedAt;
      const opts: { sub: unknown; usage: unknown } = { sub: { hard_limit_usd: 10 }, usage: { total_usage: 990 } };
      const { fetchFn } = routedFetch(opts);
      const svc = new BalanceService(fetchFn, { now: () => now, ttlMs: 1000 });
      const previous = await svc.fetchBalance(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined });
      now += 1000;
      opts.usage = badUsage;
      const out = await svc.fetchBalanceDetailed(base, 'fixture-key', { scope: quotaKind === 'key' ? 'unode' : undefined });
      expect(out).toMatchObject({ cacheState: 'stale', balance: { status: 'unavailable', quotaKind, lastKnown: { status: 'finite', observedAt, remainingUsd: 10 - 990 / 100 } } });
      expect(out.balance).not.toHaveProperty('remainingUsd');
      expect(previous).toMatchObject({ status: 'finite', observedAt });
    });
  });

  it('returns undefined with no base url or no key', async () => {
    const { fetchFn } = routedFetch({ sub: { hard_limit_usd: 5 } });
    expect(await new BalanceService(fetchFn).fetchBalance('', 'sk-test')).toBeUndefined();
    expect(await new BalanceService(fetchFn).fetchBalance('https://gw/v1', '')).toBeUndefined();
  });

  it('tolerates a trailing slash on the base url', async () => {
    const { fetchFn, urls } = routedFetch({ sub: { hard_limit_usd: 3 }, usage: { total_usage: 0 } });
    await new BalanceService(fetchFn).fetchBalance('https://gw/v1/', 'sk-test');
    expect(urls[0]).toBe('https://gw/api/usage/balance');
  });

  it('does not return cached balance after the current metadata grant is gone', async () => {
    let allowed = true;
    const { fetchFn, urls } = routedFetch({ sub: { hard_limit_usd: 3 }, usage: { total_usage: 0 } });
    const svc = new BalanceService(fetchFn, { canReadMetadata: () => allowed });

    expect(await svc.fetchBalance('https://gw/v1', 'key', { scope: 'connection-a' })).toMatchObject({ remainingUsd: 3 });
    expect(urls).toHaveLength(3);
    allowed = false;
    expect(await svc.fetchBalance('https://gw/v1', 'key', { scope: 'connection-a' })).toBeUndefined();
    expect(urls).toHaveLength(3);
    expect(svc.cacheState('https://gw/v1', 'key', 'connection-a')).toBe('fresh');
  });

  it('shares an in-flight balance only inside one connection scope', async () => {
    let resolve!: (value: { ok: boolean; status: number; text(): Promise<string> }) => void;
    const subscription = new Promise<{ ok: boolean; status: number; text(): Promise<string> }>((done) => { resolve = done; });
    const fetchSpy = vi.fn<Parameters<BalanceFetch>, ReturnType<BalanceFetch>>(async (url) => {
      if (url.endsWith('/api/usage/balance')) return { ok: false, status: 404, text: async () => '{}' };
      if (url.endsWith('/subscription')) { return subscription; }
      return { ok: true, status: 200, text: async () => JSON.stringify({ total_usage: 0 }) };
    });
    const svc = new BalanceService(fetchSpy);

    const a1 = svc.fetchBalance('https://gw/v1', 'key', { scope: 'connection-a' });
    const a2 = svc.fetchBalance('https://gw/v1', 'key', { scope: 'connection-a' });
    const b = svc.fetchBalance('https://gw/v1', 'key', { scope: 'connection-b' });
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(6));

    resolve({ ok: true, status: 200, text: async () => JSON.stringify({ hard_limit_usd: 4 }) });
    await expect(a1).resolves.toMatchObject({ remainingUsd: 4 });
    await expect(a2).resolves.toMatchObject({ remainingUsd: 4 });
    await expect(b).resolves.toMatchObject({ remainingUsd: 4 });
    expect(fetchSpy).toHaveBeenCalledTimes(6); // each isolated connection made subscription + usage
  });

  it('isolates completed snapshots by route and credential as well as scope', async () => {
    const opts: { sub: unknown; usage: unknown } = { sub: { hard_limit_usd: 3 }, usage: { total_usage: 0 } };
    const { fetchFn, urls } = routedFetch(opts);
    const svc = new BalanceService(fetchFn);
    const scope = { scope: 'connection-a' };
    await expect(svc.fetchBalance('https://gw/v1', 'key-a', scope)).resolves.toMatchObject({ status: 'finite', remainingUsd: 3 });
    opts.usage = { status: 500 };
    await expect(svc.fetchBalance('https://gw/v1/', 'key-a', scope)).resolves.toMatchObject({ status: 'finite', remainingUsd: 3 });
    for (const [base, key] of [['https://gw/v2', 'key-a'], ['https://gw/v1', 'key-b'], ['https://other/v1', 'key-a']]) {
      await expect(svc.fetchBalance(base, key, scope)).resolves.toEqual({ status: 'unavailable', quotaKind: 'remaining' });
    }
    expect(urls).toHaveLength(12);
  });

  it.each(['https://unodetech.xyz/v1', 'https://test.unodetech.xyz/v1', 'https://www.unodetech.xyz/v2', 'https://www.unodetech.xyz.example/v1'])(
    'does not infer confirmed Unode production for %s', async base => {
      const { fetchFn } = routedFetch({ sub: { hard_limit_usd: 3 }, usage: { total_usage: 0 } });
      await expect(new BalanceService(fetchFn).fetchBalance(base, 'key')).resolves.toMatchObject({ status: 'finite', quotaKind: 'remaining' });
    },
  );

  it('retains only the last unlimited observation on transport failure', async () => {
    let now = 1000;
    let failed = false;
    const { fetchFn } = routedFetch({ sub: { hard_limit_usd: 100000000 }, usage: { total_usage: 0 } });
    const svc = new BalanceService(async (...args) => {
      if (failed) throw new Error('fixture transport failure');
      return fetchFn(...args);
    }, { now: () => now, ttlMs: 1000 });
    const previous = await svc.fetchBalance('https://gw/v1', 'key');
    now += 1000;
    failed = true;
    expect(await svc.fetchBalance('https://gw/v1', 'key')).toMatchObject({
      status: 'unavailable', quotaKind: 'remaining', lastKnown: { status: 'unlimited', observedAt: 1000 },
    });
    expect(previous).toMatchObject({ status: 'unlimited' });
  });

  it('does not cache a partial balance when the last caller cancels during usage', async () => {
    let usageStarted!: () => void;
    const started = new Promise<void>((resolve) => { usageStarted = resolve; });
    const fetchSpy = vi.fn<Parameters<BalanceFetch>, ReturnType<BalanceFetch>>(async (url, init) => {
      if (url.endsWith('/api/usage/balance')) return { ok: false, status: 404, text: async () => '{}' };
      if (url.endsWith('/subscription')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ hard_limit_usd: 4 }) };
      }
      usageStarted();
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    });
    const svc = new BalanceService(fetchSpy);
    const controller = new AbortController();

    const pending = svc.fetchBalance('https://gw/v1', 'key', {
      scope: 'connection-a',
      signal: controller.signal,
    });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    expect(svc.cacheState('https://gw/v1', 'key', 'connection-a')).toBe('unknown');
  });
});

const sampleBalance = () => ({ object: 'balance', currency: 'USD', quota_per_usd: 500000,
  account: { balance_usd: 12.5, balance_quota: 6250000 }, token: { unlimited: false, remaining_usd: 2 as number | null, remaining_quota: 1000000 as number | null, expires_at: 0 } });
describe('account and key balance', () => {
  it('uses the exact balance route, smaller quota, and never fabricates usage', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(sampleBalance())));
    const result = await new BalanceService(fetch).fetchBalance('https://fixture.invalid/proxy/v1///', 'fixture-key', { scope: 'unode' });
    expect(fetch).toHaveBeenCalledWith('https://fixture.invalid/proxy/api/usage/balance', { headers: { Authorization: 'Bearer fixture-key' }, signal: expect.anything() });
    expect(result).toMatchObject({ status: 'account', accountUsd: 12.5, keyRemainingUsd: 2, usableUsd: 2, expiresAt: 0, expired: false });
    expect(result).not.toHaveProperty('usedUsd');
  });
  it.each([false, true])('handles unlimited and rejects inconsistent null (%s)', async unlimited => {
    const sample = sampleBalance(); Object.assign(sample.token, { unlimited, remaining_usd: null, remaining_quota: null });
    const svc = new BalanceService(async () => new Response(JSON.stringify(sample)));
    const result = await svc.fetchBalance('https://fixture.invalid/v1', 'key');
    if (unlimited) expect(result).toMatchObject({ status: 'account', keyRemainingUsd: null, usableUsd: 12.5 });
    else expect(result).toMatchObject({ status: 'unavailable' });
  });
  it('computes expiry even on a cached hit', async () => {
    let now = 1000; const sample = sampleBalance(); sample.token.expires_at = 2;
    const svc = new BalanceService(async () => new Response(JSON.stringify(sample)), { now: () => now });
    expect(await svc.fetchBalance('https://fixture.invalid/v1', 'key')).toMatchObject({ expired: false });
    now = 2000;
    expect(await svc.fetchBalance('https://fixture.invalid/v1', 'key')).toMatchObject({ expired: true });
  });
  it.each([429, 500, 503])('keeps stale dollars and cooldown across keys for %s', async status => {
    let now = 1000; let failure = false;
    const fetch = vi.fn(async () => failure ? new Response('{}', { status, headers: { 'Retry-After': '5' } }) : new Response(JSON.stringify(sampleBalance())));
    const svc = new BalanceService(fetch, { now: () => now, ttlMs: 1000 });
    const base = 'https://fixture.invalid/v1';
    await svc.fetchBalance(base, 'key'); now = 2000; failure = true;
    expect(await svc.fetchBalance(base, 'key')).toMatchObject({ status: 'unavailable', temporary: true, lastKnown: { usableUsd: 2 } });
    expect(await svc.fetchBalance(base, 'key')).toMatchObject({ status: 'unavailable', temporary: true });
    expect(await svc.fetchBalance(base, 'other')).toMatchObject({ status: 'unavailable', temporary: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    now = 7000; failure = false;
    expect(await svc.fetchBalance(base, 'other')).toMatchObject({ status: 'account' });
  });
  it.each([[401, 'token_disabled'], [403, 'access_denied']] as const)('replaces old dollars on %s %s', async (status, code) => {
    let now = 1000; let reject = false;
    const fetch = vi.fn(async () => reject ? new Response(JSON.stringify({ error: { code, message: 'Invalid API key (request id: <id>)', type: 'new_api_error' } }), { status }) : new Response(JSON.stringify(sampleBalance())));
    const svc = new BalanceService(fetch, { now: () => now, ttlMs: 1000 });
    await svc.fetchBalance('https://fixture.invalid/v1', 'key'); now = 2000; reject = true;
    const result = await svc.fetchBalance('https://fixture.invalid/v1', 'key');
    expect(result).toMatchObject({ status: 'rejected', guidance: expect.any(String) });
    expect(result).not.toHaveProperty('lastKnown'); expect(fetch).toHaveBeenCalledTimes(2);
  });
});

it('respects an HTTP-date deadline across different credentials and not across origins', async () => {
  let now = Date.parse('2026-12-10T00:00:00Z');
  const until = now + 10000;
  const fetch = vi.fn(async (url: string) => url.includes('one.invalid') && now < until
    ? new Response('{}', { status: 429, headers: { 'Retry-After': new Date(until).toUTCString() } })
    : new Response(JSON.stringify(sampleBalance())));
  const svc = new BalanceService(fetch, { now: () => now });
  await svc.fetchBalance('https://one.invalid/v1', 'key');
  expect(await svc.fetchBalance('https://one.invalid/proxy/v1', 'other')).toMatchObject({ status: 'unavailable', temporary: true });
  expect(await svc.fetchBalance('https://two.invalid/v1', 'key')).toMatchObject({ status: 'account' });
  expect(fetch).toHaveBeenCalledTimes(2);
  now = until;
  expect(await svc.fetchBalance('https://one.invalid/v1', 'key')).toMatchObject({ status: 'account' });
});

it.each(['999999999999', '9'.repeat(320), 'Thu, 01 Jan 2099 00:00:00 GMT'])(
  'caps a long Retry-After at one hour (%s)', async header => {
    const start = Date.parse('2026-12-10T00:00:00Z');
    let now = start;
    const fetch = vi.fn(async () => Response.json(sampleBalance()))
      .mockResolvedValueOnce(new Response('{}', { status: 503, headers: { 'Retry-After': header } }));
    const svc = new BalanceService(fetch, { now: () => now });
    const base = 'https://one.invalid/v1';
    expect(await svc.fetchBalance(base, 'key')).toMatchObject({ status: 'unavailable', temporary: true });
    now = start + 3_599_999;
    expect(await svc.fetchBalance(base, 'other')).toMatchObject({ status: 'unavailable', temporary: true });
    expect(fetch).toHaveBeenCalledOnce();
    now++;
    expect(await svc.fetchBalance(base, 'other')).toMatchObject({ status: 'account' });
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

it.each(['bad header', 'Wed, 09 Dec 2026 00:00:00 GMT'])('keeps the bounded TTL fallback for %s', async header => {
  let now = Date.parse('2026-12-10T00:00:00Z');
  const fetch = vi.fn(async () => Response.json(sampleBalance()))
    .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': header } }));
  const svc = new BalanceService(fetch, { now: () => now, ttlMs: 1000 });
  const base = 'https://one.invalid/v1';
  await svc.fetchBalance(base, 'key');
  now += 999;
  expect(await svc.fetchBalance(base, 'key')).toMatchObject({ status: 'unavailable', temporary: true });
  expect(fetch).toHaveBeenCalledOnce();
  now++;
  expect(await svc.fetchBalance(base, 'key')).toMatchObject({ status: 'account' });
});

it.each([[0, 0], [1, 1], [-1, 0]])('clamps usable balance from account %s to %s', async (account, usable) => {
  const sample = sampleBalance(); sample.account = { balance_usd: account, balance_quota: account * sample.quota_per_usd };
  const svc = new BalanceService(async () => new Response(JSON.stringify(sample)));
  expect(await svc.fetchBalance('https://fixture.invalid/v1', 'key')).toMatchObject({ accountUsd: account, usableUsd: usable });
});
it.each([404, 405])('falls back only on route absence %s', async status => {
  const fetch = vi.fn(async (url: string) => url.endsWith('/api/usage/balance') ? Response.json({}, { status })
    : Response.json(url.endsWith('/usage') ? { total_usage: 100 } : { hard_limit_usd: 10 }));
  const svc = new BalanceService(fetch);
  expect(await svc.fetchBalance('https://fixture.invalid/proxy/v1', 'key')).toMatchObject({ status: 'finite', remainingUsd: 9 });
  expect(fetch).toHaveBeenCalledTimes(3);
});
it.each([404, 405, 200])('does not fall back on a structured error at %s', async status => {
  const fetch = vi.fn(async () => Response.json({ error: { code: 'model_not_found', message: 'No channel is available for this model (request id: <id>)', type: 'new_api_error' } }, { status }));
  expect(await new BalanceService(fetch).fetchBalance('https://fixture.invalid/v1', 'key')).toMatchObject({ status: 'unavailable' });
  expect(fetch).toHaveBeenCalledOnce();
});
