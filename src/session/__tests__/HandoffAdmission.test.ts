import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryStore } from '../../history/HistoryStore';
import { HistoryService } from '../../history/HistoryService';
import { handoffDigest } from '../../history/HandoffRecords';
import { MessageBus } from '../../bus/MessageBus';
import { SessionManager } from '../SessionManager';
import { resolveHandoffIdentity } from '../HandoffIdentity';
import type { HandoffJournal } from '../HandoffClaim';
import { isNewHumanHandoffSend } from '../HandoffAdmission';
import type { AgentBackend, BackendEvent, BackendEventHandler, ConversationSnapshot, TurnAttachments } from '../../backend/AgentBackend';
import type { AgentConfig } from '../../types';

const agentId = 'dev';
const config: AgentConfig = {
  id: agentId, name: 'Developer', role: 'senior-dev', skill: '', provider: { providerId: 'codex', apiKeySecretName: 'NONE' },
  model: 'test-model', backend: 'codex', systemPrompt: '', autoApprove: true, allowedTools: [],
};
const preview = '[UnodeAi prior conversation context - handoff v1]\n| Test prior text\n[End UnodeAi prior conversation context]';
const target = { identity: resolveHandoffIdentity('codex', 'codex', null), conversation: randomUUID() };

class FakeBackend implements AgentBackend {
  readonly agentId = agentId;
  readonly snapshotKind = 'codex' as const;
  readonly handoffAcceptance = true as const;
  turns: Array<{ text: string; attachments?: TurnAttachments }> = [];
  starts = 0;
  private handler?: BackendEventHandler;
  onEvent(handler: BackendEventHandler) { this.handler = handler; return () => { this.handler = undefined; }; }
  async start() { this.starts++; }
  sendUserTurn(text: string, attachments?: TurnAttachments) { this.turns.push({ text, attachments }); }
  async stop() { this.emit({ kind: 'exit', code: 0 }); }
  isAlive() { return true; }
  restore() { return true; }
  snapshot(): ConversationSnapshot { return { version: 3, backend: 'codex', messages: [] }; }
  emit(event: BackendEvent) { this.handler?.(event); }
  done() { this.emit({ kind: 'turn_complete', result: { text: 'ok', isError: false } }); }
}

describe('S1b central handoff admission, fake transport only', () => {
  let dir: string;
  let store: HistoryStore;
  let mgr: SessionManager | undefined;
  let snapshot: ConversationSnapshot | undefined;
  let failMarker: boolean;
  let journal: HandoffJournal;
  let service: HistoryService;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unode-handoff-admission-'));
    store = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID() });
    snapshot = { version: 4, backend: 'codex', hostTurnState: 'complete', conversationIdentity: target, messages: [] };
    failMarker = false;
    const bridgeKeys = new Map<string, unknown>();
    service = new HistoryService({
      open: async () => store,
      state: { get: key => bridgeKeys.get(key), update: async (key, value) => { bridgeKeys.set(key, value); } },
    });
    await service.refreshHandoff(agentId);
    journal = {
      state: id => service.handoffState(id),
      refresh: async id => (await service.refreshHandoff(id))?.handoffState(id),
      append: body => service.appendHandoff(body),
      claimPrefixCurrent: () => service.handoffClaimPrefixCurrent(),
    };
  });

  afterEach(async () => {
    mgr?.dispose();
    mgr = undefined;
    await store.dispose();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function requireChoice(choice?: 'approve' | 'fresh') {
    const intentId = randomUUID();
    const base = { kind: 'handoff' as const, v: 1 as const, agentId, intentId };
    expect(await store.appendHandoff({ ...base, op: 'require', expected: 0,
      source: { identity: null, conversation: randomUUID(), ...store.handoffSource(agentId) }, target,
      configBefore: null, configAfter: handoffDigest('test'), path: 'builder' })).toBe(true);
    if (choice === 'approve') expect(await store.appendHandoff({ ...base, op: 'approve', expected: store.handoffState(agentId).revision, preview, previewDigest: handoffDigest(preview) })).toBe(true);
    if (choice === 'fresh') expect(await store.appendHandoff({ ...base, op: 'fresh', expected: store.handoffState(agentId).revision })).toBe(true);
    if (choice) expect(await store.appendHandoff({ ...base, op: 'configured', expected: store.handoffState(agentId).revision })).toBe(true);
    return intentId;
  }

  function harness(overrides: Partial<AgentConfig> = {}) {
    const bus = new MessageBus();
    const backend = new FakeBackend();
    const created = vi.fn(() => backend);
    mgr = new SessionManager(5, bus, {
      createBackend: created,
      resolveEnv: async () => ({}),
      handoffJournal: journal,
      resolveConversationDestination: () => ({ connectionId: 'codex', endpoint: null }),
      loadSnapshot: () => snapshot,
      saveSnapshot: (_id, next) => {
        if (failMarker && next.hostTurnState === 'incomplete') throw new Error('marker write failed');
        snapshot = structuredClone(next);
      },
      clearSnapshot: () => { snapshot = undefined; },
    });
    mgr.create({ ...config, ...overrides });
    const start = async () => { await mgr!.start(agentId, { pin: 'take' }); backend.emit({ kind: 'ready' }); };
    const human = () => bus.send('user', agentId, 'ask.question', { instruction: 'New question' }, 'normal', undefined, undefined, 'typed-send');
    return { bus, backend, created, start, human };
  }

  it('explicit New conversation persists the same fresh UUID as its fence and does not carry approved bytes', async () => {
    const original = await requireChoice('approve');
    const env = harness();
    await mgr!.newModelConversation(agentId);
    env.backend.emit({ kind: 'ready' });
    const state = store.handoffState(agentId);
    expect(state.current).toBeUndefined();
    expect(state.fence?.conversation).toBe(snapshot?.conversationIdentity?.conversation);
    expect(state.fence?.conversation).not.toBe(target.conversation);
    expect(state.repair).toBe(false);
    expect(store.handoffVerdict('ho-' + original + '-approve')).toBe('accepted');
    expect(env.backend.turns).toHaveLength(0);
    const read = vi.spyOn(store, 'refresh');
    const write = vi.spyOn(store, 'append');
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    expect(env.backend.turns[0].attachments?.handoff).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('explicit reset refuses a known unresolved claim and leaves the saved conversation alone', async () => {
    const intentId = await requireChoice('approve');
    expect(await store.appendHandoff({ kind: 'handoff', v: 1, agentId, intentId, op: 'attempt',
      expected: store.handoffState(agentId).revision, requestId: 'unresolved' })).toBe(true);
    const env = harness();
    const before = structuredClone(snapshot);
    await expect(mgr!.newModelConversation(agentId)).rejects.toThrow('A previous conversation handoff may have been sent. Wait for the earlier request to settle, or close its original window and review again.');
    expect(snapshot).toEqual(before);
    expect(store.handoffState(agentId).fence).toBeUndefined();
    expect(env.created).not.toHaveBeenCalled();
  });

  it('explicit New conversation uses the real history service even with an aged approval gap', async () => {
    const intentId = await requireChoice('approve');
    const files = await fsp.readdir(path.join(dir, 'events'));
    const approval = (await Promise.all(files.filter(name => /^\d{12}\.json$/.test(name)).map(async name =>
      ({ name, raw: JSON.parse(await fsp.readFile(path.join(dir, 'events', name), 'utf8')) })))).find(entry =>
      entry.raw.eventId === 'ho-' + intentId + '-approve')!;
    expect(approval).toBeTruthy();
    await store.dispose();
    const file = path.join(dir, 'events', approval.name);
    await fsp.writeFile(file, '{');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(file, old, old);
    store = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID(), compactAfter: 10000 });
    const keys = new Map<string, unknown>();
    service = new HistoryService({ open: async () => store, state: { get: key => keys.get(key), update: async (key, value) => { keys.set(key, value); } } });
    await service.refreshHandoff(agentId);
    expect(store.handoffState(agentId).repair).toBe(true);
    const env = harness();
    expect(mgr!.handoffDisplayStatus(agentId)).toMatchObject({ text: expect.stringContaining('needs repair'), blocked: true });
    await mgr!.newModelConversation(agentId);
    env.backend.emit({ kind: 'ready' });
    expect(store.handoffState(agentId).repair).toBe(false);
    expect(store.handoffState(agentId).fence?.conversation).toBe(snapshot?.conversationIdentity?.conversation);
    expect(env.backend.turns).toHaveLength(0);
  });

  it('a healed historical claim is visibly uncertain but does not hold the new conversation', async () => {
    const intentId = await requireChoice('approve');
    expect(await store.appendHandoff({ kind: 'handoff', v: 1, agentId, intentId, op: 'attempt',
      expected: store.handoffState(agentId).revision, requestId: 'old-request' })).toBe(true);
    const gap = path.join(dir, 'events', String(store.handoffState(agentId).revision).padStart(12, '0') + '.json');
    const original = await fsp.readFile(gap, 'utf8');
    await fsp.writeFile(gap, '{');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(gap, old, old);
    const reader = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID() });
    const conversation = randomUUID();
    try {
      expect(await reader.appendHandoff({ kind: 'handoff', v: 1, agentId, intentId: randomUUID(), op: 'lineage', reason: 'reset',
        expected: reader.handoffState(agentId).revision, conversation })).toBe(true);
      await fsp.writeFile(gap, original);
      await store.refresh();
      snapshot = { ...snapshot!, conversationIdentity: { ...target, conversation } };
      editingHarness();
      expect(mgr!.handoffStatus(agentId)).toContain('may have been sent to a discarded conversation');
      expect(mgr!.handoffDisplayStatus(agentId)?.blocked).toBe(false);
      expect(mgr!.handoffReviewAvailable(agentId)).toBe(false);
      expect(mgr!.handoffAdmissionReason(agentId)).toBeUndefined();
    } finally { await reader.dispose(); }
  });

  it('stages the visible preview before commit, cancel changes nothing, and records fresh without any Send', async () => {
    const bus = new MessageBus();
    const backend = new FakeBackend();
    const created = vi.fn(() => backend);
    const old = { ...config, backend: 'codex' as const };
    const proposed = { ...config, backend: 'claude' as const, provider: { providerId: 'claude', apiKeySecretName: 'NONE' } };
    mgr = new SessionManager(5, bus, {
      createBackend: created, resolveEnv: async () => ({}), handoffJournal: journal,
      captureHandoffProjection: (id, intentId) => service.captureHandoffProjection(id, intentId),
      handoffSecrets: async () => ['EFFECTIVE_SENTINEL'],
      resolveConversationDestination: cfg => ({ connectionId: cfg.provider.providerId, endpoint: null }),
      loadSnapshot: () => snapshot, saveSnapshot: (_id, next) => { snapshot = structuredClone(next); },
      clearSnapshot: () => { snapshot = undefined; },
    });
    const info = mgr.create(old);
    // Use the actual canonical history, not a string supplied by the dialog.
    service.messageAppended(agentId, { role: 'user', text: 'Past goal', ts: '2026-12-06T00:00:00Z', messageId: randomUUID(), handoffConversation: target.conversation });
    service.messageAppended(agentId, { role: 'agent', text: 'EFFECTIVE_SENTINEL', ts: '2026-12-06T00:00:01Z', messageId: randomUUID(), handoffConversation: target.conversation });
    const commit = vi.fn(async () => { info.config = proposed; return true; });
    const cancelled = await mgr.editConversationDestination(agentId, proposed, () => true, async preview => {
      expect(preview.block).toContain('Past goal');
      expect(preview.block).not.toContain('EFFECTIVE_SENTINEL');
      expect(store.handoffState(agentId).current).toBeUndefined();
      await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('Review the conversation');
      return undefined;
    }, commit);
    expect(cancelled).toMatchObject({ kind: 'cancelled' });
    expect(commit).not.toHaveBeenCalled();
    expect(info.config.backend).toBe('codex');
    expect(store.handoffState(agentId).current).toBeUndefined();
    const committed = await mgr.editConversationDestination(agentId, proposed, () => true, async () => 'fresh', async () => {
      expect(store.handoffState(agentId).current).toMatchObject({ state: 'fresh', configured: false });
      return commit();
    });
    expect(committed).toBe('configured');
    const intent = store.handoffState(agentId).current!;
    expect(intent).toMatchObject({ state: 'fresh', configured: true });
    expect(snapshot?.conversationIdentity).toEqual(intent.require.target);
    expect(snapshot?.messages).toEqual([]);
    expect(mgr.visibleConversation(agentId)).toBe(intent.require.target.conversation);
    expect(created).not.toHaveBeenCalled();
    expect(backend.turns).toHaveLength(0);
    expect(bus.query({ type: 'ask.question' })).toHaveLength(0);
  });

  it('holds an already-effective destination change before Start and Send, stages require before detach and waits for chat choice', async () => {
    const bus = new MessageBus();
    const backend = new FakeBackend();
    const created = vi.fn(() => backend);
    const proposed = { ...config, backend: 'claude' as const, provider: { providerId: 'claude', apiKeySecretName: 'NONE' } };
    mgr = new SessionManager(5, bus, {
      createBackend: created, resolveEnv: async () => ({}), handoffJournal: journal,
      captureHandoffProjection: (id, intentId) => service.captureHandoffProjection(id, intentId),
      handoffSecrets: async () => [],
      resolveConversationDestination: cfg => ({ connectionId: cfg.provider.providerId, endpoint: null }),
      loadSnapshot: () => snapshot, saveSnapshot: (_id, next) => { snapshot = structuredClone(next); },
      clearSnapshot: () => {
        expect(store.handoffState(agentId).current).toMatchObject({ state: 'choice-required', configured: false });
        snapshot = undefined;
      },
    });
    const info = mgr.create(config, { restoring: true });
    service.messageAppended(agentId, { role: 'user', text: 'Old dialogue', ts: '2026-12-06T00:00:00Z', messageId: randomUUID() });
    info.config = proposed;
    await expect(mgr.start(agentId, { pin: 'take' })).rejects.toThrow('destination changed');
    bus.send('user', agentId, 'ask.question', { instruction: 'Held request' });
    expect(created).not.toHaveBeenCalled();
    expect(await mgr.stageExternalHandoff(agentId, 'settings')).toBe(true);
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'choice-required', configured: true, require: { path: 'settings' } });
    expect(mgr.handoffDisplayStatus(agentId)).toEqual({
      text: 'Choose Send earlier conversation or Start fresh before work can start.', blocked: false,
    });
    const generation = snapshot?.conversationIdentity;
    expect(await mgr.reviewConversationDestination(agentId, async preview => {
      expect(preview.block).toContain('Old dialogue');
      expect(preview.block).not.toContain('Held request');
      return 'approve';
    })).toBe(true);
    expect(mgr.handoffDisplayStatus(agentId)).toEqual({
      text: 'Prior conversation context is approved for your next new message.', blocked: false,
    });
    expect(snapshot?.conversationIdentity).toEqual(generation);
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'approved', configured: true });
    expect(created).not.toHaveBeenCalled();
  });

  function editingHarness(initial = config) {
    const bus = new MessageBus();
    const backend = new FakeBackend();
    const created = vi.fn(() => backend);
    const clear = vi.fn(() => { snapshot = undefined; });
    const save = vi.fn((_id: string, next: ConversationSnapshot) => { snapshot = structuredClone(next); });
    const compact = vi.fn(async () => { throw new Error('A switch must not request a model summary'); });
    const cancelBackground = vi.fn(async () => undefined);
    mgr = new SessionManager(5, bus, {
      createBackend: created, resolveEnv: async () => ({}), handoffJournal: journal,
      captureHandoffProjection: (id, intentId) => service.captureHandoffProjection(id, intentId),
      handoffSecrets: async () => [],
      resolveConversationDestination: cfg => cfg.provider.providerId === 'missing' ? undefined
        : { connectionId: cfg.provider.providerId, endpoint: null },
      loadSnapshot: () => snapshot, saveSnapshot: save, clearSnapshot: clear,
      compaction: { run: compact, cancelBackground },
    });
    const info = mgr.create(initial, { restoring: true });
    const proposed = { ...config, backend: 'claude' as const, model: 'claude-sonnet-5-5', provider: { providerId: 'anthropic', apiKeySecretName: 'NONE' } };
    return { bus, backend, created, clear, save, info, proposed, compact, cancelBackground };
  }

  it('records a Builder switch with no earlier context as fresh without asking or sending', async () => {
    const { info, proposed, created } = editingHarness();
    const choose = vi.fn(async () => undefined);
    expect(await mgr!.editConversationDestination(agentId, proposed, () => true, choose, async () => {
      info.config = proposed;
      return true;
    })).toBe('configured');
    expect(choose).not.toHaveBeenCalled();
    const intent = store.handoffState(agentId).current;
    expect(intent).toMatchObject({ state: 'fresh', configured: true, require: { path: 'builder' } });
    expect(intent?.preview).toBeUndefined();
    expect(snapshot?.conversationIdentity).toEqual(intent?.require.target);
    expect(snapshot?.messages).toEqual([]);
    expect(created).not.toHaveBeenCalled();
  });

  it('records an already-effective Settings switch with no earlier context as fresh without review', async () => {
    const { info, proposed, created } = editingHarness();
    info.config = proposed;
    expect(await mgr!.stageExternalHandoff(agentId, 'settings')).toBe(true);
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'fresh', configured: true, require: { path: 'settings' } });
    expect(mgr!.handoffReviewAvailable(agentId)).toBe(false);
    expect(created).not.toHaveBeenCalled();
  });

  it('keeps Settings review when a message appears while the empty source is being recorded', async () => {
    const { info, proposed, created } = editingHarness();
    const append = service.appendHandoff.bind(service);
    vi.spyOn(service, 'appendHandoff').mockImplementation(async body => {
      if (body.op === 'require') {
        service.messageAppended(agentId, { role: 'user', text: 'Hi', ts: '2026-12-06T00:00:00Z',
          messageId: randomUUID(), handoffConversation: target.conversation });
      }
      return append(body);
    });
    info.config = proposed;
    expect(await mgr!.stageExternalHandoff(agentId, 'settings')).toBe(true);
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'choice-required', configured: true });
    expect(mgr!.handoffReviewAvailable(agentId)).toBe(true);
    expect(created).not.toHaveBeenCalled();
  });

  it('resolves an older pending switch with no earlier context as fresh without asking', async () => {
    await requireChoice();
    const { created } = editingHarness();
    const choose = vi.fn(async () => undefined);
    expect(await mgr!.reviewConversationDestination(agentId, choose)).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'fresh', configured: true, require: { path: 'reselect' } });
    expect(created).not.toHaveBeenCalled();
  });

  it.each([
    { text: 'Hi' },
    { text: 'Sensitive attachment', attachments: [{ name: 'source.docx', mime: 'application/octet-stream', kind: 'file' as const }] },
  ])('asks before carrying any earlier content, even $text', async ({ text, attachments }) => {
    const { proposed } = editingHarness();
    service.messageAppended(agentId, { role: 'user', text, attachments,
      ts: '2026-12-06T00:00:00Z', messageId: randomUUID(), handoffConversation: target.conversation });
    const choose = vi.fn(async (shown: { block: string; omitted: boolean }) => {
      if (attachments) {
        expect(shown.omitted).toBe(true);
        expect(shown.block).not.toContain(text);
      } else {
        expect(shown.block).toContain('User: Hi');
      }
      return undefined;
    });
    const commit = vi.fn(async () => true);
    expect(await mgr!.editConversationDestination(agentId, proposed, () => true, choose, commit)).toMatchObject({ kind: 'cancelled' });
    expect(choose).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(['configEdited', 'raw roster reload'] as const)('stages a %s route change through the same gate without starting or inheriting the old UUID', async entrance => {
    const { info, proposed, created } = editingHarness();
    service.messageAppended(agentId, { role: 'user', text: 'Hi', ts: '2026-12-06T00:00:00Z', messageId: randomUUID(), handoffConversation: target.conversation });
    if (entrance === 'configEdited') {
      info.config = proposed;
      await mgr!.configEdited(agentId, { backendKindChanged: true, executionChanged: true });
    } else {
      await mgr!.publishStoppedRoster([proposed], 'reload');
    }
    const state = store.handoffState(agentId);
    expect(state.current).toMatchObject({ state: 'choice-required', configured: true, require: { path: 'external' } });
    expect(snapshot?.conversationIdentity?.conversation).not.toBe(target.conversation);
    expect(snapshot?.conversationIdentity).toEqual(state.current?.require.target);
    await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('Choose Send earlier conversation');
    expect(created).not.toHaveBeenCalled();
  });

  it('unavailable change stays held without fallback; repair stages the actual selected route', async () => {
    const { info, proposed, created, clear } = editingHarness();
    info.config = { ...config, provider: { providerId: 'missing', apiKeySecretName: 'NONE' } };
    expect(mgr!.handoffAdmissionReason(agentId)).toContain('destination changed');
    await mgr!.configEdited(agentId, { backendKindChanged: false, executionChanged: true });
    await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('destination changed');
    expect(created).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(store.handoffState(agentId).current).toBeUndefined();
    info.config = proposed;
    expect(await mgr!.stageExternalHandoff(agentId, 'repair')).toBe(true);
    expect(store.handoffState(agentId).current?.require.path).toBe('repair');
    expect(created).not.toHaveBeenCalled();
  });

  it('a switch cancels background work without requesting summaries or transferring usage', async () => {
    const { info, proposed, compact, cancelBackground, created } = editingHarness();
    info.usage.inputTokens = 1234;
    info.usage.outputTokens = 77;
    info.usage.turns = 2;
    const usage = structuredClone(info.usage);
    info.config = proposed;
    expect(await mgr!.stageExternalHandoff(agentId, 'settings')).toBe(true);
    expect(cancelBackground).toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    expect(info.usage).toEqual(usage);
  });

  it('refuses a late unverified snapshot before backend restore or start', async () => {
    const { backend } = editingHarness();
    const restore = vi.spyOn(backend, 'restore');
    snapshot = { version: 3, backend: 'codex', messages: [] };
    await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('unverified');
    expect(restore).not.toHaveBeenCalled();
    expect(backend.starts).toBe(0);
  });

  it('refuses a late shared V4 snapshot with the wrong conversation UUID even on the same route', async () => {
    const { backend } = editingHarness();
    const restore = vi.spyOn(backend, 'restore');
    snapshot = { ...snapshot!, conversationIdentity: { ...target, conversation: randomUUID() } };
    await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('Saved conversation destination changed');
    expect(restore).not.toHaveBeenCalled();
    expect(backend.starts).toBe(0);
  });

  it('reselecting an empty pending destination keeps the original source but never restores the discarded generation', async () => {
    const { info, proposed, created } = editingHarness();
    service.messageAppended(agentId, { role: 'user', text: 'Original visible dialogue', ts: '2026-12-06T00:00:00Z',
      messageId: randomUUID(), handoffConversation: target.conversation });
    info.config = proposed;
    expect(await mgr!.stageExternalHandoff(agentId)).toBe(true);
    const first = store.handoffState(agentId).current!;
    info.config = config;
    expect(await mgr!.stageExternalHandoff(agentId)).toBe(true);
    const second = store.handoffState(agentId).current!;
    expect(second.require.intentId).not.toBe(first.require.intentId);
    expect(second.require.source).toEqual(first.require.source);
    expect(second.require.target.conversation).not.toBe(target.conversation);
    expect(second.require.target.conversation).not.toBe(first.require.target.conversation);
    expect(await mgr!.reviewConversationDestination(agentId, async shown => {
      expect(shown.block).toContain('Original visible dialogue');
      return 'fresh';
    })).toBe(true);
    expect(snapshot?.conversationIdentity?.conversation).toBe(second.require.target.conversation);
    expect(created).not.toHaveBeenCalled();
  });

  it.each(['before approval', 'before configured', 'after empty snapshot'] as const)('recovers an already committed route at %s, without a send or restore of the source', async crashPoint => {
    const next = { identity: resolveHandoffIdentity('claude', 'anthropic', null), conversation: randomUUID() };
    const base = { kind: 'handoff' as const, v: 1 as const, agentId, intentId: randomUUID() };
    expect(await store.appendHandoff({ ...base, op: 'require', expected: 0, source: {
      identity: target.identity, conversation: target.conversation, ...store.handoffSource(agentId) }, target: next,
      configBefore: null, configAfter: handoffDigest('test'), path: 'builder' })).toBe(true);
    if (crashPoint !== 'before approval') {
      expect(await store.appendHandoff({ ...base, op: 'approve', expected: store.handoffState(agentId).revision, preview, previewDigest: handoffDigest(preview) })).toBe(true);
    }
    if (crashPoint === 'after empty snapshot') snapshot = { version: 4, backend: 'claude', hostTurnState: 'complete', conversationIdentity: next, messages: [] };
    const proposed = { ...config, backend: 'claude' as const, model: 'claude-sonnet-5-5', provider: { providerId: 'anthropic', apiKeySecretName: 'NONE' } };
    const { clear, created } = editingHarness(proposed);
    expect(await mgr!.stageExternalHandoff(agentId)).toBe(true);
    expect(store.handoffState(agentId).current?.configured).toBe(true);
    expect(snapshot?.conversationIdentity).toEqual(next);
    expect(clear).toHaveBeenCalledTimes(crashPoint === 'after empty snapshot' ? 0 : 1);
    expect(created).not.toHaveBeenCalled();
  });

  it.each([true, false])('a failed roster commit releases only a confirmed unchanged edit, known=%s', async known => {
    const bus = new MessageBus();
    const created = vi.fn(() => new FakeBackend());
    const clear = vi.fn(() => { snapshot = undefined; });
    const proposed = { ...config, backend: 'claude' as const, provider: { providerId: 'anthropic', apiKeySecretName: 'NONE' } };
    mgr = new SessionManager(5, bus, {
      createBackend: created, resolveEnv: async () => ({}), handoffJournal: journal,
      captureHandoffProjection: (id, intentId) => service.captureHandoffProjection(id, intentId),
      handoffSecrets: async () => [],
      handoffConfigReadback: () => known ? config : undefined,
      resolveConversationDestination: cfg => ({ connectionId: cfg.provider.providerId, endpoint: null }),
      loadSnapshot: () => snapshot, clearSnapshot: clear, saveSnapshot: (_id, next) => { snapshot = structuredClone(next); },
    });
    mgr.create(config, { restoring: true });
    service.messageAppended(agentId, { role: 'user', text: 'Prior question', ts: '2026-12-06T00:00:00Z', messageId: randomUUID(), handoffConversation: target.conversation });
    const before = structuredClone(snapshot);
    expect(await mgr.editConversationDestination(agentId, proposed, () => true, async () => 'approve', async () => false)).toMatchObject({ kind: 'commit-failed' });
    expect(store.handoffState(agentId).current).toMatchObject(known
      ? { state: 'cleared', clearReason: 'cancelled-edit', configured: false }
      : { state: 'approved', configured: false });
    expect(!!mgr.handoffAdmissionReason(agentId)).toBe(!known);
    expect(snapshot).toEqual(before);
    expect(clear).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
  });

  it('a Settings endpoint change on the same API connection holds and stages a new destination UUID', async () => {
    const apiConfig: AgentConfig = { ...config, backend: 'openai-compat', provider: { providerId: 'openai', apiKeySecretName: 'FIXTURE' } };
    let endpoint = 'https://one.example.test/v1';
    const old = { identity: resolveHandoffIdentity('openai-compat', 'openai', endpoint), conversation: randomUUID() };
    snapshot = { version: 4, backend: 'openai-compat', hostTurnState: 'complete', conversationIdentity: old, messages: [] };
    const bus = new MessageBus();
    const created = vi.fn(() => new FakeBackend());
    mgr = new SessionManager(5, bus, {
      createBackend: created, resolveEnv: async () => ({}), handoffJournal: journal,
      captureHandoffProjection: (id, intentId) => service.captureHandoffProjection(id, intentId),
      handoffSecrets: async () => [], handoffConfigReadback: () => apiConfig,
      resolveConversationDestination: () => ({ connectionId: 'openai', endpoint }),
      loadSnapshot: () => snapshot, clearSnapshot: () => { snapshot = undefined; },
      saveSnapshot: (_id, next) => { snapshot = structuredClone(next); },
    });
    mgr.create(apiConfig, { restoring: true });
    service.messageAppended(agentId, { role: 'agent', text: 'Earlier reply', ts: '2026-12-06T00:00:00Z',
      messageId: randomUUID(), handoffConversation: old.conversation });
    expect(mgr.handoffAdmissionReason(agentId)).toBeUndefined();
    endpoint = 'https://two.example.test/v2';
    expect(mgr.handoffAdmissionReason(agentId)).toContain('destination changed');
    expect(await mgr.stageExternalHandoff(agentId, 'settings')).toBe(true);
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'choice-required', configured: true, require: {
      path: 'settings', source: { conversation: old.conversation }, target: { identity: resolveHandoffIdentity('openai-compat', 'openai', endpoint) },
    } });
    expect(snapshot?.conversationIdentity?.conversation).not.toBe(old.conversation);
    expect(created).not.toHaveBeenCalled();
  });

  it('ordinary removal skips the fence; automatic reload and replacement never append a lineage', async () => {
    const env = editingHarness();
    await mgr!.publishStoppedRoster([config], 'reload');
    expect(store.handoffState(agentId).fence).toBeUndefined();
    await mgr!.publishStoppedRoster([config], 'replace');
    expect(store.handoffState(agentId).fence).toBeUndefined();
    await mgr!.remove(agentId);
    expect(store.handoffState(agentId).fence).toBeUndefined();
    expect(env.created).not.toHaveBeenCalled();
  });

  it('same-ID team replacement cannot admit a discarded handoff generation before explicit reset', async () => {
    await requireChoice('approve');
    const env = editingHarness();
    await mgr!.publishStoppedRoster([config], 'replace');
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'cleared', clearReason: 'replace' });
    expect(store.handoffState(agentId).fence).toBeUndefined();
    await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('discarded');
    expect(env.created).not.toHaveBeenCalled();
    await mgr!.newModelConversation(agentId);
    expect(store.handoffState(agentId).fence?.conversation).toBe(snapshot?.conversationIdentity?.conversation);
  });

  it('holds Start and Send during choice; does not queue the human or a delegation', async () => {
    await requireChoice();
    const env = harness();
    await expect(env.start()).rejects.toThrow('Choose Send earlier conversation');
    env.human();
    env.bus.send('pm', agentId, 'task.assign', { instruction: 'delegate' });
    expect(env.created).not.toHaveBeenCalled();
    const refusals = env.bus.query({ type: 'system.error' });
    expect(refusals).toHaveLength(2);
    // The serve command reads this marker to report the request as held instead of failed.
    expect(refusals.map(message => message.payload.metadata?.handoffHeld)).toEqual([true, true]);
  });

  it('ordinary Start and Send through a real connected store use zero extra refresh/append calls', async () => {
    const env = harness();
    const read = vi.spyOn(store, 'refresh');
    const write = vi.spyOn(store, 'append');
    await env.start();
    env.human();
    expect(env.backend.turns).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('Start does not consume; delegation does not carry the block; one next human Send waits for receipt', async () => {
    const intentId = await requireChoice('approve');
    const env = harness();
    await env.start();
    expect(store.handoffState(agentId).current?.state).toBe('approved');
    env.bus.send('pm', agentId, 'task.assign', { instruction: 'delegate' });
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    expect(env.backend.turns[0].attachments?.handoff).toBeUndefined();
    env.backend.done();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(2));
    const input = env.backend.turns[1].attachments?.handoff!;
    expect(input.preview).toBe(preview);
    expect(input.claim.intentId).toBe(intentId);
    expect(input.mayHandOver()).toBe(true);
    expect(snapshot?.hostTurnState).toBe('incomplete');
    expect(store.handoffState(agentId).current?.state).toBe('attempted');
    input.receive({ ...input.claim, requestId: 'wrong', disposition: 'accepted' });
    expect(store.handoffState(agentId).current?.state).toBe('attempted');
    input.receive({ ...input.claim, disposition: 'accepted' });
    await vi.waitFor(() => expect(store.handoffState(agentId).current?.state).toBe('consumed'));
    env.backend.done();
    env.human();
    expect(env.backend.turns[2].attachments?.handoff).toBeUndefined();
  });

  it('refuses the exact historical input before writing an attempt if it exceeds the host context bound', async () => {
    await requireChoice('approve');
    const env = harness({ contextWindowTokens: 8 });
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.bus.query({ type: 'system.error' })).toHaveLength(1));
    expect(env.backend.turns).toHaveLength(0);
    expect(store.handoffState(agentId).claims).toHaveLength(0);
    expect(store.handoffState(agentId).current?.state).toBe('approved');
    expect(snapshot?.hostTurnState).toBe('complete');
  });

  it('counts the historical block separately only after a matching positive transport receipt', async () => {
    await requireChoice('approve');
    const env = harness();
    const event = vi.fn();
    mgr!.on('session.contextManifest', event);
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    const turn = env.backend.turns[0];
    const input = turn.attachments!.handoff!;
    expect(turn.text).toContain('New question');
    expect(turn.text).not.toContain(preview);
    expect(event).not.toHaveBeenCalled();
    input.receive({ ...input.claim, requestId: 'wrong', disposition: 'accepted' });
    expect(event).not.toHaveBeenCalled();
    input.receive({ ...input.claim, disposition: 'accepted' });
    expect(turn.attachments?.contextManifest?.entries).toEqual([expect.objectContaining({
      kind: 'historical-context', bytes: Buffer.byteLength(preview), estimatedTokens: Math.ceil(Buffer.byteLength(preview) / 4),
    })]);
    expect(event).toHaveBeenCalledTimes(1);
    input.receive({ ...input.claim, disposition: 'accepted' });
    expect(event).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(store.handoffState(agentId).current?.state).toBe('consumed'));
  });

  it('fresh never attaches the block', async () => {
    await requireChoice('fresh');
    const env = harness();
    await env.start();
    env.human();
    expect(env.backend.turns[0].attachments?.handoff).toBeUndefined();
    expect(store.handoffState(agentId).current?.state).toBe('fresh');
  });

  it('a failed incomplete marker does not claim or send', async () => {
    await requireChoice('approve');
    const env = harness();
    await env.start();
    failMarker = true;
    env.human();
    await vi.waitFor(() => expect(env.bus.query({ type: 'system.error' })).toHaveLength(1));
    expect(env.backend.turns).toHaveLength(0);
    expect(store.handoffState(agentId).current?.state).toBe('approved');
    expect(store.handoffState(agentId).claims).toHaveLength(0);
  });

  it('no positive receipt is uncertainty, never proof of non-handover', async () => {
    await requireChoice('approve');
    const env = harness();
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    env.backend.done();
    await vi.waitFor(() => expect(store.handoffState(agentId).current?.state).toBe('uncertain'));
    env.human();
    expect(env.backend.turns).toHaveLength(1);
  });

  it('live proof of not-handed rearms only a new intent; a separate Send claims it', async () => {
    const before = await requireChoice('approve');
    const env = harness();
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    const input = env.backend.turns[0].attachments?.handoff!;
    input.receive({ ...input.claim, disposition: 'not-handed' });
    await vi.waitFor(() => expect(store.handoffState(agentId).current).toMatchObject({ state: 'approved', configured: true }), { timeout: 5000 });
    expect(store.handoffState(agentId).current?.require.intentId).not.toBe(before);
    expect(store.handoffState(agentId).claims[0].disposition).toBe('not-handed');
    expect(env.backend.turns).toHaveLength(1);
    env.backend.done();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(2));
    expect(env.backend.turns[1].attachments?.handoff?.claim.intentId).not.toBe(before);
    const second = env.backend.turns[1].attachments!.handoff!;
    second.receive({ ...second.claim, disposition: 'accepted' });
    await vi.waitFor(() => expect(store.handoffState(agentId).current?.state).toBe('consumed'));
  });

  it('a durable attempt whose readback is lost holds on reopen without dispatch', async () => {
    const intentId = await requireChoice('approve');
    const env = harness();
    await env.start();
    const append = journal.append;
    journal.append = async body => {
      const result = await append(body);
      if (body.op === 'attempt') throw new Error('injected crash after durable attempt');
      return result;
    };
    env.human();
    await vi.waitFor(() => expect(env.bus.query({ type: 'system.error' })).toHaveLength(1));
    expect(env.backend.turns).toHaveLength(0);
    const reopened = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID() });
    try {
      expect(reopened.handoffState(agentId).current?.state).toBe('attempted');
      expect(reopened.handoffState(agentId).claims[0].intentId).toBe(intentId);
      expect(reopened.handoffState(agentId).claims[0].disposition).toBeUndefined();
    } finally { await reopened.dispose(); }
    env.human();
    expect(env.backend.turns).toHaveLength(0);
  });

  it('a clear observed after claim readback refuses dispatch, settles original claimant, and never rearms', async () => {
    const intentId = await requireChoice('approve');
    const env = harness();
    await env.start();
    const append = journal.append;
    journal.append = async body => {
      const verified = await append(body);
      if (body.op === 'attempt') {
        expect(await append({ kind: 'handoff', v: 1, agentId, intentId, op: 'clear', expected: store.handoffState(agentId).revision, reason: 'reselected' })).toBe(true);
      }
      return verified;
    };
    env.human();
    await vi.waitFor(() => expect(store.handoffState(agentId).claims[0]?.disposition).toBe('not-handed'));
    expect(env.backend.turns).toHaveLength(0);
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'cleared', require: { intentId } });
  });

  it('an accepted receipt with failed terminal persistence does not consume uncertainty', async () => {
    await requireChoice('approve');
    const env = harness();
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    const append = journal.append;
    journal.append = body => body.op === 'accepted' ? Promise.resolve(false) : append(body);
    const input = env.backend.turns[0].attachments!.handoff!;
    input.receive({ ...input.claim, disposition: 'accepted' });
    env.backend.done();
    await vi.waitFor(() => expect(store.handoffState(agentId).current?.state).toBe('attempted'));
    env.human();
    expect(env.backend.turns).toHaveLength(1);
  });

  it.each([
    ['not-handed', 'cleared', false],
    ['require', 'choice-required', false],
    ['approve', 'approved', false],
    ['configured', 'approved', true],
  ] as const)('crash after rearm %s leaves a recoverable boundary, without replay', async (op, state, configured) => {
    const original = await requireChoice('approve');
    const env = harness();
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    const append = journal.append;
    let faultInjected = false;
    journal.append = async body => {
      const verified = await append(body);
      if (body.op === op) {
        faultInjected = true;
        throw new Error('injected crash after durable rearm write');
      }
      return verified;
    };
    const input = env.backend.turns[0].attachments!.handoff!;
    input.receive({ ...input.claim, disposition: 'not-handed' });
    await vi.waitFor(() => expect(faultInjected).toBe(true));
    expect(env.backend.turns).toHaveLength(1);
    const reopened = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID() });
    try {
      const folded = reopened.handoffState(agentId);
      expect(folded.claims[0]).toMatchObject({ intentId: original, disposition: 'not-handed' });
      expect(folded.current?.state).toBe(state);
      if (op !== 'not-handed') {
        expect(folded.current?.require.intentId).not.toBe(original);
        expect(folded.current?.configured).toBe(configured);
      }
    } finally { await reopened.dispose(); }
  });

  it('crash after durable accepted settlement reopens consumed without any automatic resend', async () => {
    const intentId = await requireChoice('approve');
    const env = harness();
    await env.start();
    env.human();
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    const append = journal.append;
    let faultInjected = false;
    journal.append = async body => {
      const verified = await append(body);
      if (body.op === 'accepted') {
        faultInjected = true;
        throw new Error('injected crash after durable acceptance');
      }
      return verified;
    };
    const input = env.backend.turns[0].attachments!.handoff!;
    input.receive({ ...input.claim, disposition: 'accepted' });
    await vi.waitFor(() => expect(faultInjected).toBe(true));
    const reopened = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID() });
    try {
      expect(reopened.handoffState(agentId).current?.state).toBe('consumed');
      expect(reopened.handoffState(agentId).claims[0]).toMatchObject({ intentId, disposition: 'accepted' });
    } finally { await reopened.dispose(); }
    expect(env.backend.turns).toHaveLength(1);
  });

  it('after a reset fence, stamped chat rows allow a Settings destination change and its choice', async () => {
    await requireChoice('approve');
    const env = editingHarness();
    await mgr!.newModelConversation(agentId);
    env.backend.emit({ kind: 'ready' });
    const bound = mgr!.visibleConversation(agentId);
    expect(bound).toBe(store.handoffState(agentId).fence?.conversation);
    service.messageAppended(agentId, { role: 'user', text: 'New lineage goal', ts: new Date().toISOString(),
      messageId: randomUUID(), handoffConversation: bound });
    service.messageAppended(agentId, { role: 'agent', text: 'New lineage reply', ts: new Date().toISOString(),
      messageId: randomUUID(), handoffConversation: bound });
    env.info.config = env.proposed;
    expect(await mgr!.stageExternalHandoff(agentId, 'settings')).toBe(true);
    expect(store.handoffState(agentId).current?.require.source.conversation).toBe(bound);
    const choice = vi.fn(async (value: { block: string }) => {
      expect(value.block).toContain('New lineage goal');
      return 'fresh' as const;
    });
    expect(await mgr!.reviewConversationDestination(agentId, choice)).toBe(true);
    expect(choice).toHaveBeenCalledOnce();
    expect(store.handoffState(agentId).current).toMatchObject({ state: 'fresh', configured: true });
    expect(mgr!.handoffAdmissionReason(agentId)).toBeUndefined();
  });

  it.each(['worktree verification failure', 'worktree blocked check', 'worktree merge conflict', 'lane hand-back', 'Continue unfinished work', 'Start new request'])('host text (%s) never consumes an approved block', async instruction => {
    await requireChoice('approve');
    const env = harness();
    await env.start();
    env.bus.send('user', agentId, 'ask.question', { instruction, mode: 'act' });
    await vi.waitFor(() => expect(env.backend.turns).toHaveLength(1));
    expect(env.backend.turns[0].attachments?.handoff).toBeUndefined();
    expect(store.handoffState(agentId).current?.state).toBe('approved');
  });

  it('ordinary New conversation performs no handoff refresh or append', async () => {
    const env = harness();
    const refresh = vi.spyOn(store, 'refresh');
    const append = vi.spyOn(store, 'appendHandoff');
    await mgr!.newModelConversation(agentId);
    expect(store.handoffState(agentId).fence).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(env.backend.starts).toBe(1);
  });

  it('review cannot enter while Builder is finishing a committed destination edit and explains the refusal', async () => {
    const { info, proposed } = editingHarness();
    service.messageAppended(agentId, { role: 'user', text: 'Hi', ts: '2026-12-06T00:00:00Z', messageId: randomUUID(), handoffConversation: target.conversation });
    const append = journal.append;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let configured = false;
    journal.append = async body => {
      if (body.op === 'configured') {
        configured = true;
        await wait;
      }
      return append(body);
    };
    const edit = mgr!.editConversationDestination(agentId, proposed, () => true, async () => 'approve',
      async () => { info.config = proposed; return true; });
    const choose = vi.fn(async () => 'fresh' as const);
    const notice = vi.fn();
    mgr!.on('session.runtimeNotice', notice);
    try {
      await vi.waitFor(() => expect(configured).toBe(true));
      expect(info.config).toBe(proposed); // config readback is not a completed edit
      expect(mgr!.handoffReviewAvailable(agentId)).toBe(false);
      expect(await mgr!.reviewConversationDestination(agentId, choose)).toBe(false);
      expect(choose).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledWith(expect.objectContaining({
        data: { text: expect.stringContaining('still in progress'), notSent: true },
      }));
    } finally { release(); }
    expect(await edit).toBe('configured');
    expect(mgr!.handoffReviewAvailable(agentId)).toBe(true);
    expect(await mgr!.reviewConversationDestination(agentId, choose)).toBe(true);
  });

  it('explicit reset fences a handoff written by another window since this window last refreshed', async () => {
    const env = harness();
    const other = await HistoryStore.open({ directory: dir, workspaceId: 'a'.repeat(64), writerId: randomUUID() });
    try {
      const intentId = randomUUID();
      expect(await other.appendHandoff({ kind: 'handoff', v: 1, agentId, intentId, op: 'require', expected: 0,
        source: { identity: null, conversation: randomUUID(), ...other.handoffSource(agentId) }, target,
        configBefore: null, configAfter: handoffDigest('test'), path: 'builder' })).toBe(true);
      expect(store.handoffState(agentId).hasHandoff).toBe(false);
      expect(journal.claimPrefixCurrent()).toBe(false);
      await mgr!.newModelConversation(agentId);
      await other.refresh();
      expect(other.handoffState(agentId).current).toBeUndefined();
      expect(other.handoffState(agentId).fence?.conversation).toBe(snapshot?.conversationIdentity?.conversation);
      expect(env.backend.turns).toHaveLength(0);
    } finally { await other.dispose(); }
  });

  it('reset and removal without an opened journal take the ordinary lifecycle path', async () => {
    journal.state = () => undefined;
    const refresh = vi.spyOn(journal, 'refresh');
    const append = vi.spyOn(journal, 'append');
    const prefix = vi.spyOn(journal, 'claimPrefixCurrent');
    const env = harness();
    await mgr!.newModelConversation(agentId);
    expect(env.backend.starts).toBe(1);
    await mgr!.remove(agentId);
    expect(mgr!.get(agentId)).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(prefix).not.toHaveBeenCalled();
  });

  it('a fenced reset stamps rows even while clearing the old stored conversation', async () => {
    await requireChoice('approve');
    const env = editingHarness();
    const stamped: Array<string | undefined> = [];
    env.clear.mockImplementation(() => {
      stamped.push(mgr!.visibleConversation(agentId));
      snapshot = undefined;
    });
    await mgr!.newModelConversation(agentId);
    expect(stamped).toEqual([store.handoffState(agentId).fence?.conversation]);
    expect(stamped[0]).toBeTruthy();
  });

  it.each(['openai-compat', 'codex', 'claude'] as const)('D5 adopts a saved pre-114 %s record and first saves V4', async kind => {
    const bus = new MessageBus();
    const backend = new FakeBackend();
    Object.defineProperty(backend, 'snapshotKind', { value: kind });
    const providerId = kind === 'openai-compat' ? 'openai' : kind === 'claude' ? 'anthropic' : 'codex';
    const messages = kind === 'codex' ? [{ codexThreadId: 'legacy-thread' }] : [{ role: 'user', content: 'legacy goal' }, { role: 'assistant', content: 'legacy reply' }];
    snapshot = { version: 3, backend: kind, hostTurnState: 'complete', messages };
    const saved = structuredClone(snapshot);
    const restore = vi.spyOn(backend, 'restore');
    if (kind !== 'claude') vi.spyOn(backend, 'snapshot').mockReturnValue(saved!);
    const clear = vi.fn(() => { snapshot = undefined; });
    mgr = new SessionManager(5, bus, {
      createBackend: () => backend, resolveEnv: async () => ({}), handoffJournal: journal,
      captureHandoffProjection: id => service.captureHandoffProjection(id),
      resolveConversationDestination: () => ({ connectionId: providerId, endpoint: kind === 'openai-compat' ? 'https://example.test/v1' : null }),
      loadSnapshot: () => snapshot, saveSnapshot: (_id, value) => { snapshot = value; }, clearSnapshot: clear,
    });
    mgr.create({ ...config, backend: kind, provider: { providerId, apiKeySecretName: 'NONE' } }, { restoring: true });
    await mgr.start(agentId, { pin: 'take' });
    if (kind === 'claude') { expect(restore).not.toHaveBeenCalled(); expect(clear).toHaveBeenCalled(); }
    else expect(restore).toHaveBeenCalledWith(saved);
    backend.emit({ kind: 'ready' });
    bus.send('user', agentId, 'ask.question', { instruction: 'next' });
    await vi.waitFor(() => expect(backend.turns).toHaveLength(1));
    expect(snapshot).toMatchObject({ version: 4, backend: kind, conversationIdentity: { identity: { backend: kind } } });
    if (kind !== 'claude') expect(snapshot?.messages).toEqual(saved?.messages);
    expect(store.handoffState(agentId).current).toBeUndefined();
  });

  it('D5 discards a foreign-kind legacy snapshot without restoring it and announces the discard', async () => {
    snapshot = { version: 3, backend: 'openai-compat', hostTurnState: 'complete', messages: [] };
    const { backend, clear } = editingHarness();
    const restore = vi.spyOn(backend, 'restore');
    const notice = vi.fn();
    mgr!.on('session.conversationNotRestored', notice);
    await mgr!.start(agentId, { pin: 'take' });
    expect(restore).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(clear).toHaveBeenCalled());
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reason: 'other-backend' }) }));
  });

  it('D5 discards an unsigned legacy record refused by the backend and announces the discard', async () => {
    snapshot = { version: 1, messages: [] };
    const { backend, clear } = editingHarness();
    const restore = vi.spyOn(backend, 'restore').mockReturnValue(false);
    const notice = vi.fn();
    mgr!.on('session.conversationNotRestored', notice);
    await mgr!.start(agentId, { pin: 'take' });
    expect(restore).toHaveBeenCalled();
    await vi.waitFor(() => expect(clear).toHaveBeenCalled());
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reason: 'not-a-conversation' }) }));
    expect(mgr!.handoffAdmissionReason(agentId)).toBeUndefined();
  });

  it('D5 holds a malformed stored record rather than guessing its destination', async () => {
    snapshot = { version: 99, backend: 'codex', messages: [] } as unknown as ConversationSnapshot;
    const { created } = editingHarness();
    await expect(mgr!.start(agentId, { pin: 'take' })).rejects.toThrow('unverified');
    expect(created).not.toHaveBeenCalled();
    expect(mgr!.handoffReviewAvailable(agentId)).toBe(false);
  });

  it('classifies only a new directed human question, not retries, steers, wake or workflow work', () => {
    const bus = new MessageBus();
    expect(isNewHumanHandoffSend(bus.send('user', agentId, 'ask.question', { instruction: 'host text' }))).toBe(false);
    expect(isNewHumanHandoffSend(bus.send('user', agentId, 'ask.question', { instruction: 'new' }, 'normal', undefined, undefined, 'typed-send'))).toBe(true);
    for (const metadata of [{ steer: true }, { handoffRetry: true }, { autoWake: 'wake' }, { taskContinuation: {} }, { workflowDispatch: {} }, { workflowId: 'run', workflowDispatchId: 'dispatch' }]) {
      expect(isNewHumanHandoffSend(bus.send('user', agentId, 'ask.question', { instruction: 'old', metadata }, 'normal', undefined, undefined, 'typed-send'))).toBe(false);
    }
    expect(isNewHumanHandoffSend(bus.send('pm', agentId, 'task.assign', { instruction: 'delegate' }))).toBe(false);
    expect(isNewHumanHandoffSend(bus.send('unode', agentId, 'ask.question', { instruction: 'wake' }))).toBe(false);
  });
});
