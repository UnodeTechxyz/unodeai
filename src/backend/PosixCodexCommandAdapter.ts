import { literalCommandSegments } from './CommandPolicy';
import type { CommandShellIdentity } from './CommandShell';

function posixScopedCodexWrapper(command: string) {
  return /^(\/(?:usr\/)?bin\/sh) -c '([^'\r\n]+)'$/.exec(command);
}

export function posixScopedCodexBody(command: string, actionCommands: readonly string[]): string | undefined {
  const wrapper = posixScopedCodexWrapper(command);
  return wrapper && actionCommands.length === 1 && wrapper[2] === actionCommands[0] ? wrapper[2] : undefined;
}

/** A plain system shell and a lossless argv round trip are required before proving a write. */
export function posixCodexWriteBody(command: string, actionCommands: readonly string[]): string | undefined {
  return /^\/(?:usr\/)?bin\/sh -c '[^']*'(?:\\''[^']*')*$/.test(command) ?posixCodexBodyForDisplay(command, actionCommands) : undefined;
}

/** Decode the same literal quoting that the provider adapter checks against its parse hint. */
export function posixNestedCommandBody(command: string): string | undefined {
  const quoted = /^\/(?:usr\/)?bin\/sh -c ('[^'\r\n]*'(?:\\''[^'\r\n]*')*)$/.exec(command)?.[1];
  return quoted && posixCodexWriteBody(command, [quoted.slice(1, -1).replaceAll("'\\''", "'")]);
}

/** One fixed shell argument, however it is quoted. Undefined when the shell would still expand or split it. */
function posixLiteralArgument(text: string): string | undefined {
  const piece = /'([^']*)'|"((?:[^"\\$`]|\\["\\$`])*)"|\\([^\n])|([\w@%+=:,./-]+)/y;
  let value = '';
  while (piece.lastIndex < text.length) {
    const part = piece.exec(text);
    if (!part) return undefined;
    value += part[1] ?? part[2]?.replace(/\\(["\\$`])/g, '$1') ?? part[3] ?? part[4];
  }
  return value;
}

/** Reads the body when it is the one argument of the actual POSIX wrapper and equals the action hint. */
export function posixCodexBodyForDisplay(command: string, actionCommands: readonly string[], maxLength = 16_384): string | undefined {
  const wrapper = /^(?:\/(?:\S+\/)?bin\/)?(?:bash|zsh|sh) -l?c /.exec(command);
  const body = actionCommands[0];
  if (!wrapper || actionCommands.length !== 1 || !body || body.length > maxLength) return undefined;
  return posixLiteralArgument(command.slice(wrapper[0].length)) === body ? body : undefined;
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
