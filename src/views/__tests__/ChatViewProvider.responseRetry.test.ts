import { projectedRows } from './support/transcriptFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { ChatViewProvider, type ChatViewDeps } from '../ChatViewProvider';
import { deserializeChatHistory, serializeChatHistory } from '../chatHistory';
import { createChatExportPayload, parseChatImportPayload } from '../transcriptPort';
import { bootWebviewScript, type WebviewElement } from './support/webviewBoot';
import type { ResponseRetry } from '../../backend/ResponseRetry';
import { SessionManager } from '../../session/SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { OpenAICompatBackend } from '../../backend/OpenAICompatBackend';
import type { AgentConfig } from '../../types';
import { parseTurnInterruption } from '../../backend/TurnInterruption';
import { codexNativeErrorDetail } from '../../backend/CodexSandboxDiagnostic';

vi.mock('vscode', () => ({}));
const retry: ResponseRetry = { previousAttempt: 1, attempt: 2, reason: 'connection-lost' };
const providers: ChatViewProvider[] = [];
afterEach(() => providers.splice(0).forEach(provider => provider.dispose()));
function setup() {
  const store = new Map<string, unknown>();
  const deps: ChatViewDeps = { listAgents: () => [{ id: 'pm', name: 'PM', role: 'pm', backend: 'openai-compat' }],
    send: vi.fn(), interject: vi.fn(), interrupt: vi.fn(), onReply: () => () => {},
    state: { get: <T>(key: string) => store.get(key) as T | undefined, update: async (key, value) => { store.set(key, value); } },
    getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval: vi.fn() };
  const create = () => { const provider = new ChatViewProvider({} as never, deps); provider.selectAgent('pm'); providers.push(provider); return provider; };
  return { provider: create(), create, store };
}
const messages = (provider: ChatViewProvider): any[] => projectedRows(provider);
const complete = (provider: ChatViewProvider, text: string, epoch = 1) => (provider as any).onReply({
  from: 'pm', fromName: 'PM', text, epoch, turnId: `turn-${epoch}`, isError: false,
});
const descendants = (node: WebviewElement): WebviewElement[] =>
  ((Array.isArray(node.children) ? node.children : []) as WebviewElement[]).flatMap(child => [child, ...descendants(child)]);

/** Execute production extension registration, not a copied event mapping. */
function wire(provider: ChatViewProvider, sessionManager: any = new EventEmitter(), events = ['session.responseRetry'], log = (_line: string) => {}) {
  const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'wireEvents');
  const registration = fn?.body?.statements.filter(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.expression.getText(source) === 'sessionManager'
    && ts.isStringLiteral(node.expression.arguments[0]) && events.includes(node.expression.arguments[0].text)) ?? [];
  expect(registration).toHaveLength(events.length);
  const js = ts.transpileModule(registration.map(node => node.getText(source)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('host', `with(host) { ${js} }`)({ sessionManager, chatViewProvider: provider, outputChannel: { warn: log } });
  return sessionManager;
}

describe('same-turn interrupted response fragments', () => {
  it('shows the F5 guidance and request ID in chat without a continue suggestion', async () => {
    const { provider, store } = setup();
    const bus = new MessageBus();
    const config: AgentConfig = { id: 'pm', name: 'PM', role: 'senior-dev', backend: 'openai-compat', skill: '', systemPrompt: '', model: 'deepseek-chat',
      provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, workingDirectory: process.cwd(), allowedTools: [], autoApprove: true };
    const send = vi.fn(async () => ({
      ok: false, status: 500, headers: new Headers({ 'x-request-id': 'filter-request-123', 'x-other': 'RAW_HEADER' }),
      text: async () => JSON.stringify({ error: { code: 'sensitive_words_detected', message: 'RAW_PROVIDER_ERROR PRIVATE_KEY' } }),
    }));
    const backend = new OpenAICompatBackend(config, send, undefined, undefined, undefined, { retryBaseMs: 0 }, undefined, send);
    const manager = new SessionManager(1, bus, { resolveEnv: async () => ({ ROAM_API_KEY: 'PRIVATE_KEY' }), createBackend: () => backend });
    try {
      manager.create(config); await manager.start('pm', { pin: 'take' });
      wire(provider, manager, ['session.interruptionDetail']);
      const ended = new Promise<void>(resolve => bus.subscribe({ from: 'pm', to: 'user', type: 'system.error' }, reply => {
        const metadata = reply.payload.metadata;
        (provider as any).onReply({ from: 'pm', fromName: 'PM', text: reply.payload.instruction, isError: true,
          epoch: metadata?.turnEpoch, turnId: metadata?.turnId, interruption: parseTurnInterruption(metadata?.interruption) });
        resolve();
      }));
      bus.send('user', 'pm', 'ask.question', { instruction: 'do it', mode: 'act' }); await ended;
      expect(send).toHaveBeenCalledTimes(1);
      const final = messages(provider).find(item => item.turnFinal)!;
      expect(final.text).toContain("The gateway's content filter refused this request.");
      expect(final.text).toContain('Send the request ID to your gateway administrator.');
      expect(final.text).not.toMatch(/continue|provider returned an error/i);
      const boot = bootWebviewScript((provider as any).getHtml({ cspSource: 'test:' }, 'sidebar'));
      const nodes = descendants(boot.elements.get('transcript')!);
      const disclosure = nodes.find(node => node.className === 'compaction-summary'
        && descendants(node).some(child => child.textContent.includes('Gateway request ID: filter-request-123')));
      expect(disclosure).toMatchObject({ open: true });
      expect(nodes.map(node => node.textContent).join('\n')).not.toMatch(/RAW_PROVIDER_ERROR|PRIVATE_KEY|RAW_HEADER/);
      expect(JSON.stringify([...store.values()])).not.toContain('filter-request-123');
    } finally { await manager.stop('pm'); manager.dispose(); }
  });

  it.each([true, false])('shows a Q7 redirect refusal in the failed turn and Output (streaming %s)', async streaming => {
    const { provider, store } = setup();
    const bus = new MessageBus();
    const log = vi.fn();
    const config: AgentConfig = { id: 'pm', name: 'PM', role: 'senior-dev', backend: 'openai-compat', skill: '', systemPrompt: '', model: 'deepseek-chat',
      provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, workingDirectory: process.cwd(), allowedTools: [], autoApprove: true };
    const send = vi.fn(async () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect', { cause: new Error('https://redirect.invalid PRIVATE_KEY') }) }); });
    const backend = new OpenAICompatBackend(config, send, undefined, undefined, undefined, { retryBaseMs: 0, maxRetries: 4 }, undefined, streaming ? send : undefined);
    const manager = new SessionManager(1, bus, { resolveEnv: async () => ({ ROAM_API_KEY: 'PRIVATE_KEY' }), createBackend: () => backend });
    const message = 'The gateway at https://ai.weroam.xyz/v1 returned an HTTP redirect. Redirects are refused. Set the direct API endpoint in Settings > Providers, or ask your gateway administrator to fix the address, then try again.';
    try {
      manager.create(config); await manager.start('pm', { pin: 'take' });
      wire(provider, manager, ['session.interruptionDetail'], log);
      const ended = new Promise<void>(resolve => {
        manager.on('session.interruptionDetail', e => {
          const { turnId, epoch, interruption } = e.data;
          (provider as any).onReply({ from: 'pm', fromName: 'PM', text: 'host summary', isError: true, epoch, turnId, interruption });
          resolve();
        });
      });
      bus.send('user', 'pm', 'ask.question', { instruction: 'do it', mode: 'act' }); await ended;
      expect(send).toHaveBeenCalledTimes(1);
      expect(messages(provider).find(item => item.turnFinal)?.interruptionDetail?.message).toBe(message);
      const boot = bootWebviewScript((provider as any).getHtml({ cspSource: 'test:' }, 'sidebar'));
      const nodes = descendants(boot.elements.get('transcript')!);
      const disclosure = nodes.find(node => node.className === 'compaction-summary'
        && descendants(node).some(child => String(child.textContent).includes(message)));
      expect(disclosure).toMatchObject({ open: true });
      expect(log).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(JSON.stringify([messages(provider), log.mock.calls])).not.toMatch(/redirect\.invalid|PRIVATE_KEY/);
      expect(JSON.stringify([...store.values()])).not.toContain(message);
    } finally { await manager.stop('pm'); manager.dispose(); }
  });

  it('keeps the recognised Codex folder check expandable, quoted, copyable and live-only', () => {
    if (process.platform !== 'win32') return;
    const { provider, create, store } = setup();
    const folder = "C:\\Owner's files\\$(do-not-execute)";
    const detail = codexNativeErrorDetail(new Error('helper_unknown_error'), folder);
    const interruption = { schemaVersion: 1, kind: 'provider-error', phase: 'native-turn', retry: 'native-unknown' } as const;
    provider.appendDelta('pm', 'partial', 1);
    wire(provider, new EventEmitter(), ['session.interruptionDetail']).emit('session.interruptionDetail', {
      sessionId: 'pm', data: { turnId: 'turn-1', epoch: 1, interruption, detail },
    });
    (provider as any).onReply({ from: 'pm', fromName: 'PM', text: 'host summary', isError: true, epoch: 1, turnId: 'turn-1', interruption });
    const boot = bootWebviewScript((provider as any).getHtml({ cspSource: 'test:' }, 'workbench'));
    const nodes = descendants(boot.elements.get('transcript')!);
    expect(nodes.some(node => node.textContent.includes('one possible cause'))).toBe(true);
    const command = "(Get-Acl -LiteralPath 'C:\\Owner''s files\\$(do-not-execute)').Owner";
    expect(nodes.some(node => node.textContent === command)).toBe(true);
    const button = nodes.find(node => node.textContent === 'Copy read-only check')!;
    expect(button).toBeDefined();
    vi.useFakeTimers();
    try {
      boot.dispatchElementEvent(button, 'click', { stopPropagation() {} });
      expect(boot.postedMessages).toContainEqual({ command: 'copyChatText', page: expect.any(String), id: expect.any(Number), text: command });
    } finally { vi.useRealTimers(); }
    expect(JSON.stringify([...store.values()])).not.toContain('codexSandboxFolder');
    expect(JSON.stringify(provider.exportSelected())).not.toContain('codexSandboxFolder');
    expect(messages(create()).find(item => item.turnFinal)?.interruptionDetail).toBeUndefined();
  });
  it('shows immutable live-only details as plain text, while storage/export/import and reload retain no diagnostic text', () => {
    const { provider, create, store } = setup(); const log = vi.fn();
    const interruption = { schemaVersion: 1, kind: 'connection-lost', phase: 'reading-response', retry: 'exhausted', attempts: 2 } as const;
    const detail = { schemaVersion: 1, name: 'TypeError', code: 'EPIPE', message: 'PRIVATE_DIAGNOSTIC <script>bad()</script> [link](https://bad.invalid)\nline2' } as const;
    provider.appendDelta('pm', 'partial', 1);
    wire(provider, new EventEmitter(), ['session.interruptionDetail'], log).emit('session.interruptionDetail', {
      sessionId: 'pm', data: { turnId: 'turn-1', epoch: 1, interruption, detail },
    });
    (provider as any).onReply({ from: 'pm', fromName: 'PM', text: 'host summary', isError: true, epoch: 1, turnId: 'turn-1', interruption });
    provider.recordInterruptionDetail('pm', 'turn-1', 1, { ...detail, message: 'PRIVATE_REPLACEMENT' });
    expect(messages(provider).find(item => item.turnFinal).interruptionDetail).toEqual(detail);
    const boot = bootWebviewScript((provider as any).getHtml({ cspSource: 'test:' }, 'sidebar'));
    const nodes = descendants(boot.elements.get('transcript')!);
    expect(nodes.some(node => String(node.textContent).includes('PRIVATE_DIAGNOSTIC'))).toBe(true);
    const disclosure = nodes.find(node => node.className === 'compaction-summary'
      && descendants(node).some(child => String(child.textContent).includes('PRIVATE_DIAGNOSTIC')))!;
    expect(disclosure).toBeDefined();
    const original = descendants(disclosure).find(node => node.className === 'body')!;
    expect(original.textContent).toBe(`TypeError [EPIPE]\n${detail.message}`);
    expect(original.innerHTML).toBe(''); expect(original.children).toEqual([]);
    expect(String(log.mock.calls[0][0])).not.toContain('\n');
    expect(JSON.stringify([...store.values()])).not.toContain('PRIVATE_DIAGNOSTIC');
    const exported = provider.exportSelected()!;
    expect(JSON.stringify(exported)).not.toMatch(/PRIVATE_DIAGNOSTIC|PRIVATE_REPLACEMENT|interruptionDetail/);
    expect(messages(create()).find(item => item.turnFinal).interruptionDetail).toBeUndefined();
    provider.importToSelected(exported.messages);
    expect(messages(provider).find(item => item.turnFinal).interruptionDetail).toBeUndefined();
  });

  it('bounds the private detail cache and drops it when the conversation/agent is removed', () => {
    const { provider } = setup(); const detail = { schemaVersion: 1, name: 'Error', message: 'PRIVATE_DIAGNOSTIC' } as const;
    provider.appendDelta('pm', 'work', 1);
    for (let i = 0; i <= 50; i++) provider.recordInterruptionDetail('pm', `turn-${i}`, 1, detail);
    expect((provider as any).interruptionDetails.size).toBe(50);
    expect((provider as any).interruptionDetails.has(JSON.stringify(['pm', 'turn-0']))).toBe(false);
    provider.recordInterruptionDetail('pm', 'stale', 0, detail);
    expect((provider as any).interruptionDetails.size).toBe(50);
    expect((provider as any).interruptionDetails.has(JSON.stringify(['pm', 'stale']))).toBe(false);
    expect((provider as any).interruptionDetails.has(JSON.stringify(['pm', 'turn-1']))).toBe(true);
    provider.clearAgent('pm'); expect((provider as any).interruptionDetails.size).toBe(0);
  });
  it('passes only a valid typed error interruption through the production bus-to-chat reply adapter', () => {
    const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
    const matches: ts.PropertyAssignment[] = [];
    const visit = (node: ts.Node) => { if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'onReply') matches.push(node); ts.forEachChild(node, visit); };
    visit(source); expect(matches).toHaveLength(1);
    const bus = new MessageBus(); const received: any[] = [];
    const host = { messageBus: bus, parseTurnInterruption, resolveAgentName: () => 'PM',
      parseDelegationCounts: () => undefined, parseChatVerbatim: () => undefined, parseResponseOutcome: () => undefined,
      parseTurnOutcomeReceipt: () => undefined, parseChatTurnTrigger: () => undefined, cliRuntimeFailureNotice: () => undefined,
      normalizeEpoch: (value: unknown) => value, cb: (reply: unknown) => received.push(reply),
      // v0.9.103: the adapter hands each reply to deliverReply, which shows it with what it closed; here, at once.
      deliverReply: (show: () => void) => show(),
      // v0.9.110: the request of the turn that just ended, read as its reply is published.
      sessionManager: { finishedTurnRequest: (agentId: string) => (agentId === 'pm' ? 'request-1' : undefined) } };
    const js = ts.transpileModule(`const bind = ${matches[0].initializer.getText(source)}; bind(cb);`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    new Function('host', `with(host) { ${js} }`)(host);
    const interruption = { schemaVersion: 1, kind: 'connection-lost', phase: 'reading-response', retry: 'exhausted', attempts: 2 };
    bus.send('pm', 'user', 'system.error', { instruction: 'host summary', metadata: { interruption: { ...interruption, raw: 'PRIVATE_DETAIL' } } });
    bus.send('pm', 'user', 'task.complete', { instruction: 'success', metadata: { interruption } });
    bus.send('pm', 'user', 'system.error', { instruction: 'old error', metadata: { interruption: { ...interruption, schemaVersion: 2 } } });
    expect(received[0].interruption).toEqual(interruption);
    expect(received[1].interruption).toBeUndefined(); expect(received[2].interruption).toBeUndefined();
    expect(JSON.stringify(received)).not.toContain('PRIVATE_DETAIL');
    // v0.9.110: only a completed answer carries the request a reply suggestion is accounted under.
    expect(received[1].requestId).toBe('request-1');
    expect(received[0].requestId).toBeUndefined(); expect(received[2].requestId).toBeUndefined();
    // v0.9.102 (the Owner's decision): replies carry no PM status, so none reaches the chat, even when one is sent.
    const pmStatus = { row: 11, state: 'Idle', now: 'Nothing is running.', why: 'the PM finished its reply' };
    bus.send('pm', 'user', 'task.complete', { instruction: 'answered', metadata: { pmStatus } });
    expect(received[3]).not.toHaveProperty('pmStatus');
  });
  it('keeps the last un-retried partial text before the host interruption summary across reload/export/import', () => {
    const { provider, create } = setup();
    const interruption = { schemaVersion: 1, kind: 'connection-lost', phase: 'reading-response', retry: 'exhausted', attempts: 2 } as const;
    provider.appendDelta('pm', 'last partial text', 1); provider.appendReasoning('pm', 'unfinished analysis', 1);
    (provider as any).onReply({ from: 'pm', fromName: 'PM', text: 'Fixed host summary', isError: true, epoch: 1, turnId: 'turn-1', interruption });
    for (const current of [provider, create()]) {
      const rows = messages(current).filter(item => item.kind === 'message');
      expect(rows.map(row => row.text)).toEqual(['last partial text', 'Fixed host summary']);
      expect(rows[0]).toMatchObject({ interruptedReply: true }); expect(rows[0].turnFinal).toBeUndefined();
      expect(rows[0].incompleteReply).toBeUndefined();
      expect(rows[1]).toMatchObject({ turnFinal: true, isError: true, interruption });
      expect(messages(current).find(item => item.kind === 'reasoning').nonConclusion).toBe(true);
      const exported = current.exportSelected()!;
      expect(deserializeChatHistory(exported.messages)).toMatchObject([
        { interruptedReply: true }, { interruption },
      ]);
      const boot = bootWebviewScript((current as any).getHtml({ cspSource: 'test:' }, 'sidebar'));
      const nodes = descendants(boot.elements.get('transcript')!);
      expect(nodes.filter(node => node.textContent === 'Partial reply (turn interrupted)')).toHaveLength(1);
      expect(nodes.some(node => String(node.className).split(' ').includes('conclusion'))).toBe(false);
      expect(nodes.some(node => node.textContent === 'Incomplete reply fragment (automatically retried)')).toBe(false);
    }
  });
  it('runs actual SSE failure → resend → SessionManager → extension registrations → preserved transcript', async () => {
    const { provider } = setup(); const bus = new MessageBus(); let sends = 0;
    const config: AgentConfig = { id: 'pm', name: 'PM', role: 'senior-dev', backend: 'openai-compat', skill: '', systemPrompt: '', model: 'deepseek-chat',
      provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' }, workingDirectory: process.cwd(), allowedTools: ['read'], autoApprove: true };
    const backend = new OpenAICompatBackend(config, vi.fn(), undefined, undefined, undefined, { retryBaseMs: 0 }, undefined,
      async () => { const first = ++sends === 1; return { ok: true, status: 200, body: (async function* () {
        yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: first ? 'incomplete' : 'replacement' } }] })}\n\n`);
        if (first) throw new TypeError('terminated');
        yield Buffer.from('data: [DONE]\n\n');
      })() }; });
    const manager = new SessionManager(1, bus, { resolveEnv: async () => ({ ROAM_API_KEY: 'PRIVATE_KEY' }), createBackend: () => backend });
    try {
      manager.create(config); await manager.start('pm', { pin: 'take' });
      wire(provider, manager, ['session.stream', 'session.reasoning', 'session.responseRetry']);
      const ended = new Promise<void>(resolve => backend.onEvent(event => {
        if (event.kind === 'turn_complete') { complete(provider, event.result.text); resolve(); }
      }));
      bus.send('user', 'pm', 'ask.question', { instruction: 'do it', mode: 'act' }); await ended;
      expect(sends).toBe(2);
      const rows = messages(provider).filter(item => item.kind === 'message');
      expect(rows.map(row => row.text)).toEqual(['incomplete', 'replacement']);
      expect(rows[0].incompleteReply).toEqual(retry); expect(rows[0].turnFinal).toBeUndefined();
      expect(rows[1].turnFinal).toBe(true);
      expect(bus.query({ from: 'pm', type: 'task.complete' })).toHaveLength(1);
    } finally { await manager.stop('pm'); manager.dispose(); }
  });
  it('never promotes a prior fragment when the replacement arrives buffered with identical text', () => {
    const { provider } = setup(); provider.appendDelta('pm', 'same text', 1);
    provider.sealRetriedResponse('pm', retry, 1);
    complete(provider, 'same text');
    const rows = messages(provider).filter(message => message.kind === 'message');
    expect(rows).toHaveLength(2); expect(rows[0].incompleteReply).toEqual(retry);
    expect(rows[0].turnFinal).toBeUndefined(); expect(rows[1].turnFinal).toBe(true);
  });
  it('seals exactly the old buffer through real extension wiring, and keeps one separate final even when text is identical', () => {
    const { provider, create } = setup();
    provider.appendDelta('pm', 'half <script>unsafe()</script>', 1);
    provider.appendReasoning('pm', 'Old analysis', 1);
    wire(provider).emit('session.responseRetry', { sessionId: 'pm', data: { retry, epoch: 1 } });
    provider.appendDelta('pm', 'half <script>unsafe()</script>', 1);
    // A duplicate/older event must not seal the new attempt or consume its buffer.
    provider.sealRetriedResponse('pm', retry, 1);
    complete(provider, 'half <script>unsafe()</script>');
    for (const current of [provider, create()]) {
      const rows = messages(current).filter(message => message.kind === 'message');
      expect(rows.map(row => row.text)).toEqual(['half <script>unsafe()</script>', 'half <script>unsafe()</script>']);
      expect(rows[0].incompleteReply).toEqual(retry); expect(rows[0].turnFinal).toBeUndefined();
      expect(rows[1].incompleteReply).toBeUndefined(); expect(rows[1].turnFinal).toBe(true);
      expect(rows[0].seq).toBeLessThan(rows[1].seq);
      expect(messages(current).find(item => item.kind === 'reasoning')).toMatchObject({ text: 'Old analysis', nonConclusion: true });
      const boot = bootWebviewScript((current as any).getHtml({ cspSource: 'test:' }, 'sidebar'));
      const nodes = descendants(boot.elements.get('transcript')!);
      expect(nodes.filter(node => node.textContent === 'Incomplete reply fragment (automatically retried)')).toHaveLength(1);
      expect(nodes.filter(node => String(node.className).split(' ').includes('conclusion'))).toHaveLength(1);
      expect(nodes.some(node => String(node.tagName).toLowerCase() === 'script')).toBe(false);
    }
  });

  it('rejects stale, invalid and post-terminal retry observations without restarting a turn', () => {
    const { provider } = setup();
    provider.appendDelta('pm', 'old', 1); provider.sealRetriedResponse('pm', retry, 0);
    provider.sealRetriedResponse('pm', { ...retry, attempt: 1 }, 1);
    expect(messages(provider).some(item => item.incompleteReply)).toBe(false);
    complete(provider, 'old'); provider.sealRetriedResponse('pm', retry, 1);
    provider.appendDelta('pm', 'new', 2); provider.sealRetriedResponse('pm', retry, 1);
    complete(provider, 'new', 2);
    expect(messages(provider).filter(item => item.turnFinal)).toHaveLength(2);
    expect(messages(provider).some(item => item.incompleteReply || item.live)).toBe(false);
  });

  it.each([{ incompleteReply: retry }, { interruptedReply: true as const }])('keeps a display-only fragment %j through import and strips terminal claims', fragment => {
    const raw = { role: 'agent' as const, text: 'partial', ts: '2026-10-24T00:00:00Z', ...fragment,
      turnFinal: true as const, turnTiming: { elapsedMs: 1000 }, completionState: 'complete', runtimeNotice: true,
      noticeKey: 'forged', delegationReceipt: { accepted: 9, refused: 0, pending: 0 },
      turnOutcome: { schemaVersion: 1 }, extra: 'PRIVATE_METADATA' };
    const rows = deserializeChatHistory([raw]);
    expect(rows[0]).toMatchObject({ text: 'partial', ...fragment });
    expect(rows[0].turnFinal).toBeUndefined(); expect(rows[0].turnTiming).toBeUndefined();
    expect(rows[0].completionState).toBeUndefined(); expect(rows[0].turnOutcome).toBeUndefined();
    expect(rows[0].delegationReceipt).toBeUndefined(); expect(rows[0].runtimeNotice).toBeUndefined();
    const exported = createChatExportPayload({ id: 'pm', name: 'PM', role: 'pm' }, rows);
    const imported = parseChatImportPayload(JSON.parse(JSON.stringify(exported)));
    expect(imported.ok && imported.messages).toEqual(serializeChatHistory(rows));
    expect(JSON.stringify(exported)).not.toContain('PRIVATE_METADATA');
    expect(deserializeChatHistory([{ ...raw, incompleteReply: { ...retry, attempt: 100_001 } }])[0].incompleteReply).toBeUndefined();
    expect(deserializeChatHistory([{ role: 'user', text: 'user', ts: '', incompleteReply: retry }])[0].incompleteReply).toBeUndefined();
  });

  it('does not manufacture empty text fragments for hidden-only retries', () => {
    const { provider } = setup(); provider.appendReasoning('pm', 'analysis', 1);
    provider.sealRetriedResponse('pm', retry, 1); provider.appendDelta('pm', 'answer', 1); complete(provider, 'answer');
    expect(messages(provider).filter(item => item.kind === 'message')).toHaveLength(1);
    expect(messages(provider).some(item => item.incompleteReply)).toBe(false);
  });
});
