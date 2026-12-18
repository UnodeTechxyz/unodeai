import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { VoiceCaptureError, type VoiceCaptureAdapter, type VoiceCaptureSession, type VoiceCaptureSpec, type VoiceStreamCaptureEvents, type VoiceStreamCaptureSession } from './VoiceCaptureAdapter';
import { VOICE_MAX_PCM, VoiceCaptureProtocol, voiceControlFrame } from './VoiceCaptureProtocol';

type Events = Parameters<VoiceCaptureAdapter['start']>[1];
type ErrorCode = VoiceCaptureError['code'];

interface CapturePlatform {
  readonly unavailableReason: string;
  readonly permissionDeniedMessage?: string;
  resolveProgram(forLaunch: boolean): {
    file: string;
    args(spec: VoiceCaptureSpec): string[];
    options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide?: boolean };
  };
  /** True only when termination of the owned process tree has been observed. */
  stopTree(child: ChildProcessWithoutNullStreams): Promise<boolean>;
}

const exitError = (code: number | null): ErrorCode => ({
  10: 'permission-denied', 11: 'device-unavailable', 12: 'device-lost', 14: 'cancelled', 15: 'no-microphone',
} as Record<number, ErrorCode>)[code ?? -1] ?? 'protocol-invalid';

export class PipeVoiceCapture implements VoiceCaptureAdapter {
  private owner?: { id: string; observe(): void };
  reobserveRelease(sessionId: string): void {
    if (this.owner?.id === sessionId) this.owner.observe();
  }
  constructor(private readonly platform: CapturePlatform, private readonly spawnChild = spawn) {}
  get permissionDeniedMessage(): string | undefined { return this.platform.permissionDeniedMessage; }
  async availability() {
    if (this.owner) return { supported: false as const, reason: 'Voice input is busy.' };
    try {
      this.platform.resolveProgram(false);
      return { supported: true as const };
    } catch { return { supported: false as const, reason: this.platform.unavailableReason }; }
  }
  start(spec: VoiceCaptureSpec, events: Events): Promise<VoiceCaptureSession> {
    return this.startCapture(spec, events, parser => parser.finish(), audio => audio.wav.fill(0));
  }
  startStream(spec: VoiceCaptureSpec, events: VoiceStreamCaptureEvents): Promise<VoiceStreamCaptureSession> {
    return this.startCapture(spec, events, parser => parser.finishStream(), () => {}, pcm => events.pcm(pcm));
  }
  private startCapture<Audio>(spec: VoiceCaptureSpec, events: Events,
    finish: (parser: VoiceCaptureProtocol) => Audio, wipe: (audio: Audio) => void,
    sink?: (pcm: Buffer) => void): Promise<VoiceCaptureSession<Audio>> {
    if (this.owner || spec.signal.aborted) return Promise.reject(new VoiceCaptureError('cancelled'));
    let parser: VoiceCaptureProtocol, child: ChildProcessWithoutNullStreams;
    try {
      voiceControlFrame('lease', spec.sessionId);
      if (!Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 2 || spec.maxBytes > 1920000 ||
          !Number.isSafeInteger(spec.maxMs) || spec.maxMs < 1 || spec.maxMs > 60000) throw new Error('Invalid caps');
      if (sink && (!Number.isSafeInteger(spec.maxSamples) || spec.maxSamples < 1 || spec.maxSamples > VOICE_MAX_PCM / 2)) throw new Error('Invalid stream sample cap');
      parser = new VoiceCaptureProtocol(spec.sessionId, Math.min(spec.maxSamples, Math.floor(spec.maxBytes / 2)), sink);
      const { file, args, options } = this.platform.resolveProgram(true);
      child = this.spawnChild(file, args(spec), {
        cwd: options.cwd, env: options.env, windowsHide: options.windowsHide,
        shell: false, detached: false, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch { return Promise.reject(new VoiceCaptureError('device-unavailable')); }
    return new Promise<VoiceCaptureSession<Audio>>((resolve, reject) => {
      let ready = false, readyNotified = false, closed = false, exited = false, done = false, cancelled = false;
      let failure: ErrorCode | undefined, audio: Audio | undefined, cap = false, terminalNotified = false;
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
        if (!readyNotified || cancelled || terminalNotified || (!cap && !failure)) return;
        terminalNotified = true;
        if (cap) { cap = false; events.ended('cap'); }
        else events.ended(failure === 'device-lost' || failure === 'permission-denied' ? failure : 'failed');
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
        if (sink) parser.cancelAudio();
        forced = (async () => {
          const stopped = await this.platform.stopTree(child).catch(() => false);
          if (done) return;
          if (exited || stopped) {
            parser.discard(); complete();
          }
        })().finally(() => { forced = undefined; });
        // Stream failure must cancel the gateway independently of release observation.
        // Stop/cancel still wait for the exact owner to be proven released.
        if (sink) notify();
      };
      const arm = (ms: number) => { clearTimeout(deadline); deadline = setTimeout(force, ms); };
      const fail = (reason: ErrorCode) => {
        if (done) return;
        failure ??= reason; parser.discard(); force();
      };
      const abort = () => { void session.cancel().catch(() => undefined); };
      const session: VoiceCaptureSession<Audio> = {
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
            if (audio) wipe(audio); audio = undefined;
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
            queueMicrotask(() => {
              if (!cancelled) {
                readyNotified = true;
                if (!sink || !failure) events.ready();
                if (done || (sink && failure)) notify();
              }
            });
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
          try { audio = finish(parser); cap = parser.isCapped; }
          catch { failure = 'protocol-invalid'; parser.discard(); }
        }
        complete();
      });
      spec.signal.addEventListener('abort', abort, { once: true });
      if (spec.signal.aborted) abort();
    });
  }
}
