import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { win32 as path } from 'node:path';
import type { LivePlatformProxy } from '../../../LiveProxyPolicy';

export const WINDOWS_PROXY_READ_REASON = 'Windows proxy settings could not be read; live dictation did not connect.';

export interface WindowsProxySettings {
  enabled: boolean;
  server?: string;
  override?: string;
  pac?: string;
}

export function createWindowsLiveProxy(readSettings = readWindowsLiveProxy): LivePlatformProxy {
  return {
    readFailureReason: WINDOWS_PROXY_READ_REASON,
    read: async () => {
      const settings = await readSettings();
      return url => windowsProxyConfigured(settings, new URL(url).hostname) ? 'unsupported' : 'direct';
    },
  };
}

const execFileAsync = promisify(execFile);

async function queryWindowsProxy(key: string): Promise<string> {
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new Error(WINDOWS_PROXY_READ_REASON);
  const reg = path.join(root, 'System32', 'reg.exe');
  const { stdout } = await execFileAsync(reg, ['query', key], { encoding: 'utf8', windowsHide: true, timeout: 2000,
    maxBuffer: 65536, env: { SystemRoot: root, WINDIR: root } });
  return stdout;
}

/** Read only Internet Settings in the selected user/machine scope. No PAC execution, WPAD or credential. */
export async function readWindowsLiveProxy(runQuery = queryWindowsProxy): Promise<WindowsProxySettings> {
  const settings = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const query = async (key: string, optional = false): Promise<string> => {
    try { return await runQuery(key); }
    catch (error) {
      if (optional && (error as { code?: number }).code === 1) return '';
      throw new Error(WINDOWS_PROXY_READ_REASON);
    }
  };
  const policy = await query('HKLM\\Software\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', true);
  const machine = /^[ \t]*ProxySettingsPerUser[ \t]+REG_DWORD[ \t]+0x0\b/im.test(policy);
  return parseWindowsLiveProxy(await query((machine ? 'HKLM\\' : 'HKCU\\') + settings));
}

export function parseWindowsLiveProxy(output: string): WindowsProxySettings {
  const value = (key: string) => new RegExp('^[ \\t]*' + key + '[ \\t]+REG_\\w+[ \\t]+([^\\r\\n]*)', 'mi').exec(output)?.[1].trim();
  return { enabled: Number(value('ProxyEnable')) === 1, server: value('ProxyServer'),
    override: value('ProxyOverride'), pac: value('AutoConfigURL') };
}

export function windowsProxyConfigured(settings: WindowsProxySettings, host: string): boolean {
  if (settings.pac?.trim()) return true;
  if (!settings.enabled || !settings.server?.trim()) return false;
  const bypass = settings.override?.split(';').some(pattern => {
    const entry = pattern.trim().toLowerCase();
    if (entry === '<local>') return !host.includes('.');
    if (!entry) return false;
    const regex = entry.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp('^' + regex + '$', 'i').test(host);
  });
  return !bypass;
}
