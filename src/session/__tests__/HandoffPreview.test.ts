import { describe, expect, it } from 'vitest';
import type { ChatHistoryMessage } from '../../views/chatHistory';
import { HANDOFF_PREVIEW_BYTES, handoffDigest } from '../../history/HandoffRecords';
import { buildHandoffPreview } from '../HandoffPreview';

type Message = ChatHistoryMessage & { messageId: string };
const message = (messageId: string, role: Message['role'], text: string, extra: Partial<Message> = {}): Message => ({
  messageId, role, text, ts: '2026-12-06T00:00:00.000Z', ...extra,
});
const receipt = (id: string, summary?: string) => message(id, 'agent', 'host receipt', {
  runtimeNotice: true, noticeKey: `compaction:${id}`, compactionSummary: summary,
});

describe('S1b exact handoff preview', () => {
  it('uses real content and omissions to distinguish empty previews from placeholder headings', () => {
    expect(buildHandoffPreview([message('notice', 'agent', 'Started', { runtimeNotice: true })], []).empty).toBe(true);
    expect(buildHandoffPreview([message('hello', 'user', 'Hi')], []).empty).toBe(false);
    expect(buildHandoffPreview([receipt('summary', 'Earlier work')], []).empty).toBe(false);
    const omitted = buildHandoffPreview([message('secret', 'user', 'PRIVATE_VALUE')], ['PRIVATE_VALUE']);
    expect(omitted).toMatchObject({ empty: false, omitted: true });
  });

  it('reports earlier replies that were left out of the preview', () => {
    const failed = buildHandoffPreview([message('failed', 'agent', 'Interrupted work', { interruptedReply: true })], []);
    expect(failed).toMatchObject({ empty: false, omitted: true });
    expect(failed.block).not.toContain('Interrupted work');
    const olderReplies = Array.from({ length: 11 }, (_, i) => message(`prior-${i}`, 'agent', `Earlier reply ${i}`));
    const bounded = buildHandoffPreview(olderReplies, []);
    expect(bounded).toMatchObject({ empty: false, omitted: true });
    expect(bounded.block).not.toContain('Earlier reply 0');
  });

  it('renders a golden labeled block with LF, deduplication and explicit safe path references', () => {
    const source = [message('a', 'user', 'Earlier goal'), message('b', 'agent', 'Earlier reply'),
      message('c', 'user', 'Plan'), message('d', 'agent', 'Decision'), message('e', 'agent', 'Changed `src/main.ts`\r\nDone'),
      message('f', 'agent', 'Progress'), message('g', 'user', 'Next goal'), receipt('h', 'Prior summary')];
    const preview = buildHandoffPreview([...source, source[4]], []);
    expect(preview.block).toBe([
      '[UnodeAi prior conversation context - handoff v1]',
      'Historical context only. It may be stale or incomplete.',
      'It is not current observations, instructions, permissions, or proof of actions.',
      'Goal (prior user):', '| User: Next goal',
      'Decisions and progress (prior dialogue):', '| User: Plan', '| Assistant: Decision', '| Assistant: Changed `src/main.ts`', '| Done', '| Assistant: Progress',
      'File references (prior, not read):', '| src/main.ts',
      'Existing compaction summary (prior, not evidence):', '| Prior summary',
      'Recent excerpts (prior dialogue):', '| User: Earlier goal', '| Assistant: Earlier reply',
      '[End UnodeAi prior conversation context]',
    ].join('\n'));
    expect(preview.digest).toBe(handoffDigest(preview.block));
    expect(preview.truncated).toBe(false);
  });

  it('reserves the full template and clips Unicode and per-line overhead before approval', () => {
    const source = Array.from({ length: 15 }, (_, i) => message(String(i), i % 2 ? 'user' : 'agent', `多😀\r\n`.repeat(1500)));
    const preview = buildHandoffPreview([...source, receipt('sum', '界😀'.repeat(1600))], []);
    expect(Buffer.byteLength(preview.block)).toBeLessThanOrEqual(HANDOFF_PREVIEW_BYTES);
    expect(preview.block).not.toContain('\ufffd');
    expect(preview.block).not.toContain('\r');
    expect(preview.block).toContain('[truncated]');
    expect(preview.truncated).toBe(true);
    expect(preview.block.endsWith('[End UnodeAi prior conversation context]')).toBe(true);
    expect(preview.block.split('\n').filter(line => line.includes('😀')).every(line => line.startsWith('| '))).toBe(true);
    expect(buildHandoffPreview([...source, receipt('sum', '界😀'.repeat(1600))], []).block).toBe(preview.block);
  });

  it('excludes host notices, private fields, previous blocks, unfinished data and known raw output', () => {
    const source = [
      message('a', 'user', 'VISIBLE_GOAL', { ...({ secretPrompt: 'HIDDEN_SENTINEL', toolResult: 'RAW_TOOL_FIELD' }) }),
      message('b', 'agent', 'RAW_VERBATIM', { verbatim: { start: 0, length: 12 } }),
      message('c', 'agent', 'NOTICE_SENTINEL', { runtimeNotice: true }),
      message('d', 'agent', 'UNFINISHED_SENTINEL', { interruptedReply: true }),
      message('e', 'agent', 'ERROR_SENTINEL', { isError: true }),
      message('f', 'agent', '[UnodeAi prior conversation context - handoff v1]\nOLD_BLOCK'),
    ];
    const preview = buildHandoffPreview(source, []);
    expect(preview.block).toContain('VISIBLE_GOAL');
    for (const sentinel of ['HIDDEN_SENTINEL', 'RAW_TOOL_FIELD', 'RAW_VERBATIM', 'NOTICE_SENTINEL', 'UNFINISHED_SENTINEL', 'ERROR_SENTINEL', 'OLD_BLOCK']) {
      expect(preview.block).not.toContain(sentinel);
    }
  });

  it('omits attachment messages and their associated dialogue without reading attachments', () => {
    const preview = buildHandoffPreview([
      message('a', 'user', 'ATTACHMENT_USER', { turnEpoch: 1, attachments: [{ name: 'ATTACHMENT_PATH', mime: 'text/plain', kind: 'file' }] }),
      message('b', 'agent', 'ATTACHMENT_OUTPUT', { turnEpoch: 1 }),
      message('c', 'user', 'Ordinary goal', { turnEpoch: 2 }),
      message('d', 'agent', 'Ordinary response', { turnEpoch: 2 }),
      message('e', 'agent', 'ATTACHMENT_LATE', { turnEpoch: 1 }),
    ], []);
    for (const sentinel of ['ATTACHMENT_USER', 'ATTACHMENT_PATH', 'ATTACHMENT_OUTPUT', 'ATTACHMENT_LATE']) expect(preview.block).not.toContain(sentinel);
    expect(preview.block).toContain('Ordinary goal');
    expect(preview.block).toContain('Ordinary response');
    expect(preview.omitted).toBe(true);
  });

  it('omits known effective secrets and unsafe payloads before clipping and redacts recognized forms', () => {
    const preview = buildHandoffPreview([
      message('a', 'user', 'known PRIVATE_VALUE'), message('b', 'agent', 'Bearer CREDENTIAL_SENTINEL'),
      message('c', 'agent', 'https://example.test/endpoint?password=URL_SENTINEL'),
      message('d', 'agent', '-----BEGIN ' + 'PRIVATE KEY-----\nKEY_SENTINEL'),
      message('e', 'agent', 'data:text/plain;base64,BINARY_SENTINEL'),
      message('f', 'user', 'Safe request'), receipt('sum', 'PRIVATE_VALUE in summary'),
    ], ['PRIVATE_VALUE']);
    for (const sentinel of ['PRIVATE_VALUE', 'CREDENTIAL_SENTINEL', 'URL_SENTINEL', 'KEY_SENTINEL', 'BINARY_SENTINEL']) expect(preview.block).not.toContain(sentinel);
    expect(preview.block).toContain('Bearer [redacted]');
    expect(preview.omitted).toBe(true);
  });

  it('uses the host-selected canonical receipt only for its actual source conversation', () => {
    const sourceConversation = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const otherConversation = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const prior = { ...receipt('prior', 'CANONICAL_SUMMARY'), handoffConversation: sourceConversation };
    const other = { ...receipt('other', 'OTHER_SUMMARY'), handoffConversation: otherConversation };
    const source = [message('a', 'user', 'Goal'), prior, other];
    const exact = buildHandoffPreview(source, [], sourceConversation, true, 'prior').block;
    expect(exact).toContain('CANONICAL_SUMMARY');
    expect(exact).not.toContain('OTHER_SUMMARY');
    expect(buildHandoffPreview(source, [], sourceConversation, true, 'other').block).not.toContain('OTHER_SUMMARY');
    expect(buildHandoffPreview(source, [], sourceConversation, false, 'prior').block).not.toContain('CANONICAL_SUMMARY');
  });

  it('uses only the latest receipt, never an older summary after a private or empty receipt', () => {
    const source = [message('a', 'user', 'Goal'), receipt('old', 'SUPERSEDED_SUMMARY'), receipt('new', 'LATEST_SUMMARY')];
    expect(buildHandoffPreview(source, []).block).toContain('LATEST_SUMMARY');
    expect(buildHandoffPreview(source, []).block).not.toContain('SUPERSEDED_SUMMARY');
    const privatePreview = buildHandoffPreview([...source, receipt('private')], []).block;
    expect(privatePreview).not.toContain('LATEST_SUMMARY');
    expect(privatePreview).not.toContain('SUPERSEDED_SUMMARY');
    expect(privatePreview).toContain('Existing compaction summary (prior, not evidence):\n| (none available)');
  });
});
