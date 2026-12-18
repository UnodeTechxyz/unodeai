import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { VOICE_NATIVE_PIN } from '../platform/win32-x64/VoiceNativePin';

it.runIf(process.platform === 'win32' && process.arch === 'x64')('native voice production module requires without opening a device', () => {
  const fixture = resolve('src/media/voice/platform/win32-x64/native/native-self-test.cjs');
  const child = spawnSync(process.execPath, [fixture, 'require-only', resolve(VOICE_NATIVE_PIN.path)], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  expect(child.status, child.stderr).toBe(0);
});

it('native independent limits and watchdog constrain the synthetic backend', () => {
  const toolchain = process.env.VOICE_NATIVE_TEST_TOOLCHAIN;
  const headers = process.env.VOICE_NATIVE_TEST_HEADERS;
  if (toolchain && headers && process.platform === 'win32' && process.arch === 'x64') {
    // Explicit local qualification only. This mode builds only the fake backend,
    // and the self-test refuses to start a module without its compile-time marker.
    const run = spawnSync(process.execPath, ['scripts/build-voice-native.mjs', toolchain, headers, '--synthetic-only'],
      { windowsHide: true, encoding: 'utf8', timeout: 60000 });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain('parent-death: PASS');
    expect(run.stdout).toContain('first-packet-discontinuity: PASS');
    expect(run.stdout).toContain('later-discontinuity: PASS');
    return;
  }
  // Portable CI has no compiler. Pin the independent checks here; the
  // exact-source synthetic build and behavior proof are the Windows audit gate.
  const source = readFileSync('src/media/voice/platform/win32-x64/native/audio-capture.cpp', 'utf8');
  expect(source).toContain('if (wait != WAIT_OBJECT_0 + 1 && wait != WAIT_TIMEOUT) continue;');
  expect(source).toContain('const bool discontinuity = !firstPacket && (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY);');
  expect(source).toContain('capture.maxSamples = min(min(samples, bytes / 2), 960000ul);');
  expect(source).toContain('capture.maxMs = min(ms, 60000ul);');
  expect(source).toContain('if (now >= lease && now - lease >= 3000) request(Cancel);');
  expect(source).toContain('return WaitForSingleObject(capture.parent, 0) == WAIT_TIMEOUT;');
}, 65000);
