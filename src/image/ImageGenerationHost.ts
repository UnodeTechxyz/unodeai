import { gatewayErrorGuidance, gatewayRequestId } from '../backend/gatewayErrorGuidance';
import { randomUUID } from 'node:crypto';
import { ContentAssetStore, CONTENT_ASSET_MAX_BYTES, hostReadMemoryBudget } from '../content/ContentAssetStore';
import { decodePng } from '../office/PngDecode';
import { IMAGE_MODEL, UNODE_IMAGE_MODEL, ImageConnectionRegistry, ImageOperationFailure, type ImageConnection, type SupportedImageModel } from './ImageConnectionRegistry';
import { imageRequest, type ImageSize } from './ImageTools';
import { readBoundedText } from '../backend/cliRuntime';

export interface ImageUsage { input_tokens?: number; output_tokens?: number; total_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number; cached_tokens?: number } }
export interface ImageGenerationReceipt {
  kind: 'generated-image'; version: 1; operation_id: string; state: 'succeeded' | 'failed' | 'cancelled' | 'outcome-unknown';
  model: SupportedImageModel | 'unselected'; connection_id?: string; connection_revision?: number; endpoint_base?: string;
  /** v0.9.111: 'auto' for a Codex native image, whose size the CLI chooses. */
  requested_size: ImageSize | 'auto';
  default_size?: ImageSize;
  /** v0.9.111 (design R7 §5.2 E): the Codex call a native image came from; absent for an API image. */
  native_call_id?: string;
  /** v0.9.111 (presence-only design §3.1): what App Server reported about the native item, bounded; never raw values. */
  native_item?: NativeImageItemFacts;
  quality: 'low' | 'medium' | 'high' | 'unknown'; requested_quality?: 'medium'; output_format: 'png'; started_at: string; ended_at?: string; request_id?: string;
  variant_of?: string; asset_id?: string; sha256?: string; bytes?: number; width?: number; height?: number;
  error_code?: string; gateway_guidance?: string; may_have_cost: boolean; usage?: ImageUsage;
  pricing: { status: 'estimated' | 'partly-unpriced'; estimate_usd?: number; source: string; snapshot_at: string; basis: string;
    usd_per_million_tokens: { text_input: number; cached_text_input: number; image_input: number; cached_image_input: number; image_output: number } }
    | { status: 'unavailable'; source: string; basis: string };
}
/** Presence-only design §3.1: the receipt's bounded allowlist of a Codex native image item's facts. */
export interface NativeImageItemFacts {
  status: string;
  transparent_background?: boolean;
  revised_prompt_present: boolean;
  input_images: number | 'not-reported';
  saved_path_present: boolean;
}
interface Generated { receipt: ImageGenerationReceipt; assetId: string; sha256: string }
export interface ImageGenerationPorts {
  connections: ImageConnectionRegistry;
  secret(name: string): Promise<string | undefined>;
  environmentKeyAvailable?(name: string, agentId?: string): boolean;
  egress(connection: ImageConnection, signal: AbortSignal): Promise<void>;
  egressCurrent(connection: ImageConnection): boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  preview?(receipt: ImageGenerationReceipt): void | Promise<void>;
  /** Captured before async work, so a late completion cannot charge a newer user request. Never gates generation. */
  usage?(agentId: string, attemptId?: string): {
    started(receipt: ImageGenerationReceipt): void;
    settled(receipt: ImageGenerationReceipt, rawUsage?: unknown): void;
  } | undefined;
}
/** The three operation maps keep at most this many entries, evicting only saved images' metadata that nothing holds. */
export const GENERATED_IMAGE_RECORD_LIMIT = 50;
const priceSource = 'https://developers.openai.com/api/docs/models/gpt-image-2.6-flare';
const priceSnapshot = '2026-11-20T00:29:00Z';
function usageOf(value: unknown): ImageUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>; const output: ImageUsage = {};
  const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens'] as const) if (valid(raw[key])) output[key] = raw[key];
  if (raw.input_tokens_details && typeof raw.input_tokens_details === 'object') {
    const details = raw.input_tokens_details as Record<string, unknown>;
    output.input_tokens_details = {};
    for (const key of ['text_tokens', 'image_tokens', 'cached_tokens'] as const) if (valid(details[key])) output.input_tokens_details[key] = details[key];
  }
  return Object.keys(output).length ? output : undefined;
}
function pricing(model: ImageGenerationReceipt['model'], usage?: ImageUsage,
  /** v0.9.111 (Codex's audit of 0b69a5d6, F1): where the captured route's contract came from. */
  route?: Pick<ImageConnection, 'contractSource'>): ImageGenerationReceipt['pricing'] {
  // The official rates belong to the official preset route. A declared contract that names the same model id
  // (an OpenAI-compatible proxy, for example) has no bundled price: its source sets its own.
  if (model !== IMAGE_MODEL || route?.contractSource !== 'built-in') return {
    status: 'unavailable', source: model === UNODE_IMAGE_MODEL && route?.contractSource === 'built-in' ? 'Unode'
      : route?.contractSource === 'user-declared' ? 'Declared media capability (no price recorded)'
        : route?.contractSource === 'standard' ? 'Selected image connection (no price recorded)' : 'No selected connection',
    basis: 'A confirmed price for this image operation is unavailable.',
  };
  const detail = usage?.input_tokens_details;
  // A cache total does not identify cached text vs cached image tokens. Never guess that split.
  const complete = usage?.output_tokens !== undefined && usage.input_tokens !== undefined
    && detail?.text_tokens !== undefined && detail.image_tokens !== undefined && detail.cached_tokens === 0
    && detail.text_tokens + detail.image_tokens === usage.input_tokens;
  return { status: complete ? 'estimated' : 'partly-unpriced',
    ...(complete ? { estimate_usd: (detail.text_tokens! * 5 + detail.image_tokens! * 8 + usage.output_tokens! * 30) / 1e6 } : {}),
    source: priceSource, snapshot_at: priceSnapshot,
    usd_per_million_tokens: { text_input: 5, cached_text_input: 1.25, image_input: 8, cached_image_input: 2, image_output: 30 },
    basis: 'Official model token rates; estimate, not a bill. Unknown or unsplit cached token classes remain unpriced.' };
}
/**
 * v0.9.111 (Codex's audit of 0b69a5d6, F2): the request URL for a media contract: the connection's base, with any
 * trailing slash removed, then the contract's relative endpoint (which always starts with one slash). A base path is
 * kept: https://h/api + /v2/images/create, and https://h/ + /images/generations is https://h/images/generations.
 */
export function mediaEndpointUrl(endpointBase: string, relativeEndpoint: string): string {
  return endpointBase.replace(/\/+$/, '') + relativeEndpoint;
}

function refusedImageSize(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  try {
    const { error } = JSON.parse(body);
    return ['unsupported_size', 'unsupported_image_size', 'invalid_image_size', 'size_not_supported'].includes(error?.code)
      || error?.param === 'size' && (['invalid_value', 'unsupported_value'].includes(error?.code)
        || typeof error?.message === 'string' && /^(?:unsupported|invalid) (?:image )?size\b/i.test(error.message));
  } catch { return false; }
}
/** Host-minted provenance is private to this store/host; it cannot be supplied by a model or an attachment. */
export class ImageGenerationHost {
  private readonly generated = new Map<string, Generated>();
  private readonly operations = new Map<string, ImageGenerationReceipt>();
  /** Provider's original usage stays private; exported receipts carry only the numeric allowlist. */
  private readonly rawUsage = new Map<string, unknown>();
  private readonly controllers = new Set<AbortController>();
  private readonly sizeRefusals = new Set<string>();
  /** Operations whose image a save wrote to the workspace, oldest save first. */
  private readonly saved = new Set<string>();
  private disposed = false;
  constructor(readonly assets: ContentAssetStore, private readonly ports: ImageGenerationPorts) {}
  modelFor(agentId: string): SupportedImageModel | undefined {
    try { return this.ports.connections.capture(agentId).modelId; }
    catch { return undefined; }
  }
  /** v0.9.111: the model and its media contract this member would generate with now. */
  routeFor(agentId: string): Pick<ImageConnection, 'modelId' | 'contract'> | undefined {
    try { const connection = this.ports.connections.capture(agentId); return { modelId: connection.modelId, contract: connection.contract }; }
    catch { return undefined; }
  }
  /** v0.9.111 (design R7 §5.2 A): see ImageConnectionRegistry.nativeSelectionEpoch. */
  nativeSelectionEpoch(agentId: string): string | undefined {
    return this.ports.connections.nativeSelectionEpoch(agentId);
  }
  availableFor(agentId: string): boolean {
    return this.modelFor(agentId) !== undefined;
  }
  generatedAsset(id: string): Readonly<Generated> | undefined {
    const generated = this.generated.get(id);
    return generated && this.assets.sourceKindOf(id) === 'tool-result' ? generated : undefined;
  }
  operation(id: string): ImageGenerationReceipt | undefined {
    const found = this.operations.get(id); return found ? structuredClone(found) : undefined;
  }
  async generate(args: Record<string, unknown>, agentId: string, signal: AbortSignal | undefined,
    current: () => boolean, canAccess: (assetId: string) => boolean, attemptId?: string): Promise<ImageGenerationReceipt> {
    const request = imageRequest(args);
    if (request.variant_of) {
      const prior = this.operations.get(request.variant_of);
      if (!prior?.asset_id || !this.generatedAsset(prior.asset_id) || !canAccess(prior.asset_id)) throw new ImageOperationFailure('image-variant-unavailable');
    }
    const now = () => (this.ports.now?.() ?? new Date()).toISOString();
    const receipt: ImageGenerationReceipt = { kind: 'generated-image', version: 1, operation_id: 'image-' + randomUUID(), state: 'failed',
      model: 'unselected', requested_size: request.size, quality: 'unknown', requested_quality: 'medium', output_format: 'png', started_at: now(),
      ...(request.variant_of ? { variant_of: request.variant_of } : {}), may_have_cost: false, pricing: pricing('unselected') };
    this.operations.set(receipt.operation_id, receipt); this.forgetSaved(GENERATED_IMAGE_RECORD_LIMIT);
    let usage: ReturnType<NonNullable<ImageGenerationPorts['usage']>>;
    try { usage = this.ports.usage?.(agentId, attemptId); } catch { /* Spend visibility never gates work. */ }
    const reportUsage = (phase: 'started' | 'settled') => {
      try {
        if (phase === 'settled') usage?.settled(structuredClone(receipt), structuredClone(this.rawUsage.get(receipt.operation_id)));
        else usage?.started(structuredClone(receipt));
      } catch { /* Usage/history visibility never gates work. */ }
    };
    const controller = new AbortController(); this.controllers.add(controller);
    const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    let unwatch: (() => void) | undefined; let connection: ImageConnection | undefined; let sent = false; let responseReceived = false;
    const check = () => {
      if (this.disposed || controller.signal.aborted || !current()) throw new ImageOperationFailure('image-operation-cancelled');
      if (connection) this.ports.connections.check(connection);
    };
    try {
      check(); connection = this.ports.connections.capture(agentId); unwatch = this.ports.connections.watch(connection, controller);
      receipt.connection_id = connection.connectionId; receipt.connection_revision = connection.revision;
      receipt.endpoint_base = connection.endpointBase; receipt.model = connection.modelId;
      const defaultSize = connection.contract.defaultSize;
      const size = args.size === undefined ? defaultSize : request.size;
      const [width, height] = size.split('x').map(Number);
      const memoryBudget = hostReadMemoryBudget();
      receipt.requested_size = size;
      receipt.pricing = pricing(connection.modelId, undefined, connection);
      if (width * height * 4 > memoryBudget) throw new ImageOperationFailure('image-size-memory-limited');
      const endpoint = mediaEndpointUrl(connection.endpointBase, connection.contract.relativeEndpoint);
      const routeKey = [connection.connectionId, connection.revision, endpoint, connection.modelId, connection.contractRevision];
      const refusalKey = JSON.stringify([...routeKey, size]);
      const offerDefault = () => {
        if (size !== defaultSize && !this.sizeRefusals.has(JSON.stringify([...routeKey, defaultSize]))) receipt.default_size = defaultSize;
      };
      const checkSizeRefusal = () => {
        if (!this.sizeRefusals.has(refusalKey)) return;
        offerDefault();
        throw new ImageOperationFailure('image-size-refused-this-session');
      };
      checkSizeRefusal();
      if (this.ports.environmentKeyAvailable?.(connection.secretName, connection.agentId)) {
        const saved = await this.ports.secret(connection.secretName);
        check();
        if (!saved?.trim()) throw new ImageOperationFailure('image-key-environment-only');
      }
      await this.ports.egress(connection, controller.signal); check();
      if (!this.ports.egressCurrent(connection)) throw new ImageOperationFailure('image-egress-disabled');
      const key = await this.ports.secret(connection.secretName); check();
      if (!key?.trim()) throw new ImageOperationFailure(this.ports.environmentKeyAvailable?.(connection.secretName, connection.agentId)
        ? 'image-key-environment-only' : 'image-key-not-configured');
      if (!this.ports.egressCurrent(connection)) throw new ImageOperationFailure('image-egress-disabled');
      checkSizeRefusal();
      // Endpoint and key come from this exact captured connection. Never follow a redirect with the bearer.
      sent = true; receipt.may_have_cost = true;
      reportUsage('started');
      const response = await (this.ports.fetch ?? fetch)(endpoint, {
        method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify({ model: connection.modelId, prompt: request.prompt, n: 1, size: receipt.requested_size, quality: 'medium', output_format: 'png' }),
      });
      check();
      const requestId = gatewayRequestId(response.headers, '', key);
      if (requestId) receipt.request_id = requestId;
      if (response.status >= 300 && response.status < 400) { responseReceived = true; throw new ImageOperationFailure('image-redirect-not-followed'); }
      if (!response.ok) {
        responseReceived = true;
        const detail = await readBoundedText(response, 8192).catch(() => '');
        const id = gatewayRequestId(response.headers, detail, key);
        if (id) receipt.request_id = id;
        const rejectedSize = refusedImageSize(response.status, detail);
        check();
        if (rejectedSize) {
          this.sizeRefusals.add(refusalKey);
          offerDefault();
          throw new ImageOperationFailure('image-size-refused');
        }
        const guidance = gatewayErrorGuidance(response.status, detail);
        if (guidance) receipt.gateway_guidance = guidance;
        throw new ImageOperationFailure('image-http-' + response.status);
      }
      const limit = Math.min(hostReadMemoryBudget(), Math.ceil(CONTENT_ASSET_MAX_BYTES * 4 / 3) + 65536);
      const reader = response.body?.getReader(); if (!reader) throw new ImageOperationFailure('image-response-missing');
      const chunks: Uint8Array[] = []; let count = 0;
      try {
        while (true) { check(); const part = await reader.read(); if (part.done) break; count += part.value.length;
          if (count > limit) throw new ImageOperationFailure('image-response-memory-limited'); chunks.push(part.value); }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
      responseReceived = true;
      check();
      let body: any; try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { throw new ImageOperationFailure('image-response-invalid'); }
      if (body?.usage !== undefined) this.rawUsage.set(receipt.operation_id, structuredClone(body.usage));
      receipt.usage = usageOf(body?.usage); receipt.pricing = pricing(connection.modelId, receipt.usage, connection);
      const quality = body?.quality;
      receipt.quality = quality === 'low' || quality === 'medium' || quality === 'high' ? quality : 'unknown';
      if (!Array.isArray(body?.data) || body.data.length !== 1 || typeof body.data[0]?.b64_json !== 'string') throw new ImageOperationFailure('image-response-invalid');
      const encoded = body.data[0].b64_json;
      if (!encoded.length || encoded.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new ImageOperationFailure('image-base64-invalid');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > CONTENT_ASSET_MAX_BYTES || bytes.toString('base64') !== encoded) throw new ImageOperationFailure('image-base64-invalid');
      let decoded: ReturnType<typeof decodePng>;
      try { decoded = decodePng(bytes, memoryBudget); } catch { throw new ImageOperationFailure('image-png-invalid'); }
      if (decoded.width !== width || decoded.height !== height) throw new ImageOperationFailure('image-dimensions-mismatch');
      check(); if (!this.ports.egressCurrent(connection)) throw new ImageOperationFailure('image-egress-disabled');
      const asset = await this.assets.storeImage(bytes, 'tool-result', 'image/png', agentId); check();
      if ('error' in asset) throw new ImageOperationFailure('image-asset-' + asset.error);
      this.assets.retain([asset.assetId], 'generated:' + receipt.operation_id);
      Object.assign(receipt, { state: 'succeeded', asset_id: asset.assetId, sha256: decoded.sha256, bytes: bytes.length, width, height });
      this.generated.set(asset.assetId, { receipt: structuredClone(receipt), assetId: asset.assetId, sha256: decoded.sha256 });
      this.assets.registerOfficeImage(asset.assetId, { kind: 'generated-image', operation_id: receipt.operation_id,
        sha256: decoded.sha256, bytes: bytes.length, width, height, model: receipt.model }, { agent_id: agentId, ...(attemptId ? { attempt_id: attemptId } : {}) });
    } catch (error) {
      const code = error instanceof ImageOperationFailure ? error.code : 'image-transport-failed';
      receipt.error_code = code;
      receipt.state = sent && !responseReceived ? 'outcome-unknown' : controller.signal.aborted || !current() || this.disposed ? 'cancelled' : 'failed';
    } finally {
      receipt.ended_at = now(); unwatch?.(); this.controllers.delete(controller); signal?.removeEventListener('abort', abort);
      if (receipt.asset_id) this.generated.get(receipt.asset_id)!.receipt = structuredClone(receipt);
      reportUsage('settled');
    }
    if (receipt.state === 'succeeded') void Promise.resolve().then(() => this.ports.preview?.(structuredClone(receipt))).catch(() => undefined);
    return structuredClone(receipt);
  }
  /**
   * v0.9.111 (design R7 §5.2 E): the image of one Codex native call that the host's guard allowed and whose trusted
   * App Server events were correlated with that allow. Only the inline result is accepted, through the same strict
   * checks as an API image (exact base64, size limit, PNG decode), then stored, held and previewed the same way.
   * Nothing is read from a saved path or the CLI's cache, and nothing is sent anywhere.
   */
  async acceptNativeImage(input: { agentId: string; callId: string; encoded: string; current(): boolean; attemptId?: string;
    facts?: NativeImageItemFacts }): Promise<ImageGenerationReceipt> {
    const now = () => (this.ports.now?.() ?? new Date()).toISOString();
    const receipt: ImageGenerationReceipt = { kind: 'generated-image', version: 1, operation_id: 'image-' + randomUUID(), state: 'failed',
      model: 'codex-native', connection_id: 'codex-cli', requested_size: 'auto', quality: 'unknown', output_format: 'png', started_at: now(),
      native_call_id: input.callId, ...(input.facts ? { native_item: { ...input.facts } } : {}), may_have_cost: true,
      pricing: { status: 'unavailable', source: 'ChatGPT plan (Codex native image generation)', basis: 'Plan usage; the dollar cost is unknown.' } };
    this.operations.set(receipt.operation_id, receipt); this.forgetSaved(GENERATED_IMAGE_RECORD_LIMIT);
    const check = () => { if (this.disposed || !input.current()) throw new ImageOperationFailure('image-operation-cancelled'); };
    try {
      check();
      const encoded = input.encoded;
      if (!encoded.length || encoded.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new ImageOperationFailure('image-base64-invalid');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > CONTENT_ASSET_MAX_BYTES || bytes.toString('base64') !== encoded) throw new ImageOperationFailure('image-base64-invalid');
      let decoded: ReturnType<typeof decodePng>;
      try { decoded = decodePng(bytes, hostReadMemoryBudget()); } catch { throw new ImageOperationFailure('image-png-invalid'); }
      check();
      const asset = await this.assets.storeImage(bytes, 'tool-result', 'image/png', input.agentId); check();
      if ('error' in asset) throw new ImageOperationFailure('image-asset-' + asset.error);
      this.assets.retain([asset.assetId], 'generated:' + receipt.operation_id);
      Object.assign(receipt, { state: 'succeeded', asset_id: asset.assetId, sha256: decoded.sha256, bytes: bytes.length, width: decoded.width, height: decoded.height });
      this.generated.set(asset.assetId, { receipt: structuredClone(receipt), assetId: asset.assetId, sha256: decoded.sha256 });
      this.assets.registerOfficeImage(asset.assetId, { kind: 'generated-image', operation_id: receipt.operation_id, sha256: decoded.sha256,
        bytes: bytes.length, width: decoded.width, height: decoded.height, model: receipt.model },
        { agent_id: input.agentId, ...(input.attemptId ? { attempt_id: input.attemptId } : {}) });
    } catch (error) {
      receipt.error_code = error instanceof ImageOperationFailure ? error.code : 'image-asset-failed';
      receipt.state = this.disposed || !input.current() ? 'cancelled' : 'failed';
    } finally {
      receipt.ended_at = now();
      if (receipt.asset_id) this.generated.get(receipt.asset_id)!.receipt = structuredClone(receipt);
    }
    if (receipt.state === 'succeeded') void Promise.resolve().then(() => this.ports.preview?.(structuredClone(receipt))).catch(() => undefined);
    return structuredClone(receipt);
  }

  /**
   * v0.9.108: the image is saved in the workspace, so generation lets go of its own hold. The image stays while a task,
   * draft or pending action holds it, otherwise for the store's idle period.
   */
  savedToWorkspace(assetId: string): void {
    const generated = this.generated.get(assetId); if (!generated) return;
    const operation = generated.receipt.operation_id;
    this.saved.delete(operation); this.saved.add(operation);
    this.assets.release('generated:' + operation, [assetId]);
    this.forgetSaved(GENERATED_IMAGE_RECORD_LIMIT);
  }
  /** v0.9.108: at the end of a turn, forget the metadata of every saved image that nothing holds any more. */
  endTurn(): void { this.forgetSaved(0); }
  /**
   * Drop saved, no-longer-held images' records, oldest save first, until at most `limit` operations remain. Unsaved
   * images, running operations and images a task, draft or pending action still holds are never dropped.
   */
  private forgetSaved(limit: number): void {
    for (const operation of [...this.saved]) {
      if (this.operations.size <= limit) return;
      const asset = this.operations.get(operation)?.asset_id;
      if (asset && this.assets.isHeld(asset)) continue;
      this.saved.delete(operation); this.operations.delete(operation); this.rawUsage.delete(operation);
      if (asset) this.generated.delete(asset);
    }
  }
  dispose(): void {
    this.disposed = true; for (const controller of this.controllers) controller.abort();
    for (const operation of this.operations.values()) this.assets.release('generated:' + operation.operation_id);
  }
}
