import { afterEach, expect, it, vi } from 'vitest';
import { EditHistorySave } from '../EditHistorySave';

afterEach(() => vi.useRealTimers());

it('still debounces edits without a turn and skips an already saved snapshot', async () => {
  vi.useFakeTimers();
  const write = vi.fn(async () => undefined);
  const save = new EditHistorySave(write, vi.fn());
  save.changed();
  await vi.advanceTimersByTimeAsync(1000);
  save.changed();
  await vi.advanceTimersByTimeAsync(1499);
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(write).toHaveBeenCalledOnce();
  await save.flush();
  expect(write).toHaveBeenCalledOnce();
});

it('reports a failed turn save and retries the dirty history at the next flush', async () => {
  vi.useFakeTimers();
  const failure = new Error('fixture save rejected');
  const write = vi.fn(async () => undefined).mockRejectedValueOnce(failure);
  const report = vi.fn();
  const save = new EditHistorySave(write, report);
  save.changed('turn');
  save.turnEnded('turn');
  await vi.advanceTimersByTimeAsync(0);
  expect(report).toHaveBeenCalledExactlyOnceWith(failure);
  await save.flush();
  expect(write).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1500);
  expect(write).toHaveBeenCalledTimes(2);
});

it('keeps pending edits after a failed reset and discards them after a successful reset', async () => {
  vi.useFakeTimers();
  const write = vi.fn(async () => undefined);
  const save = new EditHistorySave(write, vi.fn());
  const failure = new Error('fixture reset rejected');
  save.changed();
  await expect(save.reset(async () => { throw failure; })).rejects.toBe(failure);
  await vi.advanceTimersByTimeAsync(1500);
  expect(write).toHaveBeenCalledOnce();

  save.changed();
  await save.reset(async () => undefined);
  await vi.advanceTimersByTimeAsync(1500);
  expect(write).toHaveBeenCalledOnce();
  save.changed('new-turn');
  save.turnEnded('new-turn');
  await vi.advanceTimersByTimeAsync(0);
  expect(write).toHaveBeenCalledTimes(2);
});
