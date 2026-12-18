import { gatewayErrorGuidance, gatewayCodeGuidance, errorCode } from '../backend/gatewayErrorGuidance';
/**
 * Remaining quota from the OpenAI-compatible billing endpoints. Both GETs use the same API key.
 * hard_limit_usd is the total in USD; total_usage is spend in cents. The documented Unode
 * production configuration supplies key-level quota, not account funds. Other gateways'
 * compatible billing semantics are not individually verified.
 */
import { reportMetadataRedirect, type MetadataRedirectReporter, type MetadataRedirectResponse } from './MetadataRedirectNotice';
import {
  boundedMetadataTtl,
  credentialFingerprint,
  metadataAbortError,
  ScopedMetadataCache,
  type MetadataCacheState,
} from './ScopedMetadataCache';

export type BalanceFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; text(): Promise<string>; headers?: { get(name: string): string | null } } & MetadataRedirectResponse>;

/** Large placeholder limits represent uncapped quota, including Unode's 100,000,000. */
export const UNLIMITED_SENTINEL_USD = 1_000_000;
export type QuotaKind = 'key' | 'remaining';

type UsableBalance =
  | { status: 'account'; accountUsd: number; keyRemainingUsd: number | null; usableUsd: number; expiresAt: number; expired: boolean; observedAt: number }
  | { status: 'finite'; remainingUsd: number; usedUsd: number; limitUsd: number; observedAt: number }
  | { status: 'unlimited'; usedUsd: number; limitUsd: number; observedAt: number };
type CachedBalance = UsableBalance | { status: 'rejected'; guidance?: string };
export type BalanceInfo = { quotaKind: QuotaKind } & (
  | CachedBalance
  | { status: 'unavailable'; temporary?: boolean; modern?: boolean; lastKnown?: UsableBalance }
);

/** Coerce a number-or-numeric-string to a finite number; otherwise undefined. */
function toNum(v: unknown): number | undefined {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : undefined;
  }
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function accountBalance(body: unknown, now: number): UsableBalance {
  const invalid = () => new Error('Balance endpoint returned an unusable body.');
  if (!body || typeof body !== 'object') throw invalid();
  const value = body as Record<string, unknown>;
  const account = value.account as Record<string, unknown> | undefined;
  const token = value.token as Record<string, unknown> | undefined;
  const ratio = value.quota_per_usd;
  const validPair = (usd: unknown, quota: unknown): usd is number => typeof usd === 'number' && Number.isFinite(usd)
    && typeof quota === 'number' && Number.isSafeInteger(quota) && typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0
    && Math.abs(usd - quota / ratio) <= Math.max(1e-10, Math.abs(usd) * 1e-12);
  if (value.object !== 'balance' || value.currency !== 'USD' || 'error' in value || !account || !token
    || !validPair(account.balance_usd, account.balance_quota) || typeof token.unlimited !== 'boolean'
    || typeof token.expires_at !== 'number' || !Number.isSafeInteger(token.expires_at) || token.expires_at < 0
    || token.expires_at > 8.64e12) throw invalid();
  const remaining = token.remaining_usd;
  if (token.unlimited ? remaining !== null || token.remaining_quota !== null : !validPair(remaining, token.remaining_quota)) throw invalid();
  const keyRemainingUsd = token.unlimited ? null : remaining as number;
  const expiresAt = token.expires_at * 1000;
  return { status: 'account', accountUsd: account.balance_usd, keyRemainingUsd,
    usableUsd: Math.max(0, keyRemainingUsd === null ? account.balance_usd : Math.min(account.balance_usd, keyRemainingUsd)),
    expiresAt, expired: expiresAt !== 0 && expiresAt <= now, observedAt: now };
}

export class BalanceService {
  private readonly newRouteFailures = new Map<string, 'unavailable' | 'temporary'>();
  private readonly cooldown = new Map<string, number>();
  private readonly cache: ScopedMetadataCache<CachedBalance>;

  constructor(
    private fetchFn: BalanceFetch,
    private opts: {
      ttlMs?: number;
      onRedirect?: MetadataRedirectReporter;
      now?: () => number;
      /** Re-checked before every lookup, including a completed cache hit. */
      canReadMetadata?: (url: string) => boolean;
    } = {},
  ) {
    this.cache = new ScopedMetadataCache(boundedMetadataTtl(opts.ttlMs), opts.now);
  }

  /** No result when metadata is not authorized or no credential/route is supplied. */
  async fetchBalance(
    baseOrV1Url: string,
    apiKey?: string,
    request: { scope?: string; signal?: AbortSignal } = {},
  ): Promise<BalanceInfo | undefined> {
    return (await this.fetchBalanceDetailed(baseOrV1Url, apiKey, request)).balance;
  }

  /** A failed refresh is unavailable, optionally carrying the last usable observation. */
  async fetchBalanceDetailed(
    baseOrV1Url: string,
    apiKey?: string,
    request: { scope?: string; signal?: AbortSignal } = {},
  ): Promise<{ balance: BalanceInfo | undefined; cacheState: MetadataCacheState }> {
    const base = stripTrailingSlash((baseOrV1Url || '').trim());
    if (!base || !apiKey || (this.opts.canReadMetadata && !this.opts.canReadMetadata(base))) {
      return { balance: undefined, cacheState: 'unknown' };
    }
    const quotaKind: QuotaKind = request.scope === 'unode' ? 'key' : 'remaining';
    let key: string | undefined;
    try {
      key = this.cacheKey(base, apiKey, request.scope);
      const result = await this.cache.get(key, (signal) => this.loadBalance(base, apiKey, signal, request.scope ?? new URL(base).host, key!), request.signal);
      const temporary = this.newRouteFailures.get(key) === 'temporary';
      const modern = this.newRouteFailures.has(key);
      const balance: BalanceInfo = result.state === 'stale'
        ? { quotaKind, status: 'unavailable', ...(temporary ? { temporary: true } : modern ? { modern: true } : {}), lastKnown: result.value.status === 'rejected' ? undefined : result.value }
        : { quotaKind, ...result.value, ...(result.value.status === 'account' ? { expired: result.value.expiresAt !== 0 && result.value.expiresAt <= (this.opts.now ?? Date.now)() } : {}) };
      return { balance, cacheState: result.state };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      return { balance: { quotaKind, status: 'unavailable', ...(key && this.newRouteFailures.get(key) === 'temporary' ? { temporary: true } : !key || this.newRouteFailures.has(key) ? { modern: true } : {}) }, cacheState: 'unknown' };
    }
  }

  cacheState(baseOrV1Url: string, apiKey?: string, scope?: string): MetadataCacheState {
    const base = stripTrailingSlash((baseOrV1Url || '').trim());
    if (!base || !apiKey) { return 'unknown'; }
    return this.cache.state(this.cacheKey(base, apiKey, scope));
  }

  private isCooling(base: string): boolean {
    try { return (this.cooldown.get(new URL(base).origin) ?? 0) > (this.opts.now ?? Date.now)(); }
    catch { return false; }
  }

  private async loadBalance(base: string, apiKey: string, signal: AbortSignal, connectionId: string, cacheKey: string): Promise<CachedBalance> {
    this.newRouteFailures.set(cacheKey, 'unavailable');
    if (this.isCooling(base)) {
      this.newRouteFailures.set(cacheKey, 'temporary');
      throw new Error('Balance temporarily unavailable.');
    }
    const url = new URL(base);
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + '/api/usage/balance';
    if (signal.aborted) throw metadataAbortError();
    const res = await this.fetchFn(url.href, { headers: { Authorization: 'Bearer ' + apiKey }, signal });
    reportMetadataRedirect(url.href, res, connectionId, this.opts.onRedirect);
    if (signal.aborted) throw metadataAbortError();
    if (res.status === 429 || res.status >= 500 && res.status <= 599) {
      const now = (this.opts.now ?? Date.now)();
      const retry = res.headers?.get('Retry-After')?.trim();
      const requestedDeadline = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1000 : retry ? Date.parse(retry) : NaN;
      const deadline = Math.min(requestedDeadline, now + 60 * 60 * 1000);
      const next = Number.isFinite(deadline) && deadline >= now ? deadline : now + boundedMetadataTtl(this.opts.ttlMs);
      this.cooldown.set(url.origin, Math.max(this.cooldown.get(url.origin) ?? 0, next));
      this.newRouteFailures.set(cacheKey, 'temporary');
      throw new Error('Balance temporarily unavailable.');
    }
    const detail = await res.text().catch(error => {
      if (signal.aborted) throw metadataAbortError();
      if (res.status === 401 || res.status === 403) return '';
      throw error;
    });
    if (signal.aborted) throw metadataAbortError();
    if (res.status === 401 || res.status === 403) {
      const guidance = gatewayErrorGuidance(res.status, detail) ?? (res.status === 401
        ? 'The gateway rejected the key. Check it in Settings > Providers.' : 'The gateway denied access. Contact your gateway administrator.');
      this.newRouteFailures.delete(cacheKey);
      return { status: 'rejected', guidance };
    }
    if ((res.status === 404 || res.status === 405) && !gatewayCodeGuidance(errorCode(detail))) {
      this.newRouteFailures.delete(cacheKey);
      return this.loadLegacy(base, apiKey, signal, connectionId);
    }
    if (!res.ok || res.status !== 200) throw new Error('Balance unavailable.');
    const result = accountBalance(JSON.parse(detail), (this.opts.now ?? Date.now)());
    this.newRouteFailures.delete(cacheKey);
    return result;
  }

  private async loadLegacy(base: string, apiKey: string, signal: AbortSignal, connectionId: string): Promise<CachedBalance> {
    const headers = { Authorization: `Bearer ${apiKey}` };
    // Both replies are required, even for unlimited quota. A 401 from either wins over
    // an unusable sibling response and replaces the prior cache entry.
    const [subscription, usage] = await Promise.allSettled([
      this.getJson(`${base}/dashboard/billing/subscription`, headers, signal, connectionId),
      this.getJson(`${base}/dashboard/billing/usage`, headers, signal, connectionId),
    ]);
    if (signal.aborted) { throw metadataAbortError(); }
    for (const reply of [subscription, usage]) {
      if (reply.status === 'rejected' && reply.reason instanceof Error && reply.reason.name === 'AbortError') {
        throw reply.reason;
      }
    }
    if ([subscription, usage].some(reply => reply.status === 'fulfilled' && reply.value.status === 'rejected')) {
      return { status: 'rejected' };
    }
    if (subscription.status !== 'fulfilled' || usage.status !== 'fulfilled'
      || subscription.value.status !== 'ok' || usage.value.status !== 'ok') {
      throw new Error('Billing endpoint unavailable.');
    }
    const hard = toNum(subscription.value.body.hard_limit_usd);
    const usedCents = toNum(usage.value.body.total_usage);
    if (hard === undefined || usedCents === undefined) {
      throw new Error('Billing endpoint returned no usable quota fields.');
    }
    const usedUsd = usedCents / 100;
    const observedAt = (this.opts.now ?? Date.now)();
    if (hard >= UNLIMITED_SENTINEL_USD) {
      return { status: 'unlimited', limitUsd: hard, usedUsd, observedAt };
    }
    const remainingUsd = Math.max(0, hard - usedUsd);
    if (!Number.isFinite(remainingUsd)) { throw new Error('Billing quota is not finite.'); }
    return { status: 'finite', remainingUsd, limitUsd: hard, usedUsd, observedAt };
  }

  private cacheKey(base: string, apiKey: string, scope: string | undefined): string {
    const route = new URL(base);
    return [scope ?? `${route.origin}${route.pathname}`, `${route.origin}${route.pathname}`, credentialFingerprint(apiKey)].join('|');
  }

  private async getJson(url: string, headers: Record<string, string>, signal: AbortSignal, connectionId: string):
    Promise<{ status: 'rejected' } | { status: 'ok'; body: Record<string, unknown> }> {
    const res = await this.fetchFn(url, { headers, signal });
    reportMetadataRedirect(url, res, connectionId, this.opts.onRedirect);
    if (res.status === 401 || res.status === 403) { return { status: 'rejected' }; }
    if (!res.ok || res.status !== 200) { throw new Error('Billing endpoint unavailable.'); }
    const body = JSON.parse(await res.text());
    if (!body || typeof body !== 'object' || Array.isArray(body) || 'error' in body) {
      throw new Error('Billing endpoint returned an unusable body.');
    }
    return { status: 'ok', body };
  }
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}
