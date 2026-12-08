/** POSIX shell diagnostics are observations only, never a permission decision. */
export function posixCommandDiagnostic(platform: NodeJS.Platform, code: number | null, output: string):
  { kind: 'not_found' | 'error'; message: string } | undefined {
  if (platform !== 'darwin' && platform !== 'linux') return undefined;
  const shellLine = /^(?:[^\r\n:]*\/)?(?:zsh|bash|sh|dash):[^\r\n]*$/im;
  const lines = output.split(/\r?\n/).filter(line => shellLine.test(line));
  if (code === 127 && lines.some(line => /:\s*(?:command not found(?::[^\r\n]*)?|not found)\s*$/i.test(line)))
    return { kind: 'not_found', message: 'Command not found. Check the command name and whether the program is installed, then try again.' };
  if (code === 126 && lines.some(line => /:\s*(?:permission denied|operation not permitted|cannot execute)(?:[: ][^\r\n]*)?\s*$/i.test(line)))
    return { kind: 'error', message: 'Command not allowed to run. Check the executable and its permissions before trying again.' };
  return undefined;
}
