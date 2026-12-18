import { expect, it } from 'vitest';
import { parseBillingExpression } from '../BillingExpression';
import { convertRows, resolveGroupRatio, resolveVendorDiscounts } from '../LivePriceService';
import { catalogFromNewApiPricing, lookupCatalogModel, ratesFromNewApiPricing, validatePriceCatalog } from '../spend/PriceCatalog';
import { gatewayCandidates, gatewaySnapshotFromPricing, pinPrice, priceUsage } from '../spend/PriceResolver';
import { costNano } from '../spend/Money';
import { ModelPricing } from '../ModelPricing';
import roam from './fixtures/roam-a9.json';
import unode from './fixtures/unode-a9.json';

const mode = 'tiered_expr';
const row = (billing_expr: string) => ({ model_name: 'test', billing_mode: mode, billing_expr, model_ratio: 37.5, completion_ratio: 6 });
const coefficients = (source: string) => {
  const value = parseBillingExpression(source);
  return value?.kind === 'token' ? value.tiers : undefined;
};

it('parses standard, audio and cache-write coefficients exactly', () => {
  expect(coefficients('tier("standard", p * 1.32 + cr * 0.044 + c * 3.96)')).toEqual([{ minLen: 0, coefficients: { p: '1.32', cr: '0.044', c: '3.96' } }]);
  expect(coefficients('tier("standard", p * 0.75 + cr * 0.075 + ai * 0.75 + c * 3.75)')?.[0].coefficients.ai).toBe('0.75');
  expect(coefficients('tier("standard", p * 10 + cr * 1 + cc * 12.5 + cc1h * 20 + c * 50)')?.[0].coefficients).toMatchObject({ cc: '12.5', cc1h: '20' });
  expect(coefficients('tier("standard", (p * 0.1 + p * 0.2) * 2 + c * 3)')?.[0].coefficients.p).toBe('0.6');
});
it('selects the base and higher tiers at exact length boundaries', () => {
  const astra = roam.data.find(r => r.model_name === 'gpt-6-astra')!;
  expect(coefficients(astra.billing_expr)).toEqual([
    { minLen: 0, coefficients: { p: '10', cr: '1', cc: '12.5', cc12h: '25', c: '50' } },
    { minLen: 272001, coefficients: { p: '20', cr: '2', cc: '25', cc12h: '50', c: '75' } },
  ]);
});
it('evaluates fixed image size conditions and image counts', () => {
  const image = parseBillingExpression(roam.data[0].billing_expr);
  expect(image?.kind).toBe('image');
  if (image?.kind !== 'image') throw Error('image');
  expect(image.cost({ size: '4096x4096' }, 2)).toBe(0.4);
  expect(image.cost({ size: '2K' }, 3)).toBeCloseTo(0.3);
  expect(image.cost({}, 2)).toBe(0.1);
});
it('rejects unknown and malformed constructs in every branch', () => {
  for (const expr of ['tier("x", p * 1 + c * 2 + mystery * 3)', 'len <= 10 ? tier("x", p + c) : tier("y", p + x)', 'tier("x", p * c)', 'tier("x", p + c', 'tier("x", p + c) garbage', 'tier("x", p + c + 1)', 'tier("x", p + c + evil())', '', ' '.repeat(4097), 'tier("x", ' + '('.repeat(40) + 'p+c' + ')'.repeat(40) + ')']) {
    expect(parseBillingExpression(expr), expr.slice(0, 100)).toBeUndefined();
  }
});
it('never falls back to ratio for unsupported tiered rows in either consumer', () => {
  const bad = row('tier("x", p + c + unknown)');
  expect(convertRows([bad])).toEqual({});
  expect(ratesFromNewApiPricing([bad])).toEqual([]);
});
it('both consumers use list USD coefficients for every captured token model', () => {
  const live = convertRows(roam.data, resolveGroupRatio(roam), resolveVendorDiscounts(roam));
  const catalog = ratesFromNewApiPricing(roam);
  expect(Object.keys(live)).toHaveLength(21);
  expect(catalog).toHaveLength(21);
  for (const r of catalog) {
    expect(live[r.modelId].input).toBeCloseTo(Number(r.inputNanoUsdPerMillion) / 1e9);
    expect(live[r.modelId].output).toBeCloseTo(Number(r.outputNanoUsdPerMillion) / 1e9);
    if (r.cachedInputNanoUsdPerMillion !== undefined) expect(live[r.modelId].cachedInput).toBeCloseTo(Number(r.cachedInputNanoUsdPerMillion) / 1e9);
  }
  for (const [id, input, output] of [['claude-haiku-5-5', 0.1, 0.5], ['claude-opus-5-5', 4, 20], ['gpt-6-astra', 10, 50], ['deepseek-v4.1-flash', 0.15, 0.6], ['gpt-5.6-sol', 4, 20]] as const) {
    expect(live[id]).toMatchObject({ input, output });
    expect(catalog.find(r => r.modelId === id)).toMatchObject({ inputNanoUsdPerMillion: String(input * 1e9), outputNanoUsdPerMillion: String(output * 1e9) });
  }
});
it('excludes fixed image rows even when quota_type is zero', () => {
  const image = roam.data[0];
  expect(convertRows([image])).toEqual({});
  expect(ratesFromNewApiPricing([image])).toEqual([]);
});
it('applies group and vendor discounts to base and higher rates', () => {
  const body = { ...roam, group_ratio: { default: 0.5 }, vendors: [{ id: 2, discount: 20 }] };
  const live = convertRows(body.data, resolveGroupRatio(body), resolveVendorDiscounts(body));
  expect(live['gpt-6-astra']).toMatchObject({ input: 4, output: 20, cachedInput: 0.4 });
  const rows = ratesFromNewApiPricing(body);
  const discounted = { ...row('tier("x", p * 10 + c * 50)'), vendor_id: 2, effective_discount: 40 };
  expect(convertRows([discounted], 0.5, { 2: 0.8 }).test).toEqual({ input: 3, output: 15 });
  expect(ratesFromNewApiPricing({ ...body, data: [discounted] })[0]).toMatchObject({ inputNanoUsdPerMillion: '3000000000', outputNanoUsdPerMillion: '15000000000' });
  expect(rows.find(r => r.modelId === 'gpt-6-astra')).toMatchObject({ inputNanoUsdPerMillion: '4000000000', higherTiers: [{ minLen: 272001, inputNanoUsdPerMillion: '8000000000' }] });
});
it('keeps classic Unode rows unchanged', () => {
  const classic = { ...unode, data: unode.data.map(r => ({ ...r, billing_expr: 'nonsense' })) };
  expect(convertRows(classic.data, resolveGroupRatio(unode), resolveVendorDiscounts(unode))).toEqual(convertRows(unode.data, resolveGroupRatio(unode), resolveVendorDiscounts(unode)));
  expect(ratesFromNewApiPricing(classic)).toEqual(ratesFromNewApiPricing(unode));
  expect(ratesFromNewApiPricing(unode).find(r => r.modelId === 'deepseek-v4.1-flash')).toMatchObject({ inputNanoUsdPerMillion: '150000000', outputNanoUsdPerMillion: '600000000', cachedInputNanoUsdPerMillion: '4995000' });
  expect(convertRows(unode.data, resolveGroupRatio(unode), resolveVendorDiscounts(unode))['deepseek-v4.1-flash']).toMatchObject({ input: 0.15, output: 0.6 });
});
it('preserves tiers through catalog validation, group scaling, and spend pricing', () => {
  const meta = { provider: 'roam' as const, capturedAt: '2026-12-06T07:30:19Z', sourceUrl: 'https://example.com/api/pricing' };
  const catalog = catalogFromNewApiPricing(roam, meta);
  expect(validatePriceCatalog(catalog).ok).toBe(true);
  const rates = lookupCatalogModel(catalog, 'gpt-6-astra')!.rates;
  expect(costNano({ input: 1_000_000, output: 1_000_000 }, rates)).toBe(60_000_000_000n);
  expect(costNano({ input: 1_000_000, output: 1_000_000, len: 272000 }, rates)).toBe(60_000_000_000n);
  expect(costNano({ input: 1_000_000, output: 1_000_000, len: 272001 }, rates)).toBe(95_000_000_000n);
  const snapshot = gatewaySnapshotFromPricing(roam, { sourceId: 's', connectionId: 'roam', capturedAt: meta.capturedAt, authenticated: true });
  const candidate = gatewayCandidates(snapshot, 'gpt-6-astra', { coefficient: 0.5 }).find(c => c.basis === 'account-coefficient')!;
  const priced = priceUsage({ route: 'gateway', display: candidate, reminder: candidate }, { input: 1_000_000, output: 1_000_000, len: 272001, basis: 'reported' });
  expect(priced.reminderValue.nanoUsd).toBe('47500000000');
});

it('explicitly unknown tiered prices suppress stale or borrowed rates until corrected', () => {
  const bad = row('tier("x", p + c + unknown)');
  const good = row('tier("x", p + c * 2)');
  const meta = { sourceId: 's', connectionId: 'roam', capturedAt: '2026-12-06T07:30:19Z', authenticated: true };
  const snapshot = gatewaySnapshotFromPricing([bad], meta);
  expect(snapshot.unpricedTieredModels).toEqual(['test']);
  const table = new ModelPricing({ test: { input: 77, output: 88 } });
  table.merge({ test: { input: 75, output: 450 } }, 'roam');
  table.merge(convertRows([bad]), 'roam', snapshot.unpricedTieredModels);
  expect(table.priceInfoFor('test', 'roam')).toEqual({ price: { input: 77, output: 88 }, source: 'list', sourceLabel: 'your price' });
  table.merge(convertRows([good]), 'roam');
  expect(table.priceFor('test', 'roam')).toEqual({ input: 1, output: 2 });
  const catalog = catalogFromNewApiPricing([good], { provider: 'roam', capturedAt: meta.capturedAt, sourceUrl: 'https://example.com/api/pricing' });
  const pin = pinPrice({ route: 'gateway', modelId: 'test', routeCandidates: gatewayCandidates(snapshot, 'test', {}), referenceMode: 'roam', catalogs: { roam: catalog }, now: Date.parse(meta.capturedAt) });
  expect(priceUsage(pin, { input: 1, output: 1, basis: 'reported' })).toEqual({ displayCost: { basis: 'unavailable' }, reminderValue: { basis: 'reported-tokens', tokens: 2 } });
});
