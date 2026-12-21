import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CUSTOM_GATEWAY_LOCK_FILE_NAME } from '../CustomGatewayProfile';
import { CustomGatewayProfileStore, type CommittedCustomGatewayKey, type CustomGatewaySecretStorage } from '../CustomGatewayProfileStore';
import { customGatewayKeyFollowUpInput, SUPERSEDED_COEFFICIENT_NOTICE, type CustomGatewayKeyFollowUpDeps } from '../CustomGatewayKeyFollowUp';
import { completeUserInitiatedProviderKey } from '../../secrets/UserInitiatedProviderKeyStore';

/** The host's path: the shared completion boundary with this module's input. */
const completeCustomGatewayKeyFollowUp = (identity: CommittedCustomGatewayKey, deps: CustomGatewayKeyFollowUpDeps) =>
  completeUserInitiatedProviderKey(customGatewayKeyFollowUpInput(identity, deps));

/*
 * v0.9.114: two windows replacing the same gateway's key each ask for its price coefficient. The answer is written
 * only while its own key is still the connection's current key, under the registry lease every key commit takes, so
 * an answer typed for a replaced key never overwrites the answer for the current one.
 */

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

class MemorySecrets implements CustomGatewaySecretStorage {
  readonly values = new Map<string, string>();
  onDelete?: () => void;
  async store(ref: string, value: string) { this.values.set(ref, value); }
  async delete(ref: string) { this.onDelete?.(); this.values.delete(ref); }
  async has(ref: string) { return this.values.has(ref); }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Two windows: two store instances on one storage directory, one clock. */
async function windows() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-coefficient-'));
  directories.push(directory);
  const secrets = new MemorySecrets();
  let offset = 0;
  const clock = () => Date.now() + offset;
  const committed: CommittedCustomGatewayKey[] = [];
  const hooks: Array<(identity: CommittedCustomGatewayKey) => Promise<void>> = [];
  const make = (index: number) => new CustomGatewayProfileStore({
    storageDir: directory, secrets, clock, acquireTimeoutMs: 2_000, retryDelayMs: 5,
    onUserInitiatedProviderKeyCommitted: async (identity) => { committed.push(identity); await hooks[index]?.(identity); },
  });
  const a = make(0);
  const b = make(1);
  const seeded = await a.add({ expectedRegistryRevision: 0, displayName: 'Lab', endpointBase: 'https://lab.example.test/v1', apiKey: 'first' });
  committed.length = 0;
  const profile = () => a.load().then((snapshot) => snapshot.profiles.find((p) => p.connectionId === seeded.profiles[0].connectionId));
  const replace = async (store: CustomGatewayProfileStore, apiKey: string) => {
    const snapshot = await store.load();
    const current = snapshot.profiles[0];
    return store.replaceApiKey({ expectedRegistryRevision: snapshot.registryRevision, expectedProfileRevision: current.revision,
      connectionId: current.connectionId, apiKey });
  };
  const lockHeld = async () => fs.stat(path.join(directory, CUSTOM_GATEWAY_LOCK_FILE_NAME)).then(() => true, () => false);
  return { a, b, secrets, hooks, committed, profile, replace, lockHeld, connectionId: seeded.profiles[0].connectionId,
    advance: (ms: number) => { offset += ms; } };
}

describe('withCurrentKeyGeneration', () => {
  it('runs the work under the lease while the key is current', async () => {
    const w = await windows();
    const current = (await w.profile())!;
    const work = vi.fn(async () => { expect(await w.lockHeld()).toBe(true); });
    await expect(w.a.withCurrentKeyGeneration({ connectionId: current.connectionId, secretName: current.secretRef! }, work)).resolves.toBe('applied');
    expect(work).toHaveBeenCalledOnce();
    expect(await w.lockHeld()).toBe(false);
  });

  it.each(['replaced', 'cleared', 'archived'] as const)('does not run the work once the key was %s in another window', async (change) => {
    const w = await windows();
    const old = (await w.profile())!;
    if (change === 'replaced') await w.replace(w.b, 'second');
    if (change === 'cleared') {
      const snapshot = await w.b.load();
      await w.b.clearApiKey({ expectedRegistryRevision: snapshot.registryRevision, expectedProfileRevision: old.revision, connectionId: old.connectionId });
    }
    if (change === 'archived') {
      const snapshot = await w.b.load();
      await w.b.archive({ expectedRegistryRevision: snapshot.registryRevision, expectedProfileRevision: old.revision, connectionId: old.connectionId, assertNoKnownReferences: () => {} } as never);
    }
    const work = vi.fn(async () => {});
    await expect(w.a.withCurrentKeyGeneration({ connectionId: old.connectionId, secretName: old.secretRef! }, work)).resolves.toBe('superseded');
    expect(work).not.toHaveBeenCalled();
  });

  it('still applies after an edit that keeps the same key (name or endpoint)', async () => {
    const w = await windows();
    const old = (await w.profile())!;
    const snapshot = await w.b.load();
    await w.b.update({ expectedRegistryRevision: snapshot.registryRevision, expectedProfileRevision: old.revision,
      connectionId: old.connectionId, displayName: 'Lab renamed', endpointBase: 'https://lab2.example.test/v1' } as never);
    expect((await w.profile())!.secretRef).toBe(old.secretRef);
    await expect(w.a.withCurrentKeyGeneration({ connectionId: old.connectionId, secretName: old.secretRef! }, async () => {})).resolves.toBe('applied');
  });

  it('a key commit in another window waits until the work under the lease has finished', async () => {
    const w = await windows();
    const old = (await w.profile())!;
    const inside = deferred();
    const finish = deferred();
    const events: string[] = [];
    const applying = w.a.withCurrentKeyGeneration({ connectionId: old.connectionId, secretName: old.secretRef! }, async () => {
      events.push('work started');
      inside.resolve();
      await finish.promise;
      events.push('work finished');
    });
    await inside.promise;
    const replacing = w.replace(w.b, 'second').then(() => { events.push('replaced'); });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual(['work started']);
    finish.resolve();
    await Promise.all([applying, replacing]);
    expect(events).toEqual(['work started', 'work finished', 'replaced']);
  });

  it('throws when the lease expired while the work ran', async () => {
    const w = await windows();
    const old = (await w.profile())!;
    await expect(w.a.withCurrentKeyGeneration({ connectionId: old.connectionId, secretName: old.secretRef! }, async () => { w.advance(31_000); }))
      .rejects.toThrow(/lease expired|ownership/);
  });

  it('does not run the work when the lease expired before it (during the registry sweep)', async () => {
    const w = await windows();
    await w.replace(w.a, 'second');
    const current = (await w.profile())!;
    // The replaced key's ref is swept on every load; let that sweep outlast the lease.
    w.secrets.onDelete = () => { w.advance(31_000); };
    const work = vi.fn(async () => {});
    await expect(w.a.withCurrentKeyGeneration({ connectionId: current.connectionId, secretName: current.secretRef! }, work)).rejects.toThrow();
    expect(work).not.toHaveBeenCalled();
  });
});

describe('two windows replacing the same key', () => {
  async function race(order: 'A then B' | 'B then A') {
    const w = await windows();
    const settings = new Map<string, number>();
    const notices: string[] = [];
    const refreshed: string[] = [];
    const failures: string[] = [];
    const answers = [deferred<number>(), deferred<number>()];
    const asked = [deferred(), deferred()];
    const followUp = (index: number) => async (identity: CommittedCustomGatewayKey) => {
      const deps: CustomGatewayKeyFollowUpDeps = {
        store: index === 0 ? w.a : w.b,
        ask: async (connectionId) => {
          expect(await w.lockHeld()).toBe(false);
          asked[index].resolve();
          return { ownerId: connectionId, multiplier: await answers[index].promise };
        },
        write: async (ownerId, multiplier) => { settings.set(ownerId, multiplier); return false; },
        onPriceReset: () => {},
        onCredentialChanged: async (secretName) => { refreshed.push(secretName); },
        notice: (message) => { notices.push(message); },
        reportFailure: (step) => { failures.push(step); },
      };
      await completeCustomGatewayKeyFollowUp(identity, deps);
    };
    w.hooks[0] = followUp(0);
    w.hooks[1] = followUp(1);
    // A commits key a and asks; B commits key b and asks; nobody has answered yet.
    const replacingA = w.replace(w.a, 'key-a');
    await asked[0].promise;
    const replacingB = w.replace(w.b, 'key-b');
    await asked[1].promise;
    const [keyA, keyB] = w.committed.map((identity) => identity.secretName);
    expect((await w.profile())!.secretRef).toBe(keyB);
    if (order === 'A then B') {
      answers[0].resolve(0.5); await replacingA;
      answers[1].resolve(0.25); await replacingB;
    } else {
      answers[1].resolve(0.25); await replacingB;
      answers[0].resolve(0.5); await replacingA;
    }
    return { settings, notices, refreshed, failures, keyA, keyB, connectionId: w.connectionId };
  }

  it.each(['A then B', 'B then A'] as const)('answers %s: the current key\'s answer is the one in effect', async (order) => {
    const r = await race(order);
    expect(r.settings.get(r.connectionId)).toBe(0.25);
    // The window whose key was replaced says so once, and does not refresh for its replaced key.
    expect(r.notices).toEqual([SUPERSEDED_COEFFICIENT_NOTICE]);
    expect(r.refreshed).toEqual([r.keyB]);
    expect(r.failures).toEqual([]);
  });

  it('an answer given while its key was current stays until the newer key is answered', async () => {
    const w = await windows();
    const settings = new Map<string, number>();
    const notices: string[] = [];
    const deps = (store: CustomGatewayProfileStore, answer: number): CustomGatewayKeyFollowUpDeps => ({
      store, ask: async (connectionId) => ({ ownerId: connectionId, multiplier: answer }),
      write: async (ownerId, multiplier) => { settings.set(ownerId, multiplier); return false; },
      onPriceReset: () => {},
      onCredentialChanged: async () => {}, notice: (message) => { notices.push(message); }, reportFailure: () => {},
    });
    w.hooks[0] = (identity) => completeCustomGatewayKeyFollowUp(identity, deps(w.a, 0.5));
    await w.replace(w.a, 'key-a');
    expect(settings.get(w.connectionId)).toBe(0.5);
    w.hooks[1] = (identity) => completeCustomGatewayKeyFollowUp(identity, deps(w.b, 0));
    await w.replace(w.b, 'key-b');
    expect(settings.get(w.connectionId)).toBe(0);
    expect(notices).toEqual([]);
  });
});

describe('customGatewayKeyFollowUpInput through the shared completion boundary', () => {
  const identity = { connectionId: 'custom:lab', secretName: 'custom-gateway:lab:1' } as CommittedCustomGatewayKey;
  function deps(outcome: 'applied' | 'superseded' | Error, answer: { ownerId: string; multiplier: number } | null = { ownerId: 'custom:lab', multiplier: 0.33 }) {
    const events: string[] = [];
    const d: CustomGatewayKeyFollowUpDeps = {
      store: { withCurrentKeyGeneration: async (_identity, work) => {
        events.push('lease');
        if (outcome instanceof Error) throw outcome;
        if (outcome === 'applied') await work();
        return outcome;
      } },
      ask: async () => { events.push('ask'); return answer ?? undefined; },
      write: async (ownerId, multiplier) => { events.push(`write ${ownerId} ${multiplier}`); return false; },
      onPriceReset: () => {},
      onCredentialChanged: async (secretName) => { events.push(`refresh ${secretName}`); },
      notice: (message) => { events.push(`notice ${message}`); },
      reportFailure: (step) => { events.push(`failure ${step}`); },
    };
    return { d, events };
  }

  it('asks outside the lease, writes under it, then refreshes', async () => {
    const { d, events } = deps('applied');
    await completeCustomGatewayKeyFollowUp(identity, d);
    expect(events).toEqual(['ask', 'lease', 'write custom:lab 0.33', 'refresh custom-gateway:lab:1']);
  });

  it('a superseded answer is not written, is announced once, and the replaced key is not refreshed', async () => {
    const { d, events } = deps('superseded');
    await completeCustomGatewayKeyFollowUp(identity, d);
    expect(events).toEqual(['ask', 'lease', `notice ${SUPERSEDED_COEFFICIENT_NOTICE}`]);
  });

  it('a lock timeout or lost lease reports the follow-up incomplete and still refreshes', async () => {
    const { d, events } = deps(new Error('lock lost'));
    await completeCustomGatewayKeyFollowUp(identity, d);
    expect(events).toEqual(['ask', 'lease', 'failure price coefficient', 'refresh custom-gateway:lab:1']);
  });

  it('no owner to ask about: no lease, no write', async () => {
    const { d, events } = deps('applied', null);
    await completeCustomGatewayKeyFollowUp(identity, d);
    expect(events).toEqual(['ask', 'refresh custom-gateway:lab:1']);
  });
});
