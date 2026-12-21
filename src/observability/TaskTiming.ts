import { channel } from 'node:diagnostics_channel';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const TASK_TIMING_CHANNEL = 'unode.task-timing';

export type TaskTimingEvent = 'gate-arrival' | 'gate-ack' | 'gate-heartbeat' | 'gate-settled'
  | 'access-validation-start' | 'access-validation-end' | 'picker-open' | 'picker-close'
  | 'persistence-enqueue' | 'persistence-start' | 'persistence-end' | 'attempt-settled';

const timing = channel(TASK_TIMING_CHANNEL);

/** A subscriber can correlate events against the same process monotonic clock. No request IDs or content leave the host. */
export function taskTiming(initial: TaskTimingEvent): ((event: TaskTimingEvent) => void) | undefined {
  if (!timing.hasSubscribers) return undefined;
  const correlation = randomUUID();
  const write = (event: TaskTimingEvent) => timing.publish({ event, correlation, elapsedMs: performance.now() });
  write(initial);
  return write;
}
