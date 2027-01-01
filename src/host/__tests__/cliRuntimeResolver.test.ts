import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ClosureHasher, computeCliClosure } from '../../backend/cliClosure';
import { CLI_COMPATIBILITY_POLICY, CLI_REQUIRED_CANARIES, loadCliCompatibilityPolicy, type CliCompatibilityPolicy, type PolicyEntry } from '../../backend/cliCompatibilityPolicy';
import { CliRuntimeResolver, CliStartRefused, managedChoice, NO_PROGRAM_TEXT, type CliRuntimeResolverDeps } from '../cliRuntimeResolver';
import { parseSessionRuntimePin, runtimeIdentityKey, type SessionRuntimePin } from '../cliRuntimePin';
import type { ManagedCodexStatus } from '../managedCli/managedCodexStore';
import type { ControlRecord } from '../managedCli/contracts';
import { SessionManager } from '../../session/SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import type { AgentBackend, BackendEventHandler } from '../../backend/AgentBackend';
import type { AgentConfig } from '../../types';
import { providerRefForConnectionId, routeForConnectionId } from '../../routes/ConnectionRegistry';

// The design these tests realise: the order at every CLI start (the closure hashed at every start, the policy
// looked up, and an unqualified program asked about before anything of it runs), the session pin (taken by the
// person's own start and saved before the spawn; every other start launches exactly the pinned program or nothing),
// the refusal of an external program inside UnodeAi's own CLI store, and which program a new session uses while
// managed Codex is set up, selected, External, paused or unreadable.

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const temps: string[] = [];
let hasher: ClosureHasher;
beforeAll(() => { hasher = new ClosureHasher(); });
afterEach(() => { for (const folder of temps.splice(0)) rmSync(folder, { recursive: true, force: true }); });
/** The bundled policy: no entries, so every program needs the person's choice. */
function bundledPolicy() {
  const result = loadCliCompatibilityPolicy();
  if (!result.ok) throw new Error(result.problems.join('; '));
  return result.policy;
}

function program(contents = 'claude program'): string {
  const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'unode-resolver-')));
  temps.push(folder);
  const exe = path.join(folder, process.platform === 'win32' ? 'claude.exe' : 'claude');
  writeFileSync(exe, contents);
  return exe;
}

function policyQualifyingClaude(digests: string[]) {
  const entry: PolicyEntry = {
    id: 'claude-cli/2.1.304/win32-x64', provider: 'claude-cli', version: '2.1.304', versionOutput: '2.1.304 (Claude Code)',
    os: 'win32', arch: 'x64', status: 'qualified', external: { executableDigests: digests },
    gates: {}, canaries: CLI_REQUIRED_CANARIES['claude-cli'].map((id) => ({ id, result: 'pass' as const, evidenceRef: 'r', ranAt: 't', model: 'm' })),
    selfUpdateReview: { sourceRef: 'tag', finding: 'none' }, qualifiedAt: 'today', qualificationRecord: 'record', leafThumbprints: [],
  };
  const result = loadCliCompatibilityPolicy({ ...structuredClone(CLI_COMPATIBILITY_POLICY) as CliCompatibilityPolicy, entries: [entry] });
  if (!result.ok) throw new Error(result.problems.join('; '));
  return result.policy;
}

function policyWithBad(digest: string) {
  const entry: PolicyEntry = {
    id: 'claude-cli/2.1.300/win32-x64', provider: 'claude-cli', version: '2.1.300', versionOutput: '2.1.300 (Claude Code)',
    os: 'win32', arch: 'x64', status: 'bad', statusReason: 'its tool gate does not load', external: { executableDigests: [digest] },
    gates: {}, canaries: [], selfUpdateReview: { sourceRef: 'tag', finding: 'none' }, qualifiedAt: 'today', qualificationRecord: 'record', leafThumbprints: [],
  };
  const result = loadCliCompatibilityPolicy({ ...structuredClone(CLI_COMPATIBILITY_POLICY) as CliCompatibilityPolicy, entries: [entry] });
  if (!result.ok) throw new Error(result.problems.join('; '));
  return result.policy;
}

interface Harness {
  resolver: CliRuntimeResolver;
  pins: Map<string, unknown>;
  saves: SessionRuntimePin[];
  spawns: Array<{ executable: string; shell: boolean }>;
  diagnostics: Array<{ executable: string; digest: string }>;
  order: string[];
}

function harness(exe: string, overrides: Partial<CliRuntimeResolverDeps> = {}): Harness {
  const pins = new Map<string, unknown>();
  const saves: SessionRuntimePin[] = [];
  const spawns: Array<{ executable: string; shell: boolean }> = [];
  const diagnostics: Array<{ executable: string; digest: string }> = [];
  const order: string[] = [];
  const resolver = new CliRuntimeResolver({
    platform: process.platform,
    host: { os: 'win32', arch: 'x64' },
    policy: bundledPolicy(),
    hasher,
    pins: {
      load: (sessionId) => pins.get(sessionId),
      save: async (sessionId, pin) => { order.push('save pin'); saves.push(pin); pins.set(sessionId, pin); },
    },
    externalProgram: () => ({ executable: exe, shell: false }),
    physical: (file) => realpathSync.native(file),
    externalPathInStore: () => false,
    diagnose: (_provider, executable, closure) => { diagnostics.push({ executable, digest: closure.digest }); },
    ...overrides,
  });
  return { resolver, pins, saves, spawns, diagnostics, order };
}

const spawnInto = (h: Harness) => (start: { executable: string; shell: boolean }) => {
  h.order.push('spawn');
  h.spawns.push({ executable: start.executable, shell: start.shell });
  return Object.assign(new EventEmitter(), { pid: 77 }) as any;
};

describe('CliRuntimeResolver, external programs', () => {
  it('a qualified program: hashed, its version from the policy, the pin saved before the spawn, one spawn', async () => {
    const exe = program();
    const h = harness(exe, { policy: policyQualifyingClaude([sha('claude program')]) });
    const started = await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    expect(started).toMatchObject({ mode: 'external', qualification: 'external', version: 'not-yet-checked', executable: realpathSync.native(exe) });
    expect(h.order).toEqual(['save pin', 'spawn']);
    expect(h.diagnostics).toHaveLength(1);
    expect(h.saves[0]).toEqual({ pinVersion: 1, mode: 'external', provider: 'claude-cli', executable: realpathSync.native(exe), closureDigest: started.pin.closureDigest, version: 'not-yet-checked' });
  });

  it.each(['claude-cli', 'codex-cli'] as const)('unknown %s starts without waiting on a check or asking', async provider => {
    const exe = program();
    const chooseProgram = vi.fn(async () => {});
    const diagnose = vi.fn(() => { throw new Error('diagnostic unavailable'); });
    const h = harness(exe, { chooseProgram, diagnose });
    const started = await h.resolver.start({ provider, sessionId: 's1', pin: 'take' }, spawnInto(h));
    expect(started).toMatchObject({ qualification: 'external', version: 'not-yet-checked' });
    expect(h.order).toEqual(['save pin', 'spawn']);
    expect(chooseProgram).not.toHaveBeenCalled();
    expect(diagnose).toHaveBeenCalledTimes(1);
  });

  it('a bad version: refused with its reason and the Run anyway steps, and no adoption is offered', async () => {
    const exe = program();
    const h = harness(exe, { policy: policyWithBad(sha('claude program')) });
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h))).rejects.toMatchObject({
      reason: 'blocked-bad',
      message: expect.stringMatching(/its tool gate does not load.*Providers tab, select Choose program.*Run anyway/),
    });
    expect(h.diagnostics).toEqual([]);
    expect(h.spawns).toEqual([]);
  });

  it('v0.9.99 B17: a bad version the person chose to run anyway starts with a warning; another entry or other files do not', async () => {
    const exe = program();
    const asked: Array<[string, string, string]> = [];
    const policy = policyWithBad(sha('claude program'));
    const allowedPolicyId = `${policy.policyVersion}#claude-cli/2.1.300/win32-x64`;
    const h = harness(exe, { policy, runAnyway: (provider, digest, policyId) => { asked.push([provider, digest, policyId]); return policyId === allowedPolicyId; } });
    const pending: string[] = [];
    const started = await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take', onPending: (message) => pending.push(message) }, spawnInto(h));
    expect(started).toMatchObject({ qualification: 'external', version: '2.1.300' });
    expect(h.spawns).toHaveLength(1);
    expect(h.diagnostics).toHaveLength(1);
    expect(pending.some((line) => /marked bad \(its tool gate does not load\), because you chose Run anyway/.test(line))).toBe(true);
    // The pinned restart of the same session meets the same choice and warns again.
    const again: string[] = [];
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse', onPending: (message) => again.push(message) }, spawnInto(h));
    expect(again.some((line) => line.includes('because you chose Run anyway'))).toBe(true);
    expect(asked.every(([provider]) => provider === 'claude-cli')).toBe(true);

    const other = harness(exe, { policy, runAnyway: () => false });
    await expect(other.resolver.start({ provider: 'claude-cli', sessionId: 's2', pin: 'take' }, spawnInto(other))).rejects.toMatchObject({ reason: 'blocked-bad' });
    expect(other.spawns).toEqual([]);
  });

  it('a program inside the CLI store: refused before its files are read', async () => {
    const exe = program();
    const hashRun = vi.spyOn(hasher, 'run');
    const h = harness(exe, { storeRoot: path.dirname(exe), externalPathInStore: () => true });
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h))).rejects.toMatchObject({ reason: 'external-path-in-store' });
    expect(hashRun).not.toHaveBeenCalled();
    expect(h.spawns).toEqual([]);
    hashRun.mockRestore();
  });

  it('refuses an unsupported POSIX Codex npm launcher even when its file can be hashed', async () => {
    const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'unode-resolver-')));
    temps.push(folder);
    const bin = path.join(folder, 'bin');
    mkdirSync(bin);
    const launcher = path.join(bin, 'codex.js');
    writeFileSync(launcher, '// synthetic unsupported launcher; never executed');
    // Model a POSIX caller on every host. The Windows namespace keeps the real
    // fixture path absolute even in POSIX path syntax (including another drive).
    const executable = path.toNamespacedPath(launcher).replace(/\\/g, '/');
    const physical = (file: string) => realpathSync.native(file).replace(/\\/g, '/');
    const platform = 'linux';
    expect(physical(executable)).toMatch(/\/bin\/codex\.js$/);
    expect(await computeCliClosure({ provider: 'codex-cli', executable }, hasher, { platform }))
      .toMatchObject({ ok: true, closure: { kind: 'unbounded' } });
    const h = harness(executable, { platform, host: { os: platform, arch: 'x64' }, physical });
    const beforeStart = vi.fn(async () => {});
    await expect(h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take', beforeStart }, spawnInto(h)))
      .rejects.toMatchObject({ reason: 'closure-check-failed', message: 'Unsupported Codex npm launcher or package structure. Nothing was started.' });
    expect(beforeStart).not.toHaveBeenCalled();
    expect(h.saves).toEqual([]);
    expect(h.diagnostics).toEqual([]);
    expect(h.spawns).toEqual([]);
  });

  it('asks the consent with the checked program after the adoption and before the pin; declining keeps the earlier pin', async () => {
    const exe = program();
    const h = harness(exe);
    const before = async (executable: string) => { h.order.push(`consent ${path.basename(executable)}`); };
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take', beforeStart: before }, spawnInto(h));
    expect(h.order).toEqual([`consent ${path.basename(exe)}`, 'save pin', 'spawn']);
    const pinBefore = h.pins.get('s1');
    const declined = async () => { throw new Error('declined'); };
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take', beforeStart: declined }, spawnInto(h))).rejects.toThrow('declined');
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse', beforeStart: declined }, spawnInto(h))).rejects.toThrow('declined');
    expect(h.pins.get('s1')).toBe(pinBefore);
    expect(h.spawns).toHaveLength(1);
  });

  it('a start that belongs to no session saves no pin, and still asks before an unqualified program runs', async () => {
    const exe = program();
    const h = harness(exe);
    const started = await h.resolver.startTransient({ provider: 'codex-cli' }, spawnInto(h));
    expect(started.mode).toBe('external');
    expect(h.order).toEqual(['spawn']);
    expect(h.saves).toEqual([]);
  });

  it.each(['deny', 'store'] as const)('retains %s on both pinned and transient starts', async boundary => {
    const exe = program();
    let denied = false;
    const h = harness(exe, {
      policy: boundary === 'deny' ? policyWithBad(sha('new bad bytes')) : bundledPolicy(),
      storeRoot: path.dirname(exe),
      externalPathInStore: () => boundary === 'store' && denied,
    });
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    denied = true;
    writeFileSync(exe, 'new bad bytes');
    const reason = boundary === 'deny' ? 'blocked-bad' : 'external-path-in-store';
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse' }, spawnInto(h))).rejects.toMatchObject({ reason });
    await expect(h.resolver.startTransient({ provider: 'claude-cli' }, spawnInto(h))).rejects.toMatchObject({ reason });
    expect(h.spawns).toHaveLength(1);
  });

  it('a failed pin save starts nothing', async () => {
    const exe = program();
    const h = harness(exe, { policy: policyQualifyingClaude([sha('claude program')]), pins: { load: () => undefined, save: async () => { throw new Error('disk full'); } } });
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h))).rejects.toThrow(/disk full.*Nothing was started/);
    expect(h.spawns).toEqual([]);
  });
});

// v0.9.106 retest R3: in a profile that never chose a Codex CLI, a new Codex reviewer's start passed the empty setting
// to realpath and showed only "ENOENT: no such file or directory, realpath ''". An empty program is never resolved: an
// agent's start asks for one through Check / choose CLI, once at a time, and otherwise is refused with the way out.
describe('CliRuntimeResolver, no program set', () => {
  function unset(overrides: Partial<CliRuntimeResolverDeps> = {}) {
    const state = { executable: '' };
    const physical = vi.fn((file: string) => realpathSync.native(file));
    const h = harness('', { externalProgram: () => ({ executable: state.executable, shell: false }), physical, ...overrides });
    return { h, state, physical };
  }

  it('without a way to ask: refused in plain words, the empty path never resolved, nothing started', async () => {
    const { h, physical } = unset();
    const refusal = h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    await expect(refusal).rejects.toMatchObject({ name: 'CliStartRefused', reason: 'program-not-chosen', message: NO_PROGRAM_TEXT['codex-cli'] });
    await expect(refusal).rejects.not.toThrow(/ENOENT|realpath/);
    expect(physical).not.toHaveBeenCalled();
    expect(h.spawns).toEqual([]);
    expect(h.saves).toEqual([]);
  });

  // v0.9.106 (NC-1): the way out is numbered steps through the places the person sees, for each CLI.
  it('the refusal names Settings, its Providers tab, the CLI card and Check / choose CLI… in numbered steps', () => {
    expect(NO_PROGRAM_TEXT['codex-cli']).toBe('No Codex CLI is selected, so nothing was started. To choose one:\n'
      + '1. Open UnodeAi Settings and its Providers tab.\n'
      + '2. On the Codex CLI card, select Choose program…, pick a program and confirm Use this CLI.\n'
      + '3. Send your message again.');
    expect(NO_PROGRAM_TEXT['claude-cli']).toBe('No Claude CLI is selected, so nothing was started. To choose one:\n'
      + '1. Open UnodeAi Settings and its Providers tab.\n'
      + '2. On the Claude CLI card, select Choose program…, pick a program and confirm Use this CLI.\n'
      + '3. Send your message again.');
  });

  it('an agent start asks once; the program the person chose is read again and started', async () => {
    const exe = program();
    const chooseProgram = vi.fn(async () => { made.state.executable = exe; });
    const made = unset({ chooseProgram });
    const pending: string[] = [];
    const started = await made.h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take', onPending: (m) => pending.push(m) }, spawnInto(made.h));
    expect(chooseProgram).toHaveBeenCalledTimes(1);
    expect(chooseProgram).toHaveBeenCalledWith('codex-cli');
    expect(pending[0]).toBe('No Codex CLI is selected. Choose one in the list at the top of the window.');
    expect(started).toMatchObject({ mode: 'external', executable: realpathSync.native(exe) });
    expect(made.h.spawns).toEqual([{ executable: exe, shell: false }]);
    expect(made.physical).not.toHaveBeenCalledWith('');
  });

  it('declined or failed: refused with the way out, and nothing started', async () => {
    for (const chooseProgram of [vi.fn(async () => {}), vi.fn(async () => { throw new Error('the picker failed'); })]) {
      const { h, physical } = unset({ chooseProgram });
      await expect(h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawnInto(h)))
        .rejects.toMatchObject({ reason: 'program-not-chosen', message: NO_PROGRAM_TEXT['codex-cli'] });
      expect(chooseProgram).toHaveBeenCalledTimes(1);
      expect(physical).not.toHaveBeenCalled();
      expect(h.spawns).toEqual([]);
    }
  });

  it('two agents starting together share one question; after it settles, a later start asks again', async () => {
    let answer!: () => void;
    const chooseProgram = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const { h } = unset({ chooseProgram });
    const first = h.resolver.start({ provider: 'codex-cli', sessionId: 'a', pin: 'take' }, spawnInto(h));
    const second = h.resolver.start({ provider: 'codex-cli', sessionId: 'b', pin: 'take' }, spawnInto(h));
    await vi.waitFor(() => expect(chooseProgram).toHaveBeenCalledTimes(1));
    answer();
    await expect(first).rejects.toMatchObject({ reason: 'program-not-chosen' });
    await expect(second).rejects.toMatchObject({ reason: 'program-not-chosen' });
    expect(chooseProgram).toHaveBeenCalledTimes(1);
    const third = h.resolver.start({ provider: 'codex-cli', sessionId: 'c', pin: 'take' }, spawnInto(h));
    await vi.waitFor(() => expect(chooseProgram).toHaveBeenCalledTimes(2));
    answer();
    await expect(third).rejects.toMatchObject({ reason: 'program-not-chosen' });
  });

  it('a start of a session with a saved pin (reuse) asks the same way', async () => {
    const chooseProgram = vi.fn(async () => {});
    const { h } = unset({ chooseProgram });
    h.pins.set('s1', { pinVersion: 1, mode: 'external', provider: 'codex-cli', executable: 'C:\gone\codex.exe', closureDigest: 'a'.repeat(64) });
    await expect(h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawnInto(h)))
      .rejects.toMatchObject({ reason: 'program-not-chosen', message: NO_PROGRAM_TEXT['codex-cli'] });
    expect(chooseProgram).toHaveBeenCalledTimes(1);
  });

  it('a use that belongs to no session (the model list) does not ask here and is refused in plain words', async () => {
    const chooseProgram = vi.fn(async () => {});
    const { h } = unset({ chooseProgram });
    await expect(h.resolver.startTransient({ provider: 'codex-cli' }, spawnInto(h))).rejects.toMatchObject({ message: NO_PROGRAM_TEXT['codex-cli'] });
    await expect(h.resolver.resolveExternalTransient({ provider: 'codex-cli' })).rejects.toMatchObject({ message: NO_PROGRAM_TEXT['codex-cli'] });
    expect(chooseProgram).not.toHaveBeenCalled();
    expect(h.spawns).toEqual([]);
  });

  it('an automatic Claude continuation never opens the program chooser', async () => {
    const chooseProgram = vi.fn(async () => {});
    const { h, physical } = unset({ chooseProgram });
    await expect(h.resolver.resolveExternal({ provider: 'claude-cli', sessionId: 'pm', pin: 'reuse', existingOnly: true }))
      .rejects.toMatchObject({ reason: 'program-not-chosen' });
    expect(chooseProgram).not.toHaveBeenCalled();
    expect(physical).not.toHaveBeenCalled();
    expect(h.saves).toEqual([]);
  });

  it('a program lookup that fails with its own reason keeps that reason and asks nothing', async () => {
    const chooseProgram = vi.fn(async () => {});
    const h = harness('', { externalProgram: () => { throw new Error('UnodeAi found no claude.cmd on PATH.'); }, chooseProgram });
    await expect(h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h)))
      .rejects.toMatchObject({ reason: 'program-unavailable', message: 'UnodeAi found no claude.cmd on PATH.' });
    expect(chooseProgram).not.toHaveBeenCalled();
  });
});

describe('CliRuntimeResolver, pinned starts', () => {
  it.each([
    ['codex', 'claude', false],
    ['claude', 'codex', false],
    ['codex', 'claude', true],
    ['claude', 'codex', true],
  ] as const)('runs the first message after changing %s to %s (via API: %s)', async (before, after, viaApi) => {
    const previous = program('prior provider program');
    const current = program('selected provider program');
    const h = harness(current, {
      externalProgram: provider => ({ executable: provider === `${before}-cli` ? previous : current, shell: false }),
    });
    const bus = new MessageBus();
    const sent = vi.fn();
    const beforeStart = vi.fn(async () => { h.order.push('consent'); });
    const starts = vi.fn();
    const sessions = new SessionManager(5, bus, {
      resolveEnv: async () => ({}),
      createBackend: (config): AgentBackend => {
        let handler: BackendEventHandler | undefined;
        let alive = false;
        return {
          agentId: config.id,
          onEvent: listener => { handler = listener; return () => { handler = undefined; }; },
          async start(_env, launch) {
            starts(config.backend, launch.pin);
            if (config.backend === 'codex') {
              await h.resolver.start({ provider: 'codex-cli', sessionId: config.id, pin: launch.pin, beforeStart }, spawnInto(h));
            } else if (config.backend === 'claude') {
              const request = { provider: 'claude-cli' as const, sessionId: config.id, pin: launch.pin, beforeStart };
              const program = await h.resolver.resolveExternal(request);
              spawnInto(h)(program);
            }
            alive = true;
            handler?.({ kind: 'ready' });
          },
          sendUserTurn: instruction => sent(config.backend, instruction),
          isAlive: () => alive,
          abort() {},
          async stop() { alive = false; return { stopped: true }; },
        };
      },
    });
    const configFor = (backend: 'codex' | 'claude' | 'openai-compat'): AgentConfig => {
      const connection = backend === 'openai-compat' ? 'unode' : `${backend}-cli`;
      return {
      id: 'dev', name: 'Dev', role: 'custom', skill: '', backend,
      provider: providerRefForConnectionId(connection)!,
      route: routeForConnectionId(connection, 'test-model'),
      model: 'test-model', systemPrompt: '', autoApprove: true, allowedTools: [],
      };
    };
    const dev = configFor(before);
    async function changeTo(backend: 'codex' | 'claude' | 'openai-compat') {
      sessions.publishEditedConfig(dev.id, configFor(backend));
      await sessions.configEdited(dev.id, { backendKindChanged: true, executionChanged: true });
    }
    try {
      sessions.create(dev);
      await sessions.start(dev.id, { pin: 'take' });
      expect(h.pins.get(dev.id)).toMatchObject({ provider: `${before}-cli`, executable: previous });
      await sessions.stop(dev.id);
      if (viaApi) {
        await changeTo('openai-compat');
        bus.send('user', dev.id, 'ask.question', { instruction: 'Use the interim API route' }, 'normal', undefined, undefined, 'typed-send');
        await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
        expect(h.pins.get(dev.id)).toMatchObject({ provider: `${before}-cli` });
        await sessions.stop(dev.id);
      }
      await changeTo(after);
      h.order.length = 0;
      const priorMessages = sent.mock.calls.length;
      bus.send('user', dev.id, 'ask.question', { instruction: 'First message on the new route' }, 'normal', undefined, undefined, 'typed-send');
      await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(priorMessages + 1));
      expect(sent.mock.calls.at(-1)?.[0]).toBe(after);
      expect(sent.mock.calls.at(-1)?.[1]).toContain('First message on the new route');
      expect(starts.mock.calls.at(-1)).toEqual([after, 'reuse']);
      expect(h.pins.get(dev.id)).toMatchObject({ provider: `${after}-cli`, executable: current });
      expect(h.order).toEqual(['consent', 'save pin', 'spawn']);
    } finally {
      sessions.dispose();
    }
  });

  it('keeps a different-provider pin when consent is declined and when the selected program is blocked', async () => {
    const exe = program('blocked test program');
    const pin: SessionRuntimePin = { pinVersion: 1, mode: 'external', provider: 'codex-cli', executable: 'prior', closureDigest: 'a'.repeat(64) };
    const request = { provider: 'claude-cli' as const, sessionId: 'dev', pin: 'reuse' as const };
    const declined = harness(exe);
    declined.pins.set('dev', pin);
    const refusal = new Error('Consent declined');
    await expect(declined.resolver.resolveExternal({ ...request, beforeStart: async () => { throw refusal; } })).rejects.toBe(refusal);
    expect(declined.pins.get('dev')).toBe(pin);
    expect(declined.saves).toEqual([]);
    expect(declined.spawns).toEqual([]);

    const blocked = harness(exe, { policy: policyWithBad(sha('blocked test program')) });
    blocked.pins.set('dev', pin);
    await expect(blocked.resolver.start(request, spawnInto(blocked))).rejects.toMatchObject({ reason: 'blocked-bad' });
    expect(blocked.pins.get('dev')).toBe(pin);
    expect(blocked.spawns).toEqual([]);
  });

  it('rechecks the deny list for an unchanged pinned identity and requires its exact Run anyway choice', async () => {
    const exe = program();
    const initial = harness(exe);
    const first = await initial.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(initial));
    const policy = policyWithBad(sha('claude program'));
    const policyId = `${policy.policyVersion}#claude-cli/2.1.300/win32-x64`;
    let allowed = false;
    const runAnyway = vi.fn((provider, digest, id) => allowed && provider === 'claude-cli' && digest === first.pin.closureDigest && id === policyId);
    const h = harness(exe, { policy, runAnyway });
    h.pins.set('s1', initial.pins.get('s1'));
    const beforeStart = vi.fn(async () => {});
    const request = { provider: 'claude-cli', sessionId: 's1', pin: 'reuse', beforeStart } as const;
    await expect(h.resolver.start(request, spawnInto(h))).rejects.toMatchObject({
      reason: 'blocked-bad', message: expect.stringMatching(/its tool gate does not load.*Run anyway/),
    });
    expect(runAnyway).toHaveBeenCalledExactlyOnceWith('claude-cli', first.pin.closureDigest, policyId);
    expect(beforeStart).not.toHaveBeenCalled();
    expect(h.spawns).toEqual([]);
    expect(h.diagnostics).toEqual([]);
    expect(h.saves).toEqual([]);

    allowed = true;
    const notices: string[] = [];
    const started = await h.resolver.start({ ...request, onPending: line => notices.push(line) }, spawnInto(h));
    expect(started).toMatchObject({ pin: first.pin, identityKey: first.identityKey, version: '2.1.300', qualification: 'external' });
    expect(runAnyway).toHaveBeenCalledTimes(2);
    expect(runAnyway).toHaveBeenLastCalledWith('claude-cli', first.pin.closureDigest, policyId);
    expect(notices).toContain('Running Claude CLI 2.1.300, which a UnodeAi release marked bad (its tool gate does not load), because you chose Run anyway. It may not work correctly; update it when you can.');
    expect(beforeStart).toHaveBeenCalledExactlyOnceWith(exe);
    expect(h.spawns).toEqual([{ executable: exe, shell: false }]);
    expect(h.diagnostics).toEqual([{ executable: exe, digest: first.pin.closureDigest }]);
    expect(h.saves).toEqual([]);
  });

  it('reports an update without presenting an unchecked placeholder as the new version', async () => {
    const exe = program();
    const h = harness(exe);
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    writeFileSync(exe, 'newer unqualified program');
    const notices: string[] = [];
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse', onPending: line => notices.push(line) }, spawnInto(h));
    expect(notices).toContain('CLI updated. Using the current program; its version is being checked.');
    expect(notices.join('\n')).not.toContain('not-yet-checked'); expect(h.spawns).toHaveLength(2);
  });
  it('a reuse start repins the current program automatically after an update', async () => {
    const exe = program();
    const h = harness(exe, { policy: policyQualifyingClaude([sha('claude program'), sha('a newer program')]) });
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse' }, spawnInto(h));
    expect(h.spawns).toHaveLength(2);
    // An update replaces the file with another qualified version: still not the pinned program.
    writeFileSync(exe, 'a newer program');
    const notices: string[] = [];
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse', onPending: line => notices.push(line) }, spawnInto(h));
    expect(notices).toContain('CLI updated. Using the current program; its version is being checked.');
    expect(h.spawns).toHaveLength(3);
    expect(h.saves).toHaveLength(2);
    // The person's own start takes the new program and a new pin.
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    expect(h.saves).toHaveLength(3);
    expect(h.spawns).toHaveLength(4);
  });

  it('a reuse start refreshes a forgotten compatibility check rather than refusing', async () => {
    const exe = program();
    const h = harness(exe);
    await h.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, spawnInto(h));
    // The same saved pin, with no adoption record any more (Forget diagnostics).
    const forgetting = harness(exe, { pins: { load: () => h.pins.get('s1'), save: async () => undefined } });
    await forgetting.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'reuse' }, spawnInto(forgetting));
    expect(forgetting.diagnostics).toHaveLength(1);
    expect(forgetting.spawns).toHaveLength(1);
  });

  it('a reuse start of a session with no saved pin takes one', async () => {
    const exe = program();
    const h = harness(exe, { policy: policyQualifyingClaude([sha('claude program')]) });
    await h.resolver.start({ provider: 'claude-cli', sessionId: 'new', pin: 'reuse' }, spawnInto(h));
    expect(h.saves).toHaveLength(1);
  });

  it.each([
    ['not an object', 'pin', 'pin-unreadable'],
    ['an unknown version', { pinVersion: 2, mode: 'external', provider: 'claude-cli', executable: 'x', closureDigest: 'a'.repeat(64) }, 'pin-unreadable'],
    ['a managed pin without its store', { pinVersion: 1, mode: 'managed', provider: 'codex-cli', storeKey: '0.163.0-win32-x64-0123456789abcdef', closureDigest: 'a'.repeat(64) }, 'managed-store-replaced'],
  ])('a saved pin that is %s is refused, with zero spawns', async (_label, saved, reason) => {
    const exe = program();
    const h = harness(exe);
    h.pins.set('s1', saved);
    await expect(h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawnInto(h))).rejects.toMatchObject({ reason });
    expect(h.spawns).toEqual([]);
  });

  it('a managed pin with no managed Codex on this host is refused as replaced, never started as external', async () => {
    const exe = program();
    const h = harness(exe);
    h.pins.set('s1', { pinVersion: 1, mode: 'managed', provider: 'codex-cli', storeId: 'a'.repeat(32), storeKey: '0.163.0-win32-x64-0123456789abcdef', closureDigest: 'b'.repeat(64) });
    await expect(h.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawnInto(h))).rejects.toBeInstanceOf(CliStartRefused);
    expect(h.spawns).toEqual([]);
    expect(h.diagnostics).toEqual([]);
  });

  it('resolveExternal of a reuse start refuses a managed pin instead of resolving the external program', async () => {
    const exe = program();
    const h = harness(exe);
    h.pins.set('s1', { pinVersion: 1, mode: 'managed', provider: 'codex-cli', storeId: 'a'.repeat(32), storeKey: '0.163.0-win32-x64-0123456789abcdef', closureDigest: 'b'.repeat(64) });
    await expect(h.resolver.resolveExternal({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' })).rejects.toMatchObject({ reason: 'identity-changed' });
  });
});

describe('session pins', () => {
  it('parse only their own exact shape', () => {
    const managed = { pinVersion: 1, mode: 'managed', provider: 'codex-cli', storeId: 'a'.repeat(32), storeKey: '0.163.0-win32-x64-0123456789abcdef', closureDigest: 'b'.repeat(64) };
    expect(parseSessionRuntimePin(managed)).toEqual({ ok: true, pin: managed });
    expect(parseSessionRuntimePin({ ...managed, storeId: 'A'.repeat(32) })).toEqual({ ok: false, reason: 'pin-unreadable' });
    expect(parseSessionRuntimePin({ ...managed, storeKey: '..\\x' })).toEqual({ ok: false, reason: 'pin-unreadable' });
    expect(parseSessionRuntimePin({ ...managed, provider: 'claude-cli' })).toEqual({ ok: false, reason: 'pin-unreadable' });
    expect(parseSessionRuntimePin({ ...managed, closureDigest: 'short' })).toEqual({ ok: false, reason: 'pin-unreadable' });
    expect(parseSessionRuntimePin({ pinVersion: 1, mode: 'external', provider: 'claude-cli', executable: '', closureDigest: 'b'.repeat(64) })).toEqual({ ok: false, reason: 'pin-unreadable' });
    expect(parseSessionRuntimePin(null)).toEqual({ ok: false, reason: 'pin-unreadable' });
  });

  it('key managed identities by instance, version and closure, and external ones by the physical program without case on Windows', () => {
    const managed = { pinVersion: 1 as const, mode: 'managed' as const, provider: 'codex-cli' as const, storeId: 'a'.repeat(32), storeKey: '0.163.0-win32-x64-0123456789abcdef', closureDigest: 'b'.repeat(64) };
    expect(runtimeIdentityKey(managed)).toBe(`managed|codex-cli|${'a'.repeat(32)}|0.163.0-win32-x64-0123456789abcdef|${'b'.repeat(64)}`);
    expect(runtimeIdentityKey({ ...managed, storeId: 'c'.repeat(32) })).not.toBe(runtimeIdentityKey(managed));
    const external = { pinVersion: 1 as const, mode: 'external' as const, provider: 'claude-cli' as const, executable: 'C:\\Tools\\Claude.exe', closureDigest: 'b'.repeat(64) };
    expect(runtimeIdentityKey(external, 'win32')).toBe(runtimeIdentityKey({ ...external, executable: 'c:\\tools\\claude.exe' }, 'win32'));
    expect(runtimeIdentityKey(external, 'linux')).not.toBe(runtimeIdentityKey({ ...external, executable: 'c:\\tools\\claude.exe' }, 'linux'));
  });
});

describe('managedChoice', () => {
  const record = (fields: Partial<ControlRecord>): ControlRecord => ({
    schema: 'unodeai.cli-control/1', controlId: 'f'.repeat(32), generation: 3, previousRecordDigest: 'e'.repeat(64), reductionEpoch: 0,
    enrolledStoreId: 'a'.repeat(32), selection: 'managed', enrollment: { epoch: 1, consentedHosts: ['github.com'], decidedAt: 't' },
    scheduler: { epoch: 0, autoMode: false }, activationConsents: [], active: null, lastKnownGood: null, disabled: [], retiredInstances: [], decidedAt: 't',
    ...fields,
  });
  const readable = (fields: Partial<ControlRecord>, authority: 'ok' | 'behind-floor' = 'ok'): ManagedCodexStatus => ({
    suspension: { present: false },
    control: { kind: 'readable', authority, floor: 0, snapshot: { generation: 3, digest: 'd'.repeat(64), record: record(fields) } },
  });

  it('uses managed Codex only when it is set up, selected, readable and not paused', () => {
    expect(managedChoice(readable({}))).toEqual({ kind: 'managed' });
    expect(managedChoice(readable({ selection: 'external' }))).toEqual({ kind: 'external' });
    expect(managedChoice(readable({ enrolledStoreId: null, selection: 'external', enrollment: null }))).toEqual({ kind: 'external' });
    expect(managedChoice({ suspension: { present: false }, control: { kind: 'fresh' } })).toEqual({ kind: 'external' });
  });

  it('the shared suspension, readable or not, sends new sessions to the external program', () => {
    expect(managedChoice({ ...readable({}), suspension: { present: true, readable: false } })).toEqual({ kind: 'external' });
    expect(managedChoice({ ...readable({}), suspension: { present: true, readable: true, reason: 'r' } })).toEqual({ kind: 'external' });
  });

  it('an unusable or uncertain record starts nothing until the person chooses', () => {
    expect(managedChoice({ suspension: { present: false }, control: { kind: 'unusable', reason: 'floor-unavailable', detail: 'd' } })).toMatchObject({ kind: 'refuse', reason: 'authority-floor-unavailable' });
    expect(managedChoice({ suspension: { present: false }, control: { kind: 'unusable', reason: 'sealed', detail: 'd' } })).toMatchObject({ kind: 'refuse', reason: 'store-sealed' });
    expect(managedChoice({ suspension: { present: false }, control: { kind: 'unusable', reason: 'control-unreadable', detail: 'd' } })).toMatchObject({ kind: 'refuse', reason: 'control-unavailable' });
    expect(managedChoice(readable({}, 'behind-floor'))).toMatchObject({ kind: 'refuse', reason: 'authority-behind-floor' });
    expect(managedChoice(readable({ selection: 'external' }, 'behind-floor'))).toMatchObject({ kind: 'refuse', reason: 'authority-behind-floor' });
  });
});
