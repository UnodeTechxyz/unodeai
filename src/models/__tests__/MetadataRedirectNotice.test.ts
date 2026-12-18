import { describe, expect, it, vi } from 'vitest';
import { BalanceService } from '../BalanceService';
import { LivePriceService } from '../LivePriceService';
import { ModelCatalog } from '../ModelCatalog';
import { MetadataRedirectSlots, type MetadataRedirectReporter } from '../MetadataRedirectNotice';
import { testApiKeyConnection } from '../../connections/ConnectionTest';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';

const base = 'https://configured.example.test/v1';
const key = 'fixture-key';
const registry = new EffectiveConnectionRegistry();
type Reply = { redirected?: boolean; url?: string; status?: number; throws?: boolean };

function clients(reply: Reply, report: MetadataRedirectReporter) {
  const fetchFn = vi.fn(async (url: string) => {
    if (reply.throws) throw new Error('fixture unavailable');
    const status = reply.status ?? 200;
    const body = url.endsWith('/subscription') ? { hard_limit_usd: 10 }
      : url.endsWith('/usage') ? { total_usage: 100 }
      : url.endsWith('/pricing') ? { data: [{ model_name: 'm', model_ratio: 1, completion_ratio: 2 }] }
      : { data: [{ id: 'm' }] };
    return { ...reply, ok: status === 200, status, text: async () => JSON.stringify(body) };
  });
  return {
    catalog: () => new ModelCatalog(() => [], fetchFn, { onRedirect: report }).list('unode', base, key),
    connection: () => testApiKeyConnection('unode', {
      resolver: registry, getSecret: async () => key, ensureConsent: async () => {}, metadataFetch: fetchFn, onRedirect: report,
    }),
    balance: () => new BalanceService(fetchFn, { onRedirect: report }).fetchBalance(base, key, { scope: 'unode' }),
    price: () => new LivePriceService(fetchFn, { onRedirect: report }).fetchGatewayPrices(base, key, undefined, { scope: 'unode' }),
  };
}

describe('confirmed metadata redirect notices', () => {
  it.each(['catalog', 'connection', 'balance', 'price'] as const)('%s preserves ordinary metadata without a notice', async (client) => {
    const report = vi.fn();
    const result = await clients({ redirected: false, url: base }, report)[client]();
    expect(result).toBeDefined();
    expect(report).not.toHaveBeenCalled();
  });

  it.each(['catalog', 'connection', 'balance', 'price'] as const)('%s reports host-only same and different answering hosts', async (client) => {
    const configuredHost = client === 'connection' ? 'www.unodetech.xyz' : 'configured.example.test';
    for (const host of [configuredHost, 'answer.example.test:8443']) {
      const report = vi.fn();
      await clients({ redirected: true, url: `https://fixture-user:fixture-password@${host}/private?fixture-query#fragment` }, report)[client]();
      expect(report).toHaveBeenCalledWith('unode', { configuredHost, answeringHost: host });
      expect(JSON.stringify(report.mock.calls)).not.toMatch(/fixture-|private|fragment/);
    }
  });

  it.each(['catalog', 'connection', 'balance', 'price'] as const)('%s observes an HTTP error but never invents a host on failure', async (client) => {
    const report = vi.fn();
    const result = await Promise.allSettled([clients({ status: 503, redirected: true, url: 'https://answer.example.test/failure' }, report)[client]()]);
    expect(report).toHaveBeenCalled();
    if (client === 'balance') expect(result[0]).toMatchObject({ status: 'fulfilled', value: { status: 'unavailable' } });
    if (client === 'catalog') expect(result[0]).toMatchObject({ status: 'fulfilled', value: [] });
    if (client === 'connection' || client === 'price') expect(result[0].status).toBe('rejected');
    report.mockClear();
    await Promise.allSettled([clients({ throws: true }, report)[client]()]);
    await Promise.allSettled([clients({ redirected: true }, report)[client]()]);
    expect(report).not.toHaveBeenCalled();
  });

  it('coalesces simultaneous completions across clients and replaces the slot when the host changes', async () => {
    const slots = new MetadataRedirectSlots();
    const changes: string[] = [];
    const report: MetadataRedirectReporter = (id, notice) => {
      if (slots.update(id, notice)) changes.push(slots.get(id)!);
    };
    const first = clients({ redirected: true, url: 'https://answer.example.test/one' }, report);
    await Promise.all([first.catalog(), first.balance(), first.price()]);
    expect(changes).toHaveLength(1);
    await clients({ redirected: true, url: 'https://answer.example.test/two' }, report).price();
    expect(changes).toHaveLength(1);
    await clients({ redirected: true, url: 'https://another.example.test/three' }, report).price();
    expect(changes).toHaveLength(2);
    expect(slots.get('unode')).toContain('another.example.test');
    expect(slots.get('unode')).not.toContain('answer.example.test');
    slots.retain(new Set(['unode']));
    expect(slots.get('unode')).toContain('another.example.test');
    slots.retain(new Set());
    expect(slots.get('unode')).toBeUndefined();
  });
});
