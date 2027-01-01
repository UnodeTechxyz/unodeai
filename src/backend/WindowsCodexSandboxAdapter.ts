import * as path from 'node:path';
import type { CommandShellIdentity } from './CommandShell';
import { literalCommandSegments } from './CommandPolicy';
import { isPathInsideOrEqual } from './pathContainment';

export function isWindowsCodexHelperError(message: string): boolean {
  return /\bhelper_unknown_error\b|setup refresh had errors|failed to create unified exec process/i.test(message);
}

export function isWindowsLocalAbsolutePath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) && !value.slice(2).includes(':');
}

/** Bind one built-in FileSystem metadata read. The explicit executable and no-profile flag matter. */
export function windowsCodexMetadataTarget(command: string, shell: CommandShellIdentity,
  actionCommands: readonly string[]): string | undefined {
  if (shell.kind !== 'windows-powershell' || !process.env.SystemRoot) return undefined;
  const wrapper = /^"([^"]+)" -NoProfile -Command '(.+)'$/i.exec(command);
  if (!wrapper) return undefined;
  if (actionCommands.length > 0 && (actionCommands.length !== 1 || actionCommands[0] !== wrapper[2])) return undefined;
  const executable = wrapper[1].replace(/\\\\/g, path.sep);
  const systemShell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!isWindowsLocalAbsolutePath(executable) || /[^\w .:/\\-]/.test(executable)
    || !isPathInsideOrEqual(systemShell, executable)
    || !isPathInsideOrEqual(executable, systemShell)) return undefined;
  const segments = literalCommandSegments(wrapper[2], shell);
  const read = /^Microsoft\.PowerShell\.Management\\Get-Item -LiteralPath FileSystem::([\w-]+(?:\.[\w-]+)*)$/i.exec(wrapper[2]);
  const target = segments?.length === 1 && segments[0].length === 3 ? read?.[1] : undefined;
  return target && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(target) ? target : undefined;
}

function windowsScopedCodexWrapper(command: string) {
  const wrapper = /^"([^"]+)" -NoProfile -Command '([^'\r\n]+)'$/i.exec(command);
  if (!wrapper || !process.env.SystemRoot) return undefined;
  const executable = wrapper[1].replace(/\\\\/g, path.sep);
  const systemShell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!isPathInsideOrEqual(systemShell, executable) || !isPathInsideOrEqual(executable, systemShell)) return undefined;
  return { executable, body: wrapper[2] };
}

export function windowsScopedCodexBody(command: string, actionCommands: readonly string[]): string | undefined {
  const wrapper = windowsScopedCodexWrapper(command);
  return wrapper && actionCommands.length === 1 && wrapper.body === actionCommands[0] ? wrapper.body : undefined;
}

export function windowsCodexWriteBody(command: string, actionCommands: readonly string[]): string | undefined {
  const prefix = /^"[^"]+" -NoProfile -Command /i.exec(command)?.[0];
  const body = actionCommands[0];
  if (!prefix || actionCommands.length !== 1 || !body || !windowsScopedCodexWrapper(prefix + "'true'")) return undefined;
  return command === prefix + "'" + body.replaceAll("'", "''") + "'" ? body : undefined;
}

/** A literal system-shell invocation may itself be the body of the provider shell. */
export function windowsNestedCommandBody(command: string): string | undefined {
  const invocation = command.startsWith('& ') ? command.slice(2) : command;
  const quoted = /^"[^"]+" -NoProfile -Command ('(?:[^'\r\n]|'')*')$/i.exec(invocation)?.[1];
  return quoted && windowsCodexWriteBody(invocation, [quoted.slice(1, -1).replaceAll("''", "'")]);
}

/** Only the no-profile system shell is qualified to resolve these filesystem cmdlets. */
export function windowsScopedCodexInvocation(command: string, make: (body: string) => readonly string[] | undefined) {
  const wrapper = windowsScopedCodexWrapper(command);
  if (!wrapper) return undefined;
  const { executable, body } = wrapper;
  const argv = make(body);
  if (!argv) return undefined;
  const [program, option, operand, valueFlag, value] = argv;
  const cmdlet = /^Microsoft\.PowerShell\.Management\\(Get-Item|Set-Content|Remove-Item)$/i.exec(program)?.[1]?.toLowerCase();
  if (!cmdlet || !operand?.startsWith('FileSystem::') || option.toLowerCase() !== '-literalpath') return undefined;
  const target = operand.slice('FileSystem::'.length);
  if (!target || target.split(/[\\/]/).some((part) => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)|[. ]$/i.test(part))
    || (target.includes(':') && !isWindowsLocalAbsolutePath(target)) || /^[\\/](?![\\/])/.test(target)) return undefined;
  if (cmdlet === 'set-content') {
    if (argv.length !== 5 || valueFlag?.toLowerCase() !== '-value' || !/^[a-z0-9_][a-z0-9_-]*$/i.test(value ?? '')) return undefined;
    return { executable, argv, anchor: 2, target, effect: 'Write' as const };
  }
  if (argv.length !== 3) return undefined;
  return { executable, argv, anchor: 2, target, effect: cmdlet === 'remove-item' ? 'Delete' as const : 'Read' as const };
}
