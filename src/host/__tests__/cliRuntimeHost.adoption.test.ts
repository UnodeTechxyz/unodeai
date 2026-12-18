import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_NPM_LAUNCHER_PROGRAM } from '../../backend/cliClosure';
import { cliProgramStamp } from '../../backend/cliRuntime';
import { createCliRuntimeHost, type ExternalCliDiagnostic } from '../cliRuntimeHost';

// The adoption of an external Claude launcher, through the window's real host wiring: the question describes the
// launcher whose files were hashed, and the check that follows the OK runs exactly that launcher. The setting is never
// read again for it, so a launcher configured while the question is open runs nothing (Codex's audit of 87092b9, F1).

const probes: Array<{ executable: string; shell: boolean }> = [];
let duringProbe: (() => void) | undefined;
let probeWait: Promise<void> | undefined;
let probeFails = false;
let startupFailure: string | undefined;
let signatureStatus: 'pass' | 'fail' | 'unavailable' = 'pass';
let stopUnconfirmed = false;
let endedBeforeStop: true | undefined;
let confirmStopped: (() => boolean) | undefined;
let saveFails = false;
vi.mock('../windowsAuthenticode', () => ({
  checkAuthenticodeSignatures: async (request: { files: Array<{path: string; signer: string}> }) => signatureStatus === 'unavailable'
    ? { status: 'not-checked', reason: 'fixture verifier unavailable' }
    : { status: 'checked', files: request.files.map(file => ({ ...file, accepted: signatureStatus === 'pass', revoked: signatureStatus === 'fail' })), revocation: 'not-applicable' }
}));
vi.mock('../codexGateProbe', () => ({
  runExternalCodexGateProbe: async (request: { executable: string }) => {
    probes.push({ executable: request.executable, shell: false });
    await probeWait;
    if (startupFailure) return { result: 'stop-unconfirmed', detail: 'fixture stop unknown', version: '0.169.0', startupFailure, endedBeforeStop };
    if (stopUnconfirmed) return { result: 'stop-unconfirmed', detail: 'fixture stop unknown', confirmStopped };
    if (probeFails) return { result: 'fail', detail: 'fixture timeout' };
    return { result: 'pass', version: '0.175.0', versionOutput: 'codex-cli 0.175.0', startedAt: '2026-10-21T00:00:00.000Z', durationMs: 300 };
  },
  runManagedCodexGateProbe: async () => { throw new Error('managed check not expected'); },
}));

vi.mock('../claudeGateProbe', () => ({
  runClaudeGateProbe: async (request: { launch: { executable: string; shell: boolean } }) => {
    probes.push({ ...request.launch });
    await probeWait;
    if (probeFails) return { result: 'fail', detail: 'test failure' };
    duringProbe?.();
    return { result: 'pass', version: '2.1.305', versionOutput: '2.1.305 (Claude Code)', startedAt: '2026-10-21T00:00:00.000Z', durationMs: 300 };
  },
}));

const temps: string[] = [];
beforeEach(() => { probes.length = 0; startupFailure = undefined; duringProbe = undefined; probeWait = undefined; probeFails = false; signatureStatus = "pass"; stopUnconfirmed = false; endedBeforeStop = undefined; confirmStopped = undefined; saveFails = false; });
afterEach(() => { for (const folder of temps.splice(0)) rmSync(folder, { recursive: true, force: true }); });

/** An npm install of Claude: the `.cmd` launcher and the program it starts, beside it. */
function launcher(root: string, name: string): string {
  const folder = path.join(root, name);
  const program = path.join(folder, ...CLAUDE_NPM_LAUNCHER_PROGRAM);
  mkdirSync(path.dirname(program), { recursive: true });
  writeFileSync(program, `MZ claude of ${name}`);
  const cmd = path.join(folder, 'claude.cmd');
  writeFileSync(cmd, `@"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n`);
  return cmd;
}

function world(native = false, platform: NodeJS.Platform = 'win32', previousDiagnostics?: (program: string) => unknown) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'unode-adopt-')));
  temps.push(root);
  const appData = path.join(root, 'LocalAppData');
  mkdirSync(appData);
  const check = path.join(root, 'check');
  mkdirSync(check);
  const logs: string[] = [];
  const notices: string[] = [];
  const records: ExternalCliDiagnostic[] = [];
  const configured = { cmd: native ? path.join(root, platform === 'win32' ? 'codex.exe' : 'codex') : launcher(root, 'first') };
  if (native) writeFileSync(configured.cmd, 'MZ synthetic native image', { mode: 0o700 });
  const second = platform === 'win32' ? launcher(root, 'second') : path.join(root, 'other-codex');
  if (platform !== 'win32') writeFileSync(second, 'other synthetic native program', { mode: 0o700 });
  const pins = new Map<string, unknown>();
  const host = createCliRuntimeHost({
    env: { LOCALAPPDATA: appData },
    platform,
    // Not x64: managed Codex is not offered, so only the adoption is wired.
    arch: 'arm64',
    execPath: process.execPath,
    extensionVersion: '0.9.97',
    globalStorage: path.join(root, 'global'),
    workspaceRoots: () => [],
    agentReach: () => ({ writeRoots: [], folderAccessGrants: [] }),
    checkFolder: () => check,
    externalProgram: () => ({ executable: configured.cmd, shell: !native }),
    physical: (file) => realpathSync.native(file),
    agentEnv: () => ({}),
    pins: { load: (id) => pins.get(id), save: async (id, pin) => { pins.set(id, pin); } },
    windowAllowed: () => true,
    shutdown: { started: false } as never,
    log: line => logs.push(line),
    previousDiagnostics: () => previousDiagnostics?.(configured.cmd),
    onExternalDiagnosticProblem: message => notices.push(message),
    onExternalDiagnostic: record => { records.push(record); if (saveFails) throw new Error("fixture store unavailable"); },
  });
  return { host, configured, second, logs, notices, records, first: configured.cmd };
}

/*
 * The background check reads and hashes the launcher's files on disk. Alone it settles in milliseconds; inside the
 * complete suite on a loaded Windows machine it took longer than vi.waitFor's default 1 s (the v0.9.102 release chain on
 * 4f6ff467, Node 25: 'needs-adoption' at the deadline; 20 of 20 alone passed). Each wait below is bounded by this, inside
 * the suite's 30 s test timeout.
 */
const CHECK_SETTLES = { timeout: 20_000, interval: 20 };

describe.runIf(process.platform === 'win32')('the adoption of an external Claude launcher, through the host wiring (v0.9.97)', () => {
  it('a failed background check reports a reminder and does not refuse a start', async () => {
    const w = world(); probeFails = true;
    let starts = 0;
    await w.host.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, async () => { starts++; return {} as never; });
    await vi.waitFor(() => expect(w.notices.join('\n')).toContain('agent can keep running'), CHECK_SETTLES);
    expect(starts).toBe(1);
  });
  it('starts without a modal or waiting for the background check, then records the exact checked launcher', async () => {
    const w = world();
    let finish!: () => void;
    probeWait = new Promise<void>(resolve => { finish = resolve; });
    const spawned: string[] = [];
    const started = await w.host.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, async (program) => {
      spawned.push(program.executable);
      return {} as never;
    });
    expect(started.version).toBe('not-yet-checked');
    expect(spawned).toEqual([w.first]);
    finish();
    await vi.waitFor(async () => expect(w.host.diagnostic('claude-cli', w.first)?.result).toBe('pass'), CHECK_SETTLES);
    expect(probes).toEqual([{ executable: w.first, shell: true }]);
    expect(probes.some((launch) => launch.executable === w.second)).toBe(false);
    expect(w.logs.join('\n')).toContain('2.1.305');
    expect(w.notices).toEqual([]);
    await w.host.resolver.start({ provider: 'claude-cli', sessionId: 's2', pin: 'take' }, async () => ({}) as never);
    expect(probes).toHaveLength(1);
  });

  it('records no adoption when the files changed while they were checked', async () => {
    const w = world();
    duringProbe = () => writeFileSync(path.join(path.dirname(w.first), ...CLAUDE_NPM_LAUNCHER_PROGRAM), 'MZ replaced while checked');
    await w.host.resolver.start({ provider: 'claude-cli', sessionId: 's1', pin: 'take' }, async () => ({}) as never);
    await vi.waitFor(() => expect(w.logs.join('\n')).toContain('Program changed during check'), CHECK_SETTLES);
    duringProbe = undefined;
    // Asked again: the record of the first answer was not written.
    expect((await w.host.facts('claude-cli', w.first)).verdict).toBe('external');
  });
  it.each(['pass', 'fail', 'unavailable'] as const)('Codex signature %s remains advisory; notice only on a problem', async status => {
    const w = world(true);
    signatureStatus = status;
    const spawn = vi.fn(async () => ({}) as never);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawn);
    await vi.waitFor(() => expect(w.records).toHaveLength(1), CHECK_SETTLES);
    expect(w.records[0]).toMatchObject({ version: '0.175.0', result: status === 'pass' ? 'pass' : 'problem' });
    expect(w.notices).toHaveLength(status === 'pass' ? 0 : 1);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawn);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(probes).toHaveLength(1);
  });
  it('probe timeout and failed diagnostic record do not prevent start; a new digest checks separately', async () => {
    const w = world(true);
    probeFails = true; saveFails = true;
    const spawn = vi.fn(async () => ({}) as never);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawn);
    await vi.waitFor(() => expect(w.notices).toHaveLength(1), CHECK_SETTLES);
    expect(w.logs.join('\n')).toContain('fixture store unavailable');
    writeFileSync(w.first, 'MZ next synthetic version');
    probeFails = false;
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawn);
    await vi.waitFor(() => expect(w.records).toHaveLength(2), CHECK_SETTLES);
    expect(w.records[0].digest).not.toBe(w.records[1].digest);
    expect(w.records[1].result).toBe('pass');
    expect(w.notices).toHaveLength(1);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('checks and notices an identity only once across starts, then checks changed bytes', async () => {
    const w = world(true);
    probeFails = true;
    const spawn = vi.fn(async () => ({}) as never);
    const first = await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawn);
    await vi.waitFor(() => expect(w.notices).toHaveLength(1), CHECK_SETTLES);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawn);

    // Drain the serialized diagnostic queue through a distinct identity. An
    // immediate negative assertion after reuse would race a duplicate check.
    const fence = path.join(path.dirname(w.first), 'fence.exe');
    writeFileSync(fence, 'MZ synthetic fence');
    w.configured.cmd = fence;
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 'fence', pin: 'take' }, spawn);
    await vi.waitFor(() => {
      expect(w.records.some(record => record.physical === fence)).toBe(true);
      expect(w.notices.length).toBeGreaterThanOrEqual(2);
    }, CHECK_SETTLES);
    expect(probes).toEqual([{ executable: w.first, shell: false }, { executable: fence, shell: false }]);
    expect(w.records.filter(record => record.physical === w.first)).toEqual([expect.objectContaining({ digest: first.pin.closureDigest, result: 'problem' })]);
    expect(w.notices).toHaveLength(2);

    w.configured.cmd = w.first;
    writeFileSync(w.first, 'MZ changed synthetic bytes');
    const updated = await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawn);
    expect(updated.pin.closureDigest).not.toBe(first.pin.closureDigest);
    await vi.waitFor(() => expect(w.notices).toHaveLength(3), CHECK_SETTLES);
    expect(probes).toEqual([{ executable: w.first, shell: false }, { executable: fence, shell: false }, { executable: w.first, shell: false }]);
    expect(w.records.filter(record => record.physical === w.first).map(record => record.digest)).toEqual([first.pin.closureDigest, updated.pin.closureDigest]);
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it('does not spawn another idle diagnostic after an unconfirmed stop, even for changed bytes', async () => {
    const w = world(true);
    stopUnconfirmed = true;
    const spawn = vi.fn(async () => ({}) as never);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawn);
    await vi.waitFor(() => expect(w.notices).toHaveLength(1), CHECK_SETTLES);
    writeFileSync(w.first, 'MZ next bytes');
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'reuse' }, spawn);
    await vi.waitFor(() => expect(w.notices).toHaveLength(2), CHECK_SETTLES);
    expect(probes).toHaveLength(1);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});

describe('Codex startup diagnostics through the host wiring', () => {
  it('runs an explicit recheck only after the earlier probe tree is confirmed ended', async () => {
    const w = world(true, process.platform);
    const facts = await w.host.facts('codex-cli', w.first);
    const check = (recheck: boolean) => w.host.diagnose('codex-cli', w.first, facts.closure!,
      { executable: w.first, shell: false }, recheck);
    stopUnconfirmed = true;
    const ended = vi.fn(() => false);
    confirmStopped = ended;
    await check(false);
    stopUnconfirmed = false;
    expect(await check(true)).toMatchObject({
      blockedByEarlierProbe: true, detail: 'An earlier check may still be running. Check again after it stops.',
    });
    expect(probes).toHaveLength(1);
    expect(w.records).toHaveLength(1);
    ended.mockReturnValue(true);
    expect(await check(true)).toMatchObject({ result: 'pass', measuredVersion: '0.175.0' });
    expect(probes).toHaveLength(2);
    expect(ended).toHaveBeenCalledTimes(2);
  });

  it('lets an explicit Codex recheck run after an early exit and keeps idle probes held', async () => {
    const w = world(true, process.platform);
    const check = async (recheck: boolean) => {
      const facts = await w.host.facts('codex-cli', w.first);
      return w.host.diagnose('codex-cli', w.first, facts.closure!, { executable: w.first, shell: false }, recheck);
    };
    startupFailure = 'fixture startup error';
    endedBeforeStop = true;
    expect(await check(false)).toMatchObject({ failureCategory: 'codex-startup' });
    startupFailure = undefined;
    writeFileSync(w.first, 'MZ next bytes');
    expect(await check(false)).toMatchObject({ detail: expect.stringContaining('Idle check unavailable') });
    expect(probes).toHaveLength(1);
    expect(await check(true)).toMatchObject({ result: 'pass', measuredVersion: '0.175.0' });
    expect(probes).toHaveLength(2);
    writeFileSync(w.first, 'MZ further bytes');
    expect(await check(false)).toMatchObject({ detail: expect.stringContaining('Idle check unavailable') });
    expect(probes).toHaveLength(2);
  });

  it('keeps an explicit recheck blocked when the earlier stop is unknown and gives a reload step', async () => {
    const w = world(true, process.platform);
    const facts = await w.host.facts('codex-cli', w.first);
    const check = (recheck: boolean) => w.host.diagnose('codex-cli', w.first, facts.closure!,
      { executable: w.first, shell: false }, recheck);
    stopUnconfirmed = true;
    await check(false);
    stopUnconfirmed = false;
    expect(await check(true)).toMatchObject({ blockedByEarlierProbe: true,
      detail: 'UnodeAi could not verify that the earlier check stopped. Reload the window before checking again.' });
    expect(probes).toHaveLength(1);
    expect(w.records).toHaveLength(1);
  });

  it('publishes the failed Codex startup reason for the checked program without refusing its start', async () => {
    const w = world(true, process.platform);
    startupFailure = 'Codex CLI 0.169.0 could not start: config.toml:220:23: unknown configuration field computer_use.windows.always_allowed_app_ids\n'
      + 'Fix the problem it names, or choose another Codex CLI in Settings \u2192 Providers \u2192 Codex CLI \u2192 Choose program\u2026';
    const spawn = vi.fn(async () => ({}) as never);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawn);
    await vi.waitFor(() => expect(w.notices).toEqual([
      'Codex CLI could not start. Open Settings \u2192 Providers \u2192 Codex CLI and press Check.',
    ]), CHECK_SETTLES);
    expect(w.host.codexStartupDiagnostic(w.first)?.startupFailure).toBe(startupFailure);
    expect(w.records[0]).toMatchObject({ version: '0.169.0', result: 'problem', failureCategory: 'codex-startup' });
    expect(w.records[0]).not.toHaveProperty('startupFailure');
    expect(JSON.stringify(w.records[0])).not.toContain(startupFailure);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(w.host.codexStartupDiagnostic(w.second)).toBeUndefined();
    writeFileSync(w.first, 'MZ different synthetic Codex contents');
    expect(w.host.codexStartupDiagnostic(w.first)).toBeUndefined();
  });

  it('clears the stored startup failure for the ready program after an earlier probe settles', async () => {
    const w = world(true, process.platform);
    let releaseProbe!: () => void;
    probeWait = new Promise<void>(resolve => { releaseProbe = resolve; });
    startupFailure = 'Codex CLI 0.169.0 could not start: config.toml: bad field';
    const spawn = vi.fn(async () => ({}) as never);
    await w.host.resolver.start({ provider: 'codex-cli', sessionId: 's1', pin: 'take' }, spawn);
    await vi.waitFor(() => expect(probes).toHaveLength(1), CHECK_SETTLES);
    const stamp = cliProgramStamp(w.first);
    const clearing = stamp && w.host.clearCodexStartupFailure(stamp);
    releaseProbe();
    expect(stamp).toBeDefined();
    await clearing;
    expect(w.records).toHaveLength(2);
    expect(w.records[0].failureCategory).toBe('codex-startup');
    expect(w.records[0]).not.toHaveProperty('startupFailure');
    expect(w.records[1]).toEqual({ ...w.records[0], failureCategory: undefined });
    expect(w.host.codexStartupDiagnostic(w.first)?.startupFailure).toBeUndefined();
  });

  it('ignores raw startup failure text loaded from older diagnostics', () => {
    const w = world(true, process.platform, physical => [{
      provider: 'codex-cli', physical, digest: '0'.repeat(64), checkedAt: new Date().toISOString(),
      detail: 'Idle check failed', result: 'problem', programStamp: cliProgramStamp(physical), startupFailure: 'private config text',
    }]);
    expect(w.host.codexStartupDiagnostic(w.first)).toMatchObject({ result: 'problem' });
    expect(w.host.codexStartupDiagnostic(w.first)).not.toHaveProperty('startupFailure');
  });
});
