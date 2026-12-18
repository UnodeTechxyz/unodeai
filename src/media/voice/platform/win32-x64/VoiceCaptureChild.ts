import type { Readable, Writable } from 'node:stream';
import { verifiedNativeModule } from './VoiceNativeIntegrity';

type Event = 'ready' | 'pcm' | 'stop' | 'cap' | 'cancelled' | 'permission-denied' | 'device-unavailable' | 'device-lost' | 'failed';
export interface NativeModule {
  start(options: { maxSamples: number; maxBytes: number; maxMs: number; parentPid: number }, callback: (event: Event, pcm?: Buffer) => void): void;
  stop(): void;
  cancel(): void;
  renewLease(): void;
}
const SESSION = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

interface ChildPorts {
  platform: NodeJS.Platform;
  arch: string;
  parentPid: number;
  stdin: Readable;
  stdout: Writable;
  load(root: string): NativeModule;
  exit(code: number): void;
}
function processPorts(): ChildPorts {
  return {
    platform: process.platform, arch: process.arch, parentPid: process.ppid,
    stdin: process.stdin, stdout: process.stdout,
    // Absolute fixed path; this is the only native require, in the owned child.
    load: root => require(verifiedNativeModule(root)) as NativeModule,
    exit: code => { process.exitCode = code; },
  };
}

export function runVoiceCaptureChild(root: string, argv: string[], ports = processPorts()): void {
  let addon: NativeModule | undefined;
  let terminal = false, cancelled = false, invalid = false, ready = false;
  const control = Buffer.alloc(41);
  let used = 0;
  const [sessionId, ...numbers] = argv;
  const values = numbers.map(Number);
  const [maxSamples, maxBytes, maxMs, parentPid] = values;
  function finish(code: number): void {
    if (terminal) return;
    terminal = true;
    control.fill(0);
    ports.exit(code);
    ports.stdin.destroy();
    ports.stdout.end();
  }
  function reject(): void {
    invalid = true;
    cancelled = true;
    if (addon) addon.cancel();
    else finish(13);
  }
  function frame(type: number, payload: Buffer = Buffer.alloc(0)): boolean {
    if (terminal || ports.stdout.writableLength + payload.length + 5 > 256_000) { reject(); return false; }
    const output = Buffer.alloc(payload.length + 5);
    output[0] = type; output.writeUInt32LE(payload.length, 1); payload.copy(output, 5);
    try { ports.stdout.write(output, () => output.fill(0)); }
    catch { output.fill(0); reject(); return false; }
    return true;
  }
  if (ports.platform !== 'win32' || ports.arch !== 'x64' || argv.length !== 5 || !SESSION.test(sessionId) ||
      numbers.some((n, i) => !/^[1-9]\d*$/.test(n) || !Number.isSafeInteger(values[i]) || values[i] > 0xffffffff) ||
      parentPid !== ports.parentPid || maxSamples > 960000 || maxBytes > 1920000 || maxBytes < 2 || maxMs > 60000) {
    finish(13); return;
  }
  try {
    addon = ports.load(root);
  } catch { finish(11); return; }
  ports.stdin.on('data', (chunk: Buffer) => {
    try {
      for (let offset = 0; offset < chunk.length && !terminal && !invalid;) {
        const n = Math.min(control.length - used, chunk.length - offset);
        chunk.copy(control, used, offset, offset + n); used += n; offset += n;
        if (used >= 5 && (control.readUInt32LE(1) !== 36 || ![4, 5, 6].includes(control[0]))) { reject(); break; }
        if (used !== control.length) continue;
        if (control.toString('ascii', 5) !== sessionId) {
          reject(); break;
        }
        if (control[0] === 5) { cancelled = true; addon!.cancel(); }
        else if (control[0] === 4 && !cancelled) addon!.stop();
        else if (control[0] === 6 && !cancelled) addon!.renewLease();
        used = 0; control.fill(0);
      }
    } finally { chunk.fill(0); }
  });
  ports.stdin.on('end', () => { cancelled = true; if (used) invalid = true; addon!.cancel(); });
  ports.stdin.on('error', reject);
  ports.stdout.on('error', reject);
  try {
    addon.start({ maxSamples, maxBytes, maxMs, parentPid }, (event, pcm) => {
      try {
        if (terminal) return;
        if (event === 'ready') {
          if (ready) reject();
          else if (!cancelled) { ready = frame(1, Buffer.from(sessionId, 'ascii')); }
        } else if (event === 'pcm') {
          if (cancelled) return;
          if (!ready || !Buffer.isBuffer(pcm) || !pcm.length || pcm.length > 32000 || pcm.length % 2) reject();
          else frame(2, pcm);
        } else {
          if (invalid) finish(13);
          else if (cancelled || event === 'cancelled') { frame(3); finish(14); }
          else if (event === 'stop' || event === 'cap') {
            if (!ready || (event === 'cap' && !frame(7)) || !frame(3)) finish(13);
            else finish(0);
          } else finish({ 'permission-denied': 10, 'device-unavailable': 11, 'device-lost': 12, failed: 13 }[event] ?? 13);
        }
      } finally { if (Buffer.isBuffer(pcm)) pcm.fill(0); }
    });
  } catch { finish(13); }
}
