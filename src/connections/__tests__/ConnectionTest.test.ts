import { describe, expect, it, vi } from 'vitest';
import { consentGatedFetch, EgressNotConsentedError } from '../../models/LivePriceService';
import { ConnectionResolver, EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from '../../routes/__tests__/customGatewayFixture';
import { testApiKeyConnection } from '../ConnectionTest';

const jsonResponse = {
  ok: true,
  status: 200,
  text: async () => '{"data":[]}',
};
const catalogUrl = 'https://www.unodetech.xyz/v1/models';
const firstPartyId = '20261214123456789012345Abc12345';

describe('testApiKeyConnection', () => {
  it.each([
    ['OpenAI', 'https://api.openai.com/v1', { data: [{ id: 'gpt-fixture' }] }],
    ['Anthropic compatible', 'https://api.anthropic.com/v1', { data: [{ id: 'claude-fixture' }] }],
    ['Gemini compatible', 'https://generativelanguage.googleapis.com/v1beta/openai', { models: [{ id: 'gemini-fixture' }] }],
    ['custom', 'https://gateway.example/v1', ['fixture-model']],
    ['local HTTPS', 'https://localhost:8443/v1', { models: ['local-model'] }],
    ['empty', 'https://gateway.example/v1', { data: [] }],
    ['duplicates and invalid rows', 'https://gateway.example/v1', { data: ['fixture-model', { id: 'fixture-model' }, {}] }],
    ['null error', 'https://gateway.example/v1', { error: null, data: [{ id: 'fixture-model' }] }],
  ])('accepts the existing catalog shape for %s', async (_name, endpoint, body) => {
    const metadataFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }));
    await expect(testApiKeyConnection(CUSTOM_GATEWAY_ID, {
      resolver: customGatewayResolver({ endpoint }),
      getSecret: async () => 'fixture-key',
      ensureConsent: async () => {},
      metadataFetch,
    })).resolves.toEqual({ connectionId: CUSTOM_GATEWAY_ID, displayName: 'Fixture Gateway', modelCount: _name === 'empty' ? 0 : 1 });
    expect(metadataFetch).toHaveBeenCalledOnce();
  });

  it.each([
    { error: { message: 'fixture-private-body' } },
    { error: { message: 'fixture-private-body' }, data: [{ id: 'fixture-model' }] },
    { status: 'fixture-private-body' },
    { data: 'fixture-private-body' },
    { models: {} },
    { data: [null, {}, ''] },
    null,
    'fixture-private-body',
  ])('rejects unexpected JSON without reflecting its body (%j)', async (body) => {
    const metadataFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }));
    await expect(testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret: async () => 'fixture-key',
      ensureConsent: async () => {},
      metadataFetch,
    })).rejects.toThrow(/^Unode returned an unexpected model-catalog response\.$/);
    expect(metadataFetch).toHaveBeenCalledOnce();
  });

  it("uses a built-in connection's own registry endpoint and secret", async () => {
    const getSecret = vi.fn(async (secretRef: string) => secretRef === 'UNODE_API_KEY' ? 'unode-owned-key' : undefined);
    const ensureConsent = vi.fn(async () => {});
    const metadataFetch = vi.fn(async () => jsonResponse);

    const result = await testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret,
      ensureConsent,
      metadataFetch,
    });

    expect(result).toEqual({ connectionId: 'unode', displayName: 'Unode', modelCount: 0 });
    expect(getSecret).toHaveBeenCalled();
    expect(getSecret).toHaveBeenCalledWith('UNODE_API_KEY');
    expect(ensureConsent).toHaveBeenCalledWith('unode', 'https://www.unodetech.xyz/v1');
    expect(metadataFetch).toHaveBeenCalledWith('https://www.unodetech.xyz/v1/models', {
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer unode-owned-key',
      },
    });
    expect(ensureConsent.mock.invocationCallOrder[0]).toBeLessThan(metadataFetch.mock.invocationCallOrder[0]);
  });

  it('rejects an unknown or forged id before reading a secret or fetching', async () => {
    const getSecret = vi.fn(async () => 'should-not-be-read');
    const ensureConsent = vi.fn(async () => {});
    const metadataFetch = vi.fn(async () => jsonResponse);

    await expect(testApiKeyConnection('https://attacker.example/v1', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret,
      ensureConsent,
      metadataFetch,
    })).rejects.toThrow('The selected connection cannot be tested');

    expect(getSecret).not.toHaveBeenCalled();
    expect(ensureConsent).not.toHaveBeenCalled();
    expect(metadataFetch).not.toHaveBeenCalled();
  });

  it('rejects CLI connections before secret access or egress', async () => {
    const getSecret = vi.fn(async () => 'should-not-be-read');
    const ensureConsent = vi.fn(async () => {});
    const metadataFetch = vi.fn(async () => jsonResponse);

    await expect(testApiKeyConnection('anthropic', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret,
      ensureConsent,
      metadataFetch,
    })).rejects.toThrow('The selected connection cannot be tested');

    expect(getSecret).not.toHaveBeenCalled();
    expect(ensureConsent).not.toHaveBeenCalled();
    expect(metadataFetch).not.toHaveBeenCalled();
  });

  it('waits for consent and rechecks the key before the fetch starts', async () => {
    let resolveConsent!: () => void;
    let key = 'initial-key';
    const ensureConsent = vi.fn(() => new Promise<void>(resolve => { resolveConsent = resolve; }));
    const metadataFetch = vi.fn(async () => jsonResponse);
    const pending = testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(), getSecret: async () => key, ensureConsent, metadataFetch,
    });
    await vi.waitFor(() => expect(ensureConsent).toHaveBeenCalledOnce());
    expect(metadataFetch).not.toHaveBeenCalled();
    key = 'new-key';
    const outcome = expect(pending).rejects.toThrow('The connection changed during the test.');
    resolveConsent();
    await outcome;
    expect(metadataFetch).not.toHaveBeenCalled();
  });

  it('keeps an explicit Test consent decline outside the report path', async () => {
    const metadataFetch = vi.fn(async () => jsonResponse);
    const onFailure = vi.fn();
    await expect(testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret: async () => 'test-key',
      ensureConsent: async () => { throw new EgressNotConsentedError('www.unodetech.xyz'); },
      metadataFetch,
      onFailure,
    })).rejects.toMatchObject({ name: 'EgressNotConsentedError', host: 'www.unodetech.xyz' });
    expect(metadataFetch).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('produces zero network egress when consent is declined', async () => {
    const innerFetch = vi.fn(async () => jsonResponse);
    const metadataFetch = consentGatedFetch(innerFetch, () => false);
    const onFailure = vi.fn();

    await expect(testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret: async () => 'unode-owned-key',
      ensureConsent: async () => {},
      metadataFetch,
      onFailure,
    })).rejects.toBeInstanceOf(EgressNotConsentedError);

    expect(innerFetch).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it.each([
    ['current format', catalogUrl, false, 'x-oneapi-request-id', firstPartyId, 'fixture-key', firstPartyId],
    ['newer format', catalogUrl, false, 'x-oneapi-request-id', `${firstPartyId}Extra123`, 'fixture-key', `${firstPartyId}Extra123`],
    ['different answering host', 'https://other.invalid/v1/models', false, 'x-oneapi-request-id', firstPartyId, 'fixture-key', undefined],
    ['redirect with an unknown chain', catalogUrl, true, 'x-oneapi-request-id', firstPartyId, 'fixture-key', undefined],
    ['missing redirect evidence', catalogUrl, undefined, 'x-oneapi-request-id', firstPartyId, 'fixture-key', undefined],
    ['different header', catalogUrl, false, 'x-request-id', firstPartyId, 'fixture-key', undefined],
    ['invalid length', catalogUrl, false, 'x-oneapi-request-id', `${firstPartyId}Extra1234`, 'fixture-key', undefined],
    ['credential match', catalogUrl, false, 'x-oneapi-request-id', firstPartyId, 'Abc12345', undefined],
    ['unencodable credential', catalogUrl, false, 'x-oneapi-request-id', firstPartyId, '\ud800', undefined],
  ])('projects only eligible request IDs from the connection test (%s)', async (_label, url, redirected, header, id, key, expected) => {
    const text = vi.fn(async () => 'PRIVATE BODY');
    const onFailure = vi.fn();
    await expect(testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret: async () => key,
      ensureConsent: async () => {},
      metadataFetch: async () => ({ ok: false, status: 401, url, redirected, headers: new Headers({ [header]: id }), text }),
      onFailure,
    })).rejects.toThrow(/^Unode returned HTTP 401 while listing models\.$/);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ billingKind: 'gateway-balance', reason: 'http', status: 401, requestId: expected });
    expect(text).not.toHaveBeenCalled();
  });

  it('refuses a non-HTTPS registry endpoint before consent or fetch', async () => {
    const builtIns = new EffectiveConnectionRegistry();
    const unode = builtIns.connectionProfile('unode')!;
    const insecure = {
      ...unode,
      presentation: { ...unode.presentation, endpointDefault: 'http://insecure.example/v1' },
    };
    const resolver: ConnectionResolver = {
      revision: 1,
      profiles: [insecure],
      connectionProfile: (connectionId) => connectionId === 'unode' ? insecure : undefined,
      connectionIdForProviderId: (providerId) => providerId === 'unode' ? 'unode' : undefined,
      legacyProviderIdForConnectionId: (connectionId) => connectionId === 'unode' ? 'unode' : undefined,
    };
    const ensureConsent = vi.fn(async () => {});
    const metadataFetch = vi.fn(async () => jsonResponse);

    await expect(testApiKeyConnection('unode', {
      resolver,
      getSecret: async () => 'unode-owned-key',
      ensureConsent,
      metadataFetch,
    })).rejects.toThrow('does not have a secure model-catalog endpoint');

    expect(ensureConsent).not.toHaveBeenCalled();
    expect(metadataFetch).not.toHaveBeenCalled();
  });

  it('reports HTTP status without reflecting credential material', async () => {
    const apiKey = 'unode-owned-key';
    const error = await testApiKeyConnection('unode', {
      resolver: new EffectiveConnectionRegistry(),
      getSecret: async () => apiKey,
      ensureConsent: async () => {},
      metadataFetch: async () => ({ ok: false, status: 401, text: async () => '' }),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Unode returned HTTP 401 while listing models.');
    expect((error as Error).message).not.toContain(apiKey);
    expect((error as Error).message).not.toContain('UNODE_API_KEY');
    expect((error as Error).message).not.toContain('Authorization');
  });

  it('reports the HTML endpoint diagnostic without leaking key or secret metadata', async () => {
    const apiKey = 'custom-owned-key';
    const metadataFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '<!doctype html><title>Sign in</title>',
    }));

    const error = await testApiKeyConnection(CUSTOM_GATEWAY_ID, {
      resolver: customGatewayResolver(),
      getSecret: async (secretRef) => secretRef === CUSTOM_GATEWAY_SECRET_REF ? apiKey : undefined,
      ensureConsent: async () => {},
      metadataFetch,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('returned HTML, not JSON');
    expect((error as Error).message).not.toContain(apiKey);
    expect((error as Error).message).not.toContain(CUSTOM_GATEWAY_SECRET_REF);
    expect((error as Error).message).not.toContain('Authorization');
  });

  it('sanitizes lower-level fetch errors instead of reflecting request credentials', async () => {
    const apiKey = 'custom-owned-key';
    const error = await testApiKeyConnection(CUSTOM_GATEWAY_ID, {
      resolver: customGatewayResolver(),
      getSecret: async () => apiKey,
      ensureConsent: async () => {},
      metadataFetch: async (_url, init) => {
        throw new Error(`failed with ${init?.headers?.Authorization} via ${CUSTOM_GATEWAY_SECRET_REF}`);
      },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('The model catalog for Fixture Gateway could not be reached.');
    expect((error as Error).message).not.toContain(apiKey);
    expect((error as Error).message).not.toContain(CUSTOM_GATEWAY_SECRET_REF);
    expect((error as Error).message).not.toContain('Authorization');
  });
});
