/** The host essentials shared by local stdio MCP and extension-owned Skill runners on POSIX.
 * These values are inherited only if present; product-owned paths are selected separately.
 * MCP also retains the essentials previously supplied by the SDK's default environment.
 * The Skill route does not acquire those MCP-only variables.
 */
const POSIX_KEYS = [
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
];

const WINDOWS_KEYS = {
  mcp: ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'],
  skill: ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ComSpec', 'PATH', 'PATHEXT', 'LANG', 'LC_ALL'],
};

// Previously inherited by StdioClientTransport in addition to the explicit allowlist.
const MCP_SDK_KEYS = {
  win32: ['HOMEDRIVE', 'HOMEPATH', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT', 'USERNAME', 'PROGRAMFILES'],
  posix: ['LOGNAME', 'TERM'],
};

export function minimalChildEnvironment(
  route: keyof typeof WINDOWS_KEYS,
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (route === 'mcp') {
    for (const key of platform === 'win32' ? MCP_SDK_KEYS.win32 : MCP_SDK_KEYS.posix) {
      const value = source[key];
      if (typeof value === 'string' && value.length > 0 && !value.startsWith('()')) out[key] = value;
    }
  }
  for (const key of platform === 'win32' ? WINDOWS_KEYS[route] : POSIX_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) out[key] = value;
  }
  return out;
}
