/*---------------------------------------------------------------------------------------------
 *  UnodeAi - dated reference price catalogs (v0.9.89, design §5.1, §13.5)
 *
 *  A reference catalog is an anonymous, dated capture of one provider's public price list. It is looked up by
 *  exact model id or an explicit alias only: a prior model version is never borrowed by substring, and a
 *  catalog never borrows a row from the other provider.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import { canonicalJson } from './SpendTypes';
import { exactDecimal, NanoRates, parseNanoUsd } from './Money';
import { parseBillingExpression, Coefficients } from '../BillingExpression';

export type ReferenceProvider = 'unode' | 'roam';

export interface CatalogTokenRates {
  inputNanoUsdPerMillion: string;
  outputNanoUsdPerMillion: string;
  cachedInputNanoUsdPerMillion?: string;
}

export interface PriceCatalogModelV1 extends CatalogTokenRates {
  modelId: string;
  higherTiers?: Array<CatalogTokenRates & { minLen: number }>;
  webSearch?: {
    nanoUsdPerThousand: string;
    observedAt: string;
    source: string;
    observedDiscountPercent?: number;
  };
}

export interface PriceCatalogV1 {
  schemaVersion: 1;
  catalogId: string;
  provider: ReferenceProvider;
  capturedAt: string;
  publisherEffectiveAt?: string;
  sourceUrl: string;
  contentDigest: string;
  /** explicit alias -> exact model id */
  aliases: Record<string, string>;
  models: PriceCatalogModelV1[];
  liveAudioTranscription?: { modelId: 'gpt-live-transcribe'; nanoUsdPerSecond: string; observedAt: string; source: string };
  audioTranscription?: { modelId: string; nanoUsdPerSecond: string; observedAt: string; source: string };
}

/** A reference figure turns stale 30 days after capture. */
export const REFERENCE_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const UNODE_PUBLIC_PRICE_URL = 'https://www.unodetech.xyz/api/pricing';
export const LONG_CONTEXT_CACHE_NOTE = '* For very long input, we estimate the price of cached text using Unode’s usual cache discount. Unode doesn’t publish this price.';
const MAX_MODELS = 2_000;
const MODEL_ID = /^[A-Za-z0-9._:@/+-]{1,200}$/;
const CATALOG_ID = /^[A-Za-z0-9._-]{1,120}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function catalogDigest(catalog: Omit<PriceCatalogV1, 'contentDigest'> | PriceCatalogV1): string {
  const { contentDigest: _ignored, ...payload } = catalog as PriceCatalogV1;
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

/**
 * v0.9.94: the declared aliases these rows cannot honour. An alias names one real row, and no other name in the
 * catalog may read the same: not a row's id, not another alias. Names are compared the way the lookup compares
 * them, ignoring case, because an alias that differs from an id or from another alias only by case would be
 * answered with whichever of the two the lookup met first.
 */
function unusableAliases(aliases: Record<string, unknown>, ids: ReadonlySet<string>): string[] {
  const idNames = new Set([...ids].map((id) => id.toLowerCase()));
  const spellings = new Map<string, number>();
  for (const alias of Object.keys(aliases)) {
    spellings.set(alias.toLowerCase(), (spellings.get(alias.toLowerCase()) ?? 0) + 1);
  }
  return Object.entries(aliases)
    .filter(([alias, target]) => !MODEL_ID.test(alias) || typeof target !== 'string' || !ids.has(target)
      || idNames.has(alias.toLowerCase()) || spellings.get(alias.toLowerCase()) !== 1)
    .map(([alias]) => alias);
}

/**
 * Validate a catalog completely: closed keys, unique ids, canonical non-negative integers, acyclic aliases that
 * resolve once, an HTTPS source, and a digest over the canonical payload. Anything else is refused whole.
 */
export function validatePriceCatalog(value: unknown): { ok: true; catalog: PriceCatalogV1 } | { ok: false; reason: string } {
  if (!isObject(value)) return { ok: false, reason: 'not an object' };
  const allowed = ['schemaVersion', 'catalogId', 'provider', 'capturedAt', 'publisherEffectiveAt', 'sourceUrl', 'contentDigest', 'aliases', 'models', 'audioTranscription', 'liveAudioTranscription'];
  if (!Object.keys(value).every((key) => allowed.includes(key))) return { ok: false, reason: 'unknown key' };
  if (value.schemaVersion !== 1) return { ok: false, reason: 'unsupported schema version' };
  if (typeof value.catalogId !== 'string' || !CATALOG_ID.test(value.catalogId)) return { ok: false, reason: 'catalog id' };
  if (value.provider !== 'unode' && value.provider !== 'roam') return { ok: false, reason: 'provider' };
  if (typeof value.capturedAt !== 'string' || Number.isNaN(Date.parse(value.capturedAt))) return { ok: false, reason: 'capture date' };
  if (value.publisherEffectiveAt !== undefined
    && (typeof value.publisherEffectiveAt !== 'string' || Number.isNaN(Date.parse(value.publisherEffectiveAt)))) {
    return { ok: false, reason: 'publisher date' };
  }
  if (typeof value.sourceUrl !== 'string' || !/^https:\/\/[^\s]+$/.test(value.sourceUrl)) return { ok: false, reason: 'source url' };
  if (typeof value.contentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.contentDigest)) return { ok: false, reason: 'digest' };
  if (!Array.isArray(value.models) || value.models.length > MAX_MODELS) return { ok: false, reason: 'models' };
  if (value.audioTranscription !== undefined) {
    const audio = value.audioTranscription;
    if (!isObject(audio) || !Object.keys(audio).every(key => ['modelId', 'nanoUsdPerSecond', 'observedAt', 'source'].includes(key))
      || typeof audio.modelId !== 'string' || !MODEL_ID.test(audio.modelId)
      || parseNanoUsd(audio.nanoUsdPerSecond) === undefined
      || !isCalendarDate(audio.observedAt)
      || typeof audio.source !== 'string' || !audio.source.trim()) return { ok: false, reason: 'audio transcription rate' };
  }
  if (value.liveAudioTranscription !== undefined) {
    const audio = value.liveAudioTranscription;
    if (value.provider !== 'unode' || value.sourceUrl !== UNODE_PUBLIC_PRICE_URL
      || !isObject(audio) || !Object.keys(audio).every(key => ['modelId', 'nanoUsdPerSecond', 'observedAt', 'source'].includes(key))
      || audio.modelId !== 'gpt-live-transcribe' || parseNanoUsd(audio.nanoUsdPerSecond) === undefined
      || BigInt(audio.nanoUsdPerSecond as string) > 1_000_000_000_000_000n
      || !isCalendarDate(audio.observedAt) || audio.source !== value.sourceUrl)
      return { ok: false, reason: 'live transcription rate' };
  }
  const ids = new Set<string>();
  for (const row of value.models) {
    if (!isObject(row)) return { ok: false, reason: 'model row' };
    if (!Object.keys(row).every((key) => ['modelId', 'inputNanoUsdPerMillion', 'outputNanoUsdPerMillion', 'cachedInputNanoUsdPerMillion', 'higherTiers', 'webSearch'].includes(key))) {
      return { ok: false, reason: 'model row key' };
    }
    if (typeof row.modelId !== 'string' || !MODEL_ID.test(row.modelId) || ids.has(row.modelId)) return { ok: false, reason: 'model id' };
    ids.add(row.modelId);
    if (parseNanoUsd(row.inputNanoUsdPerMillion) === undefined || parseNanoUsd(row.outputNanoUsdPerMillion) === undefined) {
      return { ok: false, reason: `rate for ${row.modelId}` };
    }
    if (row.cachedInputNanoUsdPerMillion !== undefined && parseNanoUsd(row.cachedInputNanoUsdPerMillion) === undefined) {
      return { ok: false, reason: `cached rate for ${row.modelId}` };
    }
    if (row.higherTiers !== undefined) {
      if (!Array.isArray(row.higherTiers) || row.higherTiers.length > 512) return { ok: false, reason: 'higher tiers' };
      let previous = 0;
      for (const tier of row.higherTiers) {
        if (!validCatalogTier(tier, previous)) return { ok: false, reason: 'higher tier' };
        previous = tier.minLen;
      }
    }
    if (row.webSearch !== undefined) {
      const search = row.webSearch;
      if (!isObject(search) || !Object.keys(search).every(key => ['nanoUsdPerThousand', 'observedAt', 'source', 'observedDiscountPercent'].includes(key))
        || parseNanoUsd(search.nanoUsdPerThousand) === undefined
        || typeof search.observedAt !== 'string' || Number.isNaN(Date.parse(search.observedAt))
        || typeof search.source !== 'string' || !search.source.trim()
        || (search.observedDiscountPercent !== undefined && (typeof search.observedDiscountPercent !== 'number'
          || !Number.isInteger(search.observedDiscountPercent) || search.observedDiscountPercent < 0 || search.observedDiscountPercent > 100))) {
        return { ok: false, reason: `web search rate for ${row.modelId}` };
      }
    }
  }
  if (!isObject(value.aliases)) return { ok: false, reason: 'aliases' };
  // An alias resolves once, to a real row, and is not itself a model id or another alias's source. One that
  // collides is refused with its whole catalog, as a repeated model id is: neither reading is chosen for it.
  const refusedAlias = unusableAliases(value.aliases, ids)[0];
  if (refusedAlias !== undefined) return { ok: false, reason: `alias ${refusedAlias}` };
  const catalog = value as unknown as PriceCatalogV1;
  if (catalogDigest(catalog) !== catalog.contentDigest) return { ok: false, reason: 'digest mismatch' };
  return { ok: true, catalog };
}

function validCatalogTier(tier: unknown, previous: number): tier is CatalogTokenRates & { minLen: number } {
  return isObject(tier) && Object.keys(tier).every(key => ['minLen', 'inputNanoUsdPerMillion', 'outputNanoUsdPerMillion', 'cachedInputNanoUsdPerMillion'].includes(key))
    && typeof tier.minLen === 'number' && Number.isSafeInteger(tier.minLen) && tier.minLen > previous
    && parseNanoUsd(tier.inputNanoUsdPerMillion) !== undefined && parseNanoUsd(tier.outputNanoUsdPerMillion) !== undefined
    && (tier.cachedInputNanoUsdPerMillion === undefined || parseNanoUsd(tier.cachedInputNanoUsdPerMillion) !== undefined);
}

export interface CatalogRates {
  modelId: string;
  rates: NanoRates;
}

/** Exact id (then the same id case-insensitively), then an explicit alias. Never a substring. */
export function lookupCatalogModel(catalog: PriceCatalogV1, modelId: string): CatalogRates | undefined {
  const wanted = modelId.trim();
  if (!wanted) return undefined;
  const lower = wanted.toLowerCase();
  const direct = catalog.models.find((row) => row.modelId === wanted)
    ?? catalog.models.find((row) => row.modelId.toLowerCase() === lower);
  const aliasTarget = direct ? undefined : (catalog.aliases[wanted] ?? Object.entries(catalog.aliases)
    .find(([alias]) => alias.toLowerCase() === lower)?.[1]);
  const row = direct ?? (aliasTarget ? catalog.models.find((candidate) => candidate.modelId === aliasTarget) : undefined);
  if (!row) return undefined;
  return {
    modelId: row.modelId,
    rates: catalogRowRates(row),
  };
}

export function catalogRowRates(row: PriceCatalogModelV1): NanoRates {
  const rates = (tier: CatalogTokenRates): NanoRates => ({
    input: BigInt(tier.inputNanoUsdPerMillion), output: BigInt(tier.outputNanoUsdPerMillion),
    ...(tier.cachedInputNanoUsdPerMillion !== undefined ? { cachedInput: BigInt(tier.cachedInputNanoUsdPerMillion) } : {}),
  });
  return { ...rates(row), ...(row.higherTiers ? { higherTiers: row.higherTiers.map(tier => ({ minLen: tier.minLen, ...rates(tier) })) } : {}) };
}

export function catalogIsStale(catalog: Pick<PriceCatalogV1, 'capturedAt'>, now: number): boolean {
  return now - Date.parse(catalog.capturedAt) >= REFERENCE_STALE_AFTER_MS;
}

// ─── new-api conversion ────────────────────────────────────────────────────────

/** Exact rational arithmetic for the new-api price convention: USD per 1M = ratio × 2 (× factors). */
class Rational {
  constructor(readonly num: bigint, readonly den: bigint) {}
  static of(value: unknown): Rational | undefined {
    const decimal = exactDecimal(value);
    return decimal ? new Rational(decimal.digits, 10n ** BigInt(decimal.scale)) : undefined;
  }
  times(other: Rational): Rational { return new Rational(this.num * other.num, this.den * other.den); }
  /** nano-USD, rounded down. */
  floorNano(): bigint { return (this.num * 1_000_000_000n) / this.den; }
}

const TWO = new Rational(2n, 1n);

interface NewApiBodyRow {
  audio_input_price_per_second?: unknown;
  model_name?: unknown;
  model?: unknown;
  vendor_id?: unknown;
  quota_type?: unknown;
  model_ratio?: unknown;
  completion_ratio?: unknown;
  cache_ratio?: unknown;
  effective_discount?: unknown;
  billing_mode?: unknown;
  billing_expr?: unknown;
  long_context_ratio?: unknown;
}

/** Schema v1 infers the estimate. A future schema must distinguish it from a published tier cache price. */
export function hasEstimatedLongContextCache(catalog: PriceCatalogV1): boolean {
  return catalog.provider === 'unode' && catalog.sourceUrl === UNODE_PUBLIC_PRICE_URL
    && catalog.models.some(row => row.higherTiers?.some(tier => tier.cachedInputNanoUsdPerMillion !== undefined));
}

function legacyLongContextTier(terms: Record<string, unknown>, input: Rational, output: Rational, cache?: Rational) {
  const minLen = terms.threshold;
  const inputMultiplier = Rational.of(terms.input_multiplier);
  const outputMultiplier = Rational.of(terms.output_multiplier);
  if (!Object.keys(terms).every(key => ['enabled', 'threshold', 'input_multiplier', 'output_multiplier'].includes(key))
    || typeof minLen !== 'number' || !Number.isSafeInteger(minLen) || minLen <= 0
    || !inputMultiplier || inputMultiplier.num <= 0n || !outputMultiplier || outputMultiplier.num <= 0n) return undefined;
  const tierInput = input.times(inputMultiplier);
  const tier = {
    minLen,
    inputNanoUsdPerMillion: tierInput.floorNano().toString(),
    outputNanoUsdPerMillion: output.times(outputMultiplier).floorNano().toString(),
    ...(cache ? { cachedInputNanoUsdPerMillion: tierInput.times(cache).floorNano().toString() } : {}),
  };
  return validCatalogTier(tier, 0) ? tier : undefined;
}

function newApiRows(body: unknown): NewApiBodyRow[] {
  if (Array.isArray(body)) return body as NewApiBodyRow[];
  if (isObject(body)) {
    for (const key of ['data', 'rows', 'list', 'models', 'prices']) {
      if (Array.isArray(body[key])) return body[key] as NewApiBodyRow[];
    }
  }
  return [];
}

/** A published discount percentage (0 < d < 100) as the fraction the buyer pays. */
function discountFactor(percent: unknown): Rational | undefined {
  const value = Rational.of(percent);
  if (!value || value.num === 0n) return undefined;
  if (value.num * 100n >= value.den * 10_000n) return undefined;
  // (100 - d) / 100
  return new Rational(100n * value.den - value.num, 100n * value.den);
}

/**
 * Convert a new-api `/api/pricing` body to anonymous list rates: the default group's published price including
 * the publisher's own per-row or vendor discount. Per-call (media) rows and rows without a positive ratio are
 * skipped. A group other than `default` is never applied: which group bills a key is not public information.
 */
export function ratesFromNewApiPricing(body: unknown, options: { applyDefaultGroup?: boolean } = {}): PriceCatalogModelV1[] {
  return convertTokenRates(body, options.applyDefaultGroup !== false);
}

interface TokenSource {
  modelId: string;
  rowIndex: number;
  omittedExpressionTerms?: Array<{ minLen: number; term: string; coefficient: string }>;
}

function convertTokenRates(body: unknown, applyDefaultGroup: boolean, omittedLongContext?: Set<string>,
  onTokenSource?: (source: TokenSource) => void): PriceCatalogModelV1[] {
  const vendors = new Map<number, Rational>();
  const vendorList = isObject(body) && Array.isArray(body.vendors) ? body.vendors : [];
  for (const vendor of vendorList) {
    if (isObject(vendor) && typeof vendor.id === 'number') {
      const factor = discountFactor(vendor.discount);
      if (factor) vendors.set(vendor.id, factor);
    }
  }
  const groupRatios = isObject(body) && isObject(body.group_ratio) ? body.group_ratio : {};
  const defaultGroup = Rational.of(groupRatios.default);
  const groupFactor = applyDefaultGroup && defaultGroup && defaultGroup.num > 0n
    ? defaultGroup
    : new Rational(1n, 1n);
  const out = new Map<string, PriceCatalogModelV1>();
  const sources = new Map<string, TokenSource>();
  for (const [rowIndex, row] of newApiRows(body).entries()) {
    if (!isObject(row)) continue;
    const name = typeof row.model_name === 'string' ? row.model_name : typeof row.model === 'string' ? row.model : undefined;
    if (typeof row.quota_type === 'number' && row.quota_type !== 0) continue;
    const terms = omittedLongContext && isObject(row.long_context_ratio) && row.long_context_ratio.enabled === true
      ? row.long_context_ratio : undefined;
    if (!name || !MODEL_ID.test(name)) {
      if (terms) omittedLongContext?.add(`invalid model ID at data index ${rowIndex}`);
      continue;
    }
    if (!terms && out.has(name)) continue;
    const discount = discountFactor(row.effective_discount)
      ?? (typeof row.vendor_id === 'number' ? vendors.get(row.vendor_id) : undefined)
      ?? new Rational(1n, 1n);
    if (row.billing_mode === 'tiered_expr') {
      if (terms) {
        omittedLongContext?.add(name);
        continue;
      }
      const parsed = parseBillingExpression(row.billing_expr);
      if (parsed?.kind !== 'token') continue;
      const convert = (coefficients: Coefficients): CatalogTokenRates => {
        const nano = (value: string) => Rational.of(value)!.times(discount).times(groupFactor).floorNano().toString();
        return {
          inputNanoUsdPerMillion: nano(coefficients.p!),
          outputNanoUsdPerMillion: nano(coefficients.c!),
          ...(coefficients.cr !== undefined ? { cachedInputNanoUsdPerMillion: nano(coefficients.cr) } : {}),
        };
      };
      out.set(name, { modelId: name, ...convert(parsed.tiers[0].coefficients),
        ...(parsed.tiers.length > 1 ? { higherTiers: parsed.tiers.slice(1).map(tier => ({ minLen: tier.minLen, ...convert(tier.coefficients) })) } : {}) });
      if (onTokenSource) sources.set(name, { modelId: name, rowIndex, omittedExpressionTerms: parsed.tiers.flatMap(tier =>
        Object.entries(tier.coefficients).flatMap(([term, coefficient]) =>
          term === 'p' || term === 'c' || term === 'cr' ? [] : [{ minLen: tier.minLen, term, coefficient }])) });
      continue;
    }
    const ratio = Rational.of(row.model_ratio);
    if (!ratio || ratio.num <= 0n) {
      if (terms) omittedLongContext?.add(name);
      continue;
    }
    const completion = Rational.of(row.completion_ratio);
    const completionFactor = completion && completion.num > 0n ? completion : new Rational(1n, 1n);
    const input = ratio.times(TWO).times(discount).times(groupFactor);
    const output = input.times(completionFactor);
    const cache = Rational.of(row.cache_ratio);
    const tier = terms && legacyLongContextTier(terms, input, output, cache);
    if (terms && !tier) {
      omittedLongContext?.add(name);
      continue;
    }
    if (out.has(name)) continue;
    out.set(name, {
      modelId: name,
      inputNanoUsdPerMillion: input.floorNano().toString(),
      outputNanoUsdPerMillion: output.floorNano().toString(),
      ...(cache ? { cachedInputNanoUsdPerMillion: input.times(cache).floorNano().toString() } : {}),
      ...(tier ? { higherTiers: [tier] } : {}),
    });
    if (onTokenSource) sources.set(name, { modelId: name, rowIndex });
  }
  for (const name of omittedLongContext ?? []) out.delete(name);
  if (onTokenSource) for (const [name, source] of sources) if (out.has(name)) onTokenSource(source);
  return [...out.values()].sort((a, b) => (a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));
}

/** Exact duration unit; no token, flat-price or alias inference. */
export function liveDurationRate(body: unknown, applyDefaultGroup = true): string | undefined {
  return durationRate(body, 'gpt-live-transcribe', applyDefaultGroup);
}

function durationRate(body: unknown, modelId: 'gpt-transcribe' | 'gpt-live-transcribe', applyDefaultGroup = true): string | undefined {
  const rows = newApiRows(body).filter(row => isObject(row) && row.model_name === modelId);
  if (rows.length !== 1 || rows[0].quota_type !== 2) return undefined;
  const row = rows[0];
  const wireRate = row.audio_input_price_per_second;
  if (typeof wireRate !== 'number' && (typeof wireRate !== 'string' || !/^(0|[1-9]\d*)(?:\.\d{1,9})?$/.test(wireRate))) return undefined;
  const rate = Rational.of(wireRate);
  if (!rate || rate.num > rate.den * 1_000_000n) return undefined;
  const vendorList = isObject(body) && Array.isArray(body.vendors) ? body.vendors : [];
  const vendor = vendorList.find(v => isObject(v) && v.id === row.vendor_id);
  const discount = discountFactor(row.effective_discount) ?? discountFactor(vendor?.discount) ?? new Rational(1n, 1n);
  const group = isObject(body) && isObject(body.group_ratio) ? Rational.of(body.group_ratio.default) : undefined;
  const nano = rate.times(discount).times(applyDefaultGroup && group && group.num > 0n ? group : new Rational(1n, 1n)).floorNano();
  return nano <= 1_000_000_000_000_000n ? nano.toString() : undefined;
}

/** Tiered rows which have no usable token rate must not borrow a stale or approximate gateway price. */
export function unpricedTieredModels(body: unknown, priced: readonly PriceCatalogModelV1[]): string[] {
  const known = new Set(priced.map(row => row.modelId.toLowerCase()));
  return [...new Set(newApiRows(body).flatMap(row => {
    if (!isObject(row) || row.billing_mode !== 'tiered_expr') return [];
    const name = typeof row.model_name === 'string' ? row.model_name : typeof row.model === 'string' ? row.model : undefined;
    return name && MODEL_ID.test(name) && !known.has(name.toLowerCase()) ? [name] : [];
  }))];
}

/** Build a validated, digested reference catalog from a public new-api body. */
export function catalogFromNewApiPricing(
  body: unknown,
  meta: { provider: ReferenceProvider; capturedAt: string; sourceUrl: string; aliases?: Record<string, string>;
    onOmittedLongContext?: (modelId: string) => void; onTokenSource?: (source: TokenSource) => void },
): PriceCatalogV1 {
  const publicUnode = meta.provider === 'unode' && meta.sourceUrl === UNODE_PUBLIC_PRICE_URL;
  const omitted = new Set<string>();
  const models = convertTokenRates(body, true, publicUnode ? omitted : undefined, meta.onTokenSource);
  for (const modelId of omitted) meta.onOmittedLongContext?.(modelId);
  const batchRate = publicUnode ? durationRate(body, 'gpt-transcribe') : undefined;
  const liveRate = publicUnode ? liveDurationRate(body) : undefined;
  const observedAt = meta.capturedAt.slice(0, 10);
  const identity = batchRate === undefined && liveRate === undefined ? models : { models, batchRate, liveRate };
  const payload: Omit<PriceCatalogV1, 'contentDigest'> = {
    schemaVersion: 1,
    catalogId: `${meta.provider}-${observedAt}-${createHash('sha256').update(canonicalJson(identity)).digest('hex').slice(0, 12)}`,
    provider: meta.provider,
    capturedAt: meta.capturedAt,
    sourceUrl: meta.sourceUrl,
    aliases: honouredAliases(meta.aliases ?? {}, models),
    models,
    ...(batchRate === undefined ? {} : { audioTranscription: { modelId: 'gpt-transcribe', nanoUsdPerSecond: batchRate,
      observedAt, source: meta.sourceUrl } }),
    ...(liveRate === undefined ? {} : { liveAudioTranscription: { modelId: 'gpt-live-transcribe', nanoUsdPerSecond: liveRate,
      observedAt, source: meta.sourceUrl } }),
  };
  return { ...payload, contentDigest: catalogDigest(payload) };
}

/**
 * A declared alias these rows cannot honour is left out: its row is gone, or the price list now uses the name
 * for a model of its own, and then the exact id is the only reading.
 */
function honouredAliases(declared: Record<string, string>, models: PriceCatalogModelV1[]): Record<string, string> {
  const refused = new Set(unusableAliases(declared, new Set(models.map((row) => row.modelId))));
  return Object.fromEntries(Object.entries(declared).filter(([alias]) => !refused.has(alias)));
}

/**
 * v0.9.94: a capture under the aliases the running release declares for its provider. A price list declares no
 * aliases, so a capture's are the release's, where its rows can honour them. The rows, id and dates stay the
 * capture's; only the names it answers to are set, and the digest is taken again over the result.
 */
export function catalogWithAliases(catalog: PriceCatalogV1, declared: Record<string, string>): PriceCatalogV1 {
  const { contentDigest: _ignored, ...payload } = catalog;
  const named = { ...payload, aliases: honouredAliases(declared, catalog.models) };
  return { ...named, contentDigest: catalogDigest(named) };
}

/** Published group ratios as exact decimal strings; invalid or negative entries are dropped. */
export function groupRatiosFromNewApiPricing(body: unknown): Record<string, string> {
  const raw = isObject(body) && isObject(body.group_ratio) ? body.group_ratio : {};
  const out: Record<string, string> = {};
  for (const [group, value] of Object.entries(raw)) {
    const decimal = exactDecimal(value);
    if (!decimal || group.length > 80) continue;
    const digits = decimal.digits.toString().padStart(decimal.scale + 1, '0');
    out[group] = decimal.scale > 0 ? `${digits.slice(0, -decimal.scale)}.${digits.slice(-decimal.scale)}` : digits;
  }
  return out;
}

/**
 * A billing group the response explicitly binds to the presented credential. Public `usable_group` and
 * `group_ratio` lists are the same for every key and never count; only an explicit credential-scoped field does.
 */
export function credentialBoundGroupFromPricing(body: unknown): string | undefined {
  if (!isObject(body)) return undefined;
  const group = body.applied_group;
  return body.applied_group_scope === 'credential' && typeof group === 'string' && group.trim() && group.length <= 80
    ? group.trim()
    : undefined;
}
