import { spawn } from 'node:child_process';
import { terminateChildProcessTree, treeSeenStopped } from '../../../../backend/processTree';
import { PipeVoiceCapture } from '../../PipeVoiceCapture';
import { NATIVE_UNAVAILABLE, verifiedNativeModule, verifiedRunner } from './VoiceNativeIntegrity';

interface Ports {
  spawn: typeof spawn;
  verify(root: string): string;
  runner(root: string): string;
  terminate: typeof terminateChildProcessTree;
}
const defaults: Ports = { spawn, verify: verifiedNativeModule, runner: verifiedRunner, terminate: terminateChildProcessTree };

export class NativeVoiceCapture extends PipeVoiceCapture {
  constructor(root: string, ports: Ports = defaults) {
    super({
      unavailableReason: NATIVE_UNAVAILABLE,
      permissionDeniedMessage: 'Microphone access was denied. In Windows Settings > Privacy & security > Microphone, enable Microphone access and Let desktop apps access your microphone, then try again.',
      resolveProgram: () => {
        ports.verify(root);
        const runner = ports.runner(root);
        return {
          file: process.execPath,
          args: spec => [runner, spec.sessionId, String(spec.maxSamples), String(spec.maxBytes), String(spec.maxMs), String(process.pid)],
          options: { cwd: root, windowsHide: true,
            env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } },
        };
      },
      stopTree: async child => treeSeenStopped(await ports.terminate(child)),
    }, ports.spawn);
  }
}
