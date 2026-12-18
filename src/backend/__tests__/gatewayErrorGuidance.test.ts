import { describe, expect, it } from 'vitest';
import { gatewayErrorGuidance, gatewayRequestId } from '../gatewayErrorGuidance';

/*
 * v0.9.115 (A1a, G4 error guidance): guidance only for a documented status and structured code. Samples follow the
 * gateway's written answers (new_api_error shape); message prose is never read.
 */
const body = (code: unknown, message = 'any text (request id: ***)') =>
  JSON.stringify({ error: { message, type: 'new_api_error', param: '', code } });

describe('gatewayRequestId', () => {
  it.each(['sk-fixture-only', 'SK-fixture-only'])('rejects credential-shaped IDs from headers and messages (%s)', id => {
    expect(gatewayRequestId(new Headers({ 'x-request-id': id }), '', 'unrelated-fixture')).toBeUndefined();
    expect(gatewayRequestId(undefined, body('', 'Refused (request id: ' + id + ')'), 'unrelated-fixture')).toBeUndefined();
  });

  it('rejects IDs containing any literal form of the synthetic selected credential', () => {
    for (const secret of ['fixture-token', 'fixture token/"']) {
      const forms = [secret, encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2), JSON.stringify(secret).slice(1, -1)];
      for (const form of forms) {
        const id = 'prefix-' + form + '-suffix';
        expect(gatewayRequestId(new Headers({ 'x-oneapi-request-id': id }), '', secret)).toBeUndefined();
        expect(gatewayRequestId(undefined, body('', 'Refused (request id: ' + id + ')'), secret)).toBeUndefined();
      }
      expect(gatewayRequestId(new Headers({ 'x-request-id': 'safe-id-123' }), '', secret)).toBe('safe-id-123');
    }
  });
});

describe('gatewayErrorGuidance', () => {
  it.each([400, 500])('explains a structured content-filter refusal at HTTP %s', status => {
    expect(gatewayErrorGuidance(status, body('sensitive_words_detected'))).toBe(
      "The gateway's content filter refused this request. It may be the message, a file or UnodeAi's own instructions. Send the request ID to your gateway administrator.",
    );
    expect(gatewayErrorGuidance(status, body('', 'sensitive_words_detected'))).toBeUndefined();
    expect(gatewayErrorGuidance(503, body('sensitive_words_detected'))).toBeUndefined();
  });

  it('403 insufficient_user_quota: account funds, top up', () => {
    const text = gatewayErrorGuidance(403, body('insufficient_user_quota'));
    expect(text).toContain('account funds');
    expect(text).toContain('Top up');
  });

  it('403 pre_consume_token_quota_failed: key quota, not account funds', () => {
    const text = gatewayErrorGuidance(403, body('pre_consume_token_quota_failed'))!;
    expect(text).toContain('key\'s quota');
    expect(text).not.toContain('Top up');
  });

  it('401 with an empty code (the observed sample): invalid, expired or used up, without naming which', () => {
    const text = gatewayErrorGuidance(401, body('', 'Invalid or expired token (request id: ***)'))!;
    expect(text).toContain('invalid, expired or used up');
  });

  it('403 with an empty code: access denied, cause not established, no funds claim', () => {
    const text = gatewayErrorGuidance(403, body(''))!;
    expect(text).toContain('without saying why');
    expect(text).not.toMatch(/funds|top up/i);
  });

  it('503 model_not_found: temporary capacity', () => {
    expect(gatewayErrorGuidance(503, body('model_not_found'))).toContain('no available capacity');
  });

  it('nothing for undocumented pairs, missing codes, plain text or other shapes', () => {
    expect(gatewayErrorGuidance(429, body(''))).toBeUndefined();
    expect(gatewayErrorGuidance(500, body('insufficient_user_quota'))).toBeUndefined();
    expect(gatewayErrorGuidance(403, body('invalid_api_key'))).toBeUndefined();
    expect(gatewayErrorGuidance(403, body('bad_response_status_code'))).toBeUndefined();
    expect(gatewayErrorGuidance(429, body('insufficient_quota'))).toBeUndefined();
    expect(gatewayErrorGuidance(404, body('model_not_found'))).toBeUndefined();
    expect(gatewayErrorGuidance(401, JSON.stringify({ error: { message: 'Invalid or expired token' } }))).toBeUndefined();
    expect(gatewayErrorGuidance(401, 'Unauthorized')).toBeUndefined();
    expect(gatewayErrorGuidance(401, 'null')).toBeUndefined();
    expect(gatewayErrorGuidance(401, JSON.stringify({ error: 'text' }))).toBeUndefined();
    expect(gatewayErrorGuidance(401, JSON.stringify({ error: { code: 7 } }))).toBeUndefined();
  });

  it('names no particular gateway', () => {
    for (const [status, code] of [[403, 'insufficient_user_quota'], [403, 'pre_consume_token_quota_failed'], [401, ''], [403, ''], [503, 'model_not_found']] as const) {
      expect(gatewayErrorGuidance(status, body(code))).not.toMatch(/unode/i);
    }
  });
});

it.each([[401, 'invalid_api_key', 'rejected the API key'], [401, 'token_disabled', 'disabled'], [401, 'token_expired', 'expired'], [401, 'token_quota_exhausted', 'quota is exhausted'], [403, 'access_denied', 'denied access'], [403, 'model_not_allowed', 'not allowed'], [403, 'pre_consume_token_quota_failed', "key's quota"], [403, 'insufficient_user_quota', 'account funds'], [429, 'rate_limit_exceeded', 'limiting requests'], [503, 'no_available_channel', 'no available capacity'], [503, 'get_channel_failed', 'select a channel'], [500, 'query_data_error', 'temporary service problem'], [500, 'update_data_error', 'temporary service problem'], [529, 'upstream_overloaded', 'upstream service is busy']] as const)('decodes both envelopes for %s %s', (status, code, text) => {
  const error = { code, message: 'Invalid API key (request id: <id>)', type: 'new_api_error' };
  for (const envelope of [{ error }, { type: 'error', error }]) {
    expect(gatewayErrorGuidance(status, JSON.stringify(envelope))).toContain(text);
    expect(gatewayErrorGuidance(418, JSON.stringify(envelope))).toBeUndefined();
  }
});
