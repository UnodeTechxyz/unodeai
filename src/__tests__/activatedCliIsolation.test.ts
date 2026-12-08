import { isolateActivatedCli } from './support/activatedCliIsolation';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';

it.runIf(process.platform === 'win32')('activated CLI isolation resolves Windows LocalApplicationData inside the fixture home', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'unode-activated-profile-'));
  try {
    isolateActivatedCli(base);
    const local = path.join(base, 'home', 'AppData', 'Local');
    const roaming = path.join(base, 'home', 'AppData', 'Roaming');
    expect(process.env.LOCALAPPDATA).toBe(local);
    expect(process.env.APPDATA).toBe(roaming);
    expect(fs.statSync(local).isDirectory()).toBe(true);
    expect(fs.statSync(roaming).isDirectory()).toBe(true);
    const resolved = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Environment]::GetFolderPath('LocalApplicationData')"], {
      cwd: base, env: process.env, windowsHide: true, encoding: 'utf8', timeout: 20_000,
    }).trim();
    expect(fs.realpathSync(resolved)).toBe(fs.realpathSync(local));
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 30_000);
