import formFields from './reportFields.json';
import type { SecurityControlHostFileSystem } from '../security/SecurityControlLocations';
import type { ConnectionTestFailure } from '../connections/ConnectionTest';
import { interruptionReason } from '../backend/TurnInterruption';
import { gatewayResponseGuidance } from '../backend/gatewayErrorGuidance';
import type { LiveTurnReport } from '../session/SessionManager';

export const reportFields = [{ id: 'subject', type: 'input', label: 'Subject' }, ...formFields];
export const SUPPORT_EMAIL = 'support@unodetech.xyz';
export const PUBLIC_ISSUE_URL = 'https://github.com/UnodeTechxyz/unodeai/issues/new?template=bug_report.yml';
export const SECURITY_REPORTING_URL = 'https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md#reporting-a-vulnerability';

export interface ReportProblemFields {
  readonly connection_type: string;
  readonly last_error: string;
  readonly gateway_request_id: string;
}

const catalogFailureReasons: Record<ConnectionTestFailure['reason'], string> = {
  'missing-key': 'The connection test could not find an API key.',
  'key-unreadable': 'The connection test could not read the stored API key.',
  'invalid-endpoint': 'The connection test could not use the model catalog address.',
  unreachable: 'The connection test could not reach the model catalog.',
  http: 'The provider returned an error when the connection test requested the model catalog.',
  'invalid-response': 'The connection test received an invalid model catalog response.',
};

function httpStatusSentence(status?: number): string {
  return status !== undefined && Number.isInteger(status) && status >= 300 && status <= 599 ? ` HTTP ${status}.` : '';
}

export function reportProblemFields(failure: LiveTurnReport | ConnectionTestFailure): ReportProblemFields {
  const turn = 'interruption' in failure;
  const kind = turn ? failure.connection?.kind : 'openai-compatible';
  const billing = turn ? failure.connection?.billingKind : failure.billingKind;
  const connection = kind === 'claude-headless' ? 'Claude CLI' : kind === 'codex-headless' ? 'Codex CLI'
    : kind === 'openai-compatible' ? (billing === 'gateway-balance' ? 'Gateway'
      : billing === 'custom-account' ? 'Custom gateway' : 'OpenAI-compatible API') : '';
  const reason = turn ? interruptionReason(failure.interruption) : catalogFailureReasons[failure.reason];
  const status = httpStatusSentence(turn ? failure.http?.status : failure.status);
  const guidance = turn && failure.http ? gatewayResponseGuidance(failure.http.status, failure.http.code) : undefined;
  return {
    connection_type: connection,
    last_error: reason + status + (guidance && guidance !== reason ? ` ${guidance}` : ''),
    gateway_request_id: (turn ? failure.http?.requestId : failure.requestId) ?? '',
  };
}

const platforms = new Map([['win32', 'Windows'], ['darwin', 'macOS'], ['linux', 'Linux']]);
const remoteKinds = new Map([
  ['ssh-remote', 'SSH'], ['wsl', 'WSL'], ['dev-container', 'Dev Container'], ['codespaces', 'Codespaces'],
]);

function version(value: unknown): string {
  return typeof value === 'string' && value.length <= 40 && /^[0-9]+\.[0-9]+\.[0-9]+(?:-insider)?$/.test(value)
    ? value : '';
}

export function newReport(facts: {
  extensionVersion: unknown;
  editorVersion: unknown;
  platform: string;
  release: string;
  location: SecurityControlHostFileSystem;
  remoteName?: string;
}): Record<string, string> {
  const platform = platforms.get(facts.platform);
  const release = /^\d{1,6}(?:\.\d{1,6}){0,3}(?![\d.])/.exec(facts.release)?.[0];
  const releaseKind = facts.platform === 'win32' ? 'release' : 'kernel release';
  const location = facts.location === 'unknown' ? '' : facts.location === 'local-desktop' ? ' (local)' : ' (remote)';
  const system = platform ? `Extension host${location}: ${platform}${release ? `, ${releaseKind} ${release}` : ''}` : '';
  const remote = facts.location !== 'unknown' && facts.remoteName
    ? `Remote window: ${remoteKinds.get(facts.remoteName) ?? 'Other remote'}` : '';

  const defaults: Record<string, string> = {
    subject: 'UnodeAi problem',
    unodeai_version: version(facts.extensionVersion),
    vscode_version: version(facts.editorVersion),
    system_version: [system, remote].filter(Boolean).join('. '),
  };
  return Object.fromEntries(reportFields.map(({ id }) => [id, defaults[id] ?? '']));
}

export function reportValues(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null) return;
  const draft = value as Record<string, unknown>;
  const keys = Object.keys(draft);
  if (keys.length !== reportFields.length
    || !reportFields.every(({ id }) => Object.hasOwn(draft, id) && typeof draft[id] === 'string')) return;
  return Object.fromEntries(reportFields.map(({ id }) => [id, draft[id] as string]));
}

export function formatReport(draft: Record<string, string>): string {
  return reportFields.map(({ id, label }) => `${label}:${id === 'subject' ? ' ' : '\n'}${draft[id]}`).join('\n\n');
}

const EMAIL_PREFIX = `mailto:${SUPPORT_EMAIL}?subject=`;
const LINK_LIMIT = 1800;
const PASTE_BODY = `&body=${encodeURIComponent('Paste the report here.')}`;

function encode(text: string): string {
  // Replaces unpaired surrogates, which have no UTF-8 representation.
  return encodeURIComponent(Buffer.from(text).toString('utf8'));
}

export function emailDraft(subject: string, report: string): { url: string; paste: boolean } {
  // Mail subjects are single-line headers. Keep the editable report and clipboard text intact.
  const title = subject.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ');
  const full = `${EMAIL_PREFIX}${encode(title)}&body=${encode(report.replace(/\r\n|\r|\n/g, '\r\n'))}`;
  if (full.length <= LINK_LIMIT) return { url: full, paste: false };

  let url = EMAIL_PREFIX;
  for (const { segment } of new Intl.Segmenter().segment(title)) {
    const encoded = encode(segment);
    if (url.length + encoded.length + PASTE_BODY.length > LINK_LIMIT) break;
    url += encoded;
  }
  return { url: url + PASTE_BODY, paste: true };
}
