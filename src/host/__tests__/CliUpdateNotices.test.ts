import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliLatestVersionUrl } from '../../backend/cliRuntime';
import { createCliVersionMetadataTransport, createMetadataTransport } from '../MetadataTransport';
import {
  CHECK_FOR_CLI_UPDATES, CliUpdateNoticeStore, checkCliUpdateNotice, cliUpdateNoticesOn, DECLINE_CLI_UPDATES,
  knownCliVersion, setCliUpdateNotices, SKIP_CLI_VERSION, UPDATE_CLI,
} from '../CliUpdateNotices';

const day = 24 * 60 * 60 * 1000;
let root: string;
let store: CliUpdateNoticeStore;
let time: number;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'unode-cli-notice-'));
  store = new CliUpdateNoticeStore(root);
  time = Date.now();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

function fixture() {
  const request = {
    program: 'own-codex', label: 'Codex', managed: false, version: '0.163.0',
    current: vi.fn(() => true),
    permission: vi.fn<() => 'allowed' | 'ask' | 'blocked'>(() => 'allowed'),
    ask: vi.fn<() => Promise<string | undefined>>(async () => undefined),
    latest: vi.fn(async (allowed: () => boolean) => allowed() ? '0.170.0' : undefined),
    announce: vi.fn<(message: string) => Promise<string | undefined>>(async () => undefined),
    changed: vi.fn(),
    update: vi.fn(async () => {}),
  };
  return { request, run: (repo = store) => checkCliUpdateNotice(repo, request, () => time) };
}

describe('CLI update notices', () => {
  it('does not look up versions without consent and remembers No thanks across windows', async () => {
    const { request, run } = fixture();
    request.permission.mockReturnValue('ask');
    request.ask.mockResolvedValue(DECLINE_CLI_UPDATES);
    await run();
    expect(request.latest).not.toHaveBeenCalled();
    time += 8 * day;
    await run(new CliUpdateNoticeStore(root));
    expect(request.ask).toHaveBeenCalledTimes(1);
    expect(request.latest).not.toHaveBeenCalled();
  });

  it('checks only after Yes and uses the saved choice in another window', async () => {
    const { request, run } = fixture();
    request.permission.mockReturnValue('ask');
    const reply = Promise.withResolvers<string>();
    request.ask.mockReturnValue(reply.promise);
    const pending = run();
    await vi.waitFor(() => expect(request.ask).toHaveBeenCalledOnce());
    expect(request.latest).not.toHaveBeenCalled();
    expect(await run(new CliUpdateNoticeStore(root))).toBeUndefined();
    reply.resolve(CHECK_FOR_CLI_UPDATES);
    await pending;
    expect(request.latest).toHaveBeenCalledOnce();
    time += day;
    await run(new CliUpdateNoticeStore(root));
    expect(request.ask).toHaveBeenCalledOnce();
    expect(request.latest).toHaveBeenCalledTimes(2);
  });

  it('reserves a dismissed question for seven days across windows', async () => {
    const { request, run } = fixture();
    request.permission.mockReturnValue('ask');
    await run();
    time += 7 * day - 1;
    await run(new CliUpdateNoticeStore(root));
    expect(request.ask).toHaveBeenCalledOnce();
    time++;
    await run();
    expect(request.ask).toHaveBeenCalledTimes(2);
    expect(request.latest).not.toHaveBeenCalled();
  });

  it('reserves at most one lookup per program every 24 hours across windows', async () => {
    const first = fixture();
    const second = fixture();
    const other = fixture();
    other.request.program = 'claude';
    await Promise.all([first.run(), second.run(new CliUpdateNoticeStore(root)), other.run()]);
    expect(first.request.latest.mock.calls.length + second.request.latest.mock.calls.length).toBe(1);
    expect(other.request.latest).toHaveBeenCalledOnce();
    time += day - 1;
    await second.run();
    expect(first.request.latest.mock.calls.length + second.request.latest.mock.calls.length).toBe(1);
    time++;
    await second.run();
    expect(first.request.latest.mock.calls.length + second.request.latest.mock.calls.length).toBe(2);
  });

  it('uses the exact nonmodal message and waits seven days before showing another notice', async () => {
    const { request, run } = fixture();
    await run();
    expect(request.announce).toHaveBeenCalledExactlyOnceWith('Codex 0.170.0 is available. You have 0.163.0.');
    expect(request.ask).not.toHaveBeenCalled();
    time += 7 * day - 1;
    await run(new CliUpdateNoticeStore(root));
    expect(request.latest).toHaveBeenCalledTimes(2);
    expect(request.announce).toHaveBeenCalledOnce();
    time++;
    // A lookup happened just before the weekly cutoff, so the next daily slot is the next chance.
    time += day;
    await run();
    expect(request.announce).toHaveBeenCalledTimes(2);
  });

  it('skips that version after the cooldown and can announce the next one', async () => {
    const { request, run } = fixture();
    request.announce.mockResolvedValueOnce(SKIP_CLI_VERSION);
    await run();
    time += 7 * day;
    await run(new CliUpdateNoticeStore(root));
    expect(request.announce).toHaveBeenCalledOnce();
    request.latest.mockResolvedValue('0.171.0');
    time += day;
    await run();
    expect(request.announce).toHaveBeenLastCalledWith('Codex 0.171.0 is available. You have 0.163.0.');
  });

  it('honors the shared off switch even with a grant, including a check already in flight', async () => {
    const { request, run } = fixture();
    const lookup = Promise.withResolvers<string>();
    request.latest.mockReturnValueOnce(lookup.promise);
    const pending = run();
    await vi.waitFor(() => expect(request.latest).toHaveBeenCalledOnce());
    await new CliUpdateNoticeStore(root).change(state => { state.enabled = false; return true; });
    lookup.resolve('0.170.0');
    await pending;
    time += 7 * day;
    await run();
    expect(request.latest).toHaveBeenCalledOnce();
    expect(request.announce).not.toHaveBeenCalled();
  });

  it('shows No thanks as off, keeps it off after a later host grant, and takes turning it on as the yes', async () => {
    const { request, run } = fixture();
    request.permission.mockReturnValue('ask');
    request.ask.mockResolvedValue(DECLINE_CLI_UPDATES);
    expect(cliUpdateNoticesOn(store.read())).toBe(true);
    await run();
    expect(cliUpdateNoticesOn(store.read())).toBe(false);
    request.permission.mockReturnValue('allowed');
    await run();
    expect(request.latest).not.toHaveBeenCalled();
    request.permission.mockReturnValue('ask');
    await store.change(state => { setCliUpdateNotices(state, true); return true; });
    expect(cliUpdateNoticesOn(store.read())).toBe(true);
    await run();
    expect(request.ask).toHaveBeenCalledOnce();
    expect(request.latest).toHaveBeenCalledOnce();
  });

  it('does not lift a declined registry when the checkbox is turned on', async () => {
    const { request, run } = fixture();
    await store.change(state => { state.hostBlocked = true; setCliUpdateNotices(state, true); return true; });
    await run();
    expect(request.latest).not.toHaveBeenCalled();
  });

  it.each(['blocked', 'managed without enrollment', 'revoked', 'unknown version', 'changed program'])(
    'keeps background work quiet for %s', async kind => {
      const { request, run } = fixture();
      if (kind === 'blocked') request.permission.mockReturnValue('blocked');
      if (kind === 'managed without enrollment') {
        request.managed = true;
        request.permission.mockReturnValue('ask');
      }
      if (kind === 'revoked') await store.change(state => { state.hostBlocked = true; state.choice = 'yes'; return true; });
      if (kind === 'unknown version') request.version = 'unknown 0.163.0 /private/fixture';
      if (kind === 'changed program') request.current.mockReturnValue(false);
      await run();
      expect(request.ask).not.toHaveBeenCalled();
      expect(request.latest).not.toHaveBeenCalled();
      expect(request.announce).not.toHaveBeenCalled();
    });

  it('rechecks the program before acting on Update', async () => {
    const { request, run } = fixture();
    request.announce.mockImplementationOnce(async () => {
      request.current.mockReturnValue(false);
      return UPDATE_CLI;
    });
    await run();
    expect(request.changed).toHaveBeenCalledOnce();
    expect(request.update).not.toHaveBeenCalled();
    time += 7 * day;
    request.current.mockReturnValue(true);
    request.announce.mockResolvedValue(UPDATE_CLI);
    await run();
    expect(request.update).toHaveBeenCalledOnce();
  });
});

describe('update-only registry transport', () => {
  it('allows only the two fixed HTTPS URLs without credentials or redirect, and gives other metadata no grant', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const versionFetch = createCliVersionMetadataTransport(() => true);
    const metadataFetch = createMetadataTransport(() => false);
    const codex = cliLatestVersionUrl('codex-cli');
    const claude = cliLatestVersionUrl('claude-cli');
    await versionFetch(codex, { headers: { Authorization: 'example' } });
    await versionFetch(claude);
    expect(fetch.mock.calls).toEqual([
      [codex, expect.objectContaining({ headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'manual' })],
      [claude, expect.objectContaining({ headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'manual' })],
    ]);
    for (const url of [codex + '?extra=1', codex.replace('https:', 'http:'), codex.replace('/latest', '/0.170.0'),
      'https://registry.npmjs.org/other/latest']) {
      await expect(versionFetch(url)).rejects.toThrow('no request was made');
    }
    await expect(metadataFetch(codex)).rejects.toThrow('no request was made');
    await expect(createCliVersionMetadataTransport(() => false)(codex)).rejects.toThrow('no request was made');
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: claude } }));
    await expect(versionFetch(codex)).rejects.toThrow('redirect');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('uses the first source that names a real version and skips a placeholder', () => {
    expect(knownCliVersion('not-yet-checked', undefined, '2.1.357')).toBe('2.1.357');
    expect(knownCliVersion('2.1.360', '2.1.357')).toBe('2.1.360');
    expect(knownCliVersion('not-yet-checked', undefined, 'Claude Code 2')).toBeUndefined();
  });
});
