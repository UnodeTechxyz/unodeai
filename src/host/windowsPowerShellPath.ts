import * as path from 'node:path';
import { WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE } from './windowsPowerShellModulePath';

/** A drive-letter Windows folder directly below the drive root, as SystemRoot is. */
export const SYSTEM_ROOT_PATTERN = /^[A-Za-z]:\\[^\\/:*?"<>|]+$/;

/** The standard Windows PowerShell installation under SystemRoot. */
export function windowsPowerShellPath(systemRoot: string): string {
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Match the environment name without case. Conflicting values leave SystemRoot unknown. */
export function systemRootOf(env: NodeJS.ProcessEnv): string | undefined {
  const values = new Set(Object.keys(env)
    .filter((name) => name.toLowerCase() === 'systemroot')
    .map((name) => env[name])
    .filter((value): value is string => typeof value === 'string'));
  return values.size === 1 ? [...values][0] : undefined;
}

const WINDOWS_PROCESS_LIST_COMMAND = WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE
  + '; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { \'-\' })" }';

/** Both locations go through the caller's checked host resolver. */
export function windowsProcessListInvocation(
  env: NodeJS.ProcessEnv,
  resolveExecutable: (candidate: string) => string,
): { executable: string; args: string[] } {
  const systemRoot = systemRootOf(env);
  let executable: string | undefined;
  if (systemRoot !== undefined && SYSTEM_ROOT_PATTERN.test(systemRoot)) {
    try {
      executable = resolveExecutable(windowsPowerShellPath(systemRoot));
    } catch { /* Try the checked PATH lookup if the system executable is unavailable. */ }
  }
  executable ??= resolveExecutable('powershell.exe');
  return { executable, args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_LIST_COMMAND] };
}
