export function posixScopedCodexInvocation(command: string, make: (body: string) => readonly string[] | undefined) {
  const wrapper = /^(\/(?:usr\/)?bin\/sh) -c '([^'\r\n]+)'$/.exec(command);
  if (!wrapper) return undefined;
  const argv = make(wrapper[2]);
  if (!argv || argv.length !== 3 || argv[1] !== '--') return undefined;
  const effect = /^\/(?:usr\/)?bin\/(stat|touch|rm)$/.exec(argv[0])?.[1];
  if (!effect) return undefined;
  return { executable: wrapper[1], program: argv[0], argv, anchor: 2, target: argv[2],
    effect: effect === 'stat' ? 'Read' as const : effect === 'touch' ? 'Write' as const : 'Delete' as const };
}
