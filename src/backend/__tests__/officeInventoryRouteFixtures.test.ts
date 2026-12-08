import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import { officeRouteAttachmentQualifier, officeRouteEditor, officeRouteReader } from './officeInventoryRouteFixtures';
import { removeTemporaryFolders } from './pathSafetyFixtures';

vi.mock('esbuild', async importOriginal => {
  const esbuild = await importOriginal<typeof import('esbuild')>();
  return { ...esbuild, build: vi.fn(esbuild.build) };
});

afterEach(removeTemporaryFolders);

it('shares concurrent worker builds and keeps fault-injected variants separate', async () => {
  const builds = vi.mocked(build);
  builds.mockClear();
  const editors = await Promise.all([officeRouteEditor(), officeRouteEditor()]);
  expect(editors[0]).not.toBe(editors[1]);
  expect(builds).toHaveBeenCalledTimes(1);

  await removeTemporaryFolders();
  await officeRouteEditor();
  expect(builds).toHaveBeenCalledTimes(1);

  for (let attempt = 0; attempt < 2; attempt++) {
    await officeRouteEditor();
    await officeRouteEditor({ corruptPictureXml: true });
    await officeRouteAttachmentQualifier();
    await officeRouteAttachmentQualifier({ corruptSha: true });
  }
  expect(builds).toHaveBeenCalledTimes(4);
});

it('retries a failed worker build', async () => {
  const builds = vi.mocked(build);
  builds.mockClear().mockRejectedValueOnce(new Error('fixture build failed'));

  await expect(officeRouteReader()).rejects.toThrow('fixture build failed');
  await expect(officeRouteReader()).resolves.toBeDefined();
  expect(builds).toHaveBeenCalledTimes(2);
});
