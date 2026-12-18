import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { basename, dirname, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { terminateChildProcessTree, terminateProcessTreeObserved, treeSeenStopped } from '../../../../../backend/processTree.ts';
import { PipeVoiceCapture } from '../../../PipeVoiceCapture.ts';
import { VoiceCaptureProtocol, voiceControlFrame } from '../../../VoiceCaptureProtocol.ts';
import pin from './recorder-pin.json';
import lock from '../../../../../../scripts/voice-darwin-build-lock.json';

const [file, mode] = process.argv.slice(2);
assert.equal(process.platform, pin.platform);
assert.equal(process.arch, pin.arch);
assert(isAbsolute(file) && basename(file) === 'audio-capture-test', 'Specify the absolute synthetic recorder path');
const signature = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', file], { encoding: 'utf8', timeout: 10_000 });
assert.equal(signature.status, 0);
assert(signature.stderr.split('\n').includes('Identifier=' + lock.identifier + '.test'), 'Synthetic signature identifier is required');

function bounded(promise, label, ms = 12_000) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function gone(pid) {
  try { process.kill(pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  return false;
}

function fixture({ maxSamples = 960_000, maxBytes = 1_920_000, maxMs = 60_000, skipLeases = false, env = {} } = {}) {
  const sessionId = randomUUID();
  const probe = new VoiceCaptureProtocol(sessionId, Math.min(maxSamples, Math.floor(maxBytes / 2)), () => {});
  const ended = [];
  let child, exit, close, observedSamples = 0, peak = 0, audible = false, reportPcm, stopTrees = 0;
  const firstPcm = new Promise(resolve => { reportPcm = resolve; });
  const capture = new PipeVoiceCapture({
    unavailableReason: 'Synthetic recorder unavailable',
    resolveProgram: () => ({
      file, options: { cwd: dirname(file), env },
      args: spec => [spec.sessionId, String(spec.maxSamples), String(spec.maxBytes), String(spec.maxMs), String(process.pid)],
    }),
    stopTree: async owned => {
      ++stopTrees;
      return treeSeenStopped(await terminateChildProcessTree(owned));
    },
  }, (program, args, options) => {
    child = spawn(program, args, options);
    exit = once(child, 'exit');
    close = once(child, 'close');
    exit.catch(() => {});
    close.catch(() => {});
    if (skipLeases) {
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk, ...rest) => chunk[0] === 6 ? true : write(chunk, ...rest);
    }
    // Observe release on the wire before PipeVoiceCapture wipes each chunk.
    child.stdout.on('data', chunk => { try { probe.push(chunk); } catch { /* Expected for a partial output frame. */ } });
    return child;
  });
  const abort = new AbortController();
  const session = () => bounded(capture.startStream({ sessionId, maxSamples, maxBytes, maxMs, signal: abort.signal }, {
    ready() {},
    ended: reason => ended.push(reason),
    pcm: pcm => {
      observedSamples += pcm.length / 2;
      for (let i = 0; i < pcm.length; i += 2) {
        const sample = pcm.readInt16LE(i);
        peak = Math.max(peak, Math.abs(sample));
        audible ||= sample > 1024 && sample < 20_000;
      }
      reportPcm();
    },
  }), 'Ready');

  return {
    capture, probe, ended, abort, session, sessionId,
    get child() { return child; },
    get exit() { return exit; },
    get observedSamples() { return observedSamples; },
    get audible() { return audible; },
    get peak() { return peak; },
    firstPcm: () => bounded(firstPcm, 'First PCM'),
    async verifyExit(code, timeout) {
      assert.deepEqual(await bounded(close, 'Recorder close', timeout), [code, null]);
      assert(gone(child.pid), 'Recorder is still running');
      assert.equal(stopTrees, 0, 'Recorder needed forced termination');
      assert.deepEqual(await capture.availability(), { supported: true });
    },
    async cleanup() {
      abort.abort();
      if (!child) return;
      child.stdout.resume();
      if (child.exitCode === null && child.signalCode === null) {
        await terminateChildProcessTree(child);
      }
      await bounded(close, 'Fixture cleanup');
    },
  };
}

async function check(name, options, exercise) {
  const test = fixture(options);
  try {
    await exercise(test, await test.session());
    console.log('PASS ' + name);
  } finally { await test.cleanup(); }
}

async function checkParentDeath() {
  const parent = fork(fileURLToPath(import.meta.url), [file, '--parent'], { env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(parent, 'exit');
  const recorder = once(parent, 'message');
  let pid;
  try {
    [pid] = await bounded(Promise.race([recorder, exited.then(() => { throw new Error('Parent fixture exited before Ready'); })]), 'Parent fixture');
    assert(Number.isSafeInteger(pid) && pid > 1);
    assert.equal(gone(pid), false);
    assert(parent.kill('SIGKILL'));
    assert.deepEqual(await bounded(exited, 'Killed parent'), [null, 'SIGKILL']);
    const deadline = Date.now() + 8_000;
    while (!gone(pid) && Date.now() < deadline) await delay(20);
    assert(gone(pid), 'Recorder survived parent death');
    console.log('PASS killed parent and recorder gone');
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) await terminateChildProcessTree(parent);
    if (pid && !gone(pid)) await terminateProcessTreeObserved(pid);
  }
}

if (mode === '--parent') {
  const test = fixture();
  await test.session();
  await test.firstPcm();
  process.send(test.child.pid);
} else {
  assert.equal(mode, undefined);
  await check('Stop with converted 8 kHz stereo input', {}, async (test, session) => {
    await test.firstPcm();
    // Stay active past the original lease using PipeVoiceCapture's real renewals.
    await delay(3200);
    const result = await bounded(session.stop(), 'Stop');
    assert(test.audible);
    assert.equal(result.samples, test.observedSamples);
    assert(result.samples > 0);
    assert(test.probe.isReleased);
    assert(!test.probe.isCapped);
    await test.verifyExit(0);
  });
  await check('Stop flushes all 960 input frames to 1920 output samples', { env: { UNODE_VOICE_TEST_FINITE: '1' } }, async (test, session) => {
    await test.firstPcm();
    const beforeStop = test.peak;
    assert(beforeStop > 1024);
    const result = await bounded(session.stop(), 'Stop and flush');
    assert.equal(test.observedSamples, 1920);
    assert(test.peak > beforeStop * 1.5, 'The converter lost the louder tail');
    assert.equal(result.samples, 1920);
    assert(test.probe.isReleased);
    await test.verifyExit(0);
  });
  await check('input queue overflow fails with stdout still draining', { env: { UNODE_VOICE_TEST_INPUT_OVERFLOW: '1' } }, async (test, session) => {
    await test.verifyExit(13);
    assert.equal(test.observedSamples, 0);
    assert(!test.probe.isReleased);
    await assert.rejects(session.stop(), { code: 'protocol-invalid' });
  });
  for (const [name, options, samples] of [
    ['sample cap', { maxSamples: 321 }, 321],
    ['byte cap', { maxBytes: 643 }, 321],
    ['time cap', { maxMs: 1500 }, undefined],
  ]) {
    await check(name, options, async (test, session) => {
      await test.verifyExit(0);
      const result = await bounded(session.stop(), 'Capped result');
      assert(test.probe.isCapped && test.probe.isReleased);
      assert.deepEqual(test.ended, ['cap']);
      assert.equal(result.samples, samples ?? test.observedSamples);
      assert(result.samples > 0);
    });
  }
  await check('Cancel', {}, async (test, session) => {
    await test.firstPcm();
    await bounded(session.cancel(), 'Cancel');
    assert(test.probe.isReleased);
    await assert.rejects(session.stop(), { code: 'cancelled' });
    await test.verifyExit(14);
  });
  await check('closed stdin', {}, async (test, session) => {
    await test.firstPcm();
    test.child.stdin.end();
    await test.verifyExit(14, 2000);
    assert(test.probe.isReleased);
    await assert.rejects(session.stop(), { code: 'cancelled' });
  });
  await check('lease expiry with parent and stdin alive', { skipLeases: true }, async (test, session) => {
    await test.firstPcm();
    await test.verifyExit(14);
    assert(test.probe.isReleased);
    await assert.rejects(session.stop(), { code: 'cancelled' });
  });
  await check('full stdout fails without release acknowledgement', { env: { UNODE_VOICE_TEST_FLOOD: '1' } }, async (test, session) => {
    test.child.stdout.pause();
    assert.deepEqual(await bounded(test.exit, 'Nonblocking stdout overflow', 20_000), [13, null]);
    test.child.stdout.resume();
    await test.verifyExit(13);
    assert(!test.probe.isReleased);
    await assert.rejects(session.stop(), { code: 'protocol-invalid' });
  });
  await check('wrong control session ID', {}, async (test, session) => {
    test.child.stdin.write(voiceControlFrame('lease', randomUUID()));
    await test.verifyExit(13);
    assert(!test.probe.isReleased);
    await assert.rejects(session.stop(), { code: 'protocol-invalid' });
  });
  await checkParentDeath();
}
