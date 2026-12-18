import { describe, expect, it, vi } from 'vitest';
import { createLiveProxyPolicy } from '../LiveProxyPolicy';
import { createPlatformLiveProxy } from '../voice/platform/LiveProxyPlatform';
import { createWindowsLiveProxy, parseWindowsLiveProxy, readWindowsLiveProxy, WINDOWS_PROXY_READ_REASON } from '../voice/platform/win32-x64/LiveProxyPlatform';

const url = 'https://www.unodetech.xyz/v1/realtime?intent=transcription';
describe('live proxy qualification', () => {
  it('selects the Windows system proxy adapter', () => {
    expect(createPlatformLiveProxy('win32')).toEqual({
      readFailureReason: WINDOWS_PROXY_READ_REASON, read: expect.any(Function),
    });
  });

  it('refuses admission until the first system proxy read completes', async () => {
    const policy = createLiveProxyPolicy({
      platformProxy: createWindowsLiveProxy(async () => ({ enabled: false })),
      editorProxy: () => '', environment: () => ({}),
    });
    expect(() => policy.proxy(url)).toThrow(WINDOWS_PROXY_READ_REASON);
    const refresh = policy.refreshProxy!(url);
    expect(() => policy.proxy(url)).toThrow(WINDOWS_PROXY_READ_REASON);
    await refresh;
    expect(policy.proxy(url)).toBe('direct');
  });

  it('keeps the newest system proxy snapshot when an older read finishes later', async () => {
    let finishOlder!: (admission: () => 'direct') => void;
    const older = new Promise<() => 'direct'>(resolve => { finishOlder = resolve; });
    const policy = createLiveProxyPolicy({
      platformProxy: {
        readFailureReason: WINDOWS_PROXY_READ_REASON,
        read: vi.fn<() => Promise<() => 'direct' | 'unsupported'>>()
          .mockReturnValueOnce(older).mockResolvedValueOnce(() => 'unsupported'),
      },
      editorProxy: () => '', environment: () => ({}),
    });
    const first = policy.refreshProxy!(url);
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('unsupported');
    finishOlder(() => 'direct');
    await first;
    expect(policy.proxy(url)).toBe('unsupported');
  });

  it('keeps Windows WPAD-only behavior and has no Linux adapter', async () => {
    const read = vi.fn(async () => parseWindowsLiveProxy('    AutoDetect    REG_DWORD    0x1'));
    const windows = createLiveProxyPolicy({ platformProxy: createWindowsLiveProxy(read), editorProxy: () => '', environment: () => ({}) });
    await windows.refreshProxy!(url);
    expect(windows.proxy(url)).toBe('direct');
    const linux = createLiveProxyPolicy({ platformProxy: createPlatformLiveProxy('linux'), editorProxy: () => '', environment: () => ({}) });
    expect(linux.refreshProxy).toBeUndefined();
    expect(linux.proxy(url)).toBe('direct');
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each(['HTTPS_PROXY', 'http_proxy', 'AlL_PrOxY'])('rejects explicit %s', key => {
    expect(createLiveProxyPolicy({ editorProxy: () => '', environment: () => ({ [key]: 'configured', NO_PROXY: '*' }) }).proxy(url)).toBe('unsupported');
  });
  it('honours exact host and wildcard bypass, but PAC and editor proxy override bypass', async () => {
    let editor = '';
    const settings = { enabled: true, server: 'proxy.invalid:80', override: 'www.unodetech.xyz.evil.invalid;<local>', pac: '' };
    const policy = createLiveProxyPolicy({ platformProxy: createWindowsLiveProxy(async () => ({ ...settings })), editorProxy: () => editor, environment: () => ({}) });
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('unsupported');
    settings.override = 'unodetech.xyz';
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('unsupported');
    settings.override = '*.unodetech.xyz';
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('direct');
    settings.pac = 'configured';
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('unsupported');
    settings.pac = ''; editor = 'configured';
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('unsupported');
  });
  it.each(['', '  \t'])('treats empty or whitespace proxy environment values as DIRECT (%j)', value => {
    const policy = createLiveProxyPolicy({ editorProxy: () => '', environment: () => ({
      HTTPS_PROXY: value, http_proxy: value, ALL_PROXY: value,
    }) });
    expect(policy.proxy(url)).toBe('direct');
  });
  it('treats disabled manual proxy with a leftover server as DIRECT', async () => {
    const policy = createLiveProxyPolicy({ platformProxy: createWindowsLiveProxy(async () => parseWindowsLiveProxy('    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    proxy.invalid')),
      editorProxy: () => '', environment: () => ({}) });
    await policy.refreshProxy!(url);
    expect(policy.proxy(url)).toBe('direct');
  });
  const policyKey = 'HKLM\\Software\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const settingsKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  it.each([['0x0', 'HKLM'], ['0x1', 'HKCU'], ['', 'HKCU']])('selects scope for policy %j', async (value, scope) => {
    const run = vi.fn(async (_key: string) => '    ProxyEnable    REG_DWORD    0x0')
      .mockResolvedValueOnce(value ? '    ProxySettingsPerUser    REG_DWORD    ' + value : '');
    await expect(readWindowsLiveProxy(run)).resolves.toMatchObject({ enabled: false });
    expect(run.mock.calls).toEqual([[policyKey], [scope + '\\' + settingsKey]]);
  });
  it('falls back to HKCU only on policy exit 1 and refuses other failures', async () => {
    const missing = vi.fn(async (_key: string) => '').mockRejectedValueOnce({ code: 1 });
    await readWindowsLiveProxy(missing);
    expect(missing.mock.calls).toEqual([[policyKey], ['HKCU\\' + settingsKey]]);
    for (const code of [2, 'ETIMEDOUT', 'ENOENT']) {
      const failed = vi.fn(async (_key: string) => '').mockRejectedValueOnce({ code });
      await expect(readWindowsLiveProxy(failed)).rejects.toThrow(WINDOWS_PROXY_READ_REASON);
      expect(failed).toHaveBeenCalledTimes(1);
    }
    const failedSettings = vi.fn(async (_key: string) => '').mockResolvedValueOnce('').mockRejectedValueOnce({ code: 1 });
    await expect(readWindowsLiveProxy(failedSettings)).rejects.toThrow(WINDOWS_PROXY_READ_REASON);
  });
  it('parses a registry manual configuration without invoking reg.exe', () => {
    expect(parseWindowsLiveProxy('    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    proxy.invalid\r\n    ProxyOverride    REG_SZ    www.unodetech.xyz')).toEqual({
      enabled: true, server: 'proxy.invalid', override: 'www.unodetech.xyz', pac: undefined,
    });
  });
});
