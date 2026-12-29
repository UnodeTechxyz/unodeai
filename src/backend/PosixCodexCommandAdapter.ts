import { literalCommandSegments } from './CommandPolicy';
import type { CommandShellIdentity } from './CommandShell';

function posixScopedCodexWrapper(command: string) {
  return /^(\/(?:usr\/)?bin\/sh) -c '([^'\r\n]+)'$/.exec(command);
}

export function posixScopedCodexBody(command: string, actionCommands: readonly string[]): string | undefined {
  const wrapper = posixScopedCodexWrapper(command);
  return wrapper && actionCommands.length === 1 && wrapper[2] === actionCommands[0] ? wrapper[2] : undefined;
}

/** Labels the proposal only, when the action hint round-trips through the actual quoted POSIX wrapper. */
export function posixCodexBodyForDisplay(command: string, actionCommands: readonly string[]): string | undefined {
  const wrapper = /^(\/(?:usr\/)?bin\/(?:bash|sh)) -(?:c|lc) /.exec(command);
  const body = actionCommands[0];
  if (!wrapper || actionCommands.length !== 1 || !body || body.length > 16_384) return undefined;
  const quoted = "'" + body.replaceAll("'", "'\\''") + "'";
  return command === wrapper[0] + quoted ? body : undefined;
}

export function posixSystemRmArgv(body: string, shell: CommandShellIdentity): readonly string[] | undefined {
  // The literal scanner trims JS whitespace. A POSIX shell treats whitespace such as NBSP as part of a word.
  if (body.replace(/^[ \t]+|[ \t]+$/g, '') !== body.trim()) return undefined;
  const segments = literalCommandSegments(body, shell);
  const argv = segments?.length === 1 ? segments[0] : undefined;
  return argv && /^\/(?:usr\/)?bin\/rm$/.test(argv[0]) ? argv : undefined;
}

export function posixScopedCodexInvocation(command: string, make: (body: string) => readonly string[] | undefined) {
  const wrapper = posixScopedCodexWrapper(command);
  if (!wrapper) return undefined;
  const argv = make(wrapper[2]);
  if (!argv || argv.length !== 3 || argv[1] !== '--') return undefined;
  const effect = /^\/(?:usr\/)?bin\/(stat|touch|rm)$/.exec(argv[0])?.[1];
  if (!effect) return undefined;
  return { executable: wrapper[1], program: argv[0], argv, anchor: 2, target: argv[2],
    effect: effect === 'stat' ? 'Read' as const : effect === 'touch' ? 'Write' as const : 'Delete' as const };
}
