import { describe, expect, it, vi } from 'vitest';
import { MessageBus } from '../../bus/MessageBus';
import { RunLedger } from '../../observability/RunLedger';
import type { Message } from '../../types';
import { PersistenceLane, ordinaryLogMessage } from '../PersistenceLane';

describe('S3 delegated task write counts', () => {
  it.each([20, 200])('compares the same delegated task with %i ms asynchronous writes', async latency => {
    vi.useFakeTimers();
    const bus = new MessageBus();
    try {
      const ledger = new RunLedger();
      const counts = { beforeLog: 0, beforeRuns: 0, afterLog: 0, afterRuns: 0 };
      const writes = { beforeLog: [] as Message[][], afterLog: [] as Message[][],
        beforeRuns: [] as ReturnType<RunLedger['snapshot']>[], afterRuns: [] as ReturnType<RunLedger['snapshot']>[] };
      const delay = () => new Promise<void>(resolve => setTimeout(resolve, latency));
      let logTimer: ReturnType<typeof setTimeout> | undefined;
      let runTimer: ReturnType<typeof setTimeout> | undefined;
      const report = vi.fn();
      const log = new PersistenceLane<Message[]>(async value => {
        counts.afterLog++; await delay(); writes.afterLog.push(value);
      }, report);
      const runs = new PersistenceLane<ReturnType<RunLedger['snapshot']>>(async value => {
        counts.afterRuns++; await delay(); writes.afterRuns.push(value);
      }, report);
      // Original trailing debounce callbacks, with the same asynchronous storage as the new lanes.
      ledger.onDidChange(progressOnly => {
        if (runTimer) clearTimeout(runTimer);
        runTimer = setTimeout(async () => {
          counts.beforeRuns++; const value = structuredClone(ledger.snapshot());
          await delay(); writes.beforeRuns.push(value);
        }, 750);
        if (progressOnly) runs.ordinary(() => ledger.snapshot());
        else void runs.barrier(ledger.snapshot());
      });
      bus.on('message.sent', (message: Message) => {
        ledger.observeMessage(message);
        if (logTimer) clearTimeout(logTimer);
        logTimer = setTimeout(async () => {
          counts.beforeLog++; const value = structuredClone(bus.exportMessages());
          await delay(); writes.beforeLog.push(value);
        }, 1500);
        if (ordinaryLogMessage(message)) log.ordinary(() => bus.exportMessages());
        else void log.barrier(bus.exportMessages());
      });

      bus.send('pm', 'dev', 'task.assign', { instruction: 'Inspect the documents' }, 'normal', 'h');
      await vi.advanceTimersByTimeAsync(20);
      ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: 'h', requestedAgent: 'dev', agentId: 'dev',
        instruction: 'Inspect the documents', originCorrelationId: 'root' });
      bus.send('dev', 'pm', 'task.admitted', { metadata: { policyId: 'p', policyDecision: 'allowed' } }, 'normal', 'h');
      // Exact publishDelegatedProgress/heartbeat payload shapes; a burst of 40 tool actions,
      // with the supported 1s heartbeat interval rather than the production default five minutes.
      for (let i = 1; i <= 40; i++) {
        await vi.advanceTimersByTimeAsync(100);
        const activity = 'Reading document ' + i;
        const activityIdentity = 'read:document-' + i;
        bus.send('dev', 'pm', 'task.status', { instruction: activity, metadata: {
          activity, activityIdentity, turnEpoch: 1, phase: 'tool-running', progress: { source: 'tool', observed: true },
        } }, 'low', 'h');
        if (i % 10 === 0) {
          bus.send('dev', 'pm', 'task.status', { instruction: 'Still working: ' + activity, metadata: {
            activity, activityIdentity, turnEpoch: 1, progress: { source: 'heartbeat', observed: false, observedToolActions: i },
          } }, 'low', 'h');
          ledger.recordContentReceipt({ agentId: 'dev', correlationId: 'h', assetId: 'document-' + i, contentClass: 'pdf', action: 'read',
            extractionAttempted: true, extractionSucceeded: true, pages: { start: 1, end: 1, total: 10, extracted: 1 },
            truncated: false, ocrRequired: false });
        }
      }
      await vi.advanceTimersByTimeAsync(100);
      bus.send('dev', 'pm', 'task.complete', { instruction: 'Inspected documents', metadata: { turnEpoch: 1 } }, 'normal', 'h');
      ledger.recordDelegationEvidence({ handle: 'h', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: {
        outcome: 'tool-activity-recorded', completionState: 'complete', changedFiles: [], hadToolActions: true,
        verification: { ran: false, passed: false }, unrecordedWrites: false,
      } });
      await vi.advanceTimersByTimeAsync(100);
      bus.send('pm', 'user', 'task.complete', { instruction: 'Inspection complete', metadata: {
        delegationReceipt: { accepted: 1, refused: 0, pending: 0 },
      } }, 'normal', 'root');

      await vi.advanceTimersByTimeAsync(2500);
      await Promise.all([log.close(), runs.close()]);
      console.log('S3 R3 C3 latency ' + latency + ' ms', JSON.stringify(counts));
      expect(report).not.toHaveBeenCalled();
      expect(counts.beforeLog).toBe(1);
      expect(counts.beforeRuns).toBe(1);
      expect(counts.afterLog).toBeLessThan(48);
      expect(counts.afterRuns).toBeLessThanOrEqual(25);
      expect(writes.afterLog.at(-1)).toEqual(writes.beforeLog.at(-1));
      expect(writes.afterRuns.at(-1)).toEqual(writes.beforeRuns.at(-1));
    } finally { bus.dispose(); vi.useRealTimers(); }
  });
});
