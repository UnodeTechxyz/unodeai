import { afterEach, describe, expect, it, vi } from 'vitest';
import { PersistenceLane, ordinaryLogMessage } from '../PersistenceLane';
import type { Message } from '../../types';

const setup = () => {
  vi.useFakeTimers();
  const writes: number[][] = [];
  const lane = new PersistenceLane<number[]>(value => { writes.push(value); }, vi.fn());
  return { writes, lane };
};
afterEach(() => vi.useRealTimers());

describe('bounded persistence', () => {
  it('flushes from first dirty time under continuous updates with fewer writes', async () => {
    const { writes, lane } = setup();
    for (let revision = 1; revision <= 25; revision++) {
      lane.ordinary(() => [revision]);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(writes).toEqual([[25]]);
    lane.ordinary(() => [26]);
    await vi.advanceTimersByTimeAsync(249);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual([[25], [26]]);
  });

  it('forces the 32nd update without waiting for time', () => {
    const { writes, lane } = setup();
    for (let revision = 1; revision <= 31; revision++) lane.ordinary(() => [revision]);
    expect(writes).toEqual([]);
    lane.ordinary(() => [32]);
    expect(writes).toEqual([[32]]);
  });

  it('uses the newest capture and an immutable ordered barrier even while storage stalls', async () => {
    vi.useFakeTimers();
    const writes: number[][] = [];
    const degraded = vi.fn();
    let release!: () => void;
    const stall = new Promise<void>(resolve => { release = resolve; });
    const lane = new PersistenceLane<number[]>(value => { writes.push(value); return writes.length === 1 ? stall : undefined; }, degraded);
    let latest = [1];
    lane.ordinary(() => latest);
    latest = [2];
    await vi.advanceTimersByTimeAsync(250);
    expect(writes).toEqual([[2]]);
    lane.ordinary(() => [3]);
    const safety = [4];
    const saved = lane.barrier(safety);
    safety[0] = 99;
    expect(degraded).not.toHaveBeenCalled();
    release();
    await saved;
    expect(writes).toEqual([[2], [4]]);
  });

  it('coalesces ordinary updates during healthy slow storage without busy warnings', async () => {
    vi.useFakeTimers();
    const writes: number[][] = [];
    const report = vi.fn();
    const lane = new PersistenceLane<number[]>(value => {
      writes.push(value);
      return new Promise<void>(resolve => setTimeout(resolve, 500));
    }, report);
    const first = lane.barrier([0]);
    for (let i = 1; i <= 40; i++) {
      lane.ordinary(() => [i]);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(writes).toEqual([[0]]);
    expect(report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await first;
    expect(writes).toEqual([[0], [40]]);
    await vi.advanceTimersByTimeAsync(500);
    await lane.flush();
    expect(writes).toHaveLength(2);
    expect(report).not.toHaveBeenCalled();
  });

  it('supersedes ten queued barriers and acknowledges them only with the latest write', async () => {
    const writes: number[][] = [];
    const releases: Array<() => void> = [];
    const lane = new PersistenceLane<number[]>(value => {
      writes.push(value);
      return new Promise<void>(resolve => releases.push(resolve));
    }, vi.fn());
    const first = lane.barrier([0]);
    const settled = vi.fn();
    const queued = Array.from({ length: 10 }, (_, i) => lane.barrier([i + 1]).then(settled));
    expect(writes).toEqual([[0]]);
    releases[0]();
    await first;
    expect(writes).toEqual([[0], [10]]);
    expect(settled).not.toHaveBeenCalled();
    releases[1]();
    await Promise.all(queued);
    expect(settled).toHaveBeenCalledTimes(10);
    expect(writes).toHaveLength(2);
  });

  it('rejects all superseded barrier promises when their containing write fails', async () => {
    let release!: () => void;
    const firstWrite = new Promise<void>(resolve => { release = resolve; });
    const error = new Error('queued write failed');
    const report = vi.fn();
    const lane = new PersistenceLane<number>(value => {
      if (value === 0) return firstWrite;
      if (value === 2) throw error;
    }, report);
    const first = lane.barrier(0);
    const queued = Promise.allSettled([lane.barrier(1), lane.barrier(2)]);
    release();
    await first;
    expect(await queued).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }]);
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
    await lane.barrier(3);
  });

  it('coalesces delegated progress but persists taskWaiting and mixed shapes immediately', async () => {
    const { writes, lane } = setup();
    const tool = { type: 'task.status', priority: 'low', correlationId: 'h', payload: {
      instruction: 'Reading file', metadata: { activity: 'Reading file', activityIdentity: 'read:file',
        turnEpoch: 1, phase: 'tool-running', progress: { source: 'tool', observed: true } },
    } } as Message;
    const heartbeat = { ...tool, payload: { instruction: 'Still working: Reading file', metadata: {
      activity: 'Reading file', activityIdentity: 'read:file', turnEpoch: 1,
      progress: { source: 'heartbeat', observed: false, observedToolActions: 1 },
    } } };
    const waiting = { ...tool, priority: 'normal', payload: { instruction: 'Waiting',
      metadata: { taskWaiting: { attemptId: 'a', exchangeIds: ['e'] }, turnEpoch: 1 } } } as Message;
    const mixed = { ...tool, payload: { ...tool.payload, metadata: { ...tool.payload.metadata, taskWaiting: {} } } };
    const unknown = { ...tool, payload: { ...tool.payload, metadata: { ...tool.payload.metadata, progress: { source: 'tool', observed: true, receipt: 'x' } } } };
    const record = (message: Message, revision: number) => {
      if (ordinaryLogMessage(message)) lane.ordinary(() => [revision]);
      else void lane.barrier([revision]);
    };
    record(tool, 1);
    record(heartbeat, 2);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(250);
    expect(writes).toEqual([[2]]);
    record(waiting, 3);
    expect(writes).toEqual([[2], [3]]);
    expect(ordinaryLogMessage(mixed)).toBe(false);
    expect(ordinaryLogMessage(unknown)).toBe(false);
  });

  it('barriers supersede ordinary revisions immediately and never resurrect a clear', async () => {
    const { writes, lane } = setup();
    lane.ordinary(() => [1]);
    const first = lane.barrier([1, 2]);
    expect(writes).toEqual([[1, 2]]);
    await first;
    lane.ordinary(() => [1, 2, 3]);
    await lane.barrier([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes).toEqual([[1, 2], []]);
  });

  it('closes by enqueuing the latest revision before waiting and takes teardown updates immediately', async () => {
    const { writes, lane } = setup();
    lane.ordinary(() => [1]);
    lane.ordinary(() => [2]);
    const closed = lane.close();
    expect(writes).toEqual([[2]]);
    lane.ordinary(() => [3]);
    await closed;
    await lane.close();
    expect(writes).toEqual([[2], [3]]);
  });

  it('reports a failed barrier and lets the next ordered capture proceed', async () => {
    const stored: number[][] = [];
    const report = vi.fn(() => { throw new Error('reporter unavailable'); });
    const lane = new PersistenceLane<number[]>(value => {
      if (value[0] === 1) throw new Error('storage unavailable');
      stored.push(value);
    }, report);
    const failed = lane.barrier([1]);
    const next = lane.barrier([2]);
    await expect(failed).rejects.toThrow('storage unavailable');
    await next;
    expect(report).toHaveBeenCalled();
    expect(stored).toEqual([[2]]);
  });

  it('admits only ordinary logs, not task, request or receipt facts', () => {
    const ordinary = { type: 'broadcast.info', payload: { instruction: 'status' } } as Message;
    expect(ordinaryLogMessage(ordinary)).toBe(true);
    expect(ordinaryLogMessage({ ...ordinary, correlationId: 'task' })).toBe(false);
    expect(ordinaryLogMessage({ ...ordinary, payload: { metadata: { receipt: 'safety' } } })).toBe(false);
    expect(ordinaryLogMessage({ ...ordinary, type: 'task.complete' } as Message)).toBe(false);
  });
});
