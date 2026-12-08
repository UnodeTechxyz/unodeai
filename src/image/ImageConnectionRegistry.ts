import type { ConnectionResolver } from '../routes/ConnectionRegistry';
import { MediaCapabilityAuthority, OFFICIAL_IMAGE_ENDPOINT, OFFICIAL_IMAGE_MODEL, UNODE_IMAGE_PRESET_MODEL,
  type ImageOperationContract } from '../media/MediaCapabilityAuthority';
import { effectiveMediaModel, isCodexNativeImageBinding, type MediaSelection } from '../models/MediaModelSelection';
import { UNODE_DEFAULT_BASE_URL } from '../backend/openAICompatBaseUrl';

export const IMAGE_MODEL = OFFICIAL_IMAGE_MODEL;
export const UNODE_IMAGE_MODEL = UNODE_IMAGE_PRESET_MODEL;
export const IMAGE_ENDPOINT = OFFICIAL_IMAGE_ENDPOINT;
/** Exact image model ID on the selected connection. */
export type SupportedImageModel = string;
export class ImageOperationFailure extends Error {
  constructor(readonly code: string) { super(code); }
}
export interface ImageConnection {
  capability: 'image-generation';
  connectionId: string; revision: number; endpointBase: string; secretName: string; epoch: string;
  agentId?: string;
  modelId: SupportedImageModel;
  /** v0.9.111: how this model generates, from the one media contract accessor; part of the captured identity. */
  contract: ImageOperationContract;
  contractRevision: number;
  contractSource: 'built-in' | 'user-declared' | 'standard';
}
/** Capability selection references the central connection identity; it owns no accounts or credentials. */
export class ImageConnectionRegistry {
  private epoch = 0;
  private readonly profileEpochs = new Map<string, number>();
  private readonly memberEpochs = new Map<string, number>();
  private readonly pending = new Map<AbortController, ImageConnection>();
  private readonly authority: MediaCapabilityAuthority;
  constructor(
    private readonly resolver: () => ConnectionResolver,
    private readonly selected: () => string | undefined,
    private readonly memberSelection: (agentId: string) => MediaSelection | undefined = () => undefined,
    private readonly defaultModel: () => string | undefined = () => IMAGE_MODEL,
    /** Without a store, use built-in presets and the standard request shape. */
    authority?: MediaCapabilityAuthority,
  ) {
    this.authority = authority ?? new MediaCapabilityAuthority({ get: () => undefined, update: async () => undefined }, resolver, UNODE_DEFAULT_BASE_URL);
  }
  supports(connectionId: string): boolean {
    return !!this.authority.liveProfile(connectionId)?.profile.apiKeySecretName;
  }
  /** The built-in image model a connection offers, if any (the preset its endpoint names). */
  modelForConnection(connectionId: string): SupportedImageModel | undefined {
    return this.authority.presetModel(connectionId, 'imageGeneration');
  }
  /** Whether an image request can be formed for this selection. */
  supportsModel(connectionId: string, modelId: string): boolean {
    return this.authority.resolveForRequest(connectionId, modelId, 'imageGeneration') !== undefined;
  }
  /** v0.9.111: the image models a connection offers now, built-in first. */
  modelsForConnection(connectionId: string): string[] {
    return this.authority.list(connectionId).filter(entry => entry.operation === 'imageGeneration').map(entry => entry.modelId);
  }
  private resolve(connectionId: string, modelId: string) {
    const resolved = this.authority.resolveForRequest(connectionId, modelId, 'imageGeneration');
    return resolved && resolved.contract.apiStyle === 'openai-image-json'
      ? { profile: resolved.profile, endpointBase: resolved.endpointBase, modelId, contract: resolved.contract,
        contractRevision: resolved.contractRevision, contractSource: resolved.source }
      : undefined;
  }
  capture(agentId?: string): ImageConnection {
    const member = agentId ? this.memberSelection(agentId) : undefined;
    // v0.9.111 (design §5.1/5.2): a member that chose Codex native image generation never gets an HTTP image route,
    // neither the profile default nor any other. No Codex runtime is qualified for it yet, so it has none.
    if (isCodexNativeImageBinding(member)) throw new ImageOperationFailure('image-native-unavailable');
    const id = this.selected();
    const modelId = this.defaultModel();
    const model = effectiveMediaModel(member,
      id && modelId ? { connectionId: id, modelId } : undefined);
    if (!model) throw new ImageOperationFailure('image-connection-not-selected');
    const route = this.resolve(model.connectionId, model.modelId);
    if (!route) throw new ImageOperationFailure('image-endpoint-not-implemented');
    const { profile, endpointBase, modelId: selectedModel, contract, contractRevision, contractSource } = route;
    if (!profile.apiKeySecretName) throw new ImageOperationFailure('image-key-not-configured');
    return {
      capability: 'image-generation', connectionId: model.connectionId, modelId: selectedModel, contract, contractRevision, contractSource,
      revision: profile.revision, endpointBase, secretName: profile.apiKeySecretName,
      ...(agentId ? { agentId } : {}),
      epoch: `${this.epoch}:${this.profileEpochs.get(model.connectionId) ?? 0}:${agentId ? this.memberEpochs.get(agentId) ?? 0 : 0}`,
    };
  }
  check(expected: ImageConnection): void {
    const current = this.capture(expected.agentId);
    if (Object.keys(expected).some(key => key === 'contract'
      ? JSON.stringify(expected.contract) !== JSON.stringify(current.contract)
      : expected[key as keyof ImageConnection] !== current[key as keyof ImageConnection])) {
      throw new ImageOperationFailure('image-connection-changed');
    }
  }
  watch(expected: ImageConnection, controller: AbortController): () => void {
    this.check(expected); this.pending.set(controller, expected);
    return () => this.pending.delete(controller);
  }
  /** Called synchronously on selection, credential, registry and egress changes, before another effect starts. */
  invalidate(connectionId?: string): void {
    if (connectionId) this.profileEpochs.set(connectionId, (this.profileEpochs.get(connectionId) ?? 0) + 1); else this.epoch++;
    for (const [controller, expected] of this.pending) if (!connectionId || expected.connectionId === connectionId) controller.abort();
  }
  refresh(): void { for (const [controller, expected] of this.pending) { try { this.check(expected); } catch { controller.abort(); } } }
  /**
   * v0.9.111 (design R7 §5.2 A): the member's native image selection epoch, or undefined when the member did not choose
   * Codex native. The epoch changes with any image configuration or member selection change.
   */
  nativeSelectionEpoch(agentId: string): string | undefined {
    if (!isCodexNativeImageBinding(this.memberSelection(agentId))) return undefined;
    return `native:${this.epoch}:${this.memberEpochs.get(agentId) ?? 0}`;
  }
  invalidateMember(agentId: string): void {
    this.memberEpochs.set(agentId, (this.memberEpochs.get(agentId) ?? 0) + 1);
    for (const [controller, expected] of this.pending) if (expected.agentId === agentId) controller.abort();
  }
  dispose(): void { this.invalidate(); }
}
