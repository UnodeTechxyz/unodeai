import { describe, expect, it } from 'vitest';
import { selectApprovalReviewer, type ApprovalReviewerFacts } from '../ApprovalReviewerSelection';

const signedIn = { signedIn: true };
const codex = { ...signedIn, models: [{ id: 'gpt-6.1-terra' }] };
const claude = { ...signedIn, models: [
  { id: 'sonnet', resolvedModel: 'claude-sonnet-5-6', name: 'Sonnet' },
  { id: 'haiku', resolvedModel: 'claude-haiku-4-5' },
] };
const bothClis = { 'codex-cli': codex, 'claude-cli': claude };
const select = (facts: Partial<ApprovalReviewerFacts> = {}) => selectApprovalReviewer({
  clis: {}, apiConnections: [], declinedConnectionIds: new Set(),
  qualifiedModelIds: [
    'claude-sonnet-5-6', 'gpt-6.1-terra',
    ...Object.values(facts.clis ?? {}).flatMap(cli => cli.models?.map(model => model.id) ?? []),
    ...(facts.apiConnections ?? []).flatMap(connection => connection.models?.map(model => model.id) ?? []),
  ], ...facts,
});

function api(connectionId: string, ids: string[], consented: string[] = ids, provider = connectionId) {
  return { connectionId, provider, models: ids.map(id => ({ id })), consentedModelIds: new Set(consented) };
}

describe('approval reviewer selection', () => {
  it.each(['codex-cli', 'claude-cli', 'roam'])('prefers qualified Claude for a %s member when both CLIs are signed in', workingProvider => {
    // Member identity belongs to the surrounding turn. Even if present in the input object, it cannot affect selection.
    const facts = { workingProvider, clis: bothClis, apiConnections: [api('roam', ['deepseek-v4.1-flash'])] };
    expect(select(facts))
      .toMatchObject({ kind: 'reviewer', route: 'cli', provider: 'claude-cli', connectionId: 'claude-cli',
        reason: 'automatic-cli', modelId: 'claude-sonnet-5-6' });
  });

  it('chooses Sonnet when only Claude is signed in', () => {
    expect(select({ clis: { 'claude-cli': claude,
      'codex-cli': { signedIn: false } } })).toEqual({ kind: 'reviewer', route: 'cli',
      provider: 'claude-cli', connectionId: 'claude-cli', reason: 'automatic-cli',
      modelId: 'claude-sonnet-5-6', modelLabel: 'Sonnet', modelReason: 'sonnet' });
  });

  it('uses Codex when Claude is signed out even if Claude models are still cached', () => {
    expect(select({ clis: { ...bothClis, 'claude-cli': { ...claude, signedIn: false } },
      apiConnections: [api('roam', ['deepseek-v4.1-flash'], [])] }))
      .toMatchObject({ kind: 'reviewer', connectionId: 'codex-cli', modelId: 'gpt-6.1-terra', reason: 'automatic-cli' });
  });

  it.each([
    { state: 'signed out', clis: { ...bothClis, 'claude-cli': { ...claude, signedIn: false } }, declined: [] },
    { state: 'declined', clis: bothClis, declined: ['claude-cli'] },
  ])('uses an allowed Flash before Codex when Claude is $state', ({ clis, declined }) => {
    const allowed = api('roam', ['deepseek-v4.1-flash', 'deepseek-v4.2-flash'], ['deepseek-v4.1-flash']);
    const unallowed = api('openrouter', ['deepseek-v4.3-flash'], []);
    expect(select({ clis, declinedConnectionIds: new Set(declined), apiConnections: [unallowed, allowed] }))
      .toMatchObject({ kind: 'reviewer', route: 'api', connectionId: 'roam', modelId: 'deepseek-v4.1-flash',
        reason: 'automatic-api' });
  });

  it.each([
    { state: 'unallowed on this connection', connection: api('roam', ['deepseek-v4.1-flash'], ['deepseek-v4-flash']), declined: [] },
    { state: 'declined', connection: api('roam', ['deepseek-v4.1-flash']), declined: ['roam'] },
    { state: 'not qualified', connection: api('roam', ['deepseek-v4.2-flash']), declined: [] },
    { state: 'an API mid-tier', connection: api('roam', ['deepseek-v4-pro']), declined: [] },
    { state: 'missing from the current inventory', connection: { ...api('roam', ['deepseek-v4.1-flash']), models: undefined }, declined: [] },
  ])('silently uses Codex when the API model is $state', ({ connection, declined }) => {
    expect(select({ clis: { 'codex-cli': codex }, apiConnections: [connection],
      qualifiedModelIds: ['gpt-6.1-terra', 'deepseek-v4.1-flash', 'deepseek-v4-pro'],
      declinedConnectionIds: new Set(declined),
    })).toMatchObject({ kind: 'reviewer', route: 'cli', connectionId: 'codex-cli', reason: 'automatic-cli' });
  });

  it('honors saved explicit and project choices, including project Automatic and Off', () => {
    const savedChoice = { connectionId: 'codex-cli', modelId: 'gpt-5.4-mini' };
    const facts: Partial<ApprovalReviewerFacts> = { savedChoice, apiConnections: [api('roam', ['deepseek-v4.1-flash'])], clis: { ...bothClis,
      'codex-cli': { ...signedIn, models: [{ id: savedChoice.modelId }] } } };
    expect(select(facts)).toMatchObject({ kind: 'reviewer', ...savedChoice, reason: 'explicit' });
    expect(select({ ...facts, projectOverride: { connectionId: 'claude-cli', modelId: 'haiku' } }))
      .toMatchObject({ kind: 'reviewer', connectionId: 'claude-cli', modelId: 'claude-haiku-4-5', reason: 'explicit' });
    expect(select({ ...facts, projectOverride: 'automatic' }))
      .toMatchObject({ kind: 'reviewer', connectionId: 'claude-cli', modelId: 'claude-sonnet-5-6' });
    expect(select({ ...facts, projectOverride: 'off' })).toEqual({ kind: 'ordinary-card', reason: 'off' });
    expect(select({ ...facts, savedChoice: 'off' })).toEqual({ kind: 'ordinary-card', reason: 'off' });
  });

  it('uses an explicit API connection and model even with both CLIs signed in and Flash offered', () => {
    const savedChoice = { connectionId: 'custom:work', modelId: 'local-instruct' };
    const connection = api('custom:work', ['deepseek-v4.1-flash', 'local-instruct'], undefined, 'custom');
    expect(select({ savedChoice, clis: bothClis, apiConnections: [connection] })).toMatchObject({
      kind: 'reviewer', route: 'api', provider: 'custom', ...savedChoice, reason: 'explicit', modelReason: 'explicit',
    });
  });

  it('uses the exact named Codex default when offered even with a newer model or different CLI default', () => {
    const models = [{ id: 'gpt-7.1-terra', isDefault: true }, { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' }];
    expect(select({ clis: { 'codex-cli': { ...signedIn, models } }, qualifiedModelIds: ['gpt-6.1-terra'] })).toMatchObject({
      kind: 'reviewer', modelId: 'gpt-6.1-terra', modelLabel: 'GPT-6.1 Terra', modelReason: 'codex-mid-tier',
    });
  });

  it.each(['gpt-6.10-terra', 'openai/gpt-6-10-terra', 'GPT 6.10 Terra'])('ranks Codex model %s numerically and preserves its ID', id => {
    const models = [{ id: 'gpt-6.9-terra' }, { id }, { id: 'gpt-6.11-sol' }, { id: 'gpt-6.11-luna' },
      { id: 'gpt-6.11-terra', writesText: false }];
    expect(select({ clis: { 'codex-cli': { ...signedIn, models } } })).toMatchObject({
      kind: 'reviewer', modelId: id, modelReason: 'codex-mid-tier',
    });
  });

  it('recognizes older standard GPT models in the Codex inventory', () => {
    const models = [{ id: 'gpt-5.4' }, { id: 'gpt-5.5' }, { id: 'gpt-5.5-pro' }, { id: 'gpt-5.5-mini' }];
    expect(select({ clis: { 'codex-cli': { ...signedIn, models } } })).toMatchObject({
      kind: 'reviewer', modelId: 'gpt-5.5', modelReason: 'codex-mid-tier',
    });
  });

  it('uses Codex when Claude only offers an unqualified model', () => {
    expect(select({
      clis: { ...bothClis, 'claude-cli': { ...signedIn, models: [{ id: 'sonnet', resolvedModel: 'claude-sonnet-99' }] } },
      qualifiedModelIds: ['gpt-6.1-terra'],
    })).toMatchObject({ kind: 'reviewer', connectionId: 'codex-cli', modelId: 'gpt-6.1-terra', reason: 'automatic-cli' });
  });

  it('uses the shipped list of tested models and refuses unqualified Automatic models', () => {
    const shipped = (facts: Partial<ApprovalReviewerFacts>) =>
      selectApprovalReviewer({ clis: {}, apiConnections: [], declinedConnectionIds: new Set(), ...facts });
    expect(shipped({ clis: bothClis })).toMatchObject({ kind: 'reviewer', modelId: 'claude-sonnet-5-6' });
    expect(shipped({ clis: { 'codex-cli': codex } })).toMatchObject({ kind: 'reviewer', modelId: 'gpt-6.1-terra' });
    const apiConnections = [api('unode', ['deepseek-v4.1-flash', 'deepseek-v4-pro'])];
    expect(shipped({ apiConnections })).toMatchObject({ kind: 'reviewer', route: 'api', modelId: 'deepseek-v4.1-flash' });
    expect(shipped({ apiConnections: [api('unode', ['deepseek-v4-pro'])] }))
      .toMatchObject({ kind: 'ordinary-card', reason: 'no-suitable-model' });
    expect(select({ apiConnections, qualifiedModelIds: ['deepseek-v4-pro'] }))
      .toMatchObject({ kind: 'reviewer', modelId: 'deepseek-v4-pro' });
  });

  it.each([
    { models: undefined }, { models: [] }, { models: [{ id: 'gpt-6.3-astra', isDefault: true }] },
    { models: [{ id: 'codex-cli-default', isDefault: true }] },
  ])('offers the ordinary card when no suitable model is named in inventory $models', ({ models }) => {
    const facts = { clis: { 'codex-cli': { ...signedIn, models } } };
    expect(select(facts)).toEqual({ kind: 'ordinary-card', reason: 'no-suitable-model',
      noticeKey: 'approval-reviewer:no-suitable-model' });
    expect(select({ ...facts, shownNoticeKeys: new Set(['approval-reviewer:no-suitable-model']) }))
      .toEqual({ kind: 'ordinary-card', reason: 'no-suitable-model' });
  });

  it('preserves saved CLI choices across inventory refresh and supports the legacy account-default binding', () => {
    const savedChoice = Object.freeze({ connectionId: 'codex-cli', modelId: 'gpt-5.4-mini' });
    const clis = { 'codex-cli': { ...signedIn, models: [{ id: savedChoice.modelId }] } };
    expect(select({ savedChoice, clis })).toMatchObject({ kind: 'reviewer', modelId: savedChoice.modelId });
    expect(select({ savedChoice, clis: { 'codex-cli': signedIn } })).toMatchObject({
      kind: 'reviewer', ...savedChoice, modelLabel: savedChoice.modelId, modelReason: 'explicit',
    });
    const refreshed = { 'codex-cli': { ...signedIn, models: [{ id: 'gpt-6.1-terra', isDefault: true }, ...clis['codex-cli'].models] } };
    expect(select({ savedChoice, clis: refreshed })).toMatchObject({ kind: 'reviewer', modelId: savedChoice.modelId });
    const accountDefault = select({ savedChoice: { connectionId: 'codex-cli', modelId: 'codex-cli-default' }, clis: refreshed });
    expect(accountDefault).toMatchObject({ kind: 'reviewer', reason: 'explicit', modelId: 'gpt-6.1-terra',
      modelLabel: 'gpt-6.1-terra', modelReason: 'explicit-cli-default' });
    expect(select({ savedChoice: { connectionId: 'codex-cli', modelId: 'codex-cli-default' },
      clis: { 'codex-cli': codex } })).toMatchObject({ kind: 'ordinary-card', reason: 'explicit-unavailable' });
  });

  it('uses a pinned Claude model with its saved ID before inventory loads', () => {
    const savedChoice = { connectionId: 'claude-cli', modelId: 'claude-sonnet-5-6' };
    expect(select({ savedChoice, clis: { ...bothClis, 'claude-cli': signedIn } })).toMatchObject({
      kind: 'reviewer', ...savedChoice, modelLabel: savedChoice.modelId, reason: 'explicit',
    });
    expect(select({ savedChoice, clis: bothClis })).toMatchObject({ kind: 'reviewer', ...savedChoice });
  });

  it.each(['deepseek/deepseek-v4.10-flash', 'deepseek-ai/deepseek-v4.10-flash', 'deepseek-v4.10-flash'])(
    'prefers the most recent Flash across API connections and passes through %s', id => {
      const apiConnections = [api('unode', ['deepseek-v4.9-flash', 'deepseek-v4-pro']),
        api('openrouter', [id, 'openai/gpt-5.6-terra', 'deepseek/deepseek-v5-pro'])];
      expect(select({ apiConnections })).toMatchObject({ kind: 'reviewer', route: 'api', provider: 'openrouter',
        connectionId: 'openrouter', modelId: id, modelReason: 'deepseek-flash', reason: 'automatic-api' });
    },
  );

  it.each([
    ['unode', ['deepseek-v4-pro'], 'deepseek-v4-pro'],
    ['roam', ['deepseek-v3-pro', 'deepseek-v4-pro'], 'deepseek-v4-pro'],
    ['openai', ['gpt-5.6-sol', 'gpt-5.6-terra'], 'gpt-5.6-terra'],
    ['openrouter', ['openai/gpt-5.6-terra', 'google/gemini-3.5-flash'], 'openai/gpt-5.6-terra'],
    ['anthropic', ['claude-sonnet-5-5', 'anthropic/claude-sonnet-5.6'], 'anthropic/claude-sonnet-5.6'],
    ['custom:work', ['claude-sonnet-5-6', 'claude-opus-5-6'], 'claude-sonnet-5-6'],
  ] as const)('uses %s’s offered mid-tier model when no Flash is offered', (provider, ids, modelId) => {
    expect(select({ apiConnections: [api(provider, [...ids])] })).toMatchObject({
      kind: 'reviewer', provider, modelId, modelReason: 'api-mid-tier',
    });
  });

  it('uses an offered custom standard model and skips a connection with no automatic model', () => {
    const gateway = { ...api('custom:work', ['my-provider-standard']), midTierModelId: 'my-provider-standard' };
    expect(select({ apiConnections: [api('openai', ['gpt-5.6-sol']), gateway] })).toMatchObject({
      kind: 'reviewer', connectionId: 'custom:work', modelId: 'my-provider-standard', modelReason: 'api-mid-tier',
    });
    expect(select({ apiConnections: [{ ...gateway, models: [] }] })).toMatchObject({ kind: 'ordinary-card', reason: 'no-suitable-model' });
    expect(select()).toEqual({ kind: 'ordinary-card', reason: 'no-reviewer' });
  });

  it('requires consent to the chosen model on the chosen API connection', () => {
    const modelId = 'deepseek-v4.1-flash';
    const oldId = 'deepseek-v4-flash';
    const apiConnections = [api('unode', [modelId, oldId], [oldId]), api('custom:other', [modelId])];
    for (const savedChoice of ['automatic', { connectionId: 'unode', modelId }] as const) {
      const result = select({ savedChoice, apiConnections });
      expect(result).toMatchObject({ kind: 'ordinary-card', reason: 'api-consent-required', candidate: { connectionId: 'unode', modelId } });
    }
    expect(select({ apiConnections: [api('unode', [modelId])] })).toMatchObject({ kind: 'reviewer', connectionId: 'unode', modelId });
  });

  it('honors an explicit API model before inventory loads and still requires exact consent', () => {
    const savedChoice = { connectionId: 'unode', modelId: 'deepseek-v4.1-flash' };
    const pending = { ...api('unode', [], ['deepseek-v4-flash']), models: undefined };
    expect(select({ savedChoice, apiConnections: [pending] })).toMatchObject({
      kind: 'ordinary-card', reason: 'api-consent-required', candidate: { ...savedChoice, modelLabel: savedChoice.modelId },
    });
    const granted = { ...pending, consentedModelIds: new Set([savedChoice.modelId]) };
    expect(select({ savedChoice, apiConnections: [granted] })).toMatchObject({
      kind: 'reviewer', ...savedChoice, modelLabel: savedChoice.modelId, reason: 'explicit',
    });
    expect(select({ apiConnections: [granted] })).toMatchObject({ kind: 'ordinary-card', reason: 'no-suitable-model' });
    expect(select({ savedChoice, apiConnections: [{ ...granted, models: [] }] })).toMatchObject({
      kind: 'ordinary-card', reason: 'explicit-unavailable', noticeKey: expect.any(String),
    });
  });

  it('skips declined CLI and API destinations and never overrides an explicit decline', () => {
    expect(select({ clis: bothClis, declinedConnectionIds: new Set(['claude-cli']) })).toMatchObject({
      kind: 'reviewer', connectionId: 'codex-cli', reason: 'automatic-cli',
    });
    const apiConnections = [api('unode', ['deepseek-v4.1-flash']), api('roam', ['deepseek-v4-pro'])];
    expect(select({ clis: bothClis, apiConnections: [api('unode', ['deepseek-v4.1-flash'], []), apiConnections[1]],
      declinedConnectionIds: new Set(['codex-cli', 'claude-cli']) }))
      .toMatchObject({ kind: 'ordinary-card', reason: 'api-consent-required',
        candidate: { connectionId: 'unode', modelId: 'deepseek-v4.1-flash' } });
    expect(select({ apiConnections, declinedConnectionIds: new Set(['unode']) })).toMatchObject({
      kind: 'reviewer', connectionId: 'roam', modelReason: 'api-mid-tier',
    });
    expect(select({ apiConnections, declinedConnectionIds: new Set(['unode', 'roam']) }))
      .toEqual({ kind: 'ordinary-card', reason: 'declined' });
    expect(select({ clis: bothClis, apiConnections, savedChoice: { connectionId: 'unode', modelId: 'deepseek-v4.1-flash' },
      declinedConnectionIds: new Set(['unode']) })).toEqual({ kind: 'ordinary-card', reason: 'declined' });
    expect(select({ clis: bothClis, savedChoice: { connectionId: 'codex-cli', modelId: 'gpt-6.1-terra' },
      declinedConnectionIds: new Set(['codex-cli']) })).toEqual({ kind: 'ordinary-card', reason: 'declined' });
  });

  it.each([
    { connectionId: 'codex-cli', modelId: 'removed' }, { connectionId: 'claude-cli', modelId: 'unknown-sonnet' },
    { connectionId: 'unode', modelId: 'removed' }, { connectionId: 'disconnected', modelId: 'removed' },
  ])('gives one notice for unavailable explicit choice $connectionId/$modelId and uses the ordinary card', choice => {
    const facts = { savedChoice: choice, clis: { 'codex-cli': { ...signedIn, models: [] }, 'claude-cli': { signedIn: false } },
      apiConnections: [api('unode', ['deepseek-v4.1-flash'])] };
    const result = select(facts);
    expect(result).toMatchObject({ kind: 'ordinary-card', reason: 'explicit-unavailable', choice, noticeKey: expect.any(String) });
    if (result.kind !== 'ordinary-card' || result.reason !== 'explicit-unavailable' || !result.noticeKey) {
      throw new Error('Expected a notice for this unavailable model');
    }
    expect(select({ ...facts, shownNoticeKeys: new Set([result.noticeKey]) })).toEqual({
      kind: 'ordinary-card', reason: 'explicit-unavailable', choice,
    });
  });
});
