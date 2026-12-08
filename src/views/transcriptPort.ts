import { ChatHistoryMessage, deserializeChatHistory, serializeChatHistory } from './chatHistory';

export interface ChatTranscriptAgent {
  id: string;
  name: string;
  role: string;
}

export interface MessageLogItem {
  /** Source time in sortable UTC form. `time` remains the locale-formatted display label. */
  timestamp?: string;
  time: string;
  from: string;
  to: string;
  type: string;
  priority: string;
  content: string;
}

/** Honest provenance for a bounded activity-log export. */
export interface TranscriptTruncation {
  occurred: boolean;
  droppedItems: number;
  retainedItems: number;
  limit: number;
}

export type TranscriptKind = 'chat' | 'messages';

export interface TranscriptPayload<TKind extends TranscriptKind, TMessage> {
  version: 1;
  kind: TKind;
  exportedAt: string;
  messages: TMessage[];
  agent?: ChatTranscriptAgent;
  /** Present for message-log exports when the source view has a bounded retained window. */
  truncation?: TranscriptTruncation;
}

export type TranscriptParseResult<T> =
  | { ok: true; messages: T[]; truncation?: TranscriptTruncation }
  | { ok: false; error: string };

export function createChatExportPayload(
  agent: ChatTranscriptAgent,
  messages: ChatHistoryMessage[],
  exportedAt = new Date().toISOString()
): TranscriptPayload<'chat', ChatHistoryMessage> {
  return {
    version: 1,
    kind: 'chat',
    agent,
    exportedAt,
    messages: serializeChatHistory(messages),
  };
}

export function createMessagesExportPayload(
  messages: MessageLogItem[],
  exportedAt = new Date().toISOString(),
  truncation?: TranscriptTruncation,
): TranscriptPayload<'messages', MessageLogItem> {
  return {
    version: 1,
    kind: 'messages',
    exportedAt,
    messages: normalizeMessageLogItems(messages),
    ...(truncation ? { truncation: normalizeTruncation(truncation, messages.length) } : {}),
  };
}

/**
 * v0.9.103 (the Owner's "One line + tidy top"): a chat import keeps the newest messages a chat holds. `dropped` says
 * whether the file had older messages than that, or was itself cut when it was exported, so the chat can say that older
 * messages are not shown.
 */
export function parseChatImportPayload(raw: unknown):
  | (Extract<TranscriptParseResult<ChatHistoryMessage>, { ok: true }> & { dropped: boolean; droppedCount: number })
  | { ok: false; error: string } {
  const base = parseBasePayload(raw, 'chat');
  if (!base.ok) {
    return base;
  }
  const all = deserializeChatHistory(base.messages, Number.MAX_SAFE_INTEGER);
  const messages = deserializeChatHistory(base.messages);
  const droppedCount = all.length - messages.length + (base.truncation?.droppedItems ?? 0);
  return { ok: true, messages, truncation: base.truncation, dropped: droppedCount > 0, droppedCount };
}

const CHAT_HANDOFF_MAX_CHARS = 32_768;
const CHAT_HANDOFF_HEADER = 'Imported chat\nUse this transcript as background. Follow my current request.';

function readableHandoffText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Cf}/gu, '');
}

function handoffOmission(count: number, shortened = false): string {
  const omitted = count === 1 ? '1 earlier message left out.' : `${count} earlier messages left out.`;
  const detail = [count > 0 ? omitted : '', shortened ? 'Latest message shortened.' : ''].filter(Boolean).join(' ');
  return detail ? `[${detail}]` : '';
}

export function createChatHandoff(messages: readonly ChatHistoryMessage[], droppedCount: number): string {
  const rows: string[] = [];
  let handoff = [CHAT_HANDOFF_HEADER, handoffOmission(droppedCount)].filter(Boolean).join('\n\n');
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const name = readableHandoffText(message.fromName ?? '').replace(/[\n\t]/g, ' ').trim();
    const speaker = name || (message.role === 'user' ? 'You' : 'Agent');
    const row = `${speaker}: ${readableHandoffText(message.text)}`;
    const omitted = droppedCount + index;
    const candidate = [CHAT_HANDOFF_HEADER, handoffOmission(omitted), row, ...rows].filter(Boolean).join('\n\n');
    if (candidate.length > CHAT_HANDOFF_MAX_CHARS) {
      if (rows.length === 0) {
        const prefix = `${CHAT_HANDOFF_HEADER}\n\n${handoffOmission(omitted, true)}\n\n`;
        return prefix + row.slice(0, CHAT_HANDOFF_MAX_CHARS - prefix.length).replace(/[\ud800-\udbff]$/, '');
      }
      break;
    }
    rows.unshift(row);
    handoff = candidate;
  }
  return handoff;
}

export function parseMessagesImportPayload(raw: unknown): TranscriptParseResult<MessageLogItem> {
  const base = parseBasePayload(raw, 'messages');
  if (!base.ok) {
    return base;
  }
  return { ok: true, messages: normalizeMessageLogItems(base.messages), truncation: base.truncation };
}

function parseBasePayload(raw: unknown, kind: TranscriptKind): TranscriptParseResult<unknown> {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'Invalid JSON.' };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Import file must contain a JSON object.' };
  }
  const payload = parsed as { kind?: unknown; messages?: unknown; truncation?: unknown };
  if (payload.kind !== kind) {
    return { ok: false, error: `Import file must have kind "${kind}".` };
  }
  if (!Array.isArray(payload.messages)) {
    return { ok: false, error: 'Import file must contain a messages array.' };
  }
  return { ok: true, messages: payload.messages, truncation: parseTruncation(payload.truncation) };
}

function normalizeMessageLogItems(items: unknown[]): MessageLogItem[] {
  const out: MessageLogItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const candidate = item as Partial<MessageLogItem>;
    if (
      typeof candidate.time !== 'string' ||
      typeof candidate.from !== 'string' ||
      typeof candidate.to !== 'string' ||
      typeof candidate.type !== 'string'
    ) {
      continue;
    }
    out.push({
      timestamp: typeof candidate.timestamp === 'string' && Number.isFinite(Date.parse(candidate.timestamp))
        ? new Date(candidate.timestamp).toISOString()
        : undefined,
      time: candidate.time,
      from: candidate.from,
      to: candidate.to,
      type: candidate.type,
      priority: typeof candidate.priority === 'string' ? candidate.priority : 'normal',
      content: typeof candidate.content === 'string' ? candidate.content : '',
    });
  }
  return out;
}

function normalizeTruncation(value: TranscriptTruncation, messageCount: number): TranscriptTruncation {
  const limit = Math.max(0, Math.floor(Number(value.limit) || 0));
  const droppedItems = Math.max(0, Math.floor(Number(value.droppedItems) || 0));
  return {
    occurred: droppedItems > 0,
    droppedItems,
    retainedItems: messageCount,
    limit,
  };
}

function parseTruncation(value: unknown): TranscriptTruncation | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const candidate = value as Partial<TranscriptTruncation>;
  if (!Number.isFinite(candidate.droppedItems) || !Number.isFinite(candidate.limit)) {
    return undefined;
  }
  return normalizeTruncation({
    occurred: candidate.occurred === true,
    droppedItems: Number(candidate.droppedItems),
    retainedItems: Number(candidate.retainedItems),
    limit: Number(candidate.limit),
  }, Number.isFinite(candidate.retainedItems) ? Number(candidate.retainedItems) : 0);
}
