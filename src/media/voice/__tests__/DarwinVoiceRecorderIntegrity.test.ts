import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixtureBytes = vi.hoisted(() => Buffer.from('inert recorder fixture'));
vi.mock('../platform/darwin-arm64/native/recorder-pin.json', async importOriginal => {
  const original = await importOriginal<typeof import('../platform/darwin-arm64/native/recorder-pin.json')>();
  const { createHash } = await import('node:crypto');
  return { default: { ...original.default, status: 'pinned', size: fixtureBytes.length,
    sha256: createHash('sha256').update(fixtureBytes).digest('hex') } };
});

import pin from '../platform/darwin-arm64/native/recorder-pin.json';
import { DARWIN_CAPTURE_UNAVAILABLE, verifiedDarwinRecorder } from '../platform/darwin-arm64/VoiceRecorderIntegrity';

let root: string, file: string, manifest: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'unode-darwin-recorder-'));
  file = join(root, pin.path);
  manifest = join(dirname(file), 'manifest.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, fixtureBytes, { mode: 0o640 });
  writeFileSync(manifest, JSON.stringify(pin, null, 2) + '\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('verifies the exact installed manifest, byte size and hash', () => {
  expect(verifiedDarwinRecorder(root)).toBe(file);
  if (process.platform !== 'win32') {
    chmodSync(file, 0o640);
    expect(verifiedDarwinRecorder(root, true)).toBe(file);
    expect(statSync(file).mode & 0o7777).toBe(0o740);
    chmodSync(file, 0o640);
  }
  const tampered = Buffer.from(fixtureBytes);
  tampered[0] ^= 1;
  writeFileSync(file, tampered);
  expect(() => verifiedDarwinRecorder(root, true)).toThrow(DARWIN_CAPTURE_UNAVAILABLE);
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o7777).toBe(0o640);
  writeFileSync(file, fixtureBytes.subarray(1));
  expect(() => verifiedDarwinRecorder(root, true)).toThrow(DARWIN_CAPTURE_UNAVAILABLE);
  writeFileSync(file, fixtureBytes);
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('pinned', 'not-built'));
  expect(() => verifiedDarwinRecorder(root, true)).toThrow(DARWIN_CAPTURE_UNAVAILABLE);
});

it('rejects a linked recorder directory even when the manifest and recorder bytes match', () => {
  const outside = join(root, 'redirect');
  renameSync(dirname(file), outside);
  symlinkSync(outside, dirname(file), 'junction');
  expect(() => verifiedDarwinRecorder(root, true)).toThrow(DARWIN_CAPTURE_UNAVAILABLE);
});
