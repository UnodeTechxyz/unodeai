import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { verifiedDarwinRecorder } from './VoiceRecorderIntegrity';

/** These two recorder modes are single processes and produce no protocol output. */
export async function runDarwinRecorder(root: string, args: string[], timeout: number, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const file = verifiedDarwinRecorder(root, true);
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: dirname(file), shell: false, env: {}, timeout, signal, maxBuffer: 1024 }, error => {
      if (!error) resolve(0);
      else if (typeof error.code === 'number' && !error.killed) resolve(error.code);
      else reject(new Error('Darwin recorder command could not complete.'));
    });
  });
}
