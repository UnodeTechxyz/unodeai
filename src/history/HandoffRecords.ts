import { createHash } from 'node:crypto';
import type { ConversationIdentity } from '../backend/AgentBackend';

export type HandoffIdentity = ConversationIdentity['identity'];
export interface HandoffSource {
  identity: HandoffIdentity | null;
  conversation: string;
  viewGeneration: string;
  transcriptRevision: number;
  transcriptDigest: string;
}
export interface HandoffBase {
  kind: 'handoff';
  v: 1;
  agentId: string;
  intentId: string;
  expected: number;
}
export type HandoffBody = HandoffBase & (
  | { op: 'require'; source: HandoffSource; target: ConversationIdentity; configBefore: string | null; configAfter: string;
      path: 'builder' | 'external' | 'settings' | 'repair' | 'reselect' | 'retry' }
  | { op: 'approve'; preview: string; previewDigest: string; redacted?: never }
  | { op: 'approve'; previewDigest: string; redacted: true; preview?: never }
  | { op: 'fresh' | 'configured' }
  | { op: 'attempt'; requestId: string }
  | { op: 'accepted' | 'not-handed' | 'uncertain'; attemptRevision: number; requestId: string }
  | { op: 'clear'; reason: 'reset' | 'remove' | 'replace' | 'cancelled-edit' | 'reselected' | 'source-deleted' }
  | { op: 'lineage'; reason: 'reset' | 'remove'; conversation: string }
);
export type HandoffVerdict = 'accepted' | 'inert';

export const HANDOFF_PREVIEW_BYTES = 12_288;
export const HANDOFF_EVENT_BYTES = 96 * 1024;
export const handoffDigest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const handoffEventId = (body: HandoffBody): string => `ho-${body.intentId}-${body.op}`;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const rev = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
function identity(value: unknown): value is HandoffIdentity {
  return object(value) && keys(value, ['backend', 'connectionId', 'destination', 'account'])
    && ['claude', 'codex', 'openai-compat'].includes(value.backend as string) && id(value.connectionId)
    && digest(value.destination) && ['host-known', 'native-unobservable', 'unavailable'].includes(value.account as string);
}
function source(value: unknown): value is HandoffSource {
  return object(value) && keys(value, ['identity', 'conversation', 'viewGeneration', 'transcriptRevision', 'transcriptDigest'])
    && (value.identity === null || identity(value.identity)) && uuid(value.conversation) && id(value.viewGeneration)
    && rev(value.transcriptRevision) && digest(value.transcriptDigest);
}
function target(value: unknown): value is ConversationIdentity {
  return object(value) && keys(value, ['identity', 'conversation']) && identity(value.identity) && uuid(value.conversation);
}

/** Closed wire vocabulary. Redacted approvals exist only inside snapshots. */
export function parseHandoffBody(value: unknown, snapshot = false): HandoffBody | undefined {
  if (!object(value) || value.kind !== 'handoff' || value.v !== 1 || !id(value.agentId) || !uuid(value.intentId) || !rev(value.expected)) return undefined;
  const base = ['kind', 'v', 'agentId', 'intentId', 'expected', 'op'];
  const exact = (...fields: string[]) => keys(value, [...base, ...fields]);
  let valid = false;
  switch (value.op) {
    case 'require':
      valid = exact('source', 'target', 'configBefore', 'configAfter', 'path') && source(value.source) && target(value.target)
        && (value.configBefore === null || digest(value.configBefore)) && digest(value.configAfter)
        && ['builder', 'external', 'settings', 'repair', 'reselect', 'retry'].includes(value.path as string);
      break;
    case 'approve':
      valid = digest(value.previewDigest) && (snapshot && value.redacted === true
        ? exact('previewDigest', 'redacted')
        : exact('previewDigest', 'preview') && typeof value.preview === 'string' && Buffer.byteLength(value.preview) <= HANDOFF_PREVIEW_BYTES
          && handoffDigest(value.preview) === value.previewDigest);
      break;
    case 'fresh':
    case 'configured':
      valid = exact();
      break;
    case 'attempt':
      valid = exact('requestId') && id(value.requestId);
      break;
    case 'accepted':
    case 'not-handed':
    case 'uncertain':
      valid = exact('attemptRevision', 'requestId') && rev(value.attemptRevision) && value.attemptRevision > 0 && id(value.requestId);
      break;
    case 'clear':
      valid = exact('reason') && ['reset', 'remove', 'replace', 'cancelled-edit', 'reselected', 'source-deleted'].includes(value.reason as string);
      break;
    case 'lineage':
      valid = exact('reason', 'conversation') && ['reset', 'remove'].includes(value.reason as string) && uuid(value.conversation);
      break;
  }
  return valid ? value as unknown as HandoffBody : undefined;
}
