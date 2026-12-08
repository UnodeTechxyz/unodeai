import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { terminateChildProcessTree, treeSeenStopped } from '../../../../backend/processTree';
import { VoiceCaptureError, type VoiceCaptureAdapter, type VoiceCaptureSession, type VoiceCaptureSpec } from '../../VoiceCaptureAdapter';
import { VoiceCaptureProtocol, voiceControlFrame } from '../../VoiceCaptureProtocol';
import { NATIVE_UNAVAILABLE, verifiedNativeModule, verifiedRunner } from './VoiceNativeIntegrity';

type Events = Parameters<VoiceCaptureAdapter['start']>[1];
type Audio = Awaited<ReturnType<VoiceCaptureSession['stop']>>;
type ErrorCode = VoiceCaptureError['code'];

interface Ports {
  spawn: typeof spawn;
  verify(root: string): string;
  runner(root: string): string;
  terminate: typeof terminateChildProcessTree;
}
const defaults: Ports = { spawn, verify: verifiedNativeModule, runner: verifiedRunner, terminate: terminateChildProcessTree };
const exitError = (code: number | null): ErrorCode => ({
  10: 'permission-denied', 11: 'device-unavailable', 12: 'device-lost', 14: 'cancelled',
} as Record<number, ErrorCode>)[code ?? -1] ?? 'protocol-invalid';

export class NativeVoiceCapture implements VoiceCaptureAdapter {
  private owner?: { id: string; observe(): void };
  reobserveRelease(sessionId: string): void {
    if (this.owner?.id === sessionId) this.owner.observe();
  }
  constructor(private readonly root: string, private readonly ports: Ports = defaults) {}
  async availability() {
    if (this.owner) return { supported: false as const, reason: 'Voice input is busy.' };
    try {
      this.ports.verify(this.root); this.ports.runner(this.root);
      return { supported: true as const };
    } catch { return { supported: false as const, reason: NATIVE_UNAVAILABLE }; }
  }
  start(spec: VoiceCaptureSpec, events: Events): Promise<VoiceCaptureSession> {
    if (this.owner || spec.signal.aborted) return Promise.reject(new VoiceCaptureError('cancelled'));
    let parser: VoiceCaptureProtocol, child: ChildProcessWithoutNullStreams;
    try {
      voiceControlFrame('lease', spec.sessionId);
      if (!Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 2 || spec.maxBytes > 1920000 ||
          !Number.isSafeInteger(spec.maxMs) || spec.maxMs < 1 || spec.maxMs > 60000) throw new Error('Invalid caps');
      parser = new VoiceCaptureProtocol(spec.sessionId, Math.min(spec.maxSamples, Math.floor(spec.maxBytes / 2)));
      this.ports.verify(this.root);
      const runner = this.ports.runner(this.root);
      child = this.ports.spawn(process.execPath, [runner, spec.sessionId, String(spec.maxSamples), String(spec.maxBytes), String(spec.maxMs), String(process.pid)], {
        cwd: this.root, shell: false, windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      }) as ChildProcessWithoutNullStreams;
    } catch { return Promise.reject(new VoiceCaptureError('device-unavailable')); }
    return new Promise<VoiceCaptureSession>((resolve, reject) => {
      let ready = false, readyNotified = false, closed = false, exited = false, done = false, cancelled = false;
      let failure: ErrorCode | undefined, audio: Audio | undefined, cap = false;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let forced: Promise<void> | undefined;
      const owner = { id: spec.sessionId, observe: () => force() };
      this.owner = owner;
      let stopRequested = false;
      let stopPromise: Promise<Audio> | undefined, cancelPromise: Promise<void> | undefined;
      let settle!: () => void;
      const completed = new Promise<void>(r => { settle = r; });
      const send = (command: 'stop' | 'cancel' | 'lease') => {
        if (closed || child.stdin.destroyed) return;
        if (child.stdin.writableLength > 1024) { fail('protocol-invalid'); return; }
        try { child.stdin.write(voiceControlFrame(command, spec.sessionId)); } catch { fail('protocol-invalid'); }
      };
      const clear = () => { clearTimeout(deadline); clearInterval(lease); spec.signal.removeEventListener('abort', abort); };
      const notify = () => {
        if (!readyNotified || cancelled) return;
        if (cap) { cap = false; events.ended('cap'); }
        else if (failure) events.ended(failure === 'device-lost' || failure === 'permission-denied' ? failure : 'failed');
      };
      const complete = () => {
        if (done) return;
        done = true; clear();
        if (this.owner === owner) this.owner = undefined;
        if (!ready) reject(new VoiceCaptureError(failure ?? 'protocol-invalid'));
        else notify();
        settle();
      };
      const force = () => {
        if (done || forced) return;
        if (parser.isReleased && !cancelled && !failure) return;
        failure ??= 'protocol-invalid';
        forced = (async () => {
          const outcome = await this.ports.terminate(child).catch(() => undefined);
          if (done) return;
          if (exited || (outcome && treeSeenStopped(outcome))) {
            parser.discard(); complete();
          }
        })().finally(() => { forced = undefined; });
      };
      const arm = (ms: number) => { clearTimeout(deadline); deadline = setTimeout(force, ms); };
      const fail = (reason: ErrorCode) => {
        if (done) return;
        failure ??= reason; parser.discard(); force();
      };
      const abort = () => { void session.cancel().catch(() => undefined); };
      const session: VoiceCaptureSession = {
        stop: () => stopPromise ??= (async () => {
          if (cancelled) throw new VoiceCaptureError('cancelled');
          if (!stopRequested && !done) { stopRequested = true; send('stop'); arm(750); }
          await completed;
          if (failure || cancelled || !audio) throw new VoiceCaptureError(failure ?? 'cancelled');
          const result = audio; audio = undefined; return result;
        })(),
        cancel: () => cancelPromise ??= (async () => {
          if (!cancelled) {
            cancelled = true; failure ??= 'cancelled'; parser.cancelAudio();
            audio?.wav.fill(0); audio = undefined;
            if (!done) {
              if (exited || parser.isReleased) { parser.discard(); complete(); }
              else { send('cancel'); if (!stopRequested) arm(750); }
            }
          }
          await completed;
        })(),
      };
      const lease = setInterval(() => { if (!cancelled && !stopRequested && !failure && !done) send('lease'); }, 1000);
      arm(10000);
      child.stdout.on('data', (chunk: Buffer) => {
        try {
          if (done) return;
          parser.push(chunk);
          if ((cancelled || failure) && parser.isReleased) { parser.discard(); complete(); return; }
          if (!cancelled && !failure && !ready && parser.isReady) {
            ready = true; clearTimeout(deadline);
            resolve(session);
            // The host's await assigns the session before a visible Recording event.
            queueMicrotask(() => { if (!cancelled) { readyNotified = true; events.ready(); if (done) notify(); } });
          }
        } catch { fail('protocol-invalid'); }
        finally { chunk.fill(0); }
      });
      child.stderr.on('data', (chunk: Buffer) => chunk.fill(0));
      child.stdin.on('error', () => { if (!exited && !cancelled) fail('protocol-invalid'); });
      child.stdout.on('error', () => fail('protocol-invalid'));
      child.on('error', () => { if (!child.pid) { failure = 'device-unavailable'; parser.discard(); complete(); } else fail('protocol-invalid'); });
      child.on('exit', () => {
        exited = true;
        if (cancelled || failure || closed) { parser.discard(); complete(); }
      });
      child.on('close', (code, signal) => {
        closed = true;
        if (done) return;
        if (!exited && child.pid && !parser.isReleased) { force(); return; }
        if (cancelled || failure || code !== 0 || signal) {
          failure ??= cancelled ? 'cancelled' : exitError(code);
          parser.discard();
        } else {
          try { audio = parser.finish(); cap = parser.isCapped; }
          catch { failure = 'protocol-invalid'; parser.discard(); }
        }
        complete();
      });
      spec.signal.addEventListener('abort', abort, { once: true });
      if (spec.signal.aborted) abort();
    });
  }
}
