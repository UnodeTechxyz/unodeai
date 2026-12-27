import { expect, it, vi } from 'vitest';
import { CliInventoryRefresh, shouldRefreshCodexInventory } from '../CliInventoryRefresh';

it('coalesces automatic discovery, permits explicit retry and observes a new version', async () => {
  const refresh = new CliInventoryRefresh();
  const fetch = vi.fn(async () => false);
  const first = refresh.run('a:2.1.358', false, fetch);
  expect(refresh.run('a:2.1.358', true, fetch)).toBe(first);
  await first;
  await refresh.run('a:2.1.358', false, fetch);
  expect(fetch).toHaveBeenCalledTimes(1);
  await refresh.run('a:2.1.358', true, fetch);
  await refresh.run('a:2.1.359', false, fetch);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('does not refresh Codex without a version change, existing consent and a missing current list', () => {
  expect(shouldRefreshCodexInventory('1.0.0', '1.1.0', false, true)).toBe(true);
  expect(shouldRefreshCodexInventory('1.0.0', '1.1.0', false, false)).toBe(false);
  expect(shouldRefreshCodexInventory('1.0.0', '1.1.0', true, true)).toBe(false);
  expect(shouldRefreshCodexInventory('1.1.0', '1.1.0', false, true)).toBe(false);
  expect(shouldRefreshCodexInventory(undefined, '1.1.0', false, true)).toBe(false);
});

it('coalesces reviewer discovery and reloads after failure or eviction', async () => {
  const refresh = new CliInventoryRefresh();
  const fetch = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  await refresh.run('program', false, fetch);
  const retry = refresh.run('program', false, fetch, true);
  expect(refresh.run('program', false, fetch, true)).toBe(retry);
  await expect(retry).resolves.toBe(true);
  await refresh.run('program', false, fetch, true);
  expect(fetch).toHaveBeenCalledTimes(3);
});
