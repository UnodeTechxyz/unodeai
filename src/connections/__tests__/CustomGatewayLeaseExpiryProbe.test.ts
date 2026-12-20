import { watch } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CUSTOM_GATEWAY_LOCK_FILE_NAME,
  CUSTOM_GATEWAY_REGISTRY_FILE_NAME,
  parseCustomGatewayLock,
  parseCustomGatewayRegistry,
} from '../CustomGatewayProfile';
import {
  CustomGatewayProfileStore,
  CustomGatewaySecretStorage,
} from '../CustomGatewayProfileStore';
import { loadCustomGatewayRegistryFailClosed } from '../CustomGatewayRegistryLoadContainment';
import { CustomGatewayRegistryWatchSupervisor } from '../CustomGatewayRegistryWatchSupervisor';
import { completeUserInitiatedProviderKey } from '../../secrets/UserInitiatedProviderKeyStore';

// Same local temp-directory and MemorySecrets pattern as CustomGatewayProfileStore.test.ts.
// Its helpers are file-private, so importing that test would also register its suite.
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

class MemorySecrets implements CustomGatewaySecretStorage {
  readonly values = new Map<string, string>();
  readonly deleted: string[] = [];
  async store(ref: string, value: string) { this.values.set(ref, value); }
  async delete(ref: string) { this.deleted.push(ref); this.values.delete(ref); }
  async has(ref: string) { return this.values.has(ref); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const addInput = {
  expectedRegistryRevision: 0,
  displayName: 'Lease probe gateway',
  endpointBase: 'https://gateway.example.test/v1',
  apiKey: 'fixture-new-key',
};

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-lease-probe-'));
  directories.push(directory);
  const secrets = new MemorySecrets();
  let offset = 0;
  const clock = () => Date.now() + offset;
  const options = {
    storageDir: directory,
    secrets,
    clock,
    // The fixture advances lease expiry itself. Give real filesystem I/O time to complete on loaded runners.
    acquireTimeoutMs: 5_000,
    retryDelayMs: 5,
  };
  const lock = async () => parseCustomGatewayLock(await fs.readFile(path.join(directory, CUSTOM_GATEWAY_LOCK_FILE_NAME), 'utf8'));
  const registry = async () => parseCustomGatewayRegistry(await fs.readFile(path.join(directory, CUSTOM_GATEWAY_REGISTRY_FILE_NAME), 'utf8'));
  let deadline = 0;
  const directStore = secrets.store.bind(secrets);
  const stored: string[] = [];
  secrets.store = async (ref, value) => {
    const lease = await lock();
    expect(lease.leaseExpiresAt - lease.acquiredAt).toBe(30_000);
    deadline = lease.leaseExpiresAt;
    stored.push(ref);
    await directStore(ref, value);
  };
  const expire = () => { offset += deadline - clock() + 10; };
  const entered = deferred<{ connectionId: string; secretName: string }>();
  const resume = deferred<void>();
  const refreshResume = deferred<void>();
  const coefficients = new Map<string, number>();
  const events: string[] = [];
  const warnings: unknown[] = [];
  const store = new CustomGatewayProfileStore({
    ...options,
    onDegradedRead: (error) => { warnings.push(error); events.push('degraded read'); },
    onUserInitiatedProviderKeyCommitted: (input) => completeUserInitiatedProviderKey({
      ...input,
      // Real shared store/prompt/follow-up sequencing; substitute only UI/config/network ports.
      promptForPriceMultiplier: async (id) => {
        entered.resolve(input);
        await resume.promise;
        coefficients.set(id, 0.33);
        events.push('coefficient saved:' + id);
      },
      onCredentialChanged: async (ref, id) => { events.push('credential change:' + ref + ':' + id); await refreshResume.promise; },
    }),
  });
  return { directory, secrets, options, clock, lock, registry, expire, entered, resume, coefficients, events, warnings, store, stored, refreshResume };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

// Exercise actual filesystem notifications and the production supervisor, on the SAME store.
// The inaccessible extension-host wrapper is reproduced as its 50ms debounce and contained load.
function watchReload(f: Fixture) {
  const first = deferred<Awaited<ReturnType<typeof loadCustomGatewayRegistryFailClosed>>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending: Promise<unknown>[] = [];
  const supervisor = new CustomGatewayRegistryWatchSupervisor({
    directory: f.directory,
    registryFileName: CUSTOM_GATEWAY_REGISTRY_FILE_NAME,
    watchDirectory: (directory, onChange) => watch(directory, { persistent: false }, onChange),
    onRegistryChange: () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        pending.push(loadCustomGatewayRegistryFailClosed(f.store).then((loaded) => {
          if (loaded.snapshot) supervisor.markCurrent();
          first.resolve(loaded);
        }));
      }, 50);
    },
    onWatcherError: (error) => { throw error; },
    onWatcherRecovered: () => { throw new Error('Unexpected watcher recovery in normal-flow probe'); },
  });
  supervisor.start();
  return {
    first: first.promise,
    close: async () => {
      supervisor.dispose();
      if (timer) clearTimeout(timer);
      await Promise.all(pending);
    },
  };
}

type SaveOperation = ReturnType<CustomGatewayProfileStore['add']>;

async function assertCommitted(f: Fixture, saving: SaveOperation, revision: number) {
  const identity = await Promise.race([
    f.entered.promise,
    saving.then(() => { throw new Error('Save finished before the coefficient prompt was reached'); }),
  ]);
  await expect(f.lock()).rejects.toMatchObject({ code: 'ENOENT' });
  const registry = await f.registry();
  expect(registry.operation).toBeUndefined();
  expect(registry.registryRevision).toBe(revision);
  expect(registry.profiles).toContainEqual(expect.objectContaining({
    connectionId: identity.connectionId, secretRef: identity.secretName,
  }));
  expect(f.secrets.values.get(identity.secretName)).toBe(addInput.apiKey);
  expect(f.events).toEqual([]);
  return identity;
}

async function finish(f: Fixture, saving: SaveOperation, revision: number, identity: Awaited<Fixture['entered']['promise']>) {
  f.resume.resolve();
  f.refreshResume.resolve();
  const saved = await saving;
  expect(saved.registryRevision).toBe(revision);
  expect(saved.pendingOperation).toBeUndefined();
  expect(saved.profiles).toContainEqual(expect.objectContaining({ connectionId: identity.connectionId, secretRef: identity.secretName }));
  expect(f.secrets.values.get(identity.secretName)).toBe(addInput.apiKey);
  expect(f.secrets.deleted).not.toContain(identity.secretName);
  expect(f.stored.filter(ref => ref === identity.secretName)).toHaveLength(1);
  expect(f.coefficients.get(identity.connectionId)).toBe(0.33);
  expect(f.events).toEqual(['coefficient saved:' + identity.connectionId, 'credential change:' + identity.secretName + ':' + identity.connectionId]);
  expect(f.warnings).toEqual([]);
}

describe('custom gateway lease release regressions', () => {
  for (const variant of ['A', 'B', 'C']) {
    it(variant + ': Add is committed while the coefficient is pending', async () => {
      const f = await fixture();
      const watcher = variant !== 'B' ? watchReload(f) : undefined;
      const saving = f.store.add(addInput);
      try {
        const identity = await assertCommitted(f, saving, 1);
        if (watcher) {
          const loaded = await watcher.first;
          expect(loaded.error).toBeUndefined();
          expect(loaded.snapshot).toMatchObject({ registryRevision: 1, profiles: [{ secretRef: identity.secretName }] });
          expect(loaded.snapshot?.pendingOperation).toBeUndefined();
          await watcher.close();
        }
        if (variant !== 'A') f.expire();
        if (variant === 'B') {
          const contender = new CustomGatewayProfileStore(f.options);
          expect(await contender.load()).toMatchObject({ registryRevision: 1, profiles: [{ secretRef: identity.secretName }] });
          await expect(contender.add({ ...addInput, displayName: 'Other' })).rejects.toThrow(/revision/i);
          await contender.add({ ...addInput, expectedRegistryRevision: 1, displayName: 'Other' });
        }
        await finish(f, saving, 1, identity);
      } finally {
        f.resume.resolve(); f.refreshResume.resolve();
        await saving.catch(() => undefined);
        await watcher?.close();
      }
    });
  }

  it('D: same-store late load sees committed replacement and old key removed', async () => {
    const f = await fixture();
    const seed = await new CustomGatewayProfileStore(f.options).add({ ...addInput, apiKey: 'fixture-old-key' });
    const original = seed.profiles[0];
    const saving = f.store.replaceApiKey({
      expectedRegistryRevision: 1, expectedProfileRevision: 1, connectionId: original.connectionId, apiKey: addInput.apiKey,
    });
    try {
      const identity = await assertCommitted(f, saving, 2);
      expect(identity.connectionId).toBe(original.connectionId);
      expect(identity.secretName).not.toBe(original.secretRef);
      expect(await f.secrets.has(original.secretRef!)).toBe(false);
      f.expire();
      expect(await f.store.load()).toMatchObject({ registryRevision: 2, profiles: [{ connectionId: original.connectionId, revision: 2, secretRef: identity.secretName }] });
      await finish(f, saving, 2, identity);
    } finally {
      f.resume.resolve(); f.refreshResume.resolve();
      await saving.catch(() => undefined);
    }
  });

  it('a deferred credential refresh also leaves the registry free after lease expiry', async () => {
    const f = await fixture();
    const saving = f.store.add(addInput);
    try {
      const identity = await assertCommitted(f, saving, 1);
      f.resume.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(f.events).toHaveLength(2);
      f.expire();
      expect(await f.store.load()).toMatchObject({ registryRevision: 1, profiles: [{ secretRef: identity.secretName }] });
      await finish(f, saving, 1, identity);
    } finally {
      f.resume.resolve(); f.refreshResume.resolve();
      await saving.catch(() => undefined);
    }
  });

  it('a later writer may replace the same committed gateway while the first coefficient is pending', async () => {
    const f = await fixture();
    const saving = f.store.add(addInput);
    try {
      const identity = await assertCommitted(f, saving, 1);
      const contender = new CustomGatewayProfileStore(f.options);
      const later = await contender.replaceApiKey({
        expectedRegistryRevision: 1,
        expectedProfileRevision: 1,
        connectionId: identity.connectionId as `custom:${string}`,
        apiKey: 'fixture-later-key',
      });
      const laterRef = later.profiles[0].secretRef!;
      expect(laterRef).not.toBe(identity.secretName);
      f.resume.resolve();
      f.refreshResume.resolve();
      expect(await saving).toMatchObject({ registryRevision: 1, profiles: [{ secretRef: identity.secretName }] });
      expect(await f.store.load()).toEqual(later);
      expect(f.secrets.deleted).toContain(identity.secretName);
      expect(f.secrets.deleted).not.toContain(laterRef);
      expect(f.secrets.values.get(laterRef)).toBe('fixture-later-key');
      expect(f.secrets.values.size).toBe(1);
    } finally {
      f.resume.resolve(); f.refreshResume.resolve();
      await saving.catch(() => undefined);
    }
  });
});
