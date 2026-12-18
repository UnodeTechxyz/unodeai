import { describe, expect, it } from 'vitest';
import type { AgentConfig } from '../../types';
import { overlayRecoveredMemberChoices } from '../rosterRecoveryChoices';

const member = (id: string, extra: Partial<AgentConfig> = {}): AgentConfig => ({ id, name: id, ...extra } as AgentConfig);
const API = { connectionId: 'openai', modelId: 'gpt-image-2' };
const OTHER = { connectionId: 'custom-gateway', modelId: 'paid-image-model' };

describe('the team-file recovery reload takes media choices from this window, never from the file', () => {
  it('keeps an explicit model chosen in this window that the file does not hold (Owner, 2026-11-27)', () => {
    const [recovered] = overlayRecoveredMemberChoices([member('a')], [member('a')], [member('a', { mediaModels: { imageGeneration: API } })]);
    expect(recovered.mediaModels).toEqual({ imageGeneration: API });
  });

  it('does not take a model, Off or a search setting from the file', () => {
    const file = member('a', { mediaModels: { imageGeneration: OTHER, transcription: 'inherit' }, publicSearch: 'inherit' });
    const [kept] = overlayRecoveredMemberChoices([file], [], [member('a', { mediaModels: { imageGeneration: API } })]);
    expect(kept.mediaModels).toEqual({ imageGeneration: API });
    expect(kept).not.toHaveProperty('publicSearch');
    const [unknown] = overlayRecoveredMemberChoices([member('new', { mediaModels: { imageGeneration: OTHER }, publicSearch: 'off' })], [], []);
    expect(unknown).not.toHaveProperty('mediaModels');
    expect(unknown).not.toHaveProperty('publicSearch');
  });

  // v0.9.111 (design §5.1): a failed team switch's recovery reload carries the Codex native choice as it carries a
  // model: from this window's member, never from the file, and never as Inherit or the profile default.
  it('carries the Codex native image choice from this window, and never takes it from the file', () => {
    const NATIVE = { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' };
    const [kept] = overlayRecoveredMemberChoices([member('a')], [], [member('a', { mediaModels: { imageGeneration: NATIVE } })]);
    expect(kept.mediaModels).toEqual({ imageGeneration: NATIVE });
    const [saved] = overlayRecoveredMemberChoices([member('a')], [member('a', { mediaModels: { imageGeneration: NATIVE, transcription: 'off' } })], []);
    expect(saved.mediaModels).toEqual({ imageGeneration: NATIVE, transcription: 'off' });
    const [fromFile] = overlayRecoveredMemberChoices([member('a', { mediaModels: { imageGeneration: NATIVE } })], [], []);
    expect(fromFile).not.toHaveProperty('mediaModels');
  });

  it('keeps Off from either roster, over a model chosen in the other', () => {
    const [recovered] = overlayRecoveredMemberChoices([member('a')],
      [member('a', { mediaModels: { transcription: 'off' }, publicSearch: 'off' })],
      [member('a', { mediaModels: { imageGeneration: 'off', transcription: API }, publicSearch: 'inherit' })]);
    expect(recovered.mediaModels).toEqual({ imageGeneration: 'off', transcription: 'off' });
    expect(recovered.publicSearch).toBe('off');
  });

  it('takes the running member over the saved one, and the saved one for a member that is not running', () => {
    const [running, stopped] = overlayRecoveredMemberChoices([member('a'), member('b')],
      [member('a', { mediaModels: { imageGeneration: OTHER } }), member('b', { mediaModels: { transcription: API } })],
      [member('a', { mediaModels: { imageGeneration: 'inherit' } })]);
    expect(running.mediaModels).toEqual({ imageGeneration: 'inherit' });
    expect(stopped.mediaModels).toEqual({ transcription: API });
  });

  it('turns a selection it cannot read into Off', () => {
    const broken = member('a', { mediaModels: { imageGeneration: { connectionId: ' ', modelId: 'x' } as never } });
    const [recovered] = overlayRecoveredMemberChoices([member('a')], [], [broken]);
    expect(recovered.mediaModels).toEqual({ imageGeneration: 'off' });
  });

  it('keeps Claude subagents Off from either a host roster or the project restriction', () => {
    expect(overlayRecoveredMemberChoices([member('a')], [member('a', { disableNativeSubagents: true })], [])[0].disableNativeSubagents).toBe(true);
    expect(overlayRecoveredMemberChoices([member('a', { disableNativeSubagents: true })], [member('a', { disableNativeSubagents: false })], [])[0].disableNativeSubagents).toBe(true);
  });

  it('copies a model rather than sharing the roster object', () => {
    const live = member('a', { mediaModels: { imageGeneration: { ...API } } });
    const [recovered] = overlayRecoveredMemberChoices([member('a')], [], [live]);
    expect(recovered.mediaModels!.imageGeneration).not.toBe(live.mediaModels!.imageGeneration);
  });
});
