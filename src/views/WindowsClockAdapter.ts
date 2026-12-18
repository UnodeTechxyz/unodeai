import { execFile, execFileSync } from 'node:child_process';
import * as path from 'node:path';

const args = ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation', '/v', 'ActiveTimeBias'];
const options = { encoding: 'utf8', timeout: 2000, windowsHide: true } as const;
function registry(): string {
  const root = process.env.SystemRoot?.trim() || process.env.windir?.trim();
  if (!root || !path.isAbsolute(root)) throw new Error('The Windows system directory is unavailable.');
  return path.join(root, 'System32', 'reg.exe');
}

export function queryWindowsClockSync(): string {
  return execFileSync(registry(), args, options);
}

export function queryWindowsClock(): Promise<string> {
  return new Promise((resolve, reject) => execFile(registry(), args, options,
    (error, stdout) => (error ? reject(error) : resolve(stdout))));
}
