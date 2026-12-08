/**
 * v0.9.111 (slice C1, design §5.1): the reserved Codex native image binding. It decodes for a Codex member only, is
 * never a transcription choice, and never reaches an HTTP image route: no profile default, no other API model.
 */
import { describe, expect, it } from 'vitest';
import {
  CODEX_NATIVE_IMAGE_BINDING, effectiveMediaModel, isCodexNativeImageBinding, parseAgentMediaModels, resolveImageSelection,
} from '../MediaModelSelection';
import { ImageConnectionRegistry, ImageOperationFailure, UNODE_IMAGE_MODEL } from '../../image/ImageConnectionRegistry';
import { UNODE_DEFAULT_BASE_URL } from '../../backend/openAICompatBaseUrl';
import { nativeImageOfferReason } from '../../image/NativeImageQualification';

const NATIVE = { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' };

describe('the reserved Codex native image binding', () => {
  it('is exactly the one pair, and decodes to codex-native for a Codex member only', () => {
    expect(CODEX_NATIVE_IMAGE_BINDING).toEqual(NATIVE);
    expect(isCodexNativeImageBinding(NATIVE)).toBe(true);
    for (const near of [{ connectionId: 'codex-cli', modelId: 'gpt-image-2' }, { connectionId: 'unode', modelId: NATIVE.modelId },
      { ...NATIVE, extra: 1 }, 'off', 'inherit', undefined]) {
      expect(isCodexNativeImageBinding(near)).toBe(false);
    }
    expect(resolveImageSelection(NATIVE, 'codex')).toEqual({ kind: 'codex-native', version: 1 });
    expect(resolveImageSelection(NATIVE, 'openai-compat')).toEqual({ kind: 'codex-native-not-applicable' });
    expect(resolveImageSelection('off', 'codex')).toBe('off');
    expect(resolveImageSelection({ connectionId: 'unode', modelId: 'gpt-image-2' }, 'codex')).toEqual({ connectionId: 'unode', modelId: 'gpt-image-2' });
  });

  it('is kept as an image choice and refused as a transcription choice', () => {
    expect(parseAgentMediaModels({ imageGeneration: NATIVE })).toEqual({ imageGeneration: NATIVE });
    expect(parseAgentMediaModels({ transcription: NATIVE })).toBeUndefined();
    expect(parseAgentMediaModels({ imageGeneration: NATIVE, transcription: 'off' })).toEqual({ imageGeneration: NATIVE, transcription: 'off' });
  });

  it('never captures an HTTP image route, not even the profile default that would otherwise apply', () => {
    const unode = { availability: 'available', authKind: 'api-key', backendKind: 'openai-compat', revision: 1, apiKeySecretName: 'unode-key',
      presentation: { endpointDefault: UNODE_DEFAULT_BASE_URL, displayName: 'Unode' } };
    const resolver = { connectionProfile: (id: string) => (id === 'unode' ? unode : undefined) } as never;
    let choice: unknown = NATIVE;
    const registry = new ImageConnectionRegistry(() => resolver, () => 'unode', () => choice as never, () => UNODE_IMAGE_MODEL);
    expect(() => registry.capture('dev')).toThrow(ImageOperationFailure);
    expect(() => registry.capture('dev')).toThrow('image-native-unavailable');
    // The same member on Inherit gets the profile default: the default exists, and the native choice did not use it.
    choice = 'inherit';
    expect(registry.capture('dev')).toMatchObject({ connectionId: 'unode', modelId: UNODE_IMAGE_MODEL });
    expect(effectiveMediaModel('off', { connectionId: 'unode', modelId: UNODE_IMAGE_MODEL })).toBeUndefined();
  });

  it('says why it cannot run: no Codex version is qualified in this release, and nothing falls back to an API', () => {
    expect(nativeImageOfferReason()).toBe('no Codex version has passed UnodeAi’s native image checks yet. To use it with your Codex version, turn native image generation on below.');
  });
});
