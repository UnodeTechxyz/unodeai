import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ApprovalDecisionBroker } from '../../views/approvals';
import { readExpiredApprovals, retainExpiredApproval } from '../ExpiredApprovalReceipts';
import { RootScopedWorkspaceState } from '../RootScopedWorkspaceState';

it('keeps each unanswered approval across reloads in its own project without retaining action text', async () => {
  vi.useFakeTimers();
  try {
    const rows = new Map<string, unknown>();
    const storage = {
      keys: () => [...rows.keys()],
      get<T>(key: string, fallback?: T) { return rows.has(key) ? rows.get(key) as T : fallback; },
      async update(key: string, value: unknown) { rows.set(key, value); },
    };
    const firstRoot = join(tmpdir(), 'approval-fixture-first');
    const secondRoot = join(tmpdir(), 'approval-fixture-second');
    const first = new RootScopedWorkspaceState(storage, firstRoot);
    const second = new RootScopedWorkspaceState(storage, secondRoot);
    const broker = new ApprovalDecisionBroker();
    const saved: Promise<void>[] = [];
    broker.subscribe({ onEvent(event) {
      if (event.type === 'expired') saved.push(retainExpiredApproval(first, event, 'original-request'));
    } });
    const unanswered = broker.open({
      kind: 'command', agentId: 'member', agentName: 'Member', command: 'PRIVATE_COMMAND',
    }, { timeoutMs: 5 });
    const modalAnswer = Promise.withResolvers<{ action: string }>();
    const modal = broker.openModal({
      kind: 'write', agentId: 'pm', agentName: 'Project Manager', path: 'PRIVATE_PATH', diff: 'PRIVATE_DIFF',
    }, 5, () => modalAnswer.promise, 'person');
    const answered = broker.open({ kind: 'tool', agentName: 'Member', toolName: 'tool' }, { timeoutMs: 5 });
    expect(broker.settle(answered.approvalId, { action: 'deny' }, 'human', 'person')).toBe(true);
    const withdrawn = broker.open({ kind: 'command', agentName: 'Other member' }, { timeoutMs: 5 });
    broker.withdraw(withdrawn.approvalId);
    await vi.advanceTimersByTimeAsync(5);
    await Promise.all(saved);
    modalAnswer.resolve({ action: 'once' });
    expect(broker.settle(unanswered.approvalId, { action: 'once' }, 'human', 'person')).toBe(false);
    for (const opened of [unanswered, modal]) {
      await expect(opened.outcome).resolves.toMatchObject({
        action: 'deny', settledBy: 'expired',
        note: 'Nobody answered. It did not run. Go on with the work that does not need it.',
      });
    }
    const reloaded = readExpiredApprovals(new RootScopedWorkspaceState(storage, firstRoot));
    expect(reloaded).toHaveLength(2);
    expect(reloaded).toEqual(expect.arrayContaining([
      expect.objectContaining({ approvalId: unanswered.approvalId, kind: 'command', agentId: 'member', requestId: 'original-request' }),
      expect.objectContaining({ approvalId: modal.approvalId, kind: 'write', agentId: 'pm', requestId: 'original-request' }),
    ]));
    expect(readExpiredApprovals(second)).toEqual([]);
    expect(JSON.stringify([...rows])).not.toContain('PRIVATE_');
  } finally {
    vi.useRealTimers();
  }
});
