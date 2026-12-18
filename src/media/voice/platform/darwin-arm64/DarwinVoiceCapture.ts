import { dirname } from 'node:path';
import { terminateChildProcessTree, treeSeenStopped } from '../../../../backend/processTree';
import { PipeVoiceCapture } from '../../PipeVoiceCapture';
import { VOICE_PERMISSION_TIMEOUT_MS, VoiceCaptureError } from '../../VoiceCaptureAdapter';
import { runDarwinRecorder } from './VoiceRecorderCommand';
import { DARWIN_CAPTURE_UNAVAILABLE, verifiedDarwinRecorder } from './VoiceRecorderIntegrity';

export class DarwinVoiceCapture extends PipeVoiceCapture {
  constructor(private readonly root: string) {
    super({
      unavailableReason: DARWIN_CAPTURE_UNAVAILABLE,
      permissionDeniedMessage: 'Microphone access was denied. In System Settings > Privacy & Security > Microphone, allow Visual Studio Code or the name of your VS Code-based editor, then try again.',
      resolveProgram: forLaunch => {
        const file = verifiedDarwinRecorder(root, forLaunch);
        return {
          file,
          args: spec => [spec.sessionId, String(spec.maxSamples), String(spec.maxBytes), String(spec.maxMs), String(process.pid)],
          options: { cwd: dirname(file), env: {} },
        };
      },
      stopTree: async child => treeSeenStopped(await terminateChildProcessTree(child)),
    });
  }

  async authorizeStream(signal: AbortSignal): Promise<void> {
    let code: number;
    try { code = await runDarwinRecorder(this.root, ['--authorize'], VOICE_PERMISSION_TIMEOUT_MS, signal); }
    catch { throw new VoiceCaptureError(signal.aborted ? 'cancelled' : 'device-unavailable'); }
    if (signal.aborted) throw new VoiceCaptureError('cancelled');
    if (code === 10) throw new VoiceCaptureError('permission-denied');
    if (code === 15) throw new VoiceCaptureError('no-microphone');
    if (code !== 0) throw new VoiceCaptureError('device-unavailable');
  }
}
