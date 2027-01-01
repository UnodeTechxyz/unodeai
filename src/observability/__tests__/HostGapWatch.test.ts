import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { startHostGapWatch } from '../HostGapWatch';

function fixture() {
  let now = 0;
  let cpu = { user: 1000, system: 500 };
  let sample: (() => void) | undefined;
  const lines: string[] = [];
  const watch = startHostGapWatch(line => lines.push(line), {
    now: () => now,
    cpuUsage: () => cpu,
    schedule(callback, intervalMs) {
      expect(intervalMs).toBe(50);
      sample = callback;
      return () => { sample = undefined; };
    },
  });
  return {
    watch,
    lines,
    tick(elapsedMs: number, userMicros = 0, systemMicros = 0) {
      now += elapsedMs;
      cpu = { user: cpu.user + userMicros, system: cpu.system + systemMicros };
      sample?.();
    },
  };
}

describe('HostGapWatch', () => {
  it('samples a real host stall and stops sampling on disposal', async () => {
    const lines: string[] = [];
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    const stall = (began: number) => {
      const until = began + 1100;
      while (performance.now() < until) {
        Atomics.wait(waitCell, 0, 0, until - performance.now());
      }
    };
    const began = performance.now();
    const watch = startHostGapWatch(line => lines.push(line));
    try {
      stall(performance.now());
      watch.observeSynchronousStage('reconcile', began, performance.now());
      await vi.waitFor(() => expect(lines).toEqual([
        expect.stringMatching(/^\[host-gap\] elapsedMs=\d+\.\d{2} cpuMs=\d+\.\d{2} stage=reconcile$/),
      ]), { timeout: 5000 });
    } finally {
      watch.dispose();
    }
    stall(performance.now());
    await delay(60);
    expect(lines).toHaveLength(1);
  });

  it('logs consecutive busy and waiting gaps using CPU deltas', () => {
    const { lines, tick } = fixture();
    tick(1300, 1_220_000, 60_000);
    tick(1300, 1000, 2000);
    tick(50);
    expect(lines).toEqual([
      '[host-gap] elapsedMs=1300.00 cpuMs=1280.00',
      '[host-gap] elapsedMs=1300.00 cpuMs=3.00',
    ]);
  });

  it('logs only when the timer is strictly more than one second overdue', () => {
    const { lines, tick } = fixture();
    tick(1049);
    tick(1050);
    expect(lines).toEqual([]);
    tick(1051);
    expect(lines).toEqual(['[host-gap] elapsedMs=1051.00 cpuMs=0.00']);
  });

  it('labels only a stage active at the deadline and throughout the next second', () => {
    const { watch, lines, tick } = fixture();
    watch.observeSynchronousStage('reconciliation', 49, 1100);
    tick(1100);
    watch.observeSynchronousStage('started-too-late', 1151, 2250);
    tick(1150);
    watch.observeSynchronousStage('ended-too-soon', 2299, 3300);
    tick(1150);
    expect(lines).toEqual([
      '[host-gap] elapsedMs=1100.00 cpuMs=0.00 stage=reconciliation',
      '[host-gap] elapsedMs=1150.00 cpuMs=0.00',
      '[host-gap] elapsedMs=1150.00 cpuMs=0.00',
    ]);
  });

  it('cancels sampling on disposal', () => {
    const { watch, lines, tick } = fixture();
    watch.dispose();
    tick(1300);
    expect(lines).toEqual([]);
  });
});
