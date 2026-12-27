import { describe, expect, it } from 'vitest';
import { cachedClaudeModels, claudeInitializeModels, claudePickerModels, rememberClaudeModels, restoreClaudeModelInventory } from '../ClaudeModelInventory';
import { qualifyLatestReviewerModel } from '../../security/ApprovalReviewerModels';

const response = { type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: {
  account: { email: 'fake-person@example.invalid', token: 'synthetic-account-marker' },
  models: [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6',
    description: 'Balanced text model', supportedEffortLevels: ['low', 'high', 'synthetic-effort-marker'], account: 'discard-this' }],
} } };

describe('Claude model inventory', () => {
  it('projects only named model fields before storage and view messages', () => {
    const models = claudeInitializeModels(response, 'r1')!;
    expect(models).toEqual([{ id: 'sonnet', resolvedModel: 'claude-sonnet-5-6', name: 'Sonnet 5.6',
      description: 'Balanced text model', supportedEffortLevels: ['low', 'high'] }]);
    const cache = rememberClaudeModels([], { program: 'program', version: '2.1.358', models }, (a, b) => a === b);
    const message = claudePickerModels(models);
    expect(message).toEqual([{ id: 'sonnet', name: 'Sonnet - always the latest (now 5.6)' }]);
    expect(JSON.stringify({ cache, message })).not.toMatch(/fake-person|synthetic-|discard-this|account/);
    expect(claudeInitializeModels(response, 'other')).toBeUndefined();
  });

  it('selects exact program/version and keeps the last good result after failure', () => {
    const same = (a: string, b: string) => a === b;
    const models = claudeInitializeModels(response, 'r1')!;
    const old = { program: 'program', version: '2.1.358', models };
    let cache = restoreClaudeModelInventory([old]);
    cache = rememberClaudeModels(cache, { ...old, version: '2.1.359', models: [] }, same);
    expect(cachedClaudeModels(cache, 'program', '2.1.358', same)).toEqual(old);
    expect(cachedClaudeModels(cache, 'program', '2.1.359', same)).toBeUndefined();
    expect(cachedClaudeModels(cache, 'different', undefined, same)).toBeUndefined();
  });

  it('requires exact tested versions even when a new model is recommended', () => {
    const claude = { kind: 'claude-cli' as const, signedIn: true, models: claudeInitializeModels(response, 'r1')! };
    expect(qualifyLatestReviewerModel(claude, []))
      .toEqual({ newerUntested: { status: 'not-tested', modelId: 'claude-sonnet-5-6', label: 'Sonnet 5.6' } });
    expect(qualifyLatestReviewerModel({ kind: 'deepseek-flash', models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v4.1-flash' }] }, []))
      .toEqual({ newerUntested: { status: 'not-tested', modelId: 'deepseek-v4.1-flash', label: 'deepseek-v4.1-flash' } });
  });

  it('keeps the newest qualified pinned Sonnet through a newer alias on a signed-in CLI', () => {
    const inventory = { kind: 'claude-cli' as const, signedIn: true,
      models: [{ id: 'sonnet', resolvedModel: 'claude-sonnet-5-7', name: 'Sonnet 5.7' }] };
    const qualified = ['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-opus-9-9', 'sonnet'];
    const newerUntested = { status: 'not-tested', modelId: 'claude-sonnet-5-7', label: 'Sonnet 5.7' };
    expect(qualifyLatestReviewerModel(inventory, qualified)).toEqual({
      selected: { modelId: 'claude-sonnet-5-6', label: 'claude-sonnet-5-6' }, newerUntested,
    });
    expect(qualifyLatestReviewerModel({ ...inventory, signedIn: false }, qualified)).toEqual({ newerUntested });
    expect(qualifyLatestReviewerModel({ ...inventory, models: [] }, qualified)).toEqual({});
  });

  it('keeps the newest qualified Flash actually listed and reports a newer untested version separately', () => {
    const inventory = { kind: 'deepseek-flash' as const, models: [
      { id: 'deepseek-v4.2-flash', name: 'Flash 4.2' }, { id: 'deepseek-v4.1-flash', name: 'Flash 4.1' },
      { id: 'deepseek-v4-flash' }, { id: 'deepseek-v9-pro' },
    ] };
    const qualified = ['deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-v9-flash', 'deepseek-v9-pro'];
    expect(qualifyLatestReviewerModel(inventory, qualified)).toEqual({
      selected: { modelId: 'deepseek-v4.1-flash', label: 'Flash 4.1' },
      newerUntested: { status: 'not-tested', modelId: 'deepseek-v4.2-flash', label: 'Flash 4.2' },
    });
    expect(qualifyLatestReviewerModel(inventory, [...qualified, 'deepseek-v4.2-flash'])).toEqual({
      selected: { modelId: 'deepseek-v4.2-flash', label: 'Flash 4.2' },
    });
    expect(qualifyLatestReviewerModel({ ...inventory, models: [] }, qualified)).toEqual({});
  });
});
