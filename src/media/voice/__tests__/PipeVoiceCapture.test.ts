import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { terminateChildProcessTree, treeSeenStopped } from '../../../backend/processTree';
import { TranscriptionHost } from '../../TranscriptionHost';
import { PipeVoiceCapture } from '../PipeVoiceCapture';
import { VoiceInputHost, type VoiceUpdate } from '../VoiceInputHost';

const sessionId = '12345678-1234-1234-1234-123456789abc';
const spec = () => ({ sessionId, maxSamples: 2, maxBytes: 4, maxMs: 1000, signal: new AbortController().signal });

function standalone(program: string) {
  return new PipeVoiceCapture({
    unavailableReason: 'Fixture program is unavailable.',
    resolveProgram: () => ({
      file: process.execPath,
      args: spec => ['-e', program, spec.sessionId],
      options: { cwd: process.cwd(), env: {}, windowsHide: true },
    }),
    stopTree: async child => treeSeenStopped(await terminateChildProcessTree(child)),
  });
}

describe('pipe capture with a standalone child', () => {
  // Real pipes and process exit, with the parent's device deadlines held still.
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  it('exchanges protocol frames directly without a Windows runner or native module', async () => {
    const capture = standalone(`
      const id = process.argv[1];
      function frame(type, payload = Buffer.alloc(0)) {
        const bytes = Buffer.alloc(5 + payload.length);
        bytes[0] = type;
        bytes.writeUInt32LE(payload.length, 1);
        payload.copy(bytes, 5);
        return bytes;
      }
      let pending = Buffer.alloc(0);
      process.stdin.on('data', data => {
        pending = Buffer.concat([pending, data]);
        while (pending.length >= 41) {
          const type = pending[0];
          if (pending.readUInt32LE(1) !== 36 || pending.toString('ascii', 5, 41) !== id || ![4, 5, 6].includes(type)) {
            process.exitCode = 13;
            process.stdin.destroy();
            return;
          }
          pending = pending.subarray(41);
          if (type === 6) continue;
          process.exitCode = type === 4 ? 0 : 14;
          process.stdout.end(frame(3));
          process.stdin.destroy();
          return;
        }
      });
      process.stdout.write(Buffer.concat([frame(1, Buffer.from(id)), frame(2, Buffer.from([1, 0, 2, 0]))]));
    `);
    const events = { ready: vi.fn(), ended: vi.fn(), pcm: vi.fn((pcm: Buffer) => Buffer.from(pcm)) };
    const session = await capture.startStream(spec(), events);
    expect(await session.stop()).toEqual({ samples: 2 });
    expect(events.pcm.mock.results.map(result => result.value)).toEqual([Buffer.from([1, 0, 2, 0])]);
    expect(events.ready).toHaveBeenCalledOnce();
    expect(events.ended).not.toHaveBeenCalled();
    expect(await capture.availability()).toEqual({ supported: true });
  });

  it.each([[10, 'permission-denied'], [11, 'device-unavailable'], [15, 'no-microphone']])(
    'reports startup exit %i as %s and clears ownership', async (code, outcome) => {
      const capture = standalone(`process.exitCode = ${code};`);
      const events = { ready: vi.fn(), ended: vi.fn(), pcm: vi.fn() };
      await expect(capture.startStream(spec(), events)).rejects.toMatchObject({ code: outcome });
      expect(events.ready).not.toHaveBeenCalled();
      expect(events.pcm).not.toHaveBeenCalled();
      expect(await capture.availability()).toEqual({ supported: true });
    },
  );

  it('surfaces a missing microphone from the child without upload or draft change', async () => {
    const capture = standalone('process.exitCode = 15;');
    const fetch = vi.fn<typeof globalThis.fetch>();
    const transcription = new TranscriptionHost({
      route: () => ({ connectionId: 'fixture', revision: 1, endpointBase: 'https://fixture.invalid',
        model: 'gpt-transcribe', secretName: 'key', verifiedLimit: 1_920_044 }),
      secret: async () => 'fixture',
      modelEgress: vi.fn(), audioEgress: vi.fn(), egressCurrent: () => true, activity: vi.fn(), receipt: vi.fn(), fetch,
    });
    const beginRequest = vi.fn();
    const host = new VoiceInputHost({ capture, transcription, beginRequest, now: () => 0, schedule: () => () => {} });
    const updates: VoiceUpdate[] = [];
    let reportFailure!: (update: VoiceUpdate) => void;
    const failure = new Promise<VoiceUpdate>(resolve => { reportFailure = resolve; });
    const composer = { generation: 'fixture', agentId: 'member', current: () => true, update: (update: VoiceUpdate) => {
      updates.push(update);
      if (update.state === 'error') reportFailure(update);
    } };
    await host.start(composer);
    expect(updates.at(-1)?.state).toBe('starting');
    host.visible(composer.generation, updates.at(-1)!.sessionId);
    expect(await failure).toMatchObject({
      state: 'error', status: 'No microphone found. Connect a microphone and try again, or type instead.',
    });
    expect(beginRequest).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(updates.every(update => update.text === undefined)).toBe(true);
  });
});
