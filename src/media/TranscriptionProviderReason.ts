import { readBoundedText } from '../backend/cliRuntime';

// Local error-response read bound. The bounded reader cancels oversized bodies.
export const ERROR_REPLY_LIMIT = 8_192;
const PROVIDER_MESSAGE_LIMIT = 300;

const CHAT_REPLY_NOTICES = {
  'no-audio': 'The chat model said it received no audio',
  'unexpected-format': "The chat model's reply did not use the transcription format, so it was not used as a transcript",
  'no-transcript': 'The chat model replied',
};

export interface TranscriptionHttpFailure {
  status?: number;
  requestId?: string;
  providerMessage?: string;
  gatewayGuidance?: string;
  chatReplyFailure?: keyof typeof CHAT_REPLY_NOTICES;
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/ +/g, ' ').trim();
}

function redact(text: string, value: string): string {
  return value ? text.split(value).join('[redacted]') : text;
}

/**
 * The literal forms of the selected key a provider can reflect in a reply: as sent, query/form encoded, URI encoded and
 * JSON string escaped. Longest first, so a longer form is removed before a shorter one inside it.
 */
export function selectedSecretForms(secret: string): string[] {
  if (!secret) return [];
  const forms = [secret, new URLSearchParams({ k: secret }).toString().slice(2), encodeURIComponent(secret),
    JSON.stringify(secret).slice(1, -1)];
  return [...new Set(forms.filter(Boolean))].sort((a, b) => b.length - a.length);
}

/**
 * Remove every literal form of the selected key from provider text (v0.9.114). Only exact forms are removed, never
 * credential-shaped words. If a form could appear inside the marker, the forms are omitted instead, and passes repeat
 * until no form remains, so the result never contains one.
 */
export function redactSelectedSecret(text: string, forms: readonly string[]): string {
  if (!forms.length || !forms.some(form => text.includes(form))) return text;
  const marker = forms.some(form => '[redacted]'.includes(form)) ? '' : '[redacted]';
  let out = text;
  for (let pass = 0; pass < 16 && forms.some(form => out.includes(form)); pass++) {
    for (const form of forms) out = out.split(form).join(marker);
  }
  return forms.some(form => out.includes(form)) ? '' : out;
}

export function redactTranscriptionSecret(text: string, secret: string, encodedSecret?: string): string {
  const raw = encodedSecret && encodedSecret !== secret ? redact(text, encodedSecret) : text;
  return redact(raw, secret);
}

export function boundedTranscriptionProviderMessage(message: string, secret: string, encodedSecret?: string): string {
  const forms = [...selectedSecretForms(secret), ...(encodedSecret ? [encodedSecret] : [])];
  const raw = redactSelectedSecret(message, forms);
  const clean = redact(oneLine(raw), oneLine(secret))
    .replace(/\bapi_key\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>(),;&]+)/giu, 'api_key=[redacted]')
    .replace(/\bBearer\s+(?:"[^"]*"|'[^']*'|[^\s"'<>(),;\[\]]+)/giu, 'Bearer [redacted]')
    .replace(/\bsk-[\w.-]+/giu, '[redacted]');
  return redactSelectedSecret(Array.from(redactSelectedSecret(clean, forms)).slice(0, PROVIDER_MESSAGE_LIMIT).join(''), forms);
}

export async function readTranscriptionProviderReason(response: Response, secret: string, encodedSecret?: string):
  Promise<{ body: string; providerMessage?: string }> {
  const body = await readBoundedText(response, ERROR_REPLY_LIMIT).catch(() => '');
  return extractTranscriptionProviderReason(body, secret, encodedSecret);
}

export function extractTranscriptionProviderReason(body: string, secret: string, encodedSecret?: string):
  { body: string; providerMessage?: string } {
  let message: unknown = body;
  try {
    const decoded = JSON.parse(body);
    message = [decoded?.error?.message, decoded?.message, decoded?.detail]
      .find(value => typeof value === 'string' && oneLine(value));
  } catch { /* Some connections respond with plain text. */ }
  if (typeof message !== 'string') return { body };
  const providerMessage = boundedTranscriptionProviderMessage(message, secret, encodedSecret);
  return { body, ...(providerMessage ? { providerMessage } : {}) };
}

export function transcriptionProviderNotice(connection: string, failure: TranscriptionHttpFailure):
  { text: string; quoted: boolean } | undefined {
  const { status, providerMessage, chatReplyFailure, gatewayGuidance } = failure;
  if (chatReplyFailure) {
    return { text: CHAT_REPLY_NOTICES[chatReplyFailure] + ': ' + JSON.stringify(providerMessage ?? ''), quoted: true };
  }
  if (status === undefined || (status >= 200 && status < 300)) return undefined;
  const suffix = gatewayGuidance ? ' ' + gatewayGuidance : '';
  return providerMessage
    ? { text: `${connection} refused the request (HTTP ${status}). It said: ${JSON.stringify(providerMessage)}${suffix}`, quoted: true }
    : { text: 'The provider gave no reason.' + suffix, quoted: false };
}
