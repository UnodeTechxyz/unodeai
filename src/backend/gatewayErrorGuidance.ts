import { UNODE_PRODUCTION_BASE } from '../routes/BuiltinUnodeEndpoint';

/*
 * v0.9.115 (A1a, gateway error guidance): one sentence of guidance for the
 * OpenAI-compatible gateway errors whose status and `error.code` are documented. It reads only the status and the
 * structured code, never message prose, and says only what that pair establishes. Anything else gets no guidance,
 * so the original error stands alone. Wording names no particular gateway: UnodeAi works with any gateway.
 */

export function errorCode(detail: string): string | undefined {
  try {
    const parsed = JSON.parse(detail) as { error?: { code?: unknown } } | null;
    const error = parsed && typeof parsed === 'object' ? parsed.error : undefined;
    if (!error || typeof error !== 'object') return undefined;
    return typeof error.code === 'string' ? error.code : undefined;
  } catch {
    return undefined;
  }
}

const CONTENT_FILTER_CODE = 'sensitive_words_detected';
const CONTENT_FILTER_STATUSES = [400, 500];
export const GATEWAY_CONTENT_FILTER_GUIDANCE = "The gateway's content filter refused this request. It may be the message, a file or UnodeAi's own instructions. Send the request ID to your gateway administrator.";

export function isGatewayContentFilter(status: number, detail: string): boolean {
  return CONTENT_FILTER_STATUSES.includes(status) && errorCode(detail) === CONTENT_FILTER_CODE;
}

const guidanceByCode: Record<string, { statuses: number[]; guidance: string }> = {
  [CONTENT_FILTER_CODE]: { statuses: CONTENT_FILTER_STATUSES, guidance: GATEWAY_CONTENT_FILTER_GUIDANCE },
  invalid_api_key: { statuses: [401], guidance: 'The gateway rejected the API key. Check the key in Settings > Providers.' },
  token_disabled: { statuses: [401], guidance: "The API key is disabled. Check it on the gateway's key management page." },
  token_expired: { statuses: [401], guidance: "The API key has expired. Renew or replace it on the gateway's key management page." },
  token_quota_exhausted: { statuses: [401], guidance: "The API key's quota is exhausted. Raise its quota or top up on the gateway's site." },
  access_denied: { statuses: [403], guidance: 'The gateway denied access. Contact your gateway administrator.' },
  model_not_allowed: { statuses: [403], guidance: "This key or its group is not allowed to use the model. Choose another model or change the key's group on the gateway's site." },
  pre_consume_token_quota_failed: { statuses: [403], guidance: "The gateway reports that this key's quota is not enough for this request. Check or raise the key's quota on the gateway's key management page." },
  insufficient_user_quota: { statuses: [403], guidance: "The gateway reports that the account funds are not enough for this request. Top up the account on the gateway's site." },
  rate_limit_exceeded: { statuses: [429], guidance: 'The gateway is limiting requests. Try again later.' },
  no_available_channel: { statuses: [503], guidance: 'The gateway has no available capacity for this model right now. Try again later.' },
  model_not_found: { statuses: [503], guidance: 'The gateway has no available capacity for this model right now. Try again later.' },
  get_channel_failed: { statuses: [503], guidance: 'The gateway could not select a channel. Try again later.' },
  query_data_error: { statuses: [500], guidance: 'The gateway has a temporary service problem. Try again later.' },
  update_data_error: { statuses: [500], guidance: 'The gateway has a temporary service problem. Try again later.' },
  upstream_overloaded: { statuses: [429, 503, 529], guidance: 'The upstream service is busy. Try again later.' },
};

export function gatewayCodeGuidance(code: unknown, status?: number): string | undefined {
  if (typeof code !== 'string' || !Object.hasOwn(guidanceByCode, code)) return undefined;
  const entry = guidanceByCode[code];
  return status === undefined || entry.statuses.includes(status) ? entry.guidance : undefined;
}

export function gatewayErrorGuidance(status: number, detail: string): string | undefined {
  return gatewayResponseGuidance(status, errorCode(detail));
}

export function gatewayResponseGuidance(status: number, code: unknown): string | undefined {
  if (status === 401 && code === '') {
    return "The gateway rejected the key: it may be invalid, expired or used up. Check it on the gateway's key management page, and replace it only if it is no longer valid.";
  }
  if (status === 403 && code === '') {
    return "The gateway denied access without saying why. Check the key's model access on the gateway's key management page.";
  }
  return gatewayCodeGuidance(code, status);
}

/** A request ID is diagnostic only. Never include credential text or an unbounded header. */
export function gatewayRequestId(headers: { get(name: string): string | null } | undefined, detail: string, ...secrets: string[]): string | undefined {
  let message: unknown;
  try { message = JSON.parse(detail)?.error?.message; } catch { /* Not a structured envelope. */ }
  const fromMessage = typeof message === 'string' ? /\(request id: ([A-Za-z0-9_.:-]{1,256})\)/i.exec(message)?.[1] : undefined;
  const id = headers?.get?.('x-oneapi-request-id') ?? headers?.get?.('x-request-id') ?? fromMessage;
  if (!id || !/^[A-Za-z0-9_.:-]{1,256}$/.test(id) || /^sk-/i.test(id)) return undefined;
  const forms = secrets.flatMap(secret => [secret, encodeURIComponent(secret),
    new URLSearchParams({ k: secret }).toString().slice(2), JSON.stringify(secret).slice(1, -1)]);
  return forms.some(form => form && id.includes(form)) ? undefined : id;
}

export interface GatewayResponseIdentity {
  url?: string;
  redirected?: boolean;
  headers?: { get(name: string): string | null };
}

/** A followed redirect does not expose its chain, even if it ended at the original host. */
export function reportGatewayRequestId(requestUrl: string, response: GatewayResponseIdentity, ...secrets: string[]): string | undefined {
  if (!requestUrl.startsWith(`${UNODE_PRODUCTION_BASE}/`) || response.url !== requestUrl || response.redirected !== false) return;
  const id = response.headers?.get('x-oneapi-request-id');
  if (!id || /^\d{23}[0-9A-Za-z]{8,16}$/.exec(id)?.[0] !== id) return;
  try { return gatewayRequestId({ get: () => id }, '', ...secrets); } catch { return undefined; }
}

export interface ReportableHttpFailure {
  readonly status: number;
  readonly code?: string;
  readonly requestId?: string;
}

export function reportableHttpFailure(status: number, requestId: string | undefined, detail: string): ReportableHttpFailure {
  const code = errorCode(detail);
  return { status, requestId, code: gatewayResponseGuidance(status, code) ? code : undefined };
}
