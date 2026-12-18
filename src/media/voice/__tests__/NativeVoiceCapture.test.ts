import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LivePcmPacketizer } from '../LivePcmPacketizer';
import { NativeVoiceCapture } from '../platform/win32-x64/NativeVoiceCapture';
import { verifiedNativeModule, verifiedRunner } from '../platform/win32-x64/VoiceNativeIntegrity';
import { runVoiceCaptureChild, type NativeModule } from '../platform/win32-x64/VoiceCaptureChild';
import { VoiceCaptureProtocol, voiceControlFrame } from '../VoiceCaptureProtocol';
import { VOICE_NATIVE_PIN } from '../platform/win32-x64/VoiceNativePin';

const id = '12345678-1234-1234-1234-123456789abc';
const ready = () => frame(1, Buffer.from(id));
function frame(type: number, payload = Buffer.alloc(0)) {
  const result = Buffer.alloc(5 + payload.length);
  result[0] = type; result.writeUInt32LE(payload.length, 1); payload.copy(result, 5);
  return result;
}
class FakeChild extends EventEmitter {
  readonly pid = 12345;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly controls: Buffer[] = [];
  constructor() { super(); this.stdin.on('data', chunk => this.controls.push(Buffer.from(chunk))); }
  exit(code = 0) { this.emit('exit', code, null); }
  close(code = 0) { this.emit('close', code, null); }
  send(...frames: Buffer[]) { this.stdout.write(Buffer.concat(frames)); }
}
function harness(observed = true) {
  const child = new FakeChild();
  const spawn = vi.fn(() => child);
  const verify = vi.fn(() => join('fixture', 'not-a-real-module.node'));
  const runner = vi.fn(() => join('fixture', 'fixed-runner.js'));
  const terminate = vi.fn(async () => ({ status: observed ? 'confirmed-stopped' : 'unknown', detail: 'fixture' }));
  const adapter = new NativeVoiceCapture('fixture', { spawn, verify, runner, terminate } as never);
  const abort = new AbortController();
  const events = { ready: vi.fn(), ended: vi.fn(), pcm: vi.fn<(pcm: Buffer) => void>() };
  const start = () => adapter.start({ sessionId: id, maxSamples: 10, maxBytes: 20, maxMs: 1000, signal: abort.signal }, events);
  const open = async () => { const promise = start(); child.send(ready()); const session = await promise; await Promise.resolve(); return session; };
  const startStream = () => adapter.startStream({ sessionId: id, maxSamples: 10, maxBytes: 20, maxMs: 1000, signal: abort.signal }, events);
  const openStream = async () => { const promise = startStream(); child.send(ready()); const session = await promise; await Promise.resolve(); return session; };
  return { adapter, child, spawn, verify, runner, terminate, abort, events, start, open, startStream, openStream };
}
afterEach(() => vi.useRealTimers());

describe('native voice adapter (injected child only)', () => {
  it('isolates the native require in a fixed child with no shell or inherited secrets', async () => {
    const h = harness();
    expect(await h.adapter.availability()).toEqual({ supported: true });
    expect(h.spawn).not.toHaveBeenCalled();
    const session = await h.open();
    expect(h.spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [join('fixture', 'fixed-runner.js'), id, '10', '20', '1000', String(process.pid)],
      expect.objectContaining({ shell: false, detached: false, windowsHide: true, cwd: 'fixture', stdio: ['pipe', 'pipe', 'pipe'] }));
    const options = h.spawn.mock.calls[0][2] as unknown as { env: object };
    expect(Object.keys(options.env).sort()).toEqual(['ELECTRON_RUN_AS_NODE', 'SystemRoot', 'WINDIR'].sort());
    expect(h.events.ready).toHaveBeenCalledOnce();
    const cancelled = session.cancel(); h.child.exit(14); h.child.close(14); await cancelled;
  });

  it('waits for Ready then Released and both exit and pipe close before returning audio', async () => {
    const h = harness();
    const start = h.start(); let started = false;
    void start.then(() => { started = true; });
    await Promise.resolve(); expect(started).toBe(false);
    h.child.send(ready()); const session = await start;
    const stop = session.stop(); let resolved = false; void stop.then(() => { resolved = true; });
    h.child.send(frame(2, Buffer.from([1, 0, 2, 0])), frame(3));
    await Promise.resolve(); expect(resolved).toBe(false);
    h.child.exit(); await Promise.resolve(); await Promise.resolve(); expect(resolved).toBe(false);
    h.child.close(); expect(await stop).toMatchObject({ samples: 2 });
  });

  it('allows graceful Stop but forces after 750 ms', async () => {
    vi.useFakeTimers();
    const h = harness(); const session = await h.open();
    const stop = session.stop();
    await vi.advanceTimersByTimeAsync(749);
    expect(h.terminate).not.toHaveBeenCalled();
    h.child.send(frame(2, Buffer.from([1, 0])), frame(3)); h.child.exit(); h.child.close();
    expect(await stop).toMatchObject({ samples: 1 });
    const hung = harness(); const hungSession = await hung.open();
    const result = hungSession.stop().catch(e => e);
    await vi.advanceTimersByTimeAsync(749);
    expect(hung.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.terminate).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ code: 'protocol-invalid' });
  });

  it('holds capped audio and notifies cap before settling a concurrent Stop', async () => {
    const h = harness(); const session = await h.open();
    const stop = session.stop();
    h.child.send(frame(2, Buffer.from([1, 0])), frame(7), frame(3)); h.child.exit(); h.child.close();
    const result = await stop;
    expect(h.events.ended).toHaveBeenCalledWith('cap'); expect(result.samples).toBe(1); result.wav.fill(0);
  });

  it('cancels a late start and terminates a hung child instead of returning a session', async () => {
    vi.useFakeTimers();
    const h = harness(); const result = h.start().catch(e => e);
    h.abort.abort();
    expect(h.child.controls.some(c => c[0] === 5)).toBe(true);
    h.child.send(ready());
    await vi.advanceTimersByTimeAsync(750);
    expect(h.terminate).toHaveBeenCalledOnce();
    expect(await result).toMatchObject({ code: 'cancelled' });
    expect(h.events.ready).not.toHaveBeenCalled();
  });

  it.each(['receipt', 'exit'])('recovers from a late %s after cancellation without opening a second owner', async proof => {
    vi.useFakeTimers();
    const h = harness(false); const session = await h.open();
    const cancelling = session.cancel();
    expect(session.cancel()).toBe(cancelling);
    const result = cancelling.catch(e => e);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.terminate).toHaveBeenCalledOnce();
    expect(await h.adapter.availability()).toMatchObject({ supported: false });
    await expect(h.start()).rejects.toBeInstanceOf(Error);
    expect(h.spawn).toHaveBeenCalledOnce();
    h.adapter.reobserveRelease('obsolete');
    expect(h.terminate).toHaveBeenCalledOnce();
    h.adapter.reobserveRelease(id);
    await vi.advanceTimersByTimeAsync(120000);
    expect(h.terminate).toHaveBeenCalledTimes(2);
    if (proof === 'receipt') h.child.send(frame(3)); else h.child.exit(14);
    expect(await result).toBeUndefined();
    expect(await h.adapter.availability()).toEqual({ supported: true });
  });

  it('does not release a new child when an obsolete owner exits after its receipt', async () => {
    const h = harness(false); const session = await h.open();
    const cancel = session.cancel();
    h.child.send(frame(3)); await cancel;
    const replacement = new FakeChild();
    h.spawn.mockReturnValueOnce(replacement);
    const opened = h.adapter.start({ sessionId: '12345678-1234-1234-1234-123456789000', maxSamples: 10, maxBytes: 20, maxMs: 1000, signal: new AbortController().signal }, h.events);
    replacement.send(frame(1, Buffer.from('12345678-1234-1234-1234-123456789000')));
    const next = await opened;
    h.child.exit(14); h.child.close(14);
    expect(await h.adapter.availability()).toMatchObject({ supported: false });
    const stopped = next.cancel(); replacement.exit(14); await stopped;
    expect(await h.adapter.availability()).toEqual({ supported: true });
  });
  it('does not treat pipe close as release proof', async () => {
    vi.useFakeTimers();
    const h = harness(false); const session = await h.open();
    let settled = false;
    const cancel = session.cancel().then(() => { settled = true; }, () => {});
    h.child.close(14);
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(false);
    expect(await h.adapter.availability()).toMatchObject({ supported: false });
    h.child.exit(14);
    await cancel;
    expect(settled).toBe(true);
  });

  it('keeps capture busy when stopping the process tree throws until child exit is observed', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.terminate.mockRejectedValue(new Error('Could not observe process tree'));
    const session = await h.open();
    let released = false;
    const cancel = session.cancel().then(() => { released = true; });
    await vi.advanceTimersByTimeAsync(750);
    expect(h.terminate).toHaveBeenCalledOnce();
    expect(released).toBe(false);
    expect(await h.adapter.availability()).toEqual({ supported: false, reason: 'Voice input is busy.' });
    h.child.exit(14);
    await cancel;
    expect(await h.adapter.availability()).toEqual({ supported: true });
  });

  it('reports typed startup denial and never returns a result after a crash or malformed frame', async () => {
    const a = harness(); const pending = a.start().catch(e => e);
    a.child.exit(10); a.child.close(10);
    expect(await pending).toMatchObject({ code: 'permission-denied' });
    const b = harness(); const session = await b.open();
    const stop = session.stop().catch(e => e); b.child.send(frame(2, Buffer.from([1, 0])), frame(3)); b.child.exit(13); b.child.close(13);
    expect(await stop).toMatchObject({ code: 'protocol-invalid' });
    const c = harness(); const bad = c.start().catch(e => e); c.child.send(frame(1, Buffer.alloc(36)));
    expect(await bad).toMatchObject({ code: 'protocol-invalid' }); expect(c.terminate).toHaveBeenCalledOnce();
  });
});

describe('native streaming adapter (injected child only)', () => {
  it('installs sink before coalesced Ready+PCM, waits for release/EOF, and returns only samples', async () => {
    const h = harness();
    const copies: Buffer[] = [];
    h.events.pcm.mockImplementation(pcm => copies.push(Buffer.from(pcm)));
    const pending = h.startStream();
    h.child.send(ready(), frame(2, Buffer.from([1, 2, 3, 4])));
    expect(copies).toEqual([Buffer.from([1, 2, 3, 4])]);
    expect(h.events.ready).not.toHaveBeenCalled();
    expect(h.events.pcm.mock.calls[0][0]).toEqual(Buffer.alloc(4));
    const session = await pending;
    const stop = session.stop();
    let settled = false;
    void stop.then(() => { settled = true; });
    h.child.send(frame(2, Buffer.from([5, 6])), frame(3));
    await Promise.resolve();
    expect(settled).toBe(false);
    h.child.exit();
    await Promise.resolve();
    expect(settled).toBe(false);
    h.child.close();
    expect(await stop).toEqual({ samples: 3 });
    expect(copies).toEqual([Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6])]);
    h.child.send(frame(2, Buffer.from([7, 8])));
    expect(h.events.pcm).toHaveBeenCalledTimes(2);
  });

  it('flushes the packetizer tail only after release-confirming stop', async () => {
    const h = harness();
    const packets: Buffer[] = [];
    const packetizer = new LivePcmPacketizer(pcm => packets.push(Buffer.from(pcm)));
    h.events.pcm.mockImplementation(pcm => packetizer.push(pcm));
    const pending = h.startStream();
    h.child.send(ready(), frame(2, Buffer.from([1, 0, 2, 0, 3, 0])));
    const session = await pending;
    const stop = session.stop().then(result => { packetizer.finish(); return result; });
    h.child.send(frame(3)); h.child.exit();
    await Promise.resolve();
    expect(packets).toEqual([]);
    h.child.close();
    expect(await stop).toEqual({ samples: 3 });
    expect(packets.map(p => p.length)).toEqual([8]);
  });

  it('rejects opening if the coalesced sink throws, and suppresses PCM when the sink aborts', async () => {
    const h = harness();
    h.events.pcm.mockImplementation(() => { throw new Error('sink'); });
    const pending = h.startStream().catch(e => e);
    h.child.send(ready(), frame(2, Buffer.from([1, 2])));
    expect(await pending).toMatchObject({ code: 'protocol-invalid' });
    expect(h.events.ready).not.toHaveBeenCalled();
    expect(h.terminate).toHaveBeenCalledOnce();
    const aborted = harness();
    aborted.events.pcm.mockImplementation(() => aborted.abort.abort());
    const start = aborted.startStream().catch(e => e);
    aborted.child.send(ready(), frame(2, Buffer.from([1, 2])), frame(2, Buffer.from([3, 4])), frame(3));
    expect(await start).toMatchObject({ code: 'cancelled' });
    expect(aborted.events.pcm).toHaveBeenCalledOnce();
    expect(aborted.events.ready).not.toHaveBeenCalled();
  });

  it('accepts empty release and clean cap, with no batch WAV or upload prompt', async () => {
    const empty = harness(); const session = await empty.openStream();
    const stop = session.stop(); empty.child.send(frame(3)); empty.child.exit(); empty.child.close();
    expect(await stop).toEqual({ samples: 0 });
    expect(empty.events.pcm).not.toHaveBeenCalled();
    const h = harness(); const capped = h.startStream();
    h.child.send(ready(), frame(2, Buffer.alloc(20)), frame(7), frame(3)); h.child.exit(); h.child.close();
    const cappedSession = await capped;
    expect(await cappedSession.stop()).toEqual({ samples: 10 });
    expect(h.events.ended).toHaveBeenCalledExactlyOnceWith('cap');
  });

  it('suppresses PCM after abort during pending opening and holds owner until exact release', async () => {
    vi.useFakeTimers();
    const h = harness(false);
    const pending = h.startStream().catch(e => e);
    h.abort.abort();
    h.child.send(ready(), frame(2, Buffer.from([1, 2])));
    expect(h.events.pcm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(750);
    expect(h.terminate).toHaveBeenCalledOnce();
    expect(await h.adapter.availability()).toMatchObject({ supported: false });
    const second = h.adapter.startStream({ sessionId: id, maxSamples: 10, maxBytes: 20, maxMs: 1000, signal: new AbortController().signal }, h.events).catch(e => e);
    expect(h.spawn).toHaveBeenCalledOnce();
    expect(await second).toMatchObject({ code: 'cancelled' });
    h.adapter.reobserveRelease(id);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.terminate).toHaveBeenCalledTimes(2);
    h.child.send(frame(3));
    expect(await pending).toMatchObject({ code: 'cancelled' });
    expect(h.events.ready).not.toHaveBeenCalled();
    expect(await h.adapter.availability()).toEqual({ supported: true });
  });

  it('renews lease; cancels a running stream and ignores late PCM until release', async () => {
    vi.useFakeTimers();
    const h = harness(); const session = await h.openStream();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.child.controls.map(c => c[0])).toContain(6);
    h.child.send(frame(2, Buffer.from([1, 2])));
    const cancel = session.cancel();
    h.child.send(frame(2, Buffer.from([3, 4])), frame(3));
    await cancel;
    expect(h.events.pcm).toHaveBeenCalledOnce();
    await expect(session.stop()).rejects.toMatchObject({ code: 'cancelled' });
  });

  it.each(['sink', 'late', 'lost', 'missing-release', 'overflow'])('rejects %s instead of finalizing partial capture', async reason => {
    const h = harness();
    const session = await h.openStream();
    const result = session.stop().catch(e => e);
    if (reason === 'sink') h.events.pcm.mockImplementation(() => { throw new Error('sink'); });
    h.child.send(frame(2, Buffer.from([1, 2])));
    if (reason === 'late') h.child.send(frame(3), frame(2, Buffer.from([3, 4])));
    if (reason === 'overflow') h.child.send(frame(2, Buffer.alloc(20)));
    if (reason === 'lost') h.child.exit(12); else h.child.exit();
    h.child.close(reason === 'lost' ? 12 : 0);
    expect(await result).toMatchObject({ code: reason === 'lost' ? 'device-lost' : 'protocol-invalid' });
    expect(h.events.pcm).toHaveBeenCalledOnce();
    expect(h.events.ended).toHaveBeenCalledExactlyOnceWith(reason === 'lost' ? 'device-lost' : 'failed');
  });

  it('notifies stream failure before release proof and blocks late PCM while owner observation continues', async () => {
    vi.useFakeTimers();
    const h = harness(false); const session = await h.openStream();
    const result = session.stop().catch(e => e);
    await vi.advanceTimersByTimeAsync(750);
    expect(h.events.ended).toHaveBeenCalledExactlyOnceWith('failed');
    expect(await h.adapter.availability()).toMatchObject({ supported: false });
    h.child.send(frame(2, Buffer.from([1, 2])));
    expect(h.events.pcm).not.toHaveBeenCalled();
    h.child.send(frame(3));
    expect(await result).toMatchObject({ code: 'protocol-invalid' });
    expect(h.events.ended).toHaveBeenCalledOnce();
  });

  it('does not resolve clean stream stop from pipe close alone', async () => {
    vi.useFakeTimers();
    const h = harness(false); const session = await h.openStream();
    const result = session.stop().catch(e => e);
    h.child.close();
    await vi.advanceTimersByTimeAsync(750);
    expect(await h.adapter.availability()).toMatchObject({ supported: false });
    h.child.exit();
    expect(await result).toMatchObject({ code: 'protocol-invalid' });
  });
});

describe('native artifact integrity', () => {
  it('accepts a linked installation parent but refuses a link inside resources/voice', () => {
    const temp = mkdtempSync(join(tmpdir(), 'voice-linked-root-'));
    try {
      const parent = join(temp, 'physical');
      const root = join(parent, 'extension');
      const module = join(root, VOICE_NATIVE_PIN.path);
      const runner = join(root, 'out/media/voice/VoiceCaptureChild.js');
      mkdirSync(dirname(module), { recursive: true });
      mkdirSync(dirname(runner), { recursive: true });
      copyFileSync(resolve(VOICE_NATIVE_PIN.path), module);
      copyFileSync(resolve('resources/voice/manifest.json'), join(root, 'resources/voice/manifest.json'));
      writeFileSync(runner, 'fixture');
      const linkedParent = join(temp, 'linked');
      symlinkSync(parent, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
      const linkedRoot = join(linkedParent, 'extension');
      expect(verifiedNativeModule(linkedRoot)).toBe(realpathSync(module));
      expect(verifiedRunner(linkedRoot)).toBe(realpathSync(runner));

      const nativeDir = dirname(module);
      const moved = join(temp, 'moved-native');
      renameSync(nativeDir, moved);
      symlinkSync(moved, nativeDir, process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => verifiedNativeModule(linkedRoot)).toThrow();
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('accepts only fixed pinned module bytes and refuses same-size tampering and alternate paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'voice-pin-'));
    try {
      const module = join(root, VOICE_NATIVE_PIN.path);
      const manifest = join(root, 'resources/voice/manifest.json');
      mkdirSync(dirname(module), { recursive: true });
      copyFileSync(resolve(VOICE_NATIVE_PIN.path), module);
      copyFileSync(resolve('resources/voice/manifest.json'), manifest);
      expect(verifiedNativeModule(root)).toBe(realpathSync(module));
      const bytes = readFileSync(module); bytes[0] ^= 1; writeFileSync(module, bytes);
      expect(() => verifiedNativeModule(root)).toThrow();
      copyFileSync(resolve(VOICE_NATIVE_PIN.path), join(root, 'audio-capture.node'));
      rmSync(module);
      expect(() => verifiedNativeModule(root)).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('native child runner (injected fake module only)', () => {
  function child() {
    const stdin = new PassThrough(), stdout = new PassThrough();
    const frames: Buffer[] = [];
    stdout.on('data', bytes => frames.push(Buffer.from(bytes)));
    let callback!: Parameters<NativeModule['start']>[1];
    const addon = {
      start: vi.fn<NativeModule['start']>((_options, cb) => { callback = cb; }),
      stop: vi.fn(), cancel: vi.fn(), renewLease: vi.fn(),
    };
    const load = vi.fn(() => addon);
    const exit = vi.fn();
    const run = (argv = [id, '10', '20', '1000', '123']) =>
      runVoiceCaptureChild('fixture', argv, { platform: 'win32', arch: 'x64', parentPid: 123, stdin, stdout, load, exit });
    return { run, stdin, frames, addon, load, exit, emit: (...args: Parameters<Parameters<NativeModule['start']>[1]>) => callback(...args) };
  }
  it('validates fixed argv before load and serializes Ready PCM Cap Released after native terminal', () => {
    const invalid = child(); invalid.run([id, '10', '20', '1000', '456']);
    expect(invalid.load).not.toHaveBeenCalled(); expect(invalid.exit).toHaveBeenCalledWith(13);
    const h = child(); h.run(); expect(h.load).toHaveBeenCalledExactlyOnceWith('fixture');
    h.emit('ready'); const pcm = Buffer.from([1, 0, 2, 0]); h.emit('pcm', pcm);
    expect(pcm).toEqual(Buffer.alloc(4));
    const lease = voiceControlFrame('lease', id); h.stdin.write(lease.subarray(0, 3)); h.stdin.write(lease.subarray(3));
    expect(h.addon.renewLease).toHaveBeenCalledOnce();
    h.stdin.write(voiceControlFrame('stop', id)); expect(h.addon.stop).toHaveBeenCalledOnce();
    expect(h.exit).not.toHaveBeenCalled();
    h.emit('cap'); expect(h.exit).toHaveBeenCalledWith(0);
    const parser = new VoiceCaptureProtocol(id, 10); parser.push(Buffer.concat(h.frames));
    expect(parser.isCapped).toBe(true); expect(parser.finish().samples).toBe(2);
  });
  it('cancels wrong or malformed controls and emits Released for valid cancellation', () => {
    for (const input of [voiceControlFrame('stop', '12345678-1234-1234-1234-123456789000'), Buffer.from([6, 37, 0, 0, 0]), voiceControlFrame('cancel', id)]) {
      const expected = input[0] === 5 ? 14 : 13;
      const h = child(); h.run(); h.emit('ready'); h.stdin.write(input);
      expect(h.addon.cancel).toHaveBeenCalledOnce();
      h.emit('pcm', Buffer.from([1, 0])); h.emit('stop');
      expect(h.frames.map(f => f[0])).toEqual(expected === 14 ? [1, 3] : [1]);
      expect(h.exit).toHaveBeenCalledWith(expected);
    }
    const denied = child(); denied.run(); denied.emit('permission-denied');
    expect(denied.exit).toHaveBeenCalledWith(10); expect(denied.frames).toHaveLength(0);
  });
});
