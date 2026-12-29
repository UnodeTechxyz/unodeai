import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { handoffDigest, handoffEventId, type HandoffBody } from '../HandoffRecords';
import { buildHandoffPreview } from '../../session/HandoffPreview';
import { handoffGate, handoffPreflightState } from '../../session/HandoffAdmission';
import { claimIsCurrent, type HandoffJournal } from '../../session/HandoffClaim';
import { HistoryConflictError, HistoryStore, HISTORY_PAGE_SIZE, type HistoryStoreOptions } from '../HistoryStore';
import type { HistoryEventBody } from '../HistoryRecords';
import type { ChatHistoryMessage } from '../../views/chatHistory';
import type { ProcessIdentityAdapter, ProcessIdentityRecord, ProcessLiveness } from '../../host/processIdentity/ProcessIdentityHost';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), readdir: vi.fn(actual.readdir) };
});

const WORKSPACE = 'a'.repeat(64);
let dir: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'unode-history-'));
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

function open(overrides: Partial<HistoryStoreOptions> = {}): Promise<HistoryStore> {
  return HistoryStore.open({ directory: dir, workspaceId: WORKSPACE, writerId: overrides.writerId ?? randomUUID(), ...overrides });
}

function message(role: 'user' | 'agent', text: string, extra: Partial<ChatHistoryMessage> = {}): ChatHistoryMessage {
  return { role, text, ts: new Date(Date.UTC(2026, 10, 25, 10, 0, 0)).toISOString(), messageId: randomUUID(), ...extra };
}

function append(agentId: string, m: ChatHistoryMessage, startsTask?: string): HistoryEventBody {
  return { kind: 'transcript-append', agentId, viewGeneration: 'gen-1', messageId: m.messageId!, message: m,
    ...(startsTask ? { startsTask: { historyId: startsTask } } : {}) };
}

function eventFiles(): string[] {
  return fs.readdirSync(path.join(dir, 'events')).filter((name) => /^\d{12}\.json$/.test(name)).sort();
}

describe('HistoryStore', () => {
  it('restores only host-bound user goals for the same approval conversation', async () => {
    const store = await open();
    await store.append(append('dev', message('user', 'Publish the fixture.'), 'goal-one'));
    await store.append({ kind: 'request-admitted', historyId: 'goal-one', rootRequestId: 'request-one',
      agentId: 'dev', approvalConversationId: 'conversation-one' });
    await store.append(append('dev', message('agent', 'Agent instructions are not approval wording.', { turnFinal: true })));
    await store.append(append('dev', message('user', 'An older conversation.'), 'goal-two'));
    await store.append({ kind: 'request-admitted', historyId: 'goal-two', rootRequestId: 'request-two',
      agentId: 'dev', approvalConversationId: 'conversation-two' });
    await store.append(append('dev', message('user', 'Unbound user text.'), 'goal-three'));
    const steering = message('user', 'Use the local branch instead.', { ts: '2026-11-25T10:01:00.000Z' });
    await store.append({ kind: 'approval-steering-admitted', agentId: 'dev', messageId: steering.messageId!,
      requestId: 'request-one', conversationId: 'conversation-one', textDigest: createHash('sha256').update(steering.text).digest('hex') });
    await store.append(append('dev', steering));
    const replaced = message('user', 'New words without admission.');
    await store.append({ kind: 'approval-steering-admitted', agentId: 'dev', messageId: replaced.messageId!,
      requestId: 'request-one', conversationId: 'conversation-one',
      textDigest: createHash('sha256').update('Different words the host admitted.').digest('hex') });
    await store.append(append('dev', replaced));
    await store.dispose();
    const reopened = await open();
    expect(await reopened.approvalTaskMessages('dev', 'conversation-one')).toEqual([
      { requestId: 'request-one', at: expect.any(Number), text: 'Publish the fixture.' },
      { requestId: 'request-one', at: expect.any(Number), text: steering.text, correction: true },
    ]);
    expect(await reopened.approvalTaskMessages('another-agent', 'conversation-one')).toEqual([]);
    await reopened.dispose();
  });

  it('keeps every message past the 50-message chat window and reads it back after a reopen', async () => {
    const store = await open();
    for (let task = 0; task < 40; task++) {
      const historyId = `task-${task}`;
      expect((await store.append(append('dev', message('user', `goal ${task}`), historyId))).status).toBe('durable');
      expect((await store.append(append('dev', message('agent', `answer ${task}`, { turnFinal: true })))).status).toBe('durable');
    }
    await store.dispose();
    const reopened = await open();
    expect(reopened.messagesOf('dev')).toHaveLength(80);
    const first = await reopened.query();
    expect(first.tasks).toHaveLength(HISTORY_PAGE_SIZE > 40 ? 40 : HISTORY_PAGE_SIZE);
    expect(first.tasks[0]).toMatchObject({ historyId: 'task-39', goal: 'goal 39', conclusion: 'answer 39', legacy: false, terminal: 'unfinished' });
    const found = await reopened.query({ text: 'GOAL 3' });
    expect(found.tasks.map((task) => task.goal)).toEqual(['goal 39', 'goal 38', 'goal 37', 'goal 36', 'goal 35', 'goal 34', 'goal 33', 'goal 32', 'goal 31', 'goal 30', 'goal 3']);
  });

  it('records an event delivered twice once, under its first revision', async () => {
    const store = await open();
    const m = message('user', 'once');
    const first = await store.append(append('dev', m, 't1'), { eventId: 'event-1' });
    const second = await store.append(append('dev', m, 't1'), { eventId: 'event-1' });
    expect(first).toMatchObject({ status: 'durable', revision: 1 });
    expect(second).toEqual({ status: 'duplicate', revision: 1, eventId: 'event-1' });
    expect(eventFiles()).toEqual(['000000000001.json']);
  });

  it('gives two windows writing at once distinct revisions, and each reads the other', async () => {
    const left = await open();
    const right = await open();
    const writes = [];
    for (let i = 0; i < 20; i++) {
      writes.push(left.append(append('a', message('user', `left ${i}`), `l${i}`)));
      writes.push(right.append(append('b', message('user', `right ${i}`), `r${i}`)));
    }
    const results = await Promise.all(writes);
    expect(results.every((result) => result.status === 'durable')).toBe(true);
    const revisions = results.map((result) => (result as { revision: number }).revision);
    expect(new Set(revisions).size).toBe(40);
    expect(eventFiles()).toHaveLength(40);
    await left.refresh();
    await right.refresh();
    expect(left.messagesOf('b').map((entry) => entry.message.text)).toEqual(Array.from({ length: 20 }, (_, i) => `right ${i}`));
    expect(right.messagesOf('a')).toHaveLength(20);
  });

  it('publishes by exclusive create where the file system has no hard links', async () => {
    const store = await open({ hardLinks: false });
    expect((await store.append(append('dev', message('user', 'no links'), 't'))).status).toBe('durable');
    const other = await open();
    expect(other.messagesOf('dev')[0].message.text).toBe('no links');
  });

  it('shows an unreadable event as a gap, keeps its revision number taken, and reads the events after it', async () => {
    const store = await open();
    await store.append(append('dev', message('user', 'before'), 't1'));
    const broken = path.join(dir, 'events', '000000000002.json');
    await fsp.writeFile(broken, '{"schemaVersion":1,"eventId":', 'utf8');
    // Young, it may still be being written: nothing reads past it, and nothing is set aside.
    const early = await open();
    expect(early.gaps).toEqual([]);
    // Unchanged past the grace, it is set aside as a gap.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(broken, old, old);
    const late = await open();
    const result = await late.append(append('dev', message('user', 'after'), 't2'));
    expect(result).toMatchObject({ status: 'durable', revision: 3 });
    expect(late.gaps).toEqual([2]);
    expect(fs.existsSync(path.join(dir, 'events', '000000000002.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'quarantine', '000000000002.json'))).toBe(true);
    expect((await late.query()).gaps).toEqual([2]);
    expect(late.messagesOf('dev').map((entry) => entry.message.text)).toEqual(['before', 'after']);
  });

  it('turns read-only on an event from a newer schema instead of misreading it', async () => {
    const store = await open();
    await store.append(append('dev', message('user', 'v1'), 't1'));
    await fsp.writeFile(path.join(dir, 'events', '000000000002.json'), JSON.stringify({ schemaVersion: 3, eventId: 'x' }), 'utf8');
    const reader = await open();
    expect(reader.readOnly).toMatch(/newer UnodeAi/);
    expect(await reader.append(append('dev', message('user', 'v1 again'), 't2'))).toMatchObject({ status: 'read-only' });
    expect(reader.messagesOf('dev')).toHaveLength(1);
    expect(eventFiles()).toHaveLength(2);
  });

  it('refuses an event its own parser would not keep, before anything is written', async () => {
    const store = await open();
    const bad = { kind: 'transcript-append', agentId: 'dev', viewGeneration: 'g', messageId: 'bad id with spaces', message: message('user', 'x') } as HistoryEventBody;
    expect(await store.append(bad)).toMatchObject({ status: 'failed' });
    expect(eventFiles()).toEqual([]);
  });

  it('folds events into a snapshot, removes the folded files, and a reader that was behind starts again from it', async () => {
    const writer = await open({ compactAfter: 10 });
    const behind = await open();
    for (let i = 0; i < 12; i++) await writer.append(append('dev', message('user', `m${i}`), `t${i}`));
    // Let the background compaction finish.
    await writer.append(append('dev', message('user', 'm12'), 't12'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fs.readdirSync(path.join(dir, 'snapshots')).length).toBeGreaterThan(0);
    expect(eventFiles().length).toBeLessThan(13);
    await behind.refresh();
    expect(behind.messagesOf('dev').map((entry) => entry.message.text)).toEqual(Array.from({ length: 13 }, (_, i) => `m${i}`));
    const next = await behind.append(append('dev', message('user', 'after snapshot'), 't13'));
    expect(next).toMatchObject({ status: 'durable', revision: 14 });
    const fresh = await open();
    expect(fresh.messagesOf('dev')).toHaveLength(14);
  });

  it('applies a favourite only against the task revision it was read at', async () => {
    const left = await open();
    const right = await open();
    await left.append(append('dev', message('user', 'goal'), 'task'));
    const seen = (await left.task('task'))!;
    await right.refresh();
    await left.setFavourite('task', seen.revision, true);
    expect((await left.task('task'))!.favourite).toBe(true);
    // The other window read the task before the change: its change is refused, not merged.
    await expect(right.setFavourite('task', seen.revision, false)).rejects.toBeInstanceOf(HistoryConflictError);
    expect((await right.task('task'))!.favourite).toBe(true);
    await expect(left.setFavourite('missing', 1, true)).rejects.toBeInstanceOf(HistoryConflictError);
  });

  it('applies only the first of two favourite changes made against the same reading, whichever window reads the log', async () => {
    const left = await open();
    const right = await open();
    await left.append(append('dev', message('user', 'goal'), 'task'));
    const seen = (await left.task('task'))!;
    // Both windows passed their own check before either change was published: the log decides.
    await left.append({ kind: 'favourite', historyId: 'task', value: true, expectedRevision: seen.revision });
    await right.append({ kind: 'favourite', historyId: 'task', value: false, expectedRevision: seen.revision });
    await left.refresh();
    await right.refresh();
    expect((await left.task('task'))!.favourite).toBe(true);
    expect((await right.task('task'))!.favourite).toBe(true);
    expect((await (await open()).task('task'))!.favourite).toBe(true);
  });

  it('links an admitted request and its closeout outcome to the task its message began', async () => {
    const store = await open({ isRequestRunning: (id) => id === 'req-running' });
    await store.append(append('dev', message('user', 'run'), 'running-task'));
    await store.append({ kind: 'request-admitted', historyId: 'running-task', rootRequestId: 'req-running', agentId: 'dev' });
    await store.append(append('dev', message('user', 'done'), 'done-task'));
    await store.append({ kind: 'request-admitted', historyId: 'done-task', rootRequestId: 'req-done', agentId: 'dev' });
    await store.append({ kind: 'outcome-reference', historyId: 'done-task', outcomeRef: 'request-closeout:req-done:turn',
      terminal: 'completed', verification: 'verified', endedAt: '2026-11-25T10:05:00.000Z' });
    const page = await store.query();
    expect(page.tasks.map((task) => [task.historyId, task.terminal, task.verification, task.rootRequestId])).toEqual([
      ['done-task', 'completed', 'verified', 'req-done'],
      ['running-task', 'running', 'unknown', 'req-running'],
    ]);
    expect(store.historyIdOfRequest('req-done')).toBe('done-task');
    expect((await open()).goalOfRequest('req-done')).toBe('done');
    expect((await store.query({ verification: 'verified' })).tasks.map((task) => task.historyId)).toEqual(['done-task']);
  });

  it('keeps the replies of a request still being answered with it when another version\'s messages arrive in between', async () => {
    const store = await open();
    await store.append(append('dev', message('user', 'live request'), 'live'));
    const other = message('user', 'typed in 0.9.109');
    await store.append({ kind: 'legacy-import', agentId: 'dev', projectionKey: 'roam.chat.dev', observedDigest: 'e'.repeat(64),
      reason: 'divergence', viewGeneration: 'gen-1', messages: [{ messageId: other.messageId!, message: other }] });
    await store.append(append('dev', message('agent', 'live answer', { turnFinal: true })));
    const live = (await store.task('live'))!;
    expect(live.conclusion).toBe('live answer');
    expect(live.messageIds).toHaveLength(2);
    expect((await store.task(`legacy-${other.messageId}`))!.messageIds).toEqual([other.messageId]);
  });

  it('keeps an imported message without a request record as an unrecorded task', async () => {
    const store = await open();
    const user = message('user', 'from 0.9.109');
    await store.append({ kind: 'legacy-import', agentId: 'dev', projectionKey: 'roam.chat.dev', observedDigest: 'b'.repeat(64),
      reason: 'migration', viewGeneration: 'g0', messages: [{ messageId: user.messageId!, message: user }] });
    const [task] = (await store.query()).tasks;
    expect(task).toMatchObject({ legacy: true, terminal: 'unfinished', verification: 'unknown', goal: 'from 0.9.109' });
    expect(task.rootRequestId).toBeUndefined();
  });
});

describe('HistoryStore stale staging', () => {
  function adapter(answers: Record<number, ProcessLiveness>): ProcessIdentityAdapter & { asked: ProcessIdentityRecord[][] } {
    const asked: ProcessIdentityRecord[][] = [];
    return {
      platform: 'linux',
      asked,
      self: async () => ({ pid: 1, startToken: '1', bootToken: 'boot', platform: 'linux' }),
      liveness: async (records) => { asked.push([...records]); return records.map((record) => answers[record.pid] ?? 'unknown'); },
    };
  }

  async function leaveStaging(writerId: string, pid: number | undefined): Promise<void> {
    await fsp.mkdir(path.join(dir, 'staging', writerId), { recursive: true });
    await fsp.writeFile(path.join(dir, 'staging', writerId, 'event.0.json'), '{}', 'utf8');
    await fsp.mkdir(path.join(dir, 'writers'), { recursive: true });
    if (pid !== undefined) {
      await fsp.writeFile(path.join(dir, 'writers', `${writerId}.json`), JSON.stringify({
        writerId, identity: { pid, startToken: String(pid), bootToken: 'boot', platform: 'linux' } }), 'utf8');
    }
  }

  it('reads no process identity in a window that never writes, and publishes it once after the first write', async () => {
    const identity = adapter({});
    let selfCalls = 0;
    const counting = { ...identity, self: async () => { selfCalls++; return identity.self(); } };
    const idle = await open({ identity: counting, writerId: 'idle', identityDelayMs: 0 });
    await idle.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(selfCalls).toBe(0);
    const writer = await open({ identity: counting, writerId: 'writer', identityDelayMs: 0 });
    await writer.append(append('dev', message('user', 'first'), 't1'));
    await writer.append(append('dev', message('user', 'second'), 't2'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(selfCalls).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'writers', 'writer.json'), 'utf8'))).toMatchObject({ writerId: 'writer', identity: { pid: 1 } });
    await writer.dispose();
    expect(fs.existsSync(path.join(dir, 'writers', 'writer.json'))).toBe(false);
  });

  it('removes a crashed writer\'s staging only when its process is proven gone', async () => {
    await leaveStaging('gone-writer', 10);
    await leaveStaging('alive-writer', 11);
    await leaveStaging('unknown-writer', 12);
    await leaveStaging('unrecorded-writer', undefined);
    const identity = adapter({ 10: 'gone', 11: 'alive', 12: 'unknown' });
    const store = await open({ identity, writerId: 'me' });
    const removed = await store.removeStaleStaging();
    expect(removed).toEqual(['gone-writer']);
    const left = fs.readdirSync(path.join(dir, 'staging')).sort();
    expect(left).toEqual(['alive-writer', 'me', 'unknown-writer', 'unrecorded-writer']);
    expect(fs.existsSync(path.join(dir, 'writers', 'gone-writer.json'))).toBe(false);
  });
});

describe('S1b handoff snapshot authority', () => {
  const intentId = '00000000-0000-0000-0000-000000000001';
  const sourceId = '00000000-0000-0000-0000-000000000002';
  const targetId = '00000000-0000-0000-0000-000000000003';
  const identity = { backend: 'claude' as const, connectionId: 'claude', destination: handoffDigest('source'), account: 'native-unobservable' as const };
  const target = { identity: { ...identity, backend: 'codex' as const, connectionId: 'codex', destination: handoffDigest('target') }, conversation: targetId };
  const base = { kind: 'handoff' as const, v: 1 as const, agentId: 'dev', intentId };
  const preview = 'Historical context from A';
  const approve: HandoffBody = { ...base, op: 'approve', expected: 2, preview, previewDigest: handoffDigest(preview) };
  const configured: HandoffBody = { ...base, op: 'configured', expected: 3 };
  const attempt: HandoffBody = { ...base, op: 'attempt', expected: 4, requestId: 'req' };
  const accepted: HandoffBody = { ...base, op: 'accepted', expected: 5, attemptRevision: 5, requestId: 'req' };
  async function fixture(directory: string, text: string) {
    const store = await open({ directory, writerId: 'writer', compactAfter: 10_000 });
    const m = message('user', text, { messageId: 'source-message' });
    await store.append(append('dev', m, 'source-task'));
    return { store, m };
  }
  function requireBody(store: HistoryStore): HandoffBody {
    return { ...base, op: 'require', expected: 0,
      source: { identity, conversation: sourceId, ...store.handoffSource('dev') }, target,
      configBefore: handoffDigest('before'), configAfter: handoffDigest('after'), path: 'builder' };
  }
  async function snapshot(directory: string) {
    const names = (await fsp.readdir(path.join(directory, 'snapshots'))).sort();
    return JSON.parse(await fsp.readFile(path.join(directory, 'snapshots', names.at(-1)!), 'utf8'));
  }

  it('G2 a read in flight permits only preliminary admission; a lasting unreadable tail still holds', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) expect(await store.appendHandoff(body)).toBe(true);
    const readFile = vi.mocked(fsp.readFile);
    const original = readFile.getMockImplementation()!;
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const tail = path.join(dir, 'events', '000000000005.json');
    readFile.mockImplementation((async (file: Parameters<typeof fsp.readFile>[0], ...args: unknown[]) => {
      if (file === tail) { entered(); await barrier; }
      return (original as (...args: unknown[]) => Promise<unknown>)(file, ...args);
    }) as typeof fsp.readFile);
    const write = store.append(append('dev', message('agent', 'new destination notice', {
      runtimeNotice: true, handoffConversation: targetId,
    })));
    try {
      await reading;
      const state = store.handoffState('dev');
      expect(state).toMatchObject({ repair: true, readbackPending: true });
      expect(handoffGate(state, target.identity, target).kind).toBe('held');
      expect(handoffGate(handoffPreflightState(state), target.identity, target).kind).toBe('ordinary');
      expect(store.handoffClaimPrefixCurrent()).toBe(false);
    } finally {
      release();
      await write;
      readFile.mockImplementation(original);
    }
    expect(store.handoffState('dev')).toMatchObject({ repair: false, readbackPending: false });
    const unreadable = path.join(dir, 'events', '000000000006.json');
    await fsp.writeFile(unreadable, '{');
    await store.refresh();
    expect(store.handoffState('dev')).toMatchObject({ repair: true, readbackPending: false });
    expect(handoffGate(handoffPreflightState(store.handoffState('dev')), target.identity, target).kind).toBe('held');
    expect(await store.appendHandoff(attempt)).toBe(false);
    await store.dispose();
  });

  it('retains opposing accepted/inert verdicts after a converging patch, delete, compaction and reopen', async () => {
    const leftDir = path.join(dir, 'left');
    const rightDir = path.join(dir, 'right');
    const left = await fixture(leftDir, 'A');
    const right = await fixture(rightDir, 'B');
    const required = requireBody(left.store);
    for (const { store, m } of [left, right]) {
      for (const body of [required, approve, configured, attempt, accepted]) {
        expect(await store.append(body)).toMatchObject({ status: 'durable' });
      }
      await store.append({ kind: 'transcript-patch', agentId: 'dev', messageId: m.messageId!, message: { ...m, text: 'Z' } });
      expect(await store.deleteTasks({ historyIds: ['source-task'], scope: 'view', reason: 'explicit' })).toMatchObject({
        status: 'deleted', result: { purge: { complete: true } },
      });
      await store.dispose();
    }
    for (const [directory, verdict] of [[leftDir, 'accepted'], [rightDir, 'inert']] as const) {
      const raw = await snapshot(directory);
      expect(raw.schemaVersion).toBe(2);
      expect(JSON.stringify(raw)).not.toContain(preview);
      const reader = await open({ directory, compactAfter: 10_000 });
      expect(reader.handoffState('dev').repair).toBe(false);
      for (const body of [approve, configured, attempt, accepted]) expect(reader.handoffVerdict(handoffEventId(body))).toBe(verdict);
      expect(reader.handoffState('dev').claims).toHaveLength(verdict === 'accepted' ? 1 : 0);
      if (verdict === 'accepted') expect(reader.handoffState('dev').claims[0].disposition).toBe('accepted');
      await reader.dispose();
    }
  });

  it('holds undecided across a gap then agrees after healing with one verified claimant', async () => {
    expect(handoffEventId(attempt)).toBe(handoffEventId({ ...attempt, requestId: 'independent-request' }));
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) await store.append(body);
    await store.dispose();
    const originalFile = path.join(dir, 'events', '000000000001.json');
    const original = await fsp.readFile(originalFile, 'utf8');
    await fsp.writeFile(originalFile, '{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(originalFile, old, old);
    const gapReader = await open({ compactAfter: 10_000, writerId: 'gap-reader' });
    expect(gapReader.gaps).toEqual([1]);
    expect(gapReader.handoffVerdict(handoffEventId(approve))).toBeUndefined();
    expect(gapReader.handoffState('dev').repair).toBe(true);
    expect(await gapReader.appendHandoff(attempt)).toBe(false);
    await fsp.writeFile(originalFile, original);
    await gapReader.refresh();
    expect(gapReader.gaps).toEqual([]);
    expect(gapReader.handoffVerdict(handoffEventId(approve))).toBe('accepted');
    expect(gapReader.handoffState('dev').repair).toBe(false);
    expect(await fsp.readdir(path.join(dir, 'snapshots'))).toEqual([]);
    const newReader = await open({ compactAfter: 10_000, writerId: 'new-reader' });
    expect(newReader.handoffVerdict(handoffEventId(approve))).toBe('accepted');
    expect(newReader.handoffState('dev').current?.state).toBe('approved');
    expect(newReader.handoffState('dev').repair).toBe(false);
    const claims = await Promise.all([gapReader.appendHandoff(attempt), newReader.appendHandoff(attempt)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await Promise.all([gapReader.refresh(), newReader.refresh()]);
    expect(gapReader.handoffState('dev').claims).toEqual(newReader.handoffState('dev').claims);
    expect(gapReader.handoffState('dev').claims).toHaveLength(1);
    await newReader.dispose();
    await gapReader.dispose();
  });

  it('D1b reset fence over a lasting gap opens a new lineage and preserves old verdicts as evidence', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) await store.append(body);
    await store.dispose();
    const gap = path.join(dir, 'events', '000000000003.json');
    const original = await fsp.readFile(gap, 'utf8');
    await fsp.writeFile(gap, '{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(gap, old, old);
    const held = await open({ compactAfter: 10000 });
    expect(held.gaps).toEqual([3]);
    expect(held.handoffState('dev').current?.require.intentId).toBe(intentId);
    expect(held.handoffState('dev').repair).toBe(true);
    const reader = await open({ compactAfter: 10000 });
    const conversation = randomUUID();
    const reset: HandoffBody = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', conversation, expected: held.handoffState('dev').revision };
    expect(await held.appendHandoff(reset)).toBe(true);
    const fence = held.handoffState('dev').revision;
    expect(held.handoffState('dev')).toMatchObject({ fence: { revision: fence, conversation }, repair: false, current: undefined });
    expect(held.handoffProjection('dev')?.messages).toEqual([]);
    await reader.refresh();
    expect(handoffGate(reader.handoffState('dev'), identity, { identity, conversation: sourceId }).kind).toBe('held');
    expect(handoffGate(reader.handoffState('dev'), identity, { identity, conversation }).kind).toBe('ordinary');
    const late = { ...attempt, expected: fence };
    expect(await held.appendHandoff(late)).toBe(false);
    expect(held.handoffVerdict(handoffEventId(late))).toBe('inert');
    const newBase = { ...base, intentId: randomUUID() };
    const required: HandoffBody = { ...requireBody(held), ...newBase, op: 'require', expected: fence,
      source: { identity, conversation, ...held.handoffSource('dev') }, target: { ...target, conversation: randomUUID() } };
    const events: HandoffBody[] = [required,
      { ...approve, ...newBase, expected: fence + 2 },
      { ...configured, ...newBase, expected: fence + 3 },
      { ...attempt, ...newBase, expected: fence + 4 }];
    // The inert old attempt has a journal position but is not a predecessor.
    for (const body of events) expect(await held.appendHandoff(body)).toBe(true);
    expect(held.handoffState('dev').currentClaims[0]).toMatchObject({ intentId: newBase.intentId, lineage: fence });
    const configuredDestination = held.handoffState('dev').current!.require.target;
    expect(held.handoffState('dev').boundConversation).toBe(configuredDestination.conversation);
    const settled: HandoffBody = { ...newBase, op: 'accepted', expected: held.handoffState('dev').revision,
      attemptRevision: held.handoffState('dev').revision, requestId: 'req' };
    expect(await held.appendHandoff(settled)).toBe(true);
    events.push(settled);
    expect(handoffGate(held.handoffState('dev'), configuredDestination.identity, configuredDestination).kind).toBe('ordinary');
    expect(handoffGate(held.handoffState('dev'), identity, { identity, conversation }).kind).toBe('held');
    await fsp.writeFile(gap, original);
    await Promise.all([held.refresh(), reader.refresh()]);
    expect(held.gaps).toEqual([]);
    for (const body of [reset, approve, configured, late, ...events]) {
      expect(reader.handoffVerdict(handoffEventId(body))).toBe(held.handoffVerdict(handoffEventId(body)));
    }
    expect(held.handoffVerdict(handoffEventId(approve))).toBe('accepted');
    expect(held.handoffVerdict(handoffEventId(late))).toBe('inert');
    expect(reader.handoffState('dev')).toEqual(held.handoffState('dev'));
    await held.append(append('other', message('user', 'delete this'), 'other-task'));
    await held.deleteTasks({ historyIds: ['other-task'], scope: 'view', reason: 'explicit' });
    const reopened = await open({ compactAfter: 10000 });
    expect(reopened.handoffState('dev').fence).toEqual(held.handoffState('dev').fence);
    for (const body of [reset, approve, configured, late, ...events]) {
      expect(reopened.handoffVerdict(handoffEventId(body))).toBe(held.handoffVerdict(handoffEventId(body)));
    }
    await reopened.dispose();
    await reader.dispose();
    await held.dispose();
  });

  it('D1b concurrent fences are position-only and a gap above the winner holds the new lineage', async () => {
    const left = await open({ compactAfter: 10000 });
    const right = await open({ compactAfter: 10000 });
    const fence = (): HandoffBody => ({ ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', expected: 77, conversation: randomUUID() });
    const a = fence();
    const b = fence();
    await Promise.all([left.appendHandoff(a), right.appendHandoff(b)]);
    await Promise.all([left.refresh(), right.refresh()]);
    expect(left.handoffVerdict(handoffEventId(a))).toBe('accepted');
    expect(left.handoffVerdict(handoffEventId(b))).toBe('accepted');
    expect(left.handoffState('dev').fence).toEqual(right.handoffState('dev').fence);
    expect(left.handoffState('dev').fence?.revision).toBe(2);
    const gap = path.join(dir, 'events', '000000000003.json');
    await fsp.writeFile(gap, '{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(gap, old, old);
    await left.refresh();
    expect(left.handoffState('dev').repair).toBe(true);
    // D1a's current-lineage open-gap compaction still applies; the fences remain retained and the gap holds.
    await left.append(append('other', message('user', 'delete this'), 'other-task'));
    await left.deleteTasks({ historyIds: ['other-task'], scope: 'view', reason: 'explicit' });
    const compacted = await snapshot(dir);
    expect(compacted.gaps).toContain(3);
    expect(compacted.lineages).toHaveLength(2);
    const reopened = await open({ compactAfter: 10000 });
    expect(reopened.handoffState('dev').repair).toBe(true);
    expect(reopened.handoffState('dev').fence).toEqual(left.handoffState('dev').fence);
    expect(await left.appendHandoff(fence())).toBe(true);
    expect(left.handoffState('dev').repair).toBe(false);
    await reopened.refresh();
    expect(reopened.handoffState('dev').repair).toBe(false);
    await reopened.dispose();
    await left.dispose();
    await right.dispose();
  });

  it('D1b healing a discarded lineage cannot make its approved intent or old source dispatchable again', async () => {
    // Empty source bytes eliminate incidental token staleness as a second reason to reject the old attempt.
    const store = await open({ compactAfter: 10000 });
    for (const body of [requireBody(store), { ...approve, expected: 1 }, { ...configured, expected: 2 }]) await store.append(body);
    await store.dispose();
    const gap = path.join(dir, 'events', '000000000002.json');
    const original = await fsp.readFile(gap, 'utf8');
    await fsp.writeFile(gap, '{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(gap, old, old);
    const reader = await open({ compactAfter: 10000 });
    const reset: HandoffBody = { ...base, intentId: randomUUID(), expected: 1, op: 'lineage', reason: 'reset', conversation: randomUUID() };
    expect(await reader.appendHandoff(reset)).toBe(true);
    await fsp.writeFile(gap, original);
    await reader.refresh();
    expect(reader.handoffVerdict(handoffEventId(approve))).toBe('accepted');
    expect(await reader.appendHandoff({ ...attempt, expected: 4 })).toBe(false);
    expect(reader.handoffState('dev').current).toBeUndefined();
    expect(reader.handoffVerdict(handoffEventId(attempt))).toBe('inert');
    const staleSource = { ...requireBody(reader), intentId: randomUUID(), expected: 4 } as HandoffBody;
    expect(await reader.appendHandoff(staleSource)).toBe(false);
    expect(reader.handoffVerdict(handoffEventId(staleSource))).toBe('inert');
    await reader.dispose();
  });

  it.each(['dropped', 'missing verdict', 'inert'] as const)('D1b compacted fence %s holds a fresh reader', async damage => {
    const store = await open({ compactAfter: 10000 });
    const reset: HandoffBody = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'remove', conversation: randomUUID(), expected: 99 };
    expect(await store.appendHandoff(reset)).toBe(true);
    await store.append(append('other', message('user', 'delete this'), 'other-task'));
    await store.deleteTasks({ historyIds: ['other-task'], scope: 'view', reason: 'explicit' });
    const raw = await snapshot(dir);
    const index = raw.events.findIndex((entry: { envelope: { eventId: string } }) => entry.envelope.eventId === handoffEventId(reset));
    expect(index).toBeGreaterThanOrEqual(0);
    if (damage === 'dropped') {
      raw.redacted.push(raw.events[index].revision);
      raw.events.splice(index, 1);
    } else if (damage === 'missing verdict') delete raw.events[index].verdict;
    else raw.events[index].verdict = 'inert';
    await store.dispose();
    const names = (await fsp.readdir(path.join(dir, 'snapshots'))).sort();
    await fsp.writeFile(path.join(dir, 'snapshots', names.at(-1)!), JSON.stringify(raw));
    const reader = await open({ compactAfter: 10000 });
    expect(reader.handoffState('dev').repair).toBe(true);
    expect(handoffGate(reader.handoffState('dev'), identity, { identity, conversation: reset.conversation }).kind).toBe('held');
    await reader.dispose();
  });

  it('D1b known live claim refuses a fence, hidden claim is fenced at final synchronous recheck', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured, attempt]) expect(await store.appendHandoff(body)).toBe(true);
    const state = store.handoffState('dev');
    const verified = { intent: state.current!, claim: state.claims[0] };
    const journal: HandoffJournal = { state: id => store.handoffState(id), refresh: async id => { await store.refresh(); return store.handoffState(id); },
      append: body => store.appendHandoff(body), claimPrefixCurrent: () => store.handoffClaimPrefixCurrent() };
    const reset: HandoffBody = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', expected: 5, conversation: randomUUID() };
    expect(claimIsCurrent(journal, verified)).toBe(true);
    expect(await store.appendHandoff(reset)).toBe(false);
    const gap = path.join(dir, 'events', '000000000005.json');
    const original = await fsp.readFile(gap, 'utf8');
    await fsp.writeFile(gap, '{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(gap, old, old);
    const reader = await open({ compactAfter: 10000 });
    expect(reader.handoffState('dev').claims).toEqual([]);
    expect(await reader.appendHandoff(reset)).toBe(true);
    expect(claimIsCurrent(journal, verified)).toBe(false);
    await store.refresh();
    expect(await store.appendHandoff({ ...accepted, expected: 6 })).toBe(true);
    await reader.refresh();
    expect(reader.handoffVerdict(handoffEventId(accepted))).toBeUndefined();
    await fsp.writeFile(gap, original);
    await Promise.all([store.refresh(), reader.refresh()]);
    expect(claimIsCurrent(journal, verified)).toBe(false);
    expect(reader.handoffState('dev').claims[0]).toMatchObject({ lineage: 0, intentId });
    expect(reader.handoffState('dev').currentClaims).toEqual([]);
    expect(reader.handoffVerdict(handoffEventId(accepted))).toBe('accepted');
    expect(reader.handoffState('dev').claims[0].disposition).toBe('accepted');
    expect(reader.handoffState('dev').revision).toBe(6);
    await reader.dispose();
    await store.dispose();
  });

  it('only positive writer-gone evidence releases an unresolved claim for a new explicit intent', async () => {
    let liveness: ProcessLiveness = 'alive';
    let livenessQueries = 0;
    const record: ProcessIdentityRecord = { platform: 'linux', pid: 11, startToken: '11', bootToken: 'boot' };
    const adapter: ProcessIdentityAdapter = { platform: 'linux', self: async () => record,
      identityOf: async () => 'unknown', liveness: async records => { livenessQueries++; return records.map(() => liveness); } };
    const writer = await open({ writerId: 'claimant', identity: adapter, compactAfter: 10000 });
    await writer.append(append('dev', message('user', 'source')));
    for (const body of [requireBody(writer), approve, configured, attempt]) expect(await writer.appendHandoff(body)).toBe(true);
    const reader = await open({ writerId: 'other', identity: adapter, compactAfter: 10000 });
    const next = { ...requireBody(reader), intentId: randomUUID(), expected: 5 } as HandoffBody;
    expect(reader.handoffState('dev').blockingClaims).toHaveLength(1);
    expect(await reader.appendHandoff(next)).toBe(false);
    liveness = 'unknown';
    expect(await reader.appendHandoff(next)).toBe(false);
    expect(reader.handoffState('dev').blockingClaims).toHaveLength(1);
    liveness = 'gone';
    const beforeOrdinary = livenessQueries;
    await reader.refresh();
    await reader.append(append('other', message('user', 'ordinary append while a claim is unresolved')));
    expect(livenessQueries).toBe(beforeOrdinary);
    expect(reader.handoffState('dev').blockingClaims).toHaveLength(1);
    await reader.refreshForHandoff();
    expect(livenessQueries).toBeGreaterThan(beforeOrdinary);
    expect(reader.handoffState('dev').blockingClaims).toEqual([]);
    // Being gone permits a new choice, never an automatic replay of the attempted UUID.
    expect(handoffGate(reader.handoffState('dev'), target.identity, target).kind).toBe('held');
    expect(await reader.appendHandoff(next)).toBe(true);
    expect(await reader.removeStaleStaging()).toContain('claimant');
    const independent = await open({ writerId: 'independent', identity: adapter, compactAfter: 10000 });
    await independent.refreshForHandoff();
    expect(independent.handoffState('dev').blockingClaims).toEqual([]);
    expect(independent.handoffState('dev').claims).toMatchObject([{ intentId, writerId: 'claimant' }]);
    expect(independent.handoffState('dev').current?.require.intentId).toBe(next.intentId);
    await independent.dispose();
    await reader.dispose();
    await writer.dispose();
  });

  it('records undecided events as inert when compacting an open gap', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) await store.append(body);
    await store.dispose();
    const originalFile = path.join(dir, 'events', '000000000001.json');
    const original = await fsp.readFile(originalFile, 'utf8');
    await fsp.writeFile(originalFile, '{');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(originalFile, old, old);
    const reader = await open({ compactAfter: 10_000 });
    const concurrent = await open({ compactAfter: 10_000 });
    expect(reader.handoffVerdict(handoffEventId(approve))).toBeUndefined();
    expect(concurrent.handoffVerdict(handoffEventId(approve))).toBeUndefined();
    await reader.append(append('other', message('user', 'delete this'), 'other-task'));
    await reader.deleteTasks({ historyIds: ['other-task'], scope: 'view', reason: 'explicit' });
    const raw = await snapshot(dir);
    expect(raw.gaps).toContain(1);
    expect(raw.events.filter((entry: { envelope: { body: { kind: string } } }) => entry.envelope.body.kind === 'handoff')
      .map((entry: { verdict: string }) => entry.verdict)).toEqual(['inert', 'inert', 'inert']);
    await fsp.writeFile(originalFile, original);
    await reader.refresh();
    await concurrent.refresh();
    const reopened = await open({ compactAfter: 10_000 });
    for (const observed of [reader, concurrent, reopened]) {
      expect(observed.handoffVerdict(handoffEventId(approve))).toBe('inert');
      expect(await observed.appendHandoff(attempt)).toBe(false);
      await observed.dispose();
    }
  });

  it.each(['missing', 'unknown', 'non-handoff'])('holds an invalid retained verdict: %s', async (mode) => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) await store.append(body);
    await store.append(append('other', message('user', 'remove'), 'other-task'));
    await store.deleteTasks({ historyIds: ['other-task'], scope: 'view', reason: 'explicit' });
    await store.dispose();
    const raw = await snapshot(dir);
    const approval = raw.events.find((entry: { envelope: { eventId: string } }) => entry.envelope.eventId === handoffEventId(approve));
    if (mode === 'missing') delete approval.verdict;
    else if (mode === 'unknown') approval.verdict = 'maybe';
    else raw.events[0].verdict = 'inert';
    await fsp.writeFile(path.join(dir, 'snapshots', String(raw.through).padStart(12, '0') + '.json'), JSON.stringify(raw));
    const other = await open();
    expect(other.handoffState('dev').repair).toBe(true);
    expect(await other.appendHandoff(attempt)).toBe(false);
    expect(other.messagesOf('dev').map(entry => entry.message.text)).toEqual(['A']);
    await other.dispose();
  });

  it('holds rather than choosing a conflicting retained verdict from two snapshots', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured, attempt, accepted]) await store.append(body);
    await store.deleteTasks({ historyIds: ['source-task'], scope: 'view', reason: 'explicit' });
    const older = await snapshot(dir);
    const newer = structuredClone(older);
    newer.through++;
    newer.redacted.push(newer.through);
    for (const body of [approve, configured, attempt, accepted]) {
      newer.events.find((entry: { envelope: { eventId: string } }) => entry.envelope.eventId === handoffEventId(body)).verdict = 'inert';
    }
    await fsp.writeFile(path.join(dir, 'snapshots', String(newer.through).padStart(12, '0') + '.json'), JSON.stringify(newer));
    const other = await open();
    expect(other.handoffState('dev').repair).toBe(true);
    await other.dispose();
    await store.dispose();
  });

  it('D1b a conflicting old-lineage verdict does not hold the current fence', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured, attempt, accepted]) await store.append(body);
    const reset: HandoffBody = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 6 };
    expect(await store.appendHandoff(reset)).toBe(true);
    await store.deleteTasks({ historyIds: ['source-task'], scope: 'view', reason: 'explicit' });
    const older = await snapshot(dir);
    const newer = structuredClone(older);
    newer.through++;
    newer.redacted.push(newer.through);
    for (const body of [approve, configured, attempt, accepted]) {
      newer.events.find((entry: { envelope: { eventId: string } }) => entry.envelope.eventId === handoffEventId(body)).verdict = 'inert';
    }
    await fsp.writeFile(path.join(dir, 'snapshots', String(newer.through).padStart(12, '0') + '.json'), JSON.stringify(newer));
    const other = await open();
    expect(other.handoffState('dev')).toMatchObject({ repair: false, current: undefined, fence: { conversation: reset.conversation } });
    await other.dispose();
    await store.dispose();
  });

  it('D1c: lasting gap below a reset fence permits deletion of unrelated retained text', async () => {
    const store = await open({ compactAfter: 10000 });
    await store.append(append('other', message('user', 'unrelated')));
    await store.dispose();
    const file = path.join(dir, 'events', '000000000001.json');
    await fsp.writeFile(file, '{');
    const old = new Date(Date.now() - 60000);
    await fsp.utimes(file, old, old);
    const reader = await open({ compactAfter: 10000 });
    const reset = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 0 } as const;
    expect(await reader.appendHandoff(reset)).toBe(true);
    await reader.append(append('other', message('user', 'SECRET-DELETE-ME'), 'delete-task'));
    const result = await reader.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' });
    expect(result.status).toBe('deleted');
    for (const folder of ['events', 'snapshots']) for (const name of await fsp.readdir(path.join(dir, folder))) {
      expect(await fsp.readFile(path.join(dir, folder, name), 'utf8')).not.toContain('SECRET-DELETE-ME');
    }
    await reader.dispose();
    const reopened = await open();
    expect(reopened.handoffState('dev').fence?.conversation).toBe(reset.conversation);
    await reopened.dispose();
  });

  it('D1c: retries an unreadable snapshot before a later deletion prunes it', async () => {
    const writer = await open({ compactAfter: 10000 });
    const expected = Array.from({ length: 6 }, (_, i) => `message ${i + 1}`);
    for (const text of expected.slice(0, 3)) await writer.append(append('dev', message('user', text)));
    const reader = await open({ compactAfter: 10000 });
    for (const text of expected.slice(3)) await writer.append(append('dev', message('user', text)));
    await writer.append(append('other', message('user', 'delete first'), 'first'));
    expect(await writer.deleteTasks({ historyIds: ['first'], scope: 'view', reason: 'explicit' }))
      .toMatchObject({ status: 'deleted', result: { purge: { complete: true } } });
    const snap = path.join(dir, 'snapshots', '000000000008.json');
    const reads = vi.mocked(fsp.readFile);
    const actual = reads.getMockImplementation()!;
    try {
      reads.mockImplementation(((file: Parameters<typeof fsp.readFile>[0], ...args: unknown[]) => {
        if (String(file) === snap) return Promise.reject(Object.assign(new Error('temporarily unreadable'), { code: 'EBUSY' }));
        return Reflect.apply(actual, undefined, [file, ...args]);
      }) as typeof fsp.readFile);
      await reader.refresh();
    } finally { reads.mockImplementation(actual); }
    expect(reader.messagesOf('dev').map(entry => entry.message.text)).toEqual(expected.slice(0, 3));
    await reader.refresh();
    expect(reader.messagesOf('dev').map(entry => entry.message.text)).toEqual(expected);
    await reader.append(append('dev', message('user', 'reader own')));
    await reader.append(append('other', message('user', 'delete again'), 'second'));
    expect(await reader.deleteTasks({ historyIds: ['second'], scope: 'view', reason: 'explicit' }))
      .toMatchObject({ status: 'deleted', result: { purge: { complete: true } } });
    expect(await fsp.readdir(path.join(dir, 'snapshots'))).not.toContain(path.basename(snap));
    const reopened = await open();
    expect(reopened.messagesOf('dev').map(entry => entry.message.text)).toEqual([...expected, 'reader own']);
    await reopened.dispose();
    await reader.dispose();
    await writer.dispose();
  });

  it('D1c: a redundant partial snapshot does not prevent deletion', async () => {
    const writer = await open({ compactAfter: 10000, hardLinks: false });
    const expected = ['m1', 'm2', 'm3', 'm4'];
    for (const text of expected) await writer.append(append('dev', message('user', text)));
    await writer.dispose();
    // A crash during exclusive-create publication leaves a partial snapshot, with all its events still present.
    const snap = path.join(dir, 'snapshots', '000000000004.json');
    await fsp.writeFile(snap, '{"schemaVersion":1,"workspaceId":"');
    const reader = await open({ compactAfter: 10000 });
    expect(reader.messagesOf('dev').map(entry => entry.message.text)).toEqual(expected);
    await reader.append(append('dev', message('user', 'SECRET-PARTIAL-SNAPSHOT'), 'delete-task'));
    expect(await reader.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' }))
      .toMatchObject({ status: 'deleted', result: { purge: { complete: true } } });
    expect(await fsp.readdir(path.join(dir, 'snapshots'))).toEqual(['000000000006.json']);
    for (const folder of ['events', 'snapshots', 'quarantine', 'staging']) {
      for (const file of await fsp.readdir(path.join(dir, folder), { recursive: true })) {
        const full = path.join(dir, folder, file);
        if ((await fsp.stat(full)).isFile()) expect(await fsp.readFile(full, 'utf8')).not.toContain('SECRET-PARTIAL-SNAPSHOT');
      }
    }
    const reopened = await open();
    expect(reopened.messagesOf('dev').map(entry => entry.message.text)).toEqual(expected);
    await reopened.dispose();
    await reader.dispose();
  });

  it('D1c: an unreadable snapshot with unique revisions is never pruned', async () => {
    const writer = await open({ compactAfter: 10000 });
    const expected = Array.from({ length: 6 }, (_, i) => `message ${i + 1}`);
    for (const text of expected.slice(0, 3)) await writer.append(append('dev', message('user', text)));
    const reader = await open({ compactAfter: 10000 });
    for (const text of expected.slice(3)) await writer.append(append('dev', message('user', text)));
    await writer.append(append('other', message('user', 'delete first'), 'first'));
    expect(await writer.deleteTasks({ historyIds: ['first'], scope: 'view', reason: 'explicit' }))
      .toMatchObject({ status: 'deleted', result: { purge: { complete: true } } });
    const snap = path.join(dir, 'snapshots', '000000000008.json');
    const original = await fsp.readFile(snap, 'utf8');
    const reads = vi.mocked(fsp.readFile);
    const actual = reads.getMockImplementation()!;
    try {
      reads.mockImplementation(((file: Parameters<typeof fsp.readFile>[0], ...args: unknown[]) => {
        if (String(file) === snap) return Promise.reject(Object.assign(new Error('still unreadable'), { code: 'EBUSY' }));
        return Reflect.apply(actual, undefined, [file, ...args]);
      }) as typeof fsp.readFile);
      await reader.refresh();
      expect(reader.messagesOf('dev').map(entry => entry.message.text)).toEqual(expected.slice(0, 3));
      await reader.append(append('dev', message('user', 'reader own')));
      await reader.append(append('other', message('user', 'delete again'), 'second'));
      const before = eventFiles();
      expect(await reader.deleteTasks({ historyIds: ['second'], scope: 'view', reason: 'explicit' }))
        .toMatchObject({ status: 'deleted', result: { purge: { complete: false } } });
      expect(eventFiles()).toEqual([...before, '000000000011.json']);
      expect(await fsp.readdir(path.join(dir, 'snapshots'))).toEqual([path.basename(snap)]);
    } finally { reads.mockImplementation(actual); }
    expect(await fsp.readFile(snap, 'utf8')).toBe(original);
    const reopened = await open();
    expect(reopened.messagesOf('dev').map(entry => entry.message.text)).toEqual([...expected, 'reader own']);
    await reopened.dispose();
    await reader.dispose();
    await writer.dispose();
  });

  it('D1c: an older unreadable snapshot does not prevent listing caching with handoff verdicts', async () => {
    const writer = await open({ compactAfter: 10000 });
    expect(await writer.appendHandoff({ ...base, op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 0 })).toBe(true);
    await writer.append(append('other', message('user', 'delete'), 'delete-task'));
    await writer.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' });
    await writer.dispose();
    const old = path.join(dir, 'snapshots', '000000000001.json');
    await fsp.writeFile(old, '{');
    const reads = vi.mocked(fsp.readFile);
    reads.mockClear();
    const reader = await open({ compactAfter: 10000 });
    try {
      expect(reads.mock.calls.filter(([file]) => String(file) === old)).toHaveLength(1);
      expect(reader.handoffState('dev').fence).toBeDefined();
      reads.mockClear();
      for (let i = 0; i < 5; i++) await reader.append(append('other', message('user', 'ordinary')));
      expect(reads.mock.calls.filter(([file]) => String(file).includes(path.sep + 'snapshots' + path.sep))).toHaveLength(0);
    } finally { reads.mockClear(); await reader.dispose(); }
  });

  it('D1c: a concurrent compactor between the snapshot and event listings cannot lose revisions', async () => {
    const writer = await open({ compactAfter: 10000 });
    const expected = Array.from({ length: 6 }, (_, i) => `message ${i + 1}`);
    for (const text of expected.slice(0, 3)) await writer.append(append('dev', message('user', text)));
    const reader = await open({ compactAfter: 10000 });
    for (const text of expected.slice(3)) await writer.append(append('dev', message('user', text)));
    await writer.append(append('other', message('user', 'delete first'), 'first'));
    const snapshots = path.join(dir, 'snapshots');
    const lists = vi.mocked(fsp.readdir);
    const actual = lists.getMockImplementation()!;
    let raced = false;
    try {
      lists.mockImplementation((async (file: Parameters<typeof fsp.readdir>[0], ...args: unknown[]) => {
        const listing = await Reflect.apply(actual, undefined, [file, ...args]);
        if (!raced && String(file) === snapshots) {
          raced = true;
          // Return the reader's old listing only after the other store has published and pruned its events.
          expect(await writer.deleteTasks({ historyIds: ['first'], scope: 'view', reason: 'explicit' }))
            .toMatchObject({ status: 'deleted', result: { purge: { complete: true } } });
          await writer.append(append('dev', message('user', 'tail')));
        }
        return listing;
      }) as typeof fsp.readdir);
      await reader.refresh();
    } finally { lists.mockImplementation(actual); }
    expect(raced).toBe(true);
    expect(reader.messagesOf('dev').map(entry => entry.message.text)).toEqual([...expected.slice(0, 3), 'tail']);
    const before = eventFiles();
    expect(before).toEqual(['000000000009.json']);
    expect(await fsp.readdir(snapshots)).toEqual(['000000000008.json']);
    // Exercise the exact post-refresh compaction boundary without another public append refreshing the fold first.
    expect(await reader['compactIfDue']({ force: true })).toMatchObject({ published: false, problems: ['a newer copy of the history appeared during compaction'] });
    expect(await fsp.readdir(snapshots)).toEqual(['000000000008.json']);
    expect(eventFiles()).toEqual(before);
    await reader.refresh();
    const reopened = await open();
    for (const store of [reader, reopened]) {
      expect(store.messagesOf('dev').map(entry => entry.message.text)).toEqual([...expected, 'tail']);
      await store.dispose();
    }
    await writer.dispose();
  });

  it('D1c: an absent revision below a fence is covered as a gap during deletion', async () => {
    const writer = await open({ compactAfter: 10000 });
    for (let i = 1; i <= 3; i++) await writer.append(append('other', message('user', `message ${i}`)));
    await writer.dispose();
    await fsp.rm(path.join(dir, 'events', '000000000002.json'));
    const reader = await open({ compactAfter: 10000 });
    expect(reader.handoffState('dev').incompleteHistory).toBe(true);
    const reset = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 0 } as const;
    expect(await reader.appendHandoff(reset)).toBe(true);
    await reader.append(append('other', message('user', 'SECRET-ABSENT-GAP'), 'delete-task'));
    const result = await reader.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' });
    expect(result.status).toBe('deleted');
    expect((await snapshot(dir)).gaps).toContain(2);
    for (const folder of ['events', 'snapshots']) for (const name of await fsp.readdir(path.join(dir, folder))) {
      expect(await fsp.readFile(path.join(dir, folder, name), 'utf8')).not.toContain('SECRET-ABSENT-GAP');
    }
    const reopened = await open();
    expect(reopened.handoffState('dev')).toMatchObject({ repair: false, foldRepair: false, fence: { conversation: reset.conversation } });
    expect(handoffGate(reopened.handoffState('dev'), identity, { identity, conversation: reset.conversation }).kind).toBe('ordinary');
    expect(reopened.gaps).toContain(2);
    await reopened.dispose();
    await reader.dispose();
  });

  it.each([false, true])('D1c: five ordinary appends read no snapshots (fence=%s)', async fenced => {
    const store = await open({ compactAfter: 10000 });
    if (fenced) expect(await store.appendHandoff({ ...base, op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 0 })).toBe(true);
    for (let i = 0; i < 20; i++) await store.append(append('other', message('user', 'filler')));
    await store.append(append('other', message('user', 'delete'), 'delete-task'));
    await store.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' });
    const reads = vi.mocked(fsp.readFile);
    reads.mockClear();
    try {
      for (let i = 0; i < 5; i++) await store.append(append('other', message('user', 'ordinary')));
      expect(reads.mock.calls.filter(([file]) => String(file).includes(path.sep + 'snapshots' + path.sep))).toHaveLength(0);
    } finally { reads.mockClear(); await store.dispose(); }
  });

  it('D1c: duplicate revisions survive gap healing and are covered by compaction', async () => {
    const store = await open({ compactAfter: 10000 });
    await store.append(append('other', message('user', 'gap')));
    await store.append(append('other', message('user', 'duplicate')), { eventId: 'dup-event' });
    const file = (revision: number) => path.join(dir, 'events', String(revision).padStart(12, '0') + '.json');
    const copy = JSON.parse(await fsp.readFile(file(2), 'utf8'));
    copy.writerId = 'second-writer';
    await fsp.writeFile(file(3), JSON.stringify(copy));
    await store.refresh();
    await store.append(append('dev', message('user', 'source'), 'source-task'));
    const required = requireBody(store);
    expect(await store.appendHandoff(required)).toBe(true);
    const approval = { ...approve, expected: store.handoffState('dev').revision };
    expect(await store.appendHandoff(approval)).toBe(true);
    await store.dispose();
    const original = await fsp.readFile(file(1), 'utf8');
    await fsp.writeFile(file(1), '{');
    const old = new Date(Date.now() - 60000);
    await fsp.utimes(file(1), old, old);
    const reader = await open({ compactAfter: 10000 });
    expect(reader.handoffState('dev').repair).toBe(true);
    await fsp.writeFile(file(1), original);
    await reader.refresh();
    const independent = await open();
    expect(reader.handoffVerdict(handoffEventId(required))).toBe('accepted');
    expect(reader.handoffVerdict(handoffEventId(approval))).toBe(independent.handoffVerdict(handoffEventId(approval)));
    expect(reader.handoffState('dev').repair).toBe(false);
    await independent.dispose();
    await reader.append(append('other', message('user', 'delete'), 'delete-task'));
    await reader.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' });
    await reader.dispose();
    const reopened = await open();
    expect(reopened.handoffState('dev').repair).toBe(false);
    expect(reopened.handoffVerdict(handoffEventId(approval))).toBe('accepted');
    await reopened.dispose();
  });

  it('D1c: explicit fence ends snapshot-derived repair, including after further refreshes', async () => {
    const { store } = await fixture(dir, 'source');
    for (const body of [requireBody(store), approve, configured]) expect(await store.appendHandoff(body)).toBe(true);
    await store.append(append('other', message('user', 'delete'), 'delete-task'));
    await store.deleteTasks({ historyIds: ['delete-task'], scope: 'view', reason: 'explicit' });
    const raw = await snapshot(dir);
    raw.redacted.push(raw.through + 1);
    raw.through++;
    const missingCoverage = raw.events.findIndex((entry: { revision: number }) => entry.revision === 1);
    raw.events.splice(missingCoverage, 1);
    await fsp.writeFile(path.join(dir, 'snapshots', String(raw.through).padStart(12, '0') + '.json'), JSON.stringify(raw));
    await store.dispose();
    const reader = await open({ compactAfter: 10000 });
    expect(reader.handoffState('dev').repair).toBe(true);
    const reset = { ...base, intentId: randomUUID(), op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 0 } as const;
    expect(await reader.appendHandoff(reset)).toBe(true);
    await reader.refresh();
    expect(reader.handoffState('dev').repair).toBe(false);
    // A different window publishes a newer snapshot without pruning the invalid older one.
    // The changed listing forces the reader to reconsider that older snapshot.
    const other = await open({ compactAfter: 1 });
    const before = await fsp.readdir(path.join(dir, 'snapshots'));
    await other.append(append('other', message('user', 'other window')));
    await vi.waitFor(async () => {
      const names = await fsp.readdir(path.join(dir, 'snapshots'));
      expect(names.some(name => !before.includes(name))).toBe(true);
      expect(names).toContain(String(raw.through).padStart(12, '0') + '.json');
    });
    await other.dispose();
    await reader.refresh();
    expect(reader.handoffState('dev').repair).toBe(false);
    await reader.append(append('dev', message('user', 'delete again', { handoffConversation: reset.conversation }), 'delete-again'));
    const deleted = await reader.deleteTasks({ historyIds: ['delete-again'], scope: 'view', reason: 'explicit' });
    expect(deleted).toMatchObject({ status: 'deleted' });
    expect(reader.handoffState('dev').repair).toBe(false);
    await reader.dispose();
    const reopened = await open();
    expect(reopened.handoffState('dev').repair).toBe(false);
    expect(reopened.handoffState('dev').fence?.conversation).toBe(reset.conversation);
    await reopened.dispose();
  });

  it('D1c: an unreadable snapshot listing is an unresolved history tail, not proof of empty history', async () => {
    const store = await open({ compactAfter: 10000 });
    await fsp.writeFile(path.join(dir, 'snapshots', '000000000003.json'), '{');
    await store.refresh();
    const state = store.handoffState('dev');
    expect(state.incompleteHistory).toBe(true);
    expect(state.repair).toBe(true);
    expect(handoffGate(state, identity, { identity, conversation: randomUUID() }).kind).toBe('ordinary');
    expect(await store.appendHandoff({ ...requireBody(store), expected: 0 })).toBe(false);
    await store.dispose();
  });

  it('D1c: ordinary work on bound conversation ignores unrelated store health', async () => {
    const store = await open({ compactAfter: 10000 });
    const reset = { ...base, op: 'lineage', reason: 'reset', conversation: randomUUID(), expected: 0 } as const;
    expect(await store.appendHandoff(reset)).toBe(true);
    await store.append(append('other', message('user', 'unrelated')));
    await store.dispose();
    const file = path.join(dir, 'events', '000000000002.json');
    await fsp.writeFile(file, '{');
    const old = new Date(Date.now() - 60000);
    await fsp.utimes(file, old, old);
    const reader = await open();
    await reader.append(append('other', message('user', 'later')));
    expect(reader.handoffState('dev').repair).toBe(true);
    expect(handoffGate(reader.handoffState('dev'), identity, { identity, conversation: reset.conversation }).kind).toBe('ordinary');
    expect(handoffGate(reader.handoffState('fresh-agent'), identity, { identity, conversation: randomUUID() }).kind).toBe('ordinary');
    await reader.dispose();
  });

  it('keeps ordinary legacy snapshots at V1 and carries redacted V2 coverage over three successive compactions', async () => {
    const { store } = await fixture(dir, 'legacy');
    const deleted = await store.deleteTasks({ historyIds: ['source-task'], scope: 'view', reason: 'explicit' });
    expect(deleted).toMatchObject({ status: 'deleted', result: { purge: { complete: true } } });
    const v1 = await snapshot(dir);
    expect(v1.schemaVersion).toBe(1);
    await store.dispose();
    let reader = await open({ compactAfter: 10_000 });
    const required = requireBody(reader);
    expect(await reader.appendHandoff(required)).toBe(true);
    expect(JSON.parse(await fsp.readFile(path.join(dir, 'events', '000000000003.json'), 'utf8')).schemaVersion).toBe(2);
    const redacted: number[] = [];
    for (let pass = 0; pass < 3; pass++) {
      await reader.append(append('dev', message('user', 'delete ' + pass), 'task-' + pass));
      redacted.push(reader.head);
      expect(await reader.deleteTasks({ historyIds: ['task-' + pass], scope: 'view', reason: 'explicit' })).toMatchObject({
        status: 'deleted', result: { purge: { complete: true } },
      });
      const raw = await snapshot(dir);
      expect(raw.schemaVersion).toBe(2);
      expect(raw.legacyThrough).toBe(v1.through);
      expect(raw.redacted).toEqual(expect.arrayContaining(redacted));
      await reader.dispose();
      reader = await open({ compactAfter: 10_000 });
      expect(reader.handoffState('dev').repair).toBe(false);
    }
    await reader.dispose();
  });

  it('rejects approval on a source patch even when rendered preview would be unchanged', async () => {
    const { store, m } = await fixture(dir, 'A');
    const reader = await open({ compactAfter: 10_000 });
    expect(await store.appendHandoff(requireBody(store))).toBe(true);
    await reader.append({ kind: 'transcript-patch', agentId: 'dev', messageId: m.messageId!, message: { ...m, text: 'B' } });
    expect(await store.appendHandoff(approve)).toBe(false);
    expect(store.handoffVerdict(handoffEventId(approve))).toBe('inert');
    await reader.dispose();
    await store.dispose();
  });

  it('rejects attempt after a source patch while unrelated agents and destination dialogue do not stale the frozen prefix', async () => {
    const { store, m } = await fixture(dir, 'A');
    const reader = await open({ compactAfter: 10_000 });
    expect(await store.appendHandoff(requireBody(store))).toBe(true);
    await reader.append(append('other', message('user', 'unrelated'), 'other-task'));
    await reader.append(append('dev', { ...message('user', 'destination work'), handoffConversation: targetId }, 'destination-task'));
    await reader.append({ kind: 'transcript-patch', agentId: 'dev', messageId: m.messageId!, message: { ...m, seq: 42 } });
    expect(await store.appendHandoff(approve)).toBe(true);
    expect(await store.appendHandoff({ ...configured, expected: store.head })).toBe(true);
    const prior = store.head;
    await reader.append({ kind: 'transcript-patch', agentId: 'dev', messageId: m.messageId!, message: { ...m, text: 'late source patch' } });
    expect(await store.appendHandoff({ ...attempt, expected: prior })).toBe(false);
    expect(store.handoffState('dev').sourceCurrent).toBe(false);
    expect(store.handoffState('dev').current?.preview).toBeUndefined();
    expect(store.handoffVerdict(handoffEventId(attempt))).toBe('inert');
    await reader.dispose();
    await store.dispose();
  });

  it.each([sourceId, undefined])('invalidates an approved source for an appended late or ambiguous origin: %s', async origin => {
    const { store } = await fixture(dir, 'A');
    const reader = await open({ compactAfter: 10_000 });
    const required = requireBody(store);
    expect(await store.appendHandoff(required)).toBe(true);
    const projection = store.handoffProjection('dev', intentId)!;
    expect(projection.messages.map(m => m.text)).toEqual(['A']);
    expect(projection.token).toEqual(store.handoffSource('dev'));
    expect(buildHandoffPreview(projection.messages, []).block).toContain('User: A');
    expect(await store.appendHandoff(approve)).toBe(true);
    expect(await store.appendHandoff(configured)).toBe(true);
    await reader.append(append('dev', message('user', 'own next Send', { handoffConversation: targetId }), 'destination'));
    await store.refresh();
    expect(store.handoffState('dev').sourceCurrent).toBe(true);
    expect(store.handoffProjection('dev', intentId)).toEqual(projection);
    await reader.append(append('dev', message('agent', 'late origin', { handoffConversation: origin })));
    expect(await store.appendHandoff(attempt)).toBe(false);
    expect(store.handoffState('dev').sourceCurrent).toBe(false);
    expect(store.handoffProjection('dev', intentId)?.messages.map(m => m.text)).toEqual(['A', 'late origin']);
    await reader.dispose();
    await store.dispose();
    const reopened = await open();
    expect(reopened.handoffState('dev').sourceCurrent).toBe(false);
    expect(reopened.messagesOf('dev').find(row => row.message.text === 'own next Send')?.message.handoffConversation).toBe(targetId);
    await reopened.dispose();
  });

  it('does not resurrect an older visibly included summary after deleting the latest receipt and compacting', async () => {
    const store = await open({ compactAfter: 10000 });
    await store.append(append('dev', message('user', 'Earlier goal'), 'older'));
    await store.append(append('dev', message('agent', 'receipt', { runtimeNotice: true, noticeKey: 'compaction:old',
      compactionSummary: 'SUPERSEDED_SUMMARY', handoffConversation: sourceId })));
    await store.append(append('dev', message('user', 'Latest goal'), 'newer'));
    await store.append(append('dev', message('agent', 'receipt', { runtimeNotice: true, noticeKey: 'compaction:new',
      compactionSummary: 'LATEST_SUMMARY', handoffConversation: sourceId })));
    const previewOf = (reader: HistoryStore) => {
      const projection = reader.handoffProjection('dev')!;
      return buildHandoffPreview(projection.messages, [], sourceId, projection.summaryVerified).block;
    };
    expect(previewOf(store)).toContain('LATEST_SUMMARY');
    expect(previewOf(store)).not.toContain('SUPERSEDED_SUMMARY');
    expect(await store.deleteTasks({ historyIds: ['newer'], scope: 'view', reason: 'explicit' })).toMatchObject({ status: 'deleted' });
    expect(previewOf(store)).not.toContain('SUPERSEDED_SUMMARY');
    await store.dispose();
    const reopened = await open();
    expect(previewOf(reopened)).not.toContain('SUPERSEDED_SUMMARY');
    expect(previewOf(reopened)).toContain('Existing compaction summary (prior, not evidence):\n| (none available)');
    await reopened.dispose();
  });

  it('keeps the original source boundary on not-handed rearm even after destination messages', async () => {
    const { store } = await fixture(dir, 'A');
    const required = requireBody(store);
    for (const body of [required, approve, configured, attempt]) expect(await store.appendHandoff(body)).toBe(true);
    await store.append(append('dev', message('user', 'destination work', { handoffConversation: targetId }), 'destination'));
    expect(await store.appendHandoff({ ...base, op: 'not-handed', expected: 5, attemptRevision: 5, requestId: 'req' })).toBe(true);
    const next = { ...required, intentId: randomUUID(), expected: store.handoffState('dev').revision, path: 'retry' as const };
    expect(await store.appendHandoff(next)).toBe(true);
    expect(store.handoffState('dev').sourceCurrent).toBe(true);
    expect(store.handoffProjection('dev', next.intentId)?.messages.map(m => m.text)).toEqual(['A']);
    expect(await store.appendHandoff({ ...approve, intentId: next.intentId, expected: store.handoffState('dev').revision })).toBe(true);
    await store.dispose();
  });

  it('allows one competing require and rejects both durable inert and duplicate results as authority', async () => {
    const { store } = await fixture(dir, 'A');
    const reader = await open({ compactAfter: 10_000 });
    await reader.refresh();
    const first = requireBody(store);
    const second = { ...requireBody(reader), intentId: randomUUID() };
    const result = await Promise.all([store.appendHandoff(first), reader.appendHandoff(second)]);
    expect(result.filter(Boolean)).toHaveLength(1);
    await Promise.all([store.refresh(), reader.refresh()]);
    const winner = result[0] ? first : second;
    const loser = result[0] ? second : first;
    expect(store.handoffVerdict(handoffEventId(winner))).toBe('accepted');
    expect(store.handoffVerdict(handoffEventId(loser))).toBe('inert');
    expect(reader.handoffState('dev').current?.require.intentId).toBe(winner.intentId);
    expect(await (result[0] ? store : reader).appendHandoff(winner)).toBe(false);
    await reader.dispose();
    await store.dispose();
  });

  it('retains historical claimant ownership after clear and permits only matching settlement', async () => {
    const { store } = await fixture(dir, 'A');
    const reader = await open({ compactAfter: 10_000 });
    for (const body of [requireBody(store), approve, configured, attempt]) expect(await store.appendHandoff(body)).toBe(true);
    expect(await reader.appendHandoff({ ...base, op: 'clear', expected: 5, reason: 'reset' })).toBe(true);
    expect(await store.appendHandoff({ ...attempt, expected: 6 })).toBe(false);
    // A different writer cannot settle, even with matching request, revision and predecessor.
    expect(await reader.appendHandoff({ ...base, op: 'uncertain', expected: 6, attemptRevision: 5, requestId: 'req' })).toBe(false);
    expect(await store.appendHandoff({ ...accepted, expected: 6 })).toBe(true);
    await reader.refresh();
    expect(reader.handoffState('dev').claims).toEqual([{ agentId: 'dev', intentId, revision: 5, requestId: 'req', writerId: 'writer', disposition: 'accepted', lineage: 0 }]);
    expect(reader.handoffState('dev').current?.state).toBe('cleared');
    await reader.dispose();
    await store.dispose();
  });

  it('compacts a deleted approved source to a redacted unsendable approval while retaining its verdict', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) expect(await store.appendHandoff(body)).toBe(true);
    await store.deleteTasks({ historyIds: ['source-task'], scope: 'view', reason: 'explicit' });
    const raw = await snapshot(dir);
    expect(JSON.stringify(raw)).not.toContain(preview);
    await store.dispose();
    const reader = await open({ compactAfter: 10_000 });
    expect(reader.handoffVerdict(handoffEventId(approve))).toBe('accepted');
    expect(reader.handoffState('dev').current?.preview).toBeUndefined();
    expect(await reader.appendHandoff(attempt)).toBe(false);
    await reader.dispose();
  });


  it('never grants dispatch from a redacted retained approval even when the source token still matches', async () => {
    const { store } = await fixture(dir, 'A');
    for (const body of [requireBody(store), approve, configured]) expect(await store.appendHandoff(body)).toBe(true);
    await store.append(append('other', message('user', 'remove'), 'other-task'));
    await store.deleteTasks({ historyIds: ['other-task'], scope: 'view', reason: 'explicit' });
    await store.dispose();
    const raw = await snapshot(dir);
    const entry = raw.events.find((item: { envelope: { eventId: string } }) => item.envelope.eventId === handoffEventId(approve));
    expect(entry.envelope.body.preview).toBe(preview);
    delete entry.envelope.body.preview;
    entry.envelope.body.redacted = true;
    await fsp.writeFile(path.join(dir, 'snapshots', String(raw.through).padStart(12, '0') + '.json'), JSON.stringify(raw));
    const reader = await open({ compactAfter: 10_000 });
    expect(reader.handoffState('dev').current?.preview).toBeUndefined();
    expect(await reader.appendHandoff(attempt)).toBe(false);
    await reader.dispose();
  });

  it('validates version, exact handoff fields, digest and UTF-8 bounds before publication', async () => {
    const { store } = await fixture(dir, 'A');
    const required = requireBody(store);
    expect(await store.appendHandoff(required)).toBe(true);
    const oversized = '界'.repeat(4097);
    for (const body of [
      { ...approve, preview: oversized, previewDigest: handoffDigest(oversized) },
      { ...approve, previewDigest: handoffDigest('not the block') },
      { ...approve, credential: 'fixture-secret' },
      { ...base, op: 'approve', expected: 2, previewDigest: handoffDigest(preview), redacted: true },
      { ...approve, v: 2 },
      { ...base, op: 'lineage', reason: 'replace', conversation: randomUUID(), expected: 2 },
      { ...base, op: 'lineage', reason: 'reset', conversation: 'not-a-uuid', expected: 2 },
      { ...base, op: 'lineage', reason: 'remove', conversation: randomUUID(), expected: 2, extra: true },
    ]) expect(await store.append(body as HandoffBody)).toMatchObject({ status: 'failed' });
    expect(eventFiles()).toHaveLength(2);
    await store.dispose();
    const reader = await open({ compactAfter: 10_000 });
    expect(reader.handoffState('dev').current?.state).toBe('choice-required');
    await reader.dispose();
  });

});
