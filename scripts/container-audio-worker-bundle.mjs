import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';

// v0.9.111 slice D: recordings in MP4/M4A, WebM, Ogg and FLAC containers are read and split in a pure worker with
// Mediabunny (MPL-2.0, bundled unmodified). The worker bundles its packages, imports no native module or canvas and
// never owns a child process.
export const CONTAINER_AUDIO_WORKER_ENTRY = 'src/media/ContainerAudioWorker.ts';

export function assertContainerAudioWorkerBundleGraph(metafile) {
  const outputs = Object.values(metafile.outputs).filter(output => output.entryPoint?.replaceAll('\\', '/').endsWith(CONTAINER_AUDIO_WORKER_ENTRY));
  assert.equal(outputs.length, 1, 'The container audio worker must have one entry');
  const inputs = Object.keys(outputs[0].inputs).map(input => input.replaceAll('\\', '/'));
  for (const input of inputs) assert(!/\.node$|(?:^|\/)@napi-rs\/|(?:^|\/)canvas\//i.test(input), `The container audio worker must not bundle native/canvas inputs: ${input}`);
  assert(inputs.some(input => /node_modules\/mediabunny\//.test(input)), 'The container audio worker must bundle Mediabunny');
  for (const imported of outputs[0].imports) {
    assert(!imported.external || isBuiltin(imported.path), `Container audio worker runtime packages must be bundled: ${imported.path}`);
    assert(!/^(?:node:)?child_process$/.test(imported.path), 'The container audio worker must never own a child process');
  }
}
