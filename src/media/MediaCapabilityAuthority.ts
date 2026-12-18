/*---------------------------------------------------------------------------------------------
 *  UnodeAi - which media operations a connection's model offers (v0.9.111, slice C2, design §5.3)
 *
 *  The one accessor for media operation contracts. A contract says how a connection's model generates an image or
 *  transcribes audio: its API style, the endpoint relative to the connection's own base URL, and its limits. Built-in
 *  presets cover the official OpenAI image model and the Unode gateway; a person can declare a contract for another
 *  OpenAI-compatible connection in Providers. Declared contracts live in the extension's globalState under
 *  `unode.mediaCapabilities.v1`, never in a workspace setting, a repository or a team file, and only the Providers host
 *  UI writes them. A model listing supplies hints. The selected connection and existing permissions govern dispatch.
 *
 *  Every read checks the stored value against the live connection: it must exist, be available, use an API key and be
 *  OpenAI-compatible, and still have the profile revision the contract was declared against. A changed or deleted
 *  connection drops its contracts; a reused name never inherits them.
 *--------------------------------------------------------------------------------------------*/

import type { ConnectionResolver } from '../routes/ConnectionRegistry';
import { canonicalEndpointBase } from '../routes/RouteContracts';
import type { ConnectionProfile } from '../routes/RouteContracts';
import { TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_MAX_SECONDS } from './TranscriptionAudio';

export const LIVE_TRANSCRIPTION_MODEL = 'gpt-live-transcribe';
export const MEDIA_CAPABILITIES_KEY = 'unode.mediaCapabilities.v1';
export type MediaOperation = 'imageGeneration' | 'transcription';
/** v0.9.111 (slice C2b): the host's existing floor for any upload limit (TranscriptionHost refuses below it). */
export const MIN_TRANSCRIPTION_INPUT_BYTES = 12;
export type ContractImageSize = '1536x1024' | '1024x1024' | '1024x1536';
const IMAGE_SIZES: readonly ContractImageSize[] = ['1536x1024', '1024x1024', '1024x1536'];

/** OpenAI-compatible JSON image generation: POST <base><relativeEndpoint>, one inline b64_json PNG back. */
export interface ImageOperationContract {
  apiStyle: 'openai-image-json';
  relativeEndpoint: string;
  sizes: ContractImageSize[];
  defaultSize: ContractImageSize;
}

/** OpenAI-compatible multipart transcription: POST <base><relativeEndpoint> with file and model. */
export interface TranscriptionOperationContract {
  apiStyle: 'openai-multipart-transcription';
  relativeEndpoint: string;
  maxInputBytes: number;
  maxInputSeconds: number;
  responseFormat: 'text' | 'json' | 'verbose_json';
}

export type MediaOperationContract = ImageOperationContract | TranscriptionOperationContract;

/**
 * v0.9.111 (slice C2b, design §6): a recording group this source accepted, from one real sample the person sent from
 * Providers. Kept with its contract and cleared when the contract changes.
 */
export interface VerifiedFormat { group: string; verifiedOn: string; sampleSha256: string; requestId?: string }

/** A dated price the person recorded for this model and operation; never estimated from another source. */
export interface MediaPrice { asOf: string; source: string; note: string }

export interface MediaCapabilityEntry {
  connectionId: string;
  profileRevision: number;
  modelId: string;
  operation: MediaOperation;
  contract: MediaOperationContract;
  /** Raised when the endpoint, limits or response format change; a price change alone keeps it. */
  contractRevision: number;
  price?: MediaPrice;
  verifiedFormats?: VerifiedFormat[];
}

interface StoredValue { schemaVersion: 1; entries: MediaCapabilityEntry[] }

/** What the accessor returns: the contract, where it came from, and the connection facts it was checked against. */
export interface ResolvedMediaCapability {
  connectionId: string;
  modelId: string;
  operation: MediaOperation;
  contract: MediaOperationContract;
  contractRevision: number;
  source: 'built-in' | 'user-declared' | 'standard';
  profile: ConnectionProfile;
  endpointBase: string;
  price?: MediaPrice;
  verifiedFormats: readonly VerifiedFormat[];
}

export interface MediaCapabilityStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Built-in contracts, matched by the connection's own endpoint (and, for Unode, its built-in id). */
export const OFFICIAL_IMAGE_ENDPOINT = 'https://api.openai.com/v1';
export const OFFICIAL_IMAGE_MODEL = 'gpt-image-2.6-flare';
export const UNODE_IMAGE_PRESET_MODEL = 'gpt-image-2';
interface Preset {
  matches(connectionId: string, endpointBase: string): boolean;
  modelId: string;
  operation: MediaOperation;
  contract: MediaOperationContract;
}

/**
 * A relative endpoint on the connection's own origin: starts with one slash, plain path characters only, no dot
 * segments, no query, fragment, scheme or authority. Nothing here can name another host.
 */
export function isRelativeMediaEndpoint(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 200 || !value.startsWith('/') || value.startsWith('//')) return false;
  if (!/^\/[A-Za-z0-9._~\-/]+$/.test(value)) return false;
  return !value.split('/').some(segment => segment === '.' || segment === '..');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => key in value) && keys.every(key => required.includes(key) || optional.includes(key));
}
const positiveInteger = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
const shortText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= max;

/** The contract as stored, or undefined when any field is outside its closed shape. */
export function parseMediaContract(operation: MediaOperation, value: unknown): MediaOperationContract | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  if (operation === 'imageGeneration') {
    if (!exactKeys(raw, ['apiStyle', 'relativeEndpoint', 'sizes', 'defaultSize']) || raw.apiStyle !== 'openai-image-json'
      || !isRelativeMediaEndpoint(raw.relativeEndpoint) || !Array.isArray(raw.sizes) || raw.sizes.length === 0
      || raw.sizes.some(size => !IMAGE_SIZES.includes(size as ContractImageSize)) || new Set(raw.sizes).size !== raw.sizes.length
      || !raw.sizes.includes(raw.defaultSize)) return undefined;
    return { apiStyle: 'openai-image-json', relativeEndpoint: raw.relativeEndpoint, sizes: [...raw.sizes] as ContractImageSize[], defaultSize: raw.defaultSize as ContractImageSize };
  }
  if (!exactKeys(raw, ['apiStyle', 'relativeEndpoint', 'maxInputBytes', 'maxInputSeconds', 'responseFormat'])
    || raw.apiStyle !== 'openai-multipart-transcription' || !isRelativeMediaEndpoint(raw.relativeEndpoint)
    || !positiveInteger(raw.maxInputBytes, 2_000_000_000) || !positiveInteger(raw.maxInputSeconds, 86_400)
    // v0.9.111 (slice C2b): any truthful limit; parts are cut to fit it. 12 bytes is the host's existing floor.
    || raw.maxInputBytes < MIN_TRANSCRIPTION_INPUT_BYTES
    || !['text', 'json', 'verbose_json'].includes(String(raw.responseFormat))) return undefined;
  return { apiStyle: 'openai-multipart-transcription', relativeEndpoint: raw.relativeEndpoint, maxInputBytes: raw.maxInputBytes,
    maxInputSeconds: raw.maxInputSeconds, responseFormat: raw.responseFormat as TranscriptionOperationContract['responseFormat'] };
}

function parsePrice(value: unknown): MediaPrice | undefined {
  const raw = record(value);
  if (!raw || !exactKeys(raw, ['asOf', 'source', 'note']) || typeof raw.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.asOf)
    || !shortText(raw.source, 300) || !shortText(raw.note, 500)) return undefined;
  return { asOf: raw.asOf, source: raw.source, note: raw.note };
}

function parseVerified(value: unknown): VerifiedFormat[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const out: VerifiedFormat[] = [];
  for (const item of value) {
    const raw = record(item);
    if (!raw || !exactKeys(raw, ['group', 'verifiedOn', 'sampleSha256'], ['requestId']) || !shortText(raw.group, 40)
      || typeof raw.verifiedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.verifiedOn)
      || typeof raw.sampleSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sampleSha256)
      || (raw.requestId !== undefined && !shortText(raw.requestId, 256))) return undefined;
    out.push({ group: raw.group, verifiedOn: raw.verifiedOn, sampleSha256: raw.sampleSha256, ...(raw.requestId ? { requestId: raw.requestId as string } : {}) });
  }
  return out;
}

function parseEntry(value: unknown): MediaCapabilityEntry | undefined {
  const raw = record(value);
  if (!raw || !exactKeys(raw, ['connectionId', 'profileRevision', 'modelId', 'operation', 'contract', 'contractRevision'], ['price', 'verifiedFormats'])) return undefined;
  if (!shortText(raw.connectionId, 200) || !shortText(raw.modelId, 200) || !Number.isSafeInteger(raw.profileRevision)
    || (raw.operation !== 'imageGeneration' && raw.operation !== 'transcription') || !positiveInteger(raw.contractRevision, 1_000_000)) return undefined;
  const contract = parseMediaContract(raw.operation, raw.contract);
  if (!contract) return undefined;
  const price = raw.price === undefined ? undefined : parsePrice(raw.price);
  if (raw.price !== undefined && !price) return undefined;
  const verifiedFormats = raw.verifiedFormats === undefined ? undefined : parseVerified(raw.verifiedFormats);
  if (raw.verifiedFormats !== undefined && !verifiedFormats) return undefined;
  return { connectionId: raw.connectionId, profileRevision: raw.profileRevision as number, modelId: raw.modelId, operation: raw.operation,
    contract, contractRevision: raw.contractRevision, ...(price ? { price } : {}), ...(verifiedFormats ? { verifiedFormats } : {}) };
}

/** The stored entries that parse; an unreadable value or schema is no entries, never a partial authority. */
export function readStoredMediaCapabilities(value: unknown): MediaCapabilityEntry[] {
  const raw = record(value);
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.entries) || raw.entries.length > 500) return [];
  const entries = raw.entries.map(parseEntry);
  return entries.every((entry): entry is MediaCapabilityEntry => entry !== undefined) ? entries : [];
}

const sameEntryKey = (a: Pick<MediaCapabilityEntry, 'connectionId' | 'modelId' | 'operation'>, b: Pick<MediaCapabilityEntry, 'connectionId' | 'modelId' | 'operation'>) =>
  a.connectionId === b.connectionId && a.modelId === b.modelId && a.operation === b.operation;

export class MediaCapabilityAuthority {
  private readonly presets: readonly Preset[] = [
    { modelId: OFFICIAL_IMAGE_MODEL, operation: 'imageGeneration', matches: (_id, base) => base === OFFICIAL_IMAGE_ENDPOINT,
      contract: { apiStyle: 'openai-image-json', relativeEndpoint: '/images/generations', sizes: ['1536x1024', '1024x1024', '1024x1536'], defaultSize: '1536x1024' } },
    { modelId: UNODE_IMAGE_PRESET_MODEL, operation: 'imageGeneration', matches: (id, base) => id === 'unode' && base === this.unodeBase,
      contract: { apiStyle: 'openai-image-json', relativeEndpoint: '/images/generations', sizes: ['1024x1024'], defaultSize: '1024x1024' } },
  ];

  constructor(
    private readonly store: MediaCapabilityStore,
    private readonly connections: () => ConnectionResolver,
    private readonly unodeBase: string,
  ) {}

  /** The live connection a media contract may use, with its canonical base; undefined when it cannot carry one. */
  liveProfile(connectionId: string): { profile: ConnectionProfile; endpointBase: string } | undefined {
    const profile = this.connections().connectionProfile(connectionId);
    if (!profile || profile.availability !== 'available' || profile.authKind !== 'api-key' || profile.backendKind !== 'openai-compat') return undefined;
    try { return { profile, endpointBase: canonicalEndpointBase(profile.presentation.endpointDefault ?? '') }; } catch { return undefined; }
  }

  private declared(): MediaCapabilityEntry[] { return readStoredMediaCapabilities(this.store.get(MEDIA_CAPABILITIES_KEY)); }

  /** The one contract this connection's model has for this operation, checked against the live connection now. */
  resolve(connectionId: string, modelId: string, operation: MediaOperation): ResolvedMediaCapability | undefined {
    if (operation === 'transcription' && modelId === LIVE_TRANSCRIPTION_MODEL) return undefined;
    const live = this.liveProfile(connectionId);
    if (!live) return undefined;
    const preset = this.presets.find(entry => entry.operation === operation && entry.modelId === modelId && entry.matches(connectionId, live.endpointBase));
    if (preset) return { connectionId, modelId, operation, contract: preset.contract, contractRevision: 1, source: 'built-in', ...live, verifiedFormats: [] };
    const entry = this.declared().find(candidate => sameEntryKey(candidate, { connectionId, modelId, operation }));
    if (!entry || entry.profileRevision !== live.profile.revision) return undefined;
    return { connectionId, modelId, operation, contract: entry.contract, contractRevision: entry.contractRevision, source: 'user-declared', ...live,
      ...(entry.price ? { price: entry.price } : {}), verifiedFormats: entry.verifiedFormats ?? [] };
  }

  /** Use the standard wire format for a selected API model with no custom declaration. */
  resolveForRequest(connectionId: string, modelId: string, operation: MediaOperation): ResolvedMediaCapability | undefined {
    if (operation === 'transcription' && modelId === LIVE_TRANSCRIPTION_MODEL) return undefined;
    const declaredOrPreset = this.resolve(connectionId, modelId, operation);
    if (declaredOrPreset) return declaredOrPreset;
    const live = this.liveProfile(connectionId);
    // A stale declaration supplied explicit wire details. Let the user renew or remove it before changing paths.
    if (!live || this.declared().some(entry => sameEntryKey(entry, { connectionId, modelId, operation }))) return undefined;
    const contract: MediaOperationContract = operation === 'imageGeneration'
      ? { apiStyle: 'openai-image-json', relativeEndpoint: '/images/generations', sizes: [], defaultSize: '1024x1024' }
      : { apiStyle: 'openai-multipart-transcription', relativeEndpoint: '/audio/transcriptions',
        maxInputBytes: TRANSCRIPTION_MAX_BYTES, maxInputSeconds: TRANSCRIPTION_MAX_SECONDS, responseFormat: 'json' };
    return { connectionId, modelId, operation, contract, contractRevision: 0, source: 'standard', ...live, verifiedFormats: [] };
  }

  /** The built-in model a connection offers for an operation, if any: the default its presets name. */
  presetModel(connectionId: string, operation: MediaOperation): string | undefined {
    const live = this.liveProfile(connectionId);
    return live ? this.presets.find(entry => entry.operation === operation && entry.matches(connectionId, live.endpointBase))?.modelId : undefined;
  }

  /** Every contract that resolves now for a connection, built-in first. */
  list(connectionId: string): ResolvedMediaCapability[] {
    const live = this.liveProfile(connectionId);
    if (!live) return [];
    const built = this.presets.filter(entry => entry.matches(connectionId, live.endpointBase))
      .map(entry => this.resolve(connectionId, entry.modelId, entry.operation)!);
    const declared = this.declared().filter(entry => entry.connectionId === connectionId)
      .map(entry => this.resolve(entry.connectionId, entry.modelId, entry.operation))
      .filter((entry): entry is ResolvedMediaCapability => entry?.source === 'user-declared');
    return [...built, ...declared];
  }

  /**
   * Host-only: the Providers UI's declaration of one contract for a live connection. A built-in model cannot be
   * redeclared. The contract revision rises when the contract itself changes; a price-only change keeps it.
   */
  async declare(input: { connectionId: string; modelId: string; operation: MediaOperation; contract: unknown; price?: unknown }): Promise<ResolvedMediaCapability> {
    const live = this.liveProfile(input.connectionId);
    if (!live) throw new Error('media-connection-unavailable');
    if (input.operation === 'transcription' && input.modelId === LIVE_TRANSCRIPTION_MODEL) throw new Error('media-model-live-only');
    if (!shortText(input.modelId, 200)) throw new Error('media-model-invalid');
    if (this.presets.some(entry => entry.operation === input.operation && entry.modelId === input.modelId && entry.matches(input.connectionId, live.endpointBase))) {
      throw new Error('media-model-built-in');
    }
    const contract = parseMediaContract(input.operation, input.contract);
    if (!contract) throw new Error('media-contract-invalid');
    const price = input.price === undefined ? undefined : parsePrice(input.price);
    if (input.price !== undefined && !price) throw new Error('media-price-invalid');
    const entries = this.declared();
    const prior = entries.find(entry => sameEntryKey(entry, { connectionId: input.connectionId, modelId: input.modelId, operation: input.operation }));
    const sameContract = prior && prior.profileRevision === live.profile.revision && JSON.stringify(prior.contract) === JSON.stringify(contract);
    const next: MediaCapabilityEntry = { connectionId: input.connectionId, profileRevision: live.profile.revision, modelId: input.modelId,
      operation: input.operation, contract, contractRevision: sameContract ? prior!.contractRevision : (prior?.contractRevision ?? 0) + 1, ...(price ? { price } : {}),
      // Verified formats belong to the contract they were verified against: a changed contract starts with none.
      ...(sameContract && prior!.verifiedFormats?.length ? { verifiedFormats: prior!.verifiedFormats } : {}) };
    const value: StoredValue = { schemaVersion: 1, entries: [...entries.filter(entry => entry !== prior), next] };
    await this.store.update(MEDIA_CAPABILITIES_KEY, value);
    return this.resolve(next.connectionId, next.modelId, next.operation)!;
  }

  /**
   * Host-only: record that one real sample of `group` was accepted by this declared contract, as it stands now (its
   * profile and contract revision). Written only by the Providers verification action.
   */
  async recordVerifiedFormat(key: { connectionId: string; modelId: string; operation: MediaOperation; contractRevision: number }, format: VerifiedFormat): Promise<boolean> {
    const live = this.liveProfile(key.connectionId);
    const entries = this.declared();
    const entry = entries.find(candidate => sameEntryKey(candidate, key));
    if (!live || !entry || entry.profileRevision !== live.profile.revision || entry.contractRevision !== key.contractRevision) return false;
    const parsed = parseVerified([format]);
    if (!parsed) return false;
    const next: MediaCapabilityEntry = { ...entry, verifiedFormats: [...(entry.verifiedFormats ?? []).filter(item => item.group !== format.group), parsed[0]] };
    await this.store.update(MEDIA_CAPABILITIES_KEY, { schemaVersion: 1, entries: entries.map(candidate => candidate === entry ? next : candidate) } satisfies StoredValue);
    return true;
  }

  /** Host-only: remove one declared contract. Built-in contracts cannot be removed. */
  async remove(key: { connectionId: string; modelId: string; operation: MediaOperation }): Promise<boolean> {
    const entries = this.declared();
    const kept = entries.filter(entry => !sameEntryKey(entry, key));
    if (kept.length === entries.length) return false;
    await this.store.update(MEDIA_CAPABILITIES_KEY, { schemaVersion: 1, entries: kept } satisfies StoredValue);
    return true;
  }
}
